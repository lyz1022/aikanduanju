import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,writeFileSync,existsSync,readFileSync,lstatSync,symlinkSync,readdirSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import path from 'node:path';
import {setup} from './backup-fixture.mjs';

const open=async(ctx,t)=>{
  const {createBackups}=await import('../backup.mjs');
  const api=createBackups(ctx);
  t.after(()=>api.stop());
  return api;
};
const day=86400000;
test('C04.1 七天成功，第八天失败不淘汰。恢复后仅清理最早的独立日备',async t=>{
  const f=setup(t);
  let denied=false;
  const api=await open({...f.ctx,snapshot:fn=>{if(denied)throw Error('must-not-appear');return fn();}},t);
  for(let i=0;i<7;i++){if(i)f.advance(day);await api.tick();}
  const status=await api.status();
  assert.equal(status.points.length,7);
  const ids=status.points.map(p=>p.id);
  denied=true;f.advance(day+1);
  await api.tick();await api.tick();
  const rejected=await api.status();
  assert.equal(rejected.overdue,true);
  assert.deepEqual(rejected.points.map(p=>p.id),ids);
  assert.equal(f.notices.filter(n=>!n.recovered).length,1);
  assert.doesNotMatch(JSON.stringify([rejected,f.notices]),/must-not-appear|private-user|pass-hash|合成剧/);
  denied=false;
  await api.run();
  const again=await api.status();
  assert.equal(again.points.length,7);
  assert.deepEqual(again.points.slice(1).map(p=>p.id),ids.slice(0,6));
  assert.equal(again.overdue,false);
  assert.equal(f.notices.filter(n=>n.recovered).length,1);
});

test('C04.2 在线 WAL 快照、任务入队与附件同时核验，保留待核和排除，缓存与原片不复制',async t=>{
  const f=setup(t);
  let caught=0;
  const pending=f.join('downloads','.aikan-metadata-11111111-1111-1111-1111-111111111111.json');
  f.write(pending,'{}');
  const api=await open({...f.ctx,snapshot:async fn=>{
    const result=await fn();
    ++caught;
    const queued={...f.tasks[0],id:'dl-test-000003',episodes:[],status:'queued'};
    f.db.exec("UPDATE history SET updated_at=2");
    f.save([...f.tasks,queued],[queued.id]);
    return result;
  }},t);
  const point=await api.run();
  assert.equal(caught,1);
  const {manifest,dir}=await api.verify(point.id);
  const file=rel=>path.join(dir,'payload',rel);
  const rows=manifest.files.map(r=>r.path);
  assert.ok(rows.includes('downloads/'+path.basename(pending)));
  assert.ok(rows.includes('sources/test.js'));
  assert.ok(rows.includes('online-posters/poster-settings.json'));
  assert.equal(rows.some(f=>/\.mp4$|regenerated|db-wal|db-shm/.test(f)),false);
  const snap=new DatabaseSync(file('hongguo.db'),{readOnly:true});
  try{
    assert.equal(snap.prepare('SELECT updated_at FROM history').get().updated_at,1);
    assert.equal(snap.prepare('SELECT COUNT(*) n FROM offline_state').get().n,1);
  }finally{snap.close();}
  assert.equal(JSON.parse(readFileSync(file('downloads/tasks.json'))).tasks.length,2);
  assert.equal(f.load().tasks.length,3);
  assert.ok(manifest.pending);
  for(const r of manifest.files)assert.equal(lstatSync(file(r.path)).mode&0o077,0);
  assert.ok(manifest.files.some(r=>r.path.endsWith('poster.jpg')));
});

test('C04.3 无效目录、超容和外来链接都不可轮换；过期报告只发站内，冷备和检查点不动',async t=>{
  const f=setup(t);
  for(const dir of ['backup-before-sample-check-abcdef0','backup-before-a-1234567','release-1234567']){
    const file=path.join(f.backupDir,dir);mkdirSync(file);writeFileSync(path.join(file,'keep'),'1');
  }
  const api=await open(f.ctx,t);
  const checkpoint=await api.checkpoint();
  await api.configure({enabled:true,at:'08:30',keep:1,limitMiB:256});
  await api.run();f.advance(day+1);await api.tick();
  assert.equal((await api.status()).points.length,2);
  assert.ok(await api.verify(checkpoint.id));
  const wrong=path.join(f.root,'other');
  symlinkSync(f.dataDir,wrong);
  const tested=await open({...f.ctx,backupDir:wrong},t);
  await assert.rejects(tested.run());
  for(const dir of readdirSync(f.backupDir).filter(d=>/^(backup-|release-)/.test(d)))
    assert.equal(readFileSync(path.join(f.backupDir,dir,'keep'),'utf8'),'1');
  assert.ok(existsSync(path.join(f.tasks[0].dir,'1.mp4')));
});

