import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {episode,task,fixture} from './task-fixture.mjs';

test('A12 暂停另一季仅返回变动行，不重传 1000 个历史失败集，隐藏及分级切换不复用其他范围',async t=>{
  const archive=task(1,Array.from({length:1000},(_,n)=>episode(n,'failed')));
  const live=task(2,[episode(8,'pending')],{status:'queued',restoreQueued:true,subscription:false,seriesId:'second',dir:'other'});
  const {summary,downloads,http}=await fixture(t,[archive,live],[live.id]);
  const before=await summary('&patch=1');
  assert.equal(before.tasks.find(t=>t.id===archive.id).episodes.length,1000);
  await downloads.pause(live.id);
  const after=await summary('&patch=1&since='+before.revision);
  assert.equal(after.base,before.revision);
  assert.deepEqual(after.tasks.map(t=>t.id),[live.id]);
  assert.deepEqual([...after.order].sort(),[archive.id,live.id]);
  assert.ok(JSON.stringify(after).length<3000);
  assert.equal((await summary('&patch=1&since='+after.revision)).unchanged,true);
  const adult=await http('?view=tasks&adult=1&aggregate=1&patch=1&since='+before.revision);
  assert.equal(adult.base,undefined);
  assert.equal(adult.tasks.length,2);
  await downloads.hide(archive.id);
  const hidden=await summary('&patch=1&since='+after.revision);
  assert.deepEqual(hidden.order,[live.id]);assert.equal(hidden.tasks.length,0);
  const old=await summary('&patch=1&since=lost');
  assert.equal(old.base,undefined);assert.equal(old.tasks.length,1);
});

test('A12 只在基准相符时合并行，按服务端顺序移除旧任务，保留未变的对象引用',()=>{
  const app=readFileSync(new URL('../../web/app.js',import.meta.url),'utf8');
  const start=app.indexOf('function applyDownloadPatch(');
  assert.ok(start>0);
  const patch=runInNewContext('('+app.slice(start,app.indexOf('function refreshDownloads(',start)).trim()+')');
  const before=[{id:'1'},{id:'2'},{id:'3'}];
  const diff={base:'a',order:['3','2','5'],tasks:[{id:'5'},{id:'2',progress:5}]};
  const result=patch(before,'a',diff);
  assert.equal(result[0],before[2]);assert.equal(result[1].progress,5);assert.equal(result[2].id,'5');
  assert.equal(before[1].progress,undefined);
  assert.equal(patch(before,'b',diff),null);
  assert.equal(patch(before,'a',{...diff,order:['6']}),null);
});
