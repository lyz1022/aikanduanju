import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { inspectSeasonArchive, writeSeasonArchive, localMergeDetail, rebindSeasonArchive } from '../season-archive.mjs';

async function fixture(t){
  const root=await fs.mkdtemp(path.join(tmpdir(),'aikan-season-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const seriesDir=path.join(root,'短剧'),dir=path.join(seriesDir,'Season 01');
  await fs.mkdir(dir,{recursive:true});
  const task={source:'test',seriesId:'season1',title:'短剧',dir,episodes:[],
    library:{seriesName:'短剧',season:1,seriesDir},libraryData:{desc:'本季简介'}};
  for(const number of [1,2]){
    const file=number+'.mp4';
    await fs.writeFile(path.join(dir,file),'sample');
    task.episodes.push({epId:'ep'+number,number,file,bytes:6,status:'done'});
  }
  const options={root,owners:[task],settings:{poster:false,nfo:false}};
  const detail={source:task.source,id:task.seriesId,finished:true,subscriptionComplete:true,
    episodes:task.episodes.map(e=>({id:e.epId,number:e.number}))};
  const file=path.join(dir,'aikanduanju-season-01.json');
  return {root,dir,task,file,options,detail};
}

test('只读复核区分缺失、资料变化、分集变化，完整时不重复改写',async t=>{
  const {options,file,dir,task,detail}=await fixture(t);
  const initial=await inspectSeasonArchive(options);
  assert.equal(initial.archive,'missing');
  assert.deepEqual(initial.missing,['archive']);
  const written=await writeSeasonArchive({...options,detail});
  assert(written.complete);
  const st=await fs.stat(file);
  assert.equal((await inspectSeasonArchive(options)).archive,'ok');
  const again=await writeSeasonArchive(options);
  assert.deepEqual(again,written);
  assert.equal((await fs.stat(file)).ino,st.ino);
  task.libraryData.fanart='https://example.test/landscape.jpg';
  assert.deepEqual((await inspectSeasonArchive({...options,settings:{}})).missing,
    ['tvshowNfo','seasonNfo','seriesPoster','seasonPoster','fanart']);
  await fs.unlink(path.join(dir,'1.mp4'));
  assert.equal((await inspectSeasonArchive(options)).archive,'stale');
  assert.equal((await writeSeasonArchive(options)).complete,false);
  assert.equal((await inspectSeasonArchive(options)).archive,'ok');
});

test('旧版多链接 JSON 仅以同目录原子替换刷新清单引用，保留另一个目录项和本地合并资格',async t=>{
  const {options,file,root,dir,task,detail}=await fixture(t);
  await writeSeasonArchive({...options,detail});
  delete task.archiveRecord.dev;
  delete task.archiveRecord.ino;
  const backup=path.join(root,'副本.json');
  await fs.link(file,backup);
  const before=await fs.readFile(file);
  assert.equal((await inspectSeasonArchive(options)).archive,'ok');
  assert.equal((await localMergeDetail(root,[task])).episodes.length,2);
  await fs.writeFile(path.join(dir,'season.nfo'),'<season><seasonnumber>1</seasonnumber></season>');
  const inspection=await inspectSeasonArchive(options);
  assert.equal(inspection.archive,'stale');
  await writeSeasonArchive({...options,refs:inspection.refs});
  assert.equal((await inspectSeasonArchive(options)).archive,'ok');
  assert.equal(JSON.parse(await fs.readFile(file)).images.seasonNfo,'Season 01/season.nfo');
  assert.deepEqual(await fs.readFile(backup),before);
  assert.notEqual((await fs.stat(backup)).ino,(await fs.stat(file)).ino);
  assert.equal((await fs.stat(file)).ino,task.archiveRecord.ino);
  assert.equal((await fs.readdir(dir)).filter(v=>v.endsWith('.tmp')).length,0);
});

test('手改、同大小同时间替换、无归属及符号链接的清单均不能被覆盖',async t=>{
  const {options,file,root,task}=await fixture(t);
  await writeSeasonArchive(options);
  const old=task.archiveRecord;
  const backup=path.join(root,'副本.json');
  await fs.link(file,backup);
  async function reject(){
    const before=await fs.readFile(backup);
    assert.equal((await inspectSeasonArchive(options)).archive,'conflict');
    await assert.rejects(writeSeasonArchive(options),{code:'BUSY'});
    assert.deepEqual(await fs.readFile(backup),before);
  }
  const original=await fs.readFile(file,'utf8');
  await fs.writeFile(file,original.replace('本季简介','手工编辑'));
  old.modified=(await fs.stat(file)).mtimeMs;
  await reject();
  await fs.unlink(file);
  await fs.writeFile(file,original);
  old.modified=(await fs.stat(file)).mtimeMs;
  await reject();
  delete task.archiveRecord;
  await reject();
  await fs.unlink(file);
  await fs.symlink(backup,file);
  task.archiveRecord=old;
  await reject();
  assert((await fs.lstat(file)).isSymbolicLink());
});


// 只通过显式维护入口重新登记，普通 inspect/write/merge 保留原来的拒绝契约。
async function identityFixture(t){
  const f=await fixture(t);
  f.task.library.groupId="fixture-group";
  for(const e of f.task.episodes)e.modified=(await fs.stat(path.join(f.dir,e.file))).mtimeMs;
  f.task.episodes[1].epId="本地测试标识";
  f.detail.episodes[1].id=f.task.episodes[1].epId;
  await writeSeasonArchive({...f.options,detail:f.detail});
  f.original=await fs.readFile(f.file);
  await fs.rename(f.file,f.file+".original");
  await fs.writeFile(f.file,f.original);
  await fs.utimes(f.file,new Date("2020-01-01"),new Date("2020-01-01"));
  assert.notEqual((await fs.stat(f.file)).ino,f.task.archiveRecord.ino);
  assert.equal((await inspectSeasonArchive(f.options)).archive,"conflict");
  return f;
}
test("身份恢复仅重新登记原字节和原分集资料，普通入口仍严格且幂等",async t=>{
  const f=await identityFixture(t);
  const old=f.task.archiveRecord;
  const st=await fs.stat(f.file);
  await assert.rejects(localMergeDetail(f.root,[f.task]),{code:"BAD_INPUT"});
  await assert.rejects(writeSeasonArchive(f.options),{code:"BUSY"});
  const repaired=await rebindSeasonArchive(f.options);
  assert.equal(repaired.result.archive,"ok");
  assert.equal(f.task.archiveRecord,old,"返回候选前不得改变其他全局快照可见的任务登记");
  assert.equal(repaired.apply(),true);
  assert.equal(f.task.archiveRecord.ino,st.ino);
  assert.equal(f.task.archiveRecord.modified,st.mtimeMs);
  assert.equal(f.task.archiveRecord.digest,old.digest);
  assert.deepEqual(await fs.readFile(f.file),f.original);
  assert.equal((await fs.stat(f.file)).mtimeMs,st.mtimeMs);
  assert.equal((await fs.stat(f.file)).ino,st.ino);
  assert.equal((await inspectSeasonArchive(f.options)).archive,"ok");
  assert.equal((await localMergeDetail(f.root,[f.task])).episodes.length,2);
  assert.equal(await rebindSeasonArchive(f.options),null);
  repaired.rollback();
  assert.equal(f.task.archiveRecord,old);
  assert.equal((await inspectSeasonArchive(f.options)).archive,"conflict");
});
test("真实内容、大小、路径、来源、分组、季、分集变更及无登记均拒绝",async t=>{
  const cases={
    digest:f=>{f.task.archiveRecord.digest="0".repeat(64);},
    missing:f=>{delete f.task.archiveRecord;},
    path:f=>{f.task.archiveRecord.path=f.file+".wrong";},
    size:f=>{f.task.archiveRecord.bytes++;},
    source:f=>{f.task.source="wrong";},
    group:f=>{f.task.library.groupId="wrong";},
    season:f=>{f.task.library.season=2;},
    number:f=>{f.task.episodes[1].number=3;},
    episodeId:f=>{f.task.episodes[1].epId="wrong";},
    filename:f=>{f.task.episodes[1].file=f.task.episodes[0].file;},
    episodeBytes:f=>{f.task.episodes[1].bytes++;},
    missingModified:f=>{delete f.task.episodes[1].modified;},
    changedModified:f=>{f.task.episodes[1].modified+=1000;},
    episodeStatus:f=>{f.task.episodes[1].status="failed";},
    metadata:f=>{f.task.libraryData.desc="变化后不能就地更新旧档案";},
    content:async f=>{await fs.writeFile(f.file,f.original.toString().replace("本季简介","真实改动"));},
    hardlink:async f=>{await fs.link(f.file,f.file+".hardlink");},
    symlink:async f=>{await fs.unlink(f.file);await fs.symlink(f.file+".original",f.file);},
  };
  for(const [name,change] of Object.entries(cases))await t.test(name,async sub=>{
    const f=await identityFixture(sub);
    await change(f);
    const record=structuredClone(f.task.archiveRecord);
    const bytes=await fs.readFile(f.file);
    assert.equal(await rebindSeasonArchive(f.options),null);
    assert.deepEqual(f.task.archiveRecord,record);
    assert.deepEqual(await fs.readFile(f.file),bytes);
  });
});
test("两次打开之间出现同字节替换仍拒绝登记",async t=>{
  const f=await identityFixture(t);
  const record=structuredClone(f.task.archiveRecord);
  const originalOpen=fs.open;let count=0;
  try{
    fs.open=async function(file,...args){
      if(file===f.file&&++count===3){
        await fs.rename(file,file+".raced");
        await fs.writeFile(file,f.original);
      }
      return originalOpen(file,...args);
    };
    assert.equal(await rebindSeasonArchive(f.options),null);
  }finally{fs.open=originalOpen;}
  assert.equal(count,3);
  assert.deepEqual(f.task.archiveRecord,record);
  assert.deepEqual(await fs.readFile(f.file),f.original);
});
test("独立下载服务异常退出、严格保存失败、恢复处理状态和重启幂等",async t=>{
  const f=await identityFixture(t);
  const root=f.root,stateDir=path.join(root,"downloads"),stateFile=path.join(stateDir,"tasks.json");
  await fs.mkdir(stateDir,{recursive:true});
  await fs.writeFile(path.join(stateDir,"settings.json"),JSON.stringify({library:{poster:false,nfo:false}}));
  const task=f.task;
  Object.assign(task,{id:"dl-fixture-abcdef",status:"done",createdAt:1,updatedAt:1,
    merged:{status:"none",file:"",bytes:0},finished:true,mediaStatus:{state:"processing"}});
  const other={id:"dl-other-abcdef",source:"test",seriesId:"different",title:"synthetic other",dir:path.join(root,"elsewhere"),status:"done",episodes:[],merged:{status:"none"},createdAt:1,updatedAt:1};
  const seed=()=>JSON.stringify({version:1,tasks:[task,other],queue:[]});
  await fs.writeFile(stateFile,seed());
  const before=structuredClone(task.archiveRecord);
  const files=await Promise.all(task.episodes.map(e=>fs.readFile(path.join(task.dir,e.file))));
  // 每次新进程加载真正的下载任务索引。仅对合成数据的原子 rename 边界注入失败/退出。
  const script=`
    import fs from "node:fs/promises";
    import path from "node:path";
    import assert from "node:assert/strict";
    import {createDownloads} from "./server/downloads.mjs";
    import {createServer} from "./server/http.mjs";
    const [root,mode]=process.argv.slice(1);
    let remote=0;
    const unavailable=async()=>{remote++;throw new Error("network forbidden");};
    const d=createDownloads({dataDir:root,catalog:{detail:unavailable,cover:unavailable},provider:{stream:unavailable},deferQueueStart:true,log(){}});
    await d.ready;
    const id="dl-fixture-abcdef",old=d.offlineTasks()[0].archiveRecord;
    if(mode==="crash"||mode==="crash-after"||mode==="fail"){
      assert.equal(d.get(id).mediaStatus.state,"pending");
      const rename=fs.rename;let otherSave,failedOnce=false;
      fs.rename=async (from,to)=>{
        if(to===path.join(root,"downloads","tasks.json")){
          if(mode==="crash")process.kill(process.pid,"SIGKILL");
          if(mode==="crash-after"){await rename(from,to);process.kill(process.pid,"SIGKILL");}
          if(!failedOnce){failedOnce=true;otherSave=d.hide("dl-other-abcdef");throw Object.assign(new Error("fixture save failed"),{code:"EIO"});}
          return rename(from,to);
        }
        return rename(from,to);
      };
      try{await d.media.tick();}
      finally{fs.rename=rename;}
      if(otherSave){await otherSave;assert.equal(d.get("dl-other-abcdef").hidden,true);}
      assert.equal(d.get(id).mediaStatus.state,"pending");
      assert.deepEqual(d.offlineTasks()[0].archiveRecord,old);
    }else{
      await d.media.tick();
      assert.equal(d.get(id).mediaStatus.state,"complete");
      if(mode==="again")assert.deepEqual(d.offlineTasks()[0].archiveRecord,old);
    }
    const server=createServer({dataDir:root,downloads:d,sources:{},webDir:process.cwd()});
    await new Promise(r=>server.listen(0,"127.0.0.1",r));
    try{
      const res=await fetch("http://127.0.0.1:"+server.address().port+"/api/downloads?view=tasks");
      assert.equal(res.status,200);
      const row=(await res.json()).tasks.find(x=>x.id===id);
      assert.equal(row.mediaStatus.state,mode==="fail"?"pending":"complete");
      assert.equal(row.progress.done,2);assert.equal(row.progress.failed,0);
    }finally{server.close();}
    assert.equal(remote,0);
    console.log("verified",mode);
  `;
  const run=mode=>spawnSync(process.execPath,["--input-type=module","-e",script,root,mode],
    {cwd:path.resolve(import.meta.dirname,"../.."),encoding:"utf8",timeout:20000});
  const load=async()=>JSON.parse(await fs.readFile(stateFile)).tasks[0];
  const unchanged=async()=>{
    assert.deepEqual(await fs.readFile(f.file),f.original);
    assert.deepEqual(await Promise.all(task.episodes.map(e=>fs.readFile(path.join(task.dir,e.file)))),files);
  };
  const crash=run("crash");
  assert.equal(crash.signal,"SIGKILL",crash.stderr);
  assert.equal((await load()).mediaStatus.state,"pending");
  assert.deepEqual((await load()).archiveRecord,before);
  await unchanged();
  let result=run("fail");
  assert.equal(result.status,0,result.stderr);
  assert.deepEqual((await load()).archiveRecord,before);
  assert.equal((await load()).mediaStatus.state,"pending");
  assert.equal(JSON.parse(await fs.readFile(stateFile)).tasks.find(x=>x.id===other.id).hidden,true);
  await unchanged();
  result=run("commit");
  assert.equal(result.status,0,result.stderr);
  const after=await load();
  assert.equal(after.mediaStatus.state,"complete");
  assert.notEqual(after.archiveRecord.ino,before.ino);
  assert.equal(after.archiveRecord.digest,before.digest);
  await unchanged();
  result=run("again");
  assert.equal(result.status,0,result.stderr);
  assert.deepEqual((await load()).archiveRecord,after.archiveRecord);
  assert.deepEqual((await load()).mediaStatus,after.mediaStatus);
  await unchanged();
  // 恢复合成的未登记状态后，在真实原子rename返回前杀死仅为本测试创建的进程。
  await fs.writeFile(stateFile,seed());
  const afterRename=run("crash-after");
  assert.equal(afterRename.signal,"SIGKILL",afterRename.stderr);
  const committed=await load();
  assert.equal(committed.mediaStatus.state,"complete");
  assert.equal(committed.archiveRecord.digest,before.digest);
  assert.equal(committed.archiveRecord.ino,after.archiveRecord.ino);
  await unchanged();
  result=run("again");assert.equal(result.status,0,result.stderr);
  assert.deepEqual((await load()).archiveRecord,committed.archiveRecord);
  assert.deepEqual((await load()).mediaStatus,committed.mediaStatus);
  await unchanged();
});

test("独立SQLite WAL进程异常退出：恢复已提交订阅和观看记录，不保留未提交事务",async t=>{
  const dir=await fs.mkdtemp(path.join(tmpdir(),"aikan-wal-crash-"));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const script=`
    import {openDb} from "./server/db.mjs";
    const db=openDb(process.argv[1]);
    const insert=db.prepare("INSERT INTO subscriptions(owner,source,vod_id,revision,enabled,options,state,next_check,created_at) VALUES(0,'test',?,?,1,'{}','{}',0,0)");
    db.exec("BEGIN IMMEDIATE");
    insert.run("committed","r1");
    db.exec("INSERT INTO users(id,username,phash,salt,created_at) VALUES(1,'synthetic','x','y',0)");
    db.exec("INSERT INTO history(user_id,source,vod_id,title,updated_at) VALUES(1,'test','committed','sample',1)");
    db.exec("COMMIT");
    db.exec("BEGIN IMMEDIATE");insert.run("not-committed","r2");
    db.exec("UPDATE history SET pos=40 WHERE user_id=1 AND vod_id='committed'");
    process.kill(process.pid,"SIGKILL");
  `;
  const crashed=spawnSync(process.execPath,["--input-type=module","-e",script,dir],{cwd:path.resolve(import.meta.dirname,"../.."),encoding:"utf8",timeout:15000});
  assert.equal(crashed.signal,"SIGKILL",crashed.stderr);
  const {openDb}=await import("../db.mjs");const db=openDb(dir);
  try{
    assert.deepEqual(db.prepare("SELECT vod_id FROM subscriptions ORDER BY vod_id").all().map(x=>x.vod_id),["committed"]);
    assert.equal(db.prepare("SELECT pos FROM history WHERE user_id=1").get().pos,0);
    assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check,"ok");
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(),[]);
  }finally{db.close();}
});


test("关闭两次核验句柄时，全局快照可见的档案登记保持旧值直到严格提交",async t=>{
  const f=await identityFixture(t), old=f.task.archiveRecord;
  const snapshots=[];const open=fs.open;
  try{
    fs.open=async function(file,...args){
      const handle=await open(file,...args);
      if(file===f.file){const close=handle.close.bind(handle);handle.close=async()=>{
        await new Promise(r=>setImmediate(r));
        snapshots.push(JSON.parse(JSON.stringify(f.task.archiveRecord)));return close();
      };}
      return handle;
    };
    const candidate=await rebindSeasonArchive(f.options);assert(candidate);
    assert(snapshots.length>=2);assert(snapshots.every(x=>x.ino===old.ino&&x.digest===old.digest));
    assert.equal(f.task.archiveRecord,old);
    assert(candidate.apply());assert.notEqual(f.task.archiveRecord.ino,old.ino);
    candidate.rollback();assert.equal(f.task.archiveRecord,old);
    assert.deepEqual(await fs.readFile(f.file),f.original);
  }finally{fs.open=open;}
});


test("已有其他系列任务声明同一档案路径时，维护入口不重新认领",async t=>{
  const f=await identityFixture(t),dir=path.join(f.root,"downloads");await fs.mkdir(dir);
  const task=Object.assign(f.task,{id:"dl-fixture-abcdef",status:"done",createdAt:1,updatedAt:1,merged:{status:"none",file:"",bytes:0},mediaStatus:{state:"pending",nextRetryAt:0,attempts:0}});
  const other={...structuredClone(task),id:"dl-other-abcdef",seriesId:"different",episodes:[],mediaStatus:undefined,archiveRecord:{...task.archiveRecord}};
  await fs.writeFile(path.join(dir,"settings.json"),JSON.stringify({library:{poster:false,nfo:false}}));
  await fs.writeFile(path.join(dir,"tasks.json"),JSON.stringify({version:1,tasks:[task,other],queue:[]}));
  const {createDownloads}=await import("../downloads.mjs");
  let remote=0;const unavailable=async()=>{remote++;throw new Error("network forbidden");};
  const d=createDownloads({dataDir:f.root,deferQueueStart:true,catalog:{detail:unavailable,cover:unavailable},provider:{stream:unavailable},log(){}});
  await d.ready;await d.media.tick();
  const saved=d.offlineTasks().find(x=>x.id===task.id);
  assert.deepEqual(saved.archiveRecord,task.archiveRecord);
  assert.notEqual(d.get(task.id).mediaStatus.state,"complete");
  assert.deepEqual(await fs.readFile(f.file),f.original);assert.equal(remote,0);
});

