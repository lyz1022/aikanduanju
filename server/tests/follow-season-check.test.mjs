import {test} from "node:test";
import assert from "node:assert/strict";
import {setImmediate as next} from "node:timers/promises";
import {createFollowSeasonCheck} from "../follow-season-check.mjs";
import {setup} from "./release24-acl-fixture.mjs";

const source="hongguo", parent="710000000001", group="g1";
const id=n=>String(710000000000+n);
const row=n=>({source,id:parent,targetId:id(n),title:"新季"+n,season:n,episodes:1,downloadable:true});
const jobPath="me/follows/season-check",selectPath="me/follows/season-download";
function fake(){
  const tasks=[],claims=[],calls=[];
  const subscriptions={
    calendarCurrent:()=>true,calendarAnchors:()=>[parent,parent,id(8)],
    async refreshCalendar(uid,p){
      calls.push(p);
      if(p!==parent)throw Error("hidden");
      return {state:"ok",items:[row(2),row(3),row(4),{...row(5),adult:true}]};
    },
    async calendarDownload(uid,r){
      const detail={id:r.targetId,source,seasons:[{id:parent,season:1},{id:r.targetId,season:r.season,episodes:1}],
        episodes:[{id:id(19)}]};
      return {state:"ready",detail,review:()=>true};
    }
  };
  const downloads={shelfTasks:()=>tasks,async enqueueNewSeason(detail,review,p){
    const stop=review();if(stop)return stop;
    tasks.push({source,seriesId:detail.id,library:p,status:"queued",episodes:[{epId:id(19)}]});
    return {ok:true,state:"queued",message:"已加入下载"};
  }};
  const family={limited:()=>false,platform:()=>true,can:()=>true,localScope:()=>()=>true,
    library:{async add(uid,s,key,fn){const value=await fn();claims.push([uid,key]);return value;}}};
  const actor={uid:1,owner:0,adult:false,checkCurrent(){}};
  let time=1000;
  const service=createFollowSeasonCheck({subscriptions,downloads,family,ratings:()=>({has:()=>false}),now:()=>time});
  const ready=async()=>{
    const {job}=service.start(actor);
    for(let i=0;i<10;i++){await next();const result=service.poll(actor,job);if(result.done)return result;}
    assert.fail("查询未结束");
  };
  return {tasks,calls,subscriptions,downloads,family,actor,service,claims,ready,tick:n=>time+=n};
}

test("追剧全量手动刷新合并并发，失败隔离，默认无下载，只提交所选两季且不重下",async()=>{
  const f=fake(),{actor,service}=f;
  const first=service.start(actor);
  assert.equal(service.start(actor).job,first.job);
  const {job,items,total,failed,checked}=await f.ready();
  assert.deepEqual([total,failed,checked,f.calls.length,items.length],[2,1,2,2,3]);
  assert.equal(f.tasks.length,0);
  assert.doesNotMatch(JSON.stringify(items),/7100000000|hidden/);
  const submit=n=>service.download(actor,job,items.find(i=>i.season===n).key);
  await Promise.all([submit(2),submit(2)]);
  await submit(4);
  assert.equal((await submit(4)).state,"existing");
  assert.deepEqual(f.claims,[[1,id(2)],[1,id(4)]]);
  assert.deepEqual(f.tasks.map(t=>t.seriesId),[id(2),id(4)]);
  assert.deepEqual(service.poll(actor,job).items.map(r=>r.season),[3]);
  assert.equal(service.busy(),false);
});

test("结果不能跨用户、跨分级、过期或伪造，撤权和目录数量变化停止入队",async()=>{
  const f=fake(),{actor,service}=f;
  const {job,items}=await f.ready();
  const pick=items[0].key;
  assert.throws(()=>service.poll({...actor,uid:2},job));
  assert.throws(()=>service.poll({...actor,adult:true},job));
  await assert.rejects(service.download(actor,job,id(4)));
  f.family.can=()=>false;
  await assert.rejects(service.download(actor,job,pick));
  f.family.can=()=>true;
  const read=f.subscriptions.calendarDownload;
  f.subscriptions.calendarDownload=async(...args)=>{
    const d=await read(...args);d.detail.seasons[1].episodes=2;return d;};
  assert.equal((await service.download(actor,job,pick)).state,"blocked");
  f.subscriptions.calendarDownload=async(...args)=>({...await read(...args),review:()=>false});
  await assert.rejects(service.download(actor,job,pick));
  f.tick(24*60*60*1000);
  await assert.rejects(service.download(actor,job,pick));
  assert.deepEqual(f.claims,[]);
});

test("勾选后原有订阅先入队，锁内核对任务归属并阻止重复",async()=>{
  const f=fake();
  const {job,items}=await f.ready();
  const read=f.subscriptions.calendarDownload;
  f.subscriptions.calendarDownload=async(...args)=>{
    const d=await read(...args);
    f.tasks.push({source,seriesId:d.detail.id,status:"running",library:{season:2},episodes:[{epId:id(19)}]});
    return d;
  };
  assert.equal((await f.service.download(f.actor,job,items.find(r=>r.season===2).key)).state,"existing");
  assert.equal(f.tasks.length,1);
});

