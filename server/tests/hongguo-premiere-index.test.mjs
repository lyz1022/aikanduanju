import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { tmpdir } from "node:os";
import { createCatalog } from "../catalog.mjs";
import { createPremiereIndex } from "../hongguo-premiere-index.mjs";

const id="7000000000000000111", other="7000000000000000222", title="山海同归";
const upcoming=(sid=id,name=title)=>({
  id:sid,seriesId:sid,title:name,rankType:"subscribe",reservationOnly:true,
  episodeCount:0,openEpisodeCount:0,episodeVids:[],isPaid:false,
  expectedPublishText:"预计1月3日上线",cover:"https://p3-novel.byteimg.com/cover.jpg",tags:["古装"],
});
const board=(rankList,pageNum=1,totalPages=1)=>({loaderData:{"rank_subscribe-drama/page":{
  content:{isSuccess:true,rankList,pagination:{pageNum,totalPages,nextUrl:"https://invalid.invalid"}}}}});
const sources=new Map([["hongguo",{id:"hongguo",type:"builtin",builtin:true}]]);

test("红果分集接口只认可本剧官方预约实体，空结果、普通短视频、错误剧号一律拒绝",async()=>{
  const script=fs.readFileSync(new URL("../vendor/hongguo.series.patch.js",import.meta.url),"utf8");
  const payload={code:0,data:{item_data_list:[],book_info:{
    book_id:id,book_name:title,genre:"267",genre_type:"2770",serial_count:"0",
    first_chapter_item_id:"",last_chapter_item_id:"",reservation_breach_status:'{"normal":3,"count":0}',
    schedule_publish_time:'{"8662":1801324800}'}}};
  const ctx={APP_DEVICE:{},str:v=>String(v??""),get:async()=>payload};
  vm.runInNewContext(script+"\nhgSignedGet=get;this.read=appSeriesDirectory",ctx);
  const marker=await ctx.read(id,true);
  assert.deepEqual({...marker},{bookId:id,reservationTitle:title,rowCount:0});
  await assert.rejects(ctx.read(id),/DIRECTORY_FAILED/);
  const book=payload.data.book_info;
  for(const patch of [{book_id:other},{book_id:Number(id)},{genre:"262"},{genre_type:"2720"},
    {reservation_breach_status:"{}"},{reservation_breach_status:"broken"},
    {serial_count:"1"},{first_chapter_item_id:other},{last_chapter_item_id:other}]){
    payload.data.book_info={...book,...patch};
    await assert.rejects(ctx.read(id,true),/DIRECTORY_EMPTY/);
  }
  payload.data.book_info=book;
  payload.data.has_more=true;
  await assert.rejects(ctx.read(id,true),/DIRECTORY_EMPTY/);
  payload.data.item_data_list=[{item_id:other,title:"第1集"}];
  const active=await ctx.read(id,true);
  assert.equal(active.entries[0].id,other);
  assert.equal(active.reservationTitle,undefined);
});

test("红果预约榜不从缺集、预告、付费或后续季推测首播，榜单翻页并发合并，未知日期不猜测",async()=>{
  let requests=[];
  const invalid=[
    {seriesId:"7000000000000000444"},{rankType:"hot"},{reservationOnly:false},{episodeCount:1},
    {episodeVids:["v1_preview"]},{openEpisodeCount:1},{isPaid:true},
    {title:"山海同归第十三季"},{title:"山海同归第二部"},{title:"山海同归3"},{title:"山海同归预告"},
  ].map((patch,i)=>({...upcoming("7111111111111111"+i),...patch}));
  const index=createPremiereIndex(async n=>{
    requests.push(n);
    if(n===1)return board([...invalid,upcoming()],1,3);
    if(n===2)return board([{...upcoming(other,"天晴第一季"),expectedPublishText:"预计3天内上架",
      classificationTags:[{label:"18+"}]}],2,3);
    return board([upcoming("7000000000000000333")],2,3); // 伪造的分页
  });
  const [first,again]=await Promise.all([index.list(),index.list()]);
  assert.deepEqual(first,again);
  assert.equal(first.partial,true);
  assert.deepEqual(first.items.map(row=>row.id),[id,other]);
  assert.equal(first.items[1].adult,true);
  assert.equal(first.items[1].premiere.releaseText,"");
  assert.equal((await index.find(id,title)).premiere.releaseText,"预计1月3日上线");
  assert.equal(await index.find(id,"另一部剧"),null);
  assert.equal(await index.find(other,"天晴第二季"),null);
  assert.deepEqual(requests,[1,2,3]);
  index.clear();
  assert.equal(await index.find(id,title),null); // 未查过的号不开榜单
  assert.deepEqual(requests,[1,2,3]);
  const conflict=createPremiereIndex(async()=>board([upcoming(),{...upcoming(),episodeCount:10}]));
  assert.deepEqual((await conflict.list()).items,[]);
});

