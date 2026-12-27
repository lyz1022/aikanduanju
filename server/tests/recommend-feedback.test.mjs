// 同一时钟、候选、批次种子下对照反馈前后结果，不访问外部目录。
import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {createRecommend} from '../recommend.mjs';
import {rankFeed} from '../recommend-engine.mjs';

const now=Date.UTC(2026,11,26);
const user={id:1},other={id:2};
const item=(id,...tags)=>({source:'demo',id:String(id),title:'剧'+id,tags});
const a=item('a','修真','武侠'),b=item('b','仙侠'),c=item('c','都市');
const ids=r=>r.items.map(i=>i.id);
const action=(item,action,genre)=>({type:'feedback',item,action,genre});
const undo=item=>({type:'undo',item});

function fixture(t,items=[a,b,c],options={}){
  const db=new DatabaseSync(':memory:');
  db.exec('CREATE TABLE users(id INTEGER PRIMARY KEY);INSERT INTO users VALUES(1),(2)');
  db.exec(`CREATE TABLE subscriptions(owner,source,vod_id,created_at,state,enabled,options);
    CREATE TABLE offline_seen(user_id,k,seen,at);`);
  const favorites=[],history=[],library=[];
  let stamp=now;
  const rec=createRecommend({db,now:()=>stamp,catalog:{recommend:async()=>({items:[]})},
    users:{listHistory:uid=>uid===1?history:[],listFavorites:uid=>uid===1?favorites:[]},
    downloads:{shelfTasks:()=>library},...options});
  t.after(()=>{rec.stop();db.close();});
  rec.observe({source:'demo',items});
  const feed=(arg={})=>rec.forYou({user,batch:13,...arg});
  const change=(change,extra={})=>rec.configure(user,{change,...extra}).preferences;
  return {db,rec,library,history,favorites,change,feed,tick:()=>stamp++};
}

test('B08.1 少推荐只降低所选题材，保留本剧和同类；同剧已看和题材反馈可分别撤销',async t=>{
  const {change,feed,tick}=fixture(t);
  change({type:'genres',liked:['仙侠']});
  const baseline=await feed();
  assert.ok(['a','b'].includes(ids(baseline)[0]));
  assert.deepEqual(await feed().then(ids),ids(baseline));
  const saved=change(action(a,'reduceGenre','仙侠')).feedback[0];
  const reduced=await feed();
  assert.equal(ids(reduced)[0],'c');
  assert.deepEqual(ids(reduced).sort(),['a','b','c']);
  assert.equal(saved.genre,'仙侠');
  assert.throws(()=>change(action(a,'reduceGenre','都市')),{code:'BAD_INPUT'});
  assert.throws(()=>change(action(a,'reduceGenre','已完结')),{code:'BAD_INPUT'});
  tick();
  const both=change(action(a,'watched'));
  assert.equal(both.feedback.length,2);
  for(const mode of [undefined,'home','local']){
    const result=await feed({mode,source:'demo',candidates:[a,b,c]});
    assert.deepEqual(ids(result),['c','b']);
  }
  change(undo(saved));
  assert.deepEqual(ids(await feed()),['b','c']);
  change(undo(both.feedback[0]));
  assert.deepEqual((await feed()).items,baseline.items);
});

test('B08.1 兼容旧版反馈与曝光，降低题材不会移除已有屏蔽，重置后同一毫秒提交的操作生效',async t=>{
  const {change,feed,rec,db}=fixture(t);
  const saved={feedback:[{...a,action:'block',at:now-1},{...c,action:'dislike',at:now-1}],liked:['仙侠']};
  db.prepare('INSERT INTO taste_settings VALUES(1,0,?)').run(JSON.stringify(saved));
  change(action(a,'reduceGenre','仙侠'));
  assert.deepEqual(ids(await feed()),['b']);
  const prefs=change({type:'reset'});
  assert.deepEqual(prefs.feedback,[]);assert.deepEqual(prefs.liked,[]);
  assert.equal((await feed()).items.length,3);
  change(action(b,'watched'));
  assert.ok(!ids(await feed()).includes('b'));
  rec.configure(user,{change:{type:'event',events:[{...a,kind:'seen',at:now}]}});
  assert.ok(ids(await feed()).includes('a'));
});

test('B08.2 账号与各访客独立，不写入播放、完播、订阅、收藏或本地已看，重置不删除行为',async t=>{
  const {change,rec,feed,history,favorites,db}=fixture(t);
  const before=await feed({user:other}),guest0=await feed({user:null});
  const table=name=>db.prepare('SELECT * FROM '+name).all();
  const facts=()=>[...table('taste_events'),...table('subscriptions'),...table('offline_seen'),...favorites,...history];
  const original=facts();
  change(action(a,'watched'));change(action(b,'block'));
  assert.deepEqual(ids(await feed()),['c']);
  assert.deepEqual((await feed({user:other})).items,before.items);
  assert.deepEqual((await feed({user:null})).items,guest0.items);
  const {patch}=rec.configure(null,{change:action(c,'watched')});
  const guest={prefs:{[patch.scope]:patch.prefs}};
  assert.deepEqual(ids(await feed({user:null,guest})).sort(),['a','b']);
  assert.deepEqual(ids(await feed({user:null})),ids(guest0));
  assert.deepEqual(ids(await feed({guest})),['c']);
  assert.deepEqual(facts(),original);
  assert.deepEqual(rec.configure(user,{}).profile,[]);
  change({type:'reset'});
  assert.deepEqual(facts(),original);
});

