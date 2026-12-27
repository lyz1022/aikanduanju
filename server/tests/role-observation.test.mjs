import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createSubscriptions, subscriptionSchema } from '../subscriptions.mjs';

const source='hongguo', id='101';
const season=n=>({id:String(100+n),season:n,playable:true,episodes:1});
const root={source,id,fillMissing:false,autoSeasons:true};
function setup(t){
  const db=new DatabaseSync(':memory:');
  db.exec('CREATE TABLE users(id INTEGER PRIMARY KEY); INSERT INTO users VALUES(1),(2);'+subscriptionSchema);
  const q=db.prepare('SELECT state,next_check,revision FROM subscriptions WHERE owner=? AND source=? AND vod_id=?');
  const state={now:1000,allowed:true,queue:true,calls:[],jobs:[],seasons:[season(1)],episodes:[{id:'old'}]};
  const catalog={async detail(s,key){
    state.calls.push(key);
    await state.detail?.();
    return structuredClone({source:s,id:key,title:key,seasons:state.seasons,episodes:state.episodes});
  }};
  const downloads={
    async inspectSeries(){
      await state.disk?.();
      return {done:[],canceled:['skip'],failed:[],merged:false,active:false};
    },
    async create(job){state.jobs.push(job);},
    async downloadGroups(){return {tasks:[]};}
  };
  const sub=createSubscriptions({db,downloads,catalog,now:()=>state.now,
    mayObserve:(uid,s)=>uid!==1||s!==source||state.allowed,
    mayQueue:uid=>uid!==1||state.queue});
  t.after(()=>{sub.stop();db.close();});
  return {state,sub,read:(uid=1,key=id)=>q.get(uid,source,key)};
}

test('收回观察权限只推迟本人调度，重新获准后仍可追新集与新季并保留已手动跳过的分集、季度',async t=>{
  const {state,sub,read}=setup(t);
  await sub.save(1,root);
  await sub.save(1,{source,id:'103',fillMissing:false});
  sub.remove(1,source,'103');
  await sub.save(2,{...root,autoSeasons:false,delivery:'notify'});
  const prior=read();
  state.now=prior.next_check;
  state.allowed=false;
  state.calls.length=0;
  state.episodes.push({id:'new'},{id:'skip'});
  state.seasons.push(season(2),season(3));
  await sub.scan();
  assert.equal(read().state,prior.state);
  assert.ok(read().next_check>state.now);
  assert.deepEqual(JSON.parse(read(2).state).known,['old','new','skip']);
  assert.deepEqual(state.calls,[id]);
  assert.equal(state.jobs.length,0);
  const deferred=read();
  await sub.scan();
  assert.deepEqual(read(),deferred);
  assert.equal(sub.notifyRelease({parentIds:[id],seriesId:'102',season:2}),0);
  await assert.rejects(sub.check(1,source,id),{code:'PROTECTED'});
  await assert.rejects(sub.checkSeries(1,source,id),{code:'PROTECTED'});
  assert.deepEqual(state.calls,[id]);
  state.allowed=true;
  state.now=deferred.next_check;
  await sub.scan();
  assert.deepEqual(state.jobs.map(j=>j.episodeIds),[['new']]);
  assert.ok(read(1,'102'));
  assert.equal(read(1,'103'),undefined);
  assert.ok(sub.seasonExcluded(1,'103'));
});

test('仅授权观察且选择只提醒仍可更新目录，不检查本地文件、不下载、不创建新季',async t=>{
  const {state,sub,read}=setup(t);
  state.queue=false;
  let inspections=0;
  state.disk=()=>inspections++;
  await sub.save(1,{...root,delivery:'notify'});
  state.episodes.push({id:'new'});
  state.seasons.push(season(2));
  state.now=read().next_check;
  await sub.scan();
  assert.deepEqual(JSON.parse(read().state).known,['old','new']);
  assert.deepEqual(JSON.parse(read().state).seasons,['101','102']);
  assert.equal(inspections,0);
  assert.equal(state.jobs.length,0);
  assert.equal(read(1,'102'),undefined);
});

for(const stage of ['detail','disk'])test('异步检查中撤权不提交观察基准，恢复后只下载新增集 · '+stage,async t=>{
  const {state,sub,read}=setup(t);
  await sub.save(1,root);
  const prior=read();
  state.now=prior.next_check;
  state.episodes.push({id:'new'});
  state.seasons.push(season(2));
  state[stage]=()=>{state.allowed=false;};
  await sub.scan();
  assert.equal(read().state,prior.state);
  assert.ok(read().next_check>state.now);
  assert.equal(state.jobs.length,0);
  assert.equal(read(1,'102'),undefined);
  state.allowed=true;
  delete state[stage];
  await sub.check(1,source,id);
  assert.deepEqual(state.jobs.map(j=>j.episodeIds),[['new']]);
  assert.ok(read(1,'102'));
});

test('等待目录时先暂停再撤权，旧巡检不能延后新版本，也不能在撤权后提交新订阅',async t=>{
  const {state,sub,read}=setup(t);
  await sub.save(1,root);
  state.now=read().next_check;
  const started=Promise.withResolvers(), pending=Promise.withResolvers();
  state.detail=()=>{started.resolve();return pending.promise;};
  const scan=sub.scan();
  await started.promise;
  const saving=sub.save(1,{source,id:'102'});
  await sub.save(1,{...root,enabled:false});
  const paused=read();
  state.allowed=false;
  pending.resolve();
  await assert.rejects(saving,{code:'PROTECTED'});
  await scan;
  assert.deepEqual(read(),paused);
  assert.equal(read(1,'102'),undefined);
  assert.equal(state.jobs.length,0);
});

test('首批十六条均已撤权时不反复占用到期队列，下一批其他账号可以正常巡检',async t=>{
  const {state,sub,read}=setup(t);
  for(let n=0;n<16;n++)await sub.save(1,{source,id:String(200+n),delivery:'notify'});
  await sub.save(2,{source,id,delivery:'notify'});
  state.calls.length=0;
  state.now=read(2).next_check;
  state.allowed=false;
  await sub.scan();
  assert.deepEqual(state.calls,[]);
  await sub.scan();
  assert.deepEqual(state.calls,[id]);
  await sub.scan();
  assert.deepEqual(state.calls,[id]);
});
