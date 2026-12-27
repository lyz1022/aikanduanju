import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { createServer } from '../http.mjs';
import { openDb } from '../db.mjs';
import { createDownloads } from '../downloads.mjs';
import { createOffline } from '../offline.mjs';
import { fail } from '../errors.mjs';

const video={timeout:40000,skip:['ffmpeg','ffprobe'].some(x=>spawnSync(x,['-version']).status!==0)&&'需要 FFmpeg'};
const detail={source:'hongguo',id:'demo',title:'离线样本',desc:'本季简介',tags:['悬疑'],builtin:true,
  subscriptionComplete:true,finished:true,totalEpisodes:2,episodes:[{id:'a',name:'第1集'},{id:'b',name:'第2集'}]};
async function until(fn){
  for(let i=0;i<1500;i++){
    if(fn())return;
    await wait(10);
  }
  assert.fail('任务没有按期结束');
}

async function site(dataDir,platform){
  const db=openDb(dataDir);
  const downloads=createDownloads({dataDir,...platform,log(){}});
  await downloads.ready;
  // 应用状态在 downloads 下，模拟 NAS 的独立媒体挂载，迁移时只复制 shorts。
  await downloads.setSettings({subdir:'shorts'});
  const options={db,downloads,...platform,dataDir,canManage:true};
  const offline=createOffline(options);
  const server=createServer({...options,offline,token:'test-only',sources:{},webDir:process.cwd()});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const origin='http://127.0.0.1:'+server.address().port;
  const request=(url,headers={})=>fetch(origin+url,{headers:{authorization:'Bearer test-only',...headers}});
  const run=async op=>{
    const {jobId}=await offline.action(0,op,{});
    assert(jobId);
    await until(()=>offline.job(0,jobId).status!=='running');
    const job=offline.job(0,jobId);
    assert.equal(job.status,'done',job.message);
    return job.report;
  };
  const season=async ()=>{
    const {items}=await offline.list(0);
    assert.equal(items.length,1);
    return items[0];
  };
  const play=async row=>{
    const res=await request(row.file,{range:'bytes=0-7'});
    assert.equal(res.status,206);
    assert.equal(Buffer.from(await res.arrayBuffer()).toString('ascii',4),'ftyp');
  };
  const verify=async ()=>{
    const s=await season();
    assert.equal(s.archive,true);
    assert.equal(s.archiveComplete,true);
    assert.equal(s.desc,detail.desc);
    assert.deepEqual(s.tags,detail.tags);
    assert.deepEqual(s.episodes.map(e=>[e.id,e.status]),[['a','ready'],['b','ready']]);
    assert.match(s.cover,/^\/api\/offline\/poster\//);
    assert.equal((await fetch(origin+s.cover)).status,401);
    const poster=await request(s.cover);
    assert.equal(poster.status,200);
    assert.equal(poster.headers.get('content-type'),'image/jpeg');
    assert.equal(Buffer.from(await poster.arrayBuffer()).readUInt16BE(0),0xffd8);
    for(const ep of s.episodes)await play(ep);
    return {source:s.source,seriesId:s.seriesId};
  };
  const merge=async work=>{
    assert.equal((await offline.action(0,'merge',work)).ok,true);
    const s=await season();
    assert(s.merged?.bytes>0);
    await play(s.merged);
    for(const ep of s.episodes)await play(ep);
  };
  const close=()=>{server.close();offline.stop();db.close();};
  return {downloads,offline,run,season,verify,merge,play,close};
}

test('下架后原库与空库均可读取本地海报、播放和合并，不再请求平台；恢复的分集不能被清理',video,async t=>{
  const tmp=await mkdtemp(path.join(tmpdir(),'archive-offline-'));
  const sites=[];
  t.after(async()=>{
    for(const s of sites)s.close();
    await rm(tmp,{recursive:true,force:true,maxRetries:3});
  });
  const file=path.join(tmp,'样本.mp4');
  execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','testsrc2=s=320x480:d=1','-c:v','libx264','-movflags','+faststart',file]);
  const data=await readFile(file);
  const forbidden=[];
  let delisted=false;
  const check=method=>{
    if(!delisted)return;
    forbidden.push(method);
    throw fail('NOT_FOUND','来源已下架');
  };
  const platform={
    catalog:{async detail(){check('detail');return structuredClone(detail);},async cover(){check('cover');throw fail('NOT_FOUND','海报缺失');}},
    provider:{async stream(){check('stream');return {codec:'h264',quality:'720p',total:data.length,chunk:async()=>data};},
      async quality(){check('quality');return {tiers:[{height:480}]};}}
  };
  const original=await site(path.join(tmp,'原库'),platform);
  sites.push(original);
  const d=original.downloads;
  const job=await d.create({source:detail.source,id:detail.id,mode:'selection',episodeIds:['a','b'],quality:'best',merge:false});
  await until(()=>!d.list().tasks.some(t=>['running','queued','merging'].includes(t.status)));
  assert.equal(d.get(job.id).status,'done');
  const backfill=await original.run('backfill');
  assert.equal(backfill.failed,0);
  assert.equal(backfill.complete,1);
  assert.equal(backfill.posters,1);
  assert.equal(backfill.nfo,1);
  delisted=true;
  const work=await original.verify();

  const clean=await site(path.join(tmp,'新库'),platform);
  sites.push(clean);
  await cp(d.rootDir,clean.downloads.rootDir,{recursive:true});
  assert.deepEqual(clean.downloads.offlineTasks(),[]);
  const legacy=await site(path.join(tmp,'旧版资料'),platform);
  sites.push(legacy);
  await cp(d.rootDir,legacy.downloads.rootDir,{recursive:true,filter:file=>!file.endsWith('.json')});
  assert.equal((await legacy.run('rebuild')).nfo,1);
  const local=await legacy.season();
  assert.equal(local.archiveComplete,false);
  assert.equal(local.desc,detail.desc);
  assert.equal(local.episodes.length,2);
  await legacy.play(local.episodes[0]);
  await assert.rejects(legacy.offline.action(0,'merge',{source:local.source,seriesId:local.seriesId}),{code:'BAD_INPUT'});
  await original.merge(work);
  const report=await clean.run('rebuild');
  assert.equal(report.seasons,1);
  assert.equal(report.episodes,2);
  assert.equal((await clean.run('rebuild')).seasons,0);
  const restored=await clean.verify();
  assert.equal(restored.source,'archive');
  assert.notEqual(restored.seriesId,work.seriesId);
  const season=await clean.season();
  await assert.rejects(clean.offline.action(0,'preview',{groups:[{...restored,ids:['a']}],watchedOnly:false}),
    e=>['BAD_INPUT','PROTECTED'].includes(e.code));
  await assert.rejects(clean.downloads.remove(season.taskId),e=>['BAD_INPUT','PROTECTED'].includes(e.code));
  const archiveFile=path.join(season.dir,'aikanduanju-season-01.json');
  const archive=await readFile(archiveFile);
  await writeFile(archiveFile,Buffer.concat([archive,Buffer.from(' ')]));
  await assert.rejects(clean.offline.action(0,'merge',restored),{code:'BAD_INPUT'});
  await writeFile(archiveFile,archive);
  await clean.merge(restored);
  sites.pop().close();
  const restart=await site(path.join(tmp,'新库'),platform);
  sites.push(restart);
  assert.deepEqual(await restart.verify(),restored);
  assert((await restart.season()).merged?.bytes>0);
  assert.deepEqual(forbidden,[]);
});
