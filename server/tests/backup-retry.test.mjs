import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {setup} from './backup-fixture.mjs';
import {createBackups} from '../backup.mjs';

const hour=3600000;
const open=(t,f,opts={})=>{
  const log=[];
  const api=createBackups({...f.ctx,log:msg=>log.push(JSON.parse(msg)),...opts});
  t.after(()=>api.stop());
  return {...api,log};
};

test('日备读屏障繁忙时，依次延后 30 秒、120 秒和 1 小时，复核通过只发布一次',async t=>{
  const f=setup(t);
  let tries=0;
  const api=open(t,f,{snapshot:fn=>{
    if(++tries<=3)throw Object.assign(Error('private-user/'+f.root),{code:'BUSY'});
    return fn();
  }});
  for(const [i,delay] of [30000,120000,hour].entries()){
    await api.tick();
    const state=await api.status();
    assert.equal(state.points.length,0);assert.equal(state.alert,true);
    assert.equal(state.nextTry,f.now()+delay);
    assert.deepEqual(state.lastFailure,{kind:'daily',stage:'snapshot',code:'BUSY',at:f.now()});
    assert.equal(f.db.prepare('SELECT nextTry FROM backup_policy').get().nextTry,state.nextTry);
    f.advance(delay-1);await api.tick();assert.equal(tries,i+1);f.advance(1);
  }
  await Promise.all([api.tick(),api.tick()]);
  const live=await api.status();
  assert.equal(live.points.length,1);assert.equal(live.alert,false);assert.equal(tries,4);
  assert.ok(!live.lastFailure&&!live.nextTry);
  assert.deepEqual(f.notices.map(n=>n.recovered),[false,true]);
  assert.equal(api.log.length,3);assert.doesNotMatch(JSON.stringify(api.log),/private-user|aikan-daily|合成剧/);
});

for(const field of ['dev','ino']){
  test('列举剧目录前后 '+field+' 改变时拒绝发布日备，保留旧点并重新核验',async t=>{
    const f=setup(t),api=open(t,f),dir=f.tasks[0].library.seriesDir;
    await api.run();
    const before=await api.status();
    f.advance(24*hour);
    const {readdir,lstat}=fs;
    let listed=false,changed=false;
    t.mock.method(fs,'readdir',async(file,...args)=>{
      const names=await readdir(file,...args);
      if(file===dir)listed=true;
      return names;
    });
    t.mock.method(fs,'lstat',async(file,...args)=>{
      const st=await lstat(file,...args);
      if(file!==dir||!listed||changed)return st;
      changed=true;
      return Object.assign(Object.create(Object.getPrototypeOf(st)),st,{[field]:st[field]+1n});
    });
    await assert.rejects(api.run(),{code:'PROTECTED'});
    const failed=await api.status();
    assert.ok(changed);
    assert.deepEqual(failed.lastFailure,{kind:'daily',stage:'source-list',code:'SOURCE_CHANGED',at:f.now()});
    assert.deepEqual(failed.points,before.points);
    assert.doesNotMatch(JSON.stringify(api.log),/合成剧|aikan-daily/);
    f.advance(30000);
    await api.tick();
    const recovered=await api.status();
    assert.equal(recovered.points.length,2);
    assert.ok(!recovered.lastFailure);
  });
}

test('列举期间真实替换同名目录，即使文件清单完全相同也不可放行',async t=>{
  const f=setup(t),api=open(t,f),dir=f.tasks[0].library.seriesDir;
  await api.run();
  const before=await api.status();
  f.advance(24*hour);
  const copy=path.join(f.root,'copy'),original=path.join(f.root,'original');
  await fs.cp(dir,copy,{recursive:true});
  const {readdir}=fs;
  let replaced=false;
  t.mock.method(fs,'readdir',async(file,...args)=>{
    const names=await readdir(file,...args);
    if(file===dir&&!replaced){
      replaced=true;
      await fs.rename(dir,original);
      await fs.rename(copy,dir);
      assert.deepEqual((await readdir(dir)).sort(),[...names].sort());
    }
    return names;
  });
  await assert.rejects(api.run(),{code:'PROTECTED'});
  const failed=await api.status();
  assert.ok(replaced);
  assert.deepEqual(failed.lastFailure,{kind:'daily',stage:'source-list',code:'SOURCE_CHANGED',at:f.now()});
  assert.deepEqual(failed.points,before.points);
});

test('备份时间窗内任务索引变动会中止，仅下一次重新读取后可发布',async t=>{
  const f=setup(t),api=open(t,f);
  const orig=fs.statfs;let changed=false;
  const inject=t.mock.method(fs,'statfs',async(...args)=>{
    if(!changed){changed=true;f.save(f.tasks,[f.tasks[0].id]);}
    return orig(...args);
  });
  await assert.rejects(api.run(),{code:'PROTECTED'});
  inject.mock.restore();
  const s=await api.status();
  assert.equal(s.lastFailure.stage,'index-verify');assert.equal(s.lastFailure.code,'SOURCE_CHANGED');
  assert.equal(s.nextTry,f.now()+30000);assert.equal(s.points.length,0);
  f.advance(30000);await api.tick();
  const check=await api.verify((await api.status()).points[0].id);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(check.dir,'payload/downloads/tasks.json'))).queue,[f.tasks[0].id]);
});

