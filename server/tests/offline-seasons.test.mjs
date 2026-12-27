import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createServer } from "../http.mjs";
import { createCatalog } from "../catalog.mjs";
import { openDb } from "../db.mjs";
import { createDownloads } from "../downloads.mjs";
import { createOffline } from "../offline.mjs";
import { createOfflineSeasons } from "../offline-seasons.mjs";

const source="hongguo", seriesId="7010000000000000001", next="7010000000000000002";
const selection={source,seriesId,season:2};
const groupId="shared-series";
const first={id:seriesId,season:1,episodes:1,playable:true};
const soon={id:next,season:2,episodes:0,playable:false,status:"预计1月上线"};
const live={id:next,season:2,episodes:3,playable:true};
function parent(seriesDir="/library/example"){
  return {id:"dl-old-123abc",source,seriesId,dir:path.join(seriesDir,"Season 01"),status:"done",title:"第一季",builtin:true,
    library:{root:path.dirname(seriesDir),seriesName:"样本",seriesDir,season:1,groupId,seasonFolders:true,standardNames:true},
    episodes:[{epId:"7910000000000000001",status:"done",number:1,file:"one.mp4",bytes:8}],
    merged:{status:"none"},createdAt:1000,updatedAt:1000};
}
const ep=i=>({id:"792000000000000000"+i,name:"第 "+i+" 集"});
function scene(){
  const tasks=[parent()], calls=[];
  const feed={rows:[first,soon], detail:{id:next,source,builtin:true,seasons:[first,live],episodes:[ep(1),ep(3)]}};
  const catalog={
    async loadSeasons(id,options) { calls.push(["list",id,options]);return structuredClone(feed.rows); },
    async detail(s,id,options) { calls.push(["detail",s,id,options]);return structuredClone(feed.detail); }
  };
  const downloads={shelfTasks:()=>tasks, async enqueueNewSeason(d,review,opts) {
    const result=review();
    if(result)return result;
    calls.push(["queue",d.id,opts]);feed.queued=d;return {ok:true,state:"queued"};
  }};
  const setup={downloads,catalog,canManage:true,excluded:()=>false,wasCleaned:()=>false};
  return {...createOfflineSeasons(setup),setup,calls,tasks,feed};
}

test("本地排期只读，保留官方精度，不推算日期或泄漏平台元数据",async()=>{
  const f=scene();
  f.feed.rows.push({...soon,season:3,id:"7010000000000000003",status:"预约8万人",title:"不可转出"},
    {...soon,season:4,id:"7010000000000000004",status:"暂不可播放"});
  assert.deepEqual((await f.upcoming(selection)).items,[
    {source,season:2,available:false,queued:false,releaseText:"预计1月上线"},
    {source,season:3,available:false,queued:false,releaseText:"上线时间未公布"}
  ]);
  f.feed.rows[1]={...soon,status:"预计2027年2月20日上线"};
  assert.deepEqual(await f.check(selection),{ok:true,state:"waiting",message:"本季尚未上线",releaseText:"预计2027年2月20日上线"});
  assert.deepEqual(f.calls,[["list",seriesId,{local:true}],["list",seriesId,{local:true,fresh:true}]]);
  f.feed.rows=[first];
  assert.deepEqual((await f.upcoming(selection)).items,[]);
  assert.equal((await f.check(selection)).state,"blocked");
});

test("单季变为多季，重新读取目标详情和双向季表，缺集留空，仅加入目标季",async()=>{
  const f=scene();
  f.feed.rows=[first,live,{...live,id:"7010000000000000003",season:3}];
  assert.equal((await f.upcoming(selection)).items[0].available,true);
  assert.equal((await f.check(selection)).state,"queued");
  assert.deepEqual(f.calls.slice(-2),[["detail",source,next,{metadataOnly:true,freshSeason:true}],
    ["queue",next,{groupId,season:2}]]);
});

