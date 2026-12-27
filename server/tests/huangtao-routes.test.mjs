// 模拟两个官方发布入口及候选线路。所有源请求均在进程间通信边界拦截。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { SourceRuntime, validateMeta } from "../sources/runtime.mjs";

const file = new URL("../../sources/builtin/huangtao.js", import.meta.url);
const code = readFileSync(file, "utf8");
const announcement = "https://aihuangdou.com/go-home/";
const publisher = "https://huangtaodj.pages.dev/";
const source = publisher + "publish.js?20240903";
const host = "1a6e42.amfbqomlyj.cc";
const site = "https://" + host;
const page = (url, body) => '<link rel="canonical" href="' + url + '">' + body;

function fixture(t, responses) {
  const { meta, problems } = validateMeta(code);
  assert.deepEqual(problems, []);
  const rt = new SourceRuntime({ code, meta, file: file.pathname });
  t.after(() => rt.dispose());
  const calls = [];
  rt.handleFetch = ({ id, payload }) => {
    calls.push(payload);
    const value = responses[payload.url];
    const result = typeof value === "string"
      ? { ok: true, status: 200, text: value, url: payload.url }
      : { ok: false, status: 503, url: payload.url, ...value };
    rt.worker.send({ type: "fetch-result", id, ok: true, result });
  };
  t.after(() => assert.ok(calls.every(c => c.redirect === "manual")));
  return { rt, calls };
}

const card = (name, label = "最新地址01") => `
  <div class="homeway-line" data-direct-prefix-card="${name.split(".").slice(1).join(".")}" data-direct-prefix-host="${name}">
    <div class="homeway-line-head"><b>${label}</b><span>极速</span></div>
    <a class="homeway-addr-link" href="https://${name}"><code>${name}</code></a>
    <div class="homeway-line-actions"><a class="button small primary" href="https://${name}">立即进入</a></div>
  </div>`;
const official = body => page(announcement, '<div class="homeway-lines">' + body + "</div>");
const landing = '<title>黄桃短剧|最新地址|最新可用地址</title>' +
  '<script type="text/javascript" src="publish.js?20240903"></script>';
const data = `var subdomains = [
  'thu', // 发布页的前缀列表
];
var urls=[
  'sezbfidww.cc',
  'fqbsvqpl.cc',
];
var foreverUrls = ['https://aihuangdou.com'];
throw new Error("不能执行发布脚本");`;

test("黄桃线路 · 主站卡片去重，拒绝地址与显示文字、按钮或主机不一致的卡片", async t => {
  const body = card(host) + card(host, "最新地址02") + card(host, "最新地址03") +
    card("foo.example.cc").replace("<code>foo", "<code>bar") +
    card("bar.example.cc").replace('href="https://bar', 'href="https://foo') +
    card("abc.example.cc").replace('host="abc.', 'host="def.') +
    card("def.example.cc").replace('href="https://def.example.cc">立即进入', 'href="https://abc.example.cc">立即进入') +
    '<a class="homeway-addr-link" href="https://xyz.example.cc">其他链接</a>';
  const { rt } = fixture(t, { [announcement]: official(body) });
  const urls = await rt.call("officialRoutes");
  assert.deepEqual(urls, [site]);
});

test("黄桃线路 · 主站不可达时独立发布页仍可用，只读取域名和前缀数组", async t => {
  const { rt, calls } = fixture(t, { [publisher]: landing, [source]: data });
  const urls = await rt.call("officialRoutes");
  assert.deepEqual(urls, ["https://thu.sezbfidww.cc", "https://thu.fqbsvqpl.cc"]);
  assert.ok(calls.every(c => c.method === "GET" && [announcement, publisher, source].includes(c.url)));
});

test("黄桃线路 · 主站与独立发布页候选按来源顺序合并并去重", async t => {
  const { rt } = fixture(t, {
    [announcement]: official(card(host) + card("thu.sezbfidww.cc", "备用地址 02")),
    [publisher]: landing, [source]: data
  });
  assert.deepEqual(await rt.call("officialRoutes"), [site, "https://thu.sezbfidww.cc", "https://thu.fqbsvqpl.cc"]);
});

