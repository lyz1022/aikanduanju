import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as wait } from "node:timers/promises";
import { createDownloads } from "../downloads.mjs";
import { openDb } from "../db.mjs";
import { UserStore } from "../users.mjs";
import { createSeasonMonitor } from "../season-monitor.mjs";
import { createSubscriptions } from "../subscriptions.mjs";

const source = "hongguo", id = "1234567890123";
const ids = ["2234567890121", "2234567890122", "2234567890123"];
const detail = {
  source, id, title: "合成队列", builtin: true, finished: true, subscriptionComplete: true,
  episodes: ids.map((id,i) => ({id, name:"第 " + (i+1) + " 集"})),
};
const bytes = Buffer.from("0000000866747970","hex");

async function fixture(t) {
  const dataDir = await fs.mkdtemp(path.join(tmpdir(), "aikan-authority-"));
  const file = path.join(dataDir, "downloads", "tasks.json");
  const calls = [], provider = { async stream(epId) {
    calls.push(epId);
    return { codec:"h264", total:bytes.length, async chunk() { return bytes; } };
  }};
  const catalog = { async detail(source,id) { return {...detail,source,id,title:id}; } };
  const downloads = createDownloads({dataDir, provider, catalog, deferQueueStart:true, concurrency:1,
    log(){}, spawn(){throw Error("合成样本不启动外部进程");} });
  t.after(async () => {
    await downloads.shutdown();
    await fs.rm(dataDir, {recursive:true,force:true,maxRetries:3});
  });
  await downloads.ready;
  await downloads.setSettings({library:{poster:false,fanart:false,nfo:false}});
  const create = options => downloads.create({source,id,mode:"selection",episodeIds:ids,
    subscription:true,subscriptionDetail:detail,merge:false,shouldRun:()=>true,...options});
  const inspect = () => downloads.inspectSeries(source,id,detail);
  const drain = async () => {
    downloads.startQueue();
    for (let i=0;i<500;i++) {
      if (!downloads.list().tasks.some(t=>["queued","running","merging"].includes(t.status))) return;
      await wait(5);
    }
    assert.fail("合成队列未结束");
  };
  return {downloads, create, inspect, drain, calls, provider, file, dataDir, catalog};
}

// 用无关剧目的暂停落盘占住队列锁，让订阅完成前置核验但尚不能提交。
for (const reason of ["撤权", "清理排除", "顺序恢复清单"]) {
  test("A08.1/3 普通订阅等待队列锁时发生"+reason+"，不得留下新任务或改变原顺序", {timeout:5000}, async t => {
    const {downloads, create, file, calls} = await fixture(t);
    const first = await downloads.create({source,id:"other1"});
    const second = await downloads.create({source,id:"other2"});
    const locked = Promise.withResolvers(), release = Promise.withResolvers(), ready = Promise.withResolvers();
    const rename = fs.rename;
    let paused, attempt, allowed = true;
    try {
      fs.rename = async (from,to) => {
        if (to === file) { locked.resolve(); await release.promise; }
        return rename(from,to);
      };
      paused = downloads.pause(first.id);
      await locked.promise;
      attempt = create({shouldRun() { ready.resolve(); return allowed; }}).then(value=>({value}),error=>({error}));
      await ready.promise;
      if (reason === "撤权") allowed = false;
      if (reason === "清理排除") downloads.setOfflinePolicy({excluded:(_s,_id,epId)=>epId===ids[1]});
      if (reason === "顺序恢复清单")
        await fs.writeFile(path.join(downloads.rootDir, detail.title, "Season 01", ".aikan-reorder-S01.json"), "sentinel");
      release.resolve();
      await paused;
      assert.ok((await attempt).error, "复核失效后不应提交");
    } finally {
      release.resolve();
      await Promise.allSettled([paused,attempt]);
      fs.rename = rename;
    }
    assert.deepEqual(downloads.shelfTasks().map(t=>t.seriesId),["other1","other2"]);
    const saved = JSON.parse(await fs.readFile(file));
    assert.deepEqual(saved.queue,[second.id]);
    assert.equal(saved.tasks.length,2);
    assert.deepEqual(calls,[]);
  });
}

