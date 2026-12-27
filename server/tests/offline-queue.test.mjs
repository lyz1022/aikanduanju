import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, rm, readFile, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { createDownloads } from "../downloads.mjs";

const source = "hg", id = "s1";
const detail = { source, id, builtin:true, title:"队列测试", totalEpisodes:5,
  episodes:["a","b","c"].map((id,i)=>({id,name:"第"+(i+1)+"集"})) };
const options = { timeout:15000, skip:spawnSync("ffmpeg",["-version"]).status !== 0 && "需要 FFmpeg" };
const selection = (...episodeIds) => ({source,id,mode:"selection",episodeIds});
const active = t => ["queued","running","merging"].includes(t.status);

async function fixture(t) {
  const dataDir = await mkdtemp(path.join(tmpdir(),"offline-queue-"));
  t.after(()=>rm(dataDir,{recursive:true,maxRetries:3,force:true}));
  async function sample(size) {
    const file = path.join(dataDir,size+".mp4");
    execFileSync("ffmpeg",["-v","error","-f","lavfi","-i","color=s="+size+":d=0.25","-c:v","libx264","-movflags","+faststart",file]);
    return readFile(file);
  }
  const media = { bytes:await sample("64x96"), calls:[] };
  const catalog = { async detail(s,seriesId) { return {...detail,id:seriesId}; } };
  const provider = { async stream(ep) {
    media.calls.push(ep);
    const bytes = media.bytes;
    return {codec:"h264",quality:"1080p",total:bytes.length,async chunk(){
      if(media.hold===ep) await new Promise(resolve=>{ media.release=resolve; });
      return bytes;
    }};
  }};
  const create = async (concurrency=1) => {
    const m = createDownloads({dataDir,catalog,provider,concurrency,log(){}});
    await m.ready;
    return m;
  };
  return {m:await create(),create,media,sample};
}

async function until(fn) {
  for(let i=0;i<1000;i++) {
    if(fn())return;
    await wait(8);
  }
  throw new Error("等待状态超时");
}
async function finish(m,task) {
  await until(()=>!active(m.get(task.id)));
  return m.get(task.id);
}

test("暂停释放下载槽，已完成分集保留，重启继续只下载未完成分集，隐藏历史不影响本地文件",options,async t=>{
  const {m,media,create}=await fixture(t);
  media.hold="b";
  const job=await m.create(selection("a","b"));
  await until(()=>media.release);
  const other=await m.create({...selection("c"),id:"s2"});
  assert.equal((await m.pause(other.id)).status,"paused");
  assert.equal((await m.pause(job.id)).status,"paused");
  media.hold="";media.release();
  assert.equal(m.get(job.id).progress.done,1);
  await assert.rejects(m.hide(job.id),{code:"BUSY"});
  await assert.rejects(m.create(selection("c")),{code:"BUSY"});
  await assert.rejects(m.withOfflineLock(source,id,()=>{}),{code:"BUSY"});
  assert.equal((await m.inspectSeries(source,id,detail)).active,true);
  const next=await create();
  assert.equal(next.get(job.id).status,"paused");
  await next.cancel(other.id);
  assert.equal(next.get(other.id).status,"canceled");
  await next.resume(job.id);
  const done=await finish(next,job);
  assert.equal(done.progress.done,2);
  assert.deepEqual(media.calls,["a","b","b"]);
  await next.hide(job.id);
  const persisted=await create();
  assert.equal((await persisted.verifiedTasks()).tasks.some(task=>task.id===job.id),false);
  assert.equal((await persisted.localEpisodes(source,id)).items.length,2);
  const snapshot=persisted.offlineTasks();
  assert.equal(snapshot.find(task=>task.id===job.id).totalEpisodes,5);
  snapshot.length=0;
  assert.equal(persisted.offlineTasks().length,2);
});

test("低空间自动暂停且尊重单剧设置，主动清理排除补集与订阅，受保护任务禁止删除",options,async t=>{
  const {m,media}=await fixture(t);
  let reserve=1e9,skip=false;
  m.setOfflinePolicy({minFreeGB:(s,i)=>s===source&&i===id?reserve:0,protected:()=>true,excluded:(_s,_i,ep)=>skip&&ep==="a"});
  const job=await m.create(selection("a"));
  assert.equal((await finish(m,job)).status,"paused");
  await assert.rejects(m.resume(job.id),/空间不足/);
  assert.deepEqual(media.calls,[]);
  reserve=0;
  await m.resume(job.id);assert.equal((await finish(m,job)).status,"done");
  const record=m.offlineTasks()[0];
  await assert.rejects(m.remove(job.id),{code:"BUSY"});
  skip=true;
  await unlink(path.join(record.dir,record.episodes[0].file));
  assert.deepEqual((await m.inspectSeries(source,id,detail)).canceled,["a"]);
  await assert.rejects(m.create(selection("a")),/主动清理/);
  await finish(m,await m.create({source,id,mode:"missing"}));
  assert.deepEqual(media.calls,["a","b","c"]);
});

test("升级先校验新文件；同分辨率或损坏文件不接管，成功后原片仍在，支持混合补齐和修复",options,async t=>{
  const {m,media,sample}=await fixture(t);
  const original=await finish(m,await m.create(selection("a")));
  const rec=m.offlineTasks()[0];
  const file=path.join(rec.dir,rec.episodes[0].file);
  const low=media.bytes;
  const replace=async (mode,...episodeIds)=>finish(m,await m.replaceEpisodes({source,id,episodeIds,mode}));
  const equal=await replace("upgrade","a");
  assert.equal(equal.status,"failed");assert.match(equal.episodes[0].error,/分辨率没有提升/);
  assert.equal((await m.localEpisodes(source,id)).items[0].file,original.episodes[0].file);
  media.bytes=low.subarray(0,30);
  assert.equal((await replace("upgrade","a")).status,"failed");
  assert.deepEqual(await readFile(file),low);
  media.bytes=await sample("128x192");
  const better=await replace("upgrade","a");
  assert.equal(better.status,"done",better.episodes[0].error);
  assert.equal((await m.localEpisodes(source,id)).items[0].file,better.episodes[0].file);
  assert.deepEqual(await readFile(file),low);
  const owner=m.offlineTasks().find(job=>job.id===better.id);
  await writeFile(path.join(owner.dir,owner.episodes[0].file),"bad");
  const repair=await replace("repair","a","b");
  assert.equal(repair.progress.done,2,JSON.stringify(repair.episodes));
  assert.equal((await m.localEpisodes(source,id)).items.length,2);
});

test("本地文件读取与离线清理互斥，播放结束后释放，不阻塞其他剧目",options,async t=>{
  const {m}=await fixture(t);
  const job=await finish(m,await m.create(selection("a")));
  const req={method:"GET",headers:{}};
  const { PassThrough }=await import("node:stream");
  const response=new PassThrough({highWaterMark:1});
  response.writeHead=()=>{};
  await m.serveFile(req,response,job.id,0);
  await assert.rejects(m.withOfflineLock(source,id,()=>{}),{code:"BUSY"});
  assert.equal(await m.withOfflineLock(source,"other",()=>1),1);
  await new Promise(resolve=>{response.once("end",resolve);response.resume();});
  await wait(25);
  await m.withOfflineLock(source,id,async ()=>{
    await assert.rejects(m.serveFile(req,response,job.id,0),{code:"BUSY"});
  });
});
