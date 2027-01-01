// 本地观看列出官方季表的后续季和有官方预约证据的迟发季。浏览不创建任务，手动检查不借用订阅或改写其基准。
import { openSeasonCalendar, mergeCalendar, isReleaseDate, isOfficialReservation, reservedSeason } from "./season-calendar.mjs";
import { fail } from "./errors.mjs";
import { isMature } from "./recommend-pool.mjs";
import { seasonTable, seasonMismatch } from "./subscriptions.mjs";
import { episodeNumber } from "./episode-gaps.mjs";
import { confirmsRelease, sameSeasonTables } from "./release-changes.mjs";
import { canReplaceReservation, confirmsReservationRelease } from "./reservation-release.mjs";

const source = "hongguo";
const validId = id => typeof id === "string" && /^[1-9]\d{9,29}$/.test(id);
const validSeason = n => Number.isSafeInteger(n) && n > 0 && n <= 999;
const active = t => ["queued", "running", "merging", "paused"].includes(t.status);
const available = row => row.playable === true && Number.isSafeInteger(row.episodes) && row.episodes > 0 && !row.status;
const pending = row => row.playable === false && row.episodes === 0 && row.status !== "暂不可播放";
const unknown = "上线时间未公布";
const checkMessages={
  network:"连接红果失败，请稍后重试",
  timeout:"红果分季信息查询超时，请稍后重试",
  unavailable:"红果数据源暂不可用，请检查数据源设置",
  rejected:"红果暂时拒绝了分季查询，请稍后重试",
  incomplete:"红果分季表暂不完整，已保留上次排期",
  replacement:"预约剧号已变更，待核实新季详情后再下载",
  directory:"新季分集目录尚未核实，已保留原预约",
  conflict:"分季归属有冲突，未加入下载",
  invalid:"暂未核实官方分季信息，请稍后重试"
};
const blocked = message => ({ok:true, state:"blocked", message, releaseText:""});
const existing = queued => ({ok:true, state:"existing", message:queued ? "本季已有下载任务" : "本季已在本地观看中", releaseText:"已上线"});

// 只转发官方排期解析器给出的精确文案。无日期、预约人数等不推算为日期。
function releaseText(row) {
  if (available(row)) return "已上线";
  return isReleaseDate(row.status)?row.status:unknown;
}

