// 在 Hongguo Web 的源沙箱和目录层中验证，模拟公开 HTML，不访问外网。
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { SourceRuntime, validateMeta } from "../sources/runtime.mjs";
import { createCatalog } from "../catalog.mjs";

const file = new URL("../../sources/builtin/huangguo.js", import.meta.url);
const code = readFileSync(file, "utf8");
const site = "https://d99c8.fsiczmhnrk.cc";
const card = id => '<div class="hg-drama-card"><a class="hg-drama-card__cover-link" href="/video/' + id +
  '/"></a><h2 class="hg-drama-card__title"><a>测试 &amp; 示例</a></h2>' +
  '<span class="hg-drama-card__episode">更新至3集</span></div>';
const channel = (panel, id, pages) => '<div class="hg-card-grid" data-channel-panel="' + panel + '">' +
  card(id) + card(id) + '</div><div class="hg-channel-pager" data-channel-panel="' + panel +
  '"><b class="hg-pager__jump" data-pages="' + pages + '"></b></div>';
const ranking = n => `<div class="hg-rank-item">
  <span class="hg-rank-num"><i class="hg-rank-num__top">TOP</i>0${n}</span><a class="hg-rank-item__cover" href="/video/${100 + n}/">
  <img src="/static/web/images/cover-placeholder.png" data-src="https://example.com/poster.jpeg"></a>
  <span class="hg-rank-item__ep">全12集</span><h3 class="hg-rank-item__title">示例${n}</h3>
  <div class="hg-rank-item__tags"><a>都市</a><a>职场</a></div><span class="hg-rank-item__score">9.4分</span>
  <p class="hg-rank-item__desc">剧情 &amp; 简介</p><div class="hg-rank-item__heat-value">1000</div>
</div>`;
const board = card(99) + '<div class="hg-rank-list">' + [1, 1, 3, 4, 5, 6, 7, 8].map(ranking).join("") + '</div>';

function fixture(t, responses) {
  const { meta, problems } = validateMeta(code);
  assert.deepEqual(problems, []);
  assert.equal(meta.id, "huangguo");
  const rt = new SourceRuntime({ code, meta, file: file.pathname });
  t.after(() => rt.dispose());
  const calls = [], requests = [];
  rt.handleFetch = ({ id, payload }) => {
    const url = new URL(payload.url);
    assert.equal(url.origin, site);
    calls.push(url.pathname + url.search);
    requests.push(payload);
    const next = responses.shift();
    if (next?.error) return rt.worker.send({ type: "fetch-result", id, ok: false, error: next.error });
    const result = { status: 200, ok: true, url: payload.url, ...next };
    rt.worker.send({ type: "fetch-result", id, ok: true, result });
  };
  const catalog = createCatalog({ provider: {}, sources: { get: () => ({ ...meta, builtin: true }), runtime: () => rt } });
  return { rt, calls, catalog, requests };
}

test("黄果 · 分类及翻页只使用对应面板，排除推荐、重复和外站链接", async (t) => {
  const text = card(99) + channel("latest", 77, 7) + channel("hot", 33, 2);
  const { rt, calls } = fixture(t, [{ text }, { text: board }, { text }, { text: channel("drama", 11, 1) }]);
  const home = await rt.call("home");
  assert.equal(home.home_tid, "ai-duanju");
  assert.equal(home.hasMore, true);
  assert.equal(home.recommend_tid, "rank:recommend");
  assert.deepEqual(home.class.filter(c => c.group === "rank").map(c => c.type_name), ["热播榜", "推荐榜", "飙升榜"]);
  assert.ok(home.class.some(c => c.group === "topic"));
  assert.ok(home.class.some(c => c.group === "genre"));
  assert.deepEqual(home.featured.map(i => i.rank), [1, 3, 4, 5, 6, 7]);
  assert.equal(home.featured[0].vod_pic, "");
  assert.equal(home.featured[0].score, 9.4);
  assert.equal(home.featured[0].heat, "1000");
  assert.equal(home.featured[0].vod_content, "剧情 & 简介");
  assert.equal(home.featured[0].vod_total, 12);
  assert.deepEqual(home.featured[0].vod_tag, ["都市", "职场"]);
  assert.equal(home.list.length, 1);
  assert.equal(home.list[0].vod_total, 3);
  assert.equal(home.list[0].vod_id, "33");
  assert.equal(home.list[0].vod_name, "测试 & 示例");
  const tail = await rt.call("category", ["ai-manju", 2]);
  assert.equal(tail.hasMore, false);
  assert.equal(tail.pagecount, 2);
  assert.equal((await rt.call("category", ["original", 1])).list[0].vod_id, "11");
  assert.deepEqual(calls, ["/ai-duanju/", "/ranks/recommend/", "/ai-manju/hot/2/", "/original/"]);
});

