// 电视的实时状态按登录会话隔离。唯一落盘的是随机设备号、昵称、登录关联和最后活动时间。
// TV 不同步历史时也能向创建者展示此刻正在播放的内容，不从历史推断播放状态。
import {randomUUID} from 'node:crypto';
import {fail} from './errors.mjs';
import {fingerprint} from './tv-accounts.mjs';
import {deviceAlias} from './device-names.mjs';

const bad=()=>{throw fail('BAD_INPUT','电视设备不存在或已退出');};
const activeTTL=30000, memoryTTL=120000, limit=1024;
const valid=(at,stamp,ttl)=>at>=stamp && at-stamp<ttl;
const defaultName=row=>row.alias || row.name+' · 电视';

export function createTVNow({db,users,accounts,now=Date.now,project}){
  if(!users)return {nowPlaying:()=>({items:[]}),playDevices:()=>[],renameDevice:bad,revokeDevice:bad};
  db.exec(`CREATE TABLE IF NOT EXISTS tv_devices(
    login TEXT PRIMARY KEY REFERENCES tv_logins(digest) ON DELETE CASCADE,
    ref TEXT NOT NULL UNIQUE, alias TEXT NOT NULL DEFAULT '', stamp INTEGER NOT NULL) WITHOUT ROWID`);
  const device=db.prepare(`INSERT INTO tv_devices(login,ref,stamp)
    SELECT l.digest,?,? FROM tv_logins l JOIN tv_accounts t ON t.id=l.account
    WHERE l.digest=? AND t.id=? AND t.owner=? AND t.revision=? AND t.enabled=1 AND l.expires>?
    ON CONFLICT(login) DO UPDATE SET stamp=excluded.stamp`);
  const touch=db.prepare('UPDATE tv_devices SET stamp=? WHERE login=?');
  const devices=db.prepare(`SELECT d.login,d.ref,d.alias,d.stamp,t.owner,t.id AS account,t.name,t.revision,t.grants
    FROM tv_accounts t JOIN tv_logins l ON l.account=t.id JOIN tv_devices d ON d.login=l.digest
    WHERE t.owner=? AND t.enabled=1 AND l.expires>? ORDER BY d.stamp DESC,d.ref`);
  const latest=db.prepare('SELECT version FROM tv_sessions WHERE account=? AND login=? ORDER BY version DESC LIMIT 1');
  const streams=new Map(),pulses=new Map(),pending=new Map();
  let timer;
  function trim(at=now()){
    for(const map of [streams,pulses,pending]){
      for(const [key,r] of map)if(!valid(at,r.at,memoryTTL))map.delete(key);
      while(map.size>limit)map.delete(map.keys().next().value);
    }
    if(!timer && (streams.size||pulses.size||pending.size))
      timer=setTimeout(()=>{timer=null;trim();},activeTTL).unref();
  }
  function mark(r,active,at){
    r.active=active;
    r.at=at;
    if(!active || at-r.saved>=activeTTL){
      touch.run(at,r.login);
      r.saved=at;
    }
  }
  function start(a,item,entry,version){
    if(!a.account||!entry)return;
    const at=now();
    if(!device.run('tv:'+randomUUID(),at,a.login,a.account,a.owner,a.revision,at).changes)return;
    const {source,id,episodeId}=item;
    const r={source,id,episodeId,version,revision:a.revision,login:a.login,seq:0,at,saved:at,active:true,
      local:!!entry.local,taskId:entry.taskId,title:entry.title,adult:!!entry.adult,cover:entry.cover,
      season:entry.season,number:entry.number,merged:entry.merged};
    streams.delete(a.login);
    streams.set(a.login,r);
    // APK 的观看时长与进度使用两个队列。时长消息可能先到，但它没有分集 ID，不能自行开播。
    const beat=pending.get(a.login);
    pending.delete(a.login);
    if(beat && !beat.version && beat.revision===a.revision && beat.source===source && beat.id===id &&
        valid(at,beat.at,15000)){
      beat.version=version;
      r.pulse=beat.key;
      r.active=beat.active;
      r.adult||=beat.adult;
    }
    trim(at);
  }

  // 远端的进度、历史各有独立写入序号。状态展示则只按两者与 status 的最新一项推进。
  function update(a,play,item,entry){
    const at=now();
    let r=streams.get(a.login);
    if(r && !valid(at,r.at,memoryTTL))r=undefined;
    if(!r && item && entry && play.active && latest.get(a.account,a.login)?.version===play.version){
      start(a,item,entry,play.version);
      r=streams.get(a.login);
    }
    if(!r||r.revision!==a.revision||r.version!==play.version||play.seq<=r.seq)return;
    r.seq=play.seq;
    r.stopped=!play.active;
    const beat=pulses.get(r.pulse);
    if(play.active && beat && !beat.active && valid(at,beat.at,15000))return;
    mark(r,play.active,at);
  }
  function pulse(a,b,result){
    if(!a.account || !b || typeof b.session!=='string' || !b.session || b.session.length>128 ||
      !Number.isSafeInteger(b.seq) || b.seq<1 || !Number.isSafeInteger(b.elapsedMs) || b.elapsedMs<0 ||
      typeof b.active!=='boolean' || typeof b.id!=='string' || typeof b.source!=='string')return;
    const key=fingerprint(a.login,b.session),at=now(),prior=pulses.get(key);
    if(prior && (prior.revision!==a.revision || prior.id!==b.id || prior.source!==b.source ||
       prior.seq>=b.seq || prior.elapsed>b.elapsedMs || prior.at>at))return;
    const r=streams.get(a.login);
    const beat={key,at,source:b.source,id:b.id,revision:a.revision,seq:b.seq,elapsed:b.elapsedMs,
      active:b.active && result?.allowed!==false,adult:b.adult===true,version:prior?.version};
    pulses.delete(key);
    pulses.set(key,beat);
    trim(at);
    if(r && r.revision===a.revision && valid(at,r.at,memoryTTL) && r.source===b.source && r.id===b.id &&
        (r.pulse===key || (!r.pulse && !prior && (!beat.active || b.seq===1&&!r.stopped)))){
      if(beat.version && beat.version!==r.version)return;
      r.pulse=key;
      beat.version=r.version;
      r.adult||=beat.adult;
      // 暂停之后，迟到的正向心跳不能覆盖暂停。先有对应的停播心跳才接受同会话恢复。
      if(beat.active && r.stopped && prior?.active!==false)return;
      if(beat.active)r.stopped=false;
      mark(r,beat.active,at);
    }else if(!beat.version && (prior || b.seq===1 || !beat.active)){
      pending.set(a.login,beat);
    }
  }
  function forget(login){
    streams.delete(login);
    pending.delete(login);
  }
  function list(user){
    if(!accounts.canManage(user))return [];
    return devices.all(user.id,now());
  }
  function inventory(user,adult){
    const at=now(),items=[],view={};
    for(const row of list(user)){
      const r=streams.get(row.login);
      const a={account:row.account,owner:row.owner,platforms:JSON.parse(row.grants)};
      if(r && r.revision!==row.revision)forget(row.login);
      const current=r && r.revision===row.revision && r.active && valid(at,r.at,activeTTL)
        ? project(a,r,adult===true,view) : null;
      items.push({id:row.ref,name:defaultName(row),at:Math.max(row.stamp,r?.at||0),current});
    }
    return items.sort((a,b)=>b.at-a.at);
  }
  function nowPlaying(user,adult){
    if(!streams.size)return {items:[]};
    return {items:inventory(user,adult).filter(row=>row.current).map(({id,name,at,current})=>
      ({id,deviceName:name,at,...current}))};
  }
  function playDevices(user,adult){
    return inventory(user,adult).map(({id,name,at,current})=>({id,device:'tv',name,at,active:!!current,current:false}));
  }
  function renameDevice(user,id,name){
    const row=list(user).find(row=>row.ref===id);
    if(!row)bad();
    const alias=deviceAlias(name);
    db.prepare('UPDATE tv_devices SET alias=? WHERE ref=? AND login=?').run(alias,id,row.login);
    return {ok:true,name:defaultName({...row,alias})};
  }
  function revokeDevice(user,id){
    const row=list(user).find(row=>row.ref===id);
    if(!row || !db.prepare('DELETE FROM tv_logins WHERE digest=? AND account=?').run(row.login,row.account).changes)bad();
    forget(row.login);
    return {ok:true};
  }
  function conceal(a){
    const r=streams.get(a.login);
    if(r&&!project(a,r,false))forget(a.login);
  }
  return {start,update,pulse,forget,conceal,nowPlaying,playDevices,renameDevice,revokeDevice};
}