test("正式 HTTP 路由仅允许已授权账号按本人本轮凭据提交，无客户端剧号入口",async t=>{
  const a=await setup({accounts:true});t.after(a.close);
  const {admin,member,child,guest}=a.actors;
  const f=fake();
  Object.assign(a.subscriptions,f.subscriptions);
  a.downloads.enqueueNewSeason=f.downloads.enqueueNewSeason;
  for(const who of [child,member,guest,null]){
    const result=await a.req(who,jobPath,{adult:false});
    assert.ok([401,403].includes(result.status),String(result.status));
  }
  const begin=await a.req(admin,jobPath,{adult:false});
  assert.equal(begin.status,200,begin.text.slice(0,120));
  const {job}=begin.data;
  const poll=await a.req(admin,jobPath+'?adult=0&job='+job);
  assert.ok(poll.data.done);
  const key=poll.data.items[0].key;
  assert.equal((await a.req(admin,selectPath,{job,key,adult:false,id:id(4)})).status,400);
  assert.equal((await a.req(admin,selectPath,{job,key,adult:false})).data.state,"queued");
  assert.equal(f.tasks.length,1);
  assert.ok(a.family.library.owns(admin.id,source,f.tasks[0].seriesId));
});

test("已下载、已排队、已撤订和分级受限均从检查结果消失，不影响其他账号",async()=>{
  const f=fake();
  const {job}=await f.ready();
  f.tasks.push({source,seriesId:id(2),status:"queued"},{source,seriesId:id(3),status:"done",episodes:[{status:"done",bytes:8}]});
  assert.deepEqual(f.service.poll(f.actor,job).items.map(r=>r.season),[4]);
  f.family.localScope=()=>()=>false;
  assert.equal(f.service.poll(f.actor,job).items.length,3);
  f.subscriptions.calendarCurrent=()=>false;
  assert.deepEqual(f.service.poll(f.actor,job).items,[]);
  assert.equal(f.claims.length,0);
});

test("退出进度弹窗后仍向发起人投递一次，重启可继续勾选或重新检查，旧消息不被覆盖",async t=>{
  const a=await setup({accounts:true});t.after(a.close);
  const {admin}=a.actors,f=fake();
  Object.assign(a.subscriptions,f.subscriptions);
  const actor={...f.actor,uid:admin.id};
  let release;
  const hold=new Promise(r=>release=r);
  const original=a.subscriptions.refreshCalendar;
  a.subscriptions.refreshCalendar=async(...args)=>{await hold;return original(...args);};
  const open=()=>createFollowSeasonCheck({subscriptions:a.subscriptions,downloads:f.downloads,family:f.family,
    ratings:()=>({has:()=>false}),inbox:a.inbox});
  const list=()=>a.inbox.list(admin.id,false).items.filter(m=>m.kind==="seasonCheck");
  const first=open();
  const running=first.start(actor);
  assert.equal(first.start(actor).job,running.job);
  assert.deepEqual(list(),[]);
  // 没有执行 poll，直接等消息。所有更新来自同一批检查。
  release();await next();
  const [event]=list();
  assert.equal(list().length,1);
  assert.equal(event.actionLabel,"处理更新");
  assert.equal(f.calls.length,2);
  assert(!JSON.stringify(event).includes(running.job));
  first.close();
  const service=open();
  const {scope}=a.inbox.list(admin.id,false);
  const action=a.inbox.action(admin.id,{action:"open",id:event.id,scope,adult:false});
  assert.equal(action.target.job,running.job);
  const batch=service.poll(actor,action.target.job);
  assert.equal(batch.items.length,3);
  assert.equal(batch.expiresAt,batch.doneAt+86400000);
  assert.equal(service.start(actor).pending,true);
  assert.throws(()=>service.start(actor,"wrong"));
  assert.throws(()=>service.poll({...actor,uid:a.actors.member.id},running.job));
  assert.equal(f.calls.length,2);
  const one=batch.items[0];
  await service.download(actor,running.job,one.key);
  const left=service.start(actor);
  assert.equal(left.pending,true);
  assert.equal(left.items.length,2);
  assert.equal(f.tasks.length,1);
  const again=service.start(actor,running.job);
  assert.notEqual(again.job,running.job);
  assert.equal(service.start(actor,running.job).job,again.job);
  await next();
  assert.equal(list().length,2);
  assert.equal(f.calls.length,4);
  assert.equal(service.poll(actor,running.job).items.length,2);
  assert.throws(()=>service.start(actor,running.job));
  const newest=service.start(actor);
  assert.equal(newest.job,again.job);
  for(const item of newest.items)await service.download(actor,newest.job,item.key);
  assert.equal(service.poll(actor,running.job).items.length,0);
  assert.equal(f.tasks.length,3);
  f.subscriptions.refreshCalendar=a.subscriptions.refreshCalendar=async()=>({state:"ok",items:[]});
  const clean=service.start(actor);
  assert(!clean.pending);
  await next();
  assert.equal(list()[0].subtitle,"暂无更新");
  assert.equal(list()[0].actionLabel,undefined);
  assert.equal(list().length,3);
  assert.equal(f.tasks.length,3);
  service.close();
});

