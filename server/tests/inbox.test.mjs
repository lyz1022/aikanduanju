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

test('重要消息按已核实事件区分下载失败、资料和文件待确认、系统故障，不猜标题或采信外部等级',t=>{
  const f=setup(t);
  const samples=[
    ['reservation',{},'info'],['date',{},'info'],['released',{},'info'],
    ['download',{metadataPending:true,title:'下载失败 备份异常',level:'error'},'info'],
    ['filled',{numbers:[3]},'info'],
    ['attention',{reason:'episodes'},'warning','下载失败'],
    ['attention',{reason:'metadata'},'warning','资料待补'],
    ['files',{reason:'order'},'warning','改名确认'],
    ['storage',{reason:'backup',incident:'backup'},'error','备份异常'],
    ['storage',{reason:'space',change:'stage',incident:'tmp'},'error','转码空间'],
    ['source',{incident:'down'},'error','来源异常']
  ];
  samples.forEach(([kind,patch],i)=>f.inbox.record(event(kind,i+1,{seriesId:String(i),...patch})));
  f.restart();
  const rows=f.list(1).items.reverse();
  assert.deepEqual(rows.map(m=>m.level),samples.map(s=>s[2]));
  for(const [i,s]of samples.entries())if(s[3])assert.equal(rows[i].category,s[3]);
  assert.ok(f.list(2).items.every(m=>m.level==='info'));
  f.action(1,'read',{id:rows[5].id});
  assert.equal(f.list(1).items.find(m=>m.id===rows[5].id).level,'warning','已读不等于问题已解决');
  f.removed.add('7');
  assert.equal(f.list(1).items.find(m=>m.kind==='files').level,'info','失效的旧版改名提示不再重要');
});

test('恢复按原故障匹配，移除恢复回执、重启、同一时刻再出错不会让旧错误重新亮起',t=>{
  const f=setup(t);
  const store=(n,incident,recovered=false,patch={})=>f.inbox.record(event('storage',n,{
    reason:'space',origin:'tmp',change:'stage',incident,recovered,...patch
  }));
  store(1,'first');store(2,'other',false,{origin:'sata',change:'media'});
  store(3,'first',true);
  store(4,'again');
  assert.deepEqual(f.list(1).items.map(m=>m.level),['error','info','error','info']);
  f.action(1,'remove',{id:3});
  assert.deepEqual(f.action(1,'open',{id:3}),{ok:true,changed:true});
  f.restart();
  const items=f.list(1).items;
  assert.deepEqual(items.map(m=>[m.level,m.read]),[['error',false],['error',false],['info',false]]);
  assert.match(items.at(-1).subtitle,/已恢复/);
  assert.doesNotMatch(JSON.stringify(items),/first|again|sata|resolves|stream/);
});

test('同一设备的两笔空间事件只能由各自回执关闭，时间相同也按提交顺序核对',t=>{
  const f=setup(t);
  for(const [i,incident]of ['one','two','one'].entries())
    f.inbox.record(event('storage',i+1,{reason:'space',origin:'disk',incident,recovered:i===2}));
  assert.deepEqual(f.list(1).items.map(m=>m.level),['info','error','info']);
});

