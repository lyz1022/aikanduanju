import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openDb } from '../db.mjs';
import { UserStore } from '../users.mjs';
import { createSeasonMonitor } from '../season-monitor.mjs';
import { createFollowCalendar } from "../follow-calendar.mjs";

const row = (id, playable = true) => ({ id: String(id), season: id, playable, episodes:playable?1:0 });
function fixture(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'aikan-season-'));
  const db = openDb(dir);
  const users = new UserStore(db);
  const uid = users.register('season_qa', 'test-password').user.id;
  users.addFollow(uid, {source: 'hongguo', id:'1', title:'季表样例'});
  const jobs = [], library = {detectSeasons:true, autoDownloadSeasons:true};
  const downloads = { getSettings: () => ({library}), list: () => ({tasks:jobs}),
    async create(task) { jobs.push({ ...task, seriesId:task.id }); } };
  const catalog = {loadSeasons: async () => [row(1), row(2), row(3,false)],
    detail:async(source,id)=>({source,id,builtin:true,seasons:[row(1),row(2),row(3)],
      episodes:[{id:"1234567890123",name:"第 1 集"}]})};
  const monitor = createSeasonMonitor({db,catalog,downloads,canDownload:true});
  t.after(() => {monitor.stop(); db.close(); rmSync(dir,{recursive:true,force:true});});
  return {db,users,uid,jobs,library,monitor,catalog,downloads};
}

test('官方已上线季首次仅提醒，新上线后仅下载一次，取消追剧清除关联', async t => {
  const {db,users,uid,jobs,monitor} = fixture(t);
  await monitor.scan();
  assert.deepEqual(monitor.list(uid).map(x=>x.id), ['2']);
  assert.equal(jobs.length,0);
  await monitor.observe(uid,'1',[]);
  assert.equal(monitor.list(uid).length,1);
  const observe = () => monitor.observe(uid,'1',[row(1),row(2),row(3)]);
  await Promise.all([observe(),observe()]);
  assert.deepEqual(jobs.map(j=>j.id),['3']);
  assert.equal(jobs[0].mode,'missing');
  users.addFollow(uid,{source:'hongguo',id:'2'});
  assert.deepEqual(monitor.list(uid),[]);
  users.removeFollow(uid,'hongguo','1');
  assert.equal(db.prepare('SELECT count(*) n FROM follow_seasons').get().n,0);
});
test('关闭检测、关闭自动下载、冲突或缺失季表都不能触发下载', async t => {
  const {uid,jobs,monitor,library} = fixture(t);
  await monitor.observe(uid,'1',[row(1)]);
  await monitor.observe(uid,'1',[row(2)]);
  await monitor.observe(uid,'1',[row(1),row(2),row(2)]);
  library.detectSeasons=false;
  await monitor.observe(uid,'1',[row(1),row(2)]);
  assert.deepEqual(monitor.list(uid),[]);
  library.detectSeasons=true;
  library.autoDownloadSeasons=false;
  await monitor.observe(uid,'1',[row(1),row(2)]);
  assert.equal(monitor.list(uid)[0].season,2);
  assert.equal(jobs.length,0);
});

test("追剧新季核对整张父表和反向季表，冲突后恢复仍可派发",async t=>{
  const {uid,jobs,monitor,catalog}=fixture(t);
  const observe=rows=>monitor.observe(uid,'1',rows);
  await observe([row(1)]);
  await observe([row(1),row(2),{...row(3,false),season:2}]);
  assert.equal(jobs.length,0);
  const valid=catalog.detail;
  for(const patch of [{seasons:[row(2)]},{seasons:[row(1),{...row(2),season:3}]},
    {seasons:[row(1),{...row(2),episodes:2}]},{provisional:true},{directoryPending:true},
    {numberConflict:true},{countDisputed:true},{id:'3'},{episodes:[{id:'v1_preview',name:'第 1 集'}]}]){
    catalog.detail=async(...args)=>({...await valid(...args),...patch});
    await observe([row(1),row(2)]);
    assert.equal(jobs.length,0);
  }
  catalog.detail=valid;
  await observe([row(1),row(2)]);
  await observe([row(1),row(2)]);
  assert.deepEqual(jobs.map(j=>j.id),['2']);
});

