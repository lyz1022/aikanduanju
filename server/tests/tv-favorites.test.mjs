import test from 'node:test';
import assert from 'node:assert/strict';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {mkdtempSync,rmSync} from 'node:fs';
import {openDb} from '../db.mjs';
import {UserStore} from '../users.mjs';
import {createFamily} from '../permissions.mjs';
import {createTelevision} from '../television.mjs';
import {createServer} from '../http.mjs';
import {setup as accountsFixture} from './release24-acl-fixture.mjs';

const source='hongguo',site='tv-favorite-test-only',pin='005907';
const mark=(id,favorite=true)=>({source,id,favorite});
function setup(t){
  const root=mkdtempSync(join(tmpdir(),'aikan-tv-fav-'));
  const db=openDb(root),users=new UserStore(db);
  db.exec("INSERT INTO users VALUES(1,'owner1','','',1),(2,'owner2','','',1)");
  const owner=users.auth(users.issueToken(1)),other=users.auth(users.issueToken(2));
  const platforms=[{id:source,name:'红果短剧'},{id:'hema',name:'河马剧场'},{id:'huangguo',name:'黄果'}];
  const sources={list:()=>({sources:platforms}),get:id=>platforms.find(p=>p.id===id)};
  const calls=[],tasks=[],mature=new Set();
  const downloads={shelfTasks:()=>tasks,async localEpisodes(s,id){
    const task=tasks.find(t=>t.source===s&&t.seriesId===id);
    return {items:task?task.episodes.filter(e=>e.status==='done').map(e=>({
      id:e.epId,file:'/api/downloads/'+task.id+'/episodes/'+e.index})):[]};
  }};
  const catalog={
    async detail(s,id,options){
      calls.push(['detail',s,id,options]);
      return {source:s,id,title:'第 '+id+' 部',season:2,totalEpisodes:2,cover:'https://img.example/'+id+'.jpg',
        lines:[{flag:'main',episodes:[{id:'ep1',name:'第 1 集'},{id:'ep2',name:'第 2 集'}]}]};
    },
    async play(s,p){calls.push(['play',s,p.id]);return {type:'mp4',url:'/api/stream/valid'};}
  };
  const deps={db,users,downloads,offline:{},catalog,sources,knownMature:k=>mature.has(k)};
  const family=createFamily(deps),television=createTelevision({...deps,family});
  const server=createServer({...deps,television,family,webDir:root,token:site,siteAccess:{enabled:true}});
  t.after(async()=>{
    server.closeAllConnections();
    if(server.listening)await new Promise(resolve=>server.close(resolve));
    db.close();rmSync(root,{recursive:true,force:true});
  });
  async function request(actor,path,body,method=body?'POST':'GET'){
    if(!server.listening)await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    const res=await fetch('http://127.0.0.1:'+server.address().port+'/api/'+path,{
      method,headers:{'content-type':'application/json',...(actor&&{'x-auth-token':actor.token}),
        ...(actor===owner||actor===other?{authorization:'Bearer '+site}:{})},
      body:body&&JSON.stringify(body)});
    return {...await res.json(),code:res.status};
  }
  async function account(name,sync=true,user=owner,platforms=[source]){
    const result=await request(user,'me/tv-accounts',{action:'create',name,avatar:3,pin,platforms,sync,adult:true});
    assert.equal(result.code,200);
    const id=result.items.find(row=>row.name===name).id;
    const auth=await request(null,'tv/login',{id,pin});
    assert.equal(auth.code,200);
    return {...auth,id};
  }
  return {db,users,owner,other,family,catalog,request,account,calls,tasks,mature,deps};
}

