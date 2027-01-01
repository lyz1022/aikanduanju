import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync,rmSync } from "node:fs";
import {tmpdir} from "node:os";
import path from "node:path";
import { releaseInterval } from "../season-calendar.mjs";
import { createOfflineSeasons } from "../offline-seasons.mjs";
import { createCatalog } from "../catalog.mjs";

const source="hongguo",hour=3600000;
const id=n=>"71470000000000000"+String(n).padStart(2,"0");
const live=n=>({id:id(n),season:n,episodes:1,playable:true,status:""});
const soon=(n,status="预计1月20日上线")=>({...live(n),episodes:0,playable:false,status});
const request={source,seriesId:id(1)};
function task(n) {
  return {source,seriesId:id(n),status:"done",library:{groupId:"local1",seriesDir:"/media/剧名",season:n},
    episodes:[{status:"done",file:"x.mp4",bytes:64,epId:id(30+n)}]};
}
function setup(t,file=":memory:",releasePolicy){
  let clock=Date.parse("2026-12-26T03:00:00+08:00");
  const f={rows:[live(1)],tasks:[task(1)],calls:[],events:[],changes:[],clean:new Set(),blocked:new Set()};
  function start(){
    f.db=new DatabaseSync(file);
    f.catalog={async loadSeasons(key,flags){f.calls.push([key,flags]);return structuredClone(f.rows);}};
    f.downloads={shelfTasks:()=>f.tasks,hasPendingOrder:(_,k)=>f.blocked.has(k)};
    f.api=createOfflineSeasons({db:f.db,downloads:f.downloads,catalog:f.catalog,releasePolicy,
      excluded:()=>false,wasCleaned:(_,k)=>f.clean.has(k),now:()=>clock,canManage:true,
      notifyRelease:event=>f.events.push(event),onCalendarChange:event=>{f.hook?.(event);f.changes.push(event);}});
  }
  function close(){f.api.stop();f.db.close();}
  start();t.after(close);
  f.scan=async(h=0)=>{clock+=hour*h;await f.api.scan();};
  f.advance=h=>{clock+=hour*h;};
  f.status=async()=>(await f.api.calendar({withTimes:true})).items[0].calendarStatus;
  f.list=async(adult=false,known)=>(await f.api.calendar({adult},known)).items.flatMap(r=>r.upcoming);
  f.restart=()=>{close();start();};
  return f;
}

test("中国自然日调度，月份不假定具体日期，跨年、闰日和无日期",()=>{
  const time=Date.parse("2026-12-31T16:06:00Z");
  const every=(label,t=time)=>releaseInterval(label,t)/hour;
  assert.equal(every("预计12月31日上线"),1);
  assert.equal(every("预计1月2日上线"),1);
  assert.equal(every("预计1月3日上线"),6);
  assert.equal(every("预计1月8日上线"),6);
  assert.equal(every("预计1月9日上线"),24);
  assert.equal(every("预计1月上线"),6);
  assert.equal(every("预计2028年1月1日上线"),24);
  assert.equal(every("预计2月29日上线",Date.parse("2028-02-28T12:00:00Z")),1);
  assert.equal(every("预计2月29日上线",Date.parse("2027-02-28T12:00:00Z")),24);
  assert.equal(every("上线时间未公布"),24);
  assert.equal(every("预计3月1日上线",Date.parse("2028-02-28T16:00:00Z")),1);
  assert.equal(every("预计4月上线",Date.parse("2027-03-24T16:00:00Z")),6);
  assert.equal(every("预计4月31日上线",Date.parse("2027-04-30T12:00:00Z")),24);
});

test("无订阅也会从空季表发现预约，重启、提前和延后都不改本地播放与未知日期",async t=>{
  const dir=mkdtempSync(path.join(tmpdir(),"aikan-calendar-"));
  const f=setup(t,path.join(dir,"test.db"));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const original=structuredClone(f.tasks);
  f.rows=[];
  await f.scan();
  assert.deepEqual(await f.list(),[]);
  f.rows=[live(1),soon(2,"待上线")];
  await f.scan(23);assert.equal(f.calls.length,1);
  await f.scan(1);assert.equal((await f.list())[0].releaseText,"上线时间未公布");
  f.rows=[live(1),soon(2,"预计12月29日上线")];
  await f.scan(24);f.restart();
  assert.equal((await f.list())[0].releaseText,"预计12月29日上线");
  await f.scan(0.9);assert.equal(f.calls.length,3);
  f.rows=[live(1),soon(2,"预计2027年1月4日上线")];
  await f.scan(0.1);assert.equal((await f.list())[0].releaseText,"预计2027年1月4日上线");
  await f.scan(5);assert.equal(f.calls.length,4);
  await f.scan(1);assert.equal(f.calls.length,5);
  assert.ok(f.calls.every(([key,o])=>key===id(1)&&o.local&&o.fresh));
  assert.deepEqual(f.tasks,original);
  assert.deepEqual(f.events,[]);
});

