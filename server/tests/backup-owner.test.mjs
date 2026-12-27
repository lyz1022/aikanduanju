import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {readFileSync} from 'node:fs';
import {setTimeout as wait} from 'node:timers/promises';
import {createServer} from '../http.mjs';
import {createFamily} from '../permissions.mjs';
import {UserStore} from '../users.mjs';
import {createBackups} from '../backup.mjs';
import {createRestore,offlineRestore} from '../restore-preview.mjs';
import {createDownloads} from '../downloads.mjs';
import {acquireLibraryLock} from '../restore-lock.mjs';
import {setup} from './backup-fixture.mjs';

test('C04/C05 真实 HTTP 只有已核验所有者和家庭管理员能看恢复点，预览不会下发确认或现场路径',async t=>{
  const f=setup(t),db=f.db;
  const users=new UserStore(db),owner=users.auth(users.issueToken(7));
  db.exec("INSERT INTO users VALUES (8,'private-guest','','',1)");
  const second=users.auth(users.issueToken(8)),downloads={shelfTasks:()=>f.tasks},sources={get:()=>({})};
  const family=createFamily({db,users,downloads,sources});
  f.tasks[1].libraryData={adult:true};
  f.save();
  let blocked=false;
  const backups=createBackups({...f.ctx,snapshot:fn=>{
    if(blocked)throw Object.assign(Error('sensitive '+f.root),{code:'EBUSY'});
    return fn();
  }}),restore=createRestore({...f.ctx,api:backups,sources});
  const point=await backups.run();
  const server=createServer({webDir:process.cwd(),token:'fixture',siteAccess:{enabled:false},users,downloads,sources,family,backups,restore});
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  t.after(async()=>{await backups.stop();server.closeAllConnections();server.close();});
  const url='http://127.0.0.1:'+server.address().port+'/api/backups';
  const send=(auth={},op='',body=null)=>fetch(url+op,{headers:{'content-type':'application/json',...auth},
    method:body?'POST':'GET',body:body?JSON.stringify(body):undefined});
  const opt={'x-owner-token':'fixture'},admin={'x-auth-token':owner.token},member={'x-auth-token':second.token};
  assert.equal((await send()).status,403);
  assert.equal((await send(admin)).status,403);
  assert.equal((await send(opt)).status,200);
  assert.equal((await send(opt,'/apply',{})).status,404);
  const view=await send(opt,'/preview',{id:point.id});
  assert.match(view.headers.get('cache-control'),/no-store/);
  const data=await view.json();
  assert.deepEqual(data.choices.map(item=>item.id),[f.tasks[0].id]);
  assert.doesNotMatch(JSON.stringify(data),/private-user|must-not-appear|pass-hash|private-guest|revision|expires|\/Users|\/tmp|\/shorts|合成剧2/);
  assert.equal((await send(opt,'/preview',{id:point.id,taskId:f.tasks[1].id})).status,403);
  family.change(owner,{action:'enable'},true);
  assert.equal((await send(admin)).status,200);
  assert.equal((await send(member)).status,403);
  assert.equal((await send(opt)).status,403);
  assert.equal((await send({...opt,...member},'/run',{})).status,403);
  blocked=true;
  await assert.rejects(backups.run(),{code:'PROTECTED'});
  const diagnostic=await (await send(admin)).json();
  assert.deepEqual(diagnostic.lastFailure,{kind:'daily',stage:'snapshot',code:'EBUSY',at:f.now()});
  assert.equal(diagnostic.nextTry,f.now()+30000);
  assert.doesNotMatch(JSON.stringify(diagnostic),/sensitive|\/Users|\/tmp|aikan-daily|private-user/);
  const denied=await send(member);
  assert.equal(denied.status,403);
  assert.doesNotMatch(await denied.text(),/lastFailure|EBUSY|sensitive|nextTry/);
  const settings={at:'06:30',limitMiB:1024,keep:3,enabled:true};
  assert.equal((await send(admin,'/settings',settings)).status,200);
  assert.deepEqual((await backups.status()).policy,settings);
  family.change(owner,{action:'role',uid:8,role:'admin',grants:[]},true);
  assert.equal((await send(member)).status,200);
  family.change(owner,{action:'role',uid:8,role:'member',grants:[]},true);
  assert.equal((await send(member,'/settings',{...settings,enabled:false})).status,403);
  assert.deepEqual((await backups.status()).policy,settings);
});

test('C04.2 实际入队和观看提交发生在读屏障内时，恢复点只见上一个完整提交，放行后原队列正常',async t=>{
  const f=setup(t);
  const engine=createDownloads({dataDir:f.dataDir,catalog:{async detail(source,id){
    return {source,id,title:id,builtin:true,episodes:[{id,name:'第1集'}]};
  }},provider:{},log(){},deferQueueStart:true});
  await engine.ready;
  let during,captured=false;
  const api=createBackups({...f.ctx,snapshot:fn=>engine.backupWindow(async()=>{
    const result=await fn();
    during=engine.create({source:'hongguo',id:'9999'}).then(task=>{captured=true;return task;});
    f.db.prepare('UPDATE history SET updated_at=3').run();
    await wait(25);
    assert.equal(captured,false);
    return result;
  })});
  try{
  const point=await api.run();
  const task=await during;
  assert.equal(captured,true);
  assert.equal(engine.get(task.id).status,'queued');
  assert.ok(f.load().queue.includes(task.id));
  const previous=await api.verify(point.id);
  const original=JSON.parse(readFileSync(path.join(previous.dir,'payload/downloads/tasks.json')));
  assert.ok(!original.queue.includes(task.id));
  assert.equal(original.tasks.length,2);
  }finally{await api.stop();await engine.shutdown();}
});

test('C05.3 冷停后整库切换及撤回，放行前不会派发，放行后同一已确认队列只派发一次',async t=>{
  const f=setup(t);
  const calls=[];
  const open=async()=>{
    const engine=createDownloads({dataDir:f.dataDir,catalog:{async detail(source,id){
      return {source,id,title:id,builtin:true,episodes:[{id,name:'第1集'}]};
    }},provider:{stream(id){calls.push(id);return new Promise(()=>{});}},log(){},deferQueueStart:true});
    await engine.ready;return engine;
  };
  const original=await open();
  const task=await original.create({source:'hongguo',id:'9999'});
  await original.shutdown();
  const api=createBackups(f.ctx);
  const point=await api.run();
  f.write(f.join('config.json'),'{"value":2}');
  await api.stop();f.close();
  const run=fn=>offlineRestore(f.ctx,fn);
  const plan=await run(tools=>tools.preview(point.id));
  assert.equal(plan.blocked,false);
  const result=await run(tools=>tools.confirm(plan));
  assert.throws(()=>acquireLibraryLock(f.dataDir));
  const reverted=await run(tools=>tools.rollback(result.id));
  assert.deepEqual(calls,[]);
  await run(tools=>tools.release(reverted));
  const unlock=acquireLibraryLock(f.dataDir);
  const m=await open();
  try{
    assert.deepEqual(calls,[]);
    m.startQueue();m.startQueue();
    for(let i=0;i<100&&!calls.length;i++)await wait(10);
    assert.deepEqual(calls,['9999']);
    await m.cancel(task.id);
  }finally{await m.shutdown();unlock();}
});
