// 使用真实下载器、分集写入器和临时 SQLite 库，不访问在线目录。
import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import {constants} from 'node:fs';
import {PassThrough} from 'node:stream';
import {setTimeout as wait} from 'node:timers/promises';
import {createDownloads} from '../downloads.mjs';
import {createOffline} from '../offline.mjs';
import {openDb} from '../db.mjs';
import {staleLink} from './stale-link-fixture.mjs';

const source='hongguo',id='7212345678901234567';
async function until(fn){
  for(let i=0;i<1000;i++){if(await fn())return;await wait(10);}
  assert.fail('任务等待超时');
}
async function fixture(t,{queued=false,hold}={}){
  const dataDir=await fs.mkdtemp(path.join(tmpdir(),'aikan-nfo-resume-'));
  const db=openDb(dataDir),gate=Promise.withResolvers(),calls=[],queries=[],events=[];
  const detail={source,id,builtin:true,title:'山海游记',season:1,finished:false,subscriptionComplete:false,
    totalEpisodes:4,episodes:[1,3,4].map(n=>({id:'e'+n,name:'第'+n+'集',desc:'山海之约 '+n})),
    gapRanges:[[2,2]],gapLabel:'第 2 集暂未提供',seasons:[{id,season:1,current:true}]};
  const a={dataDir,calls,detail,queries,events,release:gate.resolve};
  t.after(async()=>{
    gate.resolve();a.nextGate?.resolve();a.offline?.stop();await a.downloads?.shutdown();
    db.close();await fs.rm(dataDir,{recursive:true,force:true,maxRetries:3});
  });
  const sample=path.join(dataDir,'sample.mp4');
  execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','testsrc2=s=160x240:d=1','-c:v','libx264',
    '-threads','1','-movflags','+faststart',sample]);
  const video=await fs.readFile(sample);
  const provider={async stream(ep){
    calls.push(ep);if(ep===hold)await gate.promise;
    if(ep===a.nextHold)await a.nextGate.promise;
    return {codec:'h264',quality:'720p',total:video.length,chunk:async()=>video};
  }};
  const catalog={async detail(s,key,options){
    assert.equal(s,source);assert.equal(key,id);
    queries.push(options);
    if(a.unavailable)throw Error('暂不可用');
    return structuredClone(detail);
  }};
  const sourceHealth={
    blocked:()=>a.cooling&&calls.length===1,
    onReady(fn){a.ready=fn;}
  };
  a.index=path.join(dataDir,'downloads','tasks.json');
  a.restart=async snapshot=>{
    a.offline?.stop();await a.downloads?.shutdown();
    if(snapshot)await fs.writeFile(a.index,snapshot);
    const downloads=a.downloads=createDownloads({dataDir,catalog,provider,sourceHealth,deferQueueStart:queued,
      log:raw=>events.push(JSON.parse(raw).event)});
    await downloads.ready;
    a.offline=createOffline({dataDir,db,downloads,catalog,canManage:true});
  };
  await a.restart();
  await a.downloads.setSettings({subdir:'shorts',library:{poster:false,fanart:false}});
  a.policy=enabled=>a.offline.action(0,'episodenfopolicy',{source,seriesId:id,enabled,confirm:true},null,null,()=>true);
  await a.policy(true);
  a.start=async(merge=false)=>{
    const task=await a.downloads.create({source,id,mode:'selection',episodeIds:detail.episodes.map(e=>e.id),merge});
    a.taskId=task.id;
    const {dir,episodes}=a.downloads.offlineTasks()[0];
    a.names=async()=>(await fs.readdir(dir)).filter(f=>/S01E\d+\.nfo$/.test(f)).sort().map(f=>Number(/E(\d+)\.nfo$/.exec(f)[1]));
    a.file=path.join(dir,episodes[0].file.replace(/\.mp4$/,'.nfo'));
  };
  a.read=async()=>JSON.parse(await fs.readFile(a.index)).tasks[0];
  a.finish=async()=>{
    await until(async()=> (await a.read()).status==='done');
    const task=await a.read();
    assert.deepEqual(task.episodes.map(e=>e.status),['done','done','done']);
    return task;
  };
  return a;
}

