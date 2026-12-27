// 最终组合回归。临时片库与本地目录替身，不依赖外部来源或正式数据。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {PassThrough} from 'node:stream';
import {once} from 'node:events';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {setTimeout as wait} from 'node:timers/promises';
import {execFileSync} from 'node:child_process';
import {seasonFacts} from '../season-facts.mjs';
import {seasonStatus} from '../season-status.mjs';
import {createSubscriptions} from '../subscriptions.mjs';
import {createDownloads} from '../downloads.mjs';
import {openDb} from '../db.mjs';

const hour=3600000;
const gapCases=[['万妖',4,70,5,56],['万妖',5,65,59],['万妖',9,108,106],['九恶妃',4,300,148],
  ['大乾',8,312,97],['大乾',12,370,141,142],['聚宝仙盆',9,100,59],['聚宝仙盆',10,200,23],
  ['聚宝仙盆',11,200,144],['逆江湖',13,101,12],['仙帝',1,114,45]];
const disputed=[['典狱长',1,130,129],['心动',4,123,91],['仙帝',3,131,130]];
const source='hongguo';
const makeId=i=>String(7800000000000000000n+BigInt(i));
const entry=(n,k=n)=>({name:'第 '+n+' 集',id:String(8000000000000000000n+BigInt(k))});
async function base(t){
  const dataDir=await fs.mkdtemp(path.join(tmpdir(),'aikan24-combined-'));
  const db=openDb(dataDir);
  db.exec("INSERT INTO users(username,phash,salt,created_at) VALUES ('person1','','',0),('person2','','',0)");
  let now=100000;
  const f={dataDir,db,now:()=>now,advance:()=>{now+=6*hour;}};
  t.after(async()=>{await f.stop?.();db.close();await fs.rm(dataDir,{recursive:true,force:true,maxRetries:3});});
  return f;
}
async function site(t){
  const f=await base(t),directory=new Map(),disk=new Map(),calls=[],jobs=[],merges=[],active=new Set();
  const key=(src,id)=>src+'|'+id;
  const catalog={async detail(src,id){
    calls.push(key(src,id));
    const data=directory.get(key(src,id));assert.ok(data,'来源必须逐一匹配');
    return structuredClone(data);
  }};
  const downloads={
    hasReservedSeason:(src,id)=>active.has(key(src,id)),
    async inspectSeries(src,id,d){
      const target=key(src,id),m=disk.get(target);
      return {done:d.episodes.map(e=>e.id).filter(v=>m.done.has(v)),canceled:[...m.canceled],failed:[...m.failed],
        active:active.has(target),orderPending:!!m.pending};
    },
    async create(job){
      assert.ok(job.shouldRun());
      const k=key(job.source,job.id);
      assert.ok(!active.has(k));
      active.add(k);jobs.push(job);
    },
    async mergeSeries(src,id){merges.push(key(src,id));}
  };
  const sub=createSubscriptions({db:f.db,catalog,downloads,now:f.now});
  f.stop=()=>sub.stop();
  function add(i,title,total,skip=[],verified=total,src=source){
    const id=makeId(i);
    const all=Array.from({length:verified},(_,n)=>entry(n+1,i*10000+n+1));
    const episodes=all.filter((_,n)=>!skip.includes(n+1));
    const d={source:src,id,title,totalEpisodes:total,builtin:src===source,finished:true,episodes,subscriptionComplete:episodes.length===total};
    if(skip.length)Object.assign(d,{gapRanges:skip.map(n=>[n,n]),gapLabel:'缺集已标记'});
    if(verified<total)Object.assign(d,{countDisputed:true,gapLabel:'已核实 '+verified+' 集，目录另标 '+total+' 集，暂不合并'});
    const m={done:new Set(episodes.map(e=>e.id)),failed:new Set(),canceled:new Set()};
    directory.set(key(src,id),d);disk.set(key(src,id),m);
    return {src,id,d,m,all,save:(owner=0,settings={})=>sub.save(owner,{source:src,id,intervalHours:6,fillMissing:true,retryFailed:true,...settings})};
  }
  return {...f,sub,add,jobs,calls,merges};
}

