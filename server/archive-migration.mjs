// 一次性旧分季档案来源目录迁移的双卷恢复事务。
// 原档案/原索引均留在可核验的恢复清单，迁移绝不写视频或媒体资料。
import { createArchiveV2 } from "./archive-v2.mjs";
import fs from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { createHash, randomUUID, randomBytes } from "node:crypto";
import { checkPath, matchesFile } from "./library.mjs";
import { openRegular } from "./offline-inspect.mjs";
import { legacyTaskFingerprint } from "./season-archive.mjs";
import { fail } from "./errors.mjs";

const hash = value => createHash("sha256").update(value).digest("hex");
const keyOf = (s,id) => hash(JSON.stringify([s,id]));
const json = value => JSON.stringify(value);
const equal = (a,b) => json(a)===json(b);
const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const maxArchive=16*1024*1024, maxJournal=64*1024*1024;
const protect = () => fail("PROTECTED","档案迁移恢复待核，已保护原文件及记录");
const need = condition => {if(!condition)throw protect();};
const same = (a,b) => a&&b&&a.dev===b.dev&&a.ino===b.ino&&a.size===b.size&&a.mtimeMs===b.mtimeMs&&a.ctimeMs===b.ctimeMs&&a.nlink===b.nlink;
const dirIdentity = s=>({dev:s.dev,ino:s.ino});
const sameDir = (s,r)=>s?.isDirectory()&&r&&s.dev===r.dev&&s.ino===r.ino;
const recordMatches = (s,r) => s&&r&&s.isFile()&&s.dev===r.dev&&s.ino===r.ino&&s.size===r.bytes&&s.mtimeMs===r.modified;
// libuv的dev/ino为uint64；Node的普通Stats和BigIntStats分别经过Float64Array和BigInt64Array。
// 仅说明两个表示在同一stat对象上相容，绝不是两个文件inode相等的判据。
// 任何真实跨对象归属仍必须独立比较精确BigInt以及安全路径/fd。
const minInt64=-(1n<<63n),maxInt64=(1n<<63n)-1n;
export function statIdentityRepresentation(num,big){
  if(!Number.isFinite(num)||!Number.isInteger(num)||num<0||typeof big!=="bigint"||big<minInt64||big>maxInt64)return "mismatch";
  if(big>=0n&&Number(big)===num)return "direct";
  if(big<0n&&Number(BigInt.asUintN(64,big))===num)return "unsigned64";
  return "mismatch";
}
function identityRepresentation(n,b){
  const deviceRepresentation=statIdentityRepresentation(n.dev,b.dev),
    inodeRepresentation=statIdentityRepresentation(n.ino,b.ino);
  return {deviceRepresentation,inodeRepresentation,
    roundedMatch:deviceRepresentation==="direct"&&inodeRepresentation==="direct",
    representationMatch:deviceRepresentation!=="mismatch"&&inodeRepresentation!=="mismatch"};
}
async function stat(file){try{return await fs.lstat(file);}catch(e){if(e.code==="ENOENT")return null;throw e;}}

async function syncDir(root,dir){
  await checkPath(root,dir);
  const st=await fs.lstat(dir);need(st.isDirectory());
  const h=await fs.open(dir,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_DIRECTORY);
  try{
    const a=await h.stat();need(a.isDirectory()&&a.dev===st.dev&&a.ino===st.ino);
    await h.sync();
    const b=await fs.lstat(dir);need(b.isDirectory()&&b.dev===st.dev&&b.ino===st.ino);
  }finally{await h.close();}
}
async function stableFile(root,file,max,{sync=false,trace}={}){
  let a,b;
  try{
    trace?.("open-first");a=await openRegular(root,file);
    trace?.("size");need(a.stat.size>0&&a.stat.size<=max);
    if(sync){trace?.("fd-sync");await a.handle.sync();}
    trace?.("read-first");const bytes=await a.handle.readFile();
    trace?.("open-second");b=await openRegular(root,file);
    trace?.("compare-read");need(same(a.stat,b.stat)&&bytes.length===a.stat.size&&bytes.equals(await b.handle.readFile()));
    trace?.("stable");need(same(a.stat,await a.handle.stat())&&same(a.stat,await b.handle.stat())&&same(a.stat,await fs.lstat(file)));
    return {bytes,stat:a.stat};
  }finally{await Promise.allSettled([a?.handle.close(),b?.handle.close()]);}
}
async function assertRecord(root,file,rec,expect,{links,sync=false,trace}={}){
  const opened=await stableFile(root,file,maxArchive,{sync,trace});
  trace?.("identity");need(recordMatches(opened.stat,rec)&&hash(opened.bytes)===rec.digest&&opened.bytes.equals(expect));
  if(links!==undefined){trace?.("nlink");need(opened.stat.nlink===links);}
  return opened;
}
async function writeExclusive(file,bytes,mode=0o600,trace){
  trace?.("create");const h=await fs.open(file,"wx",mode);
  try{trace?.("write");await h.writeFile(bytes);trace?.("sync");await h.sync();trace?.("identity");return await h.stat();}finally{await h.close();}
}
function txPaths(j){
  const work=path.join(j.dir,".aikan-archive-migrate-"+j.txn);
  return {work,backup:path.join(work,"old.json"),stage:path.join(work,"stage.json"),
    withdrawn:path.join(work,"withdrawn.json"),rollback:path.join(work,"rollback-new.json")};
}

