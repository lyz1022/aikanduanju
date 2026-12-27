import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { openDb } from "../db.mjs";
import { createOffline } from "../offline.mjs";
import { createSubscriptions } from "../subscriptions.mjs";

const series = {source:"hema", id:"101"};
const parent = {source:"hongguo", id:"7010000000001"};
const child = "7010000000002";
const episode = (n, id=String(8010000000000+n)) => ({id, name:"第 "+n+" 集"});
const [a,b,c,d] = [1,2,3,4].map(n=>episode(n));

function setup(t) {
  const dataDir = mkdtempSync(path.join(tmpdir(),"aikan-sub-safety-"));
  const db = openDb(dataDir);
  db.exec("INSERT INTO users(username,phash,salt,created_at) VALUES ('one','','',0),('two','','',0)");
  let time = 1_200_000;
  const data = {title:"合成目录", episodes:[a,b]};
  const catalog = {async detail(source,id) {
    return structuredClone({source,id,builtin:source==="hongguo",...data});
  }};
  const media = {done:[],failed:[],canceled:[],merged:false};
  const jobs = [], active = new Map();
  const downloads = {
    rootDir:path.join(dataDir,"downloads"),
    hasReservedSeason:(_s,id)=>active.has(id),
    async inspectSeries(_s,id) { return structuredClone({...media,active:active.has(id)}); },
    async create(job) {
      jobs.push(job);
      active.set(job.id,job);
    },
  };
  const sub = createSubscriptions({db,catalog,downloads,now:()=>time});
  t.after(()=>{sub.stop();db.close();rmSync(dataDir,{recursive:true,force:true});});
  async function apply(body,owner=0) {
    const plan = await sub.preview(owner,body);
    const item = await sub.save(owner,{...body,previewId:plan.previewId});
    return {plan,item};
  }
  // 模拟下载器释放队列占位。授权计算、数据库、订阅扫描和定时时间点走真实逻辑。
  function finish(job) {
    active.delete(job.id);
    job.onAuthorizationEnd();
  }
  return {dataDir,db,catalog,downloads,sub,media,data,jobs,apply,finish,tick:ms=>time+=ms};
}

test("A07.3 编辑本人保留规则时，预览与保存后的清理许可一致", async t=>{
  const {sub,apply} = setup(t);
  await sub.save(0,{...series,delivery:"notify",keepEpisodes:true});
  const {plan,item} = await apply({...series,template:"archive",mergeOnFinish:true,keepEpisodes:false});
  assert.equal(item.policy.actions.prune,true);
  assert.equal(plan.policy.actions.prune,item.policy.actions.prune);
});

test("A07.1 本地单季详情从实际策略读取补集开关，仅提醒不能显示自动补集", async t=>{
  const {dataDir,db,catalog,downloads,sub} = setup(t);
  mkdirSync(downloads.rootDir);
  const tasks = [{source:series.source,seriesId:series.id,id:"task",dir:downloads.rootDir,title:"样本",
    createdAt:1,status:"failed",episodes:[{epId:a.id,index:0,status:"failed"}]}];
  downloads.offlineTasks = downloads.shelfTasks = ()=>structuredClone(tasks);
  downloads.setOfflinePolicy = ()=>{};
  const offline = createOffline({dataDir,db,catalog,downloads,canManage:true,policy:sub.policy});
  try {
    sub.setLibraryPolicy(offline.seasonProtection);
    const item = await sub.save(1,{...series,delivery:"notify",fillMissing:true});
    const [row] = (await offline.list(1,{view:"season",source:series.source,seriesId:series.id})).items;
    assert.equal(item.policy.effective.fillMissing,false);
    assert.deepEqual([row.policy?.effective.fillMissing,row.autoFill],[false,false]);
  } finally { offline.stop(); }
});

test("A13.1 从只提醒切换到仅追新集，以本次确认的目录为基准", async t=>{
  const {sub,data,apply,jobs} = setup(t);
  await sub.save(0,{...series,delivery:"notify"});
  data.episodes = [a,b,c];
  const {plan} = await apply({...series,template:"new"});
  assert.equal(plan.episodes,3);
  assert.equal(jobs.length,0);
  data.episodes = [a,b,c,d];
  await sub.check(0,series.source,series.id);
  assert.deepEqual(jobs.map(x=>x.episodeIds),[[d.id]]);
});