export function createOfflineSeasons({db,downloads,catalog,excluded,wasCleaned,canManage,knownMature,notifyRelease,releasePolicy,onCalendarChange,now=Date.now}) {
  const store=db && openSeasonCalendar(db,now,onCalendarChange);
  let initial,timer,running,stopped=false;
  const saved = t => (t.merged?.status === "done" && t.merged.file && t.merged.bytes > 0) ||
    (!t.mergeOnly && t.episodes.some(e => e.status === "done" && e.file && e.bytes > 0 &&
      !e.superseded && !e.inMerged && !excluded(t.source,t.seriesId,String(e.epId))));

  function local(parentId, adult, known, tasks=downloads.shelfTasks()) {
    const parents=tasks.filter(t=>t.source===source && t.seriesId===parentId && !t.recovered && t.library);
    const anchor=parents.find(saved);
    if (!anchor) return null;
    const {season,groupId,seriesDir}=anchor.library;
    if (!validSeason(season) || !groupId || !seriesDir || parents.some(t=>t.library.groupId!==groupId ||
        t.library.season!==season || t.library.seriesDir!==seriesDir)) return null;
    const members=tasks.filter(t=>t.library?.groupId===groupId);
    if (members.some(t=>t.library.seriesDir!==seriesDir)) return null;
    const mature=parents.some(t=>isMature(t)||isMature(t.libraryData)) || !!known?.(source+"|"+parentId);
    if (mature && !adult) return null;
    const indexed=new Map();
    let last=season;
    for(const t of members){
      if(!saved(t))continue;
      last=Math.max(last,t.library.season);
      if(t.source===source && !t.recovered && validId(t.seriesId) && validSeason(t.library.season))
        indexed.set(t.seriesId,{id:t.seriesId,season:t.library.season});
    }
    const localParents=Array.from(indexed.values());
    return {parentId,season,groupId,seriesDir,tasks,members,mature,adult,known,parents:localParents,last};
  }

  function state(ctx, row) {
    // 同组被手动归档到其他季、同一剧号已归在其他组、或已由本地档案恢复，都不重新分配目录。
    const same=ctx.tasks.filter(t=>t.source===source && t.seriesId===row.id);
    const owned=ctx.members.filter(t=>t.library.season===row.season);
    const conflict=owned.some(t=>!same.includes(t)) || same.some(t=>!owned.includes(t) || t.recovered) ||
      ctx.tasks.some(t=>t.archiveSource===source && t.archiveSeriesId===row.id);
    const mature=ctx.mature || isMature(row) || same.some(t=>isMature(t)||isMature(t.libraryData)) ||
      !!ctx.known?.(source+"|"+row.id);
    return {conflict, mature, queued:same.some(active), local:same.some(saved), recorded:same.length>0};
  }

  function verify(ctx, rows) {
    if (!Array.isArray(rows) || !rows.length || rows.some(r=>!validId(r?.id))) return;
    const table=seasonTable({id:ctx.parentId,seasons:rows});
    if (table?.current?.season!==ctx.season || (!ctx.adult && isMature(table.current))) return;
    // 已入库的季号和剧号只要有交叉证据就必须一致。库内的自定义分组不能替代官方关联。
    if (ctx.members.some(t=>t.source===source && rows.some(r=>
      (r.id===t.seriesId && r.season!==t.library.season) ||
      (r.season===t.library.season && r.id!==t.seriesId)))) return;
    return table;
  }
  const includesParents=(ctx,table)=>ctx.parents.every(p=>
    table.playable.some(r=>r.id===p.id && r.season===p.season && available(r)));

  function canAdd(ctx,row,entry=row) {
    if (!ctx) return blocked("本地剧目已变化，请重新打开");
    const s=state(ctx,row);
    if (s.conflict || (s.mature && !ctx.adult)) return blocked("未能核实本季归属，未加入下载");
    if (s.queued || s.local) return existing(s.queued);
    if (s.recorded || wasCleaned(source,row.id) || previousBlocked(ctx,entry)) return blocked("本季已有历史记录，请在原任务或本地观看中处理");
    if (row.season<=ctx.last && (!reservedSeason(entry) || entry.id!==row.id || entry.season!==row.season))
      return blocked("只能从此处检查后续新季或已核实的预约季");
    if (protectedGroup(ctx) || downloads.migrationBlocked?.(source,row.id) || downloads.hasPendingOrder?.(source,row.id)) return blocked("请先核对本地档案和分集顺序");
  }

  // 只使用下载器已经确认的入库记录。外部扫描、手动移除、从旧档案恢复的内容不按名称猜剧号。
  function groups(adult,known){
    const tasks=downloads.shelfTasks?.()||[];
    const seen=new Set(), result=[];
    for(const t of tasks){
      const id=t.library?.groupId;
      if(t.source!==source || !id || t.recovered || seen.has(id) || !validId(t.seriesId) || !saved(t))continue;
      const ctx=local(t.seriesId,adult,known,tasks);
      if(!ctx)continue;
      seen.add(id);
      result.push(ctx);
    }
    return result;
  }

  // 旧预约有过真实任务、清理、改号或迁移记录时，新剧号不能绕开原有保护。
  function previousBlocked(ctx,entry){
    const old=entry.reservation?.previousId;
    return !!old && (wasCleaned(source,old) || downloads.migrationBlocked?.(source,old) ||
      downloads.hasPendingOrder?.(source,old) || ctx.tasks.some(t=>t.source===source && t.seriesId===old ||
        t.archiveSource===source && t.archiveSeriesId===old));
  }

  function eligible(ctx,row){
    const st=state(ctx,row);
    if(st.conflict||st.local||st.recorded&&!st.queued||wasCleaned(source,row.id)||previousBlocked(ctx,row))return;
    return st;
  }

  function visible(ctx,entries,trusted=true,withTargets=false){
    const items=[];
    for(const row of entries){
      if(row.season<=ctx.last && !reservedSeason(row))continue;
      const st=eligible(ctx,row);
      if(!st||st.mature&&!ctx.adult)continue;
      // 只有服务端追剧日历合并时需要预约剧号。普通列表和公开排期继续只返回季号。
      items.push({source,season:row.season,...(withTargets&&{id:row.id,comparedAt:row.comparedAt}),
        ...(withTargets&&row.reservation?.previousId&&{previousId:row.reservation.previousId}),
        ...(releasePolicy&&ctx.uid!=null&&{tracking:releasePolicy(ctx.uid,ctx.parents.map(p=>p.id),row.id)}),
        releaseText:row.releaseText,available:row.available,queued:st.queued,
        ...(row.change&&{change:row.change,previousText:row.previousText}),...(row.verifying&&{verifying:true}),
        ...((!trusted || row.stale) && {stale:true}),...(st.mature && {adult:true})});
    }
    return items;
  }

  // 列表和低频前台同步只读附表，绝不逐剧访问平台或扫描磁盘。
  async function calendar({adult=false,withTimes=false,uid,permit,withTargets=false}={},known=knownMature){
    if(!canManage)throw fail("PROTECTED","离线管理需站点口令");
    await downloads.ready;
    const items=[];
    let total=0,checked=0,successful=0;
    if(store)for(const ctx of groups(adult===true,known)){
      if(permit&&!ctx.members.some(t=>permit(t.source,t.seriesId)))continue;
      total++;
      const data=store.get(ctx);
      if(!data){
        if(withTimes)items.push({source,groupId:ctx.groupId,seriesId:ctx.parentId,upcoming:[],next:0,
          calendarStatus:{lastAttemptAt:null,lastSuccessAt:null,nextCheckAt:0,status:"unknown",reason:"unverified",trusted:false}});
        continue;
      }
      checked++;
      const {calendarStatus}=data;
      if(calendarStatus.lastSuccessAt!==null)successful++;
      const upcoming=visible({...ctx,uid},data.entries,calendarStatus.trusted,withTargets);
      items.push({source,groupId:ctx.groupId,seriesId:ctx.parentId,upcoming,calendarStatus,...(withTimes&&{next:data.next})});
    }
    return {ok:true,items,total,checked,successful};
  }

  function protectedGroup(ctx){
    return ctx.parents.some(p=>downloads.migrationBlocked?.(source,p.id) || downloads.hasPendingOrder?.(source,p.id));
  }

  async function readTable(id,fresh){
    try{
      const options={local:true,...(fresh&&{fresh:true})};
      if(catalog.loadSeasonCalendar)return await catalog.loadSeasonCalendar(id,options);
      return {rows:await catalog.loadSeasons(id,options)};
    }catch(error){
      // 只公开固定分类，禁止把上游异常中的地址、参数带到片库页面。
      if(["TIMEOUT","ETIMEDOUT","ECONNABORTED"].includes(error?.code))return {reason:"timeout"};
      if(error?.message==="SERIES_REJECTED")return {reason:"rejected"};
      if(["SERIES_CONFLICT","INVALID_SERIES_CURSOR","INVALID_RESPONSE"].includes(error?.message))return {reason:"invalid"};
      return {reason:"network"};
    }
  }

  function savedSchedule(ctx){
    const data=store?.get(ctx);
    return {ok:true,items:visible(ctx,data?.entries||[],data?.calendarStatus.trusted),calendarStatus:data?.calendarStatus};
  }

  // 只交给既有订阅检查。排期失效、本地归属变化或出现清理记录均使排队中的提示失效。
  function notify(ctx,entry,{generation,validUntil}){
    const {parentId,groupId,season,seriesDir,adult,known}=ctx;
    const reservation=(entry.season<=ctx.last || entry.reservation?.previousId) && reservedSeason(entry)?{...entry.reservation}:null;
    const isCurrent=()=>{
      if(stopped || now()>=validUntil)return false;
      const current=anchor({parentId,groupId,season,seriesDir,adult,known});
      if(!current || protectedGroup(current) || canAdd(current,entry))return false;
      const data=store.get(current);
      return !!data?.calendarStatus.trusted && data.generation===generation &&
        data.entries.some(r=>r.id===entry.id && r.season===entry.season && r.available && !r.stale &&
          r.episodes===entry.episodes && (!reservation || reservedSeason(r)&&r.reservation.firstId===reservation.firstId));
    };
    notifyRelease({parentIds:ctx.parents.map(p=>p.id),seriesId:entry.id,season:entry.season,isCurrent,
      ...(reservation&&{reservation})});
  }

  // 只为确实变号的未播预约额外反查一次。浏览命中缓存不升级证据，
  // 也不在网络请求期间写排期。调用方在提交前重新确认最新请求和本地归属。
  async function readObservation(ctx,fresh){
    const result=await readTable(ctx.parentId,fresh);
    const {rows}=result;
    if(stopped || !store || result.cached || result.reason || !catalog.detail)return result;
    const before=store.get(ctx);
    if(!before?.version || before.calendarStatus.lastSuccessAt===null || !verify(ctx,rows))return result;
    const details=new Map();
    for(const entry of before.entries){
      if(entry.available || !reservedSeason(entry))continue;
      const target=rows.find(r=>r.season===entry.season);
      if(!canReplaceReservation({reservation:entry.reservation,rows,parentId:ctx.parentId,parentSeason:ctx.season,target}))continue;
      try{
        const detail=await catalog.detail(source,target.id,{metadataOnly:true,freshSeason:true});
        details.set(target.id,{detail});
      }catch(error){
        const reason=["TIMEOUT","ETIMEDOUT","ECONNABORTED"].includes(error?.code)?"timeout":
          error?.code==="EPISODE_CONFLICT"?"directory":"network";
        details.set(target.id,{reason});
      }
    }
    return {...result,details};
  }

  function observe(ctx,{rows,reason,cached,details},background=false){
    const before=store?.get(ctx);
    // 详情可能复用选择器的十分钟缓存。缓存命中不计新尝试，也不能使失败记录重新可用。
    if(cached && before)return savedSchedule(ctx);
    const table=verify(ctx,rows);
    // 特别篇可能比编号更小的正季先上线。只有在完整季表里确实预约过的同一季，
    // 才允许在已入库最大季号之前出现，普通未选旧季不会因一次扫描变成追季候选。
    const original=(before?.entries||[]).filter(r=>r.season>ctx.last || reservedSeason(r)&&eligible(ctx,r));
    const previous=original.map(entry=>{
      const target=table && rows.find(r=>r.season===entry.season);
      if(!target || target.id===entry.id || cached || reason)return entry;
      const input={reservation:entry.reservation,rows,parentId:ctx.parentId,parentSeason:ctx.season,target};
      const proof=details?.get(target.id);
      if(entry.available || !reservedSeason(entry) || !before.version || before.calendarStatus.lastSuccessAt===null ||
         !canReplaceReservation(input) || original.some(r=>r.id===target.id) ||
         !before.parents.every(p=>rows.some(r=>p.id===r.id&&p.season===r.season&&available(r)))){
        reason="conflict";
        return entry;
      }
      const reservation={...entry.reservation,id:target.id,previousId:entry.id};
      const detail=proof?.detail;
      if(!confirmsReservationRelease({...input,detail})){
        reason=proof?.reason || (!detail?.seasonLookupOk?"replacement":
          detail.id!==target.id || !sameSeasonTables(rows,detail.seasons)?"conflict":"directory");
        return entry;
      }
      if(protectedGroup(ctx) || !eligible(ctx,target) || previousBlocked(ctx,{reservation}) ||
        downloads.migrationBlocked?.(source,target.id) || downloads.hasPendingOrder?.(source,target.id)){
        reason="conflict";
        return entry;
      }
      const adult=entry.adult || isMature(detail) || detail.seasons.some(r=>r.id===target.id && isMature(r));
      return {...entry,id:target.id,reservation,...(adult&&{adult:true})};
    });
    const fresh=[];
    if(table)for(const row of rows){
      if(!available(row) && !pending(row))continue;
      const old=previous.find(r=>r.id===row.id && r.season===row.season && reservedSeason(r));
      const official=isOfficialReservation(row);
      const reservation=official ? {id:row.id,season:row.season,firstId:table.firstId} :
        available(row) && before?.version && before.calendarStatus.lastSuccessAt!==null &&
        old?.reservation.firstId===table.firstId ? old.reservation : null;
      if(row.season<=ctx.last && (!reservation || !eligible(ctx,row)))continue;
      fresh.push({id:row.id,season:row.season,releaseText:releaseText(row),available:available(row),
        ...(reservation&&{reservation}),...(available(row)&&{episodes:row.episodes}),
        ...((isMature(table.current)||state(ctx,row).mature)&&{adult:true})});
    }
    if(cached)return {items:visible(ctx,fresh,false)};
    const merged=mergeCalendar(previous,fresh,ctx.last);
    const empty=Array.isArray(rows) && !rows.length;
    // 任一已知本地季或预约被漏掉，整组保留上次可信记录，不将残表中新出现的可播行放行。
    if(!reason && !Array.isArray(rows))reason="network";
    if(!reason && !empty && !table)reason=rows.some(r=>r?.id===ctx.parentId)?"conflict":"incomplete";
    if(!reason && !empty && rows.some(r=>!available(r) && !pending(r) && r.status!=="暂不可播放"))reason="invalid";
    if(!reason && (empty?ctx.parents.length>1:!includesParents(ctx,table)))reason="incomplete";
    if(!reason && merged.some(r=>r.stale)){
      const missing=previous.find(old=>!fresh.some(r=>r.id===old.id && r.season===old.season));
      reason=!missing?"short":rows.some(r=>r.id===missing.id || r.season===missing.season)?"conflict":"incomplete";
    }
    const status=reason?(["short","invalid","incomplete","replacement","directory","conflict"].includes(reason)?"partial":"failed"):empty?"empty":"ok";
    const entries=reason?original:merged;
    const hints=background && !reason && table && notifyRelease && !protectedGroup(ctx)?
      entries.filter(r=>r.available && !r.notified && !canAdd(ctx,r)):[];
    for(const entry of hints)entry.notified=true;
    const saved=store?.save(ctx,entries,{status,reason:reason||null,background,prior:before,eligible:r=>eligible(ctx,r)});
    const trusted=saved?saved.calendarStatus.trusted:!reason;
    if(trusted)for(const entry of hints)notify(ctx,entry,saved);
    return {items:visible(ctx,entries,trusted),table,entries,trusted,calendarStatus:saved?.calendarStatus,
      generation:saved?.generation,validUntil:saved?.validUntil};
  }

  function anchor(current){
    const ctx=local(current.parentId,current.adult,current.known);
    if(ctx?.groupId===current.groupId && ctx.season===current.season && ctx.seriesDir===current.seriesDir)return {...ctx,uid:current.uid};
  }
  // 只有新增上线候选再读详情。日历和普通书架始终只读缓存，订阅派发仍由 notifyRelease 独立授权。
  function confirm(ctx,rows,row,detail,proof,background){
    if(stopped||!confirmsRelease(detail,rows,row))return;
    const current=anchor(ctx);
    if(!current||protectedGroup(current)||!verify(current,detail.seasons))return;
    const st=eligible(current,row);
    if(!st)return;
    const mature=st.mature||isMature(detail)||isMature(detail.seasons.find(s=>s.id===row.id));
    store.confirm(current,row,proof,mature,background);
  }
  const inflight=new Map();
  async function update(original,background){
    // 展示请求不复用弱证据触发下载。并发查询只有最近发起的一次能保存排期。
    const id=original.groupId;
    const ticket=Symbol();
    inflight.set(id,ticket);
    try{
      const result=await readObservation(original,background);
      if(stopped)return {ok:true,items:[]};
      const ctx=anchor(original);
      if(!ctx)return {ok:true,items:[]};
      if(inflight.get(id)!==ticket)return savedSchedule(ctx);
      const observed=observe(ctx,result,background);
      const {items,calendarStatus}=observed;
      if(background&&observed.trusted&&catalog.detail)for(const item of observed.entries){
        if(!item.verifying||!eligible(ctx,item))continue;
        if(stopped||inflight.get(id)!==ticket||now()>=observed.validUntil)break;
        const row=result.rows.find(r=>r.id===item.id);
        const detail=result.details?.get(row.id)?.detail ??
          await catalog.detail(source,row.id,{metadataOnly:true,freshSeason:true}).catch(()=>null);
        if(inflight.get(id)===ticket)confirm(ctx,result.rows,row,detail,observed,true);
      }
      return {ok:true,items,calendarStatus,...(calendarStatus && !calendarStatus.trusted && {message:"暂未取得可信的分季信息"})};
    }finally{
      if(inflight.get(id)===ticket)inflight.delete(id);
    }
  }

  async function upcoming({source:s,seriesId,adult=false,uid},known=knownMature) {
    if (!canManage) throw fail("PROTECTED","离线管理需站点口令");
    if (s!==source || !validId(seriesId)) throw fail("BAD_INPUT","请指定本地红果剧目");
    await downloads.ready;
    const ctx=local(seriesId,adult===true,known);
    if(!ctx)return {ok:true,items:[]};
    return update({...ctx,uid},false);
  }

  async function run(){
    await downloads.ready;
    if(stopped)return;
    for(const original of groups(true,knownMature)){
      if(stopped)break;
      try{
        if(inflight.has(original.groupId) || store.get(original)?.next>now())continue;
        const ctx=anchor(original);
        if(!ctx || protectedGroup(ctx))continue;
        await update(ctx,true);
      }catch{
        console.warn(JSON.stringify({event:"local_season_scan_failed"}));
      }
    }
  }

  function scan(){
    if(!canManage || !store || stopped || !(catalog?.loadSeasonCalendar || catalog?.loadSeasons))return Promise.resolve();
    if(!running)running=run().finally(()=>{running=null;});
    return running;
  }

  function start(){
    if(!canManage || !store || timer || stopped)return;
    const tick=()=>scan().catch(()=>console.warn(JSON.stringify({event:"local_season_calendar_unavailable"})));
    // 启动时让现有下载和订阅先恢复；其后仅遍历已到期的本地剧目，每次最多一个外部请求。
    initial=setTimeout(tick,12000).unref();
    timer=setInterval(tick,5*60_000).unref();
  }
  function stop(){
    stopped=true;
    clearTimeout(initial);clearInterval(timer);
  }

  async function check(body,known=knownMature) {
    if (!canManage) throw fail("PROTECTED","离线管理需站点口令");
    const {seriesId,season,adult=false}=body;
    if (body.source!==source || !validId(seriesId) || !validSeason(season) || typeof adult!=="boolean" ||
        Object.keys(body).some(k=>!["source","seriesId","season","adult"].includes(k)))
      throw fail("BAD_INPUT","请从本地观看选择要检查的季");
    await downloads.ready;
    const ctx=local(seriesId,adult,known);
    if (!ctx) return blocked("请从本地观看选择剧目");
    // 并发点按共用一次新季表读取。更晚的独立查询已接管时，慢响应不得覆盖其失败或短表。
    let ticket=inflight.get(ctx.groupId);
    if(ticket?.parentId!==seriesId){
      ticket={parentId:seriesId,request:readObservation(ctx,true),readers:0};
      inflight.set(ctx.groupId,ticket);
    }
    ticket.readers++;
    const result=await ticket.request;
    if(inflight.get(ctx.groupId)!==ticket)return blocked("排期已重新核对，请稍后重试");
    if(!--ticket.readers)inflight.delete(ctx.groupId);
    const {rows}=result;
    const current=anchor(ctx);
    if(!current || stopped)return blocked("本地剧目已变化，请重新打开");
    if(result.cached)return blocked("未取得最新分季表，请稍后重试");
    const {table:parent,entries,trusted,generation,validUntil,calendarStatus}=observe(current,result);
    const unconfirmed=message=>({...blocked(message),...(calendarStatus&&{calendarStatus})});
    const row=parent && rows.find(r=>r.season===season);
    const reason=checkMessages[calendarStatus?.reason];
    if (!row) return unconfirmed(reason||checkMessages.incomplete);
    const stored=entries.find(r=>r.season===season);
    if(stored && (stored.id!==row.id || (!adult && stored.adult)))return unconfirmed(reason||checkMessages.conflict);
    const stop=canAdd(current,row,stored);
    if (stop) return stop;
    if (!available(row)) {
      if (!pending(row)) return blocked("本季暂不可下载");
      return {ok:true,state:"waiting",message:"本季尚未上线",releaseText:stored?.releaseText||releaseText(row),
        ...(calendarStatus&&{calendarStatus}),...((!trusted||stored?.stale)&&{stale:true})};
    }
    // 官方剧号移至其他季、同季换剧号以及尚未恢复的旧记录都不能作为本次下载凭据。
    const approved=list=>list?.some(r=>r.id===row.id && r.season===season && r.available &&
      !r.stale && (adult || !r.adult));
    if(!trusted || !approved(entries))return unconfirmed(reason||"分季信息已变化，请重新核实");
    const detail=result.details?.get(row.id)?.detail ??
      await catalog.detail(source,row.id,{metadataOnly:true,freshSeason:true}).catch(()=>null);
    if (!detail?.builtin || detail.source!==source || detail.id!==row.id || (!adult && isMature(detail)))
      return blocked("未能核实本季详情，请稍后重试");
    const table=verify(current,detail.seasons) && seasonTable(detail);
    if (!table || !includesParents(current,table) || seasonMismatch(detail,table,{parentId:seriesId,firstId:parent.firstId,season}) ||
        !available(table.current) || table.current.id!==row.id || table.current.episodes!==row.episodes || (!adult && isMature(table.current)))
      return blocked("两份官方季表尚未一致，未加入下载");
    const eps=detail.episodes;
    if (!Array.isArray(eps) || !eps.length || detail.provisional || detail.directoryPending ||
        detail.countDisputed || detail.numberConflict || eps.length>row.episodes ||
        eps.some((ep,i)=>!validId(ep?.id) || !episodeNumber(ep) || (i && episodeNumber(ep)<=episodeNumber(eps[i-1]))) ||
        new Set(eps.map(e=>e.id)).size!==eps.length)
      return blocked("尚未核实可下载的分集，请稍后重试");
    if(stored?.verifying)confirm(current,rows,row,detail,{generation,validUntil},false);
    try {
      // 季表与详情的分级标记都随新任务保存，避免显示模式关闭后再次露出。
      const mature=stored?.adult || state(ctx,row).mature || isMature(table.current) || isMature(parent.current);
      return await downloads.enqueueNewSeason(mature ? {...detail,adult:true} : detail,()=>{
        const current=local(seriesId,adult,known);
        if (!current || current.groupId!==ctx.groupId || current.seriesDir!==ctx.seriesDir ||
            current.season!==ctx.season || !verify(current,rows) || !includesParents(current,parent) ||
            !includesParents(current,table)) return blocked("本地归档已变化，请重新检查");
        const stop=canAdd(current,row,stored);
        if(stop)return stop;
        const data=store?.get(current);
        if(stopped || (store && (!data?.calendarStatus.trusted || data.generation!==generation ||
            now()>=validUntil || !approved(data.entries))))
          return blocked("分季信息已变化，请重新核实");
      },{groupId:ctx.groupId,season});
    } catch (error) {
      return blocked(error.code==="BUSY"?"本季正在处理，请稍后重试":"请检查分集、归档和下载任务，未重复加入");
    }
  }
  return {busy:()=>!!running,upcoming,check,calendar,scan,start,stop};
}