test("网页无命中时补入匹配的红果预约，正式同号优先，电视、后台搜索、续页及其他平台不查预约榜",async()=>{
  let reads=0,current=[],unavailable=false;
  const provider={
    premiereListings:async()=>{reads++;return createPremiereIndex(async()=>board([upcoming()])).list();},
    search:async()=>{if(unavailable)throw Error("offline");return {items:current,pageCount:1};},
    home:async()=>({items:[]}),
  };
  const catalog=createCatalog({sources,provider});
  const only=await catalog.searchTitles("hongguo",title,1,()=>({subscribed:true}));
  assert.equal(only.total,1);
  assert.equal(only.items[0].subscribed,true);
  assert.equal(only.items[0].premiere.status,"upcoming");
  assert.equal(only.items[0].playable,false);
  assert.equal(only.hasMore,false);
  assert.deepEqual((await catalog.search("hongguo",title,1)).items,[]);
  assert.deepEqual((await catalog.searchTitles("hongguo",title,1,undefined,false,false)).items,[]);
  assert.deepEqual((await catalog.searchTitles("hongguo",title,2)).items,[]);
  const nonOfficial=createCatalog({sources:new Map([["other",{id:"other",type:"builtin"}]]),provider});
  assert.deepEqual((await nonOfficial.searchTitles("other",title)).items,[]);
  assert.equal(reads,1);
  current=[{id,title,totalEpisodes:24}];
  const regular=await catalog.searchTitles("hongguo",title);
  assert.equal(regular.total,1);
  assert.equal(regular.items[0].totalEpisodes,24);
  assert.equal(regular.items[0].premiere,undefined);
  unavailable=true;
  const degraded=await catalog.searchTitles("hongguo",title);
  assert.equal(degraded.total,1);
  assert.match(degraded.note,/暂不可用/);
  await assert.rejects(catalog.searchTitles("hongguo","不相干的剧目"),/暂不可用/);
  unavailable=false;
  provider.premiereListings=async()=>{throw Error("rank offline");};
  const partial=await catalog.searchTitles("hongguo",title);
  assert.equal(partial.items[0].id,id);
  assert.equal(partial.partial,true);
});

