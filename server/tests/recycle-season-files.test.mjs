import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {createRecycle} from '../recycle.mjs';

const digest=b=>createHash('sha256').update(b).digest('hex');
const id=st=>st.dev+':'+st.ino;
const user={uid:1,admin:true,adult:true};
const absent=f=>assert.rejects(fs.stat(f),{code:'ENOENT'});
async function fixture(t,{onlyFiles=false}={}){
  const root=await fs.mkdtemp(path.join(tmpdir(),'aikan-recycle-season-'));
  const db=new DatabaseSync(':memory:');
  db.exec('CREATE TABLE offline_state(k TEXT PRIMARY KEY,value TEXT);');
  const volume=path.join(root,'shorts'),show=path.join(volume,'合成剧'),dir=path.join(show,'Season 03');
  await fs.mkdir(dir,{recursive:true});
  let recycle,locked=false,persisted,pending=false;
  t.after(async()=>{recycle?.stop();db.close();await fs.rm(root,{force:true,recursive:true});});
  const video=path.join(dir,'合成剧 - S03E01.mp4'),shared=path.join(show,'poster.jpg');
  const episode={index:0,epId:'e1',status:'done',file:onlyFiles?'':path.basename(video),number:1,bytes:10};
  if(!onlyFiles){
    await fs.writeFile(video,'0123456789');episode.modified=(await fs.stat(video)).mtimeMs;
  }else db.prepare('INSERT INTO offline_state VALUES(?,?)').run(JSON.stringify(['clean','hongguo','101','e1']),'1');
  const metadata=[],files=[];
  async function make(file,content,managed=true){
    await fs.writeFile(file,content);
    const st=await fs.lstat(file,{bigint:true}),info=await fs.stat(file);
    const fingerprint=digest(content);
    const stamp=[st.dev,st.ino,st.size,st.mtimeNs,st.ctimeNs,st.birthtimeNs,st.mode,st.nlink,st.uid,st.gid].join(':');
    if(managed)files.push({file,dirId:id(await fs.stat(path.dirname(file),{bigint:true})),stamp,bytes:info.size,digest:fingerprint});
    return {path:file,bytes:info.size,modified:info.mtimeMs,dev:info.dev,ino:info.ino,digest:fingerprint};
  }
  metadata.push(await make(shared,'系列共用',false),await make(path.join(dir,'poster.jpg'),'独占季海报'));
  metadata.push(await make(path.join(show,'season03-poster.jpg'),'系列目录的分季海报'));
  metadata.push(await make(path.join(dir,'season.nfo'),'<season>3</season>'));
  await make(path.join(dir,'合成剧 - S03E01.nfo'),'<episodedetails/>');
  const archiveRecord=await make(path.join(dir,'aikanduanju-season-03.json'),'{"schema":1}');
  const task={id:'dl-x-abc123',source:'hongguo',seriesId:'101',status:'done',dir,title:'合成剧',
    library:{root:volume,seriesDir:show,season:3,seasonFolders:true,groupId:'demo'},episodes:[episode],metadata,archiveRecord};
  const assets={files,folders:[{dir,dirId:id(await fs.stat(dir,{bigint:true}))}],preserved:0};
  const original=structuredClone(task);
  const lock={tasks:[task],async save(){persisted=structuredClone(task);},skipCleanup(){}};
  const downloads={rootDir:volume,ready:Promise.resolve(),shelfTasks:()=>[task],async syncArchive(){throw Error('不能重建已回收的档案');},
    async withOfflineLock(s,i,fn){assert(!locked);locked=true;try{return await fn(lock);}finally{locked=false;}}};
  function start(){
    recycle?.stop();
    recycle=createRecycle({db,dataDir:root,downloads,checkpoint:async()=>({pending}),protectedSeason:()=>false,checking:()=>false,flag:()=>{}});
  }
  start();
  const op=(k,b={})=>recycle.action(k,b,user);
  const {volumes:[p]}=await op('list');
  await op('settings',{volume:p.id,revision:p.revision,enabled:true,days:3,limitGiB:1,automatic:false});
  async function move(){
    const rows=onlyFiles?[]:[{task:task.id,file:video,ep:'e1',s:task.source,id:task.seriesId,bytes:episode.bytes}];
    const preview=await recycle.previewMove(rows,files.map(({file,bytes})=>({file,bytes,task:task.id})));
    assert.ok(preview?.volume);
    return recycle.reserve(preview,user,fn=>fn(rows.map(row=>({owner:task,row,ep:episode})),lock,assets));
  }
  const entries=async()=>(await op('list')).items;
  async function finish(kind='restore',id){
    const [item]=await entries(),{token}=await op('preview',{kind,ids:[id??item.id]});
    return op('apply',{kind,token,permanent:kind==='purge'});
  }
  async function restart(){start();await recycle.reconcile();}
  return {db,task,original,move,finish,restart,entries,volume,show,dir,video,shared,files,saved:()=>persisted,
    has:(source=task.source,id=task.seriesId)=>recycle.hasEntries(source,id),setPending:value=>{pending=value;},
    unresolved:target=>recycle.unresolved(target??task)};
}

