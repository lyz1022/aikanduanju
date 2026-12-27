// 用同一套隔离根检查 V1 prepared 接管。只由造样本代码创建旧硬链接，业务逻辑不能访问旧工作区内容。
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { createArchiveMigration } from '../archive-migration.mjs';
import { createDownloads } from '../downloads.mjs';
import { planLegacyRosterMigration } from '../season-archive.mjs';
import { migrationV2Fixture } from './migration-v2-ui-smoke.mjs';

const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const write=(p,bytes)=>fs.writeFile(p,bytes,{flag:'wx',mode:0o600});
const readIndex=async f=>JSON.parse(await fs.readFile(f.stateFile)).tasks;
const exact=p=>fs.lstat(p,{bigint:true});

export async function preparedV1Fixture(root){
  const f=await migrationV2Fixture(root),c=f.cases[0];
  const {id,source,file,task}=c;
  const old=createDownloads({...f.options,migrationMode:'v1'});
  await old.ready;
  const tasks=await readIndex(f),owner=tasks.find(t=>t.id===task.id);
  const detail=()=>{
    const item=c.detail();
    item.finished=false;
    item.subscriptionComplete=false;
    item.legacyMigrationProof.completionEvidence='unknown';
    return item;
  };
  const prior=f.options.catalog.legacyMigrationDetail;
  f.options.catalog.legacyMigrationDetail=async(s,key)=>s===source&&key===id?detail():prior(s,key);
  const plan=await planLegacyRosterMigration({root,owners:[owner],detail:detail(),settings:{poster:false,nfo:false}});
  assert(plan && !plan.rejected,plan?.stage);
  const txn=randomUUID(),key=sha(JSON.stringify([source,id]));
  const central=path.join(f.stateDir,'archive-migrations'),marker=path.join(central,key+'.pending.json');
  const work=path.join(task.dir,'.aikan-archive-migrate-'+txn),alias=path.join(work,'old.json'),stage=path.join(work,'stage.json');
  await fs.mkdir(central,{recursive:true});
  await fs.mkdir(work);
  await fs.link(file,alias);
  // 仅等待造样本时两项属性一致，超时直接停止，不重发写操作。
  const deadline=Date.now()+12_000;
  for(;;){
    const a=await exact(file),b=await exact(alias);
    assert(a.isFile() && b.isFile() && a.dev===b.dev && a.ino===b.ino);
    if(a.nlink===2n && b.nlink===2n)break;
    assert(Date.now()<deadline,'旧样本的两个路径未同时显示双链');
    await wait(120);
  }
  await write(stage,plan.newBytes);
  const s=await fs.lstat(stage),folder=await fs.lstat(task.dir),w=await fs.lstat(work);
  const newDigest=sha(plan.newBytes);
  const newRecord={path:file,bytes:s.size,modified:s.mtimeMs,digest:newDigest,dev:s.dev,ino:s.ino,
    complete:plan.complete,lastVerifiedAt:plan.roster.at,updatedAt:plan.updatedAt,migrationTxn:txn};
  // 模拟旧清单记录值与当前目录不一致。保持实际目录、原件和工作区原位不变。
  const journal={version:1,key,txn,phase:'prepared',source,id,ownerId:owner.id,dir:owner.dir,season:owner.library.season,
    file,signature:plan.signature,oldRecord:plan.oldRecord,folderIdentity:{dev:folder.dev,ino:folder.ino},
    oldBytes:plan.oldBytes.toString('base64'),newBytes:plan.newBytes.toString('base64'),newDigest,
    roster:plan.roster,complete:plan.complete,updatedAt:plan.updatedAt,
    workIdentity:{dev:w.dev,ino:w.ino===1?2:1},newRecord};
  const bytes=Buffer.from(JSON.stringify(journal));
  await write(marker,bytes);
  const v1=createArchiveMigration(f);
  await v1.loadPending();
  assert.equal(v1.pendingCount,1);
  const proof={marker:sha(bytes),owner:sha(JSON.stringify(owner))};
  return {...f,c,tasks,owner,work,alias,stage,marker,bytes,proof,journal};
}

