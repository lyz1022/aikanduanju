// 进度、重新检查提示与站内消息共用当前状态。只读本机订阅和归属，绝不在读取消息时访问上游。
const source="hongguo";
export const checkId=id=>typeof id==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id);
const seriesId=id=>typeof id==='string'&&/^[1-9]\d{9,29}$/.test(id);
const season=n=>Number.isSafeInteger(n)&&n>0&&n<=999;
export function validSeasonReview(row){
  return row?.source===source && !row.conflict && [row.id,row.targetId,row.firstId].every(seriesId) && checkId(row.revision) &&
    season(row.from) && season(row.to) && row.from!==row.to && Number.isSafeInteger(row.episodes) && row.episodes>0;
}

export function recordedSeasons(tasks){
  const ids=new Set();
  for(const t of tasks){
    if(t.source===source)ids.add(t.seriesId);
    if(t.archiveSource===source)ids.add(t.archiveSeriesId);
  }
  return ids;
}

export function remainingSeasons({subscriptions,downloads,recorded,ratings,permit},result){
  if(!result.items.length)return [];
  const tasks=recorded?undefined:downloads.shelfTasks();
  const existing=recorded||recordedSeasons(tasks),{has}=ratings(tasks);
  return result.items.filter(row=>row.source===source && row.downloadable && !row.sent &&
    (result.adult || !row.adult && !has(source+"|"+row.targetId) && !has(source+"|"+row.id)) &&
    !(existing.has(row.targetId) && permit(source,row.targetId)) &&
    subscriptions.calendarCurrent(result.owner,row.id,row,result.adult));
}

// 后台状态和回执仅允许短说明，不投影文件清单、私有路径或确认凭据。
export function shiftText(value){
  if(typeof value!=="string"||value.length>256)return '';
  const text=value.trim();
  return /[\x00-\x1f/\\]|[0-9a-f]{8}-[0-9a-f]{4}-|\d{10}|(?:token|password|key)\s*=|Bearer\s/i.test(
    text.replace(/\d+ *\/ *\d+/g,''))?'':text;
}

// 复核对象就是已经入库的作品，不能按普通新季的「已有任务」规则过滤。
export function remainingSeasonReviews({subscriptions,ratings,permit},result){
  if(!result.reviews?.length)return [];
  const {has}=ratings();
  return result.reviews.filter(row=>validSeasonReview(row)&&permit(source,row.targetId)&&
    (result.adult||!row.adult&&!has(source+'|'+row.targetId)&&!has(source+'|'+row.id))&&
    subscriptions.seasonShiftCurrent?.(result.owner,row,result.adult)===true).map(row=>{
      const status=subscriptions.seasonShiftStatus?.(result.owner,row);
      if(status?.processing)return {...row,processing:true,progressText:shiftText(status.progressText)||'正在后台调整季号'};
      return status?.error?{...row,error:shiftText(status.error)||'调整未完成，请重新预览'}:row;
    });
}
