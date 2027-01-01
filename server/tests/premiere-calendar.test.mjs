import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {randomUUID} from 'node:crypto';
import {createFollowCalendar} from '../follow-calendar.mjs';
import {createNoticeCenter} from '../notice-center.mjs';
import {createSubscriptions,subscriptionSchema} from '../subscriptions.mjs';
import {createWishes} from '../hongguo-wishes.mjs';

const source='hongguo',id='7199000000000000123',title='首播预约样本';
const now=Date.UTC(2026,11,29,16,10),oldDate='预计2027年1月2日上线',date='预计2026年12月31日上线';
function calendar(t){
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  db.exec('CREATE TABLE follows(user_id INTEGER,source TEXT,vod_id TEXT,created_at INTEGER);CREATE TABLE users(id INTEGER PRIMARY KEY);'+subscriptionSchema);
  const log=createFollowCalendar({db,now:()=>now});
  const plan=(premiere,extra={})=>({source,id,title,premiere,enabled:true,...extra});
  const list=(row,opts={})=>log.list({uid:1,subscriptionUid:0,follows:[],subscriptions:[row],local:[],
    permit:s=>s===source,rated:v=>v,adult:false,...opts}).items;
  return {db,list,plan,log};
}

test('零本地、零分集的红果预约可单独进入日历，保留时区和日期精度，改期只显示最新一次',t=>{
  const {db,list,plan}=calendar(t);
  const change={status:'upcoming',releaseText:date,previousText:oldDate,changedAt:now,change:'earlier'};
  const row=plan(change);
  const edits=()=>db.prepare('SELECT total_changes() AS n').get().n;
  const before=edits();
  const items=list(row);
  assert.deepEqual(items.map(x=>x.kind),['undated','expected']);
  const expected=items[1];
  assert.equal(expected.id,id);
  assert.equal(expected.date,'2026-12-31');
  assert.equal(expected.local,false);
  assert.equal(expected.subscribed,true);
  assert.equal(expected.premiereStatus,'upcoming');
  assert.equal(expected.shiftDays,-2);
  assert.equal(expected.previousText,oldDate);
  assert.equal(expected.epCount,undefined);
  assert.deepEqual(items,list(row));
  const pending=(stamp,more)=>list(plan({...change,releaseText:stamp,...more})).find(r=>r.kind==='expected');
  for(const stamp of ['', '预计2027年2月上线','预计2027年2月29日上线','预计2月15日上线']){
    const item=pending(stamp,{previousText:'',change:'specified'});
    assert.equal(item.date,undefined);
    assert.equal(item.change,undefined);
    if(stamp==='预计2027年2月上线')assert.equal(item.releaseText,stamp);
  }
  assert.equal(pending('预计1月1日上线').date,'2027-01-01');
  assert.equal(pending(date,{stale:true}).change,undefined);
  assert.equal(edits(),before);
});

test('同平台同剧号只显示一次首播，暂停、撤回、身份待核不当成上线，重合的已播剧不回到预告',t=>{
  const {list,plan}=calendar(t);
  const row=plan({status:'upcoming',releaseText:date});
  const local=[{source,seriesId:'1234567890001',localSeason:2,title:'已上线母剧',upcoming:[{season:1,id,releaseText:date}]}];
  const entries=list(row,{local,follows:[{source,id,title:'旧剧名'}]});
  assert.equal(entries.filter(v=>v.kind==='expected').length,1);
  assert.equal(entries.find(v=>v.kind==='expected').title,title);
  const available=list(row,{local:[{...local[0],upcoming:[{season:1,id,available:true}]}]});
  assert(!available.some(v=>v.kind==='expected'));
  assert.equal(available.filter(v=>v.kind==='released').length,1);
  const [review]=list(plan({status:'review'},{enabled:false,total:12}));
  assert.equal(review.premiereStatus,'review');
  assert.equal(review.epCount,undefined);
  const released=list(plan(undefined,{premieredAt:now,total:10}),{local});
  assert(!released.some(v=>v.kind==='expected'));
  assert.deepEqual(released.filter(v=>v.kind==='released').map(v=>[v.date,v.id,v.dateBasis]),
    [['2026-12-30',id,'firstPlayable']]);
  for(const patch of [{enabled:false},{source:'hema'},{premiere:{status:'canceled',releaseText:date}},
    {premiere:{status:'review',releaseText:date}},{premiere:null,premieredAt:now+1000}]){
    assert(!list({...row,...patch},{permit:()=>true}).some(i=>i.kind!=='undated'));
  }
  assert(!list(row,{owned:new Set([JSON.stringify([source,id])])}).some(i=>i.kind==='expected'));
  assert.deepEqual(list(row,{permit:()=>false}),[]);
  assert.deepEqual(list({...row,adult:true}),[]);
  assert.equal(list({...row,adult:true},{adult:true}).length,2);
});

