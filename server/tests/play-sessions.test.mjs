import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {openDb} from '../db.mjs';
import {UserStore} from '../users.mjs';
import {createServer} from '../http.mjs';
import {createPlaySessions} from '../play-sessions.mjs';
import {createOffline} from '../offline.mjs';
import {backup,DatabaseSync} from 'node:sqlite';
import {deviceAlias,deviceName} from '../device-names.mjs';
import {databaseReport} from '../backup-files.mjs';
import {subscriptionSchema} from '../subscriptions.mjs';

function fixture(t) {
  let time=Date.now();
  const dir=mkdtempSync(path.join(tmpdir(),'ak-session-')),db=openDb(dir),users=new UserStore(db);
  db.exec("INSERT INTO users VALUES(1,'first','','',0),(2,'second','','',0)");
  const phone=users.auth(users.issueToken(1)),tablet=users.auth(users.issueToken(1)),other=users.auth(users.issueToken(2));
  const sessions=createPlaySessions(db,()=>time);
  const fields={source:'demo',id:'1',episodeId:'ep1',title:'片名不应出现在设备列表'};
  const open=(u,device='phone')=>sessions.open(u,{...fields,device});
  const write=(u,session,seq,pos,body={})=>sessions.history(u,{...fields,watchedMs:11000,dur:160,pos,
    ...(session&&{play:{...session,seq,active:true}}),...body},item=>users.putHistory(u.id,item));
  t.after(()=>{db.close();rmSync(dir,{recursive:true,force:true});});
  return {dir,db,users,sessions,phone,tablet,other,open,write,advance:ms=>time+=ms};
}
test('B05/B10 同剧两台设备 80 → 120，延迟报告和重放无效，主动回看 30 秒可生效',t=>{
  const {users,sessions,phone,tablet,other,open,write,advance}=fixture(t);
  const a=open(phone);
  assert.equal(write(phone,a,1,30,{watchedMs:10000}).ignored,true);
  assert.equal(users.listHistory(1).length,0);
  write(phone,a,2,80);
  assert.equal(users.listHistory(1)[0].pos,80);
  advance(1);
  const b=open(tablet,'tablet');
  write(tablet,b,1,120);
  assert.equal(write(phone,a,3,85,{at:Date.now()+10000}).ignored,true);
  assert.equal(write(tablet,b,1,125).ignored,true);
  assert.equal(write(phone,null,0,150).ignored,true);
  assert.equal(write(other,b,4,55).ignored,true);
  assert.equal(write(tablet,b,4,55,{episodeId:'ep2'}).ignored,true);
  assert.equal(users.listHistory(1)[0].pos,120);
  assert.equal(users.listHistory(2).length,0);
  sessions.status(phone,{...a,seq:7,active:false});
  assert.equal(sessions.list(phone).items.find(d=>d.current).active,false);
  const c=open(phone);
  write(phone,c,1,30);
  assert.equal(users.listHistory(1)[0].pos,30);
  const devices=sessions.list(phone).items;
  assert.equal(devices.length,2);assert.equal(devices.filter(d=>d.active).length,2);
  assert.ok(!JSON.stringify(devices).includes('片名')&&!JSON.stringify(devices).includes(phone.token));
  assert.deepEqual(sessions.list(other).items,[]);
  assert.throws(()=>sessions.revoke(other,devices[0].id));
  sessions.revoke(phone,devices.find(d=>!d.current).id);
  assert.equal(users.auth(tablet.token),null);
  assert.equal(write(tablet,b,5,90).ignored,true);
  write(phone,c,2,35);assert.equal(users.listHistory(1)[0].pos,35);
  sessions.status(phone,{...c,seq:5,active:false});
  sessions.status(phone,{...c,seq:4,active:true});
  assert.equal(sessions.list(phone).items[0].active,false);
  advance(60001);assert.equal(sessions.list(phone).items[0].active,false);
});

