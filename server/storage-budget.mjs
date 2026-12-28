// 预览只读已验收文件和队列。执行前独立读取 statfs，不以样本区间决定能否写入。
import fs from 'node:fs/promises';
import path from 'node:path';
import {fail} from './errors.mjs';
import {checkPath} from './library.mjs';

const GiB=1024**3;
const valid=n=>Number.isSafeInteger(n)&&n>=0;
const range=(min,max=min)=>valid(min)&&valid(max)&&min<=max?{min,max}:null;
// 未知项不提供完整区间，已核实的部分仍是独立的需求。未知标记直到输出时才转回 null。
function combine(a,b,fold){
  const known=range(fold(a?.min??0,b?.min??0),fold(a?.max??0,b?.max??0));
  if(known&&(!a||!b||a.partial||b.partial))known.partial=true;
  return known;
}
const plus=(a,b)=>combine(a,b,(x,y)=>x+y);
const peak=(a,b)=>combine(a,b,Math.max);
const complete=amount=>amount?.partial?null:amount;
function unwritten(amount,written){
  if(!amount)return null;
  const left=range(Math.max(0,amount.min-written),Math.max(0,amount.max-written));
  if(left&&amount.partial)left.partial=true;
  return left;
}
const balance=(free,amount)=>valid(free)&&complete(amount)?{min:free-amount.max,max:free-amount.min}:null;
export const storageReserve=(policy,s,id)=>Math.ceil(Math.max(0,Number(policy.minFreeGB?.(s,id)??0))*GiB);

// statfs.bavail 已扣除原片、已落盘的临时文件和回收区。保留量是同卷下限，只扣一次。
export function volumeBudget({roles=[],freeBytes,queued=range(0),addition=range(0),recycleBytes=null,
  mergePeak=range(0),transcodePeak=range(0),reserveBytes=0}){
  const base=plus(queued,addition);
  const overhead=plus(plus(transcodePeak,mergePeak),range(reserveBytes));
  const known=[queued,addition,mergePeak,transcodePeak].reduce((sum,item)=>sum+(item?.max||0),reserveBytes);
  return {roles,freeBytes,queued:complete(queued),addition:complete(addition),reserveBytes,recycleBytes,
    mergePeak:complete(mergePeak),transcodePeak:complete(transcodePeak),
    balance:balance(freeBytes,base),remaining:balance(freeBytes,plus(base,overhead)),
    insufficient:valid(freeBytes)&&known>=freeBytes};
}

// 暂存会随一次转码结束而释放。按卷总量而非当前剩余量保留 5%，
// 最少 4 MiB，最多 64 MiB。与视频同卷时取两项的较高值，不重复扣除。
const MiB=1024**2;
export function stageReserve(totalBytes,mediaFloor=0){
  const margin=valid(totalBytes)&&totalBytes>0?Math.ceil(totalBytes/20):64*MiB;
  return Math.max(mediaFloor,Math.min(64*MiB,Math.max(4*MiB,margin)));
}

// 极空间会把两个不同存储池映射到同一虚拟设备。展示时按已核实的总容量区分，
// 实际写入预占仍保守按设备号互斥，避免容量调整或挂载变化期间绕开原有保护。
function reportVolume(device,totalBytes){
  return JSON.stringify([String(device),valid(totalBytes)?totalBytes:null]);
}

export async function measureVolume(dir){
  const st=await fs.stat(dir,{bigint:true});
  if(!st.isDirectory())throw fail('DOWNLOAD','无法核实存储目录');
  const {bavail,bsize,blocks}=await fs.statfs(dir,{bigint:true});
  return {device:String(st.dev),freeBytes:Number(bavail*bsize),totalBytes:Number(blocks*bsize)};
}