test("追剧核验途中取消追剧或关闭自动下载，不能使用迟到的结果",async t=>{
  for(const cancel of [true,false]){
    const {uid,jobs,monitor,catalog,users,library}=fixture(t);
    await monitor.observe(uid,'1',[row(1)]);
    const valid=catalog.detail;
    catalog.detail=async(...args)=>{
      if(cancel)users.removeFollow(uid,'hongguo','1');
      else library.autoDownloadSeasons=false;
      return valid(...args);
    };
    await monitor.observe(uid,'1',[row(1),row(2)]);
    assert.equal(jobs.length,0);
  }
});

test("追剧复用反查过的同一份详情，普通下载参数不能提供它，锁内再次核对授权",async t=>{
  const {createDownloads}=await import('../downloads.mjs');
  const {uid,monitor,catalog,downloads,jobs}=fixture(t);
  const dataDir=mkdtempSync(path.join(tmpdir(),'follow-allocation-'));
  t.after(()=>rmSync(dataDir,{recursive:true,force:true}));
  const real=createDownloads({dataDir,deferQueueStart:true,log(){},provider:{},
    catalog:{async detail(){throw Object.assign(Error('unexpected request'),{code:'UPSTREAM'});}}});
  await real.ready;
  const detail=await catalog.detail('hongguo','2');
  const body={source:'hongguo',id:'2',mode:'missing',merge:false};
  await assert.rejects(real.create({...body,detail,followSeason:{detail}}),{code:'UPSTREAM'});
  await assert.rejects(real.create(body,{detail,shouldRun:()=>false}),{code:'BUSY'});
  downloads.create=async(...args)=>jobs.push(await real.create(...args));
  await monitor.observe(uid,'1',[row(1)]);
  await monitor.observe(uid,'1',[row(1),row(2)]);
  assert.equal(jobs.length,1);
  const [queued]=real.shelfTasks();
  assert.equal(queued.status,'queued');
  assert.equal(queued.episodes[0].epId,detail.episodes[0].id);
  assert.equal(queued.subscription,false);
  assert.equal(real.active(),0);
});

test("A08.1 已入队的旧追剧不能把自己当成重复任务，撤销父季或子季授权立即失效", async t=>{
  const {uid,jobs,monitor,downloads,library,users}=fixture(t);
  let authorization;
  downloads.create=async (body,internal)=>{
    authorization=internal;
    jobs.push({...body,seriesId:body.id,status:"queued"});
  };
  await monitor.observe(uid,"1",[row(1)]);
  await monitor.observe(uid,"1",[row(1),row(2)]);
  const valid=()=>authorization.stillAuthorized(authorization.detail.episodes[0].id);
  assert.equal(authorization.shouldRun(),false);
  assert.equal(valid(),true);
  downloads.hasPendingOrder=(_s,id)=>id==="1";
  assert.equal(valid(),false);
  downloads.hasPendingOrder=()=>false;
  downloads.migrationBlocked=(_s,id)=>id==="2";
  assert.equal(valid(),false);
  downloads.migrationBlocked=()=>false;
  library.autoDownloadSeasons=false;
  assert.equal(valid(),false);
  library.autoDownloadSeasons=true;
  users.removeFollow(uid,"hongguo","1");
  assert.equal(valid(),false);
});