test('R02/R04 15 季六小时巡检与两季旧分母联合回放，13 个保留空位、34 个无编号差额和 440 个旧差额零派发；只补原 148',async t=>{
  const c=await site(t),facts=[],cases=[];
  for(const [title,season,total,...gaps] of gapCases){
    const v=c.add(cases.length,title,total,gaps);
    cases.push(v);
    const row={source,seriesId:v.id,season,total,episodes:v.all.map((e,i)=>({id:e.id,number:i+1,status:gaps.includes(i+1)?'unavailable':'ready'}))};
    facts.push(seasonFacts(row,{report:{gaps}}));
  }
  for(const [title,season,total,verified] of disputed){
    const v=c.add(cases.length,title,total,[],verified);
    cases.push(v);
    const row={source,seriesId:v.id,season,total,episodes:v.all.map((e,i)=>({id:e.id,number:i+1,status:'ready'}))};
    facts.push(seasonFacts(row,{report:{listed:total,verified}}));
  }
  const retained=c.add(14,'九恶妃',403,[59]);cases.push(retained);
  retained.m.done.add(retained.all[58].id);
  facts.push(seasonFacts({source,seriesId:retained.id,season:5,total:403,episodes:retained.all.map((e,i)=>({id:e.id,number:i+1,status:'ready'}))},
    {report:{gaps:[59]}}));
  assert.equal(new Set(cases.map(v=>v.d.title)).size,8);
  assert.equal(facts.length,15);
  assert.equal(facts.reduce((n,row)=>n+row.waiting,0),13);
  assert.equal(facts.reduce((n,row)=>n+(row.listed-row.verified),0),34);
  assert.deepEqual(['gap','disputed','retained'].map(r=>facts.filter(f=>f.reason===r).length),[11,3,1]);
  const states=facts.map((f,i)=>seasonStatus({facts:f,total:cases[i].d.totalEpisodes,autoFill:true,availability:'partial'}));
  assert.deepEqual(states.map(s=>[s.kind,s.reason]),[
    ...gapCases.map(()=>['wait','gap']),...disputed.map(()=>['wait','disputed']),['ok','retained']
  ]);
  for(const [i,[,,, ...holes]] of gapCases.entries())assert.deepEqual(facts[i].waitingNumbers,holes);
  const kept=facts.at(-1);
  assert.deepEqual([kept.onDisk,kept.playable,kept.waiting,kept.missing,kept.retainedNumbers],[403,403,0,0,[59]]);
  assert.equal(states.at(-1).label,'本地已齐');
  const old=[];
  for(const [i,size] of [83,77].entries()){
    const v=c.add(15+i,'西幻',size);cases.push(v);
    const identity={source,seriesId:v.id,season:i+1,groupId:'west'};
    const row={...identity,total:300,episodes:v.all.map((e,i)=>({id:e.id,number:i+1,status:'ready'}))};
    const proof={...identity,complete:true,verified:size,listed:size,checkedAt:1,roster:row.episodes.map(e=>[e.id,e.number])};
    old.push(seasonFacts(row,{proof}));
    assert.equal(seasonFacts({...row,source:'xifan'},{proof}).displayTotal,300);
  }
  assert.equal(old.reduce((n,x)=>n+x.protectedTotal-x.displayTotal,0),440);
  assert.deepEqual(old.map(x=>x.displayTotal),[83,77]);
  for(const v of cases)await v.save();
  assert.deepEqual(c.jobs,[]);
  assert(c.sub.list(0).every(row=>row.nextCheckAt-row.lastCheckAt===6*hour));
  c.calls.length=0;c.advance();
  await c.sub.scan();await c.sub.scan();
  assert.equal(new Set(c.calls).size,17);
  assert.equal(c.calls.filter(k=>k===source+'|'+retained.id).length,1,'本地已齐的分季仍按六小时巡检一次');
  assert.deepEqual(c.jobs,[]);
  const target=cases[3];
  target.d.episodes=target.all;
  delete target.d.gapLabel;delete target.d.gapRanges;target.d.subscriptionComplete=true;
  target.m.pending=true;
  await c.sub.check(0,source,target.id);
  assert.deepEqual(c.jobs,[]);
  target.m.pending=false;
  c.sub.retryStarted(source,target.id);
  await Promise.all([c.sub.scan(),c.sub.check(0,source,target.id),c.sub.scan()]);
  assert.deepEqual(c.jobs.map(j=>[j.source,j.id,j.episodeIds]),[[source,target.id,[target.all[147].id]]]);
  assert.deepEqual(c.merges,[]);
});

