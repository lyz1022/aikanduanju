// 所有投递均从本机已提交状态读取，不调用外部通知、搜索或下载接口。
import {randomUUID} from 'node:crypto';
import {statfs,stat} from 'node:fs/promises';
import {subscriptionActiveSQL} from './season-policy.mjs';
import {createInbox,evidenceKey} from './inbox.mjs';
import {recordedSeasons,remainingSeasons,remainingSeasonReviews} from './season-check-results.mjs';
import {displayRatings} from './display-ratings.mjs';
import {isMature} from './recommend-pool.mjs';
import {premiereId} from './hongguo-premiere.mjs';
import {existingParent} from './storage-budget.mjs';

const schedule=new Set(['reservation','date','released']);
const premiereActions=new Set(['reserved','date','released','queued','canceled','review','candidate']);
const key=(source,id)=>JSON.stringify([source,id]);
const playable=t=>t.merged?.status==='done'||t.episodes?.some(ep=>ep.status==='done'&&!ep.inMerged&&!ep.superseded&&ep.file&&ep.bytes>0);
const usable=(t,e)=>t.source===e.source&&(!e.groupId||t.library?.groupId===e.groupId);

export function createNoticeCenter({db,downloads,sources,subscriptions,knownMature,access,localScope,can=()=>false,allowed=()=>true,canCleanup=()=>true,now=Date.now,log=console.warn}){
  let timer,off,checking=false,closed=false;
  const health=sources?.health;
  // 只映射策略读取。已读、偏好、权限及个人事故仍绑定实际登录账号。
  const policyOwner=uid=>access?.primary(uid)?0:uid;
  const current=db.prepare(`SELECT vod_id,created_at,state FROM subscriptions WHERE owner=? AND source=? AND ${subscriptionActiveSQL}=1`);
  const byPremiere=db.prepare("SELECT revision,created_at,state FROM subscriptions WHERE owner=? AND source='hongguo' AND vod_id=?");
  const paused=new Map();
  const activeVolumes='space:active';
  const calendarRows=db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='offline_season_calendar'").get()
    ?db.prepare('SELECT entries,verification FROM offline_season_calendar WHERE group_id=?'):null;
  // 主账号的订阅可能属于共享策略 0，检查消息仍只绑定实际发起人。
  const seasonAccess=(uid,owner)=>owner===policyOwner(uid)&&can(uid,'personal')&&can(uid,'subscribe')&&
    can(uid,'download')&&allowed(uid,{kind:'seasonCheck',source:'hongguo'});
  const inbox=createInbox({db,now,can,resolve,seasonAccess,seasonRemaining});
  function seasonRemaining(actor,result){
    snapshot(actor);
    actor.recordedSeasons??=recordedSeasons(actor.tasks);
    const scope={subscriptions,recorded:actor.recordedSeasons,ratings:()=>actor.marked,
      permit:actor.localScope||(()=>true)};
    const pending=remainingSeasonReviews(scope,result);
    return {items:remainingSeasons(scope,result).length,reviews:pending.length,
      processing:pending.filter(r=>r.processing).length};
  }
  function snapshot(actor){
    if(actor.byKey)return;
    const tasks=downloads.shelfTasks();
    actor.tasks=tasks;
    actor.marked=displayRatings(tasks,knownMature,sources);
    actor.byKey=new Map();
    actor.byTask=new Map();
    actor.localScope=localScope?.(actor.uid);
    for(const t of tasks){
      if(actor.localScope&&!actor.localScope(t.source,t.seriesId))continue;
      actor.byTask.set(t.id,t);
      const k=key(t.source,t.seriesId);
      if(!actor.byKey.has(k))actor.byKey.set(k,[]);
      actor.byKey.get(k).push(t);
    }
  }
  function reservation(owner,id){
    if(!premiereId(id))return;
    const row=byPremiere.get(owner,id);
    if(!row)return;
    try{
      const state=JSON.parse(row.state);
      if(typeof state?.premiereKey==='string'&&state.premiereKey)
        return {state,revision:state.premiereRevision??row.revision,ref:evidenceKey([row.created_at,state.premiereKey])};
    }catch{/* 无法复核的旧记录不能作为通知依据 */}
  }
  // 首播时可以还没有片库或母季。改设置不影响旧消息，取消后重订不继承上一次的回执。
  function resolvePremiere(actor,e){
    const owner=policyOwner(actor.uid);
    if(!actor.uid||owner!==(e.owner??0)||e.source!=='hongguo'||!premiereActions.has(e.reason))return;
    snapshot(actor);
    if(e.reason==='candidate'){
      actor.wishes??=new Map((subscriptions?.wishes?.(owner)||[]).map(w=>[evidenceKey(w.key),w]));
      const wish=actor.wishes.get(e.premiereRef);
      if(!wish?.enabled||!wish.candidates?.some(c=>premiereId(c.id)&&allowed(actor.uid,{...c,source:e.source})&&
          (actor.adult||!actor.marked.rated(c,e.source).adult)))return;
      return {allowed:true,valid:true,title:wish.title,adult:isMature(wish,sources),target:{kind:'subscriptions',wishes:true}};
    }
    actor.premieres??=new Map();
    if(!actor.premieres.has(e.seriesId))actor.premieres.set(e.seriesId,reservation(owner,e.seriesId));
    const record=actor.premieres.get(e.seriesId);
    if(!record||record.ref!==e.premiereRef)return;
    const {state}=record,status=state.premiere?.status;
    if(['review','canceled'].includes(e.reason)&&status!==e.reason)return;
    const target=['review','canceled'].includes(status)?{kind:'subscriptions'}:{kind:'detail',source:e.source,id:e.seriesId};
    return {allowed:true,valid:true,adult:isMature(state,sources)||actor.marked.rated(e).adult===true,title:state.title,target};
  }
  function resolve(actor,e){
    if(!allowed(actor.uid,e))return;
    if(e.kind==='premiere')return resolvePremiere(actor,e);
    if(e.kind==='seasonShift'){
      snapshot(actor);
      return {allowed:!!actor.localScope?.(e.source,e.targetId),
        adult:actor.marked.has(e.source+'|'+e.targetId)||actor.marked.has(e.source+'|'+e.id)};
    }
    if(e.kind==='storage'){
      const info={allowed:true,valid:true,target:{kind:e.reason==='backup'?'backups':'storage'}};
      // 存储状态属于全站。剧名、季、集只在管理员本人的片库内按当前权限解析。
      if(!e.taskId||e.reason!=='space')return info;
      snapshot(actor);
      const item=actor.byTask.get(e.taskId);
      if(!item||item.hidden||!allowed(actor.uid,item)||!actor.adult&&actor.marked.rated(item)?.adult)return info;
      const ep=e.episodeKey&&item.episodes?.find((ep,i)=>ep.epId&&(ep.index??i)===e.index&&evidenceKey(ep.epId)===e.episodeKey);
      return {...info,title:item.title,season:item.library?.season,episode:ep?.displayNumber??ep?.number};
    }
    const entry=sources?.get?.(e.source);
    if(e.kind==='hub')return {allowed:true,adult:e.adult||isMature({source:e.source},sources),
      valid:true,title:entry?.name||e.name,target:{kind:'sources'}};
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
  function premiere(event){
    const {source,owner,id,action,at,revision,change,previousText,releaseText}=event;
    if(source!=='hongguo'||!Number.isSafeInteger(owner)||owner<0||!premiereActions.has(action))return false;
    let ref;
    if(action==='candidate'){
      if(id||typeof event.wishKey!=='string'||!event.wishKey)return false;
      const wish=subscriptions?.wishes?.(owner)?.find(w=>w.key===event.wishKey);
      if(!wish?.enabled||wish.revision!==revision||!wish.candidates?.length)return false;
      ref=evidenceKey(event.wishKey);
    }else{
      const record=reservation(owner,id);
      if(!record||record.revision!==revision||record.state.premiereKey!==event.premiereKey)return false;
      ref=record.ref;
    }
    const once=['reserved','released','queued'].includes(action);
    const version=once?ref:evidenceKey([ref,revision,previousText,releaseText]);
    return inbox.atomic(()=>{
      const sequence=Number(inbox.position('premiere')||0)+1;
      const written=inbox.record({kind:'premiere',origin:'premiere',source,owner,seriesId:id,reason:action,
        at,title:event.title,adult:isMature(event,sources),change,previousText,releaseText,premiereRef:ref,version,sequence});
      if(written)inbox.checkpoint('premiere',sequence);
      return written;
    });
  }
  function ingestSources(){
    if(!health)return;
    const last=inbox.position('source');
    let mark=Number(last||0);
    for(;;){
      const events=health.events(mark,{withReason:true});
      if(!events.length){if(last===undefined)inbox.checkpoint('source',mark);break;}
      inbox.atomic(()=>{
        for(const event of events){
          mark=event.seq;
          if(last===undefined)continue; // 初次只建基准，既有事故不补发
          const poster=event.type==='poster.down'||event.type==='poster.recovered';
          if(!poster&&!['source.down','source.recovered','source.primary'].includes(event.type))continue;
          const data={kind:'source',source:event.source,incident:event.incident,sequence:mark,version:String(mark),
            at:event.at,reason:event.reason,poster,recovered:event.type==='source.recovered'||event.type==='poster.recovered',
            primaryReturn:event.type==='source.primary',
            adult:isMature({source:event.source},sources)};
          inbox.record(data);
          for(const {owner} of db.prepare(`SELECT DISTINCT owner FROM subscriptions WHERE owner>0 AND source=? AND ${subscriptionActiveSQL}=1`).all(event.source))
            inbox.record({...data,owner,subscriptions:current.all(owner,event.source).map(r=>[r.vod_id,r.created_at])});
        }
        inbox.checkpoint('source',mark);
      });
      if(events.length<500)break;
    }
  }
  // 媒体库按卷去重。转码只有一个全局暂存根，和媒体库同卷也必须能区分两种用途。
  // tmpfs 的设备号可能随容器重建改变，仅复核当前暂存根，不依赖旧容器的设备号。
  const slot=(dev,stage)=>stage?'stage':dev;
  const device=dir=>stat(dir,{bigint:true}).then(st=>st.isDirectory()?String(st.dev):null,()=>null);
  function location(task,stage){
    const dir=downloads.spaceLocation?.(task,stage)||task.dir;
    return stage?existingParent(dir).catch(()=>null):dir;
  }
  function loadPaused(previous,byId){
    paused.clear();
    if(!previous)return;
    for(const [dev,state] of JSON.parse(previous)){
      if(state.stage&&dev!=='stage'){
        // 旧版暂存阈值含媒体库预留。只对仍有同笔阻塞凭据的任务重算。
        const task=byId.get(state.task);
        const floor=task?.spaceIssue?.stage&&task.spaceIssue.required===state.required?
          downloads.spaceRequirement?.(task,true):null;
        if(Number.isFinite(floor))state.required=floor;
        else state.legacy=true;
      }
      paused.set(slot(dev,state.stage),state);
    }
  }
  // 只有从空间暂停恢复到足够预留才报恢复。手动取消和路径不可读都不能推断为恢复。
  async function capacity(){
    const tasks=downloads.shelfTasks();
    const byId=new Map(tasks.map(t=>[t.id,t]));
    const blocked=new Set();
    const previous=inbox.position(activeVolumes);
    loadPaused(previous,byId);
    for(const t of tasks){
      if(t.status!=='paused'||!t.error?.includes('空间不足')||!t.dir)continue;
      const issue=t.spaceIssue,stage=issue?.stage===true;
      const dir=await location(t,stage);
      if(!dir||closed)continue;
      const dev=await device(dir);
      if(!dev||closed)continue;
      const id=slot(dev,stage);
      blocked.add(id);
      const required=Number.isSafeInteger(issue?.reserveBytes)&&Number.isSafeInteger(issue?.required)?
        issue.required:downloads.spaceRequirement?.(t,stage);
      const state=paused.get(id)||{incident:randomUUID(),required:0,silent:previous===undefined};
      state.task=t.id;
      state.stage=stage;
      state.required=Math.max(state.required,Number.isFinite(required)?required:0);
      const ep=t.episodes?.find((ep,i)=>(ep.index??i)===issue?.index);
      if(issue?.writeFailure)state.writeFailed={task:t.id,episode:ep?.epId&&evidenceKey(ep.epId)};
      if(state.silent)paused.set(id,state);
      if(!paused.has(id)){
        inbox.atomic(()=>{
          inbox.record({kind:'storage',incident:state.incident,version:state.incident,sequence:now(),origin:id,reason:'space',
            taskId:t.id,change:stage?'stage':'media',index:issue?.index,epId:ep?.epId,
            freeBytes:issue?.freeBytes,requiredBytes:required,writeFailure:issue?.writeFailure});
          inbox.checkpoint(activeVolumes,JSON.stringify([...paused,[id,state]]));
        });
        paused.set(id,state);
      }
    }
    for(const [id,{task,stage,incident,required,silent,legacy,writeFailed}] of paused){
      const t=byId.get(task);
      if(blocked.has(id))continue;
      if(!t||t.status==='canceled'){paused.delete(id);continue;}
      if(!t.dir)continue;
      // 实际写入受配额限制时，statfs 即使一直显示大量余量也无法证明写入已恢复。
      if(writeFailed){
        const original=byId.get(writeFailed.task);
        const written=writeFailed.episode&&original?.episodes?.some(ep=>ep.epId&&ep.status==='done'&&
          ep.bytes>0&&evidenceKey(ep.epId)===writeFailed.episode);
        if(!written){
          if(!original||['canceled','failed','done'].includes(original.status))paused.delete(id);
          continue;
        }
      }
      const dir=await location(t,stage);
      if(!dir||closed)continue;
      const dev=await device(dir);
      if(!dev||slot(dev,stage)!==id||closed)continue;
      const floor=downloads.spaceRequirement?.(t,stage);
      if(!Number.isFinite(floor))continue;
      // 暂存根容量可变。实测时用原需求作下限，由下载器按当前卷再算预留。
      const minimum=stage&&downloads.spaceAvailable?0:floor;
      const need=legacy&&t.status==='done'?minimum:Math.max(minimum,required);
      const ready=downloads.spaceAvailable?await downloads.spaceAvailable(t,stage,need):
        await statfs(dir).then(d=>d.bavail*d.bsize>need,()=>false);
      if(!ready||closed)continue;
      inbox.atomic(()=>{
        if(!silent)inbox.record({kind:'storage',incident,version:incident,sequence:now(),origin:id,reason:'space',
          change:stage?'stage':'media',recovered:true});
        inbox.checkpoint(activeVolumes,JSON.stringify([...paused].filter(([key])=>key!==id)));
      });
      paused.delete(id);
    }
    if(!closed&&previous!==JSON.stringify([...paused]))inbox.checkpoint(activeVolumes,JSON.stringify([...paused]));
  }
  const failed=()=>log(JSON.stringify({event:'inbox_delivery_pending'}));
  async function flush(){
    if(checking||closed)return;
    checking=true;
    try{
      ingestSources();await capacity();
      if(closed)return;
      inbox.deliver();
      if(canCleanup())inbox.cleanup();
    }
    finally{checking=false;}
  }
  function start(){
    if(timer||closed)return;
    try{
      ingestSources();
      // 等待队列一旦启动就会清掉 spaceIssue。先用原记录匹配旧点位。
      const previous=inbox.position(activeVolumes);
      if(previous&&previous!=='[]'){
        loadPaused(previous,new Map(downloads.shelfTasks().map(t=>[t.id,t])));
        const saved=JSON.stringify([...paused]);
        if(saved!==previous)inbox.checkpoint(activeVolumes,saved);
      }
    }catch{failed();}
    off=health?.onEvent(()=>{try{ingestSources();}catch{failed();}});
    timer=setInterval(()=>flush().catch(failed),30000);
    timer.unref?.();
  }
  function stop(){closed=true;off?.();clearInterval(timer);}
  return {start,stop,calendar,premiere,inbox,flush,seasonChecked:inbox.seasonChecked,seasonResult:inbox.seasonResult,seasonPending:inbox.seasonPending,
    seasonShiftFinished:inbox.seasonShiftFinished,
    list:(uid,adult=false)=>inbox.list({uid,adult}),
    action:(uid,body)=>inbox.action({uid,adult:body?.adult===true},body)};
}
