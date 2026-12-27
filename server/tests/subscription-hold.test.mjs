import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { openDb } from "../db.mjs";
import { createDownloads } from "../downloads.mjs";
import { createSubscriptions } from "../subscriptions.mjs";

const source = "hongguo", parent = "70000000000000001", child = "70000000000000002";
const seasons = [parent, child].map((id, i) => ({
  id, season: i + 1, title: "人工合成第" + (i + 1) + "季", playable: true, episodes: i ? 173 : 10,
}));
const episodeId = (id, n) => (id === child ? "90000" : "80000") + n;
const catalog = { async detail(s, id) {
  assert.equal(s, source);
  const item = seasons.find(row => row.id === id);
  return { source, id, builtin: true, finished: true, totalEpisodes: item.episodes,
    subscriptionComplete: true, title: item.title, seasons,
    episodes: Array.from({length:item.episodes}, (_, i) => ({id:episodeId(id,i+1), name:"第 " + (i+1) + " 集"})) };
}};
const playable = ["ffmpeg", "ffprobe"].every(bin => spawnSync(bin, ["-version"]).status === 0);
const videoTest = {skip: playable ? false : "需要 FFmpeg 和 FFprobe", timeout: 30000};
let clip;
function sample() {
  clip ??= execFileSync("ffmpeg", ["-v","error","-f","lavfi","-i","color=c=blue:s=96x64:r=10:d=1",
    "-f","lavfi","-i","sine=frequency=100:duration=1","-c:a","aac","-c:v","libx264","-threads","1",
    "-preset","ultrafast","-movflags","frag_keyframe+empty_moov","-f","mp4","pipe:1"]);
  return {codec:"h264", quality:"1080p", total:clip.length, chunk:async (a,b) => clip.subarray(a,b+1)};
}
async function until(check, message) {
  for (let i=0; i<1000; i++) {
    if (check()) return;
    await wait(10);
  }
  assert.fail(message);
}