test("按同组去重，网络故障、短表、缺少日期和改变剧号保留上次排期，恢复后再核对",async t=>{
  const f=setup(t);
  f.tasks.push(task(2),task(2));
  f.rows=[live(1),live(2),soon(3)];
  await Promise.all([f.scan(),f.scan()]);
  assert.equal(f.calls.length,1);
  const load=f.catalog.loadSeasons;
  f.catalog.loadSeasons=async()=>{throw new Error("offline");};
  await f.scan(24);f.catalog.loadSeasons=load;
  const prior={source,season:3,available:false,queued:false,releaseText:"预计1月20日上线",stale:true};
  assert.deepEqual(await f.list(),[prior]);
  for(const extra of [[],[soon(3,"待上线")],[live(3),live(3)],[{...live(3),id:id(7)}],[{...live(3),season:4}]]){
    f.rows=[live(1),live(2),...extra];await f.scan(1);
    assert.deepEqual(await f.list(),[prior]);
    assert.deepEqual(f.events,[]);
  }
  assert.equal((await f.api.check({...request,season:3})).state,"blocked");
  f.rows=[live(1),live(2),live(3)];
  await f.scan(1);await f.scan(24);
  assert.deepEqual(f.events.map(({isCurrent,...hint})=>hint),[{parentIds:[id(1),id(2)],seriesId:id(3),season:3}]);
  assert.equal((await f.list())[0].available,true);
  f.tasks.push(task(3));assert.deepEqual(await f.list(),[]);
});

test("已清理、已排队、迁移与待改号不派发，删空或同名不同剧不沿用排期",async t=>{
  const f=setup(t);
  f.rows=[live(1),live(2),live(3),live(4)];
  f.clean.add(id(2));f.blocked.add(id(3));
  f.tasks.push({...task(4),status:"paused",episodes:[]});
  await f.scan();assert.deepEqual(f.events,[]);
  assert.deepEqual((await f.list()).map(r=>[r.season,r.queued]),[[3,false],[4,true]]);
  f.blocked.add(id(1));await f.scan(25);assert.equal(f.calls.length,1);
  f.blocked.clear();f.downloads.migrationBlocked=()=>true;
  await f.scan();assert.deepEqual(f.events,[]);
  f.tasks=[];assert.deepEqual(await f.list(),[]);
  f.tasks=[{...task(1),seriesId:id(9)}];assert.deepEqual(await f.list(),[]);
  f.tasks=[{...task(1),recovered:true},{...task(2),source:"hema"}];
  assert.deepEqual(await f.list(),[]);
});

test("浏览不派发或暴露成人季、上游剧号与海报，后台也须重新取得官方证据",async t=>{
  const f=setup(t);
  f.rows=[live(1),{...live(2),adult:true,title:"私有测试",cover:"https://example.invalid"},soon(3)];
  assert.deepEqual((await f.api.upcoming(request)).items.map(i=>i.season),[3]);
  assert.deepEqual(await f.list(false,k=>k===source+"|"+id(3)),[]);
  const all=await f.list(true);
  assert.equal(all.length,2);assert.ok(all[0].adult);
  assert.doesNotMatch(JSON.stringify(all),/私有|714700|example/);
  assert.deepEqual(f.events,[]);
  f.rows=null;await f.scan();
  assert.deepEqual(f.events,[]);assert.ok((await f.list(true))[0].stale);
  f.rows=[live(1),live(2),soon(3)];await f.scan(1);
  assert.equal(f.events.length,1);
  assert.deepEqual((await f.list()).map(i=>i.season),[3]);
});

test("慢请求和停机不回写旧结果，剧目在核查期间删除或改组不创建排期和订阅",async t=>{
  const f=setup(t);
  let release;
  const delay=()=>new Promise(resolve=>{release=resolve;});
  f.catalog.loadSeasons=delay;
  const old=f.api.upcoming(request);
  await new Promise(r=>setImmediate(r));
  f.catalog.loadSeasons=async()=>[live(1),soon(2)];
  await f.api.upcoming(request);
  release([live(1),live(2)]);await old;
  assert.equal((await f.list())[0].available,false);
  f.catalog.loadSeasons=delay;
  const scan=f.scan(24);await new Promise(r=>setImmediate(r));
  f.tasks[0].library={...f.tasks[0].library,groupId:"moved"};
  release([live(1),live(2)]);await scan;
  assert.deepEqual(await f.list(),[]);assert.deepEqual(f.events,[]);
  const final=f.scan(25);await new Promise(r=>setImmediate(r));
  f.api.stop();release([live(1),live(2)]);await final;
  assert.deepEqual(f.events,[]);
});

