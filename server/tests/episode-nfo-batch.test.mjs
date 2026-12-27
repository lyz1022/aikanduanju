import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {tmpdir} from 'node:os';
import fs from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {createBackups} from '../backup.mjs';
import {fixture,key} from './field-editor-fixture.mjs';

const second={...key,seriesId:'60242'},admin=()=>true,member=administrator=>!administrator;
const point=()=>({kind:'checkpoint',id:'point-'+randomUUID(),pending:false,digest:'a'.repeat(64)});
async function setup(t,seasons=1){
  let calls=0;
  const a=await fixture({seasons,checkpoint:async()=>{calls++;return a.backup();}});
  t.after(()=>a.clean());
  a.backup=point;
  a.calls=()=>calls;
  a.call=(op,body,uid=7,guard=admin)=>a.offline.action(uid,'episodenfo'+op,{adult:true,...body},null,null,guard);
  a.open=(batch,options={},guard=admin)=>a.call('policy',{confirm:true,enabled:true,batch,...options},7,guard);
  a.preview=(season=key,uid=7)=>a.call('preview',season,uid);
  a.apply=(token,batchToken,season=key,uid=7,guard=admin)=>a.call('apply',{...season,token,batchToken},uid,guard);
  a.file=id=>{
    const task=a.downloads.shelfTasks().find(t=>t.seriesId===id);
    return path.join(task.dir,task.episodes[0].file.replace(/\.mp4$/,'.nfo'));
  };
  return a;
}

test('C08 两季各自预览，共享一个真实可读的检查点。普通单季申请仍独立备份',async t=>{
  const a=await setup(t,3),third={...key,seriesId:'60243'};
  const dir=await fs.mkdtemp(path.join(tmpdir(),'aikan-nfo-point-'));
  const backups=createBackups({db:a.db,dataDir:a.root,backupDir:dir,version:'2.4.0',snapshot:a.downloads.backupWindow});
  t.after(async()=>{await backups.stop();await fs.rm(dir,{recursive:true,force:true});});
  a.backup=()=>backups.checkpoint();
  const batch=await a.open([key,second]);
  assert(batch.enabled&&batch.batchToken&&batch.batchUntil>Date.now());
  assert.equal(batch.batchSize,2);
  assert.equal((await backups.verify(batch.checkpointId)).point.pending,false);
  for(const season of [key,second]){
    const preview=await a.preview(season);
    assert.equal((await a.apply(preview.token,batch.batchToken,season)).created,1);
    assert.equal(await fs.readFile(a.file(season.seriesId),'utf8'),preview.sample);
    assert.equal((await a.preview(season)).existing,1);
  }
  assert.equal(a.calls(),1);
  assert.equal((await backups.status()).points.length,1);
  const {token}=await a.preview(third);
  assert.equal((await a.call('apply',{...third,token},7,member)).created,1);
  assert.equal(a.calls(),2);
  assert.equal((await backups.status()).points.length,2);
});

test('C08 非法范围、未确认、非管理员和不完整检查点均不可发布批次',async t=>{
  const a=await setup(t);
  for(const batch of [null,[],{},[key,second],[key,key],[null],[{...key,path:'x'}],[{...key,seriesId:60241}],
    [{...key,source:''}],[{...key,seriesId:' '}],Array(301).fill(key)])
    await assert.rejects(a.open(batch));
  for(const opt of [{enabled:false},{confirm:false},{adult:false},{adult:1}])await assert.rejects(a.open([key],opt));
  await assert.rejects(a.open([key],{},member));
  assert.equal(a.calls(),0);
  for(const result of [undefined,null,{skipped:true},{...point(),skipped:true},{...point(),pending:true},
    {...point(),kind:'daily'},{...point(),ok:false},{...point(),digest:'incomplete'}]){
    a.backup=()=>result;
    await assert.rejects(a.open([key]),/检查点/);
  }
  let allowed=true;
  a.backup=()=>{allowed=false;return point();};
  await assert.rejects(a.open([key],{},()=>allowed),/权限/);
  assert.equal((await a.preview()).enabled,false);
});