test("A08.1 排队后撤权不取流，不产生全员取消或失败，下一份有效请求仍能处理同一集", async t => {
  const {downloads, create, drain, inspect, calls, file} = await fixture(t);
  let allowed = true;
  await create({stillAuthorized:()=>allowed});
  assert.doesNotMatch(await fs.readFile(file,"utf8"), /stillAuthorized|shouldRun/);
  allowed = false;
  downloads.startQueue();
  assert.equal(downloads.active(),0);
  await drain();
  assert.deepEqual(calls,[]);
  const result = await inspect();
  assert.equal(result.active,false);
  assert.deepEqual([result.done,result.canceled,result.failed],[[],[],[]]);
  assert.equal(downloads.shelfTasks().length,0);
  await create({episodeIds:[ids[1]],stillAuthorized:epId=>epId===ids[1]});
  await drain();
  assert.deepEqual(calls,[ids[1]]);
});

test("A08.2 新取流前逐集复核，保留已完成集与另一账号仍获授权的目标", async t => {
  const {downloads, create, inspect, drain, calls, provider} = await fixture(t);
  let accountA = true;
  const stream = provider.stream;
  provider.stream = async epId => {
    const clip = await stream(epId);
    if (epId===ids[0]) clip.chunk = async () => {accountA=false;return bytes;};
    return clip;
  };
  const task = await create({stillAuthorized:epId=>accountA || epId===ids[2]});
  await drain();
  assert.deepEqual(calls,[ids[0],ids[2]]);
  assert.deepEqual(downloads.get(task.id).episodes.map(e=>e.index),[0,2]);
  const result = await inspect();
  assert.deepEqual(result.done,[ids[0],ids[2]]);
  assert.deepEqual([result.canceled,result.failed],[[],[]]);
  assert.deepEqual(await fs.readFile(path.join(task.dir,"合成队列 - S01E01.mp4")),bytes);
});

test("A08.3 排队后主动清理的集不补回，其他分集仍按原顺序下载", async t => {
  const {downloads, create, inspect, drain, calls} = await fixture(t);
  await create({stillAuthorized:()=>true});
  downloads.setOfflinePolicy({excluded:(_s,_id,epId)=>epId===ids[0]});
  await drain();
  assert.deepEqual(calls,ids.slice(1));
  assert.deepEqual((await inspect()).canceled,[ids[0]]);
});

test("A08.1 收到失败响应时已撤权，不再换档取流或留下自动重试目标", async t => {
  const {create, inspect, drain, calls, provider} = await fixture(t);
  let allowed = true;
  provider.stream = async epId => {calls.push(epId);allowed=false;throw Error("模拟迟到的取流失败");};
  await create({episodeIds:[ids[0]],quality:"auto",stillAuthorized:()=>allowed});
  await drain();
  assert.deepEqual(calls,[ids[0]]);
  const result=await inspect();
  assert.deepEqual([result.canceled,result.failed],[[],[]]);
});

test("A08.3 手动新季在提交前再次复核原季归属，不受请求体伪造的自动回调影响", async t => {
  const {downloads,drain,calls} = await fixture(t);
  let reviews=0;
  await assert.rejects(downloads.enqueueNewSeason(detail,()=>++reviews>1 ? {state:"blocked"} : undefined),{code:"BUSY"});
  assert.equal(downloads.shelfTasks().length,0);
  await downloads.create({source,id,mode:"selection",episodeIds:[ids[1]],stillAuthorized:()=>false});
  await drain();
  assert.deepEqual(calls,[ids[1]]);
});

test("A08.2 仅在自动任务实际结束或取消后释放授权，暂停时保留，释放操作不重复", async t=>{
  const {downloads,create,drain}=await fixture(t);
  let ended=0;
  const hooks={stillAuthorized:()=>true,onAuthorizationEnd(){ended++;}};
  const first = await create(hooks);
  await downloads.pause(first.id);
  assert.equal(ended,0);
  await downloads.resume(first.id);
  await downloads.cancel(first.id);
  await downloads.cancel(first.id);
  assert.equal(ended,1);
  await create(hooks);
  await drain();
  assert.equal(ended,2);
});

