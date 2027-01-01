import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {setImmediate as next} from 'node:timers/promises';
import {openDb} from '../db.mjs';
import {createSubscriptions} from '../subscriptions.mjs';
import {createFollowCalendar} from '../follow-calendar.mjs';
import {createFollowSeasonCheck} from '../follow-season-check.mjs';
import {createNoticeCenter} from '../notice-center.mjs';
import {seasonCheckLifetime} from '../inbox.mjs';
import {setup} from './release24-acl-fixture.mjs';

const source='hongguo',id='710000000020',firstId='710000000001',other='710000000018';
const review={source,id,targetId:id,firstId,from:20,to:21,episodes:99,title:'样片特别篇',adult:false,revision:randomUUID()};
const change=r=>({state:'blocked',items:[],message:'平台季号有调整',review:r});
const update={source,id:other,targetId:'710000000022',season:22,episodes:10,title:'另一个系列',downloadable:true};
const notAllowed=e=>e.code==='PROTECTED';
const stale=e=>e.code==='BAD_INPUT';

function fixture(t){
  const root=mkdtempSync(path.join(tmpdir(),'shift-review-'));
  let now=Date.UTC(2027,0,1),db,center,service,active,status={};
  const access={primary:uid=>uid===1};
  const actor={uid:1,owner:0,adult:false,checkCurrent(){}};
  const denied=new Set(),hidden=new Set(),shared=new Set(),mature=new Set(),calls=[],tasks=[];
  const family={
    can:(_,k)=>!denied.has(k),platform:(_,s)=>!denied.has(s),limited:()=>false,
    localScope:()=>(_,key)=>!hidden.has(key),
    library:{exclusive:(_,s,key)=>!hidden.has(key)&&!shared.has(key)}
  };
  const downloads={shelfTasks:()=>tasks,async enqueueNewSeason(){assert.fail('复核不得触发下载');}};
  const subscriptions={
    calendarAnchors:()=>[id],calendarCurrent:()=>true,seasonShiftCurrent:()=>true,
    refreshCalendar:async()=>change(review),
    async reviewSeasonShift(owner,row,options){
      calls.push({owner,row,options});
      options.checkCurrent();
      assert.equal(options.token,undefined);
      return {ok:true,state:'preview',token:randomUUID()};
    },
    seasonShiftStatus:()=>status,
    startSeasonShift(owner,row,options){
      options.checkCurrent();
      assert(!active);
      calls.push({owner,row,options});
      active=options;
      status={processing:true,progressText:'正在核实 12/99 集'};
      return {ok:true,state:'processing'};
    }
  };
  function finish(state='applied',message=''){
    if(state==='applied'){
      active.checkCurrent();
      subscriptions.seasonShiftCurrent=()=>false;
    }
    status=state==='blocked'?{error:message}:{};
    active.onFinish({ok:true,state,message});
    active=null;
  }
  const knownMature=k=>mature.has(k),time=()=>now;
  function close(){service?.close();center?.stop();db?.close();}
  function restart(){
    close();
    db=openDb(root);
    db.exec("INSERT OR IGNORE INTO users VALUES(1,'admin','','',1),(2,'member','','',1)");
    center=createNoticeCenter({db,downloads,subscriptions,knownMature,access,now:time,
      can:family.can,allowed:(uid,row)=>family.platform(uid,row.source),localScope:family.localScope});
    service=createFollowSeasonCheck({subscriptions,downloads,family,access,ratings:()=>({has:knownMature}),inbox:center,now:time});
  }
  restart();
  t.after(()=>{close();rmSync(root,{recursive:true,force:true});});
  const run=async recheck=>{
    const {job}=service.start(actor,recheck);
    await next();
    return service.poll(actor,job);
  };
  const list=()=>center.list(actor.uid,actor.adult).items;
  const open=id=>center.action(actor.uid,{scope:'u'+actor.uid,id,action:'open',adult:actor.adult});
  return {actor,denied,hidden,shared,mature,calls,tasks,subscriptions,downloads,access,finish,get active(){return active;},
    run,restart,list,open,now:time,tick:ms=>now+=ms,get db(){return db;},get service(){return service;},get center(){return center;}};
}