test('索引屏障后硬链接改变资料 ctime，保留原数据和旧点，重新复核后恢复',async t=>{
  const f=setup(t),src=f.tasks[1].archiveRecord.path;
  let edit=false;
  const api=open(t,f,{snapshot:async fn=>{
    const result=await fn();
    if(edit){
      const alias=path.join(f.root,'new-link');
      await fs.link(src,alias);await fs.unlink(alias);
    }
    return result;
  }});
  const first=await api.run();f.advance(86400001);edit=true;await api.tick();
  const failed=await api.status();
  assert.equal(failed.lastFailure.stage,'attachment-verify');assert.equal(failed.lastFailure.code,'SOURCE_CHANGED');
  assert.equal(failed.nextTry,f.now()+30000);assert.equal(failed.points.length,1);
  assert.equal((await api.verify(first.id)).digest,first.digest);
  assert.equal((await fs.stat(src)).nlink,1);
  edit=false;f.advance(30000);await api.tick();
  assert.equal((await api.status()).points.length,2);
});

test('失败检查点不触发后台重试，停用策略后旧任务无权补跑，未知错误不会泄露',async t=>{
  const f=setup(t);let tries=0;
  const api=open(t,f,{snapshot:()=>{
    tries++;
    throw Object.assign(Error('must-not-appear '+f.root),{code:tries===1?'EBUSY':'PRIVATE_123'});
  }});
  await assert.rejects(api.checkpoint());
  let s=await api.status();
  assert.equal(s.lastFailure.kind,'checkpoint');assert.equal(s.lastFailure.code,'EBUSY');assert.ok(!s.nextTry);
  await assert.rejects(api.run());
  s=await api.status();assert.equal(s.nextTry,f.now()+hour);
  assert.equal(s.lastFailure.code,'UNKNOWN');
  await api.configure({...s.policy,enabled:false});
  f.advance(hour);await api.tick();
  assert.deepEqual(await api.checkpoint(),{skipped:true});assert.equal(tries,2);
  await assert.rejects(api.run());f.advance(hour*2);await api.tick();
  const disabled=await api.status();
  assert.ok(!disabled.nextTry);assert.equal(tries,3);
  assert.doesNotMatch(JSON.stringify([s,disabled,api.log]),/must-not-appear|PRIVATE_123|aikan-daily/);
});

test('待核日备不反复发布也不淘汰旧点。移除凭据后发布正常恢复点',async t=>{
  const f=setup(t),api=open(t,f);
  const original=await api.run();
  const mark=f.join('downloads','.aikan-metadata-11111111-1111-1111-1111-111111111111.json');
  f.write(mark,'{}');f.advance(86400001);await api.tick();
  const pending=await api.status();
  assert.equal(pending.points.length,2);assert.ok(pending.points[0].pending&&pending.alert);
  f.advance(86400001);await api.tick();
  assert.deepEqual((await api.status()).points,pending.points);
  assert.equal((await api.verify(original.id)).digest,original.digest);
  await fs.unlink(mark);await api.run();
  assert.equal((await api.status()).points.length,3);
});

test('嵌套空目录清理时保留同名外部目录，写入权限问题不按瞬时变动短重试',async t=>{
  const f=setup(t),api=open(t,f);
  const first=await api.run();
  const src=f.tasks[0].dir,dst=f.join('shorts','外部','嵌套');
  await fs.mkdir(dst,{recursive:true});
  f.write(path.join(dst,'keep'),'abc');
  const before=fs.open;
  const stub=t.mock.method(fs,'open',function(p,...rest){
    if(String(p).includes('/.stage-point-')&&p.endsWith(path.basename(src)+'/aikanduanju-season-01.json'))
      throw Object.assign(Error(f.root),{code:'EACCES'});
    return before(p,...rest);
  });
  await assert.rejects(api.run());stub.mock.restore();
  const failed=await api.status();
  assert.equal(failed.lastFailure.stage,'attachment-write');assert.equal(failed.lastFailure.code,'EACCES');
  assert.equal(failed.nextTry,f.now()+hour);
  const [repo]=await fs.readdir(f.backupDir);
  assert.deepEqual(await fs.readdir(path.join(f.backupDir,repo)),[first.id]);
  assert.equal(await fs.readFile(path.join(dst,'keep'),'utf8'),'abc');
});

