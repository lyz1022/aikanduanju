// 这里的口径只供显示。写入、合并、改号和派发仍校验原始目录、文件和受保护上限。
const count=n=>Number.isSafeInteger(n)&&n>0?n:0;

function exactRoster(item,proof,observedAt) {
  if (!proof || proof.complete!==true || !count(proof.checkedAt) || observedAt>proof.checkedAt ||
      item.orderPending || item.orderWatch || item.active || item.external || item.recovered ||
      proof.source!==item.source || proof.seriesId!==item.seriesId || proof.season!==item.season ||
      !item.groupId || proof.groupId!==item.groupId || !count(proof.verified) ||
      proof.verified!==proof.listed || proof.verified!==item.episodes.length ||
      !Array.isArray(proof.roster) || proof.roster.length!==proof.verified) return false;
  const byId=new Map(),numbers=new Set();
  for(const row of proof.roster){
    if(!Array.isArray(row))return false;
    const [id,n]=row;
    if(typeof id!=='string'||!id||byId.has(id)||!count(n)||n>proof.verified||numbers.has(n))return false;
    byId.set(id,n);numbers.add(n);
  }
  return item.episodes.every(e=>e.status==='ready' && byId.get(e.id)===e.number && byId.delete(e.id));
}

export function seasonFacts(item,{report,proof,mergedIds,mergedNumbers,observedAt=0,observation}={}) {
  const stats={onDisk:0,direct:0,mergedOnly:0,damaged:0,excluded:0,waiting:0,retained:0,missing:0};
  const gaps=report?.gaps?.length?new Set(report.gaps.filter(count)):null;
  const movie=mergedIds?.size?new Set(mergedIds):null;
  let retainedNumbers,excludedNumbers;
  if(gaps){retainedNumbers=new Set();excludedNumbers=new Set();}
  for(const e of item.episodes){
    const direct=e.status==='ready',merged=e.status==='merged'||mergedIds?.has(e.id);
    movie?.delete(e.id);
    if(direct||merged||e.status==='damaged')stats.onDisk++;
    if(direct)stats.direct++;
    else if(merged)stats.mergedOnly++;
    if(e.status==='damaged')stats.damaged++;
    if(e.status==='cleaned')stats.excluded++;
    if(e.status==='missing'&&!merged)stats.missing++;
    if(!gaps?.has(e.number))continue;
    if(direct||merged)retainedNumbers.add(e.number);
    if(e.status==='cleaned')excludedNumbers.add(e.number);
  }
  stats.mergedOnly+=movie?.size||0;
  stats.onDisk+=movie?.size||0;
  if(gaps&&movie)for(const id of movie){
    const n=mergedNumbers?.get(id);
    if(gaps.has(n))retainedNumbers.add(n);
  }
  if(gaps)for(const n of gaps){
    if(retainedNumbers.has(n))stats.retained++;
    else if(!excludedNumbers.has(n))stats.waiting++;
  }
  if(stats.waiting)stats.waitingNumbers=[...gaps].filter(n=>!retainedNumbers.has(n)&&!excludedNumbers.has(n)).sort((a,b)=>a-b);
  if(stats.retained)stats.retainedNumbers=[...retainedNumbers].sort((a,b)=>a-b);
  const playable=stats.direct+stats.mergedOnly;
  const protectedTotal=count(item.total);
  const disputed=count(report?.verified)&&count(report?.listed)>report.verified;
  const confirmed=!report?.invalid&&!disputed&&!gaps&&!stats.mergedOnly&&exactRoster(item,proof,observedAt);
  const verified=confirmed?proof.verified:disputed?report.verified:count(observation?.verified);
  const listed=confirmed?proof.listed:disputed?report.listed:count(observation?.listed);
  const reason=report?.invalid?'disputed':stats.waiting?'gap':stats.retained?'retained':disputed?'disputed':confirmed?'confirmed':'';
  const displayTotal=confirmed?verified:disputed?Math.max(playable,verified):Math.max(protectedTotal,playable);
  return {...stats,playable,...(item.upcoming&&{upcoming:item.upcoming.filter(v=>!v.available&&!v.stale).length}),verified:verified||null,listed:listed||null,protectedTotal,displayTotal,reason,
    ...(confirmed&&proof.origin==='subscription'&&{countSource:'subscription'}),
    checkedAt:confirmed?proof.checkedAt:observation?.checkedAt||0};
}