test('仅有季号待核也持久投递，预览与确认分开，重启和主动重查不会放宽凭据',async t=>{
  const f=fixture(t);
  const result=await f.run(),{job,reviews:[row]}=result;
  assert.equal(result.failed,1);
  assert.deepEqual(result.items,[]);
  assert.deepEqual(row,{key:row.key,title:review.title,from:20,to:21,episodes:99,canApply:true});
  assert.equal(typeof row.key,'string');
  const [message]=f.list();
  assert.match(message.subtitle,/1 部季号变动待复核/);
  assert.doesNotMatch(message.subtitle,/暂无更新|暂未核实/);
  assert.equal(message.actionLabel,'处理更新');
  for(const value of [id,firstId,review.revision,review.title,job,row.key])assert(!JSON.stringify(message).includes(value));
  for(const value of [id,firstId,review.revision])assert(!JSON.stringify(result).includes(value));
  f.restart();
  assert.equal(f.open(message.id).target.job,job);
  assert.deepEqual(f.service.poll(f.actor,job),result);
  assert.equal(f.service.start(f.actor).pending,true);
  const second=await f.run(job);
  assert.notEqual(second.job,job);
  assert.notEqual(second.reviews[0].key,row.key);
  await assert.rejects(f.service.download(f.actor,job,row.key),stale);
  await assert.rejects(f.service.shift(f.actor,second.job,row.key),stale);
  assert.equal(f.calls.length,0);
  const preview=await f.service.shift(f.actor,job,row.key);
  assert.equal(preview.state,'preview');
  assert.equal(f.calls[0].owner,0);
  assert.equal(f.calls[0].options.actorId,1);
  assert.equal(f.calls[0].options.job,job);
  assert.equal(f.calls[0].row.revision,review.revision);
  assert.equal(f.calls[0].row.key,row.key);
  assert.equal((await f.service.shift(f.actor,job,row.key,preview.token)).state,'processing');
  assert.equal(f.calls[1].options.token,preview.token);
  assert(f.service.busy());
  const reopening=f.service.start(f.actor);
  assert.equal(reopening.pending,true);
  assert.equal(reopening.failed,1);
  assert.deepEqual(reopening.reviews,[{...second.reviews[0],processing:true,canApply:false,progressText:'正在核实 12/99 集'}]);
  assert.match(f.list()[0].subtitle,/1 部正在调整季号/);
  assert.equal((await f.service.shift(f.actor,second.job,second.reviews[0].key,randomUUID())).state,'blocked');
  f.finish();
  assert(!f.service.busy());
  assert.equal(f.service.poll(f.actor,job).processed,true);
  assert.deepEqual(f.service.poll(f.actor,second.job).reviews,[]);
  assert(f.list().every(r=>r.processed&&!r.actionLabel));
  assert.equal((await f.service.shift(f.actor,job,row.key,preview.token)).state,'blocked');
  assert.equal(f.calls.length,2);
});

test('普通新季、季号待核和其他失败分别计数，已入库的移动剧号仍可手动复核',async t=>{
  const f=fixture(t);
  f.tasks.push({source,seriesId:id,status:'done'});
  f.subscriptions.calendarAnchors=()=>[id,other,firstId];
  f.subscriptions.refreshCalendar=async (_,key)=>key===id?change(review):
    key===other?{state:'ok',items:[update]}:{state:'failed',items:[]};
  const result=await f.run();
  assert.equal(result.items.length,1);
  assert.equal(result.reviews.length,1);
  assert.equal(result.failed,2);
  const [msg]=f.list();
  assert.match(msg.subtitle,/1 季更新/);
  assert.match(msg.subtitle,/1 部季号变动待复核/);
  assert.match(msg.subtitle,/1 部暂未核实/);
  await assert.rejects(f.service.shift(f.actor,result.job,result.items[0].key),stale);
  f.subscriptions.calendarAnchors=()=>[id];
  f.subscriptions.refreshCalendar=async()=>({state:'failed',items:[]});
  const failed=await f.run(result.job);
  assert.equal(failed.failed,1);
  assert.equal(f.service.start(f.actor).job,result.job);
  f.subscriptions.seasonShiftCurrent=()=>false;
  const remaining=f.service.poll(f.actor,result.job);
  assert.equal(remaining.failed,1);
  assert.deepEqual(remaining.reviews,[]);
  assert.equal(remaining.items.length,1);
  assert.doesNotMatch(f.list().find(m=>m.id===msg.id).subtitle,/季号变动/);
});