// 在 statfs 返回前，另一任务可能已经把预占变成真实文件，甚至已经释放登记。
// 给每次在途量测单独记录这段时间内减少的预占和实际写入，不能只对照前后两次的任务列表。
export function createStorageGuard(measure=measureVolume){
  const claims=new Map(),readers=new Set();
  function account(owner,device,bytes){
    if(!bytes)return;
    for(const reader of readers){
      if(reader.owner===owner)continue;
      reader.changes.set(device,(reader.changes.get(device)||0)+bytes);
    }
  }
  function release(owner){
    const entry=claims.get(owner);
    if(!entry)return;
    // FFmpeg 结束时最后一段可能尚无进度回执。保守保留未报告部分到本次量测结束。
    account(owner,entry.device,entry.left);
    claims.delete(owner);
  }
  function written(owner,bytes){
    const entry=claims.get(owner);
    if(!entry||!valid(bytes)||bytes<=entry.written)return;
    account(owner,entry.device,bytes-entry.written);
    entry.written=bytes;
    entry.left=Math.max(0,entry.bytes-bytes);
  }
  function claimed(device,totalBytes){
    let bytes=0;
    for(const entry of claims.values())if(entry.device===device&&
      (!valid(totalBytes)||!valid(entry.totalBytes)||entry.totalBytes===totalBytes))bytes+=entry.left;
    return bytes;
  }
  async function check(dir,{owner,bytes=0,reserveBytes=0,hold=false,stageFor,outputBytes=0,minRequirement=0}={}){
    const media=stageFor?await measure(stageFor):null;
    if(stageFor&&media?.device==null)throw fail('DOWNLOAD','无法核实媒体卷');
    for(let attempt=0;attempt<2;attempt++){
      const reader={owner,changes:new Map()};
      readers.add(reader);
      let result;
      try{result=await measure(dir);}
      finally{readers.delete(reader);}
      const {device,freeBytes}=result;
      if(device==null||!valid(freeBytes)||!valid(bytes)||!Number.isFinite(reserveBytes)||reserveBytes<0)
        throw fail('DOWNLOAD','无法核实存储空间，已停止写入');
      const shared=media&&media.device===device;
      const reserve=media?stageReserve(result.totalBytes,shared?reserveBytes:0):reserveBytes;
      const needed=Math.max(bytes+(shared?outputBytes:0),minRequirement-reserve);
      if(!valid(needed))throw fail('DOWNLOAD','无法核实所需空间');
      let floor=reserve,total=needed;
      for(const [key,entry] of claims){
        if(key===owner||entry.device!==device)continue;
        total+=entry.left;
        floor=Math.max(floor,entry.reserveBytes);
      }
      const available=freeBytes-total-floor;
      if(available<=(reader.changes.get(device)||0)){
        // 读数可能已经包含并发写入，或登记因取消而释放。只在这一项会改变结论时复核一次。
        if(available>0&&attempt===0)continue;
        throw Object.assign(new Error(media?'转码临时空间不足':'媒体库空间不足'),{
          code:'ENOSPC',bytes,stage:!!media,reserveBytes:reserve,requiredBytes:needed+reserve,
          freeBytes:Math.max(0,freeBytes-(total-needed)-(reader.changes.get(device)||0))
        });
      }
      // 当前读数、其他槽的登记与本次预占的提交之间没有新的等待点。
      if(hold){
        release(owner);
        claims.set(owner,{device,totalBytes:result.totalBytes,bytes,left:bytes,written:0,reserveBytes:reserve});
      }
      return {freeBytes,reserveBytes:reserve,requiredBytes:needed+reserve};
    }
  }
  return {check,release,written,claimed};
}

const seasonKey=(s,id)=>JSON.stringify([s,id]);
const pending=t=>['queued','running','paused','merging'].includes(t.status);
const diskId=st=>st.dev+':'+st.ino;
const activeEp=ep=>ep.status==='pending'||ep.status==='running';

function validate(request){
  const {source,id,operation,ids,quality,additional}=request||{};
  const token=value=>typeof value==='string'&&value.trim()&&value.length<=512;
  if(!token(source)||!token(id)||!['download','subscription','repair','upgrade','redownload','merge'].includes(operation)||
      (quality!==undefined&&!token(quality))||(additional!=null&&!valid(additional))||
      (ids!=null&&(!Array.isArray(ids)||ids.length>10000||!ids.every(token)||new Set(ids).size!==ids.length)))
    throw fail('BAD_INPUT','空间预览范围无效');
}

