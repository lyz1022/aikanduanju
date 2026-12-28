import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { openDb } from "../db.mjs";
import {createFollowCalendar} from "../follow-calendar.mjs";
import { createSubscriptions } from "../subscriptions.mjs";

const source="hongguo", id="7010000000000000001", next="7010000000000000002";
const parent={id,season:1,episodes:1,playable:true};
const released={id:next,season:2,episodes:1,playable:true};
const hint={parentIds:[id],seriesId:next,season:2};
const plan={source,id,autoSeasons:true,quality:"720p",intervalHours:3};

function setup(t,track=false) {
  const dir=mkdtempSync(path.join(tmpdir(),"aikan-release-"));
  const db=openDb(dir);
  db.exec("INSERT INTO users(username,phash,salt,created_at) VALUES ('user1','','',0),('user2','','',0)");
  const calls=[], jobs=[];
  const api={seasons:[parent], async detail(source,seriesId,opts) {
    calls.push({seriesId,opts});
    if(api.error)throw api.error;
    return structuredClone({id:seriesId,source,title:"第一部",episodes:[{id:seriesId+"a",number:1}],
      seasons:seriesId===id?api.seasons:api.childSeasons||api.seasons,
      finished:true,subscriptionComplete:true,...api.patch});
  }};
  const downloads={
    getSettings(){return {library:{autoRepairOrder:true}};},
    async inspectSeries(_,sid){return {done:sid===id?[id+"a"]:[],active:false,failed:[],canceled:[],...downloads.flags};},
    async create(task){assert.ok(task.shouldRun());jobs.push(task);},
    async tryAutoRepairOrder(){assert.fail("不得由排期触发改号");}
  };
  let time=1_000_000;
  const sub=createSubscriptions({db,catalog:api,downloads,now:()=>time,
    followLog:track?createFollowCalendar({db,now:()=>time}):null});
  t.after(()=>{sub.stop();db.close();rmSync(dir,{recursive:true,force:true});});
  const row=(uid=0)=>db.prepare("SELECT * FROM subscriptions WHERE source='hongguo' AND owner=? AND vod_id=?").get(uid,id);
  const scan=async()=>{await sub.scan();await sub.scan();};
  return {sub,api,downloads,jobs,calls,db,row,scan,tick:ms=>time+=ms};
}

test("排期从无到有，只有正式上线才经原有订阅流程反查和下载，父季检查时间不变",async t=>{
  const {sub,api,jobs,calls,scan,row,tick}=setup(t);
  await sub.save(0,plan);
  const before=row();
  api.seasons=[parent,{...released,playable:false,status:"待上线",episodes:0}];
  await scan();
  assert.equal(sub.list(0).length,1);
  assert.equal(jobs.length,0);
  tick(30_000);
  api.seasons=[parent,released];
  assert.equal(sub.notifyRelease(hint),1);
  assert.equal(sub.notifyRelease(hint),0);
  assert.deepEqual(row(),before);
  await sub.scan();
  assert.equal(calls.at(-1).opts.freshSeason,true);
  assert.equal(sub.list(0).length,2);
  assert.equal(jobs.length,0);
  const after=row();
  const expected=JSON.parse(before.state);
  expected.seasons.push(next);expected.handledSeasons=[next];
  assert.deepEqual({...after,state:JSON.parse(after.state)},{...before,state:expected});
  await scan();
  assert.deepEqual(jobs.map(x=>[x.id,x.episodeIds,x.quality,x.subscription]),[[next,[next+"a"],"720p",true]]);
  sub.remove(0,source,next);
  assert.equal(sub.notifyRelease(hint),0);
  tick(3*3600000);
  await scan();
  assert.equal(sub.has(0,source,next),false);
  assert.equal(jobs.length,1);
});

test("只唤醒已建立可靠基准、启用自动追季的账号，不替未订阅的本地剧建订阅",async t=>{
  const {sub,api,jobs,scan,row}=setup(t);
  assert.equal(sub.notifyRelease(hint),0);
  await sub.save(0,{...plan,autoSeasons:false});
  await sub.save(1,plan);
  await sub.save(1,{...plan,enabled:false});
  api.seasons=[];api.patch={seasonLookupOk:false};
  await sub.save(2,plan);
  assert.equal(sub.notifyRelease(hint),0);
  api.patch={builtin:true,seasonLookupOk:true};await sub.check(2,source,id);
  assert.equal(sub.notifyRelease(hint),0);
  api.patch.noSeasonTable=true;
  assert.equal((await sub.check(2,source,id)).waitingSeasonTable,true);
  const before=[row(),row(1)];
  api.patch.noSeasonTable=false;
  api.seasons=[parent,released];
  assert.equal(sub.notifyRelease(hint),1);
  await scan();
  assert.deepEqual([row(),row(1)],before);
  assert.deepEqual([0,1,2].map(uid=>sub.has(uid,source,next)),[false,false,true]);
  assert.equal(jobs.length,1);
});

