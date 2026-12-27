// 只接收已核实的站内事件。来源提交、按事项聚合、每个账号的阅读状态彼此独立。
// 收件人及可见范围在每次读取和打开时重新核实。网页只能提交阅读动作。
import {createHash} from 'node:crypto';
import {fail} from './errors.mjs';

const access=new Map([
  ['reservation','watch'],['date','watch'],['released','watch'],['download','watch'],['filled','watch'],
  ['attention','tasks'],['source','admin'],['storage','admin'],['files','files']
]);
const invalid=()=>{throw fail('BAD_INPUT','消息参数无效');};
const number=n=>Number.isSafeInteger(n)&&n>0;
const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
export const evidenceKey=value=>hash(value);
const clean=v=>typeof v==='string'&&v.length<=256&&!/[\0-\x1f]|:\/\/|\/(Users|app|data|tmp|home)\/|(?:token|password|key)\s*=|Bearer\s/i.test(v)?v.trim():'';
const hm=v=>typeof v==='string'&&/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(v);
const defaultPrefs=()=>({muted:[],quiet:{enabled:false,start:'22:00',end:'08:00'}});
function options(p){
  const q=p?.quiet;
  if(!Array.isArray(p?.muted)||p.muted.some(k=>!access.has(k))||
    typeof q?.enabled!=='boolean'||!hm(q.start)||!hm(q.end)||q.enabled&&q.start===q.end)invalid();
  return {muted:[...new Set(p.muted)],quiet:{enabled:q.enabled,start:q.start,end:q.end}};
}
function fields(e){
  const row={};
  for(const k of ['source','seriesId','groupId','title','previousText','releaseText','taskId','reason','change','name']){
    if(clean(e[k]))row[k]=clean(e[k]);
  }
  for(const k of ['count','season','nextCheckAt','at'])if(number(e[k]))row[k]=e[k];
  if(Array.isArray(e.parentIds))row.parentIds=e.parentIds.filter(id=>clean(id)===id);
  if(Array.isArray(e.numbers))row.numbers=[...new Set(e.numbers.filter(number))].sort((a,b)=>a-b);
  if(e.kind==='filled'&&row.numbers?.length&&e.episodeIds?.length===e.numbers.length&&row.numbers.length===e.numbers.length){
    const ids=new Map(e.numbers.map((n,i)=>[n,e.episodeIds[i]]));
    if(e.episodeIds.every(v=>typeof v==='string'&&v))row.epKeys=row.numbers.map(n=>hash(ids.get(n)));
  }
  if(e.kind==='source'&&e.owner&&Array.isArray(e.subscriptions))row.subscriptionKeys=e.subscriptions.map(hash);
  if(e.recovered===true)row.recovered=true;
  if(e.metadataPending)row.metadataPending=true;
  return row;
}
const dates={specified:'已补充日期',earlier:'提前上线',delayed:'延期上线',changed:'日期调整',withdrawn:'预约已撤回'};
function describe(e,view){
  const season=e.season?'第 '+e.season+' 季 · ':'';
  const retry=view.interval?'仍会按订阅间隔复查':'请查看处理说明';
  switch(e.kind){
    case 'reservation':return season+'新增预约 · '+(e.releaseText||'日期尚未公布');
    case 'date':return season+(dates[e.change]||dates.changed)+' · '+(e.previousText||'未定')+' → '+(e.releaseText||'待确认');
    case 'released':return season+'已上线 · '+(view.auto?'按订阅规则追季':'可查看分集');
    case 'download':return season+(e.count?e.count+' 集':'全季')+'已下载'+(e.metadataPending?'，资料待补':'');
    case 'filled':return season+'已补回'+(e.numbers?.length?'第 '+e.numbers.join('、')+' 集':'缺集');
    case 'attention':return season+(e.reason==='metadata'?'资料待补':'分集下载未完成')+' · '+retry;
    case 'source':return e.recovered?'来源已恢复':'来源暂不可用，已限制连续请求';
    case 'storage':return e.reason==='backup'?(e.recovered?'备份已恢复':'备份需要检查'):
      e.recovered?'可用空间已恢复':'可用空间不足，原文件已保留';
    case 'files':return season+(e.reason==='poster'?'有更新的资料待确认':'分集顺序有变化，请核对文件名');
  }
}