test("红果预约须两份证据，正式集号优先，网络、权限、错误季号或预览不能降级为待播",async t=>{
  const dir=fs.mkdtempSync(path.join(tmpdir(),"hg-reserve-"));
  const env={DATA_DIR:dir,HONGGUO_DEVICE_ID:"12345678901",HONGGUO_INSTALL_ID:"12345678902"};
  const before=Object.fromEntries(Object.keys(env).map(k=>[k,process.env[k]]));
  Object.assign(process.env,env);
  t.after(()=>{
    for(const [k,v] of Object.entries(before))if(v===undefined)delete process.env[k];else process.env[k]=v;
    fs.rmSync(dir,{recursive:true,force:true});
  });
  const {provider,vendor}=await import("../provider.mjs?premiere-board");
  let last,previews=false,primary=false,backup=false,blocked,season=[],rankCalls=0;
  vendor.appSeriesSeasons=async()=>({list:season});
  vendor.routerData=async url=>{
    if(url.includes("/rank/")){
      rankCalls++;
      assert.equal(url,"https://hongguoduanju.com/rank/subscribe-drama");
      return board([upcoming()]);
    }
    if(previews)return {loaderData:{detail_page:{seriesDetail:{series_id:id,vid_list:["v1_preview"]}}}};
    throw Error("HTTP 404");
  };
  vendor.itemToCard=()=>({});
  vendor.webSeriesVidList=async()=>({vidList:[]});
  vendor.appSeriesDirectory=async()=>primary || {bookId:id,rowCount:0,reservationTitle:title};
  vendor.appSeriesDetail=async()=>{
    if(blocked)throw Object.assign(Error("offline"),{code:blocked});
    if(backup)return {series_id:id,title,episode_count:1,episodes:[{id:other,number:1,title:"第 1 集"}]};
    throw Error("DETAIL_EMPTY");
  };
  const catalog=createCatalog({provider,sources,observeDirectory:()=>value=>{last=value;}});
  const read=(lookup=false)=>catalog.detail("hongguo",id,
    {metadataOnly:true,freshSeason:true,verifyIdentity:true,premiereLookup:lookup});
  await assert.rejects(read());
  assert.equal(rankCalls,0);
  await provider.premiereListings();
  const result=await read(true);
  assert.equal(result.premiere.origin,"rank");
  assert.equal(result.playable,false);
  assert.deepEqual([result.episodes,result.lines],[[],[]]);
  assert.equal(result.noSeasonTable,undefined);
  assert.equal(last,null);
  assert.equal((await read()).title,title);
  assert.equal(rankCalls,1);
  for(const code of ["EPISODE_NETWORK","EPISODE_PERMISSION"]){
    blocked=code;
    await assert.rejects(read(),{code});
  }
  blocked=null;
  previews=true;
  await assert.rejects(read(),{code:"EPISODE_CONFLICT"});
  previews=false;
  season=[{vod_id:id,season:2,vod_episodes:0,playable:false}];
  await assert.rejects(read(),{code:"EPISODE_CONFLICT"});
  season=[];
  backup=true;
  const playable=await read();
  assert.equal(playable.premiere,undefined);
  assert.equal(playable.episodes[0].id,other);
  assert.equal(last.id,id);
  backup=false;
  primary={bookId:id,entries:[{id:other,number:1}],rowCount:1,count:1};
  await assert.rejects(read(true),{code:"UPSTREAM_ERROR"}); // 前次缓存卡片不可作本次确认依据
  primary.bookTitle=title;
  const active=await read(true);
  assert.equal(active.premiere,undefined);
  assert.equal(active.title,title);
  assert.equal(active.episodes[0].id,other);
});

test("红果分享预约在服务重启后可按剧号复核，不必等候整榜；只认公开日期，不混同近名旧版",async t=>{
  const shareId="7000000000000000333";
  let requests=0,rankCalls=0;
  t.mock.method(globalThis,"fetch",async url=>{
    ++requests;
    assert.equal(url.hostname,"novelquickapp.com");
    const router={loaderData:{"video-remind-share_page":{
      linkParams:{schemeParams:{video_id:shareId,vs_id_type:"1",video_series_id:""}},
      pageData:{BaseResp:{StatusCode:0},video_detail_data:{
        title:title+"！第一季",series_subtitles:["64.2万人预约","预计1月3日上线"],
        series_episode_info:{episode_cnt:0,episode_total_cnt:0,series_status:1}
      }}
    }}};
    return new Response("<script>window._ROUTER_DATA="+JSON.stringify(router)+";</script>");
  });
  const index=createPremiereIndex(async()=>{rankCalls++;return board([]);});
  assert.equal(await index.find(shareId,title),null);
  assert.equal(requests,0);
  const first=await index.find(shareId,title,{lookup:true,fresh:true});
  assert.deepEqual(first.premiere,{status:"upcoming",releaseText:"预计1月3日上线",origin:"reminder"});
  assert.equal((await index.find(shareId,title)).playable,false);
  assert.equal(await index.find(shareId,"山海同归旧版"),null);
  assert.equal(requests,1);
  assert.equal(rankCalls,0);
});
