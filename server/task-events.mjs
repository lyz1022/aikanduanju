import {taskGroups} from './task-groups.mjs';
import {episodeNumber,markGaps} from './episode-gaps.mjs';
import {createHash} from 'node:crypto';

// 小型回执与任务同一快照提交。旧任务按读取时的历史状态展示，直到下一次变更才落回执。
// 仅记录状态转换和本次结果，逐字节进度、视频 ID、路径、源错误与凭据都不进入事件。
const settled=new Set(['done','failed','paused','interrupted','canceled']);
const media=new Set(['pending','failed','complete','processing']);
const kinds=['download','supplement','merge','retry','resume','omitted','failure','verified','metadata','result'];
const compare=(a,b)=>a[0]-b[0]||kinds.indexOf(a[3])-kinds.indexOf(b[3])||
  (typeof a[6]==='string'?a[6].localeCompare(b[6]):(a[6]||0)-(b[6]||0));
const states=new Set([...settled,...media,'partial','mergeFailed','']);
const natural=x=>Number.isSafeInteger(x)&&x>=0;
const timestamp=x=>natural(x)&&x>0&&x<=8640000000000000?x:null;
const limit=256;

// 保留任务起点和首次失败，超限时明确标出省略的旧回执数，不能冒充全量历史。
function bounded(entries) {
  if(entries.length<=limit)return entries;
  const firstFailure=entries.find(e=>e[3]==='failure');
  const keep=entries.filter((e,i)=>i===0||e===firstFailure);
  const rest=entries.filter((e,i)=>i!==0&&e!==firstFailure);
  const removed=rest.splice(0,entries.length-limit+1);
  const count=removed.reduce((sum,e)=>sum+(e[3]==='omitted'?e[5]:1),0);
  const last=removed.at(-1);
  return [...keep,[last[0],null,last[2],'omitted','',count],...rest].sort(compare);
}
function safeTuple(tuple,version) {
  if(!Array.isArray(tuple)||tuple.length<4||tuple.length>8)return false;
  const [v,at,attempt,kind,state='',count=0,index=0,number=0]=tuple;
  const mergeRef=(kind==='merge'||kind==='result')&&typeof index==='string'&&/^dl-[a-z0-9]+-[0-9a-f]{6}$/.test(index);
  return natural(v)&&v<=version&&(at===null||timestamp(at)===at)&&natural(attempt)&&attempt>0&&
    kinds.includes(kind)&&states.has(state)&&natural(count)&&(natural(index)||mergeRef)&&natural(number);
}
function event(taskId,[version,at,attempt,kind,state,count,index,number]) {
  // 独立合并未产生成片时只有原任务持有回执。第七项是合并任务 ID，不是分集索引。
  if(typeof index==='string'){taskId=index;index=undefined;}
  return {taskId,version,at,attempt,kind,key:[taskId,version,attempt,kind,index??''].join(':'),
    ...(state&&{state}),...(count!==undefined&&{count}),...(index!==undefined&&{index}),...(number&&{number})};
}
function mark(task) {
  const m=task.mediaStatus;
  return {status:task.status,merged:task.merged?.status,media:media.has(m?.state)?m.state:'',
    attempts:m?.attempts,manual:!!m?.manual,processed:task.mediaProcessedAt,size:task.episodes.length};
}
function updated(a,b) {
  return a.media!==b.media||a.attempts!==b.attempts||a.manual!==b.manual||a.processed!==b.processed;
}
function episodes(task) {
  const failures=new Map();
  let done=0;
  task.episodes.forEach((ep,i)=>{
    // 后续升级可以接管文件，但不会抹掉这条任务当时已成功的事实。
    if(ep.status==='done')done++;
    if(ep.status==='failed')failures.set(natural(ep.index)?ep.index:i,natural(ep.number)?ep.number:0);
  });
  return {failures,done};
}
function outcome(t,stats) {
  if(t.status==='done'&&stats.failures.size)return 'partial';
  if(t.status==='done'&&t.merged?.status==='failed')return 'mergeFailed';
  return t.status;
}
function initial(task,supplement) {
  return task.mergeOnly?'merge':supplement?'supplement':'download';
}