test('本集完成即写 NFO，暂停重启后只重新读取一次目录，保留第 2 集空位',async t=>{
  const a=await fixture(t,{hold:'e3'});
  await a.start();await until(()=>a.calls.includes('e3'));
  assert.deepEqual(await a.names(),[1]);
  assert.match(await fs.readFile(a.file,'utf8'),/<plot>山海之约 1<\/plot>/);
  const original=await fs.stat(a.file);
  await a.downloads.pause(a.taskId);a.release();
  await a.restart();await a.downloads.resume(a.taskId);
  const task=await a.finish();
  assert.deepEqual(await a.names(),[1,3,4]);
  assert.equal((await fs.stat(a.file)).ino,original.ino);
  assert.deepEqual(task.archiveList.rows.map(r=>r.number),[1,3,4]);
  assert(task.episodes.every(e=>!e.nfoPending));
  assert.equal(a.queries.length,2);assert.equal(a.queries[1].verifyIdentity,true);
  assert.equal(a.queries[1].freshSeason,true);
  assert.deepEqual(a.calls,['e1','e3','e3','e4']);
});

test('排队暂停后跨重启，恢复的第一季能取得分集目录并生成 NFO',async t=>{
  const a=await fixture(t,{queued:true});
  await a.start();await a.downloads.pause(a.taskId);await a.restart();
  await a.downloads.resume(a.taskId);a.downloads.startQueue();
  const task=await a.finish();
  assert.deepEqual(await a.names(),[1,3,4]);assert.equal(a.queries.length,2);
  assert.ok(task.archiveRecord.lastVerifiedAt);
  assert(!a.events.includes('episode_nfo_deferred'));
});

test('目录失效时视频照常完成，待写标记跨重启，恢复后不重下已完成视频',async t=>{
  const a=await fixture(t,{queued:true,hold:'e3'});
  await a.start();await a.downloads.pause(a.taskId);await a.restart();
  a.unavailable=true;await a.downloads.resume(a.taskId);a.downloads.startQueue();
  await until(()=>a.calls.includes('e3'));
  const proof=(await a.read()).episodes[0].nfoPending;
  assert.ok(proof);assert.deepEqual(await a.names(),[]);
  await a.downloads.pause(a.taskId);a.release();await a.restart();
  assert.equal((await a.read()).episodes[0].nfoPending,proof);
  a.unavailable=false;await a.downloads.resume(a.taskId);a.downloads.startQueue();
  const task=await a.finish();
  assert.deepEqual(await a.names(),[1,3,4]);
  assert.equal(a.calls.filter(e=>e==='e1').length,1);
  assert(task.episodes.every(e=>!e.nfoPending));
});

test('收尾重试临时目录故障，按任务请求，禁止每集重复请求',async t=>{
  const a=await fixture(t,{queued:true,hold:'e3'});
  await a.start();await a.downloads.pause(a.taskId);await a.restart();
  a.unavailable=true;await a.downloads.resume(a.taskId);a.downloads.startQueue();
  await until(()=>a.calls.includes('e3'));
  a.unavailable=false;a.release();
  const task=await a.finish();
  assert.deepEqual(await a.names(),[1,3,4]);
  assert.equal(a.queries.length,3);assert(task.episodes.every(e=>!e.nfoPending));
});

test('恢复遇到分集身份变化时不按下标补号，不认领新目录或覆盖原文件',async t=>{
  const a=await fixture(t,{queued:true});
  await a.start();await a.downloads.pause(a.taskId);await a.restart();
  a.detail.episodes[1].id='replacement';
  await a.downloads.resume(a.taskId);a.downloads.startQueue();
  const task=await a.finish();
  assert.deepEqual(await a.names(),[]);assert(!task.archiveList);
  assert(task.episodes.every(e=>!!e.nfoPending));
  assert(a.events.includes('episode_nfo_deferred'));
});

