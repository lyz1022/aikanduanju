import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, rm, readFile, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { createServer } from "../http.mjs";
import { openDb } from "../db.mjs";
import { createDownloads } from "../downloads.mjs";
import { createSubscriptions } from "../subscriptions.mjs";
import { createOffline } from "../offline.mjs";

const source = "hongguo", id = "demo", work = {source,seriesId:id};
const video = {timeout:25000,skip:["ffmpeg","ffprobe"].some(x=>spawnSync(x,["-version"]).status!==0)&&"需要 FFmpeg"};
async function until(fn) {
  for(let i=0;i<1500;i++){
    if(fn())return;
    await wait(8);
  }
  assert.fail("测试任务未在规定时间内结束");
}

// 唯一模拟的依赖是平台。真实 SQLite 迁移、队列、FFmpeg、快照及目录都在独立临时目录内。
async function fixture(t){
  const dataDir=await mkdtemp(path.join(tmpdir(),"offline-integration-"));
  const db=openDb(dataDir);
  db.prepare("INSERT INTO users(username,phash,salt,created_at) VALUES(?,?,?,?)").run("viewer","sample","sample",1);
  t.after(async()=>{subscriptions.stop();offline.stop();db.close();await rm(dataDir,{recursive:true,force:true,maxRetries:3});});
  const detail={source,id,title:"离线样本",builtin:true,subscriptionComplete:true,finished:true,totalEpisodes:2,
    episodes:[{id:"a",name:"第1集"},{id:"b",name:"第2集"}]};
  const catalog={async detail(){return structuredClone(detail);}};
  async function sample(size) {
    const file=path.join(dataDir,size+".mp4");
    execFileSync("ffmpeg",["-v","error","-f","lavfi","-i","color=s="+size+":d=0.5","-c:v","libx264","-movflags","+faststart",file]);
    return readFile(file);
  }
  const provider={calls:[],bytes:await sample("64x96"),
    async stream(ep){this.calls.push(ep);const data=this.bytes;return {codec:"h264",quality:"720p",total:data.length,chunk:async()=>data};},
    async quality(){return {tiers:[{height:128}]};}
  };
  const downloads=createDownloads({dataDir,catalog,provider,log(){}});
  await downloads.ready;
  const subscriptions=createSubscriptions({db,catalog,downloads,canDownload:true});
  const options={db,downloads,catalog,provider,canManage:true,dataDir};
  const offline=createOffline(options);
  const finish=()=>until(()=>!downloads.list().tasks.some(t=>["running","queued","merging"].includes(t.status)));
  const save=async (...episodeIds)=>{
    const job=await downloads.create({source,id,mode:"selection",episodeIds,quality:"best",merge:false});
    await finish();
    return downloads.get(job.id);
  };
  const season=async (uid=0)=>(await offline.list(uid)).items[0];
  const act=(op,body={},uid=0)=>offline.action(uid,op,{...work,...body});
  const check=async (b={})=>{
    const {jobId}=await act("check",b);
    await until(()=>offline.job(0,jobId).status!=="running");
    assert.equal(offline.job(0,jobId).status,"done");
  };
  const preview=(ids,watchedOnly=false)=>act("preview",{groups:[{...work,ids}],watchedOnly});
  return {db,downloads,offline,subscriptions,provider,season,act,finish,save,preview,detail,options,sample,check};
}