test('C08 排队等锁期间撤权或关闭策略，锁内复核拒绝写入',async t=>{
  const a=await setup(t);
  const lock=a.downloads.withOfflineLock;
  for(const mode of ['user','policy']){
    const {batchToken}=await a.open([key]),{token}=await a.preview();
    let authorized=true;
    const waiting=t.mock.method(a.downloads,'withOfflineLock',async(...args)=>{
      if(mode==='user')authorized=false;
      else await a.call('policy',{enabled:false,confirm:true});
      return lock(...args);
    });
    await assert.rejects(a.apply(token,batchToken,key,7,()=>authorized),mode==='user'?/权限/:/批次/);
    assert.equal(waiting.mock.callCount(),1);
    waiting.mock.restore();
    await assert.rejects(fs.stat(a.file(key.seriesId)),{code:'ENOENT'});
  }
});

test('C08 授权绑定管理员、分级、范围、独立预览和一次性季额度，不接受空令牌降级',async t=>{
  const a=await setup(t,2);
  const {batchToken}=await a.open([key]),{token}=await a.preview();
  await assert.rejects(a.apply((await a.preview(key,8)).token,batchToken,key,8));
  await assert.rejects(a.apply((await a.preview(second)).token,batchToken,second));
  await assert.rejects(a.apply((await a.preview({...key,adult:false})).token,batchToken,{...key,adult:false}));
  await assert.rejects(a.apply(token,batchToken,key,7,member));
  for(const invalid of [null,false,'',randomUUID()])await assert.rejects(a.apply(token,invalid));
  await assert.rejects(a.apply(null,batchToken));
  const next=await a.preview();
  const jobs=await Promise.allSettled([a.apply(token,batchToken),a.apply(next.token,batchToken)]);
  assert.deepEqual(jobs.map(r=>r.status),['fulfilled','rejected']);
  assert.match(jobs[1].reason.message,/批次/);
  assert.equal(a.calls(),1);
  await assert.rejects(fs.stat(a.file(second.seriesId)),{code:'ENOENT'});
});

test('C08 策略重发、关闭、过期或重启使旧令牌失效，未用完的范围不会写入数据库',async t=>{
  const a=await setup(t),first=await a.open([key]),secondBatch=await a.open([key]);
  assert.notEqual(first.batchToken,secondBatch.batchToken);
  assert.equal(a.calls(),2);
  const {token}=await a.preview();
  await assert.rejects(a.apply(token,first.batchToken));
  await a.call('policy',{enabled:false,confirm:true});
  await assert.rejects(a.apply(token,secondBatch.batchToken));
  const active=await a.open([key]);
  const clock=t.mock.method(Date,'now',()=>active.batchUntil+1);
  const afterExpiry=await a.preview();
  await assert.rejects(a.apply(afterExpiry.token,active.batchToken),/批次/);
  clock.mock.restore();
  const fresh=await a.open([key]);
  // 等待原下载器持久化收尾后再重启，避免两次打开同一任务索引。
  await a.downloads.shutdown();
  await a.restart();
  const p=await a.preview();
  assert.equal(p.enabled,true);
  await assert.rejects(a.apply(p.token,fresh.batchToken));
  await assert.rejects(fs.stat(a.file(key.seriesId)),{code:'ENOENT'});
});

test('C08 批次仍复核原片、目标和待核季。受保护的一季不会阻止其他季预览',async t=>{
  const a=await setup(t,2);
  await a.invoke('protect',{keep:true});
  const {batchToken}=await a.open([key,second]);
  await assert.rejects(a.preview(),/保护/);
  const preview=await a.preview(second);
  const target=a.file(second.seriesId);
  await fs.writeFile(target,'手工保留',{flag:'wx'});
  await assert.rejects(a.apply(preview.token,batchToken,second),/变化|过期/);
  assert.equal(await fs.readFile(target,'utf8'),'手工保留');
  await a.invoke('protect',{keep:false});
  const p=await a.preview(),video=a.file(key.seriesId).replace(/\.nfo$/,'.mp4');
  await fs.rename(video,video+'.original');
  await fs.copyFile(video+'.original',video);
  await assert.rejects(a.apply(p.token,batchToken),/变化|过期/);
  await assert.rejects(fs.stat(a.file(key.seriesId)),{code:'ENOENT'});
  assert.equal(a.calls(),1);
});
