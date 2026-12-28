import test from 'node:test';
import assert from 'node:assert/strict';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {mkdtempSync,rmSync} from 'node:fs';
import {openDb} from '../db.mjs';
import {UserStore} from '../users.mjs';
import {createFamily} from '../permissions.mjs';
import {createPlaySessions} from '../play-sessions.mjs';
import {createTelevision} from '../television.mjs';
import {createServer} from '../http.mjs';
const origin='hongguo',site='local-test-only';
const create=(name,platforms=[origin],sync=false)=>({action:'create',name,avatar:6,platforms,sync,pin:'003412'});
function setup(t,gate=true){
  const root=mkdtempSync(path.join(tmpdir(),'aikan-tv-'));
  const db=openDb(root),users=new UserStore(db);
  db.exec("INSERT INTO users VALUES(1,'owner1','','',1),(2,'owner2','','',1)");
  const owner=users.auth(users.issueToken(1)),other=users.auth(users.issueToken(2));
  let at=Date.now(),localReady=true;
  const platforms=[{id:origin,name:'红果短剧'},{id:'hema',name:'河马剧场'},{id:'huangguo',name:'黄果'}];
  const tasks=platforms.map(({id:source,name},i)=>({id:'dl-tv'+i+'-123456',source,seriesId:'101',title:name+'剧',
    library:{season:1,groupId:source},episodes:[{epId:'ep1',file:'E01.mp4',bytes:256,status:'done',index:0}]}));
  const shelves=tasks.map(t=>({...t,ready:1,season:1,privateField:'manualNote',merged:{dir:'/private/'},episodes:[{get id(){return t.episodes[0].epId;},number:1,status:'ready',file:'/api/downloads/'+t.id+'/episodes/0'}],cover:'/api/offline/poster/'+t.id}));
  const calls=[];
  const media=(_,res)=>{res.writeHead(200,{'content-type':'video/mp4'});res.end('local');};
  const downloads={shelfTasks:()=>tasks,servePoster:media,serveFile:media,async localEpisodes(s,id){
    return {source:s,id,items:localReady?[{id:tasks.find(t=>t.source===s).episodes[0].epId,file:'/api/downloads/'+tasks.find(t=>t.source===s).id+'/episodes/0',width:1080,height:1920}]:[]};
  }};
  const sources={list:()=>({sources:platforms}),get:s=>platforms.find(p=>p.id===s)};
  const sample=(source,id='101')=>({source,id,title:source+'剧',totalEpisodes:3,season:1,cover:'https://invalid.example/private?token=hidden'});
  const catalog={home:async source=>({items:[sample(source)]}),searchTitles:async source=>({items:[sample(source)]}),
    detail:async(s,id)=>({...sample(s,id),lines:[{flag:'main',episodes:[{id:'ep1',name:'第 1 集'},{id:'ep3',name:'第 3 集'}]}]}),
    async play(s,p){calls.push([s,p.id]);return {type:'hls',url:'/api/huolong/01234567-89ab-cdef-0123-456789abcdef/index.m3u8'};}};
  const offline={list:async()=>({items:shelves,settings:{private:true}}),action:async(uid,op,body,_,guard)=>{
    const update=()=>{calls.push([uid,op,body.pos]);return {ok:true};};
    return guard?guard(update):update();
  }};
  const deps={db,users,downloads,offline,catalog,sources,now:()=>at};
  const family=createFamily(deps),playSessions=createPlaySessions(db,()=>at);
  const television=createTelevision({...deps,family,playSessions});
  const server=createServer({...deps,television,family,playSessions,webDir:root,token:site,siteAccess:{enabled:gate}});
  t.after(async()=>{server.closeAllConnections();if(server.listening)await new Promise(r=>server.close(r));db.close();rmSync(root,{recursive:true,force:true});});
  async function req(u,route,body,method=body?'POST':'GET',master=u===owner||u===other){
    if(!server.listening)await new Promise(ok=>server.listen(0,'127.0.0.1',ok));
    const res=await fetch('http://127.0.0.1:'+server.address().port+(route.startsWith('/')?route:'/api/'+route),{
      method,headers:{'content-type':'application/json',...(u&&{'x-auth-token':u.token}),...(master&&{authorization:'Bearer '+site})},
      body:body&&JSON.stringify(body)});
    const text=await res.text();
    return {headers:res.headers,text,...(text.startsWith('{')?JSON.parse(text):{}),code:res.status};
  }
  const account=async(name='客厅',platforms,sync=false)=>{
    const saved=await req(owner,'me/tv-accounts',create(name,platforms,sync));
    assert.equal(saved.code,200,saved.text);
    const row=saved.items.find(r=>r.name===name);
    const auth=await req(null,'tv/login',{id:row.id,pin:'003412'});
    assert.ok(auth.token);return {...auth,id:row.id};
  };
  return {req,account,db,family,owner,other,catalog,sources,users,calls,tasks,advance:n=>at+=n,noLocal:()=>localReady=false};
}

