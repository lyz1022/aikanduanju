// 仅用私有临时数据、独立日备与回环端口，覆盖真实离线锁、确认、回滚和放行流程。
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {existsSync,mkdirSync,readFileSync,writeFileSync,unlinkSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {randomUUID} from 'node:crypto';
import path from 'node:path';
import {setup} from './backup-fixture.mjs';
import {createBackups} from '../backup.mjs';
import {offlineRestore} from '../restore-preview.mjs';
import {freezeName,acquireLibraryLock} from '../restore-lock.mjs';
import {startMaintenance} from '../maintenance-server.mjs';

const secret='synthetic-code-'+randomUUID();
const confirmed={confirm:true};
async function fixture(t,{prepare,leave}={}){
  const f=setup(t);
  const backups=createBackups(f.ctx);
  const {id:point}=await backups.run();
  await backups.stop();
  const {dataDir,backupDir,version}=f;
  const settings={dataDir,backupDir,version},webDir=path.join(f.root,'http');
  mkdirSync(webDir);
  for(const name of ['maintenance.html','maintenance.css','maintenance.js','app.js','index.html'])
    writeFileSync(path.join(webDir,name),name);
  const taskId=f.tasks[0].id,privateId=f.tasks[1].id,poster=f.tasks[0].metadata[0].path;
  const choices=[{id:taskId,label:'授权示例 · 第 1 季'}];
  const control={point,choices};
  await prepare?.({...f,settings,control,poster,taskId,privateId});
  f.close();
  let server,resolve,leaves=0;
  const ready=new Promise(r=>{resolve=r;});
  const done=startMaintenance({settings,webDir,host:'127.0.0.1',port:0,control,authenticate:value=>value===secret,
    leave:async()=>{leaves++;await leave?.(leaves);},
    onListen:s=>{server=s;resolve();}});
  await Promise.race([ready,done]);
  const base='http://127.0.0.1:'+server.address().port;
  t.after(async()=>{
    if(server.listening)server.close();
    await done.catch(()=>{});
  });
  async function post(action,body={},headers={}){
    const res=await fetch(base+'/api/maintenance/'+action,{method:'POST',headers:{
      Origin:base,'content-type':'application/json','X-Recovery-Code':secret,...headers},
      body:typeof body==='string'?body:JSON.stringify(body)});
    assert.equal(res.headers.get('cache-control'),'no-store');
    assert.equal(res.headers.get('access-control-allow-origin'),null);
    const text=await res.text();
    for(const forbidden of [f.root,'private-user','must-not-appear',secret,privateId])
      assert.ok(!text.includes(forbidden),'响应暴露了私有信息');
    return {status:res.status,body:JSON.parse(text)};
  }
  async function request(action,body={}){
    const r=await post(action,body);
    assert.equal(r.status,200,action+' '+r.body.error);
    return r.body;
  }
  return {...f,base,post,request,done,server,settings,control,taskId,privateId,poster,get leaves(){return leaves;}};
}
const apply=({revision,expires,taskId})=>({revision,expires,taskId,...confirmed});
const release=({id,verification})=>({id,verification,...confirmed});

test('维护会话只开放静态白名单和健康探针。回环同源、独立凭据、严格请求体和独占锁',async t=>{
  const a=await fixture(t);
  assert.throws(()=>acquireLibraryLock(a.dataDir),/正在使用/);
  await assert.rejects(offlineRestore(a.settings,tools=>tools.status()),/正在使用/);
  for(const [url,text] of [['/','maintenance.html'],['/maintenance','maintenance.html'],
    ['/maintenance.js','maintenance.js'],['/maintenance.css','maintenance.css']]){
    const res=await fetch(a.base+url);
    assert.equal(res.status,200);
    assert.equal(await res.text(),text);
    assert.equal(res.headers.get('cache-control'),'no-store');
    assert.match(res.headers.get('content-security-policy'),/frame-ancestors 'none'/);
  }
  assert.deepEqual(await (await fetch(a.base+'/health')).json(),{ok:true,maintenance:true});
  for(const url of ['/app.js','/index.html','/api/maintenance/status','/api/backups','/api/auth/login',
    '/maintenance?token=escape','/maintenance.js/..%2fapp.js','/data/hongguo.db']){
    assert.equal((await fetch(a.base+url)).status,404,url);
  }
  const remote='https://another.invalid';
  const preflight=await fetch(a.base+'/api/maintenance/status',{method:'OPTIONS',headers:{Origin:remote}});
  assert.equal(preflight.status,404);assert.equal(preflight.headers.get('access-control-allow-origin'),null);
  for(const code of ['', 'incorrect'])assert.equal((await a.post('status',{}, {'X-Recovery-Code':code})).status,401);
  for(const headers of [{Origin:''},{Origin:'null'},{Origin:remote},{Origin:a.base+'/'},{Origin:'ftp://'+a.base.slice(7)},
      {Origin:remote,'X-Forwarded-Host':'another.invalid','X-Forwarded-Proto':'https'},
      {'Sec-Fetch-Site':'cross-site'},{'Sec-Fetch-Site':'same-site'}]){
    assert.equal((await a.post('status',{},headers)).status,403);
  }
  const tls=await a.post('status',{}, {Origin:a.base.replace('http:','https:'),'Sec-Fetch-Site':'same-origin'});
  assert.equal(tls.status,200);assert.deepEqual(Object.keys(tls.body).sort(),['at','categories','choices','frozen','point']);
  assert.deepEqual(tls.body.choices,a.control.choices);
  assert.equal((await a.post('status',{}, {'content-type':'text/plain'})).status,415);
  assert.equal((await a.post('status','a'.repeat(2049))).status,413);
  for(const body of [null,[],1,'invalid',{code:secret},{path:'../private'}])
    assert.equal((await a.post('status',body)).status,400);
  for(const action of ['rehearse','preview?point=other','save','apply/','start'])
    assert.equal((await a.post(action)).status,404);
  assert.equal((await a.post('exit')).status,400);
  assert.deepEqual(await a.request('exit',confirmed),{restarting:true});
  await a.done;
  assert.equal(a.leaves,1);assert.equal(a.server.listening,false);
  acquireLibraryLock(a.dataDir)();
});

test('逐季只能用授权任务和最近一次预览，确认后仍冻结，独立复核后才放行',async t=>{
  const a=await fixture(t,{prepare:({poster})=>unlinkSync(poster)});
  for(const taskId of [a.privateId,'../private','',null,1])assert.equal((await a.post('preview',{taskId})).status,403);
  for(const extra of [{point:'point-'+randomUUID()},{path:'/tmp/other'},{id:a.control.point},{target:'tmp'}])
    assert.equal((await a.post('preview',extra)).status,400);
  const all=await a.request('preview');
  const plan=await a.request('preview',{taskId:a.taskId});
  assert.equal(plan.missing,1);assert.equal(plan.scope,'season');assert.equal(plan.blocked,false);
  assert.equal((await a.post('apply',apply(all))).status,409);
  assert.equal((await a.post('apply',{...apply(plan),confirm:false})).status,400);
  assert.equal((await a.post('apply',{...apply(plan),taskId:a.privateId})).status,403);
  assert.equal((await a.post('apply',{...apply(plan),expires:plan.expires+1})).status,409);
  assert.equal((await a.post('apply',{...apply(plan),revision:'0'.repeat(64)})).status,409);
  assert.equal(existsSync(a.poster),false);
  const result=await a.request('apply',apply(plan)),{id}=result;
  assert.equal(result.taskId,a.taskId);assert.equal(result.phase,'applied');assert.equal(result.frozen,true);
  assert.equal(readFileSync(a.poster,'utf8'),'poster1');
  assert.equal((await a.post('exit',confirmed)).status,403);
  assert.equal((await a.post('preview')).status,403);
  assert.equal((await a.post('release',{id,verification:'incorrect',...confirmed})).status,409);
  assert.equal((await a.post('review',{id:randomUUID()})).status,403);
  const checked=await a.request('review',{id});
  assert.equal(checked.videoCount,1);
  assert.equal((await a.post('release',{...release(checked),verification:'incorrect'})).status,409);
  assert.equal(a.leaves,0);
  assert.deepEqual(await a.request('release',release(checked)),{restarting:true});
  await a.done;
  assert.equal(a.leaves,1);assert.equal(existsSync(a.join(freezeName)),false);
  assert.ok(existsSync(a.join('downloads','restore-receipts',id+'.json')));
});

test('整库退回保留原进度、原视频，旧复核不能放行已退回的事务',async t=>{
  const a=await fixture(t,{prepare:({db})=>db.exec('UPDATE history SET updated_at=998')});
  const read=()=>{
    const db=new DatabaseSync(a.join('hongguo.db'),{readOnly:true});
    try{return db.prepare('SELECT updated_at FROM history').get().updated_at;}finally{db.close();}
  };
  const video=path.join(a.tasks[0].dir,'1.mp4'),before=readFileSync(video);
  const result=await a.request('apply',apply(await a.request('preview')));
  assert.equal(result.scope,'library');assert.equal(read(),1);
  const {id}=result,verified=await a.request('review',{id});
  assert.equal(verified.videoCount,2);
  assert.equal((await a.post('rollback',{id})).status,400);
  assert.equal((await a.post('rollback',{id:randomUUID(),...confirmed})).status,403);
  const back=await a.request('rollback',{id,...confirmed});
  assert.equal(back.phase,'reverted');assert.equal(read(),998);
  assert.equal((await a.post('release',release(verified))).status,409);
  assert.equal((await a.post('exit',confirmed)).status,403);
  const reviewed=await a.request('review',{id});
  await a.request('release',release(reviewed));
  await a.done;
  assert.deepEqual(readFileSync(video),before);
});

test('预览后出现人工文件，确认令牌立即失效，不替换文件或创建冻结回执',async t=>{
  const a=await fixture(t,{prepare:({poster})=>unlinkSync(poster)});
  const plan=await a.request('preview',{taskId:a.taskId});
  writeFileSync(a.poster,'manual-cover');
  assert.equal((await a.post('apply',apply(plan))).status,403);
  assert.equal((await a.post('apply',apply(plan))).status,409);
  assert.equal(readFileSync(a.poster,'utf8'),'manual-cover');
  const blocked=await a.request('preview',{taskId:a.taskId});
  assert.equal(blocked.blocked,true);
  assert.equal((await a.post('apply',apply(blocked))).status,409);
  assert.equal((await a.request('status')).frozen,false);
  await a.request('exit',confirmed);await a.done;
});

test('核验后资料发生变化，禁止放行、回滚和退出。异常关闭仍保留现场和冻结锁',async t=>{
  const a=await fixture(t,{prepare:({poster})=>unlinkSync(poster)});
  const {id}=await a.request('apply',apply(await a.request('preview',{taskId:a.taskId})));
  const review=await a.request('review',{id});
  writeFileSync(a.poster,'changed');
  assert.equal((await a.post('release',release(review))).status,403);
  assert.equal((await a.post('rollback',{id,...confirmed})).status,403);
  assert.equal((await a.post('exit',confirmed)).status,403);
  a.server.close();
  await assert.rejects(a.done,/维护服务意外停止/);
  assert.equal(a.leaves,0);
  assert.equal(readFileSync(a.poster,'utf8'),'changed');
  assert.equal(existsSync(a.join(freezeName)),true);
  assert.throws(()=>acquireLibraryLock(a.dataDir),/恢复尚未复核/);
});

for(const scope of ['其他恢复点','未授权的分季']){
  test('启动时已冻结且回执属于'+scope+'，不能暴露或操作该事务',async t=>{
    let tx;
    const a=await fixture(t,{prepare:async({tasks,close,control,settings,taskId,privateId})=>{
      const other=scope==='其他恢复点';
      unlinkSync(tasks[other?0:1].metadata[0].path);
      close();
      tx=await offlineRestore(settings,async tools=>tools.confirm(
        await tools.preview(control.point,{taskId:other?taskId:privateId})));
      if(other)control.point='point-'+randomUUID();
    }});
    const id=tx.id;
    for(const [action,body] of [['status',{}],['review',{id}],['release',release(tx)],
      ['rollback',{id,...confirmed}],['exit',confirmed]]){
      const r=await a.post(action,body);
      assert.equal(r.status,403);
      assert.ok(!JSON.stringify(r.body).includes(id));
    }
    assert.equal(a.leaves,0);
    a.server.close();await assert.rejects(a.done);
    assert.equal(existsSync(a.join(freezeName)),true);
  });
}

test('独占执行不阻塞探针。放行完成而交接失败时只重试退出，不重复执行恢复',async t=>{
  let start,proceed;
  const waiting=new Promise(r=>{start=r;});
  const hold=new Promise(r=>{proceed=r;});
  const a=await fixture(t,{prepare:({poster})=>unlinkSync(poster),leave:async n=>{
    if(n!==1)return;
    start();await hold;throw Error('private-user');
  }});
  const {id}=await a.request('apply',apply(await a.request('preview',{taskId:a.taskId})));
  const releasing=a.post('release',release(await a.request('review',{id})));
  await Promise.race([waiting,releasing.then(()=>assert.fail('没有执行交接'))]);
  try{
    assert.throws(()=>acquireLibraryLock(a.dataDir),/正在使用/);
    assert.equal((await a.post('exit',confirmed)).status,409);
    assert.equal((await a.post('preview')).status,409);
    assert.equal((await fetch(a.base+'/health')).status,200);
  }finally{proceed();}
  assert.equal((await releasing).status,500);
  assert.equal((await a.request('status')).frozen,false);
  assert.equal((await a.post('preview')).status,409);
  assert.equal((await a.post('rollback',{id,...confirmed})).status,409);
  await a.request('exit',confirmed);await a.done;
  assert.equal(a.leaves,2);
  assert.equal(readFileSync(a.poster,'utf8'),'poster1');
});

test('恢复模式 · 分类选择只能确认上次预览的同一组子项，不能降为整库',async t=>{
  const a=await fixture(t,{prepare:({db,poster})=>{
    db.exec('UPDATE history SET pos=91');
    unlinkSync(poster);
  }});
  const {categories}=await a.request('status');
  assert.deepEqual(categories.map(c=>c.label),['用户数据','配置数据','媒体数据','播放数据']);
  const ids=categories.flatMap(c=>c.items.map(i=>i.id));
  assert.equal(ids.length,new Set(ids).size);
  for(const body of [{scope:'custom'},{items:['favorites']},{scope:'library'},{scope:'custom',items:['users']},
    {scope:'custom',items:['history','history']},{scope:'custom',items:['history'],taskId:a.taskId}])
    assert.equal((await a.post('preview',body)).status,400);
  const scope={scope:'custom',items:['posters','history']};
  const p=await a.request('preview',scope);
  assert.equal(p.scope,'custom');
  assert.equal(p.missing,1);assert.equal(p.changed,1);
  assert.deepEqual(p.counts,[{id:'history',count:1,current:1},{id:'posters',count:2,current:1}]);
  for(const extra of [{},{scope:'custom',items:['posters']},{scope:'custom',items:['history','posters','favorites']}]){
    assert.equal((await a.post('apply',{...apply(p),...extra})).status,409);
  }
  const tx=await a.request('apply',{...apply(p),...scope});
  assert.deepEqual(tx.items,['history','posters']);
  assert.equal(tx.scope,'custom');
  const review=await a.request('review',{id:tx.id});
  assert((await a.request('release',release(review))).restarting);
  await a.done;
});

test('交接后备份不再符合已选摘要，拒绝预览且仍允许不写入退出',async t=>{
  const a=await fixture(t,{prepare:({control})=>{control.pointDigest='a'.repeat(64);}});
  assert.equal((await a.post('preview')).status,403);
  assert.deepEqual(await a.request('exit',confirmed),{restarting:true});
  await a.done;
});

test('维护长任务使用短连接，进度需原凭据，不重放写操作，改选后旧结果失效',async t=>{
  const a=await fixture(t,{prepare:({poster})=>unlinkSync(poster)});
  const prefer={prefer:'respond-async'};
  async function read(job){
    for(let i=0;i<300;i++){
      const result=await a.post('progress',{job});
      if(result.status!==202)return result;
      assert.equal(result.body.job,job);
      await new Promise(r=>setTimeout(r,10));
    }
    assert.fail('后台任务未结束');
  }
  const q=await a.post('preview',{taskId:a.taskId},prefer);
  assert.equal(q.status,202);
  const {job}=q.body;
  assert.equal((await a.post('progress',{job},{'x-recovery-code':'bad'})).status,401);
  assert.equal((await a.post('progress',{job:randomUUID()})).status,409);
  const {body:p}=await read(job);
  assert.equal(p.missing,1);
  const queued=await a.post('apply',apply(p),prefer);
  assert.equal(queued.status,202);
  assert.equal((await a.post('progress',{job})).status,409);
  const {body:tx}=await read(queued.body.job);
  assert.equal(tx.phase,'applied');
  assert.equal((await read(queued.body.job)).body.id,tx.id);
  const checked=await a.request('review',{id:tx.id});
  assert((await a.request('release',release(checked))).restarting);
  await a.done;
});