test('待复核按本人、分级、可见范围、文件权限和独占归属实时复查',async t=>{
  const f=fixture(t),{job,reviews:[{key}]}=await f.run();
  const shift=actor=>f.service.shift(actor||f.actor,job,key);
  for(const actor of [{...f.actor,uid:2,owner:2},{...f.actor,owner:1},{...f.actor,adult:true}]){
    await assert.rejects(shift(actor),stale);
  }
  const [message]=f.list();
  assert.deepEqual(f.center.list(2,false).items,[]);
  assert.equal(f.center.action(2,{scope:'u2',id:message.id,action:'open',adult:false}).target,undefined);
  for(const permission of ['admin','files']){
    f.denied.add(permission);
    assert.equal(f.open(message.id).target.job,job);
    assert.equal(f.service.poll(f.actor,job).reviews[0].canApply,false);
    await assert.rejects(shift(),notAllowed);
    f.denied.delete(permission);
  }
  f.shared.add(id);
  assert.equal(f.service.poll(f.actor,job).reviews[0].canApply,false);
  await assert.rejects(shift(),notAllowed);
  f.shared.clear();
  f.hidden.add(id);
  assert.deepEqual(f.service.poll(f.actor,job).reviews,[]);
  await assert.rejects(shift(),notAllowed);
  f.hidden.clear();
  f.mature.add(source+'|'+id);
  assert.deepEqual(f.service.poll(f.actor,job).reviews,[]);
  assert.equal(f.list()[0].actionLabel,undefined);
  await assert.rejects(shift(),notAllowed);
  f.mature.clear();
  for(const permission of [source,'personal','subscribe','download']){
    f.denied.add(permission);
    assert.deepEqual(f.list(),[]);
    assert.equal(f.open(message.id).target,undefined);
    await assert.rejects(shift(),notAllowed);
    f.denied.delete(permission);
  }
  assert.equal(f.calls.length,0);
});

test('后台同一目标防重入，落盘前撤权、换身份或多人共享时不能提交',async t=>{
  const f=fixture(t),{job,reviews:[{key}]}=await f.run();
  for(const revoke of [()=>f.denied.add('files'),()=>f.shared.add(id),()=>f.access.primary=()=>false,
    ()=>f.denied.add(source),()=>f.hidden.add(id),()=>f.mature.add(source+'|'+id)]){
    const send=()=>f.service.shift(f.actor,job,key,randomUUID());
    assert.equal((await send()).state,'processing');
    assert(f.service.busy());
    assert.equal((await send()).state,'blocked');
    revoke();
    assert.throws(f.active.checkCurrent,notAllowed);
    f.finish('blocked','整理权限已变化');
    assert(!f.service.busy());
    f.denied.clear();f.shared.clear();f.hidden.clear();f.mature.clear();f.access.primary=uid=>uid===1;
    assert.equal(f.service.poll(f.actor,job).reviews[0].error,'整理权限已变化');
  }
});