// 毫秒时间戳与下载发布时 Node 的普通 Stats.mtimeMs 同精度。dev/ino 保留完整 64 位。
async function verified(dir,ep){
  if(!ep.file||path.basename(ep.file)!==ep.file||!valid(ep.bytes)||!ep.bytes||!Number.isFinite(ep.modified))return null;
  const st=await fs.lstat(path.join(dir,ep.file),{bigint:true}).catch(()=>null);
  if(!st?.isFile()||Number(st.size)!==ep.bytes||
    Number(st.mtimeMs)+Number(st.mtimeNs%1000000n)/1e6!==ep.modified)return null;
  return diskId(st);
}

// 没有待下载分集的实测参数时，只采用同季、同请求档且输出类型唯一的历史样本。
// 编码、实际档位、尺寸、30 秒时长段或是否经过 VVC 转码不同，均不混用。
function sample(profile,ep,physical){
  if(!ep.codec||!(ep.width>0&&ep.height>0&&Number.isFinite(ep.duration)&&ep.duration>0)||
      ep.fallback||ep.error||ep.provisional||(ep.meta?.size&&ep.meta.size!==ep.bytes)||
      profile.entities.has(physical)||profile.ids.has(ep.epId))return;
  const kind=JSON.stringify([ep.codec,ep.quality,ep.width,ep.height,Math.ceil(ep.duration/30),!!ep.stageBytes]);
  profile.entities.add(physical);
  profile.ids.add(ep.epId);
  profile.example=ep;
  profile.kinds.add(kind);
  profile.min=Math.min(profile.min,ep.bytes);
  profile.max=Math.max(profile.max,ep.bytes);
  profile.stageMin=Math.min(profile.stageMin,ep.stageBytes??0);
  profile.stageMax=Math.max(profile.stageMax,ep.stageBytes??0);
}
function evidence(profile){
  if(!profile||profile.kinds.size!==1||profile.ids.size<10)return {bytes:null,stage:null};
  return {bytes:range(profile.min,profile.max),stage:range(profile.stageMin,profile.stageMax),example:profile.example};
}
function higherQuality(next,old){
  return !!(next&&old&&next.width>=old.width&&next.height>=old.height&&
    next.width*next.height>old.width*old.height&&Math.ceil(next.duration/30)===Math.ceil(old.duration/30));
}
async function collect(dataRoot,tasks,wanted){
  const result=new Map();
  for(const t of tasks){
    const key=seasonKey(t.source,t.seriesId);
    if(!wanted.has(key))continue;
    if(!result.has(key))result.set(key,{done:new Map(),movies:[],covered:new Set(),pending:new Set(),profiles:new Map(),dir:t.dir});
    const season=result.get(key);
    if(pending(t))for(const ep of t.episodes)if(activeEp(ep))season.pending.add(ep.epId);
    if(t.merged?.status!=='done'&&!t.episodes.some(ep=>ep.status==='done'&&ep.file))continue;
    try{await checkPath(dataRoot,t.dir);}catch{continue;}
    // 与 scanSeries 一致，成片必须仍然存在，且只在清理过原分集时代表已完成的下载。
    if(t.merged?.status==='done'&&await verified(t.dir,t.merged)){
      const covered=t.merged.episodeIds||t.episodes.filter(e=>e.status==='done').sort((a,b)=>a.index-b.index).map(e=>e.epId);
      season.movies.push(covered);
      if(!t.keepEpisodes)for(const ep of t.episodes)
        if(ep.status==='done'&&ep.inMerged&&!ep.superseded)season.covered.add(ep.epId);
    }
    if(t.mergeOnly)continue;
    const q=t.quality||'auto';
    if(!season.profiles.has(q))season.profiles.set(q,{entities:new Set(),ids:new Set(),kinds:new Set(),
      min:Infinity,max:0,stageMin:Infinity,stageMax:0});
    const profile=season.profiles.get(q);
    const files=t.episodes.filter(e=>e.status==='done'&&!e.superseded&&!e.inMerged&&e.epId);
    for(let i=0;i<files.length;i+=16){
      const batch=files.slice(i,i+16);
      const entities=await Promise.all(batch.map(ep=>verified(t.dir,ep)));
      batch.forEach((ep,n)=>{
        if(!entities[n])return;
        season.done.set(ep.epId,ep);
        if(!['failed','canceled','interrupted'].includes(t.status)&&!t.recovered)sample(profile,ep,entities[n]);
      });
    }
  }
  return result;
}

