// 下载与订阅共用的只读预览。切换范围后，旧响应不得覆盖新预览。
(function(){
  'use strict';
  const requests=new WeakMap();
  const unknown='空间未知，运行前仍会复核实际可用量。';
  const unitNames=['B','KiB','MiB','GiB','TiB'];
  function amount(value){
    if(value==null)return '未知';
    const {min,max}=typeof value==='number'?{min:value,max:value}:value;
    if(!Number.isFinite(min)||!Number.isFinite(max))return '未知';
    const largest=Math.max(Math.abs(min),Math.abs(max));
    let unit=0;
    while(unit<unitNames.length-1&&largest>=1024**(unit+1))unit++;
    const format=x=>Number((x/1024**unit).toFixed(2));
    return format(min)+(format(min)===format(max)?'':'–'+format(max))+' '+unitNames[unit];
  }
  const role={media:'媒体卷',data:'数据卷',stage:'转码暂存',recycle:'回收区'};
  const locations={media:'短剧媒体库',data:'应用数据',stage:'转码暂存',backup:'备份目录'};
  const labels={ok:'正常',insufficient:'空间不足',unavailable:'无法读取',disabled:'未启用'};
  // 固定展示四个位置，不将同一卷的空间相加。所有文案来自本地，错误响应中可能含有路径。
  function status(report){
    if(!Array.isArray(report?.locations)||!report.locations.length)throw new Error('无法读取存储空间');
    return Object.entries(locations).map(([key,name])=>{
      const item=report.locations.find(v=>v?.role===key);
      const state=Object.hasOwn(labels,item?.state)&&(item.state==='disabled'||Number.isFinite(item.freeBytes))
        ?item.state:'unavailable';
      const parts=[];
      if(state==='unavailable')parts.push('请检查目录挂载和访问权限');
      else if(state!=='disabled'){
        parts.push('可用 '+amount(item.freeBytes),'预留 '+amount(item.reserveBytes));
        if(item.claimedBytes>0)parts.push('已预占 '+amount(item.claimedBytes));
        if(item.requiredBytes>0)parts.push('任务需 '+amount(item.requiredBytes)+'（含预留）');
        const shared=Object.keys(locations).filter(k=>k!==key&&item.sharedWith?.includes(k));
        if(shared.length)parts.push('与'+shared.map(k=>locations[k]).join('、')+'共用空间');
      }
      return {name,state,label:labels[state],parts};
    });
  }
  function text(report){
    if(!report?.volumes?.length)return unknown;
    const lines=[];
    for(const v of report.volumes){
      const parts=[v.roles.map(k=>role[k]).join('与')+'可用 '+amount(v.freeBytes)];
      const show=(title,n)=>parts.push(title+(n==null?'':' ')+amount(n));
      if(v.roles.includes('media')){
        show('在途',v.queued);
        show('新增',v.addition);
      }
      if(v.mergePeak?.max!==0)show('合并峰值',v.mergePeak);
      if(v.transcodePeak?.max!==0)show('转码峰值',v.transcodePeak);
      if(v.reserveBytes)show('预留',v.reserveBytes);
      if(v.recycleBytes)show('回收区已计入',v.recycleBytes);
      if(parts.length>1)show('预计余额',v.remaining);
      lines.push(parts.join(' · '));
      if(v.insufficient)lines.push(v.mergePeak?.max?'空间可能不足，可推迟合并，先保留分集。':
        v.roles.includes('stage')&&!v.roles.includes('media')?'转码临时空间可能不足，请检查暂存位置。':'空间可能不足，请先释放空间。');
    }
    if(report.volumes.some(v=>v.addition==null||v.queued==null))
      lines.push('同类样本不足 10 集或目标参数待核实。');
    return lines.join('　');
  }
  async function preview(node,post,request,delay=120){
    if(!node)return;
    const key={};
    requests.set(node,key);
    if(!request){node.textContent='';return;}
    node.textContent='正在估算空间…';
    if(delay)await new Promise(resolve=>setTimeout(resolve,delay));
    const current=()=>requests.get(node)===key&&node.isConnected!==false;
    if(!current())return;
    try{
      const report=await post('/api/downloads/storage-budget',request,{timeoutMs:6000});
      if(current())node.textContent=text(report);
    }catch{if(current())node.textContent=unknown;}
  }
  function download(node,post,plan,scope,boxes,quality,merge){
    const d=plan?.detail;
    if(!d)return;
    const episodes=d.lines?.[plan.current.line]?.episodes||d.episodes;
    const ids=scope==='pick'?Array.from(boxes.querySelectorAll('[aria-pressed="true"]'),b=>b.dataset.epId):
      scope==='one'?[plan.current.id]:episodes?.map(ep=>String(ep.id));
    return preview(node,post,ids?.length===0?null:{source:plan.current.source,id:String(d.id),ids,
      quality:d.builtin===false?'auto':quality,operation:'download',merge});
  }
  function subscription(node,post,editor,opts){
    const {d,seasonSummary}=editor;
    const show=editor.data.writable&&opts.enabled&&opts.delivery==='auto'&&opts.template==='custom';
    const ids=opts.fillMissing?(d.episodes||d.lines?.[0]?.episodes)?.map(ep=>String(ep.id)):[];
    const other=opts.includeSeasons&&!editor.item?.includeSeasons&&seasonSummary?.available;
    return preview(node,post,!show?null:{source:d.source,id:String(d.id),operation:'subscription',ids,
      additional:other?null:0,quality:opts.quality,merge:opts.mergeOnFinish});
  }
  window.StorageBudget=Object.freeze({text,preview,download,subscription,status});
})();
