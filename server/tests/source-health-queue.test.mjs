// R05 使用真实队列、合成片及同一份 SQLite，所有视频数据由本机 provider 返回。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import {tmpdir} from "node:os";
import {setTimeout as wait} from "node:timers/promises";
import {execFileSync, spawnSync} from "node:child_process";
import {openDb} from "../db.mjs";
import {createSourceHealth} from "../source-health.mjs";
import {createDownloads} from "../downloads.mjs";

const tools = ["ffmpeg","ffprobe"].every(bin=>spawnSync(bin,["-version"]).status===0);
async function until(check) {
  for(let i=0;i<500;i++) {
    if(check()) return;
    await wait(10);
  }
  assert.fail("等待队列超时");
}

test("R05 · 实际队列故障、调序和重启，验证后只唤醒仍可派发项，不重复已完成任务",
  {skip:!tools && "需要 FFmpeg、FFprobe",timeout:20000},async t=>{
  const dataDir=await fs.mkdtemp(path.join(tmpdir(),"health-queue-"));
  let db, health, downloads;
  async function close() {
    for(const task of downloads.list().tasks) if(task.status==="running") await downloads.cancel(task.id);
    await downloads.shutdown();
    health.close();
    db.close();
  }
  t.after(async()=>{
    if(db?.isOpen) await close();
    await fs.rm(dataDir,{recursive:true,force:true});
  });
  await fs.mkdir(path.join(dataDir,"downloads"));
  await fs.writeFile(path.join(dataDir,"downloads/settings.json"), JSON.stringify({library:{poster:false,nfo:false,fanart:false}}));
  const movie=path.join(dataDir,"fixture.mp4");
  execFileSync("ffmpeg",["-v","error","-f","lavfi","-i","color=green:s=64x96:r=12:d=0.4",
    "-c:v","libx264","-threads","1","-movflags","+faststart",movie]);
  const bytes=await fs.readFile(movie);
  const calls=[];
  const catalog={async detail(source,id){return {id,source,title:id,builtin:true,episodes:[{id,name:"第1集"}]};}};
  async function open(restarted) {
    db=openDb(dataDir);
    health=createSourceHealth({db});
    const provider={async stream(id){
      calls.push(id);
      if(restarted) return new Promise(()=>{});
      if(id.startsWith("down")) throw Object.assign(new Error("取流超时"),{code:"TIMEOUT"});
      return {codec:"h264",quality:"1080p",total:bytes.length,chunk:async()=>bytes};
    }};
    downloads=createDownloads({dataDir,catalog,provider,sourceHealth:health,concurrency:restarted?2:1,deferQueueStart:true,log(){}});
    await downloads.ready;
  }
  const add=async(id,source="hongguo")=>(await downloads.create({source,id,quality:"best"})).id;
  const pending=()=>downloads.list().tasks.filter(task=>task.status==="queued")
    .sort((a,b)=>a.queuePosition-b.queuePosition).map(task=>task.id);
  await open(false);
  const done=await add("done");
  for(let i=1;i<=3;i++) await add("down"+i);
  const first=await add("first"), second=await add("second"), paused=await add("pause"), canceled=await add("cancel");
  const other=await add("other","xifan");
  await downloads.move(second,{direction:"position",targetId:first});
  await downloads.pause(paused);
  await downloads.cancel(canceled);
  downloads.startQueue();
  await until(()=>downloads.get(other).status==="done" && !downloads.active());
  assert.deepEqual(calls,["done","down1","down2","down3","other"]);
  assert.deepEqual(pending(),[second,first]);
  assert.equal(health.snapshot("hongguo").stages.disk.samples,1);
  assert.equal(health.events().length,1);
  await close();
  await open(true);
  assert.deepEqual(pending(),[second,first]);
  const third=await add("third"), independent=await add("independent","xifan");
  downloads.startQueue();
  await until(()=>calls.at(-1)==="independent");
  assert.equal(downloads.active(),1);
  assert.deepEqual(pending(),[second,first,third]);
  health.sample("hongguo","stream").success("official");
  await until(()=>calls.at(-1)==="second");
  assert.equal(downloads.active(),2);
  await downloads.cancel(independent);
  await until(()=>calls.at(-1)==="first");
  assert.equal(downloads.active(),2);
  assert.deepEqual(pending(),[third]);
  await downloads.pause(second);
  await until(()=>calls.at(-1)==="third");
  assert.equal(downloads.get(done).status,"done");
  assert.equal(downloads.get(paused).status,"paused");
  assert.equal(downloads.get(canceled).status,"canceled");
  assert.deepEqual(calls.slice(5),["independent","second","first","third"]);
  assert.deepEqual(health.events().map(e=>e.type),["source.down","source.recovered"]);
  t.diagnostic("重启前后实派 "+calls.join(" → "));
});

test('A10.2 季内连续超时后让出槽位，恢复按原队列续下，失败集不会立即重放',async t=>{
  const dataDir=await fs.mkdtemp(path.join(tmpdir(),'health-boundary-'));
  const health=createSourceHealth({threshold:3});
  const calls=[];
  let ok=false;
  const provider={async stream(id){
    calls.push(id);
    if(id.startsWith('a')&&!ok)throw Object.assign(Error('超时'),{code:'TIMEOUT'});
    return new Promise(()=>{});
  }};
  const catalog={async detail(source,id){return {id,source,title:id,builtin:true,episodes:
    Array.from({length:id==='a'?10:1},(_,i)=>({id:id+(i+1),name:'第 '+(i+1)+' 集'}))};}};
  const m=createDownloads({dataDir,provider,catalog,sourceHealth:health,concurrency:1,deferQueueStart:true,log(){}});
  t.after(async()=>{for(const task of m.list().tasks)if(['running','queued'].includes(task.status))await m.cancel(task.id).catch(()=>{});
    await m.shutdown();health.close();await fs.rm(dataDir,{recursive:true,force:true});});
  await m.ready;
  const add=async (id,source='hongguo')=>(await m.create({id,source,quality:'best'})).id;
  const a=await add('a'),next=await add('c'),other=await add('b','xifan');
  m.startQueue();
  await until(()=>calls.includes('b1'));
  assert.deepEqual(calls,['a1','a2','a3','b1']);
  assert.equal(m.get(a).status,'queued');assert.equal(m.get(a).waitingForSource,true);
  assert.equal(m.get(a).queuePosition,1);assert.equal(m.get(next).queuePosition,2);
  assert.equal(m.get(a).episodes.filter(e=>e.status==='pending').length,7);
  ok=true;health.sample('hongguo','stream').success('official');await m.cancel(other);
  await until(()=>calls.length>=5);
  assert.deepEqual(calls,['a1','a2','a3','b1','a4']);
  assert.equal(m.get(a).waitingForSource,undefined);
  await m.pause(a);
  await until(()=>calls.includes('c1'));assert.equal(m.get(a).status,'paused');
});
