import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import path from 'node:path';
import {setImmediate as nextTick,setTimeout as delay} from 'node:timers/promises';
import {randomUUID} from 'node:crypto';
import {openDb} from '../db.mjs';
import {createSubscriptions} from '../subscriptions.mjs';
import {createFollowCalendar} from '../follow-calendar.mjs';
import {createFollowSeasonCheck} from '../follow-season-check.mjs';
import {createNoticeCenter} from '../notice-center.mjs';
import {fixture} from './season-number-fixture.mjs';

const source='hongguo',first='7210000000000000001',parent='7210000000000000018',upcoming='7210000000000000080';
const live=(id,season,episodes=2)=>({id,season,episodes,playable:true,title:'样片第'+season+'季'});
async function setup(t,n=2){
  const f=await fixture(t,n);
  const db=openDb(f.dataDir),special=f.input.seriesId,downloads=f.downloads;
  let time=Date.UTC(2027,0,2);
  const now=()=>time;
  const original=[live(first,1),live(parent,18),live(special,20,n)];
  const current=[live(first,1),live(parent,18),{...live(special,21,n),title:'样片特别篇'},
    {id:upcoming,title:'样片第二十季',season:20,episodes:0,playable:false,status:'预计1月16日上线'}];
  const catalog={rows:current,
    async loadSeasonCalendar(){return {rows:structuredClone(catalog.rows)};},
    async detail(s,id){
      const ids=id===special?f.input.episodeIds:[id+'1',id+'2'];
      const d={source:s,id,title:'样片',builtin:true,seasonLookupOk:true,seasons:structuredClone(catalog.rows),
        totalEpisodes:ids.length,episodes:ids.map((id,i)=>({id,name:'第 '+(i+1)+' 集',number:i+1}))};
      catalog.edit?.(d);return d;
    }};
  const followLog=createFollowCalendar({db,now});
  const sub=createSubscriptions({db,downloads,catalog,followLog,now});
  db.exec("INSERT INTO users VALUES(1,'admin','','',1),(2,'member','','',1)");
  const add=(owner,id)=>{
    const child=id===special,revision=randomUUID();
    const state={status:'complete',title:child?'样片特别篇':'样片',done:child?n:2,seasons:original.map(r=>r.id),
      ...(child&&{expectedSeason:{parentId:parent,parentSeason:18,season:20,firstId:first}})};
    db.prepare('INSERT INTO subscriptions VALUES(?,?,?,?,1,?,?,?,1)').run(owner,source,id,revision,
      JSON.stringify({autoSeasons:!child,autoUpdate:true,delivery:'auto',intervalHours:6}),JSON.stringify(state),time+1e5);
    const sample={kind:'subscription',owner,source,id,rev:revision,started:1,verified:state.done};
    if(!child)followLog.observe({...sample,rows:original.slice(0,2)});
    followLog.observe({...sample,rows:original});
  };
  add(0,parent);add(0,special);add(2,parent);
  const actor={uid:1,owner:0,adult:false,checkCurrent(){}};
  const family={can:()=>true,limited:()=>false,platform:()=>true,localScope:()=>()=>true,library:{exclusive:()=>true}};
  const inbox=createNoticeCenter({db,downloads,subscriptions:sub,now,access:{primary:uid=>uid===1},
    can:family.can,localScope:family.localScope,allowed:()=>true});
  const service=createFollowSeasonCheck({subscriptions:sub,downloads,family,ratings:()=>({has:()=>false}),inbox,now});
  t.after(()=>{service.close();inbox.stop();sub.stop();db.close();});
  const read=()=>db.prepare('SELECT * FROM subscriptions ORDER BY owner,vod_id').all();
  const logs=()=>db.prepare('SELECT * FROM follow_calendar_log ORDER BY owner,series').all();
  const agenda=()=>followLog.list({uid:1,subscriptionUid:0,subscriptions:sub.list(0),follows:[],local:[],
    permit:()=>true,rated:r=>r,adult:false}).items.filter(r=>r.kind!=='undated');
  time+=86400000;
  const refresh=()=>sub.refreshCalendar(0,parent);
  const info=await refresh(),row={...info.review,key:randomUUID()};
  assert.equal(info.state,'blocked');assert.equal(row.from,20);assert.equal(row.to,21);
  const job=randomUUID();
  const options={adult:false,actorId:1,job,checkCurrent(){}};
  const request=async(token,overrides={})=>{
    if(token==null)return sub.reviewSeasonShift(0,row,{...options,...overrides});
    const {promise,resolve}=Promise.withResolvers();
    const action=sub.startSeasonShift(0,row,{...options,token,onFinish:resolve,...overrides});
    if(action.state!=='processing')return action;
    const result=await promise;
    await nextTick();
    return result;
  };
  return {f,db,sub,downloads,catalog,service,inbox,actor,special,read,logs,agenda,refresh,row,request,options,
    tick:ms=>time+=ms};
}