async function fixture(t, completed) {
  const dataDir = await mkdtemp(path.join(tmpdir(),"aikan-subscription-hold-"));
  const calls = [], blocked = [];
  // 父季停在第一集取流。子季实际写完指定集数，再将下一集停在取流点。
  const provider = { async stream(id) {
    calls.push(id);
    if (id.startsWith("8") || Number(id.slice(5)) > completed) {
      const gate = Promise.withResolvers();
      blocked.push({id, gate});
      if (!await gate.promise) throw Error("合成取流已结束");
    }
    return sample();
  }};
  let db, downloads, subs;
  async function open() {
    db = openDb(dataDir);
    downloads = createDownloads({dataDir, catalog, provider, concurrency:2, deferQueueStart:true, restoreQueue:true, log(){}});
    subs = createSubscriptions({db, catalog, downloads});
    await downloads.ready;
    downloads.startQueue();
  }
  async function close() {
    subs.stop();
    await downloads.shutdown();
    db.close();
  }
  t.after(async () => {
    for (const task of downloads.list().tasks)
      if (["running","queued"].includes(task.status)) await downloads.cancel(task.id);
    for (const {gate} of blocked) gate.resolve(false);
    await close();
    await rm(dataDir,{recursive:true, force:true, maxRetries:3});
  });
  await open();
  await subs.save(0,{source, id:parent, includeSeasons:true, autoSeasons:true, fillMissing:true, quality:"best"});
  await subs.scan();
  const next = episodeId(child, completed+1);
  await until(() => calls.includes(next), "未进入子季取流");
  const state = id => JSON.parse(db.prepare("SELECT state FROM subscriptions WHERE owner=0 AND source=? AND vod_id=?").get(source,id).state);
  assert.equal(state(child).grant, "include");
  assert.equal(state(child).expectedSeason.parentId, parent);
  const ids = new Map(downloads.list().tasks.map(t => [t.seriesId,t.id]));
  const task = id => downloads.get(ids.get(id));
  function intact(status) {
    const c = task(child);
    assert.equal(downloads.list().tasks.length, 2);
    assert.deepEqual([c.status,c.progress.done,c.progress.total], [status,completed,173]);
    assert.deepEqual(c.episodes.map(ep => ep.epId), Array.from({length:173}, (_,i) => episodeId(child,i+1)));
    assert.ok(c.episodes.slice(0,completed).every(ep => ep.status === "done"));
    if (status === "paused") assert.ok(c.episodes.slice(completed).every(ep => ep.status === "pending"));
  }
  intact("running");
  // 与 HTTP 暂停、继续入口一致。显式巡检仅用来记录暂停，不在恢复时刷新父季状态。
  async function op(action,id) {
    const row = await downloads[action](ids.get(id));
    subs.retryStarted(source,row.seriesId);
  }
  async function holdBoth() {
    await op("pause",child);
    await op("pause",parent);
    await subs.check(0,source,parent,null,true);
    await subs.check(0,source,child,null,true);
    assert.equal(state(parent).status,"downloadPaused");
    intact("paused");
  }
  async function resumeBoth() {
    const before = calls.length;
    await op("resume",parent);
    await op("resume",child);
    await until(() => calls.slice(before).includes(next) || !["queued","running"].includes(task(child).status),
      "父季已恢复，但子季仍未继续取流");
    intact("running");
    assert.deepEqual(calls.slice(before).filter(id => id.startsWith("9")), [next]);
  }
  return {op, task, calls, intact, holdBoth, resumeBoth,
    restart: async ({legacy=false}={}) => {
      await close();
      if (legacy) {
        // 仅在已关闭的合成库模拟旧版任务索引，保留数据库中的授权和已核实分集。
        const file = path.join(dataDir,"downloads","tasks.json");
        const index = JSON.parse(await readFile(file,"utf8"));
        assert.equal(index.tasks.length,2);
        for (const row of index.tasks) {
          assert.equal(row.subscriptionGrant.owner,0);
          delete row.subscriptionGrant;
        }
        await writeFile(file,JSON.stringify(index));
      }
      await open();
    },
    release: () => blocked.find(b => b.id === next).gate.resolve(true),
    disable: async () => {
      await subs.save(0,{source,id:parent,enabled:false});
      assert.equal(subs.list(0).find(row => row.id === parent).enabled,false);
    }};
}

for (const completed of [19,0]) {
  test("父季恢复后立即继续子季，保留原任务和 " + completed + "/173 进度", completed ? videoTest : {}, async t => {
    const f = await fixture(t,completed);
    await f.holdBoth();
    await f.resumeBoth();
  });
}

test("子季取流中暂停父季，保留已完成的 19 集和待下载的 154 集", videoTest, async t => {
  const f = await fixture(t,19);
  await f.op("pause",parent);
  const before = f.calls.length;
  f.release();
  await until(() => f.task(child).status !== "running" || f.calls.length > before, "子季未随父季暂停");
  f.intact("paused");
  assert.equal(f.calls.length,before);
});

test("运行中禁用父季订阅后重启，实际父季暂停时不能继续子季取流", async t => {
  const f = await fixture(t,0);
  await f.op("pause",child);
  await f.disable();
  await f.op("pause",parent);
  await f.restart();
  assert.equal(f.task(parent).status,"paused");
  const before = f.calls.length;
  try {
    await f.op("resume",child);
  } catch (error) {
    assert.match(error.message,/暂停|授权|订阅|权限/);
  }
  await until(() => f.calls.length > before || f.task(child).status === "paused", "重启后未阻止已撤权的子季");
  assert.equal(f.calls.length,before);
  f.intact("paused");
});

test("正常授权的两季暂停后重启，按原顺序恢复可继续取流", async t => {
  const f = await fixture(t,0);
  await f.holdBoth();
  await f.restart();
  f.intact("paused");
  await f.resumeBoth();
});

test("旧版暂停任务没有派发者字段时，重启仍可核对原订阅后继续 19/173", videoTest, async t => {
  const f = await fixture(t,19);
  await f.holdBoth();
  await f.restart({legacy:true});
  f.intact("paused");
  await f.resumeBoth();
});
