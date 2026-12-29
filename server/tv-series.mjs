import {episodeNumber} from './episode-gaps.mjs';
import {fingerprint} from './tv-accounts.mjs';
import {isOfficialReservation} from './season-calendar.mjs';

const positive=n=>Number.isSafeInteger(n)&&n>0;
const numbered=n=>positive(n)&&n<=999;
const safeId=id=>typeof id==='string'&&/^[\w.:-]{1,128}$/.test(id);
const reliable=d=>!d.directoryPending&&!d.countDisputed&&!d.provisional&&!d.numberConflict&&
  !d.orderPending&&!d.orderWatch&&!d.orderChanged&&!d.partial&&d.directoryComplete!==false;

// 只使用来源声明的身份和可播状态。缺字段的老季表可继续供原选择器使用，不能证明跨季目标。
export function seriesTable(d,permitted,text){
  const rows=d.seasons;
  if(!Array.isArray(rows)||!rows.length||rows.length>999||d.seasonLookupOk===false||!reliable(d)||
    rows.some(r=>!safeId(r?.id)||!numbered(r.season)||r.source&&r.source!==d.source||
      typeof r.playable!=='boolean'||r.playable&&(!positive(r.episodes)||r.status))||
    new Set(rows.map(r=>r.id)).size!==rows.length||new Set(rows.map(r=>r.season)).size!==rows.length)return;
  const current=rows.find(r=>r.id===d.id);
  if(!current?.playable||numbered(d.season)&&current.season!==d.season)return;
  const list=rows.toSorted((a,b)=>a.season-b.season);
  const seriesKey=fingerprint('series',d.source,list[0].id);
  const seasons=list.filter(r=>!r.hidden&&permitted(d.source,r.id,r)).map(r=>({
    source:d.source,id:r.id,title:text(r.title),season:r.season,playable:r.playable,
    ...(r.playable&&{totalEpisodes:r.episodes}),...(isOfficialReservation(r)&&{reserved:true})
  }));
  if(!seasons.some(r=>r.id===d.id))return;
  return {seriesKey,seasons,season:current.season};
}

// 在分集进入播放器的兼容性补号之前独立核实，严禁用数组下标生成变化事件。
export function directoryProof(d,table,publicId,text){
  const line=d.lines?.find(l=>l.episodes?.length);
  const raw=line?.episodes||d.episodes;
  if(!reliable(d)||!positive(d.totalEpisodes)||!Array.isArray(raw)||!raw.length||raw.length>20000)return;
  const start=d.numberStart??1,episodes=[],ids=new Set();
  if(!positive(start))return;
  for(const ep of raw){
    const n=ep?.number??episodeNumber(ep);
    if(!positive(n)||n<start||n<=(episodes.at(-1)?.[0]||0)||ep.available===false||ep.playable===false||
      ep.hidden||ep.adult||ep.isAdult||ep.provisional||ep.source&&ep.source!==d.source)return;
    const original=String(ep.id??'');
    if(!original||original.length>4096||original==='undefined'||original==='null')return;
    const id=publicId(original);
    if(ids.has(id))return;
    ids.add(id);episodes.push([n,id]);
  }
  if(episodes[0][0]!==start||episodes.at(-1)[0]!==start+d.totalEpisodes-1)return;
  const count=table?.seasons.find(r=>r.id===d.id)?.totalEpisodes;
  if(count&&count!==d.totalEpisodes&&count!==episodes.length)return;
  const seasonComplete=d.finished===true&&d.subscriptionComplete===true&&episodes.length===d.totalEpisodes&&
    !d.gapLabel&&!d.gapRanges?.length;
  const season=table?.season||(numbered(d.season)?d.season:0);
  const seriesComplete=seasonComplete&&d.seriesComplete===true&&!d.seasons?.some(s=>s.season>season);
  const route=fingerprint(d.source,d.id,season,start,line?.flag||'',!!d.linkedMedia);
  return {season,route,title:text(d.title),episodes,seasonComplete,seriesComplete,totalEpisodes:d.totalEpisodes};
}

export function presentation(data,proof,table){
  if(table){
    data.season=table.season;
    data.seriesKey=table.seriesKey;
    data.seasons=table.seasons.map(({reserved,...r})=>r);
  }
  if(!proof?.seasonComplete)return;
  data.seasonComplete=true;
  if(proof.seriesComplete){data.seriesComplete=true;return;}
  const next=table?.seasons.find(r=>r.season===table.season+1&&r.playable);
  if(next)data.nextSeasonId=next.id;
}

// 当前行内的明确合集、已提交季表和本地已核实分季档案。绝不为推荐卡逐张调用详情接口。
export function enrichSeries(source,items,evidence,local){
  const byId=new Map(),groups=new Map(),conflicts=new Set();
  function add(seriesKey,rows){
    if(!seriesKey||!rows.length)return;
    const group=groups.get(seriesKey)||new Map();
    for(const r of rows){
      const prior=group.get(r.season);
      if(!numbered(r.season)||prior&&prior.id!==r.id||
        [...group.values()].some(p=>p.id===r.id&&p.season!==r.season)){
        conflicts.add(seriesKey);continue;
      }
      if(!prior||r.playable&&!prior.playable)group.set(r.season,r);
      byId.set(r.id,seriesKey);
    }
    groups.set(seriesKey,group);
  }
  // groupId 仅用于核实归档成员，公开键与官方季表统一按来源和最早季 ID 生成。
  for(const t of local)add(fingerprint('local',source,t.library.groupId),[{
    source,id:t.seriesId,title:t.title,season:t.library.season,playable:true
  }]);
  for(const {card,collection,playable} of items){
    if(/^[\w.-]{1,100}$/.test(collection||'')&&numbered(card.season)&&playable!==false&&
      (playable===true||card.totalEpisodes>0)){
      add(fingerprint('collection',source,collection),[{source,id:card.id,title:card.title,
        season:card.season,playable:true,totalEpisodes:card.totalEpisodes}]);
    }
  }
  for(const table of evidence)add(table.seriesKey,table.seasons);
  for(const entry of items)if(entry.table)add(entry.table.seriesKey,entry.table.seasons);
  for(const {card} of items){
    const seriesKey=byId.get(card.id),group=groups.get(seriesKey);
    if(!group||group.size<2||conflicts.has(seriesKey))continue;
    const seasons=[...group.values()].sort((a,b)=>a.season-b.season);
    const here=seasons.find(r=>r.id===card.id);
    if(!here?.playable||card.season&&card.season!==here.season)continue;
    Object.assign(card,{season:here.season,seriesKey:fingerprint('series',source,seasons[0].id),
      seasons:seasons.map(({reserved,...r})=>r)});
  }
}