test('旧版来源恢复回执按原账号和平台核对，隐藏的消息不参与该账号的分级',t=>{
  const f=setup(t);
  for(const [i,source]of ['hongguo','hema','hongguo'].entries())
    f.inbox.record(event('source',i+1,{source,incident:source,recovered:i===2}));
  f.db.exec("UPDATE inbox_event SET payload=json_remove(payload,'$.resolves') WHERE id=3");
  f.inbox.record(event('attention',4,{reason:'episodes',adult:true}));
  assert.deepEqual(f.list(1).items.map(m=>m.level),['info','error','info']);
  assert.equal(f.list(1,true).items[0].level,'warning');
  assert.equal(f.list(2,true).items.length,0);
});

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
test('批量移除只处理确认过的编号，默认保护未读，保留其他账号和事件原件',t=>{
  const f=setup(t);
  for(let i=1;i<=25;i++)f.inbox.record(event('download',i,{seriesId:String(i)}));
  const initial=f.list(2);
  const remove=(ids,includeUnread=false)=>f.action(1,'removeMany',{ids,includeUnread,adult:false});
  f.action(1,'read',{id:1});f.action(1,'read',{id:24});
  const before=f.list(1);
  assert.deepEqual(remove([1,2,24]),{ok:true,changed:true});
  assert.deepEqual(f.list(1),before);
  f.inbox.record(event('download',26,{seriesId:'26'}));
  assert.deepEqual(remove([24,1]),{ok:true,removed:2});
  assert.deepEqual(remove([2,24],true),{ok:true,changed:true});
  assert.deepEqual(remove([2,25],true),{ok:true,removed:2});
  f.restart();
  assert.deepEqual(f.list(1).items.map(m=>m.id),[26,...initial.items.filter(m=>m.id>=3&&m.id<=23).map(m=>m.id)]);
  assert.deepEqual(f.list(2).items.slice(1),initial.items);
  assert.deepEqual(f.list().items,f.list(2).items);
  assert.equal(f.db.prepare('SELECT count(*) n FROM inbox_event').get().n,26);
  assert.equal(f.db.prepare('SELECT count(*) n FROM inbox_read WHERE uid=1 AND removed=1').get().n,4);
});
test('批量移除拒绝重复或无效编号、空清单、非布尔开关、访客与错账号',t=>{
  const f=setup(t);
  f.inbox.record(event('download',1));
  const input={ids:[1],includeUnread:true,adult:false};
  for(const ids of [null,undefined,'1',{},[],[1,1],[0],[-1],[1.5],['1'],[true],[null],
    [Number.MAX_SAFE_INTEGER+1],Array.from({length:50_001},(_,i)=>i+1)])
    assert.throws(()=>f.action(1,'removeMany',{...input,ids}),{code:'BAD_INPUT'});
  for(const patch of [{adult:1},{adult:true},{adult:undefined},{includeUnread:1},{includeUnread:'false'},{includeUnread:undefined}])
    assert.throws(()=>f.action(1,'removeMany',{...input,...patch}),{code:'BAD_INPUT'});
  assert.throws(()=>f.action(0,'removeMany',input),{code:'UNAUTHORIZED'});
  assert.throws(()=>f.action(2,'removeMany',{...input,scope:'u1'}),{code:'UNAUTHORIZED'});
  assert.equal(f.db.prepare('SELECT count(*) n FROM inbox_read').get().n,0);
  assert.equal(f.list(1).items.length,1);
});
test('批量移除重验动态分级、消息归属与权限。任一条失效均不移除',t=>{
  const f=setup(t);
  for(const [i,patch] of [{},{adult:true},{owner:2},{kind:'files'},{}].entries())
    f.inbox.record(event('download',i+1,{seriesId:String(i+1),...patch}));
  const remove=(ids,adult=false)=>f.action(1,'removeMany',{ids,includeUnread:true,adult},adult);
  assert.equal(f.list(1,true).items.length,4);
  f.files.clear();f.adult.add('5');
  for(const id of [2,3,4,5,999])assert.deepEqual(remove([1,id]),{ok:true,changed:true});
  f.blocked.add('5');
  assert.deepEqual(remove([1,5],true),{ok:true,changed:true});
  assert.equal(f.db.prepare('SELECT count(*) n FROM inbox_read').get().n,0);
  assert.deepEqual(remove([2,1],true),{ok:true,removed:2});
  f.blocked.clear();
  assert.deepEqual(f.list(1,true).items.map(m=>m.id),[5]);
});
test('旧主题被替换、写入中断均回滚整批，保留未投递回执与原已读时间',t=>{
  const f=setup(t);
  f.inbox.record(event('download',1));f.inbox.record(event('download',2,{seriesId:'102'}));
  f.action(1,'read',{id:2});f.step(500);
  f.inbox.record(event('download',3));
  const remove=ids=>f.action(1,'removeMany',{ids,includeUnread:true,adult:false});
  const snapshot=()=>['inbox_event','inbox_head','inbox_read'].map(table=>f.db.prepare('SELECT * FROM '+table+' ORDER BY rowid').all());
  const before=snapshot();
  assert.deepEqual(remove([2,1]),{ok:true,changed:true});
  assert.deepEqual(snapshot(),before);
  f.db.exec("CREATE TEMP TRIGGER stop_batch BEFORE INSERT ON inbox_read WHEN NEW.event_id=3 BEGIN SELECT RAISE(ABORT,'batch fault'); END");
  assert.throws(()=>remove([2,3]),/batch fault/);
  assert.deepEqual(snapshot(),before);
  f.db.exec('DROP TRIGGER stop_batch');
  f.db.exec('CREATE TEMP TRIGGER skip_batch BEFORE INSERT ON inbox_read WHEN NEW.event_id=3 BEGIN SELECT RAISE(IGNORE); END');
  assert.deepEqual(remove([2,3]),{ok:true,changed:true});
  assert.deepEqual(snapshot(),before);
  f.db.exec('DROP TRIGGER skip_batch');
  assert.deepEqual(remove([2,3]),{ok:true,removed:2});
  assert.deepEqual(f.list(1).items,[]);
});
test('B04.3 免打扰与类型设置按账号保存，撤权和旧链接立即失效',t=>{
  const f=setup(t);
  f.inbox.record(event('files',1));f.inbox.record(event('storage',2));
  const prefs={muted:['reservation'],quiet:{enabled:true,start:'22:00',end:'08:00'}};
  f.action(1,'prefs',{prefs});f.restart();
  assert.deepEqual(f.list(1).prefs,{...prefs,autoCleanup:{enabled:false,days:30}});
  assert.notDeepEqual(f.list(2).prefs,prefs);
  assert.throws(()=>f.action(1,'prefs',{prefs:{...prefs,muted:['webhook']}}),{code:'BAD_INPUT'});
  const id=f.list(1).items.find(v=>v.kind==='files').id;
  f.files.delete(1);
  assert.equal(f.action(1,'open',{id}).changed,true);
  assert.deepEqual(f.list(1).items.map(v=>v.kind),['storage']);
  f.admins.clear();
  assert.deepEqual(f.list(1).items,[]);
});

