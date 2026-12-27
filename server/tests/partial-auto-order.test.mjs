import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import {openDb} from "../db.mjs";
import {createDownloads} from "../downloads.mjs";
import {createOffline} from "../offline.mjs";
import {createSubscriptions} from "../subscriptions.mjs";
import {episodeFile,seasonDir} from "../library.mjs";
import {writeSeasonArchive} from "../season-archive.mjs";

async function fixture(t,{local=100,total=106,mutateSeed}={}) {
  const dataDir=await fs.mkdtemp(path.join(os.tmpdir(),"aikan-partial-order-"));
  const source="hongguo",id="1234567890123456789",taskId="dl-synthetic-abcdef";
  const db=openDb(dataDir),root=path.join(dataDir,"shorts"),seriesName="合成校正样本",
    library={root,seriesDir:path.join(root,seriesName),seriesName,groupId:"test-group",season:3,
      confirmed:true,standardNames:true,seasonFolders:true};
  const dir=seasonDir(library),stateDir=path.join(dataDir,"downloads"),stateFile=path.join(stateDir,"tasks.json");
  await fs.mkdir(dir,{recursive:true});await fs.mkdir(stateDir,{recursive:true});
  await fs.writeFile(path.join(stateDir,"settings.json"),JSON.stringify({subdir:"shorts",library:{poster:false,nfo:false,fanart:false,autoRepairOrder:true}}));
  const missing=total-local,keys=Array.from({length:total},(_,i)=>String(1000000000000000000n+BigInt(i+1)));
  const oldNumbers=Array.from({length:local},(_,i)=>i+1+(i>=local-missing?missing:0));
  const oldEpisodes=oldNumbers.map((n,i)=>({id:keys[i],name:"第 "+n+" 集"}));
  const detailFor=(episodes,full)=>({source,id,title:seriesName,builtin:true,episodes,
    seasons:[{id,season:3,episodes:episodes.length,playable:true,current:true}],seasonLookupOk:true,
    lines:[{flag:"hg",name:"红果",episodes}],finished:full,totalEpisodes:total,subscriptionComplete:full,numberRepaired:full,
    ...(full?{}:{gapRanges:[[local-missing+1,local]],gapLabel:"合成缺口"})});
  const old=detailFor(oldEpisodes,false),official=detailFor(keys.map((id,i)=>({id,name:"第 "+(i+1)+" 集"})),true);
  const task={id:taskId,source,seriesId:id,title:seriesName,library,dir,libraryData:{},
    totalEpisodes:total,finished:false,createdAt:1,updatedAt:1,status:"done",quality:"auto",keepEpisodes:true,
    merged:{status:"none",file:"",bytes:0},episodes:[],mediaStatus:{state:"complete",checkedAt:Date.now(),missing:[]}};
  const bytesById=new Map();
  for(const [i,n] of oldNumbers.entries()){
    const file=episodeFile(library,n,"",""),bytes=Buffer.from("synthetic episode "+i);
    const dest=path.join(dir,file);await fs.writeFile(dest,bytes);bytesById.set(keys[i],bytes);
    task.episodes.push({epId:keys[i],index:i,number:n,name:oldEpisodes[i].name,file,status:"done",bytes:bytes.length,total:bytes.length,
      modified:(await fs.lstat(dest)).mtimeMs,quality:"auto"});
  }
  const archive=path.join(dir,"aikanduanju-season-03.json");
  await writeSeasonArchive({root:dataDir,owners:[task],detail:old});
  assert.equal(task.archiveList.total,total);assert.equal(task.archiveList.rows.length,local);assert.equal(task.archiveList.complete,false);
  const archiveBytes=await fs.readFile(archive);
  if(mutateSeed)await mutateSeed({task,archive,dir,official,old,dataDir});
  await fs.writeFile(stateFile,JSON.stringify({version:1,tasks:[task],queue:[]}));
  let detail=old,remote=0,time=100000;
  const catalog={detail:async()=>structuredClone(detail)};
  const provider={async stream(){remote++;throw Error("fixture forbids actual downloads")}};
  const downloads=createDownloads({dataDir,catalog,provider,deferQueueStart:true,log(){}});
  await downloads.ready;
  const offline=createOffline({db,dataDir,downloads,catalog,provider,canManage:true,canDownload:true});
  const subs=createSubscriptions({db,catalog,downloads,canDownload:true,now:()=>time});
  t.after(async()=>{subs.stop();offline.stop();db.close();await fs.rm(dataDir,{recursive:true,force:true,maxRetries:4});});
  await subs.save(0,{source,id,enabled:true,autoUpdate:true,fillMissing:true,intervalHours:1,mergeOnFinish:false});
  const row=()=>subs.list(0)[0],raw=()=>JSON.parse(db.prepare("SELECT state FROM subscriptions WHERE owner=0 AND source=? AND vod_id=?").get(source,id).state);
  assert.equal(row().done,local);assert.equal(row().total,total);
  return {dataDir,downloads,db,subs,source,id,taskId,keys,library,dir,archive,archiveBytes,task,oldNumbers,local,total,detail:official,row,raw,
    official:()=>{detail=structuredClone(official)}, change:fn=>{detail=structuredClone(official);fn(detail)},
    tick:async()=>{time+=3600000;await subs.scan();}, assertNoRemote:()=>assert.equal(remote,0),
    async original(){
      for(const [i,n] of oldNumbers.entries())assert.deepEqual(await fs.readFile(path.join(dir,episodeFile(library,n,"",""))),bytesById.get(keys[i]));
      assert.deepEqual(await fs.readFile(archive),archiveBytes);
    },
    async fixed(){
      for(let i=0;i<local;i++)assert.deepEqual(await fs.readFile(path.join(dir,episodeFile(library,i+1,"",""))),bytesById.get(keys[i]));
    }};
}

