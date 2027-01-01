// 进度、重新检查提示与站内消息共用当前状态。只读本机订阅和归属，绝不在读取消息时访问上游。
const source="hongguo";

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
