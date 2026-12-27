// 使用真实的 HTTP 服务、SQLite 与源进程，外部网页全部由内存样本替代。
import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createCatalog } from "../catalog.mjs";
import { createServer } from "../http.mjs";
import { openDb } from "../db.mjs";
import { UserStore } from "../users.mjs";
import { SourceManager } from "../sources/manager.mjs";

test("新增来源与原有来源共存，同名同 ID 的收藏与集数变动按来源隔离", async t => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "hg-sources-"));
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const sources = new SourceManager({ builtinDir: path.join(root, "sources/builtin"), dataDir });
  const provider = {};
  const catalog = createCatalog({ provider, sources });
  const db = openDb(dataDir);
  const users = new UserStore(db);
  const { token, user } = users.register("tests", randomUUID());
  const webDir = path.join(root, "web");
  const server = createServer({ provider, sources, users, catalog, webDir });
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    sources.close();
    db.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  async function api(route) {
    const result = await fetch("http://127.0.0.1:" + server.address().port + "/api/" + route, {
      headers: { "X-Auth-Token": token }
    });
    const data = await result.json();
    assert.equal(result.status, 200, JSON.stringify(data));
    return data;
  }
  const ids = ["hema", "huangguo", "yeguo", "huangdou", "huangtao"];
  const all = await api("sources");
  assert.equal(all.active, "hongguo");
  assert.deepEqual(all.sources.map(s => s.id).sort(), [...ids, "haokan", "huolong", "duanju-one", "heitao", "huangju", "jinguoduanju", "hongguo", "qimao", "xifan", "xingya"].sort());
  assert.throws(() => sources.remove("huangdou"), { code: "PROTECTED" });
  await mkdir(path.join(dataDir, "huangdou"));
  const save = total => writeFile(path.join(dataDir, "huangdou/library.json"), JSON.stringify({
    dramas: [{ source: "huangdou", sourceId: "42", title: "示例", totalEpisode: String(total) }]
  }));
  await save(10);
  assert.match((await api("home?source=huangdou")).items[0].remarks, /10集/);
  let current = 10;
  const pages = {
    hema: () => '<script id="__NEXT_DATA__">' + JSON.stringify({ props: { pageProps: {
      bookInfoVo: { bookId: "42", bookName: "示例", totalChapterNum: current },
      chapterList: [{ chapterId: 5, chapterIndex: 1, isCharge: 0, chapterVideoVo: { mp4: "https://dzzt-video.cbread.cn/5.mp4" } }]
    } } }) + "</script>",
    huangguo: () => JSON.stringify({ status: 1, data: { id: 42, title: "示例", episode_count: current,
      episodes: [{ ep_num: 1, status: 1 }] } }),
    huangtao: () => '<link rel="canonical" href="https://aihuangdou.com/drama/42/">' +
      '<div class="detail-top"><h1>示例</h1></div><div id="nineEpisodeGrid" data-total="' + current +
      '"><a href="/video/42/"><b>1</b></a></div>',
    yeguo: () => '<script type="application/ld+json">' + JSON.stringify({ "@graph": [
      { "@type": "CreativeWorkSeries", name: "示例", url: "https://yeguodj.com/drama/detail/42/", numberOfEpisodes: current }
    ] }) + "</script>"
  };
  for (const [id, page] of Object.entries(pages)) {
    const rt = sources.runtime(id);
    rt.handleFetch = ({ id, payload }) => rt.worker.send({ type: "fetch-result", id, ok: true,
      result: { status: 200, ok: true, url: payload.url, text: page() } });
  }

  for (const source of ids) {
    const d = await api("detail?source=" + source + "&id=42");
    assert.equal(d.totalEpisodes, 10);
    assert.equal(d.episodes.length, ["hema", "huangguo", "huangtao"].includes(source) ? 1 : 0);
    if (source === "huangdou") assert.equal(d.localIndex, true);
    else assert.match(d.officialUrl, /^https:\/\//);
    users.addFavorite(user.id, d);
    users.addFollow(user.id, d);
  }
  assert.equal((await api("me/favorites")).items.length, ids.length);
  assert.deepEqual((await api("me/follows/updates")).updates, []);
  current += 1;
  await save(12);
  assert.match((await api("home?source=huangdou")).items[0].remarks, /12集/);
  const { updates } = await api("me/follows/updates?force=1");
  assert.deepEqual(Object.fromEntries(updates.map(u => [u.source, u.added])),
    { hema: 1, huangguo: 1, yeguo: 1, huangdou: 2, huangtao: 1 });
});

test("非内置来源或不匹配的链接无法注入站外入口", async () => {
  const entry = { id: "hema", builtin: true, type: "js" };
  const vod = { vod_id: "42", vod_total: 10, vod_official_url: "https://example.invalid/drama/42" };
  const sources = { get: () => entry, runtime: () => ({ call: () => ({ list: [vod] }) }) };
  const catalog = createCatalog({ provider: {}, sources });
  assert.equal((await catalog.detail("hema", "42")).officialUrl, undefined);
  vod.vod_official_url = "https://www.kuaikaw.cn/drama/42";
  assert.equal((await catalog.detail("hema", "43")).officialUrl, undefined);
  entry.builtin = false;
  assert.equal((await catalog.detail("hema", "42")).officialUrl, undefined);
});

