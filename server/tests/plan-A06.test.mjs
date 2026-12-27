import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {fixture,task,episode} from './task-fixture.mjs';
import {createDownloads} from '../downloads.mjs';

test('A06.1 旧失败缺时间点标未知，补集保留双方 ID 与最终结果，重启不伪造新事件',async t=>{
  const failed=task(1,[episode(3,'failed')]);
  const repaired=task(2,[episode(3)]);
  const {downloads,timeline,options,dir}=await fixture(t,[failed,repaired]);
  await fs.writeFile(path.join(dir,'4.mp4'),'abc');
  const before=await timeline(repaired.id);
  const first=before.events.find(e=>e.taskId===failed.id&&e.kind==='failure');
  assert.equal(first.at,null);
  assert.equal(first.recoveredBy,repaired.id);
  assert.equal(before.events.find(e=>e.kind==='supplement').taskId,repaired.id);
  assert.ok(before.events.some(e=>e.kind==='result'&&e.taskId===repaired.id&&e.state==='done'));
  assert.equal(before.result.done,1);
  assert.equal(before.result.failed,0);
  await downloads.shutdown();
  const restarted=createDownloads(options);
  await restarted.ready;
  assert.deepEqual(await restarted.taskTimeline(failed.id),before);
  await restarted.shutdown();
});

test('A06.2 失败保存不发布，回执重放 100 次、时钟倒退与重启仍以提交版本为序',async()=>{
  const {createTaskEvents}=await import('../task-events.mjs');
  const emitted=[],ledger=createTaskEvents({onEvent:e=>emitted.push(e)});
  const row=task(1,[episode(0,'pending')],{status:'queued',dir:'/private/library'});
  const staged=ledger.prepare([row]);
  assert.deepEqual(ledger.timeline([row]),[]);
  assert.deepEqual(emitted,[]);
  // 丢弃一次未落盘候选，后续快照只提交一次。
  ledger.prepare([row]).commit();
  const commit=(status,episodeStatus,at)=>{
    row.status=status;
    row.updatedAt=at;
    row.episodes[0].status=episodeStatus;
    const snapshot=ledger.prepare([row]);
    snapshot.commit();
    return snapshot;
  };
  const late=commit('failed','failed',2000);
  commit('queued','pending',1800);
  const latest=commit('done','done',1700);
  for(let i=0;i<100;i++){late.commit();latest.commit();staged.commit();}
  const events=ledger.timeline([row]);
  assert.equal(events.filter(e=>e.kind==='failure').length,1);
  assert.equal(events.filter(e=>e.kind==='retry').length,1);
  assert.equal(events.filter(e=>e.kind==='verified').length,1);
  assert.equal(events.at(-1).state,'done');
  assert.equal(events.at(-1).attempt,2);
  assert.equal(new Set(events.map(e=>e.key)).size,events.length);
  assert.equal(emitted.length,events.length);
  const restarted=createTaskEvents({onEvent:e=>emitted.push(e)});
  restarted.restore([row],latest.state);
  restarted.prepare([row]).commit();
  assert.deepEqual(restarted.timeline([row]),events);
  assert.equal(emitted.length,events.length);
});

test('A06.3 资料待补与视频结果分开，时间线只允许结构化字段，隐藏与分级关闭不可旁读',async t=>{
  const secret='https://stream.invalid/play?token=private /Users/private/secret.mp4';
  const ready=task(1,[{...episode(18),name:secret,epId:secret}],{title:secret,mediaStatus:{state:'failed',
    missing:['分季 NFO','整剧海报',secret],message:secret,attempts:3}});
  const hidden=task(2,[episode(3)],{hidden:true});
  const restricted=task(3,[episode(4)],{seriesId:'adult',libraryData:{adult:true}});
  const {timeline,summary}=await fixture(t,[ready,hidden,restricted]);
  const result=await timeline(ready.id);
  assert.equal(result.result.done,1);
  assert.equal(result.result.failed,0);
  assert.equal(result.events.find(e=>e.kind==='metadata').state,'failed');
  assert.doesNotMatch(JSON.stringify(result),/https?:|secret|token|private|\/Users|\.mp4|task-events-/);
  const row=(await summary()).tasks[0];
  assert.equal(row.status,'done');
  assert.equal(row.mediaStatus.state,'failed');
  assert.deepEqual(row.memberIds,[ready.id]);
  assert.doesNotMatch(JSON.stringify(row),/https?:|secret|token|private|\/Users|\.mp4|task-events-/);
  await timeline(hidden.id,404);
  await timeline(restricted.id,404);
  await timeline(restricted.id,200,1);
});

