import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {openDb} from '../db.mjs';
import {createDownloads} from '../downloads.mjs';
import {createOffline} from '../offline.mjs';
import {createSubscriptions} from '../subscriptions.mjs';

const source='hongguo', ids=['a','b'];
const group=(seriesId='1',selection=ids)=>({source,seriesId,ids:selection,includeMerged:true});

// 隔离的临时库，第一季保留原集和独立合并任务，第二季仅剩同任务合并文件。
async function fixture(t,{shared=false,prior=false}={}){
  const dataDir=await fs.mkdtemp(path.join(tmpdir(),'offline-delete-'));
  const db=openDb(dataDir), state=path.join(dataDir,'downloads'), tasks=[];
  let offline,downloads;
  t.after(async()=>{offline?.stop();db.close();await fs.rm(dataDir,{recursive:true,force:true});});
  for(const season of ['1','2']){
    const dir=path.join(dataDir,'shorts',season);
    await fs.mkdir(dir,{recursive:true});
    const make=async file=>{
      await fs.writeFile(path.join(dir,file),file);
      const st=await fs.lstat(path.join(dir,file));
      return {status:'done',file,bytes:st.size,modified:st.mtimeMs};
    };
    const episodes=[];
    for(const [index,epId] of ids.entries())episodes.push({epId,index,number:index?149:147,name:index?'第149集·重逢':'第147集·归来',
      ...(season==='1'?await make(epId+'.mp4'):{file:'',status:'done',inMerged:true})});
    const merged=await make('movie.mp4');
    await fs.writeFile(path.join(dir,'notes.txt'),'manual');
    const task={source,dir,seriesId:season,status:'done',title:'测试',createdAt:1,id:'dl-s'+season+'-abcdef',episodes,merged};
    if(season==='1'){
      tasks.push({...task,id:'dl-merge-abcdef',mergeOnly:true,createdAt:2,
        episodes:episodes.map(ep=>({...ep,file:'',inMerged:true}))});
      task.merged={status:'none',file:''};
    }
    tasks.push(task);
  }
  if(prior){
    const old={...tasks[1],createdAt:0,id:'dl-old-abcdef',
      episodes:tasks[1].episodes.map(e=>({...e,modified:e.modified-5000}))};
    tasks.push(old);
  }
  if(shared)tasks.push({...tasks[0],id:'dl-other-abcdef',seriesId:'3'});
  await fs.mkdir(state,{recursive:true});
  await fs.writeFile(path.join(state,'tasks.json'),JSON.stringify({version:1,tasks}));
  async function load(){
    offline?.stop();
    downloads=createDownloads({dataDir,log(){}});
    await downloads.ready;
    offline=createOffline({dataDir,db,downloads,canManage:true});
  }
  await load();
  const act=(op,b,uid=0)=>offline.action(uid,op,b);
  return {
    progress:(id,pos)=>act('progress',{source,seriesId:'1',id,pos,dur:80}),
    async verifySubscription(){
      const catalog={detail:async(_,id)=>({source,id,builtin:true,subscriptionComplete:true,finished:true,
        title:'测试',totalEpisodes:2,episodes:ids.map(id=>({id}))})};
      let attempts=0;
      const block=()=>{attempts++;assert.fail('已主动清理的分集不应触发下载或合并');};
      const subscriptions=createSubscriptions({db,catalog,downloads:{...downloads,create:block,mergeSeries:block},canDownload:true});
      try{
        await subscriptions.save(0,{source,id:'1',mergeOnFinish:true,fillMissing:true,retryFailed:true});
        await subscriptions.check(0,source,'1');
        assert.equal(subscriptions.list(0)[0].status,'waiting');
        assert.equal(attempts,0);
      }finally{subscriptions.stop();}
    },
    preview:(groups,watchedOnly=false)=>act('preview',{groups,watchedOnly}),
    confirm:({token},uid)=>act('confirm',{token},uid),
    list:async(view)=>(await offline.list(0,{view})).items,
    inspect:id=>downloads.inspectSeries(source,id,{source,id,episodes:ids.map(id=>({id}))}),
    protect:keep=>act('protect',{source,seriesId:'2',keep}),
    contents:season=>fs.readdir(path.join(dataDir,'shorts',season)),
    file:(season,name)=>path.join(dataDir,'shorts',season,name),load
  };
}

