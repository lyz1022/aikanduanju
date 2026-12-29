import test from "node:test";
import assert from "node:assert/strict";
import {DatabaseSync} from "node:sqlite";
import {createSourceHealth} from "../source-health.mjs";
import {createNoticeCenter} from "../notice-center.mjs";
import {subscriptionSchema} from "../subscriptions.mjs";
import {createBackups} from "../backup.mjs";
import {offlineRestore} from "../restore-preview.mjs";
import {setup} from "./backup-fixture.mjs";

const id = "huangtao", at = 1_790_000_000_000, hour = 3_600_000;
const secret = "https://private.invalid/?token=SECRET";
const backup = {active:"backup", current:"ok", candidate:"unknown", primary:"failed", primaryCause:"ROUTE_DNS",
  primaryCheckedAt:at, primaryNextCheckAt:at+hour, primarySuccesses:0, lastSwitchAt:at-hour};
const returned = {active:"primary", current:"ok", candidate:"ok", primary:"ok", primaryCause:"",
  primaryCheckedAt:at+2*hour, primaryNextCheckAt:null, primarySuccesses:2, lastSwitchAt:at+2*hour, returned:"confirmed"};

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
    center=createNoticeCenter({db, sources:{get:source=>({id:source,name:source}),health}, downloads:{shelfTasks:()=>[]},
      access:{primary:uid=>uid===1}, can:(uid,cap)=>uid===1||uid===2&&cap==="subscribe", allowed:uid=>!deny.has(uid)});
    center.start();
  }
  boot();
  t.after(()=>{stop();db.close();});
  return {db,boot,deny,logs,get health(){return health;},get center(){return center;},
    items:(uid=1,adult=true)=>center.list(uid,adult).items};
}

test("主站单独复检失败、首轮通过或缓存复用均无消息，不改变备用线路的健康状态", t=>{
  const {health,items}=fixture(t);
  health.sample(id,"stream").success("backup",true);
  health.routeCheck(id,backup);
  const state=health.snapshot(id);
  assert.equal(state.routeCheck.primaryCause,"DNS 解析失败");
  assert.equal(state.routeCheck.primaryNextCheckAt,at+hour);
  assert.equal(state.routeCheck.primaryCheckedAt,at);
  assert.equal(state.routeCheck.lastSwitchAt,at-hour);
  health.routeCheck(id,{...backup,primary:"ok",primaryCause:null,primarySuccesses:1});
  assert.equal(health.snapshot(id).routeCheck.primarySuccesses,1);
  assert.deepEqual(health.snapshot(id).stages,state.stages);
  assert.equal(health.blocked(id,0),false);
  for(const invalid of [{returned:null},{active:"backup"},{current:"failed"},{primary:"failed"},{primarySuccesses:1},{lastSwitchAt:null}])
    health.routeCheck(id,{...returned,...invalid});
  health.routeCheck("hongguo",returned);
  health.routeCheck(id,{...returned,primary:secret,primaryCause:secret,primarySuccesses:secret,primaryCheckedAt:secret,
    primaryNextCheckAt:Number.MAX_SAFE_INTEGER,lastSwitchAt:-1,returned:secret});
  const safe=health.snapshot(id).routeCheck;
  assert.equal(safe.primary,"unknown");
  assert.equal(safe.primarySuccesses,0);
  for(const k of ["primaryCause","primaryNextCheckAt","primaryCheckedAt","lastSwitchAt"]) assert.equal(safe[k],null);
  assert.doesNotMatch(JSON.stringify(safe),/SECRET/);
  assert.deepEqual(health.events(),[]);
  assert.deepEqual(items(),[]);
});

test("黄果、黄桃同一时刻切回主站各发一条普通消息，重启可补投并按账号和分级重新核实", t=>{
  const f=fixture(t);
  f.center.stop();
  for(const source of [id,"huangguo"]){
    f.health.routeCheck(source,returned);
    f.health.sample(source,"stream").success("primary",true);
    assert.match(f.health.snapshot(source).switchReason,/连续两轮/);
    f.health.routeCheck(source,returned);
  }
  assert.equal(f.health.events().length,2);
  f.boot();
  f.health.routeCheck(id,returned);
  assert.deepEqual(f.health.events().map(e=>e.type),["source.primary","source.primary"]);
  assert.equal(f.items().length,2);
  assert.equal(f.items(2).length,1);
  assert.equal(f.items(2)[0].title,id);
  for(const m of [...f.items(),...f.items(2)]){
    assert.equal(m.kind,"source");
    assert.equal(m.level,"info");
    assert.equal(m.category,"已切回主站");
    assert.equal(m.at,returned.lastSwitchAt);
    assert.match(m.subtitle,/主站/);
  }
  for(const uid of [0,1,2,3])assert.deepEqual(f.items(uid,false),[]);
  for(const uid of [0,3])assert.deepEqual(f.items(uid),[]);
  for(const [uid,kind] of [[1,"sources"],[2,"subscriptions"]]){
    const entry=f.items(uid).find(m=>m.title===id);
    assert.equal(entry.read,false);
    const open={scope:"u"+uid,id:entry.id,action:"open"};
    assert.equal(f.center.action(uid,open).changed,true);
    assert.equal(f.center.action(uid,{...open,adult:true}).target.kind,kind);
  }
  f.boot();
  assert.equal(f.items(2)[0].read,true);
  f.deny.add(2);
  assert.deepEqual(f.items(2),[]);
  f.deny.clear();
  f.db.exec("UPDATE subscriptions SET created_at=200");
  assert.deepEqual(f.items(2),[]);
  assert.equal(f.items().length,2);
});

