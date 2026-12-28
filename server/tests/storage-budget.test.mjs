import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {volumeBudget,estimateStorage,createStorageGuard} from '../storage-budget.mjs';

const GiB=1024**3;
const range=(min,max=min)=>({min,max});
const source='hongguo',id='season';

test('A11.1 已写入和回收区已计入可用量，按新增上下界反向计算余额',()=>{
  const row=volumeBudget({freeBytes:186*GiB,queued:range(42*GiB),addition:range(30*GiB,38*GiB),
    recycleBytes:22*GiB,mergePeak:range(8*GiB),transcodePeak:range(GiB,2*GiB),reserveBytes:2*GiB});
  assert.deepEqual(row.balance,range(106*GiB,114*GiB));
  assert.deepEqual(row.remaining,range(94*GiB,103*GiB));
  assert.equal(row.recycleBytes,22*GiB);
  assert.equal(row.insufficient,false);
  assert.equal(volumeBudget({freeBytes:10,addition:null}).remaining,null);
  assert.equal(volumeBudget({freeBytes:10,addition:null,queued:range(11)}).insufficient,true);
  assert.equal(volumeBudget({freeBytes:10,mergePeak:range(8,10)}).insufficient,true);
});

async function fixture(t,n=10){
  const dataRoot=await fs.mkdtemp(path.join(tmpdir(),'budget-'));
  t.after(()=>fs.rm(dataRoot,{recursive:true,force:true,maxRetries:3}));
  const rootDir=path.join(dataRoot,'media'),stageRoot=path.join(dataRoot,'stage');
  await fs.mkdir(rootDir);await fs.mkdir(stageRoot);
  const episodes=[];
  async function add(i,flags={},link){
    const file=i+'.mp4',target=path.join(rootDir,file);
    if(link)await fs.link(path.join(rootDir,link),target);
    else await fs.writeFile(target,Buffer.alloc(100+i));
    const st=await fs.stat(target);
    const ep={epId:'e'+i,status:'done',file,bytes:st.size,modified:st.mtimeMs,
      codec:'h264',quality:'1080p',width:1080,height:1920,duration:69,...flags};
    episodes.push(ep);
    return ep;
  }
  for(let i=0;i<n;i++)await add(i);
  const task={id:'job',source,seriesId:id,dir:rootDir,status:'done',quality:'best',episodes};
  const tasks=[task],request={source,id,quality:'best',operation:'download',ids:['a','b']};
  const policy={minFreeGB:()=>2};
  const measure=async file=>({device:file===rootDir?'disk1':'disk2',freeBytes:(file===rootDir?186:32)*GiB});
  const options={rootDir,stageRoot,dataRoot,tasks,policy,request,measure};
  const estimate=extra=>estimateStorage({...options,...extra});
  return {task,tasks,add,rootDir,stageRoot,request,estimate};
}
test('A11.2 九份文件加硬链接、重复分集、失败、已替换、异类和改过的文件仍为未知',async t=>{
  const {task,add,rootDir,estimate}=await fixture(t,9);
  await add(10,{},'0.mp4');
  await add(11,{epId:'e0'});
  await add(12,{status:'failed'});
  await add(13,{superseded:true});
  await add(14,{inMerged:true});
  await add(15,{modified:1});
  await add(16,{bytes:12345});
  await add(17,{file:'../escape.mp4'});
  await add(18,{duration:0});
  const other=await add(19);
  await fs.unlink(path.join(rootDir,other.file));
  await fs.symlink(path.join(rootDir,'0.mp4'),path.join(rootDir,other.file));
  const result=await estimate();
  assert.equal(result.volumes[0].addition,null);
  assert.equal(result.volumes[0].remaining,null);
  assert.equal(JSON.stringify(result).includes(rootDir),false);
  assert.equal(JSON.stringify(result).includes(task.id),false);
  await add(20);
  assert.deepEqual((await estimate()).volumes[0].addition,range(200,240));
});
test('A11.2 只在同来源、同季、同请求档和一致的实测编码、画质及时长区间内估算',async t=>{
  const {task,request,estimate}=await fixture(t);
  for(const change of [{source:'another'},{id:'another'},{quality:'720p'},{operation:'upgrade'}]){
    const result=await estimate({request:{...request,...change}});
    assert.equal(result.volumes[0].addition,null);
  }
  for(const [field,value] of [['codec','hevc'],['quality','720p'],['width',720],['duration',140]]){
    const ep=task.episodes.at(-1),old=ep[field];ep[field]=value;
    assert.equal((await estimate()).volumes[0].addition,null,field);ep[field]=old;
  }
  const rows=(await estimate({request:{...request,operation:'subscription',additional:null}})).volumes;
  assert.equal(rows[0].addition,null);
  assert.equal(rows[0].remaining,null);
});
test('A11.1 分卷计入未写入部分，跳过已存在、已入队、手动排除，合并和串行暂存峰值分别核算',async t=>{
  const {task,tasks,rootDir,request,estimate}=await fixture(t);
  for(const ep of task.episodes)ep.stageBytes=50;
  tasks.push({...task,id:'active',status:'running',merge:true,episodes:[
    {epId:'active',status:'running',total:125,bytes:25,codec:'h264'},
    {epId:'queued',status:'pending'},
  ]});
  const policy={minFreeGB:()=>2,excluded:(_s,_i,e)=>e==='skip'};
  const result=await estimate({policy,request:{...request,merge:true,ids:['e1','active','queued','a','b','skip']}});
  assert.equal(result.volumes.length,2);
  const [media,stage]=result.volumes;
  assert.deepEqual(media.roles,['media']);
  assert.equal(media.reserveBytes,2*GiB);
  assert.deepEqual(media.queued,range(200,209));
  assert.deepEqual(media.addition,range(200,218));
  assert.deepEqual(media.mergePeak,range(425,452));
  assert.deepEqual(media.transcodePeak,range(0));
  assert.deepEqual(stage.roles,['data','stage']);
  assert.deepEqual(stage.transcodePeak,range(50));
  assert.equal(stage.reserveBytes,64*1024**2);
  assert.deepEqual(stage.remaining,range(32*GiB-64*1024**2-50));
  assert.equal(media.freeBytes,186*GiB);
  assert.equal(task.dir,rootDir);
});
test('A11.1 同一设备只列一行，保留量取最大值，同卷回收区按实体去重且不再扣除',async t=>{
  const {task,tasks,rootDir,request,estimate}=await fixture(t);
  const file=path.join(rootDir,'0.mp4'),alias=path.join(rootDir,'alias.mp4');
  await fs.link(file,alias);
  tasks.push({...task,seriesId:'other',id:'merge',status:'merging',merge:true,
    merged:{status:'running',bytes:500},episodes:task.episodes.slice()});
  const result=await estimate({request:{...request,operation:'merge',ids:task.episodes.map(e=>e.epId)},
    recycle:[file,alias],policy:{minFreeGB:(_s,i)=>i===id?2:3},measure:async()=>({device:'one',freeBytes:10*GiB})});
  assert.equal(result.volumes.length,1);
  const [row]=result.volumes;
  assert.deepEqual(row.roles,['media','data','stage']);
  assert.equal(row.reserveBytes,3*GiB);
  assert.equal(row.recycleBytes,100);
  assert.deepEqual(row.addition,range(0));
  assert.deepEqual(row.mergePeak,range(1045+545));
  assert.deepEqual(row.remaining,range(7*GiB-1590));
});
test('A11.2 读不到卷时不报告可用量，不创建暂存目录，不接受任意客户端路径和大小',async t=>{
  const {stageRoot,request,estimate}=await fixture(t,0);
  await fs.rmdir(stageRoot);
  const broken=await estimate({request:{...request,dir:'/tmp',bytes:1234},measure:async()=>{throw Error('no disk');}});
  assert.equal(broken.volumes[0].freeBytes,null);
  assert.equal(broken.volumes[0].remaining,null);
  const real=await estimate({measure:undefined});
  assert.ok(real.volumes[0].freeBytes>0);
  assert.equal(real.volumes[0].addition,null);
  await assert.rejects(fs.access(stageRoot),{code:'ENOENT'});
  await assert.rejects(estimate({request:{...request,ids:['x','x']}}),{code:'BAD_INPUT'});
  await assert.rejects(estimate({request:{...request,operation:'remove'}}),{code:'BAD_INPUT'});
});
test('A11.3 并发复核真实空间，按设备隔离，只预占尚未写入的字节，无法测量时禁止开始',async()=>{
  let freeBytes=100;
  const guard=createStorageGuard(async dir=>({device:dir==='stage'?2:1,freeBytes}));
  const a={},b={};
  const claim=(owner,bytes,dir='media')=>guard.check(dir,{owner,bytes,reserveBytes:10,hold:true});
  const result=await Promise.allSettled([claim(a,60),claim(b,30,'media-2')]);
  assert.deepEqual(result.map(x=>x.status),['fulfilled','rejected']);
  assert.equal(result[1].reason.code,'ENOSPC');
  await claim(b,30,'stage');guard.release(b);
  freeBytes=50;guard.written(a,50);
  await claim(b,29);
  guard.release(a);guard.release(b);
  await assert.rejects(claim(a,40),{code:'ENOSPC'});
  freeBytes=120;await claim(a,75);guard.release(a);
  freeBytes=NaN;await assert.rejects(claim(b,1));
});
test('A11.1 两个同时合并的任务各算未写入成片，重复预览不能对同一份合并再扣一次',async t=>{
  const {task,tasks,estimate}=await fixture(t);
  tasks.push({...task,id:'merge1',status:'merging',merge:true,merged:{status:'running',bytes:100}},
    {...task,seriesId:'other',id:'merge2',status:'merging',merge:true,merged:{status:'running',bytes:200}});
  const request={source,id,operation:'merge',ids:task.episodes.map(ep=>ep.epId)};
  const media=(await estimate({request})).volumes[0];
  assert.deepEqual(media.mergePeak,range(1045-100+1045-200));
  assert.deepEqual(media.remaining,range(184*GiB-1790));
});
test('A11.1 升级仅使用同季已核对过的更高画质样本，保留现有文件占用',async t=>{
  const {task,tasks,add,estimate}=await fixture(t);
  const old=await add(10,{quality:'720p',width:720,height:1280});
  task.episodes.pop();
  tasks.push({...task,id:'old',quality:'720p',episodes:[old]});
  const request={source,id,operation:'upgrade',ids:[old.epId],quality:'best'};
  const media=(await estimate({request})).volumes[0];
  assert.deepEqual(media.addition,range(100,109));
  assert.deepEqual(media.remaining,range(184*GiB-109,184*GiB-100));
});
test('A11.1 两条 VVC 任务同时占用输出卷，实际写入进度不按原片时间换算，暂存不重复算已落盘文件',async t=>{
  const {task,tasks,estimate}=await fixture(t);
  for(const ep of task.episodes)ep.stageBytes=50;
  const running={epId:'v1',status:'running',total:70,bytes:60,codec:'vvc'};
  const other={...task,id:'other',seriesId:'other',episodes:task.episodes.map(ep=>({...ep,stageBytes:70}))};
  tasks.push(other,
    {...task,id:'active1',status:'running',episodes:[running],_stagedEpisode:running,_transcodeWritten:25},
    {...other,id:'active2',status:'running',episodes:[{epId:'v2',status:'running',codec:'vvc'}]});
  const request={source,id,operation:'download',ids:[]};
  const [media,stage]=(await estimate({request})).volumes;
  assert.deepEqual(media.queued,range(100-25+100,109-25+109));
  assert.deepEqual(stage.transcodePeak,range(70));
  assert.equal(stage.reserveBytes,64*1024**2);
});
test('A11.1 追加选集沿用原任务的合并策略，只把新集加进一次合并峰值',async t=>{
  const {task,tasks,request,estimate}=await fixture(t);
  const active={...task,id:'active',status:'queued',merge:true,episodes:['first','second'].map(epId=>({epId,status:'pending'}))};
  tasks.push(active);
  const [media]=(await estimate({request:{...request,merge:false}})).volumes;
  assert.deepEqual(media.mergePeak,range(400,436));
  active.merge=false;
  assert.deepEqual((await estimate({request:{...request,merge:true}})).volumes[0].mergePeak,range(0));
});
test('A11.1 已有完整成片且原分集已由合并任务移除，订阅预览不再扣除分集和合并空间',async t=>{
  const {task,rootDir,estimate}=await fixture(t,2);
  const ids=task.episodes.map(e=>e.epId);
  const file='merged.mp4';
  await fs.writeFile(path.join(rootDir,file),Buffer.alloc(200));
  const stat=await fs.stat(path.join(rootDir,file));
  task.merged={status:'done',file,bytes:stat.size,modified:stat.mtimeMs,episodeIds:ids};
  for(const ep of task.episodes){
    await fs.unlink(path.join(rootDir,ep.file));
    ep.file='';ep.inMerged=true;
  }
  const request={source,id,operation:'subscription',ids,merge:true};
  const [media]=(await estimate({request})).volumes;
  assert.deepEqual(media.addition,range(0));
  assert.deepEqual(media.mergePeak,range(0));
  await fs.unlink(path.join(rootDir,file));
  assert.equal((await estimate({request})).volumes[0].addition,null);
});

