import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import axios from "axios";
import { createCatalog } from "../catalog.mjs";
import { createPremiereIndex, searchPremiereHints } from "../hongguo-premiere-index.mjs";

const id="7555555555555555111",old="7555555555555555112",preview="7555555555555555113";
const title="青山明月",name=title+"！第一季";
const base={content_type:1007,status:0,series_id_str:id,series_id:Number(id),series_title:name};
const linked=(item=base)=>({video_data:[{vid:preview,series_id:preview,title:"《"+title+"》敬请期待",
  video_detail:{video_detail_list:[item]}}]});
const direct={subscribe_items:[{item_id_str:id,item_id:Number(id),item_type:14,name,title_left_icon:{text:"预告"}}]};
const emptyBoard=async()=>({loaderData:{"rank_subscribe-drama/page":{
  content:{isSuccess:true,pagination:{pageNum:1,totalPages:1},rankList:[]}}}});

test("预约查询只采信准确的字符串号，排除预告自身、普通短片及后续季",()=>{
  assert.equal(Number(id),Number(old)); // 两个整数在 JSON 转换后无法靠数值分开
  const hints=searchPremiereHints([linked(),direct]);
  assert.deepEqual(hints.map(h=>[h.id,h.title]),[[id,name],[id,name]]);
  assert.equal(hints[0].previewId,preview);
  for(const patch of [{series_id_str:undefined},{series_id_str:preview},{series_id_str:Number(id)},
    {series_id:"7555555555555555119"},{status:1},{content_type:1},{series_title:title+"第二季"}]){
    assert.deepEqual(searchPremiereHints([linked({...base,...patch})]),[]);
  }
  const active=linked();
  active.video_data[0].episode_cnt=20;
  assert.deepEqual(searchPremiereHints([active,{subscribe_items:[{...direct.subscribe_items[0],item_id_str:null}]}]),[]);
});

test("官网已有同名老剧仍显示首播，预告和独立预约卡合并，仅查一次同号目录和分享",async t=>{
  const dir=mkdtempSync(join(tmpdir(),"hg-search-reservation-"));
  const env={DATA_DIR:dir,HONGGUO_DEVICE_ID:"12345678901",HONGGUO_INSTALL_ID:"12345678902"};
  const before=Object.fromEntries(Object.keys(env).map(k=>[k,process.env[k]]));
  Object.assign(process.env,env);
  t.after(()=>{
    for(const [k,v] of Object.entries(before))if(v===undefined)delete process.env[k];else process.env[k]=v;
    rmSync(dir,{recursive:true,force:true});
  });
  let requests=0,dirs=0,shares=0,web=true;
  t.mock.method(axios,"create",()=>async raw=>{
    assert.equal(new URL(raw).pathname,"/reading/bookapi/search/tab/v");
    requests++;
    const data=[
      {video_data:[{series_id:old,title,episode_cnt:24}]},
      linked(),{lynx_data:JSON.stringify({cell_data:[direct]})}
    ];
    return {status:200,data:JSON.stringify({code:0,search_tabs:[{tab_type:11,data,has_more:false}]})};
  });
  t.mock.method(globalThis,"fetch",async url=>{
    assert.equal(url.hostname,"novelquickapp.com");
    shares++;
    const router={loaderData:{"video-remind-share_page":{
      linkParams:{schemeParams:{video_id:id,vs_id_type:"1",video_series_id:""}},
      pageData:{BaseResp:{StatusCode:0},video_detail_data:{
        title:name,series_subtitles:["4万人预约","预计2月8日上线"],
        series_episode_info:{episode_cnt:0,episode_total_cnt:0,series_status:1}
      }}
    }}};
    return new Response("<script>window._ROUTER_DATA="+JSON.stringify(router)+";</script>");
  });
  const {provider,vendor}=await import("../provider.mjs?premiere-linked");
  vendor.appSeriesDirectory=async sid=>{
    dirs++;
    assert.equal(sid,id);
    return {bookId:sid,rowCount:0,reservationTitle:name};
  };
  vendor.routerData=emptyBoard;
  vendor.websiteSearch=async()=>({list:web?[{url:old,title,desc:"全24集"}]:[],totalPages:1});
  const catalog=createCatalog({sources:new Map([["hongguo",{id:"hongguo",type:"builtin",builtin:true}]]),provider});
  const search=q=>catalog.searchTitles("hongguo",q,1,(_source,id)=>({downloaded:id===old}));
  assert.equal((await catalog.search("hongguo",title,1)).items.length,1);
  assert.equal(requests,0);
  const [a,b]=await Promise.all([search(title),search(title)]);
  assert.deepEqual(a.items.map(it=>[it.id,it.match.score]),[[id,1001],[old,1000]]);
  assert.equal(a.items[0].premiere.releaseText,"预计2月8日上线");
  assert.equal(a.items[0].playable,false);
  assert.equal(a.items[1].downloaded,true);
  assert.deepEqual(a,b);
  assert.deepEqual([requests,dirs,shares],[1,1,1]);
  web=false;
  const fallback=await search("青山，明月");
  assert.equal(fallback.channel,"app");
  assert.deepEqual(fallback.items.map(it=>it.id),[id,old]);
  assert.deepEqual([requests,dirs,shares],[2,1,1]);
  // 已确认预约只影响用户级展示，后台检索不能将它用作换源。
  const internal=await catalog.search("hongguo",title,1);
  assert.ok(!internal.items.some(it=>it.id===id));
  vendor.websiteSearch=async()=>({list:[{url:id,title:name}],totalPages:1});
  assert.equal((await search(title)).items[0].premiere.status,"upcoming");
  vendor.websiteSearch=async()=>({list:[{url:id,title:name,desc:"全24集"}],totalPages:1});
  assert.equal((await search(title)).items[0].premiere,undefined);
});

test("关联候选过滤后每次最多核对三部，遇到已播、错误归属、非预约或中断不添加待播条目",async()=>{
  const ids=Array.from({length:8},(_,i)=>"777777777777777700"+i);
  const seen=[];
  const index=createPremiereIndex(emptyBoard,{
    searchHints:async()=>ids.map((id,i)=>({id,title:i===7?title:title+"传"+String.fromCharCode(65+i)})),
    readDirectory:async id=>{
      seen.push(id);
      if(id===ids[7])return {bookId:id,entries:[{id:old,number:1}],rowCount:1};
      if(id===ids[0])return {bookId:old,rowCount:0,reservationTitle:title};
      throw Error("offline");
    },
  });
  const result=await index.list(title);
  assert.equal(result.partial,true);
  assert.deepEqual(result.items,[]);
  assert.deepEqual(seen,[ids[7],ids[0],ids[1]]);
  await index.list(title);
  assert.equal(seen.length,3);
});