test("权威新目录106集：先校正旧100集，后续订阅只加入真正缺少6个ID",async t=>{
  const f=await fixture(t);f.official();const oldKnown=f.raw().known,oldTracked=f.raw().tracked,oldGaps=f.raw().baselineGaps;
  const preview=await f.downloads.reviewOrder(f.source,f.id);
  assert.equal(preview.pending,true);
  assert.deepEqual(preview.changes.map(c=>[c.from,c.to]),[[101,95],[102,96],[103,97],[104,98],[105,99],[106,100]]);
  await f.tick();
  const row=f.row();
  assert.equal(row.autoOrderResult,"complete","已完整权威目录，不应继续卡在100/106");
  assert.equal(row.autoOrderChanged,6);assert.equal(row.done,100);assert.equal(row.total,106);
  assert.deepEqual(f.raw().known,oldKnown);assert.deepEqual(f.raw().tracked,oldTracked);assert.deepEqual(f.raw().baselineGaps,oldGaps);
  await f.fixed();assert.equal(f.downloads.list().tasks.length,1);f.assertNoRemote();
  const repaired=JSON.parse(await fs.readFile(f.archive));
  assert.equal(repaired.totalEpisodes,106);assert.equal(repaired.complete,false);
  assert.equal(repaired.episodes.filter(e=>e.status==="ready").length,100);
  assert.deepEqual(repaired.episodes.filter(e=>e.status==="missing").map(e=>e.id),f.keys.slice(100));
  await f.tick();let jobs=f.downloads.list().tasks;
  assert.equal(jobs.length,2);const added=jobs.find(x=>x.id!==f.taskId);
  assert.equal(added.status,"queued");assert.deepEqual(added.episodes.map(e=>e.epId),f.keys.slice(100));
  assert.equal(f.row().done,100);assert.equal(f.row().total,106);
  await f.tick();jobs=f.downloads.list().tasks;assert.equal(jobs.length,2);f.assertNoRemote();
});

