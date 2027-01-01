// 追剧检查只报季号变化。双向季表、分集和文件身份在预览及最终确认时分别核实。
import {confirmedShiftDetail,verifySeasonShift,seasonShiftMatches} from './season-shift.mjs';
import {isOfficialReservation,isReleaseDate} from './season-calendar.mjs';
import {isMature} from './recommend-pool.mjs';

export function priorPositions(id,info){
  if(!info?.firstId||!Array.isArray(info.next))return [];
  return [{id,season:info.season},...info.next.filter(r=>r.available)];
}

// 旧版本可能同时留下标为 stale 的原行和按新位置误报的上线行。只接受能唯一还原的一对。
function history(id,info,index){
  const byId=new Map(),duplicates=new Set();
  for(const r of info.next){
    const prior=byId.get(r.id);
    if(!prior){byId.set(r.id,r);continue;}
    const stale=prior.stale?prior:r,extra=prior.stale?r:prior;
    if(duplicates.has(r.id)||!stale.stale||extra.stale||!stale.available||!extra.available||
       extra.reserved||extra.previousId||stale.season===extra.season||
       index.get(extra.id)?.season!==extra.season)return null;
    duplicates.add(r.id);
    byId.set(r.id,{...stale,adult:!!(extra.adult||stale.adult)});
  }
  const next=[...byId.values()];
  const previous=priorPositions(id,{...info,next}).map(r=>({id:r.id,season:r.season,episodes:r.checkedEpisodes}));
  if(next.some(r=>!r.available&&index.has(r.id)&&index.get(r.id).season!==r.season))return null;
  return {previous,next};
}

export async function proveCalendarShift({item,rows,before,load,tasks}){
  const {id,firstId,targetId,from,to,episodes}=item;
  const index=new Map(rows.map(r=>[r.id,r]));
  const target=index.get(targetId);
  if(before?.firstId!==firstId||target?.season!==to||target.episodes!==episodes)return;
  const old=history(id,before,index);
  if(!old)return;
  const input={rows,firstId,previous:old.previous};
  const proof=await verifySeasonShift({...input,tasks:tasks(),load});
  // 不能用一项确认移动其他季，互换或多季腾位必须另行整理。
  if(proof?.moves.size!==1||proof.moves.get(targetId)?.from!==from)return;
  const detail=proof.moves.get(targetId).detail;
  const replacement=rows.find(r=>r.season===from);
  const checks=[];
  if(id===targetId)checks.push(index.get(firstId));
  if(replacement?.playable)checks.push(replacement);
  const seen=new Set(detail.episodes.map(e=>e.id));
  const mature=r=>isMature(r)||r.seasons?.some(s=>s.id===targetId&&isMature(s));
  let adult=mature(detail)||mature(target);
  for(const check of checks){
    const other=await load(check.id);
    if(!confirmedShiftDetail(other,rows,check)||other.episodes.some(e=>seen.has(e.id)))return;
    for(const ep of other.episodes)seen.add(ep.id);
    adult ||= mature(other)||mature(check);
  }
  return {item,index,adult,replacement,episodeIds:detail.episodes.map(e=>e.id),
    matches:()=>seasonShiftMatches({...input,moves:proof.moves,tasks:tasks()})};
}

// 只计算用户确认的那个剧号。保留特别篇原上线日、预约变更和提醒记录，不提前下载新正片。
export function realignObservation(series,info,proof,at){
  const {item:{targetId,from,to,episodes},index,replacement}=proof;
  const old=history(series,info,index);
  if(!old)return null;
  const target=old.previous.find(s=>s.id===targetId);
  if(!target||target.season===to)return info;
  if(target.season!==from||target.episodes!=null&&target.episodes!==episodes)return null;
  const season=series===targetId?to:info.season;
  const next=old.next.map(r=>{
    if(r.id!==targetId)return r;
    const {stale,...prior}=r;
    return {...prior,season:to};
  });
  if(replacement&&!next.some(r=>r.id===replacement.id)&&series!==replacement.id){
    const {id,title,status,playable}=replacement;
    const base={id,season:from,title,adult:!!isMature(replacement)};
    if(isOfficialReservation(replacement)){
      next.push({...base,reserved:true,releaseText:isReleaseDate(status)?status:'上线时间未公布'});
    }else if(playable){
      next.push({...base,available:true,reassigned:true,checkedEpisodes:replacement.episodes,
        detected:new Date(at+8*3600000).toISOString().slice(0,10),detectedAt:at});
    }
  }
  if(new Set([season,...next.map(r=>r.season)]).size!==next.length+1 ||
     new Set([series,...next.map(r=>r.id)]).size!==next.length+1)return null;
  return {...info,season,next};
}
