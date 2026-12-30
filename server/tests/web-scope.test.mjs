import test from 'node:test';
import assert from 'node:assert/strict';
import {openDb} from '../db.mjs';
import {UserStore} from '../users.mjs';
import {createServer} from '../http.mjs';
import {createFamily} from '../permissions.mjs';
import {createAccountAccess} from '../account-access.mjs';
import {importSharedProgress} from '../shared-progress.mjs';
import {createTelevision} from '../television.mjs';
import {createPlaySessions} from '../play-sessions.mjs';
import {randomUUID} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';

const platform='lab-live';
const video='/api/huolong/01234567-89ab-cdef-0123-456789abcdef/index.m3u8';
async function fixture(t,{httpLogin=true}={}){
  const dir=await mkdtemp(path.join(tmpdir(),'web-auth-'));
  const db=openDb(dir),users=new UserStore(db),worker=randomUUID();
  const registry=new Map([['hongguo',{id:'hongguo',name:'红果短剧'}],[platform,{id:platform,name:'小剧场'}]]);
  const sources={registry,activeId:'hongguo',list:()=>({active:'hongguo',sources:[...registry.values()]}),get:id=>registry.get(id)};
  const tasks=[platform,'hongguo'].map((source,i)=>({source,id:'dl-s'+i+'-abcdef',seriesId:'1',episodes:[],title:source}));
  const downloads={storageBudget:async()=>({volumes:[]}),shelfTasks:()=>tasks,unhide:id=>tasks.find(t=>t.id===id),list:()=>({tasks,dir:'/private'}),servePoster:(_,res)=>res.end('poster'),
    serveFile:(_,res)=>res.end('local'),localEpisodes:(source,id)=>({source,id,items:[]})};
  const offline={pin:(uid,b,known,permit)=>({ok:permit(b.source,b.seriesId),uid}),action:(uid,op)=>({ok:op==='repair'}),list:()=>({items:tasks,storage:{free:123},settings:{dir:'private'},canManage:true}),
    calendar:()=>({total:1,checked:1,successful:1,items:[{source:'hongguo',seriesId:'1'}]})};
  const catalog={home:async source=>({items:[{source,id:'1',title:registry.get(source).name}]}),
    detail:async(source,id)=>({source,id,title:'剧目',lines:[{flag:'main',episodes:[{id:'ep1',name:'第1集'}]}]}),
    play:async(s,o)=>({url:video,type:'hls',direct:o.direct,quality:{options:[{url:video,hls:true,key:'auto'}]}}),
    searchAll:async(q,page,flags,eligible)=>({items:[...registry.keys()].filter(eligible).map(source=>({source,id:'1'}))}),
    playFallback:async(s,{eligible})=>({candidates:[...registry.keys()].filter(x=>s!==x&&eligible(x))})};
  const subscriptions={list:async uid=>tasks.map(t=>({owner:uid,source:t.source,id:t.seriesId}))};
  const deps={users,db,downloads,sources,offline,catalog,subscriptions};
  const access=createAccountAccess(deps);
  const family=createFamily({...deps,access});
  const television=createTelevision({...deps,family,playSessions:createPlaySessions(db)});
  const server=createServer({...deps,family,access,television,token:worker,webDir:dir});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));db.close();await rm(dir,{recursive:true,force:true});});
  async function request(token,p,body,headers={}){
    const res=await fetch('http://127.0.0.1:'+server.address().port+p,{method:body?'POST':'GET',headers:{
      'content-type':'application/json',...(token&&{'x-auth-token':token}),...headers},body:body&&JSON.stringify(body)});
    const text=await res.text();
    return {...(res.headers.get('content-type')?.includes('application/json')?JSON.parse(text):{text}),
      code:res.status,cookie:res.headers.get('set-cookie')?.split(';')[0]};
  }
  const admin=await request(null,'/api/auth/login',{username:'admin',password:'adminadmin'});
  assert.equal(admin.primary,true);
  assert.equal(admin.passwordSuggested,true);
  const manage=body=>request(admin.token,'/api/accounts',{...body,revision:access.revision()});
  const password=randomUUID();
  const added=await manage({action:'create',role:'member',username:'testmember',password,platforms:[platform],grants:['download','tasks','files','subscribe']});
  assert.equal(added.code,200);
  const member=httpLogin?await request(null,'/api/auth/login',{username:'testmember',password}):access.login('testmember',password);
  if(httpLogin)assert.equal(member.code,200);
  assert(member.token);
  await family.library.ready;
  // 分别把两条合成任务分给管理员和测试成员，平台授权本身不等于拥有片库。
  db.prepare('DELETE FROM account_library WHERE source=? AND uid=?').run(platform,admin.user.id);
  family.claimLocal(member.user.id,platform,'1');
  return {request,admin,member,manage,access,registry,worker,catalog,db,sources};
}

