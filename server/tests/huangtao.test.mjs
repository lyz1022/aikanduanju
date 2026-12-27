import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { SourceRuntime, validateMeta } from "../sources/runtime.mjs";
import { createCatalog } from "../catalog.mjs";

const site = "https://aihuangdou.com";
const file = new URL("../../sources/builtin/huangtao.js", import.meta.url);
const code = readFileSync(file, "utf8");
const page = (path, body) => ({ text: '<link rel="canonical" href="' + site + path + '">' + body });
const card = id => '<article class="drama-card"><a class="poster-link" href="/drama/' + id +
  '/"></a><h3>示例 &amp; 测试</h3><span class="eps-flag">更新中 · 2集</span></article>';
const link = (n, extra = "", id = 23) => '<a ' + extra + ' href="/video/' + id +
  '/' + (n === 1 ? "" : n + "/") + '"><b>' + n + '</b></a>';
const detail = (links, status = "更新至 2 集") => page("/drama/23/",
  '<div class="detail-top"><h1>示例</h1><span class="detail-cover-status">' + status + '</span></div>' +
  '<div id="nineEpisodeGrid" data-total="2">' + links + '</div>');
const open = detail(link(2) + link(1));
const url = "https://yd-ymwq-hls.bustvg.cn/main.m3u8?e=123";
const stream = { id: "23", n: 2, mode: 1, manifest_method: "GET", cdn: { m3u8Enabled: true },
  src: url, streams: { main: url, preview: url } };
const reply = data => ({ text: JSON.stringify({ status: 1, data }) });

function fixture(t, responses) {
  const { meta, problems } = validateMeta(code);
  assert.deepEqual(problems, []);
  assert.equal(meta.id, "huangtao");
  const rt = new SourceRuntime({ code, meta, file: file.pathname });
  t.after(() => rt.dispose());
  const calls = [];
  rt.handleFetch = ({ id, payload }) => {
    assert.equal(new URL(payload.url).origin, site);
    calls.push(payload);
    const reply = responses.shift();
    if (reply?.error) return rt.worker.send({ type: "fetch-result", id, ok: false, error: reply.error });
    const result = { status: 200, ok: true, url: payload.url, ...reply };
    rt.worker.send({ type: "fetch-result", id, ok: true, result });
  };
  const catalog = createCatalog({ provider: {}, sources: { get: () => ({ ...meta, builtin: true }), runtime: () => rt } });
  return { rt, calls, catalog };
}

test("黄桃 · 目录去重，区分频道和搜索，自主验证分页", async t => {
  const grid = '<div class="drama-grid">' + card(23) + card(23) + card("../2") + '</div>' + card(29);
  const { rt, calls } = fixture(t, [
    page("/ai-duanju/", grid + '<div class="page-jump" data-page="1" data-pages="2"></div>'),
    page("/", ""), page("/tags/", ""), page("/topics/", ""),
    page("/ai-manju/2/", grid + '<div class="page-jump" data-page="2" data-pages="2"></div>'),
    page("/search/video/a%26b/", '<div class="result-list is-video">' + card(18) + '</div>' + grid)
  ]);
  const home = await rt.call("home");
  assert.equal(home.list.length, 1);
  assert.equal(home.list[0].vod_id, "23");
  assert.equal(home.list[0].vod_total, 2);
  assert.equal(home.list[0].vod_name, "示例 & 测试");
  assert.equal(home.hasMore, true);
  assert.equal((await rt.call("category", ["ai-manju", 2])).hasMore, false);
  assert.equal((await rt.call("search", ["a&b", false, 1])).list[0].vod_id, "18");
  assert.equal(calls.at(-1).url, site + "/search/video/a%26b/");
});

test("黄桃 · 公开分集 ID 保持稳定，播放与下载重新请求正片地址", async t => {
  const { catalog, calls } = fixture(t, [open, open, reply(stream), open, reply(stream)]);
  const d = await catalog.detail("huangtao", "23");
  assert.deepEqual(d.episodes, [{ id: "23:1", name: "第1集" }, { id: "23:2", name: "第2集" }]);
  for (let i = 0; i < 2; i++) {
    const p = await catalog.play("huangtao", { id: "23:2" });
    assert.equal(p.type, "hls");
    assert.equal(p.url, "/api/hls?u=" + encodeURIComponent(url));
  }
  assert.equal(calls.length, 5);
  assert.equal(calls[4].url, site + "/api/videos/23/episodes/2/playback");
  assert.equal(calls[4].method, "POST");
  assert.equal(calls[4].body, "{}");
});

test("黄桃 · 排除付费、预览、锁定、越界和错误剧目", async t => {
  const blocked = ["class=vip", "data-paid=1", "data-locked=1", "data-price=2", "title=预告", "data-is-preview=true"];
  const { rt, calls } = fixture(t, [
    ...blocked.map(attr => detail(link(1) + link(2, attr))), detail(link(1), "会员专享"),
    detail(link(1, "", 22)), detail(link(3)), detail(link(2) + link(2))
  ]);
  for (const attr of blocked) await assert.rejects(rt.call("play", ["", "23:2"]), /未公开/, attr);
  assert.equal((await rt.call("detail", ["23"])).list[0].vod_play_url, "");
  for (let i = 0; i < 3; i++) await assert.rejects(rt.call("detail", ["23"]), /不匹配/);
  assert.ok(calls.every(c => c.url === site + "/drama/23/"));
});

