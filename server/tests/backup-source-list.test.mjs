import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {createBackups} from '../backup.mjs';
import {setup} from './backup-fixture.mjs';

// 只在目录列举后的第一次属性查询注入差异。真实文件替换在单独的用例中验证。
async function prepare(t,{limit=1,field='ino',control=false,held=true,onConflict}={}){
  const f=setup(t),log=[],target=control?f.join('downloads'):f.tasks[0].library.seriesDir;
  const state={held,windows:0,changes:0};
  const api=createBackups({...f.ctx,log:text=>log.push(JSON.parse(text)),
    releaseHeld:()=>state.held,snapshot:fn=>{state.windows++;return fn();}});
  t.after(()=>api.stop());
  await api.run();
  const before=await api.status();
  const repo=path.join(f.backupDir,(await fs.readdir(f.backupDir))[0]);
  f.advance(86400000);
  state.windows=0;
  const {readdir,lstat}=fs;
  let pending=false;
  t.mock.method(fs,'readdir',async(file,...args)=>{
    const names=await readdir(file,...args);
    if(file===target&&state.changes<limit)pending=true;
    return names;
  });
  t.mock.method(fs,'lstat',async(file,...args)=>{
    const st=await lstat(file,...args);
    if(file!==target||!pending)return st;
    pending=false;
    state.changes++;
    await onConflict?.({f,state,repo,target});
    return Object.assign(Object.create(Object.getPrototypeOf(st)),st,{[field]:st[field]+1n});
  });
  return {f,state,api,repo,target,before,events:()=>log.filter(row=>row.event==='backup_directory_changed')};
}

for(const field of ['ino','dev'])for(const control of [false,true]){
  test('发布核验期重新采集 '+(control?'控制':'媒体')+'目录的 '+field+' 瞬时冲突，两个失败快照只发布一个新点',async t=>{
    const {f,state,api,repo,before,events}=await prepare(t,{field,control,limit:2});
    const job=api.run();
    assert.equal(api.busy(),true);
    assert.throws(()=>api.run(),{code:'BUSY'});
    await job;
    const done=await api.status();
    assert.equal(state.windows,3);
    assert.equal(done.points.length,2);
    assert.deepEqual(done.points[1],before.points[0]);
    assert.equal(done.alert,false);
    assert.equal(done.lastFailure,undefined);
    assert.equal(done.points[0].pending,false);
    assert.equal((await api.verify(done.points[0].id)).digest,done.points[0].digest);
    assert.deepEqual((await fs.readdir(repo)).sort(),done.points.map(p=>p.id).sort());
    assert.deepEqual(events(),[1,2].map(run=>({event:'backup_directory_changed',kind:'daily',stage:'source-list',
      area:control?'control':'media',ordinal:1,fields:[field],run,restart:true})));
    assert.doesNotMatch(JSON.stringify(events()),/合成剧|aikan-daily|private-user|123456|shorts|downloads/);
    assert.equal(f.notices.length,0);
  });
}

test('三次不稳定后拒绝发布，失败时保留旧点',async t=>{
  const {state,api,repo,before,events}=await prepare(t,{limit:10});
  await assert.rejects(api.run(),{code:'PROTECTED'});
  assert.equal(state.windows,3);
  assert.deepEqual(events().map(r=>r.restart),[true,true,false]);
  const failed=await api.status();
  assert.equal(failed.lastFailure.code,'SOURCE_CHANGED');
  assert.equal(failed.lastFailure.stage,'source-list');
  assert.deepEqual(failed.points,before.points);
  assert.deepEqual(await fs.readdir(repo),[before.points[0].id]);
});

for(const [label,onConflict] of [
  ['数据库变化',({f})=>f.db.exec("UPDATE users SET username='changed' WHERE id=7")],
  ['任务索引变化',({f})=>f.save(f.tasks,[f.tasks[0].id])],
  ['维护结束',({state})=>{state.held=false;}],
  ['仓库新增未知暂存目录',({repo})=>fs.mkdir(path.join(repo,'.stage-unexpected'))]
]){
  test('重采前发现'+label+'，停止发布',async t=>{
    const {api,state,before}=await prepare(t,{onConflict});
    await assert.rejects(api.run(),{code:'PROTECTED'});
    assert.equal(state.changes,1);
    assert.deepEqual((await api.status()).points,before.points);
  });
}

test('持有句柄时发生同名真替换，不重新采纳新目录',async t=>{
  const {api,target,f,before,events,state}=await prepare(t,{limit:0});
  const copy=path.join(f.root,'copy');
  await fs.cp(target,copy,{recursive:true});
  const prev=fs.readdir;
  let swapped=false;
  t.mock.method(fs,'readdir',async(file,...args)=>{
    const names=await prev(file,...args);
    if(file===target&&!swapped){
      swapped=true;
      await fs.rename(target,path.join(f.root,'old'));
      await fs.rename(copy,target);
    }
    return names;
  });
  await assert.rejects(api.run(),{code:'PROTECTED'});
  assert.ok(swapped);
  assert.equal(state.windows,1);
  assert.equal(events()[0].restart,false);
  assert.deepEqual((await api.status()).points,before.points);
});

test('检查点即使在核验期间也不能自动重做',async t=>{
  const {state,api,before,events}=await prepare(t);
  await assert.rejects(api.checkpoint(),{code:'PROTECTED'});
  assert.equal(state.windows,1);
  assert.equal(events()[0].restart,false);
  assert.deepEqual((await api.status()).points,before.points);
});

test('源清单阶段暂存区出现未登记文件时保留现场，不得自动重做',async t=>{
  let unowned;
  const {state,api,before,events}=await prepare(t,{onConflict:async({repo})=>{
    const stage=(await fs.readdir(repo)).find(name=>name.startsWith('.stage-'));
    unowned=path.join(repo,stage,'payload','unexpected');
    await fs.writeFile(unowned,'unrelated');
  }});
  await assert.rejects(api.run(),{code:'PROTECTED'});
  assert.equal(state.windows,1);
  assert.equal(events()[0].restart,false);
  assert.equal(await fs.readFile(unowned,'utf8'),'unrelated');
  const failed=await api.status();
  assert.equal(failed.lastFailure.cleanupCode,'PROTECTED');
  assert.deepEqual(failed.points,before.points);
});