export async function existingParent(dir){
  for(;;){
    try{await fs.stat(dir);return dir;}
    catch(err){if(err.code!=='ENOENT'||path.dirname(dir)===dir)throw err;}
    dir=path.dirname(dir);
  }
}
function empty(roles,freeBytes,recycleBytes){
  return {roles,freeBytes,recycleBytes,reserveBytes:0,queued:range(0),addition:range(0),mergePeak:range(0),transcodePeak:range(0)};
}

// 不请求上游，不扫描片库目录。只核对请求季和在途季的已登记分集。
// 暂存目录尚未创建时，按其首个真实父目录所在卷计量，不因预览 mkdir。
export async function estimateStorage({dataRoot,rootDir,stageRoot,tasks,policy={},request,measure=measureVolume,recycle}){
  validate(request);
  const {source,id,operation,ids,additional=0,quality=source==='hongguo'?'best':'auto'}=request;
  const work=tasks.filter(pending);
  const selectedKey=seasonKey(source,id);
  const wanted=new Set([selectedKey,...work.map(t=>seasonKey(t.source,t.seriesId))]);
  const seasons=await collect(dataRoot,tasks,wanted);
  const season=seasons.get(selectedKey);
  const rows=new Map(),locations=new Map();
  async function volume(dir,role){
    if(!locations.has(dir)){
      let device,freeBytes=null,totalBytes=null;
      try{
        if(role==='media')await checkPath(dataRoot,dir);
        const info=await measure(role==='stage'?await existingParent(dir):dir);
        if(info.device!=null&&valid(info.freeBytes)){device=String(info.device);freeBytes=info.freeBytes;totalBytes=info.totalBytes;}
      }catch{/* 仅预览不可用。不能借其他路径的容量。 */}
      const identity=device==null?Symbol():reportVolume(device,totalBytes);
      if(!rows.has(identity))rows.set(identity,{...empty([],freeBytes,recycle?0:null),totalBytes});
      locations.set(dir,rows.get(identity));
    }
    const row=locations.get(dir);
    if(!row.roles.includes(role)&&(role!=='recycle'||!row.roles.length))row.roles.push(role);
    return row;
  }
  const target=await volume(season?.dir||rootDir,'media');
  await volume(dataRoot,'data');
  const stage=await volume(stageRoot,'stage');
  // VVC 输入由 withEncoder 串行暂存并在让出编码器前释放。媒体输出和仍在合并的副本按任务累加。
  const staged=amount=>{
    stage.transcodePeak=peak(stage.transcodePeak,amount);
    if(amount?.max!==0)stage.reserveBytes=stageReserve(stage.totalBytes,stage.reserveBytes);
  };
  const floor=storageReserve(policy,source,id);
  target.reserveBytes=floor;
  const same=t=>t.source===source&&t.seriesId===id;
  const append=operation==='download'&&work.find(t=>same(t)&&!t.mergeOnly&&!t.subscription&&!t.replacement&&
    (t.status==='queued'||t.status==='running'&&!t._sealed));
  let merging=ids?.length>=2&&season?.movies.some(movie=>movie.length===ids.length&&movie.every((ep,i)=>ep===ids[i]));
  for(const task of work){
    const row=await volume(task.dir,'media');
    const taskFloor=storageReserve(policy,task.source,task.seriesId);
    row.reserveBytes=Math.max(row.reserveBytes,taskFloor);
    const known=seasons.get(seasonKey(task.source,task.seriesId));
    const typical=evidence(known?.profiles.get(task.quality||'auto'));
    let output=range(0);
    for(const ep of task.episodes){
      if(activeEp(ep)){
        const writing=ep.status==='running';
        const exact=writing&&ep.codec!=='vvc'&&valid(ep.total)&&ep.total>0;
        const vvc=writing&&ep.codec==='vvc';
        const supported=(!vvc||typical.stage?.max>0)&&
          (task.replacement!=='upgrade'||higherQuality(typical.example,known?.done.get(ep.epId)));
        const amount=exact?range(ep.total):supported?typical.bytes:null;
        // VVC 的 ep.bytes 是按原片时长换算的进度，不能冒充已写入的输出字节。
        const written=vvc?task._transcodeWritten:ep.bytes;
        row.queued=plus(row.queued,unwritten(amount,writing?written||0:0));
        output=plus(output,amount);
        if(task.source==='hongguo'&&!exact){
          if(task._stagedEpisode!==ep)staged(supported?typical.stage:null);
          else stage.reserveBytes=stageReserve(stage.totalBytes,stage.reserveBytes);
        }
      }else if(ep.status==='done')output=plus(output,range(ep.bytes));
    }
    if(task.merge&&task.merged?.status!=='done'&&task.episodes.length>1&&!task.episodes.some(ep=>ep.status==='failed')){
      const progress=task.merged?.status==='running'?task.merged.bytes||0:0;
      if(same(task))merging=true;
      // 已完成转码的兼容副本已经反映在 bavail 内。合并输出按转换后的实际输入量计。
      if(valid(task._mergeOutputBytes))output=range(task._mergeOutputBytes);
      else if(mixed(task.source,task.episodes))row.transcodePeak=peak(row.transcodePeak,null);
      row.mergePeak=plus(row.mergePeak,unwritten(output,progress));
    }
  }
  const typical=evidence(season?.profiles.get(append?.quality||quality));
  const merge=operation==='merge';
  const replace=['upgrade','repair','redownload'].includes(operation);
  const subscription=operation==='subscription';
  let output=range(0),count=0;
  if(!ids||additional!==0){
    target.addition=merge?range(0):null;
    if(merge||request.merge)target.mergePeak=plus(target.mergePeak,null);
    if(source==='hongguo'&&!merge)staged(null);
  }
  const inputs=[];
  for(const epId of ids||[]){
    const existing=season?.done.get(epId);
    if(merge){
      output=plus(output,existing?range(existing.bytes):null);
      if(existing)inputs.push(existing);
      continue;
    }
    if(season?.pending.has(epId)||(!replace&&(existing||season?.covered.has(epId)||policy.excluded?.(source,id,epId)))){
      if(subscription)output=plus(output,existing?range(existing.bytes):null);
      continue;
    }
    // 升级只取同季更高分辨率且时长段一致的实测样本，绝不用低画质原片推算。
    const supported=operation!=='upgrade'||higherQuality(typical.example,existing);
    const amount=supported?typical.bytes:null;
    target.addition=plus(target.addition,amount);
    output=plus(output,amount);
    if(source==='hongguo')staged(supported?typical.stage:null);
    count++;
  }
  // 追加选集沿用原任务的合并开关，原有分集在队列中已经计算过。
  if(append){
    if(append.merge&&merging)target.mergePeak=plus(target.mergePeak,output);
  }else if(!merging&&(merge||request.merge&&(subscription||count>1))){
    target.mergePeak=plus(target.mergePeak,ids?.length>=2?output:null);
    if(mixed(source,inputs))target.transcodePeak=peak(target.transcodePeak,null);
  }
  if(recycle){
    const seen=new Set();
    for(const file of recycle){
      const row=await volume(path.dirname(file),'recycle');
      const st=await fs.lstat(file,{bigint:true}).catch(()=>null);
      if(!st?.isFile()){row.recycleBytes=null;continue;}
      if(!seen.has(diskId(st))&&row.recycleBytes!==null)row.recycleBytes+=Number(st.size);
      seen.add(diskId(st));
    }
  }
  return {volumes:[...rows.values()].map(volumeBudget)};
}
function mixed(source,episodes){
  return source==='huolong'&&episodes.some(e=>e.codec==='hevc')&&episodes.some(e=>e.codec==='h264');
}