test('进程启动不等六小时：只恢复原字节身份，真冲突原计划不变，重启幂等',async t=>{
  const f=await identityFixture(t),stateDir=path.join(f.root,'downloads'),stateFile=path.join(stateDir,'tasks.json');
  await fs.mkdir(stateDir,{recursive:true});
  await fs.writeFile(path.join(stateDir,'settings.json'),JSON.stringify({library:{poster:false,nfo:false}}));
  const id='dl-boot-abcdef',at=Date.now(),original=structuredClone(f.task.archiveRecord);
  Object.assign(f.task,{id,status:'done',createdAt:1,updatedAt:1,merged:{status:'none',file:'',bytes:0},
    mediaCheckAt:at+21600000,mediaProcessedAt:100,mediaStatus:{state:'failed',attempts:3,firstFailureAt:at,
      checkedAt:at,nextRetryAt:0,missing:['分季 JSON 档案'],message:'档案与应用记录不符，已保留原文件'}});
  const seed=async()=>fs.writeFile(stateFile,JSON.stringify({version:1,tasks:[f.task],queue:[]}));
  const load=async()=>JSON.parse(await fs.readFile(stateFile)).tasks[0];
  const script=`
    import assert from 'node:assert/strict';
    import {setTimeout as wait} from 'node:timers/promises';
    import {createDownloads} from './server/downloads.mjs';
    const [dataDir,mode]=process.argv.slice(1);let remote=0,rebound=0;
    const no=async()=>{remote++;throw Error('fixture disallows remote');};
    const d=createDownloads({dataDir,catalog:{detail:no,cover:no},provider:{stream:no},
      deferQueueStart:true,log(x){if(JSON.parse(x).event==='media_archive_identity_rebound')rebound++}});
    await d.ready;d.media.start();
    if(mode==='commit'){
      for(let i=0;i<250&&rebound===0;i++)await wait(10);
      assert.equal(rebound,1);
    }else{
      await new Promise(r=>setImmediate(r));
      await d.media.tick();
      assert.equal(rebound,0);
    }
    const s=d.get('dl-boot-abcdef');
    assert.equal(s.progress.done,2);assert.equal(s.mediaStatus.state,mode==='reject'?'failed':'complete');
    assert.equal(remote,0);d.media.stop();
  `;
  const run=mode=>{const r=spawnSync(process.execPath,['--input-type=module','-e',script,f.root,mode],
    {cwd:path.resolve(import.meta.dirname,'../..'),encoding:'utf8',timeout:10000});assert.equal(r.status,0,r.stderr)};
  const videoBytes=await Promise.all(f.task.episodes.map(e=>fs.readFile(path.join(f.dir,e.file))));
  await seed();
  const altered=Buffer.from(f.original.toString().replace('本季简介','用户修改'));
  assert.notDeepEqual(altered,f.original);
  await fs.writeFile(f.file,altered);
  run('reject');let row=await load();
  assert.deepEqual(row.mediaStatus,f.task.mediaStatus);assert.equal(row.mediaProcessedAt,100);
  assert.deepEqual(row.archiveRecord,original);assert.deepEqual(await fs.readFile(f.file),altered);
  await fs.writeFile(f.file,f.original);
  run('commit');const done=await load();
  assert.equal(done.mediaStatus.state,'complete');assert.equal(done.archiveRecord.digest,original.digest);
  assert.notEqual(done.archiveRecord.ino,original.ino);
  run('again');row=await load();assert.deepEqual(row.mediaStatus,done.mediaStatus);
  assert.deepEqual(row.archiveRecord,done.archiveRecord);
  assert.deepEqual(await fs.readFile(f.file),f.original);
  assert.deepEqual(await Promise.all(f.task.episodes.map(e=>fs.readFile(path.join(f.dir,e.file)))),videoBytes);
});

// 旧父任务部分失败、两条历史全失败，后来独立子任务补齐。同一季的分集文件
// 只由唯一成功任务认领；旧失败计划名不代表磁盘所有权。
async function recoveredPairFixture(t,{incompleteProof=false,missing=false}={}){
  const f=await fixture(t),parent=f.task;
  parent.library.groupId='fixture-pair';
  Object.assign(parent,{id:'dl-parent-aaaaaa',status:'done',createdAt:1,updatedAt:1,
    merged:{status:'none',file:'',bytes:0},totalEpisodes:2});
  for(const e of parent.episodes)e.modified=(await fs.stat(path.join(f.dir,e.file))).mtimeMs;
  const recovered={...parent.episodes[1]},failed={...recovered,status:'failed',bytes:0};
  delete failed.modified;
  parent.episodes[1]=failed;
  const history=n=>({...parent,id:'dl-history'+n+'-bbbbbb',status:'failed',episodes:[{...failed}]});
  const child={...parent,id:'dl-child-cccccc',episodes:[{...recovered}],createdAt:2,updatedAt:2};
  f.detail.subscriptionComplete=!incompleteProof;
  const owners=[parent,history(1),history(2),...(missing?[]:[child])];
  await writeSeasonArchive({...f.options,detail:f.detail});
  f.options.owners=owners;
  const doc=await writeSeasonArchive({...f.options,detail:f.detail});
  assert.equal(doc.complete,!incompleteProof&&!missing);
  assert.equal(doc.episodes.filter(e=>e.status==='ready').length,missing?1:2);
  assert.equal(owners.filter(t=>t.archiveRecord).length,1);
  assert.equal((await inspectSeasonArchive(f.options)).archive,'ok');
  const original=await fs.readFile(f.file);
  await fs.rename(f.file,f.file+'.original');
  await fs.writeFile(f.file,original);
  await fs.utimes(f.file,new Date('2020-01-01'),new Date('2020-01-01'));
  assert.equal((await inspectSeasonArchive(f.options)).archive,'conflict');
  return {...f,owners,parent,child,original,doc};
}

test('多条失败历史已由唯一成功补集完全恢复：只重新登记原字节，保留非官方完结标记',async t=>{
  for(const incompleteProof of [false,true]){
    const f=await recoveredPairFixture(t,{incompleteProof});
    const old=f.owners.map(t=>structuredClone(t));
    const rebind=await rebindSeasonArchive(f.options);
    assert.equal(rebind?.result.archive,'ok');
    assert.deepEqual(f.owners,old,'候选阶段不得改变历史');
    assert(rebind.apply());
    assert.equal((await inspectSeasonArchive(f.options)).archive,'ok');
    const next=f.child.archiveRecord;
    assert.equal(next.digest,old.at(-1).archiveRecord.digest);
    assert.equal(next.complete,!incompleteProof);
    for(let i=0;i<old.length-1;i++)assert.deepEqual(f.owners[i],old[i]);
    for(let i=0;i<old.length;i++){
      assert.deepEqual(f.owners[i].episodes,old[i].episodes);
      assert.equal(f.owners[i].status,old[i].status);
    }
    assert.deepEqual(await fs.readFile(f.file),f.original);
    rebind.rollback();
    assert.deepEqual(f.owners,old);
  }
});

test('历史失败只能作为已经解决的历史：未知、未恢复、重复成功和不合格所有权均拒绝',async t=>{
  const reject={
    '同一成功owner伪失败':f=>f.child.episodes.unshift({...f.parent.episodes[1]}),
    '重复成功同文件':f=>f.parent.episodes.push({...f.child.episodes[0]}),
    '旧失败带非零bytes':f=>f.owners[1].episodes[0].bytes=1,
    '旧失败带修改时间':f=>f.owners[1].episodes[0].modified=f.child.episodes[0].modified,
    '旧失败带保留文件':f=>f.owners[1].episodes[0].retainedFile='preserved.mp4',
    '旧失败有替换所有者':f=>f.owners[1].episodes[0].replaces=f.parent.id,
    '旧失败有恢复授权':f=>f.owners[1].episodes[0].restoreStamp='stamp',
    '旧失败有替换失效文件':f=>f.owners[1].episodes[0].replacesMissing=[f.parent.id],
    '旧失败来自修复任务':f=>f.owners[1].replacement='repair',
    '补集有被替换历史':f=>f.owners[1].episodes[0].superseded=true,
    '旧失败属于合并':f=>f.owners[1].episodes[0].inMerged=true,
    '旧失败指向不同路径':f=>f.owners[1].episodes[0].file='another.mp4',
    '旧失败丢失计划名':f=>delete f.owners[1].episodes[0].file,
    '旧失败记录已被排除但成功文件仍在':f=>f.options.excluded=(source,id,epId)=>epId===f.child.episodes[0].epId,
    '旧失败ID不符':f=>f.owners[1].episodes[0].epId='unknown',
    '旧失败集号不符':f=>f.owners[1].episodes[0].number=3,
    '非失败重复':f=>f.owners[1].episodes[0].status='pending',
    '非终态历史':f=>f.owners[1].status='interrupted',
    '失败owner内含成功':f=>f.child.status='failed',
    '分集真实文件身份改变':async f=>fs.utimes(path.join(f.dir,f.child.episodes[0].file),new Date('2021-01-01'),new Date('2021-01-01')),
    '双归属':f=>f.parent.archiveRecord=structuredClone(f.child.archiveRecord),
    '档案本体变化':async f=>fs.writeFile(f.file,Buffer.from(f.original.toString().replace('短剧','异剧'))),
  };
  for(const [name,change] of Object.entries(reject))await t.test(name,async st=>{
    const f=await recoveredPairFixture(st);
    await change(f);const before=structuredClone(f.owners),original=await fs.readFile(f.file);
    assert.equal(await rebindSeasonArchive(f.options),null);
    assert.deepEqual(f.owners,before);assert.deepEqual(await fs.readFile(f.file),original);
  });
  const f=await recoveredPairFixture(t,{missing:true});
  assert.equal(await rebindSeasonArchive(f.options),null,'真实缺集仍待处理');
});

test('补集多owner 启动/到期严格登记、原子失败和进程崩溃后可复验',async t=>{
  const f=await recoveredPairFixture(t,{incompleteProof:true});
  const {root,parent,child,owners}=f,stateDir=path.join(root,'downloads'),stateFile=path.join(stateDir,'tasks.json');
  await fs.mkdir(stateDir,{recursive:true});
  await fs.writeFile(path.join(stateDir,'settings.json'),JSON.stringify({library:{poster:false,nfo:false}}));
  const at=Date.now(),status={state:'pending',attempts:2,firstFailureAt:at,
    checkedAt:at,nextRetryAt:at+3600000,missing:['分季 JSON 档案'],message:'档案与应用记录不符，已保留原文件'};
  for(const v of [parent,child]){v.mediaStatus={...status};v.mediaProcessedAt=77;v.mediaCheckAt=at+21600000;}
  const other={id:'dl-other-dddddd',source:'test',seriesId:'other',title:'synthetic other',dir:path.join(root,'elsewhere'),
    status:'done',episodes:[],merged:{status:'none'},createdAt:1,updatedAt:1};
  const load=async()=>JSON.parse(await fs.readFile(stateFile)).tasks;
  const seed=async due=>{const snapshot=structuredClone([...owners,other]);
    if(due)for(const v of snapshot)if(v.mediaStatus)v.mediaStatus.nextRetryAt=at-1;
    await fs.writeFile(stateFile,JSON.stringify({version:1,tasks:snapshot,queue:[]}));
  };
  const before=structuredClone(owners),oldRecord=before.at(-1).archiveRecord;
  const mediaFiles=await Promise.all(owners.flatMap(t=>t.episodes).filter(e=>e.status==='done').map(async e=>{
    const file=path.join(f.dir,e.file),st=await fs.stat(file);
    return {file,data:await fs.readFile(file),ino:st.ino,size:st.size,modified:st.mtimeMs};
  }));
  const script=`
    import fs from 'node:fs/promises';
    import path from 'node:path';
    import assert from 'node:assert/strict';
    import {createDownloads} from './server/downloads.mjs';
    const [dataDir,mode]=process.argv.slice(1);
    let remote=0,rebound=0,otherSave,failedOnce=false;
    const no=async()=>{remote++;throw Error('no remote');};
    const d=createDownloads({dataDir,deferQueueStart:true,catalog:{detail:no,cover:no},provider:{stream:no},
      log(x){if(JSON.parse(x).event==='media_archive_identity_rebound')rebound++;}});
    await d.ready;
    const id='dl-child-cccccc',old=d.offlineTasks().find(t=>t.id===id).archiveRecord;
    const rename=fs.rename;
    if(['fail','crash-before','crash-after'].includes(mode))fs.rename=async(from,to)=>{
      if(to===path.join(dataDir,'downloads','tasks.json')){
        if(mode==='crash-before')process.kill(process.pid,'SIGKILL');
        if(mode==='crash-after'){await rename(from,to);process.kill(process.pid,'SIGKILL');}
        if(!failedOnce){failedOnce=true;otherSave=d.hide('dl-other-dddddd');throw Object.assign(Error('fixture save failure'),{code:'EIO'});}
      }
      return rename(from,to);
    };
    if(mode!=='due'){
      d.media.start();
      await new Promise(r=>setImmediate(r));
    }
    try{await d.media.tick();}
    finally{fs.rename=rename;d.media.stop();}
    if(otherSave)await otherSave;
    const target=d.offlineTasks().find(t=>t.id===id);
    assert.equal(remote,0);
    assert.equal(target.archiveRecord.complete,false);
    assert.equal(target.mediaStatus.state,mode==='fail'?'pending':'complete');
    assert.equal(d.get('dl-parent-aaaaaa').mediaStatus.state,target.mediaStatus.state);
    assert.equal(d.get('dl-history1-bbbbbb').status,'failed');
    assert.equal(d.get('dl-history2-bbbbbb').status,'failed');
    assert.equal(rebound,mode==='again'||mode==='fail'?0:1);
    if(mode==='fail'||mode==='again')assert.deepEqual(target.archiveRecord,old);
  `;
  const run=mode=>spawnSync(process.execPath,['--input-type=module','-e',script,root,mode],
    {cwd:path.resolve(import.meta.dirname,'../..'),encoding:'utf8',timeout:20000});
  const verify=async(complete)=>{
    const current=await load(),children=current.slice(0,before.length);
    assert.deepEqual(children.map(t=>t.episodes),before.map(t=>t.episodes));
    assert.deepEqual(children.map(t=>t.status),before.map(t=>t.status));
    assert.equal(children.filter(t=>t.archiveRecord).length,1);
    for(const i of [0,before.length-1])assert.equal(children[i].mediaStatus.state,complete?'complete':'pending');
    const record=children.at(-1).archiveRecord;
    assert.equal(record.digest,oldRecord.digest);assert.equal(record.complete,false);
    assert.equal(record.ino,complete?(await fs.stat(f.file)).ino:oldRecord.ino);
    assert.deepEqual(await fs.readFile(f.file),f.original);
    for(const item of mediaFiles){
      const st=await fs.stat(item.file);
      assert.equal(st.ino,item.ino);assert.equal(st.size,item.size);assert.equal(st.mtimeMs,item.modified);
      assert.deepEqual(await fs.readFile(item.file),item.data);
    }
    return children;
  };
  await seed(false);
  let result=run('crash-before');assert.equal(result.signal,'SIGKILL',result.stderr);await verify(false);
  result=run('fail');assert.equal(result.status,0,result.stderr);await verify(false);
  assert.equal((await load()).at(-1).hidden,true);
  result=run('startup');assert.equal(result.status,0,result.stderr);const saved=await verify(true);
  result=run('again');assert.equal(result.status,0,result.stderr);assert.deepEqual(await verify(true),saved);
  // 正常到期与启动优先采用同一严格证明及登记；已知误报不消耗尝试次数。
  await seed(true);result=run('due');assert.equal(result.status,0,result.stderr);
  const due=await verify(true);assert.equal(due.at(-1).mediaStatus.attempts,0);
  await seed(false);result=run('crash-after');assert.equal(result.signal,'SIGKILL',result.stderr);const committed=await verify(true);
  result=run('again');assert.equal(result.status,0,result.stderr);assert.deepEqual(await verify(true),committed);
});

async function partialRosterFixture(t,outside=false){
  const f=await fixture(t),task=f.task;
  const numbers=Array.from({length:106},(_,i)=>i+1).filter(n=>n<95||n>100);
  if(outside)numbers[numbers.length-1]=107;
  Object.assign(task,{status:'done',id:'dl-partial-abcdef',createdAt:1,updatedAt:1,totalEpisodes:106,
    merged:{status:'none',file:'',bytes:0},episodes:[]});
  task.library.groupId='fixture-partial';
  for(const number of numbers){
    const file=number+'.mp4',bytes=Buffer.from('synthetic '+number);
    await fs.writeFile(path.join(f.dir,file),bytes);const st=await fs.stat(path.join(f.dir,file));
    task.episodes.push({epId:'ep'+number,number,name:'第 '+number+' 集',file,bytes:st.size,
      modified:st.mtimeMs,status:'done'});
  }
  Object.assign(f.detail,{totalEpisodes:106,numberStart:1,finished:false,subscriptionComplete:false,
    gapLabel:'来源目录缺 6 集，待核对',episodes:task.episodes.map(e=>({id:e.epId,name:e.name}))});
  const doc=await writeSeasonArchive({...f.options,detail:f.detail});
  assert.equal(doc.totalEpisodes,106);assert.equal(doc.episodes.length,100);
  assert.equal(doc.complete,false);assert(doc.episodes.every(e=>e.status==='ready'));
  const original=await fs.readFile(f.file);
  await fs.rename(f.file,f.file+'.original');await fs.writeFile(f.file,original);
  await fs.utimes(f.file,new Date('2020-01-01'),new Date('2020-01-01'));
  return {...f,doc,original};
}

test('原目录仅列100/106且明确未完结：已归档100集全部有效，仅恢复档案资料',async t=>{
  const f=await partialRosterFixture(t),old=structuredClone(f.task);
  assert.equal((await inspectSeasonArchive(f.options)).archive,'conflict');
  const candidate=await rebindSeasonArchive(f.options);
  assert.equal(candidate?.result.archive,'ok');
  assert.deepEqual(f.task,old);
  assert(candidate.apply());
  assert.deepEqual(await inspectSeasonArchive(f.options),{refs:candidate.result.refs,missing:[],archive:'ok'});
  assert.equal(f.task.archiveRecord.complete,false);
  assert.deepEqual(f.task.archiveList,old.archiveList);
  assert.deepEqual(f.task.episodes,old.episodes);
  assert.equal(f.task.totalEpisodes,106);
  assert.equal(await localMergeDetail(f.root,[f.task]),null,'不得把106集的缺集清单当作已完结合并');
  assert.deepEqual(await fs.readFile(f.file),f.original);
  candidate.rollback();
  assert.deepEqual(f.task,old);
});

test('部分目录仍严格拒绝真实文件缺失、完结矛盾、未终止、错误roster与档案变化',async t=>{
  const reject={
    '真实分集缺失':f=>fs.unlink(path.join(f.dir,f.task.episodes[0].file)),
    '被排除记录仍有实体文件':f=>f.options.excluded=(source,id,epId)=>epId===f.task.episodes[0].epId,
    '登记矛盾':f=>f.task.archiveRecord.complete=true,
    '目录矛盾':f=>f.task.archiveList.complete=true,
    '未终止任务':f=>f.task.status='running',
    'roster遗漏一行':f=>f.task.archiveList.rows.pop(),
    'roster行列表不存在':f=>delete f.task.archiveList.rows,
    'roster名称不一致':f=>f.task.archiveList.rows[0].name='另一个标签',
    'roster原始ID不一致':f=>f.task.archiveList.rows[0].id='unknown',
    'roster集号不一致':f=>f.task.archiveList.rows[0].number=2,
    '实际档案重建摘要不同':f=>f.task.libraryData.desc='资料改变',
    '实际档案字节改变':f=>fs.writeFile(f.file,Buffer.from(f.original.toString().replace('来源目录','其他目录'))),
  };
  for(const [name,change] of Object.entries(reject))await t.test(name,async st=>{
    const f=await partialRosterFixture(st);
    await change(f);
    const before=structuredClone(f.task),content=await fs.readFile(f.file);
    assert.equal(await rebindSeasonArchive(f.options),null);
    assert.deepEqual(f.task,before);assert.deepEqual(await fs.readFile(f.file),content);
  });
  const outside=await partialRosterFixture(t,true);
  assert.equal(await rebindSeasonArchive(outside.options),null,'即使原摘要与有效文件一致，超出保存总数范围的目录也不能自动恢复');
});

