import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { createCovers } from "../covers.mjs";
import { allowedFile, pageUrl, discoverPosterURLs } from "../poster-browser.mjs";
import { createServer } from "../http.mjs";
import { SourceManager } from "../sources/manager.mjs";

const builtin = id => ({ id, builtin: true });
const fake = { get: builtin };
const poster = Buffer.from([255, 216, 255, 1]);
function record(store, source, id, path = "/ai-duanju/") {
  return store.attach(builtin(source), { id, title:"示例", cover:"" }, { vod_cover_page: path });
}

test("封面按页并发合并、按来源和剧号隔离，无关 ID 不入当前卡片", async () => {
  let n = 0;
  const store = createCovers(fake, async (source, path, emit) => {
    n++;
    await Promise.resolve();
    if (source === "huangguo") {
      emit("2", poster);
      emit("1", poster);
    }
  });
  assert.equal(record(store,"huangguo","1").cover, "/api/cover?source=huangguo&id=1");
  record(store,"huangguo","2");
  record(store,"huangtao","1");
  const pending = ["1","1","2"].map(id => store.get("huangguo",id));
  for (const result of await Promise.all(pending)) assert.equal(result.jpeg, poster);
  assert.equal(n, 1);
  await store.get("huangguo","1");
  assert.equal(n, 1);
  await assert.rejects(store.get("huangtao","1"), { code:"NOT_FOUND" });
  store.clear();
  await store.get("huangguo","2");
  assert.equal(n, 3);
});

test("未命中缓存的旧收藏仅用同站同 ID 详情查询，缺图不缓存", async () => {
  let rendered = 0;
  const store = createCovers({ get: builtin, runtime: () => ({
    call: async () => ({list:[{vod_id:"3",vod_name:"短剧"}]})
  })}, async (source,path,emit) => {
    assert.equal(path, "/search/video/" + encodeURIComponent("短剧") + "/");
    if (++rendered === 2) emit("3", poster);
  });
  await assert.rejects(store.get("huangguo","2"),{code:"NOT_FOUND"});
  await assert.rejects(store.get("huangguo","3"),{code:"NOT_FOUND"});
  assert.equal((await store.get("huangguo","3")).jpeg, poster);
  assert.equal(rendered,2);
});

test("只加载固定来源的公开目录、同站资源与图床，拒绝任意 URL、媒体及非内置源", async () => {
  const doc = new URL(pageUrl("huangguo","/ranks/hot/"));
  for (const path of ["//example.org", "/static/", "/api/play/", "/search/video/../", "/admin/", "/ai-duanju/?q=a"]) {
    assert.equal(pageUrl("huangguo",path),"");
  }
  assert.equal(pageUrl("other","/"),"");
  assert.equal(allowedFile(doc,"document",doc), true);
  assert.equal(allowedFile(new URL("/static/js/main.js",doc),"script",doc),true);
  assert.equal(allowedFile(new URL("https://new2.hfdqcn.cn/a.jpeg"),"fetch",doc),true);
  for (const host of ["new2.xafakw.cn","pic.xafakw.cn"]) {
    const file=new URL("https://"+host+"/path/a.webp?size=1");
    assert.equal(allowedFile(file,"fetch",doc),true);
    assert.equal(allowedFile(file,"script",doc),false);
    assert.equal(allowedFile(new URL("https://"+host+".example.org/a.jpg"),"fetch",doc),false);
    assert.equal(allowedFile(new URL("https://"+host+":444/a.jpg"),"image",doc),false);
  }
  for (const url of ["https://new2.xafakw.cn/a.mp4","https://other.xafakw.cn/a.jpg","https://new2.hfdqcn.cn/a.mp4","https://pic.hfdqcn.cn.other.com/a.jpg","http://127.0.0.1/a.jpg"]) {
    assert.equal(allowedFile(new URL(url),"fetch",doc),false);
  }
  const store = createCovers({ get: () => ({builtin:false}) });
  await assert.rejects(store.get("huangguo","3"),{code:"NOT_FOUND"});
  await assert.rejects(store.get("huangguo","../"),{code:"BAD_INPUT"});
  await assert.rejects(createCovers(fake).get("niuniu","1"),{code:"BAD_INPUT"});
  const third = { id:"3", cover:"" };
  assert.equal(store.attach({ id:"huangguo", builtin:false }, third, {}).cover,"");
});

