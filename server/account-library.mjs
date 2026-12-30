// 账号拥有的是来源与剧号对应的片单项。磁盘视频、季目录与队列仍只有一份。
import { isArchivedSource } from "./source-archive.mjs";
import {fail} from './errors.mjs';
const key=(s,id)=>JSON.stringify([s,String(id)]);
const denied=()=>{throw fail('PROTECTED','当前账号没有此项本地内容的权限');};
const busy=()=>{throw fail('BUSY','正在核对成员空间，请稍后再试');};
export function createAccountLibrary({db,access,downloads}){
  const primary=access.primaryId();
  db.exec(`
    CREATE TABLE IF NOT EXISTS account_library(
      uid INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, source TEXT NOT NULL, series TEXT NOT NULL,
      visible INTEGER NOT NULL DEFAULT 1 CHECK(visible IN(0,1)), PRIMARY KEY(uid,source,series));
    CREATE INDEX IF NOT EXISTS idx_account_library_series ON account_library(source,series);
    CREATE TABLE IF NOT EXISTS account_library_import(id INTEGER PRIMARY KEY CHECK(id=1), uid INTEGER NOT NULL);
  `);
  const subscriptions=!!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='subscriptions' AND type='table'").get();
  // 自动追季也经过订阅表。既有订阅轮询只更新状态，不会让已移出的剧重新出现。
  if(subscriptions){
    // 预约阶段不建立本地归属。首播核实后，只有仍获下载授权的自动订阅才能认领。
    const old=db.prepare("SELECT sql FROM sqlite_schema WHERE type='trigger' AND name='account_library_sub'").get();
    const claim=`INSERT INTO account_library(uid,source,series)
      VALUES(CASE WHEN NEW.owner=0 THEN (SELECT uid FROM family_primary WHERE id=1) ELSE NEW.owner END,NEW.source,NEW.vod_id)
      ON CONFLICT(uid,source,series) DO UPDATE SET visible=1;`;
    db.exec(`SAVEPOINT library_premiere;
      ${old&&!old.sql.includes('$.premiere')?'DROP TRIGGER account_library_sub;':''}
      CREATE TRIGGER IF NOT EXISTS account_library_sub AFTER INSERT ON subscriptions
      WHEN (NEW.owner=0 OR EXISTS(SELECT 1 FROM users WHERE id=NEW.owner)) AND
        json_extract(NEW.state,'$.premiere') IS NULL AND
        (json_extract(NEW.state,'$.premieredAt') IS NULL OR json_extract(NEW.state,'$.premiereClaim')=1)
        BEGIN ${claim} END;
      CREATE TRIGGER IF NOT EXISTS account_library_premiere AFTER UPDATE OF state ON subscriptions
      WHEN json_extract(OLD.state,'$.premiere') IS NOT NULL AND json_extract(NEW.state,'$.premiere') IS NULL AND
        json_extract(NEW.state,'$.premieredAt')>0 AND json_extract(NEW.state,'$.premiereClaim')=1 AND
        (NEW.owner=0 OR EXISTS(SELECT 1 FROM users WHERE id=NEW.owner))
        BEGIN ${claim} END;
      RELEASE library_premiere;`);
  }
  const put=db.prepare('INSERT INTO account_library(uid,source,series) VALUES(?,?,?) ON CONFLICT(uid,source,series) DO UPDATE SET visible=1');
  const byUser=db.prepare('SELECT source,series FROM account_library WHERE uid=? AND visible=1');
  const owners=db.prepare('SELECT uid FROM account_library WHERE source=? AND series=?');
  const take=db.prepare('SELECT visible FROM account_library WHERE uid=? AND source=? AND series=?');
  const migrated=db.prepare('SELECT uid FROM account_library_import WHERE id=1');
  let ready=!!migrated.get(),clearing=false;
  const joining=new Map();
  function initialize(){
    if(ready)return;
    db.exec('SAVEPOINT account_library_initial');
    try{
      // 首次升级仅导入已有站点记录，此后重启不能把成员的下载重新分给主管理员。
      for(const t of downloads?.shelfTasks?.()||[])if(t.source&&t.seriesId)put.run(primary,t.source,t.seriesId);
      if(subscriptions)db.prepare(`INSERT OR IGNORE INTO account_library(uid,source,series)
         SELECT CASE WHEN owner=0 THEN ? ELSE owner END,source,vod_id FROM subscriptions
         WHERE (owner=0 OR EXISTS (SELECT 1 FROM users WHERE id=owner)) AND json_extract(state,'$.premiere') IS NULL
         AND (json_extract(state,'$.premieredAt') IS NULL OR json_extract(state,'$.premiereClaim')=1)`).run(primary);
      db.prepare('INSERT INTO account_library_import VALUES(1,?)').run(primary);
      db.exec('RELEASE account_library_initial');ready=true;
    }catch(e){db.exec('ROLLBACK TO account_library_initial; RELEASE account_library_initial');throw e;}
  }
  const loaded=downloads?.ready?Promise.resolve(downloads.ready).then(initialize):Promise.resolve(initialize());
  loaded.catch(()=>{});
  const allowed=uid=>access.can(uid,'download');
  function scope(uid){
    if(!allowed(uid))return ()=>false;
    const sources=new Set(access.profile(uid).platforms),admin=access.can(uid,'admin');
    const keys=new Set(byUser.all(uid).map(t=>key(t.source,t.series)));
    return (s,id)=>!isArchivedSource(s)&&(admin||sources.has(s))&&keys.has(key(s,id));
  }
  function owns(uid,s,id){
    return !isArchivedSource(s)&&allowed(uid)&&(access.can(uid,'admin')||access.canPlatform(uid,s))&&take.get(uid,s,String(id))?.visible===1;
  }
  function exclusive(uid,s,id){
    return owns(uid,s,id)&&owners.all(s,String(id)).every(t=>t.uid===uid)&&!joining.has(key(s,id));
  }
  function shared(uid){
    const pairs=db.prepare(`SELECT a.source,a.series FROM account_library a WHERE a.uid=? AND a.visible=1
      AND EXISTS(SELECT 1 FROM account_library b WHERE b.uid!=a.uid AND b.source=a.source AND b.series=a.series)`).all(uid);
    const held=new Set(pairs.map(row=>key(row.source,row.series)));
    return (s,id)=>held.has(key(s,id));
  }
  function claim(uid,s,id){
    if(!ready||clearing)busy();
    if(!allowed(uid)||!access.canPlatform(uid,s)||typeof s!=='string'||!s||!id)denied();
    put.run(uid,s,String(id));
  }
  function unlist(uid,s,id){
    if(clearing)busy();
    if(!owns(uid,s,id))denied();
    db.prepare('UPDATE account_library SET visible=0 WHERE uid=? AND source=? AND series=?').run(uid,s,String(id));
    return {ok:true};
  }
  async function add(uid,s,id,fn){
    if(!ready||clearing)busy();
    if(!allowed(uid)||!access.canPlatform(uid,s))denied();
    const k=key(s,id);
    joining.set(k,(joining.get(k)||0)+1);
    try{
      const result=await fn();
      if(result?.source!==s||String(result?.seriesId??result?.id)!==String(id))denied();
      claim(uid,s,id);
      return result;
    }finally{
      const count=joining.get(k)-1;
      if(!count)joining.delete(k);else joining.set(k,count);
    }
  }
  async function duringClear(fn){
    if(!ready||clearing||joining.size)busy();
    clearing=true;
    try{return await fn();}finally{clearing=false;}
  }
  return {ready:loaded,scope,shared,owns,exclusive,claim,add,allowed,unlist,duringClear,db};
}