test('A11.3 量测未返回时另一任务完成写入并释放，不能按旧空闲值放行',async()=>{
  let free=100,release,reading;
  const start=new Promise(done=>reading=done);
  const gate=new Promise(done=>release=done);
  const guard=createStorageGuard(async dir=>{
    const freeBytes=free;
    if(dir==='b'){reading();await gate;}
    return {device:1,freeBytes};
  });
  const a={},b={};
  await guard.check('a',{owner:a,bytes:70,reserveBytes:10,hold:true});
  const request=guard.check('b',{owner:b,bytes:60,reserveBytes:10,hold:true});
  await start;
  free=30;guard.written(a,70);guard.release(a);release();
  await assert.rejects(request,{code:'ENOSPC'});
  await guard.check('b',{owner:b,bytes:15,reserveBytes:10,hold:true});
});

test('A11.1 待估分集不能抹去已知的未写入量和低空间警告，余额仍为未知',async t=>{
  const {task,estimate,request}=await fixture(t,0);
  const known={...task,status:'running',episodes:[{epId:'x',status:'running',total:300,bytes:120,codec:'h264'}]};
  const unknown={...task,id:'another',seriesId:'other',status:'queued',episodes:[{epId:'y',status:'pending'}]};
  const preview=async (tasks,freeBytes)=>(await estimate({tasks,request:{...request,ids:[]},policy:{},
    measure:async()=>({device:'one',freeBytes})})).volumes[0];
  const original=await preview([known],150);
  assert.deepEqual(original.queued,range(180));
  assert.equal(original.insufficient,true);
  for(const tasks of [[known,unknown],[unknown,known]]){
    const mixed=await preview(tasks,150);
    assert.equal(mixed.queued,null);
    assert.equal(mixed.balance,null);
    assert.equal(mixed.remaining,null);
    assert.equal(mixed.insufficient,true);
    // 未知红果分集可能转码，同卷还要扣除独立于媒体设置的暂存安全线。
    assert.equal((await preview(tasks,64*1024**2+180)).insufficient,true);
    assert.equal((await preview(tasks,64*1024**2+181)).insufficient,false);
  }
});