test("黄果 · 最新、题材与专题按官网各自的路由翻页，过滤伪造的分类和封面", async t => {
  const items = card(23).replace("</a>", '<img src="/posters/23.webp"></a>')
    .replace("</div>", '<div class="hg-drama-card__tags"><a>都市</a></div><span class="hg-drama-card__score">8.2分</span></div>') +
    card(24).replace("</a>", '<img src="https://example.com/24.jpg"></a>');
  const latest = channel("hot", 5, 20) + '<div class="hg-card-grid" data-channel-panel="latest" hidden></div>' +
    '<template data-panel-cards="latest">' + items + '</template>' +
    '<div class="hg-channel-pager" data-channel-panel="latest"><b class="hg-pager__jump" data-pages="3"></b></div>';
  const grid = { text: card(80) + '<div class="hg-card-grid">' + items + '</div><b class="hg-pager__jump" data-pages="3"></b>' };
  const { rt, calls } = fixture(t, [{ text: latest }, { text: channel("latest", 25, 5) }, grid, grid, { text: board }]);
  const page = await rt.call("category", ["latest-duanju", 1]);
  assert.equal(page.pagecount, 3);
  assert.equal(page.list[0].vod_pic, site + "/posters/23.webp");
  assert.equal(page.list[1].vod_pic, "");
  assert.equal(page.list[0].score, 8.2);
  assert.deepEqual(page.list[0].vod_tag, ["都市"]);
  assert.equal((await rt.call("category", ["latest-manju", 2])).list[0].vod_id, "25");
  assert.equal((await rt.call("category", ["genre:dushi", 2])).hasMore, true);
  assert.equal((await rt.call("category", ["topic:hot-aiduanju", 3])).hasMore, false);
  const hot = await rt.call("category", ["rank:hot", 1]);
  assert.equal(hot.list.length, 7);
  assert.equal(hot.list[0].bang, "热播榜");
  assert.equal(hot.hasMore, false);
  assert.deepEqual((await rt.call("category", ["rank:hot", 2])).list, []);
  for (const tid of ["genre:../../", "rank:unknown", "topic:other"]) {
    await assert.rejects(rt.call("category", [tid, 1]), /无效分类/);
  }
  assert.deepEqual(calls, ["/ai-duanju/", "/ai-manju/2/", "/tag/dushi/page/2/", "/topics/hot-aiduanju/3/", "/ranks/hot/"]);
});

test("黄果 · 推荐榜不可用不影响主频道，也不伪造推荐", async t => {
  const { rt } = fixture(t, [{ text: channel("hot", 7, 1) }, { status: 503, ok: false }]);
  const home = await rt.call("home");
  assert.equal(home.list[0].vod_id, "7");
  assert.deepEqual(home.featured, []);
});

test("黄果 · 搜索词编码、独立搜索范围和空结果", async (t) => {
  const { rt, calls } = fixture(t, [
    { text: '<div class="hg-search-results">' + card(22) + card("22/../55") + '</div>' + card(99) },
    { text: '<div class="hg-search-results"></div>' + card(99) },
  ]);
  assert.equal((await rt.call("search", ["词&x", false, 2])).list.length, 1);
  assert.equal((await rt.call("search", ["未找到", false, 1])).list.length, 0);
  assert.equal(calls[0], "/search/video/%E8%AF%8D%26x/2/");
});

const reply = data => ({ text: JSON.stringify({ status: 1, data }) });
const episode = n => ({ ep_num: n, status: 1 });
const book = { title: "示例", id: 33, description: "剧情简介", tags: ["都市"], score: 9.2,
  episode_count: 10, episodes: [episode(3), episode(1), episode(1),
  { ...episode(2), status: 0 }, { ...episode(4), locked: true }, { ...episode(5), vip: 1 },
  { ...episode(6), preview_only: true }, { ...episode(7), price: 1 }] };
const url = "https://media.bustvg.cn/test/main.m3u8";
const stream = { id: "33", ep: 3, manifest_method: "GET", streams: { main: url } };