test("五个授权片单入口使用同一播放和补集协议，不接受错剧或替换后的旧集号", async t => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "hg-linked-integration-"));
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const sources = new SourceManager({ builtinDir: path.join(root, "sources/builtin"), dataDir });
  const pages = {
    "duanju-one": "https://duanju.one/drama/42",
    heitao: "https://heitaodj.com/index.php/vod/detail/id/42.html",
    jinguoduanju: "https://jinguoduanju.app/play/42",
    yeguo: "https://yeguodj.com/drama/detail/42/",
    huangdou: ""
  };
  const token = randomUUID();
  sources.runtime = source => ({
    call: async method => {
      assert.equal(method, "detail");
      return { list: [{ vod_id: "42", vod_name: "示例", vod_total: 6, vod_official_url: pages[source] }] };
    }
  });
  const catalog = createCatalog({ provider: {}, sources });
  const server = createServer({ provider: {}, sources, catalog, token, webDir: path.join(root, "web") });
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    sources.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const endpoint = "http://127.0.0.1:" + server.address().port + "/api/downloads/linked-media";
  const headers = { Authorization: "Bearer " + token, "Content-Type": "application/json" };
  assert.equal((await fetch(endpoint + "?source=heitao&id=42")).status, 401);
  for (const source of Object.keys(pages)) {
    const id = "42";
    const save = async episodes => {
      const response = await fetch(endpoint, { method: "POST", headers, body: JSON.stringify({ source, id, episodes }) });
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { ok: true, count: episodes.length });
    };
    const first = await catalog.detail(source, id);
    assert.equal(first.canLinkMedia, true);
    assert.equal(first.linkedMedia, false);
    const clips = [{ number: 1, url: "https://media.example.org/first.mp4" },
      { number: 4, url: "https://media.example.org/fourth.m3u8" }];
    await save(clips);
    const linked = await catalog.detail(source, id);
    assert.equal(linked.linkedMedia, true);
    assert.equal(linked.totalEpisodes, 6);
    assert.deepEqual(linked.episodes.map(ep => ep.name), ["第1集", "第4集"]);
    const play = i => catalog.play(source, { id: linked.episodes[i].id, direct: true });
    assert.match((await play(0)).url, /^\/api\/media\?/);
    assert.match((await play(1)).url, /^\/api\/hls\?/);
    await save([{ number: 1, url: "https://media.example.org/new.mp4" }]);
    await assert.rejects(play(0), { code: "NOT_FOUND" });
    await save([]);
    assert.equal((await catalog.detail(source, id)).linkedMedia, false);
    await assert.rejects(play(1), { code: "NOT_FOUND" });
  }
});

test("极空间精简配置只启用九个来源，复扫不恢复停用项，原配置和片单仍保留", async t => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "hg-enabled-"));
  const webDir = fileURLToPath(new URL("../../web", import.meta.url));
  const builtinDir = fileURLToPath(new URL("../../sources/builtin", import.meta.url));
  const config = path.join(dataDir, "config.json");
  await writeFile(config, JSON.stringify({ activeId: "duanju-one" }));
  const disabledSources = "duanju-one, heitao,jinguoduanju,xingya,yeguo,huangdou";
  const sources = new SourceManager({ builtinDir, dataDir, disabledSources });
  const token = randomUUID();
  const catalog = createCatalog({ provider: {}, sources });
  const server = createServer({ provider: {}, sources, catalog, webDir, token });
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    sources.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const call = route => fetch("http://127.0.0.1:" + server.address().port + "/api/" + route,
    { headers: { Authorization: "Bearer " + token } });
  sources.scan();
  const { active, sources: list } = await (await call("sources")).json();
  assert.equal(active, "hongguo");
  assert.deepEqual(list.map(item => item.id).sort(),
    ["haokan", "hema", "hongguo", "huangguo", "huangju", "huangtao", "huolong", "qimao", "xifan"]);
  for (const id of disabledSources.split(",").map(s => s.trim())) {
    assert.equal(sources.get(id), null);
    assert.throws(() => sources.setActive(id), { code: "NOT_FOUND" });
    assert.equal((await call("detail?source=" + id + "&id=42")).status, 404);
  }
  const old = [{ number: 1, url: "https://media.example.org/one.mp4" }];
  await sources.linkedMedia.save("duanju-one", "42", old);
  assert.equal((await call("downloads/linked-media?source=duanju-one&id=42")).status, 404);
  const blocked = await fetch("http://127.0.0.1:" + server.address().port + "/api/downloads/linked-media", {
    method: "POST", headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: JSON.stringify({ source: "duanju-one", id: "42", episodes: [] })
  });
  assert.equal(blocked.status, 404);
  const restored = new SourceManager({ builtinDir, dataDir, disabledSources: "" });
  t.after(() => restored.close());
  assert.equal(restored.activeId, "duanju-one");
  assert.deepEqual(await restored.linkedMedia.read("duanju-one", "42"), old);
});
