import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {execFileSync} from 'node:child_process';
import {setTimeout as wait} from 'node:timers/promises';
import {openDb} from '../db.mjs';
import {createDownloads} from '../downloads.mjs';
import {createOffline} from '../offline.mjs';

async function setup(t, across=false) {
  const dataDir=await fs.mkdtemp(path.join(tmpdir(),'merged-original-'));
  const db=openDb(dataDir), source='hongguo',id='1234567890123456789',ids=['1000000000000000001','1000000000000000002'];
  const episodes=ids.map((id,i)=>({id,name:'第 '+(i+1)+' 集'}));
  const catalog={detail:async()=>({source,id,title:'临时合并',builtin:true,episodes,lines:[{flag:'hg',episodes}],
    finished:true,totalEpisodes:2,subscriptionComplete:true})};
  const clip=path.join(dataDir,'sample.mp4');
  execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','color=s=64x96:r=12:d=2:c=blue',
    '-c:v','libx264','-movflags','+faststart',clip]);
  const video=await fs.readFile(clip);
  const provider={async stream(){return {codec:'h264',total:video.length,async chunk(){return video;}};}};
  const downloads=createDownloads({dataDir,catalog,provider,log(){}});
  await downloads.ready;
  const offline=createOffline({db,downloads,canManage:true,catalog,provider,dataDir});
  t.after(async()=>{offline.stop();db.close();await fs.rm(dataDir,{recursive:true,force:true,maxRetries:3});});
  const created=await downloads.create({source,id,mode:'all',merge:!across,keepEpisodes:true});
  for(let i=0;i<300&&['queued','running','merging'].includes(downloads.get(created.id).status);i++)await wait(25);
  if(across)await downloads.mergeSeries(source,id,await catalog.detail(),{keepEpisodes:true});
  const tasks=downloads.offlineTasks();
  const task=tasks.find(x=>x.id===created.id),film=tasks.find(x=>x.merged?.status==='done');
  assert(film,task.error);
  const item=async()=> (await offline.list(0)).items[0];
  assert.equal((await item()).originalsVerified,true);
  const group={source,seriesId:id,ids,mergedOriginals:true};
  const preview=extra=>offline.action(0,'preview',{groups:[{...group,...extra}]});
  const confirm=token=>offline.action(0,'confirm',{token});
  return {db,downloads,offline,movie:path.join(film.dir,film.merged.file),original:path.join(task.dir,task.episodes[0].file),item,preview,confirm,
    protect:()=>offline.action(0,'protect',{source,seriesId:id,keep:true})};
}
test('清理已验证原片按整季确认，保留独立合并成片及手动清理记录',async t=>{
  const {movie,item,preview,confirm,original}=await setup(t,true);
  const before=await fs.readFile(movie);
  await assert.rejects(preview({includeMerged:true}));
  await assert.rejects(preview({ids:[]}));
  const {token}=await preview();
  assert.equal((await confirm(token)).count,2);
  await assert.rejects(fs.stat(original),{code:'ENOENT'});
  assert.deepEqual(await fs.readFile(movie),before);
  const after=await item();
  assert(after.merged.file);
  assert(after.episodes.every(e=>e.status==='cleaned'));
  assert.deepEqual(after.episodes.map(e=>e.chapterAt),[0,2]);
  assert(!after.originalsVerified);
});
for(const change of ['movie','original','protect'])test('预览后变动拒绝清理 '+change,async t=>{
  const sample=await setup(t);
  const {token}=await sample.preview();
  if(change==='protect')await sample.protect();
  else {
    const file=sample[change],tmp=file+'.different';
    await fs.copyFile(file,tmp);
    await fs.rename(tmp,file);
  }
  await assert.rejects(sample.confirm(token));
  await fs.access(sample.original);
  await fs.access(sample.movie);
});

test('旧合集缺少合并时的原片记录，不允许按合并范围删除，订阅状态按账号隔离',async t=>{
  const {downloads,offline,db,preview,item,original,movie}=await setup(t);
  const snapshot=downloads.offlineTasks;
  downloads.offlineTasks=(...args)=>{
    const tasks=snapshot(...args);
    for(const task of tasks)delete task.merged?.proof;
    return tasks;
  };
  assert(!((await item()).originalsVerified));
  await assert.rejects(preview(),/一一对应/);
  await fs.access(original);
  await fs.access(movie);
  db.prepare('INSERT INTO subscriptions VALUES(?,?,?,?,?,?,?,?,?)')
    .run(2,'hongguo','1234567890123456789','r',1,'{}','{"availability":"delisted"}',0,0);
  for(const view of ['shelf','season']){
    const list=async uid=>(await offline.list(uid,{view,source:'hongguo',seriesId:'1234567890123456789'})).items[0];
    assert.equal((await list(2)).availability,'delisted');
    assert.equal((await list(1)).subscribed,undefined);
    assert.equal((await list(0)).availability,undefined);
  }
});
