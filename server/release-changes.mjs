// 只处理同组可信快照。日期用原文展示，月份、无年份和未公布均不能扩充为完整日期。
import calendar from '../web/season-calendar.js';
import {episodeNumber} from './episode-gaps.mjs';

const {parseDate}=calendar;
const moves=new Set(['earlier','delayed','changed']);
export function weakerDate(before,after){
  const a=parseDate(before),b=parseDate(after);
  return !!(a&&(!b||a.year&&!b.year||a.day&&!b.day));
}

function dateChange(before,after){
  const a=parseDate(before),b=parseDate(after);
  if(!b)return '';
  if(!a)return 'specified';
  const differentYear=a.year&&b.year&&a.year!==b.year;
  if(differentYear || a.month!==b.month){
    if(!a.year||!b.year)return 'changed';
    return b.year*12+b.month>a.year*12+a.month?'delayed':'earlier';
  }
  if(!a.day&&b.day)return 'specified';
  if(a.day!==b.day)return b.day>a.day?'delayed':'earlier';
  return !a.year&&b.year?'specified':'';
}

// 同一新排期来自多个入口时，仅继承已核实的比较结果。首次定档或补全日号本身不算改期。
export function keepChange(row,other){
  if(!moves.has(other?.change)||row.id!==other.id||row.season!==other.season||
    row.available||other.available||other.stale||other.verifying)return row;
  // 最近轮询的入口不一定记录了最近一次变动。
  if(moves.has(row.change)&&!(other.comparedAt>row.comparedAt))return row;
  const a=parseDate(row.releaseText),b=parseDate(other.releaseText);
  if(!a||!b||a.year!==b.year||a.month!==b.month||a.day!==b.day)return row;
  return {...row,change:other.change,previousText:other.previousText,comparedAt:other.comparedAt};
}

// 只读展示。不能用两个不同入口恰好见到的日期合成一次改期，也不修改通知和追季的判定。
export function calendarChange(row,current,at){
  const {change,previousText,releaseText}=row;
  const before=parseDate(previousText);
  if(row.available||current.review||!moves.has(change)||
    !before||weakerDate(previousText,releaseText)||dateChange(previousText,releaseText)!==change)return;
  // 无年日期使用核对当日的 30 天窗口，不能因为旧日期刚过去就丢掉天数，也不能滚到另一年。
  const when=before.year?at:row.comparedAt??at;
  if(!Number.isSafeInteger(when)||when<=0||when>at)return;
  const [previous,latest]=calendar.agenda([{upcoming:[{releaseText:previousText}]},{upcoming:[row]}],when);
  if(latest.date!==current.date)return;
  if(previous.delta!==null&&latest.delta!==null){
    const shiftDays=latest.delta-previous.delta;
    if(!shiftDays)return;
    return {previousText,change:shiftDays>0?'delayed':'earlier',shiftDays};
  }
  return {previousText,change};
}

export function releaseEvent(row,change){
  return {kind:change==='released'?'released':change==='reserved'?'reservation':'date',change,
    seriesId:row.id,season:row.season,adult:row.adult===true,previousText:row.previousText||'',
    releaseText:row.releaseText,trusted:true};
}

// 仅在整张表核实后给新快照标注变更。相同结果沿用原有标注，断网重试不会重发。
export function trackReleases(before,entries,at,priorAt){
  const previous=new Map(before.map(row=>[row.id,row])),changes=[];
  for(const row of entries){
    const old=previous.get(row.id) || (row.available && previous.get(row.reservation?.previousId));
    if(row.available){
      if(!old?.available||old.verifying){
        row.verifying=true;
        row.previousText=old?.available?old.previousText:old?.releaseText||'';
      }
      continue;
    }
    // 弱上线信号消失时，仍与最后一次可信的预约日期比较。
    const previousText=old?.verifying?old.previousText:old?.releaseText;
    const change=!previousText?'reserved':dateChange(previousText,row.releaseText);
    if(!change){
      if(old?.change){
        row.change=old.change;row.previousText=old.previousText;
        if(moves.has(row.change))row.comparedAt=old.comparedAt??priorAt;
      }
      continue;
    }
    row.change=change;
    row.previousText=previousText||'';
    if(moves.has(change))row.comparedAt=at;
    changes.push(releaseEvent(row,change));
  }
  return changes;
}

// 正式上线提醒的证据强于「季表标注可播」。必须是同次反查、同一套季号和剧号，
// 目录总数、来源分集身份及集号一致。其余情况只等待复核，不影响用户单独核验可下载的分集。
export function confirmsRelease(detail,rows,target){
  if(!detail?.builtin||detail.source!=='hongguo'||detail.id!==target.id||detail.seasonLookupOk===false||
     detail.provisional||detail.directoryPending||detail.countDisputed||detail.numberConflict||
     detail.gapRanges?.length||!sameSeasonTables(rows,detail.seasons))return false;
  const episodes=detail.episodes,n=target.episodes,first=detail.numberStart??1;
  if(!target.playable||target.status||!Number.isSafeInteger(n)||n<1||
     !Array.isArray(episodes)||episodes.length!==n||!Number.isSafeInteger(first)||first<1||
     [detail.totalEpisodes,detail.declaredEpisodes].some(v=>v!=null&&v!==n))return false;
  return episodes.every((ep,i)=>typeof ep?.id==='string'&&/^[1-9]\d{9,29}$/.test(ep.id)&&
    episodeNumber(ep)===first+i&&(ep.number==null||ep.number===first+i))&&
    new Set(episodes.map(ep=>ep.id)).size===n;
}

export function sameSeasonTables(rows,other){
  if(!Array.isArray(other)||other.length!==rows.length)return false;
  const children=new Map(other.map(row=>[row?.id,row]));
  return children.size===rows.length && rows.every(row=>{
    const child=children.get(row.id);
    return child?.season===row.season&&child.playable===row.playable&&child.episodes===row.episodes&&
      (row.playable?!child.status:row.status===child.status);
  });
}
