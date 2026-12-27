import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, unlink, truncate } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { createDownloads } from "../downloads.mjs";

import { createCatalog } from "../catalog.mjs";
import { createLinkedMedia } from "../sources/linked-media.mjs";
import { hlsProxyPath } from "../media.mjs";

test("HLS 代理保留有效分片扩展名，不采用查询参数或伪造后缀", () => {
  assert.equal(hlsProxyPath("https://example.invalid/video.M4S?name=.ts", "auto"), "/api/media.m4s");
  assert.equal(hlsProxyPath("https://example.invalid/file.js?name=.ts", "auto"), "/api/media");
  assert.equal(hlsProxyPath("https://example.invalid/stream", "manifest"), "/api/hls.m3u8");
  assert.equal(hlsProxyPath("https://example.invalid/clip.mp4", "media"), "/api/media.mp4");
});

const available = ["ffmpeg", "ffprobe"].every(bin => spawnSync(bin, ["-version"]).status === 0);

test("下载 · 用合成 HLS 验证选集、顺序变动、文件丢失、截断及补集去重", {
  skip: available ? false : "本机需要 ffmpeg 和 ffprobe", timeout: 30000
}, async t => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "hg-download-"));
  const segmentRanges = [];
  const server = createServer(async (req, res) => {
    const name = req.url === "/api/hls" ? "index.m3u8" : "sample0.ts";
    res.setHeader("Content-Type", name === "index.m3u8" ? "application/vnd.apple.mpegurl" : "video/mp2t");
    if (name === "index.m3u8") {
      const playlist = await readFile(path.join(dataDir, name), "utf8");
      const sample = "https://example.invalid/sample0.ts";
      res.end(playlist.replace("sample0.ts", hlsProxyPath(sample, "auto") + "?u=" + encodeURIComponent(sample) + "&at=test"));
    } else if (req.url.startsWith("/api/media.ts?")) {
      segmentRanges.push(req.headers.range);
      res.end(await readFile(path.join(dataDir, name)));
    } else {
      res.writeHead(404); res.end();
    }
  });
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await rm(dataDir, { recursive: true, force: true });
  });
  execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=c=navy:s=64x96:r=10:d=1",
    "-c:v", "libx264", "-f", "hls", "-hls_segment_filename", "sample%d.ts", "index.m3u8"], { cwd: dataDir });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const plays = [];
  let numbers = [1, 3, 4];
  const catalog = {
    async detail(source, id) {
      return { source, id, title: source === "huangtao" ? "黄桃样片" : "本地合成片", episodes: numbers.map(n => ({ id: id + ":" + n, name: "第" + n + "集" })) };
    },
    async play(source, { id }) {
      plays.push([source, id]);
      return { type: "hls", url: "/api/hls" };
    }
  };
  const options = { dataDir, catalog, selfBase: "http://127.0.0.1:" + server.address().port, log() {} };
  let manager = createDownloads(options);
  const body = { source: "huangguo", id: "42", mode: "missing" };
  const selected = { ...body, mode: "selection", episodeIds: ["42:4", "42:1"], merge: false };
  async function complete(task) {
    while (["queued", "running", "merging"].includes(manager.get(task.id).status)) await wait(20);
    const result = manager.get(task.id);
    assert.equal(result.status, "done", result.episodes[0].error || result.error);
    assert.ok(result.episodes.every(ep => ep.bytes > 0 && ep.status === "done" && ep.codec === "h264"));
    return result;
  }
  await assert.rejects(manager.create({ ...selected, episodeIds: [] }), /请选/);
  await assert.rejects(manager.create({ ...selected, episodeIds: ["42:2"] }), /变化/);
  const first = await manager.create(selected);
  await assert.rejects(manager.create(body), /当前任务/);
  const result = await complete(first);
  assert.deepEqual(plays, [["huangguo", "42:1"], ["huangguo", "42:4"]]);
  // 在第一集与第三集之间插入第二集。原第四集的位置已变化，不得再次下载它。
  numbers = [1, 2, 3, 4];
  // 界面状态先于 run_finish 持久化。重启时须等旧实例释放索引，避免两个下载器并发覆盖。
  await manager.shutdown();
  manager = createDownloads(options);
  await manager.ready;
  const added = await complete(await manager.create(body));
  assert.equal(added.merge, false);
  assert.deepEqual(added.episodes.map(ep => ep.epId), ["42:2", "42:3"]);
  await assert.rejects(manager.create(body), /已齐全/);
  await unlink(path.join(result.dir, "本地合成片 - S01E01.mp4"));
  await truncate(path.join(result.dir, "本地合成片 - S01E04.mp4"), 2);
  const repair = await complete(await manager.create(body));
  assert.deepEqual(repair.episodes.map(ep => ep.epId), ["42:1", "42:4"]);
  await assert.rejects(manager.create(body), /已齐全/);
  assert.equal(plays.length, 6);
  assert.ok(segmentRanges.length >= 6);
  assert.ok(segmentRanges.every(value => value === undefined), "黄果 HLS 独立分片必须完整读取");
  segmentRanges.length = 0;
  await complete(await manager.create({ ...selected, source: "huangtao", id: "99", episodeIds: ["99:4"] }));
  assert.ok(segmentRanges.length > 0);
  assert.ok(segmentRanges.every(value => value === undefined), "黄桃 HLS 独立分片必须完整读取");
  await manager.shutdown();
});

