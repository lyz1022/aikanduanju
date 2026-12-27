// node server/tests/migration-v2-ui-smoke.mjs。只操作自建本机临时根，或明确隔离且为空的双卷测试根。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createDownloads } from '../downloads.mjs';
import { writeSeasonArchive } from '../season-archive.mjs';

const digest = data => createHash('sha256').update(data).digest('hex');
const exclusive = (p,data) => fs.writeFile(p,data,{flag:'wx',mode:0o600});
const source = 'hongguo';
const sentinel = '.aikan-v216-isolated';

async function isolatedRoot(root) {
  if (process.env.AIKAN_TEST_ROOT !== undefined || process.env.AIKAN_ISOLATED !== undefined) {
    assert.equal(process.env.AIKAN_ISOLATED,'1');
    assert.equal(process.env.AIKAN_TEST_ROOT,'/probe-nvme/data');
    assert.equal(root,process.env.AIKAN_TEST_ROOT);
    assert.equal(process.platform,'linux');
    assert.equal(process.getuid(),1000);
    assert.equal(process.getgid(),1000);
    assert.equal(await fs.realpath(root),root);
    assert.deepEqual((await fs.readdir(root)).sort(),[sentinel,'shorts']);
    const st=await fs.lstat(path.join(root,sentinel));
    assert(st.isFile() && st.nlink===1 && st.size===0);
    const media=path.join(root,'shorts');
    assert.equal(await fs.realpath(media),media);
    assert.deepEqual(await fs.readdir(media),[]);
  } else {
    assert.equal(path.dirname(root),await fs.realpath(tmpdir()));
    assert.match(path.basename(root),/^aikan-v216-[A-Za-z0-9]{6}$/);
    assert.equal(await fs.realpath(root),root);
    assert.deepEqual(await fs.readdir(root),[]);
    await fs.mkdir(path.join(root,'shorts'));
  }
}

function sample(id,n) { return 'synthetic '+id+' #'+n; }

async function makeSeason(root,seriesDir,season,total,hole) {
  const id='770000000000000000'+season;
  const dir=path.join(seriesDir,'Season 0'+season);
  await fs.mkdir(dir);
  const task={id:'dl-v216-00000'+season,seriesId:id,source,dir,status:'done',createdAt:1,updatedAt:1,
    title:'合成短剧 第'+season+'季',totalEpisodes:total,finished:true,merged:{status:'none',file:'',bytes:0},
    library:{groupId:'migration-v216',seriesName:'合成短剧',season,seriesDir,seasonFolders:true},
    libraryData:{desc:'本机隔离样本'},mediaStatus:{state:'complete',attempts:0,missing:[],checkedAt:Date.now()},episodes:[]};
  for(let n=1;n<=total;n++){
    if(n===hole)continue;
    const file='S0'+season+'E'+n+'.mp4',p=path.join(dir,file);
    await exclusive(p,sample(id,n));
    const st=await fs.stat(p);
    task.episodes.push({epId:'7710000000'+season+String(n).padStart(5,'0'),number:n,index:task.episodes.length,
      name:'第 '+n+' 集',file,bytes:st.size,modified:st.mtimeMs,status:'done'});
  }
  // 使用已有的合成占位文件触发规范 JSON 写入，造样本不需要先创建硬链接。
  const file=path.join(dir,'aikanduanju-season-0'+season+'.json'),seed='{}\n';
  await exclusive(file,seed);
  const st=await fs.lstat(file);
  task.archiveRecord={path:file,bytes:st.size,modified:st.mtimeMs,dev:st.dev,ino:st.ino,digest:digest(seed)};
  await writeSeasonArchive({root,owners:[task],refs:{}});
  const original=await fs.readFile(file),originalStat=await fs.lstat(file,{bigint:true});
  assert.equal(task.archiveRecord.digest,digest(original));
  assert.equal(task.archiveRecord.lastVerifiedAt,0);
  assert.equal(task.archiveRecord.complete,false);
  assert(!Object.hasOwn(task,'archiveList'));
  const rows=task.episodes.map(e=>({id:e.epId,number:e.number,name:e.name}));
  const detail=()=>({source,id,totalEpisodes:total,numberStart:1,episodes:structuredClone(rows),
    finished:!hole,subscriptionComplete:!hole,gapRanges:hole?[[hole,hole]]:[],gapLabel:hole?'第 '+hole+' 集目录暂未提供':'',
    seasons:[{id,season,episodes:total,playable:true}],seasonLookupOk:true,
    legacyMigrationProof:{kind:'hongguo-official-metadata-v1',sourceId:id,season,directoryTotal:total,seasonTotal:total,
      checkedAt:Date.now(),completionEvidence:hole?'unknown':'confirmed-ended'}});
  return {source,id,task,file,original,originalStat,detail,rows,hole,total};
}