test('C04.3 容量上限和意外硬链接不能挤掉最后一份正常日备，未配置或停用时批量检查点不写盘',async t=>{
  const f=setup(t);
  const {linkSync,truncateSync,unlinkSync}=await import('node:fs');
  const api=await open(f.ctx,t);
  const first=await api.run();
  await api.configure({enabled:true,at:'03:10',keep:1,limitMiB:256});
  const oversized=path.join(f.tasks[0].dir,'fanart.jpg');
  f.write(oversized,'1');truncateSync(oversized,268435456);
  f.advance(day+1);
  await assert.rejects(api.run());
  assert.deepEqual((await api.status()).points.map(p=>p.id),[first.id]);
  unlinkSync(oversized);
  const original=await api.verify(first.id);
  const protectedCopy=path.join(f.root,'guard');
  linkSync(path.join(original.dir,'payload/config.json'),protectedCopy);
  await assert.rejects(api.verify(first.id));
  assert.equal(existsSync(protectedCopy),true);
  await api.configure({enabled:false,at:'03:10',keep:1,limitMiB:256});
  assert.deepEqual(await api.checkpoint(),{skipped:true});
  const none=await open({...f.ctx,backupDir:undefined},t);
  assert.deepEqual(await none.checkpoint(),{skipped:true});
});

test('C04 已完成的迁移回执保留，未结束的回收事务不能用于正式恢复',async t=>{
  const f=setup(t);
  const api=await open(f.ctx,t);
  mkdirSync(f.join('downloads','archive-migrations'));
  f.write(f.join('downloads','archive-migrations','a.b.rolled-back.backup.json'),'{}');
  f.db.exec("CREATE TABLE offline_recycle_records(state TEXT);INSERT INTO offline_recycle_records VALUES ('moving')");
  const first=await api.checkpoint();
  assert.equal(first.pending,true);
  const data=await api.verify(first.id);
  assert.ok(data.manifest.files.some(f=>f.path.endsWith('rolled-back.backup.json')));
  f.db.exec("UPDATE offline_recycle_records SET state='stored'");
  const second=await api.checkpoint();
  assert.equal(second.pending,false);
});

test('C04.2 合成 V1 待核与 V2 已提交接管的状态不同，原凭据和新回执均保留',async t=>{
  const {preparedV1Fixture}=await import('./archive-v2-takeover.mjs');
  const {openDb}=await import('../db.mjs');
  const fs=await import('node:fs/promises');
  const {tmpdir}=await import('node:os');
  const f=setup(t),dataDir=await fs.mkdtemp(path.join(await fs.realpath(tmpdir()),'aikan-v216-'));
  t.after(()=>fs.rm(dataDir,{recursive:true,force:true}));
  const v=await preparedV1Fixture(dataDir);
  const db=openDb(dataDir);
  const api=await open({...f.ctx,dataDir,db},t);
  try{
    const a=await api.run();
    assert.equal(a.pending,true);
    const {source,id}=v.c;
    const service=await v.start();
    const p=await service.previewArchiveV2(source,id,v.proof);
    assert.equal(p.status,'ready');
    const result=await service.applyArchiveV2(source,id,p.revision);
    assert.equal(result.status,'migrated');
    const b=await api.run();
    assert.equal(b.pending,false);
    const names=(await api.verify(b.id)).manifest.files.map(x=>x.path);
    assert.ok(names.some(n=>n.endsWith('.pending.json')));
    assert.ok(names.some(n=>n.endsWith('.committed.json')));
    assert.ok(names.some(n=>n.endsWith('.intent.json')));
    assert.ok(names.some(n=>n.endsWith('.json.committed')));
    assert.ok(!names.some(n=>n.includes('.aikan-archive-migrate-')));
  }finally{db.close();}
});

test('C04/C08 只读核实同目录同主名分集 NFO，其他剧登记、目录偏差、临时项与合并项不能越界',async t=>{
  const f=setup(t),api=await open(f.ctx,t);
  const task=f.tasks[0],dir=task.dir;
  const sample=(n,patch={})=>{
    const name=n+'.mp4',file=path.join(dir,name);
    const item=f.write(file,'mp4-'+n);
    task.episodes.push({epId:'e'+n,number:n,file:name,status:'done',bytes:item.bytes,...patch});
    return f.write(path.join(dir,n+'.nfo'),'episode'+n);
  };
  task.metadata.push(f.write(path.join(dir,'1.nfo'),'registered'));
  sample(2);
  sample(3,{provisional:true});sample(4,{superseded:true});sample(5,{inMerged:true});
  const other=sample(6);f.tasks[1].metadata.push(other);
  sample(7,{bytes:9000000});sample(8,{status:'pending'});
  f.write(path.join(dir,'42.nfo'),'与文件不匹配');
  f.write(path.join(task.library.seriesDir,'1.nfo'),'目录不符');
  f.save();
  const first=await api.run(),check=await api.verify(first.id);
  const files=check.manifest.files.filter(rec=>rec.path.endsWith('.nfo')&&!rec.path.endsWith('/season.nfo'));
  assert.deepEqual(files.map(r=>path.basename(r.path)).sort(),['1.nfo','2.nfo']);
  assert.ok(files.every(r=>r.role==='episode-nfo'));
  assert.equal(JSON.parse(readFileSync(path.join(check.dir,'payload/downloads/tasks.json'))).tasks[0].metadata.length,3);
});