test("五个片单来源通过真实 FFmpeg 写入样片，追加分集只补新增，换片单保留旧文件", {
  skip: available ? false : "本机需要 ffmpeg 和 ffprobe", timeout: 30000
}, async t => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "hg-linked-flow-"));
  const sample = execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=c=green:s=64x96:r=10:d=1",
    "-c:v", "libx264", "-movflags", "frag_keyframe+empty_moov", "-f", "mp4", "pipe:1"]);
  const server = createServer((req, res) => {
    const request = new URL(req.url, "http://localhost");
    if (request.pathname !== "/api/media" || !/^https:\/\/media\.example\.org\/[abc]\.mp4$/.test(request.searchParams.get("u"))) {
      res.writeHead(404); res.end(); return;
    }
    res.writeHead(200, { "Content-Type": "video/mp4", "Content-Length": sample.length });
    res.end(sample);
  });
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await rm(dataDir, { recursive: true, force: true });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const urls = { heitao: "https://heitaodj.com/index.php/vod/detail/id/57.html",
    jinguoduanju: "https://jinguoduanju.app/play/57", "duanju-one": "https://duanju.one/drama/57",
    yeguo: "https://yeguodj.com/drama/detail/57/", huangdou: "" };
  const linkedMedia = createLinkedMedia(dataDir);
  const sources = {
    linkedMedia,
    get: id => ({ id, type: id === "huangdou" ? "local" : "js", builtin: true }),
    runtime: id => ({ call: async () => ({ list: [{ vod_id: "57", vod_name: "离线样片",
      vod_total: 5, vod_official_url: urls[id] }] }) })
  };
  const catalog = createCatalog({ sources, provider: {} });
  const manager = createDownloads({ catalog, dataDir, selfBase: "http://127.0.0.1:" + server.address().port, log() {} });
  for (const source of Object.keys(urls)) {
    const body = { source, id: "57", mode: "missing" };
    const first = { number: 1, url: "https://media.example.org/a.mp4" };
    const extra = { number: 5, url: "https://media.example.org/b.mp4" };
    const run = async (rows, expected) => {
      await linkedMedia.save(source, "57", rows);
      const task = await manager.create(body);
      while (["running", "queued"].includes(manager.get(task.id).status)) await wait(15);
      const done = manager.get(task.id);
      assert.equal(done.status, "done", done.episodes[0].error);
      assert.equal(done.episodes.length, 1);
      assert.equal(done.episodes[0].name, "第" + expected + "集");
      assert.equal(done.episodes[0].codec, "h264");
      await assert.rejects(manager.create(body), /已齐全/);
      return done;
    };
    const one = await run([first], 1);
    await run([first, extra], 5);
    await run([{ ...first, url: "https://media.example.org/c.mp4" }, extra], 1);
    const old = path.join(one.dir, one.library.seriesName + " - S01E01-" + one.episodes[0].epId.split(":").pop() + ".mp4");
    assert.equal((await readFile(old)).length, one.episodes[0].bytes);
  }
});
