// 分集资料巡检不占视频队列。只接受任务索引中的原片路径，不接收外部文件名或集号。
import fs from 'node:fs/promises';
import path from 'node:path';
import {checkPath,matchesFile,seasonDir} from './library.mjs';
import {fail} from './errors.mjs';
import {isArchivedSource} from './source-archive.mjs';
import {isMature} from './recommend-pool.mjs';
import {clearPendingNfo,publicationIdentity,videoVersion} from './video-link.mjs';

const nfoStages=new Set(['directory','prepare','create','empty','write','sync','verify','prelink','link','linked',
  'release','released','directory-sync']);
const nfoCode=value=>['EACCES','EPERM','ENOSPC','EDQUOT','EIO','ENOENT','EEXIST','EROFS','EXDEV',
  'PROTECTED','NOT_FOUND','BUSY','BAD_INPUT','EPISODE_CONFLICT','TIMEOUT','CATALOG_UNAVAILABLE'].includes(value)?value:'UNKNOWN';
export function nfoFailure(error){
  return {code:nfoCode(error?.code),...(nfoStages.has(error?.nfoStage)&&
    {nfoStage:error.nfoStage,nfoCause:nfoCode(error.nfoCause)})};
}

const key=(s,id)=>JSON.stringify([s,id]);
const interval=6*3600000,retryInterval=5*60000;
const eligible=t=>t.library&&!t.mergeOnly&&!t.recovered&&!t.replacement&&
  t.source!=='archive'&&t.source!=='external'&&!isArchivedSource(t.source);
const original=e=>e.status==='done'&&!e.inMerged&&!e.superseded&&!!e.file;
const notAllowed=()=>{throw fail('PROTECTED','无权处理本季分集资料');};
const protectedFile=()=>{throw fail('PROTECTED','原片或分集资料待核实');};
async function stat(file){
  try{return await fs.lstat(file);}catch(e){if(e.code!=='ENOENT')throw e;}
}

