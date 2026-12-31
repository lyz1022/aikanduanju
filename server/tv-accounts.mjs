// 电视凭据与普通用户完全分离。会话只保存摘要，每次读取都回查所有者和当前平台许可。
import {randomBytes,randomUUID,scrypt,timingSafeEqual,createHash} from 'node:crypto';
import {promisify} from 'node:util';
import {fail} from './errors.mjs';
import {isMature} from './recommend-pool.mjs';

const derive=promisify(scrypt);
const PIN=/^[0-9]{6}$/;
const deny=()=>{throw fail('PROTECTED','该电视账号不允许此操作');};
const bad=()=>{throw fail('BAD_INPUT','请核对电视昵称、平台和六位数字密码');};
const expired=()=>{throw fail('UNAUTHORIZED','电视登录已失效，请重新选择账号');};
export const fingerprint=(...parts)=>createHash('sha256').update(JSON.stringify(parts)).digest('hex');
export const tvToken=value=>typeof value==='string'&&/^tv_[a-zA-Z0-9_-]{43}$/.test(value);
const minute=60000;
function rate(ms){
  const err=fail('RATE_LIMITED','尝试过于频繁，请稍后再试');
  err.retryAfter=Math.ceil(ms/1000);throw err;
}
let runtimeJobs=0;
async function hash(pin,salt){
  if(typeof pin!=='string'||!PIN.test(pin))bad();
  if(runtimeJobs>=2)rate(3000);
  runtimeJobs++;
  try{return await derive(pin,salt,32,{N:32768,r:8,p:3,maxmem:64*1024*1024});}
  finally{runtimeJobs--;}
}

