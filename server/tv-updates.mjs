import {fingerprint} from './tv-accounts.mjs';
import {directoryProof,seriesTable} from './tv-series.mjs';
import {fail} from './errors.mjs';

const key=(s,id)=>JSON.stringify([s,id]);
const day=at=>new Date(at+8*3600000).toISOString().slice(0,10);
const validDate=s=>/^\d{4}-\d\d-\d\d$/.test(s)&&Number.isFinite(Date.parse(s))&&day(Date.parse(s))===s;
const invalid=()=>{throw fail('BAD_INPUT','更新列表已变化，请重新加载');};
const denied=()=>{throw fail('PROTECTED','当前成员无法查看更新');};
const usable=r=>r?.at>0&&r.dur>0&&r.pos>0&&r.pos<=r.dur&&r.episodeId;

// 只比较同一来源、同一线路、相同季内起号的两份完整清单。替换、缩表、陈旧重投不计新增。
function changes(old,current,at){
  const {proof,table,source,id}=current;
  const date=day(at),events=old?.events||[];
  function record(kind,target,rows=[],slot=0){
    const eventId=fingerprint(source,target,kind,kind==='season'?'':date,slot);
    let event=events.find(e=>e.eventId===eventId);
    if(!event){
      event={eventId,kind,id:target,date,at,rows:[]};
      events.push(event);
    }
    const existing=new Set(event.rows.map(r=>r[1]));
    const fresh=rows.filter(r=>!existing.has(r[1]));
    if(!fresh.length&&event.version)return;
    event.rows.push(...fresh);
    event.at=at;
    event.version=fingerprint(eventId,event.rows,current.version);
  }
  const prior=old?.proof;
  if(!prior||!proof||prior.route!==proof.route)return [];
  const before=new Map(prior.episodes),after=new Map(proof.episodes);
  if(prior.episodes.some(([n,e])=>after.get(n)!==e)){
    current.reset=true;return [];
  }
  if(old.reset)return [];
  const high=prior.episodes.at(-1)[0],added=[];
  for(const row of proof.episodes){
    if(before.has(row[0]))continue;
    if(row[0]>high)added.push(row);
    else record('gap',id,[row],row[0]);
  }
  if(added.length)record('added',id,added);
  if(!prior.seasonComplete&&proof.seasonComplete)record('complete',id);
  if(table&&old.table?.seriesKey===table.seriesKey)for(const next of table.seasons){
    if(!next.playable||next.id===id||next.season<=table.season)continue;
    if(old.table.seasons.some(p=>p.id===next.id&&p.season===next.season&&p.reserved))record('season',next.id);
  }
  return events.filter(e=>e.kind!=='complete'||proof.seasonComplete);
}

