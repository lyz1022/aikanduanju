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