test("黄果图床自动探测只授权同一公开目录的精确图片地址", () => {
  const doc = new URL(pageUrl("huangguo", "/ai-duanju/"));
  const one = "https://pic.bnghgs.cn/path/a.jpg?auth_key=test_42";
  const two = "https://pic.bnghgs.cn/path/b.png";
  const webp = "https://new2.bnghgs.cn/path/a.jpg.webp";
  const config = 'define({"webp":{"enabled":true,"base":"https://new2.bnghgs.cn","hosts":["pic.bnghgs.cn","pic.other.cn"]}});';
  const rows = [["1",one],["2",two]];
  const allowed = discoverPosterURLs("huangguo",doc,rows,config);
  for (const url of [one,two,webp]) {
    for (const type of ["image","fetch","xhr"]) assert.equal(allowedFile(new URL(url),type,doc,allowed),true);
    for (const type of ["script","document","stylesheet","media"]) assert.equal(allowedFile(new URL(url),type,doc,allowed),false);
    assert.equal(allowedFile(new URL(url),"fetch",doc),false);
  }
  for (const url of ["http://pic.bnghgs.cn/path/a.jpg", "https://pic.bnghgs.cn:444/path/a.jpg",
    "https://pic.bnghgs.cn/path/a.jpg", one+"x", "https://pic.bnghgs.cn/path/other.jpg",
    "https://new2.bnghgs.cn/path/other.jpg.webp",webp+"?x=1","https://pic.other.cn/path/a.jpg"]) {
    assert.equal(allowedFile(new URL(url),"fetch",doc,allowed),false);
  }
  assert.equal(discoverPosterURLs("huangtao",doc,rows,config).size,0);
  const tao = new URL(pageUrl("huangtao","/ai-duanju/","https://thu.sezbfidww.cc"));
  const images = discoverPosterURLs("huangtao",tao,rows,config);
  assert.deepEqual(images,allowed);
  assert.equal(allowedFile(new URL(one+"x"),"fetch",tao,images),false);
  assert.equal(allowedFile(new URL(one),"fetch",tao,images),true);
  assert.equal(discoverPosterURLs("huangtao",tao,[rows[0]]).size,0);
  assert.equal(discoverPosterURLs("huangguo",new URL("https://example.org/ai-duanju/"),rows,config).size,0);
  for (const bad of [config+"evil()",config.replace("new2.bnghgs.cn","new2.other.cn"),
    config.replace("https://new2","http://new2"),config.replace("new2.bnghgs.cn","new2.bnghgs.cn:443"),
    config.replace("new2.bnghgs.cn","user@new2.bnghgs.cn"),config.replace("new2.bnghgs.cn","new2.bnghgs.cn/path")]) {
    const actual=discoverPosterURLs("huangguo",doc,rows,bad);
    assert.equal(actual.has(one),true);assert.equal(actual.has(webp),false);
  }
  assert.equal(discoverPosterURLs("huangguo",doc,[rows[0]],config).has(one),true);
  assert.equal(discoverPosterURLs("huangguo",doc,[rows[0]],"").size,0);
  assert.equal(discoverPosterURLs("huangguo",doc,[rows[0],["2",one]],"").size,0);
  assert.equal(discoverPosterURLs("huangguo",doc,rows,"").has(one),true);
  assert.equal(discoverPosterURLs("huangguo",doc,rows,"").has(webp),false);
  assert.equal(discoverPosterURLs("huangguo",doc,[rows[0],["1",two]],config).size,0);
  for (const bad of ["https://pic.example.cn/a/../b.jpg","https://pic.example.cn/a/%2f.jpg",
    "https://pic.example.cn/a.jpg?next=evil","https://pic.example.cn/a.jpg?auth_key=a&auth_key=b",
    "https://user@pic.example.cn/a.jpg","https://pic.example.cn/a.jpg#frag","https://pic.example.cn/a.mp4",
    "https://pic.example.cn:443/a.jpg","https://pic.example.cn.evil/a.jpg","https://127.0.0.1/a.jpg"]) {
    assert.equal(discoverPosterURLs("huangguo",doc,[["1",bad],["2",bad]],config).size,0);
  }
  assert.equal(discoverPosterURLs("huangguo",doc,Array.from({length:97},(_,i)=>[String(i+1),one]),config).size,0);
  assert.equal(discoverPosterURLs("huangguo",doc,Array.from({length:5},(_,i)=>[String(i+1),"https://pic.host"+i+".cn/a.jpg"]),config).size,0);
  const moved=discoverPosterURLs("huangguo",doc,[["1","https://pic.moving.cn/a.jpg"],["2","https://pic.moving.cn/b.jpg"]],"");
  assert.equal(moved.has("https://pic.moving.cn/a.jpg"),true);
});