test('B08.3 短剧评分只来自有效平台字段，匹配强度与评分分开，解释对应收藏、订阅、观看或显式偏好',async t=>{
  const {rec,feed,change,favorites}=fixture(t,[{...a,score:'8.5'},{...b,score:true},{...c,score:' '}]);
  const cold=await feed();
  assert.ok(cold.items.every(i=>!i.affinity));
  assert.deepEqual(cold.items.filter(i=>i.score).map(i=>i.score),[8.5]);
  favorites.push({...item(4,'仙侠'),at:now});
  const warm=await feed();
  for(const entry of warm.items.filter(i=>i.id!=='c')){
    assert.ok(entry.affinity>0&&entry.affinity<=100);
    assert.match(entry.explanation,/收藏.*仙侠/);
    assert.doesNotMatch(entry.reason,/常看/);
  }
  assert.equal(warm.items.find(i=>i.id==='b').score,undefined);
  for(const [kind,what] of [['history','观看'],['follow','追剧'],['download','下载'],['subscribe','订阅']]){
    const res=rankFeed({now,candidates:[b],signals:[{...item('signal','仙侠'),kind,at:now}]});
    assert.ok(res.items[0].explanation.includes(what));
  }
  const shared=rankFeed({now,candidates:[b],signals:[{...item('signal','仙侠'),kind:'shared',at:now}]});
  assert.doesNotMatch(shared.items[0].explanation,/你下载|你订阅/);
  change({type:'genres',liked:['都市']});
  assert.match((await feed()).items.find(i=>i.id==='c').explanation,/偏好.*都市/);
  rec.observe({source:'demo',items:[{...a,score:null}]});
  assert.equal((await feed()).items.find(i=>i.id==='a').score,undefined);
});

test('B08.3 固定小池换批不回填上一批、已看或同组短剧，允许从首批重新浏览',async t=>{
  const one={...a,collectionId:'show'},two={...b,collectionId:'show'};
  const {feed,change}=fixture(t,[one,two,c]);
  const first=await feed({batch:0});
  assert.equal(first.items.length,2);
  const key=it=>it.source+'|'+it.id;
  const next=await feed({batch:1,exclude:[key(one)]});
  assert.deepEqual(ids(next),['c']);
  const done=await feed({batch:2,exclude:first.items.map(key)});
  assert.deepEqual(ids(done),[]);assert.equal(done.basis.exhausted,true);
  assert.deepEqual(ids(await feed({batch:0})),ids(first));
  change(action(one,'watched'));
  assert.deepEqual(ids(await feed()),['c']);
});

test('B08.3 隐藏分级时不返回本地标记作品及过往反馈，关闭和重开保持数据不变',async t=>{
  const {library,feed,change,rec,db}=fixture(t);
  change(action(a,'watched'));
  library.push({source:'demo',seriesId:'a',libraryData:{adult:true}},{source:'demo',seriesId:'b',libraryData:{adult:true}});
  const before=db.prepare('SELECT * FROM taste_settings').all();
  assert.deepEqual(change().feedback,[]);
  assert.deepEqual(ids(await feed()),['c']);
  assert.throws(()=>change(action(b,'watched')),{code:'BAD_INPUT'});
  const extended=rec.configure(user,{adult:true});
  assert.equal(extended.preferences.feedback[0].id,'a');
  assert.deepEqual(ids(await feed({adult:true})).sort(),['b','c']);
  assert.deepEqual(db.prepare('SELECT * FROM taste_settings').all(),before);
  change(undo(extended.preferences.feedback[0]),{adult:true});
  assert.deepEqual(ids(await feed({adult:true})).sort(),['a','b','c']);
});

test('B08 仅重置推荐反馈保留兴趣题材、观看学习及其他范围的记录',async t=>{
  const f=fixture(t);
  f.favorites.push({...item(4,'武侠'),at:now});
  f.change({type:'genres',liked:['仙侠'],disliked:['冒险']});
  f.change(action(a,'watched'));
  f.change(action({...c,adult:true},'watched'),{adult:true});
  const ordinary=f.change({type:'resetFeedback'});
  assert.deepEqual(ordinary.feedback,[]);
  assert.deepEqual(ordinary.liked,['仙侠']);assert.deepEqual(ordinary.disliked,['冒险']);
  assert.ok(f.rec.configure(user,{}).profile.some(p=>p.tag==='武侠'));
  assert.deepEqual(f.change(undefined,{adult:true}).feedback.map(x=>x.id),['c']);
});

