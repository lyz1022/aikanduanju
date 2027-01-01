// 红果排期与订阅、文件索引分开保存。这里只记录可核对的剧号、季号和官方日期文案。
import { randomUUID } from "node:crypto";
import calendar from "../web/season-calendar.js";
import { releaseEvent, trackReleases, weakerDate } from "./release-changes.mjs";

const HOUR=3600000, DAY=24*HOUR;

// 新版排期单独保存官方预约时的身份。旧版的日期、曾显示过的剧名或缺失季号都不能替代它。
export function reservedSeason(row) {
  const proof=row?.reservation;
  return !!proof && proof.id===row.id && proof.season===row.season &&
    (proof.previousId===undefined || typeof proof.previousId==="string" &&
      /^[1-9]\d{9,29}$/.test(proof.previousId) && proof.previousId!==row.id && proof.previousId!==proof.firstId) &&
    typeof proof.firstId==="string" && /^[1-9]\d{9,29}$/.test(proof.firstId);
}

export function isReleaseDate(text) {
  return !!calendar.parseDate(text);
}

export function isOfficialReservation(row) {
  return row?.playable===false && row.episodes===0 && (row.status==="待上线" || isReleaseDate(row.status));
}

// 以中国自然日计算检查频率。缺少年份时只判断和相邻年份的时间距离，不生成新的发布日期。
export function releaseInterval(text, now) {
  const parts=calendar.parseDate(text);
  if(!parts)return DAY;
  const {year,month,day}=parts;
  const today=Math.floor((now+8*HOUR)/DAY)*DAY;
  const y=new Date(today).getUTCFullYear();
  let interval=DAY;
  for(const v of year?[year]:[y-1,y,y+1]){
    const first=Date.UTC(v,month-1,day||1);
    const last=day?first:Date.UTC(v,month,0);
    if(new Date(first).getUTCMonth()!==month-1)continue;
    if(day && Math.abs(first-today)<=DAY)return HOUR;
    if(first-today<=7*DAY && last>=today)interval=6*HOUR;
  }
  return interval;
}

