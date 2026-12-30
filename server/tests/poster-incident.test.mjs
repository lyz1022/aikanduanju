import test from "node:test";
import assert from "node:assert/strict";
import {DatabaseSync} from "node:sqlite";
import {createSourceHealth} from "../source-health.mjs";
import {createNoticeCenter} from "../notice-center.mjs";
import {subscriptionSchema} from "../subscriptions.mjs";
import {createBackups} from "../backup.mjs";
import {offlineRestore} from "../restore-preview.mjs";
import {setup} from "./backup-fixture.mjs";

const id = "huangtao", hour=3600000;
const error = {code:"CODEC_UNSUPPORTED",message:"https://secret.invalid/poster?token=SECRET /data/test"};
const report = (ok, at, samples=ok ? 1 : 3) => ({ok,at,nextAt:at+hour,error:ok ? undefined : error,samples});

function fixture(t) {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE users(id INTEGER PRIMARY KEY); INSERT INTO users VALUES(1),(2),(3);"+subscriptionSchema);
  db.exec("INSERT INTO subscriptions VALUES(2,'huangtao','1','test',1,'{}','{}',0,100)");
  const logs=[], deny=new Set();
  let health, center;
  const stop = ()=>{ center?.stop(); health?.close(); };
  function boot() {
    stop();
    health=createSourceHealth({db,log:value=>logs.push(value)});
    center=createNoticeCenter({db,sources:{get:source=>({id:source,name:source}),health},downloads:{shelfTasks:()=>[]},
      access:{primary:uid=>uid===1},can:(uid,cap)=>uid===1||uid===2&&cap==="subscribe",allowed:uid=>!deny.has(uid)});
    center.start();
  }
  boot();
  t.after(()=>{stop();db.close();});
  return {db,boot,deny,logs,get health(){return health;},get center(){return center;},
    items:(uid=1,adult=true)=>center.list(uid,adult).items};
}

test("九平台的海报抽检与播放分开，单次访问和不足三个失败样本不告警",t=>{
  const {health,items}=fixture(t),at=Date.now();
  for(const source of ["hongguo","huangguo","huangtao","huolong","huangju","hema","haokan","xifan","qimao"]){
    assert.equal(health.posterNextAt(source),null);
    for(let i=0;i<5;i++)health.sample(source,"poster").failure(error);
    health.reportPosterProbe(source,report(false,at,2));
    health.reportPosterProbe(source,report(null,at+1,2));
    assert.equal(health.snapshot(source).posterProbe.status,"insufficient");
    assert.equal(health.posterNextAt(source),at+1+hour);
    assert.equal(health.posterIncidentOpen(source),false);
    health.reportPosterProbe(source,report(true,at+2,3));
    const state=health.snapshot(source);
    assert.equal(state.posterProbe.status,"ok");
    assert.equal(state.posterProbe.samples,3);
    assert.equal(state.stages.poster.samples,10);
    assert.equal(state.stages.poster.successRate,10);
    assert.equal(state.stages.stream.samples,0);
    assert.equal(health.blocked(source,0),false);
    assert.equal(health.incidentOpen(source),false);
  }
  for(const source of ["niuniu","__proto__","unknown"])health.reportPosterProbe(source,report(false,at));
  assert.deepEqual(health.events(),[]);
  assert.deepEqual(items(),[]);
});