for(const onlyFiles of [false,true])test('回收本季'+(onlyFiles?'残留资料':'视频和资料')+'，重启后按同一条记录完整恢复',async t=>{
  const f=await fixture(t,{onlyFiles});
  assert.equal(f.has(),false);
  await f.move();
  await f.restart();
  assert.equal(f.has(),true);assert.equal(f.has('other'),false);
  assert.deepEqual(await fs.readdir(f.dir),[]);
  for(const row of f.files)await absent(row.file);
  assert.equal(await fs.readFile(f.shared,'utf8'),'系列共用');
  const [r]=await f.entries();
  assert.equal(r.bytes,f.files.reduce((n,row)=>n+row.bytes,onlyFiles?0:10));
  assert.equal(f.saved().seasonFilesRemoved,true);
  assert.deepEqual(f.saved().metadata,[f.original.metadata[0]]);
  assert(!f.saved().archiveRecord);
  await f.finish();
  assert.equal(f.has(),false);
  assert.deepEqual(f.saved(),f.original);
  for(const row of f.files)assert.equal(digest(await fs.readFile(row.file)),row.digest);
  if(!onlyFiles)assert.equal(await fs.readFile(f.video,'utf8'),'0123456789');
  assert.equal(f.db.prepare('SELECT count(*) n FROM offline_state').get().n,onlyFiles?1:0);
});

for(const manual of [false,true])test('永久释放只删除已核实的空季目录，用户文件'+(manual?'保留':'不存在'),async t=>{
  const f=await fixture(t);
  await f.move();
  if(manual)await fs.writeFile(path.join(f.dir,'notes.txt'),'不能删除');
  await f.finish('purge');
  assert.deepEqual(await f.entries(),[]);
  assert.equal(f.has(),false);
  if(manual)assert.deepEqual(await fs.readdir(f.dir),['notes.txt']);else await absent(f.dir);
  assert.equal(await fs.readFile(f.shared,'utf8'),'系列共用');
  assert.equal(f.db.prepare('SELECT count(*) n FROM offline_state').get().n,1);
  assert(!f.saved().archiveRecord);
});

test('恢复前已有同名分季海报，视频和附件均不恢复',async t=>{
  const f=await fixture(t);await f.move();
  const same=path.join(f.show,'season03-poster.jpg');
  await fs.writeFile(same,'用户新建');
  await assert.rejects(f.finish());
  assert.equal(await fs.readFile(same,'utf8'),'用户新建');
  await absent(f.video);
  assert.equal((await f.entries())[0].state,'stored');
});

test('附件预览后被替换，移动任何视频前即拒绝',async t=>{
  const f=await fixture(t);
  await fs.writeFile(f.files.at(-1).file,'用户新建');
  await assert.rejects(f.move());
  assert.equal(await fs.readFile(f.video,'utf8'),'0123456789');
  assert.deepEqual(await f.entries(),[]);
});

test('附件移动一半时中断，重启按已移动范围对账并可恢复',async t=>{
  const f=await fixture(t);
  const rename=fs.rename,fault=t.mock.method(fs,'rename',async(src,dst)=>{
    if(src===f.files.at(-1).file)throw new Error('simulated interruption');
    return rename(src,dst);
  });
  await assert.rejects(f.move(),/simulated/);fault.mock.restore();
  await f.restart();
  assert.equal((await f.entries())[0].state,'stored');
  assert.deepEqual(f.saved().archiveRecord,f.original.archiveRecord);
  await f.finish();
  assert.equal(f.has(),false);
  assert.deepEqual(f.saved(),f.original);
});