test("单条缓存损坏不阻塞片库，后台复查重建，前台不重复写相同内容",async t=>{
  const f=setup(t);
  f.rows=[live(1),soon(2)];
  await f.scan();
  const changes=()=>f.db.prepare('SELECT total_changes() AS n').get().n;
  const writes=changes();
  await f.api.upcoming(request);await f.api.upcoming(request);
  assert.equal(changes(),writes);
  f.db.exec("UPDATE offline_season_calendar SET entries='{'");
  assert.deepEqual(await f.list(),[]);
  await f.scan();assert.equal((await f.list()).length,1);
  f.db.exec("UPDATE offline_season_calendar SET parents='[null]'");
  assert.deepEqual(await f.list(),[]);
  await f.scan();assert.equal((await f.list()).length,1);
  f.rows=[live(1),soon(2,'待上线')];
  const result=await f.api.check({...request,season:2});
  assert.equal(result.stale,true);assert.equal(result.releaseText,'预计1月20日上线');
});

test("同一季剧号变化保留原排期，绝不把用户点击转给另一部剧",async t=>{
  const f=setup(t);
  f.rows=[live(1),soon(2)];await f.scan();
  f.rows=[live(1),{...live(2),id:id(8)}];await f.scan(25);
  const [saved]=await f.list();
  assert.ok(saved.stale);assert.equal(saved.releaseText,"预计1月20日上线");
  assert.equal((await f.api.check({...request,season:2})).state,"blocked");
  assert.deepEqual(f.events,[]);
});

test("同一剧号换季、检查下载期间变更目录均不入队",async t=>{
  const f=setup(t);
  f.rows=[live(1),soon(2)];await f.scan();
  const requested=[];
  f.catalog.detail=async (source,key)=>{
    requested.push(key);
    return {source,builtin:true,id:key,seasons:f.rows,episodes:[{id:id(17),number:1,name:"第 1 集"}]};
  };
  const creations=[];
  f.downloads.enqueueNewSeason=async(d,review)=>{
    f.rows=[live(1),{...live(2),id:id(3)}];
    await f.api.upcoming(request);
    const stop=review();
    if(stop)return stop;
    creations.push(d.id);return {state:"queued"};
  };
  f.rows=[live(1),{...live(3),id:id(2)}];
  assert.equal((await f.api.check({...request,season:3})).state,"blocked");
  assert.deepEqual(requested,[]);
  f.rows=[live(1),live(2)];
  assert.equal((await f.api.check({...request,season:2})).state,"blocked");
  assert.deepEqual(requested,[id(2)]);
  assert.deepEqual(creations,[]);
});

test("首次超时不记成功，真实空表与拒绝、无效空表、错误负缓存分开",async t=>{
  const f=setup(t);
  const initial=await f.api.calendar({withTimes:true});
  assert.equal(initial.checked,0);assert.equal(initial.items[0]?.calendarStatus.status,"unknown");
  assert.equal(initial.items[0].calendarStatus.lastAttemptAt,null);
  let response;
  const provider={async seriesSeasons(_,opts){
    assert.equal(opts.evidence,true);
    if(response instanceof Error)throw response;
    return response;
  }};
  Object.assign(f.catalog,createCatalog({provider,sources:{get:()=>({id:source,type:"builtin",builtin:true})}}));
  response=Object.assign(Error("secret token"),{code:"TIMEOUT"});
  await f.scan();
  const first=await f.api.calendar();
  assert.equal(first.checked,1);assert.equal(first.successful,0);
  const attempt=await f.status();
  assert.equal(attempt.status,"failed");assert.equal(attempt.reason,"timeout");
  assert.equal(attempt.lastSuccessAt,null);
  assert.equal(attempt.nextCheckAt-attempt.lastAttemptAt,hour);
  assert.doesNotMatch(JSON.stringify(first),/secret|token/);
  for(response of [Error("SERIES_REJECTED"),{value:[],rejected:true},null,{},[],{value:[]},{value:[{}]}]){
    await f.scan(1);
    assert.equal((await f.status()).lastSuccessAt,null);
  }
  response={value:[],noSeasonTable:true};
  await f.scan(1);
  const empty=await f.api.calendar();
  assert.equal(empty.successful,1);assert.deepEqual(empty.items[0].upcoming,[]);
  const ok=await f.status();
  assert.equal(ok.status,"empty");assert.equal(ok.trusted,true);
  assert.equal(ok.lastSuccessAt,ok.lastAttemptAt);
  assert.equal(ok.nextCheckAt-ok.lastSuccessAt,24*hour);
  assert.equal(ok.reason,null);assert.deepEqual(f.changes,[]);
});