test("预约、错号、冲突、网络故障及改名待核不影响原记录，重复通知不绕过等待",async t=>{
  const cases=[
    f=>{ f.api.seasons=[parent,{...released,playable:false}]; },
    f=>{ f.api.seasons=[parent,{...released,season:3}]; },
    f=>{ f.api.seasons=[parent,{...released,episodes:0}]; },
    f=>{ f.api.seasons=[parent,released,released]; },
    f=>{ f.api.patch={directoryPending:true}; },
    f=>{ f.api.error=new Error("offline"); },
    f=>{ f.downloads.flags={orderPending:true}; },
    f=>{ f.downloads.orderRecoveryPending=async()=>true; },
  ];
  for(const change of cases){
    const f=setup(t);
    await f.sub.save(0,plan);
    const before=f.row();
    f.api.seasons=[parent,released];
    assert.equal(f.sub.notifyRelease(hint),1);
    change(f);
    await f.scan();
    assert.equal(f.sub.notifyRelease(hint),0);
    assert.deepEqual(f.row(),before);
    assert.equal(f.sub.has(0,source,next),false);
    assert.equal(f.jobs.length,0);
  }
});

test("延后复查的失败、已暂停及订阅版本变化均不提前重新检查，子季归属不符不下载",async t=>{
  const f=setup(t);
  await f.sub.save(0,plan);
  f.api.error=Object.assign(new Error("network"),{code:"TIMEOUT"});
  await f.sub.check(0,source,id);
  const delayed=f.row();
  assert.equal(f.sub.notifyRelease(hint),0);
  assert.deepEqual(f.row(),delayed);
  f.api.error=null;
  await f.sub.check(0,source,id);
  assert.equal(f.sub.notifyRelease(hint),1);
  await f.sub.save(0,{...plan,enabled:false});
  f.api.seasons=[parent,released];
  await f.scan();
  assert.equal(f.sub.has(0,source,next),false);

  const g=setup(t);
  await g.sub.save(0,plan);
  g.api.seasons=[parent,released];
  g.api.childSeasons=[released];
  assert.equal(g.sub.notifyRelease(hint),1);
  await g.scan();
  assert.equal(g.jobs.length,0);
  assert.equal(g.sub.list(0).find(x=>x.id===next).seasonPending,true);
  const calls=g.calls.length;
  assert.equal(g.sub.notifyRelease(hint),0);
  await g.scan();
  assert.equal(g.calls.length,calls);
});

test("新季通知不代替同时到来的手动追更，期间暂停则丢弃迟到的结果",async t=>{
  for (const pause of [false,true]) {
    const {sub,api,jobs,scan}=setup(t);
    await sub.save(0,plan);
    const begin=Promise.withResolvers(),hold=Promise.withResolvers();
    const detail=api.detail.bind(api);
    api.detail=async (s,vid,opts)=>{
      if(opts.freshSeason) {begin.resolve();await hold.promise;}
      const d=await detail(s,vid,opts);
      if(vid===id)d.episodes.push({id:id+"b",number:2});
      return d;
    };
    api.seasons=[parent,released];
    assert.equal(sub.notifyRelease(hint),1);
    const scheduled=sub.scan();
    await begin.promise;
    const concurrent=pause?sub.save(0,{...plan,enabled:false}):sub.check(0,source,id);
    hold.resolve();
    await Promise.all([concurrent,scheduled]);
    assert.deepEqual(jobs.map(x=>x.episodeIds),pause?[]:[[id+"b"]]);
    await scan();
    assert.equal(sub.has(0,source,next),!pause);
  }
});

test("只复核通知中的新季，不提前下载父季缺集，且不恢复已清理的子季分集",async t=>{
  const {sub,api,downloads,jobs,row}=setup(t);
  await sub.save(0,plan);
  api.seasons=[parent,released,{...released,id:"7010000000000000003",season:3}];
  api.patch={episodes:[{id:id+"a",number:1},{id:id+"c",number:3}],gapLabel:"第 2 集暂缺",gapRanges:[[2,2]]};
  const before=JSON.parse(row().state);
  assert.equal(sub.notifyRelease(hint),1);
  await sub.scan();
  assert.equal(jobs.length,0);
  assert.equal(sub.list(0).length,2);
  const after=JSON.parse(row().state);
  assert.deepEqual(after.known,before.known);
  assert.deepEqual(after.tracked,before.tracked);
  assert.deepEqual(after.seasons,[id,next]);
  downloads.flags={canceled:[next+"a"]};
  api.patch={};
  await sub.scan();
  assert.equal(jobs.length,0);
  assert.equal(sub.has(0,source,next),true);
});
test("A09 发出排期提示后即使目标仍在旧季表中，排期凭据过期也不能派发",async t=>{
  const {sub,api,jobs,scan,tick}=setup(t);
  await sub.save(0,plan);tick(30000);api.seasons=[parent,released];
  let trust=true;
  assert.equal(sub.notifyRelease({...hint,isCurrent:()=>trust}),1);
  trust=false;
  await scan();
  assert.equal(jobs.length,0);
  assert.equal(sub.has(0,source,next),false);
  assert.equal(sub.notifyRelease({...hint,isCurrent:()=>false}),0);
});

