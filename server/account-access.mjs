// 网页身份与家庭授权共用一份成员表。旧的站点记录仍属 owner=0，只有首位管理员可代表站点。
import { isArchivedSource } from "./source-archive.mjs";
import {fail} from './errors.mjs';
import {isMature} from './recommend-pool.mjs';
import {allowsDelivery,subscriptionActiveSQL} from './season-policy.mjs';

const memberActions=['watch','progress','personal','playlistNames','playlists','tv'];
const options=['subscribe','download','tasks','files','share'];
const administrator=[...memberActions,...options,'admin'];
const denied=()=>{throw fail('PROTECTED','当前身份无权执行此操作');};
const bad=()=>{throw fail('BAD_INPUT','请核对账号、角色和授权范围');};
const unauthorized=()=>{throw fail('UNAUTHORIZED','用户名或密码错误');};
const validId=id=>Number.isSafeInteger(id)&&id>0;
function stringList(text){
  try{
    const list=JSON.parse(text);
    if(Array.isArray(list)&&list.every(v=>typeof v==='string'))return list;
  }catch{}
  return [];
}

const schema=`
  CREATE TABLE IF NOT EXISTS family_state(id INTEGER PRIMARY KEY CHECK(id=1),enabled INTEGER,revision INTEGER);
  INSERT OR IGNORE INTO family_state VALUES(1,0,0);
  CREATE TABLE IF NOT EXISTS family_roles(uid INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,role TEXT,grants TEXT);
  CREATE TABLE IF NOT EXISTS family_visible(uid INTEGER,source TEXT,series TEXT,group_id TEXT,season INTEGER,
    PRIMARY KEY(uid,source,series));
  CREATE TABLE IF NOT EXISTS family_audit(id INTEGER PRIMARY KEY,ts INTEGER,actor INTEGER,op TEXT,subject INTEGER);
  CREATE TABLE IF NOT EXISTS family_accounts(
    uid INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, enabled INTEGER NOT NULL,
    platforms TEXT NOT NULL, adult_platforms TEXT NOT NULL, password_suggested INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS family_primary(
    id INTEGER PRIMARY KEY CHECK(id=1), uid INTEGER NOT NULL REFERENCES users(id) ON DELETE RESTRICT);
`;

