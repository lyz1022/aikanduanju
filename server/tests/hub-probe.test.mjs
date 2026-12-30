import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync, mkdtempSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {probeHubSource} from "../sources/hub-probe.mjs";
import {SourceRuntime} from "../sources/runtime.mjs";
import {composeHubScript} from "../sources/hub-package.mjs";
import {normalizePlatformRules as normalize} from "../sources/platform-rules.mjs";

const passed = {catalog:true, detail:true, stream:true};
const failed = {code:"UPSTREAM"};
function spec(id,type,rawRules = {},code = "") {
  const rules = type === "js" ? {timeoutMs:4500} : normalize(id,rawRules);
  return {id,entry:{id,type,builtin:true,version:"2.0.0",rules},rules,code};
}
function reply(url,body,status=200,headers = {}) {
  const r = new Response(body,{status,headers});
  return {url,status,ok:r.ok,headers:r.headers,body:r.body,discard(){r.body.cancel();}};
}
function sample(url,opts,kind="mp4") {
  assert.equal(opts.strictGlobal,true);
  assert.equal(opts.redirect,"manual");
  assert.equal(opts.allowPrivate,false);
  assert.equal(opts.headers.range,"bytes=0-1023");
  const data=Buffer.alloc(1024,71);
  if (kind === "mp4") {
    data.writeUInt32BE(32,0);
    data.write("ftyp",4);
  }
  return reply(url,data,206,{"content-range":"bytes 0-1023/123456"});
}
const script = (id,media="https://media.example.org/sample.mp4",book="1")=>[
  'var spider={id:"'+id+'",name:"离线合成源",version:"2.0.0",',
  'home(){return {class:[{type_id:"a"}]};},',
  'category(){return {list:[{vod_id:"1",vod_name:"测试"}]};},',
  'detail(){return {list:[{vod_id:"'+book+'",vod_name:"测试",vod_play_url:"第1集$ep"}]};},',
  'play(){return {url:"'+media+'",header:{Authorization:"fake",Cookie:"fake","User-Agent":"test"}};},',
  'search(){return {list:[]};}};'
].join("\n");

for (const id of ["hema","haokan","qimao","xifan"]) {
  test(id+" 使用独立源进程，分类、详情和首块通过后才接纳，无凭据透传",async()=>{
    const candidate=spec(id,"js",{},script(id));
    const seen=[];
    const result=await probeHubSource(candidate,{request:async(url,opts)=>{
      seen.push({url,headers:opts.headers});
      return sample(url,opts);
    }});
    assert.deepEqual(result,passed);
    assert.deepEqual(seen,[{url:"https://media.example.org/sample.mp4",headers:{"user-agent":"test",range:"bytes=0-1023"}}]);
  });
}

test("未核实的剧号、内网、改向、过短、错误视频数据不能启用",async()=>{
  for (const [code,allowed] of [
    [script("hema","https://127.0.0.1/film.mp4"),false],
    [script("hema","https://example.org/film.mp4","2"),false],
    [script("xifan"),false],
    [script("hema"),true]
  ]) {
    let called=0;
    await assert.rejects(probeHubSource(spec("hema","js",{},code),{request:async url=>{
      called++; return reply(url,"",302,{location:"http://127.0.0.1"});
    }}),failed);
    assert.equal(called,Number(allowed));
  }
  for (const data of [Buffer.alloc(16), Buffer.alloc(1024,65)]) {
    await assert.rejects(probeHubSource(spec("hema","js",{},script("hema")),{request:async url=>
      reply(url,data,206,{"content-range":"bytes 0-1023/1234"})}),failed);
  }
});

