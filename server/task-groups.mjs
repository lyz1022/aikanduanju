// 下载管理的只读投影。不能用汇总状态替代调度、归档或单任务重试的校验。
const nonempty=value=>typeof value==='string'&&value.trim()!=='';
const active=t=>['queued','running','paused','merging'].includes(t.status);
const byDate=(a,b)=>(a.createdAt||0)-(b.createdAt||0)||a.id.localeCompare(b.id);
const latest=(a,b)=>(b.updatedAt||0)-(a.updatedAt||0)||byDate(b,a);

function groupKey(t) {
  // 同一季已有的原片不能算成本次换片进度。
  if(t.replacement==='revision')return null;
  const lib=t.library;
  if(!nonempty(t.source)||!nonempty(t.seriesId)||!nonempty(lib?.groupId)||
      !Number.isSafeInteger(lib.season)||lib.season<1||lib.season>999||!nonempty(t.dir)||
      t.source==='archive'||t.recovered||!t.episodes.length)return null;
  const ids=new Set();
  for(const ep of t.episodes) {
    if(ep.provisional||!nonempty(ep.epId)||ids.has(ep.epId))return null;
    ids.add(ep.epId);
  }
  return JSON.stringify([t.source,t.seriesId,lib.groupId,lib.season,t.dir,lib.root,lib.seriesDir]);
}

export function taskGroups(tasks) {
  const groups=new Map();
  for(const task of tasks) {
    const key=groupKey(task)??task;
    if(!groups.has(key))groups.set(key,[]);
    groups.get(key).push(task);
  }
  const out=[];
  for(const rows of groups.values()) {
    // 正常的同季只有一个活跃任务。异常快照仍应逐条展示可操作的队列项。
    if(rows.filter(active).length>1)for(const t of rows)out.push([t]);
    else out.push(rows.sort(byDate));
  }
  return out;
}

function registered(task,ep,mergedIds) {
  if(ep.status!=='done'||ep.superseded)return false;
  if(task.replacement==='revision')return ep.revisionApplied===true;
  if(ep.inMerged)return task.merged?.status==='done'&&!!task.merged.file&&
    (!mergedIds||mergedIds.has(ep.epId));
  return !!ep.file&&ep.bytes>0;
}

// 旧索引只记录错误文本。用已知错误前缀选择固定说明，绝不拼接原文或上游参数。
function failureLabel(message) {
  const value=typeof message==='string'?message:'';
  if(/^(?:ENOSPC\b|EDQUOT\b|可用空间不足)/.test(value))return '可用空间不足，请释放空间后重试';
  if(/^(?:EACCES|EPERM|EROFS)\b/.test(value))return '文件写入受限，请核对存储目录权限';
  if(/^(?:ETIMEDOUT\b|ECONNABORTED\b|TIMEOUT\b|请求超时|连接超时)/i.test(value))return '请求超时，请稍后重试';
  if(/^(?:ECONNRESET\b|ENOTFOUND\b|ECONNREFUSED\b|源没有返回播放地址|上游没有返回分集长度)/.test(value))
    return '未能取得视频，请检查来源状态后重试';
  if(/^(?:ffmpeg 处理失败|转码文件|首块不是 MP4|分块长度不一致|新视频校验未通过)/i.test(value))
    return '视频处理或校验失败，请核对片源后重试';
  if(/^(?:已有同名文件|原分集已变化|原片已变化|请先.*核对分集顺序)/.test(value))
    return '原文件或分集顺序有变化，请在文件管理中核对';
  if(/^平台文件已再次变化/.test(value))return '平台文件已再次变化，请重新检查本季片源';
  if(/^新版分集|^平台视频和本地原片|^分集被改动/.test(value))return '新版与原片相同或校验未通过，已保留原片';
  return '下载未完成，请检查来源状态和存储空间后重试';
}

const mediaLabels=new Set(['分季 JSON 档案','整剧海报','分季海报','整剧 NFO','分季 NFO','背景图','海报','本地档案']);
const mediaMessages=new Set(['档案与应用记录不符，已保留原文件','无法核验媒体目录或档案','上次整理中断']);
const natural=n=>Number.isSafeInteger(n)&&n>=0?n:0;
function mediaSummary(data) {
  if(!['complete','pending','failed','processing'].includes(data?.state))return;
  const missing=Array.isArray(data.missing)?data.missing.filter(name=>mediaLabels.has(name)):[];
  return {state:data.state,attempts:natural(data.attempts),nextRetryAt:natural(data.nextRetryAt),missing,
    message:mediaMessages.has(data.message)?data.message:''};
}
function mergeSummary(merged) {
  if(!merged||merged.status==='none')return;
  if(merged.status==='done')return {status:'done',hasFile:!!merged.file,bytes:natural(merged.bytes),
    duration:Number.isFinite(merged.duration)?merged.duration:0};
  if(merged.status==='failed')return {status:'failed',error:/^合并(?:未通过校验|校验未通过)/.test(merged.error)?
    '合并未通过校验':'合并失败，请在文件管理中检查分集和存储空间'};
  if(merged.status==='skipped')return {status:'skipped',error:'本次未合并，请核对分集列表'};
  if(merged.status==='running')return {status:'running'};
}

