// 只识别红果官方未播预约首次变为正片时的换号。不以名称、日期或连续季号推断身份。
// 调用方必须先确认原预约来自同一档案或同一订阅周期，且该剧尚未上线。
import { confirmsRelease } from "./release-changes.mjs";

const idOK=id=>typeof id==="string" && /^[1-9]\d{9,29}$/.test(id);
const playable=row=>row?.playable===true && !row.status && Number.isSafeInteger(row.episodes) && row.episodes>0;

export function canReplaceReservation({reservation,rows,parentId,parentSeason,target}){
  if(!reservation || reservation.previousId || !idOK(reservation.id) || !idOK(reservation.firstId) ||
     !Array.isArray(rows) || !playable(target) || target.season!==reservation.season ||
     target.id===parentId || target.id===reservation.id || parentSeason===target.season)return false;
  const ids=new Set(),seasons=new Set();
  let first,parent,current;
  for(const row of rows){
    if(!idOK(row?.id) || (row.source!=null && row.source!=="hongguo") || row.id===reservation.id || ids.has(row.id) ||
       !Number.isSafeInteger(row.season) || row.season<1 || row.season>999 || seasons.has(row.season) ||
       !(playable(row) || row.playable===false && row.episodes===0))return false;
    ids.add(row.id);
    seasons.add(row.season);
    if(!first || row.season<first.season)first=row;
    if(row.id===parentId)parent=row;
    if(row.id===target.id)current=row;
  }
  return first?.id===reservation.firstId && playable(first) && playable(parent) && parent.season===parentSeason &&
    playable(current) && current.season===target.season && current.episodes===target.episodes;
}

export function confirmsReservationRelease(input){
  const {detail,rows,target}=input;
  return canReplaceReservation(input) && detail?.seasonLookupOk===true && !detail.noSeasonTable &&
    confirmsRelease(detail,rows,target) && detail.seasons.every(row=>row.source==null || row.source==="hongguo");
}