test('A11.1 已核实的合并输入和新增区间遇到未知项时仍参与不足判断',async t=>{
  const {task,estimate,request}=await fixture(t);
  const preview=async (request,freeBytes)=>(await estimate({request,policy:{},measure:async()=>({device:'one',freeBytes})})).volumes[0];
  const merge=await preview({...request,operation:'merge',ids:[task.episodes[0].epId,'missing']},80);
  assert.equal(merge.mergePeak,null);
  assert.equal(merge.remaining,null);
  assert.equal(merge.insufficient,true);
  const added=await preview({...request,operation:'subscription',additional:null},190);
  assert.equal(added.addition,null);
  assert.equal(added.remaining,null);
  assert.equal(added.insufficient,true);
});

test('A11.3 持续写入时最多复核一次，空间充足的请求仍可正常通过',async()=>{
  const a={},b={};
  let reads=0;
  const guard=createStorageGuard(async dir=>{
    if(dir==='b'){
      assert.ok(++reads<=2,'不能等待其他任务停止写入才返回');
      guard.written(a,reads);
    }
    return {device:1,freeBytes:100-reads};
  });
  await guard.check('a',{owner:a,bytes:80,reserveBytes:10,hold:true});
  // 剩 1 字节余量，每次量测恰好写入 1 字节，无法证明能保留全部预留量。
  await assert.rejects(guard.check('b',{owner:b,bytes:9,reserveBytes:10,hold:true}),{code:'ENOSPC'});
  assert.equal(reads,2);
  reads=0;
  // 把本轮进度重置为新的预占，每次量测仍有进度，但余量足够。
  await guard.check('a',{owner:a,bytes:80,reserveBytes:10,hold:true});
  await guard.check('b',{owner:b,bytes:5,reserveBytes:10,hold:true});
  assert.equal(reads,1);
});