test("A08.2 两人分别查到同一新季只入队一次，仍在追的账号可以继续", async t=>{
  const {users,uid,jobs,monitor,downloads}=fixture(t);
  const other=users.register("season_other","test-password").user.id;
  users.addFollow(other,{source:"hongguo",id:"1",title:"季表样例"});
  let authorization;
  downloads.create=async (body,internal)=>{
    authorization=internal;
    jobs.push({...body,seriesId:body.id,status:"queued"});
  };
  for(const user of [uid,other])await monitor.observe(user,"1",[row(1)]);
  for(const user of [uid,other])await monitor.observe(user,"1",[row(1),row(2)]);
  assert.equal(jobs.length,1);
  const valid=()=>authorization.stillAuthorized(authorization.detail.episodes[0].id);
  users.removeFollow(uid,"hongguo","1");
  assert.equal(valid(),true);
  users.removeFollow(other,"hongguo","1");
  assert.equal(valid(),false);
});

test("A08.3 旧追剧只在最新父季表仍能核实归属、可播和公告集数时派发",async t=>{
  const {users,uid,monitor,downloads}=fixture(t);
  users.addFollow(uid,{source:"hongguo",id:"2",title:"季表样例"});
  let authorization;
  downloads.create=async (_body,internal)=>{authorization=internal;};
  const observe=rows=>monitor.observe(uid,"2",rows);
  const baseline=[row(1),row(2),row(3)];
  await observe([row(1),row(2)]);
  await observe(baseline);
  const valid=()=>authorization.stillAuthorized(authorization.detail.episodes[0].id);
  assert.equal(valid(),true);
  for(const changed of [
    [row(1),row(2),{...row(3),status:"暂不可播放"}],
    [row(1),row(2),{...row(3),episodes:2}],
    [{...row(1),id:"7"},row(2),row(3)],
    [row(1),row(2),row(3),row(3)],
  ]){
    await observe(changed);
    assert.equal(valid(),false);
    await observe(baseline);
    assert.equal(valid(),true);
  }
});

test('A08 旧追剧在父季下载暂停、顺序恢复待核时均不派发，解除后可用', async t=>{
  const {uid,jobs,monitor,downloads}=fixture(t);
  await monitor.scan();
  const fresh=()=>monitor.observe(uid,'1',[row(1),row(2),row(3)]);
  downloads.isPaused=(s,id)=>id==='1';
  await fresh();assert.equal(jobs.length,0);
  downloads.isPaused=()=>false;
  downloads.orderRecoveryPending=async (s,id)=>id==='1';
  await fresh();assert.equal(jobs.length,0);
  downloads.orderRecoveryPending=async()=>false;
  await fresh();assert.deepEqual(jobs.map(job=>job.id),['3']);
});

const special='7100000020',late='7100000019',first='7100000001';
const published=(id,season)=>({id,season,playable:true,episodes:1});
const order=(status='待上线')=>[published(first,1),
  status?{id:late,season:19,playable:false,episodes:0,status}:published(late,19),published(special,20)];
function specialSeries(t,log=false){
  const f=fixture(t);
  f.users.addFollow(f.uid,{source:'hongguo',id:special,title:'提前播出的特别篇'});
  f.catalog.detail=async(source,id)=>({source,id,builtin:true,seasons:order(''),episodes:[{id:'1234567891234',name:'第 1 集'}]});
  const excluded=new Set();
  const monitor=createSeasonMonitor({...f,canDownload:true,followLog:log?createFollowCalendar({db:f.db}):null,
    subscribed:(_,source,id)=>source==='hongguo'&&excluded.has(id)});
  t.after(()=>monitor.stop());
  return {...f,monitor,excluded,observe:rows=>monitor.observe(f.uid,special,rows)};
}

test('关注已播第 20 季，明确预约第 19 季首发只派发一次，保留其他往季和已登记任务',async t=>{
  const {observe,monitor,uid,jobs}=specialSeries(t);
  await observe(order('预计1月5日上线'));
  assert.deepEqual(monitor.list(uid),[]);
  const partial=order('');
  partial[1].episodes=0;
  await observe(partial);
  assert.deepEqual(jobs,[]);
  await observe([...order(''),published('7100000018',18)]);
  assert.deepEqual(jobs.map(j=>j.id),[late]);
  await observe(order(''));
  assert.equal(jobs.length,1);
  assert.deepEqual(monitor.list(uid),[]);
});