test('发布后链接复核中遭遇同名换片，暂停、重启和定时补写都拒绝冒用身份',async t=>{
  const a=await fixture(t,{hold:'e3'});
  const fixed=new Date(1700000000000),open=fs.open;
  let final;
  t.mock.method(fs,'open',async(p,...args)=>{
    if(String(p).endsWith('.part')&&String(p).includes('S01E01.mp4.')&&args[0]==='w'){
      const h=await open(p,...args),close=h.close.bind(h);
      h.close=async()=>{await h.utimes(fixed,fixed);await close();};
      return h;
    }
    return open(p,...args);
  });
  const reads=staleLink(t,p=>{
    if(!String(p).endsWith('S01E01.mp4'))return false;
    final=p;return true;
  },async()=>{
    await fs.rename(final,final+'.original');
    await fs.copyFile(final+'.original',final);
    await fs.utimes(final,fixed,fixed);
  });
  await a.start();await until(()=>a.calls.includes('e3'));
  assert.equal(reads(),1);
  assert(a.events.includes('download_video_link_review'));
  assert.deepEqual(await a.names(),[]);
  await a.downloads.pause(a.taskId);a.release();await a.restart();
  await a.downloads.resume(a.taskId);
  const done=await a.finish();
  assert(done.episodes[0].nfoIdentity&&done.episodes[0].nfoPending);
  assert.equal((await a.offline.scanEpisodeNfo(true)).created,0);
  assert.deepEqual(await a.names(),[3,4]);
  assert.equal(a.calls.filter(e=>e==='e1').length,1);
});

test('正式文件仍有第二个名字时保留原片，暂停后解除链接再续跑只补资料',async t=>{
  const a=await fixture(t,{hold:'e3'});
  const link=fs.link;
  let extra;
  t.mock.method(fs,'link',async(from,to)=>{
    await link(from,to);
    if(to.endsWith('S01E01.mp4')){
      extra=to+'.external';
      await link(to,extra);
    }
  });
  await a.start();await until(()=>a.calls.includes('e3'));
  assert.ok(extra);
  assert.equal((await fs.stat(extra)).nlink,2);
  assert.deepEqual(await a.names(),[]);
  const first=(await a.read()).episodes[0];
  assert.ok(first.nfoPending&&first.nfoIdentity);
  assert(a.events.includes('download_video_link_review'));
  await a.downloads.pause(a.taskId);a.release();
  await fs.unlink(extra);
  await a.restart();await a.downloads.resume(a.taskId);
  const done=await a.finish();
  assert.deepEqual(await a.names(),[1,3,4]);
  assert(done.episodes.every(e=>!e.nfoPending&&!e.nfoIdentity));
  assert.equal(a.calls.filter(e=>e==='e1').length,1);
});

test('视频发布后立即中断，用发布前的真实索引恢复待写记录，旧集不重复下载',async t=>{
  const a=await fixture(t,{hold:'e3'});
  const link=fs.link;
  let snapshot;
  t.mock.method(fs,'link',async(from,to)=>{
    if(to.endsWith('S01E01.mp4'))snapshot=await fs.readFile(a.index);
    return link(from,to);
  });
  await a.start();await until(()=>a.calls.includes('e3'));
  const proof=JSON.parse(snapshot).tasks[0].episodes[0].publishing.nfoPending;
  assert.ok(proof);
  await a.downloads.pause(a.taskId);a.release();
  // 回到本次临时片库中原片已发布、尚未创建分集 NFO 的停点。
  await fs.unlink(a.file);
  await a.restart(snapshot);
  const restored=await a.read();
  assert.equal(restored.episodes[0].status,'done');assert.equal(restored.episodes[0].nfoPending,proof);
  await a.downloads.retry(a.taskId);
  const task=await a.finish();
  assert.deepEqual(await a.names(),[1,3,4]);assert(task.episodes.every(e=>!e.nfoPending));
  assert.equal(a.calls.filter(e=>e==='e1').length,1);
});

test('来源冷却让位前已生成首集，唤醒后沿用可信目录',async t=>{
  const a=await fixture(t);a.cooling=true;await a.start();
  await until(async()=> (await a.read()).waitingForSource);
  assert.deepEqual(await a.names(),[1]);
  a.cooling=false;a.ready();
  await a.finish();
  assert.deepEqual(await a.names(),[1,3,4]);assert.equal(a.queries.length,1);
});

