// 只增式分季档案迁移。受管旧 JSON、旧事务和任何工作目录一律不移动、不解链。
// 唯一的版本切换点是 tasks.json 的既有原子保存。提交后补写可独立核验的只读回执。
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { checkPath } from './library.mjs';
import { fail } from './errors.mjs';
import { legacyTaskFingerprint, versionedArchiveName, versionedArchiveMarker } from './season-archive.mjs';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const encode = value => Buffer.from(JSON.stringify(value));
const equal = (a,b) => JSON.stringify(a)===JSON.stringify(b);
const key = (source,id) => digest(encode([source,id]));
const fingerprint = t => digest(encode(Object.fromEntries(Object.entries(t).filter(([k])=>!k.startsWith('_')))));
const isHash = s => typeof s==='string' && /^[a-f0-9]{64}$/.test(s);
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const need = ok => { if(!ok) throw fail('PROTECTED','档案迁移证据不一致，已保留原文件和记录'); };
const identity = s => [s.dev,s.ino,s.size,s.mtimeNs,s.nlink].map(String);
const maxFile = 16*1024*1024;
const maxProof = 64*1024*1024;
async function present(file){
  try { await fs.lstat(file); return true; } catch(e){if(e.code==='ENOENT')return false;throw e;}
}

// 先双向检查中央文件名。不能因缺失意图而让已提交的旧索引逃过复核。
export function checkReceiptPairs(entries) {
  for(const name of entries) {
    if(!/\.(?:committed|aborted)\.json$/.test(name))continue;
    const base=name.replace(/\.(?:committed|aborted)\.json$/,"");
    need(entries.has(base+".intent.json") &&
      !(entries.has(base+".committed.json") && entries.has(base+".aborted.json")));
  }
}

