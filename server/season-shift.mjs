// 只证明同一红果剧号的新季号。证明不改变本地归档、预约归属或下载授权。
import { confirmsRelease } from "./release-changes.mjs";

const validId=id=>typeof id==="string" && /^[1-9]\d{9,29}$/.test(id);
const positive=n=>Number.isSafeInteger(n) && n>0;
const validRow=row=>validId(row?.id) && positive(row.season) && row.season<=999 &&
  (row.source==null || row.source==="hongguo");

// 历史可能只含已入库的几季。首季身份由调用方提供，不能按本地最小季号猜测。
function candidates({rows,firstId,previous,tasks}) {
  if(!validId(firstId) || !Array.isArray(rows) || !Array.isArray(previous) || !previous.length)return null;
  const latest=new Map(),seasons=new Set();
  let first;
  for(const row of rows){
    if(!validRow(row) || latest.has(row.id) || seasons.has(row.season) ||
       !(row.playable===true && positive(row.episodes) && !row.status ||
         row.playable===false && row.episodes===0))return null;
    latest.set(row.id,row);
    seasons.add(row.season);
    if(!first || row.season<first.season)first=row;
  }
  if(first?.id!==firstId || !first.playable)return null;

  const ids=new Set(),changes=new Map();
  seasons.clear();
  for(const old of previous){
    if(!validRow(old) || old.playable===false || old.available===false ||
       ids.has(old.id) || seasons.has(old.season))return null;
    ids.add(old.id);
    seasons.add(old.season);
    const target=latest.get(old.id);
    if(!target?.playable)return null;
    if(target.season===old.season)continue;
    if(old.id===firstId || old.season<=first.season ||
       old.episodes!=null && old.episodes!==target.episodes)return null;
    changes.set(old.id,{from:old.season,target,history:new Map(),archives:[]});
  }
  return !changes.size || completeHistory(changes,tasks) ? changes : null;
}

// 选集和补集仍保存完整目录的原下标。重复任务可以印证同一集，冲突记录不可相互覆盖。
function completeHistory(changes,tasks){
  if(!Array.isArray(tasks))return false;
  for(const task of tasks){
    const change=task?.source==="hongguo" && changes.get(task.seriesId);
    if(!change)continue;
    const {target,history}=change,seen=new Set();
    if(task.recovered || task.builtin===false || !Array.isArray(task.episodes) ||
       task.totalEpisodes!=null && (!positive(task.totalEpisodes) || task.totalEpisodes>target.episodes))return false;
    if(task.archiveList!=null)change.archives.push(task.archiveList);
    for(const ep of task.episodes){
      const index=ep?.index;
      if(!Number.isSafeInteger(index) || index<0 || index>=target.episodes || seen.has(index) ||
         !validId(ep.epId) || !positive(ep.number) || ep.provisional || ep.numberConflict)return false;
      seen.add(index);
      const prior=history.get(index);
      if(prior && (prior.epId!==ep.epId || prior.number!==ep.number))return false;
      if(!prior || ep.status==="done" && !ep.superseded)history.set(index,ep);
    }
  }
  const episodeIds=new Set();
  for(const {target,history,archives} of changes.values()){
    if(history.size!==target.episodes)return false;
    const start=history.get(0).number;
    for(const [index,ep] of history){
      if(ep.status!=="done" || ep.superseded || ep.number!==start+index || episodeIds.has(ep.epId))return false;
      episodeIds.add(ep.epId);
    }
    // 即使原任务只下载了部分目录，档案中已知的其余条目也不得与当前证据冲突。
    for(const archive of archives){
      if(!Array.isArray(archive.rows) || archive.first!=null && archive.first!==start ||
         archive.total!=null && (!positive(archive.total) || archive.total>target.episodes || archive.total<archive.rows.length) ||
         archive.complete && archive.rows.length!==target.episodes)return false;
      let last=0;
      for(const row of archive.rows){
        if(!positive(row?.number) || row.number<=last || !validId(row.id) ||
           history.get(row.number-start)?.epId!==row.id)return false;
        last=row.number;
      }
    }
  }
  return true;
}

export function confirmedShiftDetail(detail,rows,target){
  return target?.playable===true && detail?.builtin===true && detail.seasonLookupOk===true &&
    !detail.noSeasonTable && !detail.orderPending && !detail.gapLabel && detail.playable!==false && detail.available!==false &&
    confirmsRelease(detail,rows,target) && detail.seasons.every(r=>r.source==null || r.source==="hongguo") &&
    Array.from(detail.episodes).every(e=>e && e.playable!==false && e.available!==false && !e.provisional && !e.numberConflict);
}

function matches(rows,{target,history},detail){
  if(!confirmedShiftDetail(detail,rows,target))return false;
  const first=detail.numberStart??1;
  for(const [index,ep] of history){
    const current=detail.episodes[index];
    if(current.id!==ep.epId || ep.number!==first+index)return false;
  }
  return true;
}

export async function verifySeasonShift(input){
  const changes=candidates(input);
  if(!changes)return null;
  const moves=new Map();
  for(const [id,change] of changes){
    let detail;
    try{detail=await input.load(id);}
    catch{return null;}
    if(!matches(input.rows,change,detail))return null;
    moves.set(id,{from:change.from,to:change.target.season,detail});
  }
  return {moves};
}

// 网络反查后，提交前用最新本地记录同步重验；过期、缺失或多余的证明均不能放行。
export function seasonShiftMatches(input){
  const changes=candidates(input),{moves}=input;
  if(!changes || !(moves instanceof Map) || changes.size!==moves.size)return false;
  for(const [id,change] of changes){
    const move=moves.get(id);
    if(move?.from!==change.from || move.to!==change.target.season || !matches(input.rows,change,move.detail))return false;
  }
  return true;
}
