import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,rm,access} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createDownloadSpace} from '../download-space.mjs';
import {stageReserve,createStorageGuard} from '../storage-budget.mjs';
import {setup} from './backup-fixture.mjs';
import {UserStore} from '../users.mjs';
import {createAccountAccess} from '../account-access.mjs';
import {createFamily} from '../permissions.mjs';
import {createServer} from '../http.mjs';

const M=1024**2, G=1024*M;
const split={device:'tmp',totalBytes:650*M,freeBytes:681533440};
const drive={device:'data',totalBytes:850*G,freeBytes:380*G};
const video={device:'sata',totalBytes:40*1024*G,freeBytes:12*1024*G};
const stageBytes=20769908,output=10770748;
async function example(t){
  const dataRoot=await mkdtemp(path.join(tmpdir(),'space-'));
  t.after(()=>rm(dataRoot,{recursive:true,force:true}));
  const root=path.join(dataRoot,'media'),stageRoot=path.join(dataRoot,'temp','not-created');
  const backupDir=path.join(dataRoot,'daily');
  for(const file of [root,path.dirname(stageRoot),backupDir])await mkdir(file);
  const dirs=new Map([[root,video],[path.dirname(stageRoot),split],[dataRoot,drive],[backupDir,drive]]);
  const options={stageRoot,backupDir,dataRoot,policy:()=>({minFreeGB:()=>2}),measure:async dir=>dirs.get(dir)};
  const task={dir:root,source:'hongguo',seriesId:'x',status:'paused',error:'可用空间不足，请释放空间后继续',
    episodes:[{status:'done'},{status:'pending',index:1,total:output,codec:'vvc'}],
    spaceIssue:{stage:true,required:2168253556}};
  return {task,space:createDownloadSpace(options),options,dirs,root};
}

test('实际 650 MiB 临时卷可容纳 19.8 MiB 暂存，首次运行前无需创建目录或改动旧凭据',async t=>{
  const {space,task,root,options,dirs}=await example(t);
  const tmp=path.dirname(options.stageRoot),ep=task.episodes[1];
  assert.equal(await space.available(task,true),true);
  assert.equal(stageReserve(split.totalBytes),32.5*M);
  assert.equal(stageReserve(8*M),4*M);
  assert.equal(stageReserve(500*G),64*M);
  assert.equal(task.spaceIssue.required,2168253556);
  const {locations}=await space.status(root,[task]);
  const [media,data,stage,backup]=locations;
  assert.equal(media.reserveBytes,2*G);
  assert.equal(media.freeBytes,video.freeBytes);
  assert.deepEqual(data.sharedWith,['backup']);
  assert.equal(backup.reserveBytes,16*M);
  assert.equal(stage.requiredBytes,stageBytes+32.5*M);
  assert.equal(stage.state,'ok');
  assert.ok(!JSON.stringify(locations).includes(root));
  await assert.rejects(access(options.stageRoot),{code:'ENOENT'});
  await space.media(task,output,true);
  await space.stage(task,ep,tmp,stageBytes);
  const report=await space.status(root,[]);
  assert.equal(report.locations[0].claimedBytes,output);
  assert.equal(report.locations[2].claimedBytes,stageBytes);
  space.guard.release(ep);
  space.guard.release(task);
  dirs.set(tmp,{...split,freeBytes:stageBytes+32.5*M});
  assert.equal(await space.available(task,true),false);
  assert.equal((await space.status(root,[task])).locations[2].state,'insufficient');
  dirs.delete(options.backupDir);
  const missing=await space.status(root,[]);
  assert.equal(missing.locations[3].state,'unavailable');
  const off=createDownloadSpace({...options,backupDir:undefined});
  assert.equal((await off.status(root,[])).locations[3].state,'disabled');
});

test('媒体与暂存同卷时预留只计一次，必须同时容纳输入和输出，不能通过降低暂存预留绕开媒体保护',async t=>{
  const {task,space,root,options,dirs}=await example(t);
  const tmp=path.dirname(options.stageRoot);
  const shared={...video,freeBytes:2*G+stageBytes+output};
  dirs.set(root,shared);dirs.set(tmp,shared);
  assert.equal(await space.available(task,true),false);
  await space.media(task,output,true);
  await assert.rejects(space.stage(task,task.episodes[1],tmp,stageBytes),{code:'ENOSPC',stage:true});
  shared.freeBytes++;
  await space.stage(task,task.episodes[1],tmp,stageBytes);
  space.guard.release(task);space.guard.release(task.episodes[1]);
  assert.equal(await space.available(task,true),true);
  assert.equal((await space.status(root,[task])).locations[2].requiredBytes,shared.freeBytes-1);
});