test('部分档案身份在启动时恢复后，真实订阅表与API仍保留100/106和缺集待核',async t=>{
  const f=await partialRosterFixture(t),{root,task}=f;
  const stateDir=path.join(root,'downloads'),stateFile=path.join(stateDir,'tasks.json');
  await fs.mkdir(stateDir,{recursive:true});
  await fs.writeFile(path.join(stateDir,'settings.json'),JSON.stringify({library:{poster:false,nfo:false}}));
  const at=Date.now();
  task.mediaStatus={state:'failed',attempts:3,firstFailureAt:at,checkedAt:at,nextRetryAt:0,
    missing:['分季 JSON 档案'],message:'档案与应用记录不符，已保留原文件'};
  await fs.writeFile(stateFile,JSON.stringify({version:1,tasks:[task],queue:[]}));
  const {DatabaseSync}=await import('node:sqlite');
  const {createSubscriptions,subscriptionSchema}=await import('../subscriptions.mjs');
  const {createDownloads}=await import('../downloads.mjs');
  const {createServer}=await import('../http.mjs');
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  db.exec('CREATE TABLE users(id INTEGER PRIMARY KEY);'+subscriptionSchema);
  const info={title:'合成订阅',status:'waiting',availability:'available',done:100,total:106,failed:0,
    gapLabel:'来源目录缺 6 集，待核对',message:'请在本地观看的文件管理中核对后继续'};
  db.prepare('INSERT INTO subscriptions VALUES(?,?,?,?,?,?,?,?,?)').run(0,task.source,task.seriesId,'fixture-revision',1,'{}',JSON.stringify(info),at+21600000,at);
  const raw=()=>db.prepare('SELECT * FROM subscriptions').all().map(r=>({...r}));
  const before=structuredClone(raw());
  let remote=0;
  const no=async()=>{remote++;throw Error('fixture forbids outside');};
  const catalog={detail:no,cover:no},provider={stream:no};
  const downloads=createDownloads({dataDir:root,catalog,provider,deferQueueStart:true,log(){}});
  await downloads.ready;
  const subscriptions=createSubscriptions({db,catalog,downloads});
  const server=createServer({downloads,subscriptions,catalog,provider,sources:new Map(),token:'fixture-only',webDir:process.cwd()});
  await new Promise(r=>server.listen(0,'127.0.0.1',r));t.after(()=>server.close());
  const get=async endpoint=>{
    const r=await fetch('http://127.0.0.1:'+server.address().port+'/api/'+endpoint,{headers:{Authorization:'Bearer fixture-only'}});
    assert.equal(r.status,200);return r.json();
  };
  const initial=(await get('subscriptions')).items;
  assert.equal(initial[0].done,100);assert.equal(initial[0].total,106);
  assert.equal(initial[0].status,'waiting');assert.match(initial[0].message,/来源目录缺 6 集/);
  downloads.media.start();
  await new Promise(r=>setImmediate(r));
  await downloads.media.tick();downloads.media.stop();
  assert.equal((await get('downloads?view=tasks&adult=0')).tasks[0].mediaStatus.state,'complete');
  assert.deepEqual((await get('subscriptions')).items,initial);
  assert.deepEqual(raw(),before);
  const saved=JSON.parse(await fs.readFile(stateFile)).tasks[0];
  assert.equal(saved.archiveRecord.complete,false);
  assert.deepEqual(saved.archiveList,task.archiveList);assert.deepEqual(saved.episodes,task.episodes);
  assert.equal(saved.totalEpisodes,106);assert.equal(remote,0);
  assert.deepEqual(await fs.readFile(f.file),f.original);
});

// 早期任务只保存已下载分集，没有官方目录记录，源总数不能用来证明缺集已下载。
async function rosterlessFixture(t,count=60,{outside=false,total=300,numbers=null,source="test",seriesId="season1"}={}){
  const f=await fixture(t),task=f.task;
  // fixture 的两个初始文件不是本场景的已登记分集，清理测试目录中的样本。
  for(const e of task.episodes)await fs.unlink(path.join(f.dir,e.file));
  if(numbers)assert.equal(numbers.length,count);
  Object.assign(task,{source,seriesId,status:'done',id:'dl-legacy-abcdef',createdAt:1,updatedAt:1,totalEpisodes:total,finished:true,
    merged:{status:'none',file:'',bytes:0},episodes:[]});
  task.library.groupId='legacy-fixture';
  const seen=new Set();
  for(let i=1;i<=count;i++){
    const number=outside&&i===count?total+1:numbers?.[i-1]??i;
    const suffix=seen.has(number)?'-duplicate'+i:'';
    seen.add(number);
    const file=number+suffix+'.mp4',content=Buffer.from('legacy synthetic '+number+suffix);
    await fs.writeFile(path.join(f.dir,file),content);const st=await fs.stat(path.join(f.dir,file));
    task.episodes.push({epId:'legacy'+number+suffix,number,index:i-1,name:'第 '+number+' 集',file,
      bytes:st.size,modified:st.mtimeMs,status:'done'});
  }
  const doc=await writeSeasonArchive(f.options); // 无 detail，故不登记来源 roster
  assert.equal(Object.hasOwn(task,'archiveList'),false);
  assert.equal(doc.totalEpisodes,total);assert.equal(doc.episodes.length,count);
  assert.equal(doc.finished,true);assert.equal(doc.complete,false);assert.equal(doc.lastVerifiedAt,0);
  assert.equal(task.archiveRecord.lastVerifiedAt,0);
  const original=await fs.readFile(f.file);
  await fs.rename(f.file,f.file+'.original');await fs.writeFile(f.file,original);
  await fs.utimes(f.file,new Date('2020-01-01'),new Date('2020-01-01'));
  return {...f,doc,original};
}

test('旧格式无roster：60/300与83/300已登记前缀全部真实有效，只恢复原档案身份',async t=>{
  for(const count of [60,83]){
    const f=await rosterlessFixture(t,count),before=structuredClone(f.task);
    assert.equal((await inspectSeasonArchive(f.options)).archive,'conflict');
    const candidate=await rebindSeasonArchive(f.options);
    assert.equal(candidate?.result.archive,'ok');
    assert.deepEqual(f.task,before);
    assert(candidate.apply());
    assert.equal((await inspectSeasonArchive(f.options)).archive,'ok');
    assert.equal(Object.hasOwn(f.task,'archiveList'),false);
    assert.equal(f.task.archiveRecord.complete,false);
    assert.equal(f.task.archiveRecord.lastVerifiedAt,0);
    assert.equal(f.task.archiveRecord.digest,before.archiveRecord.digest);
    assert(f.task.finished);assert.equal(f.task.totalEpisodes,300);
    assert.deepEqual(f.task.episodes,before.episodes);
    assert.equal(await localMergeDetail(f.root,[f.task]),null);
    assert.deepEqual(await fs.readFile(f.file),f.original);
    candidate.rollback();assert.deepEqual(f.task,before);
  }
});

test('旧格式无法证明单任务已登记合法集号时拒绝，不用空目录或失败记录作为无roster旁路',async t=>{
  const reject={
    '存在空roster字段':f=>f.task.archiveList=null,
    '存在空数组roster字段':f=>f.task.archiveList={rows:[],complete:false,total:300,first:1},
    '原记录声称已核实目录':f=>f.task.archiveRecord.lastVerifiedAt=1,
    '原记录完结矛盾':f=>f.task.archiveRecord.complete=true,
    '任务总数矛盾':f=>f.task.totalEpisodes=299,
    '非终止任务':f=>f.task.status='running',
    '第二所有者':f=>f.options.owners.push({...f.task,episodes:[],id:'second',archiveRecord:undefined}),
    '真实文件缺失':f=>fs.unlink(path.join(f.dir,f.task.episodes[0].file)),
    '已排除但仍有文件':f=>f.options.excluded=(source,id,ep)=>ep===f.task.episodes[0].epId,
    '保留旧文件':f=>f.task.episodes[0].retainedFile='old.mp4',
    '已替换历史':f=>f.task.episodes[0].superseded=true,
    '替换任务':f=>f.task.replacement='repair',
    '替换关系':f=>f.task.episodes[0].replaces='other',
    '恢复授权':f=>f.task.episodes[0].restoreStamp='stamp',
    '已失效替换关系':f=>f.task.episodes[0].replacesMissing=['other'],
    '合并尝试':f=>f.task.merged.status='failed',
    '失败副本':f=>f.task.episodes.push({...f.task.episodes[0],status:'failed',bytes:0}),
    '原文件改名':f=>f.task.episodes[0].file='unknown.mp4',
    '原档案内容变化':f=>fs.writeFile(f.file,Buffer.from(f.original.toString().replace('短剧','异剧'))),
  };
  for(const [name,change] of Object.entries(reject))await t.test(name,async st=>{
    const f=await rosterlessFixture(st,5);
    await change(f);
    const before=structuredClone(f.options.owners),original=await fs.readFile(f.file);
    assert.equal(await rebindSeasonArchive(f.options),null);
    assert.deepEqual(f.options.owners,before);assert.deepEqual(await fs.readFile(f.file),original);
  });
  const f=await rosterlessFixture(t,5,{outside:true});
  assert.equal(await rebindSeasonArchive(f.options),null,'无roster不能认可超出原总集数的号码');
});

test('无roster旧档案启动与普通到期均能只登记原身份，第二次启动不再改记录',async t=>{
  const {createDownloads}=await import('../downloads.mjs');
  for(const [count,priorityOnly] of [[60,true],[83,false]]){
    const f=await rosterlessFixture(t,count),{root,task}=f;
    const stateDir=path.join(root,'downloads'),stateFile=path.join(stateDir,'tasks.json'),now=Date.now();
    await fs.mkdir(stateDir,{recursive:true});
    await fs.writeFile(path.join(stateDir,'settings.json'),JSON.stringify({library:{poster:false,nfo:false}}));
    task.mediaStatus={state:'pending',attempts:2,checkedAt:now,firstFailureAt:now,
      nextRetryAt:priorityOnly?now+3600000:now-1,missing:['分季 JSON 档案'],message:'档案与应用记录不符，已保留原文件'};
    await fs.writeFile(stateFile,JSON.stringify({version:1,tasks:[task],queue:[]}));
    let remote=0,rebound=0;
    const no=async()=>{remote++;throw Error('fixture forbids remote');};
    const begin=async()=>{
      const d=createDownloads({dataDir:root,deferQueueStart:true,catalog:{detail:no,cover:no},provider:{stream:no},
        log(x){if(JSON.parse(x).event==='media_archive_identity_rebound')rebound++;}});
      await d.ready;return d;
    };
    let d=await begin();
    if(priorityOnly){d.media.start();await new Promise(r=>setImmediate(r));}
    await d.media.tick();d.media.stop();
    assert.equal(d.get(task.id).mediaStatus.state,'complete');
    assert.equal(d.get(task.id).mediaStatus.attempts,0);
    assert.equal(rebound,1);assert.equal(remote,0);
    const saved=JSON.parse(await fs.readFile(stateFile)).tasks[0];
    assert.equal(Object.hasOwn(saved,'archiveList'),false);
    assert.equal(saved.archiveRecord.complete,false);assert.equal(saved.archiveRecord.lastVerifiedAt,0);
    assert.equal(saved.archiveRecord.digest,task.archiveRecord.digest);
    assert.equal(saved.totalEpisodes,300);assert.equal(saved.finished,true);
    assert.deepEqual(saved.episodes,task.episodes);
    d=await begin();d.media.start();await new Promise(r=>setImmediate(r));
    await d.media.tick();d.media.stop();
    assert.equal(rebound,1);assert.equal(remote,0);
    assert.deepEqual(JSON.parse(await fs.readFile(stateFile)).tasks[0],saved);
    assert.deepEqual(await fs.readFile(f.file),f.original);
  }
});

test('旧格式允许原档案明确记录的合法空位：311/312仅缺97，以及非连续多处空位',async t=>{
  const cases=[
    {total:312,numbers:Array.from({length:312},(_,i)=>i+1).filter(n=>n!==97)},
    {total:12,numbers:[1,3,4,8,10]}, // 中间与尾部多处合法空位，不推断缺失身份
  ];
  for(const sample of cases){
    const f=await rosterlessFixture(t,sample.numbers.length,sample),before=structuredClone(f.task);
    assert.deepEqual(f.doc.episodes.map(e=>e.number),sample.numbers);
    const candidate=await rebindSeasonArchive(f.options);
    assert.equal(candidate?.result.archive,'ok');
    assert.deepEqual(f.task,before);
    assert(candidate.apply());
    assert.equal((await inspectSeasonArchive(f.options)).archive,'ok');
    assert.equal(Object.hasOwn(f.task,'archiveList'),false);
    assert.equal(f.task.archiveRecord.complete,false);assert.equal(f.task.archiveRecord.lastVerifiedAt,0);
    assert.equal(f.task.totalEpisodes,sample.total);assert.equal(f.task.finished,true);
    assert.deepEqual(f.task.episodes,before.episodes);
    assert.equal(await localMergeDetail(f.root,[f.task]),null,'不得将原清单缺集推断为全季可合并');
    assert.deepEqual(await fs.readFile(f.file),f.original);
    candidate.rollback();assert.deepEqual(f.task,before);
  }
});

test('合法空位不放宽文件身份、唯一集号、清理或替换等原安全门槛',async t=>{
  const sample={total:12,numbers:[1,3,5,8,12]};
  const reject={
    '超出总数但原摘要一致':{...sample,numbers:[1,3,5,8,13]},
    '重复集号但ID不同、文件不同、原摘要一致':{...sample,numbers:[1,3,3,8,12]},
    '非整数的原集号':{...sample,numbers:[1,3,5.5,8,12]},
  };
  for(const [name,opts] of Object.entries(reject))await t.test(name,async st=>{
    const f=await rosterlessFixture(st,opts.numbers.length,opts);
    const before=structuredClone(f.task);
    assert.equal(await rebindSeasonArchive(f.options),null);
    assert.deepEqual(f.task,before);assert.deepEqual(await fs.readFile(f.file),f.original);
  });
  const other={
    '已有实际成功文件缺失':f=>fs.unlink(path.join(f.dir,f.task.episodes[0].file)),
    '已有成功记录被排除但文件仍在':f=>f.options.excluded=(source,id,ep)=>ep===f.task.episodes[0].epId,
    '旧文件有替换歧义':f=>f.task.episodes[0].retainedFile='old.mp4',
    '已有任务含被替换项':f=>f.task.episodes[0].superseded=true,
    '记录声称本季可完整合并':f=>f.task.archiveRecord.complete=true,
    '任务不再可证原档案摘要':f=>f.task.libraryData.desc='改变的描述',
    '原档案有外部变化':f=>fs.writeFile(f.file,Buffer.from(f.original.toString().replace('短剧','异剧'))),
  };
  for(const [name,change] of Object.entries(other))await t.test(name,async st=>{
    const f=await rosterlessFixture(st,sample.numbers.length,sample);
    await change(f);
    const before=structuredClone(f.task),original=await fs.readFile(f.file);
    assert.equal(await rebindSeasonArchive(f.options),null);
    assert.deepEqual(f.task,before);assert.deepEqual(await fs.readFile(f.file),original);
  });
});

test('311/312原目录缺97：启动后资料完整，真实订阅仍等待来源开放，不补写roster或入队',async t=>{
  const numbers=Array.from({length:312},(_,i)=>i+1).filter(n=>n!==97);
  const f=await rosterlessFixture(t,numbers.length,{total:312,numbers}),{root,task}=f;
  const stateDir=path.join(root,'downloads'),stateFile=path.join(stateDir,'tasks.json'),at=Date.now();
  await fs.mkdir(stateDir,{recursive:true});
  await fs.writeFile(path.join(stateDir,'settings.json'),JSON.stringify({library:{poster:false,nfo:false}}));
  task.mediaStatus={state:'failed',attempts:3,firstFailureAt:at,checkedAt:at,nextRetryAt:0,
    missing:['分季 JSON 档案'],message:'档案与应用记录不符，已保留原文件'};
  await fs.writeFile(stateFile,JSON.stringify({version:1,tasks:[task],queue:[]}));
  const {DatabaseSync}=await import('node:sqlite');
  const {createSubscriptions,subscriptionSchema}=await import('../subscriptions.mjs');
  const {createDownloads}=await import('../downloads.mjs');
  const {createServer}=await import('../http.mjs');
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  db.exec('CREATE TABLE users(id INTEGER PRIMARY KEY);'+subscriptionSchema);
  const info={title:'合成订阅',status:'waiting',availability:'partial',done:311,total:312,failed:0,
    gapLabel:'第97集暂未提供',message:'已下载所有可用分集，等待来源开放其余分集'};
  db.prepare('INSERT INTO subscriptions VALUES(?,?,?,?,?,?,?,?,?)').run(0,task.source,task.seriesId,'fixture-revision',1,'{}',JSON.stringify(info),at+21600000,at);
  const sql=()=>db.prepare('SELECT * FROM subscriptions').all().map(r=>({...r})),before=sql();
  let remote=0;
  const no=async()=>{remote++;throw Error('fixture forbids outside');};
  const catalog={detail:no,cover:no},provider={stream:no};
  const downloads=createDownloads({dataDir:root,catalog,provider,deferQueueStart:true,log(){}});
  await downloads.ready;
  const subscriptions=createSubscriptions({db,catalog,downloads});
  const server=createServer({downloads,subscriptions,catalog,provider,sources:new Map(),token:'fixture-only',webDir:process.cwd()});
  await new Promise(r=>server.listen(0,'127.0.0.1',r));t.after(()=>server.close());
  const get=async endpoint=>{
    const r=await fetch('http://127.0.0.1:'+server.address().port+'/api/'+endpoint,{headers:{Authorization:'Bearer fixture-only'}});
    assert.equal(r.status,200);return r.json();
  };
  const initial=(await get('subscriptions')).items;
  assert.equal(initial[0].done,311);assert.equal(initial[0].total,312);
  assert.equal(initial[0].status,'waiting');assert.equal(initial[0].availability,'partial');
  assert.match(initial[0].message,/第97集暂未提供/);
  downloads.media.start();
  await new Promise(r=>setImmediate(r));
  await downloads.media.tick();downloads.media.stop();
  assert.equal((await get('downloads?view=tasks&adult=0')).tasks[0].mediaStatus.state,'complete');
  assert.deepEqual((await get('subscriptions')).items,initial);assert.deepEqual(sql(),before);
  const saved=JSON.parse(await fs.readFile(stateFile));
  assert.equal(saved.tasks.length,1);assert.deepEqual(saved.queue,[]);
  const row=saved.tasks[0];
  assert.equal(Object.hasOwn(row,'archiveList'),false);assert.equal(row.archiveRecord.complete,false);
  assert.equal(row.archiveRecord.lastVerifiedAt,0);assert.equal(row.totalEpisodes,312);
  assert.deepEqual(row.episodes,task.episodes);assert.equal(remote,0);
  assert.deepEqual(await fs.readFile(f.file),f.original);
});

