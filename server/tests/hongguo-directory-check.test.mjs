import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { openDb } from "../db.mjs";
import { createSubscriptions } from "../subscriptions.mjs";

const show = { source: "hongguo", id: "7709096348921891864" };
const period = 3 * 3600000;
const ep = n => ({ id: "vid-" + n, name: "第 " + n + " 集" });
function season(n) {
  return { ...show, title: "测试剧", finished: true, subscriptionComplete: true,
    totalEpisodes: n, episodes: Array.from({length:n}, (_,i) => ep(i+1)) };
}

function fixture(t, n) {
  const dir = mkdtempSync(path.join(tmpdir(), "hg-directory-check-"));
  const db = openDb(dir);
  const f = { data:season(n), done:new Set(), failed:[], canceled:[], jobs:[], merges:[], calls:0 };
  let time = 123456;
  const catalog = { async detail() { f.calls++; return structuredClone(f.data); } };
  const downloads = {
    async inspectSeries(source, id, d) {
      const done = d.episodes.map(e=>e.id).filter(key=>f.done.has(key));
      return { done, failed:f.failed, canceled:f.canceled, orderPending:f.pending };
    },
    async create(job) {
      assert.ok(job.shouldRun());
      assert.ok(!job.subscriptionDetail.directoryPending && !f.pending);
      f.jobs.push(job.episodeIds);
    },
    async mergeSeries(source, id, d) {
      f.merges.push(d.episodes.map(e=>e.id));
    }
  };
  f.restart = () => {
    f.sub?.stop();
    f.sub = createSubscriptions({db, catalog, downloads, now:()=>time});
  };
  f.restart();
  f.save = opts => f.sub.save(0,{...show,intervalHours:3,...opts});
  f.row = () => f.sub.list(0)[0];
  f.tick = async (ms=period) => { time+=ms; await f.sub.scan(); };
  t.after(()=>{ f.sub.stop(); db.close(); rmSync(dir,{recursive:true,force:true}); });
  return f;
}

test("已完结订阅的混合错号目录不改本地统计，重启后按周期重查，等用户确认顺序后才补缺", async t=>{
  const f=fixture(t,4);
  for(const e of f.data.episodes)f.done.add(e.id);
  assert.equal((await f.save({autoUpdate:false})).status,"complete");
  f.done.delete(ep(2).id);
  f.data={...season(2),totalEpisodes:147,numberConflict:true,directoryPending:true};
  await f.tick();
  const row=f.row();
  assert.equal(row.status,"waiting");
  assert.equal(row.availability,"conflict");
  assert.equal(row.nextCheckAt-row.lastCheckAt,period);
  assert.equal(row.done,4);
  assert.equal(row.total,4);
  assert.equal(f.jobs.length,0);
  f.restart();
  f.data={...season(4),numberRepaired:true};
  f.pending=true;
  await f.tick(period-1);
  assert.equal(f.calls,2);
  await f.tick(1);
  assert.equal(f.calls,3);
  assert.match(f.row().message,/文件管理/);
  assert.equal(f.jobs.length,0);
  f.pending=false;
  await f.tick();
  assert.deepEqual(f.jobs,[[ep(2).id]]);
});

test("首次核验未通过的目录不启动下载、重试和合并，核实后只补确实缺少且未取消的 ID", async t=>{
  const f=fixture(t,3);
  f.data={...f.data,numberConflict:true,directoryPending:true};
  f.done.add(ep(1).id);
  f.canceled=[ep(2).id];
  const row=await f.save({mergeOnFinish:true});
  assert.equal(row.status,"waiting");
  assert.equal(row.total,3);
  await f.tick();
  assert.deepEqual(f.jobs,[]);
  assert.deepEqual(f.merges,[]);
  f.data={...season(4),numberRepaired:true};
  await f.tick();
  assert.deepEqual(f.jobs,[[ep(3).id,ep(4).id]]);
  assert.deepEqual(f.merges,[]);
});

test("纠正旧订阅中 147 集的错误上限，自动补齐先前未列出的 110 个 ID，齐全后按新顺序合并", async t=>{
  const f=fixture(t,5);
  f.data.episodes.forEach((e,i)=>{ e.name=ep(i+143).name; f.done.add(e.id); });
  // 模拟升级前已经建立的冲突快照。沿用补集开关，不要求打开自动追新。
  Object.assign(f.data,{totalEpisodes:147,numberConflict:true,gapRanges:[[1,142]],subscriptionComplete:false});
  assert.equal((await f.save({autoUpdate:false,mergeOnFinish:true})).total,147);
  f.restart();
  f.data={...season(115),numberRepaired:true,countDisputed:true,subscriptionComplete:false};
  f.pending=true;
  await f.tick();
  assert.equal(f.row().total,147);
  assert.equal(f.jobs.length+f.merges.length,0);
  f.data={...season(115),numberRepaired:true};
  f.pending=false;
  await f.tick();
  const ids=f.data.episodes.map(e=>e.id);
  assert.deepEqual(f.jobs,[ids.slice(5)]);
  assert.equal(f.row().total,115);
  assert.equal(f.merges.length,0);
  f.done=new Set(ids);
  await f.tick(10000);
  assert.deepEqual(f.merges,[ids]);
  assert.equal(f.row().availability,"available");
});