export function openSeasonCalendar(db,now,onCalendarChange) {
  db.exec(`CREATE TABLE IF NOT EXISTS offline_season_calendar (
    group_id TEXT PRIMARY KEY, parents TEXT NOT NULL, entries TEXT NOT NULL,
    checked INTEGER NOT NULL, next_check INTEGER NOT NULL, verification TEXT
  )`);
  // 旧 checked 只代表尝试。绝不从旧日期、entries 或下次检查时间推断成功。
  if(!db.prepare("PRAGMA table_info(offline_season_calendar)").all().some(c=>c.name==="verification"))
    db.exec("ALTER TABLE offline_season_calendar ADD COLUMN verification TEXT");
  const read=db.prepare('SELECT * FROM offline_season_calendar WHERE group_id=?');
  const updateEntries=db.prepare('UPDATE offline_season_calendar SET entries=?, next_check=? WHERE group_id=?');
  const write=db.prepare(`INSERT INTO offline_season_calendar(group_id,parents,entries,checked,next_check,verification)
    VALUES(?,?,?,?,?,?) ON CONFLICT(group_id) DO UPDATE SET parents=excluded.parents,
    entries=excluded.entries,checked=excluded.checked,next_check=excluded.next_check,verification=excluded.verification`);
  // 同名或重建的组不能认领旧排期，必须有相同剧号和季号的本地依据。
  function get(ctx) {
    const data=read.get(ctx.groupId);
    if(!data)return;
    // 排期是可重建的缓存。单个损坏条目不能阻止其他剧目浏览或播放。
    let parents,entries,proof;
    try{
      parents=JSON.parse(data.parents);
      entries=JSON.parse(data.entries);
      proof=JSON.parse(data.verification);
    }catch{return;}
    const valid=r=>typeof r?.id==="string" && /^[1-9]\d{9,29}$/.test(r.id) &&
      Number.isSafeInteger(r.season)&&r.season>0&&r.season<=999;
    if(!Array.isArray(parents)||!parents.every(valid)||!Array.isArray(entries)||
       !entries.every(r=>valid(r)&&typeof r.available==="boolean"&&
         (r.reservation===undefined||reservedSeason(r))&&
         (!r.change||["reserved","specified","earlier","delayed","changed"].includes(r.change))&&
         (!r.previousText||r.previousText==="上线时间未公布"||r.previousText==="已上线"||isReleaseDate(r.previousText))&&
         (!r.verifying||r.verifying===true&&r.available)&&
         (r.available?r.releaseText==="已上线":r.releaseText==="上线时间未公布"||isReleaseDate(r.releaseText))))return;
    if(!ctx.parents.some(p=>parents.some(q=>p.id===q.id && p.season===q.season)))return;
    const checked=data.checked;
    const known=proof?.lastAttemptAt===checked && ["ok","empty","partial","failed"].includes(proof.status);
    const lastSuccessAt=known && Number.isSafeInteger(proof.lastSuccessAt)?proof.lastSuccessAt:null;
    const validUntil=known?proof.validUntil:null,version=known?proof.version:null;
    let status=known?proof.status:"unknown",reason=known?proof.reason:"unverified";
    const success=status==="ok" || status==="empty";
    const changed=ctx.parents.length!==parents.length || ctx.parents.some(p=>!parents.some(q=>p.id===q.id && p.season===q.season));
    if(changed || (success && (lastSuccessAt!==checked || !version || !proof.generation || !Number.isSafeInteger(validUntil) ||
        entries.some(r=>r.stale) || status==="empty" && entries.length))){
      status="unknown";reason="unverified";
    }else if(success && now()>=validUntil){
      status="expired";reason="expired";
    }
    const next=status==="unknown"?0:data.next_check;
    const trusted=status==="ok" || status==="empty";
    const calendarStatus={lastAttemptAt:checked,lastSuccessAt,nextCheckAt:next,status,reason,trusted};
    return {parents,entries,checked,next,calendarStatus,version,previousVersion:proof?.previousVersion,validUntil,generation:proof?.generation};
  }
  const snapshot=(ctx,rows)=>rows.filter(r=>r.season>ctx.last ||
    reservedSeason(r)&&!ctx.parents.some(p=>p.id===r.id && p.season===r.season)).map(({id,season,releaseText,available,adult})=>
    ({id,season,releaseText,available,...(adult&&{adult:true})}));
  // 只在同步保存点内写本地事件，不在事务中访问平台。首次建基准、失败和短表均不投递。
  function commit(ctx,persist,event){
    if(!event||!onCalendarChange)return persist();
    db.exec("SAVEPOINT calendar_change");
    try{
      persist();
      onCalendarChange({source:"hongguo",groupId:ctx.groupId,parentIds:ctx.parents.map(p=>p.id),...event});
      db.exec("RELEASE calendar_change");
    }catch(error){
      db.exec("ROLLBACK TO calendar_change; RELEASE calendar_change");
      throw error;
    }
  }
  function save(ctx,entries,{status,reason=null,background=false,prior,eligible}) {
    const at=now();
    const success=status==="ok" || status==="empty";
    const changes=success&&prior?.version?trackReleases(prior.entries,eligible?entries.filter(eligible):entries,
      at,prior.calendarStatus.lastSuccessAt):[];
    let interval=success?DAY:HOUR;
    for(const row of entries)if(!row.available)interval=Math.min(interval,releaseInterval(row.releaseText,at));
    // 前台读取不能挤掉已到期的后台检查。首次发现已上线的季，交由后台独立复查。
    // 到期调度和可信期限分开，否则立即复查的结果会被误认为已经过期。
    let due=at+(entries.some(r=>r.verifying)?HOUR:interval);
    if(!background){
      if(prior)due=Math.min(due,prior.next);
      if(success && entries.some(r=>r.available&&!r.notified))due=at;
      if(prior && prior.checked===at && due===prior.next && status===prior.calendarStatus.status &&
        reason===prior.calendarStatus.reason && JSON.stringify(entries)===JSON.stringify(prior.entries))return prior;
    }
    const before=snapshot(ctx,prior?.entries||[]),after=snapshot(ctx,entries);
    const changed=success && !!prior?.version && after.some(r=>!before.some(old=>
      old.id===r.id && old.season===r.season && old.available===r.available && old.releaseText===r.releaseText));
    const version=success && (!prior?.version || changed)?randomUUID():prior?.version||null;
    // 排期内容版本供消息去重。另记录连续可信的区间，避免恢复同一排期后复活断网前的异步请求。
    // 已上线的文案不会随目录集数变化。集数变化只撤销旧详情的派发、复核凭据，不重发上线提醒。
    const rosterChanged=success&&prior&&entries.some(row=>row.available&&prior.entries.some(old=>
      old.id===row.id&&old.available&&old.episodes!==row.episodes));
    const generation=success?(prior?.calendarStatus.trusted && !changed&&!rosterChanged?prior.generation:randomUUID()):null;
    const proof={lastAttemptAt:at,lastSuccessAt:success?at:prior?.calendarStatus.lastSuccessAt??null,generation,
      status,reason,version,previousVersion:changed?prior.version:prior?.previousVersion,validUntil:success?at+interval:null};
    const persist=()=>write.run(ctx.groupId,JSON.stringify(ctx.parents),JSON.stringify(entries),at,due,JSON.stringify(proof));
    commit(ctx,persist,changed&&{version,previousVersion:prior.version,checkedAt:at,nextCheckAt:due,before,after,changes});
    return get(ctx);
  }
  // 季表与真实目录分别核实。投递失败保留待复核标记，重启重试仍用原排期版本。
  function confirm(ctx,target,{generation,validUntil},mature,background){
    const data=get(ctx),at=now();
    if(!data?.calendarStatus.trusted||data.generation!==generation||at>=validUntil)return;
    const row=data.entries.find(r=>r.id===target.id&&r.season===target.season&&r.available&&r.verifying&&r.episodes===target.episodes);
    if(!row)return;
    const before=snapshot(ctx,data.entries);
    if(mature)row.adult=true;
    delete row.verifying;
    const next=background&&!data.entries.some(r=>r.verifying)?data.validUntil:data.next;
    const changes=[releaseEvent(row,"released")];
    delete row.previousText;
    commit(ctx,()=>updateEntries.run(JSON.stringify(data.entries),next,ctx.groupId),{
      version:data.version,previousVersion:data.previousVersion,checkedAt:at,nextCheckAt:next,
      before,after:snapshot(ctx,data.entries),changes});
  }
  return {get,save,confirm};
}

// 短表、冲突表和断网都不能抹去已知排期。旧信息只供展示，不构成派发依据。
export function mergeCalendar(before, fresh, last) {
  const previous=before.filter(row=>row.season>last || reservedSeason(row));
  const conflict=fresh.some(r=>previous.some(old=>(r.id===old.id)!==(r.season===old.season)));
  const approved=conflict?[]:fresh;
  const merged=approved.map(row=>{
    const old=previous.find(r=>r.id===row.id);
    if(!old)return row;
    const inherited=old.adult?{adult:true}:{};
    const previousText=old.verifying?old.previousText:old.releaseText;
    if(!row.available && weakerDate(previousText,row.releaseText))
      return {...row,...inherited,releaseText:previousText,stale:true};
    return {...row,...inherited,...(row.available&&old.notified?{notified:true}:{})};
  });
  for(const old of previous)if(!approved.some(r=>r.id===old.id))merged.push({...old,stale:true});
  return merged.sort((a,b)=>a.season-b.season);
}
