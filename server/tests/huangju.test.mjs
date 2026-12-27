import assert from "node:assert/strict";
import test from "node:test";
import https from "node:https";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { createServer } from "../http.mjs";
import { createCatalog } from "../catalog.mjs";
import { createHuangjuRuntime, guestSession } from "../sources/huangju.mjs";

const book = { id: 10, slug: "test", title: "示例", totalEpisodes: 6 };
const item = { id: 31, epNo: 3, playable: true };
const url = "https://video.huangju.net/demo/playlist.m3u8";
const play = { episodeId: 31, epNo: 3, dramaId: 10, url };
const detail = { ...book, episodes: [item, { id: 22, epNo: 2, playable: false }, { id: 25, epNo: 5 }] };
const sample = "session=fixture; Path=/; Secure; Domain=.huangju.net; Max-Age=60";

function fixture(responses) {
  const calls = [];
  const runtime = createHuangjuRuntime(async (target, options) => {
    const endpoint = new URL(target);
    const theater = endpoint.pathname === "/api/theater-list" || endpoint.pathname.startsWith("/topic/");
    assert.equal(endpoint.origin, theater ? "https://huangju.net" : "https://api.huangju.net");
    assert.equal(options.redirect, "manual");
    assert.equal(options.allowPrivate, false);
    calls.push(endpoint.pathname + endpoint.search);
    const { body, cookie } = responses.shift();
    const headers = new Headers();
    if (cookie) headers.append("set-cookie", cookie);
    return new Response(typeof body === "string" ? body : JSON.stringify(body), { headers });
  });
  const sources = { get: () => ({ id: "huangju", type: "native", builtin: true }), runtime: () => runtime };
  return { catalog: createCatalog({ sources, provider: {} }), calls, runtime };
}

test("剧果 · 分类、搜索与真实分页", async () => {
  const page = { items: [{ ...book, summary: book.title }], page: 1, total: 25, pageSize: 24 };
  const chart = { ...page, pageSize: 30, total: 4000, items: [{ ...book, cover: "https://video.huangju.net/a.jpg",
    score: 8.5, summary: "剧情简介", category: { name: "都市" }, tags: [{ name: "生活" }] }] };
  const { runtime, calls } = fixture([{ body: chart }, { body: [{ name: "示例", slug: "test" },
    { name: "空分类", slug: "none", dramaCount: 0 }] },
    { body: { ...page, page: 2 } }, { body: page }, { body: { ...chart, page: 100 } }]);
  const home = await runtime.call("home");
  assert.equal(home.list[0].vod_id, "test-10");
  assert.equal(home.class[4].type_id, "category:test");
  assert.equal(home.class.length, 5);
  assert.equal(home.class[0].group, "rank");
  assert.equal(home.class[3].group, "topic");
  assert.equal(home.class[4].group, "genre");
  assert.equal(home.recommend_tid, "completed");
  assert.equal(home.home_tid, "completed");
  assert.equal(home.featured[0].vod_pic, "https://video.huangju.net/a.jpg");
  assert.equal(home.list[0].vod_content, "剧情简介");
  assert.equal(home.list[0].vod_tag, "都市/生活");
  assert.equal(home.list[0].score, 8.5);
  assert.equal(home.hasMore, true);
  assert.equal(calls[0], "/api/theater-list?sort=completed&page=1");
  const category = await runtime.call("category", ["category:test", 2]);
  assert.equal(category.hasMore, false);
  assert.equal(category.list[0].vod_content, "");
  await runtime.call("search", ["A&B", false, 1]);
  assert.match(calls[3], /q=A%26B/);
  const last = await runtime.call("category", ["hot", 100]);
  assert.equal(last.hasMore, false);
  assert.equal(last.list[0].rank, 2971);
  assert.equal(category.list[0].rank, undefined);
  await assert.rejects(runtime.call("category", ["hot", 101]), /页码无效/);
  await assert.rejects(runtime.call("category", ["../", 1]), /分类无效/);
});

const chart = (page = 1) => Response.json({ page, pageSize: 30, total: 61, items: [book] });
const timeout = () => Object.assign(new Error("推荐榜超时"), { code: "TIMEOUT" });
const flushed = () => new Promise(resolve => setImmediate(resolve));

function homeFixture(reply) {
  const calls = [];
  const runtime = createHuangjuRuntime(async (url, options) => {
    const { searchParams, pathname } = new URL(url);
    const key = searchParams.get("sort") || pathname;
    calls.push(key);
    assert.equal(options.redirect, "manual");
    assert.equal(options.allowPrivate, false);
    return reply(key, options, searchParams);
  });
  return { runtime, calls };
}

