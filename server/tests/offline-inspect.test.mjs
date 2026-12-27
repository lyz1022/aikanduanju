import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { inspectMedia, scanOffline, serveExternal, readSeasonPlot } from "../offline-inspect.mjs";

async function fixture(t) {
  const tmp = await fs.mkdtemp(path.join(tmpdir(), "offline-check-"));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  const root = path.join(tmp, "库");
  const dir = path.join(root, "测试", "Season 02");
  await fs.mkdir(dir, { recursive: true });
  return { root, dir, tmp, file: path.join(dir, "测试 - S02E148.mp4") };
}

test("离线扫描只读，校验季号，区分重复内容、硬链接、临时文件和未知集号", async t => {
  const { root, dir, file } = await fixture(t);
  await fs.writeFile(file, "1234");
  const another = path.join(dir, "S02E09.mp4");
  await fs.writeFile(another, "abcd");
  await fs.writeFile(path.join(dir, "S03E001.mp4"), "0");
  await fs.writeFile(path.join(dir, "S02E00.mp4"), "12");
  await fs.writeFile(path.join(dir, "S02E01.part.mp4"), "12345");
  await fs.writeFile(path.join(dir, "S02E01.mp4.abcd.part"), "abcdef");
  const known = path.join(dir, "测试 - S02E1002.mp4");
  await fs.copyFile(file, known);
  await fs.link(another, path.join(dir, "S02E10.mp4"));
  const files = await fs.readdir(dir);
  const result = await scanOffline(root, { known: [known], duplicates: true });
  assert.equal(result.external.length, 2);
  const ep = result.external.find(item => item.episode === 148);
  assert.equal(ep.file, file);
  assert.equal(ep.title, "测试");
  assert.equal(ep.season, 2);
  assert.equal(result.unrecognized, 2);
  assert.equal(result.videoBytes, 15);
  assert.equal(result.temporaryBytes, 11);
  assert.equal(result.duplicateBytes, 4);
  assert.deepEqual(result.duplicates[0].files.sort(), [file, known].sort());
  assert(result.freeBytes > 0 && result.totalBytes >= result.freeBytes);
  assert.deepEqual(await fs.readdir(dir), files);
  await assert.rejects(scanOffline(root, { signal: AbortSignal.abort() }), { name: "AbortError" });
});

test("拒绝跨目录、父目录链接、文件链接及伪造的外部媒体定位", async t => {
  const { root, dir, file, tmp } = await fixture(t);
  const other = path.join(tmp, "S01E01.mp4");
  await fs.writeFile(other, "abc");
  await fs.symlink(other, file);
  const nested = path.join(dir, "link");
  await fs.symlink(tmp, nested);
  for (const p of [other, file, path.join(nested, "S01E01.mp4"), dir + "/../Season 02/x.mp4"]) {
    await assert.rejects(inspectMedia(root, p));
    await assert.rejects(serveExternal({ method: "GET" }, {}, root, p), { code: "NOT_FOUND" });
  }
  assert.equal((await scanOffline(root)).skipped, 2);
  await assert.rejects(scanOffline(nested), { code: "BAD_INPUT" });
});

test("外部 MP4 使用扫描快照播放，支持 HEAD、206、416，文件变更后拒绝播放", async t => {
  const { root, file } = await fixture(t);
  await fs.writeFile(file, "abcdefgh");
  const [ep] = (await scanOffline(root)).external;
  const server = createServer((req,res) => serveExternal(req,res,root,file,ep).catch(() => res.writeHead(404).end()));
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const url = "http://127.0.0.1:" + server.address().port;
  assert.equal(await (await fetch(url)).text(), "abcdefgh");
  const head = await fetch(url, { method: "HEAD" });
  assert.equal(head.headers.get("content-length"), "8");
  assert.equal(head.headers.get("content-range"), null);
  assert.equal(await head.text(), "");
  const part = await fetch(url, { headers: { range: "bytes=2-4" } });
  assert.equal(part.status, 206);
  assert.equal(part.headers.get("content-range"), "bytes 2-4/8");
  assert.equal(await part.text(), "cde");
  const bad = await fetch(url, { headers: { range: "bytes=25-" } });
  assert.equal(bad.status, 416);
  assert.equal(bad.headers.get("content-range"), "bytes */8");
  await fs.rename(file, file + ".old");
  await fs.writeFile(file, "12345678");
  assert.equal((await fetch(url)).status, 404);
});

const available = ["ffmpeg", "ffprobe"].every(cmd => spawnSync(cmd, ["-protocols"]).stdout?.toString().includes("  fd\n"));
test("实际视频快检与限速深检、损坏文件、工具不可用及取消", { skip: !available, timeout: 15000 }, async t => {
  const { root, file } = await fixture(t);
  const proc = spawnSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=s=128x96:r=25",
    "-f", "lavfi", "-i", "sine", "-t", "1", "-c:v", "libx264", "-c:a", "aac", "-movflags", "+faststart", file]);
  assert.equal(proc.status, 0, proc.stderr.toString());
  const good = await inspectMedia(root, file);
  assert.equal(good.ok, true);
  assert.equal(good.width, 128);
  assert.equal(good.codec, "h264");
  assert.equal(good.audio, true);
  assert.equal(good.deep, false);
  assert.equal((await inspectMedia(root, file, { deep: true })).ok, true);
  await assert.rejects(inspectMedia(root,file,{ ffprobe:path.join(root,"missing") }),{ code:"BUSY" });
  await assert.rejects(inspectMedia(root,file,{ signal:AbortSignal.abort() }),{ name:"AbortError" });
  await assert.rejects(inspectMedia(root,file,{ timeoutMs:1 }),{ code:"TIMEOUT" });
  await fs.truncate(file, good.bytes - 3000);
  assert.equal((await inspectMedia(root, file, { deep: true })).ok, false);
  await fs.writeFile(file, "not a video");
  assert.equal((await inspectMedia(root, file)).ok, false);
});

test("分季 NFO 仅接受对应季度的本地常规文件，忽略整剧、其他季度和链接",async t=>{
  const {root,dir,tmp}=await fixture(t);
  const data='<season><seasonnumber>2</seasonnumber><plot>少年 &amp; 月光</plot></season>';
  await fs.writeFile(path.join(dir,'tvshow.nfo'),data);
  assert.equal(await readSeasonPlot(root,dir,2),'');
  const file=path.join(dir,'season.nfo');
  await fs.writeFile(file,data);
  assert.equal(await readSeasonPlot(root,dir,2),'少年 & 月光');
  assert.equal(await readSeasonPlot(root,dir,3),'');
  await fs.rename(file,path.join(tmp,'other.nfo'));
  await fs.symlink(path.join(tmp,'other.nfo'),file);
  assert.equal(await readSeasonPlot(root,dir,2),'');
});