test("新目录失去权威、分季身份不明、重复ID或集号时始终保留旧编号",async t=>{
  const f=await fixture(t,{local:4,total:6});
  for(const change of [
    d=>{d.numberRepaired=false},d=>{d.directoryPending=true},d=>{d.seasonLookupOk=false},
    d=>{d.seasons[0].season=4},d=>{d.seasons.push({...d.seasons[0]})},d=>{d.countDisputed=true},
    d=>{d.numberConflict=true},d=>{d.provisional=true},d=>{d.subscriptionComplete=false},d=>{d.finished=false},
    d=>{d.gapLabel="不明确"},d=>{d.episodes[5].id=d.episodes[4].id},
    d=>{d.episodes[5].name=d.episodes[4].name},d=>{d.source="unknown"},d=>{d.id="9999999999999999999"}
  ]) {
    f.change(change);await f.tick();await f.original();
    assert.equal(f.downloads.list().tasks.length,1);assert(!f.raw().autoOrderAudit);
  }
  f.assertNoRemote();
});

test("已有部分文件的歧义/真实失败/历史替换/合并/残留/排除均拒绝自动改号",async t=>{
  const cases={
    repeatedID:async(f,task)=>{task.episodes[1].epId=task.episodes[0].epId},
    repeatedPath:async(f,task)=>{task.episodes[1].file=task.episodes[0].file},
    missingModified:async(f,task)=>{delete task.episodes[0].modified},
    failed:async(f,task)=>{task.episodes[0].status="failed"},
    inMerged:async(f,task)=>{task.episodes[0].inMerged=true},
    superseded:async(f,task)=>{task.episodes[0].superseded=true},
    retained:async(f,task)=>{task.episodes[0].retainedFile="保留.mp4"},
    replaces:async(f,task)=>{task.episodes[0].replaces="dl-old-abcdef"},
    merged:async(f,task)=>{task.merged={status:"done",file:"合并.mp4",bytes:10}},
    foreignGroup:async(f,task)=>{task.library.season=4},
    wrongRoster:async(f,task)=>{task.archiveList.rows[0].name="待核验"},
    unknownFile:async(f)=>{await fs.writeFile(path.join(f.dir,"未知文件.mp4"),"sentinel")},
    partFile:async(f)=>{await fs.writeFile(path.join(f.dir,"下载残留.part"),"sentinel")},
    orderJournal:async(f)=>{await fs.writeFile(path.join(f.dir,".aikan-reorder-S03.json"),"sentinel")},
    excluded:async(f)=>{f.downloads.setOfflinePolicy({excluded:(s,id,ep)=>ep===f.keys.at(-1),autoOrderIdle:()=>true})},
    notOwned:async(f)=>{f.downloads.setOfflinePolicy({protected:()=>true,autoOrderIdle:()=>true})},
  };
  for(const [name,change] of Object.entries(cases))await t.test(name,async sub=>{
    const f=await fixture(sub,{local:4,total:6});f.official();
    await f.downloads.withOfflineLock(f.source,f.id,async({tasks})=>{await change(f,tasks[0])},{skipClean:true});
    await f.tick();await f.original();assert.equal(f.downloads.list().tasks.length,1);
    assert(!f.raw().autoOrderAudit||f.raw().autoOrderAudit.result!=="complete");f.assertNoRemote();
  });
});

test("原部分档案身份不符、播放占用或其他订阅偏好禁止改号，不改原件",async t=>{
  await t.test("旧JSON同字节替换尚未重认领",async sub=>{
    const f=await fixture(sub,{local:4,total:6});f.official();
    await fs.rename(f.archive,f.archive+".original");await fs.writeFile(f.archive,f.archiveBytes);
    await f.tick();await f.original();assert(!f.raw().autoOrderAudit);f.assertNoRemote();
    assert.deepEqual(await fs.readFile(f.archive+".original"),f.archiveBytes);
  });
  await t.test("真实读取锁及最近播放",async sub=>{
    const f=await fixture(sub,{local:4,total:6});f.official();
    const {PassThrough}=await import("node:stream");
    const response=new PassThrough({highWaterMark:1});response.writeHead=()=>{};
    await f.downloads.serveFile({method:"GET",headers:{}},response,f.taskId,0);
    await f.tick();await f.original();assert(!f.raw().autoOrderAudit);
    await new Promise(resolve=>{response.once("end",resolve);response.resume()});
    f.db.prepare("INSERT INTO offline_seen(user_id,k,seen,at,pos,dur) VALUES(?,?,?,?,?,?)")
      .run(0,JSON.stringify([f.source,f.id,f.keys[0]]),0,Date.now(),1,3);
    await f.tick();await f.original();f.assertNoRemote();
  });
  await t.test("另有订阅允许合并或追季",async sub=>{
    const f=await fixture(sub,{local:4,total:6});f.official();
    const uid=Number(f.db.prepare("INSERT INTO users(username,phash,salt,created_at) VALUES(?,?,?,?)")
      .run("synthetic","test","test",1).lastInsertRowid);
    await f.subs.save(uid,{source:f.source,id:f.id,mergeOnFinish:true,autoSeasons:true});
    await f.tick();await f.original();assert(!f.raw().autoOrderAudit);f.assertNoRemote();
  });
});