async function checkPinScope({request,db,admin,member}){
  const path='/api/offline/pin',body={source:platform,seriesId:'1',groupId:'group',pinned:true,adult:false};
  assert.equal((await request(null,path,body)).code,401);
  assert.equal((await request(admin.token,path,body)).code,403);
  assert.equal((await request(member.token,path,{...body,source:'hongguo'})).code,403);
  db.prepare('INSERT INTO account_library VALUES(?,?,?,1)').run(admin.user.id,platform,'1');
  for(const owner of [admin,member]){
    const result=await request(owner.token,path,{...body,uid:99});
    assert.equal(result.code,200);
    assert.equal(result.uid,owner.user.id);
    assert.equal(result.ok,true);
  }
}

test('账号制无匿名浏览和旧口令入口，主管理员管理共享记录，成员本地和在线范围一致',async t=>{
  const f=await fixture(t),{request,admin,member,worker}=f;
  await t.test('只有主管理员可以读写来源管理配置，成员不能通过旧接口或指定平台绕开',()=>checkHubScope(f));
  const health=await request(null,'/health');
  assert.equal(health.accountsRequired,true);
  assert.equal(health.tokenSwitchAvailable,false);
  for(const p of ['/api/sources','/api/accounts','/api/offline','/api/tv/me','/api/subscriptions','/api/me/history'])
    assert.equal((await request(null,p,undefined,{authorization:'Bearer '+worker})).code,401,p);
  assert.equal((await request(admin.token,'/api/settings/token',{enabled:false})).code,403);
  assert.equal((await request(admin.token,'/api/auth/register',{})).code,403);
  assert.equal((await request(admin.token,'/api/family',{action:'disable'})).code,403);
  const a=await request(admin.token,'/api/subscriptions');
  assert.deepEqual(a.items.map(v=>v.owner),[0,0]);
  const ask=(path,body)=>request(member.token,'/api/'+path,body);
  for(const p of ['accounts','home?source=hongguo','detail?source=hongguo&id=1','play?source=hongguo&id=1',
    'offline/poster/dl-s1-abcdef','downloads/dl-s1-abcdef/episodes/0','downloads/dl-s1-abcdef','subscriptions?source=hongguo'])
    assert.equal((await ask(p)).code,403,p);
  assert.equal((await ask('me/favorites',{source:'hongguo',id:'1'})).code,403);
  assert.equal((await ask('subscriptions/check',{source:'hongguo',id:'1'})).code,403);
  assert.equal((await ask('downloads/dl-s0-abcdef/episodes/0')).text,'local');
  assert.equal((await ask('offline/calendar')).total,0);
  assert.deepEqual((await ask('offline')).items.map(v=>v.source),[platform]);
  assert.deepEqual((await ask('downloads')).tasks.map(v=>v.source),[platform]);
  assert.deepEqual((await ask('sources')).sources.map(v=>v.id),[platform]);
  assert.deepEqual((await ask('search?q=剧&all=1')).items.map(v=>v.source),[platform]);
  assert.deepEqual((await ask('play/fallback?source='+platform+'&id=1')).candidates,[]);
  const sub=await ask('subscriptions');
  assert.deepEqual(sub.items.map(v=>v.owner),[member.user.id]);
  await t.test('置顶只允许操作本人片库，共用视频与越权来源',()=>checkPinScope(f));
});