test("禁播、错季、目录未核实、来源缺失及跨来源都不下载",async()=>{
  const f=scene();
  const invalid=async()=>{
    assert.equal((await f.check(selection)).state,"blocked");
    assert.ok(!f.calls.some(c=>c[0]==="queue"));
  };
  for(const rows of [[],null,[first,{...soon,status:"暂不可播放"}],[first,live,live],[first,{...live,season:1}],
      [live],[first,{...live,episodes:0}],[first,{...live,id:"bad"}]]){
    f.feed.rows=rows;await invalid();
  }
  f.feed.rows=[first,live];
  const d=f.feed.detail;
  for(const diff of [{id:"bad"},{source:"hema"},{builtin:false},{seasonLookupOk:false},{seasons:[live]},
      {seasons:[{...first,season:3},live]},{seasons:[first,{...live,episodes:8}]},{seasons:[first,soon]},
      {episodes:[]},{episodes:[ep(3),ep(1)]},{episodes:[ep(1),{...ep(2),id:ep(1).id}]},{episodes:[{id:"preview",name:"第1集"}]},
      {provisional:true},{directoryPending:true},{numberConflict:true},{countDisputed:true}]){
    f.feed.detail={...d,...diff};await invalid();
  }
  f.setup.catalog.detail=async()=>{throw Error("untrusted text")};
  await invalid();
  f.setup.catalog.loadSeasons=async()=>{throw Error("untrusted text")};
  await invalid();
  for (const diff of [{seriesId:1},{season:2.5},{season:"2"},{season:-1},{source:"huangguo"},{id:next},{adult:1},{subscription:true}])
    await assert.rejects(f.check({...selection,...diff}),{code:"BAD_INPUT"});
});

test("只读、不属于本地或已隐藏的季不返回，模式开关不影响本地任务",async()=>{
  const f=scene();
  f.feed.rows=[first,{...live,adult:true}];
  assert.deepEqual((await f.upcoming(selection)).items,[]);
  assert.equal((await f.check(selection)).state,"blocked");
  assert.equal((await f.upcoming({...selection,adult:true})).items[0].adult,true);
  assert.equal((await f.check({...selection,adult:true})).state,"queued");
  assert.equal(f.feed.queued.adult,true);
  f.feed.rows=[first,live];
  assert.deepEqual((await f.upcoming(selection,key=>key===source+"|"+next)).items,[]);
  f.feed.detail.adult=true;
  assert.equal((await f.check(selection)).state,"blocked");
  const count=f.calls.length;
  f.tasks[0].recovered=true;
  assert.deepEqual((await f.upcoming(selection)).items,[]);
  assert.equal((await f.check(selection)).state,"blocked");
  assert.equal(f.calls.length,count);
  await assert.rejects(createOfflineSeasons({...f.setup,canManage:false}).upcoming(selection),{code:"PROTECTED"});
});

test("已有、暂停、清理、归档冲突或核验中途本地状态变化时，不创建也不恢复",async()=>{
  const f=scene();f.feed.rows=[first,live];
  const task={...parent(),seriesId:next,library:{...parent().library,season:2}};
  for (const [diff,state] of [[{},"existing"],[{episodes:[],status:"paused"},"existing"],
    [{episodes:[],status:"canceled"},"blocked"],[{source:"hema"},"blocked"]]){
    f.tasks[1]={...task,...diff};
    assert.equal((await f.check(selection)).state,state);
  }
  f.tasks.pop();
  const excluded=createOfflineSeasons({...f.setup,wasCleaned:(s,id)=>id===next});
  assert.deepEqual((await excluded.upcoming(selection)).items,[]);
  assert.equal((await excluded.check(selection)).state,"blocked");
  f.setup.catalog.detail=async()=>{f.tasks[0].library={...parent().library,groupId:"moved"};return f.feed.detail};
  assert.equal((await f.check(selection)).state,"blocked");
  assert.ok(!f.calls.some(c=>c[0]==="queue"));
});

