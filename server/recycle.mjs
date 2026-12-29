// 回收账本和自动补集排除同时提交。媒体对象只在原卷内移动，恢复按原任务身份排他发布。
import fs from 'node:fs/promises';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {checkPath} from './library.mjs';
import {verifySeasonFile} from './season-files.mjs';
import {seasonFileName,collectSeasonFiles,checkSeasonOwners,checkRegistration,
  attachSeasonFiles,detachSeasonFiles} from './recycle-season-files.mjs';
import {displayRatings} from './display-ratings.mjs';
import {fail} from './errors.mjs';

const GiB=1024**3,day=86400000,folder='.aikan-recycle';
const noAccess=()=>{throw fail('PROTECTED','需要重新确认回收区权限');};
const bad=message=>{throw fail('BAD_INPUT',message);};
const changed=()=>bad('文件、目录或回收凭据已变化，请重新核对');
const busy=()=>{throw fail('BUSY','回收区正在处理其他操作，请稍后再试');};
const idPattern=/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/;
const checksum=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const pickFile=(file)=>typeof file==='string'&&path.basename(file)===file&&/\.mp4$/i.test(file);
const signature=st=>[st.dev,st.ino,st.size,st.mtimeNs,st.birthtimeNs].join(':');
const identity=st=>[st.dev,st.ino].join(':');
const pending=new Set(['moving','restoring','purging','held']);
const stat=file=>fs.lstat(file,{bigint:true}).catch(err=>{
  if(err.code==='ENOENT')return null;
  throw err;
});
async function safeDir(root,dir,expected){
  await checkPath(root,dir);
  const st=await stat(dir);
  if(!st?.isDirectory()||expected&&identity(st)!==expected)changed();
  return identity(st);
}
async function syncDir(dir,expected){
  const handle=await fs.open(dir,fs.constants.O_RDONLY|fs.constants.O_DIRECTORY|fs.constants.O_NOFOLLOW);
  try{
    if(identity(await handle.stat({bigint:true}))!==expected)changed();
    await handle.sync();
  }finally{await handle.close();}
}
async function version(file,info,nlink=1,stable=true){
  const st=await stat(file);
  if(!st?.isFile()||st.size<=0n||st.nlink!==BigInt(nlink)||info&&
    (signature(st)!==info.version||stable&&String(st.ctimeNs)!==info.change))changed();
  return st;
}
// 大文件分块读取。改名会改变 ctime，发起前的内容摘要用于区分中断与同名替换。
async function proof(file,info,stable=true,links=1){
  const st=await version(file,info,links,stable);
  const fd=await fs.open(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);
  try{
    const current=()=>({version:signature(st),change:String(st.ctimeNs)});
    const digest=createHash('sha256');
    const guard=async()=>{
      const actual=await fd.stat({bigint:true});
      if(actual.ctimeNs!==st.ctimeNs||signature(actual)!==signature(st)||actual.nlink!==BigInt(links))changed();
    };
    await guard();
    for await(const part of fd.createReadStream({autoClose:false}))digest.update(part);
    await guard();
    await version(file,current(),links);
    const hash=digest.digest('hex');
    if(info?.hash&&info.hash!==hash)changed();
    return {...current(),hash};
  }finally{await fd.close();}
}
function immutable(row){
  return [row.id,row.volume,row.created,row.expires,row.uid,row.source,row.seriesId,row.state,row.payload];
}
const marker=record=>'recycle-'+record.id;
const total=rows=>rows.reduce((n,r)=>n+r.bytes,0);
const key=(s,id,ep)=>JSON.stringify(['clean',s,id,ep]);
function decode(row){
  if(!row||!idPattern.test(row.id)||row.digest!==checksum(immutable(row)))changed();
  const data=JSON.parse(row.payload);
  if(!Array.isArray(data.files)||!data.files.length||!data.files.every(f=>(f.asset?seasonFileName(f,data):pickFile(f.name))&&idPattern.test(f.object)&&f.proof?.hash?.length===64))changed();
  return {...row,...data};
}
const rootOf=(task,downloads)=>task.library?.root||downloads.rootDir;
const configId=root=>checksum(root).slice(0,32);
const configKey=volume=>checksum([volume.id,volume.root,volume.identity,volume.bin,volume.revision,volume.days,
  volume.limitGiB,volume.enabled,volume.automatic]);
// 账号制下回收条目仍归原成员。网站升级前的 uid=0 记录仅归主管理员。
const visibleTo=(user,fn)=>row=>(!user.accounts||row.uid===user.uid||row.uid===0&&user.primary===true)&&
  (!user.permit||user.permit(row.source))&&
  (user.adult||!row.adult&&!fn?.(row.source+'|'+row.seriesId));