test("黄桃 · 正片来源、集号、权限与传输格式必须匹配", async t => {
  const changes = [{ id: 24 }, { n: 1 }, { cdn: { m3u8Enabled: false } }, { manifest_method: "POST" },
    { vip: true }, { requires_login: true }, { price: 1 }, { drm: true }, { is_preview: true },
    { streams: { preview: url } }, { mode: 2 }, { src: url + "abc" },
    ...["http://media.bustvg.cn/v.m3u8", "https://127.0.0.1/v.m3u8", "https://media.bustvg.cn.example.org/v.m3u8",
      "https://user@media.bustvg.cn/v.m3u8", "https://media.bustvg.cn/preview.m3u8", "https://media.bustvg.cn/v.mp4"]
      .map(src => ({ src, streams: { main: src } }))];
  const { rt } = fixture(t, changes.flatMap(change => [open, reply({ ...stream, ...change })]));
  for (const _ of changes) await assert.rejects(rt.call("play", ["", "23:2"]), /黄桃短剧/);
});

test("黄桃 · 严格校验输入、异常响应及重定向", async t => {
  const { rt, calls } = fixture(t, [{ ok: false, status: 403 }, page("/", ""), page("/tags/", ""),
    page("/topics/", ""), { url: site + "/login/" }, page("/drama/24/", "")]);
  await assert.rejects(rt.call("category", ["other", 1]), /分类/);
  await assert.rejects(rt.call("search", [".."]), /搜索词/);
  await assert.rejects(rt.call("detail", ["../23"]), /剧目/);
  await assert.rejects(rt.call("play", ["", "23:../1"]), /无效分集/);
  assert.equal(calls.length, 0);
  await assert.rejects(rt.call("home"), /403/);
  await assert.rejects(rt.call("detail", ["23"]), /地址发生变化/);
  await assert.rejects(rt.call("detail", ["23"]), /不符/);
});

test("黄桃 · 官网精选区、题材、专题与主要频道分别解析，附加页异常不伪造推荐", async t => {
  const rich = card(1).replace("</article>", '<img class="poster-img" src="https://aihuangdou.com/demo.jpg">' +
    '<p class="card-desc">剧情 &amp; 内容</p><em class="card-score">8.2<i>分</i></em></article>');
  const grid = '<div class="drama-grid">' + rich + '</div>';
  const featured = '<section class="hot-recommendations">' + Array.from({ length: 7 }, (_, i) => card(i + 2)).join("") + '</section>';
  const { rt, calls } = fixture(t, [
    page("/ai-duanju/", grid), page("/", card(9) + featured),
    page("/tags/", '<div class="tag-hotline-items"><a href="/tag/dushi/">都市</a><a href="/tag/../">越界</a></div>'),
    page("/topics/", '<div class="topics-grid"><a class="topic-card" href="/topic/top-1/"><h2>精选</h2></a></div>'),
    page("/topic/top-1/2/", grid), page("/tag/dushi/", grid), page("/updates/", grid), page("/", featured),
    page("/ai-duanju/", grid), { status: 503, ok: false }, page("/tags/", ""), page("/topics/", "")
  ]);
  const home = await rt.call("home");
  assert.equal(home.home_tid, "ai-duanju");
  assert.equal(home.recommend_tid, "recommended");
  assert.equal(home.class.filter(c => c.group === "rank").length, 3);
  assert.equal(home.class.find(c => c.type_id === "genre:dushi").type_name, "都市");
  assert.equal(home.class.find(c => c.type_id === "topic:top-1").group, "topic");
  assert.equal(home.class.some(c => c.type_id.includes("..")), false);
  assert.deepEqual(home.featured.map(c => c.vod_id), ["2", "3", "4", "5", "6", "7"]);
  assert.equal(home.list[0].vod_content, "剧情 & 内容");
  assert.equal(home.list[0].vod_pic, "https://aihuangdou.com/demo.jpg");
  assert.equal(home.list[0].score, 8.2);
  await rt.call("category", ["topic:top-1", 2]);
  await rt.call("category", ["genre:dushi", 1]);
  await rt.call("category", ["updates", 1]);
  assert.equal((await rt.call("category", ["recommended", 1])).list.length, 7);
  await assert.rejects(rt.call("category", ["topic:../evil", 1]), /无效分类/);
  assert.deepEqual(calls.slice(4).map(x => new URL(x.url).pathname),
    ["/topic/top-1/2/", "/tag/dushi/", "/updates/", "/"]);
  const other = await rt.call("home");
  assert.equal(other.list.length, 1);
  assert.equal(other.featured.length, 0);
});

