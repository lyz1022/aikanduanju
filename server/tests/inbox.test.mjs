import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {createInbox} from '../inbox.mjs';

function setup(t){
  const db=new DatabaseSync(':memory:');
  db.exec('CREATE TABLE users(id INTEGER PRIMARY KEY); INSERT INTO users VALUES(1),(2),(3)');
  let time=Date.UTC(2026,11,1);
  const files=new Set([1]),admins=new Set([1]),blocked=new Set(),removed=new Set(),adult=new Set();
  const connect=()=>createInbox({db,now:()=>time,resolve:(actor,e)=>({
    allowed:!blocked.has(e.seriesId),
    valid:!removed.has(e.seriesId),
    adult:adult.has(e.seriesId),
    target:{kind:'local',source:e.source,seriesId:e.seriesId,season:e.season,number:e.numbers?.[0]}
  }),can:(uid,cap)=>cap==='files'?files.has(uid):admins.has(uid)});
  let box=connect();
  t.after(()=>db.close());
  const actor=(uid,adult=false)=>({uid,adult});
  return {db,get inbox(){return box;},restart:()=>box=connect(),step:ms=>time+=ms,files,admins,removed,adult,blocked,
    list:(uid=0,rated=false)=>box.list(actor(uid,rated)),action:(uid,action,args={},rated=false)=>box.action(actor(uid,rated),
      {scope:uid?'u'+uid:'guest',action,...args})};
}
const event=(kind,seq,patch={})=>({kind,version:String(seq),sequence:seq,seriesId:'101',source:'hongguo',season:1,
  title:'合成短剧',count:1000, ...patch});

test('B03.1 已提交回执重复 100 次，旧失败晚到，重启和投递重试仅一条季完成',t=>{
  const f=setup(t),job=event('download',5);
  for(let i=0;i<100;i++)f.inbox.record(job);
  f.inbox.record(event('attention',4));
  assert.equal(f.db.prepare('SELECT COUNT(*) n FROM inbox_event').get().n,1);
  f.db.exec("CREATE TEMP TRIGGER stop_delivery BEFORE INSERT ON inbox_head BEGIN SELECT RAISE(ABORT,'fault'); END");
  assert.throws(()=>f.list(1),/fault/);
  f.db.exec('DROP TRIGGER stop_delivery');
  f.restart();
  assert.equal(f.list(1).items.length,1);
  assert.equal(f.list(1).items[0].kind,'download');
  assert.match(f.list(1).items[0].subtitle,/1000/);
  f.inbox.record(job);
  assert.equal(f.list(1).items.length,1);
});
test('B03.2 B04.1 同一条消息每账号独立，匿名只在本机标已读。点击和移除不改变业务状态',t=>{
  const f=setup(t);
  f.inbox.record(event('filled',6,{numbers:[148,150]}));
  const msg=f.list(1).items[0];
  assert.match(msg.subtitle,/148.*150/);
  const {target}=f.action(1,'open',{id:msg.id});
  assert.equal(target.number,148);
  assert.equal(f.list(1).items[0].read,true);
  assert.equal(f.list(2).items[0].read,false);
  assert.equal(f.list().items[0].read,false);
  assert.throws(()=>f.action(0,'read',{id:msg.id}),{code:'UNAUTHORIZED'});
  assert.throws(()=>f.action(2,'read',{id:msg.id,scope:'u1'}),{code:'UNAUTHORIZED'});
  f.action(1,'remove',{id:msg.id});f.restart();
  assert.deepEqual(f.list(1).items,[]);assert.equal(f.list(2).items.length,1);
  f.inbox.record(event('download',7,{owner:2,seriesId:'444'}));
  assert.equal(f.list(1).items.length,0);
  assert.equal(f.list(2).items.length,2);
  assert.equal(f.list().items.length,1);
  f.removed.add('101');
  assert.equal(f.action(2,'open',{id:msg.id}).changed,true);
});
test('B03.3 R06 九类逐类回放、重复、禁止访问。事件不建立对外连接，不存原始错误、凭据或私有路径',t=>{
  const f=setup(t);
  const kinds=['reservation','date','released','download','filled','attention','source','storage','files'];
  const reject=()=>assert.fail('禁止外部通知');
  t.mock.method(globalThis,'fetch',reject);
  for(const [i,kind] of kinds.entries()){
    const line=event(kind,i+1,{seriesId:String(200+i),version:'opaque-secret-version',incident:'mock'+i,
      numbers:[10],releaseText:'预计2027年1月1日上线',error:'https://invalid.test?token=secret',path:'/Users/private'});
    f.inbox.record(line);f.inbox.record(line);
    assert.equal(f.list(1).items.filter(r=>r.kind===kind).length,1);
    f.blocked.add(line.seriesId);
    assert.equal(f.list(1).items.filter(r=>r.kind===kind).length,0);
    f.blocked.clear();
  }
  const rows=f.list(1).items;
  assert.equal(rows.length,9);
  assert.ok(!f.list().items.some(v=>['files','storage','attention','source'].includes(v.kind)));
  assert.doesNotMatch(JSON.stringify(f.db.prepare('SELECT * FROM inbox_event').all()),/secret|invalid.test|Users/);
  assert.equal(globalThis.fetch.mock.calls.length,0);
});
test('B04.2 隐藏时重新核对动态分级，批量已读只覆盖当时可见的消息',t=>{
  const f=setup(t);
  f.inbox.record(event('reservation',1,{seriesId:'222',adult:true}));
  f.inbox.record(event('reservation',2));
  const all=f.list(1,true).items;
  const first=all.find(r=>r.id===1);
  assert.equal(f.list(1).items.length,1);
  f.action(1,'all',{through:2});
  assert.equal(f.list(1,true).items.find(r=>r.id===first.id).read,false);
  assert.equal(f.action(1,'open',{id:first.id}).changed,true);
  f.adult.add('101');
  assert.deepEqual(f.list(1).items,[]);
  assert.equal(f.list(1,true).items.length,2);
  const before=f.list(1,true).items.map(r=>[r.id,r.read]);
  f.restart();assert.deepEqual(f.list(1,true).items.map(r=>[r.id,r.read]),before);
});
test('B04.3 免打扰与类型设置按账号保存，撤权和旧链接立即失效',t=>{
  const f=setup(t);
  f.inbox.record(event('files',1));f.inbox.record(event('storage',2));
  const prefs={muted:['reservation'],quiet:{enabled:true,start:'22:00',end:'08:00'}};
  f.action(1,'prefs',{prefs});f.restart();
  assert.deepEqual(f.list(1).prefs,prefs);
  assert.notDeepEqual(f.list(2).prefs,prefs);
  assert.throws(()=>f.action(1,'prefs',{prefs:{...prefs,muted:['webhook']}}),{code:'BAD_INPUT'});
  const id=f.list(1).items.find(v=>v.kind==='files').id;
  f.files.delete(1);
  assert.equal(f.action(1,'open',{id}).changed,true);
  assert.deepEqual(f.list(1).items.map(v=>v.kind),['storage']);
  f.admins.clear();
  assert.deepEqual(f.list(1).items,[]);
});