test('中途撤销再开启自动生成，不用新的授权补写旧轮次',async t=>{
  const a=await fixture(t,{hold:'e3'});
  await a.start();await until(()=>a.calls.includes('e3'));
  await a.policy(false);await a.policy(true);a.release();
  const task=await a.finish();
  assert.deepEqual(await a.names(),[1]);
  assert(task.episodes.every(e=>!e.nfoPending));
});

test('补写目录只认当前季且不从下标推断，拒绝分集 ID 重复、暂定编号及异常季表',async t=>{
  const a=await fixture(t,{queued:true});await a.start();
  const tasks=a.downloads.offlineTasks();
  const ok=a.downloads.validateNfoDirectory(tasks,a.detail);
  assert.deepEqual([...ok.values()].map(row=>row.number),[1,3,4]);
  const catalog=await a.downloads.readNfoDetail(tasks[0]);
  assert.deepEqual(a.downloads.validateNfoDirectory(tasks,catalog),ok);
  assert.equal(a.queries.length,2);
  for(const change of [
    d=>{d.source='xifan';},d=>{d.id='other';},d=>{d.seasons[0].season=2;},
    d=>{d.seasons.push({season:1,id:'other'});},d=>{d.episodes[1].id='e1';},
    d=>{d.episodes[0].name='片头';},d=>{d.episodes[1].number=2;},
    d=>{d.provisional=true;},d=>{d.directoryPending=true;},d=>{d.orderPending=true;},
  ]){
    const detail=structuredClone(a.detail);change(detail);
    assert.throws(()=>a.downloads.validateNfoDirectory(tasks,detail));
  }
});

test('合并后不保留分集时不留下失去原片的 NFO',async t=>{
  const a=await fixture(t);
  Object.assign(a.detail,{finished:true,subscriptionComplete:true,totalEpisodes:3,gapRanges:[],gapLabel:'',
    episodes:[1,2,3].map(n=>({id:'e'+n,name:'第'+n+'集'}))});
  await a.downloads.setSettings({library:{keepEpisodes:false}});
  await a.start(true);
  const task=await a.finish();
  assert.equal(task.merged.status,'done');
  assert(task.episodes.every(e=>!e.file&&e.inMerged&&!e.nfoPending));
  assert.deepEqual(await a.names(),[]);
});

const nfoDraft=(file,flags)=>!!(flags&constants.O_EXCL)&&/^\.aikan-nfo-[a-f0-9-]{36}\.tmp$/.test(path.basename(file));
for(const stage of ['暂存 NFO 时','正式 NFO 发布后'])test(stage+'点暂停，只写完当前这一份，恢复后不覆盖',async t=>{
  const a=await fixture(t,{queued:true});
  await a.start();
  let pause;
  const stop=async()=>{
    pause=a.downloads.pause(a.taskId);
    await until(()=>a.downloads.shelfTasks()[0].canceled);
  };
  if(stage==='暂存 NFO 时'){
    const open=fs.open;
    t.mock.method(fs,'open',async(file,flags,...args)=>{
      const fh=await open(file,flags,...args);
      if(!pause&&nfoDraft(file,flags))await stop();
      return fh;
    });
  }else{
    const link=fs.link;
    t.mock.method(fs,'link',async(from,to)=>{
      await link(from,to);
      if(!pause&&path.basename(to)===path.basename(a.file))await stop();
    });
  }
  a.downloads.startQueue();
  await until(()=>pause!==undefined);await pause;
  const original=await fs.lstat(a.file,{bigint:true});
  assert.equal(original.nlink,1n);
  assert.match(await fs.readFile(a.file,'utf8'),/<episode>1<\/episode>/);
  const task=await a.read();
  assert.equal(task.status,'paused');assert(!task.episodes[0].nfoPending);
  assert.deepEqual(a.calls,['e1']);
  await a.downloads.resume(a.taskId);await a.finish();
  assert.deepEqual(await a.names(),[1,3,4]);
  const after=await fs.lstat(a.file,{bigint:true});
  for(const k of ['dev','ino','size','mtimeNs','ctimeNs','nlink'])assert.equal(after[k],original[k],k);
});