test('检查排队、消息和真实整理全流程。确认前 99 集不变，确认后不再待核且正篇可预约',async t=>{
  const s=await setup(t,99);
  const {f,service,inbox,actor}=s;
  const initial=await fs.readFile(f.state),before=s.read(),logs=s.logs();
  const {job}=service.start(actor);
  await nextTick();
  const result=service.poll(actor,job);
  assert.equal(result.failed,1);
  assert.equal(result.items.length,0);assert.equal(result.reviews.length,1);
  const [message]=inbox.list(actor.uid,false).items;
  assert.match(message.subtitle,/季号变动待复核/);
  const route=inbox.action(actor.uid,{scope:'u1',id:message.id,action:'open',adult:false}).target;
  assert.equal(route.job,job);
  const review=token=>service.shift(actor,route.job,result.reviews[0].key,token);
  const preview=await review();
  assert.equal(preview.state,'preview',preview.message);
  assert.equal(preview.files.filter(r=>r.kind==='video').length,99);
  assert.equal(preview.files.filter(r=>r.kind==='nfo'&&r.action==='regenerate').length,100);
  assert(preview.files.some(r=>r.before.endsWith('/tvshow.nfo')&&r.action==='keep'));
  assert.deepEqual(s.read(),before);assert.deepEqual(s.logs(),logs);
  assert.deepEqual(await fs.readFile(f.state),initial);
  await assert.rejects(fs.stat(f.next),{code:'ENOENT'});
  let progress;
  const fileReview=s.downloads.reviewSeasonNumber;
  s.downloads.reviewSeasonNumber=input=>fileReview({...input,onProgress:message=>{
    input.onProgress(message);
    if(message.includes('99 / 99 集'))progress=service.poll(actor,job).reviews[0]?.progressText;
  }});
  const accepted=await review(preview.token);
  assert.equal(accepted.state,'processing',accepted.message);
  assert.equal(service.poll(actor,job).reviews[0].processing,true);
  assert(s.sub.busy());
  for(let i=0;i<2000&&s.sub.busy();i++)await delay(10);
  assert(!s.sub.busy());
  assert.match(progress,/99 \/ 99 集/);
  assert(inbox.list(1,false).items.some(r=>r.category==='季号调整'&&!r.actionLabel));
  assert.equal((await review(preview.token)).state,'blocked');
  assert.equal(service.poll(actor,job).reviews.length,0);
  assert.equal(inbox.list(1,false).items.find(r=>r.id===message.id).processed,true);
  assert.equal(s.downloads.shelfTasks()[0].library.season,21);
  assert.match(await fs.readFile(path.join(f.next,'样片 - S21E99.nfo'),'utf8'),/<season>21<\/season>/);
  assert.equal(JSON.parse(s.read().find(r=>r.vod_id===s.special).state).expectedSeason.season,21);
  assert.deepEqual(s.read().map(r=>[r.options,r.revision,r.next_check]),before.map(r=>[r.options,r.revision,r.next_check]));
  assert.deepEqual(s.logs().filter(r=>r.owner===2),logs.filter(r=>r.owner===2));
  for(let i=0;i<2;i++){
    const check=await s.refresh();
    assert.equal(check.state,'ok',check.message);assert.deepEqual(check.items,[]);
    assert.deepEqual(s.agenda().map(r=>[r.kind,r.season,r.date]).sort(),
      [['expected',20,'2027-01-16'],['released',21,'2027-01-02']]);
  }
});