test('复核消息满 24 小时只有已读回执，预览期间跨过截止时刻不能再提交',async t=>{
  const f=fixture(t),{job,reviews:[{key}]}=await f.run();
  const [row]=f.list();
  f.tick(seasonCheckLifetime-1);
  assert.equal(f.open(row.id).target.job,job);
  f.subscriptions.reviewSeasonShift=async(_,r,{checkCurrent})=>{f.tick(1);checkCurrent();assert.fail('已到期');};
  await assert.rejects(f.service.shift(f.actor,job,key),stale);
  f.restart();
  assert.equal(f.list()[0].actionLabel,undefined);
  assert.deepEqual(f.open(row.id),{ok:true,changed:true});
  assert.equal(f.list()[0].read,true);
  await assert.rejects(f.service.shift(f.actor,job,key),stale);
});

test('正式路由只接收本次复核的 job、key、adult 和可选确认令牌',async t=>{
  const f=await setup({accounts:true});
  t.after(f.close);
  const {admin,trusted}=f.actors;
  const targetId=f.details[0].id,record={...review,id:other,targetId};
  let active,applied=false;
  const token=randomUUID();
  Object.assign(f.subscriptions,{
    calendarAnchors:()=>[other],refreshCalendar:async()=>change(record),seasonShiftCurrent:()=>!applied,
    async reviewSeasonShift(owner,r,options){
      options.checkCurrent();
      assert.equal(owner,0);assert.equal(options.actorId,admin.id);assert.equal(r.targetId,targetId);
      assert.equal(options.token,undefined);
      return {ok:true,state:'preview',token};
    },
    startSeasonShift(owner,r,options){
      if(options.token!==token)return {ok:true,state:'blocked',message:'预览失效'};
      active=options;return {ok:true,state:'processing'};
    }
  });
  const check='me/follows/season-check',shift='me/follows/season-shift';
  const {job}=(await f.req(admin,check,{adult:false})).data;
  await next();
  const poll=await f.req(admin,check+'?adult=0&job='+job);
  assert.equal(poll.status,200);
  const [{key,canApply}]=poll.data.reviews;
  assert(canApply);
  const body={job,key,adult:false};
  for(const patch of [{id},{targetId},{revision:review.revision},{from:20},{token:''},{token:null},{token:1},{adult:'0'}])
    assert.equal((await f.req(admin,shift,{...body,...patch})).status,400);
  for(const actor of [trusted,f.actors.member,f.actors.child,null]){
    assert([400,401,403].includes((await f.req(actor,shift,body)).status));
  }
  assert.equal((await f.req(admin,'me/follows/season-download',body)).status,400);
  assert.deepEqual((await f.req(admin,shift,body)).data,{ok:true,state:'preview',token});
  assert.equal((await f.req(admin,shift,{...body,token:randomUUID()})).data.state,'blocked');
  await assert.rejects(f.family.library.add(trusted.id,source,targetId,async()=>{
    assert.equal((await f.req(admin,shift,{...body,token})).status,403);
    assert.equal(applied,false);
    throw Error('模拟并发认领已撤回');
  }),/模拟并发认领已撤回/);
  assert.deepEqual((await f.req(admin,shift,{...body,token})).data,{ok:true,state:'processing'});
  assert.equal((await f.req(admin,shift,{...body,token})).data.state,'blocked');
  f.users.logout(admin.token);
  assert.equal((await f.req(admin,shift,{...body,token})).status,401);
  active.checkCurrent();
  applied=true;
  active.onFinish({ok:true,state:'applied'});
  assert(f.inbox.list(admin.id,false).items.some(r=>r.category==='季号调整'&&r.processed));
  assert.equal(f.db.prepare("SELECT count(*) n FROM family_audit WHERE actor=? AND op='season-shift'").get(admin.id).n,1);
});