for (const id of ["huangguo","huangtao"]) {
  test(id+" 组合包使用已签规则主站，正式接口与探测路径均拿到通过首片校验的同剧样本",async t=>{
    const read = path=>readFileSync(new URL("../../"+path,import.meta.url),"utf8");
    const pkg = {...JSON.parse(read("source-hub/"+id+"/source.json")), code:read("source-hub/"+id+"/adapter.js")};
    const raw = JSON.parse(read("source-hub/"+id+"/rules.json"));
    const rules = normalize(id,raw,{primary:raw.backups[0],autoSwitch:false});
    const entry = {id,type:"js",builtin:true,rules,version:pkg.version};
    const code = composeHubScript(pkg,read("sources/builtin/"+id+".js"));
    const tao = id === "huangtao", origins = [], probes=[];
    const manifest = "https://"+rules.cdn.manifests[0]+"/index.m3u8";
    t.mock.method(SourceRuntime.prototype,"handleFetch",function({id:seq,payload}) {
      const u=new URL(payload.url), path=u.pathname;
      origins.push(u.origin);
      const canonical = '<link rel="canonical" href="'+u.href+'">';
      const cards = tao ?
        '<article class="drama-card"><a class="poster-link" href="/drama/1/"></a><h3>样本</h3><span class="eps-flag">更新中 · 2集</span></article>':
        '<div class="hg-drama-card"><a class="hg-drama-card__cover-link" href="/video/1/"></a><div class="hg-drama-card__title">样本</div></div>';
      const send=(text,status=200)=>this.worker.send({type:"fetch-result",id:seq,ok:true,
        result:{ok:status===200,status,url:u.href,text}});
      if (path==="/ai-duanju/") return send(canonical+(tao ? '<div class="drama-grid">' :
        '<div class="hg-card-grid" data-channel-panel="hot">')+cards+'</div>');
      if (path.startsWith("/search/")) return send(canonical+(tao ? '<div class="result-list is-video">' :
        '<div class="hg-search-results">')+cards+'</div>');
      if (path.endsWith("/playback")) return send(JSON.stringify({status:1,data:{id:1,n:1,ep:1,mode:1,
        manifest_method:"GET",src:manifest,cdn:{m3u8Enabled:true},streams:{main:manifest}}}));
      if (tao && path==="/drama/1/") return send(canonical+'<div class="detail-top"><h1>样本</h1>'+
        '<span class="detail-cover-status">更新至 2 集</span></div>'+
        '<div id="nineEpisodeGrid" data-total="2"><a href="/video/1/"><b>1</b></a></div>');
      if (!tao && path.startsWith("/api/videos/")) return send(JSON.stringify({status:1,
        data:{id:1,title:"样本",episode_count:1,episodes:[{ep_num:1,status:1}]}}));
      return send("",404);
    });
    const result = await probeHubSource({id,entry,code,rules},{request:async(url,opts)=>{
      probes.push(url);
      return url===manifest ? reply(url,"#EXTM3U\n#EXTINF:5,\n1.ts") : sample(url,opts,"ts");
    }});
    assert.deepEqual(result,passed);
    assert.deepEqual([...new Set(origins)],[rules.primary]);
    assert.equal(probes.filter(url=>url.endsWith(".ts")).length,2);
  });
}

test("剧果预检会话只用于本次同域清单和分片，遇到异域分片不发送请求",async()=>{
  const book={id:10,slug:"demo",title:"样本",totalEpisodes:1};
  const path="https://video2.huangju.net";
  const candidate=spec("huangju","native",{media:path});
  const calls=[];
  let bad = false;
  const request=async(url,opts)=>{
    const u = new URL(url);
    if (u.origin === path) {
      calls.push({url,cookie:opts.headers.cookie});
      if (u.pathname.endsWith(".m3u8")) return reply(url,"#EXTM3U\n#EXTINF:3,\n"+(bad?"https://other.example.org/":"")+"part.ts");
      return sample(url,opts,"ts");
    }
    const data = u.pathname==="/categories" ? [] : u.pathname==="/dramas/demo-10" ?
      {...book,episodes:[{id:30,epNo:1,playable:true}]} : u.pathname==="/play/30" ?
      {episodeId:30,dramaId:10,epNo:1,url:path+"/s.m3u8"} :
      {items:[book],page:1,pageSize:u.pathname==="/api/theater-list"?30:24,total:1};
    return reply(url,JSON.stringify(data),200,{"set-cookie":"test=demo; Path=/; Secure; Domain=.huangju.net"});
  };
  assert.deepEqual(await probeHubSource(candidate,{request}),passed);
  assert.deepEqual(calls,[{url:path+"/s.m3u8",cookie:"test=demo"},{url:path+"/part.ts",cookie:"test=demo"}]);
  bad=true;
  await assert.rejects(probeHubSource(candidate,{request}),failed);
  assert.equal(calls.length,3);
});

