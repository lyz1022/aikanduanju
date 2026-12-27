// A12/R10 · 与正式入口保持相同的登录、个人片库和原共享订阅归属。
// 只允许两个受控样本进程的临时数据根。不得从环境或现有安装取账号。
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import {createHash} from 'node:crypto';
import {UserStore} from '../users.mjs';
import {createAccountAccess} from '../account-access.mjs';
import {createFamily} from '../permissions.mjs';
import {importSharedProgress} from '../shared-progress.mjs';
import {createFollowCalendar} from '../follow-calendar.mjs';
import {createSubscriptions} from '../subscriptions.mjs';
import {createRecommend} from '../recommend.mjs';
import {createOffline} from '../offline.mjs';

export function accountDependencies({db,dataDir,catalog,provider,downloads,sources},key,phase){
  assert.match(path.basename(dataDir),/^aikan-(?:scale|traffic)-[A-Za-z0-9]{6}$/);
  assert.equal(fs.readFileSync(path.join(dataDir,'.isolated'),'utf8'),key);
  assert.equal(db.prepare('PRAGMA database_list').all().find(r=>r.name==='main').file,path.join(dataDir,'hongguo.db'));
  const opts={db,dataDir,catalog,provider,downloads,sources};
  // 老片库的共享记录须在第一次启动账号制前已存在，留给生产迁移流程接收。
  if(phase==='seed'){
    const subscriptions=createSubscriptions({...opts,canDownload:true});
    const offline=createOffline({...opts,canManage:true,policy:subscriptions.policy});
    subscriptions.setLibraryPolicy(offline.seasonProtection);
    return {...opts,subscriptions,offline};
  }
  sources.activeId='hongguo';
  sources.list=()=>({active:sources.activeId,sources:[...sources.values()]});
  const users=new UserStore(db);
  const access=createAccountAccess({db,users,sources});
  importSharedProgress(db,access.primaryId());
  const knownMature=k=>recommend.hasMatureKey(k);
  const family=createFamily({...opts,users,access,knownMature});
  const mayObserve=(uid,s)=>uid===0||family.can(uid,'subscribe')&&family.platform(uid,s);
  const mayQueue=(uid,s)=>uid===0||family.can(uid,'download')&&mayObserve(uid,s);
  const subscriptionUid=uid=>access.primary(uid)?0:uid;
  const followLog=createFollowCalendar({db});
  const subscriptions=createSubscriptions({...opts,followLog,mayQueue,mayObserve,canDownload:true,knownMature});
  const offline=createOffline({...opts,canManage:true,primaryId:access.primaryId(),knownMature,
    policy:(uid,...args)=>subscriptions.policy(subscriptionUid(uid),...args),
    releasePolicy:(uid,...args)=>subscriptions.releasePolicy(subscriptionUid(uid),...args),
    notifyRelease:subscriptions.notifyRelease});
  subscriptions.setLibraryPolicy(offline.seasonProtection);
  const recommend=createRecommend({...opts,users,localScope:family.localScope,allowed:family.allowed});
  return {...opts,users,access,family,recommend,subscriptions,offline,followLog,version:'2.4.0'};
}
export async function loginLab(opts,info,restricted=false,requestLogin){
  const {access,family,db,sources}=opts;
  await family.library.ready;
  const primary=access.primaryId();
  assert.equal(db.prepare('SELECT uid FROM account_library_import WHERE id=1').get().uid,primary);
  assert.equal(db.prepare('SELECT uid FROM shared_progress_import WHERE id=1').get().uid,primary);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM offline_seen WHERE user_id=?').get(primary).n,info.seasons);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM account_library WHERE uid=? AND visible=1 AND source=?').get(primary,'hongguo').n,info.seasons);
  const login=(username,password)=>requestLogin?requestLogin({username,password}):access.login(username,password);
  const owner=await login('admin','adminadmin');
  const user=access.auth(owner.token);
  assert.equal(user.id,primary);
  assert(family.can(primary,'download')&&family.can(primary,'subscribe')&&family.can(primary,'tasks'));
  for(const id of sources.keys())assert(family.platform(primary,id));
  let member;
  if(restricted){
    const username='bench_limited',password='only-for-this-test';
    if(!db.prepare('SELECT id FROM users WHERE username=?').get(username)){
      access.change(user,{action:'create',revision:access.revision(),role:'member',platforms:['hongguo'],grants:[],username,password});
    }
    member=await login(username,password);
    assert(!family.can(member.user.id,'download')&&!family.can(member.user.id,'subscribe')&&!family.can(member.user.id,'tasks'));
  }
  return {owner:owner.token,limited:member?.token};
}

export function stampLab(){
  const hash=name=>createHash('sha256').update(fs.readFileSync(new URL(name,import.meta.url))).digest('hex');
  return {mode:'accounts',actor:'primary',routes:['shelf','tasks','subscriptions','groups','delta'],
    hashes:Object.fromEntries(['./scale-accounts.mjs','../account-access.mjs','../permissions.mjs','../account-library.mjs','../http.mjs',
      '../offline.mjs','../db.mjs','../subscriptions.mjs','../downloads.mjs'].map(name=>[name,hash(name)]))};
}
