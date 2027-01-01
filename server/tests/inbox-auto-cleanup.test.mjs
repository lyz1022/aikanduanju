import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {createNoticeCenter} from '../notice-center.mjs';
import {subscriptionSchema} from '../subscriptions.mjs';

const day=86400000,start=Date.UTC(2027,0,31,15,30);
const legacy={muted:['reservation'],quiet:{enabled:true,start:'22:00',end:'08:00'}};

function fixture(t){
  const db=new DatabaseSync(':memory:');
  db.exec('CREATE TABLE users(id INTEGER PRIMARY KEY); INSERT INTO users VALUES(1),(2);'+subscriptionSchema);
  db.exec("INSERT INTO subscriptions VALUES(1,'hongguo','1','test',1,'{}','{}',0,100)");
  const blocked=new Set(),tasks=[{id:'task',source:'hongguo',seriesId:'1',status:'done'}];
  let center,time=start,maintenance=false;
  function restart(){
    center?.stop();
    center=createNoticeCenter({db,now:()=>time,downloads:{shelfTasks:()=>tasks},can:uid=>uid>0,
      allowed:(_,e)=>!blocked.has(e.seriesId),canCleanup:()=>!maintenance});
  }
  restart();
  t.after(()=>{center.stop();db.close();});
  const list=(uid=1,adult=false)=>center.list(uid,adult);
  const action=(uid,body)=>center.action(uid,{scope:uid?'u'+uid:'guest',adult:false,...body});
  const save=(days,enabled=true,uid=1)=>action(uid,{action:'prefs',prefs:{...legacy,autoCleanup:{enabled,days}}});
  const record=(n,patch={})=>assert.ok(center.inbox.record({kind:'download',source:'hongguo',seriesId:String(n),
    sequence:n,version:String(n),at:start-40*day,...patch}));
  const read=(id,uid=1,adult=false)=>assert.deepEqual(action(uid,{action:'read',id,adult}),{ok:true});
  return {db,blocked,tasks,restart,list,action,save,record,read,flush:()=>center.flush(),
    tick:ms=>time+=ms,maintain:value=>maintenance=value,ids:(...args)=>list(...args).items.map(m=>m.id)};
}

test('自动清理默认关闭，兼容旧偏好，拒绝错误天数、非布尔开关、访客和错账号',t=>{
  const f=fixture(t),defaults={enabled:false,days:30};
  f.db.prepare('INSERT INTO inbox_prefs(uid,value) VALUES(1,?)').run(JSON.stringify(legacy));
  assert.deepEqual(f.list().prefs,{...legacy,autoCleanup:defaults});
  assert.deepEqual(f.list(2).prefs.autoCleanup,defaults);
  f.save(3650);
  const changed={...legacy,muted:['date']};
  f.action(1,{action:'prefs',prefs:changed});
  f.restart();
  const saved={...changed,autoCleanup:{enabled:true,days:3650}};
  assert.deepEqual(f.list().prefs,saved);
  for(const days of [0,-1,1.5,3651,'30',true,null,undefined])assert.throws(()=>f.save(days),{code:'BAD_INPUT'});
  for(const autoCleanup of [null,{},[],{enabled:'false',days:1},{enabled:1,days:30}])
    assert.throws(()=>f.action(1,{action:'prefs',prefs:{...legacy,autoCleanup}}),{code:'BAD_INPUT'});
  assert.throws(()=>f.save(1,true,0),{code:'UNAUTHORIZED'});
  assert.throws(()=>f.action(2,{action:'prefs',scope:'u1',prefs:saved}),{code:'UNAUTHORIZED'});
  assert.deepEqual(f.list().prefs,saved);
  assert.deepEqual(f.list(2).prefs.autoCleanup,defaults);
});

test('仅移除消息时间严格早于截止的普通已读，未读、警告、错误、其他账号及原件不变',async t=>{
  const f=fixture(t),cutoff=start-7*day;
  f.record(1,{at:cutoff-1});f.record(2,{at:cutoff});f.record(3,{at:cutoff+1});f.record(4);
  f.record(5,{kind:'hub',reason:'failed'});
  f.record(6,{kind:'storage',reason:'space',incident:'disk'});
  f.record(7,{owner:2});
  for(const id of [1,2,3,5,6])f.read(id);
  f.read(1,2);f.read(7,2);
  const other=f.list(2),guest=f.list(0),before=f.list().items;
  assert.deepEqual(before.map(m=>[m.level,m.read]),[
    ['error',true],['warning',true],['info',false],['info',true],['info',true],['info',true]]);
  const originals=()=>['inbox_event','inbox_head','subscriptions'].map(table=>
    f.db.prepare('SELECT * FROM '+table+' ORDER BY rowid').all());
  const snapshot=originals(),tasks=structuredClone(f.tasks);
  await f.flush();
  f.save(7);
  assert.deepEqual(f.list().items,before);
  await f.flush();
  assert.deepEqual(f.list().items,before.filter(m=>m.id!==1));
  assert.deepEqual(f.list(2),other);
  assert.deepEqual(f.list(0),guest);
  assert.deepEqual(originals(),snapshot);
  assert.deepEqual(f.tasks,tasks);
});