test('R04 定时、手动及恢复重试同到；仅提醒、暂停、取消、排除、共享授权及跨源同名严格分开',async t=>{
  const c=await site(t),a=c.add(1,'同名演练',3),b=c.add(1,'同名演练',3,[],3,'hema');
  for(const v of [a,b])for(const n of [1,2])v.m.done.delete(v.all[n].id);
  a.m.canceled.add(a.all[1].id);
  await a.save(1,{delivery:'notify'});await a.save(2,{enabled:false});await b.save(0,{delivery:'notify'});
  await a.save(0,{delivery:'notify'});c.sub.remove(0,source,a.id);
  async function race(){
    c.advance();c.sub.retryStarted(source,a.id);c.sub.retryStarted(b.src,b.id);
    await Promise.all([c.sub.scan(),c.sub.check(1,source,a.id),c.sub.check(2,source,a.id),c.sub.check(0,b.src,b.id),c.sub.scan()]);
  }
  await race();assert.deepEqual(c.jobs,[]);
  a.m.done.add(a.all[2].id);await a.save(0);a.m.done.delete(a.all[2].id);
  c.sub.retryStarted(source,a.id);
  await Promise.all([race(),c.sub.check(0,source,a.id),c.sub.check(0,source,a.id)]);
  assert.deepEqual(c.jobs.map(j=>[j.source,j.id,j.episodeIds]),[[source,a.id,[a.all[2].id]]]);
  assert.equal(c.sub.list(1)[0].delivery,'notify');assert.equal(c.sub.list(2)[0].enabled,false);
  assert.equal(c.sub.list(0).find(s=>s.source===b.src).delivery,'notify');
  c.sub.remove(0,source,a.id);
  assert.equal(c.jobs[0].stillAuthorized(a.all[2].id),false);
  assert.equal(c.jobs.length,1);
});

test('R03 原列表中间补回一集，拒绝、改号确认失效、硬链接和合并阻断时旧链接仍只播放原 ID',async t=>{
  const f=await base(t),id=makeId(44),a=entry(1),b=entry(2,3),next=entry(3);
  let episodes=[a,b];
  const detail=()=>({source,id,builtin:true,title:'插集演练',finished:true,subscriptionComplete:true,
    totalEpisodes:episodes.length,episodes:structuredClone(episodes)});
  const catalog={detail:async()=>detail()};
  const video=new Map();
  for(const [e,color] of [[a,'red'],[b,'blue']]){
    const file=path.join(f.dataDir,color+'.mp4');
    execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','color=s=64x96:d=1:c='+color,'-c:v','libx264','-movflags','+faststart',file]);
    video.set(e.id,await fs.readFile(file));
  }
  const calls=[];
  const provider={async stream(id){
    calls.push(id);const data=video.get(id);
    return {codec:'h264',total:data.length,chunk:async()=>data};
  }};
  const downloads=createDownloads({dataDir:f.dataDir,catalog,provider,log(){}});
  await downloads.ready;
  f.stop=()=>downloads.shutdown();
  await downloads.setSettings({library:{poster:false,nfo:false,fanart:false}});
  const job=await downloads.create({source,id,mode:'all',merge:false});
  for(let n=0;n<500&&['queued','running'].includes(downloads.get(job.id).status);n++)await wait(8);
  assert.equal(downloads.get(job.id).status,'done');
  const [owner]=downloads.offlineTasks(),original=owner.episodes[1];
  const file=path.join(owner.dir,original.file),link=path.join(f.dataDir,'outside.mp4');
  await fs.link(file,link);
  episodes=[a,entry(2),next];
  const first=await downloads.reviewOrder(source,id);
  assert(first.pending);
  assert.deepEqual(first.changes.map(x=>[x.id,x.from,x.to]),[[b.id,2,3]]);
  assert.equal(first.changes[0].oldFile,original.file);
  assert.match(first.changes[0].newFile,/S01E03/);
  await assert.rejects(downloads.mergeSeries(source,id,detail()),/顺序|确认|缺集/);
  assert.equal(downloads.list().tasks.length,1);
  const second=await downloads.reviewOrder(source,id);
  assert.equal(second.revision,first.revision);
  episodes=[a,entry(2),entry(3,4),entry(4,3)];
  await assert.rejects(downloads.reviewOrder(source,id,first.revision),/变化|过期/);
  const current=await downloads.localEpisodes(source,id);
  assert.deepEqual(current.items.map(x=>x.id),[a.id,b.id]);
  const chunks=[],response=new PassThrough(),ended=once(response,'end');
  response.on('data',chunk=>chunks.push(chunk));
  response.writeHead=code=>assert.equal(code,200);
  await downloads.serveFile({method:'GET',headers:{}},response,owner.id,original.index);
  await ended;
  assert.deepEqual(Buffer.concat(chunks),video.get(b.id));
  assert.deepEqual(await fs.readFile(file),video.get(b.id));
  assert.deepEqual(await fs.readFile(link),video.get(b.id));
  assert.deepEqual(calls,[a.id,b.id]);
  assert.equal((await fs.readdir(owner.dir)).filter(f=>f.endsWith('.mp4')).length,2);
});