test("A13.1 仅追新集跳过旧失败，仍能重试获授权后首次出现的新集", async t=>{
  const {sub,data,media,apply,tick,jobs,finish} = setup(t);
  media.failed = [a.id];
  await apply({...series,template:"new"});
  tick(60_001);
  await sub.scan();
  assert.equal(jobs.length,0);
  data.episodes = [a,b,c];
  await sub.check(0,series.source,series.id);
  assert.deepEqual(jobs.map(x=>x.episodeIds),[[c.id]]);
  finish(jobs[0]);
  media.failed = [a.id,c.id];
  await sub.check(0,series.source,series.id);
  tick(60_001);
  await sub.scan();
  assert.deepEqual(jobs.map(x=>x.episodeIds),[[c.id],[c.id]]);
});

test("A13.1 只提醒期间已知空位恢复时，仅追新集只下载真正新增的身份", async t=>{
  const {sub,data,apply,jobs} = setup(t);
  Object.assign(data,{episodes:[a,c],gapRanges:[[2,2]],totalEpisodes:3});
  await sub.save(0,{...parent,delivery:"notify"});
  await apply({...parent,template:"new"});
  Object.assign(data,{episodes:[a,b,c,d],gapRanges:[],totalEpisodes:4});
  await sub.check(0,parent.source,parent.id);
  assert.deepEqual(jobs.map(x=>x.episodeIds),[[d.id]]);
});

test("A13.3 预览后其他窗口建立并取消订阅，旧确认不能撤销取消记录", async t=>{
  const {sub,jobs} = setup(t);
  const body = {...parent,template:"archive"};
  const {previewId} = await sub.preview(1,body);
  await sub.save(1,{...parent,delivery:"notify"});
  sub.remove(1,parent.source,parent.id);
  assert.equal(sub.seasonExcluded(1,parent.id),true);
  await assert.rejects(sub.save(1,{...body,previewId}),{code:"BUSY"});
  assert.equal(sub.seasonExcluded(1,parent.id),true);
  assert.equal(sub.has(1,parent.source,parent.id),false);
  assert.equal(jobs.length,0);
});

test("A13.3 分集 ID 和总数不变，正式集号和空位变化也须重新预览", async t=>{
  const {sub,data,jobs} = setup(t);
  const body = {...parent,template:"archive"};
  Object.assign(data,{episodes:[a,c],totalEpisodes:3,gapRanges:[[2,2]]});
  const {previewId} = await sub.preview(0,body);
  Object.assign(data,{episodes:[episode(2,a.id),c],gapRanges:[[1,1]]});
  await assert.rejects(sub.save(0,{...body,previewId}),{code:"BUSY"});
  assert.equal(sub.has(0,parent.source,parent.id),false);
  assert.equal(jobs.length,0);
});

test("A08.1 子季首次排队后取消父季，撤空的任务不能在下一轮巡检复活", async t=>{
  const {sub,data,media,jobs,finish,tick} = setup(t);
  data.seasons = [{id:parent.id,season:1,episodes:2,playable:true}];
  media.done = [a.id,b.id];
  await sub.save(0,{...parent,autoSeasons:true});
  data.seasons.push({id:child,season:2,episodes:2,playable:true});
  await sub.check(0,parent.source,parent.id);
  data.episodes = [episode(1,c.id),episode(2,d.id)];
  media.done = [];
  await sub.check(0,parent.source,child);
  assert.deepEqual(jobs.map(x=>[x.id,x.episodeIds]),[[child,[c.id,d.id]]]);
  const job = jobs[0];
  assert.equal(job.stillAuthorized(c.id),true);
  sub.remove(0,parent.source,parent.id);
  assert.equal(job.stillAuthorized(c.id),false);
  finish(job);
  tick(10_001);
  await sub.scan();
  assert.equal(jobs.length,1);
});

test("A08.2 合并授权再次核对后与排队分集无交集，不得继续使用此前的授权", async t=>{
  const {sub,data,jobs} = setup(t);
  await sub.save(1,series);
  await sub.save(2,series);
  assert.equal(jobs.length,1);
  sub.remove(1,series.source,series.id);
  const job = jobs[0];
  assert.equal(job.stillAuthorized(a.id),true);
  data.episodes = [c,d];
  await sub.check(2,series.source,series.id);
  assert.deepEqual(job.episodeIds.map(job.stillAuthorized),[false,false]);
  assert.equal(job.stillAuthorized(c.id),false);
});