function failureOf(t,ep,i,canRetry) {
  const index=Number.isSafeInteger(ep.index)&&ep.index>=0?ep.index:i;
  const number=natural(ep.number);
  return {taskId:t.id,status:'failed',canRetry,index,
    name:number?'第 '+number+' 集':'分集（原索引 '+index+'）',error:failureLabel(ep.error)};
}

const displayTitle=s=>typeof s==='string'&&!/[\\/\x00-\x1f]|(?:authorization|cookie|token|password)\s*[:=]/i.test(s)?s:'';
function poster(src) {
  if(typeof src!=='string')return '';
  if(/^\/api\/(?:offline\/poster\/[\w-]+(?:\?v=\d+)?|cover\?source=[\w.-]+&id=[\w-]+)$/.test(src))return src;
  // 保留无凭据的图片地址。临时签名、播放地址和绝对文件路径不随任务摘要下发。
  return /^https?:\/\/[\w.-]+(?::\d+)?\/[^?#\s]+?\.(?:png|webp|jpe?g|avif)$/i.test(src)?src:'';
}
// 历史只传原集号区间，不传原文件路径、分集 ID 或内部换片凭据。
function episodeRanges(list){
  const numbers=list.map(ep=>ep.number).filter(n=>Number.isSafeInteger(n)&&n>0).sort((a,b)=>a-b);
  const ranges=[];
  for(let i=0;i<numbers.length;i++){
    const start=numbers[i];
    while(numbers[i+1]===numbers[i]+1)i++;
    ranges.push(start===numbers[i]?String(start):start+'–'+numbers[i]);
  }
  return ranges.join('、');
}
function taskSummary(row) {
  const {id,source,seriesId,archiveSource,adult,status,subscription,mergeOnly,merge,queuePosition,
    queueSize,waitingForSource,pauseReason,createdAt,updatedAt,library}=row;
  return {id,source,seriesId,archiveSource,adult,status,subscription,mergeOnly,merge,queuePosition,
    queueSize,waitingForSource,pauseReason,createdAt,updatedAt,summary:true,
    ...(row.replacement==='revision'&&{replacement:'revision'}),
    title:displayTitle(row.title)||'未命名剧目',cover:poster(row.cover),
    library:library?{season:library.season,groupId:library.groupId,seriesName:displayTitle(library.seriesName)}:null,
    quality:['best','auto','compat','1080p','720p','540p','480p','360p'].includes(row.quality)?row.quality:'auto',
    ...(row.fallback?.endsWith?.('已下载 360P 兼容版（H.264）')&&{fallback:'已下载 360P 兼容版（H.264）'})};
}

// 只核对可能已经补回的失败分集。普通完成记录按现有登记计数，首屏不逐文件探测。
export async function groupSummary(owners,{rows,verify,excluded,recovered,members=owners}) {
  const recent=owners.toSorted(latest),running=recent.find(active);
  const isolated=owners.length===1;
  const entries=new Map(),toVerify=new Set();
  for(const t of recent) {
    const mergedIds=Array.isArray(t.merged?.episodeIds)?new Set(t.merged.episodeIds):null;
    const canRetry=['done','failed'].includes(t.status)&&!t.episodes.some(ep=>ep.status==='pending');
    t.episodes.forEach((ep,i)=>{
      if(ep.superseded)return;
      // 无法确认身份的旧任务单列，保留原有分集顺序，不按位置跨任务合并。
      const key=isolated?i:ep.epId;
      if(!entries.has(key))entries.set(key,{id:ep.epId});
      const entry=entries.get(key);
      if(registered(t,ep,mergedIds))entry.owner??=t;
      else if(ep.status==='failed') {
        if(!entry.failure||(!entry.failure.canRetry&&canRetry))entry.failure={t,ep,i,canRetry};
        if(ep.epId)toVerify.add(ep.epId);
      } else if(active(t))entry.working=true;
      else if(ep.status!=='done'&&['interrupted','failed','canceled'].includes(t.status)) {
        entry.pending??={t,ep};
        if(ep.epId)toVerify.add(ep.epId);
      }
    });
  }
  let confirmed,verificationPending=false;
  if(toVerify.size) {
    try {confirmed=await verify(owners,[...toVerify]);}
    catch {verificationPending=true;}
  }
  const failed=[],pending=new Set();
  let done=0,supplemented=0,removed=0;
  for(const {id,owner,failure,working,pending:unfinished} of entries.values()) {
    if(id&&excluded(owners[0],id)){removed++;continue;}
    if(failure||unfinished) {
      const {t,ep,i,canRetry}=failure||unfinished;
      // 修复或升级未完成时，原文件仍存在并不代表替换成功。
      const original=ep.replaces&&members.find(o=>o.id===ep.replaces);
      if(confirmed?.has(id)&&!original?.episodes.some(e=>e.epId===id&&!e.superseded)) {
        done++;supplemented++;recovered?.(id);
      } else if(!working) {
        if(failure)failed.push(failureOf(t,ep,i,canRetry));
        else pending.add(t);
      }
    } else if(owner)done++;
  }
  const total=entries.size;
  const outstanding=new Set([...failed.map(e=>e.taskId),...[...pending].map(t=>t.id)]);
  const unresolved=recent.find(t=>outstanding.has(t.id)&&t.status!=='canceled')||recent.find(t=>outstanding.has(t.id));
  const retryIds=running||verificationPending?[]:owners.filter(t=>outstanding.has(t.id)&&
    !t.episodes.some(ep=>ep.status!=='done'&&excluded(t,ep.epId))).map(t=>t.id);
  const media=recent.find(t=>t.mediaStatus?.state==='processing')||recent.filter(t=>t.mediaStatus).sort((a,b)=>
    (b.mediaStatus.checkedAt||b.mediaProcessedAt||0)-(a.mediaStatus.checkedAt||a.mediaProcessedAt||0))[0];
  // 视频已落盘但档案或收尾失败的任务没有待重下的分集，仍须单独提示处理。
  const finalizer=recent.find(t=>t.status==='failed'&&t.episodes.length&&t.episodes.every(e=>e.status==='done'));
  const primary=running||unresolved||finalizer||recent[0];
  const primaryRow=rows.get(primary.id);
  const row={...taskSummary(primaryRow),memberIds:owners.map(t=>t.id),episodes:failed,supplemented,
    processedAt:Math.max(...owners.map(t=>rows.get(t.id).processedAt||0)),
    mediaStatus:mediaSummary(media?.mediaStatus),mediaTaskId:media?.id,
    ...(owners.length>1&&{retryIds,hideIds:owners.filter(t=>!active(t)&&t.mediaStatus?.state!=='processing').map(t=>t.id)}),
    retryTaskId:outstanding.size===1&&retryIds.length===1?retryIds[0]:null,verificationPending};
  if(primary.replacement==='revision'){
    const applied=e=>e.status==='done'&&e.revisionApplied===true;
    row.revisionEpisodes={applied:episodeRanges(primary.episodes.filter(applied)),
      remaining:episodeRanges(primary.episodes.filter(e=>!applied(e)))};
  }
  // 首屏不含私有目录，操作始终传子任务 ID。补集任务没有海报时沿用原季的本地海报。
  const local=recent.map(t=>rows.get(t.id)).find(t=>t.cover?.startsWith('/api/offline/poster/'));
  if(local){row.cover=poster(local.cover);row.remoteCover=poster(local.remoteCover);}
  // 签名图和无扩展名的图床地址不出现在摘要里。图片请求按已授权任务查本地和缓存，
  // 不能让一集下载成功就被当成本地海报已经可用。地址不随逐集进度变动。
  const remote=local?local.remoteCover:primaryRow.cover;
  if((!remote&&row.source==='hongguo'&&/^\d{1,30}$/.test(row.seriesId)||
      /^https?:\/\//i.test(remote)&&!poster(remote))&&/^dl-[a-z0-9]+-[a-f0-9]{6}$/.test(primary.id)){
    const src=local&&row.cover||'/api/offline/poster/'+primary.id;
    row.cover=src+(src.includes('?')?'&':'?')+'fallback=1';
    delete row.remoteCover;
  }
  const merge=recent.find(t=>['done','failed','running'].includes(t.merged?.status));
  row.merged=mergeSummary(merge?rows.get(merge.id).merged:primaryRow.merged);
  if(primary===finalizer) {
    row.finalizationFailed=true;
    row.error='视频已下载，任务收尾失败，请在文件管理中核对分集和资料';
  } else if(!running&&!unresolved&&total&&done+removed===total)row.status='done';
  else if(row.status==='failed')row.error=failureLabel(primaryRow.error);
  if(row.retryTaskId&&(['interrupted','canceled'].includes(primary.status)||primary.episodes.some(ep=>ep.status==='pending')))
    row.retryWhole=true;
  const writing=running?.episodes.find(e=>e.status==='running');
  const fraction=writing?.total>0?Math.min(1,(writing.bytes||0)/writing.total):0;
  const percent=total?Math.min(done===total?100:99,Math.round(100*(done+fraction)/total)):0;
  row.progress={bytes:natural(primaryRow.progress.bytes),total,done,failed:failed.length,recovered:0,excluded:removed,percent};
  return row;
}