export function createAccountAccess({db,users,sources,now=Date.now,legacyMode}){
  function atomic(run){
    db.exec('SAVEPOINT account_access');
    try{
      const result=run();
      db.exec('RELEASE account_access');
      return result;
    }catch(error){
      db.exec('ROLLBACK TO account_access; RELEASE account_access');
      throw error;
    }
  }
  const exists=table=>db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table);
  function platformList(rows){
    return rows.filter(s=>s&&typeof s.id==='string'&&s.id&&!['__all','archive','external'].includes(s.id))
      .map(s=>({id:s.id,name:s.name||s.id,adult:isMature({...s,source:s.id},sources)}));
  }
  const platforms=()=>platformList(sources.list().sources);
  // 状态文件读取仅用于管理界面排序，逐请求授权走当前内存注册表。
  const currentPlatforms=()=>sources.registry instanceof Map?platformList([...sources.registry.values()]):platforms();
  function audit(actor,op,uid){
    db.prepare('INSERT INTO family_audit(ts,actor,op,subject) VALUES(?,?,?,?)').run(now(),actor,op,uid);
    db.exec('UPDATE family_state SET enabled=1,revision=revision+1 WHERE id=1');
  }
  function revoke(uid){
    const clause=uid?' WHERE uid=?':'',params=uid?[uid]:[];
    db.prepare('DELETE FROM auth_tokens'+(uid?' WHERE user_id=?':'')).run(...params);
    if(exists('play_devices'))db.prepare('UPDATE play_devices SET active=0'+clause).run(...params);
    if(exists('play_sessions'))db.prepare('UPDATE play_sessions SET revoked=1'+clause).run(...params);
    if(exists('tv_accounts')){
      // PIN 校验可能正异步运行。增加版本令其复核失败，保留 PIN、电视账号、历史及用户配置。
      db.prepare('UPDATE tv_accounts SET revision=revision+1'+(uid?' WHERE owner=?':'')).run(...params);
      if(exists('tv_logins'))db.prepare('DELETE FROM tv_logins'+(uid?
        ' WHERE account IN (SELECT id FROM tv_accounts WHERE owner=?)':'')).run(...params);
    }
  }
  function assign(uid,role,grants,selected,enabled,suggested){
    db.prepare(`INSERT INTO family_roles VALUES(?,?,?) ON CONFLICT(uid)
      DO UPDATE SET role=excluded.role,grants=excluded.grants`).run(uid,role,JSON.stringify(grants));
    db.prepare(`INSERT INTO family_accounts VALUES(?,?,?,?,?) ON CONFLICT(uid) DO UPDATE SET
      enabled=excluded.enabled,platforms=excluded.platforms,adult_platforms=excluded.adult_platforms,
      password_suggested=excluded.password_suggested`).run(uid,Number(enabled),
        JSON.stringify(selected.map(s=>s.id)),JSON.stringify(selected.filter(s=>s.adult).map(s=>s.id)),Number(suggested));
  }
  function automaticOwners(allowed){
    const found=new Set();
    if(!exists('subscriptions'))return found;
    const rows=db.prepare(`SELECT owner,source,options,state FROM subscriptions
      WHERE owner>0 AND trim(vod_id)<>'' AND trim(revision)<>'' AND (${subscriptionActiveSQL})=1`);
    for(const row of rows.iterate()){
      if(!allowed.some(s=>s.id===row.source))continue;
      let prefs,state;
      try{prefs=JSON.parse(row.options);state=JSON.parse(row.state);}catch{continue;}
      if(!state||typeof state!=='object'||Array.isArray(state)||!prefs||typeof prefs!=='object'||Array.isArray(prefs)||
          prefs.enabled!==undefined&&prefs.enabled!==true||prefs.delivery===null||!allowsDelivery({...prefs,enabled:true}))continue;
      if(prefs.autoUpdate===true||prefs.fillMissing===true||prefs.retryFailed===true||prefs.mergeOnFinish===true||
          row.source==='hongguo'&&prefs.autoSeasons===true)found.add(row.owner);
    }
    return found;
  }
  // family_primary 和成员授权一次提交。再次启动只核对主管理员，不重新分配权限或撤权。
  const primaryUid=atomic(()=>{
    db.exec(schema);
    const established=db.prepare('SELECT uid FROM family_primary WHERE id=1').get();
    const configured=db.prepare('SELECT enabled FROM family_state WHERE id=1').get().enabled===1;
    if(established){
      if(!configured||!db.prepare(`SELECT 1 FROM family_roles JOIN family_accounts USING(uid)
           WHERE uid=? AND role='admin' AND enabled=1`).get(established.uid))
        throw fail('PROTECTED','主管理员记录需要核对，请检查备份');
      return established.uid;
    }
    const ordinary=platforms().filter(p=>!p.adult);
    const automatic=automaticOwners(ordinary);
    const existing=db.prepare(`SELECT u.id,r.role,r.grants FROM users u
      LEFT JOIN family_roles r ON r.uid=u.id ORDER BY u.id`).all();
    let primary=existing.find(u=>u.role==='admin')?.id;
    if(!primary){
      const taken=db.prepare('SELECT 1 FROM users WHERE username=?');
      let name='admin',n=1;
      while(taken.get(name))name='admin_'+(++n);
      primary=users.createUser(name,'adminadmin').id;
      assign(primary,'admin',[],[],true,true);
    }
    for(const u of existing){
      // 原家庭模式下未授权的账号仍按访客处理，不因升级取得新的观看范围。
      const role=['admin','member','child','guest'].includes(u.role)?u.role:
        configured||u.role!=null?'guest':'member';
      const restricted=legacyMode==='restricted'&&role!=='admin';
      const grants=role==='member'?options.filter(k=>k==='subscribe'||stringList(u.grants).includes(k)||
        !configured&&k==='download'&&automatic.has(u.id)):[];
      assign(u.id,role,restricted?[]:grants,restricted||role==='guest'||role==='admin'?[]:ordinary,!restricted,false);
    }
    db.prepare('INSERT INTO family_primary VALUES(1,?)').run(primary);
    revoke();
    audit(0,'accounts-initialized',primary);
    return primary;
  });

  const revisionRow=db.prepare('SELECT revision FROM family_state WHERE id=1');
  const revision=()=>revisionRow.get().revision;
  const read=db.prepare(`SELECT u.id,u.username,r.role,r.grants,a.enabled,a.platforms,a.adult_platforms,a.password_suggested
    FROM family_accounts a JOIN family_roles r USING(uid) JOIN users u ON u.id=a.uid WHERE a.uid=?`);
  const record=uid=>validId(uid)?read.get(uid):undefined;
  const grantsFor=row=>{
    if(row?.role!=='member')return [];
    const selected=stringList(row.grants).filter(k=>options.includes(k));
    // 历史单项授权不能在升级时自动扩大成下载权限。
    return selected.includes('download')?selected:selected.filter(k=>k==='share');
  };
  function actionsFor(row,grants=grantsFor(row)){
    if(row?.enabled!==1)return [];
    if(row.role==='admin')return administrator;
    if(row.role==='member')return [...memberActions,...grants];
    return row.role==='child'?['watch','progress']:[];
  }
  // 片库可能逐条检查操作权限，只读身份行，不重复读取全部平台。
  const can=(uid,action)=>actionsFor(record(uid)).includes(action);
  const primary=uid=>uid===primaryUid&&can(uid,'admin');
  function describe(row,available){
    const role=row?.role||'guest',enabled=row?.enabled===1;
    const grants=grantsFor(row);
    const ids=stringList(row?.platforms),explicit=stringList(row?.adult_platforms);
    const selected=available.filter(s=>role==='admin'||(role==='member'||role==='child')&&ids.includes(s.id)&&
      (!s.adult||role==='member'&&explicit.includes(s.id)));
    return {role,grants,enabled,platforms:selected.map(s=>s.id),mustChangePassword:false,passwordSuggested:!!row?.password_suggested};
  }
  function members(){
    const list=platforms();
    return db.prepare('SELECT uid FROM family_accounts ORDER BY uid').all().map(({uid})=>{
      const row=record(uid);
      return {id:uid,username:row.username,...describe(row,list)};
    });
  }
  function profile(uid){
    const row=record(uid),out=describe(row,row?.enabled?currentPlatforms():[]);
    return {...out,actions:[...actionsFor(row,out.grants)]};
  }
  function canPlatform(uid,source){
    const row=record(uid);
    if(!row?.enabled||typeof source!=='string'||!source)return false;
    const current=sources.registry instanceof Map?sources.registry.get(source):null;
    const available=sources.registry instanceof Map?platformList([current]):platforms();
    return describe(row,available).platforms.includes(source);
  }
  function auth(token){
    if(typeof token!=='string'||!token)return null;
    const user=users.auth(token),row=user&&record(user.id);
    return row?.enabled?{...user,mustChangePassword:false,passwordSuggested:!!row.password_suggested}:null;
  }
  function valid(user){return validId(user?.id)&&auth(user.token)?.id===user.id;}
  // 与 HTTP 的 IP 限流配合，同一账号的失败次数不能通过换大小写或切换客户端绕开。
  const attempts=new Map();
  function limited(key,run){
    const stamp=now(),prior=attempts.get(key);
    if(prior&&prior.until>stamp&&prior.failures>=5){
      const error=fail('RATE_LIMITED','尝试过于频繁，请稍后再试');
      error.retryAfter=Math.ceil((prior.until-stamp)/1000);
      throw error;
    }
    try{
      const result=run();
      attempts.delete(key);
      return result;
    }catch(error){
      if(['UNAUTHORIZED','PROTECTED'].includes(error.code)){
        if(prior&&prior.until>stamp)prior.failures++;
        else{
          if(attempts.size>=2048)attempts.delete(attempts.keys().next().value);
          attempts.set(key,{failures:1,until:stamp+60000});
        }
      }
      throw error;
    }
  }
  function login(username,password){
    if(typeof username!=='string'||!username.trim()||username.trim().length>20||typeof password!=='string'||password.length>64)
      unauthorized();
    return limited('login:'+username.trim().toLowerCase(),()=>atomic(()=>{
      const result=users.login(username,password),row=record(result.user.id);
      if(!row?.enabled)unauthorized();
      return {...result,mustChangePassword:false,passwordSuggested:!!row.password_suggested};
    }));
  }
  function verify(user,password){
    if(!valid(user))return false;
    try{
      return limited('check:'+user.id,()=>{
        if(!users.verifyPassword(user.id,password))denied();
        return true;
      });
    }catch(e){
      if(e.code==='PROTECTED')return false;
      throw e;
    }
  }
  function password(user,body){
    return atomic(()=>{
      if(!verify(user,body?.currentPassword))throw fail('PROTECTED','当前密码不正确，请重新输入');
      if(body.newPassword===body.currentPassword)throw fail('BAD_INPUT','请设置与当前密码不同的新密码');
      const {id,username}=auth(user.token);
      users.resetPassword(id,body.newPassword);
      revoke(id);
      db.prepare('UPDATE family_accounts SET password_suggested=0 WHERE uid=?').run(id);
      audit(id,'password',id);
      return {user:{id,username},token:users.issueToken(id),mustChangePassword:false,passwordSuggested:false};
    });
  }
  function change(user,body){
    return atomic(()=>{
      if(!valid(user)||record(user.id).role!=='admin')denied();
      if(!body||body.revision!==revision())throw fail('BAD_INPUT','账号资料已变化，请刷新后重新核对');
      const {action}=body,creating=action==='create';
      let uid=body.uid;
      const row=creating?null:record(uid);
      if(!creating&&(!row||row.role==='admin'))denied();
      if(creating||action==='update'){
        const role=body.role===undefined?row?.role:body.role;
        if(!['member','child'].includes(role))bad();
        if(!creating&&row.role!=='guest'&&row.role!==role)
          throw fail('PROTECTED','账号类型创建后不可修改');
        const available=platforms();
        const old=describe(row,available);
        const grants=body.grants===undefined?(old.role===role?old.grants:[]):body.grants;
        const ids=body.platforms===undefined?
          old.platforms.filter(id=>role==='member'||!available.find(s=>s.id===id).adult):body.platforms;
        if(!Array.isArray(grants)||!Array.isArray(ids)||role!=='member'&&grants.length||
           grants.some(k=>!options.includes(k))||ids.some(id=>!available.some(s=>s.id===id)))bad();
        if(!grants.includes('download')&&grants.some(k=>['subscribe','tasks','files'].includes(k)))bad();
        const selected=available.filter(s=>ids.includes(s.id));
        // 关掉页面的成人显示不会改变成员既有的分级授权。切为儿童时永不承接这些平台。
        const hidden=role==='member'&&row?.role==='member'&&body.adult!==true?stringList(row.adult_platforms):[];
        if(selected.some(s=>s.adult&&(role==='child'||body.adult!==true&&!hidden.includes(s.id))))denied();
        for(const id of hidden)if(!ids.includes(id)&&!available.some(s=>s.id===id&&!s.adult))selected.push({id,adult:true});
        // 修改其他平台时保留已归档的历史授权，不向新账号授予，也不接受客户端新增。
        for(const id of stringList(row?.platforms).filter(isArchivedSource)){
          if(!selected.some(s=>s.id===id))selected.push({id,adult:stringList(row.adult_platforms).includes(id)});
        }
        if(creating){
          if(typeof body.username!=='string'||typeof body.password!=='string')bad();
          uid=users.createUser(body.username,body.password).id;
        }
        assign(uid,role,[...new Set(grants)],selected,creating||row.enabled===1,creating||!!row.password_suggested);
      }else if(action==='reset'){
        users.resetPassword(uid,body.password);
        db.prepare('UPDATE family_accounts SET password_suggested=1 WHERE uid=?').run(uid);
      }else if(action==='enable'||action==='disable'){
        db.prepare('UPDATE family_accounts SET enabled=? WHERE uid=?').run(Number(action==='enable'),uid);
      }else bad();
      if(!creating)revoke(uid);
      audit(user.id,'account-'+action,uid);
      return {uid,revision:revision()};
    });
  }
  return {login,auth,verify,password,profile,members,platforms,can,canPlatform,revision,change,primary,primaryId:()=>primaryUid};
}