test("改号后的下一周期必须再次确认同一完整目录；不信任的新ID/档案身份变化不入队",async t=>{
  const f=await fixture(t,{local:4,total:6});f.official();await f.tick();await f.fixed();
  assert.equal(f.row().autoOrderResult,"complete");
  f.change(d=>{d.numberRepaired=false});await f.tick();assert.equal(f.downloads.list().tasks.length,1);
  f.change(d=>{d.episodes[5].id="1000000000000000999"});await f.tick();assert.equal(f.downloads.list().tasks.length,1);
  f.official();const bytes=await fs.readFile(f.archive);
  await fs.rename(f.archive,f.archive+".fixed");await fs.writeFile(f.archive,bytes);
  await f.tick();assert.equal(f.downloads.list().tasks.length,1);
  // 只在本地测试还原原目录项；后续真实恢复仍由原严格档案复核完成。
  await fs.rename(f.archive+".fixed",f.archive);
  await f.tick();const jobs=f.downloads.list().tasks;assert.equal(jobs.length,2);
  assert.deepEqual(jobs.find(j=>j.id!==f.taskId).episodes.map(e=>e.epId),f.keys.slice(4));f.assertNoRemote();
});

test("部分校正保存失败原子回退，保留失败审核且下轮不重复改号/下载",async t=>{
  const f=await fixture(t,{local:4,total:6});f.official();
  const rename=fs.rename;let injected=0;
  try {
    fs.rename=async(from,to)=>{
      if(to===path.join(f.dataDir,"downloads","tasks.json")&&injected===0){injected++;throw Object.assign(Error("fixture EIO"),{code:"EIO"})}
      return rename(from,to);
    };
    await f.tick();
  }finally{fs.rename=rename;}
  assert.equal(injected,1);assert.equal(f.row().autoOrderResult,"stopped");await f.original();
  assert(!((await fs.readdir(f.dir)).some(n=>n.startsWith(".aikan-reorder-"))));
  await f.tick();await f.original();assert.equal(f.downloads.list().tasks.length,1);f.assertNoRemote();
});

test("改号已提交但重建档案失败，后续不得直接补集",async t=>{
  const f=await fixture(t,{local:4,total:6});f.official();
  const rename=fs.rename;let injected=0;
  try{
    fs.rename=async(from,to)=>{
      if(to===f.archive&&injected===0){injected++;throw Object.assign(Error("fixture archive EIO"),{code:"EIO"})}
      return rename(from,to);
    };
    await f.tick();
  }finally{fs.rename=rename;}
  assert.equal(injected,1);assert.equal(f.row().autoOrderResult,"archivePending");await f.fixed();
  assert.deepEqual(await fs.readFile(f.archive),f.archiveBytes);
  await f.tick();assert.equal(f.downloads.list().tasks.length,1);
  assert.equal(f.raw().autoOrderAudit.handoff,true);f.assertNoRemote();
});