test("24 小时按任务完成计时，过期时禁止打开、提交和再次提示，处理中同样复核过期",async()=>{
  const f=fake();
  const {job,items,doneAt,expiresAt}=await f.ready();
  assert.equal(expiresAt-doneAt,86400000);
  f.tick(86400000-1);
  assert.equal(f.service.start(f.actor).pending,true);
  assert.equal(f.service.poll(f.actor,job).items.length,3);
  const old=f.subscriptions.calendarDownload;
  f.subscriptions.calendarDownload=async(...args)=>{const proof=await old(...args);f.tick(1);return proof;};
  await assert.rejects(f.service.download(f.actor,job,items[0].key));
  assert.throws(()=>f.service.poll(f.actor,job));
  await assert.rejects(f.service.download(f.actor,job,items[1].key));
  assert.throws(()=>f.service.start(f.actor,job));
  assert.deepEqual(f.tasks,[]);
  assert.notEqual(f.service.start(f.actor).job,job);
});

test("正式路由在待处理时先返回原任务，重查只接受当前未过期的任务号",async t=>{
  const a=await setup({accounts:true});t.after(a.close);
  const {admin}=a.actors,f=fake();
  Object.assign(a.subscriptions,f.subscriptions);
  const kick=async options=>a.req(admin,jobPath,{adult:false,...options});
  const {job}= (await kick()).data;
  await next();
  const pending=await kick();
  assert.equal(pending.data.pending,true);
  assert.equal(pending.data.job,job);
  assert.equal(f.calls.length,2);
  for(const options of [{recheck:true},{recheck:"bad"},{id:parent},{job}]){
    assert.equal((await kick(options)).status,400);
  }
  const second=await kick({recheck:job});
  assert.equal(second.status,200);
  assert.notEqual(second.data.job,job);
  await next();
  assert.equal(f.calls.length,4);
  assert.equal((await a.req(admin,jobPath+'?adult=0&job='+job)).data.items.length,3);
  assert.deepEqual(f.tasks,[]);
});

test("消息写入未落库不能丢弃已完成的选择，也不误报已投递",async()=>{
  const f=fake();
  for(const write of [()=>false,()=>{throw Error("write failed");}]){
    const log=[];
    const service=createFollowSeasonCheck({...f,ratings:()=>({has:()=>false}),
      log:line=>log.push(JSON.parse(line)),inbox:{seasonChecked:write,seasonResult:()=>undefined}});
    const {job}=service.start(f.actor);
    await next();
    const result=service.poll(f.actor,job);
    assert(result.done && result.noticeFailed);
    assert.equal(result.items.length,3);
    assert.equal(service.start(f.actor).pending,true);
    assert.deepEqual(log,[{event:"season_check_notice_failed"}]);
    service.close();
  }
});

test("自动追季已全部入队时旧入口和待处理提示同步失效，处理框不再允许重复提交",async t=>{
  const a=await setup({accounts:true});t.after(a.close);
  const {admin}=a.actors,f=fake(),items=[row(2),row(3)];
  f.subscriptions.refreshCalendar=async()=>({state:"ok",items});
  Object.assign(a.subscriptions,f.subscriptions);
  const shelf=a.downloads.shelfTasks;
  a.downloads.shelfTasks=()=>[...shelf(),...f.tasks];
  const actor={...f.actor,uid:admin.id};
  const service=createFollowSeasonCheck({subscriptions:a.subscriptions,downloads:a.downloads,
    family:a.family,ratings:()=>({has:()=>false}),inbox:a.inbox});
  const list=()=>a.inbox.list(admin.id,false);
  const {job}=service.start(actor);
  await next();
  const {scope}=list(),message=()=>list().items.find(m=>m.kind==="seasonCheck");
  const initial=service.poll(actor,job);
  assert.equal(initial.items.length,2);
  const msg=message().id;
  assert.equal(message().actionLabel,"处理更新");
  for(const [i,item]of items.entries()){
    await a.family.library.add(admin.id,source,item.targetId,async()=>{
      f.tasks.push({source,seriesId:item.targetId,status:i?"queued":"done",episodes:i?[]:[{status:"done",bytes:42}]});
      return {source,seriesId:item.targetId,result:{state:"queued"}};
    });
    if(!i){
      assert.equal(service.start(actor).items.length,1);
      assert.equal(message().actionLabel,"处理更新");
    }
  }
  assert.equal(message().processed,true);
  assert.equal(message().actionLabel,undefined);
  assert.equal(message().subtitle,"已全部处理");
  const result=a.inbox.action(admin.id,{action:"open",id:msg,scope,adult:false});
  assert(result.changed&&!result.target);
  assert.equal(service.poll(actor,job).processed,true);
  assert.equal((await service.download(actor,job,initial.items[0].key)).state,"existing");
  assert.notEqual(service.start(actor).job,job);
  assert.equal(f.tasks.length,2);
  service.close();
});