test('同一季旧回收记录还在用原目录，不能由新批次提前删除空目录',async t=>{
  const f=await fixture(t);
  await f.move();
  const [prior]=await f.entries();
  // 模拟同卷旧回收记录。完整凭据必须仍可解码，不能靠伪造的文件名占位。
  const prev=f.db.prepare('SELECT * FROM offline_recycle_records WHERE id=?').get(prior.id);
  const other='11111111-2222-3333-4444-555555555555';
  const values=[other,prev.volume,prev.created,prev.expires,prev.uid,prev.source,prev.seriesId,prev.state,prev.payload];
  f.db.prepare('INSERT INTO offline_recycle_records VALUES (?,?,?,?,?,?,?,?,?,?)').run(...values,digest(JSON.stringify(values)));
  await f.finish('purge',prior.id);
  assert.deepEqual(await fs.readdir(f.dir),[]);
});

test('回收后任务另有新档案，即使原文件名仍空也不覆盖新登记',async t=>{
  const f=await fixture(t);await f.move();
  f.task.archiveRecord={path:path.join(f.dir,'alternate.json'),bytes:1};
  await assert.rejects(f.finish());
  await absent(f.video);
  assert.equal(f.task.archiveRecord.bytes,1);
});

test('移入后真实任务索引重启不补写已移走资料，恢复同名文件同时恢复登记',async t=>{
  const {setup}=await import('./backup-fixture.mjs');
  const {createDownloads}=await import('../downloads.mjs');
  const {inspectSeasonFiles}=await import('../season-files.mjs');
  const {createBackups}=await import('../backup.mjs');
  const f=setup(t),first=f.tasks[0];
  for(const t of f.tasks)Object.assign(t.library,{seasonFolders:true,seriesName:'合成剧'});
  f.save();
  let downloads=createDownloads({dataDir:f.dataDir,log(){}});
  await downloads.ready;
  const backups=createBackups({...f.ctx,snapshot:downloads.backupWindow});
  const task=()=>downloads.shelfTasks().find(t=>t.id===first.id);
  const args={dataDir:f.dataDir,db:f.db,downloads,flag:()=>{},protectedSeason:()=>false,checking:()=>false};
  let recycle=createRecycle(args);
  const op=(k,b={})=>recycle.action(k,b,user);
  try{
    const {volumes}=await op('list'),volume=volumes.find(v=>v.current);
    await op('settings',{volume:volume.id,revision:volume.revision,enabled:true,days:3,limitGiB:1,automatic:false});
    const assets=await inspectSeasonFiles({root:f.dataDir,tasks:[task()],allTasks:downloads.shelfTasks()});
    const files=assets.files.map(({file,bytes})=>({file,bytes,task:first.id}));
    const row={task:first.id,ep:'01',s:first.source,id:first.seriesId,file:path.join(first.dir,'1.mp4'),bytes:first.episodes[0].bytes};
    const plan=await recycle.previewMove([row],files);
    await recycle.reserve(plan,user,move=>downloads.withOfflineLock(first.source,first.seriesId,lock=>
      move([{row,owner:lock.tasks[0],ep:lock.tasks[0].episodes[0]}],lock,assets)));
    assert.equal(task().seasonFilesRemoved,true);
    assert.equal(task().metadata.length,0);
    assert.equal(task().archiveRecord,undefined);
    assert.deepEqual(await fs.readdir(first.dir),[]);
    const point=await backups.run();
    assert.equal(point.missing,0);
    assert.equal(point.pending,false);
    recycle.stop();await downloads.shutdown();
    downloads=createDownloads({dataDir:f.dataDir,log(){}});
    await downloads.ready;
    recycle=createRecycle({...args,downloads});await recycle.reconcile();
    assert.equal(task().seasonFilesRemoved,true);
    assert.deepEqual(await fs.readdir(first.dir),[]);
    const {items:[item]}=await op('list');
    assert.equal(item.count,4);
    const {token}=await op('preview',{kind:'restore',ids:[item.id]});
    await op('apply',{token});
    assert.deepEqual(task().archiveRecord,first.archiveRecord);
    assert.deepEqual(task().metadata,first.metadata);
    assert.equal(task().seasonFilesRemoved,undefined);
    assert.equal(await fs.readFile(row.file,'utf8'),'video1');
    assert.equal(await fs.readFile(path.join(first.dir,'poster.jpg'),'utf8'),'poster1');
  }finally{recycle.stop();await backups.stop();await downloads.shutdown();}
});

