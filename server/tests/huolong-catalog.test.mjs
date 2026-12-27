import assert from "node:assert/strict";
import test from "node:test";
import { createHuolongCatalog } from "../sources/huolong-catalog.mjs";

const id = "mzc0034rxymihvg", other = "mzc003myy33dpfv";
const row = {
  title: "深宫蝶影", positive_trailer: "1", is_free: true, pay_status: "0", type_name: "动漫",
  new_pic_vt: "https://vcover-vt-pic.puui.qpic.cn/cover.jpg", description: "简介", video_num: "2",
  video_ids: ["f33810ascu7","v3381krpmez"], episode_all: "2", pay_for_knowledge_id: [],
  topic_info: {poi_info: [{poi_name:["国漫","3D动画"]},{poi_name:["国漫"]}]}
};
const listing = (ids,cursor) => ({
  modules:{normal:{cards:[{children_list:{poster_card:{cards:ids.map(cid=>({params:{cid}}))}}}]}},
  page_context:cursor,has_next_page:Boolean(cursor)
});
function fixture(fn) {
  const calls = [];
  const catalog = createHuolongCatalog(async (url, opts) => {
    const target = new URL(url);
    assert.equal(target.origin, "https://pbaccess.video.qq.com");
    assert.equal(opts.method, "POST");
    assert.equal(opts.redirect, "manual");
    assert.equal(opts.headers.Cookie, undefined);
    assert.equal(opts.headers.Authorization, undefined);
    const body = JSON.parse(opts.body);
    calls.push(body);
    return new Response(JSON.stringify({ret:0,data:fn(body)}));
  });
  return { catalog, calls };
}

test("火龙目录只接受整剧免费、已公开且分集完整的动画，拒绝预告和付费标记", async () => {
  let update = {};
  const { catalog, calls } = fixture(() => ({cover_infos:{[id]:{...row,...update}}}));
  assert.equal(await catalog.get("https://example.org"),null);
  assert.equal(calls.length,0);
  assert.deepEqual(await catalog.get(id), {
    id,title:row.title,cover:row.new_pic_vt,desc:"简介",tags:["国漫","3D动画"],vids:row.video_ids,finished:null
  });
  for (update of [
    {is_free:false}, {is_free:"1"}, {pay_status:"1"}, {pay_status_exchange:true}, {vip_ids:["f33810ascu7"]},
    {positive_trailer:"0"}, {title:"动漫预告片"}, {type_name:"电影"}, {episode_all:"3"}, {video_num:"1"},
    {video_ids:["v3381krpmez","v3381krpmez"]}, {video_ids:["f33810ascu7","url"]}, {cover_id:other}
  ]) assert.equal(await catalog.get(id),null,JSON.stringify(update));
  update={is_finished:true};
  assert.equal((await catalog.get(id)).finished,true);
});

test("火龙频道按真实游标分页，标题与视频 ID 保持关联，不重复展示上一页内容", async () => {
  const { catalog,calls }=fixture(body=>{
    if (body.cids) return {cover_infos:{[id]:row,[other]:{...row,title:"另一部"}}};
    assert.equal(body.page_params.filter_params,"itype=4");
    return listing(body.page_context ? [id,other] : [id,id],{offset:"1"});
  });
  const first=await catalog.list("itype-4",1);
  assert.equal(first.hasMore,true);
  assert.deepEqual(first.items.map(x=>x.id),[id]);
  const second=await catalog.list("itype-4",2);
  assert.equal(second.hasMore,false);
  assert.deepEqual(second.items.map(x=>x.id),[other]);
  assert.deepEqual(calls[2].page_context,{offset:"1"});
  assert.deepEqual(await catalog.list("itype-4",3),{items:[],hasMore:false});
  await assert.rejects(catalog.list("unknown"),{code:"BAD_INPUT"});
  assert.equal(calls.length,4);
});

test("火龙搜索过滤无关长视频，并在综合搜索漏项时从最新片单补充，重新核实免费资格", async () => {
  let free=true;
  const { catalog }=fixture(body=>{
    if (body.cids) return {cover_infos:{[id]:{...row,is_free:free},[other]:{...row,title:"其他"}}};
    if (body.query) return {areaBoxList:[{itemList:[{doc:{id:other,dataType:2}}]}]};
    assert.equal(body.page_params.filter_params,"sort=71");
    return listing([id]);
  });
  const first=await catalog.search("深宫");
  assert.deepEqual(first.items.map(x=>x.id),[id]);
  free=false;
  assert.equal((await catalog.search("深宫")).items.length,0);
});

test("火龙目录不接受错误响应和假分页", async () => {
  const {catalog}=fixture(()=>({errcode:1,modules:{}}));
  await assert.rejects(catalog.list("new",1),{code:"UPSTREAM"});
  const http=createHuolongCatalog(async()=>new Response("denied",{status:403}));
  await assert.rejects(http.get(id),{code:"UPSTREAM"});
});
