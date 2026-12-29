import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {createRecommend} from '../recommend.mjs';
import {createServer} from '../http.mjs';
import {pickFeatured} from '../daily-featured.mjs';

const DAY=86400000, start=Date.parse('2026-12-29T03:59:59+08:00');
const card=(id,extra={})=>({source:'demo',id:String(id),title:'样片'+id,cover:'https://example.invalid/'+id+'.jpg',...extra});
const list=n=>Array.from({length:n},(_,i)=>card(i+1));
const ids=r=>r.items.map(x=>x.id);
const overlap=(x,y)=>ids(x).filter(id=>ids(y).includes(id));
function fixture(t,{items=list(36),scope,permit}={}){
  const db=new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys=ON;CREATE TABLE users(id INTEGER PRIMARY KEY);INSERT INTO users VALUES(1),(2);'+
    'CREATE TABLE subscriptions(owner,source,vod_id,created_at,state,enabled,options);'+
    'CREATE TABLE offline_seen(user_id,k,seen,at);CREATE TABLE history_completed(user_id,source,series,episode,local)');
  let stamp=start,rec,calls=0;
  const entries=new Map(['demo','other','hongguo','qimao','xifan','haokan','huolong','hema','huangguo','huangtao','huangju','niuniu'].map(id=>[id,{id,builtin:true,name:id,version:'1'}]));
  const verified=new Set(),runtime={isVerified:id=>verified.has(id),featuredRanks:()=>({new:new Map(),hot:new Map()})};
  const sources={activeId:'demo',get:s=>entries.get(s||'demo'),runtime:()=>runtime,list:()=>({sources:[]})};
  const users={auth:k=>({one:{id:1},two:{id:2}}[k]),listHistory:()=>[],listFavorites:()=>[],listFollows:()=>[]};
  const tasks=[];
  const home={source:'demo',items,classes:[],page:1,featured:items.slice(0,6)};
  const catalog={async home(){calls++;return home;},async recommend(){throw Error('禁止为换批请求上游');}};
  function open(){
    rec?.stop();
    rec=createRecommend({db,users,sources,downloads:{shelfTasks:()=>tasks},catalog,now:()=>stamp,
      subscriptionUid:uid=>uid===1?0:uid,allowed:permit,localScope:scope});
  }
  open();
  t.after(()=>{rec.stop();db.close();});
  function index(data=home){return rec.observe(data,'',{kind:'home'});}
  const pick=(opts={})=>rec.featured({user:{id:1},source:'demo',...opts});
  return {db,open,get rec(){return rec;},users,tasks,verified,sources,catalog,home,get calls(){return calls;},
    now:()=>stamp,tick:ms=>{stamp+=ms;},pick,index};
}

test('六个位置分配给热榜、新剧、偏好及探索，不能把首次入库冒充首播',()=>{
  const candidates=[card('热一',{hotRank:1}),card('热二',{hotRank:2}),card('新一',{newRank:1}),
    card('新二',{publishedAt:start-8*3600000}),card('偏好',{tags:['修真']}),card('探索',{tags:['校园']}),
    card('初见',{firstSeenAt:start,score:3})];
  const scopes=[{preferences:{liked:['仙侠']},signals:[]}];
  const res=pickFeatured({candidates,scopes,now:start,seed:'fixed'});
  assert.deepEqual(ids(res).slice(0,2).sort(),['热一','热二'].sort());
  assert.deepEqual(ids(res).slice(2,4).sort(),['新一','新二'].sort());
  assert.equal(res.items[4].id,'偏好');
  assert.notEqual(res.items[5].id,'偏好');
  assert.equal(res.canShuffle,true);
  assert.deepEqual(pickFeatured({candidates,scopes,now:start,seed:'fixed'}),res);
});

test('北京时间四点更新，跨年、刷新、顺序变动及重启都不改变同日批次，三天以内优先不重',t=>{
  const f=fixture(t);f.index();
  const first=f.pick();
  assert.equal(first.daily.date,'2026-12-28');
  assert.equal(first.daily.nextAt-first.daily.serverTime,1000);
  f.index({...f.home,items:f.home.items.slice().reverse()});
  assert.deepEqual(ids(f.pick()),ids(first));
  const rows=[first];
  for(let d=1;d<=3;d++){
    f.tick(d===1?1000:DAY);
    const value=f.pick();rows.push(value);
    assert.equal(value.items.length,6);
    assert.equal(value.daily.nextAt-value.daily.serverTime,DAY);
    assert(!rows.slice(0,-1).some(old=>overlap(old,value).length));
  }
  f.tick(DAY);assert.equal(f.pick().daily.date,'2027-01-01');
  const saved=f.pick();f.open();
  assert.deepEqual(f.pick(),saved);
  assert.equal(f.calls,0);
});