test('TV 选头像和六位 PIN 登录。站点开启验证时无须输长口令，管理端必须验证个人归属',async t=>{
  const {req,owner,other,db,account}=setup(t);
  for(const pin of ['','0000','abcdef','1234567',123456]){
    assert.equal((await req(owner,'me/tv-accounts',{...create('书房'),pin})).code,400);
  }
  const a=await account();
  assert.ok(a.user.id<0&&a.token.startsWith('tv_'));
  const picker=await req(null,'tv/accounts');
  assert.equal(picker.code,200);
  assert.deepEqual(picker.items,[{id:a.id,name:'客厅',avatar:6}]);
  assert.doesNotMatch(picker.text,/owner|003412|hongguo|sync|token/);
  assert.equal((await req(other,'me/tv-accounts')).items.length,0);
  assert.equal((await req(other,'me/tv-accounts',{action:'disable',id:a.id})).code,403);
  assert.equal((await req(a,'settings/token',{enabled:false})).code,403);
  assert.equal((await req(a,'auth/me')).code,403);
  assert.equal((await req(a,'me/tv-accounts')).code,403);
  assert.equal((await req(a,'tv/me')).user.username,'客厅');
  assert.equal((await req(null,'offline')).code,401);
  assert.ok(!JSON.stringify(db.prepare('SELECT * FROM tv_accounts').all()).includes('003412'));
  assert.equal((await req(owner,'me/tv-accounts',{action:'disable',id:a.id})).code,200);
  assert.deepEqual((await req(null,'tv/accounts')).items,[]);
  assert.equal((await req(a,'tv/me')).code,401);
});

test('TV PIN 输入错误有账号冷却，到时恢复，重置 PIN 撤销旧会话',async t=>{
  const {req,owner,account,advance}=setup(t,false);
  const a=await account();
  const login=pin=>req(null,'tv/login',{id:a.id,pin});
  for(let i=0;i<5;i++)assert.equal((await login('333333')).code,401);
  const blocked=await login('003412');
  assert.equal(blocked.code,429);assert.ok(Number(blocked.headers.get('retry-after'))>0);
  advance(901000);assert.ok((await login('003412')).token);
  assert.equal((await req(owner,'me/tv-accounts',{action:'pin',id:a.id,pin:'111999'})).code,200);
  assert.equal((await req(a,'tv/me')).code,401);
  assert.ok((await login('111999')).token);
});