test("封面 API 校验站点口令，归档来源不能触发取图、重定向或泄露口令", async t => {
  const requests = [];
  const sources = { get: id => ["huangguo","huangtao"].includes(id) ? builtin(id) : null };
  const store = createCovers(sources, async (source, path, emit) => {
    requests.push(source);
    emit("1", poster);
  });
  record(store, "huangguo", "1");
  const href = "https://fixture.invalid/poster.jpeg";
  const catalog = {cover: (source,id) => source === "huangtao" ? {href} : store.get(source,id)};
  const server = createServer({provider:{},sources,catalog,webDir:process.cwd(),token:"local-test"});
  await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const url = "http://127.0.0.1:" + server.address().port + "/api/cover?id=1&source=";
  assert.equal((await fetch(url+"huangguo")).status,401);
  const blocked = await fetch(url+"niuniu&at=local-test",{redirect:"manual"});
  assert.equal(blocked.status,400);
  assert.equal(blocked.headers.get("location"), null);
  assert.doesNotMatch(await blocked.text(), /local-test/);
  assert.deepEqual(requests, []);
  const response = await fetch(url+"huangguo&at=local-test",{redirect:"manual"});
  assert.equal(response.status,200);
  assert.equal(response.headers.get("referrer-policy"),"no-referrer");
  assert.deepEqual(Buffer.from(await response.arrayBuffer()),poster);
  assert.deepEqual(requests, ["huangguo"]);
  const redirect = await fetch(url+"huangtao&at=local-test",{redirect:"manual"});
  assert.equal(redirect.status,302);
  assert.equal(redirect.headers.get("location"),href);
  assert.equal(redirect.headers.get("referrer-policy"),"no-referrer");
});

test("普通来源稳定排在 18+ 之前，全部源置顶，首次进入选中红果，刷新菜单保留当页选择", async () => {
  const registry = new Map([["hongguo","红果短剧"],["huangguo","黄果（18+）"],["hema","河马剧场"],["huangtao","黄桃（18+）"]]
    .map(([id,name])=>[id,{id,name,builtin:true}]));
  const data=SourceManager.prototype.list.call({registry, readState:()=>({}),activeId:"huangtao"});
  assert.deepEqual(data.sources.map(s=>s.id),["hongguo","hema","huangguo","huangtao"]);
  const js=readFileSync(new URL("../../web/app.js",import.meta.url),"utf8");
  const options=[];
  const select={set textContent(_){options.length=0;},appendChild:o=>options.push(o),insertBefore:o=>options.unshift(o)};
  const ctx={api:async()=>data,$:()=>select,state:{},document:{documentElement:{dataset:{},classList:{toggle(){}}},createElement:()=>({})},sourceLabel:id=>id,syncSourceLabel(){}};
  vm.runInNewContext(js.slice(js.indexOf("function accountsOnly()"),js.indexOf("function syncSourceLabel()")),ctx);
  await ctx.loadSources();
  assert.deepEqual(options.map(o=>o.value),["__all","hongguo","hema","huangguo","huangtao"]);
  assert.equal(select.value,"hongguo");
  ctx.state.source="hema";
  await ctx.loadSources();
  assert.equal(select.value,"hema");
  ctx.document.documentElement.dataset.accountOnly='true';
  ctx.api=async()=>({sources:[{id:'hema',name:'河马剧场'}],active:'hongguo'});
  ctx.state.source='hongguo';
  await ctx.loadSources();
  assert.equal(select.value,'hema');
  assert.deepEqual(options.map(o=>o.value),['__all','hema']);
  ctx.api=async()=>({sources:[]});
  await ctx.loadSources();
  assert.equal(ctx.state.source,'');
  assert.equal(options.length,0);
});