test("黄桃线路 · 忽略错误 canonical 与跨站脚本，不请求其中的链接", async t => {
  const { rt, calls } = fixture(t, {
    [announcement]: page("https://aihuangdou.com/", card(host)),
    [publisher]: landing.replace("publish.js?", "https://other.example.org/publish.js?")
  });
  const urls = await rt.call("officialRoutes");
  assert.deepEqual(urls, []);
  assert.ok(calls.every(c => [announcement, publisher].includes(c.url)));
});

test("黄桃线路 · 两个发布入口独立处理，脚本中的表达式不作为域名", async t => {
  const { rt } = fixture(t, {
    [announcement]: official(card(host)),
    [publisher]: landing,
    [source]: data.replace("'sezbfidww.cc'", "'sezbf' + 'idww.cc'")
  });
  const urls = await rt.call("officialRoutes");
  assert.ok(urls.includes(site));
  assert.ok(!urls.some(url => url.endsWith(".sezbfidww.cc")));
});

const channel = site + "/ai-duanju/";
const detail = site + "/drama/23/";
const playback = site + "/api/videos/23/episodes/1/playback";
const url = "https://yd-ymwq-hls.bustvg.cn/main.m3u8";
const stream = { id: "23", n: 1, mode: 1, manifest_method: "GET", cdn: { m3u8Enabled: true }, src: url, streams: { main: url } };
const reply = d => JSON.stringify({ status: 1, data: d });
const sample = {
  [channel]: page(channel, '<div class="drama-grid"><article class="drama-card"><a class="poster-link" href="/drama/23/"></a>' +
    '<h3>示例</h3><span class="eps-flag">更新中 · 2集</span></article></div>'),
  [detail]: page(detail, '<div class="detail-top"><h1>示例</h1><span class="detail-cover-status">更新至 2 集</span></div>' +
    '<div id="nineEpisodeGrid" data-total="2"><a href="/video/23/"><b>1</b></a></div>'),
  [playback]: reply(stream)
};
const probe = rt => rt.call("via", [site, "probe", []]);

test("黄桃线路 · 同一候选站点验证目录、详情和首个公开分集", async t => {
  const { rt, calls } = fixture(t, sample);
  assert.equal((await probe(rt)).url, url);
  assert.deepEqual(calls.map(c => [c.url, c.method]), [[channel, "GET"], [detail, "GET"], [playback, "POST"]]);
  assert.equal(calls[2].body, "{}");
});

test("黄桃线路 · 详情剧名、剧号不符或分集未开放时不请求播放地址", async t => {
  const pages = { ...sample };
  const { rt, calls } = fixture(t, pages);
  for (const body of [sample[detail].replace("示例", "错剧"), sample[detail].replace("/video/23/", "/video/24/"),
    sample[detail].replace("<a href=", "<a data-locked=1 href=")]) {
    pages[detail] = body;
    await assert.rejects(probe(rt));
  }
  assert.ok(calls.every(c => c.method === "GET"));
});

test("黄桃线路 · 拒绝错误剧号、错集、受限及预览流，失败的播放 POST 不重发", async t => {
  const pages = { ...sample };
  const { rt, calls } = fixture(t, pages);
  const changes = [{ id: "24" }, { n: 2 }, { vip: true }, { is_preview: true }, { streams: { preview: url } }];
  for (const change of changes) {
    pages[playback] = reply({ ...stream, ...change });
    await assert.rejects(probe(rt));
  }
  delete pages[playback];
  await assert.rejects(probe(rt));
  assert.equal(calls.filter(c => c.method === "POST").length, changes.length + 1);
});

