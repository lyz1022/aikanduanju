import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { writeLibraryMetadata } from "../library-metadata.mjs";

async function setup(t) {
  const rootDir = await mkdtemp(path.join(tmpdir(), "library-"));
  t.after(() => rm(rootDir, { force: true, recursive: true }));
  const seriesDir = path.join(rootDir, "测试");
  const seasonDir = path.join(seriesDir, "Season 02");
  await mkdir(seasonDir, { recursive: true });
  const detail = { source: "huangtao", id: "3", title: "测试第二季", actors: ["演员 & 甲", "乙"],
    score: 8.2, year: "2026", tags: ["校园", "职场", "职场"],
    desc: "简介 <情节> \x01 https://example.org/?token=secret", episodes: [{ id: "hidden" }] };
  return { seriesName: "测试 & 我", season: 2, seriesDir, seasonDir, rootDir, detail };
}

test("剧集 NFO 正确转义和去重，不含临时地址、分集参数，不改已有文件", async t => {
  const opts = await setup(t);
  const file = path.join(opts.seriesDir, "tvshow.nfo");
  const season = path.join(opts.seasonDir, "season.nfo");
  assert.deepEqual(await writeLibraryMetadata(opts), [file, season]);
  const nfoSeason = await readFile(season, "utf8");
  assert.match(nfoSeason, /<season>\s*<title>测试第二季<\/title>\s*<seasonnumber>2<\/seasonnumber>/);
  assert.match(nfoSeason, /<plot>简介 &lt;情节&gt;<\/plot>/);
  assert.match(nfoSeason, /<tag>职场<\/tag>/);
  const nfo = await readFile(file, "utf8");
  for (const field of ["<title>测试 &amp; 我</title>", "<year>2026</year>", "<rating>8.2</rating>",
    "<actor><name>演员 &amp; 甲</name></actor>", "简介 &lt;情节&gt;"]) assert.ok(nfo.includes(field));
  assert.equal(nfo.match(/<genre>/g).length, 2);
  assert.equal(nfo.match(/<tag>/g).length, 2);
  assert.match(nfo, /<outline>简介 &lt;情节&gt;<\/outline>/);
  assert.doesNotMatch(nfo, /secret|hidden|example.org|\x01/);
  opts.detail.desc = "不覆盖";
  assert.deepEqual(await writeLibraryMetadata(opts), []);
  assert.equal(await readFile(file,"utf8"), nfo);
});

test("拒绝越界目录、软链接目录和文件，任意相对路径不用于站内查询", async t => {
  const opts = await setup(t);
  const dir = path.join(opts.rootDir, "other");
  await mkdir(dir);
  await symlink(dir, path.join(opts.seriesDir, "fake"));
  const file = path.join(dir, "file");
  await writeFile(file, "old");
  await symlink(file, path.join(opts.seriesDir, "tvshow.nfo"));
  let called = false;
  opts.detail.cover = "/api/downloads";
  opts.catalog = { cover() { called = true; } };
  opts.request = () => { called = true; };
  assert.deepEqual(await writeLibraryMetadata(opts), [path.join(opts.seasonDir, "season.nfo")]);
  assert.equal(called, false);
  assert.equal(await readFile(file, "utf8"), "old");
  assert.deepEqual(await writeLibraryMetadata({ ...opts, seasonDir: path.join(opts.seriesDir, "fake") }), []);
  assert.deepEqual(await writeLibraryMetadata({ ...opts, rootDir: dir }), []);
});

test("关闭刮削不触发请求，受限网络或图片解析失败不影响 NFO", async t => {
  const opts = await setup(t);
  const logs = [];
  opts.log = line => logs.push(line);
  opts.detail.cover = "https://127.0.0.1/img.png?token=secret";
  opts.detail.fanart = "file:///secret";
  assert.deepEqual(await writeLibraryMetadata({ ...opts, settings: { nfo: false, poster: false, fanart: false } }), []);
  assert.equal(logs.length, 0);
  assert.deepEqual(await writeLibraryMetadata(opts), [path.join(opts.seriesDir, "tvshow.nfo"), path.join(opts.seasonDir, "season.nfo")]);
  assert.equal(logs.length, 2);
  assert.doesNotMatch(logs.join(""), /secret|token|127\.0\.0\.1/);
  assert.deepEqual(await readdir(opts.seasonDir), ["season.nfo"]);
});

