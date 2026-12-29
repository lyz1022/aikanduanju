import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs/promises';
import {constants} from 'node:fs';
import {setTimeout as wait} from 'node:timers/promises';
import {fixture,key} from './field-editor-fixture.mjs';
import {createNfoMaintenance} from '../episode-nfo-maintenance.mjs';

import {staleLink} from './stale-link-fixture.mjs';

const allow=()=>true;
async function prepare(t){
  const a=await fixture();t.after(()=>a.clean());
  const task=a.current(),ep=task.episodes[0];
  const video=path.join(task.dir,ep.file),target=video.replace(/\.mp4$/,'.nfo');
  const policy=enabled=>a.invoke('episodenfopolicy',{enabled,confirm:true},0,allow);
  const status=async (guard=allow,scope={allow:true})=>
    (await a.offline.episodeNfoStatus(task.id,scope,guard)).episodeNfo;
  const retry=async (guard=allow)=>{
    const {jobId}=await a.invoke('episodenforetry',{},0,guard);
    const job=a.offline.job(0,jobId);
    for(let i=0;i<500&&job.status==='running';i++)await wait(10);
    return job;
  };
  await policy(true);
  const revision=JSON.parse(a.db.prepare("SELECT value FROM offline_state WHERE k='episode-nfo-new'").get().value).revision;
  return Object.assign(a,{task,ep,video,target,policy,status,retry,revision});
}

test('全季暂时没有独立原片，资料详情和重试不操作文件',async t=>{
  const a=await prepare(t);
  const ep=a.downloads.shelfTasks()[0].episodes[0];
  ep.status='pending';
  assert.equal((await a.status()).total,0);
  assert.equal((await a.status()).canRetry,false);
  ep.status='done';ep.inMerged=true;
  assert.deepEqual((await a.retry()).report,{created:0,pending:0});
  await assert.rejects(fs.stat(a.target),{code:'ENOENT'});
});

test('巡检只读一个字节复核陈旧链接计数，恢复单链接才补一次',async t=>{
  const a=await prepare(t);
  const reads=staleLink(t,a.video);
  assert.equal((await a.offline.scanEpisodeNfo()).created,1);
  assert.equal(reads(),1);
  assert.equal((await a.status()).state,'complete');
  assert.equal((await a.offline.scanEpisodeNfo()).created,0);
  assert.equal(reads(),1);
});

test('真实双链接依旧待核，不创建 NFO、不移除链接，解除后重试能补齐',async t=>{
  const a=await prepare(t),alias=a.video+'.part';
  await fs.link(a.video,alias);
  const before=await fs.stat(a.video,{bigint:true});
  const status=await a.status();
  assert.equal(status.state,'review');assert.match(status.message,/硬链接/);
  assert.equal((await a.offline.scanEpisodeNfo()).created,0);
  assert.equal((await a.retry()).report.created,0);
  await assert.rejects(fs.stat(a.target),{code:'ENOENT'});
  for(const name of [alias,a.video]){
    const st=await fs.stat(name,{bigint:true});
    assert.equal(st.ino,before.ino);assert.equal(st.nlink,2n);
  }
  await fs.unlink(alias);
  assert.equal((await a.retry()).report.created,1);
});

test('链接复核期间同名同大小同时间换片，本次不再认领',async t=>{
  const a=await prepare(t);
  const fixed=new Date(1700000000000);
  await fs.utimes(a.video,fixed,fixed);
  a.downloads.shelfTasks()[0].episodes[0].modified=(await fs.stat(a.video)).mtimeMs;
  const reads=staleLink(t,a.video,async()=>{
    await fs.rename(a.video,a.video+'.old');
    await fs.copyFile(a.video+'.old',a.video);
    await fs.utimes(a.video,fixed,fixed);
  });
  assert.equal((await a.offline.scanEpisodeNfo()).created,0);
  assert.equal(reads(),1);
  await assert.rejects(fs.stat(a.target),{code:'ENOENT'});
});

test('读回零字节不签发单链接证据',async t=>{
  const a=await prepare(t);
  const reads=staleLink(t,a.video,()=>({bytesRead:0}));
  assert.equal((await a.offline.scanEpisodeNfo()).created,0);
  assert.equal(reads(),1);
  await assert.rejects(fs.stat(a.target),{code:'ENOENT'});
  assert.equal((await a.retry()).report.created,1);
});