async function migrationFixture(t,{total=312,missing=[97]}={}){
  const source='hongguo',id='7700000000000000001',numbers=Array.from({length:total},(_,i)=>i+1).filter(n=>!missing.includes(n));
  const f=await rosterlessFixture(t,numbers.length,{total,numbers,source,seriesId:id});
  // 原档案必须先严格登记；迁移不替代身份冲突修复。
  const restored=await rebindSeasonArchive(f.options);assert(restored?.apply());
  const {root,task}=f,stateDir=path.join(root,'downloads'),stateFile=path.join(stateDir,'tasks.json');
  await fs.mkdir(stateDir,{recursive:true});
  await fs.writeFile(path.join(stateDir,'settings.json'),JSON.stringify({library:{poster:false,nfo:false}}));
  task.mediaStatus={state:'complete',attempts:0,missing:[],checkedAt:Date.now()};
  await fs.writeFile(stateFile,JSON.stringify({version:1,tasks:[task],queue:[]}));
  const gaps=[];for(const n of missing){if(gaps.at(-1)?.[1]===n-1)gaps.at(-1)[1]=n;else gaps.push([n,n]);}
  const detail=()=>({source,id,episodes:task.episodes.map(e=>({id:e.epId.replace(/^legacy/,'7000000000000'),number:e.number,name:e.name})),
    totalEpisodes:total,numberStart:1,finished:true,subscriptionComplete:!missing.length,gapRanges:gaps,gapLabel:gaps.length?'来源明确缺集':'',
    seasons:[{id,season:task.library.season,episodes:total,playable:true}],seasonLookupOk:true,
    legacyMigrationProof:{kind:'hongguo-official-metadata-v1',checkedAt:Date.now(),sourceId:id,season:task.library.season,directoryTotal:total,seasonTotal:total,completionEvidence:'confirmed-ended'}});
  // 合成旧文件身份也使用红果稳定纯数字ID；重建原件后仍严格验收原字节，不使用真实内容。
  for(const e of task.episodes)e.epId=e.epId.replace(/^legacy/,'7000000000000');
  await writeSeasonArchive(f.options);
  const original=await fs.readFile(f.file);
  await fs.writeFile(stateFile,JSON.stringify({version:1,tasks:[task],queue:[]}));
  let calls=0,remote=0;const no=async()=>{remote++;throw Error('no media');};
  const catalog={legacyMigrationDetail:async()=>{calls++;return detail()},detail:no,cover:no};
  const provider={stream:no};
  return {...f,source,id,task,root,stateDir,stateFile,original,detail,catalog,provider,calls:()=>calls,remote:()=>remote};
}

test('安全迁移311/312缺97：先独立来源预览，再按revision只登记官方真实目录',async t=>{
  const f=await migrationFixture(t),{createDownloads}=await import('../downloads.mjs');
  const d=createDownloads({dataDir:f.root,catalog:f.catalog,provider:f.provider,deferQueueStart:true,log(){}});
  await d.ready;
  const plan=await d.previewLegacyMigration(f.source,f.id);
  assert.equal(plan.status,'ready');assert.match(plan.revision,/^[a-f0-9]{64}$/);
  assert.deepEqual(await fs.readFile(f.file),f.original);
  const result=await d.applyLegacyMigration(f.source,f.id,plan.revision);
  assert.equal(result.status,'migrated');
  const saved=JSON.parse(await fs.readFile(f.stateFile)).tasks[0],doc=JSON.parse(await fs.readFile(f.file));
  assert.equal(saved.archiveList.total,312);assert.equal(saved.archiveList.rows.length,311);
  assert.equal(saved.archiveList.complete,false);assert.equal(saved.archiveRecord.complete,false);
  assert.equal(doc.totalEpisodes,312);assert.equal(doc.episodes.length,311);assert.equal(doc.complete,false);
  assert.deepEqual(saved.episodes,f.task.episodes);
  assert.equal(f.calls(),2);assert.equal(f.remote(),0);
});

test('迁移管理入口必须管理Header、预览revision与服务器内部鲜活目录；取消后不能执行',async t=>{
  const f=await migrationFixture(t,{total:4,missing:[]});
  const {createDownloads}=await import('../downloads.mjs'),{createServer}=await import('../http.mjs');
  const d=createDownloads({dataDir:f.root,catalog:f.catalog,provider:f.provider,deferQueueStart:true,log(){}});
  await d.ready;
  const server=createServer({downloads:d,catalog:f.catalog,provider:f.provider,sources:new Map(),
    token:'fixture-management',siteAccess:{enabled:false},webDir:process.cwd()});
  await new Promise(r=>server.listen(0,'127.0.0.1',r));t.after(()=>server.close());
  const origin='http://127.0.0.1:'+server.address().port;
  const body={source:f.source,id:f.id};
  const call=async (action,payload=body,header='Bearer fixture-management',query='')=>{
    const r=await fetch(origin+'/api/downloads/archive-migration/'+action+query,{method:'POST',
      headers:{origin,'Content-Type':'application/json',...(header?{Authorization:header}:{})},body:JSON.stringify(payload)});
    return {status:r.status,body:await r.json()};
  };
  assert.equal((await call('preview',body,null)).status,403);
  assert.equal((await call('preview',body,null,'?token=fixture-management')).status,403);
  assert.equal((await call('preview',{...body,detail:f.detail()})).status,400);
  assert.equal((await call('apply',body)).status,400);
  assert.equal(f.calls(),0);
  const first=await call('preview');assert.equal(first.body.status,'ready');
  assert.equal((await call('cancel',{...body,revision:first.body.revision})).body.status,'canceled');
  assert.equal((await call('apply',{...body,revision:first.body.revision})).status,400);
  const second=await call('preview');assert.equal(second.body.status,'ready');
  assert.equal((await call('apply',{...body,revision:'0'.repeat(64)})).status,400);
  const result=await call('apply',{...body,revision:second.body.revision});
  assert.equal(result.body.status,'migrated');assert.equal(result.body.complete,true);
  const after=JSON.parse(await fs.readFile(f.stateFile)).tasks[0];
  assert(after.archiveList.complete&&after.archiveRecord.complete);
  assert.equal((await call('preview')).body.reason,'already-migrated');
  assert.equal(f.calls(),3);assert.equal(f.remote(),0);
});

test('迁移源号变化、额外真实ID、过期/错误独立证明均跳过，不产生任何档案写入',async t=>{
  const {createDownloads}=await import('../downloads.mjs');
  const cases={
    stale:d=>{d.legacyMigrationProof.checkedAt-=31000;},
    wrongProof:d=>{d.legacyMigrationProof.seasonTotal++;},
    wrongNumber:d=>{d.episodes[0].number++;},
    extraId:d=>{d.episodes.splice(1,0,{id:'7888888888888',number:2,name:'第 2 集'});d.gapRanges=[];d.gapLabel='';},
    sourceMismatch:d=>{d.id='7888888888888';},
    notFinished:d=>{d.finished=false;d.subscriptionComplete=false;},
  };
  for(const [name,change] of Object.entries(cases))await t.test(name,async st=>{
    const f=await migrationFixture(st,{total:4,missing:[2]});
    let n=0;const catalog={...f.catalog,legacyMigrationDetail:async()=>{
      n++;const detail=f.detail();if(n===2)change(detail);return detail;
    }};
    const d=createDownloads({dataDir:f.root,catalog,provider:f.provider,deferQueueStart:true,log(){}});
    await d.ready;
    const before=JSON.parse(await fs.readFile(f.stateFile));
    const p=await d.previewLegacyMigration(f.source,f.id);
    assert.equal(p.status,'ready');
    const r=await d.applyLegacyMigration(f.source,f.id,p.revision);
    assert.equal(r.status,'skipped');assert.equal(n,2);
    assert.deepEqual(JSON.parse(await fs.readFile(f.stateFile)),before);
    assert.deepEqual(await fs.readFile(f.file),f.original);
    assert.equal(d.migrationStatus().pending,0);
  });
});

test('迁移进程真实SIGKILL：持久intent、备份、prepared、移旧、发布、索引前后以及收尾均可确定恢复',async t=>{
  const {createDownloads}=await import('../downloads.mjs');
  const modes=['intent','workspace','backup','prepared','withdrawn','published','index-before','index-after','cleanup'];
  for(const mode of modes)await t.test(mode,async st=>{
    const f=await migrationFixture(st,{total:4,missing:[2]}),record=structuredClone(f.task.archiveRecord);
    const code=`
      import fs from 'node:fs/promises';import path from 'node:path';import assert from 'node:assert/strict';
      import {createDownloads} from './server/downloads.mjs';
      const [root,mode]=process.argv.slice(1),stateDir=path.join(root,'downloads'),stateFile=path.join(stateDir,'tasks.json');
      let task=JSON.parse(await fs.readFile(stateFile)).tasks[0];
      const unknown=['published','index-after','cleanup'].includes(mode);
      const detail=()=>({source:task.source,id:task.seriesId,episodes:task.episodes.map(e=>({id:e.epId,number:e.number,name:e.name})),
        totalEpisodes:4,numberStart:1,finished:!unknown,subscriptionComplete:false,gapRanges:[[2,2]],gapLabel:'来源明确缺集',
        seasons:[{id:task.seriesId,season:task.library.season,episodes:4,playable:true}],seasonLookupOk:true,
        legacyMigrationProof:{kind:'hongguo-official-metadata-v1',checkedAt:Date.now(),sourceId:task.seriesId,season:task.library.season,directoryTotal:4,seasonTotal:4,completionEvidence:unknown?'unknown':'confirmed-ended'}});
      const d=createDownloads({dataDir:root,deferQueueStart:true,catalog:{legacyMigrationDetail:async()=>detail()},provider:{},log(){}});
      await d.ready;const plan=await d.previewLegacyMigration(task.source,task.seriesId);assert.equal(plan.status,'ready');
      const kill=()=>process.kill(process.pid,'SIGKILL'),rename=fs.rename,link=fs.link,open=fs.open;
      fs.rename=async(from,to)=>{
        if(mode==='index-before'&&to===stateFile)kill();
        await rename(from,to);
        if((mode==='workspace'&&from.endsWith('.workspace.tmp')&&to.endsWith('.pending.json'))||
           (mode==='prepared'&&from.endsWith('.prepared.tmp')&&to.endsWith('.pending.json'))||
           (mode==='withdrawn'&&to.endsWith('/withdrawn.json'))||
           (mode==='index-after'&&to===stateFile))kill();
      };
      fs.link=async(from,to)=>{
        await link(from,to);
        if((mode==='backup'&&to.endsWith('/old.json'))||
           (mode==='published'&&from.endsWith('/stage.json')&&to===task.archiveRecord.path)||
           (mode==='cleanup'&&to.endsWith('.committed.backup.json')))kill();
      };
      fs.open=async(file,...args)=>{
        const h=await open(file,...args);
        if(mode==='intent'&&file===path.join(stateDir,'archive-migrations')){
          const sync=h.sync.bind(h);h.sync=async()=>{await sync();kill();};
        }
        return h;
      };
      await d.applyLegacyMigration(task.source,task.seriesId,plan.revision);
      throw Error('fixture did not crash');
    `;
    const r=spawnSync(process.execPath,['--input-type=module','-e',code,f.root,mode],
      {cwd:path.resolve(import.meta.dirname,'../..'),encoding:'utf8',timeout:20000});
    assert.equal(r.signal,'SIGKILL',r.stderr);
    const d=createDownloads({dataDir:f.root,catalog:f.catalog,provider:f.provider,deferQueueStart:true,log(){}});
    await d.ready;
    const saved=JSON.parse(await fs.readFile(f.stateFile)).tasks[0],committed=['index-after','cleanup'].includes(mode);
    assert.deepEqual(d.migrationStatus(),{pending:0,frozen:false});
    assert.equal(f.calls(),0);
    assert.equal(Object.hasOwn(saved,'archiveList'),committed);
    if(committed){
      assert.equal(saved.archiveRecord.complete,false);
      assert(saved.archiveRecord.migrationTxn);
      assert.equal(saved.archiveList.completionEvidence,'unknown');assert.equal(saved.archiveList.complete,false);
      assert.notEqual(saved.archiveRecord.digest,record.digest);
      assert.equal(JSON.parse(await fs.readFile(f.file)).lastVerifiedAt,saved.archiveList.at);
    }else{
      assert.deepEqual(saved.archiveRecord,record);
      assert.deepEqual(await fs.readFile(f.file),f.original);
      assert.equal((await fs.stat(f.file)).ino,record.ino);
      assert.equal((await fs.stat(f.file)).nlink,1);
    }
    assert.deepEqual(saved.episodes,f.task.episodes);
    const after=JSON.parse(await fs.readFile(f.stateFile));
    const again=createDownloads({dataDir:f.root,catalog:f.catalog,provider:f.provider,deferQueueStart:true,log(){}});
    await again.ready;
    assert.deepEqual(JSON.parse(await fs.readFile(f.stateFile)),after);
    assert.deepEqual(again.migrationStatus(),{pending:0,frozen:false});
  });
});

test('迁移严格save失败并发别季保存，rename前回原，rename后冻结且重启确认真实提交',async t=>{
  const {createDownloads}=await import('../downloads.mjs');
  for(const afterRename of [false,true])await t.test(afterRename?'after-rename':'before-rename',async st=>{
    const f=await migrationFixture(st,{total:4,missing:[2]});
    const other={id:'dl-other-abcdef',source:'test',seriesId:'other',dir:path.join(f.root,'other'),
      status:'done',episodes:[],merged:{status:'none'},createdAt:1,updatedAt:1};
    const seed=JSON.parse(await fs.readFile(f.stateFile));seed.tasks.push(other);
    await fs.writeFile(f.stateFile,JSON.stringify(seed));
    const d=createDownloads({dataDir:f.root,catalog:f.catalog,provider:f.provider,deferQueueStart:true,log(){}});
    await d.ready;
    const preview=await d.previewLegacyMigration(f.source,f.id),rename=fs.rename;
    let injected=false,otherSave;
    fs.rename=async(from,to)=>{
      if(to===f.stateFile&&!injected){
        injected=true;if(afterRename)await rename(from,to);
        otherSave=d.hide(other.id).then(()=>true,()=>false);
        throw Object.assign(Error('test rename failure'),{code:'EIO'});
      }
      return rename(from,to);
    };
    try{await assert.rejects(d.applyLegacyMigration(f.source,f.id,preview.revision));}
    finally{fs.rename=rename;}
    assert.equal(await otherSave,!afterRename);
    const state=JSON.parse(await fs.readFile(f.stateFile)).tasks;
    assert.equal(Object.hasOwn(state[0],'archiveList'),afterRename);
    assert.equal(!!state[1].hidden,!afterRename);
    if(!afterRename){
      assert.deepEqual(await fs.readFile(f.file),f.original);
      assert.deepEqual(d.migrationStatus(),{pending:0,frozen:false});
    }else{
      assert.deepEqual(d.migrationStatus(),{pending:1,frozen:true});
      const again=createDownloads({dataDir:f.root,catalog:f.catalog,provider:f.provider,deferQueueStart:true,log(){}});
      await again.ready;assert.deepEqual(again.migrationStatus(),{pending:0,frozen:false});
      assert.equal(JSON.parse(await fs.readFile(f.stateFile)).tasks[0].archiveList.total,4);
    }
  });
});

test('迁移遇陌生目标、恢复清单造假：保留文件与原索引，阻断同季写入及订阅检查',async t=>{
  const f=await migrationFixture(t,{total:4,missing:[2]});
  const {createDownloads}=await import('../downloads.mjs');
  const {createSubscriptions,subscriptionSchema}=await import('../subscriptions.mjs');
  const {DatabaseSync}=await import('node:sqlite');
  const d=createDownloads({dataDir:f.root,catalog:f.catalog,provider:f.provider,deferQueueStart:true,log(){}});
  await d.ready;const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  db.exec('CREATE TABLE users(id INTEGER PRIMARY KEY);'+subscriptionSchema);
  db.prepare('INSERT INTO subscriptions VALUES(?,?,?,?,?,?,?,?,?)').run(0,f.source,f.id,'fixture',1,'{}',
    JSON.stringify({title:'示例',status:'waiting',done:3,total:4,failed:0,message:'来源缺第2集'}),0,1);
  const subscriptions=createSubscriptions({db,catalog:f.catalog,downloads:d});
  const before=db.prepare('SELECT * FROM subscriptions').all().map(r=>({...r}));
  let preview=await d.previewLegacyMigration(f.source,f.id);
  const link=fs.link,foreign=Buffer.from('陌生的外部文件');let injected=false;
  fs.link=async(from,to)=>{
    if(!injected&&from.endsWith('/stage.json')&&to===f.file){
      injected=true;await fs.writeFile(to,foreign,{flag:'wx'});
    }
    return link(from,to);
  };
  try{await assert.rejects(d.applyLegacyMigration(f.source,f.id,preview.revision));}
  finally{fs.link=link;}
  assert.equal(d.migrationStatus().pending,1);
  assert.deepEqual(await fs.readFile(f.file),foreign);
  const index=JSON.parse(await fs.readFile(f.stateFile)),pre=index.tasks[0];
  assert.equal(Object.hasOwn(pre,'archiveList'),false);assert.deepEqual(pre.archiveRecord,f.task.archiveRecord);
  const journalDir=path.join(f.stateDir,'archive-migrations');
  const name=(await fs.readdir(journalDir)).find(n=>n.endsWith('.pending.json'));
  const journalFile=path.join(journalDir,name),journal=JSON.parse(await fs.readFile(journalFile));
  const work=path.join(f.task.dir,'.aikan-archive-migrate-'+journal.txn);
  assert.deepEqual(await fs.readFile(path.join(work,'old.json')),f.original);
  assert.equal((await fs.stat(path.join(work,'old.json'))).ino,f.task.archiveRecord.ino);
  await assert.rejects(d.hide(f.task.id,true),{code:"PROTECTED"});
  await assert.rejects(d.remove(f.task.id),{code:"PROTECTED"});
  await assert.rejects(d.create({source:f.source,id:f.id}),{code:"PROTECTED"});
  await assert.rejects(d.refreshMetadata(f.task.id),{code:"PROTECTED"});
  await assert.rejects(d.retryMetadata(f.task.id),{code:"PROTECTED"});
  await assert.rejects(subscriptions.check(0,f.source,f.id),{code:"PROTECTED"});
  await subscriptions.scan();
  assert.deepEqual(db.prepare('SELECT * FROM subscriptions').all().map(r=>({...r})),before);
  assert.equal(f.remote(),0);
  const restarted=createDownloads({dataDir:f.root,catalog:f.catalog,provider:f.provider,deferQueueStart:true,log(){}});
  await restarted.ready;
  assert.equal(restarted.migrationStatus().pending,1);
  assert.deepEqual(await fs.readFile(f.file),foreign);
  // 伪造新txn身份，启动必须冻结而非用自称清单重建/覆盖旧索引。
  journal.newRecord.migrationTxn='00000000-0000-0000-0000-000000000000';
  await fs.writeFile(journalFile,JSON.stringify(journal));
  const raw=await fs.readFile(f.stateFile);
  const forged=createDownloads({dataDir:f.root,catalog:f.catalog,provider:f.provider,deferQueueStart:true,log(){}});
  await forged.ready;assert.equal(forged.migrationStatus().frozen,true);
  assert.deepEqual(await fs.readFile(f.stateFile),raw);
  assert.deepEqual(await fs.readFile(f.file),foreign);
  assert.deepEqual(await fs.readFile(path.join(work,'old.json')),f.original);
});

test('迁移索引rename后父目录fsync失败：冻结全局写入，按已持久的新状态重启收尾',async t=>{
  const f=await migrationFixture(t,{total:4,missing:[2]});
  const {createDownloads}=await import('../downloads.mjs');
  const d=createDownloads({dataDir:f.root,catalog:f.catalog,provider:f.provider,deferQueueStart:true,log(){}});
  await d.ready;const p=await d.previewLegacyMigration(f.source,f.id);
  let renamed=false,injected=false;
  const rename=fs.rename,open=fs.open;
  fs.rename=async(from,to)=>{await rename(from,to);if(to===f.stateFile)renamed=true;};
  fs.open=async(file,...args)=>{
    const handle=await open(file,...args);
    if(file===f.stateDir&&renamed&&!injected){
      injected=true;handle.sync=async()=>{throw Object.assign(Error('fixture directory sync failed'),{code:"EIO"});};
    }
    return handle;
  };
  try{await assert.rejects(d.applyLegacyMigration(f.source,f.id,p.revision));}
  finally{fs.rename=rename;fs.open=open;}
  assert(injected);assert.deepEqual(d.migrationStatus(),{pending:1,frozen:true});
  const saved=JSON.parse(await fs.readFile(f.stateFile)).tasks[0];
  assert.equal(saved.archiveList.total,4);
  const again=createDownloads({dataDir:f.root,catalog:f.catalog,provider:f.provider,deferQueueStart:true,log(){}});
  await again.ready;assert.deepEqual(again.migrationStatus(),{pending:0,frozen:false});
  assert.deepEqual(JSON.parse(await fs.readFile(f.stateFile)).tasks[0],saved);
  assert.equal(f.remote(),0);
});