test('A09 子季建档后首查前排期失效，重新核实父子双表之前禁止派发',async t=>{
  const {sub,api,jobs,calls}=setup(t);
  await sub.save(0,plan);api.seasons=[parent,released];
  let trusted=true;sub.notifyRelease({...hint,isCurrent:()=>trusted});
  await sub.scan();
  assert.equal(sub.list(0).length,2);
  trusted=false;
  api.childSeasons=[parent,released];api.seasons=[parent];calls.length=0;
  await sub.scan();
  assert.equal(jobs.length,0);
  assert.ok(calls.some(r=>r.seriesId===id&&r.opts?.freshSeason));
  api.seasons=[parent,released];
  await sub.check(0,source,next);
  assert.equal(jobs.length,1);
  assert.ok(calls.some(r=>r.seriesId===next&&r.opts?.freshSeason));
});

test('A08 已排队的子季归属冲突后立即撤回其许可',async t=>{
  const {sub,api,jobs}=setup(t);
  await sub.save(0,plan);api.seasons=[parent,released];
  await sub.check(0,source,id);await sub.check(0,source,next);
  assert.equal(jobs.length,1);
  const job=jobs[0],key=job.episodeIds[0];assert.ok(job.stillAuthorized(key));
  api.childSeasons=[parent,{...released,season:4}];
  await sub.check(0,source,next);
  assert.equal(job.stillAuthorized(key),false);
  assert.equal(job.shouldRun(),false);
});

const book='7010000000000000099';
const table2026=(airing=true)=>[
  {id:book,season:1,episodes:1,playable:true},
  {id:next,season:19,episodes:airing?1:0,playable:airing,status:airing?'':'预计1月1日上线'},
  {...parent,season:20}
];
const priorHint={...hint,season:19,isCurrent:()=>true,reservation:{id:next,season:19,firstId:book}};

test('特别篇先上线后，已核实的第19季预约可从第20季订阅反查并按原授权下载',async t=>{
  const {sub,api,jobs,scan,row}=setup(t);
  api.seasons=table2026(false);
  await sub.save(0,plan);
  const before=row().next_check;
  api.seasons=table2026();
  assert.equal(sub.notifyRelease(priorHint),1);
  await scan();
  assert.equal(row().next_check,before);
  assert.deepEqual(jobs.map(j=>[j.id,j.quality]),[[next,'720p']]);
  assert.equal(sub.notifyRelease(priorHint),0);
  sub.remove(0,source,next);
  assert.equal(sub.notifyRelease(priorHint),0);
});

test('同系列较小季号无正式预约依据时不自动追溯，身份不符和撤回的预约也不接受',async t=>{
  for(const patch of [{reservation:null},{reservation:{...priorHint.reservation,id:book}},
      {reservation:{...priorHint.reservation,season:18}},{reservation:{...priorHint.reservation,firstId:next}},
      {isCurrent:null},{isCurrent:()=>false}]){
    const {sub,api,scan,jobs}=setup(t);
    api.seasons=table2026(false);
    await sub.save(0,plan);
    api.seasons=table2026();
    sub.notifyRelease({...priorHint,...patch});
    await scan();
    assert.equal(jobs.length,0);
    assert.equal(sub.list(0).length,1);
  }
});

test('较早预约上线仍要求两张季表一致，并尊重关闭追季和子季待核',async t=>{
  for(const mode of ['disabled','renumbered','parent','conflict']){
    const {sub,api,jobs,scan}=setup(t);
    api.seasons=table2026(false);
    await sub.save(0,{...plan,autoSeasons:mode!=='disabled'});
    api.seasons=table2026();
    sub.notifyRelease(priorHint);await sub.scan();
    if(mode==='renumbered')api.childSeasons=table2026().map(s=>s.id===next?{...s,season:18}:s);
    if(mode==='parent')api.seasons=table2026(false);
    if(mode==='conflict')api.patch={numberConflict:true};
    await scan();assert.equal(jobs.length,0,mode);
  }
});

test('没有本地排期通知时，订阅六小时巡检复用同一笔日历预约，跳过常规旧季和未授权的自动追季',async t=>{
  for(const mode of ['verified','no-appointment','disabled','renumber','different-parent']){
    const {sub,api,jobs,scan,tick}=setup(t,true);
    api.seasons=mode==='no-appointment'?table2026(false).filter(s=>s.season!==19):table2026(false);
    await sub.save(0,{...plan,intervalHours:6,autoSeasons:mode!=='disabled'});
    tick(6*3600000+1);
    api.seasons=table2026();
    if(mode==='renumber')api.seasons[1].season=17;
    if(mode==='different-parent')api.seasons[0].id='7010000000000000088';
    await scan();
    assert.deepEqual(jobs.map(x=>x.id),mode==='verified'?[next]:[],mode);
  }
});