test('Docker 更新目录和授权立即作用于原电视登录，停用源不再签发图片、目录和播放',async t=>{
  const {request,member,registry,manage}=await fixture(t);
  const def={name:'客厅',action:'create',avatar:19,sync:false,pin:'123450',platforms:[platform]};
  assert.equal((await request(member.token,'/api/me/tv-accounts',{...def,platforms:['hongguo']})).code,403);
  const r=await request(member.token,'/api/me/tv-accounts',def);
  assert.equal(r.code,200);
  const info=await request(null,'/api/tv/login',{id:r.items[0].id,pin:def.pin});
  const tv=(p,b)=>request(info.token,'/api/tv/'+p,b);
  assert.deepEqual((await tv('me')).permissions.localSources,[platform]);
  const first=await tv('home?source='+platform);
  assert.equal(first.items[0].title,'小剧场');
  const poster=first.items[0].cover;
  assert.match(poster,/^\/api\/tv\/asset\//);
  registry.set(platform,{id:platform,name:'新频道名'});
  assert.equal((await tv('me')).permissions.platforms[0].name,'新频道名');
  assert.equal((await tv('home?source='+platform)).items[0].title,'新频道名');
  registry.delete(platform);
  assert.deepEqual((await tv('me')).permissions.platforms,[]);
  assert.equal((await tv('home?source='+platform)).code,403);
  assert.equal((await request(info.token,poster)).code,403);
  assert.equal((await request(info.token,'/api/downloads/dl-s0-abcdef/episodes/0')).code,403);
  registry.set(platform,{id:platform,name:'频道恢复'});
  assert.equal((await tv('me')).permissions.platforms[0].name,'频道恢复');
  await manage({action:'update',uid:member.user.id,platforms:['hongguo']});
  assert.equal((await tv('me')).code,401);
});

test('成员播放与清单用短期同站票据，不泄露直链，撤权后媒体立即失效',async t=>{
  const {request,member,admin,manage,sources,registry}=await fixture(t);
  registry.set('huolong',{id:'huolong',name:'合成媒体',type:'native'});
  sources.runtime=()=>({playlist:()=> '#EXTM3U\n#EXTINF:2,\n0.ts\n#EXT-X-ENDLIST\n'});
  const play=await request(member.token,'/api/play?source='+platform+'&id=ep1&direct=1');
  assert.equal(play.direct,false);
  assert.match(play.url,/^\/api\/tv\/asset\//);
  assert.match(play.quality.options[0].url,/^\/api\/tv\/asset\//);
  assert.equal((await request(member.token,video)).code,403);
  assert.equal((await request(admin.token,play.url)).code,403);
  const local=await request(null,play.url,undefined,{cookie:member.cookie});
  assert.equal(local.code,200);
  assert.match(local.text,/\/api\/tv\/asset\/.+\.ts/);
  assert(!local.text.includes('/api/huolong'));
  assert.equal((await manage({action:'disable',uid:member.user.id})).code,200);
  assert.equal((await request(null,play.url,undefined,{cookie:member.cookie})).code,401);
});

test('旧版站点进度和跳过设置只导入一次，不改原记录，不在重启后恢复已清空的进度',async t=>{
  const {db,admin}=await fixture(t);
  db.exec(`CREATE TABLE IF NOT EXISTS offline_seen(user_id INTEGER,k TEXT,seen INTEGER,at INTEGER,pos REAL,dur REAL,PRIMARY KEY(user_id,k));
    CREATE TABLE IF NOT EXISTS offline_state(k TEXT PRIMARY KEY,value TEXT);
    INSERT INTO offline_seen VALUES(0,'ep1',0,5,13,61);
    INSERT INTO offline_state VALUES('["skip",0,"hongguo","1"]','{"skipStart":2}');`);
  const uid=admin.user.id;
  importSharedProgress(db,uid);
  assert.equal(db.prepare('SELECT pos FROM offline_seen WHERE user_id=?').get(uid).pos,13);
  const k=JSON.stringify(['skip',uid,'hongguo','1']);
  assert.equal(JSON.parse(db.prepare('SELECT value FROM offline_state WHERE k=?').get(k).value).skipStart,2);
  db.prepare('DELETE FROM offline_seen WHERE user_id=?').run(uid);
  importSharedProgress(db,uid);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM offline_seen WHERE user_id=?').get(uid).n,0);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM offline_seen WHERE user_id=0').get().n,1);
});

test('补集同时要求文件与下载，任务管理允许恢复本平台隐藏项，切换权限立即重查',async t=>{
  const {member,request,manage,access}=await fixture(t,{httpLogin:false});
  const uid=member.user.id;
  const ops=[
    ['/api/offline/repair',{source:platform,seriesId:'1',ids:['ep1']}],
    ['/api/downloads/dl-s0-abcdef/unhide',{}]
  ];
  for(const [route,body] of ops)assert.equal((await request(member.token,route,body)).code,200);
  const password=randomUUID();
  await manage({action:'reset',uid,password});
  for(const grants of [[],['download'],['download','files'],['download','tasks']]){
    assert.equal((await manage({action:'update',uid,grants,platforms:[platform]})).code,200);
    const m=access.login('testmember',password);
    const pin=await request(m.token,'/api/offline/pin',{source:platform,seriesId:'1',groupId:'group',pinned:true,adult:false});
    assert.equal(pin.code,grants.includes('download')?200:403);
    const [repair,unhide]=await Promise.all(ops.map(async([route,body])=>(await request(m.token,route,body)).code));
    assert.equal(repair,grants.includes('files')?200:403);
    const estimate=(source,operation)=>request(m.token,'/api/downloads/storage-budget',{source,id:'1',operation});
    assert.equal((await estimate(platform,'merge')).code,grants.includes('files')||grants.includes('download')?200:403);
    assert.equal((await estimate(platform,'download')).code,grants.includes('download')?200:403);
    assert.equal((await estimate('hongguo','merge')).code,403);
    assert.equal(unhide,grants.includes('tasks')?200:403);
    assert.equal((await request(m.token,'/api/downloads/dl-s1-abcdef/unhide',{})).code,403);
    assert.equal((await request(m.token,'/api/offline/repair',{source:'hongguo',seriesId:'1',ids:['ep1']})).code,403);
  }
});

async function checkHubScope({request,admin,member,sources}){
  let calls=0;
  sources.hub={execute:async()=>{calls++;return {ok:true}}};
  for(const account of [null,member.token]){
    for(const p of ["/api/sources/hub","/api/sources/check-updates","/api/sources/lab-live/auto-update"]){
      const reply=await request(account,p,{id:platform,action:"disable"});
      assert.ok([401,403].includes(reply.code));
    }
    assert.ok([401,403].includes((await request(account,"/api/sources?health=1")).code));
  }
  assert.equal(calls,0);
  assert.equal((await request(admin.token,"/api/sources/hub",{action:"check"})).code,200);
  assert.equal(calls,1);
  delete sources.hub;
}
