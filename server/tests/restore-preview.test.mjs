import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,unlinkSync,renameSync,mkdirSync,symlinkSync,existsSync} from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {setup} from './backup-fixture.mjs';

async function demo(t){
  const f=setup(t);
  const {createBackups}=await import('../backup.mjs');
  const {createRestore}=await import('../restore-preview.mjs');
  const api=createBackups(f.ctx);
  t.after(()=>api.stop());
  const point=await api.run();
  const tools=createRestore({...f.ctx,api});
  return {...f,api,point,tools};
}

test('C05.1 恢复新空目录、只读对账、视频文件不移入、不自动派发',async t=>{
  const f=await demo(t);
  const target=path.join(f.root,'empty');
  mkdirSync(target);
  const before=readFileSync(f.index);
  const result=await f.tools.rehearse(f.point.id,target);
  assert.equal(result.matches,true);assert.equal(result.videoCount,2);
  assert.equal(existsSync(path.join(target,path.relative(f.dataDir,f.tasks[0].dir),'1.mp4')),false);
  assert.ok(existsSync(path.join(target,'.aikan-restore-frozen.json')));
  assert.deepEqual(readFileSync(f.index),before);
  await assert.rejects(f.tools.rehearse(f.point.id,target));
});

test('C05.2 损坏附件、缺件、跨版本、过期确认和目录身份变化都阻止发布',async t=>{
  const f=await demo(t),id=f.point.id;
  const {dir}=await f.api.verify(id),before=readFileSync(f.index);
  const sample=path.join(dir,'payload','config.json'),data=readFileSync(sample);
  writeFileSync(sample,'{}');
  await assert.rejects(f.tools.preview(id));
  unlinkSync(sample);
  await assert.rejects(f.tools.preview(id));
  writeFileSync(sample,data,{mode:0o600});
  const {createRestore}=await import('../restore-preview.mjs');
  await assert.rejects(createRestore({...f.ctx,api:f.api,version:'3.0.0'}).preview(id));
  const plan=await f.tools.preview(id);
  f.advance(11*60000);
  await assert.rejects(f.tools.confirm(plan));
  const slot=f.tasks[0].dir;
  renameSync(slot,slot+'-saved');symlinkSync(slot+'-saved',slot);
  await assert.rejects(f.tools.preview(id));
  assert.deepEqual(readFileSync(f.index),before);
});

test('C05.3 逐季确认不回滚其他季新进度，冻结后可原路退回，不改视频和排除',async t=>{
  const f=await demo(t);
  const id=f.point.id,art=f.tasks[0].metadata[0].path;
  const bytes=readFileSync(art),video=path.join(f.tasks[0].dir,'1.mp4'),original=readFileSync(video);
  f.db.exec("UPDATE offline_seen SET pos=45");
  unlinkSync(art);
  f.close();
  const {offlineRestore}=await import('../restore-preview.mjs');
  const options={...f.ctx,db:undefined};
  const review=await offlineRestore(options,tools=>tools.preview(id,{taskId:f.tasks[0].id}));
  assert.equal(review.missing,1);
  const receipt=await offlineRestore(options,tools=>tools.confirm(review));
  assert.equal(receipt.frozen,true);assert.deepEqual(readFileSync(art),bytes);
  const db=new DatabaseSync(f.join('hongguo.db'),{readOnly:true});
  try{
    assert.equal(db.prepare('SELECT pos FROM offline_seen').get().pos,45);
    assert.equal(db.prepare('SELECT count(*) n FROM offline_state').get().n,1);
  }finally{db.close();}
  assert.deepEqual(readFileSync(video),original);
  await offlineRestore(options,tools=>tools.rollback(receipt.id));
  assert.equal(existsSync(art),false);assert.deepEqual(readFileSync(video),original);
});

test('C05.2 明确授权仍不能覆盖待核事务或重新加入后来手工排除的分集',async t=>{
  const f=await demo(t),id=f.point.id;
  const pending=f.join('downloads','.aikan-metadata-10000000-1111-1111-1111-111111111111.json');
  f.write(pending,'{}');
  const first=await f.tools.preview(id);
  assert.equal(first.blocked,true);assert.equal(first.pending,true);
  const blocked=await f.api.run();
  assert.equal(blocked.pending,true);
  unlinkSync(pending);
  assert.equal((await f.tools.preview(blocked.id)).blocked,true);
  f.db.exec("INSERT INTO offline_state VALUES ('[\"clean\",\"hongguo\",\"101\",\"01\"]','true')");
  const latest=await f.tools.preview(id,{taskId:f.tasks[0].id});
  assert.equal(latest.blocked,true);assert.match(latest.reasons.join(''),/排除/);
});