test('换批不重复，重复提交旧批次只返回当前结果，账号、平台与成人范围独立',t=>{
  const f=fixture(t);f.index();
  const other={source:'other'};
  f.index({...other,items:list(18).map(x=>({...x,...other}))});
  const first=f.pick(),second=f.pick({user:{id:2}}),platform=f.pick(other),wide=f.pick({adult:true});
  const swapped=f.pick({batch:first.daily.batch});
  assert.equal(overlap(first,swapped).length,0);
  assert.notEqual(first.daily.batch,swapped.daily.batch);
  assert.deepEqual(f.pick({batch:first.daily.batch}),swapped);
  assert.deepEqual(f.pick(),swapped);
  assert.deepEqual(f.pick({user:{id:2}}),second);
  assert.deepEqual(f.pick(other),platform);
  assert.deepEqual(f.pick({adult:true}),wide);
  assert.notDeepEqual(ids(first),ids(second));
  assert(platform.items.every(i=>i.source==='other'));
  f.open();assert.deepEqual(f.pick(),swapped);
  assert.equal(f.db.prepare('SELECT count(*) n FROM taste_events').get().n,0);
  f.db.exec('DELETE FROM users WHERE id=1');
  assert.equal(f.db.prepare('SELECT count(*) n FROM daily_featured WHERE uid=1').get().n,0);
  assert.equal(f.db.prepare('SELECT count(*) n FROM daily_featured WHERE uid=2').get().n,1);
});

test('小候选池优先换入全部未见剧，同系列只占一张，不复制凑满也不空转',t=>{
  const f=fixture(t,{items:[...list(4),card(5,{title:'长安'}),card(6,{title:'长安 第二季'}),
    card(7,{collectionId:'清河'}),card(8,{collectionId:'清河'})]});
  f.index();
  const first=f.pick();
  assert.equal(first.items.length,6);
  assert.equal(first.daily.canShuffle,false);
  assert.equal(first.items.filter(i=>i.title.includes('长安')).length,1);
  assert.equal(first.items.filter(i=>['7','8'].includes(i.id)).length,1);
  assert.deepEqual(f.pick({batch:first.daily.batch}),first);
  f.index({source:'demo',items:[card(9),card(10)]});
  const latest=f.pick();assert.deepEqual(ids(latest),ids(first));
  assert.equal(latest.daily.canShuffle,true);
  const moved=f.pick({batch:latest.daily.batch});
  assert.equal(overlap(latest,moved).length,4);
  assert(['9','10'].includes(moved.items[0].id));
});

test('新分级、平台撤权、反馈和火龙核验到期立即生效，换批不绕过授权',t=>{
  let enabled=true;
  const f=fixture(t,{permit:(_,it)=>enabled&&it.source!=='other'});
  f.index();
  const first=f.pick(),old=first.items[0],hidden=first.items[1];
  f.index({source:'demo',items:[{...old,adult:true}]});
  f.rec.configure({id:1},{change:{type:'feedback',action:'block',item:hidden}});
  const next=f.pick();
  assert(!ids(next).includes(old.id)&&!ids(next).includes(hidden.id));
  assert.equal(next.items.length,6);
  const adult={source:'huangguo'};
  f.index({...adult,items:list(20).map(x=>({...x,...adult}))});
  assert.equal(f.pick(adult).items.length,0);
  assert.equal(f.pick({...adult,adult:true}).items.length,6);
  f.verified.add('1');f.verified.add('2');
  f.index({source:'huolong',items:list(10).map(x=>({...x,source:'huolong'}))});
  const live=f.pick({source:'huolong'});assert.deepEqual(ids(live).sort(),['1','2']);
  f.verified.delete('1');
  assert.deepEqual(ids(f.pick({source:'huolong'})),['2']);
  enabled=false;assert.equal(f.pick().items.length,0);
  assert.throws(()=>f.pick({source:'niuniu',adult:true}));
});

test('只读取本人进度，已看一集不等于全剧看完，下载和在看仅降权',t=>{
  const f=fixture(t,{items:list(9),scope:uid=>()=>uid===1});
  f.index();
  f.users.listHistory=id=>id===1?[card(2,{pos:99,dur:100,at:start})]:[];
  f.tasks.push({source:'demo',seriesId:'1',episodes:[{epId:'a',status:'done',bytes:8,file:'a.mp4'}]});
  const watch=(ep,id)=>({...card(id),kind:'watch',at:start,sessionId:'session',episodeId:ep,
      dur:60,watchedMs:59500,coveredMs:59500,totalEpisodes:2});
  f.rec.configure({id:1},{change:{type:'event',events:[watch('a',2),watch('a',3),watch('b',3)]}});
  const first=f.pick();
  assert.deepEqual(ids(first).sort(),['4','5','6','7','8','9']);
  const more=f.pick({batch:first.daily.batch});
  assert(ids(more).includes('1')&&ids(more).includes('2')&&!ids(more).includes('3'));
  const other=f.pick({user:{id:2}});
  const all=[...new Set([...ids(other),...ids(f.pick({user:{id:2},batch:other.daily.batch}))])];
  assert.equal(all.length,9);
});

