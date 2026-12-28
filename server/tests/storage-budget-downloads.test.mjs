import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs/promises';
import {spawn,execFileSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import {setTimeout as wait} from 'node:timers/promises';
import {createDownloads} from '../downloads.mjs';

const source='hongguo',id='1234567890123456789';
const episodes=['1111111111111111111','2222222222222222222'].map((id,i)=>({id,name:'第'+(i+1)+'集'}));
const detail={source,id,episodes,title:'磁盘检查',builtin:true,totalEpisodes:2,finished:true,subscriptionComplete:true};
const options={timeout:15000};
async function setup(t,{season=detail,vvc=false}={}){
  const dataDir=await fs.mkdtemp(path.join(tmpdir(),'budget-test-'));
  const clip=path.join(dataDir,'fixture.mp4');
  execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','color=s=64x96:r=12:d=1','-c:v','libx264','-movflags','+faststart',clip]);
  const video=vvc?vvcSample():await fs.readFile(clip);
  const counter={streams:0,reads:0,probes:0,merges:0,free:1e9};
  const downloads=createDownloads({dataDir,log(){},
    catalog:{detail:async()=>season},
    provider:{async stream(){
      counter.streams++;
      return {codec:vvc?'vvc':'h264',quality:'1080p',total:video.length,chunk:async()=>{counter.reads++;return video;}};
    }},
    measureStorage:async dir=>dir.startsWith(dataDir)?{device:'media',freeBytes:counter.free}:
      {device:'data',freeBytes:counter.stageFree??counter.free},
    spawn(bin,args,opts){
      if(bin.endsWith('ffprobe')){
        counter.probes++;
        if(counter.probes===counter.runOutAtProbe)counter.free=video.length;
      }
      if(args.includes('concat'))counter.merges++;
      return spawn(bin,args,opts);
    }
  });
  t.after(async()=>{await downloads.shutdown();await fs.rm(dataDir,{recursive:true,force:true,maxRetries:3});});
  await downloads.ready;
  const finish=async job=>{
    for(let i=0;i<500;i++){
      const task=downloads.get(job.id);
      // 状态先于 run_finish 写盘完成。自动巡检在写盘及任务句柄释放前必须跳过。
      if(!['queued','running','merging'].includes(task.status)&&downloads.maintenanceIdle())return task;
      await wait(10);
    }
    throw Error('未等到任务结束');
  };
  return {counter,downloads,finish,video};
}
test('A11.3 预览充足不能代替运行前复核，空间不足暂停，释放后仅继续未完成的任务',options,async t=>{
  const {counter,downloads,finish,video}=await setup(t);
  const request={source,id,operation:'download',ids:episodes.map(x=>x.id)};
  const preview=await downloads.storageBudget(request);
  assert.equal(preview.volumes[0].freeBytes,counter.free);
  assert.equal(preview.volumes[0].addition,null);
  assert.equal(counter.streams,0);
  counter.free=video.length;
  const job=await finish(await downloads.create({source,id,mode:'all',merge:false}));
  assert.equal(job.status,'paused');
  assert.equal(job.pauseReason,'space');
  assert.equal(counter.reads,0);
  counter.free=1e9;
  assert.equal((await finish(await downloads.resume(job.id))).status,'done');
  assert.equal(counter.reads,2);
});
test('A11.3 合并前可用量变小，不启动 FFmpeg 或清原片，继续时不重下',options,async t=>{
  const {counter,downloads,finish,video}=await setup(t);
  counter.runOutAtProbe=3;
  const job=await finish(await downloads.create({source,id,mode:'all',merge:true}));
  assert.equal(job.status,'paused');
  assert.equal(counter.merges,0);
  const task=downloads.offlineTasks()[0];
  for(const ep of task.episodes)assert.deepEqual(await fs.readFile(path.join(task.dir,ep.file)),video);
  await assert.rejects(downloads.resume(job.id),/空间不足/);
  counter.free=1e9;
  assert.equal((await finish(await downloads.resume(job.id))).merged.status,'done');
  assert.equal(counter.reads,2);
  assert.equal(counter.merges,1);
});
test('A11.3 空间不足时不排入独立合并，也不把分集算作新增，原片可继续使用',options,async t=>{
  const {counter,downloads,finish,video}=await setup(t);
  await finish(await downloads.create({source,id,mode:'all',merge:false}));
  const probes=counter.probes;
  counter.free=video.length;
  const report=await downloads.storageBudget({source,id,operation:'merge',ids:episodes.map(x=>x.id)});
  const media=report.volumes[0];
  assert.equal(media.addition.max,0);
  assert.equal(media.mergePeak.min,2*video.length);
  assert.equal(media.insufficient,true);
  await assert.rejects(downloads.mergeSeries(source,id,detail),{space:true});
  assert.equal(downloads.list().tasks.length,1);
  assert.equal(counter.probes,probes);
  assert.equal(counter.merges,0);
  counter.free=1e9;
  assert.equal((await downloads.mergeSeries(source,id,detail)).merged.status,'done');
  assert.equal(counter.reads,2);
});
test('A11.2 真实下载十集样片并经 FFprobe 验收后才能预估同季同档后续两集',options,async t=>{
  const episodes=Array.from({length:10},(_,i)=>({id:String(8000000000000000000n+BigInt(i)),name:'第'+(i+1)+'集'}));
  const {downloads,finish,video}=await setup(t,{season:{...detail,episodes,totalEpisodes:10}});
  const done=await finish(await downloads.create({source,id,mode:'all',merge:false}));
  assert.equal(done.progress.done,10);
  const rows=downloads.offlineTasks()[0].episodes;
  assert.ok(rows.every(ep=>ep.width===64&&ep.height===96&&ep.codec==='h264'&&ep.duration>0));
  const request={source,id,operation:'download',ids:['extra-11','extra-12'],quality:'best'};
  const media=(await downloads.storageBudget(request)).volumes[0];
  assert.deepEqual(media.addition,{min:video.length*2,max:video.length*2});
});
// 单帧样本在写入暂存卷前触发真实的 VVC 样本表解析，无需 VVC 编码器。
function vvcSample(){
  const words=(...xs)=>{const b=Buffer.alloc(xs.length*4);xs.forEach((n,i)=>b.writeUInt32BE(n,i*4));return b;};
  const box=(name,...args)=>Buffer.concat([words(8+args.reduce((sum,b)=>sum+b.length,0)),Buffer.from(name),...args]);
  const table=box('stbl',box('stsd',words(0,1),box('vvc1',Buffer.alloc(16))),box('stts',words(0,1,1,1)),
    box('stsz',words(0,7,1)),box('stco',words(0,1,8)),box('stsc',words(0,1,1,1,1)));
  return Buffer.concat([box('mdat',words(3),Buffer.from([64,1,12])),
    box('moov',box('trak',box('mdia',box('mdhd',words(0,0,0,25,1)),box('minf',table))))]);
}
test('A11.3 单独暂存卷可写但不足预留量时暂停 VVC，不启动编码',options,async t=>{
  const {downloads,finish,counter}=await setup(t,{vvc:true});
  downloads.setOfflinePolicy({minFreeGB:()=>1});
  counter.free=8*1024**3;
  counter.stageFree=3*1024**2;
  const done=await finish(await downloads.create({source,id,mode:'selection',episodeIds:[episodes[0].id]}));
  assert.equal(done.status,'paused');
  assert.equal(done.pauseReason,'space');
  assert.equal(counter.probes,0);
});

test('空间暂停可自动续集，仅复核不取流，授权撤回、手动暂停、主动删除保持原状',options,async t=>{
  const {downloads,finish,counter,video}=await setup(t);
  const pause=async()=>{
    counter.free=video.length;
    const job=await finish(await downloads.create({source,id,mode:'selection',episodeIds:[episodes[0].id]}));
    assert.equal(job.pauseReason,'space');
    assert.match(job.error,/媒体库空间不足/);
    return job;
  };
  const one=await pause(),calls=counter.streams;
  assert.equal(await downloads.checkPausedSpace(),0);
  assert.equal(counter.streams,calls);
  await downloads.pause(one.id);
  counter.free=1e9;
  assert.equal(await downloads.checkPausedSpace(),0);
  assert.equal(downloads.get(one.id).pauseReason,'manual');
  await downloads.cancel(one.id);
  const two=await pause();
  counter.free=1e9;
  downloads.setOfflinePolicy({excluded:()=>true});
  assert.equal(await downloads.checkPausedSpace(),0);
  assert.equal(downloads.get(two.id).pauseReason,'space');
  downloads.setOfflinePolicy({});
  const scan=downloads.checkPausedSpace();
  assert.equal(downloads.checkPausedSpace(),scan);
  assert.equal(await scan,1);
  assert.equal((await finish(two)).status,'done');
  assert.equal(counter.reads,1);
  assert.equal(downloads.get(one.id).status,'canceled');
});

test('跨重启旧版 VVC 空间暂停按实际暂存和输出复核，重新授权，保留原任务与已下载分集',options,async t=>{
  const dataDir=await fs.mkdtemp(path.join(tmpdir(),'space-restart-'));
  const clip=path.join(dataDir,'sample.mp4');
  execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','color=s=64x96:r=12:d=1','-c:v','libx264','-movflags','+faststart',clip]);
  const original=await fs.readFile(clip),calls=[],events=[];
  let available=3*1024**2,allow=false,authorized=false;
  const options={dataDir,log(){},catalog:{detail:async()=>detail},
    onSpaceResume:(s,k)=>events.push([s,k]),mayResumeSpace:()=>allow,
    provider:{async stream(epId){
      const vvc=epId===episodes[1].id,video=vvc?vvcSample():original;
      calls.push(epId);
      return {codec:vvc?'vvc':'h264',quality:'1080p',total:video.length,chunk:async()=>video};
    }},
    measureStorage:async dir=>dir.startsWith(dataDir)?{device:'sata',freeBytes:10*1024**3}:
      {device:'tmp',totalBytes:650*1024**2,freeBytes:available},
    spawn(cmd,args,opts){
      // 仅替换单帧测试码流的解码，实际跑 FFmpeg 编码、probe、发布与索引。
      if(cmd.endsWith('ffmpeg')&&args.includes('vvc'))
        return spawn(cmd,['-v','error','-f','lavfi','-i','color=s=128x96:r=25','-frames:v','1','-c:v','libx264','-f','mp4',args.at(-1)],opts);
      return spawn(cmd,args,opts);
    }};
  let d=createDownloads(options);
  t.after(async()=>{await d.shutdown();await fs.rm(dataDir,{recursive:true,force:true,maxRetries:3});});
  await d.ready;
  d.setOfflinePolicy({minFreeGB:()=>2});
  const {id:job}=await d.create({source,id,mode:'all',merge:false});
  async function finish(){
    for(let n=0;n<600;n++){
      if(!d.active()&&!['running','queued'].includes(d.get(job).status))return d.get(job);
      await wait(10);
    }
    throw Error('任务未结束');
  }
  const blocked=await finish();
  assert.equal(blocked.pauseReason,'space');
  assert.match(blocked.error,/转码临时空间不足/);
  assert.equal(blocked.progress.done,1);
  const issue=d.offlineTasks()[0].spaceIssue;
  assert.equal(issue.index,1);
  assert.equal(issue.stage,true);
  assert.equal(issue.reserveBytes,32.5*1024**2);
  assert.equal(issue.freeBytes,available);
  await assert.rejects(d.resume(job),/转码临时空间不足/);
  await d.shutdown();
  const idx=path.join(dataDir,'downloads','tasks.json');
  const state=JSON.parse(await fs.readFile(idx));
  const row=state.tasks[0];
  const first=path.join(row.dir,row.episodes[0].file),stamp=await fs.stat(first);
  row.spaceIssue={stage:true,required:2*1024**3+issue.bytes};
  row.error='可用空间不足，请释放空间后继续';
  row.subscription=true;
  await fs.writeFile(idx,JSON.stringify(state));
  d=createDownloads({...options,deferQueueStart:true});
  d.setOfflinePolicy({minFreeGB:()=>2});
  d.setSubscriptionResume((s,i,grant,ids)=>authorized&&s===source&&i===id&&ids.length===1?ep=>ep===episodes[1].id:null);
  await d.ready;
  assert.equal(await d.checkPausedSpace(),0);
  d.startQueue();
  available=649*1024**2;
  assert.equal(await d.checkPausedSpace(),0);
  allow=true;
  assert.equal(await d.checkPausedSpace(),0);
  assert.equal(d.get(job).status,'paused');
  authorized=true;
  assert.equal(await d.checkPausedSpace(),1);
  const complete=await finish();
  assert.equal(complete.status,'done');
  assert.equal(complete.progress.done,2);
  assert.equal(complete.episodes[1].codec,'h264');
  assert.deepEqual(calls,[episodes[0].id,episodes[1].id,episodes[1].id]);
  assert.deepEqual(events,[[source,id]]);
  assert.equal((await fs.stat(first)).ino,stamp.ino);
  assert.deepEqual(await fs.readFile(first),original);
  assert.equal(d.offlineTasks()[0].spaceIssue,undefined);
});
