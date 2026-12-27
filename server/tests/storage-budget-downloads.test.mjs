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
      if(!['queued','running','merging'].includes(task.status)&&!downloads.active())return task;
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
  counter.stageFree=1024**3;
  const done=await finish(await downloads.create({source,id,mode:'selection',episodeIds:[episodes[0].id]}));
  assert.equal(done.status,'paused');
  assert.equal(done.pauseReason,'space');
  assert.equal(counter.probes,0);
});
