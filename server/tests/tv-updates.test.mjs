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
import {createPlaySessions} from '../play-sessions.mjs';
import {createCatalog} from '../catalog.mjs';
import {databaseReport} from '../backup-files.mjs';

const source='hongguo',pin='024681',day=86400000;
const season=(n,count=1)=>({id:String(100+n),season:n,title:'剧集 '+n,episodes:count,playable:!!count,status:count?'':'待上线'});
const detail=(n=5,missing=[],extra={})=>({
  source,id:'101',title:'一部剧',season:1,totalEpisodes:n,builtin:true,seasonLookupOk:true,
  episodes:Array.from({length:n},(_,i)=>({number:i+1,id:'ep'+(i+1)})).filter(e=>!missing.includes(e.number)),
  seasons:[season(1,n),season(2),season(3,0)],...extra
});
function fixture(t,updates=true){
  const root=mkdtempSync(join(tmpdir(),'aikan-tv-event-')),db=openDb(root),users=new UserStore(db);
  db.exec("INSERT INTO users VALUES(1,'owner','','',1)");
  const owner=users.auth(users.issueToken(1)),tasks=[],blocked=new Set();
  let at=Date.parse('2026-12-05T15:00:00Z'),calls=0;
  const now=()=>at;
  const sources=new Map(['hongguo','hema'].map(id=>[id,{id,name:id,builtin:true}]));
  sources.list=()=>({sources:[...sources.values()]});
  const downloads={shelfTasks:()=>tasks,contentTimes:t=>t.times||{}};
  const catalog={next:detail(),detail:async()=>{calls++;return catalog.next;}};
  const deps={db,users,catalog,sources,downloads,offline:{},now,knownMature:k=>blocked.has(k),updates};
  deps.family=createFamily(deps);deps.playSessions=createPlaySessions(db,now);
  const tv=createTelevision(deps);
  const server=createServer({...deps,television:tv,webDir:root,token:'test'});
  t.after(async()=>{
    server.closeAllConnections();
    if(server.listening)await new Promise(done=>server.close(done));
    db.close();rmSync(root,{recursive:true,force:true});
  });
  async function req(actor,path,body,method=body?'POST':'GET'){
    if(!server.listening)await new Promise(ok=>server.listen(0,'127.0.0.1',ok));
    const r=await fetch('http://127.0.0.1:'+server.address().port+'/api/'+path,{method,
      headers:{'content-type':'application/json','x-auth-token':actor.token,'x-aikan-viewing':'1'},
      body:body&&JSON.stringify(body)});
    return {...await r.json(),status:r.status};
  }
  async function member(name='甲',sync=false,platforms=[source]){
    const list=await tv.accounts.change(owner,{action:'create',name,avatar:0,sync,pin,platforms});
    const id=list.items.find(o=>o.name===name).id;
    return tv.auth(await tv.accounts.login({id,pin}));
  }
  async function commit(a,info){
    catalog.next=info;at++;
    const r=await req(a,'tv/detail?source='+source+'&id='+info.id);
    assert.equal(r.status,200);return r;
  }
  async function watch(a,episodeId,pos=35,id='101'){
    const input={source,id,episodeId};
    const {session,version}=await req(a,'me/play-sessions',input);
    const r=await req(a,'me/history',{...input,pos,dur:35,watchedMs:18000,play:{session,version,seq:1,active:true}},'PUT');
    assert.equal(r.status,200);assert(!r.ignored);at++;
  }
  return {deps,db,owner,tv,tasks,users,blocked,member,commit,watch,req,catalog,now,calls:()=>calls,advance:n=>at+=n};
}