export function createTVAccounts({db,users,sources,family,now=Date.now}){
  db.exec(`
    CREATE TABLE IF NOT EXISTS tv_accounts(
      id INTEGER PRIMARY KEY AUTOINCREMENT, ref TEXT NOT NULL UNIQUE, owner INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name TEXT NOT NULL COLLATE NOCASE UNIQUE, avatar INTEGER NOT NULL, grants TEXT NOT NULL,
      sync INTEGER NOT NULL, enabled INTEGER NOT NULL, salt TEXT NOT NULL, digest TEXT NOT NULL,
      revision INTEGER NOT NULL, failures INTEGER NOT NULL DEFAULT 0, locked_until INTEGER NOT NULL DEFAULT 0, accessed INTEGER);
    CREATE TABLE IF NOT EXISTS tv_logins(
      account INTEGER REFERENCES tv_accounts(id) ON DELETE CASCADE, digest TEXT PRIMARY KEY, expires INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS tv_for_owner ON tv_accounts(owner);
    CREATE TABLE IF NOT EXISTS tv_history(
      account INTEGER REFERENCES tv_accounts(id) ON DELETE CASCADE, source TEXT, series TEXT,
      content TEXT NOT NULL,stamp INTEGER NOT NULL,PRIMARY KEY(account,source,series));
    CREATE TABLE IF NOT EXISTS tv_sessions(
      version INTEGER PRIMARY KEY AUTOINCREMENT,account INTEGER REFERENCES tv_accounts(id) ON DELETE CASCADE,
      scope TEXT NOT NULL,media TEXT NOT NULL,login TEXT NOT NULL,sid TEXT NOT NULL,
      h INTEGER NOT NULL DEFAULT 0,l INTEGER NOT NULL DEFAULT 0,status INTEGER NOT NULL DEFAULT 0,
      UNIQUE(account,scope));
    CREATE INDEX IF NOT EXISTS tv_auth_by_account ON tv_logins(account);
  `);
  if(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='offline_seen'").get())db.exec(`
    CREATE TRIGGER IF NOT EXISTS tv_purge_seen AFTER DELETE ON tv_accounts
      BEGIN DELETE FROM offline_seen WHERE user_id=-OLD.id;END;
  `);
  const row=db.prepare('SELECT * FROM tv_accounts WHERE ref=?');
  const userRows=db.prepare('SELECT * FROM tv_accounts WHERE owner=? ORDER BY id');
  const loginInfo=db.prepare('SELECT t.* FROM tv_accounts t JOIN tv_logins l ON l.account=t.id WHERE l.digest=? AND l.expires>? AND t.enabled=1');
  const canOwn=uid=>!!uid&&(!family?.enabled()||family.can(uid,'personal'));
  const delegated=(owner,source)=>!family?.platform||family.platform(owner,source);
  // 已有订阅或分季检查提交目录时，只为当时和提交时均获准的电视成员建立可比证据。
  const active=db.prepare('SELECT id,owner,grants,sync,revision FROM tv_accounts WHERE enabled=1');
  const authorization=db.prepare('SELECT id,owner,grants,sync,revision FROM tv_accounts WHERE id=? AND enabled=1');
  function observers(source){
    return active.all().filter(r=>canOwn(r.owner)&&delegated(r.owner,source)&&JSON.parse(r.grants).includes(source))
      .map(r=>({owner:r.owner,account:r.id,revision:r.revision,sync:!!r.sync,
        platforms:JSON.parse(r.grants).filter(s=>delegated(r.owner,s))}));
  }
  function stillAuthorized(a,source){
    const r=authorization.get(a.account);
    return !!r&&r.revision===a.revision&&r.owner===a.owner&&a.sync===!!r.sync&&
      canOwn(r.owner)&&delegated(r.owner,source)&&JSON.parse(r.grants).includes(source)&&
      (!a.token||loginInfo.get(fingerprint(a.token),now())?.id===r.id);
  }
  const canManage=user=>!!user?.id && users?.auth?.(user.token)?.id===user.id && canOwn(user.id);
  const manageable=user=>{if(!canManage(user))deny();};
  const platformList=()=>sources.list().sources.filter(s=>s?.id&&s.id!=='__all'&&s.id!=='archive'&&s.id!=='external')
    .map(s=>({id:s.id,name:s.name||s.id,...(isMature({...s,source:s.id},sources)&&{adult:true})}));
  function owner(user,adult=false){
    manageable(user);
    const platforms=platformList().filter(s=>delegated(user.id,s.id)&&(adult||!s.adult));
    const visible=new Set(platforms.map(s=>s.id));
    return {scope:'u'+user.id,platforms,items:userRows.all(user.id).map(r=>({
      id:r.ref,name:r.name,avatar:r.avatar,platforms:JSON.parse(r.grants).filter(s=>visible.has(s)),
      sync:!!r.sync,enabled:!!r.enabled,at:r.accessed,revision:r.revision,locked:r.locked_until>now()
    }))};
  }
  function choices(){
    const rows=db.prepare('SELECT ref,owner,name,avatar FROM tv_accounts WHERE enabled=1 ORDER BY id').all();
    return {items:rows.filter(r=>canOwn(r.owner)).map(r=>({id:r.ref,name:r.name,avatar:r.avatar}))};
  }
  const busy=new Set();
  async function login(body){
    const {id,pin}=body||{};
    if(typeof id!=='string'||typeof pin!=='string'||!PIN.test(pin))bad();
    const ref=row.get(id);
    if(!ref?.enabled||!canOwn(ref.owner))deny();
    if(ref.locked_until>now())rate(ref.locked_until-now());
    if(busy.has(id))rate(1000);
    busy.add(id);
    try{
      const actual=await hash(pin,ref.salt);
      const r=row.get(id);
      if(!r?.enabled||!canOwn(r.owner)||r.revision!==ref.revision)deny();
      if(!timingSafeEqual(actual,Buffer.from(r.digest,'hex'))){
        const misses=r.failures+1;
        db.prepare('UPDATE tv_accounts SET failures=?,locked_until=? WHERE id=?')
          .run(misses>=5?0:misses,misses>=5?now()+15*minute:0,r.id);
        throw fail('UNAUTHORIZED','电视密码不正确');
      }
      const token='tv_'+randomBytes(32).toString('base64url');
      db.prepare('DELETE FROM tv_logins WHERE expires<=?').run(now());
      db.prepare('INSERT INTO tv_logins VALUES(?,?,?)').run(r.id,fingerprint(token),now()+30*24*60*minute);
      db.prepare('UPDATE tv_accounts SET accessed=?,failures=0,locked_until=0 WHERE id=?').run(now(),r.id);
      return token;
    }finally{busy.delete(id);}
  }
  function authenticate(token){
    if(!tvToken(token))expired();
    const proof=fingerprint(token),r=loginInfo.get(proof,now());
    if(!r||!canOwn(r.owner))expired();
    return {id:-r.id,owner:r.owner,username:r.name,account:r.id,login:proof,token,
      platforms:JSON.parse(r.grants).filter(id=>delegated(r.owner,id)),sync:!!r.sync,scope:r.sync?r.owner:-r.id,revision:r.revision};
  }
  function logout(token){
    db.prepare('DELETE FROM tv_logins WHERE digest=?').run(fingerprint(token));
    return {ok:true};
  }
  async function change(user,b={}){
    manageable(user);
    if(!b||b.scope&&b.scope!=='u'+user.id)deny();
    const current=b.action==='create'?null:typeof b.id==='string'&&row.get(b.id);
    if(b.action!=='create'&&(!current||current.owner!==user.id))deny();
    const adult=b.adult===true;
    const check=()=>{
      manageable(user);
      if(current&&((b.revision!=null&&b.revision!==current.revision)||row.get(b.id)?.revision!==current.revision))
        throw fail('BUSY','此电视账号已变化，请刷新后重试');
    };
    check();
    let salt,digest;
    if(b.action==='create'||b.action==='pin'){
      salt=randomBytes(24).toString('hex');
      digest=(await hash(b.pin,salt)).toString('hex');
      check();
    }
    if(b.action==='create'||b.action==='update'){
      const name=typeof b.name==='string'?b.name.normalize('NFKC').trim():'';
      if(!name||Array.from(name).length>18||/[\x00-\x1f\x7f<>\\/]/.test(name)||!Number.isInteger(b.avatar)||
        b.avatar<0||b.avatar>29||!Array.isArray(b.platforms)||b.platforms.some(s=>typeof s!=='string'))bad();
      const platforms=new Map(platformList().map(s=>[s.id,s]));
      const grants=new Set(b.platforms);
      for(const id of grants)if(!delegated(user.id,id)||!platforms.has(id)||!adult&&platforms.get(id).adult)deny();
      if(current)for(const id of JSON.parse(current.grants))
        if(!platforms.has(id)||!adult&&platforms.get(id).adult)grants.add(id);
      if(!grants.size||b.sync!=null&&typeof b.sync!=='boolean')bad();
      if(current&&b.sync!==undefined&&b.sync!==!!current.sync)bad();
      const data=JSON.stringify([...grants]);
      const other=db.prepare('SELECT id FROM tv_accounts WHERE name=?').get(name);
      if(other&&other.id!==current?.id)throw fail('BAD_INPUT','这个电视昵称已使用，请换一个');
      if(current){
        db.prepare('UPDATE tv_accounts SET name=?,avatar=?,grants=?,revision=revision+1 WHERE id=?')
          .run(name,b.avatar,data,current.id);
      }else{
        db.prepare('INSERT INTO tv_accounts(ref,owner,name,avatar,grants,sync,enabled,salt,digest,revision) VALUES(?,?,?,?,?,?,1,?,?,1)')
          .run(randomUUID(),user.id,name,b.avatar,data,Number(b.sync===true),salt,digest);
      }
    }else if(['pin','enable','disable','revoke'].includes(b.action)){
      if(b.action==='pin')db.prepare('UPDATE tv_accounts SET salt=?,digest=?,revision=revision+1,failures=0,locked_until=0 WHERE id=?')
        .run(salt,digest,current.id);
      else db.prepare('UPDATE tv_accounts SET enabled=?,revision=revision+1 WHERE id=?')
        .run(b.action==='enable'?1:b.action==='disable'?0:current.enabled,current.id);
      if(b.action!=='enable')db.prepare('DELETE FROM tv_logins WHERE account=?').run(current.id);
    }else bad();
    family?.audit(user.id,'tv-'+b.action);
    return owner(user,adult);
  }
  return {choices,login,logout,owner,change,authenticate,platformList,observers,stillAuthorized,canManage};
}