test('确认只认当前检查和账号。过期、他人、旧目录和未确认改名不能生效',async t=>{
  const s=await setup(t);
  const {f,request}=s,original=await fs.readFile(f.state),before=s.read(),logs=s.logs();
  const first=await request();
  assert.equal(first.state,'preview',first.message);
  for(const alternate of [{actorId:2},{job:randomUUID()},{adult:true}])
    assert.equal((await request(first.token,alternate)).state,'blocked');
  s.tick(10*60_000);
  assert.equal((await request(first.token)).state,'blocked');
  const second=await request();
  await fs.writeFile(path.join(f.dir,'用户的资料.txt'),'test');
  assert.equal((await request(second.token)).state,'blocked');
  assert.equal((await request(second.token)).state,'blocked');
  const third=await request();
  assert(third.files.some(r=>r.action==='keep'));
  s.downloads.hasPendingOrder=()=>true;
  assert.equal((await request(third.token)).state,'blocked');
  assert.deepEqual(s.read(),before);assert.deepEqual(s.logs(),logs);
  assert.deepEqual(await fs.readFile(f.state),original);
  await assert.rejects(fs.stat(f.next),{code:'ENOENT'});
});

test('预览后季号、正片表或分集内容变动均不能落盘，普通巡检不能代替确认',async t=>{
  const s=await setup(t),before=s.logs(),{catalog}=s;
  const source=structuredClone(catalog.rows);
  for(const patch of [
    ()=>catalog.rows[2].season=22,
    ()=>catalog.rows[3].status='预计1月17日上线',
    ()=>catalog.edit=d=>d.episodes.reverse(),
    ()=>catalog.edit=d=>d.seasons.pop(),
    ()=>catalog.edit=d=>d.numberConflict=true,
    ()=>catalog.rows=[...source,live(first,1)]
  ]){
    const preview=await s.request();
    assert.equal(preview.state,'preview',preview.message);
    patch();
    assert.equal((await s.request(preview.token)).state,'blocked');
    catalog.rows=structuredClone(source);catalog.edit=null;
  }
  assert.deepEqual(s.logs(),before);
  await s.sub.check(0,'hongguo',s.special);
  assert.equal(s.downloads.shelfTasks()[0].library.season,20);
  assert.equal((await s.refresh()).state,'blocked');
});

test('后台处理不依赖前端轮询，确认后即使预览到期仍完成且仅反馈一次',async t=>{
  const s=await setup(t);
  const {token}=await s.request();
  const {promise,resolve}=Promise.withResolvers();
  const finished=Promise.withResolvers();
  const original=s.catalog.loadSeasonCalendar;
  s.catalog.loadSeasonCalendar=async(...args)=>{await promise;return original(...args);};
  const notices=[];
  const submit=()=>s.sub.startSeasonShift(0,s.row,{...s.options,token,onFinish:r=>{notices.push(r);finished.resolve();}});
  assert.equal(submit().state,'processing');
  assert.equal(submit().state,'blocked');
  assert(s.sub.seasonShiftStatus(0,s.row).processing);
  assert.equal(s.downloads.shelfTasks()[0].library.season,20);
  s.tick(11*60_000);
  resolve();
  await finished.promise;
  await nextTick();
  assert.deepEqual(notices.map(n=>n.state),['applied']);
  assert.equal(s.downloads.shelfTasks()[0].library.season,21);
  assert.equal(s.sub.busy(),false);
  assert.equal(submit().state,'blocked');
});