test("预览逐账号复查，保护撤销预览，清理保留旧账号与订阅，自动追更不补回清理集，显式恢复后可重新整理",video,async t=>{
  const {db,downloads,offline,subscriptions,provider,season,act,finish,save,preview,detail,options}=await fixture(t);
  const original=await save("a","b");
  await downloads.hide(original.id);
  assert.equal((await downloads.verifiedTasks()).tasks.length,0);
  assert.equal((await season()).episodes.length,2);
  await subscriptions.save(0,{source,id});
  await act("progress",{id:"a",pos:99,dur:100});
  await assert.rejects(preview(["a"],true),{code:"BAD_INPUT"});
  await act("seen",{ids:["a"],seen:true},1);
  const plan=await preview(["a"],true);
  assert.equal(plan.count,1);
  await assert.rejects(act("confirm",{token:plan.token},1),{code:"BAD_INPUT"});
  await act("protect",{keep:true});
  await assert.rejects(act("confirm",{token:plan.token}),{code:"BAD_INPUT"});
  assert.equal((await season()).episodes[0].status,"ready");
  await act("protect",{keep:false});
  const safe=await preview(["a"],true);
  await act("confirm",{token:safe.token});
  await assert.rejects(act("confirm",{token:safe.token}),{code:"BAD_INPUT"});
  assert.equal((await season()).episodes[0].status,"cleaned");
  assert.equal((await downloads.localEpisodes(source,id)).items.length,1);
  await downloads.organize(original.id,{seriesName:"整理后样本"});
  const reload=createOffline(options);
  assert.equal((await reload.list(0)).items[0].episodes[0].status,"cleaned");
  t.after(() => reload.stop());
  await subscriptions.check(0,source,id);
  assert.deepEqual(provider.calls,["a","b"]);
  detail.episodes.push({id:"c",name:"第3集"});detail.totalEpisodes=3;
  await subscriptions.check(0,source,id);
  await finish();
  assert.deepEqual(provider.calls,["a","b","c"]);
  await reload.action(0,"restore",{...work,ids:["a"]});
  await finish();
  await downloads.organize(original.id,{seriesName:"再次整理"});
  assert.deepEqual((await season()).episodes.map(e=>e.status),["ready","ready","ready"]);
  assert.equal(db.prepare("SELECT count(*) AS n FROM users").get().n,1);
  assert.equal(subscriptions.has(0,source,id),true);
  assert.equal((await offline.list(0)).items.length,1);
});

test("清理后置校验拦截预览后变更，检查显示真实缺口，补集只重下损坏或丢失分集",video,async t=>{
  const {downloads,provider,season,act,finish,save,preview,detail,check}=await fixture(t);
  await save("a","b");
  const original=downloads.offlineTasks()[0];
  const file=idx=>path.join(original.dir,original.episodes[idx].file);
  const plan=await preview(["a"]);
  await writeFile(file(0),"用户替换的文件");
  await assert.rejects(act("confirm",{token:plan.token}),{code:"BAD_INPUT"});
  await unlink(file(1));
  detail.gapLabel="缺第3集";detail.totalEpisodes=3;
  await check();
  const item=await season();
  assert.deepEqual(item.episodes.map(ep=>ep.status),["damaged","missing","unavailable"]);
  await assert.rejects(act("repair",{ids:[item.episodes[2].id]}),{code:"BAD_INPUT"});
  await act("repair",{ids:["a","b"]});
  await finish();
  assert.deepEqual(provider.calls,["a","b","a","b"]);
  assert.deepEqual((await season()).episodes.map(ep=>ep.status),["ready","ready","unavailable"]);
  assert.equal(await readFile(file(0),"utf8"),"用户替换的文件");
  await assert.rejects(act("merge"),{code:"BAD_INPUT"});
});

test("红果编号冲突只保存可信分集，恢复后按 ID 补缺，不挪动原集或提前合并",video,async t=>{
  const {downloads,provider,season,act,finish,detail,check}=await fixture(t);
  const all=["a","b","c","d"].map((id,i)=>({id,name:"第 "+(i+1)+" 集"}));
  const sparse={numberConflict:true,numberRepaired:false,finished:false,subscriptionComplete:false,
    gapLabel:"第 1、3 集暂未提供",episodes:[all[1],all[3]]};
  const repaired={numberConflict:false,numberRepaired:true,finished:true,subscriptionComplete:true,
    gapLabel:"",episodes:all};
  Object.assign(detail,sparse,{totalEpisodes:4});
  const gate=Promise.withResolvers(),stream=provider.stream.bind(provider);
  provider.stream=async ep=>{await gate.promise;return stream(ep);};
  const task=await downloads.create({source,id,mode:"all",merge:true});
  Object.assign(detail,repaired);
  try{
    await assert.rejects(downloads.create({source,id,mode:"all"}),{code:"BUSY"});
  }finally{
    Object.assign(detail,sparse);
    gate.resolve();
    await finish();
  }
  assert.equal(downloads.get(task.id).merge,false);
  await check();
  const partial=await season();
  assert.deepEqual(partial.episodes.map(e=>e.status),["unavailable","ready","unavailable","ready"]);
  assert.deepEqual(downloads.offlineTasks()[0].episodes.map(e=>e.file),["离线样本 - S01E02.mp4","离线样本 - S01E04.mp4"]);
  await assert.rejects(act("merge"),{code:"BAD_INPUT"});
  const before=(await downloads.localEpisodes(source,id)).items;
  assert.deepEqual(before.map(e=>e.id),["b","d"]);
  Object.assign(detail,repaired);
  await downloads.create({source,id,mode:"missing"});
  await finish();
  assert.deepEqual(provider.calls,["b","d","a","c"]);
  const restored=await season();
  assert.deepEqual(restored.episodes.map(e=>[e.number,e.id,e.status]),all.map((e,i)=>[i+1,e.id,"ready"]));
  for(const ep of before)assert.equal(restored.episodes.find(e=>e.id===ep.id).file,ep.file);
  await act("merge");
  assert.ok((await season()).merged?.file);
});