test('真实订阅复核令牌在十分钟整失效，只能用于预览时的检查和目标，确认后所有旧入口失效',async t=>{
  const f=fixture(t),{db,now,downloads}=f;
  const live=(id,season)=>({id,season,playable:true,episodes:1,title:'隔离样片'});
  let rows=[live(firstId,1),live(id,20)],writes=0;
  const catalog={
    async loadSeasonCalendar(){return {rows:structuredClone(rows)};},
    async detail(source,id){
      return {source,id,builtin:true,title:'隔离样片',seasonLookupOk:true,seasons:structuredClone(rows),
        finished:true,subscriptionComplete:true,totalEpisodes:1,episodes:[{id:id+'01',number:1,name:'第1集'}]};
    }
  };
  f.tasks.push({source,seriesId:id,builtin:true,status:'done',totalEpisodes:1,library:{season:20},
    episodes:[{index:0,number:1,epId:id+'01',status:'done',file:'S20E01.mp4',bytes:1024}]});
  downloads.reviewSeasonNumber=async({expected,guard})=>{
    assert(guard());
    if(!expected)return {fingerprint:'sample',directory:{before:'Season 20',after:'Season 21'},files:[]};
    assert.equal(expected,'sample');writes++;return {ok:true};
  };
  const sub=createSubscriptions({db,now,downloads,catalog,followLog:createFollowCalendar({db,now})});
  t.after(()=>sub.stop());
  Object.assign(f.subscriptions,sub);
  await sub.save(0,{source,id,delivery:'notify'});
  rows=[live(firstId,1),{id:other,season:20,playable:false,episodes:0,status:'待上线'},live(id,21)];
  const first=await f.run();
  const submit=(job,token)=>f.service.shift(f.actor,job.job,job.reviews[0].key,token);
  const preview=await submit(first);
  assert.equal(preview.state,'preview');
  assert.equal(preview.expiresAt,now()+600_000);
  f.tick(600_000);
  assert.equal((await submit(first,preview.token)).state,'blocked');
  const fresh=await submit(first);
  assert.equal(fresh.state,'preview');
  const second=await f.run(first.job);
  assert.equal((await submit(second,fresh.token)).state,'blocked');
  assert.equal(writes,0);
  assert.equal((await submit(first,fresh.token)).state,'processing');
  assert.equal(f.service.poll(f.actor,first.job).reviews[0].processing,true);
  await next();
  assert.equal(writes,1);
  assert.equal((await submit(first,fresh.token)).state,'blocked');
  assert.equal(f.service.poll(f.actor,second.job).processed,true);
  assert(f.list().every(r=>r.processed&&!r.actionLabel));
});

test('复核快照仅存必要证据，拒绝失效版本、重复目标或混用下载凭据',t=>{
  const f=fixture(t),entry={...review,key:randomUUID()};
  const job={id:randomUUID(),owner:0,adult:false,total:2,checked:2,failed:1,doneAt:f.now(),items:[]};
  for(const invalid of [{revision:''},{revision:undefined},{adult:true},{from:21},{to:0},{episodes:0},{source:'other'}]){
    assert.throws(()=>f.center.seasonChecked(1,{...job,reviews:[{...entry,...invalid}]}),stale);
  }
  for(const patch of [{key:entry.key},{targetId:id}]){
    assert.throws(()=>f.center.seasonChecked(1,{...job,items:[{...update,key:randomUUID(),...patch}],reviews:[entry]}),stale);
  }
  f.center.seasonChecked(1,{...job,reviews:[{...entry,token:randomUUID(),directory:'private',files:['private']}]});
  assert.deepEqual(f.center.seasonResult(1,job.id,false).reviews,[entry]);
});

test('预览期间移除消息，锁内复查立即阻止提交',async t=>{
  const f=fixture(t),{job,reviews:[{key}]}=await f.run();
  const [message]=f.list();
  f.subscriptions.reviewSeasonShift=async(_,row,{checkCurrent})=>{
    f.center.action(1,{id:message.id,scope:'u1',action:'remove',adult:false});
    checkCurrent();
    assert.fail('消息已移除');
  };
  await assert.rejects(f.service.shift(f.actor,job,key),stale);
  assert.deepEqual(f.list(),[]);
});

test('本轮不同发起季对同一剧号给出冲突的新位置，不得按返回先后选择',async t=>{
  const f=fixture(t);
  f.subscriptions.calendarAnchors=()=>[id,other];
  f.subscriptions.refreshCalendar=async(_,key)=>change(key===id?review:{...review,id:other,to:22});
  const result=await f.run();
  assert.deepEqual(result.reviews,[]);
  assert.equal(result.failed,2);
  assert.equal(f.list()[0].actionLabel,undefined);
});