test("旧表有 checked 但无成功证据，重启只供回看并尽快重查",async t=>{
  const dir=mkdtempSync(path.join(tmpdir(),"aikan-calendar-old-")),file=path.join(dir,"test.db");
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const db=new DatabaseSync(file);
  db.exec("CREATE TABLE offline_season_calendar(group_id TEXT PRIMARY KEY,parents TEXT NOT NULL,entries TEXT NOT NULL,checked INTEGER NOT NULL,next_check INTEGER NOT NULL)");
  db.prepare("INSERT INTO offline_season_calendar VALUES(?,?,?,?,?)").run("local1",JSON.stringify([{id:id(1),season:1}]),
    JSON.stringify([{id:id(2),season:2,available:true,releaseText:"已上线"}]),123,Date.parse("2027-01-01"));
  db.close();
  const f=setup(t,file);
  assert.equal((await f.list())[0].stale,true);
  assert.equal((await f.status()).lastSuccessAt,null);
  assert.equal((await f.status()).lastAttemptAt,123);
  f.rows=[live(1),live(2)];await f.scan();
  assert.equal(f.calls.length,1);assert.equal((await f.status()).trusted,true);
  assert.equal(f.changes.length,0);
});

test("到期、失败均使提示失效，恢复同一上线结果不重复派发，缓存不能把旧记录变新",async t=>{
  const f=setup(t);
  f.rows=[live(1),live(2)];await f.scan();
  const {isCurrent}=f.events[0],original=await f.status();
  assert.equal(isCurrent(),true);
  f.advance(24);
  assert.equal((await f.status()).status,"expired");assert.equal(isCurrent(),false);
  assert.equal((await f.list())[0].stale,true);
  f.rows=null;await f.scan();
  const failed=await f.status();
  assert.equal(failed.status,"failed");assert.equal(failed.lastSuccessAt,original.lastSuccessAt);
  assert.ok(failed.lastAttemptAt>original.lastAttemptAt);
  assert.equal((await f.list())[0].releaseText,"已上线");assert.equal((await f.list())[0].stale,true);
  f.catalog.loadSeasonCalendar=async()=>({rows:[live(1),live(2)],cached:true});
  assert.equal((await f.api.upcoming(request)).items[0].stale,true);
  assert.deepEqual(await f.status(),failed);
  delete f.catalog.loadSeasonCalendar;
  f.rows=[live(1),live(2)];await f.scan(1);
  assert.equal((await f.status()).trusted,true);
  assert.equal(f.events.length,1);assert.equal(f.changes.length,0);
});

test("残缺表整组降为上次记录，手动检查前、入队锁内均须可信",async t=>{
  const f=setup(t),selection={...request,season:2};
  f.rows=[live(1),soon(2),soon(3)];await f.scan();
  const success=await f.status();
  const full=[live(1),live(2),soon(3)];
  let reviews=0,queued=0;
  f.catalog.detail=async (source,key)=>({source,builtin:true,id:key,seasons:full,episodes:[{id:id(17),number:1,name:"第 1 集"}]});
  f.downloads.enqueueNewSeason=async(_,review)=>{
    reviews++;
    f.advance(24);
    const stop=review();
    if(stop)return stop;
    queued++;return {state:"queued"};
  };
  f.rows=[live(1),live(2)];await f.scan(24);
  assert.equal((await f.status()).status,"partial");
  assert.equal((await f.status()).lastSuccessAt,success.lastSuccessAt);
  assert.ok((await f.list()).every(item=>item.stale&&!item.available));
  const blocked=await f.api.check(selection);
  assert.equal(blocked.state,"blocked");assert.equal(reviews,0);
  assert.equal(blocked.calendarStatus?.trusted,false);
  assert.deepEqual(f.changes,[]);assert.deepEqual(f.events,[]);
  f.rows=full;
  assert.equal((await f.api.check(selection)).state,"blocked");
  assert.equal(reviews,1);assert.equal(queued,0);
});

test("可信版本才产生内部变化，空基准、改期、断网、重启、同日复核均幂等",async t=>{
  const dir=mkdtempSync(path.join(tmpdir(),"aikan-calendar-event-"));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const f=setup(t,path.join(dir,"test.db"));
  f.rows=[];await f.scan();
  for(const status of ["预计1月上线","预计1月20日上线","预计1月19日上线","预计1月20日上线","已上线"]){
    f.rows=[live(1),status==="已上线"?live(2):soon(2,status)];
    await f.scan(24);await f.api.upcoming(request);
    const last=f.changes.at(-1);
    assert.equal(last?.after[0]?.releaseText,status);
    assert.equal(last.groupId,"local1");
    assert.equal(last.source,source);
    f.restart();
    f.rows=null;await f.scan(24);
  }
  assert.equal(f.changes.length,5);
  assert.deepEqual(f.changes[0].before,[]);
  assert.equal(new Set(f.changes.map(ev=>ev.version)).size,5);
  assert.equal(f.changes.at(-1).before[0].releaseText,"预计1月20日上线");
  assert.doesNotMatch(JSON.stringify(f.changes),/notified|stale/);
});

