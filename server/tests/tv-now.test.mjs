import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {openDb} from '../db.mjs';
import {UserStore} from '../users.mjs';
import {createTelevision} from '../television.mjs';
import {createPlaySessions} from '../play-sessions.mjs';
import {setup,source,markers} from './release24-acl-fixture.mjs';

const view='me/play-sessions?view=tv',base='me/play-sessions';
const pin='012345';
const account=(name,sync=false)=>({action:'create',name,pin,avatar:1,platforms:[source],sync});

test('真实账号和合成片库经 TV 接口开播，仅创建者可查看、备注和撤销这一台电视',async t=>{
  const f=await setup({accounts:true});
  t.after(f.close);
  const {trusted:owner,admin,member}=f.actors;
  const id='1000000101',episodeId='ep'+id;
  const item={source,id,episodeId,device:'tv',title:'客户端伪造名称',number:888,cover:'https://invalid.test/private'};
  f.family.claimLocal(owner.id,source,id);
  const send=async(u,p,b,method)=>{
    const result=await f.req(u,p,b,{},method);
    assert.equal(result.status,200,result.text);
    return result.data;
  };
  const actor=async(name,sync)=>{
    const {items}=await send(owner,'me/tv-accounts',account(name,sync));
    return send(null,'tv/login',{id:items.find(x=>x.name===name).id,pin});
  };
  const tv=await actor('客厅',false),other=await actor('书房',true);
  const pulse=(seq,active,session='first')=>send(tv,'tv/viewing/pulse',
    {source,id,title:'伪造的心跳剧名',session,seq,elapsedMs:(seq-1)*5000,active});
  const now=async()=> (await send(owner,view)).items;
  const list=async()=> (await send(owner,base)).items.filter(d=>d.device==='tv');
  const local=await send(owner,base,{source,id,episodeId,device:'phone'});
  await send(owner,base+'/status',{...local,seq:1,active:false});
  await send(tv,'tv/play',item);
  await pulse(1,true);
  assert.deepEqual(await now(),[]);
  assert.deepEqual(await list(),[]);
  const start=await send(tv,base,item);
  const [first]=await now();
  assert.match(first.id,/^tv:[a-f0-9-]{36}$/);
  assert.equal(first.title,markers[0]);
  assert.equal(first.deviceName,'客厅 · 电视');
  assert.deepEqual((await send(owner,base)).items.map(d=>[d.device,d.current,d.active]),
    [['phone',true,false],['tv',false,true]]);
  assert.equal(first.episode,'第 1 集');
  assert.equal(first.season,1);
  assert.equal(first.cover,'/api/offline/poster/'+f.task(id).id);
  assert.equal((await f.req(owner,first.cover)).status,200);
  assert.equal((await f.req(admin,view)).data.items.length,0);
  assert.equal((await f.req(member,view)).data.items.length,0);
  assert.equal((await f.req(tv,view)).status,403);
  assert.equal((await f.req(null,view)).status,401);
  assert.doesNotMatch(JSON.stringify(first),/tv_|客户端|伪造|[a-f0-9]{64}|\/api\/tv\/|episodeId|https?:/);
  assert.equal((await f.req(admin,base+'/rename',{id:first.id,name:'不可用'})).status,400);
  assert.equal((await f.req(admin,base+'/revoke',{id:first.id})).status,400);
  assert.equal((await f.req(owner,base+'/rename',{id:first.id,name:'a\u202eb'})).status,400);
  await send(owner,base+'/rename',{id:first.id,name:' 家庭影院 '});
  assert.equal((await now())[0].deviceName,'家庭影院');
  assert.deepEqual((await list()).map(x=>[x.id,x.active,x.name,x.current]),[[first.id,true,'家庭影院',false]]);
  await pulse(2,false);
  await pulse(1,true);
  assert.deepEqual(await now(),[]);
  await pulse(3,true);
  assert.equal((await now()).length,1);
  await send(tv,base+'/status',{...start,seq:5,active:false});
  await pulse(4,true);
  assert.deepEqual(await now(),[]);
  await pulse(5,false);await pulse(6,true);
  assert.equal((await now()).length,1);
  const write=(who,session,seq,active)=>send(who,'me/history',
    {...item,play:{...session,seq,active},watchedMs:12500,pos:16,dur:50},'PUT');
  await write(tv,start,6,true);
  await send(tv,base+'/status',{...start,seq:2,active:false});
  assert.equal((await now()).length,1);
  assert.equal((await send(owner,'me/history')).items.length,0);
  assert.equal((await send(tv,'me/history')).items.length,1);
  const next=await send(other,base,item);
  await write(other,next,1,true);
  assert.equal((await send(owner,'me/history')).items.length,1);
  assert.equal((await now()).length,2);
  await send(owner,base+'/revoke',{id:first.id});
  assert.equal((await f.req(tv,'tv/me')).status,401);
  assert.equal((await f.req(tv,base,item)).status,401);
  assert.equal((await f.req(other,'tv/me')).status,200);
  assert.equal((await list()).length,1);
  assert.equal((await now())[0].deviceName,'书房 · 电视');
  f.family.library.unlist(owner.id,source,id);
  assert.deepEqual(await now(),[]);
  await send(other,'tv/logout',{});
  assert.deepEqual(await list(),[]);
  assert.equal(f.db.prepare('SELECT count(*) n FROM tv_devices').get().n,0);
});