test("黄果 · 开放分集按集号去重，下载时重新请求，结果只传给宿主媒体代理", async t => {
  const { catalog, requests } = fixture(t, [reply(book), reply(book), reply(stream)]);
  const result = await catalog.detail("huangguo", "33");
  assert.equal(result.desc, "剧情简介");
  assert.deepEqual(result.tags, ["都市"]);
  assert.equal(result.officialUrl, "https://huangguoai.com/video/33/");
  assert.equal(result.totalEpisodes, 10);
  assert.deepEqual(result.episodes, [{ id: "33:1", name: "第1集" }, { id: "33:3", name: "第3集" }]);
  const play = await catalog.play("huangguo", { id: "33:3" });
  assert.equal(play.type, "hls");
  assert.equal(play.url, "/api/hls?u=" + encodeURIComponent(url));
  assert.equal(requests[2].url, site + "/api/videos/33/episodes/3/playback");
  assert.equal(requests[2].method, "POST");
  assert.equal(requests[2].body, "{}");
});

test("黄果 · 未开放、锁定、试看片、状态变化和错剧不返回播放地址", async t => {
  const { rt, calls } = fixture(t, [reply({ ...book, id: 35 }), reply({ ...book, episode_count: 0, episodes: [] }),
    reply(book), reply({ ...book, locked: true }), reply({ ...book, episodes: [] }), { status: 403, ok: false }]);
  await assert.rejects(rt.call("detail", ["33"]), /不匹配/);
  assert.equal((await rt.call("detail", ["33"])).list[0].vod_play_url, "");
  await assert.rejects(rt.call("play", ["", "33:4"]), /未公开/);
  await assert.rejects(rt.call("play", ["", "33:3"]), /未公开/);
  await assert.rejects(rt.call("play", ["", "33:3"]), /未公开/);
  await assert.rejects(rt.call("play", ["", "33:3"]), /403/);
  assert.ok(calls.every(c => c === "/api/videos/33"));
});

test("黄果 · 拒绝错集、预览、非官方地址和需要额外授权的响应", async t => {
  const changes = [{ ep: 1 }, { id: "44" }, { streams: { preview: url } }, { drm: true },
    { is_preview: 1 }, { manifest_method: "POST" }, { requires_login: true },
    ...["http://media.bustvg.cn/a.mp4", "https://a.bustvg.cn.example.com/a.mp4",
      "https://user@media.bustvg.cn/a.mp4", "https://127.0.0.1/a.mp4"].map(main => ({ streams: { main } }))];
  const { rt } = fixture(t, changes.flatMap(change => [reply(book), reply({ ...stream, ...change })]));
  for (const change of changes) await assert.rejects(rt.call("play", ["", "33:3"]), /黄果短剧/);
  await assert.rejects(rt.call("play", ["", url]), /无效分集/);
});

test("黄果 · 拒绝无效输入和异常响应", async (t) => {
  const { rt, calls } = fixture(t, [{ text: "invalid" }, { ok: false, status: 403 }, { url: "https://example.com/" }]);
  await assert.rejects(rt.call("detail", ["../../../1"]), /无效/);
  await assert.rejects(rt.call("search", [".."]), /无效/);
  await assert.rejects(rt.call("category", ["other"]), /无效/);
  assert.equal(calls.length, 0);
  await assert.rejects(rt.call("category", ["ai-duanju", 1]), /目录/);
  await assert.rejects(rt.call("category", ["ai-duanju", 1]), /403/);
  await assert.rejects(rt.call("category", ["ai-duanju", 1]), /地址发生变化/);
});

test("黄果 · 公告线路仅对网络错误的只读请求重试一次，不重试权限错误和播放提交", async t => {
  const reset = { error: { code: "ECONNRESET", message: "网络请求失败" } };
  const { rt, requests } = fixture(t, [
    reset, { text: channel("hot", 33, 2) }, { ok: false, status: 403 }, reply(book), reset,
    { status: 302, ok: false }, reset, reset
  ]);
  assert.equal((await rt.call("category", ["ai-duanju", 1])).list[0].vod_official_url, "https://huangguoai.com/video/33/");
  await assert.rejects(rt.call("category", ["ai-duanju", 1]), /403/);
  await assert.rejects(rt.call("play", ["", "33:3"]), /网络请求失败/);
  await assert.rejects(rt.call("detail", ["33"]), /302/);
  await assert.rejects(rt.call("detail", ["33"]), /网络请求失败/);
  assert.equal(requests.length, 8);
  assert.ok(requests.every(r => r.redirect === "manual"));
});

test("黄果 · 临时网关故障只重试一次 GET，不自动重发播放 POST", async t => {
  const busy = { ok: false, status: 502 };
  const { rt, requests } = fixture(t, [busy, reply(book), busy, busy, reply(book), busy]);
  await rt.call("detail", ["33"]);
  await assert.rejects(rt.call("detail", ["33"]), /502/);
  await assert.rejects(rt.call("play", ["", "33:3"]), /502/);
  assert.deepEqual(requests.map(r => r.method), ["GET","GET","GET","GET","GET","POST"]);
});