test('A06.1/A06.2 真实入队保存失败零事件，逐集失败、重试、校验和提交后回调只各出现一次',async t=>{
  const {execFileSync}=await import('node:child_process');
  const {setTimeout:wait}=await import('node:timers/promises');
  const {readFileSync}=await import('node:fs');
  const log=[],calls=[],observed=[];
  const catalog={async detail(source,id){return {source,id,title:'回执样本',builtin:true,episodes:[{id:'ep',name:'第 1 集'}]};}};
  const provider={async stream(id){
    calls.push(id);
    if(calls.length===1)throw Error('源请求 https://private.invalid/t?token=secret');
    return {codec:'h264',quality:'1080p',total:bytes.length,chunk:async()=>bytes};
  }};
  const {downloads,state,dir,timeline}=await fixture(t,[],[],{catalog,provider,deferQueueStart:false,
    onEvent(e){
      log.push(e);
      observed.push(JSON.parse(readFileSync(state,'utf8')).taskEvents.version);
      if(e.kind==='verified')throw Error('模拟下游故障');
    }});
  const sample=path.join(dir,'fixture.mp4');
  execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','color=blue:s=64x96:d=0.3',
    '-c:v','libx264','-movflags','+faststart',sample]);
  const bytes=await fs.readFile(sample);
  const rename=fs.rename;
  fs.rename=async (from,to)=>{
    if(to===state)throw Object.assign(Error('模拟快照未提交'),{code:'ENOSPC'});
    return rename(from,to);
  };
  const create=()=>downloads.create({source:'hongguo',id:'stable'});
  try {await assert.rejects(create(),/模拟快照/);}
  finally {fs.rename=rename;}
  assert.deepEqual(log,[]);
  const first=await create();
  for(let n=0;n<500&&!log.some(e=>e.kind==='result'&&e.state==='failed');n++)await wait(10);
  assert.equal(downloads.get(first.id).status,'failed');
  await downloads.retry(first.id,{index:0});
  for(let n=0;n<500&&downloads.get(first.id).status!=='done';n++)await wait(10);
  await downloads.shutdown();
  const {events,result}=await timeline(first.id);
  for(const kind of ['download','failure','retry','verified'])assert.equal(events.filter(e=>e.kind===kind).length,1,kind);
  assert.ok(events.some(e=>e.kind==='result'&&e.attempt===2&&e.state==='done'));
  assert.deepEqual(events,log);
  assert.deepEqual(observed,events.map(e=>e.version));
  assert.equal(result.done,1);
  assert.doesNotMatch(JSON.stringify(events),/private|secret/);
  assert.deepEqual(calls,['ep','ep']);
});

test('A06.2 进度更新不产生逐集回执，重启基线及普通元数据巡检不新增消息',async()=>{
  const {createTaskEvents}=await import('../task-events.mjs');
  const emitted=[],ledger=createTaskEvents({onEvent:e=>emitted.push(e)});
  const row=task(1,Array.from({length:1000},(_,i)=>episode(i,'pending')),{status:'queued',dir:'/private/library'});
  ledger.prepare([row]).commit();
  row.status='running';
  for(const ep of row.episodes) {
    ep.status='done';
    ledger.prepare([row]).commit();
  }
  row.status='done';
  row.mediaStatus={state:'complete',attempts:0,checkedAt:3000};
  const last=ledger.prepare([row]);
  last.commit();
  assert.equal(emitted.filter(e=>e.kind==='verified').length,1);
  assert.equal(emitted.find(e=>e.kind==='verified').count,1000);
  assert.ok(JSON.stringify(last.state).length<500);
  const baseline=emitted.length;
  row.mediaStatus.checkedAt+=600000;
  ledger.prepare([row]).commit();
  assert.equal(emitted.length,baseline);
  const legacy=createTaskEvents({onEvent:e=>emitted.push(e)});
  legacy.restore([row]);
  assert.equal(legacy.prepare([row]).state,undefined);
  assert.equal(emitted.length,baseline);
});

test('A06.2 重启时同一提交内的乱序重复回执稳定去重，资料更新保留独立结果',async()=>{
  const {createTaskEvents}=await import('../task-events.mjs');
  const ledger=createTaskEvents();
  const row=task(1,[episode(3,'pending'),episode(4,'pending')],{status:'queued',dir:'/private/library'});
  ledger.prepare([row]).commit();
  row.status='done';
  row.episodes[0].status='done';
  row.episodes[1].status='failed';
  row.mediaStatus={state:'pending',attempts:0,checkedAt:1234};
  ledger.prepare([row]).commit();
  row.mediaStatus={state:'complete',attempts:1,checkedAt:1235};
  const end=ledger.prepare([row]);
  end.commit();
  const raw=structuredClone(end.state),tuples=raw.rows[row.id];
  raw.rows[row.id]=[...tuples,...tuples].reverse();
  const other=createTaskEvents();
  other.restore([row],raw);
  assert.deepEqual(other.timeline([row]),ledger.timeline([row]));
  assert.equal(ledger.timeline([row]).findLast(e=>e.kind==='result').state,'partial');
  assert.equal(ledger.timeline([row]).at(-1).state,'complete');
});