async function fixture(t){
  const root=mkdtempSync(path.join(tmpdir(),'tv-live-'));
  const db=openDb(root),users=new UserStore(db);
  t.after(()=>{db.close();rmSync(root,{recursive:true,force:true});});
  db.exec("INSERT INTO users VALUES(1,'user1','','',1),(2,'user2','','',1)");
  const owner=users.auth(users.issueToken(1));
  let at=Date.now(),adult=false,enabled=true;
  const platforms=[{id:source,name:'红果'},{id:'hema',name:'河马'}];
  const sources={get:id=>platforms.find(x=>x.id===id),list:()=>({sources:platforms})};
  const family={enabled:()=>true,can:()=>true,platform:()=>enabled,limited:()=>false,audit(){}};
  const catalog={detail:async(s,id)=>({source:s,id,title:'真实片名',season:3,
    cover:id==='a'?'https://img.example.test/a.jpg':'https://example.test/video.mp4?token=SECRET',
    episodes:[{id:'ep1',name:'序章'},{id:'ep3',name:'第 3 集',number:3}]})};
  const deps={db,users,sources,catalog,downloads:{shelfTasks:()=>[]},family,now:()=>at,
    knownMature:()=>adult,playSessions:createPlaySessions(db,()=>at)};
  const tv=createTelevision(deps);
  const {items:[row]}=await tv.accounts.change(owner,account('电视用户'));
  const auth=async()=>({...tv.auth(await tv.accounts.login({id:row.id,pin})),adult:true});
  const actor=await auth();
  const start=async(id='a',episodeId='ep3',a=actor)=>{
    await tv.directory(a,source,id,true,true);
    return tv.progress.start(a,{source,id,episodeId},tv.context(a,source,id,episodeId));
  };
  return {tv,owner,actor,auth,row,db,open:()=>createTelevision(deps),start,
    current:(show=false)=>tv.nowPlaying(owner,show).items,tick:ms=>at+=ms,
    restrict:value=>enabled=!value,rate:value=>adult=value};
}