test("剧果首页 · 首页及推荐透传实际榜单，恢复后可按旧榜连续翻页", async () => {
  let interrupted = true;
  const { runtime, calls } = homeFixture((key, options, query) => {
    if (key === "/categories") return Response.json([]);
    if (key === "completed" && interrupted) throw timeout();
    return chart(Number(query.get("page")));
  });
  const sources = { get: () => ({ id: "huangju", type: "native", builtin: true }), runtime: () => runtime };
  const catalog = createCatalog({ sources, provider: {} });
  const first = await catalog.home("huangju"), rec = await catalog.recommend(1, "huangju");
  assert.equal(first.homeTid, "hot");
  assert.match(first.note, /热播榜/);
  assert.equal(rec.tid, first.homeTid);
  assert.equal(rec.note, first.note);
  interrupted = false;
  const next = await catalog.home("huangju", 1, { force: true });
  assert.equal(next.note, undefined);
  assert.equal(next.homeTid, "completed");
  await catalog.category("huangju", rec.tid, 2, {});
  assert.equal(calls.at(-1), "hot");
});

test("剧果首页 · 分类短时不可用保留原榜和专题，恢复后重读", async () => {
  let failed = true;
  const { runtime, calls } = homeFixture(key => {
    if (key !== "/categories") return chart();
    return failed ? new Response(null, { status: 503 }) : Response.json([{ slug: "city", name: "都市" }]);
  });
  const home = await runtime.call("home");
  assert.equal(home.home_tid, "completed");
  assert.deepEqual(home.class.map(c => c.type_id), ["completed", "hot", "new", "topic:ai-adult-short-drama"]);
  assert.match(home.note, /题材分类/);
  failed = false;
  const restored = await runtime.call("home");
  assert.equal(restored.class[4].type_id, "category:city");
  assert.equal(restored.note, undefined);
  assert.deepEqual(calls, ["completed", "/categories", "completed", "/categories"]);
});

test("剧果首页 · 原榜 4.49 秒响应，慢分类到期仅取消分类，快速断连恢复后保留分类", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let stalled = true, attempts = 0, categorySignal;
  const { runtime, calls } = homeFixture((key, options) => {
    if (key === "completed") return new Promise(resolve => setTimeout(() => resolve(chart()), 4490));
    if (stalled) {
      categorySignal = options.signal;
      return new Promise(() => {});
    }
    if (!attempts++) throw Object.assign(new Error("reset"), { code: "ECONNRESET" });
    return Response.json([{ slug: "city", name: "都市" }]);
  });
  const loading = runtime.call("home");
  await flushed();
  t.mock.timers.tick(4490);
  await flushed();
  t.mock.timers.tick(710);
  const home = await loading;
  assert.equal(home.home_tid, "completed");
  assert.equal(categorySignal.aborted, true);
  assert.match(home.note, /题材分类/);
  assert.deepEqual(calls, ["completed", "/categories"]);
  stalled = false;
  const recovered = runtime.call("home");
  await flushed();
  t.mock.timers.tick(4490);
  const fresh = await recovered;
  assert.equal(fresh.class[4].type_id, "category:city");
  assert.equal(fresh.note, undefined);
  assert.deepEqual(calls.slice(2), ["completed", "/categories", "/categories"]);
});

test("剧果首页 · 超时后按热播榜真实名称和分页展示，晚到结果不改写", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const late = Promise.withResolvers();
  let signal;
  const { runtime, calls } = homeFixture((key, options, params) => {
    if (key === "completed") { signal = options.signal; return late.promise; }
    return key === "/categories" ? Response.json([{ slug: "city", name: "都市" }]) : chart(+params.get("page"));
  });
  const loading = runtime.call("home");
  await flushed();
  t.mock.timers.tick(4500);
  await flushed();
  assert.deepEqual(calls, ["completed", "/categories"]);
  t.mock.timers.tick(700);
  const home = await loading;
  assert.equal(signal.aborted, true);
  assert.deepEqual(calls, ["completed", "/categories", "hot"]);
  assert.equal(home.home_tid, "hot");
  assert.equal(home.recommend_tid, "hot");
  assert.equal(home.list[0].bang, "热播榜");
  assert.equal(home.featured[0].vod_id, "test-10");
  assert.equal(home.hasMore, true);
  assert.equal(home.class[4].type_id, "category:city");
  assert.match(home.note, /热播榜/);
  let discarded = 0;
  late.resolve({ discard() { discarded++; } });
  await flushed();
  assert.equal(discarded, 1);
  assert.equal(home.list[0].bang, "热播榜");
  const page = await runtime.call("category", [home.home_tid, 2]);
  assert.equal(page.list[0].rank, 31);
  assert.equal(page.list[0].bang, "热播榜");
  assert.equal(calls.at(-1), "hot");
});