test("正式适配器并发详情与排期共享请求，区分空表与拒绝的负缓存",async t=>{
  const dir=mkdtempSync(path.join(tmpdir(),"aikan-calendar-provider-"));
  const env={DATA_DIR:dir,HONGGUO_DEVICE_ID:"12345678901",HONGGUO_INSTALL_ID:"12345678902"};
  const old=Object.entries(env).map(([name])=>[name,process.env[name]]);
  Object.assign(process.env,env);
  t.after(()=>{
    for(const [name,value] of old)if(value===undefined)delete process.env[name];else process.env[name]=value;
    rmSync(dir,{recursive:true,force:true});
  });
  const {provider,vendor}=await import("../provider.mjs?calendar-fixture");
  const catalog=createCatalog({provider,sources:{get:()=>({id:source,type:"builtin",builtin:true})}});
  vendor.registerPlaybackDevice=()=>assert.fail("不可访问设备注册服务");
  let calls=0;
  vendor.appSeriesSeasons=async key=>{
    calls++;
    if(key===id(1))return {list:[],noSeasonTable:true};
    if(key===id(2))throw Error("SERIES_REJECTED");
    return {list:[]};
  };
  const [ordinary,evidence]=await Promise.all([catalog.loadSeasons(id(1)),catalog.loadSeasonCalendar(id(1))]);
  assert.deepEqual(ordinary,[]);assert.deepEqual(evidence,{rows:[],cached:false});assert.equal(calls,1);
  assert.deepEqual(await catalog.loadSeasonCalendar(id(1)),{rows:[],cached:true});
  assert.deepEqual(await catalog.loadSeasons(id(2)),[]);
  assert.deepEqual(await catalog.loadSeasonCalendar(id(2)),{reason:"rejected",cached:true});
  assert.equal((await catalog.loadSeasonCalendar(id(3))).reason,"invalid");
  assert.equal(calls,3);
});

test("内部事件写入失败与可信版本同时回滚，再核实只产生一次变化",async t=>{
  const f=setup(t);
  f.db.exec("CREATE TABLE events(version TEXT PRIMARY KEY)");
  await f.scan();
  const prior=await f.status();
  f.rows=[live(1),soon(2)];
  f.hook=event=>{
    f.db.prepare("INSERT INTO events VALUES (?)").run(event.version);
    throw Error("fixture");
  };
  await assert.rejects(f.api.upcoming(request),/fixture/);
  assert.deepEqual(await f.status(),prior);
  assert.equal(f.db.prepare("SELECT count(*) AS n FROM events").get().n,0);
  f.hook=event=>f.db.prepare("INSERT INTO events VALUES (?)").run(event.version);
  await f.api.upcoming(request);await f.api.upcoming(request);
  assert.equal(f.db.prepare("SELECT count(*) AS n FROM events").get().n,1);
  assert.equal(f.changes.length,1);
});

test("手动核查迟到不能覆盖更新的失败或绕过排期失效",async t=>{
  const f=setup(t);
  const rows=[live(1),live(2)],hold=Promise.withResolvers();
  f.rows=rows;await f.scan();
  const earlier=f.catalog.loadSeasons;
  f.catalog.loadSeasons=async()=>hold.promise;
  let queued=0;
  f.catalog.detail=async (source,key)=>({source,builtin:true,id:key,seasons:rows,episodes:[{id:id(17),name:"第 1 集"}]});
  f.downloads.enqueueNewSeason=async(_,review)=>{
    const stop=review();if(stop)return stop;
    queued++;return {state:"queued"};
  };
  const check=f.api.check({...request,season:2});
  await new Promise(r=>setImmediate(r));
  f.catalog.loadSeasons=earlier;f.rows=null;await f.api.upcoming(request);
  assert.equal(f.events[0].isCurrent(),false);
  hold.resolve(rows);
  assert.equal((await check).state,"blocked");
  assert.equal((await f.status()).status,"failed");
  assert.equal(queued,0);
});

test("子季反查缺少已入库的父季时不入队",async t=>{
  const f=setup(t);
  f.tasks.push(task(2));
  f.rows=[live(1),live(2),live(3)];
  f.catalog.detail=async (source,key)=>({source,builtin:true,id:key,seasons:[live(1),live(3)],episodes:[{id:id(17),name:"第 1 集"}]});
  let queued=0;
  f.downloads.enqueueNewSeason=async()=>{queued++;return {state:"queued"};};
  assert.equal((await f.api.check({...request,season:3})).state,"blocked");
  assert.equal(queued,0);
});

