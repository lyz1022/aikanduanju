// 仅响应用户发起的本季检查。进度和检查凭据只留在本进程，退出或重启不会重新调度。
import {randomUUID} from 'node:crypto';
import {fail} from './errors.mjs';
import {inspectMedia} from './offline-inspect.mjs';
import {compareEdition} from './edition-evidence.mjs';

const bad=m=>{throw fail('BAD_INPUT',m);};
const expired=()=>bad('检查结果已失效，请重新检查本季片源');
const deny=()=>{throw fail('PROTECTED','请核对本季归属、文件管理和下载权限');};
const busy=()=>{throw fail('BUSY','本季正在处理或受保护，请稍后再试');};
const blocked=message=>({state:'blocked',message});
const lifetime=15*60*1000,history=24*60*60*1000;
const timeLimit='确认已过期。请重新检查后再选择替换。';
const changed='本季分集或文件已变化。请重新检查。';

// 不用列表位置猜号码，不把目录换号、重新排序或缺口当成平台换片。
export async function editionDirectory(catalog,source,seriesId){
  const d=await catalog.detail(source,seriesId,{verifyIdentity:true,freshSeason:true});
  if(source!=='hongguo'||d?.source!==source||String(d.id)!==seriesId||!d.builtin||
      d.provisional||d.numberConflict||d.countDisputed||d.directoryPending||d.orderPending||!Array.isArray(d.episodes)||!d.episodes.length)
    bad('本季来源或目录仍待核实，请先核对分集顺序');
  const ids=new Map(),numbers=new Set();
  for(const e of d.episodes){
    const n=Number(/^第\s*(\d+)\s*集$/.exec(e.name||'')?.[1]);
    if(typeof e.id!=='string'||!e.id||ids.has(e.id)||!Number.isSafeInteger(n)||n<1||numbers.has(n))
      bad('来源目录没有唯一的集号和分集 ID，请先核对分集顺序');
    ids.set(e.id,n);numbers.add(n);
  }
  return ids;
}

