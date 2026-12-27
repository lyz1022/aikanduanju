import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, rm, unlink, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { createDownloads } from '../downloads.mjs';
import { createServer } from '../http.mjs';

const opts = { skip: spawnSync('ffmpeg', ['-version']).status !== 0 && '需要 FFmpeg', timeout: 15000 };

async function setup(t) {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'download-retry-'));
  t.after(() => rm(dataDir, { recursive:true, maxRetries:3, force:true }));
  const file = path.join(dataDir, 'sample.mp4');
  execFileSync('ffmpeg', ['-v','error','-f','lavfi','-i','color=green:s=64x96:d=0.4',
    '-c:v','libx264','-movflags','+faststart',file]);
  const bytes = await readFile(file);
  const episodes = ['a','b','c','d'].map((id,i) => ({id,name:'第'+(i+1)+'集'}));
  const catalog = { async detail(source,id) { return {source,id,builtin:true,title:'样本',episodes}; } };
  const failures = new Set(['b','d']);
  const calls = [];
  const provider = { async stream(id) {
    calls.push(id);
    if (failures.has(id)) throw Error('样本失败');
    return {codec:'h264',quality:'1080p',total:bytes.length,chunk:async()=>bytes};
  }};
  const m = createDownloads({dataDir,catalog,provider,log(){}});
  await m.ready;
  const server = createServer({provider,catalog,downloads:m,sources:{},token:'example',webDir:process.cwd()});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>server.close());
  const base = 'http://127.0.0.1:'+server.address().port;
  const http = (suffix='',body) => fetch(base+'/api/downloads'+suffix,{
    method:body === undefined?'GET':'POST',headers:{authorization:'Bearer example',origin:base,'content-type':'application/json'},
    body:body === undefined?undefined:JSON.stringify(body),
  });
  const finish = async id => {
    for (let i=0;i<600;i++) {
      const task = m.get(id);
      if (!['queued','running','merging'].includes(task.status)) return task;
      await wait(10);
    }
    throw Error('任务未结束');
  };
  const save = async (episodeIds, options={}) => {
    const job = await m.create({source:'hongguo',id:'abc',mode:'selection',episodeIds,quality:'best',...options});
    return finish(job.id);
  };
  return {m,save,finish,http,failures,calls,dataDir};
}

test('同季先部分成功后自动重试全失败，再从原任务补齐，旧记录标记恢复，不重复、不抢文件',opts,async t=>{
  const {m,save,finish,http,failures,calls,dataDir}=await setup(t);
  const main=await save(['a','b','c','d'],{subscription:true});
  assert.equal(main.status,'done');
  assert.equal(main.progress.failed,2);
  const repeats=[];
  for(let i=0;i<3;i++) repeats.push(await save(['b','d'],{subscription:true}));
  assert.ok(repeats.every(task=>task.status==='failed'));
  failures.clear();calls.length=0;
  const response=await http('/'+main.id+'/retry',{});
  assert.equal(response.status,200);
  assert.equal((await response.json()).id,main.id);
  await assert.rejects(m.retry(repeats[0].id),{code:'BUSY'});
  const result=await finish(main.id);
  assert.equal(result.progress.done,4);
  assert.deepEqual(calls,['b','d']);
  const list=(await (await http()).json()).tasks;
  assert.equal(list.length,4);
  const recovered=list.filter(task=>task.id!==main.id);
  for (const r of recovered) {
    assert.equal(r.subscription,true);
    assert.equal(r.progress.failed,2);
    assert.equal(r.progress.recovered,2);
    assert.ok(r.episodes.every(ep=>ep.recovered && !ep.file));
    await assert.rejects(m.retry(r.id),/已由其他任务补齐/);
  }
  await m.remove(repeats[0].id);
  assert.equal((await m.localEpisodes('hongguo','abc')).items.length,4);
  const persisted=JSON.parse(await readFile(path.join(dataDir,'downloads/tasks.json'),'utf8'));
  const owner=persisted.tasks.find(t=>t.id===main.id);
  await unlink(path.join(owner.dir,owner.episodes.find(ep=>ep.epId==='d').file));
  const retry='/'+repeats[1].id;
  assert.equal((await (await http(retry)).json()).progress.recovered,1);
  calls.length=0;
  assert.equal((await http(retry+'/retry',{})).status,200);
  await finish(repeats[1].id);
  assert.deepEqual(calls,['d']);
  assert.equal((await m.localEpisodes('hongguo','abc')).items.length,4);
});