test("独立目录序号恢复但有旧 ID 丢失，继续保护原订阅基准，不提前合并", async t=>{
  const f=fixture(t,5);
  f.data.episodes.forEach(e=>f.done.add(e.id));
  Object.assign(f.data,{totalEpisodes:7,numberConflict:true,subscriptionComplete:false});
  await f.save({mergeOnFinish:true});
  f.data={...season(4),numberRepaired:true};
  await f.tick();
  assert.equal(f.row().availability,"partial");
  assert.equal(f.row().total,7);
  assert.equal(f.row().done,5);
  assert.equal(f.jobs.length+f.merges.length,0);
});

test("第 148 集真实缺口跨暂时冲突保持原样，恢复后仅补第 148 集，不追新", async t=>{
  const f=fixture(t,300);
  f.data.episodes.splice(147,1);
  Object.assign(f.data,{gapRanges:[[148,148]],gapLabel:"第 148 集暂未提供",subscriptionComplete:false});
  f.data.episodes.forEach(e=>f.done.add(e.id));
  await f.save({autoUpdate:false,mergeOnFinish:true});
  f.data={...season(301),directoryPending:true,numberConflict:true};
  await f.tick();
  assert.equal(f.jobs.length,0);
  f.restart();
  f.data=season(301);
  await f.tick();
  assert.deepEqual(f.jobs,[[ep(148).id]]);
  assert.equal(f.merges.length,0);
});

test("仅追新集时不把旧版错号遮住的分集当新增；真正新增仍按设置下载", async t=>{
  const f=fixture(t,2);
  // 旧目录只有第 1、4 集，其中第 4 集实际上是第 2 集。
  Object.assign(f.data,{totalEpisodes:4,numberConflict:true,gapRanges:[[2,3]],subscriptionComplete:false});
  f.data.episodes[1].name=ep(4).name;
  await f.save({fillMissing:false,autoUpdate:true});
  f.restart();
  f.data={...season(5),numberRepaired:true};
  await f.tick();
  assert.deepEqual(f.jobs,[[ep(5).id]]);
});

test("失败重试到期仍等待目录恢复；恢复时延续原重试计数，不重开首轮等待", async t=>{
  const f=fixture(t,2);
  f.failed=[ep(1).id];
  f.done.add(ep(2).id);
  await f.save({fillMissing:false,retryFailed:true});
  assert.equal(f.row().failed,1);
  f.data={...season(2),numberConflict:true,directoryPending:true};
  await f.tick(60000);
  assert.equal(f.row().status,"waiting");
  assert.equal(f.row().failed,1);
  assert.deepEqual(f.jobs,[]);
  f.restart();
  f.data={...season(2),numberRepaired:true};
  await f.tick();
  assert.deepEqual(f.jobs,[[ep(1).id]]);
  await f.tick(10000);
  await f.tick(60000);
  assert.equal(f.jobs.length,1);
  await f.tick(240000);
  assert.equal(f.jobs.length,2);
});

test("无季表的 76 集冲突订阅在重新核验后恢复 129 集，按视频 ID 入队并保留改名确认",async t=>{
  const f=fixture(t,76);
  Object.assign(f.data,{seasons:[],totalEpisodes:131,directoryPending:true,numberConflict:true,subscriptionComplete:false});
  const before=await f.save({autoSeasons:true,mergeOnFinish:false});
  assert.equal(before.availability,'conflict');
  assert.match(before.message,/76 集.*复查/);
  assert.equal(f.jobs.length,0);
  f.restart();
  f.data={...season(129),numberRepaired:true,seasons:[],seasonLookupOk:true};
  f.pending=true;
  await f.tick();
  assert.equal(f.jobs.length,0);
  assert.match(f.row().message,/文件管理/);
  f.pending=false;
  await f.sub.check(0,show.source,show.id);
  assert.equal(f.row().availability,'available');
  assert.equal(f.row().total,129);
  assert.deepEqual(f.jobs,[f.data.episodes.map(e=>e.id)]);
  assert.deepEqual(f.merges,[]);
});