test('追剧不把往季、暂不可播放、模糊文案、改号、换系列或未通过目标反查当成首次发布',async t=>{
  for(const change of ['firstSeen','missing','unplayable','vague','id','season','first','parent','foreign','reverse','history','cancel','off','order']){
    const {observe,jobs,catalog,library,downloads,excluded}=specialSeries(t);
    const baseline=order(change==='unplayable'?'暂不可播放':change==='vague'?'预约人数 1000':'待上线');
    if(change==='firstSeen')await observe(order(''));
    if(change==='missing')baseline.splice(1,1);
    if(change==='id')baseline[1].id='7100000099';
    if(change==='season')baseline[1].season=18;
    if(change==='first')baseline[0].id='7100000002';
    if(change==='parent')baseline[2].season=21;
    if(change==='foreign')baseline[1].source='other';
    await observe(baseline);
    if(change==='reverse')catalog.detail=async(source,id)=>({source,id,builtin:true,seasons:order('').slice(0,2),
      episodes:[{id:'1234567891234',name:'第 1 集'}]});
    if(change==='history')downloads.list=()=>({tasks:[{seriesId:late,source:'hongguo',status:'canceled'}]});
    if(change==='cancel')excluded.add(late);
    if(change==='off')library.autoDownloadSeasons=false;
    if(change==='order')downloads.hasPendingOrder=(_,id)=>id===late;
    await observe(order(''));
    library.autoDownloadSeasons=true;
    await observe(order(''));
    assert.equal(jobs.length,0,change);
  }
});

test('预约逆序上线仍须反查身份和实时复核授权，迁移或改名期间等待',async t=>{
  const {observe,downloads,catalog,users,uid,excluded}=specialSeries(t);
  const valid=catalog.detail;
  let granted;
  downloads.create=async(_,data)=>{granted=data;};
  await observe(order());
  downloads.orderRecoveryPending=async(_,id)=>id===late;
  await observe(order(''));assert(!granted);
  downloads.orderRecoveryPending=async()=>false;
  catalog.detail=async(...args)=>({...await valid(...args),numberConflict:true});
  await observe(order(''));assert(!granted);
  catalog.detail=valid;
  await observe(order(''));
  const allowed=()=>granted.stillAuthorized(granted.detail.episodes[0].id);
  assert(allowed());
  await observe(order(''));assert(allowed());
  excluded.add(late);assert(!allowed());
  excluded.delete(late);assert(allowed());
  users.removeFollow(uid,'hongguo',special);assert(!allowed());
});

test('旧追剧仅在同一笔追剧、首季、父季、预约季与官方日期均有证据时承接',async t=>{
  for(const change of ['exact','missing-date','changed-first','wrong-start','canceled']){
    const {observe,jobs,db,uid,users}=specialSeries(t,true);
    await observe(order('预计2月20日上线'));
    const prior=db.prepare("SELECT snapshot FROM follow_seasons WHERE user_id=? AND vod_id=?").get(uid,special);
    const snapshot=JSON.parse(prior.snapshot);
    delete snapshot.reservations;
    if(change==='changed-first')snapshot.verified.firstId='7100000002';
    db.prepare("UPDATE follow_seasons SET snapshot=? WHERE user_id=? AND vod_id=?").run(JSON.stringify(snapshot),uid,special);
    const started=users.listFollows(uid).find(f=>f.id===special).at;
    const info={updates:[],season:20,next:[{id:late,season:19,releaseText:change==='missing-date'?'上线时间未公布':'预计2月20日上线'}]};
    db.prepare('UPDATE follow_calendar_log SET info=?,started=? WHERE owner=? AND series=?')
      .run(JSON.stringify(info),started+(change==='wrong-start'?1:0),uid,special);
    if(change==='canceled'){
      users.removeFollow(uid,'hongguo',special);
      users.addFollow(uid,{source:'hongguo',id:special,title:'重新追剧'});
    }
    await observe(order(''));
    assert.deepEqual(jobs.map(j=>j.id),change==='exact'?[late]:[],change);
  }
});
