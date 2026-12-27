import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, stat, symlink, unlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createDownloads } from "../downloads.mjs";
import { createServer } from "../http.mjs";

async function fixture(t) {
  const dataDir = await mkdtemp(path.join(tmpdir(), "aikan-local-"));
  t.after(() => rm(dataDir, { recursive: true, force: true, maxRetries: 3 }));
  const dir = path.join(dataDir, "downloads");
  await mkdir(dir);
  const bytes = Buffer.from("0123456789");
  async function episode(id, index) {
    const file = id + ".mp4";
    await writeFile(path.join(dir, file), bytes);
    const { mtimeMs } = await stat(path.join(dir, file));
    return { epId: id, file, bytes: bytes.length, modified: mtimeMs, index,
      status: "done", quality: "1080p", codec: "hevc" };
  }
  const first = await episode("first", 0);
  const fourth = await episode("fourth", 3);
  const task = (key, episodes, extra = {}) => ({
    id: "dl-" + key + "-010203", source: "hg", seriesId: "season1", status: "done",
    merged: { status: "none" }, dir, episodes, ...extra,
  });
  const tasks = [
    task("a", [first, { ...first, index: 1, epId: "partial", status: "pending" }], { status: "canceled" }),
    task("b", [fourth]),
    task("c", [await episode("other", 0)], { source: "other" }),
    task("d", [await episode("season2", 0)], { seriesId: "season2" }),
    task("e", [{ ...first, epId: "noFile", file: "", inMerged: true }], {
      merged: await episode("movie", 0), mergeOnly: true, keepEpisodes: false,
    }),
    task("f", [{ ...first, epId: "bad", modified: 0 }]),
  ];
  await writeFile(path.join(dir, "tasks.json"), JSON.stringify({version:1, tasks}));
  const detail = { source: "hg", id: "season1", builtin: true, title: "测试",
    episodes: [{id:"first"}, {id:"partial"}, {id:"third"}, {id:"fourth"}] };
  const catalog = { detail: async () => detail };
  const manager = createDownloads({ dataDir, provider: {}, catalog, concurrency: 0, log(){} });
  await manager.ready;
  const lookup = () => manager.localEpisodes("hg", "season1");
  return { manager, lookup, dir };
}

test("按来源和剧 ID 聚合独立分集，忽略未完成、合并成片和已被替换的分集", async t => {
  const { manager, lookup, dir } = await fixture(t);
  assert.deepEqual(await lookup(), {
    source:"hg", id:"season1", active:false, items:[
      { id:"first", file:"/api/downloads/dl-a-010203/episodes/0", codec:"hevc", quality:"1080p" },
      { id:"fourth", file:"/api/downloads/dl-b-010203/episodes/3", codec:"hevc", quality:"1080p" },
    ],
  });
  const job = await manager.create({source:"hg", id:"season1", mode:"selection", episodeIds:["third"]});
  const queued = await lookup();
  assert.equal(queued.active,true);
  assert.deepEqual(queued.items.map(ep=>ep.id), ["first","fourth"]);
  await manager.cancel(job.id);
  assert.equal((await lookup()).active,false);
  await utimes(path.join(dir,"fourth.mp4"),10,10);
  await unlink(path.join(dir,"first.mp4"));
  assert.deepEqual((await lookup()).items,[]);
});

test("本地索引与播放都需站点口令，稳定下载 URL 支持 HEAD 和 Range，缓存后被替换的文件不可播放", async t => {
  const { manager, dir } = await fixture(t);
  const server = createServer({ provider:{}, catalog:{}, sources:{}, webDir:process.cwd(),
    token:"test-local", downloads:manager });
  await new Promise(resolve=>server.listen(0,"127.0.0.1", resolve));
  t.after(()=>server.close());
  const base = "http://127.0.0.1:" + server.address().port;
  const query = "/api/downloads/local?source=hg&id=season1";
  const get = (url, method="GET", headers={}) =>
    fetch(base+url,{method,headers:{authorization:"Bearer test-local",...headers}});
  assert.equal((await fetch(base+query)).status,401);
  assert.equal((await get("/api/downloads/local?id=season1")).status,400);
  const response = await get(query);
  assert.equal(response.status,200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const {items} = await response.json();
  const file = items.find(ep=>ep.id==="fourth").file;
  assert.equal((await fetch(base+file)).status,401);
  const head = await get(file,"HEAD");
  assert.equal(head.status,200);
  assert.equal(head.headers.get("content-length"),"10");
  const part = await get(file,"GET",{range:"bytes=3-6"});
  assert.equal(part.status,206);
  assert.equal(part.headers.get("content-range"),"bytes 3-6/10");
  assert.equal(await part.text(),"3456");
  assert.equal((await get(file,"GET",{range:"bytes=20-30"})).status,416);
  const target = path.join(dir,"fourth.mp4");
  await writeFile(target,"truncated");
  assert.equal((await get(file)).status,404);
  await unlink(target);
  await symlink("first.mp4",target);
  assert.equal((await get(file)).status,404);
  assert.deepEqual((await (await get(query)).json()).items.map(e=>e.id), ["first"]);
});