test('下载中追加平台新集，复用追加时的详情并在下一集取流前发布',async t=>{
  const a=await fixture(t,{hold:'e3'});
  a.nextHold='e6';a.nextGate=Promise.withResolvers();
  await a.start();await until(()=>a.calls.includes('e3'));
  a.detail.episodes.push({id:'e5',name:'第5集'},{id:'e6',name:'第6集'});
  a.detail.totalEpisodes=6;
  const r=await a.downloads.create({source,id,mode:'selection',episodeIds:['e5','e6'],merge:false});
  assert.equal(r.appended,true);a.release();
  await until(()=>a.calls.includes('e6'));
  assert.deepEqual(await a.names(),[1,3,4,5]);
  a.nextGate.resolve();
  await until(async()=> (await a.read()).status==='done');
  assert.deepEqual(await a.names(),[1,3,4,5,6]);assert.equal(a.queries.length,2);
});

test('临时名创建后关闭再开启自动生成，旧授权不发布正式 NFO，不碰已有资料',async t=>{
  const a=await fixture(t,{queued:true});await a.start();
  const other=a.file.replace(/E01[.]nfo$/,'E03.nfo');
  assert.notEqual(other,a.file);
  await fs.writeFile(other,'手工资料',{flag:'wx'});
  const before=await fs.lstat(other,{bigint:true});
  const open=fs.open;
  let switched=false;
  t.mock.method(fs,'open',async(file,flags,...args)=>{
    const fh=await open(file,flags,...args);
    if(!switched&&nfoDraft(file,flags)){
      switched=true;
      await a.policy(false);
      await a.policy(true);
    }
    return fh;
  });
  a.downloads.startQueue();await a.finish();
  assert(switched);
  assert.deepEqual(await a.names(),[3]);
  assert.equal(await fs.readFile(other,'utf8'),'手工资料');
  const after=await fs.lstat(other,{bigint:true});
  for(const k of ['dev','ino','size','mtimeNs','ctimeNs','nlink'])assert.equal(after[k],before[k],k);
});

test('正式 NFO 排他发布后关闭开关，本份完成读回且不再新建下一份',async t=>{
  const a=await fixture(t,{queued:true});await a.start();
  const link=fs.link;
  let switched=false;
  t.mock.method(fs,'link',async(from,to)=>{
    await link(from,to);
    if(!switched&&path.basename(to)===path.basename(a.file)){
      switched=true;await a.policy(false);
    }
  });
  a.downloads.startQueue();await a.finish();
  assert(switched);assert.deepEqual(await a.names(),[1]);
  assert.match(await fs.readFile(a.file,'utf8'),/<episode>1<\/episode>/);
});

test('本地播放尚未结束时保留待写标记，视频依旧能下载完成',async t=>{
  const a=await fixture(t,{hold:'e3'});
  await a.start();await until(()=>a.calls.includes('e3'));
  const res=new PassThrough({highWaterMark:1});res.writeHead=()=>{};
  await a.downloads.serveFile({method:'GET',headers:{}},res,a.taskId,0);
  try{
    a.release();
    const task=await a.finish();
    assert.deepEqual(await a.names(),[1]);
    assert.deepEqual(task.episodes.map(e=>!!e.nfoPending),[false,true,true]);
  }finally{res.destroy();}
});

test('出现待确认的改名记录时，停止写新 NFO 且不改已完成文件',async t=>{
  const a=await fixture(t,{hold:'e3'});
  await a.start();await until(()=>a.calls.includes('e3'));
  const original=await fs.readFile(a.file);
  const changed=structuredClone(a.detail);
  changed.episodes[0].name='第2集';
  assert.equal(a.downloads.orderStatus(changed),true);
  a.release();await until(async()=> (await a.read()).status==='interrupted');
  assert.deepEqual(await a.names(),[1]);assert.deepEqual(await fs.readFile(a.file),original);
  assert(a.downloads.hasPendingOrder(source,id));
});
