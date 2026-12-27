import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { openDb } from "../db.mjs";
import { createDownloads } from "../downloads.mjs";
import { createOffline } from "../offline.mjs";
import { createSubscriptions } from "../subscriptions.mjs";

const source = "huangtao", id = "41500", period = 6 * 3600000;
const ep = n => ({id: id + ":" + n, name: "第" + n + "集"});
const first = [...Array.from({length:11}, (_,i) => i+1),13,14,15];
const full = Array.from({length:15}, (_,i) => i+1);
function drama(numbers, gap = 0) {
  return {source,id,title:"跳号测试",builtin:false,episodes:numbers.map(ep),
    declaredEpisodes:numbers.length,totalEpisodes:numbers.at(-1),finished:!gap,subscriptionComplete:!gap,
    ...(gap && {gapLabel:"第 "+gap+" 集暂未提供",gapRanges:[[gap,gap]]})};
}

async function fixture(t) {
  const dataDir = await mkdtemp(path.join(tmpdir(),"aikan-tao-sub-"));
  const db = openDb(dataDir);
  const catalog = {data:drama(first,12),async detail(){return structuredClone(this.data);}};
  let now = Date.now();
  const tick = ms => now += ms;
  const instances = [];
  function start(downloads) {
    const sub = createSubscriptions({db,catalog,downloads,now:()=>now});
    instances.push(sub);
    return sub;
  }
  t.after(async()=>{
    for (const s of instances) s.stop();
    db.close();
    await rm(dataDir,{recursive:true,force:true,maxRetries:3});
  });
  const done = new Set(first.map(n=>ep(n).id)), canceled = [], created = [], merged = [];
  const downloads = {
    async inspectSeries(){return {done:[...done],canceled,failed:[]};},
    async create(job){created.push(job.episodeIds);},
    async mergeSeries(){merged.push(id);}
  };
  return {dataDir,db,catalog,start,tick,done,canceled,created,merged,downloads};
}

test("黄桃订阅保存跳号缺口，重启后按期只补第 12 集，不下载新集或提前合并", async t => {
  const f=await fixture(t);
  const sub=f.start(f.downloads);
  const x=await sub.save(0,{source,id,autoUpdate:false,mergeOnFinish:true});
  assert.equal(x.total,15); assert.equal(x.done,14); assert.equal(x.availability,"partial");
  assert.match(x.message,/第 12 集/);
  assert.equal(f.created.length+f.merged.length,0);
  sub.stop();
  const next=f.start(f.downloads);
  f.catalog.data=drama([...full,16]);
  f.tick(period-1);await next.scan();assert.equal(f.created.length,0);
  f.tick(1);await next.scan();
  assert.deepEqual(f.created,[[ep(12).id]]);
  f.done.add(ep(12).id);
  f.tick(10000);await next.scan();
  assert.equal(next.list(0)[0].done,15);
  assert.equal(f.merged.length,0);
  await next.save(0,{source,id,autoUpdate:true});
  assert.deepEqual(f.created,[[ep(12).id],[ep(16).id]]);
});

test("仅追更不把初始缺口当新增，取消的分集不会自动重下", async t => {
  const f=await fixture(t);
  const sub=f.start(f.downloads);
  await sub.save(0,{source,id,fillMissing:false,autoUpdate:true});
  f.catalog.data=drama([...full,16]);
  f.tick(period);await sub.scan();
  assert.deepEqual(f.created,[[ep(16).id]]);
  f.done.add(ep(16).id);
  f.canceled.push(ep(12).id);
  await sub.save(0,{source,id,fillMissing:true});
  assert.equal(f.created.length,1);
  f.canceled.length=0;
  await sub.check(0,source,id);
  assert.deepEqual(f.created.at(-1),[ep(12).id]);
});

test("黄桃跳号按真实集号归档，订阅保护主动清理，恢复后只补空位并保留原播放链接", {
  skip:["ffmpeg","ffprobe"].some(bin=>spawnSync(bin,["-version"]).status!==0)&&"需要 FFmpeg",timeout:30000,
},async t=>{
  const {dataDir,db,catalog,start,tick}=await fixture(t);
  catalog.data=drama([1,3,4],2);
  const file=path.join(dataDir,"sample.mp4");
  execFileSync("ffmpeg",["-v","error","-f","lavfi","-i","color=s=64x96:d=0.5","-c:v","libx264","-movflags","+faststart",file]);
  const bytes=await readFile(file);
  const srv=createServer((req,res)=>res.end(bytes));
  await new Promise(r=>srv.listen(0,"127.0.0.1",r));
  t.after(()=>srv.close());
  const calls=[];
  catalog.play=async (source,req)=>{
    calls.push(req.id);
    return {type:"mp4",url:"http://127.0.0.1:"+srv.address().port+"/sample.mp4"};
  };
  const downloads=createDownloads({dataDir,catalog,provider:{},log(){}});
  await downloads.ready;
  const offline=createOffline({db,downloads,catalog,provider:{},canManage:true,dataDir});
  t.after(()=>offline.stop());
  async function finish(){
    for(let i=0;i<2000;i++){
      if(!downloads.list().tasks.some(j=>["queued","running","merging"].includes(j.status)))return;
      await wait(8);
    }
    assert.fail("下载任务超时");
  }
  const original=await downloads.create({source,id,merge:true,mode:"all"});
  await finish();
  assert.equal(downloads.get(original.id).status,"done");
  assert.equal(downloads.get(original.id).merge,false);
  assert.deepEqual(downloads.offlineTasks()[0].episodes.map(e=>e.file),[1,3,4].map(n=>"跳号测试 - S01E0"+n+".mp4"));
  const sub=start(downloads);
  await sub.save(0,{source,id,autoUpdate:false});
  const work={source,seriesId:id};
  const season=async()=>(await offline.list(0,{view:"season",...work})).items[0];
  const partial=await season();
  assert.deepEqual(partial.episodes.map(e=>e.status),["ready","unavailable","ready","ready"]);
  assert.equal(partial.episodes[1].number,2);
  const link=partial.episodes[2].file;
  await assert.rejects(offline.action(0,"merge",work),{code:"BAD_INPUT"});
  const plan=await offline.action(0,"preview",{groups:[{...work,ids:[ep(4).id]}]});
  await offline.action(0,"confirm",{token:plan.token});
  catalog.data=drama([1,2,3,4]);
  tick(period);await sub.scan();await finish();
  tick(10000);await sub.scan();
  assert.deepEqual(calls,[1,3,4,2].map(n=>ep(n).id));
  const restored=await season();
  assert.deepEqual(restored.episodes.map(e=>e.status),["ready","ready","ready","cleaned"]);
  assert.equal(restored.episodes[2].file,link);
  assert.equal(restored.episodes[1].id,ep(2).id);
  assert.equal(sub.list(0)[0].done,3);
});
