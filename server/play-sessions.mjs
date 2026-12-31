// 设备按本人的登录凭证分配随机编号，访客不落表。只保存作品和凭证的摘要。
import {createHash,randomUUID} from 'node:crypto';
import {fail} from './errors.mjs';
import {deviceAlias,deviceName} from './device-names.mjs';

const key=(...v)=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const types=new Set(['tv','desktop','phone','tablet','browser']);
const valid=(v,n)=>typeof v==='string'&&v.length>0&&v.length<=n&&!/[\0-\x1f]/.test(v);
const positive=n=>Number.isSafeInteger(n)&&n>0;
const ignored=()=>({ok:true,ignored:true});
const deny=()=>{throw fail('UNAUTHORIZED','设备登录已失效');};
const bad=()=>{throw fail('BAD_INPUT','播放会话无效');};

export function createPlaySessions(db,now=Date.now) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS play_devices(
      uid INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, id TEXT PRIMARY KEY,
      fingerprint TEXT NOT NULL UNIQUE, kind TEXT NOT NULL, last INTEGER, active INTEGER, latest INTEGER, seq INTEGER, sid TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS play_device_names(
      device_id TEXT PRIMARY KEY REFERENCES play_devices(id) ON DELETE CASCADE,
      automatic TEXT NOT NULL, alias TEXT NOT NULL DEFAULT '');
    CREATE TABLE IF NOT EXISTS play_sessions(
      version INTEGER PRIMARY KEY AUTOINCREMENT, uid INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      subject TEXT NOT NULL, ep TEXT NOT NULL, device TEXT NOT NULL, sid TEXT NOT NULL, history INTEGER DEFAULT 0,
      local INTEGER DEFAULT 0, revoked INTEGER DEFAULT 0, UNIQUE(uid,subject));
    CREATE INDEX IF NOT EXISTS play_device_owner ON play_devices(uid);
  `);
  const byAuth=db.prepare('SELECT * FROM play_devices WHERE uid=? AND fingerprint=?');
  const login=db.prepare('SELECT 1 FROM auth_tokens WHERE user_id=? AND token=? AND expires_at>=?');
  const existing=db.prepare('SELECT * FROM play_sessions WHERE uid=? AND subject=?');
  const previous=db.prepare('SELECT updated_at FROM history WHERE user_id=? AND source=? AND vod_id=?');
  const getTokens=db.prepare('SELECT token FROM auth_tokens WHERE user_id=? AND expires_at>=?');
  const getDevices=db.prepare(`SELECT d.*,n.automatic,n.alias FROM play_devices d
    LEFT JOIN play_device_names n ON n.device_id=d.id WHERE d.uid=? ORDER BY d.last DESC`);
  const saveName=db.prepare(`INSERT INTO play_device_names(device_id,automatic) VALUES(?,?)
    ON CONFLICT(device_id) DO UPDATE SET automatic=excluded.automatic WHERE automatic<>excluded.automatic`);
  const setAlias=db.prepare(`INSERT INTO play_device_names(device_id,automatic,alias) VALUES(?,?,?)
    ON CONFLICT(device_id) DO UPDATE SET alias=excluded.alias`);
  const heartbeat=db.prepare('UPDATE play_devices SET last=?,active=?,seq=? WHERE id=? AND latest=? AND seq<?');
  const channels={};
  for(const channel of ['local','history'])
    channels[channel]=db.prepare('UPDATE play_sessions SET '+channel+'=? WHERE version=? AND '+channel+'<? AND revoked=0');
  function txn(fn){
    db.exec('SAVEPOINT save_play');
    try{const out=fn();db.exec('RELEASE save_play');return out;}
    catch(err){db.exec('ROLLBACK TO save_play; RELEASE save_play');throw err;}
  }
  function authed(user){
    return !!user?.id&&!!user.token&&!!login.get(user.id,user.token,now());
  }
  function open(user,body,userAgent){
    if(!authed(user))deny();
    const {source,id,episodeId,device}=body||{};
    if(!valid(source,64)||!valid(id,128)||!valid(episodeId,2048)||!types.has(device))bad();
    return txn(()=>{
      const fp=key(user.token);
      const known=byAuth.get(user.id,fp);
      // 仅在登记新会话设备时回收本账号已失效的设备，读取列表时不写库。
      if(!known){
        const valid=new Set(getTokens.all(user.id,now()).map(r=>key(r.token)));
        for(const row of getDevices.all(user.id))if(!valid.has(row.fingerprint))
          db.prepare('DELETE FROM play_devices WHERE uid=? AND id=?').run(user.id,row.id);
      }
      const ref=known?.id||randomUUID(),session=randomUUID();
      const {lastInsertRowid}=db.prepare(`INSERT OR REPLACE INTO play_sessions(uid,subject,ep,device,sid)
        VALUES(?,?,?,?,?)`).run(user.id,key(source,id),key(episodeId),ref,key(session));
      const version=Number(lastInsertRowid);
      db.prepare(`INSERT INTO play_devices VALUES(?,?,?,?,?,1,?,0,?)
        ON CONFLICT(fingerprint) DO UPDATE SET kind=excluded.kind,last=excluded.last,active=1,latest=excluded.latest,seq=0,sid=excluded.sid`)
        .run(user.id,ref,fp,device,now(),version,key(session));
      saveName.run(ref,deviceName(device,userAgent));
      return {session,version};
    });
  }
  function matches(row,device,p){
    return row&&!row.revoked&&row.device===device?.id&&row.version===p?.version&&positive(p.seq)&&
      typeof p.active==='boolean'&&valid(p.session,64)&&row.sid===key(p.session);
  }
  function status(user,p){
    if(!authed(user))deny();
    if(!positive(p?.version))bad();
    // 另一设备接手续播后，本机仍能独立上报暂停或退出，不再拥有进度写权限。
    const device=byAuth.get(user.id,key(user.token));
    if(!device||p.version!==device.latest||!positive(p.seq)||typeof p.active!=='boolean'||
      !valid(p.session,64)||key(p.session)!==device.sid)return ignored();
    if(!heartbeat.run(now(),Number(p.active),p.seq,device.id,p.version,p.seq).changes)return ignored();
    return {ok:true};
  }
  function accept(channel,user,item,write){
    if(!authed(user))return ignored();
    const {source,play:p}=item;
    const id=channel==='history'?item.id:item.seriesId;
    const row=existing.get(user.id,key(source,id));
    // 升级前的客户端及离线补传仍可写入尚未由新会话接管的作品。
    if(!p&&!row)return write(item);
    const device=byAuth.get(user.id,key(user.token));
    if(!matches(row,device,p)||!Number.isFinite(item.watchedMs)||item.watchedMs<=10000)return ignored();
    const ep=channel==='history'?item.episodeId:item.id;
    if(row.ep!==key(ep))return ignored();
    return txn(()=>{
      if(!channels[channel].run(p.seq,p.version,p.seq).changes)return ignored();
      const stamp=now();
      heartbeat.run(stamp,Number(p.active),p.seq,device.id,p.version,p.seq);
      const at=channel==='history'?Math.max(stamp,(previous.get(user.id,source,id)?.updated_at||0)+1):stamp;
      const out=write({...item,at});
      return {...out,at,version:p.version,seq:p.seq};
    });
  }
  function inventory(user){
    if(!authed(user))deny();
    const tokens=new Map(getTokens.all(user.id,now()).map(r=>[key(r.token),r.token]));
    const devices=getDevices.all(user.id);
    return {tokens,devices:devices.filter(r=>tokens.has(r.fingerprint))};
  }
  function list(user){
    const {devices}=inventory(user);
    return {items:devices.map(r=>({id:r.id,device:r.kind,name:r.alias||r.automatic||deviceName(r.kind),
      current:r.fingerprint===key(user.token),at:r.last,
      active:!!r.active&&now()-r.last>=0&&now()-r.last<60000}))};
  }
  function rename(user,id,name){
    if(!authed(user))deny();
    const alias=deviceAlias(name);
    return txn(()=>{
      const row=getDevices.all(user.id).find(d=>d.id===id);
      if(!row||!getTokens.all(user.id,now()).some(t=>key(t.token)===row.fingerprint))bad();
      const automatic=row.automatic||deviceName(row.kind);
      setAlias.run(id,automatic,alias);
      return {ok:true,name:alias||automatic};
    });
  }
  function revoke(user,id){
    const {devices,tokens}=inventory(user);
    const row=devices.find(r=>r.id===id);
    if(!row||row.fingerprint===key(user.token))bad();
    return txn(()=>{
      db.prepare('DELETE FROM auth_tokens WHERE user_id=? AND token=?').run(user.id,tokens.get(row.fingerprint));
      db.prepare('DELETE FROM play_devices WHERE uid=? AND id=?').run(user.id,id);
      return {ok:true};
    });
  }
  function clear(uid,source,id){
    if(id)db.prepare('UPDATE play_sessions SET revoked=1 WHERE uid=? AND subject=?').run(uid,key(source,id));
    else db.prepare('UPDATE play_sessions SET revoked=1 WHERE uid=?').run(uid);
  }
  function project(uid,items){
    return items.map(item=>{
      const row=existing.get(uid,key(item.source,item.id));
      return row?.history&&!row.revoked?{...item,sessionVersion:row.version}:item;
    });
  }
  // 仅接受服务端已认证的电视代理。共享同一作品版本，不签发能登录网页的普通账号口令。
  function tvStart(uid,subject,episode,login,sid){
    db.prepare('INSERT OR REPLACE INTO play_sessions(uid,subject,ep,device,sid) VALUES(?,?,?,?,?)')
      .run(uid,subject,key(episode),'tv:'+login,sid);
  }
  function tvAccept(uid,login,sid,source,id,p,channel,write){
    const row=existing.get(uid,key(source,id));
    if(!row||row.revoked||row.device!=='tv:'+login||row.sid!==sid||
      !channels[channel].run(p.seq,row.version,p.seq).changes)return ignored();
    return write(Math.max(now(),(previous.get(uid,source,id)?.updated_at||0)+1));
  }
  return {tvStart,tvAccept,open,status,list,rename,revoke,clear,project,history:(u,b,fn)=>accept('history',u,b,fn),local:(u,b,fn)=>accept('local',u,b,fn)};
}