test('TV 按平台控制首页、搜索、详情、原画、海报和旧清单。同号不替代缺集，本地优先',async t=>{
  const {req,account,calls,owner,noLocal}=setup(t);
  const a=await account();
  assert.deepEqual(a.permissions.platforms.map(x=>x.id),['hongguo']);
  assert.deepEqual((await req(a,'offline?view=shelf')).items.map(r=>r.source),[origin]);
  for(const route of ['tv/home?source=hema','tv/search?q=a&source=hema','tv/detail?source=hema&id=101',
    'offline/poster/dl-tv1-123456','downloads/dl-tv1-123456/episodes/0','downloads/dl-tv1-123456/episodes/0/hls/720/0.ts',
    'media?u=x','me/history/hongguo/1','downloads','subscriptions']){
    assert.equal((await req(a,route)).code,403,route);
  }
  const home=await req(a,'tv/home?source=hongguo');
  assert.equal(home.items[0].title,'hongguo剧');assert.doesNotMatch(home.text,/invalid.example|hidden/);
  assert.ok(home.items[0].cover.startsWith('/api/tv/asset/'));
  const detail=await req(a,'tv/detail?source=hongguo&id=101');
  assert.deepEqual(detail.episodes.map(e=>e.number),[1,3]);
  const play=episodeId=>req(a,'tv/play',{source:origin,id:'101',episodeId});
  assert.equal((await play('ep2')).code,404);
  assert.equal((await play('ep1')).local,true);
  assert.deepEqual(calls,[]);
  noLocal();const online=await play('ep1');assert.equal(online.type,'hls');
  assert.match(online.url,/^\/api\/tv\/asset\//);
  assert.deepEqual(calls,[[origin,'ep1']]);
  await req(owner,'me/tv-accounts',{action:'update',id:a.id,name:'客厅',avatar:1,platforms:['hema']});
  for(const route of [online.url,home.items[0].cover,'offline/poster/dl-tv0-123456','downloads/dl-tv0-123456/episodes/0',
    'tv/home?source=hongguo'])assert.equal((await req(a,route)).code,403,route);
  assert.deepEqual((await req(a,'offline?view=shelf')).items.map(r=>r.source),['hema']);
});

test('TV 分类、榜单和推荐沿用电视会话，收起成年内容及授权变动后丢弃在途结果',async t=>{
  const {req,owner,account,catalog}=setup(t);
  const a=await account();
  const grant=platforms=>req(owner,'me/tv-accounts',{action:'update',id:a.id,name:'客厅',avatar:1,adult:true,platforms});
  const classes=[{id:'rank_hot',name:'热播榜',group:'rank'}];
  catalog.home=async source=>({source,classes,recommendTid:'rank_hot',items:[]});
  catalog.category=async(source,tid,page)=>({source,tid,items:[{id:'3',title:'榜单作品',rank:page+1}]});
  catalog.recommend=async(page,source)=>({source,items:[{id:'4',title:'综合推荐'}]});
  const chart='tv/category?tid=rank_hot&page=2&source=';
  assert.equal((await req(a,chart+origin)).items[0].rank,3);
  assert.equal((await req(a,'tv/recommend?source='+origin)).items[0].title,'综合推荐');
  assert.equal((await req(a,chart+'hema')).code,403);
  assert.equal((await req(a,'tv/recommend?source=hema')).code,403);
  assert.equal((await req(a,'category?tid=rank_hot&source='+origin)).code,403);
  assert.equal((await grant([origin,'huangguo'])).code,200);
  assert.equal((await req(a,chart+'huangguo&adult=1')).code,403);
  await req(a,'tv/me?adult=1');
  assert.equal((await req(a,chart+'huangguo&adult=1')).code,200);
  catalog.category=async source=>{
    await req(a,'tv/me');
    return {source,items:[{id:'5',title:'过期目录'}]};
  };
  const hidden=await req(a,chart+'huangguo&adult=1');
  assert.equal(hidden.code,403);
  assert.doesNotMatch(hidden.text,/过期目录/);
  catalog.recommend=async(page,source)=>{
    await grant(['hema']);
    return {source,items:[{id:'6',title:'旧推荐'}]};
  };
  const changed=await req(a,'tv/recommend?source='+origin);
  assert.equal(changed.code,503);
  assert.doesNotMatch(changed.text,/旧推荐/);
  assert.equal((await req(a,chart+origin)).code,403);
});

test('TV 默认独立、可选同步双向续播，记录受平台过滤，十秒内及迟到上报无效',async t=>{
  const {req,owner,account,users}=setup(t);
  const a=await account(),b=await account('卧室',[origin],true);
  const payload={source:origin,id:'101',episodeId:'ep1',title:'同剧',device:'tv'};
  users.putHistory(owner.id,{source:'hema',id:'101',title:'不共享',episodeId:'ep1',pos:20,dur:60});
  const open=async u=>{const {session,version}=await req(u,'me/play-sessions',payload);assert.ok(session);return {session,version};};
  const save=(u,session,pos,seq,watchedMs=12000)=>req(u,'me/history',{...payload,pos,dur:180,watchedMs,play:{...session,seq,active:true}},'PUT');
  const h=async u=>(await req(u,'me/history')).items;
  const x=await open(a);assert.equal((await save(a,x,30,1,10000)).ignored,true);
  await save(a,x,50,2);assert.equal((await h(a))[0].pos,50);
  assert.equal((await h(owner)).length,1);assert.deepEqual(await h(b),[]);
  const y=await open(b);await save(b,y,80,1);
  assert.equal((await h(owner)).filter(v=>v.source===origin)[0].pos,80);
  const z=await open(owner);await save(owner,z,120,1);
  assert.equal((await h(b))[0].pos,120);
  assert.equal((await save(b,y,85,2)).ignored,true);
  assert.equal((await h(a))[0].pos,50);
  assert.equal((await req(b,'me/history',null,'DELETE')).code,403);
});

test('TV 仅发布剧目播放必需字段，地址型分集标识在在线播放和本地命中之间保持一致',async t=>{
  const {req,account,catalog,tasks,owner}=setup(t);
  const a=await account('书桌',[origin],true);
  const raw='https://media.invalid/file.mp4?session=test-secret';
  const first=tasks[0].episodes[0];first.epId=raw;
  catalog.detail=async(s,id)=>({id,source:s,title:'剧',lines:[{episodes:[{id:raw,name:'第 1 集'}]}]});
  const shelf=await req(a,'offline?view=season&source=hongguo&seriesId=101');
  const detail=await req(a,'tv/detail?source=hongguo&id=101');
  assert.equal(detail.code,200);
  assert.doesNotMatch(shelf.text+detail.text,/test-secret|privateField|\/private\/|manualNote/);
  const episodeId=detail.episodes[0].id;
  assert.ok(episodeId.startsWith('tvref-'));
  const start={source:origin,id:'101',episodeId};
  const shot=await req(a,'tv/play',start);
  assert.equal(shot.local,true);
  const {session,version}=await req(a,'me/play-sessions',start);
  const result=await req(a,'me/history',{...start,pos:15,dur:60,watchedMs:12200,play:{session,version,seq:1,active:true}},'PUT');
  assert.equal(result.code,200);
  assert.equal((await req(owner,'me/history')).items[0].episodeId,episodeId);
  const history=await req(a,'me/history');
  assert.doesNotMatch(history.text,/test-secret/);
  assert.equal(history.items[0].episodeId,episodeId);
});
test('电视账号按授权控制成年平台，网页关闭展示时修改普通授权不删原授予；切换和撤销隔离',async t=>{
  const {req,account,owner}=setup(t);
  const a=await account();
  const row=(await req(owner,'me/tv-accounts',{action:'update',id:a.id,name:'客厅',avatar:2,adult:true,platforms:['huangguo',origin]})).items[0];
  assert.deepEqual(row.platforms,['huangguo',origin]);
  const edit=await req(owner,'me/tv-accounts',{action:'update',id:a.id,name:'客厅',avatar:1,platforms:['hema']});
  assert.deepEqual(edit.items[0].platforms,['hema']);
  assert.doesNotMatch(edit.text,/huangguo/);
  assert.equal((await req(a,'tv/home?source=huangguo&adult=1')).code,403);
  assert.equal((await req(a,'tv/me?adult=1')).permissions.platforms.length,2);
  assert.equal((await req(a,'tv/home?source=huangguo&adult=1')).code,200);
  assert.equal((await req(a,'offline?view=shelf')).items.length,2);
  assert.equal((await req(a,'tv/me')).permissions.platforms.length,1);
  assert.equal((await req(a,'offline?view=shelf')).items.length,1);
  assert.equal((await req(a,'tv/home?source=huangguo&adult=1')).code,403);
  assert.equal((await req(owner,'me/tv-accounts',{action:'revoke',id:a.id})).code,200);
  assert.equal((await req(a,'tv/me')).code,401);
});

test('电视登录与网页分开限流，冷却和错误不会清除其他设备的观看进度',async t=>{
  const {req,owner,account}=setup(t);
  await account();
  for(let i=0;i<9;i++)assert.equal((await req(null,'tv/login',{})).code,400);
  assert.equal((await req(null,'tv/login',{})).code,429);
  assert.equal((await req(owner,'me/tv-accounts')).code,200);
});

test('TV 多个个人用户互不撤销。拥有者删除时一并收回电视会话和独立标记',async t=>{
  const {db,req,owner,other,account}=setup(t);
  const a=await account();
  await req(other,'me/tv-accounts',create('乙'));
  assert.equal((await req(null,'tv/accounts')).items.length,2);
  db.prepare('DELETE FROM users WHERE id=?').run(owner.id);
  assert.equal((await req(a,'tv/me')).code,401);
  assert.deepEqual((await req(null,'tv/accounts')).items.map(r=>r.name),['乙']);
});

test('登录版电视只读创建者的个人片库，权限撤回立即移除入口，未授权同集继续走在线',async t=>{
  const {req,owner,account,calls,family,tasks,users}=setup(t);
  const owned=new Set();
  let enabled=false;
  family.accountsRequired=true;
  family.localAccess=uid=>enabled&&uid===owner.id;
  family.localScope=uid=>{
    assert.equal(uid,owner.id);
    const allowed=new Set(owned);
    return (s,id)=>allowed.has(s+'|'+id);
  };
  const a=await account('客厅',[origin],true);
  assert.equal(a.permissions.local,false);
  assert.deepEqual(a.permissions.localSources,[]);
  const title={source:origin,id:'101',episodeId:'ep1'};
  const play=()=>req(a,'tv/play',title);
  const files=['offline/poster/dl-tv0-123456','downloads/dl-tv0-123456/episodes/0',
    'downloads/dl-tv0-123456/episodes/0/hls/720/0.ts','downloads/dl-tv0-123456/episodes/0/preview.jpg'];
  for(const path of ['offline?view=shelf','offline?view=season&source=hongguo&seriesId=101',...files])
    assert.equal((await req(a,path)).code,403,path);
  assert.equal((await req(a,'offline/shelf',{})).code,403);
  assert.equal((await req(a,'offline/progress',{source:origin,seriesId:'101',id:'ep1'})).code,403);
  assert.equal((await play()).local,false);
  assert.equal((await req(owner,'tv/play',title)).local,false);
  assert.equal((await req(a,'tv/detail?source=hongguo&id=101')).code,200);
  assert.deepEqual(calls,[[origin,'ep1'],[origin,'ep1']]);
  enabled=true;
  assert.equal((await req(a,'tv/me')).permissions.local,true);
  assert.deepEqual((await req(a,'offline?view=shelf')).items,[]);
  assert.equal((await play()).local,false);
  owned.add('hema|101');
  assert.deepEqual((await req(a,'offline/shelf',{})).items,[]);
  owned.add('hongguo|101');
  const shelf=await req(a,'offline/shelf',{});
  assert.deepEqual(shelf.items.map(row=>row.source),[origin]);
  assert.equal(shelf.canManage,false);
  assert.equal((await play()).local,true);
  assert.equal((await req(owner,'tv/play',title)).local,true);
  assert.equal((await req(a,files[0])).code,200);
  for(const path of ['downloads','subscriptions','me/tv-accounts'])assert.equal((await req(a,path)).code,403);
  users.putHistory(owner.id,{...title,pos:40,dur:80,title:tasks[0].title,lineName:'本地播放'});
  users.putHistory(owner.id,{...title,id:'102',pos:42,dur:80,title:'线上',lineName:'在线播放'});
  assert.equal((await req(a,'me/history')).items.length,2);
  owned.delete('hongguo|101');
  assert.equal((await req(a,'offline?view=season&source=hongguo&seriesId=101')).code,403);
  for(const path of files)assert.equal((await req(a,path)).code,403,path);
  assert.equal((await play()).local,false);
  assert.deepEqual((await req(a,'me/history')).items.map(r=>r.id),['102']);
  assert.equal(users.listHistory(owner.id).length,2);
  enabled=false;
  assert.equal((await req(a,'tv/me')).permissions.local,false);
});