export function createManualEditions({catalog,provider,downloads,dataDir,inventory,physical,permitted,
  checking,protectedSeason,backup,active,permits,now=Date.now}){
  const jobs=new Map();
  let running;
  function authorize(actor,s,id){
    if(!actor.valid?.(false)||!actor.valid.download?.()||!permits(actor,s,id)||
       actor.valid.localExclusive&&!actor.valid.localExclusive(s,id)){
      for(const j of jobs.values())if(j.uid===actor.uid&&j.source===s&&j.seriesId===id){
        j.abort.abort();jobs.delete(j.id);
      }
      deny();
    }
  }
  function context(actor,s,id){
    authorize(actor,s,id);
    if(s!=='hongguo'||typeof id!=='string'||!id)bad('当前来源不支持核对正片');
    const tasks=downloads.shelfTasks().filter(t=>t.source===s&&t.seriesId===id);
    if(!tasks.length)deny();
    if(downloads.hasReservedSeason?.(s,id)||checking(s,id)||protectedSeason(s,id)||downloads.archiveProtection?.(s,id)||
       downloads.hasPendingOrder?.(s,id)||tasks.some(t=>active(t)||t.recovered||t.merged?.status==='done'))busy();
    const rows=inventory(tasks,actor).filter(r=>r.primary);
    if(!rows.length)bad('本季没有可核对的独立分集');
    if(new Set(rows.map(r=>r.epId)).size!==rows.length||new Set(rows.map(r=>r.number)).size!==rows.length)
      bad('本季有重复的分集归属，请先核对文件');
    return rows;
  }
  const matches=(job,actor,b)=>job&&job.uid===actor.uid&&job.adult===actor.adult&&
    job.source===b.source&&job.seriesId===b.seriesId;
  // 结果的可查看时间与提交授权分开。过期或文件变化只保留只读对照，不下发旧引用。
  function invalidate(j,reason){
    j.readOnly=reason;
    j.offers.clear();j.files.clear();
    for(const item of j.items)delete item.ref;
  }
  function cleanup(){
    const at=now();
    for(const j of jobs.values()){
      if(!j.done)continue;
      if(!j.readOnly&&j.until<=at)invalidate(j,timeLimit);
      if(j.completedAt+history<=at){
        // 仅保留一个有界的过期提示，重开时不偷偷派发整季任务。
        j.items=[];j.roster=null;j.error='上次检查已超过 24 小时，请重新检查。';
      }
    }
  }
  function result(j){
    if(j.done&&!j.readOnly&&j.until<=now())invalidate(j,timeLimit);
    return {job:j.id,done:j.done,total:j.total,checked:j.checked,unchanged:j.unchanged,
      ...(j.done&&{completedAt:j.completedAt,confirmRemainingMs:j.readOnly?0:Math.max(0,j.until-now())}),
      ...(j.readOnly&&{readOnly:j.readOnly}),
      items:j.done&&!j.error?j.items.map(item=>({...item})):[],...(j.error&&{error:j.error})};
  }
  // 除原任务索引外，保留本轮实际见过的磁盘身份。只重新读属性，不重新向平台逐集请求。
  const roster=rows=>JSON.stringify(rows.map(r=>[r.key,r.season,r.file,r.trusted]).sort((a,b)=>a[0].localeCompare(b[0])));
  async function unchanged(j,rows){
    if(j.roster!==roster(rows))return false;
    const files=rows.filter(r=>j.files.has(r.key));
    for(let i=0;i<files.length;i+=6){
      const same=await Promise.all(files.slice(i,i+6).map(async r=>{
        if(!permitted(j.source,j.seriesId,r.epId,false))return false;
        try{
          const current=await physical(dataDir,r);
          return current.links===1&&current.identity===j.files.get(r.key);
        }catch{return false;}
      }));
      if(!same.every(Boolean))return false;
    }
    return true;
  }
  async function reopen(j,actor,rows){
    if(j.submitting)busy();
    if(j.done&&!j.error&&!j.readOnly){
      if(!await unchanged(j,rows)||j.roster!==roster(context(actor,j.source,j.seriesId)))invalidate(j,changed);
      if(jobs.get(j.id)!==j)expired();
      authorize(actor,j.source,j.seriesId);
      if(j.submitting)busy();
    }
    return result(j);
  }
  async function compare(r,ids,signal){
    const {source,seriesId,epId,number}=r;
    if(!r.trusted||ids.get(epId)!==number||!permitted(source,seriesId,epId,false))
      return blocked('原分集与当前片单无法一一对应，请先核对分集顺序');
    const before=await physical(dataDir,r);
    if(before.links!==1)return blocked('原片另有硬链接，请先核对本地文件');
    let local=r.info;
    if(!local||![local.duration,local.width,local.height].every(v=>Number.isFinite(v)&&v>0)){
      const meta=await inspectMedia(dataDir,r.file,{signal});
      if(!meta.ok)return blocked('原文件无法读取，请先做本地校验');
      local={...local,bytes:r.record.bytes,duration:meta.duration,width:meta.width,height:meta.height};
    }
    const evidence=await compareEdition({provider,epId,local,signal});
    signal.throwIfAborted();
    if((await physical(dataDir,r)).signature!==before.signature)return blocked('检查期间文件有变动，请重新核对');
    return {...evidence,identity:before.identity,local};
  }
  async function scan(j,rows,actor,signal){
    const {source:s,seriesId:id}=j;
    const ids=await editionDirectory(catalog,s,id);
    // 逐集查询，避免占满片源请求和 NAS 解码能力。某一集失败时不伪装为“无变化”。
    for(const r of rows){
      signal.throwIfAborted();
      authorize(actor,s,id);
      if(protectedSeason(s,id)||downloads.archiveProtection?.(s,id)||downloads.hasPendingOrder?.(s,id))busy();
      let evidence;
      try{evidence=await compare(r,ids,signal);}
      catch{evidence=blocked('暂时无法核对本集，请稍后重试');}
      signal.throwIfAborted();
      const {state,message,identity,local,remote}=evidence;
      if(identity)j.files.set(r.key,identity);
      if(state==='unchanged')j.unchanged++;
      else {
        const item={epId:r.epId,number:r.number,state,message,local,remote};
        if((state==='changed'||state==='uncertain')&&identity&&remote){
          item.ref=randomUUID();
          j.offers.set(item.ref,{r,identity,remote});
        }
        j.items.push(item);
      }
      j.checked++;
    }
    if(j.roster!==roster(context(actor,s,id)))expired();
  }
  function start(actor,b){
    if(b.ids!==undefined||b.episodeIds!==undefined)bad('按整季核对，无需预选分集');
    if([b.resume,b.refresh].some(v=>v!==undefined&&typeof v!=='boolean')||b.resume&&b.refresh)
      bad('请选择查看结果或重新检查');
    const {source,seriesId}=b;
    const rows=context(actor,source,seriesId);
    const prior=[...jobs.values()].find(j=>matches(j,actor,b));
    // 旧客户端没有重新检查按钮，保留其原先的显式发起语义。
    if(prior?.done&&b.resume)return reopen(prior,actor,rows);
    if(running){
      if(matches(running,actor,b)&&!running.abort.signal.aborted)return result(running);
      throw fail('BUSY','已有片源检查，请稍后再试');
    }
    if(prior?.submitting)busy();
    if(prior)jobs.delete(prior.id);
    if(jobs.size>=12){
      const oldest=[...jobs.values()].find(j=>j.done&&!j.submitting);
      if(!oldest)busy();
      jobs.delete(oldest.id);
    }
    const j={id:randomUUID(),uid:actor.uid,adult:actor.adult,source,seriesId,abort:new AbortController(),
      done:false,total:rows.length,checked:0,unchanged:0,items:[],offers:new Map(),files:new Map(),roster:roster(rows)};
    running=j;jobs.set(j.id,j);
    scan(j,rows.sort((a,b)=>a.number-b.number),actor,j.abort.signal).catch(e=>{
      j.error=j.abort.signal.aborted?'已取消检查':e.code==='BAD_INPUT'?e.message:'本季片源暂时无法核对，请稍后重试';
      j.offers.clear();
    }).finally(()=>{
      j.done=true;j.completedAt=now();j.until=j.completedAt+lifetime;
      if(running===j)running=null;
    });
    return result(j);
  }
  async function fetchEditions(actor,b){
    const {source,seriesId,refs}=b;
    if(b.confirm!==true||!Array.isArray(refs)||!refs.length||refs.some(v=>typeof v!=='string')||
      new Set(refs).size!==refs.length)bad('请选择需要替换的分集并确认');
    const j=[...jobs.values()].find(v=>matches(v,actor,b)&&v.done&&!v.error&&v.offers.has(refs[0]));
    if(!j||j.until<=now()||j.submitting)expired();
    const chosen=refs.map(ref=>j.offers.get(ref));
    if(chosen.some(o=>!o))expired();
    const versionOffers=chosen.map(({r,identity,remote})=>({
      id:randomUUID(),manual:true,initiatedBy:actor.uid,automatic:false,owner:r.owner,epId:r.epId,number:r.number,identity,
      duration:remote.duration||0,height:remote.height||0,bytes:remote.bytes||0
    }));
    async function verify(){
      if(j.readOnly||j.until<=now()||jobs.get(j.id)!==j)expired();
      if(!await unchanged(j,context(actor,source,seriesId)))expired();
      for(const {r,identity} of chosen){
        if(!permitted(source,seriesId,r.epId,false)||(await physical(dataDir,r)).identity!==identity)expired();
      }
      authorize(actor,source,seriesId);
      if(j.readOnly||j.until<=now()||jobs.get(j.id)!==j)expired();
    }
    j.submitting=true;
    try{
      try{await verify();}catch(error){invalidate(j,changed);throw error;}
      await backup();
      try{
        await downloads.replaceEpisodes({source,id:seriesId,mode:'revision',versionOffers,
          episodeIds:versionOffers.map(o=>o.epId),review:verify});
      }catch(error){
        if(['BAD_INPUT','EPISODE_CONFLICT','PROTECTED','NOT_FOUND'].includes(error.code))invalidate(j,changed);
        throw error;
      }
      for(const entry of jobs.values())if(entry.source===source&&entry.seriesId===seriesId&&entry.done)
        invalidate(entry,'本季已提交换片。请在下载任务中查看进度。');
      return {ok:true,message:'已将所选 '+refs.length+' 集加入下载任务。校验通过后自动替换，未通过的集数保留原片。'};
    }finally{j.submitting=false;}
  }
  function action(op,actor,b){
    cleanup();
    authorize(actor,b.source,b.seriesId);
    if(op==='versioncheck')return start(actor,b);
    if(op==='versionfetch')return fetchEditions(actor,b);
    const job=jobs.get(b.job);
    if(!matches(job,actor,b))expired();
    if(op==='versioncancel'){
      if(job.submitting)busy();
      job.abort.abort();jobs.delete(job.id);
      return {ok:true,done:true,message:'已取消检查'};
    }
    if(op!=='versionstatus')bad('请重新选择检查操作');
    return job.done?reopen(job,actor,context(actor,b.source,b.seriesId)):result(job);
  }
  return {action,busy:()=>!!running,stop(){running?.abort.abort();jobs.clear();}};
}