test('B02-1 同日按稳定 ID 合并新增与补缺，改期不报上线，站点日期和游标不混淆',async t=>{
  const f=fixture(t),a=await f.member();
  assert.equal((await f.req(a,'tv/me')).permissions.updates,true);
  await f.commit(a,detail(122,[121]));
  assert.deepEqual((await f.req(a,'tv/updates')).items,[]);
  await f.commit(a,detail(125));
  const next=detail(127);
  next.seasons[2].status='预计12月28日上线';
  await f.commit(a,next);await f.commit(a,next);
  const feed=await f.req(a,'tv/updates');
  assert.equal(feed.status,200);
  assert.deepEqual(feed.items.map(x=>x.kind).sort(),['added','gap']);
  const added=feed.items.find(x=>x.kind==='added'),gap=feed.items.find(x=>x.kind==='gap');
  assert.deepEqual([added.count,added.episodeId,added.date,gap.number,gap.episodeId],[5,'ep123','2026-12-05',121,'ep121']);
  assert(added.eventId&&added.version&&!added.personal);
  const page1=await f.req(a,'tv/updates?limit=1');
  assert(page1.hasMore&&page1.nextCursor);
  const page2=await f.req(a,'tv/updates?limit=1&cursor='+page1.nextCursor);
  assert(!page2.hasMore);
  assert.deepEqual([...page1.items,...page2.items].map(x=>x.eventId),feed.items.map(x=>x.eventId));
  f.advance(day);next.seasons[2]=season(3,6);
  await f.commit(a,next);
  const tomorrow=await f.req(a,'tv/updates?from=2026-12-06&to=2026-12-06');
  assert.deepEqual(tomorrow.items.map(r=>[r.kind,r.id,r.parentId,r.season]),[['season','103','101',3]]);
  const count=f.calls(),writes=f.db.prepare('SELECT total_changes() n').get().n;
  for(const q of ['owner=2','user=1','adult=1','limit=101','limit=0','from=2026-02-31','to=bad','cursor=notmine','limit=1&limit=2'])
    assert.notEqual((await f.req(a,'tv/updates?'+q)).status,200);
  await f.req(a,'tv/updates');
  assert.equal(f.calls(),count);
  assert.equal(f.db.prepare('SELECT total_changes() n').get().n,writes);
});

test('B02-2 旧片首次提交只作基线，半表、换源、重复扫描与本地补入不产生虚假新增',async t=>{
  const f=fixture(t),a=await f.member();
  await f.commit(a,detail(700));await f.commit(a,detail(700,[],{cover:'https://example.invalid/art'}));
  await f.commit(a,detail(703,[],{directoryPending:true}));
  await f.commit(a,detail(703));
  const changed=detail(703);changed.episodes[20].id='replacement';
  await f.commit(a,changed);
  f.tasks.push({id:'dl-1-abcdef',source,seriesId:'101',title:'一部剧',library:{season:1},times:{addedAt:f.now()},
    episodes:[{file:'0021.mp4',epId:'replacement',bytes:1,status:'done'}]});
  f.tasks.push({...f.tasks[0],id:'dl-2-abcdef',times:{addedAt:f.now()+1}});
  const feed=await f.req(a,'tv/updates');
  assert.deepEqual(feed.items.map(r=>r.kind),['library']);
  assert(!feed.items[0].count&&!feed.items[0].personal);
});

test('B02-3 独立成员只看自己的收藏和播完证据，打开、预览、同组他人播放不消除更新',async t=>{
  const f=fixture(t),a=await f.member(),b=await f.member('乙'),c=await f.member('丙',false,['hema']);
  await f.commit(a,detail(2));
  assert.equal((await f.req(a,'tv/favorites',{source,id:'101',favorite:true})).status,200);
  await f.commit(a,detail(4));await f.commit(a,detail(4));
  assert((await f.req(a,'tv/updates')).items[0].personal);
  for(const other of [b,c])assert(!(await f.req(other,'tv/updates')).items.some(x=>x.personal));
  await f.watch(a,'ep3');
  const row=(await f.req(a,'tv/updates')).items[0];
  assert(row.personal);assert.equal(row.episodeId,'ep4');
  assert.equal((await f.req(a,'tv/favorites')).items[0].hasUpdate,true);
  await f.watch(a,'ep4');
  const seen=(await f.req(a,'tv/updates')).items;
  assert.equal(seen.length,1);assert(!seen[0].personal&&!seen[0].episodeId);
  f.blocked.add('hongguo|101');
  assert.deepEqual((await f.req(a,'tv/updates')).items,[]);
});

test('B02-4 关闭能力时不执行查询或扫描，电视成员不得传其他账号或写入变更',async t=>{
  const f=fixture(t,false),a=await f.member();
  assert(!(await f.req(a,'tv/me')).permissions.updates);
  for(const method of ['GET','POST','DELETE'])assert.notEqual((await f.req(a,'tv/updates',null,method)).status,200);
  assert.equal(f.calls(),0);
});