// 同名档案受保护时不能从文件反推预期集合。入队时仅登记已核实目录摘要，不持久化原 ID 或地址。
export function directoryDigest(pairs){
  if(pairs.length<2||pairs.some(([id,n])=>typeof id!=='string'||!/^[\w.-]+$/.test(id)||!natural(n)||n<1)||
     new Set(pairs.map(([id])=>id)).size!==pairs.length)return;
  const ordered=pairs.toSorted((a,b)=>a[1]-b[1]);
  if(ordered.some(([,n],i)=>n!==ordered[0][1]+i))return;
  return createHash('sha256').update(JSON.stringify(ordered)).digest('hex');
}
function expectedDirectory(t,d){
  if(!d||d.source!==t.source||d.id!==t.seriesId||d.finished!==true||d.subscriptionComplete!==true||
    d.numberConflict||d.countDisputed||d.provisional||d.directoryPending||d.gapLabel||d.gapRanges?.length||
    d.totalEpisodes!==d.episodes?.length||!Array.isArray(d.episodes))return;
  const pairs=d.episodes.map(e=>[e?.id,episodeNumber(e)]);
  if(pairs.every(([,n],i)=>n===(d.numberStart||1)+i))return directoryDigest(pairs);
}

// 只保留这次实际入队的缺口。季档案写入新片单后原缺口会消失，重试时也不能带上已补回的旧集。
function gapCandidates(task,old) {
  const missing=new Map();
  for(const t of old)for(const ep of t.episodes)
    if(ep.status==='failed'&&!ep.provisional&&ep.epId&&ep.number)missing.set(ep.epId,ep.number);
  const list=old.findLast(t=>t.archiveList)?.archiveList;
  const proof={};
  if(list?.gapLabel&&Array.isArray(list.rows)&&natural(list.total)&&list.total>0)
    markGaps(proof,list.rows.map(r=>r?.number),list.total,list.first||1);
  // 旧列表只有摘要时，必须能逐行复原相同的明确缺口；总数差额和冲突提示不是缺口。
  const ranges=proof.gapLabel&&proof.gapLabel===list?.gapLabel?proof.gapRanges.slice(0,6):[];
  return task.episodes.filter(ep=>!ep.provisional&&ep.epId&&natural(ep.number)&&ep.number>0&&
    (missing.get(ep.epId)===ep.number||episodeNumber(ep)===ep.number&&ranges.some(([a,b])=>ep.number>=a&&ep.number<=b)))
    .map(ep=>ep.number);
}
function history(task,supplement) {
  const info=mark(task),stats=episodes(task);
  const entries=[[0,timestamp(task.createdAt),1,initial(task,supplement)]];
  for(const [index,number] of stats.failures)entries.push([0,null,1,'failure','',1,index,number]);
  if(info.media)entries.push([0,timestamp(task.mediaStatus.checkedAt),1,'metadata',info.media]);
  // 旧 updatedAt 还会随进度、暂停及归档而变化，不冒充下载、校验的精确时间。
  if(settled.has(info.status))entries.push([0,null,1,'result',outcome(task,stats),stats.done]);
  return {info,stats,entries:bounded(entries.sort(compare)),attempt:1,startDone:stats.done,legacy:true};
}