test('C05.2 服务在线互斥，旧预览失效，恢复后放行必须核对同一笔文件和回执',async t=>{
  const f=await demo(t);
  const {acquireLibraryLock}=await import('../restore-lock.mjs');
  const {offlineRestore}=await import('../restore-preview.mjs');
  const lock=acquireLibraryLock(f.dataDir);
  let took=false;
  try{await assert.rejects(offlineRestore(f.ctx,async()=>{took=true;}));}finally{lock();}
  assert.equal(took,false);
  f.close();
  const art=f.tasks[0].metadata[0].path;
  unlinkSync(art);
  const run=fn=>offlineRestore(f.ctx,fn);
  const plan=()=>run(tools=>tools.preview(f.point.id,{taskId:f.tasks[0].id}));
  const stale=await plan();
  f.advance(11*60000);
  await assert.rejects(run(tools=>tools.confirm(stale)),/过期/);
  const changed=await plan();
  writeFileSync(art,'手工放入');
  await assert.rejects(run(tools=>tools.confirm(changed)));
  assert.equal(readFileSync(art,'utf8'),'手工放入');
  unlinkSync(art);
  const reviewed=await plan();
  const result=await run(tools=>tools.confirm(reviewed));
  assert.throws(()=>acquireLibraryLock(f.dataDir),/未复核/);
  await assert.rejects(run(tools=>tools.release({...result,verification:'wrong'})));
  assert.equal((await run(tools=>tools.release(result))).frozen,false);
  const next=acquireLibraryLock(f.dataDir);next();
  assert.ok(existsSync(f.join('downloads','restore-receipts',result.id+'.json')));
});

test('C05.3 整库切换前检查点记录实时历史，复核失败不能错退，回滚仅恢复对应原件',async t=>{
  const f=await demo(t);
  f.db.exec("UPDATE history SET updated_at=400 WHERE user_id=7");
  f.write(f.join('config.json'),'{"secret":"intermediate"}');
  f.close();
  const {offlineRestore}=await import('../restore-preview.mjs');
  const run=fn=>offlineRestore(f.ctx,fn);
  const stamp=()=>{
    const db=new DatabaseSync(f.join('hongguo.db'),{readOnly:true});
    try{return db.prepare("SELECT updated_at FROM history WHERE user_id=7").get().updated_at;}finally{db.close();}
  };
  const p=await run(tools=>tools.preview(f.point.id));
  assert.equal(p.blocked,false,p.reasons.join(''));
  assert.equal(p.changed,2);
  const result=await run(tools=>tools.confirm(p));
  assert.equal(result.frozen,true);
  assert.equal(stamp(),1);
  assert.equal(JSON.parse(readFileSync(f.join('config.json'))).secret,'must-not-appear');
  const restored=await run(tools=>tools.rollback(result.id));
  assert.equal(restored.phase,'reverted');
  assert.equal(stamp(),400);
  assert.equal(JSON.parse(readFileSync(f.join('config.json'))).secret,'intermediate');
  assert.equal((await run(tools=>tools.release(restored))).frozen,false);
});

test('C05.3 附件已切换而索引提交中断，服务拒绝启动，核实已发布目录项后能撤回',async t=>{
  const f=await demo(t);
  f.close();
  const {offlineRestore}=await import('../restore-preview.mjs');
  const {acquireLibraryLock}=await import('../restore-lock.mjs');
  const fs=(await import('node:fs/promises')).default;
  const run=fn=>offlineRestore(f.ctx,fn);
  const poster=f.tasks[0].metadata[0].path;
  const original=readFileSync(f.index);
  unlinkSync(poster);
  const plan=await run(tools=>tools.preview(f.point.id,{taskId:f.tasks[0].id}));
  const rename=fs.rename;
  fs.rename=async (src,dest)=>{if(dest===f.index)throw Error('模拟断点');return rename(src,dest);};
  try{await assert.rejects(run(tools=>tools.confirm(plan)),/模拟断点/);}finally{fs.rename=rename;}
  assert.equal(existsSync(poster),true);
  assert.throws(()=>acquireLibraryLock(f.dataDir));
  const tx=JSON.parse(readFileSync(f.join('.aikan-restore-frozen.json')));
  const rollback=await run(tools=>tools.rollback(tx.id));
  assert.equal(rollback.phase,'reverted');
  await run(tools=>tools.release(rollback));
  assert.equal(existsSync(poster),false);
  assert.deepEqual(readFileSync(f.index),original);
});