test('原站主管理员订阅归属 0，成员只用本人订阅，互不影响画像',t=>{
  const f=fixture(t);
  const add=f.db.prepare("INSERT INTO subscriptions VALUES(?,?,?,?,?,1,'{}')");
  add.run(0,'demo','x',start,JSON.stringify({title:'仙侠'}));
  add.run(2,'demo','y',start,JSON.stringify({title:'校园'}));
  const profile=id=>f.rec.configure({id},{}).profile.map(x=>x.tag);
  assert.deepEqual(profile(1),['仙侠']);
  assert.deepEqual(profile(2),['校园']);
});

test('首页按需接入，换批只信任登录身份、旧批号和服务端来源，不请求外网或写入偏好',async t=>{
  const f=fixture(t);
  const server=createServer({recommend:f.rec,users:f.users,sources:f.sources,catalog:f.catalog,
    provider:{},token:'',webDir:process.cwd()});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>server.close());
  const base='http://127.0.0.1:'+server.address().port,headers={'x-auth-token':'one'};
  const get=async query=>fetch(base+'/api/home?source=demo&'+query,{headers});
  const post=body=>fetch(base+'/api/for-you',{method:'POST',headers:{...headers,'content-type':'application/json',origin:base},
    body:JSON.stringify({mode:'featured',source:'demo',owner:'u1',...body})});
  const old=await (await get('page=1')).json();
  assert(!old.daily);assert.deepEqual(old.featured,f.home.featured);
  assert(!(await (await get('page=2&daily=1')).json()).daily);
  const r=await get('daily=1&adult=0');assert.match(r.headers.get('cache-control'),/no-store/);
  const home=await r.json();
  assert.equal(home.featured.length,6);assert.equal(home.items.length,36);
  const batch=home.daily.batch,calls=f.calls;
  const changed=await (await post({batch,user:{id:2},candidates:[card('injected')]})).json();
  assert.equal(changed.items.length,6);assert.equal(f.calls,calls);
  assert(!changed.items.some(i=>i.id==='injected'||'stamp'in i||'hotRank'in i||'firstSeenAt'in i));
  assert.equal(overlap({items:home.featured},changed).length,0);
  assert.equal((await post({source:'',batch})).status,400);
  assert.equal((await post({owner:'u2',batch})).status,401);
  assert.equal((await post({batch:''})).status,400);
  assert.equal(f.db.prepare('SELECT count(*) n FROM daily_featured WHERE uid=2').get().n,0);
  assert.deepEqual((await (await get('daily=1')).json()).featured,changed.items);
  assert.deepEqual(f.home.featured,old.featured);
});

test('账号制下未登录拒绝，儿童只能看已授权剧集，成员换批不越权，18+ 隔离', {timeout:30000},async t=>{
  const {setup,source}=await import('./release24-acl-fixture.mjs');
  const a=await setup({accounts:true});
  t.after(a.close);
  await a.family.library.ready;
  const {actors,req,access,db}=a;
  const home='home?daily=1&page=1&source='+source;
  assert.equal((await req(null,home)).status,401);
  const normal=await req(actors.admin,home);
  assert.equal(normal.status,200);
  assert.equal(normal.data.featured.length,4);
  assert(!normal.data.featured.some(i=>i.adult));
  const wide=await req(actors.admin,home+'&adult=1');
  assert(wide.data.featured.some(i=>i.adult));
  const refresh={mode:'featured',source,batch:normal.data.daily.batch};
  assert.equal((await req(actors.child,'for-you',{...refresh,owner:'u'+actors.child.id})).status,403);
  assert.equal((await req(actors.admin,'family',{action:'approval',uid:actors.child.id,source,seriesId:'1000000101',
    value:true,revision:access.revision()})).status,200);
  const restricted=await req(actors.child,home+'&adult=1');
  assert.equal(restricted.status,200);
  assert.deepEqual(restricted.data.items.map(i=>i.id),['1000000101']);
  assert.deepEqual(restricted.data.featured,[]);
  assert.equal(restricted.data.daily,undefined);
  const member=actors.member;
  access.change(actors.admin,{uid:member.id,action:'update',revision:access.revision(),grants:[],platforms:[source]});
  const login=access.auth(access.login('test_member','test-only-member').token);
  const response=await req(login,home);
  assert.equal(response.status,200);
  const body={...refresh,batch:response.data.daily.batch,owner:'u'+login.id};
  assert.equal((await req(login,'for-you',body)).status,200);
  assert.equal((await req(login,'for-you',{...body,source:'huangguo',adult:true})).status,403);
  assert.equal((await req(login,'for-you',{...body,source:'niuniu'})).status,403);
  assert.equal((await req(login,'for-you',{...body,owner:'u'+actors.admin.id})).status,401);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM daily_featured WHERE uid=?').get(actors.child.id).n,0);
});