test('电视在线状态按服务端的季集、分级及权限投影，别名跨重启，登录过期后不再出现',async t=>{
  const {tv,owner,start,current,open,rate,restrict,tick,db}=await fixture(t);
  await start();
  const [a]=current();
  assert.equal(a.season,3);assert.equal(a.episode,'第 3 集');
  assert.equal(a.cover,'/api/media?poster=1&u='+encodeURIComponent('https://img.example.test/a.jpg'));
  assert.deepEqual(Object.keys(a).sort(),['adult','at','cover','deviceName','episode','id','season','source','title']);
  rate(true);
  assert.deepEqual(current(),[]);
  assert.equal(current(true)[0].adult,true);
  rate(false);restrict(true);
  assert.deepEqual(current(true),[]);
  restrict(false);
  tv.renameDevice(owner,a.id,'书房电视');
  const restart=open();
  assert.deepEqual(restart.nowPlaying(owner,true),{items:[]});
  const [r]=restart.playDevices(owner,true);
  assert.equal(r.active,false);assert.equal(r.name,'书房电视');assert.equal(r.id,a.id);
  assert.doesNotMatch(JSON.stringify(db.prepare('SELECT * FROM tv_devices').all()),/真实片名|ep3|SECRET|https?\:|tv_/);
  assert.equal(tv.renameDevice(owner,a.id,'').name,'电视用户 · 电视');
  tick(30000);
  assert.deepEqual(current(true),[]);
  await start('b','ep1');
  assert.equal(current()[0].episode,'');
  assert.equal(current()[0].cover,'');
  assert.equal(current()[0].id,a.id);
  tick(31*86400000);
  assert.deepEqual(tv.playDevices(owner,true),[]);
  assert.deepEqual(current(true),[]);
});

test('同一电视账号多次登录分开管理，不同版本的旧心跳、进度和关闭均不得修改新剧',async t=>{
  const {tv,owner,actor,auth,row,start,current,tick}=await fixture(t);
  const other=await auth();
  const first=await start();
  const pulse=(session,id,seq,active=true)=>tv.pulse(actor,{source,id,session,seq,active,elapsedMs:seq*5000},{allowed:true});
  pulse('a','a',1);
  tick(100);
  const next=await start('b','ep3');
  pulse('b','b',1);
  assert.equal(current()[0].cover,'');
  const stamp=current()[0].at;
  tick(100);
  pulse('a','a',2,false);
  tv.progress.status(actor,{...first,seq:99,active:false});
  assert.equal(current()[0].at,stamp);
  tv.progress.status(actor,{...next,seq:2,active:false});
  assert.deepEqual(current(),[]);
  pulse('b','b',2,false);pulse('b','b',3);
  assert.equal(current().length,1);
  const oldId=current()[0].id;
  await start('a','ep3',other);
  assert.equal(current().length,2);
  tv.revokeDevice(owner,oldId);
  assert.throws(()=>tv.auth(actor.token),{code:'UNAUTHORIZED'});
  assert.equal(tv.auth(other.token).account,other.account);
  assert.equal(current().length,1);
  await tv.accounts.change(owner,{action:'update',id:row.id,name:'授权已变更',avatar:1,platforms:['hema']});
  assert.deepEqual(current(true),[]);
  await tv.accounts.change(owner,{action:'disable',id:row.id});
  assert.deepEqual(tv.playDevices(owner,true),[]);
});

test('未启用个人账号时不创建电视设备表，不展示登录与播放信息', t=>{
  const root=mkdtempSync(path.join(tmpdir(),'tv-no-user-'));
  const db=openDb(root);
  t.after(()=>{db.close();rmSync(root,{recursive:true,force:true});});
  const tv=createTelevision({db});
  assert.deepEqual(tv.nowPlaying(null,true),{items:[]});
  assert.deepEqual(tv.playDevices(null,true),[]);
  assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name='tv_devices'").get(),undefined);
});

test('漏收首个心跳时仍能立即隐藏暂停或限额禁止的播放，过期消息不能重新点亮',async t=>{
  const {tv,actor,start,current,tick}=await fixture(t);
  await start();
  const beat=(seq,active,allowed=true)=>tv.pulse(actor,{source,id:'a',session:'hidden',seq,active,elapsedMs:seq*5000},{allowed});
  beat(2,false);
  beat(1,true);
  assert.deepEqual(current(),[]);
  beat(3,true);
  assert.equal(current().length,1);
  beat(4,true,false);
  assert.deepEqual(current(),[]);
  tick(130000);
  beat(5,true);
  assert.deepEqual(current(),[]);
});