test("剧果首页 · 原榜快速断连重试，热播失败才试新剧，下次优先恢复原榜", async () => {
  let fail = true;
  const { runtime, calls } = homeFixture(key => {
    if (key === "/categories") return Response.json([]);
    if (fail && key === "completed") throw timeout();
    if (key === "hot") return new Response(null, { status: 502 });
    return chart();
  });
  const home = await runtime.call("home");
  assert.equal(home.home_tid, "new");
  assert.equal(home.recommend_tid, "new");
  assert.equal(home.list[0].bang, "新剧榜");
  assert.match(home.note, /新剧榜/);
  assert.deepEqual(calls, ["completed", "/categories", "completed", "hot", "new"]);
  fail = false;
  const restored = await runtime.call("home");
  assert.equal(restored.home_tid, "completed");
  assert.equal(restored.note, undefined);
  assert.deepEqual(calls.slice(5), ["completed", "/categories"]);
});

test("剧果首页 · 读体阻塞与后备连接共享限时，不返回空首页", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const signals = [];
  const { runtime, calls } = homeFixture((key, { signal }) => {
    signals.push(signal);
    return key === "hot" ? new Promise(() => {}) : new Response(new ReadableStream());
  });
  const error = assert.rejects(runtime.call("home"), { code: "TIMEOUT" });
  await flushed();
  t.mock.timers.tick(5200);
  await flushed();
  assert.deepEqual(calls, ["completed", "/categories", "hot"]);
  t.mock.timers.tick(4800);
  await error;
  assert(signals.every(s => s.aborted));
  assert.deepEqual(calls, ["completed", "/categories", "hot"]);
});

test("剧果首页 · 不对安全拒绝、错误分页、错误编号或空榜放行，全部失败保留原错", async () => {
  for (const [key, invalid, code] of [
    ["/categories", () => { throw Object.assign(new Error("拒绝"), { code: "BAD_URL" }); }, "BAD_URL"],
    ["completed", () => new Response(null, { status: 403 }), "UPSTREAM"],
    ["completed", () => chart(2), "UPSTREAM"],
    ["hot", () => chart(2), "UPSTREAM"],
    ["hot", () => Response.json({ page: 1, total: 1, pageSize: 30, items: [{ ...book, id: -1 }] }), "UPSTREAM"],
    ["hot", () => Response.json({ page: 1, total: 0, pageSize: 30, items: [] }), "UPSTREAM"],
  ]) {
    const { runtime, calls } = homeFixture(current => {
      if (current === key) return invalid();
      if (current === "/categories") return Response.json([]);
      if (current === "completed" && key === "hot") throw timeout();
      return chart();
    });
    await assert.rejects(runtime.call("home"), { code });
    assert.equal(calls.includes("new"), false);
    assert.equal(calls.includes("hot"), key === "hot");
  }
  const original = timeout();
  const { runtime } = homeFixture(key => {
    if (key === "completed") throw original;
    return new Response(null, { status: 503 });
  });
  await assert.rejects(runtime.call("home"), err => err === original);
});

test("剧果 · 访客会话限定到原始播放列表及其子地址，拒绝客户端直连", async () => {
  const { catalog, calls } = fixture([{ body: detail }, { body: detail }, { body: play, cookie: sample }]);
  const d = await catalog.detail("huangju", "test-10");
  assert.equal(d.totalEpisodes, 6);
  assert.equal(d.officialUrl, "https://huangju.net/drama/test-10/ep-1");
  assert.deepEqual(d.episodes, [{ id: "test-10:31", name: "第3集" }]);
  const result = await catalog.play("huangju", { id: d.episodes[0].id, direct: true });
  assert.equal(result.type, "hls");
  assert.match(result.url, /^\/api\/hls\?/);
  assert.doesNotMatch(result.url, /fixture/);
  const session = new URL(result.url, "http://localhost").searchParams.get("hj");
  const guest = guestSession(session, url);
  const child = "https://video.huangju.net/demo/chunk.ts";
  assert.throws(() => guestSession(session, child), /不属于/);
  assert.throws(() => guest.allowChild("https://other.example.org/chunk.ts"), /非本站/);
  guest.allowChild(child);
  assert.equal(guestSession(session, child).cookie, "session=fixture");
  assert.deepEqual(calls, ["/dramas/test-10", "/dramas/test-10", "/play/31"]);
});

test("剧果 · 未开放、错剧、非本站地址或访客会话失效时终止", async () => {
  const { runtime } = fixture([{ body: detail }, { body: book }]);
  await assert.rejects(runtime.call("play", ["", "test-10:22"]), /未开放/);
  await assert.rejects(runtime.call("detail", ["test-33"]), /不匹配/);
  for (const bad of [
    { body: { ...play, dramaId: 99 }, cookie: sample },
    { body: { ...play, url: "https://not-huangju.net/demo.m3u8" }, cookie: sample },
    { body: play, cookie: sample.replace("60", "0") },
    { body: play, cookie: sample.replace("Secure", "HttpOnly") },
    { body: play, cookie: sample.replace(".huangju.net", "example.com") }
  ]) {
    const { catalog } = fixture([{ body: detail }, bad]);
    await assert.rejects(catalog.play("huangju", { id: "test-10:31" }), /剧果/);
  }
});