test("备用线路故障时的紧急回切独立于原告警，只有目录和取流都恢复才解除", t=>{
  const f=fixture(t), health=f.health;
  health.sample(id,"stream").failure({code:"ROUTE_CDN"},3);
  for(let i=0;i<3;i++)health.sample(id,"catalog").failure({code:"ROUTE_DNS"});
  const back={...returned,returned:"emergency",primarySuccesses:1};
  health.routeCheck(id,back);
  assert.ok(health.incidentOpen(id));
  health.sample(id,"stream").success("primary",true);
  assert.match(health.snapshot(id).switchReason,/备用线路不可用/);
  assert.deepEqual(f.items().map(m=>m.category),["已切回主站","来源异常"]);
  assert.equal(f.items()[1].level,"error");
  health.sample(id,"catalog").success();
  assert.deepEqual(health.events().map(e=>e.type),["source.down","source.primary","source.recovered"]);
  assert.deepEqual(f.items().map(m=>m.category),["已恢复","已切回主站","已解除"]);
  const action={action:"remove",scope:"u1",adult:true,id:f.items()[1].id};
  f.center.action(1,action);
  f.boot();
  f.health.routeCheck(id,back);
  assert.deepEqual(f.items().map(m=>m.category),["已恢复","已解除"]);
  assert.equal(f.items(2).length,3);
  f.health.routeCheck(id,{...returned,lastSwitchAt:at+4*hour,primaryCheckedAt:at+4*hour});
  assert.deepEqual(f.items().map(m=>m.category),["已切回主站","已恢复","已解除"]);
});

test("回切回执写入异常不导致误报或关闭原故障保护", t=>{
  const {db,health,logs,items}=fixture(t);
  db.exec("CREATE TRIGGER stop_primary BEFORE INSERT ON source_health_events WHEN NEW.type='source.primary' BEGIN SELECT RAISE(ABORT,'SECRET'); END");
  health.routeCheck(id,returned);
  assert.deepEqual(items(),[]);
  assert.match(logs.join(""),/source_primary_record_failed/);
  assert.doesNotMatch(logs.join(""),/SECRET/);
  health.sample(id,"stream").failure({code:"ROUTE_CDN"},3);
  assert.ok(health.blocked(id,0));
  assert.equal(items()[0].category,"来源异常");
});

test("带有回切记录的日备可读回、整库恢复和撤回，消息与原有投递位置一致",async t=>{
  const f=setup(t);
  const health=createSourceHealth({db:f.db});
  const center=createNoticeCenter({db:f.db,sources:{get:()=>({id,name:id}),health},downloads:{shelfTasks:()=>[]},can:()=>true});
  const backups=createBackups(f.ctx);
  let point;
  try {
    center.start();
    health.routeCheck(id,returned);
    assert.equal(center.list(7,true).items[0].category,"已切回主站");
    point=await backups.run();
    assert.equal(point.pending,false);
    const {manifest}=await backups.verify(point.id);
    for(const name of ["source_health_events","inbox_event","inbox_head"]) assert.equal(manifest.audit.tables[name].n,1);
    health.routeCheck(id,{...returned,lastSwitchAt:at+4*hour,primaryCheckedAt:at+4*hour});
    assert.equal(center.list(7,true).items.length,2);
  } finally {
    center.stop();
    health.close();
    await backups.stop();
    f.close();
  }
  const run=fn=>offlineRestore(f.ctx,fn);
  function check(count) {
    const db=new DatabaseSync(f.join("hongguo.db"),{readOnly:true});
    try {
      assert.equal(db.prepare("SELECT count(*) n FROM source_health_events WHERE type='source.primary'").get().n,count);
      assert.equal(db.prepare("SELECT count(*) n FROM inbox_event WHERE json_extract(payload,'$.primaryReturn')=1").get().n,count);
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