test('A11.3 已反映到可用量的写入和未写入就取消的预占均不会永久重复扣除',async()=>{
  for(const consumed of [0,70]){
    const a={},b={};
    let reads=0;
    const guard=createStorageGuard(async dir=>{
      if(dir==='a')return {device:1,freeBytes:100};
      assert.ok(++reads<=2);
      guard.written(a,consumed);guard.release(a);
      return {device:1,freeBytes:100-consumed};
    });
    await guard.check('a',{owner:a,bytes:70,reserveBytes:10,hold:true});
    await guard.check('b',{owner:b,bytes:85-consumed,reserveBytes:10,hold:true});
  }
});

test('A11.3 量测期间另一项从预占到释放完整结束也不能漏算，实际转码量可超过原片长度',async()=>{
  let freeBytes=100,release,reading;
  const start=new Promise(done=>reading=done),gate=new Promise(done=>release=done);
  const guard=createStorageGuard(async dir=>{
    const result={device:1,freeBytes};
    if(dir==='b'){reading();await gate;}
    return result;
  });
  const a={},b={};
  const request=guard.check('b',{owner:b,bytes:60,reserveBytes:10,hold:true});
  await start;
  await guard.check('a',{owner:a,bytes:20,reserveBytes:10,hold:true});
  freeBytes=30;guard.written(a,70);guard.release(a);release();
  await assert.rejects(request,{code:'ENOSPC'});
});