test("中途失败撤销早先的派发凭据，恢复同一结果不重放提示",async t=>{
  const f=setup(t);
  f.rows=[live(1),live(2)];await f.scan();
  const {isCurrent}=f.events[0];
  f.rows=null;await f.api.upcoming(request);
  assert.equal((await f.status()).trusted,false);
  f.rows=[live(1),live(2)];await f.scan(1);
  assert.equal((await f.status()).trusted,true);
  assert.equal(isCurrent(),false);
  assert.equal(f.events.length,1);assert.equal(f.changes.length,0);
});

const late={source,seriesId:id(20),season:19};
function reverseRelease(f){
  f.queue=[];
  f.tasks.splice(0,f.tasks.length,task(20),task(18));
  f.rows=[live(20),live(18),live(1),live(17),live(2)];
  f.catalog.detail=async(s,key)=>{
    f.onDetail?.();
    return {source:s,id:key,builtin:true,seasons:structuredClone(f.detailRows||f.rows),
      episodes:[{id:id(92),number:1,name:"第 1 集"}]};
  };
  f.downloads.enqueueNewSeason=async(d,verify,placement)=>{
    f.beforeQueue?.();
    const stop=verify();
    if(stop)return stop;
    f.queue.push([d.id,placement]);
    return {ok:true,state:"queued"};
  };
}

for(const subscribed of [false,true]){
  test((subscribed?"已订阅":"未订阅")+"片库 20 先上线，后发现 19 预约，显示并可仅手动核对第 19 季",async t=>{
    const policy=(uid,parents,target)=>({auto:subscribed&&uid===5&&parents.includes(id(20))&&target===id(19)});
    const f=setup(t,":memory:",policy);
    reverseRelease(f);
    const list=async()=> (await f.api.calendar({uid:5})).items[0].upcoming;
    await f.scan();
    assert.deepEqual(await list(),[]);
    f.rows.push(soon(19,"预计2027年2月上线"),soon(16,"暂不可播放"),soon(15,"预约8万人"));
    await f.scan(24);
    const rows=await list();
    assert.equal(rows.length,1);
    assert.equal(rows[0].season,19);
    assert.equal(rows[0].releaseText,"预计2027年2月上线");
    assert.equal(rows[0].tracking.auto,subscribed);
    assert.doesNotMatch(JSON.stringify(rows),/714700|firstId|reservation/);
    assert.deepEqual((await f.api.calendar({uid:5,permit:()=>false})).items,[]);
    assert.equal(f.changes.length,1);
    assert.deepEqual(f.changes[0].changes.map(c=>[c.kind,c.season]),[["reservation",19]]);
    assert.equal((await f.api.check(late)).state,"waiting");
    assert.equal((await f.api.check({...late,season:17})).state,"blocked");
    assert.deepEqual(f.events,[]);assert.deepEqual(f.queue,[]);
    f.rows=f.rows.map(row=>row.season===19?live(19):row);
    assert.equal((await f.api.check(late)).state,"queued");
    assert.deepEqual(f.queue,[[id(19),{groupId:"local1",season:19}]]);
    assert.deepEqual(f.events,[],"前台手动核对不能额外触发订阅");
    f.tasks.push(task(19));
    assert.deepEqual(await list(),[]);
    assert.equal((await f.api.check(late)).state,"existing");
    await f.scan(24);
    assert.deepEqual(f.events,[]);
  });
}

test("先预约后入库特别篇，跨重启保留同剧号、同季号和同首季的预约证据，只有本季上线才通知",async t=>{
  const dir=mkdtempSync(path.join(tmpdir(),"aikan-delayed-season-"));
  const f=setup(t,path.join(dir,"test.db"));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  f.tasks.splice(0,1,task(18));
  f.rows=[live(1),live(16),live(18),soon(19,"待上线")];
  await f.scan();
  f.tasks.unshift(task(20));f.rows.push(live(20));
  await f.scan(24);
  assert.deepEqual((await f.list()).map(item=>item.season),[19]);
  f.restart();
  f.rows=f.rows.map(row=>row.season===19?live(19):row);
  await f.scan(24);
  assert.equal(f.events.length,1);
  const {isCurrent,...hint}=f.events[0];
  assert.deepEqual(hint,{parentIds:[id(20),id(18)],season:19,seriesId:id(19),
    reservation:{id:id(19),season:19,firstId:id(1)}});
  assert.equal(isCurrent(),true);
  assert.deepEqual((await f.list()).map(i=>[i.season,i.available]),[[19,true]]);
  f.clean.add(id(19));
  assert.equal(isCurrent(),false);assert.deepEqual(await f.list(),[]);
  assert.equal((await f.api.check(late)).state,"blocked");
  await f.scan(24);assert.equal(f.events.length,1);
});

