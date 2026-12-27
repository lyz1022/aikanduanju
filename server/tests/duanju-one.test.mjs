import { readFileSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { createDownloads } from "../downloads.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { validateMeta, SourceRuntime } from "../sources/runtime.mjs";
import { createCatalog } from "../catalog.mjs";

const site = "https://duanju.one";
const slug = "sample-A_1";
const path = "/drama/" + slug;
const file = new URL("../../sources/builtin/duanju-one.js", import.meta.url);
const code = readFileSync(file, "utf8");

function source(t, replies = []) {
  const { meta, problems } = validateMeta(code);
  assert.deepEqual(problems, []);
  assert.equal(meta.id, "duanju-one");
  const runtime = new SourceRuntime({ code, meta, file: file.pathname });
  t.after(() => runtime.dispose());
  const calls = [], requests = [];
  runtime.handleFetch = ({ id, payload }) => {
    calls.push(payload.url);
    requests.push(payload);
    const reply = replies.shift();
    const result = { status: 200, ok: true, url: payload.url,
      ...(typeof reply === "string" ? { text: reply } : reply) };
    runtime.worker.send({ type: "fetch-result", id, ok: true, result });
  };
  const sources = { get: () => ({ ...meta, type: "js", builtin: true }), runtime: () => runtime };
  return { runtime, calls, requests, catalog: createCatalog({ provider: {}, sources }) };
}

const card = href => '<a class="drama-card" href="' + href + '"><h2>示例 &amp; 测试</h2>' +
  '<span class="badge">免费</span><span class="episode-count">更新至12集</span></a>';
const episode = (n, state = "免费", css = "", url = path) =>
  '<a class="' + css + '" href="' + url + '/ep/' + n + '"><b>' + n + '</b><small>' + state + '</small></a>';
const section = links => '<section class="series-episodes">' + links + '</section>';
const title = '<div class="series-watch-heading"><h1>测试</h1></div>';
const video = (url, attr = "") => '<video ' + attr + ' data-public-media-url="' + url + '"></video>';

test("短剧one · 首页分类、分页、搜索、去重及链接边界", async t => {
  const list = '<div class="drama-grid">' + card(path) + card(site + path + "/") +
    card("https://example.com" + path) + card("/drama/../x") + card("/drama/" + "a".repeat(129)) + '</div>';
  const { runtime, calls } = source(t, [
    list + '<nav class="pagination"><a rel="next" href="/?page=2">下一页</a></nav>',
    list, '<div class="drama-grid"></div>' + card(path)
  ]);
  const home = await runtime.call("home");
  assert.equal(home.hasMore, true);
  assert.deepEqual(home.list, [{
    vod_id: slug, vod_name: "示例 & 测试", vod_total: 12, vod_official_url: site + path, vod_remarks: "18+ · 免费 · 12集"
  }]);
  assert.equal((await runtime.call("category", ["free", 2])).hasMore, false);
  assert.equal((await runtime.call("search", ["词&2", false, 2])).list.length, 0);
  assert.deepEqual(calls, [site + "/", site + "/?filter=free&page=2", site + "/?q=%E8%AF%8D%262&page=2"]);
});

test("短剧one · 目录计入付费集，但播放列表只保留免费正片和真实集号", async t => {
  const detail = title + section(episode(3) + episode(2, "需权益") + episode(1) + episode(4, "免费", "episode-paid") +
    episode(5, "试看") + episode(6, "") + episode(7) + episode(7, "VIP") + episode(8, "免费", "", "/drama/other")) +
    '<section class="series-episodes specials">' + episode(9) + '</section>';
  const { runtime } = source(t, [detail, title + section(episode(1, "VIP"))]);
  const [row] = (await runtime.call("detail", [slug])).list;
  assert.equal(row.vod_total, 7);
  assert.equal(row.vod_play_url, "第1集$" + slug + ":1#第3集$" + slug + ":3");
  assert.equal(row.vod_official_url, site + path);
  assert.equal((await runtime.call("detail", [slug])).list[0].vod_play_url, "");
});

test("短剧one · 每次按分集页面重新取公开正片，接入原有 MP4 与 HLS 代理", async t => {
  const head = section(episode(2));
  const { catalog, calls } = source(t, [head + video(site + "/full.mp4"), head + video("https://cdn.duanju.one/full.m3u8")]);
  for (const type of ["mp4", "hls"]) {
    const result = await catalog.play("duanju-one", { id: slug + ":2" });
    assert.equal(result.type, type);
    assert.match(result.url, /^\/api\/(media|hls)\?/);
  }
  assert.deepEqual(calls, Array(2).fill(site + path + "/ep/2"));
});

const entry = "/player/public-media/2142";
const cdn = "https://cdn.duanju.one/player/abc?expires=123";
const redirect = location => ({ status: 302, ok: false, headers: { location } });
const mp4 = { status: 206, headers: { "content-type": "video/mp4", "content-range": "bytes 0-31/65536" },
  bytes: Uint8Array.from([0, 0, 0, 24, 102, 116, 121, 112, ...Array(24).fill(0)]) };

test("短剧one · 核验免费入口和 CDN 的 MP4，保留分集 Referer 及临时参数", async t => {
  const head = section(episode(2));
  const media = entry + "?episode=2&amp;expires=123";
  const { catalog, requests } = source(t, [
    head + video(media), redirect(cdn), mp4, head + video(site + entry), mp4
  ]);
  for (const direct of [true, false]) {
    const result = await catalog.play("duanju-one", { id: slug + ":2", direct });
    const proxy = new URL(result.url, "http://localhost");
    assert.equal(result.type, "mp4");
    assert.equal(proxy.pathname, "/api/media");
    assert.equal(proxy.searchParams.get("u"), direct ? cdn : site + entry);
    assert.equal(proxy.searchParams.get("r"), site + path + "/ep/2");
  }
  assert.equal(requests[1].url, site + media.replace("&amp;", "&"));
  assert.equal(requests[2].url, cdn);
  for (const i of [1, 2, 4]) {
    assert.equal(requests[i].redirect, "manual");
    assert.equal(requests[i].headers.Referer, site + path + "/ep/2");
    assert.equal(requests[i].headers.Range, "bytes=0-31");
  }
});

test("短剧one · 站点验证、未授权、HTML、错域跳转、伪视频不计为播放成功", async t => {
  const page = section(episode(2)) + video(site + entry);
  const challenge = { status: 403, ok: false, headers: { "cf-mitigated": "challenge" } };
  const bad = [challenge, { status: 401, ok: false }, { status: 200, text: "html" },
    redirect("https://wrong.example/player/1"), redirect("https://cdn.duanju.one/login"),
    redirect("https://user@cdn.duanju.one/player/1"), redirect("http://cdn.duanju.one/player/1"),
    { ...mp4, bytes: new Uint8Array(32) }, { ...mp4, headers: { "content-type": "text/html" } }];
  const { runtime, calls } = source(t, [challenge, ...bad.flatMap(r => [page, r])]);
  await assert.rejects(runtime.call("home"), /验证/);
  for (const row of bad) await assert.rejects(runtime.call("play", ["", slug + ":2"]),
    row === challenge ? /验证/ : /短剧one/);
  assert.equal(calls.length, 1 + bad.length * 2);
});

test("短剧one · 拒绝越权、预览、错剧、错集和非平台媒体", async t => {
  const ok = video(site + "/full.mp4");
  const head = section(episode(2));
  const bad = [
    section(episode(2, "需权益")) + ok, section(episode(2, "VIP")) + ok, section(episode(2, "试看")) + ok,
    section(episode(1)) + ok, section(episode(2, "免费", "", "/drama/b")) + ok,
    head + '<div data-player-can-watch="0">' + ok + '</div>', head + video(site + "/full.mp4", 'data-is-preview="1"'),
    head + '<main data-player-can-watch="false">' + ok + '</main>',
    head + video(site + "/full.mp4", 'data-paid="true"'),
    head + ok + ok, head, head + '<video src="/trailer.mp4"></video>',
    ...["/player/public-media-fake", "/player/public-media/abc", "/player/public-media/0",
      "/player/public-media/42/extra", "/player/private-media", "//external.test/player/public-media",
      "https://cdn.duanju.one/player/public-media/1234", "http://duanju.one/v.mp4", site + "/preview.mp4",
      "https://duanju.one.example.com/v.mp4",
      "https://127.0.0.1/a.mp4", "https://user@duanju.one/a.mp4", site + "/v.txt"].map(u => head + video(u))
  ];
  const { runtime } = source(t, [...bad]);
  for (const _ of bad) await assert.rejects(runtime.call("play", ["", slug + ":2"]), /短剧one/);
});

test("短剧one · 拒绝非法输入、403、重定向与非目录页面", async t => {
  const { runtime, calls } = source(t, [{ ok: false, status: 403 }, { url: site + "/other" }, ""]);
  await assert.rejects(runtime.call("detail", ["../a"]), /无效/);
  await assert.rejects(runtime.call("detail", ["a".repeat(129)]), /无效/);
  await assert.rejects(runtime.call("play", ["", "x:../2"]), /无效/);
  await assert.rejects(runtime.call("category", ["vip", 1]), /无效/);
  await assert.rejects(runtime.call("category", ["all", 0]), /无效/);
  assert.equal(calls.length, 0);
  await assert.rejects(runtime.call("home"), /403/);
  await assert.rejects(runtime.call("detail", [slug]), /地址发生变化/);
  await assert.rejects(runtime.call("home"), /目录/);
});

test("短剧one · 合成媒体走真实 FFmpeg，选集后补入另一集并去重", {
  timeout: 20000,
  skip: ["ffmpeg", "ffprobe"].some(bin => spawnSync(bin, ["-version"]).status !== 0)
}, async t => {
  const dir = await mkdtemp(join(tmpdir(), "one-media-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const sample = execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=c=navy:s=64x96:r=10:d=1",
    "-c:v", "libx264", "-movflags", "frag_keyframe+empty_moov", "-f", "mp4", "pipe:1"]);
  const index = title + section(episode(1) + episode(2, "需权益") + episode(3));
  const responses = [1, 3].flatMap(n => [
    index, index + video(entry + n), redirect(cdn + n),
    { ...mp4, bytes: new Uint8Array(sample.subarray(0, 32)),
      headers: { "content-type": "video/mp4", "content-range": "bytes 0-31/" + sample.length } }
  ]);
  const { catalog } = source(t, [...responses, index]);
  const fetched = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url, "http://localhost");
    fetched.push([url.pathname, url.searchParams.get("u"), url.searchParams.get("r")]);
    res.writeHead(200, { "Content-Type": "video/mp4", "Content-Length": sample.length });
    res.end(sample);
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const downloads = createDownloads({ catalog, dataDir: dir, log() {},
    selfBase: "http://127.0.0.1:" + server.address().port });
  const body = { source: "duanju-one", id: slug, mode: "missing", merge: false };
  for (const n of [1, 3]) {
    const task = await downloads.create(n === 1 ? { ...body, mode: "selection", episodeIds: [slug + ":1"] } : body);
    while (["queued", "running"].includes(downloads.get(task.id).status)) await wait(20);
    const done = downloads.get(task.id);
    assert.equal(done.status, "done", done.episodes[0].error);
    assert.deepEqual(done.episodes.map(ep => ep.epId), [slug + ":" + n]);
    assert.equal(done.episodes[0].codec, "h264");
    assert.ok(done.episodes[0].bytes > 0);
  }
  await assert.rejects(downloads.create(body), /已齐全/);
  assert.deepEqual(fetched, [1, 3].map(n => ["/api/media", cdn + n, site + path + "/ep/" + n]));
});
