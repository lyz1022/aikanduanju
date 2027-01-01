// 只接收已核实的站内事件。来源提交、按事项聚合、每个账号的阅读状态彼此独立。
// 收件人及可见范围在每次读取和打开时重新核实。网页只能提交阅读动作。
import {knownFailure} from './download-failure.mjs';
import {checkId,shiftText,validSeasonReview} from './season-check-results.mjs';
import {createHash,randomUUID} from 'node:crypto';
import {fail} from './errors.mjs';
import {sourceFailureText,posterFailureText} from './source-health.mjs';
import {isProbeReason,probeText} from './sources/probe-reasons.mjs';

const access=new Map([
  ['reservation','watch'],['date','watch'],['released','watch'],['download','watch'],['filled','watch'],
  ['premiere','subscribe'],['seasonCheck','subscribe'],['attention','tasks'],['source','admin'],['hub','admin'],['storage','admin'],['files','files']
]);
const invalid=()=>{throw fail('BAD_INPUT','消息参数无效');};
const number=n=>Number.isSafeInteger(n)&&n>0;
const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
export const evidenceKey=value=>hash(value);
const clean=v=>typeof v==='string'&&v.length<=256&&!/[\0-\x1f]|:\/\/|\/(Users|app|data|tmp|home)\/|(?:token|password|key)\s*=|Bearer\s/i.test(v)?v.trim():'';
const hm=v=>typeof v==='string'&&/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(v);
const dayMs=86_400_000;
const defaultCleanup=()=>({enabled:false,days:30});
const defaultPrefs=()=>({muted:[],quiet:{enabled:false,start:'22:00',end:'08:00'},autoCleanup:defaultCleanup()});
function options(p){
  const q=p?.quiet,cleanup=p?.autoCleanup===undefined?defaultCleanup():p.autoCleanup;
  if(!Array.isArray(p?.muted)||p.muted.some(k=>!access.has(k))||
    typeof q?.enabled!=='boolean'||!hm(q.start)||!hm(q.end)||q.enabled&&q.start===q.end||
    typeof cleanup?.enabled!=='boolean'||!number(cleanup.days)||cleanup.days>3650)invalid();
  return {muted:[...new Set(p.muted)],quiet:{enabled:q.enabled,start:q.start,end:q.end},
    autoCleanup:{enabled:cleanup.enabled,days:cleanup.days}};
}
function fields(e){
  const row={};
  if(e.kind==='source'&&e.poster===true&&!e.primaryReturn)row.poster=true;
  if(e.kind==='hub'&&['failed','insufficient'].includes(e.reason)&&isProbeReason(e.probeReason))
    row.probeReason=e.probeReason;
  const cause=row.poster?posterFailureText:sourceFailureText;
  for(const k of ['source','seriesId','groupId','title','previousText','releaseText','taskId','reason','change','name']){
    if(k==='reason'&&e.kind==='source'&&(e.recovered||e.primaryReturn||!cause(e.reason)))continue;
    if(clean(e[k]))row[k]=clean(e[k]);
  }
  for(const k of ['count','season','nextCheckAt','at'])if(number(e[k]))row[k]=e[k];
  if(e.kind==='attention'&&e.reason==='episodes'&&knownFailure(e.failureKind))row.failureKind=e.failureKind;
  if(e.kind==='premiere'&&/^[0-9a-f]{64}$/.test(e.premiereRef))row.premiereRef=e.premiereRef;
  if(e.kind==='storage'){
    for(const k of ['freeBytes','requiredBytes','index'])if(Number.isSafeInteger(e[k])&&e[k]>=0)row[k]=e[k];
    if(e.epId)row.episodeKey=hash(e.epId);
    if(e.writeFailure===true)row.writeFailure=true;
  }
  if(Array.isArray(e.parentIds))row.parentIds=e.parentIds.filter(id=>clean(id)===id);
  if(Array.isArray(e.numbers))row.numbers=[...new Set(e.numbers.filter(number))].sort((a,b)=>a-b);
  if(e.kind==='filled'&&row.numbers?.length&&e.episodeIds?.length===e.numbers.length&&row.numbers.length===e.numbers.length){
    const ids=new Map(e.numbers.map((n,i)=>[n,e.episodeIds[i]]));
    if(e.episodeIds.every(v=>typeof v==='string'&&v))row.epKeys=row.numbers.map(n=>hash(ids.get(n)));
  }
  if(e.kind==='source'&&e.owner&&Array.isArray(e.subscriptions))row.subscriptionKeys=e.subscriptions.map(hash);
  if(e.recovered===true)row.recovered=true;
  else if(e.kind==='source'&&e.primaryReturn===true)row.primaryReturn=true;
  if(e.metadataPending)row.metadataPending=true;
  return row;
}
const dates={specified:'已补充日期',earlier:'提前上线',delayed:'延期上线',changed:'日期调整',withdrawn:'预约已撤回'};
function capacityText(bytes){
  const unit=bytes>=1024**3?'GiB':'MiB';
  const value=bytes/(unit==='GiB'?1024**3:1024**2);
  return (bytes>0&&value<0.01?'不足 0.01':Number(value.toFixed(2)))+' '+unit;
}
const backupCauses=new Map([
  ['disk',['备份盘可用空间不足','请检查备份目录所在磁盘']],
  ['limit',['超过备份容量上限','请检查备份设置']],
  ['quota',['备份目录的存储配额已用尽','请检查系统配额']]
]);
function storageText(e,view,resolved){
  if(e.reason==='backup'){
    if(e.recovered)return '备份已恢复';
    const cause=backupCauses.get(e.change);
    if(resolved)return '此前'+(cause?.[0]||'备份异常')+'，现已恢复';
    return cause?cause.join('，'):'备份需要检查';
  }
  const area=e.change==='stage'?'转码临时空间':e.change==='media'?'媒体库可用空间':'下载可用空间';
  if(e.recovered)return area+'已恢复';
  const parts=[resolved?'此前'+area+'不足，现已恢复':area+'不足'];
  if(number(view.season))parts.push('第 '+view.season+' 季'+(number(view.episode)?'第 '+view.episode+' 集':''));
  if(e.writeFailure)return parts.concat(resolved?'当时写入失败':'写入失败，请检查存储配额和磁盘余量').join(' · ');
  if(e.freeBytes!==undefined)parts.push('当时可用 '+capacityText(e.freeBytes));
  if(e.requiredBytes)parts.push('含预留需 '+capacityText(e.requiredBytes));
  return parts.join(' · ');
}
// 等级只从授权后的回执和本次复核结果推导。已读不代表故障解除，下载完成时正在补资料也不算失败。
function priority(e,view,resolved){
  if(e.kind==='hub')return {level:['failed','reverted'].includes(e.reason)?'warning':'info',category:'数据源更新'};
  if(e.primaryReturn)return {level:'info',category:'已切回主站'};
  if(e.kind==='source'&&e.poster){
    if(e.recovered||resolved)return {level:'info',category:e.recovered?'海报已恢复':'已解除'};
    return {level:'error',category:'海报异常'};
  }
  if(e.kind==='premiere'&&['review','canceled'].includes(e.reason))
    return {level:'warning',category:e.reason==='review'?'预约待核实':'已取消上线'};
  if(e.kind==='storage'||e.kind==='source'){
    const category=e.kind==='source'?'来源异常':e.reason==='backup'?'备份异常':e.change==='stage'?'转码空间':'下载空间';
    if(resolved||e.recovered)return {level:'info',category:resolved?'已解除':'已恢复'};
    return {level:'error',category};
  }
  if(e.kind==='attention')return {level:'warning',category:e.reason==='metadata'?'资料待补':e.reason==='episodes'?'下载失败':'待处理'};
  if(e.kind==='files'&&view.valid)return {level:'warning',category:e.reason==='poster'?'资料确认':'改名确认'};
  return {level:'info'};
}
function describe(e,view,resolved){
  const season=e.season?'第 '+e.season+' 季 · ':'';
  const retry=view.interval?'仍会按订阅间隔复查':'请查看处理说明';
  switch(e.kind){
    case 'premiere':
      switch(e.reason){
        case 'candidate':return '发现可能匹配的红果新剧，请到心愿单确认';
        case 'reserved':return '已预约新剧首播 · '+(e.releaseText||'日期尚未公布');
        case 'released':return '新剧已上线 · 可查看分集';
        case 'queued':return '新剧已加入下载队列';
        case 'review':return '剧目信息待核实，请查看预约';
        case 'canceled':return '平台已取消上线，请查看预约';
        case 'date':return e.previousText?(dates[e.change]||dates.changed)+' · '+e.previousText+' → '+(e.releaseText||'待确认'):
          '已补充首播日期 · '+(e.releaseText||'待确认');
      }
      return '新剧预约';
    case 'reservation':return season+'新增预约 · '+(e.releaseText||'日期尚未公布');
    case 'date':return season+(dates[e.change]||dates.changed)+' · '+(e.previousText||'未定')+' → '+(e.releaseText||'待确认');
    case 'released':return season+'已上线 · '+(view.auto?'按订阅规则追季':'可查看分集');
    case 'download':return season+(e.count?e.count+' 集':'全季')+'已下载'+(e.metadataPending?'，资料待补':'');
    case 'filled':return season+'已补回'+(e.numbers?.length?'第 '+e.numbers.join('、')+' 集':'缺集');
    case 'attention':{
      const cause=e.reason==='episodes'&&knownFailure(e.failureKind);
      const label=e.reason==='metadata'?'资料待补':e.count?e.count+' 集下载未完成':'分集下载未完成';
      return season+label+(cause?' · '+cause.label:'')+' · '+retry;
    }
    case 'hub':{
      const labels={available:'有新的来源版本',updated:'来源已更新',installed:'来源已安装',failed:'来源更新失败，保留原版本',rollback:'已手动回退',reverted:'检测到异常，已回退并固定版本'};
      const version=e.change?' · '+e.change:'';
      const cause=isProbeReason(e.probeReason)?' · '+probeText(e.probeReason):'';
      if(e.reason==='insufficient')return '可验证样本不足，保留当前版本'+
        (e.probeReason==='samples'?'':cause)+'。请稍后重试'+version;
      const label=Object.hasOwn(labels,e.reason)?labels[e.reason]:'来源版本变更';
      return label+(e.reason==='failed'?cause:'')+version;
    }
    case 'source':{
      if(e.primaryReturn)return '主站验证通过，已从备用线路切回主站';
      if(e.poster){
        if(e.recovered)return '海报抽检通过，图片已能正常加载';
        if(resolved)return '此前海报加载异常，现已恢复';
        return '3 部不同短剧的海报均未加载成功 · '+(posterFailureText(e.reason)||'海报获取失败');
      }
      if(e.recovered)return '来源已恢复';
      const cause=sourceFailureText(e.reason);
      if(resolved)return '此前'+(cause||'来源暂不可用')+'，现已恢复';
      return '来源暂不可用 · '+(cause||'已限制连续请求');
    }
    case 'storage':return storageText(e,view,resolved);
    case 'files':return season+(!view.valid?'原确认事项已失效':e.reason==='poster'?'有更新的资料待确认':'分集顺序有变化，请核对文件名');
  }
}