test("单剧设置独立于全局设置，低空间暂停时不能清理，恢复后可合并且保留分集",video,async t=>{
  const {downloads,offline,season,act,finish,save,preview}=await fixture(t);
  const one=await save("a");
  assert.equal(one.status,"done");
  await offline.action(0,"settings",{minFreeGB:0,keepDays:90});
  await act("settings",{minFreeGB:100000,keepDays:10});
  assert.equal((await season()).settings.keepDays,10);
  assert.equal((await offline.list(0)).settings.keepDays,90);
  await assert.rejects(act("settings",{keepDays:-1}),{code:"BAD_INPUT"});
  const paused=await save("b");
  assert.equal(paused.status,"paused");
  await assert.rejects(preview(["a"]),{code:"BAD_INPUT"});
  await act("settings",{inherit:true});
  await downloads.resume(paused.id);
  await finish();
  await act("merge");
  const item=await season();
  assert.ok(item.merged?.file);
  assert.equal(item.episodes.filter(e=>e.status==="ready").length,2);
  assert.equal((await downloads.localEpisodes(source,id)).items.length,2);
});

test("检查画质后升级，拒绝仅宣称高清的低分辨率流，成功后续播新文件且保留旧片",video,async t=>{
  const {downloads,provider,season,act,finish,save,sample,check}=await fixture(t);
  await save("a");
  const original=downloads.offlineTasks()[0];
  const oldFile=path.join(original.dir,original.episodes[0].file);
  const before=provider.bytes;
  await assert.rejects(act("upgrade",{ids:["a"]}),{code:"BAD_INPUT"});
  await check({quality:true,deep:true});
  assert.equal((await season()).episodes[0].better,true);
  await act("upgrade",{ids:["a"]});await finish();
  assert.equal((await season()).episodes[0].file,"/api/downloads/"+original.id+"/episodes/0");
  provider.bytes=await sample("128x192");
  await act("upgrade",{ids:["a"]});await finish();
  const upgraded=(await season()).episodes[0];
  assert.equal(upgraded.width,128);
  assert.notEqual(upgraded.file,"/api/downloads/"+original.id+"/episodes/0");
  assert.deepEqual(await readFile(oldFile),before);
});

test("正式 HTTP 路由要求站点口令，隐藏记录后本地视频仍可按 Range 播放，个人已看状态独立",video,async t=>{
  const {offline,options,save}=await fixture(t);
  const server=createServer({...options,offline,token:"test-only",sources:{},webDir:process.cwd(),
    users:{auth:token=>token==="viewer"?{id:1}:null}});
  await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
  t.after(()=>server.close());
  const origin="http://127.0.0.1:"+server.address().port;
  const request=(uri,body,headers={})=>fetch(origin+uri,{
    method:body?"POST":"GET",body:body?JSON.stringify(body):undefined,
    headers:{authorization:"Bearer test-only",origin,"content-type":"application/json",...headers}
  });
  const task=await save("a");
  assert.equal((await fetch(origin+"/api/offline")).status,401);
  assert.equal((await request("/api/downloads/"+task.id+"/hide",{})).status,200);
  assert.equal((await (await request("/api/downloads")).json()).tasks.length,0);
  const user={"x-auth-token":"viewer"};
  assert.equal((await request("/api/offline/seen",{...work,ids:["a"],seen:true},user)).status,200);
  const info=async headers=>(await (await request("/api/offline",null,headers)).json()).items[0].episodes[0];
  assert.equal((await info(user)).seen,true);
  const site=await info();
  assert.equal(site.seen,false);
  assert.equal((await request(site.file,null,{range:"bytes=0-7"})).status,206);
  assert.equal((await request("/api/offline",null,{"x-auth-token":"expired"})).status,401);
});

test("分季简介不被空白补集记录覆盖，更新本季资料后可直接读取",video,async t=>{
  const {detail,save,season,act}=await fixture(t);
  detail.desc='第一季的故事';
  await save('a');
  detail.desc=' ';
  await save('b');
  assert.equal((await season()).desc,'第一季的故事');
  detail.desc='修订版剧情';
  await act('metadata');
  assert.equal((await season()).desc,'修订版剧情');
});