test("黄桃线路 · 主站故障时从独立页切换，备用站失效时复测主站，海报跟随选线", async t => {
  const { OfficialRouteRuntime, officialSites } = await import("../sources/official-routes.mjs");
  const { pageUrl } = await import("../poster-browser.mjs");
  const rt = new OfficialRouteRuntime({ code, meta: { id: "huangtao" }, file: file.pathname });
  t.after(() => rt.dispose());
  const alt = "https://thu.sezbfidww.cc";
  const main = officialSites.huangtao;
  const seen = [];
  const responses = { [publisher]: landing, [source]: data };
  rt.handleFetch = ({ id, payload }) => {
    seen.push(payload.url);
    const url = payload.url;
    const text = responses[url] || (url === alt + "/drama/23/" ? sample[detail].replace(site, alt) : "");
    rt.worker.send({ type: "fetch-result", id, ok: true, result: { ok: !!text, status: text ? 200 : 503, text, url } });
  };
  rt.probe = async candidate => candidate === alt;
  const d = await rt.call("detail", ["23"]);
  assert.equal(d.list[0].vod_id, "23");
  assert.equal(rt.site, alt);
  assert.equal(pageUrl("huangtao", "/ai-duanju/", rt.site), alt + "/ai-duanju/");
  assert.equal(seen.filter(url => url === publisher).length, 1);
  rt.probe = async candidate => candidate === main;
  rt.nextCheck = 0;
  assert.equal(await rt.checkRoutes(), true);
  assert.equal(rt.site, main);
  assert.equal(seen.filter(url => url === publisher).length, 1);
});

test("黄桃线路 · 双发布页均网络失败才取已核对的官方候选，切换仍需独立实测", async t => {
  const { OfficialRouteRuntime, officialSites } = await import("../sources/official-routes.mjs");
  const rt = new OfficialRouteRuntime({ code, meta: { id: "huangtao" }, file: file.pathname });
  t.after(() => rt.dispose());
  rt.handleFetch = ({ id }) => rt.worker.send({type:"fetch-result", id, ok:false,
    error:{code:"TIMEOUT",message:"timeout"}});
  const seen = [];
  rt.probe = async addr => {seen.push(addr);return false;};
  assert.equal(await rt.checkRoutes(), false);
  assert.equal(rt.site, officialSites.huangtao);
  assert.deepEqual(seen, [officialSites.huangtao, "https://80b43f.ddlyhntpnlk.cc",
    "https://thu.sezbfidww.cc", "https://thu.fqbsvqpl.cc"]);
  rt.nextCheck = 0;
  rt.probe = async addr => addr === seen[2];
  assert.equal(await rt.checkRoutes(), true);
  assert.equal(rt.site, seen[2]);
});

test("黄桃线路 · 有正常发布结果时不混入旧域名，两个入口明确拒绝时不切线", async t => {
  const {rt}=fixture(t,{[announcement]:{status:403},[publisher]:{status:403}});
  assert.deepEqual(await rt.call("officialRoutes"),[]);
});

test("黄桃线路 · 解析超时后只延后复测网络失败候选，共用检查，跳过错误目录",async t=>{
  const { OfficialRouteRuntime, officialSites } = await import("../sources/official-routes.mjs");
  const rt = new OfficialRouteRuntime({ code, meta: { id:"huangtao" }, file:file.pathname });
  t.after(()=>rt.dispose());
  const calls=[];
  const alt="https://thu.fqbsvqpl.cc";
  let released=false, waited=0;
  rt.waitForLookups=async()=>{waited++;released=true};
  rt.handleFetch=({id,payload})=>{
    const url=payload.url;
    if(url.endsWith("/ai-duanju/"))calls.push(new URL(url).origin);
    if(url.startsWith("https://thu.sezbfidww.cc")) {
      return rt.worker.send({ type:"fetch-result",id,ok:true,result:{ok:true,status:200,text:"错误页面",url} });
    }
    rt.worker.send({type:"fetch-result",id,ok:false,error:{code:"TIMEOUT",message:"timeout"}});
  };
  const probe=rt.probe.bind(rt);
  rt.probe=async (host,retry)=>{
    if(released&&host===alt){calls.push(host);return true}
    return probe(host,retry);
  };
  assert.deepEqual(await Promise.all([rt.checkRoutes(),rt.checkRoutes()]),[true,true]);
  assert.equal(waited,1);
  assert.equal(rt.site,alt);
  assert.deepEqual(calls,[officialSites.huangtao,"https://80b43f.ddlyhntpnlk.cc","https://thu.sezbfidww.cc",alt,
    "https://80b43f.ddlyhntpnlk.cc",alt]);
});
