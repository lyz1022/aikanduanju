// 分集旁挂文件只补空位。既不认领已有 NFO，也不改变视频、索引或分季档案。
import path from 'node:path';
import fs from 'node:fs/promises';
import {constants} from 'node:fs';
import {createHash,randomUUID} from 'node:crypto';
import {setTimeout as wait} from 'node:timers/promises';
import {fail} from './errors.mjs';
import {checkPath,episodeFile,seasonDir} from './library.mjs';
import {nfoText} from './library-metadata.mjs';
import {readAuditArchive} from './season-archive.mjs';
import {episodeNumber} from './episode-gaps.mjs';
import {openRegular} from './offline-inspect.mjs';
import {videoVersion} from './video-link.mjs';
import {isMature} from './recommend-pool.mjs';
import {displayFields} from './field-values.mjs';

const digest=data=>createHash('sha256').update(data).digest('hex');
const idFor=id=>/^[\w.-]{1,128}$/.test(String(id))?String(id):'local-'+digest(String(id));
const positive=v=>Number.isSafeInteger(v)&&v>0;
const requireState=(ok,message='原件或目标文件已变化，请重新预览')=>{if(!ok)throw fail('PROTECTED',message);};
const key='episode-nfo-new';
const noun='需要文件管理权限或站点所有者权限';
const validName=f=>typeof f==='string'&&path.basename(f)===f&&!/[\\\x00-\x1f]/.test(f)&&/[.]mp4$/i.test(f);
const numberOf=ep=>episodeNumber(ep)||Number(/^E([1-9]\d*)$/i.exec(ep?.name||'')?.[1]);
const dirIdentity=st=>[st.dev,st.ino].join(':');
function fields(list){
  return [...new Set((Array.isArray(list)?list:[]).slice(0,100).map(x=>nfoText(x?.name||x,120)).filter(Boolean))];
}
export function episodeNfo({show,season,episode,title,plot,actors,tags}){
  requireState(positive(season)&&season<=999&&positive(episode)&&nfoText(show)&&nfoText(title),'集号、剧名或分集名称未核实');
  const parts=['<?xml version="1.0" encoding="UTF-8"?>','<episodedetails>'];
  const add=(name,value)=>{if(value)parts.push('  <'+name+'>'+value+'</'+name+'>');};
  add('title',nfoText(title));add('showtitle',nfoText(show));add('season',season);add('episode',episode);
  add('plot',nfoText(plot,12000));
  for(const tag of fields(tags)){add('genre',tag);add('tag',tag);}
  for(const actor of fields(actors))add('actor','<name>'+actor+'</name>');
  return parts.join('\n')+'\n</episodedetails>\n';
}
async function exists(file){
  try{await fs.lstat(file);return true;}
  catch(e){if(e.code==='ENOENT')return false;throw e;}
}
async function directory(root,dir){
  requireState(path.isAbsolute(dir)&&path.resolve(dir)===dir&&(await fs.lstat(root)).isDirectory());
  await checkPath(root,dir);
  const st=await fs.lstat(dir,{bigint:true});
  requireState(st.isDirectory());
  return dirIdentity(st);
}
const entity=st=>[st.dev,st.ino,st.mode,st.uid,st.gid,st.birthtimeNs].join(':');
const creator=st=>entity(st)+':'+st.nlink;
const complete=st=>[st.dev,st.ino,st.mode,st.uid,st.gid,st.nlink,st.birthtimeNs,st.mtimeNs,st.ctimeNs,st.size]
  .every(n=>typeof n==='bigint');