test('整季删除接口进入回收区时，清除海报和巡检状态，恢复时只还原本季',async t=>{
  const {setup}=await import('./backup-fixture.mjs');
  const {createDownloads}=await import('../downloads.mjs');
  const {createOffline}=await import('../offline.mjs');
  const f=setup(t),first=f.tasks[0],second=f.tasks[1];
  for(const t of f.tasks)Object.assign(t.library,{seasonFolders:true,seriesName:'合成剧'});
  Object.assign(first,{posterVersion:77,mediaCheckAt:123,mediaStatus:{state:'complete',checkedAt:99}});
  f.save();
  const downloads=createDownloads({dataDir:f.dataDir,log(){}});
  await downloads.ready;
  const offline=createOffline({dataDir:f.dataDir,db:f.db,downloads,canManage:true,checkpoint:async()=>({pending:false})});
  const op=(k,b={})=>offline.recycle(k,b,user);
  const live=()=>downloads.shelfTasks().find(t=>t.id===first.id);
  try{
    await offline.cleanupsReady;
    const before=structuredClone(live());
    const {volumes}=await op('list'),volume=volumes.find(v=>v.current);
    await op('settings',{volume:volume.id,revision:volume.revision,enabled:true,days:3,limitGiB:1,automatic:false});
    const req={groups:[{source:'hongguo',seriesId:'101',ids:['01'],includeMerged:true}],removeSeasonFiles:true,watchedOnly:false};
    const plan=await offline.action(1,'preview',req);
    assert.ok(plan.recycle);
    assert.equal(plan.seasonFiles.count,3);
    assert.equal(plan.count,1);
    const result=await offline.action(1,'confirm',{token:plan.token});
    assert.equal(result.count,1);
    assert.equal(result.released,0);
    assert.deepEqual(await fs.readdir(first.dir),[]);
    assert.equal(live().seasonFilesRemoved,true);
    for(const k of ['posterVersion','mediaCheckAt','mediaStatus','archiveRecord'])assert.equal(live()[k],undefined);
    assert.equal(await fs.readFile(path.join(second.dir,'1.mp4'),'utf8'),'video2');
    const {items:[row]}=await op('list');assert.equal(row.count,4);
    const {token}=await op('preview',{kind:'restore',ids:[row.id]});
    await op('apply',{token});
    for(const k of ['posterVersion','mediaCheckAt','mediaStatus','archiveRecord','metadata','episodes'])
      assert.deepEqual(live()[k],before[k]);
  }finally{offline.stop();await downloads.shutdown();}
});


test('整季移入、还原及永久清空前的检查点待核，保持原文件和记录',async t=>{
  const f=await fixture(t);
  f.setPending(true);
  await assert.rejects(f.move(),{code:'PROTECTED'});
  assert.equal(await fs.readFile(f.video,'utf8'),'0123456789');
  assert.deepEqual(await f.entries(),[]);
  f.setPending(false);
  await f.move();
  f.setPending(true);
  await assert.rejects(f.finish(),{code:'PROTECTED'});
  await assert.rejects(f.finish('purge'),{code:'PROTECTED'});
  await absent(f.video);
  assert.equal((await f.entries())[0].state,'stored');
});

test('旧回收残留标记只有在永久清空且任务与分集身份一致时才放行',async t=>{
  const f=await fixture(t);
  assert.equal(f.unresolved(),false);
  await f.move();
  assert.equal(f.unresolved(),true);
  await f.finish('purge');
  const marker=f.task.episodes[0].recycled;
  assert.ok(marker);
  assert.equal(f.unresolved(),false);
  const stale=structuredClone(f.task);
  for(const patch of [{id:'other'},{source:'other'},{seriesId:'other'},{recycledMovie:marker}]){
    assert.equal(f.unresolved({...stale,...patch}),true);
  }
  stale.episodes[0].epId='other';
  assert.equal(f.unresolved(stale),true);
  stale.episodes[0].recycled='not-found';
  assert.equal(f.unresolved(stale),true);
  f.db.prepare("UPDATE offline_recycle_records SET digest='bad' WHERE id=?").run(marker);
  assert.equal(f.unresolved(),true);
});
