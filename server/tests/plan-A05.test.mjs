import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {fixture,task,episode} from './task-fixture.mjs';

test('A05.1 长季首次成功 994 集加补 6 集，按唯一分集返回一条摘要，保留旧接口和增量读取',async t=>{
  const original=task(1,Array.from({length:1000},(_,i)=>episode(i,i<994?'done':'failed')));
  const added=task(2,Array.from({length:6},(_,i)=>episode(994+i)));
  const {http,summary,dir}=await fixture(t,[original,added]);
  for(const ep of added.episodes)await fs.writeFile(path.join(dir,ep.file),'abc');
  const {tasks,revision}=await summary();
  assert.equal(tasks.length,1);
  const [row]=tasks;
  assert.equal(row.progress.total,1000);
  assert.equal(row.progress.done,1000);
  assert.equal(row.progress.failed,0);
  assert.equal(row.progress.percent,100);
  assert.equal(row.supplemented,6);
  assert.equal(row.processedAt,added.updatedAt);
  assert.equal(row.status,'done');
  assert.deepEqual(row.memberIds,[original.id,added.id]);
  assert.equal(row.episodes.length,0);
  assert.doesNotMatch(JSON.stringify(row),/unique-|\.mp4|\/Users\/|task-events-|timeline":/);
  assert.deepEqual(await summary('&since='+revision),{unchanged:true,revision});
  const legacy=await http('?view=tasks&adult=0');
  assert.equal(legacy.tasks.length,2);
  assert.equal(legacy.tasks.find(r=>r.id===original.id).progress.recovered,6);
  assert.equal((await http('')).tasks.length,2);
});

test('A05.2 七条旧失败保留，真正缺失跳到有权重试的原任务和原始 index，删除、排除及时生效',async t=>{
  const failures=Array.from({length:7},(_,n)=>task(n+1,[episode(41,'failed')]));
  const repaired=task(8,[episode(41)]);
  const newFailure=task(9,[episode(26,'failed')]);
  const {downloads,summary,dir}=await fixture(t,[...failures,repaired,newFailure]);
  const file=path.join(dir,'42.mp4');
  await fs.writeFile(file,'abc');
  const {tasks:[row]}=await summary();
  assert.equal(row.progress.total,2);
  assert.equal(row.progress.done,1);
  assert.equal(row.progress.failed,1);
  assert.deepEqual(row.episodes.map(e=>[e.taskId,e.index]),[[newFailure.id,26]]);
  assert.ok(failures.every(f=>downloads.get(f.id).status==='failed'));
  assert.equal(downloads.active(),0);
  await fs.unlink(file);
  const missing=await summary();
  assert.equal(missing.tasks[0].progress.done,0);
  assert.equal(missing.tasks[0].episodes.length,2);
  assert.equal(missing.tasks[0].episodes.find(e=>e.index===41).taskId,failures.at(-1).id);
  downloads.setOfflinePolicy({excluded:(_s,_id,e)=>e==='unique-41'});
  const [cleaned]=(await summary()).tasks;
  assert.equal(cleaned.progress.done,0);
  assert.equal(cleaned.progress.excluded,1);
  assert.deepEqual(cleaned.episodes.map(e=>e.index),[26]);
});

test('A05.3 归档与分集身份不明就单列，聚合行只把队列操作交给活跃子任务',async t=>{
  const base=task(1,[episode(1)]);
  const queued=(n,extra={})=>task(n,[episode(7,'pending')],{status:'queued',restoreQueued:true,subscription:false,...extra});
  const running=queued(2),other=queued(3,{seriesId:'other'});
  const isolated=[task(4,[episode(2)],{source:'other'}),task(5,[episode(2)],{dir:'other'}),
    task(6,[episode(2)],{library:{groupId:'verified',season:6}}),
    task(7,[episode(2)],{library:{groupId:'different',season:7}}),
    task(8,[episode(2)],{library:null}),task(9,[episode(2)],{library:null}),
    task(10,[{...episode(2),epId:''}]),task(11,[{...episode(2),provisional:true}]),
    task(12,[episode(2),episode(2)])];
  const {downloads,summary}=await fixture(t,[base,running,other,...isolated],[other.id,running.id]);
  const rows=(await summary()).tasks;
  assert.equal(rows.length,2+isolated.length);
  const row=rows.find(r=>r.id===running.id);
  assert.deepEqual(row.memberIds,[base.id,running.id]);
  assert.equal(row.queuePosition,2);
  await downloads.move(row.id,{direction:'position',targetId:other.id});
  assert.equal(downloads.get(running.id).queuePosition,1);
  await downloads.pause(row.id);
  assert.equal(downloads.get(running.id).status,'paused');
  await downloads.resume(row.id);
  assert.equal(downloads.get(running.id).queuePosition,2);
  await downloads.cancel(row.id);
  assert.equal(downloads.get(running.id).status,'canceled');
  assert.equal(downloads.get(other.id).status,'queued');
  assert.equal(downloads.get(base.id).status,'done');
});

test('A05.2 异季、异组、异目录和同名异源成功均不结案，同季活跃补集只压住自己的旧失败',async t=>{
  const failed=task(1,[episode(1,'failed'),episode(2,'failed')]);
  const unrelated=[task(2,[episode(1)],{source:'other'}),task(3,[episode(1)],{dir:'other'}),
    task(4,[episode(1)],{library:{groupId:'verified',season:6}}),
    task(5,[episode(1)],{library:{groupId:'different',season:7}})];
  const queued=task(6,[episode(2,'pending')],{status:'queued',restoreQueued:true,subscription:false});
  const {summary,dir}=await fixture(t,[failed,...unrelated,queued],[queued.id]);
  await fs.writeFile(path.join(dir,'2.mp4'),'abc');
  const rows=(await summary()).tasks;
  const row=rows.find(r=>r.id===queued.id);
  assert.equal(row.status,'queued');
  assert.equal(row.progress.done,0);
  assert.equal(row.progress.failed,1);
  assert.deepEqual(row.episodes.map(e=>[e.taskId,e.index]),[[failed.id,1]]);
});

test('A05.1 合并片和升级替换记录不能重复计数，升级失败不能冒充成功，查盘错误不发起重试',async()=>{
  const {taskGroups,groupSummary}=await import('../task-groups.mjs');
  const old=task(1,[episode(1),episode(2)]);
  const movie=task(2,[1,2].map(i=>({...episode(i),file:'',inMerged:true})),
    {mergeOnly:true,merged:{status:'done',file:'all.mp4',episodeIds:['unique-1','unique-2']}});
  const upgrade=task(3,[{...episode(2,'failed'),replaces:old.id}],{replacement:'upgrade'});
  const all=[old,movie,upgrade];
  for(const row of all){row.dir='/private/dir';row.progress={};}
  const [group]=taskGroups(all);
  assert.equal(group.length,3);
  const rows=new Map(all.map(r=>[r.id,r])),excluded=()=>false;
  const result=await groupSummary(group,{rows,excluded,verify:async()=>new Set(['unique-2'])});
  assert.equal(result.progress.total,2);
  assert.equal(result.progress.failed,1);
  assert.equal(result.retryTaskId,upgrade.id);
  const unknown=await groupSummary(group,{rows,excluded,verify:async()=>{throw Error('挂载异常');}});
  assert.equal(unknown.verificationPending,true);
  assert.equal(unknown.retryTaskId,null);
});

test('A05.2 轮询十五秒内不重扫，手刷、隐藏、事实版本、排除与超时均重新核验',async t=>{
  const first=task(1,[episode(0,'failed')]),added=task(2,[episode(0)],{title:'已隐藏标题'});
  const {downloads,dir,summary,timeline}=await fixture(t,[first,added]);
  const file=path.join(dir,'1.mp4');
  await fs.writeFile(file,'abc');
  const stat=fs.lstat;
  let calls=0;
  t.mock.method(fs,'lstat',async (p,...args)=>{if(p===file)calls++;return stat(p,...args);});
  const initial=await summary();
  assert.equal(calls,1);
  assert.ok((await summary('&since='+initial.revision)).unchanged);
  assert.equal(calls,1);
  await summary();
  assert.equal(calls,2);
  await downloads.hide(added.id);
  const current=await summary('&since='+initial.revision);
  assert.equal(calls,3);
  assert.deepEqual(current.tasks[0].memberIds,[first.id]);
  assert.equal(current.tasks[0].progress.done,1);
  assert.doesNotMatch(JSON.stringify(current),/已隐藏标题|dl-test-000002/);
  assert.doesNotMatch(JSON.stringify(await timeline(first.id)),/已隐藏标题|dl-test-000002/);
  const get=(since,facts)=>downloads.downloadSummary(since,false,null,facts,true);
  const changed=await get(current.revision,'version2');
  assert.equal(calls,5);
  assert.ok((await get(changed.revision,'version2')).unchanged);
  assert.equal(calls,5);
  const now=Date.now();
  t.mock.method(Date,'now',()=>now+16000);
  await fs.unlink(file);
  const missing=await get(changed.revision,'version2');
  assert.equal(calls,6);
  assert.equal(missing.tasks[0].progress.failed,1);
  downloads.setOfflinePolicy({excluded:()=>true});
  const removed=await get(missing.revision,'version2');
  assert.equal(removed.tasks[0].progress.excluded,1);
  assert.equal(removed.tasks[0].progress.failed,0);
});

test('A05.3 同季中断和取消保留各自的整条重试入口，未结束的分集不允许单集重试',async t=>{
  const a=task(1,[episode(1,'pending'),episode(2,'failed')],{status:'interrupted'});
  const b=task(2,[episode(4,'pending')],{status:'canceled'});
  const c=task(3,[episode(6,'failed')]);
  const {summary}=await fixture(t,[a,b,c]);
  const [row]=(await summary()).tasks;
  assert.equal(row.retryTaskId,null);
  assert.deepEqual(row.retryIds,[a.id,b.id,c.id]);
  assert.equal(row.episodes.find(e=>e.taskId===a.id).canRetry,false);
  assert.equal(row.episodes.find(e=>e.taskId===c.id).canRetry,true);
});

test('A05.2 异步文件核对期间分级变化，迟到的旧列表或时间线不能透出作品名称和任务标识',async t=>{
  const old=task(1,[episode(0,'failed')]),added=task(2,[episode(0)]);
  const {downloads,dir}=await fixture(t,[old,added]);
  const file=path.join(dir,'1.mp4');
  await fs.writeFile(file,'abc');
  let mature=false;
  const stat=fs.lstat;
  t.mock.method(fs,'lstat',async (p,...args)=>{if(p===file)mature=true;return stat(p,...args);});
  const scope={allow:false,known:()=>mature,marked:()=>false};
  const summary=()=>downloads.downloadSummary(null,false,scope,null,true);
  await assert.rejects(summary(),{code:'BUSY'});
  assert.deepEqual((await summary()).tasks,[]);
  mature=false;
  await assert.rejects(downloads.taskTimeline(added.id,scope),{code:'NOT_FOUND'});
});

test('A05.1 分集成功后其他任务合并失败仍提示合并异常，保留文件管理入口的独立状态',async t=>{
  const first=task(1,[episode(0)],{merge:true,merged:{status:'failed',error:'合并未通过校验'}});
  const added=task(2,[episode(1)]);
  const {summary}=await fixture(t,[first,added]);
  const {tasks}=await summary();
  assert.equal(tasks.length,1);
  const [row]=tasks;
  assert.equal(row.progress.done,2);
  assert.equal(row.progress.failed,0);
  assert.equal(row.progress.total,2);
  assert.equal(row.merged.status,'failed');
  assert.equal(row.merged.error,'合并未通过校验');
  assert.equal(row.retryTaskId,null);
});

for(const status of ['interrupted','canceled']){
  test('A05.3 '+status+' 混合分集保留真实状态，整任务重试只重排失败和未完成分集',async t=>{
    const original=task(1,[episode(0),episode(1,'failed'),episode(2,'pending')],{status,subscription:false});
    const {summary,downloads}=await fixture(t,[original]);
    const [row]=(await summary()).tasks;
    assert.equal(row.status,status);
    assert.equal(row.retryWhole,true);
    assert.equal(row.retryTaskId,original.id);
    assert.equal(row.episodes[0].canRetry,false);
    assert.equal(row.progress.done,1);
    assert.equal(row.progress.total,3);
    const queued=await downloads.retry(row.retryTaskId);
    assert.equal(queued.id,original.id);
    assert.deepEqual(queued.episodes.map(e=>e.status),['done','pending','pending']);
  });
  test('A05.2 '+status+' 的未开始分集也按同组文件核实，隐藏任务已补回不再提供重试',async t=>{
    const original=task(1,[episode(0),episode(1,'failed'),episode(2,'pending')],{status,subscription:false});
    const hidden=task(2,[episode(1),episode(2)],{hidden:true,title:'隐藏补集内容'});
    const {summary,dir}=await fixture(t,[original,hidden]);
    for(const ep of hidden.episodes)await fs.writeFile(path.join(dir,ep.file),'abc');
    const [row]=(await summary()).tasks;
    assert.equal(row.status,'done');
    assert.equal(row.progress.done,3);
    assert.equal(row.progress.failed,0);
    assert.equal(row.supplemented,2);
    assert.equal(row.retryTaskId,null);
    assert.doesNotMatch(JSON.stringify(row),/隐藏补集内容|dl-test-000002/);
  });
}

test('A05.3 全部分集成功后收尾失败仍是失败，不能重试已完成视频',async t=>{
  const original=task(1,[episode(0),episode(1)],{status:'failed',error:'档案异常',subscription:false});
  const {summary}=await fixture(t,[original]);
  const [row]=(await summary()).tasks;
  assert.equal(row.status,'failed');
  assert.equal(row.finalizationFailed,true);
  assert.equal(row.progress.done,2);
  assert.equal(row.progress.failed,0);
  assert.equal(row.retryTaskId,null);
  assert.match(row.error,/收尾|文件管理/);
});