test('后台二次核验中撤权，保留待核与原目录，移除已用凭据，允许重新预览',async t=>{
  const s=await setup(t);
  const {token}=await s.request(),previous=s.logs();
  let authorized=true;
  s.catalog.edit=()=>{authorized=false;};
  const denied=await s.request(token,{checkCurrent(){if(!authorized)throw Error('secret');}});
  assert.equal(denied.state,'blocked');
  assert(!denied.message.includes('secret'));
  assert.match(s.sub.seasonShiftStatus(0,s.row).error,/核验/);
  assert.equal(s.downloads.shelfTasks()[0].library.season,20);
  assert.deepEqual(s.logs(),previous);
  assert.equal((await s.request(token)).state,'blocked');
  s.catalog.edit=null;
  const next=await s.request();
  assert.equal((await s.request(next.token)).state,'applied');
});

test('索引已提交而排期未提交，二次预览只同步日历，不重做文件整理',async t=>{
  const s=await setup(t),original=s.logs(),before=s.read();
  const preview=await s.request();
  s.db.exec("CREATE TRIGGER fail_shift BEFORE UPDATE OF info ON follow_calendar_log BEGIN SELECT RAISE(ABORT,'test'); END");
  const failed=await s.request(preview.token);
  assert.equal(failed.state,'blocked');assert.match(failed.message,/文件已就位/);
  assert.deepEqual(s.logs(),original);assert.deepEqual(s.read(),before);
  assert.equal(s.downloads.shelfTasks()[0].library.season,21);
  const index=await fs.readFile(s.f.state);
  s.db.exec('DROP TRIGGER fail_shift');
  const retry=await s.request();
  assert.equal(retry.state,'preview',retry.message);
  assert.deepEqual(retry.files,[]);assert.match(retry.message,/不再调整/);
  assert.equal(retry.directory.before,retry.directory.after);
  assert.equal((await s.request(retry.token)).state,'applied');
  assert.deepEqual(await fs.readFile(s.f.state),index);
  assert.equal((await s.refresh()).state,'ok');
});

test('旧日历同时有 20 和 21 两条特别篇时只保留原上线日，正篇直接发布仍可选',async t=>{
  const s=await setup(t),readLog=s.db.prepare("SELECT info FROM follow_calendar_log WHERE owner=0 AND series=?");
  const before=JSON.parse(readLog.get(parent).info);
  const prior=before.next.find(r=>r.id===s.special);
  before.next.push({...prior,season:21,detected:'2027-01-03',detectedAt:Date.UTC(2027,0,3)});
  prior.stale=true;
  s.db.prepare("UPDATE follow_calendar_log SET info=? WHERE owner=0 AND series=?").run(JSON.stringify(before),parent);
  s.catalog.rows[3]=live(upcoming,20);
  const preview=await s.request();
  assert.equal(preview.state,'preview',preview.message);
  assert.equal((await s.request(preview.token)).state,'applied');
  const checked=await s.refresh();
  assert.equal(checked.state,'ok',checked.message);
  assert.deepEqual(checked.items.map(r=>[r.targetId,r.season]),[[upcoming,20]]);
  const after=JSON.parse(readLog.get(parent).info);
  assert.deepEqual(after.next.filter(r=>r.id===s.special).map(r=>[r.season,r.detected]),[[21,'2027-01-02']]);
  assert.equal(s.downloads.shelfTasks().length,1);
});

test('审核未完成期间平台重用特别篇分集，不能误判正片，旧记录原样保留',async t=>{
  const s=await setup(t),initial=s.logs();
  s.catalog.rows[3]=live(upcoming,20);
  s.catalog.edit=detail=>{if(detail.id===upcoming)detail.episodes[0].id=s.f.input.episodeIds[0];};
  assert.equal((await s.request()).state,'blocked');
  assert.equal((await s.refresh()).state,'blocked');
  assert.equal(s.downloads.shelfTasks()[0].library.season,20);
  assert.deepEqual(s.logs(),initial);
});