test('迁移确认可跨30秒但必须重新取鲜活目录；订阅原311/312始终不改、不入队',async t=>{
  const f=await migrationFixture(t);
  const {createDownloads}=await import('../downloads.mjs');
  const {createSubscriptions,subscriptionSchema}=await import('../subscriptions.mjs');
  const {DatabaseSync}=await import('node:sqlite');
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  db.exec('CREATE TABLE users(id INTEGER PRIMARY KEY);'+subscriptionSchema);
  db.prepare('INSERT INTO subscriptions VALUES(?,?,?,?,?,?,?,?,?)').run(0,f.source,f.id,'fixture',1,'{}',
    JSON.stringify({title:'示例',status:'waiting',availability:'partial',done:311,total:312,failed:0,
      message:'等待来源开放其余分集',gapLabel:'第97集暂未提供'}),1,1);
  const raw=()=>db.prepare('SELECT * FROM subscriptions').all().map(r=>({...r})),before=raw();
  const stamps=[],catalog={...f.catalog,legacyMigrationDetail:async()=>{
    const proof=f.detail();proof.finished=false;proof.subscriptionComplete=false;proof.legacyMigrationProof.completionEvidence='unknown';stamps.push(proof.legacyMigrationProof.checkedAt);return proof;
  }};
  const d=createDownloads({dataDir:f.root,catalog,provider:f.provider,deferQueueStart:true,log(){}});
  await d.ready;
  const subscriptions=createSubscriptions({db,catalog,downloads:d}),initial=subscriptions.list(0);
  const preview=await d.previewLegacyMigration(f.source,f.id);
  assert.equal(preview.status,'ready');
  const realNow=Date.now;Date.now=()=>realNow()+45000;
  try{assert.equal((await d.applyLegacyMigration(f.source,f.id,preview.revision)).status,'migrated');}
  finally{Date.now=realNow;}
  assert.equal(stamps.length,2);assert(stamps[1]-stamps[0]>=30000);
  assert.deepEqual(raw(),before);assert.deepEqual(subscriptions.list(0),initial);
  const index=JSON.parse(await fs.readFile(f.stateFile));
  assert.equal(index.tasks.length,1);assert.deepEqual(index.queue,[]);
  assert.equal(index.tasks[0].archiveList.at,stamps[1]);assert.equal(index.tasks[0].archiveList.complete,false);
  assert.equal(index.tasks[0].archiveList.completionEvidence,'unknown');
  assert.equal(index.tasks[0].archiveRecord.complete,false);assert.equal(f.remote(),0);
});

test('迁移准备期间来源证明超时：旧真实inode保护、不得发表过期roster',async t=>{
  const f=await migrationFixture(t,{total:4,missing:[2]});
  const {createDownloads}=await import('../downloads.mjs');
  const d=createDownloads({dataDir:f.root,catalog:f.catalog,provider:f.provider,deferQueueStart:true,log(){}});
  await d.ready;const preview=await d.previewLegacyMigration(f.source,f.id);
  const rename=fs.rename,realNow=Date.now;
  fs.rename=async(from,to)=>{
    await rename(from,to);
    if(from.endsWith('.prepared.tmp')&&to.endsWith('.pending.json'))Date.now=()=>realNow()+31000;
  };
  try{await assert.rejects(d.applyLegacyMigration(f.source,f.id,preview.revision));}
  finally{fs.rename=rename;Date.now=realNow;}
  assert.deepEqual(d.migrationStatus(),{pending:0,frozen:false});
  const row=JSON.parse(await fs.readFile(f.stateFile)).tasks[0];
  assert.equal(Object.hasOwn(row,'archiveList'),false);assert.deepEqual(row.archiveRecord,f.task.archiveRecord);
  assert.equal((await fs.stat(f.file)).ino,row.archiveRecord.ino);
  assert.equal((await fs.stat(f.file)).nlink,1);
  assert.deepEqual(await fs.readFile(f.file),f.original);
});

test('迁移最终窗口发现硬链接、过期或保护/分集变更，拒绝提交并保留外置原件',async t=>{
  const {createDownloads}=await import('../downloads.mjs');
  for(const mode of ['old-before-backup','old-after-backup','new-after-stage','publish-age','late-age','late-protect','late-owner','index-fsync-age','old-fsync-failure'])
    await t.test(mode,async st=>{
      const f=await migrationFixture(st,{total:4,missing:[2]}),external=path.join(f.root,'external.json');
      const d=createDownloads({dataDir:f.root,catalog:f.catalog,provider:f.provider,deferQueueStart:true,log(){}});
      await d.ready;const preview=await d.previewLegacyMigration(f.source,f.id);
      assert.equal(preview.status,'ready');
      const link=fs.link,unlink=fs.unlink,rename=fs.rename,open=fs.open,realNow=Date.now;
      let fired=false,protect=false,externalBytes=null,originalSynced=false;
      fs.open=async(file,...args)=>{
        const h=await open(file,...args);
        if(file===f.file&&mode==='old-fsync-failure'){
          h.sync=async()=>{fired=true;throw Object.assign(Error('fixture old data sync failed'),{code:'EIO'});};
        }else if(file===f.file){
          const sync=h.sync.bind(h);h.sync=async()=>{await sync();originalSynced=true;};
        }else if(mode==='index-fsync-age'&&file.startsWith(f.stateFile+'.')&&file.endsWith('.tmp')){
          const sync=h.sync.bind(h);h.sync=async()=>{await sync();fired=true;Date.now=()=>realNow()+31000;};
        }
        return h;
      };
      d.setOfflinePolicy({protected:()=>protect});
      fs.rename=async(from,to)=>{
        await rename(from,to);
        if(mode==='old-before-backup'&&from.endsWith('.workspace.tmp')){
          fired=true;await link(f.file,external);externalBytes=Buffer.from(f.original);
        }
      };
      fs.link=async(from,to)=>{
        await link(from,to);
        if(to.endsWith('/old.json'))assert(originalSynced,'must sync original before backup');
        if(mode==='publish-age'&&from.endsWith('/stage.json')&&to===f.file){fired=true;Date.now=()=>realNow()+31000;}
        if(mode==='old-after-backup'&&to.endsWith('/old.json')){
          fired=true;await link(to,external);externalBytes=Buffer.from(f.original);
        }
      };
      fs.unlink=async(file)=>{
        await unlink(file);
        if(!fired&&file.endsWith('/stage.json')){
          fired=true;
          if(mode==='new-after-stage'){await link(f.file,external);externalBytes=await fs.readFile(external);}
          if(mode==='late-age')Date.now=()=>realNow()+31000;
          if(mode==='late-protect')protect=true;
          if(mode==='late-owner')await fs.appendFile(path.join(f.task.dir,f.task.episodes[0].file),'changed');
        }
      };
      try{await assert.rejects(d.applyLegacyMigration(f.source,f.id,preview.revision));}
      finally{fs.link=link;fs.unlink=unlink;fs.rename=rename;fs.open=open;Date.now=realNow;}
      assert(fired);
      const saved=JSON.parse(await fs.readFile(f.stateFile)).tasks[0];
      assert.equal(Object.hasOwn(saved,'archiveList'),false);
      assert.deepEqual(saved.archiveRecord,f.task.archiveRecord);
      if(mode==='late-owner'){
        // 实际分集被外部修改，无法认领任何当前档案；保持待核及原真实inode备份。
        assert.equal(d.migrationStatus().pending,1);
        const central=path.join(f.stateDir,'archive-migrations');
        const file=(await fs.readdir(central)).find(n=>n.endsWith('.pending.json'));
        const j=JSON.parse(await fs.readFile(path.join(central,file)));
        const backup=path.join(f.task.dir,'.aikan-archive-migrate-'+j.txn,'old.json');
        assert.deepEqual(await fs.readFile(backup),f.original);
        assert.equal((await fs.stat(backup)).ino,f.task.archiveRecord.ino);
      }else{
        assert.deepEqual(d.migrationStatus(),{pending:0,frozen:false});
        assert.deepEqual(await fs.readFile(f.file),f.original);
        assert.equal((await fs.stat(f.file)).ino,f.task.archiveRecord.ino);
      }
      if(externalBytes)assert.deepEqual(await fs.readFile(external),externalBytes);
      assert.equal(f.remote(),0);
    });
});

test('迁移apply不打断另季慢下载，未空闲时跳过且原预览仍可使用',async t=>{
  const {createDownloads}=await import('../downloads.mjs');
  const f=await migrationFixture(t,{total:4,missing:[2]});
  const calls=[],sample=Buffer.from('000000106674797069736f6d00000000','hex');
  let release,entered;const gate=new Promise(r=>{release=r}),started=new Promise(r=>{entered=r});
  const d=createDownloads({dataDir:f.root,catalog:{...f.catalog,detail:async(source,id)=>({source,id,title:'synthetic',builtin:true,episodes:[{id,name:'第1集'}]})},
    provider:{stream(id){calls.push(id);return {codec:'h264',total:sample.length,quality:'720p',
      async chunk(){entered();await gate;return sample;}};}},deferQueueStart:true,log(){}});
  await d.ready;
  const queued=await d.create({source:'test',id:'slow'});
  t.after(async()=>{release();await d.cancel(queued.id).catch(()=>{});});
  const p=await d.previewLegacyMigration(f.source,f.id);
  assert.equal(p.status,'ready');
  d.startQueue();
  await started;
  assert.equal(calls.length,1);
  const before=JSON.parse(await fs.readFile(f.stateFile)).tasks[0];
  const r=await d.applyLegacyMigration(f.source,f.id,p.revision);
  assert.deepEqual(r,{status:'skipped',reason:'downloads-busy'});
  assert.equal(d.get(queued.id).status,'running');
  assert.deepEqual(JSON.parse(await fs.readFile(f.stateFile)).tasks[0],before);
  assert.deepEqual(await fs.readFile(f.file),f.original);
  release();
  // done 及 active() 为零时仍可能处于 run_finish 的持久化阶段，迁移应继续拒绝。
  for(let i=0;i<200&&!d.idleForMaintenance();i++)await new Promise(r=>setTimeout(r,10));
  assert.equal(d.idleForMaintenance(),true);
  for(let i=0;i<200;i++){
    const raw=JSON.parse(await fs.readFile(f.stateFile)).tasks.find(t=>t.id===queued.id);
    if(raw?.episodes[0]?.status==='done'&&raw.status==='done')break;
    await new Promise(r=>setTimeout(r,10));
  }
  const downloaded=JSON.parse(await fs.readFile(f.stateFile)).tasks.find(t=>t.id===queued.id);
  assert.equal(downloaded.status,'done');assert.equal(downloaded.episodes[0].status,'done');
  assert.deepEqual(await fs.readFile(path.join(downloaded.dir,downloaded.episodes[0].file)),sample);
  assert.deepEqual(d.migrationStatus(),{pending:0,frozen:false});
  assert.equal((await d.applyLegacyMigration(f.source,f.id,p.revision)).status,'migrated');
});

test('迁移apply同步暂停新派发，不更改排队顺序；允许取消待队任务，未知提交继续隔离',async t=>{
  const {createDownloads}=await import('../downloads.mjs');
  for(const uncertain of [false,true])await t.test(uncertain?'unknown':'success',async st=>{
    const f=await migrationFixture(st,{total:4,missing:[2]});
    let enter,release,proofCalls=0;const entered=new Promise(r=>{enter=r}),held=new Promise(r=>{release=r});
    const calls=[],catalog={...f.catalog,detail:async(source,id)=>({source,id,title:id,builtin:true,episodes:[{id,name:'第1集'}]}),
      legacyMigrationDetail:async()=>{if(++proofCalls===2){enter();await held;}return f.detail();}};
    const d=createDownloads({dataDir:f.root,catalog,provider:{stream(id){calls.push(id);return new Promise(()=>{});}},
      deferQueueStart:true,log(){}});
    await d.ready;
    const first=await d.create({source:'test',id:'a'}),second=await d.create({source:'test',id:'b'});
    st.after(async()=>{release();if(!d.migrationStatus().frozen){await d.cancel(first.id).catch(()=>{});await d.cancel(second.id).catch(()=>{});}});
    const preview=await d.previewLegacyMigration(f.source,f.id);
    const rename=fs.rename;let injected=false;
    if(uncertain)fs.rename=async(from,to)=>{
      await rename(from,to);
      if(to===f.stateFile&&!injected&&JSON.parse(await fs.readFile(to)).tasks[0].archiveList){
        injected=true;throw Object.assign(Error('fixture uncertain rename'),{code:'EIO'});
      }
    };
    try{
      const apply=d.applyLegacyMigration(f.source,f.id,preview.revision);
      // 提前挂拒绝处理，防止红测提前结束时未处理异步错误。
      const outcome=apply.then(value=>({value}),error=>({error}));
      await entered;d.startQueue();
      assert.equal(d.get(first.id).status,'queued');
      assert.equal(d.get(second.id).status,'queued');
      assert.deepEqual(calls,[]);
      assert.equal(JSON.parse(await fs.readFile(f.stateFile)).queue.join(','),[first.id,second.id].join(','));
      assert.throws(()=>d.cancelLegacyMigration(f.source,f.id,preview.revision),{code:'BUSY'});
      await d.cancel(first.id);
      assert.equal(d.get(first.id).status,'canceled');
      assert.equal(d.get(second.id).status,'queued');
      assert.deepEqual(calls,[]);
      release();
      const r=await outcome;
      if(uncertain){
        assert(r.error);assert(injected);assert.deepEqual(d.migrationStatus(),{pending:1,frozen:true});
        d.startQueue();await new Promise(r=>setTimeout(r,20));
        assert.equal(d.get(second.id).status,'queued');assert.deepEqual(calls,[]);
        assert.deepEqual(JSON.parse(await fs.readFile(f.stateFile)).queue,[second.id]);
      }else{
        assert.equal(r.value?.status,'migrated');
        for(let i=0;i<200&&!calls.length;i++)await new Promise(r=>setTimeout(r,10));
        assert.deepEqual(calls,['b']);assert.equal(d.get(second.id).status,'running');
        await d.cancel(second.id);
      }
    }finally{release();fs.rename=rename;}
  });
});

test('迁移等待其他季普通save占写盘槽超时，其他保存成功，未提交新档案',async t=>{
  const {createDownloads}=await import('../downloads.mjs');
  const f=await migrationFixture(t,{total:4,missing:[2]});
  const other={id:'dl-other-abcdef',source:'test',seriesId:'other',dir:path.join(f.root,'other'),
    status:'done',episodes:[],merged:{status:'none'},createdAt:1,updatedAt:1};
  const seed=JSON.parse(await fs.readFile(f.stateFile));seed.tasks.push(other);
  await fs.writeFile(f.stateFile,JSON.stringify(seed));
  const d=createDownloads({dataDir:f.root,catalog:f.catalog,provider:f.provider,deferQueueStart:true,log(){}});
  await d.ready;const preview=await d.previewLegacyMigration(f.source,f.id);
  let release,entered,hit=false,otherSave;
  const gate=new Promise(r=>{release=r}),enteredGate=new Promise(r=>{entered=r}),
    rename=fs.rename,unlink=fs.unlink,realNow=Date.now;
  fs.rename=async(from,to)=>{
    if(to===f.stateFile&&!hit){hit=true;entered();await gate;}
    return rename(from,to);
  };
  fs.unlink=async(file)=>{
    await unlink(file);
    if(file.endsWith('/stage.json'))otherSave=d.hide(other.id);
  };
  try{
    const apply=d.applyLegacyMigration(f.source,f.id,preview.revision).then(value=>({value}),error=>({error}));
    await enteredGate;
    // 让迁移进入实际save等待；普通任务的旧snapshot还在rename前。
    await new Promise(r=>setTimeout(r,20));
    Date.now=()=>realNow()+31000;
    release();
    assert((await apply).error);
    await otherSave;
  }finally{release();fs.rename=rename;fs.unlink=unlink;Date.now=realNow;}
  assert(hit);
  const saved=JSON.parse(await fs.readFile(f.stateFile)).tasks;
  assert.equal(Object.hasOwn(saved[0],'archiveList'),false);
  assert.deepEqual(saved[0].archiveRecord,f.task.archiveRecord);
  assert(saved[1].hidden);
  assert.equal((await fs.stat(f.file)).ino,f.task.archiveRecord.ino);
  assert.deepEqual(await fs.readFile(f.file),f.original);
  assert.deepEqual(d.migrationStatus(),{pending:0,frozen:false});
});

test('旧权威目录迁移三态缺完结证据，保留历史finished但绝不新确认完整或授权合并',async t=>{
  const {createDownloads}=await import('../downloads.mjs');
  for(const missing of [[97],[]])await t.test(missing.length?'311/312':'all rows, unknown finished',async st=>{
    const f=await migrationFixture(st,{total:missing.length?312:4,missing});
    const catalog={...f.catalog,legacyMigrationDetail:async()=>{
      const detail=f.detail();
      detail.finished=false;detail.subscriptionComplete=false;
      detail.legacyMigrationProof.completionEvidence='unknown';
      return detail;
    }};
    const before=JSON.parse(await fs.readFile(f.stateFile)).tasks[0];
    const d=createDownloads({dataDir:f.root,catalog,provider:f.provider,deferQueueStart:true,log(){}});
    await d.ready;const plan=await d.previewLegacyMigration(f.source,f.id);
    assert.equal(plan.status,'ready');assert.equal(plan.complete,false);assert.equal(plan.completionEvidence,'unknown');
    const result=await d.applyLegacyMigration(f.source,f.id,plan.revision);assert.equal(result.status,'migrated');assert.equal(result.completionEvidence,'unknown');
    const saved=JSON.parse(await fs.readFile(f.stateFile)).tasks[0],doc=JSON.parse(await fs.readFile(f.file));
    assert.equal(saved.finished,true);assert.equal(doc.finished,true);
    assert.equal(saved.archiveList.finished,true);assert.equal(saved.archiveList.completionEvidence,'unknown');
    assert.equal(doc.complete,false);assert.equal(saved.archiveRecord.complete,false);assert.equal(saved.archiveList.complete,false);
    assert.deepEqual(saved.episodes,before.episodes);assert.deepEqual(doc.episodes,JSON.parse(f.original).episodes);
    assert.equal(await d.localMerge(f.source,f.id),null);
    assert.equal(f.remote(),0);
    const again=createDownloads({dataDir:f.root,catalog,provider:f.provider,deferQueueStart:true,log(){}});
    await again.ready;
    assert.equal(await again.localMerge(f.source,f.id),null);
    assert.equal(JSON.parse(await fs.readFile(f.stateFile)).tasks[0].archiveList.completionEvidence,'unknown');
  });
});

test('迁移预览仅固定枚举报告拒绝阶段，不输出来源原文、路径或任意字段',async t=>{
  const {createDownloads}=await import('../downloads.mjs');
  const cases={
    'source-age':d=>{d.legacyMigrationProof.checkedAt-=31000;},
    'source-proof':d=>{delete d.legacyMigrationProof.completionEvidence;},
    'source-total':d=>{d.legacyMigrationProof.directoryTotal++;},
    'source-season':d=>{d.legacyMigrationProof.season++;},
    'source-count':d=>{d.episodes.pop();},
    'source-number':d=>{d.episodes[0].number=0;},
    'source-name':d=>{d.episodes[0].name='secret synthetic text https://example.invalid/secret';},
    'source-completion-proof':d=>{d.legacyMigrationProof.completionEvidence='unknown';d.finished=true;},
    'completion-conflict':d=>{d.legacyMigrationProof.completionEvidence='confirmed-ongoing';d.finished=false;d.subscriptionComplete=false;},
    'episode-id-mismatch':d=>{d.episodes[0].id='7777777777777777777';},
  };
  for(const [check,change] of Object.entries(cases))await t.test(check,async st=>{
    const f=await migrationFixture(st,{total:4,missing:[2]});
    const catalog={...f.catalog,legacyMigrationDetail:async()=>{const detail=f.detail();change(detail);return detail;}};
    const d=createDownloads({dataDir:f.root,catalog,provider:f.provider,deferQueueStart:true,log(){}});
    await d.ready;
    const r=await d.previewLegacyMigration(f.source,f.id);
    assert.deepEqual(r,{status:'skipped',reason:'proof-mismatch',stage:check});
    assert.deepEqual(await fs.readFile(f.file),f.original);
    assert.equal(f.remote(),0);
  });
});