export async function migrationV2Fixture(root) {
  await isolatedRoot(root);
  const seriesDir=path.join(root,'shorts','合成短剧'),stateDir=path.join(root,'downloads'),stateFile=path.join(stateDir,'tasks.json');
  await fs.mkdir(seriesDir);
  await fs.mkdir(stateDir);
  const cases=[await makeSeason(root,seriesDir,1,309),await makeSeason(root,seriesDir,2,101,12)];
  await exclusive(path.join(stateDir,'settings.json'),JSON.stringify({subdir:'shorts',library:{poster:false,nfo:false}}));
  await exclusive(stateFile,JSON.stringify({version:1,tasks:cases.map(c=>c.task),queue:[]}));
  let remote=0;
  const no=()=>{remote++;throw Error('禁止媒体访问')};
  const options={dataDir:root,migrationMode:'v2',deferQueueStart:true,provider:{stream:no},log(){},
    catalog:{cover:no,detail:no,play:no,legacyMigrationDetail:async(s,id)=>{
      assert.equal(s,source);
      return cases.find(c=>c.id===id).detail();
    }}};
  const start=async()=>{const d=createDownloads(options);await d.ready;return d;};
  return {root,stateDir,stateFile,cases,options,start,remote:()=>remote};
}

async function verify(f,c) {
  const {task,file,original,rows,hole,total,id}=c;
  const index=JSON.parse(await fs.readFile(f.stateFile));
  assert.deepEqual(index.queue,[]);
  const t=index.tasks.find(t=>t.id===task.id);
  const season=task.library.season,txn=t.archiveRecord.migrationTxn;
  assert.match(txn,/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/);
  const live=t.archiveRecord.path,marker=live+'.committed';
  assert.equal(live,path.join(task.dir,'aikanduanju-season-'+String(season).padStart(2,'0')+'.v2-'+txn+'.json'));
  const old=await fs.lstat(file,{bigint:true}),next=await fs.lstat(live,{bigint:true}),stamp=await fs.lstat(marker,{bigint:true});
  for(const st of [old,next,stamp])assert(st.isFile() && st.nlink===1n);
  assert(old.dev===c.originalStat.dev && old.ino===c.originalStat.ino && old.mtimeNs===c.originalStat.mtimeNs);
  assert((await fs.readFile(file)).equals(original),'旧档原件必须原位保留');
  assert.equal(await fs.readFile(marker,'utf8'),JSON.stringify({version:2,source,id,season,txn}));
  const fresh=await fs.readFile(live),doc=JSON.parse(fresh),before=JSON.parse(original);
  assert.notEqual(digest(fresh),digest(original));
  assert.equal(t.archiveRecord.digest,digest(fresh));
  assert.equal(t.archiveRecord.bytes,fresh.length);
  assert.equal(t.archiveRecord.complete,!hole);
  const store=path.join(f.stateDir,'archive-v2'),key=digest(JSON.stringify([source,id]));
  const backup=path.join(store,txn+'.original.json'),receipt=path.join(store,key+'.'+txn+'.committed.json');
  const copy=await fs.lstat(backup,{bigint:true});
  assert(copy.isFile() && copy.nlink===1n);
  for(const v of [old,next,stamp])
    assert(v.dev!==copy.dev || v.ino!==copy.ino,'NVMe 备份必须是独立副本');
  assert((await fs.readFile(backup)).equals(original),'备份与迁移前档案字节不一致');
  assert((await fs.lstat(receipt)).isFile());
  const bytes=await fs.readFile(receipt),entry=JSON.parse(bytes);
  assert(entry && typeof entry==='object' && !Array.isArray(entry) && Object.keys(entry).length);
  if(c.receiptDigest)assert.equal(digest(bytes),c.receiptDigest);
  else c.receiptDigest=digest(bytes);
  assert.equal(t.archiveList.complete,!hole);
  assert.equal(t.archiveList.total,total);
  assert.equal(t.archiveList.completionEvidence,c.detail().legacyMigrationProof.completionEvidence);
  assert.deepEqual(t.archiveList.rows,rows);
  assert.deepEqual(t.episodes,task.episodes);
  assert.equal(doc.complete,!hole);
  assert.equal(doc.gapLabel,c.detail().gapLabel);
  assert.equal(doc.lastVerifiedAt,t.archiveList.at);
  assert(doc.lastVerifiedAt>0);
  for(const key of Object.keys(before))if(!['complete','gapLabel','lastVerifiedAt','updatedAt'].includes(key))
    assert.deepEqual(doc[key],before[key],key);
  const expected=task.episodes.map(e=>e.file).concat([file,live,marker].map(p=>path.basename(p)));
  assert.deepEqual((await fs.readdir(task.dir)).sort(),expected.sort());
  for(const e of task.episodes){
    const p=path.join(task.dir,e.file),st=await fs.lstat(p);
    assert(st.isFile() && st.nlink===1 && st.mtimeMs===e.modified);
    assert.equal(await fs.readFile(p,'utf8'),sample(id,e.number));
  }
  return fresh;
}