test('B01/B03 真实季表归组，推荐不另取目录，榜单搜索保序，只有明确核实的季终才给下一季',async t=>{
  const f=fixture(t),a=await f.member();
  const seasons=Array.from({length:16},(_,i)=>season(i+1,i===0?5:4));
  const complete=detail(5,[],{finished:true,subscriptionComplete:true,seasons});
  const data=await f.commit(a,complete);
  assert(data.seriesKey&&data.seasonComplete&&!data.seriesComplete);
  assert.equal(data.nextSeasonId,'102');
  const ids=['116','112','111','107','999'];
  const items=ids.map((id,i)=>({source,id,title:'同名十六季',cover:'https://example.invalid/art',tags:['都市'],rank:i+1}));
  f.catalog.home=f.catalog.recommend=f.catalog.searchTitles=async()=>({items});
  const before=f.calls();
  for(const method of ['home','recommend','search']){
    const row=await f.req(a,'tv/'+method+'?source=hongguo'+(method==='search'?'&q=同名':''));
    assert.equal(row.status,200);
    assert.deepEqual(row.items.map(x=>x.id),ids);
    if(method==='search')assert(row.items.every(x=>!x.seriesKey));
    else{
      for(const v of row.items.slice(0,4))assert.equal(v.seriesKey,data.seriesKey);
      assert.equal(row.items[0].seasons.length,16);
      assert.equal(row.items[0].seasons[0].id,'101');
      assert(!row.items.at(-1).seriesKey);
    }
  }
  assert.equal(f.calls(),before);
  f.blocked.add('hongguo|102');
  const denied=await f.commit(a,complete);
  assert(!denied.nextSeasonId&&!denied.seasons.some(v=>v.id==='102'));
  f.blocked.clear();
  for(const invalid of [{subscriptionComplete:false},{numberConflict:true},{directoryPending:true},{countDisputed:true}]){
    const r=await f.commit(a,{...complete,...invalid});
    assert(!r.seasonComplete&&!r.nextSeasonId);
  }
  const conflict=await f.commit(a,{...complete,seasons:[...seasons,season(2)]});
  assert(!conflict.nextSeasonId&&!conflict.seriesKey);
  const final=await f.commit(a,{...complete,seasons:[season(1,5)],seriesComplete:true});
  assert(final.seasonComplete&&final.seriesComplete&&!final.nextSeasonId);
});

test('B07 独立成员和同步成员只有看完全季才算已看完，最后一集、进度失效与删除历史分开处理',async t=>{
  const f=fixture(t),a=await f.member('同步',true),b=await f.member('独立',false);
  const state=async actor=>(await f.req(actor,'tv/favorites')).items[0].watchState;
  for(const actor of [a,b]){
    await f.commit(actor,detail(3,[],{subscriptionComplete:true,finished:true}));
    assert.equal((await f.req(actor,'tv/favorites',{source,id:'101',favorite:true})).status,200);
    assert.equal(await state(actor),'unwatched');
    await f.watch(actor,'ep1',16);
    assert.equal(await state(actor),'watching');
    await f.watch(actor,'ep3');
    assert.equal(await state(actor),'unknown');
    await f.watch(actor,'ep1');await f.watch(actor,'ep2');
    assert.equal(await state(actor),'completed');
    await f.commit(actor,detail(4));
    const item=(await f.req(actor,'tv/favorites')).items[0];
    assert(item.hasUpdate&&item.watchState!=='completed');
  }
  f.users.deleteHistory(f.owner.id,source,'101');
  assert.equal(await state(a),'unwatched');
  assert.notEqual(await state(b),'unwatched');
  assert.equal(f.db.prepare('SELECT count(*) n FROM history_completed').get().n,0);
  f.db.prepare('DELETE FROM tv_accounts WHERE id=?').run(b.account);
  assert.equal(f.db.prepare('SELECT count(*) n FROM tv_completed').get().n,0);
  assert.equal(f.db.prepare('SELECT count(*) n FROM tv_update_catalog WHERE account=?').get(b.account).n,0);
  assert(databaseReport(f.db).tables.tv_update_catalog);
});