const ff = { skip: spawnSync("ffmpeg", ["-version"]).status === 0 ? false : "需要 ffmpeg" };
function png(size) {
  return execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=green:s=" + size,
    "-frames:v", "1", "-c:v", "png", "-f", "image2pipe", "pipe:1"]);
}

test("站内目录封面只取一次并转为 JPEG，分季文件正确，真实横图才写背景", ff, async t => {
  const opts = await setup(t);
  opts.detail.cover = "/api/cover?source=huangtao&id=3";
  opts.detail.fanart = "https://example.org/bg.png";
  let calls = [];
  let image = png("96x128");
  opts.catalog = { async cover(...args) { calls.push(args); return {jpeg: image}; } };
  opts.request = async () => new Response(image);
  const poster = path.join(opts.seriesDir, "poster.jpg");
  const season = path.join(opts.seasonDir, "season02-poster.jpg");
  const bg = path.join(opts.seriesDir, "fanart.jpg");
  const first = await writeLibraryMetadata(opts);
  const flat = path.join(opts.seriesDir, "season02-poster.jpg");
  const folder = path.join(opts.seasonDir, "poster.jpg");
  assert.deepEqual(first.sort(), [path.join(opts.seriesDir, "tvshow.nfo"), path.join(opts.seasonDir, "season.nfo"),
    poster, season, flat, folder].sort());
  const jpeg = await readFile(poster);
  assert.equal(jpeg.toString("hex", 0, 3), "ffd8ff");
  for (const file of [season, flat, folder]) assert.deepEqual(await readFile(file), jpeg);
  image = png("128x96");
  assert.deepEqual(await writeLibraryMetadata(opts), [bg]);
  assert.deepEqual(calls, [["huangtao", "3"]]);
  assert.equal((await readFile(bg)).toString("hex", 0, 3), "ffd8ff");
});

test("站内封面返回的外链不带私有凭证且强制禁用内网。目录在等待期间被移走时不会重建或写入替换目录", ff, async t => {
  const opts = await setup(t);
  opts.detail.cover = "/api/cover?source=huangtao&id=3";
  opts.settings = { nfo:false };
  const image = png("96x128");
  const href = "https://example.org/img.png";
  const requests = [];
  opts.catalog = { cover: async () => ({href}) };
  opts.request = async (url, options) => {
    requests.push({ url, options });
    await rename(opts.seasonDir, opts.seasonDir + "-old");
    await mkdir(opts.seasonDir);
    return new Response(image);
  };
  assert.deepEqual(await writeLibraryMetadata(opts), []);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, href);
  assert.equal(requests[0].options.allowPrivate, false);
  assert.deepEqual(Object.keys(requests[0].options.headers).sort(), ["accept","accept-encoding","user-agent"]);
  assert.deepEqual(await readdir(opts.seasonDir), []);
  assert.deepEqual(await readdir(opts.seasonDir + "-old"), []);
});

async function record(file) {
  const stat = await lstat(file);
  return { path: file, bytes: stat.size, modified: stat.mtimeMs };
}

test("旧版程序 NFO 安全增补，保留原简介和标签，重复操作不写入，手动修改不能覆盖", async t => {
  const opts = await setup(t);
  opts.season = 1;
  const pathNfo = path.join(opts.seriesDir, "tvshow.nfo");
  const old = '<?xml version="1.0" encoding="UTF-8"?>\n<tvshow>\n  <title>剧名</title>\n  <plot>原始 &amp; 简介</plot>\n  <genre>都市</genre>\n</tvshow>\n';
  await writeFile(pathNfo, old);
  await writeLibraryMetadata(opts);
  assert.equal(await readFile(pathNfo, "utf8"), old);
  opts.owned = [await record(pathNfo)];
  assert.deepEqual(await writeLibraryMetadata(opts), [pathNfo]);
  const upgraded = await readFile(pathNfo, "utf8");
  assert.match(upgraded, /<plot>原始 &amp; 简介<\/plot>/);
  assert.match(upgraded, /<outline>原始 &amp; 简介<\/outline>/);
  assert.match(upgraded, /<tag>都市<\/tag>/);
  assert.doesNotMatch(upgraded, /情节|<genre>校园/);
  opts.owned = [await record(pathNfo)];
  assert.deepEqual(await writeLibraryMetadata(opts), []);
  const edited = old.replace("原始", "手写");
  await writeFile(pathNfo, edited);
  assert.deepEqual(await writeLibraryMetadata(opts), []);
  assert.equal(await readFile(pathNfo, "utf8"), edited);
  opts.owned = [{ ...await record(pathNfo), modified: 0 }];
  assert.deepEqual(await writeLibraryMetadata(opts), []);
  assert.equal(await readFile(pathNfo, "utf8"), edited);
});