test("部分校正后的全剧持久阻断跨订阅owner、删除订阅和重启均有效",async t=>{
  const f=await fixture(t,{local:4,total:6});f.official();
  const rename=fs.rename;
  try{
    fs.rename=async(from,to)=>{if(to===f.archive)throw Object.assign(Error("fixture archive EIO"),{code:"EIO"});return rename(from,to)};
    await f.tick();
  }finally{fs.rename=rename;}
  const stateFile=path.join(f.dataDir,"downloads","tasks.json");
  const saved=JSON.parse(await fs.readFile(stateFile));
  assert.equal(saved.tasks[0].partialOrderHandoff.version,1);
  assert.deepEqual(saved.tasks[0].partialOrderHandoff.localIds,f.keys.slice(0,4));
  const uid=Number(f.db.prepare("INSERT INTO users(username,phash,salt,created_at) VALUES(?,?,?,?)")
    .run("other-synthetic","test","test",1).lastInsertRowid);
  f.subs.remove(0,f.source,f.id);
  await f.subs.save(uid,{source:f.source,id:f.id,fillMissing:true,autoUpdate:true,mergeOnFinish:false});
  assert.equal(f.downloads.list().tasks.length,1);
  await assert.rejects(f.downloads.create({source:f.source,id:f.id,mode:"selection",episodeIds:f.keys.slice(4),merge:false}),/档案尚待核验/);
  await assert.rejects(f.downloads.remove(f.taskId),/档案尚待核验/);
  await assert.rejects(f.downloads.organize(f.taskId,{season:4}),/档案尚待核验/);
  await assert.rejects(f.downloads.withOfflineLock(f.source,f.id,async()=>{}),/档案尚待核验/);
  await f.downloads.hide(f.taskId);
  f.subs.stop();
  const reopened=createDownloads({dataDir:f.dataDir,catalog:{detail:async()=>structuredClone(f.detail)},
    provider:{stream:async()=>{throw Error("no remote")}},deferQueueStart:true,log(){}});
  await reopened.ready;
  assert(reopened.offlineTasks()[0].partialOrderHandoff);
  await assert.rejects(reopened.create({source:f.source,id:f.id,mode:"selection",episodeIds:f.keys.slice(4),merge:false}),/档案尚待核验/);
  assert.equal(reopened.list().tasks.length,1);
  await f.fixed();f.assertNoRemote();
});

test("交接确认和实际入队之间档案变化，持久标记不释放；恢复后仅缺集入队",async t=>{
  const f=await fixture(t,{local:4,total:6});f.official();await f.tick();await f.fixed();
  const original=await fs.readFile(f.archive),create=f.downloads.create;
  try {
    f.downloads.create=async body=>{
      await fs.rename(f.archive,f.archive+".prior");await fs.writeFile(f.archive,original);
      return create(body);
    };
    await f.tick();
  } finally {f.downloads.create=create;}
  assert.equal(f.downloads.list().tasks.length,1);
  assert(f.downloads.offlineTasks()[0].partialOrderHandoff);
  await fs.rename(f.archive+".prior",f.archive);
  await f.tick();
  const jobs=f.downloads.list().tasks;assert.equal(jobs.length,2);
  assert.deepEqual(jobs.find(j=>j.id!==f.taskId).episodes.map(e=>e.epId),f.keys.slice(4));
  assert(!f.downloads.offlineTasks().some(x=>x.partialOrderHandoff));f.assertNoRemote();
});

test("补集入队和全剧标记原子更新失败：仍持久保留标记和原文件，续检无重复",async t=>{
  const f=await fixture(t,{local:4,total:6});f.official();await f.tick();
  const stateFile=path.join(f.dataDir,"downloads","tasks.json"),rename=fs.rename;let injected=0;
  try {
    fs.rename=async(from,to)=>{
      if(to===stateFile&&injected===0&&JSON.parse(await fs.readFile(from)).tasks.length===2){
        injected++;throw Object.assign(Error("fixture queue EIO"),{code:"EIO"});
      }return rename(from,to);
    };
    await f.tick();
  }finally{fs.rename=rename;}
  assert.equal(injected,1);assert.equal(f.downloads.list().tasks.length,1);
  assert(f.downloads.offlineTasks()[0].partialOrderHandoff);
  assert(JSON.parse(await fs.readFile(stateFile)).tasks[0].partialOrderHandoff);
  await f.fixed();await f.tick();
  const jobs=f.downloads.list().tasks;assert.equal(jobs.length,2);
  assert.deepEqual(jobs.find(j=>j.id!==f.taskId).episodes.map(e=>e.epId),f.keys.slice(4));
  assert(!f.downloads.offlineTasks().some(x=>x.partialOrderHandoff));await f.tick();
  assert.equal(f.downloads.list().tasks.length,2);f.assertNoRemote();
});

