// 所有投递均从本机已提交状态读取，不调用外部通知、搜索或下载接口。
import {randomUUID} from 'node:crypto';
import {statfs,stat} from 'node:fs/promises';
import {subscriptionActiveSQL} from './season-policy.mjs';
import {createInbox,evidenceKey} from './inbox.mjs';
import {displayRatings} from './display-ratings.mjs';
import {isMature} from './recommend-pool.mjs';

const schedule=new Set(['reservation','date','released']);
const key=(source,id)=>JSON.stringify([source,id]);
const playable=t=>t.merged?.status==='done'||t.episodes?.some(ep=>ep.status==='done'&&!ep.inMerged&&!ep.superseded&&ep.file&&ep.bytes>0);
const usable=(t,e)=>t.source===e.source&&(!e.groupId||t.library?.groupId===e.groupId);

export function createNoticeCenter({db,downloads,sources,subscriptions,knownMature,access,localScope,can=()=>false,allowed=()=>true,now=Date.now,log=console.warn}){
  let timer,off,checking=false,closed=false;
  const health=sources?.health;
  // 只映射策略读取。已读、偏好、权限及个人事故仍绑定实际登录账号。
  const policyOwner=uid=>access?.primary(uid)?0:uid;
  const current=db.prepare(`SELECT vod_id,created_at,state FROM subscriptions WHERE owner=? AND source=? AND ${subscriptionActiveSQL}=1`);
  const paused=new Map();
  const activeVolumes='space:active';
  const calendarRows=db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='offline_season_calendar'").get()
    ?db.prepare('SELECT entries,verification FROM offline_season_calendar WHERE group_id=?'):null;
  const inbox=createInbox({db,now,can,resolve});
  function snapshot(actor){
    if(actor.byKey)return;
    const tasks=downloads.shelfTasks();
    actor.marked=displayRatings(tasks,knownMature,sources);
    actor.byKey=new Map();
    actor.localScope=localScope?.(actor.uid);
    for(const t of tasks){
      if(actor.localScope&&!actor.localScope(t.source,t.seriesId))continue;
      const k=key(t.source,t.seriesId);
      if(!actor.byKey.has(k))actor.byKey.set(k,[]);
      actor.byKey.get(k).push(t);
    }
  }
  function resolve(actor,e){
    if(!allowed(actor.uid,e))return;
    if(e.kind==='storage')return {allowed:true,valid:true,target:{kind:e.reason==='backup'?'backups':'storage'}};
    const entry=sources?.get?.(e.source);
    if(e.kind==='source'){
      const adult=isMature({source:e.source},sources);
      if(e.owner){
        if(access&&!can(actor.uid,'subscribe'))return;
        snapshot(actor);
        const keys=new Set(e.subscriptionKeys);
        const applicable=current.all(actor.uid,e.source).some(r=>{
          if(!keys.has(evidenceKey([r.vod_id,r.created_at])))return false;
          const state=JSON.parse(r.state);
          return allowed(actor.uid,{source:e.source,seriesId:r.vod_id})&&
            (actor.adult||!(adult||state.adult||actor.marked.has(e.source+'|'+r.vod_id)));
        });
        if(!applicable||can(actor.uid,'admin'))return;
      }
      return {allowed:true,adult,valid:!!entry,title:entry?.name,target:{kind:e.owner?'subscriptions':'sources'}};
    }
    snapshot(actor);
    if(actor.localScope&&!actor.localScope(e.source,e.seriesId)&&
        !(schedule.has(e.kind)&&(e.parentIds||[]).some(id=>actor.localScope(e.source,id))))return;
    const local=(actor.byKey.get(key(e.source,e.seriesId))||[]).filter(t=>usable(t,e)&&(!e.season||!t.library||t.library.season===e.season));
    const installed=local.find(playable);
    const meta={allowed:true,adult:actor.marked.rated(e)?.adult===true,title:local.at(-1)?.title};
    const target={kind:'local',source:e.source,seriesId:e.seriesId};
    if(schedule.has(e.kind)){
      const eligible=(e.parentIds||[]).filter(seriesId=>allowed(actor.uid,{...e,seriesId}));
      if(!installed&&!eligible.length)return;
      const origins=eligible.flatMap(id=>actor.byKey.get(key(e.source,id))||[]).filter(t=>usable(t,e)&&playable(t));
      const parent=origins[0];
      if(origins.some(t=>actor.marked.has(e.source+'|'+t.seriesId)||isMature(t,sources)))meta.adult=true;
      if(!installed&&!parent)return {...meta,valid:false};
      if(installed)return {...meta,valid:true,target};
      let exact=true;
      if(calendarRows){
        exact=false;
        const row=calendarRows.get(e.groupId);
        if(row)try{
          const proof=JSON.parse(row.verification);
          const item=JSON.parse(row.entries).find(r=>r.id===e.seriesId&&r.season===e.season);
          if(item?.adult)meta.adult=true;
          exact=!!item&&!item.stale&&!item.verifying&&proof?.status==='ok'&&proof.validUntil>now()&&
            (e.kind!=='released'||item.available)&&
            (e.kind!=='date'||item.releaseText===e.releaseText);
        }catch{/* 残缺缓存没有跳转依据 */}
      }
      const auto=subscriptions?.releasePolicy?.(policyOwner(actor.uid),origins.map(t=>t.seriesId),e.seriesId)?.auto===true;
      return {...meta,valid:exact,auto,title:parent.library?.seriesName||parent.title,
        target:{...target,seriesId:parent.seriesId,upcoming:e.season}};
    }
    if(e.kind==='attention'){
      if(e.reason==='metadata'&&!can(actor.uid,'files'))return;
      if(!downloads.noticeAttention?.(e))return;
      const item=local.find(t=>!t.hidden&&(!e.taskId||e.taskId===t.id));
      const interval=subscriptions?.policy(policyOwner(actor.uid),e.source,e.seriesId)?.effective.retryFailed;
      return {...meta,interval,valid:!!item,target:e.reason==='metadata'?{...target,tab:'files'}:{kind:'tasks',taskId:item?.id}};
    }
    if(e.kind==='files'){
      const id=e.source+'|'+e.seriesId;
      const current=downloads.noticeOrders?.().find(([k])=>k===id);
      // 重启时保护标记仅有作品键，须同时复核已落盘回执。新差异尚未投递时优先采用新版本。
      let version=current?.[1]?.version;
      if(current&&!version){
        const staged=new Map(JSON.parse(inbox.position('download-order-receipts')||'[]'));
        version=staged.get(id)?.version??new Map(JSON.parse(inbox.position('download-notices')||'{}').orders).get(id);
      }
      const matches=version&&evidenceKey(version)===e.versionKey;
      return {...meta,valid:!!installed&&!!(matches&&downloads.hasPendingOrder?.(e.source,e.seriesId)),
        target:{...target,tab:'files'}};
    }
    if(e.kind==='filled'){
      if(!e.epKeys?.length||downloads.hasPendingOrder?.(e.source,e.seriesId))return {...meta,valid:false};
      const ids=new Map();
      for(const t of local)for(const ep of t.episodes||[]){
        if(ep.status!=='done'||!ep.file||ep.inMerged||ep.superseded||ep.provisional||!(ep.bytes>0)||!ep.epId)continue;
        if(!ids.has(ep.number))ids.set(ep.number,new Set());
        ids.get(ep.number).add(ep.epId);
      }
      if(!e.numbers.every((n,i)=>ids.get(n)?.size===1&&evidenceKey([...ids.get(n)][0])===e.epKeys[i]))
        return {...meta,valid:false};
      target.number=e.numbers[0];
    }
    return {...meta,valid:!!installed,target};
  }
  function calendar(event){
    // 与排期写入共用 SQLite 事务，用提交次序抵抗系统时钟回拨。
    const sequence=Number(inbox.position('calendar')||0)+1;
    inbox.checkpoint('calendar',sequence);
    for(const change of event.changes||[]){
      if(change.trusted!==true||!schedule.has(change.kind))continue;
      inbox.record({...change,source:event.source,groupId:event.groupId,parentIds:event.parentIds,origin:'calendar',
        version:event.version,sequence,at:event.checkedAt,nextCheckAt:event.nextCheckAt});
    }
  }
  function ingestSources(){
    if(!health)return;
    const last=inbox.position('source');
    let mark=Number(last||0);
    for(;;){
      const events=health.events(mark);
      if(!events.length){if(last===undefined)inbox.checkpoint('source',mark);break;}
      inbox.atomic(()=>{
        for(const event of events){
          mark=event.seq;
          if(last===undefined)continue; // 初次只建基准，既有事故不补发
          const data={kind:'source',source:event.source,incident:event.incident,sequence:mark,version:String(mark),
            at:event.at,recovered:event.type==='source.recovered',adult:isMature({source:event.source},sources)};
          inbox.record(data);
          for(const {owner} of db.prepare(`SELECT DISTINCT owner FROM subscriptions WHERE owner>0 AND source=? AND ${subscriptionActiveSQL}=1`).all(event.source))
            inbox.record({...data,owner,subscriptions:current.all(owner,event.source).map(r=>[r.vod_id,r.created_at])});
        }
        inbox.checkpoint('source',mark);
      });
      if(events.length<500)break;
    }
  }
  // 只有从空间暂停恢复到足够预留才报恢复。手动取消和路径不可读都不能推断为恢复。
  async function capacity(){
    const tasks=downloads.shelfTasks();
    const byId=new Map(tasks.map(t=>[t.id,t]));
    const blocked=new Set();
    const previous=inbox.position(activeVolumes);
    paused.clear();
    if(previous)for(const [dev,entry] of JSON.parse(previous))paused.set(dev,entry);
    for(const t of tasks){
      if(t.status!=='paused'||!t.error?.includes('空间不足')||!t.dir)continue;
      const dir=downloads.spaceLocation?.(t)||t.dir;
      const dev=await stat(dir,{bigint:true}).then(st=>String(st.dev),()=>null);
      if(!dev||closed)continue;
      blocked.add(dev);
      const required=downloads.spaceRequirement?.(t);
      const state=paused.get(dev)||{incident:randomUUID(),required:0,silent:previous===undefined};
      state.task=t.id;
      state.stage=t.spaceIssue?.stage===true;
      state.required=Math.max(state.required,Number.isFinite(required)?required:0);
      if(state.silent)paused.set(dev,state);
      if(!paused.has(dev)){
        inbox.atomic(()=>{
          inbox.record({kind:'storage',incident:state.incident,version:state.incident,sequence:now(),origin:dev,reason:'space'});
          inbox.checkpoint(activeVolumes,JSON.stringify([...paused,[dev,state]]));
        });
        paused.set(dev,state);
      }
    }
    for(const [dev,{task,stage,incident,required,silent}] of paused){
      const t=byId.get(task);
      if(!t?.dir||blocked.has(dev))continue;
      const dir=downloads.spaceLocation?.(t,stage)||t.dir;
      if(await stat(dir,{bigint:true}).then(st=>String(st.dev),()=>null)!==dev)continue;
      const disk=await statfs(dir).catch(()=>null);
      const floor=downloads.spaceRequirement?.(t);
      if(!disk||!Number.isFinite(floor)||disk.bavail*disk.bsize<=Math.max(floor,required)||closed)continue;
      inbox.atomic(()=>{
        if(!silent)inbox.record({kind:'storage',incident,version:incident,sequence:now(),origin:dev,reason:'space',recovered:true});
        inbox.checkpoint(activeVolumes,JSON.stringify([...paused].filter(([id])=>id!==dev)));
      });
      paused.delete(dev);
    }
    if(!closed&&previous!==JSON.stringify([...paused]))inbox.checkpoint(activeVolumes,JSON.stringify([...paused]));
  }
  const failed=()=>log(JSON.stringify({event:'inbox_delivery_pending'}));
  async function flush(){
    if(checking||closed)return;
    checking=true;
    try{ingestSources();await capacity();if(!closed)inbox.deliver();}
    finally{checking=false;}
  }
  function start(){
    if(timer||closed)return;
    try{ingestSources();}catch{failed();}
    off=health?.onEvent(()=>{try{ingestSources();}catch{failed();}});
    timer=setInterval(()=>flush().catch(failed),30000);
    timer.unref?.();
  }
  function stop(){closed=true;off?.();clearInterval(timer);}
  return {start,stop,calendar,inbox,flush,list:(uid,adult=false)=>inbox.list({uid,adult}),
    action:(uid,body)=>inbox.action({uid,adult:body?.adult===true},body)};
}