export const seasonCheckLifetime=24*60*60*1000;
const checkToken=(uid,id)=>hash(['seasonCheck',uid,id]);
const checkStream=(uid,adult)=>hash(['seasonCheck',uid,adult]);
const seriesId=id=>typeof id==='string'&&/^[1-9]\d{9,29}$/.test(id);
// 仅保留后续逐项核验需要的结果。消息列表不返回任务号、剧名、选择凭据或下载参数。
function checkSnapshot({id,owner,adult,total,checked,failed,doneAt,items,reviews=[]}){
  if(!checkId(id)||!(owner===0||number(owner))||typeof adult!=='boolean'||!number(doneAt)||
      !Number.isSafeInteger(total)||total<0||total!==checked||!Number.isSafeInteger(failed)||failed<0||
      failed>total||!Array.isArray(items)||!Array.isArray(reviews)||reviews.length>failed)invalid();
  const keys=new Set(),targets=new Set();
  const rows=items.map(r=>{
    if(r?.source!=='hongguo'||!seriesId(r.id)||!seriesId(r.targetId)||r.id===r.targetId||
        !checkId(r.key)||!number(r.season)||!number(r.episodes)||r.adult&&!adult||
        keys.has(r.key)||targets.has(r.targetId)||r.downloadable===false||r.local||r.queued)invalid();
    keys.add(r.key);targets.add(r.targetId);
    return {key:r.key,source:r.source,id:r.id,targetId:r.targetId,season:r.season,episodes:r.episodes,
      adult:!!r.adult,title:clean(r.title)||'新季',date:clean(r.date),downloadable:true};
  });
  const pending=reviews.map(r=>{
    if(!validSeasonReview(r)||!checkId(r.key)||r.adult&&!adult||keys.has(r.key)||targets.has(r.targetId))invalid();
    keys.add(r.key);targets.add(r.targetId);
    const {key,source,id,targetId,firstId,from,to,episodes,revision}=r;
    return {key,source,id,targetId,firstId,from,to,episodes,revision,adult:!!r.adult,title:clean(r.title)||'待复核剧目'};
  });
  return {id,owner,adult,total,checked,failed,doneAt,items:rows,...(pending.length&&{reviews:pending})};
}
function checkMessage(row,result,time,open,remaining){
  const original={items:result.items.length,reviews:result.reviews?.length||0};
  const failed=result.failed-original.reviews;
  const expiresAt=row.at+seasonCheckLifetime;
  const active=original.items+original.reviews>0&&time>=row.at&&time<expiresAt;
  const {items:n,reviews,processing=0}=active?remaining():original;
  const item={id:row.id,kind:row.kind,title:'追剧检查完成',at:row.at,read:!!row.opened};
  if(active&&!n&&!reviews)return {...item,level:'info',processed:true,subtitle:'已全部处理'};
  const updates=n?(active?'有 ':'检查时发现 ')+n+' 季更新':!reviews&&!failed&&'暂无更新';
  const waiting=reviews-processing;
  const shifts=waiting&&(active?waiting+' 部季号变动待复核':'检查时发现 '+waiting+' 部季号变动');
  const subtitle=[updates,shifts,processing&&processing+' 部正在调整季号',
    failed&&failed+' 部暂未核实，请稍后重试'].filter(Boolean).join(' · ');
  return {...item,subtitle,level:failed||reviews?'warning':'info',...((n||reviews)&&{expiresAt}),
    ...(active&&{actionLabel:'处理更新'}),...(open&&active&&{target:{kind:row.kind,job:result.id,expiresAt}})};
}

