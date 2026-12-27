import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFileSync } from "node:fs";

const code = readFileSync(new URL("../../sources/builtin/haokan.js", import.meta.url), "utf8");
const id = "18446744073709551614";
const vids = Array.from({ length: 10 }, (_, i) => "943821166108390902" + i);
const base = "https://vd3.bdstatic.com/media/";
function sample() {
  const row = { playlet_id:id, playlet_title:"短剧样片", playlet_poster:"https://pic.rmb.bdstatic.com/a.jpg",
    episodes_num:vids.length, is_end:1, progress_vid:vids[0], playlet_type:"2", description:"简介", vid_list:[...vids] };
  const overrides = {};
  const fetch = async (url, opts) => {
    assert.equal(new URL(url).hostname, "sv.baidu.com");
    const body = new URLSearchParams(opts.body);
    let data;
    function ok(data) { return {status:0,data}; }
    if (url.endsWith("playletTagsFeed")) data = ok({list:[row,{...row,playlet_id:"12",playlet_type:"3"}],has_more:1});
    else if (body.has("video/commonlist")) data = {"video/commonlist":ok({results:[{content:{vid:vids[0]}}]})};
    else if (url.endsWith("/detail")) data = ok(row);
    else if (url.endsWith("getPlayletInfo")) data = ok({is_free:body.get("vid")!==overrides.locked,
      playLetType:"2",playlet_video_num:10});
    else if (body.has("video/relate")) {
      const vid = new URLSearchParams(body.get("video/relate")).get("vid");
      data = {"video/relate":ok({cur_video:{vid,video_collection_id:id,location_index:vids.indexOf(vid),
        video_collection_item_count_int:10,playlet_type:"0",playlet_unlock:true,
        download_info:{video_unable_download:0,download_url:base+"download"},
        clarityUrl:[{rank:2,url:base+"720"},{rank:3,url:base+"1080"}],...overrides.video}})};
    } else assert.fail("未知请求");
    return {ok:true,text:async()=>JSON.stringify(data)};
  };
  const spider = vm.runInNewContext(code+"\nspider", {fetch});
  return {spider,row,overrides};
}

test("好看保留长 ID、分类、完结证据，忽略受限卡片与不完整目录", async () => {
  const {spider,row} = sample();
  delete row.is_end;
  assert.equal((await spider.detail(id)).list[0].vod_finished,null);
  row.is_end=1;
  const page = await spider.category("2013",1);
  assert.equal(page.list.length,1);
  assert.equal(page.list[0].tags[0],"都市");
  const d = (await spider.detail(id)).list[0];
  assert.equal(d.vod_finished,true);
  assert.equal(d.vod_play_url.split("#")[9],"第10集$"+id+":"+vids[9]);
  row.vid_list[9] = vids[0];
  await assert.rejects(spider.detail(id),/不完整/);
});

test("好看分批检查首尾和中间的锁集，禁止串剧、错集和下载受限内容", async () => {
  const {spider,overrides} = sample();
  overrides.locked = vids[4];
  const a = await spider.availability(id,0), b = await spider.availability(id,8);
  assert.equal(a.checked,8);
  assert.equal(b.checked,10);
  assert.deepEqual([...a.unavailable],[5]);
  assert.equal((await spider.play("",id+":"+vids[4])).url,undefined);
  const key = id+":"+vids[9];
  assert.equal((await spider.play("",key)).url,base+"1080");
  for (const video of [{video_collection_id:"12"},{location_index:4},{vid:vids[1]},{playlet_unlock:false},
    {download_info:{video_unable_download:1,download_url:base+"disabled"}},
    {download_info:{video_unable_download:0,download_url:"https://vd3.bdstatic.com.example.org/x"}}]) {
    overrides.video = video;
    assert.equal((await spider.play("",key)).url,undefined);
  }
  overrides.video = {clarityUrl:[]};
  assert.equal((await spider.play("",key)).url,base+"download");
  assert.equal((await spider.play("","https://example.org")).url,undefined);
});

test("整剧检查先确认分集身份与下载资格，取消后不再请求下一批", async () => {
  const app = readFileSync(new URL("../../web/app.js", import.meta.url),"utf8");
  const block = app.slice(app.indexOf("async function checkHaokan("),app.indexOf("function submitDownload("));
  const d = {id, episodes:vids.map(v=>({id:id+":"+v}))};
  let active = true;
  const calls = [];
  const ctx = vm.createContext({api:async (_, {offset})=>{
    calls.push(offset);
    const ids = d.episodes.slice(offset,offset+8).map(e=>e.id);
    return {checked:offset+ids.length,ids,unavailable:[],total:vids.length};
  }});
  vm.runInContext(block,ctx);
  const check = () => ctx.checkHaokan(d,()=>active,()=>{});
  await check();
  assert.deepEqual(calls,[0,8]);
  const original = ctx.api;
  ctx.api = async (...args) => ({...await original(...args),unavailable:[3]});
  await assert.rejects(check(),/第 3 集/);
  ctx.api = async (...args) => ({...await original(...args),total:11});
  await assert.rejects(check(),/目录有变化/);
  ctx.api = async (...args) => {active=false;return original(...args);};
  await assert.rejects(check(),/取消/);
  assert.deepEqual(calls,[0,8,0,0,0]);
});