test("剧果 · 官网专题按剧目去重，隔离非本站封面与未知专题", async () => {
  const tid = "topic:ai-adult-short-drama";
  const link = '<a href="/drama/demo-5/ep-1"><img src="https://example.com/test.jpg">' +
    '<span>共 7 集</span><h3>示例 &amp; 测试</h3></a>';
  const html = '<link rel="canonical" href="https://huangju.net/topic/ai-adult-short-drama">' + link + link;
  const { runtime, calls } = fixture([{ body: html }, { body: html.replace("/topic/", "/bad/") }]);
  const page = await runtime.call("category", [tid]);
  assert.equal(page.list.length, 1);
  assert.equal(page.list[0].vod_name, "示例 & 测试");
  assert.equal(page.list[0].vod_total, 7);
  assert.equal(page.list[0].vod_pic, "");
  assert.equal((await runtime.call("category", [tid, 2])).list.length, 0);
  await assert.rejects(runtime.call("category", ["topic:other"]), /分类无效/);
  await assert.rejects(runtime.call("category", [tid]), /专题地址/);
  assert.deepEqual(calls, Array(2).fill("/topic/ai-adult-short-drama"));
});

test("剧果 · 仅目录请求在连接中断时重试一次", async () => {
  let attempts = 0;
  const runtime = createHuangjuRuntime(async () => {
    attempts++;
    throw Object.assign(new Error("reset"), { code: "ECONNRESET" });
  });
  await assert.rejects(runtime.call("category", ["hot", 1]), /reset/);
  assert.equal(attempts, 2);
  await assert.rejects(runtime.call("detail", ["test-10"]), /reset/);
  assert.equal(attempts, 3);
});

test("剧果 · 同域海报冷却不阻断访客清单、分片与普通视频", async t => {
  const { catalog } = fixture([{ body: detail }, { body: play, cookie: sample }]);
  const result = await catalog.play("huangju", { id: "test-10:31", direct: true });
  const server = createServer({ provider: {}, catalog, sources: {}, webDir: process.cwd() });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = "http://127.0.0.1:" + server.address().port;
  const cover = base + "/api/media?poster=1&u=" + encodeURIComponent("https://video.huangju.net/img.jpg");
  const replies = [];
  // 只替换 HTTPS 传输，保留实际的 HTTP 路由、访客会话与上游保护。
  t.mock.method(https, "request", ({ hostname, path, headers }) => {
    const [statusCode, type, body] = replies.shift();
    assert.equal(hostname, "video.huangju.net");
    assert.equal(headers.cookie, path.startsWith("/demo/") ? "session=fixture" : undefined);
    const stream = Object.assign(Readable.from([Buffer.from(body)]), { statusCode, headers: { "content-type": type } });
    const req = new EventEmitter();
    req.end = () => req.emit("response", stream);
    return req;
  });
  for (const type of ["text/html", "image/svg+xml", "video/mp4", "application/octet-stream"]) {
    replies.push([200, type, "not a poster"]);
    assert.equal((await fetch(cover)).status, 502);
  }
  replies.push([200, "image/jpeg", "jpeg"]);
  assert.equal(await (await fetch(cover)).text(), "jpeg");
  for (const status of [403, 429, 503]) {
    replies.push([status, "text/plain", "unavailable"]);
    assert.equal((await fetch(cover)).status, 502);
  }
  assert.equal((await fetch(cover)).status, 503);
  replies.push([200, "application/vnd.apple.mpegurl", "#EXTM3U\n#EXTINF:5,\nchunk.ts\n"]);
  const playlist = await fetch(base + result.url);
  assert.equal(playlist.status, 200);
  const segment = (await playlist.text()).trim().split("\n").at(-1);
  assert.match(segment, /^\/api\/media/);
  replies.push([200, "video/mp2t", "chunk"]);
  assert.equal(await (await fetch(base + segment)).text(), "chunk");
  replies.push([200, "video/mp2t", "guest"]);
  assert.equal(await (await fetch(base + segment + "&poster=1")).text(), "guest");
  replies.push([200, "video/mp4", "video"]);
  const video = base + "/api/media?u=" + encodeURIComponent("https://video.huangju.net/plain.mp4");
  assert.equal(await (await fetch(video, { headers: { accept: "image/*" } })).text(), "video");
  replies.push([416, "text/plain", "out of range"]);
  assert.equal((await fetch(video, { headers: { range: "bytes=100-" } })).status, 416);
  assert.equal((await fetch(cover)).status, 503);
  assert.equal(replies.length, 0);
});