for(const scenario of ["失去订阅授权","新增播放读取","档案原目录项被替换"])
test("交接等待队列锁时"+scenario+"，不得释放持久标记或入队", {timeout:5000},async t=>{
  const f=await fixture(t,{local:4,total:6});f.official();await f.tick();await f.fixed();
  const otherId="2234567890123456789",otherEp="2234567890123456780";
  const otherDetail={source:f.source,id:otherId,title:"无关合成队列",builtin:true,
    episodes:[{id:otherEp,name:"第 1 集"}],seasons:[{id:otherId,season:1,episodes:1,playable:true,current:true}],
    seasonLookupOk:true,finished:true,totalEpisodes:1,subscriptionComplete:true};
  const other=await f.downloads.create({source:f.source,id:otherId,mode:"selection",episodeIds:[otherEp],
    subscription:true,subscriptionDetail:otherDetail,merge:false,shouldRun:()=>true});
  const stateFile=path.join(f.dataDir,"downloads","tasks.json"),rename=fs.rename;
  let release,held,atQueue;
  const gate=new Promise(r=>release=r),locked=new Promise(r=>held=r),ready=new Promise(r=>atQueue=r);
  let heldOnce=false,allowed=true,checks=0,pause,attempt,response,archiveReplaced=false;
  try{
    // 让一项无关队列操作持有queue锁并停在真实本地原子保存前。
    fs.rename=async(from,to)=>{
      if(to===stateFile&&!heldOnce){heldOnce=true;held();await gate;}
      return rename(from,to);
    };
    pause=f.downloads.pause(other.id);
    await locked;
    attempt=f.downloads.create({source:f.source,id:f.id,mode:"selection",episodeIds:f.keys.slice(4),
      subscription:true,subscriptionDetail:f.detail,merge:false,shouldRun(){
        checks++;
        if(checks===2)atQueue(); // 此次校验后立即等待被占用的queue锁
        return allowed;
      }}).then(value=>({value}),error=>({error}));
    await ready;
    if(scenario==="失去订阅授权")allowed=false;
    else if(scenario==="新增播放读取"){
      const {PassThrough}=await import("node:stream");
      response=new PassThrough({highWaterMark:1});response.writeHead=()=>{};
      await f.downloads.serveFile({method:"GET",headers:{}},response,f.taskId,0);
    } else {
      const bytes=await fs.readFile(f.archive);
      await fs.rename(f.archive,f.archive+".queue-prior");archiveReplaced=true;
      await fs.writeFile(f.archive,bytes);
    }
    release();await pause;
    const result=await attempt;
    assert(result.error,"条件变化后禁止新任务入队");
    assert.match(result.error.message,/订阅|授权|交接条件/);
  } finally {
    release();if(pause)await pause.catch(()=>{});if(attempt)await attempt;fs.rename=rename;
    if(response)await new Promise(resolve=>{response.once("end",resolve);response.resume()});
    if(archiveReplaced)await fs.rename(f.archive+".queue-prior",f.archive);
  }
  const rows=f.downloads.list().tasks;
  assert.equal(rows.length,2);assert.equal(rows.find(r=>r.id===other.id).status,"paused");
  assert(f.downloads.offlineTasks().find(x=>x.id===f.taskId).partialOrderHandoff);
  assert(JSON.parse(await fs.readFile(stateFile)).tasks.find(x=>x.id===f.taskId).partialOrderHandoff);
  await f.fixed();f.assertNoRemote();
});