test('手动单集按原 index 重试，成功集、越界和无效参数不会重下；不合并缺集的长片',opts,async t=>{
  const {m,save,finish,http,failures,calls}=await setup(t);
  const partial=await save(['a','b','c','d'],{merge:true});
  assert.equal(partial.merged.status,'none');
  failures.clear();calls.length=0;
  const url='/'+partial.id+'/retry';
  for (const index of [0,2,4,'1',false,-1,null]) assert.equal((await http(url,{index})).status,400);
  assert.deepEqual(calls,[]);
  assert.equal((await http(url,{index:3})).status,200);
  const current=await finish(partial.id);
  assert.equal(current.merged.status,'none');
  assert.equal(current.progress.failed,1);
  assert.deepEqual(calls,['d']);
  assert.equal((await http(url,{index:1})).status,200);
  const final=await finish(partial.id);
  assert.equal(final.progress.done,4);
  assert.equal(final.merged.status,'done');
  assert.deepEqual(calls,['d','b']);
  await assert.rejects(m.retry(partial.id),{code:'BAD_INPUT'});
});

test('选集任务单集重试只接受稳定原始索引，其他任务已补齐时拒绝重复',opts,async t=>{
  const {m,save,finish,http,failures,calls}=await setup(t);
  const task=await save(['b','d']);
  failures.clear();
  await save(['b']);
  calls.length=0;
  await assert.rejects(m.retry(task.id,{index:0}),{code:'BAD_INPUT'});
  await assert.rejects(m.retry(task.id,{index:1}),/已由其他任务补齐/);
  await m.retry(task.id,{index:3});
  await finish(task.id);
  assert.deepEqual(calls,['d']);
  const visible=await (await http('/'+task.id)).json();
  assert.equal(visible.progress.recovered,1);
  assert.equal(visible.progress.done,1);
});

test('旧版已有部分合并长片时，补单集不替换长片或误删文件，也不会把旧长片当整季',opts,async t=>{
  const {save,dataDir,m:initial}=await setup(t);
  const main=await save(['a','b','c','d'],{merge:true});
  // 任务状态先于最后一次异步落盘更新。写入旧版样本前，等待存盘队列排空。
  await initial.withOfflineLock('hongguo','abc',({save})=>save());
  const state=path.join(dataDir,'downloads','tasks.json');
  const doc=JSON.parse(await readFile(state,'utf8'));
  const original=doc.tasks.find(x=>x.id===main.id);
  const preserved=path.join(main.dir,'old.mp4');
  await writeFile(preserved,'legacy');
  original.merged={status:'done',file:'old.mp4',bytes:6};
  original.keepEpisodes=false;
  await writeFile(state,JSON.stringify(doc));
  const bytes=await readFile(path.join(dataDir,'sample.mp4'));
  const provider={stream:async()=>({codec:'h264',quality:'1080p',total:bytes.length,chunk:async()=>bytes})};
  const m=createDownloads({dataDir,catalog:{},provider,log(){}});
  await m.ready;
  await m.retry(main.id);
  while(['queued','running','merging'].includes(m.get(main.id).status)) await wait(5);
  const current=m.get(main.id);
  assert.equal(current.progress.done,4);
  assert.ok(current.episodes.every(e=>e.file));
  assert.equal(await readFile(preserved,'utf8'),'legacy');
  const episodes=current.episodes.map(e=>({id:e.epId}));
  assert.equal((await m.inspectSeries('hongguo','abc',{episodes})).merged,false);
});