// 成员的授权版本只影响自己的证据。接收现有受核验目录的提交，不注册轮询或下载任务。
export function createTVUpdates({db,family,now,publicId,text,allowed,visible,localScope,card,accounts,enabled}){
  const supports=a=>!!(enabled&&a?.account&&!family?.limited(a.owner));
  if(!enabled)return {supports,begin:()=>{},tables:()=>[],favorites:()=>{},page:denied};
  db.exec(`CREATE TABLE IF NOT EXISTS tv_update_catalog(
    account INTEGER NOT NULL REFERENCES tv_accounts(id) ON DELETE CASCADE,
    source TEXT NOT NULL,series TEXT NOT NULL,scope TEXT NOT NULL,
    version TEXT NOT NULL,stamp INTEGER NOT NULL,proof TEXT NOT NULL,relations TEXT NOT NULL,events TEXT NOT NULL,
    PRIMARY KEY(account,source,series)) WITHOUT ROWID;`);
  const read=db.prepare('SELECT * FROM tv_update_catalog WHERE account=? AND source=? AND series=?');
  const saved=db.prepare('INSERT OR REPLACE INTO tv_update_catalog VALUES(?,?,?,?,?,?,?,?,?)');
  const relationRows=db.prepare("SELECT series,relations FROM tv_update_catalog WHERE account=? AND source=? AND scope=? AND relations<>'null' ORDER BY stamp");
  const eventRows=db.prepare("SELECT * FROM tv_update_catalog WHERE account=? AND scope=? AND events<>'[]'");
  const revision=a=>fingerprint(a.account,a.owner,a.revision,a.sync,a.platforms,family?.publicState?.(a.owner)?.revision);
  const latest=new Map();
  const permit=(actor,s,id,row)=>visible(actor,s,id,row,false)&&!row?.hidden;
  function begin(source,id,actor){
    if(!enabled)return;
    if(!/^[\w.-]{1,64}$/.test(source)||!/^[\w.:-]{1,128}$/.test(id))return;
    const members=actor?[actor]:accounts.observers(source);
    const targets=[];
    for(const a of members){
      if(!supports(a)||!allowed(a,source)||!a.account)continue;
      const k=key(a.account,key(source,id)),scope=revision(a),ticket={};
      latest.set(k,ticket);
      targets.push({a,k,scope,ticket});
    }
    if(!targets.length)return;
    return d=>{
      for(const {a,k,scope,ticket} of targets){
        if(latest.get(k)!==ticket)continue;
        latest.delete(k);
        if(!d||String(d.id)!==id||d.source!==source||revision(a)!==scope||!allowed(a,source)||
          !accounts.stillAuthorized(a,source))continue;
        const permitted=(s,id,row)=>permit(a,s,id,row);
        const valid=permitted(source,id,d)&&!!text(d.title);
        const table=valid&&seriesTable(d,permitted,text)||null;
        const proof=valid&&directoryProof(d,table,publicId,text)||null;
        const version=fingerprint(proof,table);
        const last=read.get(a.account,source,id);
        const at=now();
        if(last?.scope===scope&&last.version===version)continue;
        if(last&&last.stamp>at)continue;
        const old=last?.scope===scope?{proof:JSON.parse(last.proof),table:JSON.parse(last.relations),events:JSON.parse(last.events)}:null;
        const state={source,id,proof,table,version};
        if(old)old.reset=old.proof?.reset;
        const events=changes(old,state,at);
        if(state.reset)proof.reset=true;
        saved.run(a.account,source,id,scope,version,at,JSON.stringify(proof),JSON.stringify(table),JSON.stringify(events));
      }
    };
  }
  function tables(a,s,permitted){
    if(!supports(a))return [];
    return relationRows.all(a.account,s,revision(a)).filter(r=>permitted(s,r.series)).map(r=>{
      const table=JSON.parse(r.relations);
      return {...table,seasons:table.seasons.filter(x=>permitted(s,x.id,x))};
    });
  }

  // 只读成员本人的观看证据。最后一次续看位置不能代表已看完之前所有分集。
  function context(a,view){
    const scope=revision(a),local=localScope(a),favorites=new Set(),marks=new Map();
    for(const v of view.rows)if(view.permitted(v.source,v.id,v))favorites.add(key(v.source,v.id));
    function add(s,id,ep,mark,seen){
      if(!view.permitted(s,id,mark))return;
      const k=key(s,id);
      if(!marks.has(k))marks.set(k,{seen:new Set()});
      const row=marks.get(k);
      if(mark&&(!row.latest||mark.at>row.latest.at))row.latest=mark;
      if(seen&&ep)row.seen.add(ep);
    }
    const history=a.sync?db.prepare(`SELECT h.source,h.vod_id AS id,h.updated_at AS at,h.pos,h.dur,h.line_name AS lineName,
      d.adult,CASE WHEN h.updated_at=d.stamp THEN d.episode_id END AS episodeId
      FROM history h LEFT JOIN history_display d USING(user_id,source,vod_id) WHERE h.user_id=?`).all(a.owner):
      db.prepare('SELECT content FROM tv_history WHERE account=?').all(a.account).map(r=>JSON.parse(r.content));
    for(const r of history){
      if(r.adult||r.lineName==='本地播放'&&!local(r.source,r.id))continue;
      add(r.source,r.id,r.episodeId,r,usable(r)&&r.pos>=r.dur*.95);
    }
    const completed=a.sync?db.prepare('SELECT * FROM history_completed WHERE user_id=?').all(a.owner):
      db.prepare('SELECT * FROM tv_completed WHERE account=?').all(a.account);
    for(const row of completed)if(!row.local||local(row.source,row.series))add(row.source,row.series,row.episode,null,true);
    if(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='offline_seen'").get()){
      for(const row of db.prepare('SELECT * FROM offline_seen WHERE user_id=? AND (seen=1 OR pos>0)').iterate(a.scope)){
        let parts;
        try{parts=JSON.parse(row.k);}catch{continue;}
        if(!Array.isArray(parts)||parts.length!==3||parts.some(x=>typeof x!=='string'))continue;
        const [s,id,ep]=parts;
        if(!local(s,id)||!view.task(s,id))continue;
        const episodeId=publicId(ep);
        add(s,id,episodeId,row.pos>0?{...row,episodeId}:null,row.seen===1);
      }
    }
    const getProof=(s,id)=>{
      const row=read.get(a.account,s,id);
      return row?.scope===scope?JSON.parse(row.proof):null;
    };
    function status(s,id,proof=getProof(s,id)){
      const mark=marks.get(key(s,id));
      if(!mark)return 'unwatched';
      if(proof?.seasonComplete&&proof.episodes.every(([,ep])=>mark.seen.has(ep)))return 'completed';
      const r=mark.latest;
      if(!usable(r)||proof&&!proof.episodes.some(([,ep])=>ep===r.episodeId))return 'unknown';
      if(r.pos<r.dur*.95||proof?.episodes.at(-1)[1]!==r.episodeId&&proof)return 'watching';
      return 'unknown';
    }
    const following=k=>favorites.has(k)||marks.get(k)?.seen.size>0||!!usable(marks.get(k)?.latest);
    const events=new Map();
    for(const row of eventRows.iterate(a.account,scope)){
      const {source:s,series:parentId}=row;
      if(!view.permitted(s,parentId))continue;
      const proof=JSON.parse(row.proof),table=JSON.parse(row.relations);
      if(!proof)continue;
      for(const event of JSON.parse(row.events)){
        const {kind,id,rows,eventId,date,version,at}=event;
        const season=kind==='season',linked=season&&table?.seasons.find(r=>r.id===id&&r.playable);
        if(season&&!linked||!view.permitted(s,id,linked))continue;
        const target=season?getProof(s,id):proof;
        const k=key(s,id),watched=marks.get(k);
        const pending=rows.find(([,ep])=>!watched?.seen.has(ep));
        const unread=season?status(s,id,target)!=='completed':!!pending;
        const personal=unread&&(following(k)||season&&following(key(s,parentId)));
        const watching=personal&&(status(s,id,target)==='watching'||season&&status(s,parentId,proof)==='watching');
        const item={source:s,id,title:linked?.title||target?.title,season:linked?.season||target?.season,
          totalEpisodes:target?.totalEpisodes||linked?.totalEpisodes,eventId,parentId,kind,date,at,version,personal,watching,
          ...(kind==='added'&&{count:rows.length}),...(kind==='gap'&&{number:rows[0][0]}),
          ...(kind==='complete'&&{count:target.totalEpisodes}),...(pending&&{episodeId:pending[1]})};
        const prev=events.get(eventId);
        if(item.title&&(!prev||personal&&!prev.personal||prev.personal===personal&&prev.at>at))events.set(eventId,item);
      }
    }
    return {events:[...events.values()],status,scope};
  }
  function annotate(a,view,items){
    if(!supports(a)||!items.length)return;
    const {events,status}=context(a,view);
    const updates=new Set(events.filter(e=>e.personal).flatMap(e=>[key(e.source,e.id),key(e.source,e.parentId)]));
    for(const item of items){
      item.watchState=status(item.source,item.id);
      item.hasUpdate=updates.has(key(item.source,item.id));
    }
  }
  function page(a,q,view){
    if(!supports(a))denied();
    for(const name of q.keys())if(!['from','to','limit','cursor','adult'].includes(name)||q.getAll(name).length!==1)invalid();
    const from=q.get('from'),to=q.get('to'),limit=q.get('limit')??'50',cursor=q.get('cursor');
    if(from!==null&&!validDate(from)||to!==null&&!validDate(to)||from&&to&&from>to||
      !/^(?:[1-9]\d?|100)$/.test(limit)||q.has('adult')&&q.get('adult')!=='0')invalid();
    const {events,scope}=context(a,view);
    for(const t of view.entries()){
      if(!t.addedAt||!view.permitted(t.source,t.id,t))continue;
      const eventId=fingerprint(t.source,t.id,'library');
      events.push({source:t.source,id:t.id,title:text(t.title),season:t.season,eventId,parentId:t.id,kind:'library',
        at:t.addedAt,date:day(t.addedAt),version:fingerprint(eventId,t.addedAt),personal:false,watching:false});
    }
    const rows=events.filter(r=>(!from||r.date>=from)&&(!to||r.date<=to))
      .sort((l,r)=>r.at-l.at||l.eventId.localeCompare(r.eventId));
    const snapshot=fingerprint(a.login,scope,from,to,limit,rows.map(v=>[v.eventId,v.version]));
    const after=r=>fingerprint(snapshot,r.eventId);
    const start=cursor===null?0:rows.findIndex(r=>after(r)===cursor)+1;
    if(cursor!==null&&!start)invalid();
    const items=rows.slice(start,start+Number(limit)).map(r=>({...r,...card(a,r.source,r,false)}));
    const hasMore=start+items.length<rows.length;
    return {items,hasMore,nextCursor:hasMore?after(items.at(-1)):''};
  }
  // 附表故障不应把已经成功的来源查询变成失败，更不能中断订阅、下载或写入错误的基线。
  // 本进程撤掉能力，保留原始数据库供检查。日志不包含用户、剧目或错误中可能出现的路径。
  function protect(fn,empty){
    return (...args)=>{
      if(!enabled)return empty;
      try{return fn(...args);}
      catch{
        enabled=false;
        latest.clear();
        console.warn(JSON.stringify({event:'tv_update_evidence_unavailable'}));
        return empty;
      }
    };
  }
  const observe=protect((...args)=>{
    const submit=begin(...args);
    if(submit)return protect(submit);
  });
  return {supports,begin:observe,tables:protect(tables,[]),favorites:protect(annotate),page};
}