test("缺失父季、首季变更、换剧号、同号改季或短表不释放较早预约；前台排期缓存不能独自成为凭据",async t=>{
  const f=setup(t);reverseRelease(f);
  const base=structuredClone(f.rows);
  f.catalog.loadSeasonCalendar=async()=>({cached:true,rows:[...base,soon(19)]});
  await f.scan();
  delete f.catalog.loadSeasonCalendar;
  f.rows=[...base,live(19)];await f.scan(24);
  assert.deepEqual(await f.list(),[]);
  assert.equal((await f.api.check(late)).state,"blocked");
  f.rows=[...base,soon(19)];
  await f.scan(24);
  for(const rows of [
    [...base.filter(r=>r.season!==18),live(19)],
    [...base.filter(r=>r.season!==1),live(19)],
    [...base,{...live(19),id:id(66)}],
    [...base,{...live(19),season:14}],
    [...base,live(19),soon(19)],base
  ]){
    f.rows=rows;await f.scan(24);
    assert.equal((await f.api.check(late)).state,"blocked");
    assert.equal((await f.status()).trusted,false);
    assert.deepEqual(f.events,[]);assert.deepEqual(f.queue,[]);
  }
  f.rows=[...base,live(19)];
  f.detailRows=f.rows.filter(r=>r.season!==20);
  assert.equal((await f.api.check(late)).state,"blocked");
  assert.deepEqual(f.queue,[]);
});

test("夹在已入库季中间的预约仍服从隐藏、归档改名、下载失败记录、清理和入队锁内复核",async t=>{
  const f=setup(t);reverseRelease(f);
  f.rows.push({...soon(19),adult:true});
  await f.scan();
  assert.deepEqual(await f.list(),[]);
  assert.equal((await f.list(true)).length,1);
  f.rows=f.rows.map(row=>row.season===19?live(19):row);
  const target={...late,adult:true};
  assert.equal((await f.api.check(late)).state,"blocked");
  f.blocked.add(id(20));
  assert.equal((await f.api.check(target)).state,"blocked");
  f.blocked.clear();
  f.tasks.push({...task(19),status:"failed",episodes:[]});
  assert.deepEqual(await f.list(true),[]);
  assert.equal((await f.api.check(target)).state,"blocked");
  f.tasks.pop();
  // 重新取得一笔明确预约后，再模拟内容核验与实际建任务之间发生清理。
  f.rows=f.rows.map(row=>row.season===19?soon(19):row);
  await f.scan(24);
  f.rows=f.rows.map(row=>row.season===19?live(19):row);
  f.beforeQueue=()=>f.clean.add(id(19));
  assert.equal((await f.api.check(target)).state,"blocked");
  assert.deepEqual(f.queue,[]);
});

function changedReservation(f){
  reverseRelease(f);
  const old=soon(19,"预计1月1日上线"), target={...live(19),id:id(66)};
  f.rows.push(old);
  const publish=()=>{f.rows=f.rows.map(r=>r.season===19?target:r);};
  const original=f.catalog.detail;
  f.reads=0;
  f.catalog.detail=async(s,key,opts)=>{
    f.reads++;
    assert.equal(key,target.id);
    assert.deepEqual(opts,{metadataOnly:true,freshSeason:true});
    return {...await original(s,key),seasonLookupOk:true,...f.override};
  };
  return {old,target,publish};
}

test("预约换号先双向核实，迟发季通知一次，前台重复检查沿用正式号，原预约不再出现",async t=>{
  const f=setup(t),{old,target,publish}=changedReservation(f);
  const initial=structuredClone(f.tasks);
  await f.scan();publish();await f.scan(24);
  assert.equal(f.reads,1);
  assert.equal(f.events.length,1);
  const [hint]=f.events;
  assert.deepEqual(hint.reservation,{id:target.id,previousId:old.id,season:19,firstId:id(1)});
  assert.ok(hint.isCurrent());
  const events=f.changes.flatMap(c=>c.changes);
  assert.equal(events.length,1);
  assert.equal(events[0].previousText,old.status);
  assert.equal(events[0].seriesId,target.id);
  const [item]=await f.list();
  assert.ok(item.available && !item.stale && !item.verifying);
  assert.doesNotMatch(JSON.stringify(item),/714700|previousId/);
  const internal=(await f.api.calendar({withTargets:true})).items[0].upcoming;
  assert.equal(internal[0].previousId,old.id);
  await f.scan(24);
  assert.equal(f.events.length,1);
  assert.equal(f.changes.flatMap(c=>c.changes).length,1);
  assert.equal((await f.api.check(late)).state,"queued");
  assert.deepEqual(f.tasks,initial);
  assert.deepEqual(f.queue,[[target.id,{groupId:"local1",season:19}]]);
  const queued={...task(19),seriesId:target.id,status:"queued",episodes:[]};
  f.tasks.push(queued);
  assert.equal((await f.api.check(late)).state,"existing");
  assert.equal(f.queue.length,1);
  f.tasks.pop();
  f.clean.add(old.id);
  assert.equal((await f.api.check(late)).state,"blocked");
});