export function createTaskEvents({onEvent,detailFor,log=()=>{}}={}) {
  let committed=new Map(),version=0,unreadable;
  let merging=new Map();
  function disable(state) {
    // 不猜测损坏或新版本回执的含义，不用新事件覆盖原件，也不阻断原任务读取。
    unreadable=state;
    log(JSON.stringify({event:'task_timeline_unavailable'}));
  }
  function restore(tasks,state) {
    const next=new Map(),open=new Map();
    const revision=state?.version??0;
    if(state!==undefined&&(!natural(state?.version)||!state.rows||typeof state.rows!=='object'||Array.isArray(state.rows)))
      return disable(state);
    for(const group of taskGroups(tasks))for(const [i,t] of group.entries()) {
      const entries=state?.rows[t.id];
      if(entries===undefined) {next.set(t.id,history(t,i>0));continue;}
      if(!Array.isArray(entries)||!entries.length||entries.some(e=>!safeTuple(e,revision)))return disable(state);
      const seen=new Set();
      const ordered=entries.toSorted(compare).filter(tuple=>{
        const {key}=event(t.id,tuple);
        if(seen.has(key))return false;
        seen.add(key);return true;
      });
      const stats=episodes(t);
      for(const entry of ordered)if(typeof entry[6]==='string'){
        if(entry[3]==='merge')open.set(entry[6],{owner:t.id,entry});
        else open.delete(entry[6]);
      }
      const own=ordered.filter(e=>typeof e[6]!=='string');
      if(!own.length)return disable(state);
      const gaps=state?.gaps?.[t.id];
      const expected=state?.expected?.[t.id];
      next.set(t.id,{info:mark(t),stats,entries:ordered,attempt:own.at(-1)[2],
        gaps:Array.isArray(gaps)&&gaps.every(n=>natural(n)&&n>0)?gaps:[],
        expected:typeof expected==='string'&&/^[a-f0-9]{64}$/.test(expected)?expected:undefined,
        startDone:own.findLast(e=>e[3]==='result')?.[5]||0});
    }
    committed=next;
    merging=open;
    version=revision;
  }

  function prepare(tasks,temporary=[]) {
    if(unreadable!==undefined)return {state:unreadable,commit(){}};
    const before=committed,next=new Map(),fresh=[];
    const revision=version+1;
    let groups;
    for(const t of tasks) {
      const prev=before.get(t.id),info=mark(t);
      // 进度保存无需重扫已结案长季。未结案分集仍以即将提交的状态为准。
      if(prev&&info.status===prev.info.status&&info.merged===prev.info.merged&&info.size===prev.info.size&&
          !updated(info,prev.info)&&settled.has(info.status)) {
        next.set(t.id,prev);continue;
      }
      const stats=episodes(t);
      const entries=[];
      let attempt=prev?.attempt||1,startDone=prev?.startDone||0,gaps=prev?.gaps;
      const add=(kind,at,...fields)=>{
        const tuple=[revision,timestamp(at),attempt,kind,...fields];
        entries.push(tuple);fresh.push(event(t.id,tuple));
      };
      if(!prev&&t.mergeOnly&&merging.has(t.id)) {
        // 成片已有独立任务，接管原入队回执，版本和事件键不变，不再发布一次。
        entries.push(merging.get(t.id).entry.slice(0,6));
      } else if(!prev) {
        groups??=new Map(taskGroups(tasks).flatMap(group=>group.map(row=>[row.id,group])));
        const members=groups.get(t.id);
        add(initial(t,members[0]!==t),t.createdAt);
        if(!t.mergeOnly&&members.length>1)
          gaps=gapCandidates(t,members.filter(other=>before.has(other.id)&&!other.mergeOnly&&!other.recovered));
      } else if(info.status==='queued'&&settled.has(prev.info.status)) {
        startDone=stats.done;
        if(prev.info.status==='paused')add('resume',t.updatedAt);
        else {
          gaps=t.episodes.filter(ep=>ep.status==='pending'&&ep.number&&prev.stats.failures.get(ep.index)===ep.number)
            .map(ep=>ep.number);
          attempt++;add('retry',t.updatedAt);
        }
      }
      for(const [index,number] of stats.failures)if(!prev?.stats.failures.has(index))
        add('failure',t.updatedAt,'',1,index,number);
      const terminal=settled.has(info.status)&&info.status!==prev?.info.status;
      if(terminal&&stats.done>startDone&&!t.mergeOnly&&!t.recovered)
        add('verified',t.updatedAt,'',stats.done-startDone);
      if(info.media&&(!prev||updated(info,prev.info)))
        add('metadata',info.manual?t.mediaStatus.nextRetryAt:t.mediaStatus.checkedAt||t.mediaProcessedAt,info.media);
      if(terminal)add('result',t.updatedAt,outcome(t,stats),stats.done);
      const all=entries.length?bounded([...(prev?.entries||[]),...entries.sort(compare)]):prev.entries;
      const expected=prev?prev.expected:expectedDirectory(t,detailFor?.(t.id));
      next.set(t.id,{info,stats,entries:all,attempt,startDone,gaps,expected,legacy:prev?.legacy&&!entries.length});
    }
    const open=new Map(),jobs=new Map(temporary.map(t=>[t.id,t]));
    const attach=(owner,entry)=>{
      const prior=next.get(owner);
      next.set(owner,{...prior,legacy:false,entries:bounded([...prior.entries,entry])});
      fresh.push(event(owner,entry));
    };
    for(const [id,ref] of merging){
      const {owner,entry}=ref,prior=next.get(owner);
      if(!prior)continue;
      if(next.has(id)) {
        next.set(owner,{...prior,entries:prior.entries.filter(e=>e[6]!==id)});
        continue;
      }
      const job=jobs.get(id);
      if(job&&!settled.has(job.status)){open.set(id,ref);continue;}
      // 重启没有运行期输入。只补记中断，绝不由历史回执恢复合并或派发视频。
      const state=!job?'interrupted':job.status==='canceled'?'canceled':'mergeFailed';
      attach(owner,[revision,timestamp(job?.updatedAt),1,'result',state,entry[5],id]);
    }
    for(const [id,job] of jobs) {
      if(merging.has(id)||settled.has(job.status)||!next.has(job._mergeOwner))continue;
      const entry=[revision,timestamp(job.createdAt),1,'merge','',job.episodes.length,id];
      attach(job._mergeOwner,entry);
      open.set(id,{owner:job._mergeOwner,entry});
    }
    const rows={},gaps={},expected={};
    for(const [id,r] of next)if(!r.legacy){
      rows[id]=r.entries;
      if(r.gaps?.length)gaps[id]=r.gaps;
      if(r.expected)expected[id]=r.expected;
    }
    const committedVersion=fresh.length?revision:version;
    return {
      state:committedVersion?{version:committedVersion,rows,...(Object.keys(gaps).length&&{gaps}),
        ...(Object.keys(expected).length&&{expected})}:undefined,
      commit() {
        // saveLoop 串行写入。失效、重复或迟到的回执不能覆盖较新状态。
        if(committed!==before)return;
        committed=next;
        merging=open;
        version=committedVersion;
        if(!onEvent)return;
        const failed=()=>log(JSON.stringify({event:'task_event_delivery_failed'}));
        for(const item of fresh) {
          try {Promise.resolve(onEvent(item)).catch(failed);}
          catch {failed();}
        }
      },
    };
  }
  function timeline(tasks) {
    return tasks.flatMap(t=>(committed.get(t.id)?.entries||[]).map(e=>event(t.id,e)))
      .sort((a,b)=>a.version-b.version);
  }
  function matches(tasks) {
    return tasks.every(t=>{
      if(t.mergeOnly&&(t.merged?.status!=='done'||merging.has(t.id)))return true;
      const committedTask=committed.get(t.id),info=mark(t);
      if(!committedTask||committedTask.info.status!==info.status||updated(info,committedTask.info))return false;
      const prior=committedTask.stats,current=episodes(t);
      return prior.done===current.done&&prior.failures.size===current.failures.size&&
        [...prior.failures.keys()].every(index=>current.failures.has(index));
    });
  }
  const revision=t=>committed.get(t.id)?.entries.at(-1)?.[0]||0;
  return {restore,prepare,timeline,matches,revision,content:t=>contentTimes(timeline([t]),t),gaps:t=>new Set(committed.get(t.id)?.gaps),
    expected:t=>committed.get(t.id)?.expected,get version(){return version;},
    get unavailable(){return unreadable!==undefined;}};
}

// 用实际提交的新分集计算观看页时间。旧索引无法证明日期时保持空，附件重试、改名和转码不算更新。
export function contentTimes(log,t){
  if(t.mergeOnly||t.recovered||t.replacement==='upgrade')return {};
  const added=log.filter(e=>e.kind==='verified'&&e.count>0&&e.version>0&&timestamp(e.at));
  if(!added.length)return {};
  const last=added.at(-1);
  const completed=log.find(e=>e.kind==='result'&&e.version===last.version&&e.state==='done'&&timestamp(e.at));
  return {addedAt:added[0].at,contentUpdatedAt:last.at,...(completed&&{downloadedAt:completed.at})};
}
