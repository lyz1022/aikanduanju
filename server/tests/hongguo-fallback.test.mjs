import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { tmpdir } from "node:os";
import path from "node:path";

const script=fs.readFileSync(new URL("../vendor/hongguo.series.patch.js",import.meta.url),"utf8");
const sid="1000000000000000001",other="1000000000000000002";
const video=n=>({vid:"200000000000000000"+n,vid_index:n});
const complete={series_id_str:sid,episode_cnt:3,video_list:[video(1),video(3)]};
function parse(video_data){
  const ctx={APP_DEVICE:{},str:v=>String(v??""),cleanUrl:v=>v,
    post:async()=>({code:0,data:{video_data}})};
  vm.runInNewContext(script+"\nhgSignedPost=post;this.read=appSeriesDetail",ctx);
  return ctx.read(sid,{cdid:"fixture"});
}

test("备用详情只认原剧号、唯一视频 ID 和明确序号，已证实的缺口不压紧",async()=>{
  const result=await parse({...complete,video_list:[video(3),video(1)]});
  assert.deepEqual(Array.from(result.episodes,e=>e.number),[1,3]);
  for(const patch of [{series_id_str:other},{series_id_str:undefined},{series_id:other},
    {video_list:[video(1),video(1)]},{video_list:[video(1),{...video(2),vid_index:1}]},
    {video_list:[video(1),{vid:video(2).vid}]},{video_list:[video(1),{...video(2),vid_index:"2x"}]},
    {video_list:[video(1),{vid:"bad",vid_index:2}]},{episode_cnt:2}]){
    await assert.rejects(parse({...complete,...patch}),/DIRECTORY_NUMBER_CONFLICT/);
  }
});

test("备用详情重复 ID 必须返回受控冲突",async()=>{
  await assert.rejects(parse({...complete,video_list:[video(1),video(1)]}),/DIRECTORY_NUMBER_CONFLICT/);
});

test("两路正式目录不可用时，匿名预览不能作为正式分集返回，归属错误也不可回填请求剧号",async t=>{
  const dir=fs.mkdtempSync(path.join(tmpdir(),"hg-fallback-"));
  const env={DATA_DIR:dir,HONGGUO_DEVICE_ID:"12345678901",HONGGUO_INSTALL_ID:"12345678902"};
  const before=Object.fromEntries(Object.keys(env).map(k=>[k,process.env[k]]));
  Object.assign(process.env,env);
  t.after(()=>{
    for(const [k,v] of Object.entries(before))if(v===undefined)delete process.env[k];else process.env[k]=v;
    fs.rmSync(dir,{recursive:true,force:true});
  });
  const {provider,vendor}=await import("../provider.mjs?synthetic-fallback");
  vendor.appSeriesDirectory=async()=>{throw Error("offline")};
  vendor.appSeriesDetail=async()=>{throw Error("offline")};
  vendor.webSeriesVidList=async()=>({vidList:[]});
  vendor.itemToCard=()=>({});
  vendor.routerData=async()=>({loaderData:{detail_page:{seriesDetail:{series_id:sid,vid_list:["v1_"+"x".repeat(24)]}}}});
  const read=()=>provider.detail(sid,{freshSeason:true});
  await assert.rejects(read(),{code:"EPISODE_CONFLICT"});
  for(const code of ["EPISODE_NETWORK","EPISODE_PERMISSION"]){
    vendor.appSeriesDetail=async()=>{throw Object.assign(Error("offline"),{code})};
    await assert.rejects(read(),{code});
  }
  vendor.appSeriesDetail=async()=>({...await parse(complete),series_id:other});
  await assert.rejects(read(),{code:"EPISODE_CONFLICT"});
  vendor.appSeriesDetail=async()=>parse(complete);
  const ok=await read();
  assert.equal(ok.directoryTotal,3);
  assert.deepEqual(Array.from(ok.episodes,e=>e.number),[1,3]);
});