test('真实订阅调度先落库再发信，待定、定档、改期、上线、入队完整衔接，无需本地母季',async t=>{
  const {db,log,list}=calendar(t);
  db.exec('INSERT INTO users VALUES(1),(2)');
  const show={source,id,title,builtin:true},ep={id:'8999999999999999001',name:'第 1 集',number:1};
  let detail={...show,episodes:[],playable:false,premiere:{status:'upcoming',origin:'rank',releaseText:''}};
  const tasks=[],downloads={shelfTasks:()=>[],async create(t){tasks.push(t.episodeIds);},
    async inspectSeries(){return {active:false,merged:false,done:[],failed:[],canceled:[]};}};
  const subscriptions=createSubscriptions({db,followLog:log,downloads,now:()=>now,catalog:{detail:async()=>detail},
    onPremiere:e=>center.premiere(e)});
  const center=createNoticeCenter({db,now:()=>now,subscriptions,downloads,
    access:{primary:uid=>uid===1},can:()=>true,localScope:()=>()=>false});
  // 在 t.after 关闭数据库前同步取消调度。
  try{
    const agenda=()=>list(subscriptions.list(0)[0]).filter(i=>i.kind!=='undated');
    const messages=()=>center.list(1).items.map(i=>i.subtitle);
    await subscriptions.save(0,{source,id,premiere:true,delivery:'auto'});
    assert.equal(agenda()[0].date,undefined);
    assert.match(messages()[0],/日期尚未公布/);
    detail.premiere.releaseText=oldDate;
    await subscriptions.check(0,source,id);
    assert.equal(agenda()[0].date,'2027-01-02');
    assert.match(messages()[0],/已补充首播日期/);
    detail.premiere.releaseText=date;
    await subscriptions.check(0,source,id);
    assert.equal(agenda()[0].shiftDays,-2);
    assert.match(messages()[0],/提前/);
    assert.deepEqual(tasks,[]);
    detail={...show,episodes:[ep],playable:true,seasonLookupOk:true,noSeasonTable:true,seasons:[]};
    await subscriptions.check(0,source,id);
    assert.deepEqual(agenda().map(i=>i.kind),['released']);
    assert.equal(agenda()[0].scheduledText,date);
    assert.deepEqual(tasks,[[ep.id]]);
    assert.match(messages()[0],/队列/);
    assert.match(messages()[1],/已上线/);
    assert.deepEqual(center.list(2).items,[]);
  }finally{center.stop();subscriptions.stop();}
});

function notices(t){
  const db=new DatabaseSync(':memory:');
  db.exec("PRAGMA foreign_keys=ON; CREATE TABLE users(id INTEGER PRIMARY KEY); INSERT INTO users VALUES(1),(2),(3);"+subscriptionSchema);
  const identities=new Map(),wishes=new Map(),denied=new Set(),revoked=new Set(),marked=new Set();
  function subscribe(owner,change={}){
    const premiereKey=change.premiereKey||randomUUID(),revision=randomUUID();
    const state={title,premiere:{status:'upcoming',releaseText:date},...change,premiereKey};
    db.prepare("INSERT OR REPLACE INTO subscriptions VALUES(?,?,?,?,1,'{}',?,1,?)").run(owner,source,id,revision,JSON.stringify(state),now-100);
    identities.set(owner,{owner,source,id,title,premiereKey,revision:state.premiereRevision??revision,at:now});
  }
  const stop=()=>api?.stop();
  let api;
  function boot(){
    stop();
    api=createNoticeCenter({db,now:()=>now,downloads:{shelfTasks:()=>[]},sources:{get:()=>({name:'红果短剧'})},
      subscriptions:{wishes:uid=>wishes.get(uid)||[]},access:{primary:uid=>uid===1,primaryId:()=>1},
      localScope:()=>()=>false,can:(uid,cap)=>uid!==3&&uid>0&&cap==='subscribe'&&!revoked.has(uid),
      knownMature:k=>marked.has(k),allowed:uid=>!denied.has(uid)});
  }
  boot();
  t.after(()=>{stop();db.close();});
  return {db,wishes,denied,revoked,marked,identities,subscribe,boot,send:(owner,action,patch={})=>api.premiere({...identities.get(owner),action,...patch}),
    list:(uid=1,adult=false)=>api.list(uid,adult).items,act:(uid,action,eventId)=>api.action(uid,{scope:'u'+uid,id:eventId,action})};
}

test('首播通知无需本地视频，主管理员与订阅成员各自可见、去重和已读，重启后重查归属与权限',t=>{
  const a=notices(t);
  for(const owner of [0,2]){
    a.subscribe(owner);
    for(let i=0;i<10;i++)a.send(owner,'reserved',{releaseText:date});
  }
  a.boot();
  assert.equal(a.list().length,1);
  assert.equal(a.list(2).length,1);
  assert.deepEqual(a.list(3),[]);
  assert.deepEqual(a.list(0),[]);
  const receipt=a.list()[0];
  assert.equal(receipt.level,'info');
  assert.match(receipt.subtitle,/预约.*12月31/);
  assert.deepEqual(a.act(1,'open',receipt.id).target,{kind:'detail',source,id});
  assert.equal(a.list()[0].read,true);
  assert.equal(a.list(2)[0].read,false);
  a.revoked.add(2);
  assert.deepEqual(a.list(2),[]);
  a.revoked.delete(2);
  a.marked.add(source+'|'+id);
  assert.deepEqual(a.list(),[]);
  assert.equal(a.list(1,true).length,1);
  a.marked.clear();
  a.denied.add(1);
  assert.deepEqual(a.list(),[]);
  a.denied.clear();
  a.db.prepare('DELETE FROM subscriptions WHERE owner=0').run();
  assert.equal(a.act(1,'open',receipt.id).changed,true);
  a.subscribe(0);
  assert.deepEqual(a.list(),[]);
  a.send(0,'reserved',{releaseText:date});
  assert.equal(a.list().length,1);
  assert.notEqual(a.list()[0].id,receipt.id);
  assert.equal(a.list()[0].read,false);
});