test('后台复查权限及分级，维护期间顺延，恢复后只处理当前可见消息',async t=>{
  const f=fixture(t);
  f.record(1);f.record(2);f.record(3,{adult:true});f.record(4);
  f.read(1);f.read(2);f.read(3,1,true);f.read(4);
  f.save(1);
  f.maintain(true);
  await f.flush();
  assert.deepEqual(f.ids(1,true),[4,3,2,1]);
  f.tasks[0].adult=true;
  f.blocked.add('2');
  f.maintain(false);
  await f.flush();
  f.blocked.clear();
  assert.deepEqual(f.ids(1,true),[3,2,1]);
  assert.deepEqual(f.ids(),[2]);
});

test('清理范围由每个账号开启时的分级决定，旧页面保存免打扰不改变该范围',async t=>{
  const f=fixture(t);
  f.record(1);f.record(2,{adult:true});
  for(const uid of [1,2]){
    f.read(1,uid);f.read(2,uid,true);
    f.action(uid,{action:'prefs',adult:uid===2,prefs:{...legacy,autoCleanup:{enabled:true,days:1}}});
    f.action(uid,{action:'prefs',adult:uid===1,prefs:{...legacy,quiet:{...legacy.quiet,enabled:false}}});
  }
  f.restart();
  await f.flush();
  assert.deepEqual(f.ids(1,true),[2]);
  assert.deepEqual(f.ids(2,true),[]);
});

test('同一已读消息在任一可见范围仍为重要时都保留',async t=>{
  const f=fixture(t),event={kind:'storage',seriesId:'1',reason:'space',incident:'disk'};
  f.record(1,event);f.record(2,{...event,recovered:true,adult:true});
  f.read(1);
  assert.equal(f.list().items[0].level,'error');
  assert.equal(f.list(1,true).items[1].level,'info');
  f.action(1,{action:'prefs',adult:true,prefs:{...legacy,autoCleanup:{enabled:true,days:1}}});
  await f.flush();
  assert.deepEqual(f.ids(),[1]);
});

test('清理恢复回执并重启后原故障仍显示已解除，未读时保留，读后按普通消息处理',async t=>{
  const f=fixture(t),fault={kind:'storage',reason:'space',seriesId:'1',incident:'disk'};
  f.record(1,fault);f.record(2,{...fault,recovered:true});
  f.read(2);f.save(1);
  await f.flush();
  f.restart();
  assert.deepEqual(f.list().items.map(m=>[m.id,m.level,m.category,m.read]),[[1,'info','已解除',false]]);
  f.read(1);f.tick(day);
  await f.flush();
  assert.deepEqual(f.ids(),[]);
  assert.deepEqual(f.ids(2),[2,1]);
});

test('清理间隔满 24 小时才重跑，重启或修改其他偏好不重置，改天数和重新启用下轮生效',async t=>{
  const f=fixture(t);
  f.record(1);f.record(2);f.record(3,{at:start-2*day});f.record(4);
  f.read(1);f.read(3);f.save(7);
  await f.flush();
  assert.deepEqual(f.ids(),[4,3,2]);
  f.read(2);
  f.tick(day-1);f.restart();
  f.action(1,{action:'prefs',prefs:{...legacy,muted:[]}});
  await f.flush();
  assert.deepEqual(f.ids(),[4,3,2]);
  f.tick(1);
  await f.flush();
  assert.deepEqual(f.ids(),[4,3]);
  f.save(1);
  assert.deepEqual(f.ids(),[4,3]);
  await f.flush();
  assert.deepEqual(f.ids(),[4]);
  f.read(4);f.save(1,false);f.restart();
  await f.flush();
  assert.deepEqual(f.ids(),[4]);
  f.save(1);
  await f.flush();
  assert.deepEqual(f.ids(),[]);
  f.record(5);f.read(5);f.save(1,false);f.tick(day);
  await f.flush();
  assert.deepEqual(f.ids(),[5]);
});

test('第二笔写入失败只回滚该账号整批，下一轮立即重试且保留原已读时间',async t=>{
  const f=fixture(t);
  f.record(1);f.record(2);f.read(1);f.tick(1);f.read(2);f.tick(1);f.save(1);
  f.read(1,2);f.save(1,true,2);
  const receipts=()=>f.db.prepare('SELECT event_id,opened,removed FROM inbox_read WHERE uid=1 ORDER BY event_id').all()
    .map(r=>[r.event_id,r.opened,r.removed]);
  f.db.exec(`CREATE TEMP TRIGGER stop_cleanup AFTER UPDATE ON inbox_read
    WHEN NEW.uid=1 AND NEW.removed=1 AND (SELECT count(*) FROM inbox_read WHERE uid=1 AND removed=1)=2
    BEGIN SELECT RAISE(FAIL,'cleanup fault'); END`);
  await assert.rejects(f.flush(),/cleanup fault/);
  assert.deepEqual(receipts(),[[1,start,0],[2,start+1,0]]);
  assert.deepEqual(f.ids(2),[2]);
  f.db.exec('DROP TRIGGER stop_cleanup');
  await f.flush();
  assert.deepEqual(receipts(),[[1,start,1],[2,start+1,1]]);
});