export function createNfoMaintenance({dataDir,downloads,episodeNfo,excluded,protectedSeason,
  checking,log=console.warn,now=Date.now}){
  let timer,closed=false,scanning=false,due;
  const active=new Map();
  const proof=()=>downloads.getSettings?.().library?.nfo!==false&&episodeNfo.revision();
  const owners=(s,id)=>downloads.shelfTasks().filter(t=>t.source===s&&t.seriesId===id&&!t.mergeOnly);
  const blocked=(s,id)=>protectedSeason(s,id)||checking(s,id)||downloads.hasPendingOrder?.(s,id)||
    downloads.migrationBlocked?.(s,id)||downloads.archiveProtection?.(s,id);
  const writable=(auth,s,id)=>auth?.(false)&&(!auth.permit||auth.permit(s))&&
    (!auth.localPermit||auth.localPermit(s,id))&&(!auth.localExclusive||auth.localExclusive(s,id));

  // 只在详情/后台巡检时按季读盘。重试及补集任务共享原片，按实际文件名去重。
  async function inventory(tasks,pendingRevision){
    const first=tasks.find(eligible),missing=new Set(),existing=new Set(),linked=new Set();
    if(!first)return {total:0,ready:0,missing,existing,linked};
    const {dir,source:s,seriesId:id}=first,files=new Map();
    for(const task of tasks){
      if(!eligible(task))continue;
      if(task.dir!==dir||seasonDir(task.library)!==dir||task.library.groupId!==first.library.groupId||
        task.library.season!==first.library.season)protectedFile();
      for(const e of task.episodes){
        if(!original(e)||excluded(s,id,e.epId)||pendingRevision&&e.nfoPending!==pendingRevision)continue;
        if(path.basename(e.file)!==e.file||!/[.]mp4$/i.test(e.file)||/[\\\0]/.test(e.file)||files.has(e.file))protectedFile();
        files.set(e.file,e);
      }
    }
    const total=files.size;
    if(!total)return {total,ready:0,missing,existing,linked};
    await checkPath(dataDir,dir);
    const names=new Set(await fs.readdir(dir));
    const entries=[...files];
    let conflicts=0;
    for(let i=0;i<total;i+=8){
      await Promise.all(entries.slice(i,i+8).map(async ([file,e])=>{
        const name=file.replace(/[.]mp4$/i,'.nfo');
        if(!names.has(file)){conflicts++;return;}
        // 已存在的空文件、链接或被替换的视频都要单独计为待核，不能认领或覆盖。
        const video=await stat(path.join(dir,file));
        if(!video||!matchesFile(video,e)||video.size<=0){conflicts++;return;}
        if(e.nfoIdentity!==undefined){
          const current=await fs.lstat(path.join(dir,file),{bigint:true});
          if(!current.isFile()||publicationIdentity(current)!==e.nfoIdentity){conflicts++;return;}
        }
        if(!names.has(name)){
          if(video.nlink!==1)linked.add(e);
          missing.add(e);return;
        }
        const nfo=await stat(path.join(dir,name));
        if(!nfo?.isFile()||!nfo.size){conflicts++;return;}
        existing.add(e);
      }));
    }
    return {total,ready:existing.size,missing,existing,conflicts,linked,dir};
  }

  async function status(taskId,scope,authority){
    await downloads.ready;
    const target=downloads.taskScope(taskId);
    if(!target||scope.permit&&!scope.permit(target))notAllowed();
    const {source:s,seriesId:id}=target,tasks=owners(s,id);
    const check=()=>{
      if(authority?.localPermit&&!authority.localPermit(s,id))notAllowed();
      if(!scope.allow&&(scope.known?.(s+'|'+id)||tasks.some(t=>scope.marked(t))))notAllowed();
    };
    check();
    if(!tasks.some(eligible))return {episodeNfo:null};
    const {total,ready,missing,conflicts,linked}=await inventory(tasks);
    check();
    const pending=total-ready,working=active.has(key(s,id)),busy=downloads.hasReservedSeason(s,id);
    const review=linked.size||conflicts||blocked(s,id)||tasks.some(t=>t.partialOrderHandoff||
      t.episodes.some(e=>missing.has(e)&&(e.provisional||e.numberConflict)));
    const roster=new Map(tasks.find(t=>t.archiveList)?.archiveList.rows?.map(row=>[row.id,row.number]));
    const verifySource=!busy&&[...missing].some(ep=>roster.get(ep.epId)!==ep.number);
    const state=!proof()?'off':working?'processing':!pending?'complete':review||verifySource?'review':'pending';
    const message=state==='off'?'自动生成已关闭':working?'正在核对分集资料':!pending?'':
      linked.size?linked.size+' 集原片的硬链接状态待核实，仅在确认单链接后补齐资料':
      review?'部分原片、集号或同名文件待核实，已保留原件':busy?'下载完成后自动复核':
      verifySource?'分集目录待核实，补齐时会与原平台核对':'待补齐，系统会定时复核';
    const canRetry=!!(missing.size&&!busy&&!working&&!blocked(s,id)&&proof()&&writable(authority,s,id));
    return {episodeNfo:{ready,total,pending,state,message,canRetry}};
  }

  async function run(s,id,guard,{pendingOnly=false,job}={}){
    const k=key(s,id),revision=proof();
    if(active.has(k))throw fail('BUSY','本季正在核对分集资料');
    const pendingRevision=pendingOnly?revision:null;
    const valid=(claimed=false)=>{
      // 独占打开是单份提交的起点。已获准打开的这一个文件完成写入和读回，再响应关停或撤权。
      // 原片、目录、保护标记仍逐次复核，下一份创建前必须重新取得全部权限。
      if(!claimed){
        guard?.();
        if(closed||!revision||revision!==proof())protectedFile();
      }
      if(blocked(s,id))protectedFile();
    };
    valid();
    if(downloads.hasReservedSeason(s,id))throw fail('BUSY','本季下载任务结束后可重试');
    const drain=Promise.withResolvers();
    active.set(k,drain.promise);
    try{
      const before=owners(s,id),plan=await inventory(before,pendingRevision);
      if(job)job.total=plan.missing.size;
      // 先排除真实多链接。仅为可补的分集查询目录，并在取回目录后复核同一份原片。
      const checked=new Map();
      for(const ep of plan.linked){
        valid();
        try{checked.set(ep,await videoVersion(dataDir,path.join(plan.dir,ep.file),ep));}
        catch{plan.missing.delete(ep);}
      }
      valid();
      if(!plan.missing.size&&![...plan.existing].some(e=>e.nfoPending))
        return {created:0,pending:plan.total-plan.ready};
      const roster=new Map(before.find(t=>t.archiveList)?.archiveList.rows?.map(row=>[row.id,row.number]));
      // 目录已足够时不依赖外网。只在确有缺口且本地证据不足时请求一次原平台，绝不持锁等待网络。
      let detail;
      if([...plan.missing].some(ep=>roster.get(ep.epId)!==ep.number)){
        valid();
        detail=await downloads.readNfoDetail(before.find(eligible));
        if(!detail)protectedFile();
      }
      valid();
      return await downloads.withOfflineLock(s,id,async({tasks,save})=>{
        valid();
        const current=tasks.filter(t=>!t.mergeOnly);
        if(current.length!==before.length||current.some((t,i)=>t.id!==before[i].id||
          t.dir!==before[i].dir||t.episodes!==before[i].episodes))protectedFile();
        let created=0;
        if(plan.missing.size){
          const task=current.find(eligible);
          if(downloads.spaceAvailable&&!await downloads.spaceAvailable(task,false,
            downloads.spaceRequirement(task,false)+plan.missing.size*65536))throw fail('BUSY','媒体库可用空间不足');
          ({created}=await episodeNfo.repair(current,s,id,plan.missing,detail,valid,checked));
        }
        valid();
        const after=await inventory(current,pendingRevision);
        valid();
        const done=[...after.existing].filter(ep=>ep.nfoPending).map(ep=>[ep,ep.nfoPending,ep.nfoIdentity]);
        if(done.length){
          for(const [ep] of done)clearPendingNfo(ep);
          await save(()=>{for(const [ep,prior,identity] of done){
            ep.nfoPending=prior;
            if(identity!==undefined)ep.nfoIdentity=identity;
          }});
        }
        if(job)job.done=created;
        return {created,pending:after.total-after.ready};
      },{skipClean:true});
    }finally{active.delete(k);drain.resolve();}
  }

  function retry(body,auth,mature,schedule){
    const {source:s,seriesId:id}=body;
    const guard=()=>{
      if(!s||!id||!writable(auth,s,id)||body.adult!==true&&mature?.(s+'|'+id))notAllowed();
    };
    guard();
    const rows=owners(s,id);
    if(!rows.some(eligible)||body.adult!==true&&rows.some(t=>isMature(t)||isMature(t.libraryData)))notAllowed();
    if(!proof()||blocked(s,id))protectedFile();
    if(downloads.hasReservedSeason(s,id)||active.has(key(s,id)))throw fail('BUSY','请等待本季任务结束');
    return schedule(async job=>{
      const {created,pending}=await run(s,id,guard,{job});
      job.report={created,pending};
      job.note='已补齐 '+created+' 份分集 NFO'+(pending?'，还有 '+pending+' 份待核实':'');
    });
  }

  async function scan(pendingOnly=false){
    if(scanning||closed||!proof())return;
    scanning=true;
    const result={checked:0,created:0,pending:0,failed:0};
    try{
      const seasons=new Map(),revision=proof();
      for(const t of downloads.shelfTasks())if(eligible(t)&&t.episodes.some(e=>original(e)&&(!pendingOnly||e.nfoPending===revision)))
        seasons.set(key(t.source,t.seriesId),t);
      for(const {source:s,seriesId:id} of seasons.values()){
        if(closed||proof()!==revision)break;
        if(blocked(s,id)||active.has(key(s,id))||downloads.hasReservedSeason(s,id))continue;
        try{
          const r=await run(s,id,null,{pendingOnly});
          result.checked++;result.created+=r.created;result.pending+=r.pending;
        }catch(e){
          result.failed++;
          log(JSON.stringify({event:'episode_nfo_retry_deferred',...nfoFailure(e)}));
        }
      }
      if(!pendingOnly||result.checked||result.failed)log(JSON.stringify({event:'episode_nfo_checked',...result}));
      return result;
    }finally{scanning=false;}
  }
  function start(){
    if(timer)return;
    closed=false;due=now()+interval;
    timer=setInterval(()=>{
      if(scanning||!proof())return;
      const pendingOnly=now()<due;
      if(!pendingOnly)due=now()+interval;
      scan(pendingOnly).catch(()=>log(JSON.stringify({event:'episode_nfo_scan_failed'})));
    },retryInterval).unref();
  }
  return {status,retry,scan,start,busy:()=>scanning||active.size>0,
    stop(){closed=true;clearInterval(timer);timer=null;return Promise.all(active.values());}};
}