test('日期变化、首次可播、入队为普通消息，只有待核和取消重要；过期证据及非红果不发',t=>{
  const a=notices(t);
  a.subscribe(2,{premiereRevision:'v1'});
  for(const patch of [{source:'huangguo'},{id:'other'},{premiereKey:randomUUID()},{revision:randomUUID()}])
    a.send(2,'reserved',patch);
  assert.deepEqual(a.list(2),[]);
  const {premiereKey}=a.identities.get(2);
  const change=status=>a.subscribe(2,{premiereKey,premiere:{status,releaseText:date}});
  a.send(2,'date',{releaseText:date,previousText:oldDate,change:'earlier'});
  assert.equal(a.send(2,'date',{at:now+2000,releaseText:date,previousText:oldDate,change:'earlier'}),false);
  assert.match(a.list(2)[0].subtitle,/提前.*1月2.*12月31/);
  for(const status of ['review','canceled']){
    change(status);
    a.send(2,status);
    const important=a.list(2).filter(r=>r.level==='warning');
    assert.equal(important.length,1);
    assert.deepEqual(a.act(2,'open',important[0].id).target,{kind:'subscriptions'});
  }
  a.subscribe(2,{premiereKey,premiere:undefined,premieredAt:now});
  for(const reason of ['released','queued'])for(let i=0;i<3;i++)a.send(2,reason);
  assert.equal(a.list(2).filter(r=>r.level!=='info').length,0);
  assert.equal(a.list(2).filter(r=>r.subtitle.includes('已上线')).length,1);
  assert.equal(a.list(2).filter(r=>r.subtitle.includes('队列')).length,1);
});

test('心愿候选通知仅本人可见，按当下分级过滤，跳转心愿单，删除后旧消息失效',t=>{
  const a=notices(t),owner=2,wishKey=randomUUID();
  const revision=randomUUID(),entry={key:wishKey,title,revision,enabled:true,candidates:[{id,title:'不应写入回执的候选标题'}]};
  a.wishes.set(owner,[entry]);
  assert.equal(a.send(owner,'candidate',{owner,source,wishKey,title,at:now,revision:'invalid'}),false);
  for(let i=0;i<3;i++)a.send(owner,'candidate',{owner,source,wishKey,title,at:now,revision});
  assert.deepEqual(a.list(),[]);
  const [r]=a.list(2);
  assert.equal(a.list(2).length,1);
  assert.doesNotMatch(JSON.stringify(r),/候选标题/);
  assert.deepEqual(a.act(2,'open',r.id).target,{kind:'subscriptions',wishes:true});
  entry.candidates[0].adult=true;
  assert.deepEqual(a.list(2),[]);
  assert.equal(a.list(2,true).length,1);
  a.wishes.delete(owner);
  assert.equal(a.act(2,'open',r.id).changed,true);
});

test('接入心愿单实际写入时机，重复检查不重发，主管理员心愿与成员分开，消息里没有候选剧号或心愿键',async t=>{
  const db=new DatabaseSync(':memory:');
  db.exec("CREATE TABLE users(id INTEGER PRIMARY KEY); INSERT INTO users VALUES(1),(2);"+subscriptionSchema);
  const list=createWishes({db,now:()=>now,authorize(){},allowed:()=>true,stopped:()=>false,
    catalog:{searchTitles:async()=>({source,items:[{source,id,title}]})},ratings:()=>({rated:item=>item}),
    notify:event=>center.premiere(event)});
  const center=createNoticeCenter({db,now:()=>now,subscriptions:{wishes:list.list},downloads:{shelfTasks:()=>[]},
    access:{primary:uid=>uid===1},can:()=>true,localScope:()=>()=>false});
  t.after(()=>{center.stop();db.close();});
  const {wishes:[{key}]}=await list.change(0,{action:'add',source,title});
  const [first]=center.list(1).items;
  assert.equal(first.kind,'premiere');
  assert.deepEqual(center.list(2).items,[]);
  await list.change(0,{action:'check',source,key});
  assert.deepEqual(center.list(1).items,[first]);
  const {payload}=db.prepare('SELECT payload FROM inbox_event').get();
  assert(!payload.includes(key)&&!payload.includes(id));
  await list.change(0,{action:'pause',source,key});
  assert.deepEqual(center.list(1).items,[]);
  await list.change(0,{action:'resume',source,key});
  assert.deepEqual(center.list(1).items,[first]);
  list.consume(0,key);
  assert.deepEqual(center.list(1).items,[]);
});