test('确认后不再依赖原请求或消息期限，无轮询也单次投递，重启后按账号、分级和片库权限过滤',async t=>{
  const f=fixture(t),{job,reviews:[{key}]}=await f.run();
  const [original]=f.list();
  f.tick(seasonCheckLifetime-1);
  const token=randomUUID();
  assert.equal((await f.service.shift(f.actor,job,key,token)).state,'processing');
  const callback=f.active.onFinish;
  f.actor.checkCurrent=()=>assert.fail('接收后不得再读取原请求');
  f.tick(1);
  f.finish('applied','已完成季号调整');
  callback({state:'blocked',message:'重复回调不得覆盖'});
  assert.equal(f.service.busy(),false);
  f.restart();
  const [notice,prior]=f.list();
  assert.equal(prior.id,original.id);
  assert.equal(prior.actionLabel,undefined);
  assert.equal(notice.category,'季号调整');
  assert.equal(notice.level,'info');
  assert.equal(notice.actionLabel,undefined);
  assert.match(notice.subtitle,/样片特别篇.*20.*21/);
  assert.equal(f.open(notice.id).target,undefined);
  assert.equal(f.list().length,2);
  const stored=f.db.prepare("SELECT payload FROM inbox_event WHERE kind='seasonShift'").all();
  assert.equal(stored.length,1);
  for(const value of [token,job,key,review.revision])assert(!stored[0].payload.includes(value));
  assert.deepEqual(f.center.list(2,false).items,[]);
  assert.deepEqual(f.center.list(1,true).items,[]);
  for(const [scope,key] of [[f.denied,'admin'],[f.denied,'files'],[f.denied,'hongguo'],[f.hidden,id],[f.mature,source+'|'+id]]){
    scope.add(key);
    assert(!f.list().some(r=>r.id===notice.id));
    scope.delete(key);
  }
});

test('后台失败保留原待核和失败原因，重开沿用原检查截止时间，过期后不能跳转',async t=>{
  const f=fixture(t),{job,reviews:[{key}],expiresAt}=await f.run();
  f.tick(60_000);
  assert.equal((await f.service.shift(f.actor,job,key,randomUUID())).state,'processing');
  f.finish('blocked','原文件顺序已变化，请重新核对');
  const retry=f.service.start(f.actor);
  assert.equal(retry.pending,true);
  assert.equal(retry.reviews[0].canApply,true);
  assert.match(retry.reviews[0].error,/原文件顺序/);
  f.restart();
  const [notice,original]=f.list();
  assert.equal(notice.level,'warning');
  assert.match(notice.subtitle,/原文件顺序/);
  assert.equal(notice.expiresAt,expiresAt);
  assert.equal(f.open(notice.id).target.job,job);
  assert.equal(f.open(original.id).target.job,job);
  assert.equal((await f.service.shift(f.actor,job,key)).state,'preview');
  f.tick(expiresAt-f.now());
  assert(!f.list().some(r=>r.actionLabel));
  assert.equal(f.open(notice.id).target,undefined);
});

test('后台异常信息中的私有路径、令牌和内部参数不进结果或消息',async t=>{
  const f=fixture(t),{job,reviews:[{key}]}=await f.run();
  const token=randomUUID();
  await f.service.shift(f.actor,job,key,token);
  f.finish('blocked','/tmp/private/Season 20 token='+token);
  const result=f.service.poll(f.actor,job);
  assert(result.reviews[0].error);
  const data=f.db.prepare("SELECT payload FROM inbox_event WHERE kind='seasonShift'").get();
  for(const value of [token,job,key,'private'])assert(!data.payload.includes(value));
  for(const value of [token,'private'])assert(!JSON.stringify([f.list(),result]).includes(value));
  assert.equal(f.list()[0].actionLabel,'处理更新');
});