test('B10 真实 HTTP 按会话和上报序号守住本地进度，访客无设备记录，删除历史后旧包不能复活',async t=>{
  const {dir,db,users,phone,tablet,sessions}=fixture(t);
  const downloads={setOfflinePolicy(){},shelfTasks:()=>[],ready:Promise.resolve(),rootDir:dir};
  const offline=createOffline({db,downloads,canManage:true,dataDir:dir});
  const server=createServer({users,downloads,offline,playSessions:sessions,webDir:dir,token:'local',siteAccess:{enabled:false}});
  await new Promise(ok=>server.listen(0,'127.0.0.1',ok));
  t.after(()=>new Promise(ok=>{offline.stop();server.close(ok);}));
  const req=async(u,route,body,method=body?'POST':'GET')=>{
    const res=await fetch('http://127.0.0.1:'+server.address().port+'/api/'+route,{method,
      headers:{'content-type':'application/json',...(u?{'x-auth-token':u.token}:{})},body:body&&JSON.stringify(body)});
    return {status:res.status,body:await res.json()};
  };
  const a='me/play-sessions',b={source:'demo',id:'1',episodeId:'ep',device:'phone'};
  assert.equal((await req(null,a,b)).status,401);
  assert.deepEqual((await req(phone,a)).body.items,[]);
  const s=(await req(phone,a,b)).body;
  const report=(u,s,seq,pos)=>req(u,'offline/progress',{source:'demo',seriesId:'1',id:'ep',pos,dur:200,watchedMs:11001,play:{...s,seq,active:true}});
  assert.equal((await report(phone,s,1,80)).status,200);
  const second=(await req(tablet,a,b)).body;
  await report(tablet,second,1,120);
  assert.equal((await report(phone,s,2,85)).body.ignored,true);
  assert.equal((await report(tablet,second,1,85)).body.ignored,true);
  assert.equal(db.prepare('SELECT pos FROM offline_seen WHERE user_id=1').get().pos,120);
  const history=seq=>req(tablet,'me/history',{...b,pos:120,dur:200,watchedMs:11000,play:{...second,seq,active:true}},'PUT');
  assert.equal((await history(1)).body.ok,true);
  assert.equal(users.listHistory(1)[0].pos,120);
  assert.equal((await req(tablet,'me/history/demo/1',null,'DELETE')).status,200);
  assert.equal((await history(2)).body.ignored,true);
  assert.equal(users.listHistory(1).length,0);
});

const androidUA='Mozilla/5.0 (Linux; Android 14; PRIVATE_MODEL) AppleWebKit/537.36 Chrome/124.0.0.0 Mobile Safari/537.36';
const macUA='Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1 Version/18.0 Safari/605.1';
const player={source:'demo',id:'1',episodeId:'ep',device:'phone',name:'假名称',userAgent:'fake'};

test('只从请求头生成终端名称，不回显型号、完整 UA、平台令牌或业务字段',()=>{
  assert.equal(deviceName('desktop',macUA),'macOS · Safari');
  assert.equal(deviceName('tablet',macUA.replace('Safari/', 'Mobile/15E148 Safari/')),'iPadOS · Safari');
  assert.equal(deviceName('phone',androidUA),'Android · Chrome');
  assert.equal(deviceName('phone',androidUA+' MicroMessenger/8.01'),'Android · 微信');
  assert.equal(deviceName('desktop','Mozilla/5.0 (Windows NT 10.0) Chrome/124.0 Edg/124.0'),'Windows · Edge');
  assert.equal(deviceName('phone','Mozilla/5.0 (iPhone) CriOS/124.1 Mobile/123 Safari/604'),'iOS · Chrome');
  assert.equal(deviceName('phone','Mozilla/5.0 (iPhone) FxiOS/124.1 Mobile/123 Safari/604'),'iOS · Firefox');
  assert.equal(deviceName('tv','okhttp/4.5'),'电视');
  for(const invalid of [undefined,null,{},'UNKNOWN_MODEL','\r\nAndroid','x'.repeat(2200)+androidUA])
    assert.equal(deviceName('desktop',invalid),'电脑');
});

test('中文备注按字符计数，空白恢复自动名称，控制字符、格式符及非法数据拒绝',()=>{
  assert.equal(deviceAlias('　客厅 · 平板  '),'客厅 · 平板');
  assert.equal(deviceAlias('    '),'');
  assert.equal(deviceAlias('e\u0301'),'é');
  assert.equal(deviceAlias('影'.repeat(23)+'🎞'),'影'.repeat(23)+'🎞');
  for(const bad of [null,[],{},false,'影'.repeat(25),'🎞'.repeat(25),'名称\n换行','abc\0尾缀','隐\u200b藏','abc\u202e','\ud800'])
    assert.throws(()=>deviceAlias(bad),{code:'BAD_INPUT'});
});