const openFolder=dir=>fs.open(dir,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
// 仅用于 O_EXCL 返回后、首次写入前。已有空文件不会进入这里，也不接管先前中断留下的文件。
async function verifyEmpty(root,target,file,initial,guard,recheckDir){
  const current=await fs.lstat(target,{bigint:true});
  const same=st=>st.isFile()&&creator(st)===creator(initial)&&st.size===0n&&st.mtimeNs===initial.mtimeNs;
  requireState(same(current));
  if(!recheckDir&&current.ctimeNs===initial.ctimeNs)return;
  // 首次目录标识波动与空文件的 ctime 波动不能叠加放行。
  requireState(complete(initial)&&complete(current)&&
    (recheckDir?current.ctimeNs===initial.ctimeNs:current.ctimeNs>initial.ctimeNs));
  const stable=st=>requireState(complete(st)&&same(st)&&st.ctimeNs===current.ctimeNs);
  const empty=async handle=>{
    stable(await handle.stat({bigint:true}));
    const {bytesRead}=await handle.read(Buffer.alloc(1),0,1,0);
    requireState(bytesRead===0);
    stable(await handle.stat({bigint:true}));
  };
  // 目录项、原句柄和另开的两个只读句柄必须始终指向同一空文件且时间不再变化。
  for(const delay of [24,8]){
    await wait(delay);
    await guard();
    await empty(file);
    stable(await fs.lstat(target,{bigint:true}));
    const checked=await openRegular(root,target);
    try{await empty(checked.handle);}finally{await checked.handle.close();}
    stable(await fs.lstat(target,{bigint:true}));
  }
  await guard();
  await empty(file);
  stable(await fs.lstat(target,{bigint:true}));
}
// 仅检查本次独占创建、仍持有原句柄的文件。原片及已有文件的指纹规则不变。
async function verifyCreated(root,target,file,initial,expected,guard){
  const result=await file.stat({bigint:true});
  const origin=creator(initial);
  requireState(result.isFile()&&creator(result)===origin&&result.size===BigInt(expected.length)&&result.nlink===1n);
  let ctime=result.ctimeNs;
  const observe=st=>{
    requireState(st.isFile()&&creator(st)===origin&&st.size===result.size&&st.mtimeNs===result.mtimeNs);
    if(st.ctimeNs!==ctime){
      requireState(complete(initial)&&complete(result)&&complete(st)&&ctime===result.ctimeNs&&st.ctimeNs>ctime);
      ctime=st.ctimeNs;
    }
  };
  const bytes=async handle=>{
    observe(await handle.stat({bigint:true}));
    const data=Buffer.alloc(expected.length);
    const {bytesRead}=await handle.read(data,0,data.length,0);
    requireState(bytesRead===data.length&&data.equals(expected));
    observe(await handle.stat({bigint:true}));
  };
  const readPath=async()=>{
    observe(await fs.lstat(target,{bigint:true}));
    const checked=await openRegular(root,target);
    try{await bytes(checked.handle);}finally{await checked.handle.close();}
    observe(await fs.lstat(target,{bigint:true}));
  };
  await readPath();
  if(ctime===result.ctimeNs)return result;
  // 只接纳一次向前变化。原句柄在独立复读前后均核对全部字节，复读中任何变化立即停止。
  await wait(24);
  await guard();
  await bytes(file);
  await readPath();
  await wait(8);
  await readPath();
  await bytes(file);
  observe(await fs.lstat(target,{bigint:true}));
  await guard();
  return {...result,ctimeNs:ctime};
}
// 只在这个进程亲手建立或释放硬链接后等待计数收敛。两个路径的 ctime
// 在部分挂载上并不相同，因此每个名字只与它自己的打开句柄和第二次复读比较。
async function verifyLinks(root,file,paths,written,bytes,guard){
  const matches=st=>requireState(complete(st)&&st.isFile()&&entity(st)===entity(written)&&
    st.size===written.size&&st.mtimeNs===written.mtimeNs&&(st.nlink===1n||st.nlink===2n));
  const expected=BigInt(paths.length);
  const sample=async()=>{
    let ready=true;
    const times=[];
    const observe=st=>{
      matches(st);
      if(st.nlink!==expected)ready=false;
      return st.ctimeNs;
    };
    for(const p of paths){
      const ctime=observe(await fs.lstat(p,{bigint:true}));
      const {handle,stat}=await openRegular(root,p);
      try{
        requireState(stat.nlink===1||stat.nlink===2);
        if(stat.nlink!==paths.length)ready=false;
        if(observe(await handle.stat({bigint:true}))!==ctime)ready=false;
        const data=Buffer.alloc(bytes.length);
        requireState((await handle.read(data,0,data.length,0)).bytesRead===bytes.length&&data.equals(bytes));
        if(observe(await handle.stat({bigint:true}))!==ctime)ready=false;
      }finally{await handle.close();}
      if(observe(await fs.lstat(p,{bigint:true}))!==ctime)ready=false;
      times.push(ctime);
    }
    times.push(observe(await file.stat({bigint:true})));
    return ready?times:null;
  };
  for(const ms of [0,8,16,32,64,128,256,512,768,1024,1024,1024,1024,1024,1024,1024]){
    if(ms)await wait(ms);
    await guard();
    const a=await sample(),b=a&&await sample();
    if(a&&b&&a.every((v,i)=>v===b[i]))return b;
  }
  throw fail('PROTECTED','本次新建文件的链接状态尚未稳定');
}

// 仅限未发布时的错误清理。清理前文件必须仍是本次持有的单链接空文件，或完整的目标字节。
// 写了一半、目录或文件身份不明、链接结果不明时保留临时项，不把它当作后续补漏的依据。
async function discardDraft(root,plan,folder,file,tmp,anchored,initial,bytes){
  if(!initial||initial.nlink!==1n||initial.size!==0n)return;
  const now=await file.stat({bigint:true});
  if(now.size!==0n&&now.size!==BigInt(bytes.length))return;
  const same=st=>st.isFile()&&creator(st)===creator(initial)&&st.size===now.size&&
    st.ctimeNs===now.ctimeNs&&st.mtimeNs===now.mtimeNs;
  if(!same(now)||dirIdentity(await folder.stat({bigint:true}))!==plan.dirId||await directory(root,plan.dir)!==plan.dirId)return;
  const data=Buffer.alloc(bytes.length);
  if((await file.read(data,0,bytes.length,0)).bytesRead!==Number(now.size)||now.size&&!data.equals(bytes))return;
  if(!same(await file.stat({bigint:true}))||!same(await fs.lstat(tmp,{bigint:true})))return;
  await fs.unlink(anchored);
  await folder.sync();
}

// 写入、同步、完整读回均在临时名完成。正式名仅用同目录排他 link 发布，绝不覆盖或移除。
async function writeOne(root,plan,row,folder,opened,valid,stage){
  stage('prepare');
  requireState(await directory(root,plan.dir)===plan.dirId);
  requireState(await videoVersion(root,path.join(plan.dir,row.file),row.ep)===row.signature);
  const anchor=process.platform==='linux'?path.join('/proc/self/fd',String(folder.fd)):plan.dir;
  const name='.aikan-nfo-'+randomUUID()+'.tmp',tmp=path.join(plan.dir,name),anchored=path.join(anchor,name);
  const target=path.join(plan.dir,row.name),bytes=Buffer.from(row.content);
  valid(row);
  stage('create');
  const file=await fs.open(anchored,constants.O_CREAT|constants.O_EXCL|constants.O_RDWR|constants.O_NOFOLLOW,0o644);
  let initial,linkStarted=false;
  try{
    stage('empty');
    initial=await file.stat({bigint:true});
    requireState(initial.isFile()&&initial.nlink===1n&&initial.size===0n&&complete(initial));
    const observed=await directory(root,plan.dir),recheckDir=observed!==plan.dirId;
    // 目录项数可能随本次 create/link/unlink 变化，仅在各自阶段内比较。
    let links;
    const sameFolder=async handle=>{
      const st=await handle.stat({bigint:true});
      requireState(st.isDirectory()&&dirIdentity(st)===plan.dirId&&entity(st)===entity(opened)&&complete(st));
      links??=st.nlink;
      requireState(links>0n&&st.nlink===links);
    };
    const guard=async()=>{
      await sameFolder(folder);
      requireState(await directory(root,plan.dir)===plan.dirId);
      if(recheckDir){
        const checked=await openFolder(plan.dir);
        try{await sameFolder(checked);}finally{await checked.close();}
      }
      requireState(await videoVersion(root,path.join(plan.dir,row.file),row.ep)===row.signature);
      if(recheckDir)requireState(await directory(root,plan.dir)===plan.dirId);
      valid(row,linkStarted);
    };
    if(recheckDir){
      // dev/ino 可能是带符号的 BigInt。只认原句柄及重新打开后的精确相等，不转 Number 或取绝对值。
      requireState(complete(opened)&&initial.dev===opened.dev);
      await sameFolder(folder);
      await wait(24);
      await guard();
    }
    await verifyEmpty(root,tmp,file,initial,guard,recheckDir);
    valid(row);
    stage('write');
    await file.writeFile(bytes);
    stage('sync');
    await file.sync();
    stage('verify');
    const written=await verifyCreated(root,tmp,file,initial,bytes,guard);
    stage('prelink');
    await guard();
    const st=await file.stat({bigint:true}),entry=await fs.lstat(tmp,{bigint:true});
    for(const sample of [st,entry])requireState(sample.isFile()&&creator(sample)===creator(written)&&
      sample.size===written.size&&sample.mtimeNs===written.mtimeNs&&sample.ctimeNs===written.ctimeNs);
    valid(row);
    stage('link');
    linkStarted=true;
    await fs.link(anchored,path.join(anchor,row.name));
    stage('linked');
    links=undefined;
    await folder.sync();
    const times=await verifyLinks(root,file,[target,tmp],written,bytes,guard);
    stage('release');
    await sameFolder(folder);
    const refs=[await fs.lstat(target,{bigint:true}),await file.stat({bigint:true}),await fs.lstat(anchored,{bigint:true})];
    for(const [i,s] of refs.entries())requireState(s.isFile()&&entity(s)===entity(written)&&s.nlink===2n&&
      s.size===written.size&&s.mtimeNs===written.mtimeNs&&s.ctimeNs===times[[0,2,1][i]]);
    await fs.unlink(anchored);
    stage('released');
    links=undefined;
    await folder.sync();
    await verifyLinks(root,file,[target],written,bytes,guard);
  }catch(error){
    if(!linkStarted||error.code==='EEXIST')
      await discardDraft(root,plan,folder,file,tmp,anchored,initial,bytes).catch(()=>{});
    throw error;
  }finally{await file.close();}
}

function index(rows,name){
  const m=new Map();
  for(const row of rows||[]){
    requireState(row?.id&&positive(row.number)&&!m.has(row[name]),'分季目录的分集标识或集号冲突');
    m.set(row[name],row);
  }
  return m;
}
export function createEpisodeNfo({dataDir,downloads,excluded,protectedSeason,checking,read,store,checkpoint}){
  const previews=new Map(),revision=()=>read(key)?.revision;
  // 只有当前策略可共享检查点。令牌和剩余额度都不落盘，重启后需重新建立检查点。
  let batch;
  const seasonKey=(s,id)=>JSON.stringify([s,id]);
  function batchScope(rows){
    const message='请指定 1 至 300 个已登记且不重复的来源和剧号';
    requireState(Array.isArray(rows)&&rows.length>0&&rows.length<=300,message);
    const registered=new Set(downloads.shelfTasks().map(t=>seasonKey(t.source,t.seriesId)));
    const scope=new Set();
    for(const row of rows){
      const s=row?.source,id=row?.seriesId;
      requireState(row&&typeof row==='object'&&!Array.isArray(row)&&Object.keys(row).length===2&&
        typeof s==='string'&&s.trim()&&typeof id==='string'&&id.trim(),message);
      const ref=seasonKey(s,id);
      requireState(registered.has(ref)&&!scope.has(ref),message);
      scope.add(ref);
    }
    return scope;
  }
  const canRun=(s,id)=>{
    requireState(!checking(s,id)&&!protectedSeason(s,id),'本季受保护或正在核验');
    requireState(!downloads.hasPendingOrder?.(s,id),'请先在文件管理中核对分集顺序');
  };
  async function backup(){
    const point=await checkpoint?.();
    if(point?.pending)throw fail('PROTECTED','备份检查点含待核事务，已暂缓写入');
    return point;
  }
  async function build(tasks,s,id,only,detail,verifiedRows,checked){
    canRun(s,id);
    const owners=tasks.filter(t=>!t.mergeOnly);
    const task=owners.find(t=>t.archiveRecord),lib=task?.library;
    requireState(s!=='archive'&&s!=='external'&&task&&lib&&positive(lib.season)&&lib.season<=999&&
      typeof lib.seriesDir==='string'&&seasonDir(lib)===task.dir&&owners.every(t=>!t.recovered&&t.source===s&&t.seriesId===id&&
        t.dir===task.dir&&t.library?.season===lib.season&&t.library?.groupId===lib.groupId&&!t.partialOrderHandoff),
      '缺少可核对的本季档案或目录尚待确认');
    const dir=task.dir,dirId=await directory(dataDir,dir);
    const doc=await readAuditArchive(dataDir,owners);
    // 自动补缺可另以同季最新、逐项校验的目录佐证未登记的集号。人工预览仍只认原档。
    const saved=task.archiveList;
    requireState(doc&&(saved?.rows?.length?saved.at===doc.lastVerifiedAt:
      !saved&&!doc.lastVerifiedAt&&verifiedRows?.size),
      '原始档案或集号目录待核对，未生成分集 NFO');
    const roster=index(saved?.rows,'id'),numbers=index(saved?.rows,'number');
    const byId=index(doc.episodes,'id');
    const archivedNumbers=index(doc.episodes,'number');
    for(const row of verifiedRows?.values()||[]){
      requireState((!roster.has(row.id)||roster.get(row.id).number===row.number)&&
        (!numbers.has(row.number)||numbers.get(row.number).id===row.id)&&
        (!archivedNumbers.has(row.number)||archivedNumbers.get(row.number).id===idFor(row.id))&&
        (!byId.has(idFor(row.id))||byId.get(idFor(row.id)).number===row.number),'分集目录与原档不一致');
      if(!roster.has(row.id))roster.set(row.id,row);
    }
    const season=displayFields(doc,task.editor?.season);
    const series=displayFields({title:doc.seriesName},task.editor?.series);
    // 下载当次存在可核实的单集简介时使用该值。手动补档仅依赖本地已核实资料。
    const incoming=new Map();
    if(detail?.source===s&&String(detail.id)===id&&!detail.numberConflict&&!detail.provisional&&!detail.directoryPending){
      for(const e of detail.episodes||[]){
        const k=String(e.id);
        if(incoming.has(k)||e.provisional||e.numberConflict)incoming.set(k,null);
        else incoming.set(k,e);
      }
    }
    const counts={existing:0,uncertain:0,alternate:0,unavailable:0},files=[];
    const all=downloads.shelfTasks().filter(t=>t.dir===dir&&!t.mergeOnly);
    const taken=new Set(),conflict=new Set(),seenIds=new Set(),alternates=new Set();
    for(const t of all)for(const ep of t.episodes){
      if(ep.status!=='done')continue;
      const file=ep.file||ep.retainedFile;
      if(file){if(taken.has(file))conflict.add(file);taken.add(file);}
      if(t.source!==s||t.seriesId!==id)continue;
      if(ep.superseded||ep.replaces||ep.retainedFile||seenIds.has(ep.epId))alternates.add(ep.epId);
      seenIds.add(ep.epId);
    }
    for(const t of owners)for(const ep of t.episodes){
      if(only&&!only.has(ep))continue;
      if(ep.status!=='done'||ep.inMerged||excluded(s,id,ep.epId)){counts.unavailable++;continue;}
      if(alternates.has(ep.epId)||t.replacement||conflict.has(ep.file)){counts.alternate++;continue;}
      const archived=byId.get(idFor(ep.epId)),official=roster.get(ep.epId);
      if(!validName(ep.file)||ep.provisional||ep.numberConflict||!positive(ep.number)||ep.number!==numberOf(official)||
          ep.number!==numberOf(ep)||ep.number!==official?.number||archived?.number!==ep.number||
          archived.status!=='ready'||archived.file!==ep.file||archived.bytes!==ep.bytes||
          lib.standardNames&&ep.file!==episodeFile(lib,ep.number,'',ep.file)){
        counts.uncertain++;continue;
      }
      const name=ep.file.replace(/[.]mp4$/i,'.nfo');
      if(await exists(path.join(dir,name))){counts.existing++;continue;}
      let signature;
      try{signature=await videoVersion(dataDir,path.join(dir,ep.file),ep);}
      catch{counts.uncertain++;continue;}
      if(checked?.has(ep)&&checked.get(ep)!==signature){counts.uncertain++;continue;}
      const fresh=incoming.get(ep.epId);
      const verified=fresh&&numberOf(fresh)===ep.number&&
        (fresh.number==null||fresh.number===ep.number);
      const plot=task.editor?.season?.desc?.locked?season.desc:
        (verified&&(fresh.desc||fresh.plot))||ep.desc||archived.desc||season.desc;
      const content=episodeNfo({show:series.title,season:lib.season,episode:ep.number,title:ep.name,
        plot,tags:season.tags,actors:season.actors});
      files.push({name,file:ep.file,ep,number:ep.number,signature,content});
    }
    files.sort((a,b)=>a.number-b.number);
    const stamp=digest(JSON.stringify([s,id,task.id,task.archiveRecord.digest,dirId,counts,
      files.map(f=>[f.name,f.ep.epId,f.number,f.signature,digest(f.content)])]));
    return {dir,dirId,files,stamp,counts,title:series.title,season:lib.season};
  }
  async function publish(s,id,plan,valid){
    const folder=await openFolder(plan.dir);
    let created=0,stage='directory';
    try{
      const opened=await folder.stat({bigint:true});
      requireState(opened.isDirectory()&&dirIdentity(opened)===plan.dirId);
      for(const row of plan.files){
        await writeOne(dataDir,plan,row,folder,opened,(_,claimed)=>{
          valid(claimed);canRun(s,id);requireState(!excluded(s,id,row.ep.epId));
        },step=>{stage=step;});
        created++;
      }
      stage='directory-sync';
      await folder.sync();
    }catch(e){
      const problem=fail('PROTECTED','分集 NFO 写入已停止。已核实 '+created+' 份，保留已写入的文件，请重新检查。');
      problem.nfoStage=stage;
      problem.nfoCause=['EACCES','EPERM','ENOSPC','EDQUOT','EIO','ENOENT','EEXIST','EROFS','EXDEV','PROTECTED','NOT_FOUND']
        .includes(e?.code)?e.code:'UNKNOWN';
      throw problem;
    }finally{await folder.close();}
    return {ok:true,created,message:'已生成并核对 '+created+' 份分集 NFO'};
  }
  async function action(uid,op,b,authority,mature){
    const admin=op==='episodenfopolicy',adult=b.adult===true;
    const applying=op==='episodenfoapply',opening=Object.hasOwn(b,'batch'),using=Object.hasOwn(b,'batchToken');
    const grant=using?batch:null;
    const check=()=>{
      requireState(authority?.(admin||using),noun);
      if(using)requireState(applying&&grant&&grant===batch&&grant.token===b.batchToken&&
        grant.uid===uid&&grant.adult===adult&&grant.revision===revision()&&grant.until>Date.now(),
        '批次无效或已过期，请重新建立检查点');
    };
    check();
    requireState(!opening||admin&&b.enabled===true&&adult,'批次须由管理员确认开启并明确分级范围');
    if(admin){
      requireState(b.confirm===true&&typeof b.enabled==='boolean','请先确认后续新下载的适用范围');
      const scope=opening?batchScope(b.batch):null;
      const point=await backup();check();
      if(scope)requireState(point?.kind==='checkpoint'&&point.pending===false&&!point.skipped&&
        point.ok!==false&&typeof point.id==='string'&&/^point-[0-9a-f-]{36}$/.test(point.id)&&
        typeof point.digest==='string'&&/^[a-f0-9]{64}$/.test(point.digest),
        '批次必须具有已核实的备份检查点');
      const policy=b.enabled?{revision:randomUUID()}:null;
      store(key,policy);
      batch=null;
      if(scope){
        batch={uid,adult,scope,revision:policy.revision,token:randomUUID(),until:Date.now()+7200000};
        return {ok:true,enabled:true,batchToken:batch.token,batchUntil:batch.until,batchSize:scope.size,checkpointId:point.id};
      }
      return {ok:true,enabled:b.enabled,message:b.enabled?'已开启后续分集 NFO':'已停止生成后续分集 NFO'};
    }
    const {source:s,seriesId:id}=b;
    requireState(typeof s==='string'&&s&&typeof id==='string'&&id,'请指定本季');
    const ticket=applying?previews.get(b.token):null;
    if(applying){
      requireState(ticket&&ticket.uid===uid&&ticket.adult===adult&&ticket.source===s&&ticket.id===id&&ticket.until>=Date.now(),
        '预览已过期或无效，请重新检查');
      // 在首次等待前占用额度。同一季即使持有两个预览，也只能提交一次。
      if(using)requireState(grant.scope.delete(seasonKey(s,id)),'本季不在批次范围内或已使用');
      previews.delete(b.token);
      if(!using){await backup();check();}
    }
    return downloads.withOfflineLock(s,id,async({tasks})=>{
      const valid=()=>{
        check();
        requireState(adult||!mature?.(s+'|'+id)&&!tasks.some(t=>isMature(t)||isMature(t.libraryData)),noun);
      };
      valid();
      const plan=await build(tasks,s,id);valid();
      if(applying){
        requireState(ticket.stamp===plan.stamp&&plan.files.length&&ticket.until>=Date.now());
        return publish(s,id,plan,valid);
      }
      const token=plan.files.length?randomUUID():null;
      if(token){
        const now=Date.now();
        for(const [ref,v] of previews)if(v.until<now)previews.delete(ref);
        while(previews.size>=64)previews.delete(previews.keys().next().value);
        previews.set(token,{uid,adult,source:s,id,until:now+180000,stamp:plan.stamp});
      }
      return {token,enabled:!!revision(),season:plan.season,title:plan.title,...plan.counts,
        sample:plan.files[0]?.content,files:plan.files.map(({number,name})=>({number,name}))};
    },{skipClean:true});
  }
  // 刚落盘的原片尚未进入本季 JSON，必须同时有下载凭据和已核实的来源目录。
  // 仅写这一集，不依赖整季收尾，不用数组位置推断集号。
  async function freshOne(owners,task,ep,proof,guard,official){
    const {source:s,seriesId:id,library:lib,dir}=task;
    const valid=(claimed=false)=>{
      guard(claimed);canRun(s,id);
      requireState(proof&&(claimed||revision()===proof)&&ep.nfoPending===proof&&ep.status==='done'&&
        !excluded(s,id,ep.epId)&&!ep.superseded&&!ep.inMerged&&!ep.replaces&&!ep.retainedFile);
    };
    valid();
    requireState(s!=='external'&&lib&&positive(lib.season)&&lib.season<=999&&typeof lib.seriesDir==='string'&&
      seasonDir(lib)===dir&&owners.includes(task)&&!task.mergeOnly&&!task.replacement&&task.episodes.includes(ep)&&
      !ep.provisional&&!ep.numberConflict&&positive(ep.number)&&validName(ep.file)&&numberOf(ep)===ep.number&&
      ep.epId&&official?.id===ep.epId&&official.number===ep.number&&numberOf(official)===ep.number&&
      !official.provisional&&!official.numberConflict&&(!lib.standardNames||ep.file===episodeFile(lib,ep.number,'',ep.file)),
      '分集身份尚未核实');
    for(const owner of owners){
      if(owner.mergeOnly)continue;
      requireState(!owner.recovered&&!owner.partialOrderHandoff&&owner.source===s&&owner.seriesId===id&&
        owner.dir===dir&&owner.library?.season===lib.season&&owner.library?.groupId===lib.groupId);
      for(const row of owner.archiveList?.rows||[]){
        requireState((row.id===ep.epId)===(row.number===ep.number),'原目录与新分集不一致');
      }
    }
    for(const other of downloads.shelfTasks()){
      if(other.dir!==dir||other.mergeOnly)continue;
      for(const e of other.episodes){
        if(e===ep||e.status!=='done')continue;
        requireState(e.file!==ep.file&&e.retainedFile!==ep.file&&
          (other.source!==s||other.seriesId!==id||e.epId!==ep.epId&&e.number!==ep.number),'分集存在重名或替代版本');
      }
    }
    const dirId=await directory(dataDir,dir);
    const signature=await videoVersion(dataDir,path.join(dir,ep.file),ep);
    const name=ep.file.replace(/[.]mp4$/i,'.nfo'),target=path.join(dir,name);
    if(await exists(target)){
      const st=await fs.lstat(target);
      requireState(st.isFile()&&st.size>0,'同名文件待核实');
      valid();return 'existing';
    }
    const series=displayFields({title:lib.seriesName},task.editor?.series);
    const season=displayFields(task.libraryData||{},task.editor?.season);
    const plot=task.editor?.season?.desc?.locked?season.desc:official.desc||official.plot||ep.desc||season.desc;
    const content=episodeNfo({show:series.title,season:lib.season,episode:ep.number,title:ep.name,
      plot,tags:season.tags,actors:season.actors});
    await publish(s,id,{dir,dirId,files:[{name,file:ep.file,ep,signature,content}]},valid);
    return 'created';
  }

  // 调用方持有本季和媒体库锁。原始季档案与原片必须仍然一致，远端只作为缺少目录时的补充依据。
  async function repair(owners,s,id,only,detail,valid,checked){
    valid();
    const verified=detail&&downloads.validateNfoDirectory(owners,detail);
    requireState(!detail||verified?.size,'来源目录待核实');
    const plan=await build(owners,s,id,only,detail,verified,checked);
    valid();
    if(plan.files.length)await publish(s,id,plan,valid);
    return {created:plan.files.length,...plan.counts};
  }

  return {action,revision,freshOne,repair};
}