test('同步成员收藏与创建者网页双向可见，拒绝代写素材，重复收藏不覆盖网页记录，下架也可取消',async t=>{
  const {request,account,owner,other,catalog,users,calls,tasks}=setup(t);
  const a=await account('客厅'),b=await account('书房',true,other);
  assert.equal(a.permissions.favorites,true);
  assert.equal((await request(a,'tv/me')).permissions.favorites,true);
  assert.equal((await request(owner,'tv/me')).permissions.favorites,false);
  assert.equal((await request(owner,'tv/favorites')).code,403);
  const web={source,id:'001',title:'网页原名',cover:'https://img.example/web.jpg',remarks:'原备注'};
  assert.equal((await request(owner,'me/favorites',web)).code,200);
  const before=users.listFavorites(owner.id);
  const fromWeb=(await request(a,'tv/favorites?adult=0')).items;
  assert.equal(fromWeb[0].title,web.title);
  assert.match(fromWeb[0].cover,/^\/api\/tv\/asset\//);
  assert.equal((await request(b,'tv/favorites')).items.length,0);
  assert.equal((await request(a,'tv/favorites',mark('001'))).code,200);
  assert.deepEqual(users.listFavorites(owner.id),before);
  assert.equal(calls.length,0);
  for(const input of [{...mark('002'),title:'改名'},{...mark('002'),cover:fromWeb[0].cover},
    {...mark('002'),owner:other.id},{...mark('002'),sync:false},mark('002','false'),mark('x'.repeat(129))]){
    assert.equal((await request(a,'tv/favorites',input)).code,400);
  }
  assert.deepEqual(await request(a,'tv/favorites',mark('002')),{code:200,ok:true,favorite:true});
  assert.deepEqual(calls,[['detail',source,'002',{metadataOnly:true,verifyIdentity:true}]]);
  const row=(await request(owner,'me/favorites')).items.find(r=>r.id==='002');
  assert.equal(row.title,'第 002 部');
  assert.equal(row.cover,'https://img.example/002.jpg');
  assert.equal((await request(other,'me/favorites')).items.length,0);
  assert.equal((await request(owner,'me/favorites/hongguo/002',null,'DELETE')).code,200);
  assert.deepEqual((await request(a,'tv/favorites')).items.map(r=>r.id),['001']);
  catalog.detail=async()=>{throw Error('已下架');};
  assert.deepEqual(await request(a,'tv/favorites',mark('001',false)),{code:200,ok:true,favorite:false});
  assert.equal((await request(owner,'me/favorites')).items.length,0);
  await checkFavoriteCovers({request,a,catalog,owner,users,tasks});
});

test('独立成员收藏隔离，重登、重建服务和切换档案不复制数据，删除成员级联清除',async t=>{
  const {db,users,request,account,owner,deps,family}=setup(t);
  assert.equal(db.prepare('SELECT count(*) AS n FROM tv_favorites').get().n,0);
  const a=await account('卧室',false),b=await account('茶室',false);
  assert.equal(a.permissions.favorites,true);
  assert.equal(a.permissions.sync,false);
  users.addFavorite(owner.id,{source,id:'101',title:'网页收藏'});
  assert.deepEqual((await request(a,'tv/favorites')).items,[]);
  assert.equal((await request(a,'tv/favorites',mark('202'))).code,200);
  assert.deepEqual((await request(b,'tv/favorites')).items,[]);
  assert.deepEqual(users.listFavorites(owner.id).map(v=>v.id),['101']);
  assert.equal(db.prepare('SELECT count(*) AS n FROM favorites WHERE user_id<0').get().n,0);
  assert.equal((await request(a,'tv/logout',{})).code,200);
  const again=await request(null,'tv/login',{id:a.id,pin});
  const rows=(await request(again,'tv/favorites')).items;
  assert.deepEqual(rows.map(r=>[r.id,r.season,r.totalEpisodes]),[['202',2,2]]);
  const restarted=createTelevision({...deps,family});
  assert.equal(restarted.favorites(restarted.auth(again.token)).items[0].id,'202');
  // 现有管理 API 不允许切换同步模式。模拟数据库中的模式改变，保证两套记录不合并。
  const mode=db.prepare('UPDATE tv_accounts SET sync=? WHERE ref=?');
  mode.run(1,a.id);
  assert.deepEqual((await request(again,'tv/favorites')).items.map(r=>r.id),['101']);
  mode.run(0,a.id);
  assert.deepEqual((await request(again,'tv/favorites')).items.map(r=>r.id),['202']);
  assert.equal((await request(again,'tv/favorites',mark('202',false))).code,200);
  assert.deepEqual((await request(again,'tv/favorites')).items,[]);
  await request(again,'tv/favorites',mark('203'));
  assert.equal(db.prepare('SELECT count(*) AS n FROM tv_favorites').get().n,1);
  db.prepare('DELETE FROM tv_accounts WHERE ref=?').run(a.id);
  assert.equal(db.prepare('SELECT count(*) AS n FROM tv_favorites').get().n,0);
  assert.equal((await request(again,'tv/favorites')).code,401);
  assert.deepEqual(users.listFavorites(owner.id).map(v=>v.id),['101']);
});

// 不持久化临时电视票据、凭据或异源剧号海报，仅从获准任务补本地封面。
async function checkFavoriteCovers({request,a,catalog,owner,users,tasks}){
  const image='https://img.example/原图.jpg';
  const examples=[
    ['/api/media?poster=1&u='+encodeURIComponent(image),new URL(image).href],
    ['/api/cover?source=hongguo&id=2&at=private','/api/cover?source=hongguo&id=2'],
    ['/api/cover?source=hema&id=3',''],
    ['/api/tv/asset/ticket.jpg',''],
    ['https://img.example/5.jpg?token=private',''],
    ['https://u:p@img.example/6.jpg',''],
    ['/api/offline/poster/dl-tv0-123456','']
  ];
  catalog.detail=async(s,id)=>({source:s,id,title:'作品 '+id,cover:examples[Number(id)-1][0]});
  for(const [i,[,cover]] of examples.entries()){
    const id=String(i+1);
    assert.equal((await request(a,'tv/favorites',mark(id))).code,200);
    assert.equal(users.listFavorites(owner.id).find(r=>r.id===id).cover,cover);
  }
  const task={id:'dl-tv0-123456',source,seriesId:'8',title:'本地',cover:'/api/tv/asset/invalid.jpg',
    episodes:[{epId:'ep1',file:'ep1.mp4',bytes:1,status:'done'}]};
  tasks.push(task);
  assert.equal((await request(a,'tv/favorites',mark('8'))).code,200);
  const list=(await request(a,'tv/favorites')).items;
  assert.equal(list.find(r=>r.id==='7').cover,'');
  assert.equal(list.find(r=>r.id==='8').cover,'/api/offline/poster/'+task.id);
  assert.doesNotMatch(JSON.stringify(users.listFavorites(owner.id)),/tv\/asset|private|u:p/);
  tasks.length=0;
  assert.equal((await request(a,'tv/favorites')).items.find(r=>r.id==='8').cover,'');
}

test('收藏限定普通分级和获准平台，不能代为下载、订阅或修改已隐藏的网页收藏',async t=>{
  const {request,account,owner,users,mature,tasks,catalog}=setup(t);
  const a=await account('客厅',true,owner,[source,'huangguo']);
  const blocked=[{source:'hema',id:'1'},{source:'huangguo',id:'2'},
    {source,id:'3',adult:true},{source,id:'4'},{source,id:'5'}];
  for(const row of blocked)users.addFavorite(owner.id,{...row,title:'禁止展示'});
  mature.add(source+'|4');
  tasks.push({source,seriesId:'5',libraryData:{adult:true}});
  assert.deepEqual((await request(a,'tv/favorites')).items,[]);
  for(const {source,id} of blocked)for(const favorite of [true,false]){
    assert.equal((await request(a,'tv/favorites',{source,id,favorite})).code,403);
  }
  assert.equal(users.listFavorites(owner.id).length,blocked.length);
  for(const query of ['?adult=1','?adult=0&adult=1','?owner=2']){
    assert.equal((await request(a,'tv/favorites'+query)).code,403);
  }
  for(const path of ['downloads','subscriptions','me/follows','me/favorites']){
    assert.equal((await request(a,path,mark('6'))).code,403);
    assert.equal((await request(a,path)).code,403);
  }
  for(const wrong of [{source:'hema'},{id:'7'},{adult:true},{hidden:true}]){
    catalog.detail=async()=>({source,id:'6',title:'无效素材',...wrong});
    assert.equal((await request(a,'tv/favorites',mark('6'))).code,403);
  }
  assert.equal(users.listFavorites(owner.id).length,blocked.length);
});

test('异步核验期间撤销授权或出现网页收藏，电视不能写错或覆盖',async t=>{
  const {request,account,db,owner,users,catalog}=setup(t);
  const a=await account('客厅');
  catalog.detail=async(s,id)=>{
    users.addFavorite(owner.id,{source:s,id,title:'网页刚收藏'});
    return {source:s,id,title:'电视素材'};
  };
  assert.equal((await request(a,'tv/favorites',mark('100'))).code,200);
  assert.equal(users.listFavorites(owner.id)[0].title,'网页刚收藏');
  catalog.detail=async(s,id)=>{
    db.prepare('UPDATE tv_accounts SET enabled=0 WHERE ref=?').run(a.id);
    return {source:s,id,title:'已停用'};
  };
  assert.equal((await request(a,'tv/favorites',mark('101'))).code,401);
  assert.deepEqual(users.listFavorites(owner.id).map(r=>r.id),['100']);
});

test('有权限的本地分集可离线收藏，按平台剧号和原始分集 ID 命中本地，缺失集回到在线',async t=>{
  const {request,account,owner,users,calls,tasks,family}=setup(t);
  const a=await account('客厅');
  tasks.push({id:'dl-tv0-123456',source,seriesId:'101',title:'本地第二季',cover:'https://img.example/101.jpg',
    library:{season:2},episodes:[{epId:'ep1',file:'E01.mp4',bytes:256,status:'done',index:0}]});
  assert.equal((await request(a,'tv/favorites',mark('101'))).code,200);
  assert.equal(users.listFavorites(owner.id)[0].title,'本地第二季');
  assert.equal(calls.length,0);
  const card=(await request(a,'tv/favorites')).items[0];
  const play=episodeId=>request(a,'tv/play',{source:card.source,id:card.id,episodeId});
  assert.equal((await play('ep1')).local,true);
  assert.equal(calls.length,0);
  const online=await play('ep2');
  assert.equal(online.local,false);
  assert.match(online.url,/^\/api\/tv\/asset\//);
  assert.deepEqual(calls.at(-1),['play',source,'ep2']);
  assert.deepEqual((await request(a,'me/history')).items,[]);
  await request(a,'tv/favorites',mark('101',false));
  Object.assign(family,{accountsRequired:true,localAccess:()=>false});
  assert.equal((await request(a,'tv/favorites',mark('101'))).code,200);
  assert.equal(users.listFavorites(owner.id)[0].title,'第 101 部');
  assert.equal((await play('ep1')).local,false);
});

test('强制登录站点按创建者片库权限读取真实本地文件，撤权后旧凭据不能访问收藏', {timeout:60000},async t=>{
  const a=await accountsFixture({accounts:true});
  t.after(a.close);
  await a.family.library.ready;
  const {req,actors:{admin,trusted},access,downloads}=a;
  const id='1000000101';
  a.family.claimLocal(trusted.id,source,id);
  const created=await req(trusted,'me/tv-accounts',{action:'create',name:'电视',avatar:3,pin,platforms:[source],sync:true});
  assert.equal(created.status,200);
  const tv=(await req(null,'tv/login',{id:created.data.items[0].id,pin})).data;
  assert.equal(tv.permissions.favorites,true);
  const tasks=downloads.list().tasks.map(r=>r.id);
  const subscriptions=(await req(trusted,'subscriptions')).data;
  assert.equal((await req(tv,'tv/favorites',mark(id))).status,200);
  const card=(await req(tv,'tv/favorites')).data.items[0];
  assert.equal(card.id,id);
  assert.equal((await req(tv,card.cover)).status,200);
  const play=await req(tv,'tv/play',{source,id,episodeId:'ep'+id});
  assert.equal(play.data.local,true);
  const media=await req(tv,play.data.url,undefined,{range:'bytes=0-31'});
  assert.equal(media.status,206);
  assert.equal(media.bytes.length,32);
  assert.deepEqual(downloads.list().tasks.map(r=>r.id),tasks);
  assert.deepEqual((await req(trusted,'subscriptions')).data,subscriptions);
  assert.equal((await req(trusted,'me/favorites')).data.items[0].id,id);
  assert.deepEqual((await req(admin,'me/favorites')).data.items,[]);
  assert.equal((await req(tv,'tv/favorites',mark('1000000103'))).status,403);
  access.change(admin,{uid:trusted.id,action:'disable',revision:access.revision()});
  assert.equal((await req(tv,'tv/favorites')).status,401);
  assert.equal((await req(tv,'tv/favorites',mark(id,false))).status,401);
  assert.equal(a.users.listFavorites(trusted.id)[0].id,id);
});