test("来源版本通知限定管理员，受分级开关影响，与平台故障相互独立",t=>{
  const f=setup(t);
  for(const [i,reason] of ["available","failed","updated"].entries()){
    f.inbox.record({kind:"hub",source:"qimao",name:"七猫",reason,version:"v"+i,sequence:i+1,change:"2.0.1",origin:"source-hub"});
  }
  f.inbox.record({kind:"hub",source:"huangtao",adult:true,reason:"reverted",version:"notify2",sequence:5,change:"2.0.0"});
  assert.equal(f.list(2,true).items.length,0);
  assert.equal(f.list(1).items.length,3);
  assert.equal(f.list(1,true).items.length,4);
  assert.ok(f.list(1).items.find(i=>i.subtitle.includes("2.0.1")&&i.category==="数据源更新"));
  assert.ok(f.list(1,true).items.some(i=>i.subtitle.includes("异常")&&i.level==="warning"));
});

test('源包样本不足为普通提示，已确认失败为重要提醒，仅管理员可读取固定原因',t=>{
  const f=setup(t);
  f.inbox.record(event('hub',1,{reason:'insufficient',probeReason:'permission',change:'2.0.1'}));
  f.inbox.record(event('hub',2,{reason:'failed',probeReason:'poster_format',change:'2.0.1',adult:true}));
  f.inbox.record(event('hub',3,{reason:'failed',seriesId:'1003',probeReason:'私人剧名和链接 https://private.invalid'}));
  f.restart();
  const hidden=f.list(1).items;
  assert.equal(hidden.length,2);
  assert.equal(hidden[1].level,'info');
  assert.match(hidden[1].subtitle,/样本不足.*保留.*访问.*重试.*2\.0\.1/);
  assert.doesNotMatch(hidden[1].subtitle,/失败|来源异常/);
  assert.equal(hidden[0].level,'warning');
  assert.doesNotMatch(JSON.stringify(f.db.prepare('SELECT payload FROM inbox_event').all()),/私人剧名|private\.invalid/);
  const all=f.list(1,true).items;
  assert.equal(all[1].level,'warning');
  assert.match(all[1].subtitle,/更新失败.*海报格式.*2\.0\.1/);
  for(const uid of [0,2])assert.deepEqual(f.list(uid,true).items,[]);
});