test("确认海报故障后不熔断播放，不受用户请求及旧回执影响，样本不足不解除，跨重启只发一次恢复",t=>{
  const f=fixture(t),at=Date.now();
  f.center.stop();
  f.health.reportPosterProbe(id,report(false,at));
  f.boot();
  const state=f.health.snapshot(id);
  assert.equal(f.health.posterIncidentOpen(id),true);
  assert.equal(f.health.posterNextAt(id),at+hour);
  assert.equal(state.posterProbe.checkedAt,at);
  assert.equal(state.posterProbe.status,"failed");
  assert.match(state.posterProbe.lastFailure,/格式/);
  assert.equal(state.stages.poster.samples,3);
  assert.equal(f.health.blocked(id,0),false);
  assert.equal(f.health.incidentOpen(id),false);
  f.health.sample(id,"poster").success();
  f.health.reportPosterProbe(id,report(false,at+1));
  f.health.reportPosterProbe(id,report(null,at+2,0));
  f.health.reportPosterProbe(id,report(true,at-1));
  f.boot();
  assert.equal(f.health.snapshot(id).posterProbe.status,"insufficient");
  assert.equal(f.health.posterIncidentOpen(id),true);
  assert.equal(f.health.posterNextAt(id),at+2+hour);
  for(const uid of [1,2]){
    const m=f.items(uid);
    assert.equal(m.length,1);
    assert.equal(m[0].category,"海报异常");
    assert.equal(m[0].level,"error");
    assert.match(m[0].subtitle,/格式/);
    assert.doesNotMatch(m[0].subtitle,/来源暂不可用/);
    assert.deepEqual(f.items(uid,false),[]);
    const target=f.center.action(uid,{id:m[0].id,scope:"u"+uid,adult:true,action:"open"}).target;
    assert.equal(target.kind,uid===1?"sources":"subscriptions");
  }
  assert.deepEqual(f.items(3),[]);
  assert.deepEqual(f.items(0),[]);
  f.health.reportPosterProbe(id,report(true,at+3));
  f.boot();
  f.health.reportPosterProbe(id,report(true,at+4));
  assert.equal(f.health.posterIncidentOpen(id),false);
  assert.deepEqual(f.health.events().map(e=>e.type),["poster.down","poster.recovered"]);
  assert.deepEqual(f.items().map(m=>m.category),["海报已恢复","已解除"]);
  assert.deepEqual(f.items().map(m=>m.level),["info","info"]);
  assert.match(f.items()[1].subtitle,/海报/);
  f.center.action(1,{id:f.items()[0].id,action:"remove",scope:"u1",adult:true});
  assert.equal(f.items()[0].level,"info");
  assert.equal(f.items(2).length,2);
  f.deny.add(2);
  assert.deepEqual(f.items(2),[]);
  f.deny.clear();
  f.db.exec("UPDATE subscriptions SET created_at=200");
  assert.deepEqual(f.items(2),[]);
  for(const table of ["source_health_events","source_poster_probe","source_health_state","inbox_event"])
    assert.doesNotMatch(JSON.stringify(f.db.prepare("SELECT * FROM "+table).all()),/SECRET|secret\.invalid|\/data\/test/);
});

test("同平台海报与取流告警分别恢复，连续事故分开计数",t=>{
  const f=fixture(t),at=Date.now();
  f.health.sample(id,"stream").failure({code:"ROUTE_CDN"},3);
  f.health.reportPosterProbe(id,report(false,at));
  assert.deepEqual(f.items().map(m=>m.category),["海报异常","来源异常"]);
  f.boot();
  f.health.reportPosterProbe(id,report(true,at+1));
  assert.equal(f.health.blocked(id,0),true);
  assert.equal(f.health.incidentOpen(id),true);
  assert.deepEqual(f.items().map(m=>m.category),["海报已恢复","已解除","来源异常"]);
  f.health.reportPosterProbe(id,report(false,at+2));
  f.health.sample(id,"stream").success();
  assert.equal(f.health.posterIncidentOpen(id),true);
  assert.equal(f.health.incidentOpen(id),false);
  assert.deepEqual(f.items().map(m=>m.category),["已恢复","海报异常","海报已恢复","已解除","已解除"]);
  assert.notEqual(f.health.events()[1].incident,f.health.events()[3].incident);
});

test("写海报回执失败时整轮回滚，原有来源保护与重试仍可用",t=>{
  const {health,db,items,logs}=fixture(t),at=Date.now();
  db.exec("CREATE TRIGGER stop_poster BEFORE INSERT ON source_health_events WHEN NEW.type='poster.down' BEGIN SELECT RAISE(ABORT,'SECRET'); END");
  health.reportPosterProbe(id,report(false,at));
  assert.equal(health.posterIncidentOpen(id),false);
  assert.equal(health.posterNextAt(id),null);
  assert.equal(db.prepare("SELECT count(*) n FROM source_poster_probe").get().n,0);
  assert.deepEqual(items(),[]);
  assert.match(logs.join(""),/source_poster_record_failed/);
  assert.doesNotMatch(logs.join(""),/SECRET/);
  health.sample(id,"stream").failure({code:"ROUTE_CDN"},3);
  assert.equal(health.blocked(id,0),true);
  db.exec("DROP TRIGGER stop_poster");
  health.reportPosterProbe(id,report(false,at));
  assert.equal(health.posterIncidentOpen(id),true);
});