test('B08/R07 权限变更立即过滤热缓存、首页、本地、个性化及访客，撤销后不串权限或丢反馈',async t=>{
  const permitted=new Set(['a','b','c','seed','fav','local','sub']);
  const calls=new Set();
  const allowed=(uid,it)=>{
    calls.add(uid);
    assert.ok(it.id&&it.source);
    return uid===2||permitted.has(it.id);
  };
  const {feed,change,rec,db,history,favorites}=fixture(t,[a,b,c],{allowed});
  history.push({...item('seed','武侠'),at:now});
  favorites.push({...item('fav','科幻'),at:now});
  db.prepare("INSERT INTO subscriptions VALUES(1,'demo','sub',?,?,1,'{}')").run(now,JSON.stringify({title:'重生'}));
  db.prepare("INSERT INTO offline_seen VALUES(1,?,1,?)").run(JSON.stringify(['demo','local','e1']),now);
  rec.observe({source:'demo',items:[item('local','冒险')]});
  change(action(a,'watched'));
  assert.ok(rec.configure(user,{}).profile.length>=4);
  const guest={prefs:{0:{feedback:[{...a,action:'watched',at:now}]}}};
  await feed();assert.ok((await feed()).cached);
  permitted.clear();permitted.add('c');
  const visible=rec.configure(user,{});
  assert.deepEqual(visible.profile,[]);assert.deepEqual(visible.preferences.feedback,[]);
  assert.throws(()=>change(action(b,'watched')),{code:'BAD_INPUT'});
  rec.configure(user,{change:{type:'event',events:[{...b,kind:'seen',at:now}]}});
  assert.equal(db.prepare('SELECT count(*) n FROM taste_events').get().n,0);
  change({type:'resetFeedback'});
  for(const mode of [undefined,'home','local']){
    const args={mode,source:'demo',candidates:[a,b,c],adult:true};
    assert.deepEqual(ids(await feed(args)),['c']);
    assert.deepEqual(ids(await feed({...args,user:null,guest,seeds:history})),['c']);
  }
  const patch=rec.configure(null,{guest,change:{type:'genres',liked:['历史']}});
  assert.doesNotMatch(JSON.stringify(patch),/剧a/);
  assert.deepEqual(patch.patch.keepFeedback,[0]);
  assert.ok(ids(await feed({user:other})).includes('a'));
  permitted.add('a');assert.equal(change().feedback[0].id,'a');
  permitted.add('b');assert.ok(ids(await feed()).includes('b'));
  assert.deepEqual(calls,new Set([0,1,2]));
});

test('B08.1 使用核实的本地同剧组标识过滤其他季，拒绝同名不同剧猜测',async t=>{
  const {library,change,feed}=fixture(t,[a,b,{...c,title:a.title}]);
  for(const id of ['a','b'])library.push({source:'demo',seriesId:id,library:{groupId:'confirmed-group'}});
  change(action(a,'watched'));
  assert.deepEqual(ids(await feed()),['c']);
  assert.deepEqual(ids(await feed({mode:'local',candidates:[{...b,groupId:'confirmed-group'},c]})),['c']);
});

test('B08/R07 权限回调能看见后补的本地分级，手改成人显示参数不可绕过',async t=>{
  const {feed,library,change}=fixture(t,[a,b,c],{allowed:(_uid,item)=>!item.adult});
  library.push({source:'demo',seriesId:'b',libraryData:{adult:true}});
  assert.deepEqual(ids(await feed({adult:true})).sort(),['a','c']);
  assert.throws(()=>change(action(b,'watched'),{adult:true}),{code:'BAD_INPUT'});
});

test('B08.3 开启扩展范围后同一已核实作品只展示一次，换批跨范围不重复',async t=>{
  const one={...a,groupId:'verified'},two={...b,groupId:'verified',adult:true};
  const {feed,change}=fixture(t,[one,two,c]);
  const first=await feed({adult:true,batch:0});
  assert.equal(first.items.length,2);
  assert.equal(first.items.filter(i=>i.groupId==='verified').length,1);
  const done=await feed({adult:true,batch:1,exclude:first.items.map(i=>i.source+'|'+i.id)});
  assert.deepEqual(done.items,[]);
  change(action(one,'watched'));
  assert.deepEqual(ids(await feed({adult:true})),['c']);
});

test('B08.3 展示去重的季标题在后续换批仍不重复，个人屏蔽不通过标题推断跨源身份',async t=>{
  const one={...a,title:'旧雨第一季'},two={...b,title:'旧雨第二季'};
  const {feed}=fixture(t,[one,two]);
  const first=await feed({batch:0});
  assert.equal(first.items.length,1);
  assert.equal((await feed({batch:1,exclude:first.items.map(i=>i.source+'|'+i.id)})).items.length,0);
});