test("换号前台手动核对只读一份新季详情，只有完整分集才可加入，不唤醒其他订阅",async t=>{
  const f=setup(t),{target,publish}=changedReservation(f);
  await f.scan();publish();
  f.override={episodes:[{id:id(35),name:"第 2 集"}]};
  const bad=await f.api.check(late);
  assert.equal(bad.state,"blocked");
  assert.equal(bad.calendarStatus.reason,"directory");
  assert.equal(f.queue.length,0);
  f.override={};
  assert.equal((await f.api.check(late)).state,"queued");
  assert.equal(f.reads,2);
  assert.equal(f.queue[0][0],target.id);
  assert.equal(f.events.length,0);
});

test("新剧号不能挪用原预约、部分表、跨源、重复集号或已经发布的记录",async t=>{
  const f=setup(t),{old,publish}=changedReservation(f);
  await f.scan();publish();
  const liveRows=f.rows;
  for(const extra of [
    {seasons:liveRows.slice(1)}, {seasons:liveRows.map(r=>r.season===1?{...r,id:id(89)}:r)},
    {source:"hema"}, {seasons:liveRows.map(r=>({...r,source:"hema"}))},
    {id:old.id}, {countDisputed:true}, {provisional:true}, {numberConflict:true},
    {gapRanges:[[1,1]]}, {directoryPending:true}, {seasonLookupOk:false}, {declaredEpisodes:2},
    {episodes:[]}, {episodes:[{id:id(90),name:"第 1 集"},{id:id(90),name:"第 2 集"}]}
  ]){
    f.override=extra;
    assert.equal((await f.api.check(late)).state,"blocked");
    assert.equal((await f.list())[0].releaseText,old.status);
  }
  f.override={};
  for(const rows of [
    [...liveRows,{...old,season:21}],
    [...liveRows,{...old,id:id(31)}],
    liveRows.map(r=>r.season===1?{...r,id:id(91)}:r),
    liveRows.filter(r=>r.season!==18)
  ]){
    f.rows=rows;
    assert.equal((await f.api.check(late)).state,"blocked");
    assert.equal((await f.list())[0].releaseText,old.status);
  }
  f.rows=liveRows.map(r=>r.season===19?live(19):r);
  await f.scan(24);
  assert.ok((await f.list())[0].available);
  f.rows=liveRows;
  assert.equal((await f.api.check(late)).state,"blocked");
  assert.deepEqual(f.queue,[]);
});

test("换号核验失败不消耗预约，原剧号的删除、改名或归档保护在入队锁中仍有效",async t=>{
  const f=setup(t),{old,target,publish}=changedReservation(f);
  await f.scan();publish();
  const read=f.catalog.detail;
  f.catalog.detail=async()=>{throw Object.assign(new Error("hidden_url"),{code:"TIMEOUT"});};
  const response=await f.api.check(late);
  assert.equal(response.calendarStatus.reason,"timeout");
  assert.doesNotMatch(JSON.stringify(response),/hidden_url/);
  f.catalog.detail=read;
  f.blocked.add(target.id);
  assert.equal((await f.api.check(late)).state,"blocked");
  f.blocked.clear();
  f.beforeQueue=()=>f.blocked.add(old.id);
  assert.equal((await f.api.check(late)).state,"blocked");
  f.blocked.clear();
  f.beforeQueue=()=>f.clean.add(old.id);
  assert.equal((await f.api.check(late)).state,"blocked");
  assert.deepEqual(f.queue,[]);
});

test("确认换号期间被新一次检查接管，慢响应不能发布排期或加入下载",async t=>{
  const f=setup(t),{old,publish}=changedReservation(f);
  await f.scan();
  const rows=f.rows;
  let release;
  publish();
  const read=f.catalog.detail;
  f.catalog.detail=async(...args)=>{
    const d=await read(...args);
    await new Promise(r=>{release=r;});
    return d;
  };
  const call=f.api.check(late);
  await new Promise(r=>setImmediate(r));
  f.rows=rows;
  await f.api.upcoming(late);
  release();
  assert.equal((await call).state,"blocked");
  assert.equal((await f.list())[0].releaseText,old.status);
  assert.deepEqual(f.queue,[]);
});