test('发布后轮换异常保留已有日备和额外检查点，不触发短重试或再次发布',async t=>{
  const f=setup(t),api=open(t,f);
  await api.configure({enabled:true,at:'03:10',keep:1,limitMiB:256});
  const daily=await api.run(),checkpoint=await api.checkpoint();
  const {dir}=await api.verify(daily.id);
  await fs.mkdir(path.join(dir,'payload','extra'));
  await fs.mkdir(path.join(dir,'payload','extra','extra'));
  f.advance(86400000);await api.tick();
  const status=await api.status();
  assert.equal(status.points.length,3);assert.equal(status.nextTry,f.now()+hour);
  assert.equal(status.lastFailure.stage,'retention-verify');
  assert.equal(status.alert,true);
  assert.equal((await api.verify(checkpoint.id)).digest,checkpoint.digest);
  assert.ok((await fs.stat(path.join(dir,'payload','extra','extra'))).isDirectory());
  await fs.rmdir(path.join(dir,'payload','extra','extra'));await fs.rmdir(path.join(dir,'payload','extra'));
  assert.equal((await api.verify(daily.id)).digest,daily.digest);
  f.advance(hour+1);await api.tick();
  assert.deepEqual((await api.status()).points,status.points);
});

test('重试时间在重启后仍生效，停用和关闭均阻止过期计时器',async t=>{
  const f=setup(t);let seen=0;
  const api=open(t,f,{snapshot:()=>{seen++;throw Object.assign(Error('busy'),{code:'EAGAIN'});}});
  await api.tick();await api.stop();
  f.advance(29000);
  const fresh=open(t,f,{snapshot:fn=>{seen++;return fn();}});
  await fresh.tick();assert.equal(seen,1);
  await fresh.configure({...(await fresh.status()).policy,enabled:false});
  f.advance(1001);await fresh.tick();assert.equal(seen,1);
  await fresh.configure({...(await fresh.status()).policy,enabled:true});
  await fresh.stop();await fresh.tick();assert.equal(seen,1);
});

test('轮询正在读取清单时取消策略，不能凭旧配置调度',async t=>{
  const f=setup(t);
  let wake,enter,calls=0;
  const ready=new Promise(resolve=>{enter=resolve;});
  const hold=new Promise(resolve=>{wake=resolve;});
  const api=open(t,f,{snapshot:fn=>{calls++;return fn();}});
  const original=fs.realpath;
  const stub=t.mock.method(fs,'realpath',async function(p,...rest){
    if(p===f.backupDir){enter();await hold;}
    return original.call(fs,p,...rest);
  });
  const tick=api.tick();
  await ready;stub.mock.restore();
  await api.configure({enabled:false,at:'03:10',keep:7,limitMiB:1024});
  wake();await tick;assert.equal(calls,0);
});

test('数据库忙映射 SQLite 错误码，空间不足和未配置备份目录不重复短重试',async t=>{
  const f=setup(t);let code=5;
  const api=open(t,f,{snapshot:()=>{throw Object.assign(Error('sensitive host'),{code:'ERR_SQLITE_ERROR',errcode:code});}});
  await api.tick();let state=await api.status();
  assert.equal(state.lastFailure.code,'SQLITE_BUSY');assert.equal(state.nextTry,f.now()+30000);
  code=13;f.advance(30000);await api.tick();state=await api.status();
  assert.equal(state.lastFailure.code,'ERR_SQLITE_ERROR');assert.equal(state.nextTry,f.now()+hour);
  const none=open(t,f,{backupDir:null});await none.tick();
  assert.equal(none.log.length,0);
  assert.deepEqual(await none.checkpoint(),{skipped:true});
});

test('运行中的定时器能在 30 秒到期补跑，无须等整分钟轮询',async t=>{
  const f=setup(t);let tries=0;
  t.mock.timers.enable({apis:['setTimeout']});
  const api=open(t,f,{snapshot:fn=>{
    if(++tries===1)throw Object.assign(Error('busy'),{code:'EBUSY'});
    return fn();
  }});
  const until=async check=>{
    for(let i=0;i<3000;i++){
      const s=await api.status();
      if(!s.busy&&check(s))return;
      await new Promise(resolve=>setImmediate(resolve));
    }
    assert.fail('未在预期窗口内切换备份状态');
  };
  api.start();api.start();
  await until(s=>s.nextTry);
  t.mock.timers.tick(29999);f.advance(29999);
  assert.equal(tries,1);
  f.advance(1);t.mock.timers.tick(1);
  await until(s=>s.points.length===1);
  assert.equal(tries,2);await api.stop();
});

test('日备轮询期间手工任务已发布，过期的空目录快照不能发布第二份',async t=>{
  const f=setup(t);let calls=0,wake,enter;
  const ready=new Promise(resolve=>{enter=resolve;});
  const hold=new Promise(resolve=>{wake=resolve;});
  const api=open(t,f,{snapshot:fn=>{calls++;return fn();}});
  const original=fs.lstat;
  const stub=t.mock.method(fs,'lstat',async function(p,...rest){
    if(path.basename(p).startsWith('aikan-v1-')){
      try{await original.call(fs,p,...rest);}catch(error){enter();await hold;throw error;}
    }
    return original.call(fs,p,...rest);
  });
  const tick=api.tick();
  await ready;stub.mock.restore();
  const done=await api.run();
  wake();await tick;
  assert.equal(calls,1);
  assert.deepEqual((await api.status()).points,[done]);
  assert.equal((await api.status()).alert,false);
});