test("火龙按免费完整目录逐一核对分集 ID，失败也关闭隔离播放器",async()=>{
  const id="123456789012345", vid="00000000001";
  const row={title:"样本",is_free:true,pay_status:"0",positive_trailer:"1",type_name:"动漫",
    video_ids:[vid],episode_all:"1",video_num:"1"};
  let closed = 0, plays=0;
  const deps={request:async(url,opts)=>{
    const body = JSON.parse(opts.body);
    const data=body.cids?{cover_infos:{[id]:row}}:body.page_params?
      {modules:{normal:{cards:[{children_list:{poster_card:{cards:[{params:{cid:id}}]}}}]}}}:
      {doc:{dataType:2,id}};
    return reply(url,JSON.stringify({ret:0,data}));
  },createMedia:()=>({close(){closed++;},async resolve(item){
    plays++;
    assert.deepEqual(item,{id,vid,title:"样本",number:1,orderedVids:[vid]});
    return {playlist:"#EXTM3U\n#EXTINF:1,\nhttps://test.gtimg.com/s.ts",duration:1};
  }})};
  const candidate=spec("huolong","native");
  assert.deepEqual(await probeHubSource(candidate,deps),passed);
  row.is_free=false;
  await assert.rejects(probeHubSource(candidate,deps),failed);
  assert.deepEqual({plays,closed},{plays:1,closed:2});
});