test('分集 NFO 定时补旧档与独立重试只新增空位，开关、进度及手工文件保持原样',async t=>{
  const a=await prepare(t),{offline,downloads,target,video}=a;
  const before=await fs.readFile(video),record=structuredClone(a.task.archiveRecord);
  assert.equal((await a.status()).canRetry,true);
  assert.equal((await a.status()).ready,0);
  assert.equal((await offline.scanEpisodeNfo(true)).checked,0);
  assert.equal((await offline.scanEpisodeNfo()).created,1);
  assert.match(await fs.readFile(target,'utf8'),/<episode>1<\/episode>/);
  assert.equal((await a.status()).state,'complete');
  assert.equal((await offline.scanEpisodeNfo()).created,0);
  await fs.writeFile(target,'手工修订');
  assert.equal((await a.retry()).report.created,0);
  assert.equal(await fs.readFile(target,'utf8'),'手工修订');
  await fs.unlink(target);
  await a.policy(false);
  assert.equal((await a.status()).state,'off');
  assert.equal(await offline.scanEpisodeNfo(),undefined);
  await assert.rejects(a.retry(),{code:'PROTECTED'});
  await a.policy(true);
  assert.equal((await a.retry()).report.created,1);
  assert.deepEqual(await fs.readFile(video),before);
  assert.deepEqual(downloads.shelfTasks()[0].archiveRecord,record);
  assert.equal(a.count,1);
});

test('分集 NFO 补档需原片及归属，拒绝空文件、软链接、篡改视频、待改名和无权操作',async t=>{
  const a=await prepare(t);
  await assert.rejects(a.status(allow,{permit:()=>false}),{code:'PROTECTED'});
  await assert.rejects(a.status(allow,{known:()=>true}),{code:'PROTECTED'});
  const unlisted=Object.assign(()=>true,{localPermit:()=>false});
  await assert.rejects(a.status(unlisted),{code:'PROTECTED'});
  await assert.rejects(a.retry(unlisted),{code:'PROTECTED'});
  let visible=true;
  const revoking=Object.assign(()=>true,{localPermit:()=>{const old=visible;visible=false;return old;}});
  await assert.rejects(a.status(revoking),{code:'PROTECTED'});
  for(const guard of [()=>false,Object.assign(()=>true,{localExclusive:()=>false})]){
    assert.equal((await a.status(guard)).canRetry,false);
    await assert.rejects(a.retry(guard),{code:'PROTECTED'});
  }
  await fs.writeFile(a.target,'');
  assert.equal((await a.status()).state,'review');
  assert.equal((await a.offline.scanEpisodeNfo()).pending,1);
  assert.equal((await fs.stat(a.target)).size,0);
  await fs.unlink(a.target);await fs.symlink(a.video,a.target);
  assert.equal((await a.status()).ready,0);
  assert.equal((await a.offline.scanEpisodeNfo()).created,0);
  assert.ok((await fs.lstat(a.target)).isSymbolicLink());
  await fs.unlink(a.target);
  const order=t.mock.method(a.downloads,'hasPendingOrder',()=>true);
  await assert.rejects(a.retry(),{code:'PROTECTED'});
  assert.equal((await a.offline.scanEpisodeNfo()).checked,0);
  order.mock.restore();
  await fs.appendFile(a.video,'changed');
  assert.equal((await a.offline.scanEpisodeNfo()).created,0);
  await assert.rejects(fs.stat(a.target),{code:'ENOENT'});
});

test('重启后只重试待写分集，以原档及新目录交叉核实，保留原 JSON 和原编号',async t=>{
  const a=await prepare(t),{archiveRecord}=a.task;
  await a.downloads.withOfflineLock(key.source,key.seriesId,async({tasks,save})=>{
    const task=tasks[0];
    const doc=JSON.parse(await fs.readFile(archiveRecord.path));
    doc.lastVerifiedAt=0;doc.complete=false;
    const data=JSON.stringify(doc);
    await fs.writeFile(archiveRecord.path,data);
    const st=await fs.stat(archiveRecord.path);
    const {createHash}=await import('node:crypto');
    Object.assign(task.archiveRecord,{lastVerifiedAt:0,complete:false,bytes:st.size,modified:st.mtimeMs,
      digest:createHash('sha256').update(data).digest('hex')});
    delete task.archiveList;
    task.episodes[0].nfoPending=a.revision;
    await save();
  });
  const archive=await fs.readFile(archiveRecord.path);
  await a.downloads.shutdown();await a.restart();
  const input=a.details[key.seriesId].episodes[0];
  const good=input.id;
  input.id='different';
  assert.equal((await a.offline.scanEpisodeNfo(true)).failed,1);
  assert.equal(a.downloads.shelfTasks()[0].episodes[0].nfoPending,a.revision);
  await assert.rejects(fs.stat(a.target),{code:'ENOENT'});
  input.id=good;
  assert.equal((await a.offline.scanEpisodeNfo(true)).created,1);
  assert.deepEqual(await fs.readFile(archiveRecord.path),archive);
  assert.equal(a.downloads.shelfTasks()[0].episodes[0].nfoPending,undefined);
  await a.downloads.shutdown();await a.restart();
  assert.equal((await a.offline.scanEpisodeNfo(true)).checked,0);
  assert.equal((await a.status()).ready,1);
  assert.equal(a.count,1);
});