test("A08.2 只提醒改为自动补集可接管同一批已排队的分集", async t=>{
  const {sub,jobs} = setup(t);
  await sub.save(2,{...series,delivery:"notify"});
  await sub.save(1,series);
  await sub.save(2,{...series,delivery:"auto",fillMissing:true});
  assert.equal(jobs.length,1);
  sub.remove(1,series.source,series.id);
  const job = jobs[0];
  assert.deepEqual(job.episodeIds.map(job.stillAuthorized),[true,true]);
  sub.remove(2,series.source,series.id);
  assert.deepEqual(job.episodeIds.map(job.stillAuthorized),[false,false]);
});

test('A08 重新订阅父季仅选另一季，之前的补季许可不能复活',async t=>{
  const {sub,media,data,apply,jobs}=setup(t),next='7010000000003';
  data.seasons=[parent.id,child,next].map((id,i)=>({id,season:i+1,episodes:2,playable:true}));
  media.done=[a.id,b.id];
  const include=(id,season)=>apply({...parent,template:'archive',includeSeasons:true,confirmedSeasons:[{id,season,episodes:2}]});
  await include(child,2);
  media.done=[];await sub.check(0,'hongguo',child);
  const job=jobs[0];assert.ok(job.stillAuthorized(a.id));
  sub.remove(0,'hongguo',parent.id);
  assert.equal(job.stillAuthorized(a.id),false);
  assert.equal(sub.list(0).find(v=>v.id===child).policy.actions.fillMissing,false);
  media.done=[a.id,b.id];await include(next,3);
  assert.equal(job.stillAuthorized(a.id),false);
  assert.equal(sub.list(0).find(v=>v.id===child).policy.actions.fillMissing,false);
});

test('A13 批量确认的第 2 季只有一集，反查扩为两集须停下复核',async t=>{
  const {sub,media,data,apply,jobs}=setup(t);
  data.seasons=[{id:parent.id,season:1,episodes:2,playable:true},{id:child,season:2,episodes:1,playable:true}];
  media.done=[a.id,b.id];
  await apply({...parent,template:'archive',autoUpdate:false,includeSeasons:true,confirmedSeasons:[{id:child,season:2,episodes:1}]});
  data.seasons[1].episodes=2;
  media.done=[];const row=await sub.check(0,'hongguo',child);
  assert.equal(jobs.length,0);
  assert.match(row.message,/集数|确认/);
});

test('A13 真实第三方来源接收单季模板，仅核实本剧身份，不索取红果分季',async t=>{
  const {catalog,apply,sub}=setup(t);
  const {createCatalog}=await import('../catalog.mjs');
  let match=true;
  const sources={get:id=>({id,type:'js'}),runtime:id=>({call:async(method,[vod])=>({list:[
    {vod_id:match?vod:'other',vod_name:'合成目录',vod_play_url:'第1集$ep1#第2集$ep2'}]})})};
  catalog.detail=createCatalog({sources,provider:{}}).detail;
  const {plan}=await apply({...series,template:'new'});
  assert.equal(plan.episodes,2);
  match=false;
  await assert.rejects(sub.preview(0,{...series,template:'notify'}),{code:'BAD_INPUT'});
});

test('A08 新版专有规则在旧版调度 SQL 中冻结，新版列表和巡检保留',async t=>{
  const {sub,apply,db,tick,jobs,data}=setup(t);
  await sub.save(0,{...series,delivery:'notify'});
  await sub.save(1,{...series,delivery:'manual'});
  await apply({...series,template:'new'},2);
  const old=db.prepare("SELECT owner FROM subscriptions WHERE enabled=1 AND next_check<=?").all(86400000);
  assert.deepEqual(old,[]);
  assert.ok([0,1,2].every(uid=>sub.list(uid)[0].enabled));
  data.episodes.push(c);tick(86400000);await sub.scan();
  assert.deepEqual(jobs.map(j=>j.episodeIds),[[c.id]]);
});

test("A08 仅改检查间隔不能丢失已发现、尚未取流的新集",async t=>{
  const {sub,apply,data,jobs,finish}=setup(t);
  await apply({...series,template:'new'});
  data.episodes.push(c);await sub.check(0,series.source,series.id);
  assert.equal(jobs[0].stillAuthorized(c.id),true);
  await sub.save(0,{...series,template:'custom',intervalHours:12});
  assert.equal(jobs[0].stillAuthorized(c.id),true);
  finish(jobs[0]);
  await sub.check(0,series.source,series.id);
  assert.deepEqual(jobs[1].episodeIds,[c.id]);
});