test("黄桃 · 榜单绑定实际选中页，保留原站名次，拒绝错榜", async t => {
  const ranked = (kind, n, id) => {
    const row = kind === "row";
    return '<article class="rank-' + kind + '"><a class="rank-' + kind + '-art" href="/drama/' + id + '/"></a>' +
      '<span class="' + (row ? "rank-no" : "rank-" + kind + "-watermark") + '">' + n + '</span>' +
      (row ? "<h3>示例</h3>" : "<h2>示例</h2>") + '</article>';
  };
  const board = page("/rankings/", '<nav class="rank-tabs"><a class="active" href="/rankings/week/">精选榜</a></nav>' +
    ranked("lead", "01", 6) + ranked("runner", "03", 2) + ranked("row", 8, 9) + ranked("row", 9, 6));
  const { rt, calls } = fixture(t, [board, board]);
  const result = await rt.call("category", ["rank:week", 1]);
  assert.equal(result.hasMore, false);
  assert.deepEqual(result.list.map(v => v.rank), [1, 3, 8]);
  assert.equal(result.list[0].bang, "精选榜");
  assert.equal((await rt.call("category", ["rank:week", 2])).list.length, 0);
  await assert.rejects(rt.call("category", ["rank:rising", 1]), /官网榜单与请求不符/);
  assert.equal(calls.length, 2);
});

test("黄桃 · 详情补全简介与题材，排除非本站和占位图", async t => {
  const rich = open.text.replace("</h1>", '</h1><div class="detail-intro"><p>简介</p><button>更多</button></div>' +
    '<div class="detail-tags"><a href="/tag/dushi/">都市</a><a href="/tag/dushi/">都市</a><a href="/login/">登录</a></div>' +
    '<img class="poster-img" src="https://aihuangdou.com.invalid/a.jpg" data-src="https://pic.hfdqcn.cn/a.jpeg">');
  const { rt } = fixture(t, [{ text: rich }]);
  const d = (await rt.call("detail", ["23"])).list[0];
  assert.equal(d.vod_content, "简介");
  assert.equal(d.vod_pic, "");
  assert.deepEqual(d.vod_tag, ["都市"]);
});

test("黄桃 · 目录连接失败只重试一次，播放 POST 不重试", async t => {
  const timeout = { error: { code: "TIMEOUT", message: "timeout" } };
  const { rt, calls } = fixture(t, [timeout, timeout, open, timeout]);
  await assert.rejects(rt.call("category", ["ai-duanju", 1]));
  assert.equal(calls.length, 2);
  await assert.rejects(rt.call("play", ["", "23:2"]));
  assert.equal(calls.length, 4);
  assert.equal(calls.at(-1).method, "POST");
});

test("黄桃 · 14 个链接、最大集号 15，缺少第 12 集，播放和下载都严格核对身份", async t => {
  const nums = [...Array.from({ length: 11 }, (_, i) => i + 1), 13, 14, 15];
  const html = detail(nums.map(n => link(n, 'title="第 ' + n + ' 集"')).join(""), "更新至 14 集");
  html.text = html.text.replace('data-total="2"', 'data-total="14"');
  const { catalog, calls } = fixture(t, [
    html, html, html, reply({ ...stream, n: 15 }), html, reply({ ...stream, n: 15 }),
    html, reply({ ...stream, n: 12 }), html, { ...reply({ ...stream, n: 15 }), url: site + "/login/" }
  ]);
  const d = await catalog.detail("huangtao", "23");
  assert.equal(d.declaredEpisodes, 14);
  assert.equal(d.maxEpisode, 15);
  assert.equal(d.totalEpisodes, 15);
  assert.deepEqual(d.gapRanges, [[12,12]]);
  assert.equal(d.gapLabel, "第 12 集暂未提供");
  assert.equal(d.subscriptionComplete, false);
  assert.deepEqual(d.episodes.map(e => e.id), nums.map(n => "23:" + n));
  const play = (n, download) => catalog.play("huangtao", { id: "23:" + n, download });
  await assert.rejects(play(12, false), /未公开/);
  assert.equal(calls.length, 2);
  for (const download of [true, false]) assert.equal((await play(15, download)).type, "hls");
  await assert.rejects(play(15, true), /未提供公开正片/);
  await assert.rejects(play(15, false), /地址发生变化/);
});

test("黄桃 · 隔离错剧、标号矛盾及重复项，不能放行受限或缺少独立标记的越界项", async t => {
  const links = link(1) + link(2) + link(2, "class=vip") + link(3) +
    link(4, 'title="第 4 集"', 24) + link(5, 'title="第 6 集"') +
    link(6, 'title="第 6 集" data-locked="1"') + link(7, 'title="第 7 集"');
  const { catalog } = fixture(t, [detail(links)]);
  const d = await catalog.detail("huangtao", "23");
  assert.deepEqual(d.episodes.map(e => e.id), ["23:1", "23:7"]);
  assert.equal(d.numberConflict, true);
  assert.equal(d.subscriptionComplete, false);
});