test('关停恰逢排他链接成功时只完成这一份，余下缺口保持不动，下一轮再补',async t=>{
  const a=await prepare(t);
  await a.policy(false);
  const detail=a.details[key.seriesId];
  detail.episodes.push({name:'第2集',id:'later'});
  detail.totalEpisodes=2;
  await a.download(key.seriesId,'later');
  await a.policy(true);
  const link=fs.link;
  let stop;
  const pause=t.mock.method(fs,'link',async(from,to)=>{
    await link(from,to);
    if(to.endsWith('.nfo')&&!stop)stop=a.offline.stop();
  });
  const r=await a.offline.scanEpisodeNfo();
  assert(stop);await stop;
  assert.equal(r.failed,1);
  assert.match(await fs.readFile(a.target,'utf8'),/<episode>1<\/episode>/);
  await assert.rejects(fs.stat(a.target.replace('S01E01','S01E02')),{code:'ENOENT'});
  pause.mock.restore();
  await a.downloads.shutdown();await a.restart();
  assert.equal((await a.offline.scanEpisodeNfo()).created,1);
  assert.equal((await a.status()).ready,2);
});

test('重新授权后的短周期不处理旧凭据，按季补齐后旧凭据只清一次',async t=>{
  const a=await prepare(t);
  a.downloads.shelfTasks()[0].episodes[0].nfoPending=a.revision;
  await a.policy(false);await a.policy(true);
  assert.equal((await a.offline.scanEpisodeNfo(true)).checked,0);
  assert.equal((await a.offline.scanEpisodeNfo()).created,1);
  assert.equal(a.downloads.shelfTasks()[0].episodes[0].nfoPending,undefined);
});

test('巡检与待写重试分开，首次启动不立即扫库，六小时开启历史检查且关停不再运行',async t=>{
  t.mock.timers.enable({apis:['setInterval','Date'],now:Date.now()});
  let reads=0;
  const downloads={shelfTasks(){reads++;return [];}};
  const logs=[];
  const service=createNfoMaintenance({downloads,episodeNfo:{revision:()=>true},log:value=>logs.push(JSON.parse(value))});
  service.start();service.start();
  assert.equal(reads,0);
  t.mock.timers.tick(5*60000);
  assert.equal(reads,1);
  assert.equal(logs.length,0);
  t.mock.timers.tick(355*60000);
  assert.equal(reads,72);
  assert.deepEqual(logs.map(x=>x.event),['episode_nfo_checked']);
  service.stop();t.mock.timers.tick(360*60000);
  assert.equal(reads,72);
});

test('巡检关停发生在临时文件打开期间不发布正式名，重启后可续补',async t=>{
  const a=await prepare(t);
  const open=fs.open;
  let stop;
  const pause=t.mock.method(fs,'open',async(file,flags,...rest)=>{
    const f=await open(file,flags,...rest);
    if(flags&constants.O_EXCL&&path.basename(file).startsWith('.aikan-nfo-')&&!stop)stop=a.offline.stop();
    return f;
  });
  const r=await a.offline.scanEpisodeNfo();
  assert(stop);await stop;
  assert.equal(r.failed,1);
  await assert.rejects(fs.stat(a.target),{code:'ENOENT'});
  pause.mock.restore();
  await a.downloads.shutdown();await a.restart();
  assert.equal((await a.offline.scanEpisodeNfo()).created,1);
  assert.equal((await a.status()).ready,1);
});

test('补漏和下载仅记固定 NFO 阶段和错误码，错误文本不可带入路径',async()=>{
  const {nfoFailure}=await import('../episode-nfo-maintenance.mjs');
  assert.deepEqual(nfoFailure({code:'PROTECTED',nfoStage:'link',nfoCause:'EEXIST',message:'private'}),
    {code:'PROTECTED',nfoStage:'link',nfoCause:'EEXIST'});
  assert.deepEqual(nfoFailure({code:'private',nfoStage:'http://untrusted',nfoCause:'private'}),
    {code:'UNKNOWN'});
});