// 正式 HTTP、SQLite、季表归一化、下载器及队列锁，使用模拟平台和临时目录，下载队列保持未启动。
for(const [from,to] of [[1,2],[20,19]])test("第"+from+"季检查第"+to+"季，并发点按只入队一次，沿用季目录且不改原片和订阅",async t=>{
  const target={source,seriesId,season:to};
  const dataDir=await mkdtemp(path.join(tmpdir(),"aikan-season-"));
  const db=openDb(dataDir);
  t.after(async()=>{db.close();await rm(dataDir,{recursive:true,force:true})});
  const root=path.join(dataDir,"downloads"),series=path.join(root,"样本"),task=parent(series);
  task.library.season=from;
  task.dir=path.join(series,"Season "+String(from).padStart(2,"0"));
  await mkdir(task.dir,{recursive:true});
  await writeFile(path.join(task.dir,"one.mp4"),"original");
  await writeFile(path.join(root,"tasks.json"),JSON.stringify({version:1,tasks:[task],queue:[]}));
  db.prepare("INSERT INTO subscriptions VALUES(0,?,?,?,0,'{}','{}',0,0)").run(source,seriesId,"old");
  const subs=()=>db.prepare("SELECT * FROM subscriptions").all(), old=subs();
  const calls=[];
  const provider={
    async seriesSeasons(id,{fresh}) {
      calls.push(["list",id,fresh]);
      return [{...first,season:from},{...(fresh?live:soon),season:to}].map(r=>({...r,vod_id:r.id,vod_name:"第"+r.season+"季",vod_episodes:r.episodes}));
    },
    async detail(id,{freshSeason}) {
      calls.push(["detail",id,freshSeason]);
      return {id,title:"第"+to+"季",directoryTotal:3,episodes:[1,3].map(n=>({...ep(n),number:n,title:ep(n).name}))};
    }
  };
  const sources={get:id=>({id,builtin:true,type:"builtin"})};
  const catalog=createCatalog({provider,sources});
  const downloads=createDownloads({dataDir,catalog,provider,deferQueueStart:true,log(){}});
  await downloads.ready;
  const offline=createOffline({db,downloads,catalog,provider,canManage:true,dataDir});
  const server=createServer({catalog,downloads,sources,provider,offline,token:"test-only",webDir:process.cwd()});
  await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
  t.after(()=>{server.close();offline.stop()});
  const origin="http://127.0.0.1:"+server.address().port;
  const get="/api/offline/upcoming?source="+source+"&seriesId="+seriesId;
  const post="/api/offline/checkseason";
  const request=(uri,body)=>fetch(origin+uri,{method:body?"POST":"GET",body:body?JSON.stringify(body):undefined,
    headers:{authorization:"Bearer test-only",origin,"content-type":"application/json"}}).then(r=>r.json());
  assert.equal((await fetch(origin+get)).status,401);
  const calendar="/api/offline/calendar?adult=0";
  assert.equal((await fetch(origin+calendar)).status,401);
  assert.deepEqual((await request(calendar)).items,[]);
  assert.equal((await fetch(origin+post,{method:"POST",headers:{origin,"content-type":"application/json"},
    body:JSON.stringify(target)})).status,401);
  assert.deepEqual(calls,[]);
  assert.equal((await request(get)).items[0].releaseText,"预计1月上线");
  const cached=await request(calendar);
  assert.equal(cached.items.length,1);
  assert.equal(cached.items[0].upcoming[0].releaseText,"预计1月上线");
  assert.equal(cached.items[0].upcoming[0].season,to);
  assert.equal(cached.items[0].seriesId,seriesId);
  for(const query of ["?view=shelf","?view=season&source=hongguo&seriesId="+seriesId,""]) {
    const local=await request("/api/offline"+query);
    assert.deepEqual(local.items[0].upcoming,cached.items[0].upcoming);
  }
  assert.deepEqual(calls,[["list",seriesId,false]]);
  assert.equal(downloads.shelfTasks().length,1);
  assert.deepEqual(subs(),old);
  const res=await Promise.all([request(post,target),request(post,target)]);
  assert.deepEqual(res.map(r=>r.state).sort(),["existing","queued"],JSON.stringify(res));
  assert.ok(calls.some(([method,id,fresh])=>method==="list"&&id===next&&fresh));
  assert.ok(calls.some(([method,id,fresh])=>method==="detail"&&id===next&&fresh));
  assert.ok(calls.slice(1).every(c=>c[2]));
  const [before,after]=downloads.shelfTasks();
  assert.equal(after.status,"queued");
  assert.equal(after.source,source);
  assert.equal(after.seriesId,next);
  assert.equal(after.library.groupId,groupId);
  assert.equal(after.library.season,to);
  assert.equal(after.dir,path.join(series,"Season "+String(to).padStart(2,"0")));
  assert.equal(after.subscription,false);
  assert.equal(after.merge,false);
  assert.equal(after.quality,"best");
  assert.deepEqual(after.episodes.map(e=>e.number),[1,3]);
  assert.deepEqual(subs(),old);
  assert.equal(await readFile(path.join(before.dir,"one.mp4"),"utf8"),"original");
});
