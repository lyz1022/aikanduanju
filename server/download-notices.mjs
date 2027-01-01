// 站内消息只消费提交后的回执。任务回调只负责唤醒，顺序保护另存版本，不发起线上复查。
import fs from 'node:fs/promises';
import path from 'node:path';
import {checkPath,matchesFile} from './library.mjs';
import {displayRatings} from './display-ratings.mjs';
import {subscriptionActiveSQL} from './season-policy.mjs';
import {downloadFailure} from './download-failure.mjs';
import {directoryDigest} from './task-events.mjs';

const position='download-notices',orderPosition='download-order-receipts';
const positive=n=>Number.isSafeInteger(n)&&n>0;
const text=s=>typeof s==='string'&&s.trim()===s&&s.length>0;
const validEpisode=e=>!e.provisional&&text(e.epId)&&positive(e.number)&&!e.superseded;
const success=e=>e.kind==='result'&&['done','partial','mergeFailed'].includes(e.state);
const validTask=t=>text(t?.source)&&/^[\w.-]{1,64}$/.test(t.source)&&text(t.seriesId)&&t.seriesId.length<=256&&
  !/[\0-\x1f]|:\/\/|\/(Users|app|data|tmp|home)\/|(?:token|password|key)\s*=|Bearer\s/i.test(t.seriesId)&&
  text(t.library?.groupId)&&positive(t.library.season)&&t.library.season<=999&&
  !t.recovered&&!t.mergeOnly&&!t.hidden&&t.source!=='archive'&&t.episodes.length;

// 分季目录必须一一对应。完结、集数和任务的完成状态均不能独立证明本季齐全。
function complete({tasks,expected},ready) {
  if(ready.size<2||tasks.some(t=>t.totalEpisodes>ready.size))return false;
  if(expected&&directoryDigest([...ready].map(([id,e])=>[id,e.number]))!==expected)return false;
  const list=tasks.findLast(t=>t.archiveList)?.archiveList;
  if(!list)return !!expected;
  if(list?.complete!==true||list.finished!==true||list.gapLabel||!positive(list.first)||!positive(list.total)||
      list.total!==ready.size||list.rows?.length!==list.total)return false;
  return list.rows.every((r,i)=>text(r.id)&&r.number===list.first+i&&ready.get(r.id)?.number===r.number);
}

// 只采信失败时保留的原 ID 和明确集号。下标、任务顺序、名称及总数差额均不足以定位缺口。
function filled(group,t,ready) {
  const rows=group.tasks.findLast(t=>t.archiveList)?.archiveList?.rows||[];
  const directory=new Map(rows.map(r=>[r.id,r.number]));
  return t.episodes.filter(ep=>ready.get(ep.epId)===ep&&group.gaps.has(ep.number)&&
    (!rows.length||directory.get(ep.epId)===ep.number))
    .sort((a,b)=>a.number-b.number);
}