test('B02-3 授权变化期间的迟到响应失效，恢复须重新建立可比基线',async t=>{
  const f=fixture(t),a=await f.member();
  await f.commit(a,detail(2));
  const slow=f.tv.observeDirectory(source,'101',a);
  await f.commit(a,detail(4));
  slow(detail(3));
  assert.equal((await f.req(a,'tv/updates')).items[0].count,2);
  const late=f.tv.observeDirectory(source,'101',a);
  f.db.prepare('UPDATE tv_accounts SET revision=revision+1 WHERE id=?').run(a.account);
  late(detail(6));
  assert.deepEqual((await f.req(a,'tv/updates')).items,[]);
  await f.commit(a,detail(8));
  assert.deepEqual((await f.req(a,'tv/updates')).items,[]);
  await f.commit(a,detail(9));
  assert.deepEqual((await f.req(a,'tv/updates')).items.map(v=>v.count),[1]);
});

test('B02 既有平台目录成功提交可产生事件，失败及只读查询不会扫描或推测集数',async t=>{
  const f=fixture(t),a=await f.member();
  const env=f.deps.sources.get(source);
  env.type='builtin';
  let n=2,calls=0;
  const catalog=createCatalog({sources:f.deps.sources,observeDirectory:f.tv.observeDirectory,provider:{
    async seriesSeasons(){return [{vod_id:'101',season:1,vod_episodes:n,playable:true,vod_name:'目标剧'}];},
    async detail(){
      calls++;if(!n)throw Error('upstream unavailable');
      return {id:'101',title:'目标剧',badge:'更新至'+n+'集',completionTotal:n,
        episodes:Array.from({length:n},(_,i)=>({id:'e'+i,number:i+1,title:'第 '+(i+1)+' 集'}))};
    }
  }});
  const scan=()=>catalog.detail(source,'101',{metadataOnly:true,subscriptionMerge:false});
  await scan();n=0;await assert.rejects(scan);n=5;await scan();
  assert.deepEqual((await f.req(a,'tv/updates')).items.map(v=>[v.kind,v.count]),[['added',3]]);
  assert.equal(calls,3);
  f.db.exec("CREATE TRIGGER fixture_fail BEFORE INSERT ON tv_update_catalog BEGIN SELECT RAISE(ABORT,'fixture error');END");
  n=7;
  assert.equal((await scan()).episodes.length,7);
  assert.equal((await f.commit(a,detail(8))).episodes.length,8);
  assert(!(await f.req(a,'tv/me')).permissions.updates);
  assert.equal((await f.req(a,'tv/updates')).status,403);
});

test('B01 已核实的本地档案和平台季表使用同一最早季键，不把标题解析或未确认分组当作证据',async t=>{
  const f=fixture(t),a=await f.member();
  for(const n of [1,2,3])f.tasks.push({source,id:'dl-'+n+'-abcdef',seriesId:String(100+n),
    title:'同名第'+n+'季',library:{groupId:'test',confirmed:n!==3,season:n},
    episodes:[{epId:'e1',file:'1.mp4',status:'done',bytes:12}]});
  f.catalog.home=async()=>({items:[{id:'102',title:'同名第二季'},{id:'103',title:'同名第三季'}]});
  const cards=(await f.req(a,'tv/home?source=hongguo')).items;
  assert.equal(cards[0].season,2);
  assert.deepEqual(cards[0].seasons.map(s=>s.id),['101','102']);
  assert(!cards[1].seriesKey);
  const verified=await f.commit(a,detail(5));
  assert.equal(cards[0].seriesKey,verified.seriesKey);
});

test('B02 限制标记和跨成员游标不能绕过，拒绝其他 HTTP 方法与跨季错配',async t=>{
  const f=fixture(t),a=await f.member(),b=await f.member('乙');
  for(const v of [a,b]){
    await f.commit(v,detail(3,[2]));await f.commit(v,detail(4));
  }
  const first=await f.req(a,'tv/updates?limit=1');
  assert(first.hasMore);
  assert.equal((await f.req(b,'tv/updates?limit=1&cursor='+first.nextCursor)).status,400);
  assert.equal((await f.req(a,'tv/updates',{})).status,403);
  f.blocked.add(source+'|101');
  assert.deepEqual((await f.req(a,'tv/updates')).items,[]);
  f.blocked.clear();
  await f.commit(a,detail(8,[],{season:4,seasons:[]}));
  assert.deepEqual((await f.req(a,'tv/updates')).items,[]);
});