test('source完成证据三态改变必须重新预览，即使部分目录ID/编号/历史finished与候选内容不变',async t=>{
  const f=await migrationFixture(t,{total:4,missing:[2]}),{createDownloads}=await import('../downloads.mjs');
  let unknown=true;
  const catalog={...f.catalog,legacyMigrationDetail:async()=>{
    const detail=f.detail();if(unknown){detail.finished=false;detail.subscriptionComplete=false;detail.legacyMigrationProof.completionEvidence='unknown';}
    return detail;
  }};
  const d=createDownloads({dataDir:f.root,catalog,provider:f.provider,deferQueueStart:true,log(){}});
  await d.ready;
  const p=await d.previewLegacyMigration(f.source,f.id);assert.equal(p.status,'ready');
  unknown=false;
  await assert.rejects(d.applyLegacyMigration(f.source,f.id,p.revision),{code:'BAD_INPUT'});
  assert.deepEqual(await fs.readFile(f.file),f.original);
  const other=await d.previewLegacyMigration(f.source,f.id);
  assert.equal(other.status,'ready');assert.notEqual(p.revision,other.revision);
  assert.equal((await d.applyLegacyMigration(f.source,f.id,other.revision)).status,'migrated');
  const saved=JSON.parse(await fs.readFile(f.stateFile)).tasks[0];
  assert.equal(saved.archiveList.completionEvidence,'confirmed-ended');
  assert.equal(saved.archiveRecord.complete,false);
});

test('旧历史尚未完结：unknown/明确ongoing保持false，明确ended冲突拒绝',async t=>{
  const {createDownloads}=await import('../downloads.mjs');
  for(const evidence of ['unknown','confirmed-ongoing','confirmed-ended'])await t.test(evidence,async st=>{
    const f=await migrationFixture(st,{total:4,missing:[]});
    f.task.finished=false;
    await writeSeasonArchive(f.options);
    const old=await fs.readFile(f.file);
    await fs.writeFile(f.stateFile,JSON.stringify({version:1,tasks:[f.task],queue:[]}));
    const catalog={...f.catalog,legacyMigrationDetail:async()=>{
      const detail=f.detail();detail.legacyMigrationProof.completionEvidence=evidence;
      detail.finished=detail.subscriptionComplete=evidence==='confirmed-ended';return detail;
    }};
    const d=createDownloads({dataDir:f.root,catalog,provider:f.provider,deferQueueStart:true,log(){}});
    await d.ready;const p=await d.previewLegacyMigration(f.source,f.id);
    if(evidence==='confirmed-ended'){
      assert.deepEqual(p,{status:'skipped',reason:'proof-mismatch',stage:'completion-conflict'});
      assert.deepEqual(await fs.readFile(f.file),old);
    }else{
      assert.equal(p.status,'ready');assert.equal(p.complete,false);
      await d.applyLegacyMigration(f.source,f.id,p.revision);
      const saved=JSON.parse(await fs.readFile(f.stateFile)).tasks[0],doc=JSON.parse(await fs.readFile(f.file));
      assert.equal(saved.archiveList.finished,false);assert.equal(saved.archiveList.completionEvidence,evidence);
      assert.equal(saved.archiveList.complete,false);assert.equal(saved.archiveRecord.complete,false);
      assert.equal(doc.finished,false);assert.equal(doc.complete,false);assert.equal(await d.localMerge(f.source,f.id),null);
    }
  });
});

test('管理诊断精确区分实际文件丢失/额外链接、原档案链接、原文重建不符及额外媒体',async t=>{
  const {createDownloads}=await import('../downloads.mjs');
  const cases={
    'local-file-identity':async f=>fs.unlink(path.join(f.task.dir,f.task.episodes[0].file)),
    'local-file-links':async f=>fs.link(path.join(f.task.dir,f.task.episodes[0].file),path.join(f.root,'external.mp4')),
    'archive-file-links':async f=>fs.link(f.file,path.join(f.root,'external.json')),
    'local-file-unregistered':async f=>fs.writeFile(path.join(f.task.dir,'extra.mp4'),'synthetic'),
    'archive-canonical-old':async f=>{
      const seed=JSON.parse(await fs.readFile(f.stateFile));seed.tasks[0].title='different synthetic title';
      await fs.writeFile(f.stateFile,JSON.stringify(seed));
    },
  };
  for(const [stage,damage] of Object.entries(cases))await t.test(stage,async st=>{
    const f=await migrationFixture(st,{total:4,missing:[2]});await damage(f);
    const d=createDownloads({dataDir:f.root,catalog:f.catalog,provider:f.provider,deferQueueStart:true,log(){}});
    await d.ready;
    const r=await d.previewLegacyMigration(f.source,f.id);
    assert.deepEqual(r,{status:'skipped',reason:'proof-mismatch',stage});
    assert.deepEqual(await fs.readFile(f.file),f.original);assert.equal(f.remote(),0);
  });
});

test('管理HTTP拒绝诊断仅返回固定stage，不返回真实详情字段或文件信息',async t=>{
  const f=await migrationFixture(t,{total:4,missing:[2]});
  const {createDownloads}=await import('../downloads.mjs'),{createServer}=await import('../http.mjs');
  const catalog={...f.catalog,legacyMigrationDetail:async()=>{
    const r=f.detail();r.episodes[0].name='secret fixture raw text https://example.invalid/secret';return r;
  }};
  const d=createDownloads({dataDir:f.root,catalog,provider:f.provider,deferQueueStart:true,log(){}});
  await d.ready;
  const server=createServer({downloads:d,catalog,provider:f.provider,sources:new Map(),
    token:'fixture-management',siteAccess:{enabled:false},webDir:process.cwd()});
  await new Promise(r=>server.listen(0,'127.0.0.1',r));t.after(()=>server.close());
  const origin='http://127.0.0.1:'+server.address().port;
  const r=await fetch(origin+'/api/downloads/archive-migration/preview',{method:'POST',headers:{
    origin,'Content-Type':'application/json',Authorization:'Bearer fixture-management'},
    body:JSON.stringify({source:f.source,id:f.id})});
  assert.equal(r.status,200);
  assert.deepEqual(await r.json(),{status:'skipped',reason:'proof-mismatch',stage:'source-name'});
  assert.deepEqual(await fs.readFile(f.file),f.original);
});

test('新三态迁移恢复清单拒绝缺失/null伪complete，旧无三态清单仍兼容',async t=>{
  const {createDownloads}=await import('../downloads.mjs'),{createHash}=await import('node:crypto');
  for(const mode of ['roster-null','roster-missing','doc-null','doc-missing','legacy'])await t.test(mode,async st=>{
    const f=await migrationFixture(st,{total:4,missing:[2]});
    const catalog={...f.catalog,legacyMigrationDetail:async()=>{
      const d=f.detail();d.finished=false;d.subscriptionComplete=false;d.legacyMigrationProof.completionEvidence='unknown';return d;
    }};
    const manager=createDownloads({dataDir:f.root,catalog,provider:f.provider,deferQueueStart:true,log(){}});
    await manager.ready;const p=await manager.previewLegacyMigration(f.source,f.id);
    const link=fs.link,foreign=Buffer.from('foreign fixture');
    fs.link=async(from,to)=>{
      if(from.endsWith('/stage.json')&&to===f.file)await fs.writeFile(to,foreign,{flag:'wx'});
      return link(from,to);
    };
    try{await assert.rejects(manager.applyLegacyMigration(f.source,f.id,p.revision));}
    finally{fs.link=link;}
    assert.equal(manager.migrationStatus().pending,1);
    const central=path.join(f.stateDir,'archive-migrations'),
      pending=path.join(central,(await fs.readdir(central)).find(n=>n.endsWith('.pending.json'))),
      j=JSON.parse(await fs.readFile(pending));
    assert.equal(j.roster.complete,false);
    if(mode==='legacy')delete j.roster.completionEvidence;
    if(mode==='roster-null')j.roster.complete=null;
    if(mode==='roster-missing')delete j.roster.complete;
    if(mode.startsWith('doc-')){
      // 模拟内部SHA和record自洽、但布尔标志被伪造为空值或缺失的清单。
      const doc=JSON.parse(Buffer.from(j.newBytes,'base64'));
      if(mode==='doc-null'){j.complete=j.newRecord.complete=doc.complete=null;}
      else{delete j.complete;delete j.newRecord.complete;delete doc.complete;}
      const bytes=Buffer.from(JSON.stringify(doc,null,2)+'\n');
      j.newBytes=bytes.toString('base64');j.newDigest=createHash('sha256').update(bytes).digest('hex');
      j.newRecord.digest=j.newDigest;j.newRecord.bytes=bytes.length;
    }
    await fs.writeFile(pending,JSON.stringify(j));
    const index=await fs.readFile(f.stateFile);
    const reopened=createDownloads({dataDir:f.root,catalog,provider:f.provider,deferQueueStart:true,log(){}});
    await reopened.ready;
    assert.equal(reopened.migrationStatus().frozen,mode!=='legacy');
    if(mode==='legacy')assert.equal(reopened.migrationStatus().pending,1);
    assert.deepEqual(await fs.readFile(f.stateFile),index);
    assert.deepEqual(await fs.readFile(f.file),foreign);
    assert.deepEqual(await fs.readFile(path.join(j.dir,'.aikan-archive-migrate-'+j.txn,'old.json')),f.original);
  });
});

async function pendingWorkspaceFixture(t,{other=false}={}){
  const f=await migrationFixture(t,{total:4,missing:[2]});
  if(other){
    const seed=JSON.parse(await fs.readFile(f.stateFile));
    seed.tasks.push({id:'dl-other-abcdef',source:'test',seriesId:'other',dir:path.join(f.root,'other'),
      status:'done',episodes:[],merged:{status:'none'},createdAt:1,updatedAt:1});
    await fs.writeFile(f.stateFile,JSON.stringify(seed));
  }
  const {createDownloads}=await import('../downloads.mjs');
  const d=createDownloads({dataDir:f.root,catalog:f.catalog,provider:f.provider,deferQueueStart:true,log(){}});
  await d.ready;const p=await d.previewLegacyMigration(f.source,f.id);
  const link=fs.link,open=fs.open;
  fs.link=async(from,to)=>{
    if(to.endsWith('/old.json'))throw Object.assign(Error('synthetic backup failure'),{code:'EIO'});
    return link(from,to);
  };
  fs.open=async(file,...args)=>{
    if(/\.aikan-archive-migrate-[a-f0-9-]+$/.test(file))throw Object.assign(Error('synthetic dir sync failure'),{code:'EIO'});
    return open(file,...args);
  };
  try{await assert.rejects(d.applyLegacyMigration(f.source,f.id,p.revision));}
  finally{fs.link=link;fs.open=open;}
  assert.deepEqual(d.migrationStatus(),{pending:1,frozen:false});
  const central=path.join(f.stateDir,'archive-migrations'),jf=path.join(central,(await fs.readdir(central)).find(n=>n.endsWith('.pending.json'))),j=JSON.parse(await fs.readFile(jf));
  const work=path.join(j.dir,'.aikan-archive-migrate-'+j.txn);
  assert.equal(j.phase,'workspace');assert.deepEqual(await fs.readdir(work),[]);
  return {...f,d,j,jf,work,central,previewRevision:p.revision};
}

test('管理只读诊断旧索引+旧live+空工作区，固定枚举，无任何写入/源请求或队列改变',async t=>{
  const f=await pendingWorkspaceFixture(t),{createServer}=await import('../http.mjs');
  const server=createServer({downloads:f.d,catalog:f.catalog,provider:f.provider,sources:new Map(),
    token:'fixture-management',siteAccess:{enabled:false},webDir:process.cwd()});
  await new Promise(r=>server.listen(0,'127.0.0.1',r));t.after(()=>server.close());
  const origin='http://127.0.0.1:'+server.address().port;
  const base='/api/downloads/archive-migration/diagnose';
  const call=(q,auth)=>fetch(origin+base+q,{headers:auth?{Authorization:'Bearer fixture-management'}:{}});
  assert.equal((await call('?source=hongguo&id='+f.id,false)).status,403);
  assert.equal((await call('?source=hongguo&id='+f.id+'&token=fixture-management',false)).status,403);
  assert.equal((await call('?source=hongguo&id='+f.id+'&path=/etc/passwd',true)).status,400);
  assert.equal((await call('?source=hongguo&id='+f.id+'&id='+f.id,true)).status,400);
  assert.equal((await call('?source=hongguo&id=../etc/passwd',true)).status,400);
  const before={index:await fs.readFile(f.stateFile),journal:await fs.readFile(f.jf),live:await fs.readFile(f.file),
    work:await fs.readdir(f.work),central:await fs.readdir(f.central),calls:f.calls(),remote:f.remote()};
  const methods=['mkdir','writeFile','rename','link','unlink','rm','rmdir','appendFile','truncate','copyFile'];
  const originals=Object.fromEntries(methods.map(k=>[k,fs[k]])),open=fs.open;
  let result;
  try{
    for(const k of methods)fs[k]=async()=>{throw Error('diagnostic may not write')};
    fs.open=async(file,flags,...args)=>{
      if(typeof flags==='string'&&!['r','rs'].includes(flags)||typeof flags==='number'&&(flags&3)!==0)throw Error('must not open for write');
      if(file.endsWith('.mp4'))throw Error('must not open media');
      const h=await open(file,flags,...args);h.sync=async()=>{throw Error('must not fsync')};return h;
    };
    const r=await call('?source=hongguo&id='+f.id,true);assert.equal(r.status,200);
    result=await r.json();
  }finally{for(const k of methods)fs[k]=originals[k];fs.open=open;}
  assert.equal(result.status,'inspected');assert.equal(result.phase,'workspace');
  assert.equal(result.indexState,'old');assert.equal(result.liveState,'old');
  assert.equal(result.unpublishedOldCandidate,true);assert.equal(result.fsyncTested,false);
  assert(result.checks.every(c=>typeof c.stage==='string'&&typeof c.ok==='boolean'));
  const str=JSON.stringify(result);
  for(const secret of [f.root,f.task.title,f.id,f.task.archiveRecord.digest,f.j.txn,f.task.episodes[0].file,'fixture-management'])
    assert(!str.includes(secret),'diagnostic leaks private metadata');
  assert.deepEqual(await fs.readFile(f.stateFile),before.index);assert.deepEqual(await fs.readFile(f.jf),before.journal);
  assert.deepEqual(await fs.readFile(f.file),before.live);assert.deepEqual(await fs.readdir(f.work),before.work);
  assert.deepEqual(await fs.readdir(f.central),before.central);assert.equal(f.calls(),before.calls);assert.equal(f.remote(),before.remote);
  assert.deepEqual(f.d.migrationStatus(),{pending:1,frozen:false});
});

test('只读诊断区分超安全整数inode的Number碰撞与实际BigInt唯一、并诊断目录身份受损',async t=>{
  const f=await pendingWorkspaceFixture(t);
  const original=fs.lstat,files=f.task.episodes.slice(0,2).map(e=>path.join(f.task.dir,e.file));
  const huge=2n**62n;
  fs.lstat=async(file,options)=>{
    const st=await original(file,options),i=files.indexOf(file);
    if(i>=0)st.ino=options?.bigint?huge+BigInt(i):Number(huge+BigInt(i));
    return st;
  };
  try{
    const result=await f.d.diagnoseLegacyMigration(f.source,f.id);
    assert.equal(result.indexState,'old');assert.equal(result.unpublishedOldCandidate,false);
    assert.equal(result.checks.find(x=>x.stage==='episodes-verify').ok,false);
    const detail=result.checks.find(x=>x.stage==='episodes-identity');
    assert.equal(detail.ok,false);assert.equal(detail.numericDuplicate,1);assert.equal(detail.exactDuplicate,0);assert.equal(detail.unsafeNumeric,2);
  }finally{fs.lstat=original;}
  fs.lstat=async(file,options)=>{
    const st=await original(file,options);
    if(file===f.work)st.ino=options?.bigint?st.ino+1n:st.ino+1;
    return st;
  };
  try{
    const result=await f.d.diagnoseLegacyMigration(f.source,f.id);
    assert.equal(result.unpublishedOldCandidate,false);
    assert.equal(result.checks.find(x=>x.stage==='work-dir').ok,false);
    assert.equal(result.checks.find(x=>x.stage==='guard-season').ok,false);
  }finally{fs.lstat=original;}
  assert.deepEqual(await fs.readFile(f.file),f.original);
  assert.deepEqual(f.d.migrationStatus(),{pending:1,frozen:false});
});

test('只读诊断陌生live和同名回执不打开、不返回内容；坏期刊停止',async t=>{
  const f=await pendingWorkspaceFixture(t),foreign=Buffer.from('unknown fixture content');
  // 模拟外部替换真正旧路径，诊断绝不打开该新文件。
  await fs.rename(f.file,f.file+'.external-preserved');
  await fs.writeFile(f.file,foreign);
  const receipt=path.join(f.central,f.j.key+'.'+f.j.txn+'.rolled-back.backup.json');
  // 同大小但不同inode的伪回执，必须先判为陌生，不读正文。
  await fs.copyFile(f.jf,receipt);
  const open=fs.open,raw=await fs.readFile(f.jf),before=await fs.readFile(f.stateFile);
  let opened=0;
  fs.open=async(file,...args)=>{
    if(file===f.file||file===receipt){opened++;throw Error('must not open unknown data');}
    return open(file,...args);
  };
  try{
    const r=await f.d.diagnoseLegacyMigration(f.source,f.id);
    assert.equal(r.indexState,'old');assert.equal(r.liveState,'foreign');assert.equal(r.unpublishedOldCandidate,false);
    assert.equal(r.checks.find(c=>c.stage==='receipt-rolled-back').state,'foreign');
    assert.equal(opened,0);
    assert(!JSON.stringify(r).includes(f.task.dir));
  }finally{fs.open=open;}
  assert.deepEqual(await fs.readFile(f.jf),raw);assert.deepEqual(await fs.readFile(f.stateFile),before);
  assert.deepEqual(await fs.readFile(f.file),foreign);
  // 损坏清单不触发loadPending/recover改变原进程pending/frozen。
  await fs.writeFile(f.jf,Buffer.from('not-json-private-fixture'));
  const r=await f.d.diagnoseLegacyMigration(f.source,f.id);
  assert.equal(r.checks.find(c=>c.stage==='journal-validate').ok,false);
  assert(!r.checks.some(c=>c.stage==='live'));
  assert(!JSON.stringify(r).includes('not-json-private-fixture'));
  assert.deepEqual(f.d.migrationStatus(),{pending:1,frozen:false});
  assert.deepEqual(await fs.readFile(f.stateFile),before);
});

test('已写workspace清单的旧态不能原位cancel预览或普通下载cancel；原件/索引/清单完全不动',async t=>{
  const f=await pendingWorkspaceFixture(t),{createServer}=await import('../http.mjs');
  const server=createServer({downloads:f.d,catalog:f.catalog,provider:f.provider,sources:new Map(),
    token:'fixture-management',siteAccess:{enabled:false},webDir:process.cwd()});
  await new Promise(r=>server.listen(0,'127.0.0.1',r));t.after(()=>server.close());
  const origin='http://127.0.0.1:'+server.address().port;
  const journal=await fs.readFile(f.jf),index=await fs.readFile(f.stateFile),live=await fs.readFile(f.file);
  const r=await fetch(origin+'/api/downloads/archive-migration/cancel',{method:'POST',
    headers:{origin,'Content-Type':'application/json',Authorization:'Bearer fixture-management'},
    body:JSON.stringify({source:f.source,id:f.id,revision:f.previewRevision})});
  assert.equal(r.status,400);
  await assert.rejects(f.d.cancel(f.task.id),{code:'PROTECTED'});
  assert.deepEqual(f.d.migrationStatus(),{pending:1,frozen:false});
  assert.deepEqual(await fs.readFile(f.jf),journal);assert.deepEqual(await fs.readFile(f.stateFile),index);
  assert.deepEqual(await fs.readFile(f.file),live);assert.deepEqual(await fs.readdir(f.work),[]);
});