export async function smoke(root) {
  const f=await migrationV2Fixture(root),d=await f.start();
  for(const c of f.cases){
    const plan=await d.previewArchiveV2(source,c.id);
    assert.equal(plan.status,'ready',plan.stage||plan.reason);
    assert.match(plan.revision,/^[a-f0-9]{64}$/);
    assert.deepEqual(await fs.readFile(c.file),c.original);
    const result=await d.applyArchiveV2(source,c.id,plan.revision);
    assert.equal(result.status,'migrated',result.stage||result.reason);
    for(const r of [plan,result])assert.deepEqual([r.rows,r.total,r.complete],[c.rows.length,c.total,!c.hole]);
    c.after=await verify(f,c);
    console.log('SMOKE',JSON.stringify({rows:c.rows.length,total:c.total,gap:c.hole||0,migrated:true}));
  }
  const restarted=await f.start();
  const snapshot=await fs.readFile(f.stateFile);
  for(const c of f.cases){
    const repeat=await restarted.previewArchiveV2(source,c.id);
    assert.equal(repeat.status,'skipped');
    assert.equal(repeat.reason,'already-migrated');
    assert.deepEqual(await verify(f,c),c.after);
  }
  assert.deepEqual(await fs.readdir(path.join(root,'shorts')),['合成短剧']);
  assert.deepEqual((await fs.readdir(path.join(root,'shorts','合成短剧'))).sort(),['Season 01','Season 02']);
  assert.deepEqual(await fs.readFile(f.stateFile),snapshot);
  assert.equal(f.remote(),0);
  const status=restarted.migrationStatus();
  assert.equal(status.pending,0);assert.equal(status.frozen,false);
  console.log('SMOKE',JSON.stringify({restart:true,preserved:409,remote:0}));
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href){
  if(process.env.AIKAN_TEST_ROOT!==undefined || process.env.AIKAN_ISOLATED!==undefined)await smoke(process.env.AIKAN_TEST_ROOT);
  else{
    const root=await fs.mkdtemp(path.join(await fs.realpath(tmpdir()),'aikan-v216-'));
    try{await smoke(root);}finally{await fs.rm(root,{recursive:true,force:true});}
  }
}