test('A06.2 旧任务已有新版本接管时仍能追溯首次成功，不把原记录误判成待保存',async()=>{
  const {createTaskEvents}=await import('../task-events.mjs');
  const ledger=createTaskEvents();
  const old=task(1,[episode(0)],{dir:'/private/library'});
  ledger.restore([old]);
  const fresh=task(2,[episode(0)],{dir:old.dir,replacement:'upgrade'});
  Object.assign(old.episodes[0],{superseded:true,file:''});
  ledger.prepare([old,fresh]).commit();
  assert.ok(ledger.matches([old,fresh]));
  assert.equal(ledger.timeline([old]).find(e=>e.kind==='result').count,1);
});

test('A06.3 附加时间线异常只停用时间线，原任务可查，原始回执保留并避免外泄',async t=>{
  const row=task(1,[episode(0)]);
  const {downloads,state,options}=await fixture(t,[row]);
  await downloads.shutdown();
  const snapshot=JSON.parse(await fs.readFile(state));
  snapshot.taskEvents={version:5,rows:{[row.id]:[[5,11,1,'metadata','https://private.invalid/?token=secret']]}};
  await fs.writeFile(state,JSON.stringify(snapshot));
  const report=[];
  const restored=createDownloads({...options,log:line=>report.push(line)});
  await restored.ready;
  assert.equal(restored.list().tasks.length,1);
  await assert.rejects(restored.taskTimeline(row.id),/时间线/);
  await restored.shutdown();
  assert.deepEqual(JSON.parse(await fs.readFile(state)).taskEvents,snapshot.taskEvents);
  assert.ok(report.length);
  assert.doesNotMatch(report.join(''),/https?:|private|secret|token/);
});

test('A06.3 聚合详情不透传源错误、凭据、路径和原始分集 ID，保留安全原因及真实重试目标',async t=>{
  const secret='https://stream.invalid/video.mp4?token=private Authorization: Bearer SENSITIVE /Users/private/secret.mp4';
  const original=task(1,[episode(0),{...episode(3,'failed'),epId:secret,name:secret,error:'ETIMEDOUT '+secret,fallback:secret},
    {...episode(5,'failed'),error:'EACCES: '+secret},{...episode(11,'failed'),error:secret}],{
    error:secret,cover:secret,merged:{status:'failed',error:secret,codec:secret},
    mediaStatus:{state:'failed',attempts:3,nextRetryAt:0,missing:['分季 NFO','整剧海报',secret],message:secret,debug:secret}});
  const {summary,downloads}=await fixture(t,[original]);
  const [row]=(await summary()).tasks;
  assert.doesNotMatch(JSON.stringify(row),/https?:|token|private|SENSITIVE|secret|\/Users|\.mp4|unique-|task-events-/);
  assert.ok(row.episodes.every(ep=>!Object.hasOwn(ep,'epId')));
  assert.deepEqual(row.episodes.map(ep=>[ep.name,ep.taskId,ep.index]),[
    ['第 4 集',original.id,3],['第 6 集',original.id,5],['第 12 集',original.id,11]]);
  assert.match(row.episodes[0].error,/超时/);
  assert.match(row.episodes[1].error,/权限/);
  assert.match(row.episodes[2].error,/重试/);
  assert.match(row.merged.error,/合并/);
  assert.match(row.mediaStatus.missing.join('、'),/分季 NFO、整剧海报/);
  assert.equal(row.mediaStatus.attempts,3);
  assert.equal(downloads.get(original.id).episodes[1].epId,secret,'展示投影不改动原始任务');
});

async function mergeFixture(t,{valid=false}={}){
  const {setTimeout:wait}=await import('node:timers/promises');
  const {execFileSync}=await import('node:child_process');
  const video=valid?execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','color=green:s=64x96:r=12:d=1',
    '-c:v','libx264','-movflags','frag_keyframe+empty_moov','-f','mp4','pipe:1']):Buffer.from('abc');
  const original=task(1,[0,1].map(i=>({...episode(i),bytes:video.length})),{source:'local'});
  const emitted=[];
  const f=await fixture(t,[original],[],{onEvent:event=>emitted.push(event)});
  for(const e of original.episodes)await fs.writeFile(path.join(f.dir,e.file),video);
  const detail={source:'local',id:original.seriesId,subscriptionComplete:true,finished:true,
    episodes:original.episodes.map(e=>({id:e.epId,name:e.name})),title:original.title};
  const run=f.downloads.mergeSeries(detail.source,detail.id,detail).then(result=>({result}),error=>({error}));
  for(let i=0;i<300&&!f.downloads.list().tasks.some(r=>r.mergeOnly);i++)await wait(5);
  const job=f.downloads.list().tasks.find(r=>r.mergeOnly);
  assert.ok(job,'独立合并任务已入队');
  return {...f,job,original,emitted,run,video};
}