test('查看设备只过滤已失效的登录，新设备实际开播才回收本人失效的设备与备注',t=>{
  const {sessions,db,users,phone,tablet,other,open}=fixture(t);
  open(phone);open(other);
  const id=sessions.list(phone).items[0].id;
  sessions.rename(phone,id,'我的手机');
  users.logout(phone.token);
  const writes=()=>db.prepare('SELECT total_changes() AS n').get().n;
  const before=writes();
  assert.deepEqual(sessions.list(tablet).items,[]);
  assert.equal(writes(),before);
  assert.equal(db.prepare('SELECT alias FROM play_device_names WHERE device_id=?').get(id).alias,'我的手机');
  open(tablet,'tablet');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM play_device_names WHERE device_id=?').get(id).n,0);
  assert.equal(sessions.list(other).items.length,1);
  assert.equal(sessions.list(tablet).items[0].device,'tablet');
});
test('名称附表兼容旧库和旧程序，改备注不接管播放、不改心跳，日备可读回，退出自动回收',async t=>{
  const {sessions,db,phone,tablet,other,dir,open}=fixture(t);
  open(phone);
  const old=sessions.list(phone).items[0];
  db.exec('DROP TABLE play_device_names');
  // 原 9 列隐式写入既有应用和升级后仍可使用。
  const columns=db.prepare('PRAGMA table_info(play_devices)').all();
  assert.equal(columns.length,9);
  const app=createPlaySessions(db);
  assert.deepEqual(db.prepare('PRAGMA table_info(play_devices)').all(),columns);
  assert.deepEqual(app.list(phone).items,[old]);
  const snapshot=()=>['play_devices','play_sessions','auth_tokens'].map(table=>db.prepare('SELECT * FROM '+table).all());
  const previous=snapshot();
  assert.equal(app.rename(phone,old.id,'我的手机').name,'我的手机');
  assert.deepEqual(snapshot(),previous);
  assert.throws(()=>app.rename(other,old.id,'串号'),{code:'BAD_INPUT'});
  assert.throws(()=>app.rename(phone,old.id,'错误\r文本'),{code:'BAD_INPUT'});
  assert.throws(()=>app.rename({id:phone.id,token:other.token},old.id,'串号'),{code:'UNAUTHORIZED'});
  app.open(phone,player,androidUA);
  assert.equal(app.list(tablet).items[0].name,'我的手机');
  assert.equal(app.rename(tablet,old.id,'').name,'Android · Chrome');
  assert.equal(app.rename(phone,old.id,'手机 A').name,'手机 A');
  const stored=JSON.stringify(db.prepare('SELECT * FROM play_device_names').all());
  assert.ok(!stored.includes(phone.token));
  assert.doesNotMatch(stored,/PRIVATE_MODEL|Mozilla|Chrome\/|fake|假名称/);
  db.exec(subscriptionSchema);
  const file=path.join(dir,'snapshot.sqlite');
  await backup(db,file);
  const copy=new DatabaseSync(file);
  try{
    assert.deepEqual(databaseReport(copy),databaseReport(db));
    assert.equal(createPlaySessions(copy).list(phone).items[0].name,'手机 A');
  }finally{copy.close();}
  app.revoke(tablet,old.id);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM play_device_names').get().n,0);
  assert.throws(()=>app.rename(tablet,old.id,'过期'),{code:'BAD_INPUT'});
});

test('HTTP 备注只允许同账号有效设备，空白恢复默认名，不响应伪造客户端命名',async t=>{
  const {dir,users,phone,other,sessions}=fixture(t);
  const app=createServer({users,playSessions:sessions,webDir:dir,token:'local',siteAccess:{enabled:false}});
  await new Promise(ok=>app.listen(0,'127.0.0.1',ok));
  t.after(()=>new Promise(ok=>app.close(ok)));
  const base='http://127.0.0.1:'+app.address().port+'/api/me/play-sessions';
  const request=(url,user,data)=>fetch(base+url,{method:data?'POST':'GET',
    headers:{'content-type':'application/json','user-agent':androidUA,...(user?{'x-auth-token':user.token}:{})},
    body:data?JSON.stringify(data):undefined});
  assert.equal((await request('',phone,player)).status,200);
  const devices=async()=>(await (await request('?adult=0',phone)).json()).items;
  const [item]=await devices();
  assert.deepEqual(Object.keys(item).sort(),['active','at','current','device','id','name']);
  assert.equal(item.name,'Android · Chrome');
  const rename=(user,name)=>request('/rename',user,{id:item.id,name});
  assert.equal((await rename(null,'伪造')).status,401);
  assert.equal((await rename(other,'伪造')).status,400);
  assert.equal((await rename(phone,'x'.repeat(25))).status,400);
  assert.equal((await devices())[0].name,item.name);
  assert.equal((await (await rename(phone,'平板')).json()).name,'平板');
  assert.equal((await devices())[0].name,'平板');
  assert.equal((await (await rename(phone,'  ')).json()).name,item.name);
});
