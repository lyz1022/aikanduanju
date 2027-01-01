// 首播预约不推测季号、发布日期或同名作品归属。首批正片确认后交还原订阅调度。
import { randomUUID } from 'node:crypto';
import { isReleaseDate, releaseInterval } from './season-calendar.mjs';
import { confirmsRelease, trackReleases, weakerDate } from './release-changes.mjs';
import { firstTitleKey } from './hongguo-reminder.mjs';

export const premiereId=id=>typeof id==='string' && /^[1-9]\d{9,29}$/.test(id);
export const lookupOptions={metadataOnly:true,verifyIdentity:true,freshSeason:true,premiereLookup:true};

export function sameWork(d,id,title){
  return premiereId(id) && d?.id===id && d.builtin===true && d.source==='hongguo' &&
    !!firstTitleKey(d.title) && (!title || firstTitleKey(title)===firstTitleKey(d.title));
}

export function verifiedPremiere(d,id){
  return sameWork(d,id) && d.premiere?.status==='upcoming' &&
    ['rank','reminder'].includes(d.premiere.origin) && d.playable===false &&
    Array.isArray(d.episodes) && !d.episodes.length && (!d.lines || Array.isArray(d.lines)&&!d.lines.length) &&
    (!d.premiere.releaseText||isReleaseDate(d.premiere.releaseText)) &&
    !d.numberConflict && !d.directoryPending && !d.provisional && !d.countDisputed &&
    (!d.seasons?.length || d.seasonLookupOk===true && d.seasons.length===1 &&
      d.seasons[0]?.season===1 && d.seasons[0].id===id && d.seasons[0].playable===false);
}

function released(d,table){
  if(!table||d.premiere||d.seasonLookupOk!==true||d.playable===false||!d.episodes?.length ||
      d.season!=null&&d.season!==1)return false;
  // 无分季表时只验证该剧号本身。出现季表后必须由同一张表确认它是第一季。
  const row=table.current;
  if(d.noSeasonTable===true && !d.seasons.length)
    return confirmsRelease(d,[],{id:d.id,playable:true,episodes:d.episodes.length});
  return !d.noSeasonTable && row?.season===1 && table.firstId===d.id &&
    confirmsRelease(d,d.seasons,row);
}

export const nextInterval=(p,at)=>p.status==='canceled'?86400000:releaseInterval(p.releaseText,at);

export function updatePremiere(state,id,d,table,at,failure){
  const old=state.premiere;
  state.lastCheckAt=at;
  const wait=(reason,status,stale=false)=>{
    state.premiere={...old,status,reason,stale};
    return {message:reason,action:status!==old.status&&status!=='upcoming'?status:null};
  };
  if(failure){
    if(failure==='conflict')return wait('分集编号待核实，尚未开始下载','review');
    return wait('暂时无法核实红果首播信息，保留预约并定时复查',old.status,true);
  }
  if(!sameWork(d,id,state.title))return wait('剧号、剧名或季号与预约不符，需核对原作品','review');
  if(d.premiere?.status==='canceled' && d.playable===false && d.episodes?.length===0)
    return wait('红果已取消预约，保留记录并每天复查','canceled');
  if(verifiedPremiere(d,id)){
    const text=d.premiere.releaseText||'';
    if(weakerDate(old.releaseText,text))return wait('排期暂未确认，保留上次公布的日期','upcoming',true);
    const updated={id,season:1,releaseText:text};
    trackReleases([{...old,id,season:1}],[updated],at,old.comparedAt);
    const {id:_,season:__,...date}=updated;
    state.premiere={status:'upcoming',...date};
    if(d.cover)state.cover=d.cover;
    const changed=text && text!==old.releaseText;
    if(changed){
      state.premiere.changedAt=at;
      if(!old.releaseText)state.premiere.change='specified';
    }
    else if(old.changedAt)state.premiere.changedAt=old.changedAt;
    return {action:changed?'date':null,message:text||'等待红果公布首播日期'};
  }
  if(!released(d,table))return wait('红果尚未提供可核实的第一季正片目录，暂缓下载','review');
  if(isReleaseDate(old.releaseText))state.premiereSchedule=old.releaseText;
  state.premieredAt=at;
  state.known=[];
  if(d.gapRanges?.length)state.baselineGaps=d.gapRanges;
  delete state.premiere;
  delete state.premiereActive;
  state.dispatch24=1;
  return {action:'released',releaseText:old.releaseText};
}

// 仅合并同一轮后台查验。用户手动刷新、预约提交一律要求新证据。
export function premiereLookup(catalog,now){
  const recent=new Map();
  return (id,automatic=false)=>{
    if(!automatic)recent.delete(id);
    const hit=recent.get(id);
    if(hit?.until>now())return hit.job;
    const job=catalog.detail('hongguo',id,{...lookupOptions});
    if(automatic){
      recent.set(id,{until:now()+30000,job});
      if(recent.size>50)recent.delete(recent.keys().next().value);
    }
    return job;
  };
}

export function premiereEvent(owner,id,state,action,at,fields={}){
  state.premiereRevision=randomUUID();
  const {releaseText,previousText,change}=state.premiere||{};
  return {owner,source:'hongguo',id,title:state.title,adult:!!state.adult,action,at,
    releaseText,previousText,change,...fields,premiereKey:state.premiereKey,revision:state.premiereRevision};
}