async function forbidWorkspace(work,operation){
  const originals=new Map(),attempts=[];
  for(const name of ['open','opendir','readdir','readFile','access','lstat','stat','writeFile','copyFile','rename','unlink','link','rm','rmdir']){
    originals.set(name,fs[name]);
    fs[name]=async function(...args){
      const targets=args.slice(0,['copyFile','rename','link'].includes(name)?2:1);
      if(targets.some(p=>typeof p==='string' && (p.startsWith(work+path.sep) ||
          p===work && !['lstat','stat','access'].includes(name)))){
        attempts.push(name);
        throw Error('禁止访问原工作区');
      }
      return originals.get(name)(...args);
    };
  }
  try{return await operation();}
  finally{
    for(const [name,fn] of originals)fs[name]=fn;
    assert.deepEqual(attempts,[]);
  }
}

export async function takeover(root){
  const f=await preparedV1Fixture(root);
  const {id,source,file,task,original}=f.c;
  const before=async()=>{
    const signatures=[];
    for(const p of [file,f.alias,f.stage,f.marker]){
      const st=await exact(p);
      assert(st.isFile());
      signatures.push([st.dev,st.ino,st.mtimeNs,st.nlink,sha(await fs.readFile(p))]);
    }
    return signatures;
  };
  const witness=await before();
  await forbidWorkspace(f.work,async()=>{
    const d=await f.start();
    assert.equal(d.migrationStatus().pending,1);
    assert.equal(d.migrationStatus().frozen,false);
    const p=await d.previewArchiveV2(source,id,f.proof);
    assert.equal(p.status,'ready',p.stage||p.reason);
    assert.deepEqual([p.rows,p.total,p.complete],[309,309,false]);
    const result=await d.applyArchiveV2(source,id,p.revision);
    assert.equal(result.status,'migrated',result.stage||result.reason);
    assert.equal(d.migrationStatus().pending,0);
    const restarted=await f.start();
    assert.equal(restarted.migrationStatus().pending,0);
    assert.equal(restarted.migrationStatus().frozen,false);
    assert.equal((await restarted.previewArchiveV2(source,id)).reason,'already-migrated');
  });
  assert.deepEqual(await before(),witness);
  assert.deepEqual((await fs.readdir(f.work)).sort(),['old.json','stage.json']);
  assert((await fs.readFile(f.marker)).equals(f.bytes));
  assert((await fs.readFile(file)).equals(original));
  const tasks=await readIndex(f);
  assert.deepEqual(tasks.filter(t=>t.id!==task.id),f.tasks.filter(t=>t.id!==task.id));
  const t=tasks.find(t=>t.id===task.id);
  assert.deepEqual(t.episodes,task.episodes);
  assert.deepEqual(t.archiveList.rows,f.c.rows);
  assert.equal(t.archiveList.completionEvidence,'unknown');
  assert.equal(t.archiveList.complete,false);
  const txn=t.archiveRecord.migrationTxn;
  assert.match(txn,/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/);
  const live=t.archiveRecord.path;
  assert.equal(live,path.join(task.dir,'aikanduanju-season-01.v2-'+txn+'.json'));
  assert.equal(await fs.readFile(live+'.committed','utf8'),JSON.stringify({version:2,source,id,season:1,txn}));
  const fresh=await fs.readFile(live);
  assert.equal(sha(fresh),t.archiveRecord.digest);
  assert.deepEqual(JSON.parse(fresh).episodes,JSON.parse(original).episodes);
  const backup=path.join(f.stateDir,'archive-v2',txn+'.original.json');
  assert((await fs.readFile(backup)).equals(original));
  assert.equal((await exact(backup)).nlink,1n);
  for(const c of f.cases)for(const e of c.task.episodes){
    const p=path.join(c.task.dir,e.file),st=await fs.lstat(p);
    assert(st.isFile() && st.mtimeMs===e.modified && st.size===e.bytes && st.nlink===1);
    assert.equal(await fs.readFile(p,'utf8'),'synthetic '+c.id+' #'+e.number);
  }
  assert.equal(f.remote(),0);
  console.log('TAKEOVER',JSON.stringify({rows:309,retained:409,workReads:0,pending:0,restarted:true}));
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href){
  if(process.env.AIKAN_TEST_ROOT!==undefined || process.env.AIKAN_ISOLATED!==undefined)await takeover(process.env.AIKAN_TEST_ROOT);
  else{
    const root=await fs.mkdtemp(path.join(await fs.realpath(tmpdir()),'aikan-v216-'));
    try{await takeover(root);}finally{await fs.rm(root,{recursive:true,force:true});}
  }
}