test('A06.1 排队独立合并不影响旧时间线，取消后可查两条回执，重启没有临时输入和队列',async t=>{
  const {downloads,state,job,original,run,options}=await mergeFixture(t);
  const before=await downloads.taskTimeline(original.id);
  assert.ok(before.events.some(e=>e.taskId===original.id&&e.kind==='result'));
  await downloads.cancel(job.id);
  assert.equal((await run).error.canceled,true);
  const after=await downloads.taskTimeline(original.id);
  assert.deepEqual(after.events.filter(e=>e.taskId===job.id).map(e=>[e.kind,e.state]),[['merge',undefined],['result','canceled']]);
  const saved=JSON.parse(await fs.readFile(state));
  assert.deepEqual(saved.tasks.map(t=>t.id),[original.id]);
  assert.deepEqual(saved.queue,[]);
  assert.doesNotMatch(JSON.stringify(saved.taskEvents),/\.mp4|_inputs|unique-|task-events-/);
  await downloads.shutdown();
  const restored=createDownloads(options);
  await restored.ready;
  assert.deepEqual(restored.list().tasks.map(t=>t.id),[original.id]);
  assert.deepEqual(await restored.taskTimeline(original.id),after);
  await restored.shutdown();
});

test('A06.1 独立合并失败保留本季成功视频，并可追溯合并任务和结果',async t=>{
  const {downloads,job,original,run,dir,video}=await mergeFixture(t);
  downloads.startQueue();
  assert.match((await run).error?.message||'',/合并|探测/);
  const after=await downloads.taskTimeline(original.id);
  assert.deepEqual(after.events.filter(e=>e.taskId===job.id).map(e=>e.kind),['merge','result']);
  assert.equal(after.events.find(e=>e.taskId===job.id&&e.kind==='result').state,'mergeFailed');
  assert.equal(after.result.done,2);
  assert.equal(downloads.list().tasks.length,1);
  for(const e of original.episodes)assert.deepEqual(await fs.readFile(path.join(dir,e.file)),video);
});

test('A06.2 合并成功转为独立任务时不重复发布，重启只读同一组回执',async t=>{
  const {downloads,job,original,run,emitted,options}=await mergeFixture(t,{valid:true});
  downloads.startQueue();
  const completed=await run;
  assert.equal(completed.error,undefined);
  assert.equal(completed.result.merged.status,'done');
  const before=await downloads.taskTimeline(original.id);
  const selected=events=>events.filter(e=>e.taskId===job.id);
  assert.deepEqual(selected(before.events).map(e=>e.kind),['merge','result']);
  assert.deepEqual(selected(emitted),selected(before.events));
  await downloads.shutdown();
  const restored=createDownloads(options);
  await restored.ready;
  assert.deepEqual(await restored.taskTimeline(job.id),before);
  assert.deepEqual(selected(emitted),selected(before.events));
  await restored.shutdown();
});

test('A06.2 只有合并入队回执的中断现场，首次重启记一次中断，不重排临时任务',async()=>{
  const {createTaskEvents}=await import('../task-events.mjs');
  const owner=task(1,[episode(0),episode(1)],{dir:'/private/file'});
  const merge=task(2,[episode(0),episode(1)],{status:'queued',mergeOnly:true,
    _mergeOwner:owner.id,_inputs:['秘密目录 /private/file']});
  const ledger=createTaskEvents();
  ledger.restore([owner]);
  const queued=ledger.prepare([owner],[merge]);
  queued.commit();
  assert.doesNotMatch(JSON.stringify(queued.state),/private|秘密|_inputs|unique-|\.mp4/);
  const emitted=[];
  const restart=createTaskEvents({onEvent:e=>emitted.push(e)});
  restart.restore([owner],queued.state);
  const stopped=restart.prepare([owner]);
  assert.deepEqual(emitted,[]);
  stopped.commit();
  assert.equal(emitted.length,1);
  assert.equal(emitted[0].state,'interrupted');
  assert.equal(emitted[0].taskId,merge.id);
  const again=createTaskEvents({onEvent:e=>emitted.push(e)});
  again.restore([owner],stopped.state);
  again.prepare([owner]).commit();
  assert.equal(emitted.length,1);
  assert.deepEqual(again.timeline([owner]),restart.timeline([owner]));
});