export function createArchiveMigration({root,stateDir,stateFile,log=()=>{},migrationMode}){
  const central=path.join(stateDir,"archive-migrations"),pending=new Map();
  let frozen=false,initialized=false,centralIdentity;
  const pendingPath=k=>path.join(central,k+".pending.json");
  const v2=createArchiveV2({root,stateDir,exactSnapshot,syncDir,verifyFiles,readIndex,findOwner,
    diagnosticEpisodes,legacy:pending,log,freeze:()=>{frozen=true;}});
  function blockedKey(source,id){return frozen||pending.has(keyOf(source,id))||v2.pending(source,id);}
  async function guardCentral(){
    await checkPath(root,central);need(sameDir(await fs.lstat(central),centralIdentity));
  }
  async function guardSeason(j,work=false){
    await checkPath(root,j.dir);need(sameDir(await fs.lstat(j.dir),j.folderIdentity));
    if(work){const p=txPaths(j);await checkPath(root,p.work);need(sameDir(await fs.lstat(p.work),j.workIdentity));}
  }
  function blocked(owners=[],dir){
    return frozen||owners.some(t=>blockedKey(t.source,t.seriesId))||
      [...v2.active.values()].some(j=>dir===j.dir||owners.some(t=>t.dir===j.dir))||
      [...pending.values()].some(j=>(dir&&j.dir===dir)||owners.some(t=>t.dir===j.dir));
  }
  async function ensureCentral(){
    await checkPath(root,stateDir);
    const st=await stat(central);
    if(!st){await fs.mkdir(central,{mode:0o700});await syncDir(root,stateDir);}
    await checkPath(root,central);const actual=await fs.lstat(central);need(actual.isDirectory());
    if(!centralIdentity)centralIdentity=dirIdentity(actual);
    need(sameDir(actual,centralIdentity));
  }
  function validJournal(j,k){
    need(j&&j.version===1&&j.key===k&&uuid.test(j.txn)&&j.source==="hongguo"&&
      typeof j.id==="string"&&keyOf(j.source,j.id)===k&&typeof j.ownerId==="string"&&
      Number.isSafeInteger(j.season)&&j.season>0&&j.season<=999&&
      path.isAbsolute(j.dir)&&path.resolve(j.dir)===j.dir&&
      !path.relative(root,j.dir).split(path.sep).includes("..")&&
      j.file===path.join(j.dir,"aikanduanju-season-"+String(j.season).padStart(2,"0")+".json")&&
      /^[a-f0-9]{64}$/.test(j.signature||"")&&j.oldRecord?.path===j.file&&j.oldRecord.complete===false&&
      j.oldRecord.lastVerifiedAt===0&&typeof j.oldBytes==="string"&&typeof j.newBytes==="string"&&
      j.roster&&Array.isArray(j.roster.rows)&&Number.isSafeInteger(j.roster.at)&&
      Number.isFinite(j.folderIdentity?.dev)&&Number.isFinite(j.folderIdentity?.ino)&&
      ["intent","workspace","prepared"].includes(j.phase));
    if(j.phase!=="intent")need(Number.isFinite(j.workIdentity?.dev)&&Number.isFinite(j.workIdentity?.ino));
    else need(j.workIdentity===undefined);
    const oldBytes=Buffer.from(j.oldBytes,"base64"),newBytes=Buffer.from(j.newBytes,"base64");
    need(oldBytes.length>0&&oldBytes.length<=maxArchive&&newBytes.length>0&&newBytes.length<=maxArchive&&
        oldBytes.length===j.oldRecord.bytes&&hash(oldBytes)===j.oldRecord.digest&&hash(newBytes)===j.newDigest);
    const a=JSON.parse(oldBytes),b=JSON.parse(newBytes);
    need(a.format==="aikanduanju/season"&&b.format===a.format&&a.version===1&&b.version===1&&
      a.source===j.source&&b.source===a.source&&a.seriesId===j.id&&b.seriesId===a.seriesId&&
      a.season===j.season&&b.season===a.season&&a.groupId===b.groupId&&
      a.complete===false&&a.lastVerifiedAt===0&&b.lastVerifiedAt===j.roster.at&&
      b.complete===j.complete&&b.updatedAt===j.updatedAt&&equal(a.episodes,b.episodes));
    // 兼容2.1.10已持久的旧事务；新三态来源证据必须与原历史及新档案一致。
    if(Object.hasOwn(j.roster,"completionEvidence")){
      const evidence=j.roster.completionEvidence;
      need(["confirmed-ended","confirmed-ongoing","unknown"].includes(evidence)&&
        typeof a.finished==="boolean"&&b.finished===a.finished&&j.roster.finished===a.finished&&
        (evidence==="unknown"||a.finished===(evidence==="confirmed-ended"))&&
        typeof j.roster.complete==="boolean"&&typeof j.complete==="boolean"&&typeof b.complete==="boolean"&&
        (evidence==="confirmed-ended"||(j.roster.complete===false&&j.complete===false&&b.complete===false)));
    }
    if(j.phase==="prepared")need(j.newRecord?.migrationTxn===j.txn&&j.newRecord.path===j.file&&
      j.newRecord.digest===j.newDigest&&j.newRecord.bytes===newBytes.length&&
      j.newRecord.lastVerifiedAt===j.roster.at&&j.newRecord.updatedAt===j.updatedAt&&j.newRecord.complete===j.complete);
    else need(j.newRecord===undefined);
    return {oldBytes,newBytes};
  }
  async function loadPending(){
    if(initialized)return;
    let stage="startup-central-stat";
    try{
      if(await stat(central)){
        stage="startup-central-identity";await checkPath(root,central);const actual=await fs.lstat(central);need(actual.isDirectory());
        centralIdentity=dirIdentity(actual);
        stage="startup-central-list";
        for(const name of await fs.readdir(central)){
          if(!name.endsWith(".pending.json"))continue;
          stage="startup-journal-name";const k=/^([a-f0-9]{64})\.pending\.json$/.exec(name)?.[1];need(k);
          // 即便中央清单损坏也不能把旧档案当作无保护目录。
          stage="startup-journal-read";const {bytes}=await stableFile(root,pendingPath(k),maxJournal);
          stage="startup-journal-validate";const j=JSON.parse(bytes);validJournal(j,k);pending.set(k,j);
        }
      }
      await v2.load();
      initialized=true;
    }catch(e){reportFailure("archive_migration_recovery_pending",stage,e);frozen=true;throw protect();}
  }
  async function persistJournal(j,prior,trace){
    trace?.("validate");validJournal(j,j.key);trace?.("guard-central");await guardCentral();
    const file=pendingPath(j.key),bytes=Buffer.from(json(j));
    trace?.("size");need(bytes.length<=maxJournal);
    if(!prior){
      await writeExclusive(file,bytes,0o600,trace);
    }else{
      const tmp=path.join(central,j.key+"."+j.txn+"."+j.phase+".tmp");
      await writeExclusive(tmp,bytes,0o600,trace?part=>trace("temp-"+part):undefined);
      trace?.("old-read");const actual=await stableFile(root,file,maxJournal);need(actual.bytes.equals(Buffer.from(json(prior))));
      trace?.("replace-guard");await guardCentral();
      trace?.("replace");await fs.rename(tmp,file);
    }
    trace?.("directory-sync");await syncDir(root,central);
    pending.set(j.key,j);
  }
  async function finishJournal(j,outcome,workspaceCheck,trace){
    if(workspaceCheck)return finishUnpublishedJournal(j,outcome,workspaceCheck);
    trace?.("receipt-guard");await guardCentral();
    const from=pendingPath(j.key),to=path.join(central,j.key+"."+j.txn+"."+outcome+".backup.json");
    trace?.("receipt-original-read");const a=await stableFile(root,from,maxJournal);
    need(a.bytes.equals(Buffer.from(json(j))));
    const original=await exactSnapshot(from,maxJournal);
    need(original.bytes.equals(a.bytes));
    trace?.("receipt-stat");
    if(!await stat(to)){
      need(original.precise.nlink===1n);
      trace?.("receipt-link");await fs.link(from,to);
      trace?.("receipt-settle");await settleChange(original,[from,to],2n);
    }
    trace?.("receipt-verify");
    const alias=await fs.lstat(to,{bigint:true});
    need(alias.isFile()&&sameExactInode(original.precise,alias)&&alias.nlink===2n&&
      exactFile(alias,await fs.lstat(from,{bigint:true})));
    const b=await stableFile(root,to,maxJournal);
    need(a.bytes.equals(b.bytes)&&a.stat.dev===b.stat.dev&&a.stat.ino===b.stat.ino);
    trace?.("receipt-sync");await syncDir(root,central);
    trace?.("pending-verify");const again=await stableFile(root,from,maxJournal);need(again.stat.dev===b.stat.dev&&again.stat.ino===b.stat.ino&&again.bytes.equals(b.bytes));
    trace?.("pending-guard");await guardCentral();
    need(exactFile(alias,await fs.lstat(to,{bigint:true}))&&exactFile(alias,await fs.lstat(from,{bigint:true})));
    trace?.("pending-unlink");await fs.unlink(from);trace?.("pending-sync");await syncDir(root,central);
    pending.delete(j.key);
  }
  async function finishUnpublishedJournal(j,outcome,revalidate){
    need(outcome==="rolled-back"&&j.phase==="workspace");
    await revalidate();await guardCentral();
    const from=pendingPath(j.key),to=path.join(central,j.key+"."+j.txn+".rolled-back.backup.json");
    const original=await exactSnapshot(from,maxJournal);need(original.bytes.equals(Buffer.from(json(j))));
    const identity=original.precise;
    if(!await stat(to)){
      need(identity.nlink===1n&&exactFile(identity,await fs.lstat(from,{bigint:true})));
      await fs.link(from,to);
      await settleChange(original,[from,to],2n);
    }
    const afterLink=await exactSnapshot(from,maxJournal);
    const toBefore=await fs.lstat(to,{bigint:true});
    need(sameExactInode(identity,afterLink.precise)&&exactFile(afterLink.precise,toBefore)&&afterLink.precise.nlink===2n&&afterLink.bytes.equals(original.bytes));
    const receipt=await exactSnapshot(to,maxJournal);
    need(exactFile(receipt.precise,afterLink.precise)&&receipt.bytes.equals(original.bytes));
    await syncDir(root,central);
    // 回执已持久且同一物理inode。真实unlink前再次核整个旧态；外置变化宁可留两个中央链接。
    await revalidate();await guardCentral();
    const a=await exactSnapshot(from,maxJournal),b=await exactSnapshot(to,maxJournal);
    need(exactFile(a.precise,b.precise)&&sameExactInode(identity,a.precise)&&a.precise.nlink===2n&&
      a.bytes.equals(original.bytes)&&b.bytes.equals(original.bytes)&&exactFile(a.precise,await fs.lstat(from,{bigint:true})));
    revalidate.assert();
    try{
      await fs.unlink(from);await syncDir(root,central);
    }catch(error){
      // unlink若已发生但持久性尚未确认，尝试从确切、已同步的回执排他恢复原标记。
      // 绝不覆盖陌生目录项；连恢复也无法确认时冻结本进程，保留回执和原数据。
      try{
        await guardCentral();
        const kept=await exactSnapshot(to,maxJournal);
        need(sameExactInode(identity,kept.precise)&&kept.bytes.equals(original.bytes));
        if(!await stat(from)){
          need(kept.precise.nlink===1n);
          await fs.link(to,from);
          await settleChange(kept,[from,to],2n);
        }
        const restored=await exactSnapshot(from,maxJournal),witness=await exactSnapshot(to,maxJournal);
        need(exactFile(restored.precise,witness.precise)&&sameExactInode(identity,restored.precise)&&
          restored.precise.nlink===2n&&restored.bytes.equals(original.bytes)&&witness.bytes.equals(original.bytes));
        await syncDir(root,central);
      }catch{frozen=true;}
      throw error;
    }
    pending.delete(j.key);
  }
  function findOwner(j,rows){
    const group=rows.filter(t=>t.source===j.source&&t.seriesId===j.id);
    const t=group[0];
    need(group.length===1&&t.id===j.ownerId&&t.dir===j.dir&&t.library?.season===j.season&&
      legacyTaskFingerprint(t)===j.signature&&!rows.some(o=>o!==t&&(o.dir===t.dir||o.archiveRecord?.path===j.file)));
    return t;
  }
  async function verifyFiles(t,trace){
    trace?.("guard");await checkPath(root,t.dir);
    const names=new Set(),inodes=new Set();
    for(const e of t.episodes){
      trace?.("entry");need(e.status==="done"&&e.file&&path.basename(e.file)===e.file&&!names.has(e.file)&&
        !e.inMerged&&!e.superseded&&!e.retainedFile&&!e.replaces&&!e.restoreStamp&&!e.replacesMissing?.length&&
        Number.isFinite(e.modified)&&Number.isSafeInteger(e.bytes)&&e.bytes>0);
      trace?.("lstat");const st=await fs.lstat(path.join(t.dir,e.file));
      trace?.("regular");need(st.isFile());
      trace?.("nlink");need(st.nlink===1);
      trace?.("record");need(matchesFile(st,e));
      trace?.("duplicate-inode");need(!inodes.has(st.dev+":"+st.ino));
      names.add(e.file);inodes.add(st.dev+":"+st.ino);
    }
    trace?.("directory-entries");need(!(await fs.readdir(t.dir)).some(n=>/\.part(?:\.mp4)?$/i.test(n)||(/\.mp4$/i.test(n)&&!names.has(n))));
  }
  async function readIndex(){
    // 仅内部持久提交验证；不输出任务内容。完整文件是已有原子任务索引。
    for(let attempt=0;attempt<3;attempt++){
      try{
        const checked=await stableFile(root,stateFile,256*1024*1024);
        const value=JSON.parse(checked.bytes);need(Array.isArray(value.tasks));return value.tasks;
      }catch(e){if(attempt===2)throw e;await new Promise(r=>setImmediate(r));}
    }
  }

  function indexState(j,rows){
    const owner=findOwner(j,rows);
    const old=equal(owner.archiveRecord,j.oldRecord)&&!Object.hasOwn(owner,"archiveList");
    const committed=j.phase==="prepared"&&equal(owner.archiveRecord,j.newRecord)&&equal(owner.archiveList,j.roster);
    need(old||committed);return {owner,committed};
  }
  // 管理员只读诊断：不复用有副作用的loadPending/recover，不修改内存恢复状态。
  // 真实路径、摘要、错误消息及来源/任务内容永远不出响应；检查阶段均固定。
  const diagnosticErr=e=>["ENOENT","EACCES","EPERM","EIO","EINVAL","ENOTDIR","ELOOP","EROFS","ENOTSUP",
    "EOPNOTSUPP","EEXIST","ENOSPC","EDQUOT","EXDEV","ESTALE","EBUSY","ENOSYS","EOVERFLOW","EBADF","EMLINK",
    "ENOMEM","ENAMETOOLONG","PROTECTED","BAD_INPUT","NOT_FOUND","EMFILE","ETIMEDOUT"].includes(e?.code)?e.code:"other";
  // 仅实际故障记录固定阶段+允许列出的errno；不记错误正文、路径、ID、数据或凭据。
  // 日志自身不可改变事务或回退的原失败语义。
  function reportFailure(event,stage,error){
    try{log(JSON.stringify({event,stage,errno:diagnosticErr(error)}));}catch{}
  }
  const exactFile=(a,b)=>a.dev===b.dev&&a.ino===b.ino&&a.size===b.size&&a.mtimeNs===b.mtimeNs&&a.ctimeNs===b.ctimeNs&&a.nlink===b.nlink;
  async function diagnosticDir(dir,expected,witness){
    await checkPath(root,dir);
    const a=await fs.lstat(dir),ab=await fs.lstat(dir,{bigint:true});need(a.isDirectory()&&ab.isDirectory());
    let h;
    try{
      h=await fs.open(dir,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_DIRECTORY);
      const b=await h.stat(),bb=await h.stat({bigint:true}),c=await fs.lstat(dir),cb=await fs.lstat(dir,{bigint:true});
      const recordMatch=!expected||sameDir(a,expected),numericStable=b.isDirectory()&&c.isDirectory()&&a.dev===b.dev&&a.ino===b.ino&&a.dev===c.dev&&a.ino===c.ino,
        exactStable=bb.isDirectory()&&cb.isDirectory()&&ab.dev===bb.dev&&ab.ino===bb.ino&&ab.dev===cb.dev&&ab.ino===cb.ino,
        representation=identityRepresentation(a,ab);
      const fdPath=process.platform!=="linux"||await fs.readlink("/proc/self/fd/"+h.fd)===path.join(await fs.realpath(root),path.relative(root,dir));
      if(recordMatch&&numericStable&&exactStable&&representation.representationMatch&&fdPath)witness?.([ab.dev.toString(),ab.ino.toString()]);
      return {ok:recordMatch&&numericStable&&exactStable&&representation.representationMatch&&fdPath,recordMatch,numericStable,exactStable,...representation,fdPath,
        unsafeNumeric:!Number.isSafeInteger(a.ino)||!Number.isSafeInteger(a.dev)};
    }finally{await h?.close();}
  }
  async function diagnosticExactFile(file){
    let a,b;
    try{
      const before=await fs.lstat(file,{bigint:true});
      a=await openRegular(root,file);b=await openRegular(root,file);
      const one=await a.handle.stat({bigint:true}),two=await b.handle.stat({bigint:true}),after=await fs.lstat(file,{bigint:true});
      const exactStable=exactFile(before,one)&&exactFile(before,two)&&exactFile(before,after);
      const first=identityRepresentation(a.stat,one),second=identityRepresentation(b.stat,two);
      const representationMatch=first.representationMatch&&second.representationMatch,
        roundedMatch=first.roundedMatch&&second.roundedMatch;
      return {ok:exactStable&&representationMatch,exactStable,...first,roundedMatch,representationMatch,unsafeNumeric:!Number.isSafeInteger(a.stat.ino)||!Number.isSafeInteger(a.stat.dev)};
    }finally{await Promise.allSettled([a?.handle.close(),b?.handle.close()]);}
  }
  async function diagnosticVersion(file,candidates,{missingOk=false}={}){
    await checkPath(root,path.dirname(file));
    const st=await stat(file);
    if(!st)return {ok:missingOk,state:"absent"};
    // 未知/外部替换的文件只检查目录项，不打开读取其内容。
    const match=candidates.find(c=>c.record&&recordMatches(st,c.record));
    const expected=candidates[0]?.record;
    const metadata={regular:st.isFile(),links:st.nlink,unsafeNumeric:!Number.isSafeInteger(st.ino)||!Number.isSafeInteger(st.dev),
      devMatch:!!expected&&st.dev===expected.dev,inoMatch:!!expected&&st.ino===expected.ino,
      sizeMatch:!!expected&&st.size===expected.bytes,mtimeMatch:!!expected&&st.mtimeMs===expected.modified};
    if(!match)return {ok:false,state:"foreign",...metadata};
    let a,b;
    try{
      // 与现有assertRecord同等摘要/双开门槛，同时打开前即验证登记，避免读未知替换对象。
      const before=await fs.lstat(file,{bigint:true});
      const expectedOpen={dev:match.record.dev,ino:match.record.ino,bytes:match.record.bytes,mtimeMs:match.record.modified};
      a=await openRegular(root,file,expectedOpen);b=await openRegular(root,file,expectedOpen);
      const ab=await a.handle.stat({bigint:true}),bb=await b.handle.stat({bigint:true});
      const first=identityRepresentation(a.stat,ab),second=identityRepresentation(b.stat,bb),
        representationMatch=first.representationMatch&&second.representationMatch,roundedMatch=first.roundedMatch&&second.roundedMatch;
      const openedSafe=a.stat.size>0&&a.stat.size<=maxArchive&&same(st,a.stat)&&same(a.stat,b.stat)&&
        exactFile(before,ab)&&exactFile(before,bb)&&representationMatch;
      if(!openedSafe)return {ok:false,state:"unverified",...metadata,...first,representationMatch,roundedMatch,check:"pre-read-identity",openedSafe};
      const bytes=await a.handle.readFile(),bytes2=await b.handle.readFile();
      const numericStable=same(st,await fs.lstat(file))&&same(st,await a.handle.stat())&&same(st,await b.handle.stat()),
        exactStable=exactFile(before,await fs.lstat(file,{bigint:true}))&&exactFile(before,await a.handle.stat({bigint:true}))&&exactFile(before,await b.handle.stat({bigint:true})),
        bytesMatch=bytes.length===st.size&&bytes.equals(bytes2)&&bytes.equals(match.bytes)&&hash(bytes)===match.record.digest,
        linkMatch=match.links===undefined||st.nlink===match.links,
        ok=numericStable&&exactStable&&representationMatch&&bytesMatch&&linkMatch;
      return {ok,state:ok?match.state:"unverified",...metadata,...first,openedSafe,numericStable,linkMatch,exactStable,representationMatch,roundedMatch,bytesMatch};
    }catch(e){return {ok:false,state:"unverified",...metadata,check:"open-or-read",errno:diagnosticErr(e)};}
    finally{await Promise.allSettled([a?.handle.close(),b?.handle.close()]);}
  }
  async function diagnosticEpisodes(t,witness){
    await checkPath(root,t.dir);
    need(t.episodes.length>0&&t.episodes.length<=20000);
    const names=new Set(),numeric=new Set(),exact=new Set();
    const counts={rows:0,invalidRecord:0,statError:0,notRegular:0,sizeMismatch:0,mtimeMismatch:0,linkMismatch:0,
      numericDuplicate:0,exactDuplicate:0,unsafeNumeric:0,numericBigInconsistent:0,unstable:0,directPairs:0,unsigned64Pairs:0};
    const statErrno={};
    for(const e of t.episodes){
      counts.rows++;
      if(e.status!=="done"||!e.file||path.basename(e.file)!==e.file||names.has(e.file)||
          !/\.mp4$/i.test(e.file)||e.inMerged||e.superseded||e.retainedFile||e.replaces||e.restoreStamp||e.replacesMissing?.length||
          !Number.isFinite(e.modified)||!Number.isSafeInteger(e.bytes)||e.bytes<=0){counts.invalidRecord++;continue;}
      names.add(e.file);
      try{
        // 媒体只lstat，绝不open、不读取任何字节。
        const file=path.join(t.dir,e.file),a=await fs.lstat(file),b=await fs.lstat(file,{bigint:true}),c=await fs.lstat(file),d=await fs.lstat(file,{bigint:true});
        if(!a.isFile()||!b.isFile())counts.notRegular++;
        if(a.size!==e.bytes)counts.sizeMismatch++;
        if(a.mtimeMs!==e.modified)counts.mtimeMismatch++;
        if(a.nlink!==1||b.nlink!==1n)counts.linkMismatch++;
        const ni=a.dev+":"+a.ino,bi=b.dev.toString()+":"+b.ino.toString();
        if(numeric.has(ni))counts.numericDuplicate++;
        if(exact.has(bi))counts.exactDuplicate++;
        if(!Number.isSafeInteger(a.ino)||!Number.isSafeInteger(a.dev))counts.unsafeNumeric++;
        const representation=identityRepresentation(a,b);
        if(!representation.representationMatch)counts.numericBigInconsistent++;
        else if(representation.roundedMatch)counts.directPairs++;
        else counts.unsigned64Pairs++;
        if(!same(a,c)||!exactFile(b,d))counts.unstable++;
        witness?.([e.epId,e.file,b.dev.toString(),b.ino.toString(),b.size.toString(),b.mtimeNs.toString(),b.ctimeNs.toString(),b.nlink.toString()]);
        numeric.add(ni);exact.add(bi);
      }catch(error){counts.statError++;const code=diagnosticErr(error);statErrno[code]=(statErrno[code]||0)+1;}
    }
    const listed=await fs.readdir(t.dir);
    const extraMp4=listed.filter(n=>/\.mp4$/i.test(n)&&!names.has(n)).length,partials=listed.filter(n=>/\.part(?:\.mp4)?$/i.test(n)).length;
    const ok=!extraMp4&&!partials&&Object.entries(counts).every(([k,v])=>["rows","unsafeNumeric","directPairs","unsigned64Pairs"].includes(k)||v===0);
    return {ok,...counts,statErrno,extraMp4,partials};
  }
  // 恢复专用精确快照：BigInt路径/两独立fd同时对应所读字节，而非分开的事后stat。
  async function exactSnapshot(file,max,record){
    let a,b;
    try{
      await checkPath(root,path.dirname(file));
      const before=await fs.lstat(file,{bigint:true});
      const expected=record?{dev:record.dev,ino:record.ino,bytes:record.bytes,mtimeMs:record.modified}:undefined;
      a=await openRegular(root,file,expected);b=await openRegular(root,file,expected);
      const x=await a.handle.stat({bigint:true}),y=await b.handle.stat({bigint:true});
      need(a.stat.size>0&&a.stat.size<=max&&same(a.stat,b.stat)&&exactFile(before,x)&&exactFile(before,y)&&
        identityRepresentation(a.stat,x).representationMatch&&identityRepresentation(b.stat,y).representationMatch);
      const bytes=await a.handle.readFile(),other=await b.handle.readFile();
      need(bytes.length===a.stat.size&&bytes.equals(other)&&same(a.stat,await a.handle.stat())&&same(a.stat,await b.handle.stat())&&
        same(a.stat,await fs.lstat(file))&&exactFile(before,await fs.lstat(file,{bigint:true}))&&
        exactFile(before,await a.handle.stat({bigint:true}))&&exactFile(before,await b.handle.stat({bigint:true})));
      if(record)need(recordMatches(a.stat,record)&&hash(bytes)===record.digest);
      return {bytes,stat:a.stat,precise:x};
    }finally{await Promise.allSettled([a?.handle.close(),b?.handle.close()]);}
  }
  const exactIdentity=s=>[s.dev.toString(),s.ino.toString(),s.size.toString(),s.mtimeNs.toString()];
  const sameExactInode=(a,b)=>a.dev===b.dev&&a.ino===b.ino;
  // 仅在本次排他修改已成功后等待属性收敛，不重发修改、不重试原核验失败。
  // 除这一步引起的一次 ctime 和预期 nlink 转换外，任何漂移都立即停止。
  async function settleChange(before,files,links){
    const origin=before.precise,ctimes=new Set([origin.ctimeNs]),millis=new Set([before.stat.ctimeMs]);
    const inspect=s=>{
      need(s.isFile()&&sameExactInode(origin,s)&&s.size===origin.size&&s.mtimeNs===origin.mtimeNs&&
        (s.nlink===origin.nlink||s.nlink===links));
      ctimes.add(s.ctimeNs);need(ctimes.size<=2);
    };
    let last;
    for(const delay of [0,10,15,25,50,150,250,500,1000,25]){
      if(delay)await wait(delay);
      const stats=[],numeric=[];
      for(const file of files){
        await checkPath(root,path.dirname(file));
        const start=await fs.lstat(file,{bigint:true});inspect(start);stats.push(start);
        const opened=await openRegular(root,file,{dev:before.stat.dev,ino:before.stat.ino,bytes:before.stat.size,mtimeMs:before.stat.mtimeMs});
        try{
          const fd=await opened.handle.stat({bigint:true});inspect(fd);stats.push(fd);
          need(identityRepresentation(opened.stat,fd).representationMatch&&
            (opened.stat.nlink===before.stat.nlink||opened.stat.nlink===Number(links)));
          numeric.push(opened.stat);millis.add(opened.stat.ctimeMs);need(millis.size<=2);
          const bytes=await opened.handle.readFile();
          need(bytes.equals(before.bytes));
          const after=await opened.handle.stat({bigint:true}),entry=await fs.lstat(file,{bigint:true});
          inspect(after);inspect(entry);stats.push(after,entry);
        }finally{await opened.handle.close();}
      }
      const current=stats[0];
      if(current.nlink===links&&stats.every(s=>exactFile(s,current))&&
         numeric.every(s=>s.nlink===Number(links)&&same(s,numeric[0]))){
        if(last&&exactFile(last.precise,current)&&same(last.stat,numeric[0]))return;
        last={precise:current,stat:numeric[0]};
      }else last=null;
    }
    throw protect();
  }

  async function workspaceWitness(k){
    need(!frozen&&pending.has(k));
    await guardCentral();
    const current=await exactSnapshot(pendingPath(k),maxJournal),j=JSON.parse(current.bytes);
    const {oldBytes}=validJournal(j,k);
    need(j.phase==="workspace"&&equal(pending.get(k),j));
    const disk=await exactSnapshot(stateFile,256*1024*1024),rows=JSON.parse(disk.bytes).tasks;
    need(Array.isArray(rows));
    const {owner,committed}=indexState(j,rows);need(!committed);
    const p=txPaths(j),directoryWitness=[];
    await guardSeason(j,true);
    for(const [dir,record] of [[central,centralIdentity],[stateDir,null],[j.dir,j.folderIdentity],[p.work,j.workIdentity]]){
      const inspected=await diagnosticDir(dir,record,w=>directoryWitness.push(w));need(inspected.ok);
    }
    need((await fs.readdir(p.work)).length===0);
    need(!(await fs.readdir(j.dir)).some(n=>n.startsWith(".aikan-reorder-")));
    need(owner.episodes.length>0&&owner.episodes.length<=20000);
    await verifyFiles(owner);
    const episodeWitness=[],verified=await diagnosticEpisodes(owner,w=>episodeWitness.push(w));
    need(verified.ok&&episodeWitness.length===owner.episodes.length);
    const live=await exactSnapshot(j.file,maxArchive,j.oldRecord);
    need(live.bytes.equals(oldBytes)&&live.stat.nlink===1&&live.precise.nlink===1n);
    const receipt=path.join(central,k+"."+j.txn+".rolled-back.backup.json");
    need(!(await stat(path.join(central,k+"."+j.txn+".committed.backup.json"))));
    if(await stat(receipt)){
      const rBefore=await fs.lstat(receipt,{bigint:true});need(exactFile(current.precise,rBefore)&&current.precise.nlink===2n);
      const r=await exactSnapshot(receipt,maxJournal);
      need(exactFile(current.precise,r.precise)&&r.bytes.equals(current.bytes)&&current.stat.nlink===2);
    }else need(current.stat.nlink===1&&current.precise.nlink===1n);
    need((await fs.readdir(p.work)).length===0);
    await guardSeason(j,true);
    need(exactFile(live.precise,await fs.lstat(j.file,{bigint:true})));
    // 创建本事务回执会合法改变pending的ctime/nlink，因此指纹只绑定其确切inode/字节；
    // 每次现场检查均单独要求pending/回执同inode且预期链接数，陌生链接拒绝。
    const fingerprint=hash(json([hash(current.bytes),exactIdentity(current.precise),directoryWitness,
      exactIdentity(live.precise),live.precise.ctimeNs.toString(),episodeWitness,legacyTaskFingerprint(owner)]));
    return {j,rows,owner,fingerprint};
  }
  const recoveryPlans=new Map();
  let diagnosticBusy=false;
  async function diagnose(source,id){
    if(source!=="hongguo"||typeof id!=="string"||!(/^[1-9]\d{9,29}$/.test(id)))throw fail("BAD_INPUT","请选择明确的红果剧目");
    if(diagnosticBusy)return {status:"busy"};
    diagnosticBusy=true;
    try{
      const k=keyOf(source,id),checks=[],result={status:"inspected",phase:"unknown",indexState:"unknown",liveState:"unknown",
        fsyncTested:false,unpublishedOldCandidate:false,checks};
      recoveryPlans.delete(k);
      if(v2.retired(k)){result.status="not-pending";return result;}
      const step=async(stage,fn)=>{
        try{const d=await fn();const row={stage,ok:true,...d};checks.push(row);return row;}
        catch(e){const row={stage,ok:false,errno:diagnosticErr(e)};checks.push(row);return row;}
      };
      let j,decoded,owner,rows,journalBytes;
      const centralCheck=await step("central-dir",()=>diagnosticDir(central,centralIdentity));
      const stateCheck=await step("state-dir",()=>diagnosticDir(stateDir));
      if(!centralCheck.ok){if(centralCheck.errno==="ENOENT"){result.status="not-pending";}return result;}
      if(!stateCheck.ok)return result;
      if(centralIdentity)await step("guard-central",async()=>{await guardCentral();return {};});
      const journalCheck=await step("journal-read",async()=>{
        if(!await stat(pendingPath(k)))return {ok:false,state:"absent"};
        const witness=await stableFile(root,pendingPath(k),maxJournal);
        journalBytes=witness.bytes;
        const precision=await diagnosticExactFile(pendingPath(k));
        return {...precision,links:witness.stat.nlink};
      });
      if(journalCheck.state==="absent"){result.status="not-pending";return result;}
      if(!journalCheck.ok)return result;
      const valid=await step("journal-validate",async()=>{
        j=JSON.parse(journalBytes);decoded=validJournal(j,k);
        result.phase=j.phase;
        return {memoryMatch:pending.has(k)&&equal(pending.get(k),j)};
      });
      if(!valid.ok)return result;
      const idxRead=await step("index-read",async()=>{rows=await readIndex();return {};});
      if(!idxRead.ok)return result;
      const idxExact=await step("index-identity",()=>diagnosticExactFile(stateFile));
      if(!idxExact.ok)return result;
      const idxState=await step("index-state",async()=>{
        const found=indexState(j,rows);owner=found.owner;result.indexState=found.committed?"new":"old";
        return {ownerFingerprintMatch:true};
      });
      if(!idxState.ok)return result;
      await step("episodes-verify",async()=>{need(owner.episodes.length>0&&owner.episodes.length<=20000);await verifyFiles(owner);return {};});
      await step("episodes-identity",()=>diagnosticEpisodes(owner));
      // 任一目录身份不明确时不得进一步打开该目录中的未知文件。
      const season=await step("season-dir",()=>diagnosticDir(j.dir,j.folderIdentity));
      const p=txPaths(j);
      let work,entries;
      if(j.phase!=="intent"){
        work=await step("work-dir",()=>diagnosticDir(p.work,j.workIdentity));
        if(work.ok)entries=await step("work-entries",async()=>{
          const names=await fs.readdir(p.work),known=["old.json","stage.json","withdrawn.json","rollback-new.json"];
          return {ok:names.every(n=>known.includes(n)),count:names.length,unknown:names.filter(n=>!known.includes(n)).length};
        });
      }
      const guard=await step("guard-season",async()=>{await guardSeason(j,j.phase!=="intent");return {};});
      const old={state:"old",record:j.oldRecord,bytes:decoded.oldBytes},
        newVersion={state:"new",record:j.newRecord,bytes:decoded.newBytes};
      if(season.ok&&guard.ok){
        const live=await step("live",()=>diagnosticVersion(j.file,[{...old,links:j.phase==="workspace"&&entries?.count===0?1:undefined},{...newVersion,links:1}],{missingOk:true}));
        if(live.ok)result.liveState=live.state;
        else if(live.state)result.liveState=live.state;
        if(work?.ok&&entries?.ok){
          await step("backup",()=>diagnosticVersion(p.backup,[old],{missingOk:true}));
          await step("stage",()=>diagnosticVersion(p.stage,[newVersion],{missingOk:true}));
          await step("withdrawn",()=>diagnosticVersion(p.withdrawn,[old],{missingOk:true}));
          await step("rollback",()=>diagnosticVersion(p.rollback,[newVersion],{missingOk:true}));
        }
      }
      // 不创建receipt；已存在才读核对，且只允许正常大小的同一事务文件。
      for(const outcome of ["rolled-back","committed"]){
        await step("receipt-"+outcome,async()=>{
          const file=path.join(central,k+"."+j.txn+"."+outcome+".backup.json"),st=await stat(file);
          if(!st)return {state:"absent"};
          if(!st.isFile()||st.size!==journalBytes.length)return {ok:false,state:"foreign"};
          // 合法回执必须与当前pending同inode；陌生同名对象即使同大小也不读取。
          const bigA=await fs.lstat(pendingPath(k),{bigint:true}),bigB=await fs.lstat(file,{bigint:true});
          if(!exactFile(bigA,bigB))return {ok:false,state:"foreign",sameExactInode:false};
          const b=await stableFile(root,file,maxJournal),a=await stableFile(root,pendingPath(k),maxJournal);
          const afterA=await fs.lstat(pendingPath(k),{bigint:true}),afterB=await fs.lstat(file,{bigint:true});
          const sameBytes=b.bytes.equals(journalBytes)&&a.bytes.equals(journalBytes),
            sameExactInode=exactFile(bigA,afterA)&&exactFile(bigA,afterB),numericSame=a.stat.dev===b.stat.dev&&a.stat.ino===b.stat.ino;
          return {ok:sameBytes&&sameExactInode&&numericSame,state:"present",sameBytes,sameExactInode,numericSame};
        });
      }
      // 这只是可继续评估的old+old现场，不是自动回退授权；不测试两个卷的写/同步。
      result.unpublishedOldCandidate=j.phase==="workspace"&&result.indexState==="old"&&result.liveState==="old"&&
        entries?.ok===true&&entries.count===0&&valid.memoryMatch===true&&checks.every(c=>c.ok)&&
        checks.find(c=>c.stage==="receipt-committed")?.state==="absent";
      recoveryPlans.delete(k);
      if(result.unpublishedOldCandidate){
        let witness;
        const closure=await step("closure-witness",async()=>{witness=await workspaceWitness(k);return {};});
        if(!closure.ok)result.unpublishedOldCandidate=false;
        else{
          const revision=randomBytes(32).toString("hex");
          recoveryPlans.set(k,{revision,until:Date.now()+60000,fingerprint:witness.fingerprint});
          result.recoveryRevision=revision;result.recoveryExpiresSeconds=60;
        }
      }
      return result;
    }finally{diagnosticBusy=false;}
  }

  async function recover(j,rows,unpublished){
    if(unpublished){
      need(j.phase==="workspace");
      const revalidate=async()=>{
        need(Date.now()<=unpublished.until&&!frozen&&unpublished.guard());
        const witness=await workspaceWitness(j.key);
        need(witness.fingerprint===unpublished.fingerprint&&equal(witness.j,j)&&Date.now()<=unpublished.until&&unpublished.guard(witness.owner));
      };
      revalidate.assert=()=>need(Date.now()<=unpublished.until&&!frozen&&unpublished.guard(unpublished.owner));
      await revalidate();
      const p=txPaths(j);
      // 空工作区的专用分支不会调用通常回卷中的rename/link/unlink季文件。
      await syncDir(root,p.work);await syncDir(root,j.dir);await syncDir(root,stateDir);
      await revalidate();
      await finishJournal(j,"rolled-back",revalidate);
      return "rolled-back";
    }
    let stage="recover-journal-validate";
    const trace=prefix=>part=>{stage=prefix+"-"+part;};
    try{
      const {oldBytes,newBytes}=validJournal(j,j.key);
      stage="recover-index-state";const {owner,committed}=indexState(j,rows);
      await verifyFiles(owner,trace("recover-files"));
      stage="recover-guard-season";await guardSeason(j,j.phase!=="intent");
      const p=txPaths(j);
      stage="recover-live-stat";const target=await stat(j.file);
      if(committed){
        await assertRecord(root,j.file,j.newRecord,newBytes,{links:1,trace:trace("committed-live")});
        await assertRecord(root,p.backup,j.oldRecord,oldBytes,{links:2,trace:trace("committed-backup")});
        await assertRecord(root,p.withdrawn,j.oldRecord,oldBytes,{links:2,trace:trace("committed-withdrawn")});
        // 正常提交前stage已经移除；意外的链接/陌生文件不擅自清理。
        stage="committed-stage-absence";need(!(await stat(p.stage)));
        stage="committed-season-sync";await syncDir(root,j.dir);
        stage="committed-state-sync";await syncDir(root,stateDir);
        await finishJournal(j,"committed",undefined,trace("committed"));return "committed";
      }
      // 旧索引是实际持久状态：只回原，不凭清单把未提交的新来源目录升格。
      if(target&&recordMatches(target,j.oldRecord)){
        await assertRecord(root,j.file,j.oldRecord,oldBytes,{trace:trace("rollback-old-live")});
      }else{
        await assertRecord(root,p.backup,j.oldRecord,oldBytes,{trace:trace("rollback-old-backup")});
        if(target){
          stage="rollback-new-check";need(j.phase==="prepared"&&!(await stat(p.rollback)));
          await assertRecord(root,j.file,j.newRecord,newBytes,{trace:trace("rollback-target")});
          // 不unlink可能被外部替换的目标；移入自己的保留位后再检查，异常保留两份。
          stage="rollback-guard-before-rename";await guardSeason(j,true);
          stage="rollback-rename-new";await fs.rename(j.file,p.rollback);
          await assertRecord(root,p.rollback,j.newRecord,newBytes,{trace:trace("rollback-new")});
          stage="rollback-move-workspace-sync";await syncDir(root,p.work);
          stage="rollback-move-season-sync";await syncDir(root,j.dir);
        }
        await assertRecord(root,p.backup,j.oldRecord,oldBytes,{trace:trace("rollback-restore-backup")});
        stage="rollback-guard-before-link";await guardSeason(j,true);
        stage="rollback-restore-live-link";await fs.link(p.backup,j.file); // 只占用空位，不覆盖任何陌生文件。
        await assertRecord(root,j.file,j.oldRecord,oldBytes,{trace:trace("rollback-restored-live")});
      }
      // 旧真实inode已在目标，移除仅自己创建且同inode的保留链接，原字节备份仍在中央清单。
      for(const f of j.phase==="intent"?[]:[p.backup,p.withdrawn]){
        stage="rollback-cleanup-guard";await guardSeason(j,true);
        stage="rollback-cleanup-stat";if(!await stat(f))continue;
        const held=await assertRecord(root,f,j.oldRecord,oldBytes,{trace:trace("rollback-cleanup-held")});
        const live=await assertRecord(root,j.file,j.oldRecord,oldBytes,{trace:trace("rollback-cleanup-live")});
        stage="rollback-cleanup-identity";need(held.stat.dev===live.stat.dev&&held.stat.ino===live.stat.ino);
        stage="rollback-cleanup-unlink";await fs.unlink(f);
      }
      if(j.phase!=="intent"){stage="rollback-workspace-sync";await syncDir(root,p.work);}
      stage="rollback-season-sync";await syncDir(root,j.dir);
      stage="rollback-state-sync";await syncDir(root,stateDir);
      await finishJournal(j,"rolled-back",undefined,trace("rollback"));return "rolled-back";
    }catch(error){reportFailure("archive_migration_recovery_pending",stage,error);throw error;}
  }
  async function recoverUnpublished(source,id,revision,guard){
    const k=keyOf(source,id),plan=recoveryPlans.get(k);
    if(!plan||plan.revision!==revision||Date.now()>plan.until)
      throw fail("BAD_INPUT","恢复诊断编号已失效，请重新核对");
    recoveryPlans.delete(k);
    if(diagnosticBusy||frozen||!guard())throw protect();
    const witness=await workspaceWitness(k);
    need(witness.fingerprint===plan.fingerprint&&Date.now()<=plan.until&&guard(witness.owner));
    await recover(witness.j,witness.rows,{...plan,guard,owner:witness.owner});
    return {status:"rolled-back"};
  }
  async function recoverOnLoad(rows){
    await loadPending();
    if(!Array.isArray(rows)&&pending.size){const error=protect();reportFailure("archive_migration_recovery_pending","startup-index-state",error);frozen=true;throw error;}
    // 先证明全部未完成事务的实际持久索引属于old/new两态，再允许普通启动规范化索引。
    try{
      v2.checkCommitted(rows);
      for(const j of v2.active.values())v2.state(j,rows);
      for(const j of pending.values())if(!v2.active.has(j.key))indexState(j,rows);
    }
    catch(error){reportFailure("archive_migration_recovery_pending","startup-index-state",error);frozen=true;throw protect();}
    for(const j of [...pending.values()]){
      // 生产 V2 禁止启动时进入旧工作目录，保留待核直到管理员主动核对。
      if(v2.active.has(j.key)||migrationMode==="v2")continue;
      try{await recover(j,rows);}
      catch{/* recover已安全记录具体失败阶段；仍保留该季保护。 */}
    }
  }
  async function apply(plan,save,guard){
    const t=plan.owner,k=keyOf(t.source,t.seriesId),oldRecord=t.archiveRecord;
    let stage="preflight-guard",original,j,p;
    const trace=prefix=>part=>{stage=prefix+"-"+part;};
    try{
      need(guard()&&!frozen&&!pending.has(k)&&legacyTaskFingerprint(t)===plan.signature&&equal(oldRecord,plan.oldRecord)&&
        !Object.hasOwn(t,"archiveList")&&Date.now()-plan.checkedAt>=0&&Date.now()-plan.checkedAt<=30000);
      await verifyFiles(t,trace("preflight-files"));
      original=await assertRecord(root,plan.file,oldRecord,plan.oldBytes,{links:1,trace:trace("preflight-live")});
      // 预检两个卷支持目录fsync；不支持的卷不开始迁移。
      stage="preflight-state-sync";await syncDir(root,stateDir);
      stage="preflight-season-sync";await syncDir(root,t.dir);
      stage="preflight-central";await ensureCentral();
      stage="preflight-journal-identity";
      j={version:1,key:k,txn:randomUUID(),phase:"intent",source:t.source,id:t.seriesId,ownerId:t.id,
        dir:t.dir,season:t.library.season,file:plan.file,signature:plan.signature,oldRecord:plan.oldRecord,
        folderIdentity:dirIdentity(await fs.lstat(t.dir)),
        oldBytes:plan.oldBytes.toString("base64"),newBytes:plan.newBytes.toString("base64"),newDigest:hash(plan.newBytes),
        roster:plan.roster,complete:plan.complete,updatedAt:plan.updatedAt};
      p=txPaths(j);
    }catch(error){reportFailure("archive_migration_apply_failed",stage,error);throw error;}
    let saved=false,witnessed=false;
    try{
      // 先有中央持久恢复清单，再进行任一季卷写入。
      pending.set(k,j);
      await persistJournal(j,undefined,trace("intent-journal"));
      witnessed=true;
      stage="workspace-season-guard";await guardSeason(j);
      stage="workspace-create";await fs.mkdir(p.work,{mode:0o700});
      stage="workspace-parent-sync";await syncDir(root,t.dir);
      stage="workspace-identity";const workspace={...j,phase:"workspace",workIdentity:dirIdentity(await fs.lstat(p.work))};
      await persistJournal(workspace,j,trace("workspace-journal"));j=workspace;
      stage="workspace-guard-before-backup";await guardSeason(j,true);
      // 原inode先独立fd fsync并重新核身份与链接数；新出现的外部链接不接管。
      await assertRecord(root,j.file,j.oldRecord,plan.oldBytes,{links:1,sync:true,trace:trace("backup-original")});
      const old=await exactSnapshot(j.file,maxArchive,j.oldRecord);
      need(old.bytes.equals(plan.oldBytes)&&old.precise.nlink===1n);
      need(guard()&&Date.now()-plan.checkedAt>=0&&Date.now()-plan.checkedAt<=30000);
      await guardSeason(j,true);
      stage="backup-link";await fs.link(j.file,p.backup);
      stage="backup-record-nlink";await settleChange(old,[j.file,p.backup],2n);
      await assertRecord(root,p.backup,j.oldRecord,plan.oldBytes,{links:2,trace:trace("backup-record")});
      await assertRecord(root,j.file,j.oldRecord,plan.oldBytes,{links:2,trace:trace("backup-live")});
      const staged=await writeExclusive(p.stage,plan.newBytes,original.stat.mode&0o777,trace("stage"));
      const rec={path:j.file,bytes:staged.size,modified:staged.mtimeMs,digest:j.newDigest,dev:staged.dev,ino:staged.ino,
        complete:j.complete,lastVerifiedAt:j.roster.at,updatedAt:j.updatedAt,migrationTxn:j.txn};
      await assertRecord(root,p.stage,rec,plan.newBytes,{links:1,trace:trace("stage-record")});
      stage="stage-workspace-sync";await syncDir(root,p.work);
      stage="stage-season-sync";await syncDir(root,t.dir);
      const prepared={...j,phase:"prepared",newRecord:rec};
      await persistJournal(prepared,j,trace("prepared-journal"));j=prepared;
      stage="prepared-guard";need(guard()&&Date.now()-plan.checkedAt>=0&&Date.now()-plan.checkedAt<=30000&&legacyTaskFingerprint(t)===plan.signature);
      await verifyFiles(t,trace("prepared-files"));
      await assertRecord(root,j.file,j.oldRecord,plan.oldBytes,{links:2,trace:trace("prepared-live")});
      await assertRecord(root,p.backup,j.oldRecord,plan.oldBytes,{links:2,trace:trace("prepared-backup")});
      stage="withdrawn-absence";need(!(await stat(p.withdrawn)));
      stage="withdrawn-guard";await guardSeason(j,true);
      stage="withdrawn-expiry";need(guard()&&Date.now()-plan.checkedAt>=0&&Date.now()-plan.checkedAt<=30000);
      const prior=await exactSnapshot(j.file,maxArchive,j.oldRecord);
      need(prior.bytes.equals(plan.oldBytes)&&sameExactInode(old.precise,prior.precise)&&prior.precise.nlink===2n);
      need(guard()&&Date.now()-plan.checkedAt>=0&&Date.now()-plan.checkedAt<=30000);
      await guardSeason(j,true);need(!(await stat(p.withdrawn)));
      stage="withdrawn-rename";await fs.rename(j.file,p.withdrawn);
      stage="withdrawn-settle";await settleChange(prior,[p.withdrawn,p.backup],2n);
      await assertRecord(root,p.withdrawn,j.oldRecord,plan.oldBytes,{links:2,trace:trace("withdrawn-record")});
      await assertRecord(root,p.backup,j.oldRecord,plan.oldBytes,{links:2,trace:trace("withdrawn-backup")});
      stage="withdrawn-workspace-sync";await syncDir(root,p.work);
      stage="withdrawn-season-sync";await syncDir(root,t.dir);
      stage="publish-guard";await guardSeason(j,true);
      await assertRecord(root,p.stage,rec,plan.newBytes,{links:1,trace:trace("publish-stage")});
      const stagedProof=await exactSnapshot(p.stage,maxArchive,rec);
      need(stagedProof.bytes.equals(plan.newBytes)&&stagedProof.precise.nlink===1n);
      await guardSeason(j,true);need(guard()&&Date.now()-plan.checkedAt>=0&&Date.now()-plan.checkedAt<=30000);
      stage="publish-link";await fs.link(p.stage,j.file);
      stage="publish-settle";await settleChange(stagedProof,[j.file,p.stage],2n);
      await assertRecord(root,j.file,rec,plan.newBytes,{links:2,trace:trace("publish-live")});
      await assertRecord(root,p.stage,rec,plan.newBytes,{links:2,trace:trace("publish-stage-linked")});
      stage="publish-season-sync";await syncDir(root,t.dir);
      stage="publish-cleanup-guard";await guardSeason(j,true);
      const published=await exactSnapshot(j.file,maxArchive,rec);
      need(published.bytes.equals(plan.newBytes)&&sameExactInode(stagedProof.precise,published.precise)&&
        published.precise.nlink===2n&&exactFile(published.precise,await fs.lstat(p.stage,{bigint:true})));
      stage="publish-stage-unlink";await fs.unlink(p.stage);
      stage="publish-single-settle";await settleChange(published,[j.file],1n);
      stage="publish-workspace-sync";await syncDir(root,p.work);
      stage="publish-final-season-sync";await syncDir(root,t.dir);
      // 严格保存实际取得写盘槽后再次验现场；目录发布/排队等待均可能耗尽证据时限。
      // 未验证前不改任何内存登记，其他任务的保存不能意外带入该版本。
      const allowed=(registered=false)=>guard(registered)&&!frozen&&legacyTaskFingerprint(t)===plan.signature&&
        (registered?(t.archiveRecord===rec&&t.archiveList===j.roster):
          (equal(t.archiveRecord,plan.oldRecord)&&!Object.hasOwn(t,"archiveList")))&&
        Date.now()-plan.checkedAt>=0&&Date.now()-plan.checkedAt<=30000;
      const rollback=()=>{if(t.archiveRecord===rec)t.archiveRecord=oldRecord;if(t.archiveList===j.roster)delete t.archiveList;};
      const verifyCommit=async registered=>{
        const prefix=registered?"commit-pre-rename":"commit-preflight";
        stage=prefix+"-guard";need(allowed(registered));
        await verifyFiles(t,trace(prefix+"-files"));
        stage=prefix+"-season-guard";await guardSeason(j,true);
        await assertRecord(root,p.backup,j.oldRecord,plan.oldBytes,{links:2,trace:trace(prefix+"-backup")});
        await assertRecord(root,p.withdrawn,j.oldRecord,plan.oldBytes,{links:2,trace:trace(prefix+"-withdrawn")});
        stage=prefix+"-stage-absence";need(!(await stat(p.stage)));
        await assertRecord(root,j.file,rec,plan.newBytes,{links:1,trace:trace(prefix+"-live")});
        stage=prefix+"-final-guard";need(allowed(registered));
      };
      const critical={prepare:()=>verifyCommit(false),apply:()=>{
        // 与写盘快照的同步序列化之间没有await；不允许过期/保护变更后的登记。
        stage="commit-apply-guard";need(allowed());t.archiveRecord=rec;t.archiveList=j.roster;
        stage="commit-index-temp";
      },
      // 索引tmp写入和刷盘也消耗时间；rename前再次核验。
      beforeRename:()=>verifyCommit(true),assertRename:()=>{stage="commit-index-rename-guard";need(allowed(true));stage="commit-index-rename-or-sync";},
      verifyFailure:async()=>{
        const state=findOwner(j,await readIndex());
        if(equal(state.archiveRecord,j.oldRecord)&&!Object.hasOwn(state,"archiveList"))return "old";
        if(equal(state.archiveRecord,j.newRecord)&&equal(state.archiveList,j.roster))return "new";
        return "unknown";
      }};
      stage="commit-wait-save";
      try{await save(rollback,critical);saved=true;}
      catch(error){if(!frozen)rollback();throw error;}
      stage="commit-state-sync";await syncDir(root,stateDir);
      stage="commit-index-verify";const indexOwner=findOwner(j,await readIndex());
      need(equal(indexOwner.archiveRecord,j.newRecord)&&equal(indexOwner.archiveList,j.roster));
      await assertRecord(root,j.file,rec,plan.newBytes,{links:1,trace:trace("commit-live")});
      await assertRecord(root,p.backup,j.oldRecord,plan.oldBytes,{links:2,trace:trace("commit-backup")});
      await assertRecord(root,p.withdrawn,j.oldRecord,plan.oldBytes,{links:2,trace:trace("commit-withdrawn")});
      await finishJournal(j,"committed",undefined,trace("commit"));
    }catch(error){
      // 记录实际原失败位置，不让恢复中的异常/通用保护错误覆盖故障分类。
      reportFailure("archive_migration_apply_failed",stage,error);
      // rename后父目录同步失败或持久索引结果不明确：禁止下一次全局save覆盖。
      if(saved||frozen){frozen=true;throw protect();}
      if(!witnessed){
        // 若中央清单未能可靠持久化，不曾改季卷，保留不确定清单并保护索引。
        frozen=true;throw protect();
      }
      let recoverStage="rollback-index-read",recoverInvoked=false;
      try{
        const persisted=await readIndex();
        recoverStage="rollback-index-owner";const o=findOwner(j,persisted);
        recoverStage="rollback-index-state";
        if(equal(o.archiveRecord,j.newRecord)&&equal(o.archiveList,j.roster)){frozen=true;throw protect();}
        // 若准备态写入中断，按实际中央清单而不仅是内存阶段恢复。
        recoverStage="rollback-journal-read";const actual=JSON.parse((await stableFile(root,pendingPath(k),maxJournal)).bytes);
        recoverStage="rollback-journal-validate";validJournal(actual,k);pending.set(k,actual);
        recoverInvoked=true;await recover(actual,persisted);
      }catch(recoveryError){if(!recoverInvoked)reportFailure("archive_migration_recovery_pending",recoverStage,recoveryError);}
      throw error;
    }
    return {status:"migrated",rows:j.roster.rows.length,total:j.roster.total,complete:j.complete,completionEvidence:j.roster.completionEvidence};
  }
  return {v2,loadPending,recoverOnLoad,apply,diagnose,recoverUnpublished,blocked,blockedKey,syncIndex:()=>syncDir(root,stateDir),
    get frozen(){return frozen;},get pendingCount(){return new Set([...pending.keys(),...v2.active.keys()]).size;},
    freeze(){frozen=true;}};
}