for (const scenario of ["仅提醒", "暂停", "取消", "共享接管", "追剧接管"]) {
  test("A08.1/2 旧追剧与订阅共用队列时复核每份授权 · "+scenario, async t => {
    const {dataDir,catalog,downloads,drain,calls} = await fixture(t);
    const db = openDb(dataDir), users = new UserStore(db);
    const uid = users.register("queue_follow","test-password").user.id;
    const parent = {id:"1234567890122",season:1,playable:true,episodes:3};
    const child = {id,season:2,playable:true,episodes:3};
    users.addFollow(uid,{source,id:parent.id,title:"合成样本"});
    catalog.detail = async (source,id) => ({...detail,source,id,seasons:[parent,child]});
    const sub = createSubscriptions({db,catalog,downloads});
    const monitor = createSeasonMonitor({db,catalog,downloads,canDownload:true,dispatch:sub.dispatch,
      subscribed:(uid,s,id)=>sub.has(uid,s,id)||sub.seasonExcluded(uid,id)});
    t.after(()=>{monitor.stop();sub.stop();db.close();});
    await downloads.setSettings({library:{autoDownloadSeasons:true}});
    await monitor.observe(uid,parent.id,[parent]);
    if (scenario==="追剧接管") await sub.save(0,{source,id});
    await monitor.observe(uid,parent.id,[parent,child]);
    if (scenario==="共享接管") await sub.save(0,{source,id});
    assert.equal(downloads.shelfTasks().length,1);
    assert.equal(sub.dispatch.has(JSON.stringify([source,id])),true);
    if (scenario==="追剧接管") sub.remove(0,source,id);
    else {
      const mode = scenario==="暂停" ? {enabled:false} : {delivery:"notify"};
      await sub.save(uid,{source,id:parent.id,...mode});
      if (scenario==="取消") sub.remove(uid,source,parent.id);
    }
    await drain();
    assert.deepEqual(calls,scenario.endsWith("接管") ? ids : []);
    assert.equal(sub.dispatch.has(JSON.stringify([source,id])),false);
  });
}

test("A08.3 自动合并不能读取已设清理排除但原件尚未移走的分集", async t=>{
  const {downloads,create,drain}=await fixture(t);
  const task=await create({stillAuthorized:()=>true});
  await drain();
  downloads.setOfflinePolicy({excluded:(_s,_id,epId)=>epId===ids[0]});
  await assert.rejects(downloads.mergeSeries(source,id,detail,{shouldRun:()=>true}),{code:"BAD_INPUT"});
  assert.equal(downloads.shelfTasks().length,1);
  assert.deepEqual(await fs.readFile(path.join(task.dir,"合成队列 - S01E01.mp4")),bytes);
});

test("A08.3 旧追剧不能被手动追加扩大分集范围，关闭后不再派发", async t=>{
  const {downloads,drain,calls}=await fixture(t);
  let valid = true;
  const follow = {detail:{...detail,episodes:detail.episodes.slice(0,1)},
    shouldRun:()=>true,stillAuthorized:()=>valid};
  await downloads.create({source,id,mode:"missing",merge:false},follow);
  await assert.rejects(downloads.create({source,id,mode:"selection",episodeIds:[ids[1]]}),{code:"BUSY"});
  valid = false;
  await drain();
  assert.deepEqual(calls,[]);
});

for (const builtin of [true,false]) {
  test("A08.1 "+(builtin?"兼容档":"第三方播放地址")+"解析响应迟到，撤权后不登记全员失败", async t=>{
    const {catalog,provider,create,drain,inspect}=await fixture(t);
    let valid=true,requests=0;
    provider.stream=catalog.play=async ()=>{
      if(++requests===(builtin?2:1)) valid=false;
      throw Error("模拟解析失败");
    };
    await create({subscriptionDetail:{...detail,builtin},quality:"auto",episodeIds:[ids[0]],stillAuthorized:()=>valid});
    await drain();
    assert.equal(requests,builtin?2:1);
    const result=await inspect();
    assert.deepEqual([result.failed,result.canceled],[[],[]]);
  });
}