test('未冻结的旧季pending不阻断正规独立季preview/apply，原受保护事务仍原封不动',async t=>{
  const f=await migrationFixture(t,{total:4,missing:[2]});
  const second=structuredClone(f.task),id='7700000000000000002';
  second.id='dl-second-abcdef';second.seriesId=id;second.dir=path.join(f.root,'another synthetic','Season 01');
  second.library={...second.library,seriesDir:path.dirname(second.dir),seriesName:'another synthetic',groupId:'another-fixture-group'};
  second.title='another synthetic';delete second.archiveRecord;delete second.archiveList;
  await fs.mkdir(second.dir,{recursive:true});
  for(const [i,e] of second.episodes.entries()){
    e.epId='71000000000000000'+String(i);
    const file=path.join(second.dir,e.file);
    await fs.writeFile(file,Buffer.alloc(e.bytes,65+i));e.modified=(await fs.stat(file)).mtimeMs;
  }
  await writeSeasonArchive({root:f.root,owners:[second],settings:{poster:false,nfo:false}});
  await fs.writeFile(f.stateFile,JSON.stringify({version:1,tasks:[f.task,second],queue:[]}));
  const {createDownloads}=await import('../downloads.mjs');
  const catalog={...f.catalog,legacyMigrationDetail:async(_source,sid)=>{
    const d=f.detail();
    if(sid===id){d.id=id;d.episodes=second.episodes.map(e=>({id:e.epId,number:e.number,name:e.name}));
      d.seasons=[{id,season:second.library.season,episodes:d.totalEpisodes,playable:true}];d.legacyMigrationProof.sourceId=id;}
    return d;
  }};
  const d=createDownloads({dataDir:f.root,catalog,provider:f.provider,deferQueueStart:true,log(){}});
  await d.ready;
  const first=await d.previewLegacyMigration(f.source,f.id);
  const link=fs.link,open=fs.open;
  fs.link=async(from,to)=>{if(to.endsWith('/old.json'))throw Object.assign(Error('synthetic failure'),{code:'EIO'});return link(from,to);};
  fs.open=async(file,...args)=>{if(/\.aikan-archive-migrate-[a-f0-9-]+$/.test(file))throw Object.assign(Error('synthetic sync failure'),{code:'EIO'});return open(file,...args);};
  try{await assert.rejects(d.applyLegacyMigration(f.source,f.id,first.revision));}
  finally{fs.link=link;fs.open=open;}
  const central=path.join(f.stateDir,'archive-migrations'),journalFile=path.join(central,(await fs.readdir(central)).find(n=>n.endsWith('.pending.json')));
  const journal=await fs.readFile(journalFile),raw=await fs.readFile(f.file),oldRecord=JSON.parse(await fs.readFile(f.stateFile)).tasks[0].archiveRecord;
  assert.deepEqual(d.migrationStatus(),{pending:1,frozen:false});
  assert.equal((await d.previewLegacyMigration(f.source,f.id)).status,'skipped');
  const preview=await d.previewLegacyMigration(f.source,id);assert.equal(preview.status,'ready',JSON.stringify(preview));
  assert.equal((await d.applyLegacyMigration(f.source,id,preview.revision)).status,'migrated');
  assert.deepEqual(d.migrationStatus(),{pending:1,frozen:false});
  const saved=JSON.parse(await fs.readFile(f.stateFile)).tasks;
  assert.deepEqual(saved[0].archiveRecord,oldRecord);assert.equal(Object.hasOwn(saved[0],'archiveList'),false);
  assert.equal(saved[1].archiveList.total,4);assert.equal(saved[1].archiveRecord.complete,false);
  assert.deepEqual(await fs.readFile(journalFile),journal);assert.deepEqual(await fs.readFile(f.file),raw);
  assert.equal(f.remote(),0);
});

test('管理员显式最新诊断修订值恢复未发表workspace仅收尾中央回执，不写原件/索引/媒体',async t=>{
  const f=await pendingWorkspaceFixture(t),{createServer}=await import('../http.mjs');
  const diag=await f.d.diagnoseLegacyMigration(f.source,f.id);
  assert.equal(diag.unpublishedOldCandidate,true);assert.match(diag.recoveryRevision,/^[a-f0-9]{64}$/);
  const server=createServer({downloads:f.d,catalog:f.catalog,provider:f.provider,sources:new Map(),token:'fixture-management',
    siteAccess:{enabled:false},webDir:process.cwd()});
  await new Promise(r=>server.listen(0,'127.0.0.1',r));t.after(()=>server.close());
  const origin='http://127.0.0.1:'+server.address().port;
  const body={source:f.source,id:f.id,revision:diag.recoveryRevision};
  const call=(payload=body,auth=true)=>fetch(origin+'/api/downloads/archive-migration/recover-unpublished',{method:'POST',
    headers:{origin,'Content-Type':'application/json',...(auth?{Authorization:'Bearer fixture-management'}:{})},body:JSON.stringify(payload)});
  assert.equal((await call(body,false)).status,403);
  assert.equal((await call({...body,path:f.file})).status,400);
  assert.equal((await call({...body,revision:'0'.repeat(64)})).status,400);
  const journal=await fs.readFile(f.jf),index=await fs.readFile(f.stateFile),live=await fs.readFile(f.file),inode=(await fs.stat(f.file,{bigint:true})).ino;
  const link=fs.link,unlink=fs.unlink,rename=fs.rename,write=fs.writeFile,open=fs.open;
  const receipt=path.join(f.central,f.j.key+'.'+f.j.txn+'.rolled-back.backup.json');
  try{
    fs.link=async(a,b)=>{assert.equal(a,f.jf);assert.equal(b,receipt);return link(a,b);};
    fs.unlink=async(file)=>{assert.equal(file,f.jf);return unlink(file);};
    fs.rename=fs.writeFile=async()=>{throw Error('recovery cannot write state/season')};
    fs.open=async(file,flags,...args)=>{
      assert(!file.endsWith('.mp4'));assert(typeof flags==='string'?flags==='r'||flags==='rs':(flags&3)===0);
      return open(file,flags,...args);
    };
    const r=await call();assert.equal(r.status,200);assert.deepEqual(await r.json(),{status:'rolled-back'});
  }finally{fs.link=link;fs.unlink=unlink;fs.rename=rename;fs.writeFile=write;fs.open=open;}
  assert.deepEqual(f.d.migrationStatus(),{pending:0,frozen:false});
  assert.deepEqual(await fs.readFile(receipt),journal);
  assert.deepEqual(await fs.readFile(f.stateFile),index);assert.deepEqual(await fs.readFile(f.file),live);
  assert.equal((await fs.stat(f.file,{bigint:true})).ino,inode);assert.deepEqual(await fs.readdir(f.work),[]);
  await assert.rejects(fs.lstat(f.jf),{code:'ENOENT'});
  assert.equal((await call()).status,400);
  assert.equal((await f.d.diagnoseLegacyMigration(f.source,f.id)).status,'not-pending');
  assert.equal(f.remote(),0);
});

test('未发表恢复在诊断后工作目录变化、live冲突/链接、回执陌生、过期时拒绝且保留标记',async t=>{
  for(const mode of ['work-not-empty','work-replaced','live-linked','live-foreign','receipt-foreign','expired','order-journal'])await t.test(mode,async st=>{
    const f=await pendingWorkspaceFixture(st),diag=await f.d.diagnoseLegacyMigration(f.source,f.id);
    assert(diag.recoveryRevision);const oldIndex=await fs.readFile(f.stateFile),oldMarker=await fs.readFile(f.jf);
    const realNow=Date.now;
    if(mode==='work-not-empty')await fs.writeFile(path.join(f.work,'external'),'synthetic unknown');
    if(mode==='work-replaced'){await fs.rename(f.work,f.work+'.external');await fs.mkdir(f.work);}
    if(mode==='live-linked')await fs.link(f.file,path.join(f.root,'external.json'));
    if(mode==='live-foreign'){await fs.rename(f.file,f.file+'.external');await fs.writeFile(f.file,'synthetic foreign');}
    if(mode==='receipt-foreign')await fs.copyFile(f.jf,path.join(f.central,f.j.key+'.'+f.j.txn+'.rolled-back.backup.json'));
    if(mode==='expired')Date.now=()=>realNow()+61000;
    if(mode==='order-journal')await fs.writeFile(path.join(f.task.dir,'.aikan-reorder-S01.json'),'fixture');
    const beforeLive=await fs.readFile(f.file);
    try{await assert.rejects(f.d.recoverUnpublishedMigration(f.source,f.id,diag.recoveryRevision));}
    finally{Date.now=realNow;}
    assert.deepEqual(f.d.migrationStatus(),{pending:1,frozen:false});
    assert.deepEqual(await fs.readFile(f.jf),oldMarker);assert.deepEqual(await fs.readFile(f.stateFile),oldIndex);
    assert.deepEqual(await fs.readFile(f.file),beforeLive);
  });
});

test('未发表中央收尾失败可幂等：回执同步前失败，及unlink后同步失败恢复原pending',async t=>{
  for(const afterUnlink of [false,true])await t.test(afterUnlink?'after-unlink':'before-unlink',async st=>{
    const f=await pendingWorkspaceFixture(st),diag=await f.d.diagnoseLegacyMigration(f.source,f.id);
    assert(diag.recoveryRevision);
    const open=fs.open,link=fs.link,unlink=fs.unlink,oldIndex=await fs.readFile(f.stateFile),oldMarker=await fs.readFile(f.jf);
    let linked=false,removed=false,injected=false;
    fs.link=async(a,b)=>{await link(a,b);if(a===f.jf&&b.endsWith('.rolled-back.backup.json'))linked=true;};
    fs.unlink=async(file)=>{await unlink(file);if(file===f.jf)removed=true;};
    fs.open=async(file,...args)=>{
      const h=await open(file,...args);
      if(file===f.central&&linked&&(!afterUnlink||removed)&&!injected){
        const sync=h.sync.bind(h);h.sync=async()=>{if(!injected){injected=true;throw Object.assign(Error('synthetic sync failure'),{code:'EIO'});}return sync();};
      }return h;
    };
    try{await assert.rejects(f.d.recoverUnpublishedMigration(f.source,f.id,diag.recoveryRevision));}
    finally{fs.open=open;fs.link=link;fs.unlink=unlink;}
    assert(injected);
    assert.deepEqual(f.d.migrationStatus(),{pending:1,frozen:false});
    assert.deepEqual(await fs.readFile(f.jf),oldMarker);
    assert.deepEqual(await fs.readFile(f.stateFile),oldIndex);assert.deepEqual(await fs.readFile(f.file),f.original);
    const fresh=await f.d.diagnoseLegacyMigration(f.source,f.id);assert(fresh.recoveryRevision);
    assert.deepEqual(await f.d.recoverUnpublishedMigration(f.source,f.id,fresh.recoveryRevision),{status:'rolled-back'});
    assert.deepEqual(f.d.migrationStatus(),{pending:0,frozen:false});
    assert.deepEqual(await fs.readFile(f.stateFile),oldIndex);assert.deepEqual(await fs.readFile(f.file),f.original);
  });
});

test('未发表恢复持真实索引保存窗口，别季普通保存排队，重复恢复不并发',async t=>{
  const f=await pendingWorkspaceFixture(t,{other:true}),diag=await f.d.diagnoseLegacyMigration(f.source,f.id);
  assert(diag.recoveryRevision);
  const oldIndex=await fs.readFile(f.stateFile),open=fs.open;
  let release,enter,entered=false;const gate=new Promise(r=>{release=r}),started=new Promise(r=>{enter=r});
  fs.open=async(file,...args)=>{
    const h=await open(file,...args);
    if(file===f.work&&!entered){
      const sync=h.sync.bind(h);h.sync=async()=>{entered=true;enter();await gate;return sync();};
    }return h;
  };
  try{
    const recover=f.d.recoverUnpublishedMigration(f.source,f.id,diag.recoveryRevision);
    await started;
    let saved=false;const ordinary=f.d.hide('dl-other-abcdef').then(()=>{saved=true;});
    await new Promise(r=>setTimeout(r,20));assert.equal(saved,false);
    assert.deepEqual(await fs.readFile(f.stateFile),oldIndex);
    await assert.rejects(f.d.recoverUnpublishedMigration(f.source,f.id,diag.recoveryRevision),{code:'BUSY'});
    release();assert.deepEqual(await recover,{status:'rolled-back'});await ordinary;
    const index=JSON.parse(await fs.readFile(f.stateFile));
    assert.deepEqual(index.tasks[0].archiveRecord,f.task.archiveRecord);assert(index.tasks[1].hidden);
    assert.deepEqual(await fs.readFile(f.file),f.original);
    assert.deepEqual(f.d.migrationStatus(),{pending:0,frozen:false});
  }finally{release();fs.open=open;}
});

test('单季未发表恢复只收尾本季中央清单，另一合法pending和数据仍受保护',async t=>{
  const f=await migrationFixture(t,{total:4,missing:[2]});
  const second=structuredClone(f.task),id='7700000000000000002';
  second.id='dl-second-abcdef';second.seriesId=id;second.dir=path.join(f.root,'second synthetic','Season 01');
  second.library={...second.library,seriesDir:path.dirname(second.dir),seriesName:'second synthetic',groupId:'second-fixture-group'};
  second.title='second synthetic';delete second.archiveRecord;delete second.archiveList;
  await fs.mkdir(second.dir,{recursive:true});
  for(const [i,e] of second.episodes.entries()){
    e.epId='71000000000000000'+String(i);
    const file=path.join(second.dir,e.file);await fs.writeFile(file,Buffer.alloc(e.bytes,74+i));e.modified=(await fs.stat(file)).mtimeMs;
  }
  await writeSeasonArchive({root:f.root,owners:[second],settings:{poster:false,nfo:false}});
  await fs.writeFile(f.stateFile,JSON.stringify({version:1,tasks:[f.task,second],queue:[]}));
  const {createDownloads}=await import('../downloads.mjs');
  const catalog={...f.catalog,legacyMigrationDetail:async(_source,sid)=>{
    const d=f.detail();if(sid===id){d.id=id;d.episodes=second.episodes.map(e=>({id:e.epId,number:e.number,name:e.name}));
      d.seasons=[{id,season:second.library.season,episodes:d.totalEpisodes,playable:true}];d.legacyMigrationProof.sourceId=id;}return d;
  }};
  const d=createDownloads({dataDir:f.root,catalog,provider:f.provider,deferQueueStart:true,log(){}});
  await d.ready;
  for(const sid of [f.id,id]){
    const p=await d.previewLegacyMigration(f.source,sid);assert.equal(p.status,'ready');
    const link=fs.link,open=fs.open;
    fs.link=async(a,b)=>{if(b.endsWith('/old.json'))throw Object.assign(Error('fixture backup failure'),{code:'EIO'});return link(a,b);};
    fs.open=async(file,...args)=>{if(/\.aikan-archive-migrate-[a-f0-9-]+$/.test(file))throw Object.assign(Error('fixture sync failure'),{code:'EIO'});return open(file,...args);};
    try{await assert.rejects(d.applyLegacyMigration(f.source,sid,p.revision));}finally{fs.link=link;fs.open=open;}
  }
  assert.deepEqual(d.migrationStatus(),{pending:2,frozen:false});
  const central=path.join(f.stateDir,'archive-migrations'),{createHash}=await import('node:crypto');
  const pendingFor=sid=>path.join(central,createHash('sha256').update(JSON.stringify([f.source,sid])).digest('hex')+'.pending.json');
  const one=pendingFor(f.id),two=pendingFor(id),oldOne=await fs.readFile(one),oldTwo=await fs.readFile(two),
    oldIndex=await fs.readFile(f.stateFile),oldSecond=await fs.readFile(second.archiveRecord.path);
  const diag=await d.diagnoseLegacyMigration(f.source,f.id);assert(diag.recoveryRevision);
  assert.deepEqual(await d.recoverUnpublishedMigration(f.source,f.id,diag.recoveryRevision),{status:'rolled-back'});
  assert.deepEqual(d.migrationStatus(),{pending:1,frozen:false});
  const j=JSON.parse(oldOne);
  assert.deepEqual(await fs.readFile(path.join(central,j.key+'.'+j.txn+'.rolled-back.backup.json')),oldOne);
  await assert.rejects(fs.lstat(one),{code:'ENOENT'});
  assert.deepEqual(await fs.readFile(two),oldTwo);assert.deepEqual(await fs.readFile(f.stateFile),oldIndex);
  assert.deepEqual(await fs.readFile(second.archiveRecord.path),oldSecond);assert.deepEqual(await fs.readFile(f.file),f.original);
  await assert.rejects(d.cancel(second.id),{code:'PROTECTED'});
});

// Node/libuv uses an unsigned ino in Float64Array and signed BigInt64Array. Simulate the
// very same path/fd object in both forms. These are synthetic temporary files only.
async function withHighStatFixture(fn){
  const lstat=fs.lstat,open=fs.open,mapping=new Map();
  const mapped=(file,s,opt)=>{
    if(!String(file).includes('/aikan-season-'))return s;
    const k=String(s.dev)+':'+String(s.ino);
    if(!mapping.has(k))mapping.set(k,(2n**63n)+BigInt(mapping.size+1)*8192n);
    const raw=mapping.get(k);
    s.ino=opt?.bigint?BigInt.asIntN(64,raw):Number(raw);
    return s;
  };
  fs.lstat=async(file,opt)=>mapped(file,await lstat(file,opt),opt);
  fs.open=async(file,...args)=>{
    const h=await open(file,...args),stat=h.stat.bind(h);
    h.stat=async opt=>mapped(file,await stat(opt),opt);
    return h;
  };
  try{return await fn();}
  finally{fs.lstat=lstat;fs.open=open;}
}

test('严谨表示转换仅允许直接或同一64位无符号重解释，不把Number碰撞当实际身份',async()=>{
  const {statIdentityRepresentation}=await import('../archive-migration.mjs');
  assert.equal(statIdentityRepresentation(21,21n),'direct');
  assert.equal(statIdentityRepresentation(Number(2n**62n+7n),2n**62n+7n),'direct');
  for(const raw of [2n**63n,2n**63n+7n,2n**64n-1n]){
    const signed=BigInt.asIntN(64,raw),num=Number(raw);
    assert.equal(statIdentityRepresentation(num,signed),'unsigned64');
    assert.equal(statIdentityRepresentation(num-8192,signed),'mismatch');
  }
  for(const [n,b] of [[-2,-2n],[NaN,1n],[Infinity,1n],[0.5,0n],[1,2n],[1,2], [Number(2n**64n),2n**64n]])assert.equal(statIdentityRepresentation(n,b),'mismatch');
  const a=BigInt.asIntN(64,2n**63n+1n),b=BigInt.asIntN(64,2n**63n+2n);
  assert.notEqual(a,b);assert.equal(Number(BigInt.asUintN(64,a)),Number(BigInt.asUintN(64,b)));
});

test('NAS高位无符号inode诊断及受限恢复：同一64位真实身份全程BigInt精确，原件不改',async t=>{
  await withHighStatFixture(async()=>{
    const f=await pendingWorkspaceFixture(t),index=await fs.readFile(f.stateFile),journal=await fs.readFile(f.jf),live=await fs.readFile(f.file);
    const result=await f.d.diagnoseLegacyMigration(f.source,f.id);
    assert.equal(result.unpublishedOldCandidate,true,JSON.stringify(result.checks));
    assert.match(result.recoveryRevision,/^[a-f0-9]{64}$/);
    for(const stage of ['central-dir','state-dir','journal-read','index-identity','season-dir','work-dir','live']){
      const row=result.checks.find(x=>x.stage===stage);
      assert(row?.ok,JSON.stringify(row));assert.equal(row.roundedMatch,false);assert.equal(row.representationMatch,true);
      assert.equal(row.inodeRepresentation,'unsigned64');
    }
    const ep=result.checks.find(x=>x.stage==='episodes-identity');
    assert.equal(ep.unsigned64Pairs,3);assert.equal(ep.numericBigInconsistent,0);assert.equal(ep.exactDuplicate,0);
    const result2=await f.d.recoverUnpublishedMigration(f.source,f.id,result.recoveryRevision);
    assert.equal(result2.status,'rolled-back');
    assert.deepEqual(await fs.readFile(f.file),live);assert.deepEqual(await fs.readFile(f.stateFile),index);
    assert.deepEqual(await fs.readdir(f.work),[]);
    assert.deepEqual(await fs.readFile(path.join(f.central,f.j.key+'.'+f.j.txn+'.rolled-back.backup.json')),journal);
  });
});