test("平铺剧集目录不创建同名季档案或误写季海报", ff, async t => {
  const opts = await setup(t);
  opts.seasonDir = opts.seriesDir;
  opts.detail.cover = "/api/cover?source=huangtao&id=3";
  const image = png("96x128");
  opts.catalog = { cover: async () => ({ jpeg: image }) };
  const files = await writeLibraryMetadata(opts);
  assert.deepEqual(files.map(v => path.basename(v)).sort(), ["poster.jpg","season02-poster.jpg","tvshow.nfo"]);
});

test("分季使用各自的简介与图片，其他季的补全不能改写已有系列资料", ff, async t => {
  const opts = await setup(t);
  const season1 = path.join(opts.seriesDir, "Season 01");
  await mkdir(season1);
  opts.detail.cover = "/api/cover?source=huangtao&id=3";
  const images = [png("96x128"),png("96x132")];
  opts.catalog = { cover: async () => ({jpeg: images.shift()}) };
  const show = path.join(opts.seriesDir,"tvshow.nfo");
  const created = await writeLibraryMetadata({...opts, season:1, seasonDir:season1,
    detail: {...opts.detail, title:"测试第一季", desc:"第一季剧情", tags:[]}});
  const owned = await Promise.all(created.map(record));
  const before = await readFile(show,"utf8");
  await writeLibraryMetadata({...opts, owned});
  assert.equal(await readFile(show,"utf8"),before);
  assert.match(await readFile(path.join(opts.seasonDir,"season.nfo"),"utf8"),/情节/);
  const first = await readFile(path.join(season1, "poster.jpg"));
  const second = await readFile(path.join(opts.seasonDir, "poster.jpg"));
  assert.notDeepEqual(first, second);
  assert.deepEqual(await readFile(path.join(opts.seriesDir, "poster.jpg")), first);
  assert.deepEqual(await readFile(path.join(opts.seriesDir, "season02-poster.jpg")), second);
});

test("签名图过期或上游返回非图片，仅对红果同资源尝试公共 JPEG，日志不含链接或凭证", ff, async t => {
  const opts = await setup(t);
  opts.settings = { nfo: false };
  const hash = "aabbccdd".repeat(4);
  const cover = "https://p3-reading-sign.fqnovelpic.com/novel-pic/" + hash +
    "~tplv-81nmtwyey9-superreso-aifit:1200:0.image?token=secret";
  const fallback = "https://p3-novel.byteimg.com/novel-pic/" + hash + "~tplv-shrink:640:0.image";
  const calls = [], logs = [], warnings = [];
  const image = png("80x120");
  Object.assign(opts, { log: value => logs.push(value), onMissing: key => warnings.push(key),
    request: async url => {
      calls.push(url);
      return new Response(url === fallback ? image : "expired");
    } });
  opts.detail.cover = cover;
  assert.deepEqual(await writeLibraryMetadata(opts), []);
  assert.deepEqual(calls.splice(0), [cover]);
  assert.deepEqual(warnings.splice(0), ["poster"]);
  opts.detail.source = "hongguo";
  opts.detail.cover = cover.replace("fqnovelpic.com","fqnovelpic.com.example.org");
  assert.deepEqual(await writeLibraryMetadata(opts), []);
  assert.deepEqual(calls.splice(0), [opts.detail.cover]);
  warnings.length = 0;
  opts.detail.cover = cover;
  assert.equal((await writeLibraryMetadata(opts)).length, 4);
  assert.deepEqual(calls, [cover, fallback]);
  assert.deepEqual(warnings, []);
  assert.match(logs.join(""), /convert/);
  assert.doesNotMatch(logs.join(""), /secret|token|https|fqnovelpic|aabbccdd/);
});