export function createInbox({db,now=Date.now,can=()=>false,resolve=()=>({allowed:false})}){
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
  const visible=db.prepare(`SELECT e.*,r.opened FROM inbox_head h JOIN inbox_event e ON e.id=h.event_id
    LEFT JOIN inbox_read r ON r.event_id=e.id AND r.uid=?
    WHERE (e.owner IS NULL OR e.owner=?) AND coalesce(r.removed,0)=0 AND e.id<=?
    ORDER BY e.id DESC`);
  const read=db.prepare(`INSERT INTO inbox_read VALUES(?,?,?,?) ON CONFLICT(uid,event_id)
    DO UPDATE SET opened=excluded.opened,removed=excluded.removed`);
  const getPrefs=db.prepare('SELECT value FROM inbox_prefs WHERE uid=?');
  const putPrefs=db.prepare('INSERT OR REPLACE INTO inbox_prefs VALUES(?,?)');
  const user=db.prepare("SELECT 1 FROM users WHERE id=?");
  const getPosition=db.prepare('SELECT value FROM inbox_position WHERE k=?');
  const putPosition=db.prepare('INSERT OR REPLACE INTO inbox_position VALUES(?,?)');
  const atomic=fn=>{
    db.exec('SAVEPOINT inbox_write');
    try{const value=fn();db.exec('RELEASE inbox_write');return value;}
    catch(err){db.exec('ROLLBACK TO inbox_write; RELEASE inbox_write');throw err;}
  };
  function record(input){
    const {kind,version,sequence}=input,owner=input.owner||null;
    if(!access.has(kind)||!number(sequence)||typeof version!=='string'||!version||owner!==null&&(!number(owner)||!user.get(owner)))invalid();
    const data=fields(input);
    if(kind==='files')data.versionKey=hash(version);
    if(!['source','storage'].includes(kind)&&(!data.source||!data.seriesId))invalid();
    const object=[owner,data.source,data.seriesId,data.season];
    const channel=['attention','download','filled'].includes(kind)?'task':kind;
    const stream=hash([channel,...object,input.origin]);
    const incident=['storage','source'].includes(kind)?[input.incident,!!data.recovered]:null;
    const topic=hash([kind,...object,incident,data.reason,kind==='files'||kind==='filled'?version:null]);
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
    const items=[];
    for(const row of visible.all(actor.uid,actor.uid,through)){
      if(id&&row.id!==id)continue;
      const cap=access.get(row.kind);
      if(!cap||cap!=='watch'&&!(row.kind==='source'&&row.owner===actor.uid)&&!(actor.uid&&can(actor.uid,cap)===true))continue;
      if(row.adult&&!actor.adult)continue;
      const e={...JSON.parse(row.payload),kind:row.kind,owner:row.owner,adult:!!row.adult,sequence:row.seq};
      const view=resolve(actor,e);
      if(view?.allowed!==true||view.adult&&!actor.adult)continue;
      const title=clean(view.title)||e.title||e.name||({storage:'存储与备份',source:'来源状态'})[row.kind]||'本地短剧';
      items.push({id:row.id,kind:row.kind,title,subtitle:describe(e,view),at:row.at,read:!!row.opened,
        ...(e.season&&{season:e.season}),...(id&&view.valid===true&&{target:view.target})});
    }
    return items;
  }
  function list(actor){
    const identity=scope(actor.uid);deliver();
    const saved=actor.uid&&getPrefs.get(actor.uid);
    return {scope:identity,items:authorized(actor),prefs:saved?options(JSON.parse(saved.value)):defaultPrefs()};
  }
  function action(actor,request){
    const {uid}=actor;
    if(request?.scope!==scope(uid)||!uid&&request.action!=='open')throw fail('UNAUTHORIZED','消息身份已变化');
    const {action,id,through}=request;
    if(action==='prefs'){
      putPrefs.run(uid,JSON.stringify(options(request.prefs)));return {ok:true};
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
    if(action==='open')return row.target?{ok:true,target:row.target}:{ok:true,changed:true};
    return {ok:true};
  }
  return {record,list,action,deliver,atomic,position:k=>getPosition.get(k)?.value,
    checkpoint:(k,v)=>putPosition.run(k,String(v))};
}