test('高位inode未知表示或Number碰撞却不同精确fd身份时，诊断在中央门槛停止、不读未知清单',async t=>{
  for(const mode of ['unknown-representation','different-bigint-same-number'])await t.test(mode,async st=>{
    await withHighStatFixture(async()=>{
      const f=await pendingWorkspaceFixture(st),lstat=fs.lstat,open=fs.open;
      let journalOpened=0;
      fs.lstat=async(file,opt)=>{
        const x=await lstat(file,opt);
        if(mode==='unknown-representation'&&opt?.bigint&&file===f.central)x.ino+=8192n;
        return x;
      };
      fs.open=async(file,...args)=>{
        if(file===f.jf){journalOpened++;throw Error('must not read unknown journal');}
        const h=await open(file,...args),stat=h.stat.bind(h);
        h.stat=async opt=>{
          const x=await stat(opt);
          if(opt?.bigint&&file===f.central)x.ino+=mode==='unknown-representation'?8192n:1n;
          return x;
        };
        return h;
      };
      try{
        const r=await f.d.diagnoseLegacyMigration(f.source,f.id),c=r.checks.find(x=>x.stage==='central-dir');
        assert.equal(c.ok,false);assert.equal(c.numericStable,true);
        assert.equal(c.representationMatch,mode!=='unknown-representation');
        assert.equal(c.exactStable,mode==='unknown-representation');
        assert.equal(c.inodeRepresentation,mode==='unknown-representation'?'mismatch':'unsigned64');
        assert.equal(r.unpublishedOldCandidate,false);assert.equal(Object.hasOwn(r,'recoveryRevision'),false);
        assert(!r.checks.some(x=>x.stage==='journal-read'));assert.equal(journalOpened,0);
      }finally{fs.lstat=lstat;fs.open=open;}
      assert.deepEqual(f.d.migrationStatus(),{pending:1,frozen:false});
    });
  });
});

test('合法有符号重解释不能消除不同媒体inode在Number中的碰撞保护',async t=>{
  await withHighStatFixture(async()=>{
    const f=await pendingWorkspaceFixture(t),lstat=fs.lstat,paths=f.task.episodes.slice(0,2).map(e=>path.join(f.task.dir,e.file));
    fs.lstat=async(file,opt)=>{
      const x=await lstat(file,opt),i=paths.indexOf(file);
      if(i>=0){const raw=2n**63n+BigInt(i);x.ino=opt?.bigint?BigInt.asIntN(64,raw):Number(raw);}
      return x;
    };
    try{
      const r=await f.d.diagnoseLegacyMigration(f.source,f.id),ep=r.checks.find(x=>x.stage==='episodes-identity');
      assert.equal(ep.unsigned64Pairs,3);assert.equal(ep.numericBigInconsistent,0);
      assert.equal(ep.numericDuplicate,1);assert.equal(ep.exactDuplicate,0);
      assert.equal(ep.ok,false);assert.equal(r.checks.find(x=>x.stage==='episodes-verify').ok,false);
      assert.equal(r.unpublishedOldCandidate,false);assert.equal(Object.hasOwn(r,'recoveryRevision'),false);
    }finally{fs.lstat=lstat;}
    assert.deepEqual(f.d.migrationStatus(),{pending:1,frozen:false});
  });
});

test('原常规apply只用稳定Number身份：高位有符号BigInt差异本身不导致原事务403',async t=>{
  await withHighStatFixture(async()=>{
    const f=await migrationFixture(t,{total:4,missing:[2]}),{createDownloads}=await import('../downloads.mjs');
    const d=createDownloads({dataDir:f.root,catalog:f.catalog,provider:f.provider,deferQueueStart:true,log(){}});
    await d.ready;const p=await d.previewLegacyMigration(f.source,f.id);assert.equal(p.status,'ready');
    assert.equal((await d.applyLegacyMigration(f.source,f.id,p.revision)).status,'migrated');
    assert.deepEqual(d.migrationStatus(),{pending:0,frozen:false});
  });
});

test('旧事务相同外部workspace空/原件未动/403可由不同保护失败产生，不能据此认定高位表示根因',async t=>{
  for(const mode of ['directory-identity','stale-nlink-and-recovery-sync'])await t.test(mode,async st=>{
    const f=await migrationFixture(st,{total:4,missing:[2]}),{createDownloads}=await import('../downloads.mjs');
    const logs=[];const d=createDownloads({dataDir:f.root,catalog:f.catalog,provider:f.provider,deferQueueStart:true,log(line){logs.push(line);}});
    await d.ready;const p=await d.previewLegacyMigration(f.source,f.id),before=await fs.readFile(f.stateFile);
    const rename=fs.rename,link=fs.link,open=fs.open,lstat=fs.lstat;
    let workspacePersisted=false,backupMade=false,backupPath=null;
    fs.rename=async(a,b)=>{await rename(a,b);if(a.endsWith('.workspace.tmp'))workspacePersisted=true;};
    fs.link=async(a,b)=>{await link(a,b);if(b.endsWith('/old.json')){backupMade=true;backupPath=b;}};
    const fakeNlink=(file,s,opt)=>{
      if(mode==='stale-nlink-and-recovery-sync'&&backupMade&&(file===f.file||file===backupPath)&&s.nlink===(opt?.bigint?2n:2))s.nlink=opt?.bigint?1n:1;
      return s;
    };
    fs.lstat=async(file,opt)=>{
      const s=fakeNlink(file,await lstat(file,opt),opt);
      if(mode==='directory-identity'&&workspacePersisted&&/\.aikan-archive-migrate-[a-f0-9-]+$/.test(file))s.ino=opt?.bigint?s.ino+1n:s.ino+1;
      return s;
    };
    fs.open=async(file,...args)=>{
      if(mode==='stale-nlink-and-recovery-sync'&&backupMade&&/\.aikan-archive-migrate-[a-f0-9-]+$/.test(file))
        throw Object.assign(Error('synthetic recovery directory sync'),{code:'EIO'});
      const h=await open(file,...args),stat=h.stat.bind(h);h.stat=async opt=>fakeNlink(file,await stat(opt),opt);return h;
    };
    try{await assert.rejects(d.applyLegacyMigration(f.source,f.id,p.revision),{code:'PROTECTED'});}
    finally{fs.rename=rename;fs.link=link;fs.open=open;fs.lstat=lstat;}
    assert(workspacePersisted);assert.equal(backupMade,mode==='stale-nlink-and-recovery-sync');
    assert.deepEqual(d.migrationStatus(),{pending:1,frozen:false});
    const central=path.join(f.stateDir,'archive-migrations'),j=JSON.parse(await fs.readFile(path.join(central,(await fs.readdir(central)).find(n=>n.endsWith('.pending.json')))));
    assert.equal(j.phase,'workspace');assert.equal(Object.hasOwn(j,'newRecord'),false);
    assert.deepEqual(await fs.readdir(path.join(j.dir,'.aikan-archive-migrate-'+j.txn)),[]);
    assert.deepEqual(await fs.readFile(f.file),f.original);assert.deepEqual(await fs.readFile(f.stateFile),before);
    const failures=logs.flatMap(line=>{try{const v=JSON.parse(line);return v.event.startsWith('archive_migration_')?[v]:[];}catch{return [];}});
    assert.deepEqual(failures,mode==='directory-identity'?
      [{event:'archive_migration_apply_failed',stage:'workspace-guard-before-backup',errno:'PROTECTED'},
       {event:'archive_migration_recovery_pending',stage:'recover-guard-season',errno:'PROTECTED'}]:
      [{event:'archive_migration_apply_failed',stage:'backup-record-nlink',errno:'PROTECTED'},
       {event:'archive_migration_recovery_pending',stage:'rollback-workspace-sync',errno:'EIO'}]);
  });
});

test('普通迁移失败阶段日志仅固定枚举和标准errno，分别记录创建、链接、目录sync、stage及回执失败',async t=>{
  const {createDownloads}=await import('../downloads.mjs');
  for(const mode of ['workspace-create','backup-link','backup-original-fd-sync','stage-create','stage-workspace-sync','rollback-receipt-link','rollback-receipt-sync','private-error'])await t.test(mode,async st=>{
    const f=await migrationFixture(st,{total:4,missing:[2]});
    const logs=[],d=createDownloads({dataDir:f.root,catalog:f.catalog,provider:f.provider,deferQueueStart:true,log(line){logs.push(line);}});
    await d.ready;const p=await d.previewLegacyMigration(f.source,f.id),index=await fs.readFile(f.stateFile);
    const mkdir=fs.mkdir,link=fs.link,open=fs.open;
    let staged=false,receipt=false,syncFailed=false;
    const failure=code=>Object.assign(Error('fixture-private-message /private/secret/path?TOKEN=fixture-secret'),{code});
    fs.mkdir=async(file,...args)=>{
      if(mode==='workspace-create'&&/\.aikan-archive-migrate-[a-f0-9-]+$/.test(file))throw failure('EACCES');
      return mkdir(file,...args);
    };
    fs.link=async(a,b)=>{
      if(b.endsWith('/old.json')&&['backup-link','rollback-receipt-link','rollback-receipt-sync','private-error'].includes(mode))
        throw failure(mode==='private-error'?'fixture-private-code-token':'ENOTSUP');
      if(b.endsWith('.rolled-back.backup.json')&&mode==='rollback-receipt-link')throw failure('EXDEV');
      await link(a,b);
      if(b.endsWith('.rolled-back.backup.json'))receipt=true;
    };
    fs.open=async(file,...args)=>{
      if(mode==='stage-create'&&file.endsWith('/stage.json'))throw failure('ENOSPC');
      const h=await open(file,...args);
      if(mode==='backup-original-fd-sync'&&file===f.file)h.sync=async()=>{throw failure('EIO');};
      if(file.endsWith('/stage.json')&&typeof args[0]==='string'&&args[0]==='wx')staged=true;
      if(!syncFailed&&((mode==='stage-workspace-sync'&&staged&&/\.aikan-archive-migrate-[a-f0-9-]+$/.test(file))||
        (mode==='rollback-receipt-sync'&&receipt&&file.endsWith('/archive-migrations')))){
        const sync=h.sync.bind(h);h.sync=async()=>{if(!syncFailed){syncFailed=true;throw failure('EIO');}return sync();};
      }
      return h;
    };
    try{await assert.rejects(d.applyLegacyMigration(f.source,f.id,p.revision));}
    finally{fs.mkdir=mkdir;fs.link=link;fs.open=open;}
    const expected={
      'workspace-create':['workspace-create','EACCES'],
      'backup-link':['backup-link','ENOTSUP'],
      'backup-original-fd-sync':['backup-original-fd-sync','EIO'],
      'stage-create':['stage-create','ENOSPC'],
      'stage-workspace-sync':['stage-workspace-sync','EIO'],
      'rollback-receipt-link':['backup-link','ENOTSUP','rollback-receipt-link','EXDEV'],
      'rollback-receipt-sync':['backup-link','ENOTSUP','rollback-receipt-sync','EIO'],
      'private-error':['backup-link','other'],
    }[mode];
    const failures=logs.flatMap(line=>{try{const v=JSON.parse(line);return v.event.startsWith('archive_migration_')?[v]:[];}catch{return [];}});
    assert.deepEqual(failures,[{event:'archive_migration_apply_failed',stage:expected[0],errno:expected[1]},
      ...(expected.length===4?[{event:'archive_migration_recovery_pending',stage:expected[2],errno:expected[3]}]:[])]);
    const serialized=JSON.stringify(failures);
    for(const privateValue of [f.root,f.task.id,f.id,'fixture-private','fixture-secret','/private/secret/path'])assert(!serialized.includes(privateValue));
    assert.deepEqual(await fs.readFile(f.file),f.original);assert.deepEqual(await fs.readFile(f.stateFile),index);
  });
});

test('启动恢复失败只记录实际固定阶段，原保护保留；日志回调故障不影响原迁移回退语义',async t=>{
  await t.test('startup-recovery',async st=>{
    const f=await pendingWorkspaceFixture(st),{createDownloads}=await import('../downloads.mjs');
    const logs=[],open=fs.open,original=await fs.readFile(f.file),pending=await fs.readFile(f.jf);
    fs.open=async(file,...args)=>{
      if(file===f.work)throw Object.assign(Error('fixture-private-path'),{code:'EIO'});
      return open(file,...args);
    };
    let d;
    try{
      d=createDownloads({dataDir:f.root,catalog:f.catalog,provider:f.provider,deferQueueStart:true,log(line){logs.push(line);}});
      await d.ready;
    }finally{fs.open=open;}
    const diagnostic=logs.flatMap(line=>{try{const v=JSON.parse(line);return v.event==='archive_migration_recovery_pending'?[v]:[];}catch{return [];}});
    assert.deepEqual(diagnostic,[{event:'archive_migration_recovery_pending',stage:'rollback-workspace-sync',errno:'EIO'}]);
    assert.deepEqual(d.migrationStatus(),{pending:1,frozen:false});
    assert.deepEqual(await fs.readFile(f.file),original);assert.deepEqual(await fs.readFile(f.jf),pending);
    const row=JSON.parse(await fs.readFile(f.stateFile)).tasks[0];
    assert.deepEqual(row.archiveRecord,f.task.archiveRecord);assert.equal(Object.hasOwn(row,'archiveList'),false);
  });
  await t.test('failing-logger',async st=>{
    const f=await migrationFixture(st,{total:4,missing:[2]}),{createDownloads}=await import('../downloads.mjs');
    const d=createDownloads({dataDir:f.root,catalog:f.catalog,provider:f.provider,deferQueueStart:true,
      log(line){if(line.includes('archive_migration_apply_failed'))throw Error('logging unavailable');}});
    await d.ready;const p=await d.previewLegacyMigration(f.source,f.id),link=fs.link,index=await fs.readFile(f.stateFile);
    fs.link=async(a,b)=>{if(b.endsWith('/old.json'))throw Object.assign(Error('fixture'),{code:'ENOTSUP'});return link(a,b);};
    try{await assert.rejects(d.applyLegacyMigration(f.source,f.id,p.revision),{code:'ENOTSUP'});}
    finally{fs.link=link;}
    assert.deepEqual(d.migrationStatus(),{pending:0,frozen:false});
    assert.deepEqual(await fs.readFile(f.stateFile),index);assert.deepEqual(await fs.readFile(f.file),f.original);
  });
});

// 只模拟自身 link 后 read-only 视图的延迟，真实 link/rename/unlink 仍在隔离目录各执行一次。
test('旧档案事务在本次硬链接后等待原路径、独立fd与回执属性精确收敛，不重复写入',async t=>{
  const {createDownloads}=await import('../downloads.mjs');
  for(const mode of ['commit','rollback','explicit'])await t.test(mode,async st=>{
    const f=mode==='explicit'?await pendingWorkspaceFixture(st):await migrationFixture(st,{total:4,missing:[2]});
    const d=f.d||createDownloads({dataDir:f.root,catalog:f.catalog,provider:f.provider,deferQueueStart:true,log(){}});
    await d.ready;
    const preview=mode==='explicit'?await d.diagnoseLegacyMigration(f.source,f.id):await d.previewLegacyMigration(f.source,f.id);
    const index=await fs.readFile(f.stateFile),originalLink=fs.link,originalOpen=fs.open,originalStat=fs.lstat;
    let pending,remaining=0,liveLag=0,journalLag=0;
    const links=[];
    fs.link=async(from,to)=>{
      links.push(to);
      if(mode==='rollback'&&to.endsWith('/old.json'))throw Object.assign(Error('fixture'),{code:'EIO'});
      const n=await originalStat(from),b=await originalStat(from,{bigint:true});
      await originalLink(from,to);
      pending={from,n,b,central:to.endsWith('.backup.json')};
      remaining=7;
    };
    const view=(file,s,opt)=>{
      if(file!==pending?.from||remaining<=0)return s;
      // nlink 和 ctime 分开更新，另一别名已经是新值。
      const old=opt?.bigint?pending.b:pending.n;
      if(remaining-->3)s.nlink=old.nlink;
      if(opt?.bigint)s.ctimeNs=old.ctimeNs;else s.ctimeMs=old.ctimeMs;
      if(pending.central)journalLag++;else liveLag++;
      return s;
    };
    fs.lstat=async(file,opt)=>view(file,await originalStat(file,opt),opt);
    fs.open=async(file,...args)=>{
      const h=await originalOpen(file,...args),stat=h.stat.bind(h);
      h.stat=async opt=>view(file,await stat(opt),opt);
      return h;
    };
    try{
      if(mode==='explicit'){
        assert(preview.recoveryRevision);
        assert.deepEqual(await d.recoverUnpublishedMigration(f.source,f.id,preview.recoveryRevision),{status:'rolled-back'});
      }else if(mode==='rollback')await assert.rejects(d.applyLegacyMigration(f.source,f.id,preview.revision),{code:'EIO'});
      else assert.equal((await d.applyLegacyMigration(f.source,f.id,preview.revision)).status,'migrated');
    }finally{fs.link=originalLink;fs.open=originalOpen;fs.lstat=originalStat;}
    assert.equal(journalLag,7);
    assert.equal(liveLag,mode==='commit'?14:0);
    assert.equal(links.length,{explicit:1,rollback:2,commit:3}[mode]);
    assert.equal(new Set(links).size,links.length);
    assert.deepEqual(d.migrationStatus(),{pending:0,frozen:false});
    if(mode!=='commit'){
      assert.deepEqual(await fs.readFile(f.stateFile),index);
      assert.deepEqual(await fs.readFile(f.file),f.original);
    }else{
      const rows=JSON.parse(await fs.readFile(f.stateFile)).tasks;
      assert.equal(rows[0].archiveList.complete,false);
      assert.equal(rows[0].archiveList.rows.length,3);
    }
  });
});

test('旧档案过渡预检不容忍不断变化的ctime、精确inode变化、读取异常或第三条链接',async t=>{
  const {createDownloads}=await import('../downloads.mjs');
  for(const mode of ['ctime','identity','links','io'])await t.test(mode,async st=>{
    const f=await migrationFixture(st,{total:4,missing:[2]});
    const d=createDownloads({dataDir:f.root,catalog:f.catalog,provider:f.provider,deferQueueStart:true,log(){}});
    await d.ready;
    const preview=await d.previewLegacyMigration(f.source,f.id),index=await fs.readFile(f.stateFile);
    const link=fs.link,lstat=fs.lstat;
    let injected=false,observations=0,backupLinks=0,stagePublished=false;
    fs.link=async(from,to)=>{
      await link(from,to);
      if(to.endsWith('/old.json')){injected=true;backupLinks++;}
      if(from.endsWith('/stage.json'))stagePublished=true;
    };
    fs.lstat=async(file,opt)=>{
      const s=await lstat(file,opt);
      if(!injected||file!==f.file||!opt?.bigint)return s;
      observations++;
      if(mode==='ctime')s.ctimeNs+=BigInt(observations);
      if(mode==='identity')s.ino++;
      if(mode==='links')s.nlink=3n;
      if(mode==='io')throw Object.assign(Error('fixture'),{code:'EIO'});
      return s;
    };
    try{await assert.rejects(d.applyLegacyMigration(f.source,f.id,preview.revision),{code:mode==='io'?'EIO':'PROTECTED'});}
    finally{fs.link=link;fs.lstat=lstat;}
    assert.equal(backupLinks,1);assert.equal(stagePublished,false);
    assert(observations>0&&observations<=2);
    assert.deepEqual(await fs.readFile(f.file),f.original);
    assert.deepEqual(await fs.readFile(f.stateFile),index);
    assert.equal(f.remote(),0);
  });
});

test('常规启动仅核验同一精确 inode 的旧回执，陌生副本不读取不解锁',async t=>{
  const f=await pendingWorkspaceFixture(t),{createDownloads}=await import('../downloads.mjs');
  const receipt=path.join(f.central,f.j.key+'.'+f.j.txn+'.rolled-back.backup.json');
  await fs.copyFile(f.jf,receipt);
  const old=await fs.readFile(f.jf),open=fs.open;
  let attempts=0;
  fs.open=async(file,...args)=>{if(file===receipt)attempts++;return open(file,...args);};
  let d;
  try{d=createDownloads({dataDir:f.root,catalog:f.catalog,provider:f.provider,deferQueueStart:true,log(){}});await d.ready;}
  finally{fs.open=open;}
  assert.equal(attempts,0);
  assert.deepEqual(d.migrationStatus(),{pending:1,frozen:false});
  assert.deepEqual(await fs.readFile(f.jf),old);
  assert.deepEqual(await fs.readFile(receipt),old);
  assert.deepEqual(await fs.readFile(f.file),f.original);
});