test("单独运行抽检时仍只保留近期统计，手动访问不能替代本轮复查",t=>{
  const {health,db}=fixture(t);
  const at=Date.now();
  t.mock.timers.enable({apis:["Date"],now:at});
  const pending=health.sample(id,"poster");
  health.reportPosterProbe(id,report(false,at));
  pending.success();
  assert.equal(health.snapshot(id).stages.poster.status,"failed");
  t.mock.timers.tick(25*hour);
  health.reportPosterProbe(id,report(true,Date.now()));
  assert.equal(health.snapshot(id).stages.poster.samples,1);
  assert.equal(db.prepare("SELECT count(*) n FROM source_health_minutes WHERE phase='poster'").get().n,1);
});

test("独立日备可核验海报排期和未解除事件，整库恢复及撤销同步还原消息",async t=>{
  const f=setup(t),health=createSourceHealth({db:f.db}),backups=createBackups(f.ctx);
  const center=createNoticeCenter({db:f.db,sources:{get:()=>({id,name:id}),health},downloads:{shelfTasks:()=>[]},can:()=>true});
  const at=Date.now();
  let point;
  try{
    center.start();
    health.reportPosterProbe(id,report(false,at));
    assert.equal(center.list(7,true).items[0].category,"海报异常");
    point=await backups.run();
    assert.equal(point.pending,false);
    const {manifest}=await backups.verify(point.id);
    for(const name of ["source_poster_probe","source_health_events","inbox_head"])assert.equal(manifest.audit.tables[name].n,1);
    health.reportPosterProbe(id,report(true,at+1));
    assert.equal(center.list(7,true).items[0].category,"海报已恢复");
  }finally{center.stop();health.close();await backups.stop();f.close();}
  const run=fn=>offlineRestore(f.ctx,fn);
  function check(count){
    const db=new DatabaseSync(f.join("hongguo.db"),{readOnly:true});
    try {
      const row=db.prepare("SELECT * FROM source_poster_probe WHERE source=?").get(id);
      assert.equal(!!row.incident,count===1);
      assert.equal(row.next_at,at+hour+count-1);
      assert.equal(db.prepare("SELECT count(*) n FROM source_health_events WHERE phase='poster'").get().n,count);
      assert.equal(db.prepare("SELECT count(*) n FROM inbox_event WHERE json_extract(payload,'$.poster')=1").get().n,count);
      assert.equal(db.prepare("SELECT value FROM inbox_position WHERE k='source'").get().value,String(count));
    } finally { db.close(); }
  }
  const preview=await run(s=>s.preview(point.id));
  assert.equal(preview.blocked,false);
  const receipt=await run(s=>s.confirm(preview));
  assert.equal(receipt.phase,"applied");
  check(1);
  const reverted=await run(s=>s.rollback(receipt.id));
  assert.equal(reverted.phase,"reverted");
  check(2);
  assert.equal((await run(s=>s.release(reverted))).frozen,false);
});

test("未含海报附表的旧日备可整库恢复，重启自动补表，不重发已经撤销的消息",async t=>{
  const f=setup(t),backups=createBackups(f.ctx);
  const old=createSourceHealth({db:f.db});
  old.close();
  f.db.exec("DROP TABLE source_poster_probe");
  let point;
  try{
    point=await backups.run();
    const {manifest}=await backups.verify(point.id);
    assert.equal(manifest.audit.tables.source_poster_probe,undefined);
    const upgraded=createSourceHealth({db:f.db});
    upgraded.reportPosterProbe(id,report(false,Date.now()));
    assert.equal(upgraded.posterIncidentOpen(id),true);
    upgraded.close();
  }finally{await backups.stop();f.close();}
  const run=fn=>offlineRestore(f.ctx,fn);
  const preview=await run(s=>s.preview(point.id));
  assert.equal(preview.blocked,false);
  const receipt=await run(s=>s.confirm(preview));
  assert.equal(receipt.phase,"applied");
  assert.equal((await run(s=>s.release(receipt))).frozen,false);
  const db=new DatabaseSync(f.join("hongguo.db"));
  try {
    const health=createSourceHealth({db});
    assert.equal(health.posterIncidentOpen(id),false);
    assert.deepEqual(health.events(),[]);
    assert.equal(db.prepare("SELECT count(*) n FROM source_poster_probe").get().n,0);
    health.close();
  }finally{db.close();}
});
