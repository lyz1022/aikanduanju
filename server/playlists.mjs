// 片单成员与收藏、观看进度和下载任务分别存放。共享只授权本次读取，不复制对方数据。
import {randomUUID} from 'node:crypto';
import {fail} from './errors.mjs';
import {displayRatings} from './display-ratings.mjs';
import {isMature} from './recommend-pool.mjs';

const later='later';
const invalid=()=>{throw fail('BAD_INPUT','片单参数不正确');};
const denied=()=>{throw fail('PROTECTED','当前无法操作该片单');};
const identity=()=>{throw fail('UNAUTHORIZED','登录状态已变化，请重新打开片单');};
const key=(source,id)=>JSON.stringify([source,id]);
function text(raw,max){
  if(typeof raw!=='string'||!raw.trim()||raw.length>max||/[\0-\x1f]/.test(raw))invalid();
  return raw.trim();
}
function ref(item){
  const source=text(item?.source,70),id=text(item?.id,180);
  if(!/^[\w.-]+$/.test(source)||id.includes('://'))invalid();
  return {source,id};
}
function poster(raw){
  if(!raw||typeof raw!=='string'||raw.length>1500)return '';
  try{
    const url=new URL(raw,'https://local.invalid');
    if(!/^https?:$/.test(url.protocol)||url.username||url.password||[...url.searchParams.keys()].some(
      name=>/^(token|at|authorization|password|access_token|key|cookie|signature)$/i.test(name)))return '';
    if(/^https?:\/\//i.test(raw))return url.href;
    if(/^\/api\/(cover|media)\?/.test(raw)&&url.origin==='https://local.invalid')return raw;
  }catch{}
  return '';
}
const usable=task=>(task.merged?.status==='done'&&task.merged.file&&task.merged.bytes>0)||
  task.episodes?.some(ep=>ep.status==='done'&&ep.file&&ep.bytes>0&&!ep.inMerged&&!ep.superseded);

export function createPlaylists({db,downloads,sources,knownMature,localEnabled=()=>true,
    familyEnabled=()=>false,can=()=>false,allowed=()=>true,localScope}){
  db.exec(`
    CREATE TABLE IF NOT EXISTS playlists(
      uid INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, pid TEXT NOT NULL, name TEXT NOT NULL,
      shared INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(uid,pid));
    CREATE TABLE IF NOT EXISTS playlist_items(
      uid INTEGER NOT NULL,pid TEXT NOT NULL,source TEXT NOT NULL,vod_id TEXT NOT NULL,
      title TEXT NOT NULL,cover TEXT NOT NULL,adult INTEGER NOT NULL,rank INTEGER NOT NULL,
      PRIMARY KEY(uid,pid,source,vod_id), FOREIGN KEY(uid,pid) REFERENCES playlists(uid,pid) ON DELETE CASCADE);
    CREATE INDEX IF NOT EXISTS playlist_order ON playlist_items(uid,pid,rank);
    CREATE INDEX IF NOT EXISTS playlist_sharing ON playlists(shared) WHERE shared=1;`);
  const getUser=db.prepare('SELECT 1 FROM users WHERE id=?');
  const insert=db.prepare('INSERT INTO playlists(uid,pid,name) VALUES(?,?,?)');
  const own=db.prepare('SELECT * FROM playlists WHERE uid=? ORDER BY rowid');
  const shared=db.prepare('SELECT * FROM playlists WHERE uid<>? AND shared=1 ORDER BY rowid');
  const entries=db.prepare('SELECT * FROM playlist_items WHERE uid=? AND pid=? ORDER BY rank');
  const put=db.prepare(`INSERT INTO playlist_items(uid,pid,source,vod_id,title,cover,adult,rank)
    SELECT ?,?,?,?,?,?,?,coalesce(max(rank),0)+1 FROM playlist_items WHERE uid=? AND pid=?
    ON CONFLICT(uid,pid,source,vod_id) DO UPDATE SET adult=max(playlist_items.adult,excluded.adult)`);
  const setRank=db.prepare('UPDATE playlist_items SET rank=? WHERE uid=? AND pid=? AND source=? AND vod_id=?');
  const pool=db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='taste_catalog'").get()
    ?db.prepare('SELECT entry FROM taste_catalog WHERE k=?'):null;

  // 片单只查库内已有证据，既不访问片源也不尝试补集。每次请求重新收窄权限及分级。
  function context(uid,adult){
    if(uid&&(!Number.isSafeInteger(uid)||uid<1||!getUser.get(uid)))identity();
    const family=familyEnabled()===true;
    if(family&&can(uid,'watch')!==true)denied();
    const editable=!!uid&&(!family||can(uid,'playlists')===true);
    const sharing=owner=>family&&can(owner,'playlists')===true&&can(owner,'share')===true&&can(owner,'watch')===true;
    const tasks=downloads?.shelfTasks?.()||[],local=new Map();
    const marks=displayRatings(tasks,knownMature,sources);
    const permit=localScope?.(uid);
    if(localEnabled())for(const task of tasks){
      if(permit&&!permit(task.source,task.seriesId))continue;
      if(usable(task))local.set(key(task.source,task.seriesId),task);
    }
    return {uid,family,editable,sharing,local,marks,cache:new Map(),adult:adult===true,
      names:!!uid&&(!family||can(uid,'playlistNames')===true)};
  }
  function projection(ctx,item,foreign=false,listOwner){
    const {source,id}=item;
    const k=key(source,id),file=ctx.local.get(k);
    if(!ctx.cache.has(k)){
      const cached=pool?.get(source+'|'+id);
      let trusted;
      if(cached)try{
        const row=JSON.parse(cached.entry);
        if(row.source===source&&row.id===id)trusted=row;
      }catch{}
      ctx.cache.set(k,trusted);
    }
    const trusted=ctx.cache.get(k);
    const label=ctx.marks.rated({...item,adult:!!item.adult||isMature(trusted,sources)});
    if(label.adult&&!ctx.adult||allowed(ctx.uid,label)!==true||foreign&&allowed(listOwner,label)!==true)return;
    const kind=file?'local':sources?.get?.(source)?'online':'unavailable';
    const output={source,id,kind};
    if(file&&/^dl-[a-z0-9]+-[a-f0-9]{6}$/.test(file.id))
      output.cover='/api/offline/poster/'+file.id+(file.posterVersion?'?v='+Number(file.posterVersion):'');
    if(!ctx.uid)return output;
    // 共享不转发其他账号提交的图片地址。对受限成员只使用已核准的本地或公开目录元数据。
    const title=file?.title||trusted?.title||(ctx.names?item.title:'已核准的短剧');
    const final=ctx.marks.rated({...label,title});
    if(final.adult&&!ctx.adult||allowed(ctx.uid,final)!==true||foreign&&allowed(listOwner,final)!==true)return;
    output.title=title;
    if(!output.cover)output.cover=poster(trusted?.cover||(!foreign&&ctx.names?item.cover:''));
    if(final.adult)output.adult=true;
    return output;
  }
  const visibleName=(ctx,name)=>ctx.adult||!isMature({title:name});
  function view(ctx){
    const {uid,editable,names}=ctx;
    const lists=[];
    const mine=own.all(uid);
    const add=(record,foreign)=>{
      if(!visibleName(ctx,record.name))return;
      const items=[];
      for(const row of entries.all(record.uid,record.pid)){
        const item=projection(ctx,{source:row.source,id:row.vod_id,title:row.title,
          cover:row.cover,adult:!!row.adult},foreign,record.uid);
        if(item)items.push(item);
      }
      if(foreign&&!items.length)return;
      const name=foreign&&!names?'家庭片单':record.name;
      lists.push({id:record.pid,name,items,shared:foreign||!!record.shared&&ctx.sharing(uid),readOnly:foreign||!editable,foreign});
    };
    add({uid,pid:later,name:'稍后再看'},false);
    if(names)for(const row of mine)if(row.pid!==later)add(row,false);
    if(ctx.family)for(const row of shared.all(uid))if(row.pid!==later&&ctx.sharing(row.uid))add(row,true);
    return {scope:'u'+uid,lists,editable,canShare:ctx.sharing(uid)};
  }
  function list(uid,adult=false){
    if(!uid)identity();
    return view(context(uid,adult));
  }
  // 访客只提供站内作品键，在当前请求中取得本地入口；不上传片单名称、不产生账号记录。
  function guest(body){
    if(body?.scope!=='guest')identity();
    if(!Array.isArray(body.keys)||body.keys.length>1000)invalid();
    const ctx=context(0,body.adult);
    return {scope:'guest',items:body.keys.map(item=>projection(ctx,ref(item))).filter(Boolean)};
  }
  function action(uid,body){
    if(!uid||body?.scope!=='u'+uid)identity();
    const ctx=context(uid,body.adult);
    const op=body.action;
    const result=view(ctx);
    const selected=result.lists.find(r=>r.id===body.listId);
    if(op==='open'){
      const {source,id}=ref(body.item);
      const hit=selected?.items.find(r=>r.source===source&&r.id===id);
      if(!hit)denied();
      return {scope:result.scope,target:{kind:hit.kind,source,id}};
    }
    if(!ctx.editable||op!=='create'&&(!selected||selected.readOnly))denied();
    const pid=op==='create'?randomUUID():selected.id;
    const custom=pid!==later;
    db.exec('SAVEPOINT playlist_change');
    try{
      if(op==='create'||op==='rename'){
        const name=text(body.name,50);
        if(!custom||!visibleName(ctx,name))invalid();
        if(op==='create')insert.run(uid,pid,name);
        else db.prepare('UPDATE playlists SET name=? WHERE uid=? AND pid=?').run(name,uid,pid);
      }else if(op==='share'){
        if(!custom||!ctx.sharing(uid)||typeof body.shared!=='boolean')denied();
        db.prepare('UPDATE playlists SET shared=? WHERE uid=? AND pid=?').run(+body.shared,uid,pid);
      }else if(op==='delete'){
        if(!custom||entries.get(uid,pid))invalid();
        db.prepare('DELETE FROM playlists WHERE uid=? AND pid=?').run(uid,pid);
      }else if(op==='remove'||op==='move'){
        const {source,id}=ref(body.item);
        const index=selected.items.findIndex(v=>v.source===source&&v.id===id);
        if(index<0)denied();
        if(op==='remove')db.prepare('DELETE FROM playlist_items WHERE uid=? AND pid=? AND source=? AND vod_id=?').run(uid,pid,source,id);
        else{
          if(![-1,1].includes(body.direction))invalid();
          const swap=selected.items[index+body.direction];
          if(!swap)invalid();
          const ranks=new Map(entries.all(uid,pid).map(r=>[key(r.source,r.vod_id),r.rank]));
          setRank.run(ranks.get(key(swap.source,swap.id)),uid,pid,source,id);
          setRank.run(ranks.get(key(source,id)),uid,pid,swap.source,swap.id);
        }
      }else if(op!=='add')invalid();
      if(op==='add'||op==='create'&&body.item){
        const {source,id}=ref(body.item);
        const title=text(body.item.title,256);
        const item={source,id,title,adult:isMature(body.item,sources)};
        if(!projection(ctx,item))denied();
        if(!custom)db.prepare("INSERT OR IGNORE INTO playlists(uid,pid,name) VALUES(?,'later','稍后再看')").run(uid);
        put.run(uid,pid,source,id,title,poster(body.item.cover),Number(!!ctx.marks.rated(item).adult),uid,pid);
      }
      const out=view(ctx);
      db.exec('RELEASE playlist_change');
      return {...out,...(op==='create'&&{created:pid})};
    }catch(err){
      db.exec('ROLLBACK TO playlist_change; RELEASE playlist_change');
      throw err;
    }
  }
  return {list,action,guest};
}