export function createDownloadNotices({db,downloads,inbox,subscriptions,offline,knownMature,sources,log=console.warn}){
  let running=false,timer,wake,job,again=false;
  const flags=db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='offline_state'").get()&&
    db.prepare('SELECT value FROM offline_state WHERE k=?');
  const watching=db.prepare(`SELECT owner,options,state FROM subscriptions WHERE source=? AND vod_id=?
    AND ${subscriptionActiveSQL}=1`);
  const flag=(kind,t,ep)=>flags?.get(JSON.stringify([kind,t.source,t.seriesId,ep.epId]))?.value;
  const excluded=(group,t,ep)=>group.excluded(ep)||!!flag('clean',t,ep);
  const rating=(rows,t)=>displayRatings(rows,knownMature,sources).has(t.source+'|'+t.seriesId);

  async function videos(group) {
    const ready=new Map(),files=new Set(),root=downloads.getSettings().base;
    for(const t of group.tasks){
      await checkPath(root,t.dir);
      const rows=t.episodes.filter(ep=>validEpisode(ep)&&ep.status==='done'&&!ep.inMerged&&ep.file&&
        ep.file===path.basename(ep.file)&&/\.mp4$/i.test(ep.file)&&positive(ep.bytes)&&ep.modified>0);
      for(let i=0;i<rows.length;i+=16){
        await Promise.all(rows.slice(i,i+16).map(async ep=>{
          const st=await fs.lstat(path.join(t.dir,ep.file)).catch(err=>{
            if(err.code!=='ENOENT')throw err;
          });
          if(!st||!matchesFile(st,ep)||excluded(group,t,ep))return;
          const raw=flag('inspect',t,ep),report=raw&&JSON.parse(raw);
          const stamp=JSON.stringify([st.dev,st.ino,st.size,st.mtimeMs]);
          const meta=report?.stamp===stamp?report:ep.meta;
          if(!meta||meta.ok===false||!(meta.width>0&&meta.height>0&&meta.duration>0)||
            (meta.size??meta.bytes)!==st.size)return;
          const file=st.dev+':'+st.ino;
          if(files.has(file))return;
          files.add(file);
          ready.set(ep.epId,ep);
        }));
      }
    }
    return ready;
  }

  // 短重试尚未结束时保留回执版本。订阅巡检提交 periodic/off 后无需再下载即可判定。
  function awaitingRetry(t,failed) {
    for(const row of watching.all(t.source,t.seriesId)){
      const prefs=JSON.parse(row.options),state=JSON.parse(row.state);
      if((prefs.delivery??'auto')!=='auto'||prefs.retryFailed===false)continue;
      if(subscriptions?.policy(row.owner,t.source,t.seriesId)?.actions.retryFailed===false)continue;
      if(state.retryMode!=='periodic'||state.status!=='failed')return true;
      const attempts=new Map(state.attempts);
      if(failed.some(ep=>!(attempts.get(ep.epId)?.count>=3)))return true;
    }
    return false;
  }

  async function taskNotices(e,waiting,held,items,recheck) {
    const group=downloads.noticeGroup(e.taskId);
    const t=group?.tasks.find(t=>t.id===e.taskId);
    if(!validTask(t)||!positive(e.at))return;
    const own=group.events.filter(v=>v.taskId===e.taskId);
    if(own.findLast(v=>v.kind===e.kind)?.version!==e.version)return;
    // 同一季其他任务可能持有尚未提交的视频。保留本批回执，待全季空闲再按原版本查盘。
    if(group.busy){
      if(recheck)waiting.set(t.id,e.version);
      else held.push([t.id,e.key]);
      return;
    }
    const draft={source:t.source,seriesId:t.seriesId,season:t.library.season,groupId:t.library.groupId,
      title:t.title,taskId:t.id,origin:'task',sequence:e.version,version:t.id+'-'+e.version,
      adult:rating(group.tasks,t),at:e.at};
    if(e.kind==='metadata'){
      if(t.mediaStatus?.state!=='failed'||!(t.mediaStatus.attempts>=3)||
        t.mediaStatus.manual||!t.mediaStatus.missing?.length||t.status!=='done')return;
      const ready=await videos(group);
      if(!group.current())throw Error('资料回执已变化');
      if(ready.size)items.push({...draft,kind:'attention',reason:'metadata',version:'metadata-'+e.version});
      return;
    }
    if(e.state!=='failed'&&!success(e))return;
    if(t.status!==(e.state==='failed'?'failed':'done'))return;
    const failed=t.episodes.filter(ep=>validEpisode(ep)&&ep.status==='failed'&&!excluded(group,t,ep));
    // 本轮仅复查订阅是否结束短重试。没有新的视频提交时不持续重扫整季。
    if(recheck&&failed.length&&awaitingRetry(t,failed)){
      waiting.set(t.id,e.version);
      return;
    }
    const verified=!recheck&&own.some(v=>v.version===e.version&&v.kind==='verified'&&v.count>0);
    const ready=await videos(group);
    if(!group.current())throw Error('任务回执已变化');
    if(verified&&success(e)&&t.replacement!=='upgrade'){
      const restored=filled(group,t,ready);
      if(restored.length)items.push({...draft,kind:'filled',numbers:restored.map(ep=>ep.number),
        episodeIds:restored.map(ep=>ep.epId)});
      if(!group.events.some(v=>v.version>e.version&&v.kind==='verified')&&
        t.episodes.some(ep=>ready.get(ep.epId)===ep)&&complete(group,ready))
        items.push({...draft,kind:'download',count:ready.size,
          metadataPending:['pending','failed'].includes(t.mediaStatus?.state)});
    }
    const unresolved=failed.filter(ep=>!ready.has(ep.epId)&&!excluded(group,t,ep));
    if(!unresolved.length)return;
    if(awaitingRetry(t,unresolved))waiting.set(t.id,e.version);
    else {
      const kinds=new Set(unresolved.map(ep=>downloadFailure(ep.error).kind));
      items.push({...draft,kind:'attention',reason:'episodes',count:unresolved.length,
        failureKind:kinds.size===1&&!kinds.has('unknown')?[...kinds][0]:undefined});
    }
  }

  async function orderNotices(orders,previous,items,orderSequence){
    const next=new Map();
    for(const [key,receipt] of orders){
      const last=previous.get(key);
      if(!receipt||last===null||last===receipt.version){
        next.set(key,receipt?.version??last??null);
        continue;
      }
      const group=downloads.noticeGroup(receipt.taskId);
      const t=group?.tasks.find(task=>task.id===receipt.taskId);
      if(!validTask(t)||key!==t.source+'|'+t.seriesId)continue;
      const ready=await videos(group);
      if(!group.current())throw Error('顺序回执已变化');
      if(!t.episodes.some(ep=>ep.number===receipt.number&&ready.get(ep.epId)===ep))continue;
      items.push({kind:'files',source:t.source,seriesId:t.seriesId,season:t.library.season,groupId:t.library.groupId,
        title:t.title,reason:'order',taskId:t.id,origin:'task',sequence:++orderSequence,version:receipt.version,
        adult:rating(group.tasks,t),at:receipt.at});
      next.set(key,receipt.version);
    }
    return {orders:[...next],orderSequence};
  }
  async function reconcile(){
    const raw=inbox.position(position);
    const saved=raw&&JSON.parse(raw);
    const outstanding=new Map(saved?.waiting);
    const snapshot=downloads.noticeReceipts(saved?.through??Number.MAX_SAFE_INTEGER,outstanding,saved?.held);
    if(!snapshot||snapshot.version<saved?.through)return;
    const waiting=new Map(),held=[],items=[];
    if(saved)for(const e of snapshot.events)
      await taskNotices(e,waiting,held,items,e.kind==='result'&&outstanding.get(e.taskId)===e.version);
    if(!running)return;
    const orderRaw=inbox.position(orderPosition);
    const staged=new Map(JSON.parse(orderRaw||'[]'));
    const pending=downloads.noticeOrders().map(([key,e])=>[key,e||staged.get(key)]);
    const orderState=saved?await orderNotices(pending,new Map(saved.orders),items,saved.orderSequence||0):
      {orders:pending.map(([key,e])=>[key,e?.version??null]),orderSequence:0};
    if(!running)return;
    if(orderRaw!==inbox.position(orderPosition)){again=true;return;}
    const state=JSON.stringify({through:snapshot.version,waiting:[...waiting],held,...orderState});
    if(raw===state&&!items.length&&!staged.size)return;
    inbox.atomic(()=>{
      for(const item of items)inbox.record(item);
      inbox.checkpoint(position,state);
      if(staged.size)inbox.checkpoint(orderPosition,'[]');
    });
  }
  function flush(){
    if(!running)return;
    if(job){again=true;return job;}
    clearImmediate(wake);wake=null;
    job=(async()=>{
      do{
        again=false;
        try{await reconcile();}
        catch{log(JSON.stringify({event:'download_notice_deferred'}));}
      }while(running&&again);
    })().finally(()=>{job=null;});
    return job;
  }
  function onEvent(e){
    if(!running||!['result','metadata','order'].includes(e.kind))return;
    if(e.kind==='order'){
      // 顺序保护文件兼容旧版，只含作品键。另存已提交的差异版本以便收件箱登记失败后补投。
      const saved=new Map(JSON.parse(inbox.position(orderPosition)||'[]'));
      for(const [key,row] of downloads.noticeOrders())if(row)saved.set(key,row);
      inbox.checkpoint(orderPosition,JSON.stringify([...saved]));
    }
    if(wake)return;
    wake=setImmediate(()=>{wake=null;flush();});
  }
  async function start(){
    if(running)return;
    await Promise.all([downloads.ready,offline?.cleanupsReady]);
    running=true;
    timer=setInterval(flush,15000).unref();
    await flush();
  }
  function stop(){
    running=false;
    clearImmediate(wake);wake=null;
    clearInterval(timer);
    return job;
  }
  return {start,stop,onEvent,flush};
}