test("超过十秒才记录，续播与跳转不提前写入，删除仅匹配未更新的本人试播记录",video,async t=>{
  const {act,save,season,db}=await fixture(t);
  await save('a','b');
  const read=async()=>(await season()).episodes[0].pos;
  for(const ms of [0,1000,10000]){
    assert.equal((await act('progress',{id:'a',pos:45,dur:90,watchedMs:ms})).ignored,true);
    assert.equal(await read(),0);
  }
  await act('progress',{id:'a',pos:5.01,dur:90,watchedMs:10001});
  assert.equal(await read(),5.01);
  await act('progress',{id:'a',pos:60,dur:90,watchedMs:900});
  assert.equal(await read(),5.01);
  const at=Date.now()-20000;
  const row={...work,id:'a',pos:1,dur:90,at};
  db.prepare('UPDATE offline_seen SET pos=1,at=? WHERE user_id=0').run(at);
  assert.equal((await act('cleartrial',row,1)).removed,0);
  assert.equal((await act('cleartrial',{...row,at:at+1})).removed,0);
  assert.equal((await act('cleartrial',{...row,id:'b'})).removed,0);
  assert.equal(await read(),1);
  assert.equal((await act('cleartrial',row)).removed,1);
  assert.equal(await read(),0);
  assert.equal((await act('cleartrial',row)).removed,0);
  const rows=[row,{...row,id:'b'},{...row,at:at+10000},{...row,pos:2}];
  assert.deepEqual((await act('removedtrials',{rows})).indexes,[0]);
  assert.deepEqual((await act('removedtrials',{rows},1)).indexes,[]);
});

test("来源说明区分目录总数差异、本地已存的线上缺口及复查恢复，不生成虚假分集",video,async t=>{
  const {db,offline,save,subscriptions,season,check,detail,provider}=await fixture(t);
  await save("a","b");
  await subscriptions.save(0,{source,id,fillMissing:true});
  const original=provider.calls.slice();
  function publish(fields){
    const status={availability:'partial',lastCheckAt:1,total:2,...fields};
    db.prepare('UPDATE subscriptions SET state=? WHERE owner=0 AND source=? AND vod_id=?').run(JSON.stringify(status),source,id);
  }
  publish({total:3,gapLabel:'已核实 2 集，目录另标 3 集，暂不合并'});
  const one=async()=> (await offline.list(0,{...work,view:'season'})).items[0];
  const disputed=await one();
  assert.deepEqual(disputed.sourceReport,{verified:2,listed:3});
  assert.equal(disputed.autoFill,true);
  assert.deepEqual(disputed.episodes.map(e=>e.status),['ready','ready']);
  const card=(await offline.list(0,{view:'shelf'})).items[0];
  assert.equal(card.sourceReport,undefined);
  assert.equal(card.triage.kind,'wait');
  assert.equal(card.gaps,0);
  const [sub]=await offline.seasonSummaries(0,[{source,id}]);
  for(const row of [card,disputed,sub]){
    assert.equal(row.facts.displayTotal,2);
    assert.equal(row.facts.listed,3);
    assert.equal(row.facts.playable,2);
    assert.equal(row.facts.reason,'disputed');
  }
  assert.equal(card.total,3);
  assert.equal(disputed.total,3);
  publish({gapLabel:'第 2 集暂未提供',gapRanges:[[2,2]]});
  const saved=await season();
  assert.deepEqual(saved.sourceReport,{gaps:[2]});
  assert.equal(saved.triage.reason,'retained');
  assert.equal(saved.facts.reason,'retained');
  assert.equal(saved.facts.waiting,0);
  assert.equal(saved.episodes[1].status,'ready');
  assert(saved.episodes[1].file);
  publish({total:3,gapLabel:'无法核实目录'});
  assert.equal((await one()).sourceReport,undefined);
  publish({total:3,gapLabel:'已核实 2 集，目录另标 3 集，暂不合并'});
  await check();
  assert.equal((await one()).sourceReport,undefined);
  assert.equal((await one()).availability,'available');
  assert.equal((await offline.list(0,{view:'shelf'})).items[0].availability,'available');
  Object.assign(detail,{totalEpisodes:3,countDisputed:true,gapLabel:'已核实 2 集，目录另标 3 集，暂不合并'});
  await check();
  assert.deepEqual((await one()).sourceReport,{verified:2,listed:3});
  assert.deepEqual((await one()).episodes.map(e=>e.id),['a','b']);
  assert.deepEqual(provider.calls,original);
});
