import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {fixture,task,episode} from './task-fixture.mjs';

const request={source:'hongguo',id:'stable',mode:'all',merge:false};
const select=(...n)=>({...request,mode:'selection',episodeIds:n.map(i=>'unique-'+i)});
const ids=result=>result.episodes.map(e=>e.epId);
const manual=(n,eps,extra={})=>task(n,eps,{subscription:false,...extra});
async function setup(t,rows,n=3){
  const detail={...request,title:'复用样本',totalEpisodes:n,finished:true,
    episodes:Array.from({length:n},(_,i)=>({id:'unique-'+i,name:'第 '+(i+1)+' 集'}))};
  const catalog={detail:async()=>detail};
  const x=await fixture(t,rows,[],{catalog});
  for(const row of rows)for(const e of row.episodes)if(e.status==='done'&&e.file)
    await fs.writeFile(row.dir+'/'+e.file,'abc');
  return {...x,catalog,detail,d:x.downloads};
}

test('单集、按位置选集和跨任务全部命中只返回所选的已核实分集，不改变原任务和索引',async t=>{
  const a=manual(1,[episode(0),{...episode(2),error:'private',fallback:'private'}]);
  const b=task(2,[episode(1)],{libraryData:{adult:true}});
  const {d,state}=await setup(t,[a,b]);
  const before=await fs.readFile(state),tasks=d.list();
  const all=await d.create(request);
  assert.equal(all.reused,true);
  assert.equal(all.adult,true);
  assert.equal(all.status,'done');
  assert.deepEqual(ids(all),select(0,1,2).episodeIds);
  assert.deepEqual(all.reusedTaskIds,[a.id,b.id]);
  assert.equal(all.progress.done,3);
  assert.equal(all.progress.total,3);
  assert.equal(all.progress.percent,100);
  assert.equal(all.episodes[1].file,'/api/downloads/'+b.id+'/episodes/1');
  for(const body of [select(2),{...request,mode:'episodes',episodes:[2]}]){
    const one=await d.create(body);
    assert.equal(one.reused,true);
    assert.deepEqual(ids(one),select(2).episodeIds);
    assert.equal(one.id,a.id);
    assert.equal(one.progress.total,1);
    assert.doesNotMatch(JSON.stringify(one),/task-events-|unique-0|unique-1|private/);
  }
  assert.deepEqual(d.list(),tasks);
  assert.deepEqual(await fs.readFile(state),before);
});

test('并发请求只创建一个实体任务，补选只追加未登记分集，已有分集始终单独返回',async t=>{
  const a=manual(1,[episode(0)]);
  const {d,state}=await setup(t,[a]);
  const jobs=await Promise.all(Array.from({length:5},()=>d.create(select(0,1))));
  assert.equal(new Set(jobs.map(j=>j.id)).size,1);
  assert.equal(jobs.filter(j=>j.reused).length,4);
  assert.deepEqual(jobs.find(j=>!j.reused).reusedTaskIds,[a.id]);
  assert(jobs.every(j=>j.status==='queued'));
  assert.deepEqual(ids(d.get(jobs[0].id)),select(1).episodeIds);
  const another=await d.create(select(0));
  assert.equal(another.id,a.id);
  assert.equal(another.reused,true);
  assert.equal(another.status,'done');
  const added=await d.create(request);
  assert.equal(added.id,jobs[0].id);
  assert.equal(added.appended,true);
  assert.deepEqual(added.reusedTaskIds,[a.id]);
  assert.deepEqual(ids(added),select(1,2).episodeIds);
  assert.equal(d.list().tasks.length,2);
  assert.doesNotMatch(await fs.readFile(state,'utf8'),/"(reusedTaskIds|appended|reused)"/);
});

test('同名跨平台、跨剧号、丢失、长度或时间变化、未完成及已替换文件均不复用',async t=>{
  const a=manual(1,[episode(0),episode(1),{...episode(2),modified:1},
    {...episode(3),superseded:true},episode(4,'failed')]);
  const wrong=manual(2,[episode(5)],{source:'other',dir:'wrong'});
  const another=manual(3,[episode(6)],{seriesId:'other',dir:'another'});
  const {dir,d}=await setup(t,[a,wrong,another],7);
  await fs.unlink(dir+'/1.mp4');
  await fs.truncate(dir+'/2.mp4',2);
  await fs.writeFile(dir+'/5.mp4','abc');
  const result=await d.create(request);
  assert.equal(result.status,'queued');
  assert.deepEqual(ids(result),select(0,1,2,3,4,5,6).episodeIds);
});

test('目录不可用、不完整、归属错误、重复和待改名均不得伪造完整回执',async t=>{
  const a=manual(1,[episode(0),episode(1),episode(2)]);
  const {d,catalog,detail}=await setup(t,[a]);
  catalog.detail=async()=>{throw new Error('离线');};
  await assert.rejects(d.create(request),/离线/);
  catalog.detail=async()=>null;
  await assert.rejects(d.create(request),{code:'NOT_FOUND'});
  for(const patch of [{episodes:[]},{id:'other'},{source:'other'},{gapLabel:'第 4 集暂缺'},
    {numberConflict:true},{countDisputed:true},{directoryPending:true},{provisional:true},{totalEpisodes:4},
    {episodes:[detail.episodes[0],detail.episodes[0]]},
    {episodes:detail.episodes.map((e,i)=>({...e,name:'第 '+(3-i)+' 集'}))}]){
    catalog.detail=async()=>({...detail,...patch});
    await assert.rejects(d.create(request),{code:/BAD_INPUT|PROTECTED|NOT_FOUND/});
  }
  assert.equal(d.list().tasks.length,1);
});

test('手动排除、原补集和订阅仍按既有保护处理',async t=>{
  const a=manual(1,[episode(0),episode(1)]);
  const {d,detail}=await setup(t,[a],2);
  await assert.rejects(d.create({...request,mode:'missing'}),/已齐全/);
  await assert.rejects(d.create({...select(0),subscription:true,subscriptionDetail:detail}),/已下载/);
  d.setOfflinePolicy({excluded:(_source,_id,epId)=>epId==='unique-1'});
  await assert.rejects(d.create(request),/主动清理/);
  assert.equal((await d.create(select(0))).reused,true);
  assert.equal(d.list().tasks.length,1);
});

test('同一文件多集认领、重复索引和收尾失败不能生成完成回执',async t=>{
  for(const a of [
    manual(1,[episode(0),{...episode(1),file:'1.mp4'}]),
    manual(2,[episode(0),{...episode(1),index:0}]),
    manual(3,[episode(0),episode(1)],{status:'failed'}),
  ]){
    const {d}=await setup(t,[a],2);
    await assert.rejects(d.create(request),{code:'PROTECTED'});
    assert.equal(d.list().tasks.length,1);
  }
});

test('仅有合并电影时不把长片当成可单独播放的分集',async t=>{
  const a=manual(1,[0,1].map(i=>({...episode(i),inMerged:true,file:''})),
    {merge:true,keepEpisodes:false,merged:{status:'done',file:'film.mp4',bytes:3}});
  const {d,dir}=await setup(t,[a],2);
  await fs.writeFile(dir+'/film.mp4','abc');
  await assert.rejects(d.create(select(0)),{code:'PROTECTED'});
  assert.equal(d.list().tasks.length,1);
});