test('同平台十二部剧连续一周每天轮换，历史仅保留最近七天与当日',t=>{
  const f=fixture(t,{items:list(12)});f.index();
  let previous=f.pick();
  for(let day=0;day<9;day++){
    f.tick(DAY);f.index();
    const next=f.pick();
    assert.equal(overlap(previous,next).length,0);
    previous=next;
  }
  const {shown,day}=f.db.prepare('SELECT shown,day FROM daily_featured').get();
  assert(JSON.parse(shown).every(([,last])=>day-last<=7));
  assert(!shown.includes('样片')&&!shown.includes('https'));
});

test('九个平台用各自的公开候选换批，评分不取推荐权重',t=>{
  const f=fixture(t);
  for(const id of ['hongguo','qimao','xifan','haokan','huolong','hema','huangguo','huangtao','huangju']){
    const rows=list(30).map(card=>({...card,source:id,title:id+'样片'+card.id}));
    if(id==='huolong')for(const card of rows)f.verified.add(card.id);
    f.index({source:id,items:rows,featured:rows.slice(0,6)});
    const opts={source:id,adult:['huangguo','huangtao','huangju'].includes(id)};
    const first=f.pick(opts);
    assert.equal(first.items.length,6,id);
    const next=f.pick({...opts,batch:first.daily.batch});
    assert.equal(overlap(first,next).length,0);
    assert(next.items.every(card=>card.source===id&&card.title.startsWith(id)&&!card.score));
    assert.deepEqual(f.pick(opts),next);
  }
});

test('过期的空目录不补写虚构曝光，空批次稳定，新鲜片单到达后能正常选片',t=>{
  const f=fixture(t);
  f.index({...f.home,stale:true});
  const empty=f.pick();
  assert.deepEqual(empty.items,[]);
  assert.equal(empty.daily.canShuffle,false);
  assert.deepEqual(f.pick(),empty);
  f.index();
  const filled=f.pick();
  assert.equal(filled.items.length,6);
  assert.notEqual(filled.daily.batch,empty.daily.batch);
  assert.equal(JSON.parse(f.db.prepare('SELECT shown FROM daily_featured').get().shown).length,6);
});

test('本地与在线完成证据只认同一账号和相同分集，新增集时重新参与，原记录不改写',t=>{
  const f=fixture(t,{items:list(6)});
  f.tasks.push({source:'demo',seriesId:'1',totalEpisodes:2,archiveList:{complete:true,total:2,rows:[{id:'a'},{id:'b'}]},
    episodes:[{status:'done',file:'a.mp4',bytes:9},{status:'done',file:'b.mp4',bytes:8}]});
  f.db.prepare('INSERT INTO history_completed VALUES(1,?,?,?,0)').run('demo','1','a');
  const seen=f.db.prepare('INSERT INTO offline_seen VALUES(?,?,1,?)');
  seen.run(2,JSON.stringify(['demo','1','b']),start);
  seen.run(1,JSON.stringify(['demo','1','other']),start);
  f.index();
  assert.equal(f.pick().items.length,6);
  seen.run(1,JSON.stringify(['demo','1','b']),start);
  assert(!ids(f.pick()).includes('1'));
  assert.equal(f.pick({user:{id:2}}).items.length,6);
  f.index({source:'demo',items:[card(1,{totalEpisodes:3})]});
  assert.equal(f.pick().items.length,6);
  assert.equal(f.db.prepare('SELECT COUNT(*) n FROM offline_seen').get().n,3);
});

test('偏好位使用本人看过剧目的主题，主动屏蔽比补足六张优先',()=>{
  const candidates=[card('热1',{hotRank:1}),card('热2',{hotRank:2}),card('新1',{newRank:1}),
    card('新2',{newRank:2}),card('武侠',{tags:['武侠']}),card('科幻',{tags:['科幻']})];
  const seed='test-personal';
  const personal=(topic,feedback=[])=>pickFeatured({candidates,seed,now:start,scopes:[
    {preferences:{feedback},signals:[{...card('已看',{tags:[topic]}),kind:'watch',episodeId:'3',sessionId:'session-1',
      watchedMs:360000,dur:370,coveredMs:360000,at:start-60000,totalEpisodes:30}]}]});
  assert.equal(personal('武侠').items[4].id,'武侠');
  assert.equal(personal('科幻').items[4].id,'科幻');
  const minus=personal('科幻',[{...card('科幻'),action:'block',at:start}]);
  assert.equal(minus.items.length,5);
  assert(!ids(minus).includes('科幻'));
});
