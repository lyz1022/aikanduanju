import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, access, readdir, writeFile, unlink } from "node:fs/promises";
import { execFileSync, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { createDownloads } from "../downloads.mjs";

const playable = ["ffmpeg", "ffprobe"].every(f => spawnSync(f, ["-version"]).status === 0);
const videoTest = { skip: playable ? false : "需要 FFmpeg 和 FFprobe", timeout: 20000 };
async function fixture(t) {
  const dataDir = await mkdtemp(path.join(tmpdir(), "aikan-subscription-"));
  t.after(() => rm(dataDir, { recursive: true, force: true, maxRetries: 3 }));
  const detail = {
    source: "local", id: "abc", title: "测试", finished: true, totalEpisodes: 2, subscriptionComplete: true, builtin: true,
    episodes: [{id:"a",name:"第1集"}, {id:"b",name:"第2集"}],
  };
  const catalog = { async detail() { return detail; } };
  const clips = new Map();
  const provider = {async stream(id){
    if (!clips.has(id)) throw Error("生成的样片暂不可用");
    const bytes = clips.get(id);
    return { codec: "h264", total: bytes.length, async chunk() { return bytes; } };
  }};
  const video = (id,size="64x96") => {
    const file = id + ".mp4";
    execFileSync("ffmpeg",["-v","error","-f","lavfi","-i","color=c="+(id==="a"?"red":"blue")+":s="+size+":r=10:d="+(id==="a"?1:2),
      "-c:v","libx264","-movflags","+faststart",file],{cwd:dataDir});
    return readFile(path.join(dataDir,file)).then(b=>clips.set(id,b));
  };
  const open = async () => {
    const m = createDownloads({ dataDir, catalog, provider, log(){} });
    await m.ready;
    return m;
  };
  const m = await open();
  const body = {source:"local",id:"abc",mode:"selection",subscription:true,merge:false};
  const start = (ids,options={}) => m.create({...body,episodeIds:ids,...options});
  async function save(ids,options) {
    const {id} = await start(ids,options);
    while (["queued","running","merging"].includes(m.get(id).status)) await wait(5);
    return m.get(id);
  }
  return {m,open,save,start,detail,provider,video,dataDir,clips};
}

test("订阅按源、作品和现有分集 ID 查盘，重启识别中断和用户取消，暂停或 ID 不一致拒绝创建",async t=>{
  const {m,open,detail,provider,dataDir,save,start}=await fixture(t);
  await assert.rejects(start(["a"],{shouldRun:()=>false}), /暂停/);
  await assert.rejects(start(["a"],{id:"wrong"}), /编号/);
  assert.equal(m.list().tasks.length,0);
  assert.equal((await save(["a"])).status,"failed");
  const view = () => m.inspectSeries("local","abc",{episodes:detail.episodes});
  assert.deepEqual((await view()).failed,["a"]);
  provider.stream = () => new Promise(()=>{});
  const canceled = await start(["b"]);
  assert.ok((await view()).active);
  await m.cancel(canceled.id);
  assert.deepEqual((await view()).canceled, ["b"]);
  const file = path.join(dataDir,"downloads/tasks.json");
  const snapshot=JSON.parse(await readFile(file,"utf8"));
  const prev=snapshot.tasks.find(t=>t.id===canceled.id);
  prev.status="running";
  prev.episodes[0].status="running";
  await writeFile(file,JSON.stringify(snapshot));
  const restarted=await open();
  const result=await restarted.inspectSeries("local","abc",detail);
  assert.equal(result.active,false);
  assert.deepEqual(result.failed,["a","b"]);
  assert.deepEqual((await restarted.inspectSeries("other","abc",{episodes:detail.episodes})).failed,[]);
});

test("不同下载任务的分集按官方目录合并，仅齐全完结时执行，重启不重复，删除长视频不删分集",videoTest,async t=>{
  const {m,open,detail,video,save}=await fixture(t);
  await Promise.all([video("a"),video("b")]);
  const b=await save(["b"]);
  const merge=(d=detail)=>m.mergeSeries("local","abc",d);
  await assert.rejects(merge(),/缺失/);
  const a=await save(["a"]);
  await assert.rejects(merge({...detail,subscriptionComplete:false}),/完结/);
  await assert.rejects(merge({...detail,totalEpisodes:4}),/完结/);
  await assert.rejects(merge({...detail,episodes:[detail.episodes[0],detail.episodes[0]]}),/重复/);
  const attempts=await Promise.allSettled([merge(),merge()]);
  assert.equal(attempts.filter(r=>r.status==="fulfilled").length,1);
  assert.equal(attempts.find(r=>r.status==="rejected").reason.code,"BUSY");
  const result=await merge();
  assert.equal(result.merged.status,"done");
  assert.equal(result.merged.duration,3);
  assert.deepEqual(result.episodes.map(e=>e.epId),["a","b"]);
  assert.equal((await readdir(a.dir)).filter(f=>f.endsWith(".mp4")).length,3);
  const restarted=await open();
  assert.equal((await restarted.mergeSeries("local","abc",detail)).id,result.id);
  const view=()=>restarted.inspectSeries("local","abc",detail);
  assert.equal((await view()).merged,true);
  await restarted.remove(result.id);
  assert.equal((await view()).merged,false);
  assert.deepEqual((await view()).done,["a","b"]);
  await unlink(path.join(a.dir,"测试 - S01E01.mp4"));
  assert.deepEqual((await view()).done,["b"]);
  assert.equal(a.dir,b.dir);
});

test("关闭保留分集只清理订阅文件，合并产物仍能用于补集判定，手工分集保留",videoTest,async t=>{
  const {m,open,detail,video,save}=await fixture(t);
  await Promise.all([video("a"),video("b")]);
  const a=await save(["a"],{subscription:false});
  await save(["b"]);
  const result=await m.mergeSeries("local","abc",detail,{keepEpisodes:false});
  await access(path.join(a.dir,"测试 - S01E01.mp4"));
  await assert.rejects(access(path.join(a.dir,"测试 - S01E02.mp4")),{code:"ENOENT"});
  const restarted=await open();
  const view=()=>restarted.inspectSeries("local","abc",detail);
  assert.deepEqual((await view()).done,["a","b"]);
  await assert.rejects(restarted.create({source:"local",id:"abc",mode:"missing"}),/齐全/);
  await restarted.remove(result.id);
  assert.deepEqual((await view()).done,["a"]);
});

test("分集编码或尺寸不一致绝不删除，拒绝合并，不污染任务列表",videoTest,async t=>{
  const {m,detail,video,save}=await fixture(t);
  await Promise.all([video("a"),video("b","80x96")]);
  const a=await save(["a","b"]);
  await assert.rejects(m.mergeSeries("local","abc",detail,{keepEpisodes:false}), /不一致/);
  assert.equal(m.list().tasks.length,1);
  assert.equal((await readdir(a.dir)).filter(f=>f.endsWith(".mp4")).length,2);
});

test("共享媒体库中另一位订阅者要求保留时，即使最初关闭保留也不能移除分集", videoTest, async t => {
  const {m, detail, video, save} = await fixture(t);
  await Promise.all([video("a"), video("b")]);
  const a = await save(["a", "b"]);
  await m.mergeSeries("local", "abc", detail, {keepEpisodes:false, shouldKeep:() => true});
  assert.equal((await readdir(a.dir)).filter(file => file.endsWith(".mp4")).length, 3);
});

test("合并在排队期间被取消时向调度器报告 canceled，保留完整的原始分集", videoTest, async t => {
  const {m, detail, video, save} = await fixture(t);
  await Promise.all([video("a"), video("b")]);
  const a = await save(["a", "b"]);
  let checks = 0;
  await assert.rejects(m.mergeSeries("local", "abc", detail, {
    keepEpisodes: false, shouldRun: () => ++checks === 1,
  }), { code: "DOWNLOAD", canceled: true });
  assert.equal(m.list().tasks.length, 1);
  assert.equal((await readdir(a.dir)).filter(file => file.endsWith(".mp4")).length, 2);
});

test("最高可用记录实际档位，兼容流不冒充高清，补全资料不重下分集", videoTest, async t=>{
  const {m,provider,detail,video,save}=await fixture(t);
  detail.source="hongguo";
  const opts={source:"hongguo"};
  await video("a");
  const open=provider.stream;
  const calls=[];
  provider.stream=async(id,options)=>{
    calls.push(options.quality);
    return {...await open("a"),quality:id==="a"?"1080p":"compat"};
  };
  const first=await save(["a"],opts);
  assert.equal(first.quality,"best");
  assert.equal(first.episodes[0].quality,"1080p");
  detail.tags=["冒险"];
  detail.desc="补全后的简介";
  const change=await m.refreshMetadata(first.id);
  assert.equal(change.updated,2);
  assert.match(await readFile(path.join(first.dir,"season.nfo"),"utf8"),/<tag>冒险<\/tag>/);
  assert.equal((await m.refreshMetadata(first.id)).updated,0);
  assert.deepEqual(calls,["auto"]);
  const second=await save(["b"],opts);
  assert.equal(second.status,"failed");
  assert.deepEqual(calls,["auto","auto"]);
});

test("红果可入队 606 集且仍校验订阅详情与目标一致", async t=>{
  const {m,detail,provider,start}=await fixture(t);
  const episodes=Array.from({length:606},(_,i)=>({id:String(i+1),name:"第"+(i+1)+"集"}));
  const opts={source:"hongguo",subscriptionDetail:{...detail,source:"hongguo",episodes}};
  provider.stream=()=>new Promise(()=>{});
  await assert.rejects(start(["1"],{...opts,id:"incorrect"}),/编号/);
  const task=await start(episodes.map(e=>e.id),opts);
  assert.equal(task.episodes.length,606);
  await m.cancel(task.id);
});