export function createArchiveV2({root,stateDir,exactSnapshot,syncDir,verifyFiles,readIndex,findOwner,diagnosticEpisodes,
    legacy,log,freeze}){
  const dir=path.join(stateDir,'archive-v2');
  const active=new Map(), settled=new Map(), completed=[];
  const pending=(source,id)=>active.has(key(source,id));
  const paths=j=>{
    const prefix=path.join(dir,j.key+'.'+j.txn);
    const file=path.join(j.dir,versionedArchiveName(j.season,j.txn));
    return {file,mark:file+'.committed',backup:path.join(dir,j.txn+'.original.json'),
      intent:prefix+'.intent.json',committed:prefix+'.committed.json',aborted:prefix+'.aborted.json'};
  };
  const marker=j=>versionedArchiveMarker(j.id,j.season,j.txn);
  function receipt(j,state){
    return encode({version:2,state,key:j.key,txn:j.txn,intent:digest(encode(j)),original:j.oldRecord.digest,
      published:j.newRecord.digest,retired:state==='committed'?j.legacy:null});
  }
  async function read(p,max=maxProof,record){
    const snap=await exactSnapshot(p,max,record);
    need(snap.precise.nlink===1n);
    return snap;
  }
  async function append(p,bytes,allowSame=false){
    const parent=path.dirname(p);
    await checkPath(root,parent);
    // 只有已提交的确切事务可以在中断恢复时复用自己的完整回执。
    if(!allowSame||!await present(p)){
      const h=await fs.open(p,'wx',0o600);
      try{await h.writeFile(bytes);await h.sync();}finally{await h.close();}
    }
    await syncDir(root,parent);
    const result=await read(p);
    need(result.bytes.equals(bytes));
    return result;
  }
  async function confirm(p,bytes){
    need((await read(p)).bytes.equals(bytes));
  }
  function validate(j,name){
    need(j?.file===j?.oldRecord?.path&&j?.version===2&&j.source==='hongguo'&&typeof j.id==='string'&&/^[1-9]\d{9,29}$/.test(j.id)&&
      key(j.source,j.id)===j.key&&uuid.test(j.txn)&&name===j.key+'.'+j.txn+'.intent.json'&&
      Number.isSafeInteger(j.season)&&j.season>=1&&j.season<=999&&path.isAbsolute(j.dir)&&
      path.normalize(j.dir)===j.dir&&j.dir.startsWith(root+path.sep)&&
      isHash(j.signature)&&isHash(j.ownerHash)&&isHash(j.media)&&
      j.oldRecord?.path===path.join(j.dir,'aikanduanju-season-'+String(j.season).padStart(2,'0')+'.json')&&
      j.newRecord?.path===paths(j).file&&j.newRecord.migrationTxn===j.txn&&
      isHash(j.oldRecord.digest)&&isHash(j.newRecord.digest)&&j.oldRecord.complete===false&&
      j.oldRecord.lastVerifiedAt===0&&j.newRecord.lastVerifiedAt===j.roster?.at&&
      j.newRecord.complete===j.roster?.complete&&Array.isArray(j.roster.rows)&&j.roster.rows.length&&
      (j.legacy===null||isHash(j.legacy)));
  }
  // 仅从同一事务的不可变原文与完整回执恢复状态。不在启动时执行任何迁移或回卷。
  async function load(){
    if(!await present(dir))return;
    await checkPath(root,dir);
    const entries=new Set(await fs.readdir(dir));
    checkReceiptPairs(entries);
    for(const name of entries){
      if(!name.endsWith('.intent.json'))continue;
      const snap=await read(path.join(dir,name)),j=JSON.parse(snap.bytes);
      validate(j,name);need(encode(j).equals(snap.bytes));
      const p=paths(j);
      const done=entries.has(path.basename(p.committed)),aborted=entries.has(path.basename(p.aborted));
      need(!done||!aborted);
      if(done||aborted){
        const state=done?'committed':'aborted';
        await confirm(p[state],receipt(j,state));
        if(done)completed.push({ownerId:j.ownerId,source:j.source,id:j.id,dir:j.dir,record:j.oldRecord});
        if(done&&j.legacy)settled.set(j.key,j.legacy);
      }else{
        need(!active.has(j.key));active.set(j.key,j);
      }
    }
    // V1 待办原文永久封存。只有与 V2 已提交回执中摘要一致的那一笔才视为退役。
    for(const [k,sha] of settled){
      const v=legacy.get(k);
      if(v){need(v.phase==='prepared'&&digest(encode(v))===sha);legacy.delete(k);}
    }
  }
  // 只恢复旧任务索引时，不能让已封存的旧档再次变成可写的活动档案。
  // 补集、另行整理或删除后不要求当前登记一直等于首次提交时的快照。
  function checkCommitted(rows){
    if(!completed.length)return;
    const byId=new Map(rows.map(t=>[t?.id,t]));
    for(const j of completed){
      const t=byId.get(j.ownerId);
      need(!(t&&t.source===j.source&&t.seriesId===j.id&&t.dir===j.dir&&
        !Object.hasOwn(t,'archiveList')&&equal(t.archiveRecord,j.record)));
    }
  }
  function state(j,rows){
    const owner=findOwner(j,rows);
    if(j.newRecord&&equal(owner.archiveRecord,j.newRecord)&&equal(owner.archiveList,j.roster))return 'new';
    need(fingerprint(owner)===j.ownerHash&&!Object.hasOwn(owner,'archiveList')&&equal(owner.archiveRecord,j.oldRecord));
    return 'old';
  }
  async function evidence(t){
    const records=[];
    await verifyFiles(t);
    const check=await diagnosticEpisodes(t,row=>records.push(row));
    need(check.ok&&records.length===t.episodes.length);
    return digest(encode(records));
  }
  async function original(t,record,allowAlias){
    await checkPath(root,t.dir);
    need(record.path===path.join(t.dir,'aikanduanju-season-'+String(t.library.season).padStart(2,'0')+'.json'));
    const a=await exactSnapshot(record.path,maxFile,record);
    need(a.precise.nlink===1n||(allowAlias&&a.precise.nlink===2n));
    return a;
  }
  async function validateResources(j,t,guard){
    need(guard()&&legacyTaskFingerprint(t)===j.signature);
    const p=paths(j);
    await confirm(p.intent,encode(j));
    const old=await original(t,j.oldRecord,!!j.legacy), backup=await read(p.backup,maxFile);
    const published=await read(p.file,maxFile,j.newRecord);
    need(equal(identity(old.precise),j.oldIdentity)&&equal(identity(backup.precise),j.backupIdentity)&&
      equal(identity(published.precise),j.newIdentity)&&old.bytes.equals(backup.bytes));
    if(j.legacy)await verifyLegacy(t,j.legacy,j.oldRecord);
    need(guard());
  }
  async function verifyLegacy(t,sha,record){
    const k=key(t.source,t.seriesId),v=legacy.get(k);
    need(isHash(sha)&&v?.phase==='prepared'&&v.ownerId===t.id&&v.dir===t.dir&&v.season===t.library.season&&
      v.signature===legacyTaskFingerprint(t)&&equal(v.oldRecord,record)&&digest(encode(v))===sha&&
      digest(Buffer.from(v.oldBytes,'base64'))===record.digest);
    const central=path.join(stateDir,'archive-migrations');
    await confirm(path.join(central,k+'.pending.json'),encode(v));
    for(const outcome of ['rolled-back','committed'])
      need(!await present(path.join(central,k+'.'+v.txn+'.'+outcome+'.backup.json')));
    // 不访问 V1 的旧工作目录。只验证季目录、在用旧档和中央记录。
    const folder=await fs.lstat(t.dir);
    need(folder.isDirectory()&&folder.dev===v.folderIdentity.dev&&folder.ino===v.folderIdentity.ino);
    return Buffer.from(v.oldBytes,'base64');
  }
  async function authorize(t,proof){
    const k=key(t.source,t.seriesId);
    need(!active.has(k)&&!t.archiveList);
    if(!legacy.has(k)){need(!proof);return null;}
    need(isHash(proof?.owner)&&proof.owner===fingerprint(t));
    const bytes=await verifyLegacy(t,proof.marker,t.archiveRecord);
    const row=findOwner(legacy.get(k),await readIndex());
    need(fingerprint(row)===proof.owner&&(await original(t,t.archiveRecord,true)).bytes.equals(bytes));
    return bytes;
  }
  async function seal(j,t,guard){
    need(state(j,await readIndex())==='new');
    need(await evidence(t)===j.media);
    await validateResources(j,t,guard);
    const p=paths(j);
    need(!await present(p.aborted));
    await append(p.mark,marker(j),true);
    need(guard()&&state(j,await readIndex())==='new');
    await append(p.committed,receipt(j,'committed'),true);
    if(j.legacy){settled.set(j.key,j.legacy);legacy.delete(j.key);}
    active.delete(j.key);
  }
  async function apply(plan,proof,previewMedia,save,guard){
    const t=plan.owner,k=key(t.source,t.seriesId),txn=randomUUID();
    const fresh=()=>guard()&&Date.now()>=plan.checkedAt&&Date.now()-plan.checkedAt<=30000;
    let stage='preflight';
    try{
      need(fresh()&&!active.has(k));
      await authorize(t,proof);
      const orig=await original(t,plan.oldRecord,!!proof);
      need(orig.bytes.equals(plan.oldBytes)&&legacyTaskFingerprint(t)===plan.signature);
      const j={version:2,key:k,txn,source:t.source,id:t.seriesId,ownerId:t.id,dir:t.dir,season:t.library.season,
        legacy:proof?.marker||null,signature:plan.signature,ownerHash:fingerprint(t),media:await evidence(t),
        file:plan.file,oldRecord:plan.oldRecord,oldIdentity:identity(orig.precise),roster:plan.roster};
      // 预览后发生的媒体变化必须在创建任何新文件之前被发现。
      need(previewMedia===j.media);
      const p=paths(j);
      need(state(j,await readIndex())==='old'&&fresh());
      if(!await present(dir)){await fs.mkdir(dir,{mode:0o700});await syncDir(root,stateDir);}
      await checkPath(root,dir);
      for(const file of Object.values(p))need(!await present(file));
      stage='backup';
      const copy=await append(p.backup,orig.bytes);
      j.backupIdentity=identity(copy.precise);
      stage='candidate';
      const saved=await append(p.file,plan.newBytes);
      j.newIdentity=identity(saved.precise);
      need(new Set([orig,copy,saved].map(x=>x.precise.dev+':'+x.precise.ino)).size===3);
      j.newRecord={path:p.file,bytes:saved.stat.size,modified:saved.stat.mtimeMs,digest:digest(saved.bytes),
        dev:saved.stat.dev,ino:saved.stat.ino,complete:plan.complete,lastVerifiedAt:plan.checkedAt,
        updatedAt:plan.updatedAt,migrationTxn:txn};
      validate(j,path.basename(p.intent));
      stage='intent';
      need(fresh()&&fingerprint(t)===j.ownerHash);
      await append(p.intent,encode(j));active.set(k,j);
      const old=t.archiveRecord;
      const rollback=()=>{if(t.archiveRecord===j.newRecord){t.archiveRecord=old;delete t.archiveList;}};
      const verify=async registered=>{
        const valid=()=>guard(registered)&&Date.now()>=plan.checkedAt&&Date.now()-plan.checkedAt<=30000&&
          (registered?t.archiveRecord===j.newRecord&&t.archiveList===j.roster:fingerprint(t)===j.ownerHash);
        await validateResources(j,t,valid);
        need(state(j,await readIndex())==='old'&&await evidence(t)===j.media&&valid());
      };
      stage='index';
      const critical={v2:true,prepare:()=>verify(false),apply:()=>{need(fresh());t.archiveRecord=j.newRecord;t.archiveList=j.roster;},
        beforeRename:()=>verify(true),
        assertRename:()=>need(guard(true)&&Date.now()-plan.checkedAt>=0&&Date.now()-plan.checkedAt<=30000),
        verifyFailure:async()=>state(j,await readIndex())};
      // 让下载器在原来的写盘槽内原子提交，不单独覆盖其他任务快照。
      await save(rollback,critical);
      stage='receipt';
      await seal(j,t,()=>guard(true));
      return {status:'migrated',rows:j.roster.rows.length,total:j.roster.total,complete:j.roster.complete,completionEvidence:j.roster.completionEvidence};
    }catch(e){
      if(stage==='intent'&&await present(paths({key:k,txn,dir:t.dir,season:t.library.season}).intent))freeze();
      log(JSON.stringify({event:'archive_v2_stopped',stage,code:e?.code==='PROTECTED'?'PROTECTED':'ERROR'}));
      throw e;
    }
  }
  // 中断后不重放来源或提升未提交的候选。持久索引为旧态时只封存候选，仍可重新预览。
  async function resolve(t,guard,revision){
    const j=active.get(key(t.source,t.seriesId));need(j&&guard());
    const p=paths(j),current=state(j,await readIndex());
    await validateResources(j,t,guard);
    need(await evidence(t)===j.media&&guard()&&state(j,[t])===current);
    const expected=digest(encode([j,current]));
    if(revision===undefined)return {status:'review',action:current==='old'?'abort':'finish',revision:expected};
    need(expected===revision&&guard());
    if(current==='new')await seal(j,t,guard);
    else{
      need(!await present(p.mark)&&!await present(p.committed));
      await append(p.aborted,receipt(j,'aborted'),true);active.delete(j.key);
    }
    return {status:current==='new'?'committed':'aborted'};
  }
  return {load,checkCommitted,active,pending,evidence,retired:k=>settled.has(k)&&!legacy.has(k),state,authorize,apply,resolve};
}
