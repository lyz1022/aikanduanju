import test from "node:test";
import assert from "node:assert/strict";
import {ProbeSamples, readProbe, sampleError} from "../sources/probe-samples.mjs";
import {probeHubSource} from "../sources/hub-probe.mjs";
import {normalizePlatformRules} from "../sources/platform-rules.mjs";
import {probeHongguoPages} from "../sources/hongguo-rules.mjs";

const now=1800000000000, day=86400000;
const rows=Array.from({length:15},(_,i)=>({id:"secret-"+i,title:"仅用于测试"+i}));
const known=async (source="hema",at=now)=>{
  const samples=new ProbeSamples(source,{},at);
  await samples.verify(rows,async()=>true);
  return samples.snapshot("apply",at);
};

test("仅持久化来源内的散列及时间，命中仍复核，七天过期，缺席与跨平台均不可复用",async()=>{
  const row=await known();
  assert.doesNotMatch(JSON.stringify(row),/secret|仅用于测试/);
  assert.deepEqual(Object.keys(row.samplePool[0]),["key","at"]);
  const batch=new ProbeSamples("hema",row,now+2);
  const attempted=[];
  await batch.verify([rows[2],rows[0],rows[1]],async item=>{
    attempted.push(item.id);
    if (item.id===rows[0].id) throw sampleError("permission");
  });
  assert.equal(attempted[0],rows[0].id);
  assert.equal(batch.skipped,1);
  assert.equal(batch.reused,1);
  assert.equal(batch.samples,2);
  assert.equal(batch.recognizes(rows[0].id),false);
  assert.equal(new ProbeSamples("haokan",row,now).recognizes(rows[0].id),false);
  assert.equal(readProbe(row,now+day*7).poolSize,0);
  assert.equal(readProbe(row,now-1),null);
  assert.deepEqual(new ProbeSamples("hema",row,now).order([]),[]);
  assert.equal(new ProbeSamples("hema",row,now+day*7).recognizes(rows[0].id),false);
});
test("定期轮换，使用过的样本重新排队，池有上限，异常记录不会泄漏",async()=>{
  let state=await known();
  for(let i=1;i<=25;i++){
    const samples=new ProbeSamples("hema",state,now+i);
    await samples.verify(rows,async()=>true);
    if(i===1) assert.equal(samples.reused,1);
    if(i===2) assert.equal(samples.reused,0);
    state=samples.snapshot("test",now+i);
    assert.ok(state.samplePool.length<=8);
  }
  assert.equal(state.samplePool.length,8);
  const report=readProbe({...state,samplePool:[null,{key:"secret",at:now}],
    probe:{...state.probe,samples:-1,reason:"secret",message:"secret"}},now+100);
  assert.equal(report.samples,0);
  assert.equal(report.poolSize,0);
  assert.doesNotMatch(JSON.stringify(report),/secret/);
});
test("重复剧不计数，受限、预告和缺资料不判平台宕机，最多六个样本，触发限流立即停",async()=>{
  const a=new ProbeSamples("huolong");
  await assert.rejects(a.verify([...rows,...rows],async()=>{
    throw sampleError(["identity","episode","preview","permission"][a.samples%4]);
  }),{insufficient:true});
  assert.equal(a.samples,6);
  assert.equal(a.skipped,6);
  const b=new ProbeSamples("huolong");
  await assert.rejects(b.verify([rows[0],...rows],async()=>{throw sampleError("playlist");}),{insufficient:false,probeReason:"playlist"});
  assert.equal(b.samples,3);
  const c=new ProbeSamples("huolong");
  await assert.rejects(c.verify(rows,async()=>{throw sampleError("limited");}),{probeReason:"limited"});
  assert.equal(c.samples,1);
});
test("不同剧首片和海报均未同时通过时拒绝，不复用任何一部",async()=>{
  const a=new ProbeSamples("hema");
  await assert.rejects(a.verify(rows,async()=>{
    a.phase=a.samples===1?"poster":"segment";
    throw sampleError(a.phase);
  }),{code:"POSTER_PROBE",probeReason:"poster"});
  assert.equal(a.pool.length,0);
  const b=new ProbeSamples("hema"), control=new AbortController();
  await assert.rejects(b.verify(rows,async()=>{control.abort();},control.signal),{name:"AbortError"});
  assert.equal(b.samples,1);
  assert.equal(b.pool.length,0);
});
test("火龙最新三部均受限后改取热榜，真实复核时再读同一首集，旧样本过期后仍须核权",async()=>{
  const ids=Array.from({length:6},(_,i)=>String(100000000000000+i));
  const info=id=>({title:"测试"+id,is_free:true,pay_status:"0",positive_trailer:"1",type_name:"动漫",
    video_ids:["00000000001","00000000002"],episode_all:"2",video_num:"2"});
  const request=async(url,opts)=>{
    const body=JSON.parse(opts.body);
    const data=body.cids?{cover_infos:Object.fromEntries(body.cids.map(id=>[id,info(id)]))}:body.page_params?
      {modules:{normal:{cards:[{children_list:{poster_card:{cards:(body.page_params.filter_params?ids.slice(0,3):ids.slice(3)).map(cid=>({params:{cid}}))}}}]}}}:
      {doc:{dataType:2,id:body.query.slice(2)}};
    return new Response(JSON.stringify({ret:0,data}));
  };
  let seen=[],denied=false,closes=0;
  const createMedia=()=>({close(){closes++;},async resolve(item){
    seen.push(item.id);
    assert.equal(item.vid,item.orderedVids[0]);
    if (denied || ids.indexOf(item.id)<3) throw sampleError("permission");
    return {playlist:"#EXTM3U\n#EXTINF:1,\nhttps://example.org/s.ts",duration:1};
  }});
  const id="huolong",entry={id,type:"native",builtin:true,version:"2.0.1",rules:normalizePlatformRules(id,{})};
  const check=samples=>probeHubSource({id,entry,samples},{request,createMedia});
  const first=new ProbeSamples(id,{},now);
  assert.equal((await check(first)).stream,true);
  assert.deepEqual(seen,ids.slice(0,4));
  const row=first.snapshot("apply",now);
  assert.equal(row.probe.skipped,3);
  const second=new ProbeSamples(id,row,now+5);
  seen=[];
  await check(second);
  assert.deepEqual(seen,[ids[3]]);
  assert.equal(second.reused,1);
  denied=true;
  await assert.rejects(check(new ProbeSamples(id,row,now+10)),{insufficient:true,probeReason:"permission"});
  assert.equal(closes,3);
});
test("红果在同一换样循环内校验受限标志、首片和海报，只有完整成功才入池",async()=>{
  const data=rows.slice(0,3).map((r,i)=>({series_id:"700000000000000001"+i,series_name:r.title,
    vid_list:["v1_"+String(i).repeat(24)],is_paid:i===0}));
  const pages={category:async()=>({rows:data}),detail:async id=>({isSuccess:true,seriesDetail:data.find(s=>s.series_id===id)}),
    websiteSearch:async()=>({list:[]})};
  const played=[],client={webPlayStream:async id=>{played.push(id);return {url:"https://example.org/test.mp4"};}};
  const samples=new ProbeSamples("hongguo");
  const result=await probeHongguoPages(pages,client,normalizePlatformRules("hongguo",{}),undefined,samples,async item=>{
    if (item.posterRow===data[1]) throw sampleError("segment");
  });
  assert.deepEqual(played,[data[1].vid_list[0],data[2].vid_list[0]]);
  assert.equal(result.posterRow,data[2]);
  assert.equal(samples.skipped,1);
  assert.equal(samples.recognizes(data[1].series_id),false);
  assert.equal(samples.recognizes(data[2].series_id),true);
});
test("西饭同剧不同入口只计一次，保留完整请求 ID",async()=>{
  const s=new ProbeSamples("xifan"), used=[];
  await assert.rejects(s.verify([{id:"1#x"},{id:"1#y"},{id:"1#z"}],async ({id})=>{
    used.push(id);throw sampleError("segment");
  }),{probeReason:"segment"});
  assert.deepEqual(used,["1#x"]);
});

test("缺样时热榜返回空页仍可检查首屏剩余条目",async()=>{
  const samples=new ProbeSamples("huolong");
  const picked=await samples.verify(rows,async row=>{
    if (row!==rows[3]) throw sampleError("preview");
    return row;
  },undefined,async()=>[]);
  assert.equal(picked,rows[3]);
  assert.equal(samples.samples,4);
});