test("红果隔离网页规则只检测开放分集，候选与回退之间不串目录或污染正式缓存",async t=>{
  const old=process.env.DATA_DIR, dir=mkdtempSync(join(tmpdir(),"source-hub-red-"));
  process.env.DATA_DIR=dir;
  t.after(()=>{
    if (old===undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR=old;
    rmSync(dir,{recursive:true,force:true});
  });
  const {vendor,provider,setHongguoRules} = await import("../provider.mjs");
  const id="7000000000000000001";
  const sampleItem = {series_id:id,series_name:"样本",vid_list:["v1_"+"a".repeat(24)],accessible_episode_cnt:1};
  let different=false, denySearch=false;
  const rules = {site:"https://www.hongguoduanju.com",paths:{detail:"/v2/detail",category:"/v2/category"},
    fields:{category:"panel",items:"cards.list",detail:"detail.card"}};
  const candidate=spec("hongguo","builtin",rules);
  const requests=[];
  vendor.pageCache.set("marker","saved");
  t.mock.method(vendor,"categoryPage",async()=>({loaderData:{category_page:{recommendList:[],pagination:{totalPages:8}}}}));
  const request=async(url,opts)=>{
    requests.push(url);
    const u=new URL(url);
    assert.equal(opts.allowPrivate,false);
    assert.equal(opts.strictGlobal,true);
    if (u.hostname==="media.example.org") return sample(url,opts);
    if (u.pathname==="/api/video/protected/fallback-play-info") return reply(url,JSON.stringify({main_url:"https://media.example.org/demo.mp4"}));
    if (u.pathname==="/api/search/result") return denySearch ? reply(url,"",444) : reply(url,JSON.stringify({searchList:[sampleItem]}));
    if (u.pathname.startsWith("/v2/search/")) return reply(url,"",444);
    const data=u.pathname==="/v2/category" ? {panel:{cards:{list:[sampleItem]}}} :
      {detail:{card:{isSuccess:true,seriesDetail:{...sampleItem,series_id:different?"7000000000000000002":id}}}};
    return reply(url,"window._ROUTER_DATA="+JSON.stringify({loaderData:data}));
  };
  assert.deepEqual(await probeHubSource(candidate,{request}),passed);
  assert.equal(requests.length,5);
  assert.equal(vendor.pageCache.get("marker"),"saved");
  assert.equal((await provider.home()).pageCount,8);
  denySearch=true;
  assert.deepEqual(await probeHubSource(candidate,{request}),{...passed,search:"unverified"});
  const changedSearch = spec("hongguo","builtin",{...rules,paths:{...rules.paths,search:"/v2/search"}});
  await assert.rejects(probeHubSource(changedSearch,{request}),failed);
  different=true;
  await assert.rejects(probeHubSource(candidate,{request}),failed);
  assert.throws(()=>setHongguoRules({site:"https://www.example.org"}),{code:"BAD_INPUT"});
  assert.equal((await provider.home()).pageCount,8);
  setHongguoRules(rules);
  setHongguoRules({});
  assert.equal((await provider.home()).pageCount,8);
});

test("西饭仅放行同剧官方分发的一次明确跳转，仍逐跳执行公网策略",async()=>{
  const first="https://dj.youlishipin.com/duanju/download?duanjuId=1&episodeId=91";
  const target="https://xifan.heytapdownload.com/duanju/demo/1/video/part.mp4";
  const code=script("xifan",first).replace("集$ep","集$"+first);
  const candidate=spec("xifan","js",{},code);
  const calls=[];
  let location=target;
  const request=async(url,opts)=>{
    calls.push({url,privacy:opts.allowPrivate,strict:opts.strictGlobal,redirect:opts.redirect});
    if(url===first)return reply(url,"",302,{location});
    return sample(url,opts);
  };
  assert.deepEqual(await probeHubSource(candidate,{request}),passed);
  assert.deepEqual(calls,[first,target].map(url=>({url,privacy:false,strict:true,redirect:"manual"})));
  for(location of [target.replace("/1/","/2/"),target.replace("heytapdownload.com","example.org"),
      target.replace("https:","http:"),"https://127.0.0.1/video.mp4"]) {
    calls.length=0;
    await assert.rejects(probeHubSource(candidate,{request}),failed);
    assert.equal(calls.length,1);
  }
});

test("七猫按同域完整清单核验首片传输，不访问密钥、异域或整片",async()=>{
  const base="https://cdn-vod-playlet.wtzw.com/drama/";
  const first=base+"media.m3u8";
  const candidate=spec("qimao","js",{},script("qimao",first).replace("集$ep","集$"+first));
  let second="b.ts", mime="video/mp2t";
  const calls=[];
  const request=async(url,opts)=>{
    calls.push(url);
    if(url===first)return reply(url,'#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXT-X-KEY:METHOD=AES-128,URI="local.key"\n'+
      '#EXTINF:5,\na.ts\n#EXTINF:5,\n'+second+'\n#EXT-X-ENDLIST');
    assert.equal(opts.headers.range,"bytes=0-1023");
    return reply(url,Buffer.from(Array.from({length:1024},(_,i)=>i%256)),206,
      {"content-type":mime,"content-range":"bytes 0-1023/4096"});
  };
  assert.deepEqual(await probeHubSource(candidate,{request}),passed);
  assert.deepEqual(calls,[first,base+"a.ts"]);
  mime="text/plain";
  await assert.rejects(probeHubSource(candidate,{request}),failed);
  second="https://elsewhere.example.org/a.ts";
  calls.length=0;
  await assert.rejects(probeHubSource(candidate,{request}),failed);
  assert.deepEqual(calls,[first]);
});

test("红果只允许同站默认分类规范跳转，拒绝变更查询、跨站或第二跳",async()=>{
  const {hongguoTransport}=await import("../sources/hongguo-rules.mjs");
  const rules=normalize("hongguo");
  const url=rules.site+"/category?tab=1&sort_type=1&page=2";
  const valid="/category/real-drama?page=2";
  const calls=[];
  let location=valid, repeat=false;
  const client=hongguoTransport(rules,{request:async(raw,opts)=>{
    calls.push(raw);
    assert.equal(opts.redirect,"manual");
    assert.equal(opts.strictGlobal,true);
    if(raw===url || repeat)return reply(raw,"",301,{location});
    return reply(raw,"{}",200);
  }});
  await client(url,{headers:{}});
  assert.deepEqual(calls,[url,rules.site+valid]);
  calls.length=0;
  repeat=true;
  await assert.rejects(client(url,{headers:{}}),failed);
  assert.deepEqual(calls,[url,rules.site+valid]);
  repeat=false;
  for(location of ["/category/real-drama?page=3","/category/real-drama","https://example.org"+valid,"/login"]) {
    calls.length=0;
    await assert.rejects(client(url,{headers:{}}),failed);
    assert.deepEqual(calls,[url]);
  }
});

test("2.6.1 同一候选通过播放仍须返回能解码的海报",async()=>{
  const candidate=spec("hema","js",{},script("hema").replace('vod_id:"1",vod_name:', 'vod_id:"1",vod_pic:"https://seoali.zqkanshu.com/p.png",vod_name:'));
  candidate.entry.poster=JSON.parse(readFileSync(new URL("../../source-hub/hema/poster.json",import.meta.url)));
  let images=0;
  await assert.rejects(probeHubSource(candidate,{request:async(url,opts)=>{
    if (url.includes("zqkanshu")) {
      images++;
      return reply(url,"no image",200,{"content-type":"image/png"});
    }
    return sample(url,opts);
  }}),{code:"POSTER_PROBE"});
  assert.equal(images,1);
});

test("首个候选违反公网策略时立即终止，不能用下一部覆盖安全拒绝",async()=>{
  const many=script("hema").replace('vod_name:"测试"}]', 'vod_name:"测试"},{vod_id:"2",vod_name:"测试"}]')
    .replace('detail(){return {list:[{vod_id:"1"', 'detail(id){return {list:[{vod_id:id')
    .replace('"第1集$ep"', '"第1集$"+id')
    .replace('play(){return {url:', 'play(_,id){return {url:id==="1"?"https://127.0.0.1/blocked":');
  let calls=0;
  await assert.rejects(probeHubSource(spec("hema","js",{},many),{request:async(url,opts)=>{
    calls++;return sample(url,opts);
  }}),{probeReason:"protected"});
  assert.equal(calls,0);
});