test('两个并发任务按设备合计预占，取消可释放，同盘最大安全线只扣一次',async()=>{
  const guard=createStorageGuard(async dir=>dir==='tmp'?split:video);
  const a={},b={};
  const claim=owner=>guard.check('tmp',{owner,bytes:310*M,hold:true,stageFor:'dest',reserveBytes:2*G});
  const results=await Promise.allSettled([claim(a),claim(b)]);
  assert.equal(results.filter(r=>r.status==='rejected'&&r.reason.code==='ENOSPC').length,1);
  assert.equal(guard.claimed('tmp'),310*M);
  await guard.check('tmp',{owner:{},bytes:300*M,stageFor:'dest',minRequirement:332.5*M});
  guard.release(a);guard.release(b);
  assert.equal(guard.claimed('tmp'),0);
  await claim({});
});

test('真实写入拒绝后未观察到空间增加时不循环重下，手动确认仍可复核',async t=>{
  const {space,task,dirs,options}=await example(t);
  task.spaceIssue={stage:true,required:stageBytes+32.5*M,reserveBytes:32.5*M,bytes:stageBytes,
    writeFailure:true,freeBytes:split.freeBytes};
  assert.equal(await space.available(task,true,0,true),false);
  assert.equal(await space.available(task,true,0,false),true);
  dirs.set(path.dirname(options.stageRoot),{...split,freeBytes:split.freeBytes+M});
  assert.equal(await space.available(task,true,0,true),true);
});

test('存储状态接口只向主管理员返回，未登录和普通账号不触发测量',async t=>{
  const {db,root}=setup(t);
  const sources={get:id=>({id}),list:()=>({sources:[{id:'hongguo',name:'红果'}]})};
  const users=new UserStore(db),access=createAccountAccess({db,users,sources});
  let reads=0;
  const downloads={shelfTasks:()=>[],migrationStatus:()=>({}),storageStatus:async()=>{reads++;return {locations:[]};}};
  const family=createFamily({db,users,sources,downloads,access});
  const server=createServer({webDir:root,users,access,downloads,sources,family,token:'synthetic'});
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  t.after(async()=>{server.closeAllConnections();await new Promise(r=>server.close(r));});
  const get=token=>fetch('http://127.0.0.1:'+server.address().port+'/api/downloads/storage-status',{headers:{'x-auth-token':token}});
  assert.equal((await get('')).status,401);
  assert.equal((await get(users.issueToken(7))).status,403);
  assert.equal(reads,0);
  assert.deepEqual(await (await get(users.issueToken(access.primaryId()))).json(),{locations:[]});
  assert.equal(reads,1);
});

test('极空间两个绑定挂载返回同一设备号和不同总容量时，媒体预占不显示在 NVMe 数据和备份卷',async t=>{
  const {task,space,root,options,dirs}=await example(t);
  const nvme={...drive,device:video.device};
  dirs.set(options.dataRoot,nvme);
  dirs.set(options.backupDir,nvme);
  await space.media(task,output,true);
  const {locations}=await space.status(root,[task]);
  assert.deepEqual(locations.map(r=>r.claimedBytes),[output,0,0,0]);
  assert.deepEqual(locations.map(r=>r.sharedWith),[[],['backup'],[],['data']]);
  const {estimateStorage}=await import('../storage-budget.mjs');
  const report=await estimateStorage({...options,rootDir:root,tasks:[],policy:{minFreeGB:()=>2},
    request:{source:'hongguo',id:'x',operation:'download',ids:[]}});
  assert.deepEqual(report.volumes.map(r=>r.roles),[['media'],['data'],['stage']]);
  assert.deepEqual(report.volumes.map(r=>r.freeBytes),[video.freeBytes,nvme.freeBytes,split.freeBytes]);
  dirs.set(options.dataRoot,video);
  assert.equal((await space.status(root,[])).locations[1].claimedBytes,output);
});