test('C05.2 旧票据不能延长有效期；隔离后新增文件不能被回滚误删',async t=>{
  const f=await demo(t);f.close();
  const {offlineRestore}=await import('../restore-preview.mjs');
  const run=fn=>offlineRestore(f.ctx,fn);
  const name=f.tasks[0].metadata[0].path;
  unlinkSync(name);
  const old=await run(tools=>tools.preview(f.point.id,{taskId:f.tasks[0].id}));
  f.advance(660000);
  await assert.rejects(run(tools=>tools.confirm({...old,expires:f.now()+30000})));
  const plan=await run(tools=>tools.preview(f.point.id,{taskId:f.tasks[0].id}));
  const result=await run(tools=>tools.confirm(plan));
  writeFileSync(name,'未登记的用户修改');
  await assert.rejects(run(tools=>tools.rollback(result.id)),/增量/);
  await assert.rejects(run(tools=>tools.release(result)));
  assert.equal(readFileSync(name,'utf8'),'未登记的用户修改');
});

test('C05.1 CLI 在独立进程分别执行预览、确认、冻结、复核和放行，输出不含路径与口令',async t=>{
  const f=await demo(t);f.close();
  const {spawnSync}=await import('node:child_process');
  const {fileURLToPath}=await import('node:url');
  const tool=fileURLToPath(new URL('../restore-cli.mjs',import.meta.url));
  const run=(...args)=>{
    const proc=spawnSync(process.execPath,[tool,...args],{env:{PATH:process.env.PATH,DATA_DIR:f.dataDir,AIKAN_BACKUP_DIR:f.backupDir,
      APP_VERSION:f.version,NODE_NO_WARNINGS:'1'},encoding:'utf8'});
    assert.equal(proc.status,0,proc.stderr);
    assert.doesNotMatch(proc.stdout,/must-not-appear|private-user|\/shorts|\/Users|口令|合成剧/);
    return JSON.parse(proc.stdout);
  };
  const art=f.tasks[0].metadata[0].path;
  unlinkSync(art);
  const flags=['--point',f.point.id,'--task',f.tasks[0].id];
  const before=run('status');
  assert.equal(before.frozen,false);
  const review=run('preview',...flags);
  assert.equal(review.missing,1);
  const result=run('apply',...flags,'--revision',review.revision,'--expires',String(review.expires));
  assert.equal(result.frozen,true);
  assert.equal(run('status').id,result.id);
  const approval=run('review','--transaction',result.id);
  assert.equal(run('release','--transaction',result.id,'--verification',approval.verification).frozen,false);
  assert.equal(readFileSync(art,'utf8'),'poster1');
});

test('C05.3 整库正式写入会保留后续的家庭审计，不能恢复已撤销的账号口令',async t=>{
  const s=setup(t);
  const {createBackups}=await import('../backup.mjs');
  const {offlineRestore}=await import('../restore-preview.mjs');
  s.db.exec("CREATE TABLE family_audit(id INTEGER PRIMARY KEY,ts INTEGER,actor INTEGER,op TEXT,subject INTEGER)");
  const api=createBackups(s.ctx);
  const point=await api.run();
  s.db.exec("INSERT INTO family_audit VALUES (1,1,7,'owned',7);UPDATE history SET updated_at=3");
  s.close();
  const run=fn=>offlineRestore(s.ctx,fn);
  const review=await run(tools=>tools.preview(point.id));
  assert.equal(review.blocked,false);assert.equal(review.changed,1);
  const result=await run(tools=>tools.confirm(review));
  await run(tools=>tools.release(result));
  const db=new DatabaseSync(s.join('hongguo.db'));
  try{
    assert.equal(db.prepare('SELECT op FROM family_audit').get().op,'owned');
    assert.equal(db.prepare('SELECT updated_at FROM history').get().updated_at,1);
    db.exec("INSERT INTO auth_tokens (token,user_id,created_at,expires_at) VALUES('new',7,1,2)");
  }finally{db.close();}
  const unsafe=await run(tools=>tools.preview(point.id));
  assert.equal(unsafe.blocked,true);
  assert.match(unsafe.reasons.join(''),/身份/);
});

test('C05.3 撤回中断后只认已提交的候选身份，不二次覆盖，不丢回执',async t=>{
  const f=await demo(t);
  f.close();
  const {offlineRestore}=await import('../restore-preview.mjs');
  const fs=(await import('node:fs/promises')).default;
  const run=fn=>offlineRestore(f.ctx,fn);
  const art=f.tasks[0].metadata[0].path;
  unlinkSync(art);
  const plan=await run(tools=>tools.preview(f.point.id,{taskId:f.tasks[0].id}));
  const applied=await run(tools=>tools.confirm(plan));
  const rename=fs.rename;
  fs.rename=async (src,dest)=>{if(dest===f.index)throw Error('撤回中断');return rename(src,dest);};
  try{await assert.rejects(run(tools=>tools.rollback(applied.id)),/撤回中断/);}finally{fs.rename=rename;}
  assert.equal((await run(tools=>tools.status())).phase,'rolling-back');
  const restored=await run(tools=>tools.rollback(applied.id));
  assert.equal(restored.phase,'reverted');
  assert.equal((await run(tools=>tools.release(restored))).frozen,false);
  assert.equal(existsSync(art),false);
});