test('删除单集保留长视频，按季删除不影响其他季，原有手工文件不动',async t=>{
  const f=await fixture(t);
  await f.progress('a',31);
  const one=await f.preview([{source,seriesId:'1',ids:['a']}]);
  assert.equal(one.mergedCount,0);
  assert.equal(one.count,1);
  await f.confirm(one);
  const shelf=(await f.list('shelf')).find(s=>s.seriesId==='1');
  assert.deepEqual(shelf.cleaned,[['a',147,'第147集·归来']]);
  assert.equal(shelf.resume.id,'a');
  assert.equal(shelf.resume.pos,31);
  assert.deepEqual((await f.contents('1')).sort(),['b.mp4','movie.mp4','notes.txt']);
  const plan=await f.preview([group('1',['b'])]);
  assert.equal(plan.mergedCount,1);
  assert.equal(plan.count,2);
  await f.confirm(plan);
  assert.deepEqual(await f.contents('1'),['notes.txt']);
  assert.deepEqual((await f.contents('2')).sort(),['movie.mp4','notes.txt']);
  assert((await f.list()).find(x=>x.seriesId==='2').merged);
});

test('跨季删除包含合并片独存的季，重启后不再列为可播，订阅巡检跳过已清理集',async t=>{
  const f=await fixture(t);
  const plan=await f.preview([group(),group('2',[])]);
  assert.equal(plan.count,4);
  assert.equal(plan.mergedCount,2);
  assert.equal(plan.bytes,28);
  await assert.rejects(f.confirm(plan,1),{code:'BAD_INPUT'});
  const result=await f.confirm(plan);
  assert.equal(result.mergedCount,2);
  await f.verifySubscription();
  await assert.rejects(f.confirm(plan),{code:'BAD_INPUT'});
  for(const restart of [false,true]){
    if(restart)await f.load();
    for(const id of ['1','2']){
      assert.deepEqual(await f.contents(id),['notes.txt']);
      const files=await f.inspect(id);
      assert.deepEqual(files.canceled,ids);
      assert.deepEqual(files.done,[]);
      assert(!files.merged);
    }
    const shelf=await f.list('shelf');
    assert.equal(shelf.length,2);
    for(const item of shelf){
      assert.deepEqual(item.cleaned,[['a',147,'第147集·归来'],['b',149,'第149集·重逢']]);
      assert.equal(item.gaps,0);
      assert.equal(item.bytes,0);
      assert(!item.merged);
      assert.equal(item.ready,0);
    }
    for(const item of await f.list()){
      assert(!item.merged);
      assert.deepEqual(item.episodes.map(ep=>ep.status),['cleaned','cleaned']);
      assert.deepEqual(item.episodes.map(ep=>ep.id),ids);
      assert.deepEqual(item.episodes.map(ep=>ep.number),[147,149]);
    }
  }
});

test('部分选择、受保护、已看清理、硬链接、确认前替换成片均不能误删整季',async t=>{
  const f=await fixture(t);
  const groups=[group(),group('2',[])];
  await assert.rejects(f.preview([group('1',['a'])]),{code:'BAD_INPUT'});
  await assert.rejects(f.preview(groups,true),{code:'BAD_INPUT'});
  const originalEpisode=f.file('1','a.mp4'),reference=f.file('1','link.mp4');
  await fs.link(originalEpisode,reference);
  await assert.rejects(f.preview(groups),/分集存在其他硬链接/);
  await fs.unlink(reference);
  const locked=await f.preview(groups);
  await f.protect(true);
  await assert.rejects(f.confirm(locked),{code:'BAD_INPUT'});
  await f.protect(false);
  const linked=await f.preview(groups);
  const original=f.file('2','movie.mp4'),copy=f.file('2','link.mp4');
  await fs.link(original,copy);
  await assert.rejects(f.confirm(linked),{code:'BAD_INPUT'});
  await fs.unlink(copy);
  const stale=await f.preview(groups);
  await fs.writeFile(original,'replaced');
  await assert.rejects(f.confirm(stale),{code:'BAD_INPUT'});
  assert.equal(await fs.readFile(original,'utf8'),'replaced');
  assert.deepEqual((await f.contents('1')).sort(),['a.mp4','b.mp4','movie.mp4','notes.txt']);
});

test('未选中的任务引用同一路径时拒绝删除，即使该文件没有硬链接',async t=>{
  const f=await fixture(t,{shared:true});
  await assert.rejects(f.preview([group()]),/其他任务引用/);
  assert.deepEqual((await f.contents('1')).sort(),['a.mp4','b.mp4','movie.mp4','notes.txt']);
});

test('补回同名分集的历史任务与现文件时间不符时，仅现有任务参与清理',async t=>{
  const f=await fixture(t,{prior:true});
  const plan=await f.preview([group()]);
  assert.equal(plan.count,3);
  await f.confirm(plan);
  assert.deepEqual(await f.contents('1'),['notes.txt']);
});