test('下载面板只传待重试分集，保留原始索引、重试关系及核验后的补齐状态',opts,async t=>{
  const {m,save,finish,http,failures,dataDir}=await setup(t);
  const main=await save(['a','b','c','d'],{subscription:true});
  const retry=await save(['b','d'],{subscription:true});
  const get=async since=>{
    const response=await http('?view=tasks'+(since?'&since='+since:''));
    assert.equal(response.status,200);
    assert.equal(response.headers.get('cache-control'),'no-store');
    if(!since)assert.equal(response.headers.get('content-encoding'),'gzip');
    return response.json();
  };
  const first=await get();
  assert.equal(first.tasks.length,2);
  const task=first.tasks.find(t=>t.id===main.id);
  assert(task.summary);
  assert.equal(task.progress.total,4);
  assert.equal(task.progress.done,2);
  assert.deepEqual(task.episodes.map(e=>e.index),[1,3]);
  assert.equal(first.tasks.find(t=>t.id===retry.id).retryOf,main.id);
  assert.match(task.cover,new RegExp('^/api/offline/poster/'+main.id+'[?]v=[1-9][0-9]*$'));
  const unchanged=await get(first.revision);
  assert.deepEqual(unchanged,{revision:first.revision,unchanged:true});
  const groups=await (await http('?view=groups')).json();
  assert.deepEqual(groups.tasks[0].library,main.library);
  assert(groups.tasks.every(t=>!t.episodes&&!t.dir));
  const group=groups.tasks.find(t=>t.id===main.id);
  assert.equal(group.status,task.status);
  assert.equal(group.subscription,true);
  assert.equal(group.localCover,task.cover);
  assert.equal(group.mergeOnly,false);
  assert.equal(group.replacement,false);
  assert.deepEqual(group.progress,{failed:2});
  failures.clear();
  assert.equal((await http('/'+main.id+'/retry',{})).status,200);
  await finish(main.id);
  const next=await get(first.revision);
  assert.notEqual(first.revision,next.revision);
  assert(next.tasks.every(t=>!t.episodes.length));
  assert.equal(next.tasks.find(t=>t.id===retry.id).progress.recovered,2);
  assert.equal(next.tasks.find(t=>t.id===retry.id).retryOf,'');
  const original=await (await http()).json();
  assert.equal(original.tasks.find(t=>t.id===main.id).episodes.length,4);
  const persisted=JSON.parse(await readFile(path.join(dataDir,'downloads/tasks.json'),'utf8'));
  const owner=persisted.tasks.find(t=>t.id===main.id);
  await unlink(path.join(owner.dir,owner.episodes.find(e=>e.epId==='d').file));
  const changed=(await get()).tasks.find(t=>t.id===retry.id);
  assert.equal(changed.progress.recovered,1);
  assert.deepEqual(changed.episodes.map(ep=>ep.epId),['d']);
  await m.hide(main.id);
  const remaining=await get(next.revision);
  assert.equal(remaining.tasks.length,1);
  assert.equal(remaining.tasks[0].retryOf,'');
  assert.equal((await (await http('?view=groups')).json()).tasks.length,1);
  const hidden=await (await http('?view=hidden')).json();
  assert.deepEqual(hidden.tasks.map(t=>t.id),[main.id]);
  assert.equal(hidden.tasks[0].hidden,true);
  assert.equal((await http('/'+main.id+'/unhide',{})).status,200);
  assert.equal((await (await http('?view=hidden')).json()).tasks.length,0);
  const restored=await get(remaining.revision);
  assert.equal(restored.tasks.length,2);
  assert.equal(restored.tasks.find(t=>t.id===main.id).progress.done,4);
});