export function createInbox({db,now=Date.now,can=()=>false,resolve=()=>({allowed:false}),seasonAccess=()=>false,seasonRemaining}){
  db.exec(`
    CREATE TABLE IF NOT EXISTS inbox_event (
      id INTEGER PRIMARY KEY AUTOINCREMENT, token TEXT NOT NULL UNIQUE, topic TEXT NOT NULL,
      stream TEXT NOT NULL, seq INTEGER NOT NULL, kind TEXT NOT NULL, owner INTEGER REFERENCES users(id) ON DELETE CASCADE,
      adult INTEGER NOT NULL, at INTEGER NOT NULL, payload TEXT NOT NULL, published INTEGER NOT NULL DEFAULT 0);
    CREATE INDEX IF NOT EXISTS inbox_order ON inbox_event(stream,seq);
    CREATE INDEX IF NOT EXISTS inbox_pending ON inbox_event(published,id);
    CREATE TABLE IF NOT EXISTS inbox_head (
      topic TEXT PRIMARY KEY, event_id INTEGER NOT NULL UNIQUE REFERENCES inbox_event(id) ON DELETE CASCADE);
    CREATE TABLE IF NOT EXISTS inbox_read (
      uid INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      event_id INTEGER NOT NULL REFERENCES inbox_event(id) ON DELETE CASCADE,
      opened INTEGER NOT NULL, removed INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(uid,event_id));
    CREATE TABLE IF NOT EXISTS inbox_prefs (
      uid INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS inbox_position (k TEXT PRIMARY KEY, value TEXT NOT NULL);`);
  const put=db.prepare(`INSERT INTO inbox_event(token,topic,stream,seq,kind,owner,adult,at,payload)
    SELECT ?,?,?,?,?,?,?,?,? WHERE NOT EXISTS(SELECT 1 FROM inbox_event WHERE stream=? AND seq>?)
      AND NOT EXISTS(SELECT 1 FROM inbox_event WHERE token=?)`);
  const pending=db.prepare('SELECT id,topic,kind,stream FROM inbox_event WHERE published=0 ORDER BY id');
  const advance=db.prepare(`INSERT INTO inbox_head VALUES(?,?) ON CONFLICT(topic) DO UPDATE
    SET event_id=excluded.event_id WHERE excluded.event_id>event_id`);
  const sent=db.prepare('UPDATE inbox_event SET published=1 WHERE id=?');
  const resolveOld=db.prepare("DELETE FROM inbox_head WHERE event_id IN (SELECT id FROM inbox_event WHERE stream=? AND kind='attention' AND id<?)");
  const visibleSql=`SELECT e.*,r.opened,r.removed FROM inbox_head h JOIN inbox_event e ON e.id=h.event_id
    LEFT JOIN inbox_read r ON r.event_id=e.id AND r.uid=?
    WHERE (e.owner IS NULL OR e.owner=?) AND (coalesce(r.removed,0)=0 OR e.kind IN ('storage','source'))`;
  const visible=db.prepare(visibleSql+' AND e.id<=? ORDER BY e.id DESC');
  const one=db.prepare(visibleSql+' AND e.id=?');
  const checkSql=`SELECT e.payload,e.at,r.removed FROM inbox_event e
    LEFT JOIN inbox_read r ON r.uid=e.owner AND r.event_id=e.id
    WHERE e.owner=? AND e.kind='seasonCheck' AND e.adult=?`;
  const byCheck=db.prepare(checkSql+' AND e.token=?');
  const latestChecks=db.prepare(checkSql+' AND e.stream=? AND e.seq>? ORDER BY e.seq DESC,e.id DESC');
  const read=db.prepare(`INSERT INTO inbox_read VALUES(?,?,?,?) ON CONFLICT(uid,event_id)
    DO UPDATE SET opened=excluded.opened,removed=excluded.removed`);
  const getPrefs=db.prepare('SELECT value FROM inbox_prefs WHERE uid=?');
  const putPrefs=db.prepare('INSERT OR REPLACE INTO inbox_prefs VALUES(?,?)');
  const due=db.prepare(`SELECT uid,value FROM inbox_prefs WHERE CASE WHEN json_valid(value) THEN
    json_type(value,'$.autoCleanup.enabled')='true' AND
    (json_extract(value,'$.lastCleanupAt') IS NULL OR json_extract(value,'$.lastCleanupAt')<=?) END`);
  const markCleanup=db.prepare("UPDATE inbox_prefs SET value=json_set(value,'$.lastCleanupAt',?) WHERE uid=? AND value=?");
  const expire=db.prepare('UPDATE inbox_read SET removed=1 WHERE uid=? AND event_id=? AND opened>0 AND removed=0');
  const user=db.prepare("SELECT 1 FROM users WHERE id=?");
  const getPosition=db.prepare('SELECT value FROM inbox_position WHERE k=?');
  const putPosition=db.prepare('INSERT OR REPLACE INTO inbox_position VALUES(?,?)');
  const atomic=fn=>{
    db.exec('SAVEPOINT inbox_write');
    try{const value=fn();db.exec('RELEASE inbox_write');return value;}
    catch(err){db.exec('ROLLBACK TO inbox_write; RELEASE inbox_write');throw err;}
  };
  // 每次检查各用一个主题。新一轮不撤销前一轮，重复投递也不能延长处理期限。
  function seasonChecked(uid,snapshot){
    const result=checkSnapshot(snapshot);
    if(!number(uid)||!user.get(uid)||!seasonAccess(uid,result.owner)||result.doneAt>now())invalid();
    const token=checkToken(uid,result.id),stream=checkStream(uid,result.adult);
    return put.run(token,token,stream,result.doneAt,'seasonCheck',uid,Number(result.adult),result.doneAt,
      JSON.stringify(result),stream,result.doneAt,token).changes>0;
  }
  // 完成回执另设主题，不覆盖原检查，也不保留预览令牌、文件清单或下载选择凭据。
  function seasonShiftFinished(uid,{owner,adult,job,row,state,message}){
    if(!number(uid)||!user.get(uid))return false;
    if(!(owner===0||owner===uid)||!checkId(job)||!validSeasonReview(row)||
       typeof adult!=='boolean'||row.adult&&!adult||!['applied','blocked'].includes(state))invalid();
    const at=now(),reference=checkToken(uid,job);
    const {source,id,targetId,from,to}=row;
    const data={owner,reference,source,id,targetId,from,to,state,
      title:shiftText(row.title)||'本地短剧',message:shiftText(message)};
    const topic=hash(['seasonShift',uid,reference,targetId]),token=hash([topic,randomUUID()]);
    return put.run(token,topic,topic,at,'seasonShift',uid,Number(adult),at,
      JSON.stringify(data),topic,at,token).changes>0;
  }
  function shiftMessage(actor,row,data,open){
    if(actor.uid!==row.owner||actor.adult!==!!row.adult||!seasonAccess(actor.uid,data.owner)||
       !can(actor.uid,'admin')||!can(actor.uid,'files'))return;
    const view=resolve(actor,{...data,kind:'seasonShift'});
    if(!view?.allowed||!actor.adult&&view.adult)return;
    const done=data.state==='applied';
    const title=done?'季号调整完成':'季号调整未完成';
    const note=data.message||(!done&&'请重新预览后再试');
    const item={id:row.id,kind:'seasonCheck',category:'季号调整',title,at:row.at,level:done?'info':'warning',
      subtitle:[data.title,'第 '+data.from+' 季 → 第 '+data.to+' 季',note].filter(Boolean).join(' · '),read:!!row.opened};
    if(done)return {...item,processed:true};
    // 失败可回到仍有效的原处理页，不能延长原截止时间或复活已移除的消息。
    const previous=byCheck.get(actor.uid,row.adult,data.reference);
    if(!previous||previous.removed)return item;
    const expiresAt=previous.at+seasonCheckLifetime,time=now();
    if(time<previous.at||time>=expiresAt)return item;
    const result=JSON.parse(previous.payload);
    const reviews=result.reviews?.filter(r=>r.targetId===data.targetId&&r.from===data.from&&r.to===data.to);
    if(result.owner!==data.owner||!reviews?.length||!seasonRemaining(actor,{...result,items:[],reviews}).reviews)return item;
    return {...item,actionLabel:'处理更新',expiresAt,...(open&&{target:{kind:'seasonCheck',job:result.id,expiresAt}})};
  }
  function loadCheck(uid,adult,id){
    if(!number(uid)||typeof adult!=='boolean')return;
    const time=now();
    const rows=id?[byCheck.get(uid,Number(adult),checkToken(uid,id))]:
      latestChecks.iterate(uid,Number(adult),checkStream(uid,adult),time-seasonCheckLifetime);
    let failed;
    for(const row of rows){
      if(!row||row.removed||time<row.at||time-row.at>=seasonCheckLifetime)break;
      const result=JSON.parse(row.payload);
      if(result.adult!==adult||result.doneAt!==row.at||!seasonAccess(uid,result.owner))break;
      if(id)return result.id===id?result:undefined;
      // 全部未核实不能覆盖上次的待处理提示。已移除、已处理或已核实为空的轮次不能跨过。
      const any=result.items.length||result.reviews?.length;
      if(result.total>0&&result.failed===result.total&&!any){
        failed??=result;
        continue;
      }
      if(!failed)return result;
      if(any){
        const remaining=seasonRemaining({uid,adult},result);
        if(remaining.items||remaining.reviews)return result;
      }
      break;
    }
    return failed;
  }
  const seasonResult=(uid,id,adult)=>checkId(id)?loadCheck(uid,adult,id):undefined;
  const seasonPending=(uid,adult)=>loadCheck(uid,adult);
  function record(input){
    const {kind,version,sequence}=input,owner=input.owner||null;
    if(kind==='seasonCheck'||!access.has(kind)||!number(sequence)||typeof version!=='string'||!version||owner!==null&&(!number(owner)||!user.get(owner)))invalid();
    const data=fields(input);
    if(kind==='files')data.versionKey=hash(version);
    if(kind==='premiere'&&(data.source!=='hongguo'||!data.premiereRef))invalid();
    const subject=kind==='premiere'&&data.reason==='candidate'?data.premiereRef:data.seriesId;
    if(!['source','storage','hub'].includes(kind)&&(!data.source||!subject))invalid();
    const object=[owner,data.source,subject,data.season];
    // 海报和取流的恢复记录必须独立，旧版无事件摘要的恢复通知也只匹配原来的来源。
    const channel=data.poster?'poster':['attention','download','filled'].includes(kind)?'task':kind;
    const stream=hash([channel,...object,input.origin]);
    const incident=['storage','source'].includes(kind)?[input.incident,data.primaryReturn?'primary':!!data.recovered]:null;
    // 来源异常与恢复按同一事故关联。故障阶段可能改变，旧版也没有原因字段。
    const topicFor=state=>hash([data.poster?'poster':kind,...object,state,kind==='source'?null:data.reason,kind==='files'||kind==='filled'?version:null]);
    const topic=topicFor(incident);
    // 只存原故障的主题摘要。备份可能在同一轮连续改变失败原因，成功回执对应整轮。
    if(incident&&input.incident&&data.recovered&&data.reason!=='backup')
      data.resolves=topicFor([input.incident,false]);
    const token=hash([topic,kind==='released'||incident?'once':version]);
    const result=put.run(token,topic,stream,sequence,kind,owner,Number(input.adult===true),data.at||now(),
      JSON.stringify(data),stream,sequence,token);
    return result.changes>0;
  }
  function deliver(){
    const rows=pending.all();
    if(rows.length)atomic(()=>{
      for(const row of rows){
        if(row.kind==='download')resolveOld.run(row.stream,row.id);
        advance.run(row.topic,row.id);sent.run(row.id);
      }
    });
  }
  function scope(uid){
    if(uid===0)return 'guest';
    if(!number(uid)||!user.get(uid))throw fail('UNAUTHORIZED','请重新登录');
    return 'u'+uid;
  }
  function authorized(actor,through=Number.MAX_SAFE_INTEGER,id){
    const items=[],closedTopics=new Set(),closedStreams=new Set();
    for(const row of (id?one:visible).all(actor.uid,actor.uid,id||through)){
      if(row.kind==='seasonShift'){
        const notice=shiftMessage(actor,row,JSON.parse(row.payload),!!id);
        if(notice)items.push(notice);
        continue;
      }
      const cap=access.get(row.kind);
      if(!cap||cap!=='watch'&&!(row.kind==='source'&&row.owner===actor.uid)&&!(actor.uid&&can(actor.uid,cap)===true))continue;
      if(row.adult&&!actor.adult)continue;
      const data=JSON.parse(row.payload);
      if(row.kind==='seasonCheck'){
        if(row.owner===actor.uid&&data.adult===actor.adult&&data.doneAt===row.at&&seasonAccess(actor.uid,data.owner))
          items.push(checkMessage(row,data,now(),!!id,()=>seasonRemaining(actor,data)));
        continue;
      }
      const e={...data,kind:row.kind,owner:row.owner,adult:!!row.adult,sequence:row.seq};
      const system=e.kind==='storage'||e.kind==='source'&&!e.primaryReturn;
      if(row.removed&&!(system&&e.recovered))continue;
      const view=resolve(actor,e);
      if(view?.allowed!==true||view.adult&&!actor.adult)continue;
      // 倒序处理。移除恢复通知只影响展示；旧回执按原账号、来源或存储卷和用途匹配。
      let resolved=false;
      if(system){
        const stream=JSON.stringify([row.stream,e.reason,e.reason==='space'&&e.change]);
        if(e.recovered){
          if(e.resolves)closedTopics.add(e.resolves);
          else closedStreams.add(stream);
          if(row.removed)continue;
        }else resolved=closedTopics.has(row.topic)||closedStreams.has(stream);
      }
      const storage=row.kind==='storage'&&(e.reason==='backup'?'备份与恢复':'下载任务');
      const title=clean(view.title)||e.title||e.name||storage||(row.kind==='source'?'来源状态':'本地短剧');
      items.push({id:row.id,kind:row.kind,title,subtitle:describe(e,view,resolved),at:row.at,read:!!row.opened,
        ...priority(e,view,resolved),
        ...(e.season&&{season:e.season}),...(id&&view.valid===true&&{target:view.target})});
    }
    return items;
  }
  function list(actor){
    const identity=scope(actor.uid);deliver();
    const saved=actor.uid&&getPrefs.get(actor.uid);
    return {scope:identity,items:authorized(actor),prefs:saved?options(JSON.parse(saved.value)):defaultPrefs()};
  }
  function savePrefs(actor,input){
    const saved=getPrefs.get(actor.uid),previous=saved&&JSON.parse(saved.value);
    const prefs=options(input),prior=previous?.autoCleanup;
    // 旧页面只会提交分类、免打扰。服务端单独保留执行时间和开启时的分级范围。
    if(input.autoCleanup===undefined&&prior)prefs.autoCleanup=options(previous).autoCleanup;
    if(prefs.autoCleanup.enabled){
      prefs.cleanupAdult=prior?.enabled===true?previous.cleanupAdult===true:actor.adult===true;
      if(prior?.enabled&&prior.days===prefs.autoCleanup.days)prefs.lastCleanupAt=previous.lastCleanupAt;
    }
    putPrefs.run(actor.uid,JSON.stringify(prefs));
  }
  function cleanup(){
    const time=now();
    let failure;
    for(const {uid,value} of due.all(time-dayMs)){
      try{
        const saved=JSON.parse(value),cutoff=time-options(saved).autoCleanup.days*dayMs;
        atomic(()=>{
          // 复用列表的授权与重要性判断。故障恢复、改名确认等状态不能仅根据类型推断。
          const eligible=new Map();
          for(const adult of saved.cleanupAdult===true?[false,true]:[false]){
            for(const item of authorized({uid,adult})){
              if(!item.read||!number(item.at)||item.at>=cutoff)continue;
              // 恢复回执可能只在一个分级下可见。只要另一个视图仍标为重要，就不清理。
              eligible.set(item.id,item.level==='info'&&eligible.get(item.id)!==false);
            }
          }
          for(const [id,ok] of eligible)if(ok&&expire.run(uid,id).changes!==1)throw Error('自动清理消息状态已变化');
          // 处理进度和个人移除标记一起提交，重启后仍按原周期执行。
          if(markCleanup.run(time,uid,value).changes!==1)throw Error('自动清理设置已变化');
        });
      }catch(error){failure??=error;}
    }
    if(failure)throw failure;
  }
  function removeMany(actor,{ids,includeUnread,adult}){
    if(typeof adult!=='boolean'||adult!==actor.adult||typeof includeUnread!=='boolean'||
        !Array.isArray(ids)||!ids.length||ids.length>50_000)invalid();
    const selected=new Set(ids);
    if(selected.size!==ids.length)invalid();
    for(const id of selected)if(!number(id))invalid();
    // 新回执可能已经替换同一主题。把投递和权限复核放进同一事务，清单失效时一并撤回。
    const changed=new Error('消息清单已变化');
    try{
      return atomic(()=>{
        deliver();
        const rows=authorized(actor).filter(m=>selected.has(m.id));
        if(rows.length!==selected.size||!includeUnread&&rows.some(m=>!m.read))throw changed;
        const at=now();
        for(const id of selected)if(read.run(actor.uid,id,at,1).changes!==1)throw changed;
        return {ok:true,removed:selected.size};
      });
    }catch(error){
      if(error===changed)return {ok:true,changed:true};
      throw error;
    }
  }
  function action(actor,request){
    const {uid}=actor;
    if(request?.scope!==scope(uid)||!uid&&request.action!=='open')throw fail('UNAUTHORIZED','消息身份已变化');
    const {action,id,through}=request;
    if(action==='removeMany')return removeMany(actor,request);
    if(action==='prefs'){
      savePrefs(actor,request.prefs);return {ok:true};
    }
    deliver();
    if(action==='all'){
      if(!number(through))invalid();
      const items=authorized(actor,through);
      atomic(()=>{for(const row of items)if(!row.read)read.run(uid,row.id,now(),0);});
      return {ok:true};
    }
    if(!['read','remove','open'].includes(action)||!number(id))invalid();
    const [row]=authorized(actor,id,id);
    if(!row)return {ok:true,changed:true};
    if(uid)read.run(uid,id,now(),Number(action==='remove'));
    if(action==='open'){
      // 持久化已读可能跨过截止时刻，此时只返回已读回执。
      if(!row.target||row.kind==='seasonCheck'&&now()>=row.expiresAt)return {ok:true,changed:true};
      return {ok:true,target:row.target};
    }
    return {ok:true};
  }
  return {record,list,action,deliver,cleanup,atomic,seasonChecked,seasonResult,seasonPending,seasonShiftFinished,position:k=>getPosition.get(k)?.value,
    checkpoint:(k,v)=>putPosition.run(k,String(v))};
}
