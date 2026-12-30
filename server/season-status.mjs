// 仅决定展示级别和去向。下载重试、手工排除和文件操作使用各自原有保护。
export function seasonStatus(row) {
  const {facts:f={},status,availability:a}=row;
  const action=(reason,label,target)=>({kind:'action',reason,label,target});
  const wait=(reason,label)=>({kind:'wait',reason,label,target:'check'});
  if(row.orderPending||row.autoOrderResult==='stopped')return action('order','顺序待核对','files');
  if(['frozen','pending'].includes(row.archiveProtection))return action('archive','档案待核对','files');
  if(f.damaged)return action('damaged','文件损坏','check');
  if(row.pauseReason==='space')return action('space','空间不足','downloads');
  if(row.mediaState==='failed')return action('metadata','资料待补','files');
  if(row.enabled===false||status==='paused'||status==='downloadPaused'||row.downloadPaused)
    return {kind:'paused',reason:'paused',label:row.downloadPaused||status==='downloadPaused'?'下载已暂停':'已暂停'};
  if(row.active||['downloading','checking'].includes(status))
    return {kind:'active',reason:'running',label:status==='checking'?'检查中':'下载中'};
  if(row.premiere){
    const {status,stale}=row.premiere;
    if(status==='review'||status==='canceled')return action('premiere',status==='review'?'首播待核实':'平台已取消','check');
    return {kind:'premiere',reason:'premiere',label:stale?'排期待复核':'待上线',target:'check'};
  }
  if(row.retryMode==='short')return wait('retry','等待自动重试');
  if(status==='failed'||row.failed>0)return action('failed',row.retryMode==='periodic'?'重试未成功':'下载异常','downloads');
  if(row.mediaState==='pending')return wait('metadata','资料待补');
  const autoFill=row.autoFill??row.fillMissing;
  if(f.missing&&autoFill===false)return action('missing','可手动补集','check');
  if(f.reason==='gap')return wait('gap','等待片源');
  if(f.reason==='retained'){
    const complete=f.retained>0&&f.missing===0&&f.waiting===0&&f.excluded===0&&f.damaged===0&&
      f.protectedTotal>0&&f.playable>=Math.max(f.protectedTotal,f.listed||0,row.total||0);
    if(complete&&a==='partial'&&!row.seasonPending)return {kind:'ok',reason:'retained',label:'本地已齐'};
    if(!f.missing)return wait('retained','本地已保留');
  }
  if(f.reason==='disputed'||a==='partial'||a==='conflict'||row.seasonPending)return wait('disputed','目录待核实');
  if(['network','unavailable','restricted','suspected','delisted'].includes(a))
    return wait(a,a==='network'?'等待网络恢复':a==='delisted'?'来源已下架':'等待来源复查');
  if(f.missing)return autoFill?wait('missing','等待自动补集'):action('missing','可手动补集','check');
  if(row.waitingSeasonTable && row.autoSeasons && (!row.delivery || row.delivery==='auto'))
    return {kind:'wait',reason:'seasonTable',label:'等待官方关联分季'};
  return {kind:'ok'};
}