export function createRecycle({db,dataDir,downloads,knownMature,flag,protectedSeason,checking,checkpoint,now=Date.now}){
  db.exec(`
    CREATE TABLE IF NOT EXISTS offline_recycle_volumes(
      id TEXT PRIMARY KEY,root TEXT UNIQUE NOT NULL,identity TEXT NOT NULL,bin TEXT NOT NULL,revision TEXT NOT NULL,
      days INTEGER NOT NULL,limitGiB INTEGER NOT NULL,enabled INTEGER NOT NULL,automatic INTEGER NOT NULL,digest TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS offline_recycle_records(
      id TEXT PRIMARY KEY,volume TEXT REFERENCES offline_recycle_volumes(id),created INTEGER,expires INTEGER,uid INTEGER,
      source TEXT,seriesId TEXT,state TEXT,payload TEXT NOT NULL,digest TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS recycle_status ON offline_recycle_records(volume,state);
  `);
  const getVolume=db.prepare('SELECT * FROM offline_recycle_volumes WHERE id=?');
  const volumes=db.prepare('SELECT * FROM offline_recycle_volumes');
  const get=db.prepare('SELECT * FROM offline_recycle_records WHERE id=?');
  const active=db.prepare("SELECT * FROM offline_recycle_records WHERE state NOT IN ('restored','purged') ORDER BY created DESC,rowid DESC");
  const retained=db.prepare("SELECT 1 FROM offline_recycle_records WHERE source=? AND seriesId=? AND state NOT IN ('restored','purged') LIMIT 1");
  const hasEntries=(source,id)=>!!retained.get(source,id);
  // 旧版永久清空后任务仍可能带原回收号。只有账本、任务和对象均匹配时才视为已结清。
  function unresolved(task){
    const verified=new Map();
    function purged(id,ep){
      if(typeof id!=='string'||!idPattern.test(id))return false;
      if(!verified.has(id)){
        const row=get.get(id);
        if(!row||row.state!=='purged'||row.source!==task.source||row.seriesId!==task.seriesId)return false;
        let record;
        try{record=decode(row);}catch{return false;}
        const owned=record.files.filter(f=>!f.asset&&f.task===task.id);
        verified.set(id,new Set(owned.map(f=>f.movie?null:f.ep)));
      }
      return verified.get(id).has(ep);
    }
    if(task.recycledMovie&&!purged(task.recycledMovie,null))return true;
    if(task.merged?.recycled&&!purged(task.merged.recycled,null))return true;
    return task.episodes.some(e=>e.recycled&&(!e.epId||!purged(e.recycled,e.epId)));
  }
  const unfinished=db.prepare("SELECT 1 FROM offline_recycle_records WHERE volume=? AND state IN ('moving','restoring','purging','held')");
  const insert=db.prepare('INSERT INTO offline_recycle_records VALUES(?,?,?,?,?,?,?,?,?,?)');
  const update=db.prepare('UPDATE offline_recycle_records SET state=?,payload=?,digest=? WHERE id=? AND digest=?');
  const oldFlag=db.prepare('SELECT value FROM offline_state WHERE k=?');
  const addFlag=db.prepare('INSERT INTO offline_state VALUES(?,?)');
  const delFlag=db.prepare('DELETE FROM offline_state WHERE k=? AND value=?');
  const plans=new Map();
  let locked=false,stopped=false,timer;
  async function serial(fn){
    if(locked||stopped)busy();
    locked=true;
    try{return await fn();}finally{locked=false;}
  }
  function authorized(user,owner=false){
    if(!user||owner&&(user.admin!==true||user.accounts&&!user.primary)||user.valid?.(owner)===false)noAccess();
    if(stopped||downloads.migrationStatus?.().frozen)busy();
  }
  function roots(){
    return new Set([downloads.rootDir,...(downloads.shelfTasks?.()||[]).map(t=>t.library?.root),
      ...volumes.all().map(v=>v.root)].filter(Boolean));
  }
  function config(id){
    const v=getVolume.get(id);
    if(v&&(v.digest!==configKey(v)||v.id!==configId(v.root)))changed();
    return v;
  }
  async function directory(v,record){
    const root=v.root,bin=path.join(root,folder);
    if(!v.identity||!v.bin)changed();
    await safeDir(dataDir,root,v.identity);
    await safeDir(root,bin,v.bin);
    if(v.bin.split(':')[0]!==v.identity.split(':')[0])changed();
    if(!record)return bin;
    const dst=path.join(bin,record.id);
    await safeDir(bin,dst,record.area);
    return dst;
  }
  function requireFlags(record){
    for(const ep of record.exclusions)if(oldFlag.get(key(record.source,record.seriesId,ep))?.value!==JSON.stringify(marker(record)))
      bad('分集排除已变化，不能恢复到旧版本');
  }
  function save(record,state,{first=false,remove=[]}={}){
    const {id,volume,created,expires,uid,source,seriesId}=record;
    const payload=JSON.stringify({files:record.files,seasonFiles:record.seasonFiles,area:record.area,exclusions:record.exclusions,title:record.title,season:record.season,
      adult:record.adult,phase:record.phase,groupId:record.groupId,receipt:record.receipt,settled:record.settled,reason:record.reason});
    const digest=checksum(immutable({...record,state,payload}));
    const keys=[];
    db.exec('SAVEPOINT ak_recycle');
    try{
      if(first){
        insert.run(id,volume,created,expires,uid,source,seriesId,state,payload,digest);
        for(const ep of record.exclusions){
          const k=key(source,seriesId,ep);
          addFlag.run(k,JSON.stringify(marker(record)));
          keys.push([k,marker(record)]);
        }
      }else{
        if(!update.run(state,payload,digest,id,record.digest).changes)changed();
        for(const ep of remove){
          const k=key(source,seriesId,ep);
          if(!delFlag.run(k,JSON.stringify(marker(record))).changes)changed();
          keys.push([k,null]);
        }
      }
      db.exec('RELEASE ak_recycle');
    }catch(error){
      db.exec('ROLLBACK TO ak_recycle; RELEASE ak_recycle');throw error;
    }
    for(const [k,v] of keys)flag(k,v);
    Object.assign(record,{state,digest});
  }
  async function settings(data,user){
    authorized(user,true);
    const {volume:id,revision,enabled,days,limitGiB,automatic}=data;
    const root=[...roots()].find(p=>configId(p)===id);
    if(!root||![enabled,automatic].every(v=>typeof v==='boolean')||!Number.isInteger(days)||days<1||days>365||
       !Number.isInteger(limitGiB)||limitGiB<1||limitGiB>10240)bad('回收设置无效，请核对目标卷、容量和保留天数');
    if(automatic&&(!enabled||data.authorizeExpiry!==true))noAccess();
    const prev=config(id);
    if((prev?.revision||'')!==revision)changed();
    const bin=path.join(root,folder);
    const proof=await safeDir(dataDir,root,prev?.identity);
    const next={id,root,identity:proof,days,limitGiB,enabled:+enabled,automatic:+automatic,revision:randomUUID()};
    authorized(user,true);
    if(prev)await directory(prev);
    else{
      if(!enabled||await stat(bin))bad('回收目录已存在或未确认，不能接管已有文件');
      await fs.mkdir(bin,{mode:0o700});
      await syncDir(root,proof);
    }
    next.bin=await safeDir(root,bin,prev?.bin);
    await directory(next);
    authorized(user,true);
    db.prepare(`INSERT INTO offline_recycle_volumes VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
        days=excluded.days,limitGiB=excluded.limitGiB,enabled=excluded.enabled,automatic=excluded.automatic,
        revision=excluded.revision,digest=excluded.digest`).run(id,root,proof,next.bin,next.revision,days,limitGiB,+enabled,+automatic,configKey(next));
    return {ok:true};
  }
  const marked=()=>displayRatings(downloads.shelfTasks?.()||[],knownMature);
  function publicRow(record){
    return {id:record.id,volume:record.volume,title:record.title,created:record.created,expires:record.expires,
      state:record.state,season:record.season,source:record.source,seriesId:record.seriesId,
      count:record.files.length,bytes:total(record.files),expired:record.expires<=now(),reason:record.reason||''};
  }
  async function list(user){
    const visible=visibleTo(user,marked().has),items=[],groups=[];
    const rows=active.all().map(decode);
    for(const r of rows)if(visible(r))items.push(publicRow(r));
    for(const root of roots()){
      const id=configId(root),v=config(id);
      const members=rows.filter(r=>r.volume===id),shown=members.filter(visible);
      let unavailable=false,free=null;
      try{
        if(v)await directory(v);else await safeDir(dataDir,root);
        const data=await fs.statfs(root);
        free=data.bavail*data.bsize;
      }catch{unavailable=true;}
      groups.push({id,name:path.basename(root),current:root===downloads.rootDir,free,unavailable,
        revision:v?.revision||'',enabled:!!v?.enabled,automatic:!!v?.automatic,days:v?.days||7,limitGiB:v?.limitGiB||20,
        bytes:total(shown.flatMap(r=>r.files)),pending:shown.some(r=>pending.has(r.state))});
    }
    authorized(user);
    return {ok:true,volumes:groups,items};
  }
  function blocked(task){
    const root=rootOf(task,downloads);
    return !!(root&&config(configId(root))||task.dir&&volumes.all().some(v=>task.dir.startsWith(v.root+path.sep)));
  }
  async function capacity(v,bytes){
    if(!v?.enabled)bad('本卷回收已暂停，请先恢复回收设置');
    if(unfinished.get(v.id))bad('回收记录待核对，已暂停接收和清理');
    await directory(v);
    const same=new Set(volumes.all().filter(row=>row.identity.split(':')[0]===v.identity.split(':')[0]).map(v=>v.id));
    const used=total(active.all().filter(r=>same.has(r.volume)).flatMap(r=>decode(r).files));
    if(used+bytes>v.limitGiB*GiB)bad('回收区容量不足，未移除任何新文件');
    const free=await fs.statfs(v.root);
    if(free.bavail*free.bsize<1024*1024)bad('同卷可用空间不足，已停止接收');
  }
  async function previewMove(videos,extra=[]){
    const rows=[...videos,...extra.map(r=>({...r}))];
    if(!rows.length)return;
    const byTask=new Map((downloads.shelfTasks?.()||[]).map(t=>[t.id,t]));
    const targets=new Set(rows.map(r=>rootOf(byTask.get(r.task)||{},downloads)));
    const enabled=[...targets].filter(v=>v&&config(configId(v)));
    if(!enabled.length){
      if(rows.some(r=>volumes.all().some(v=>r.file.startsWith(v.root+path.sep))))changed();
      // 老配置按原来的确认流程工作。账本缺失或切换卷时不退回直接删除。
      for(const root of targets)if(root&&await stat(path.join(root,folder)))bad('回收区身份未知，暂停移除');
      return;
    }
    if(targets.size!==1)bad('请分卷选择移除范围，回收区不能跨卷移动');
    const v=config(configId(enabled[0]));
    await capacity(v,total(rows));
    for(const r of rows){
      const dir=path.dirname(r.file);
      if(dir===v.root||dir.startsWith(path.join(v.root,folder)+path.sep))changed();
      const d=await safeDir(v.root,dir);
      const st=await version(r.file);
      if(d.split(':')[0]!==v.identity.split(':')[0]||String(st.dev)!==v.identity.split(':')[0])bad('文件不在回收区所在卷');
      r.recycleDir=d;r.recycleVersion={version:signature(st),change:String(st.ctimeNs)};
    }
    return {volume:v.id,revision:v.revision,days:v.days,released:0};
  }
  function requireCheckpoint(result){
    if(result?.pending)throw fail('PROTECTED','备份检查点尚未通过核验，已保留本季文件');
  }
  function guard(record){
    if(stopped||downloads.hasPendingOrder?.(record.source,record.seriesId)||downloads.migrationBlocked?.(record.source,record.seriesId)||
      downloads.migrationStatus?.().frozen||checking(record.source,record.seriesId)||protectedSeason(record.source,record.seriesId))
      bad('本季受保护、资料待核或正在处理，请稍后再试');
  }
  function taskOwner(tasks,f){return tasks.find(t=>t.id===f.task);}
  function candidate(owner,f){return f.movie?owner?.merged:owner?.episodes.find(e=>e.epId===f.ep&&!e.superseded);}
  function requireOwner(v,r,tasks,f,original=false){
    const owner=taskOwner(tasks,f);
    if(f.asset){
      if(!owner||!seasonFileName(f,r)||rootOf(owner,downloads)!==v.root)changed();
      checkRegistration(f,tasks,r.state==='stored');
      return;
    }
    if(!owner&&f.independent&&!original){
      if(!tasks.some(t=>!t.mergeOnly&&t.dir===f.dir&&t.source===r.source&&t.seriesId===r.seriesId))changed();
      return;
    }
    if(!owner||owner.dir!==f.dir||owner.source!==r.source||owner.seriesId!==r.seriesId||
      rootOf(owner,downloads)!==v.root||(owner.library?.groupId||'')!==r.groupId||(owner.library?.season||1)!==r.season)changed();
    const ep=candidate(owner,f);
    if(f.movie&&!original&&ep?.status==='none'&&owner.recycledMovie===r.id)return;
    if(!ep||ep.status!=='done'||ep.bytes!==f.bytes||ep.modified!==f.modified)changed();
    if(!f.movie&&(ep.index!==f.index||ep.number!==f.number||ep.inMerged))changed();
    if(ep.file!==f.name&&(original||ep.file||ep.recycled!==r.id))changed();
  }
  async function locations(v,r,f){
    const area=await directory(v,r);
    await safeDir(v.root,f.dir,f.dirIdentity);
    const file=path.join(area,f.object);
    return {src:path.join(f.dir,f.name),dst:file+(f.staged?'.hold':'.asset'),retired:file+(f.staged?'.asset':'.hold'),area};
  }
  function detach(r,files,lock){
    detachSeasonFiles(r,files,lock.tasks);
    for(const f of files){
      if(f.asset)continue;
      const owner=taskOwner(lock.tasks,f);
      if(f.movie){
        if(owner&&owner.merged?.status==='done'){
          lock.clearMerged(owner);
          if(!f.independent)owner.recycledMovie=r.id;
        }
      }else{
        const ep=candidate(owner,f);ep.file='';ep.recycled=r.id;
      }
    }
  }
  function attach(r,files,lock,complete=true){
    attachSeasonFiles(r,files,lock.tasks,complete);
    for(const f of files){
      if(f.asset)continue;
      const owner=taskOwner(lock.tasks,f);
      if(f.movie){
        if(f.independent&&!owner)lock.restoreMerged(f.independent);
        else if(owner){
          owner.merged=f.movie;
          delete owner.recycledMovie;
          for(const id of f.inMerged){
            const ep=owner.episodes.find(e=>e.epId===id&&!e.superseded);
            if(!ep)changed();
            ep.inMerged=true;
          }
        }
      }else{
        const ep=candidate(owner,f);ep.file=f.name;delete ep.recycled;
      }
    }
  }
  async function index(lock,record){
    await lock.save();
    if(record.seasonFiles)return;
    const primary=lock.tasks.find(t=>!t.mergeOnly);
    if(primary&&downloads.syncArchive)await downloads.syncArchive(primary);
  }
  async function move(v,rows,lock,uid,user,assets){
    const owner=rows[0]?.owner||lock.tasks.find(t=>!t.mergeOnly),created=now();
    if(!owner||!rows.length&&!assets?.files?.length)changed();
    const record={id:randomUUID(),volume:v.id,created,expires:created+v.days*day,uid,source:owner.source,seriesId:owner.seriesId,
      groupId:owner.library?.groupId||'',title:owner.title,season:owner.library?.season||1,adult:marked().has(owner.source+'|'+owner.seriesId),
      phase:'moving',files:[],exclusions:[]};
    guard(record);
    await capacity(v,total(rows.map(ref=>ref.row))+total(assets?.files||[]));
    const provisional=new Set();
    for(const {row,owner:t,ep} of rows){
      const f={task:t.id,name:ep.file,dir:t.dir,dirIdentity:row.recycleDir,ep:row.ep,number:ep.number,index:ep.index,
        object:randomUUID(),bytes:ep.bytes,modified:ep.modified,proof:await proof(row.file,row.recycleVersion)};
      if(row.covered){
        f.movie=structuredClone(ep);
        f.covered=row.covered;
        f.inMerged=t.episodes.filter(e=>e.inMerged).map(e=>e.epId);
        if(t.mergeOnly)f.independent=structuredClone(downloads.shelfTasks().find(row=>row.id===t.id));
      }
      requireOwner(v,record,lock.tasks,f,true);
      for(const id of row.covered||[row.ep])if(!oldFlag.get(key(record.source,record.seriesId,id)))provisional.add(id);
      record.files.push(f);
    }
    if(assets){
      collectSeasonFiles(record,lock.tasks,assets);
      checkSeasonOwners(record,lock.tasks,downloads.shelfTasks());
      // 先对全部资料进行核验。预览后有任一替换或链接变化时，不移动首个视频。
      const attachments=record.files.slice(rows.length);
      for(const [i,f] of attachments.entries()){
        const row=assets.files[i];
        if(f.dir===v.root||f.dir.startsWith(path.join(v.root,folder)+path.sep))changed();
        await safeDir(v.root,f.dir,f.dirIdentity);
        await verifySeasonFile(dataDir,row);
        f.proof=await proof(row.file);
        if(f.proof.hash!==row.digest||f.proof.version.split(':')[0]!==v.identity.split(':')[0])changed();
        f.object=randomUUID();
        requireOwner(v,record,lock.tasks,f,true);
      }
    }
    record.exclusions=[...provisional];
    const bin=await directory(v);
    await fs.mkdir(path.join(bin,record.id),{mode:0o700});
    record.area=await safeDir(bin,path.join(bin,record.id));
    await syncDir(bin,v.bin);
    guard(record);authorized(user);lock.skipCleanup();
    save(record,'moving',{first:true});
    for(const f of record.files){
      const {src,dst,area}=await locations(v,record,f);
      await version(src,f.proof);
      if(await stat(dst))changed();
      guard(record);authorized(user);
      await fs.rename(src,dst);
      await syncDir(f.dir,f.dirIdentity);
      await syncDir(area,record.area);
      const st=await version(dst,f.proof,1,false);
      f.proof.change=String(st.ctimeNs);
    }
    requireFlags(record);
    detach(record,record.files,lock);
    await index(lock,record);
    record.receipt=now();
    save(record,'stored');
    return rows.length;
  }
  async function checkBatch(v,record,lock,kind,hash=false){
    if(kind==='review'){
      if(!pending.has(record.state))changed();
      return reconcileOne(record,lock,null,true);
    }
    if(record.state!=='stored'||unfinished.get(v.id))bad('回收记录待核对，已保留文件');
    guard(record);
    if(kind==='restore'){
      requireFlags(record);
      if(record.seasonFiles)checkSeasonOwners(record,lock.tasks,downloads.shelfTasks());
    }
    for(const f of record.files){
      const {src,dst}=await locations(v,record,f);
      if(kind==='restore'){
        requireOwner(v,record,lock.tasks,f);
        if(await stat(src))bad('原位置已有同名文件，未覆盖');
        if(f.movie&&lock.tasks.some(t=>t.merged?.status==='done')||
          !f.movie&&!f.asset&&lock.tasks.some(t=>!t.mergeOnly&&t.episodes.some(e=>e.epId===f.ep&&e.file&&!e.superseded&&e.status==='done')))
          bad('已有其他版本，未覆盖');
      }
      if(hash)await proof(dst,f.proof);else await version(dst,f.proof);
    }
  }
  let otherMember;
  function memberRecord(user,row,kind){
    if(!user.accounts)return;
    if(kind!=='restore')authorized(user,true);
    if(kind!=='restore')return;
    // 成员清空或移出片单之后，仍能恢复自己的回收条目；其他人已接管该季时不合并覆盖。
    if(!user.library?.allowed(user.uid))noAccess();
    otherMember??=db.prepare('SELECT 1 FROM account_library WHERE source=? AND series=? AND uid!=? LIMIT 1');
    if(otherMember.get(row.source,row.seriesId,user.uid))noAccess();
  }
  async function preview(data,user){
    const {kind,ids}=data;
    if(!['restore','purge','review'].includes(kind)||!Array.isArray(ids)||!ids.length||ids.length>1000||
      new Set(ids).size!==ids.length||ids.some(id=>typeof id!=='string'||!idPattern.test(id)))bad('请先选择回收记录');
    authorized(user,kind==='purge');
    const rows=[],versions=[],visible=visibleTo(user,marked().has);
    let count=0,bytes=0;
    for(const id of ids){
      const r=decode(get.get(id));
      if(!visible(r))noAccess();
      memberRecord(user,r,kind);
      const v=config(r.volume);
      await downloads.withOfflineLock(r.source,r.seriesId,lock=>checkBatch(v,r,lock,kind),{skipClean:true});
      versions.push([r.id,r.digest,v.revision]);
      rows.push({...publicRow(r),names:r.files.map(f=>f.name)});
      bytes+=total(r.files);count+=r.files.length;
    }
    authorized(user,kind==='purge');
    if(rows.some(row=>user.permit&&!user.permit(row.source)))noAccess();
    const token=randomUUID();
    while(plans.size>30)plans.delete(plans.keys().next().value);
    plans.set(token,{uid:user.uid,accounts:!!user.accounts,kind,versions,validUntil:now()+120000});
    return {ok:true,token,kind,count,bytes,items:rows};
  }
  // 链接是排他创建，已存在时原文件和回收对象均不变。NAS 可能延迟刷新 nlink，
  // 只等待同一对象的 1→2 或 2→1 变化，身份或版本变化立即停止。
  async function afterLink(file,info,expected){
    for(const ms of [0,12,25,45,90]){
      if(ms)await delay(ms);
      const st=await stat(file);
      if(!st?.isFile()||signature(st)!==info.version||![1n,2n].includes(st.nlink))changed();
      if(Number(st.nlink)===expected)return st;
    }
    changed();
  }
  // 永久释放前，把原对象移到本交易的专用暂存位，再核对一次。
  // 若出现第三方新文件或事务中断，只保留现场，绝不清除未知对象。
  async function retire(v,r,f,user,restore){
    const {src,dst,area,retired}=await locations(v,r,f);
    if(await stat(retired))changed();
    await version(dst,f.proof,restore?2:1,!restore);
    guard(r);authorized(user,!restore);
    await fs.rename(dst,retired);
    await syncDir(area,r.area);
    if(restore){
      await version(src,f.proof,2,false);
      requireFlags(r);
    }
    await version(retired,f.proof,restore?2:1,false);
    guard(r);authorized(user,!restore);
    await fs.unlink(retired);
    await syncDir(area,r.area);
    if(restore)await afterLink(src,f.proof,1);
  }
  // 回收期保留空季目录的原始身份供排他恢复，只有永久释放后才尝试删除空目录。
  async function removeEmptySeason(v,r,lock,user){
    if(!r.seasonFiles?.folders.length||!user)return;
    const group=r.seasonFiles;
    for(const {dir,dirId}of group.folders){
      if(dir!==group.dir||dir===group.seriesDir||dir===v.root||!dirId)continue;
      try{
        checkSeasonOwners(r,lock.tasks,downloads.shelfTasks());
        if(active.all().some(row=>decode(row).files.some(f=>f.dir===dir)))continue;
        if(lock.tasks.some(t=>!t.mergeOnly&&!t.seasonFilesRemoved))continue;
        await safeDir(v.root,dir,dirId);
        if((await fs.readdir(dir)).length)continue;
        await safeDir(v.root,dir,dirId);
        guard(r);authorized(user,true);
        await fs.rmdir(dir);
      }catch{/* 目录不稳定或用户新建了文件时，保留该目录。 */}
    }
  }
  async function applyOne(v,r,kind,lock,user){
    if(kind==='review')return reconcileOne(r,lock,user);
    await checkBatch(v,r,lock,kind,true);
    const restore=kind==='restore';
    authorized(user,!restore);guard(r);
    lock.skipCleanup();
    r.phase=restore?'restoring':'purging';
    save(r,r.phase);
    for(const f of r.files){
      const {src,dst,area}=await locations(v,r,f);
      await version(dst,f.proof);
      guard(r);authorized(user,!restore);
      if(restore){
        requireFlags(r);requireOwner(v,r,lock.tasks,f);
        await fs.link(dst,src);
        await syncDir(f.dir,f.dirIdentity);
        await afterLink(src,f.proof,2);
        await afterLink(dst,f.proof,2);
      }
      await safeDir(v.root,area,r.area);
      if(restore){
        await version(src,f.proof,2,false);
        await version(dst,f.proof,2,false);
        requireFlags(r);
      }else await version(dst,f.proof);
      await retire(v,r,f,user,restore);
    }
    if(restore){
      requireFlags(r);attach(r,r.files,lock);
      await lock.save();
    }
    r.settled=now();
    save(r,restore?'restored':'purged',{remove:restore?r.exclusions:[]});
    if(!restore)await removeEmptySeason(v,r,lock,user);
    if(restore&&!r.seasonFiles){
      const primary=lock.tasks.find(t=>!t.mergeOnly);
      if(primary&&downloads.syncArchive)await downloads.syncArchive(primary);
    }
    // 只清理已空的本批次专有目录。发现额外用户文件或身份差异时保留。
    const area=await directory(v,r).catch(()=>null);
    if(area)await fs.rmdir(area).catch(()=>{});
  }
  async function apply(data,user){
    const plan=plans.get(data.token);
    if(!plan||plan.uid!==user.uid||plan.accounts!==!!user.accounts||plan.validUntil<now())noAccess();
    const purge=plan.kind==='purge';
    if(user.accounts&&(data.kind!==undefined&&data.kind!==plan.kind||
        !purge&&data.permanent!==undefined&&data.permanent!==false))noAccess();
    authorized(user,purge);
    if(purge&&data.permanent!==true)noAccess();
    plans.delete(data.token);
    const fresh=async(id,digest,revision)=>{
      const r=decode(get.get(id)),v=config(r.volume);
      if(r.digest!==digest||v.revision!==revision)changed();
      if(!visibleTo(user,marked().has)(r))noAccess();
      memberRecord(user,r,plan.kind);
      return {v,r};
    };
    // 旧预览不能借新的身份触发备份。异步检查点返回后仍逐条重新核对。
    const visible=visibleTo(user,marked().has);
    if(user.permit||user.accounts)for(const [id] of plan.versions){
      const r=decode(get.get(id));
      if(!visible(r))noAccess();
      memberRecord(user,r,plan.kind);
    }
    const saved=await checkpoint?.();
    const free=async v=>{const stat=await fs.statfs(v.root);return stat.bavail*stat.bsize;};
    const disks=new Map();
    for(const tuple of plan.versions){
      const {v,r}=await fresh(...tuple);
      if(r.seasonFiles&&plan.kind!=='review')requireCheckpoint(saved);
      const dev=v.identity.split(':')[0];
      if(purge&&!disks.has(dev))disks.set(dev,{v,before:await free(v)});
      await downloads.withOfflineLock(r.source,r.seriesId,lock=>checkBatch(v,r,lock,plan.kind),{skipClean:true});
    }
    let count=0,bytes=0;
    for(const tuple of plan.versions){
      const {v,r}=await fresh(...tuple);
      const run=actor=>downloads.withOfflineLock(r.source,r.seriesId,lock=>applyOne(v,r,plan.kind,lock,actor),{skipClean:true});
      if(user.accounts&&plan.kind==='restore'){
        await user.library.add(user.uid,r.source,r.seriesId,async()=>{
          await run({...user,valid:admin=>{
            memberRecord(user,r,'restore');
            return user.valid?.(admin)!==false;
          }});
          return r;
        });
      }else await run(user);
      count+=r.files.length;bytes+=total(r.files);
    }
    if(plan.kind==='review')return {ok:true,message:'已按回执复核，保留尚未恢复的对象'};
    if(!purge)return {ok:true,count,bytes,released:0,message:'已恢复 '+count+' 个文件，订阅状态未改变'};
    // 同卷实际可用量也受其他写入和快照影响。分别报告已清理文件大小与卷净变化。
    let freeChange=0;
    for(const {v,before} of disks.values()){
      const after=await free(v).catch(()=>null);
      if(after===null){freeChange=null;break;}
      freeChange+=after-before;
    }
    return {ok:true,count,removedBytes:bytes,freeChange,message:'已永久移除 '+count+' 个文件，原排除记录保留'};
  }
  // 中断后仅依据实际文件位置收口，不发布、移动或删除任何文件。冲突立即保留现场等待人工核对。
  async function reconcileOne(r,lock,user,readOnly=false){
    const v=config(r.volume);
    if(!v)changed();
    if(r.phase!=='purging'){
      requireFlags(r);
      if(r.seasonFiles)checkSeasonOwners(r,lock.tasks,downloads.shelfTasks());
    }
    guard(r);lock.skipCleanup();
    if(!readOnly&&user)authorized(user);
    const held=[],original=[],pairs=[];
    for(const f of r.files){
      let {src,dst,retired}=await locations(v,r,f);
      if(await stat(retired)){
        if(await stat(dst)||r.phase==='moving')changed();
        dst=retired;f.staged=!f.staged;
      }
      const a=await stat(src),b=await stat(dst);
      if(r.phase!=='purging'){
        requireOwner(v,r,lock.tasks,f);
        if(a&&b&&r.phase==='restoring'){
          // 两处必须是唯一的一对原始硬链接。启动时只保留现场，人工复核才删除回收区的这一份。
          if(!readOnly&&!user)changed();
          await version(src,f.proof,2,false);await proof(dst,f.proof,false,2);
          pairs.push(f);original.push(f);continue;
        }
        if(!!a===!!b)changed();
        if(a){
          await proof(src,f.proof,r.phase==='moving');
          original.push(f);continue;
        }
      }else if(!b)continue;
      f.proof=await proof(dst,f.proof,r.phase!=='moving'&&!f.staged);
      held.push(f);
    }
    if(readOnly)return;
    for(const f of pairs)await retire(v,r,f,user,true);
    if(r.phase!=='purging'){
      if(held.length)detach(r,held,lock);
      if(r.phase==='restoring'&&original.length)attach(r,original,lock,!held.length);
      await lock.save();
    }
    const stillExcluded=new Set(held.flatMap(f=>f.asset?[]:f.covered||[f.ep]));
    const remove=r.phase==='purging'?[]:r.exclusions.filter(ep=>!stillExcluded.has(ep));
    if(held.length)r.files=held;
    r.exclusions=r.exclusions.filter(ep=>!remove.includes(ep));
    r.reason='中断后已按文件逐项复核';r.receipt=now();
    save(r,held.length?'stored':r.phase==='purging'?'purged':'restored',{remove});
  }
  async function reconcile(){
    const todo=active.all().filter(r=>pending.has(r.state));
    if(!todo.length)return;
    await downloads.ready;
    await serial(async()=>{
      for(const row of todo){
        const r=decode(row);
        try{
          await downloads.withOfflineLock(r.source,r.seriesId,lock=>reconcileOne(r,lock),{skipClean:true});
        }catch{
          if(get.get(row.id)?.digest!==r.digest)continue;
          r.reason='文件位置、版本或排除记录待核对，原件已保留';
          save(r,'held');
        }
      }
    });
  }
  async function sweep(at=now()){
    if(locked||stopped)return;
    await serial(async()=>{
      const due=new Map();
      for(const rec of active.all()){
        if(stopped||rec.state!=='stored'||rec.expires>at)continue;
        const v=config(rec.volume);
        if(!v?.automatic||!v.enabled||unfinished.get(v.id))continue;
        if(!due.has(v.id))due.set(v.id,[]);
        due.get(v.id).push(rec.id);
      }
      for(const [volume,ids] of due){
        const user={uid:0,adult:true,admin:true,valid:()=>!!config(volume)?.automatic};
        // 按卷成批核验并生成一个检查点。先检查整批，发现任何冲突都不开始释放。
        for(let i=0;i<ids.length;i+=1000){
          const p=await preview({ids:ids.slice(i,i+1000),kind:'purge'},user);
          await apply({token:p.token,permanent:true},user);
        }
      }
    });
  }
  function start(){
    if(timer||stopped)return;
    timer=setInterval(()=>sweep().catch(()=>console.warn('回收区待复核，本轮停止释放')),3600000);
    timer.unref?.();
  }
  function stop(){stopped=true;clearInterval(timer);plans.clear();}
  async function action(op,data,user){
    await downloads.ready;authorized(user);
    if(op==='list')return list(user);
    return serial(async()=>{
      if(op==='settings')return settings(data,user);
      if(op==='preview')return preview(data,user);
      if(op==='apply')return apply(data,user);
      bad('回收操作无效');
    });
  }
  async function reserve(preview,user,fn){
    return serial(async()=>{
      const v=config(preview.volume);
      if(!v||v.revision!==preview.revision)changed();
      authorized(user);
      const saved=await checkpoint?.();
      authorized(user);
      return fn((rows,lock,assets)=>{
        if(assets)requireCheckpoint(saved);
        return move(v,rows,lock,user.uid,user,assets);
      });
    });
  }
  return {busy:()=>locked,blocked,hasEntries,unresolved,previewMove,reserve,reconcile,action,sweep,start,stop};
}
