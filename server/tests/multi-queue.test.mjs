import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as wait } from "node:timers/promises";
import { createDownloads } from "../downloads.mjs";

async function until(check) {
  for (let i = 0; i < 400; i++) {
    if (check()) return;
    await wait(10);
  }
  assert.fail("等待队列状态超时");
}

async function fixture(t, concurrency = 2, stream = () => new Promise(() => {}), sourceHealth) {
  const dataDir = await fs.mkdtemp(path.join(tmpdir(),"aikan-multi-"));
  const file = path.join(dataDir,"downloads","tasks.json");
  const calls = [];
  const provider = { stream(id) { calls.push(id); return stream(id); } };
  const catalog = { async detail(source,id) {
    return { source, id, title:id, builtin:true, episodes:[{id,name:"第1集"}] };
  } };
  let m;
  const open = async () => {
    m = createDownloads({ provider, catalog, dataDir, concurrency, sourceHealth, deferQueueStart:true,
      spawn(){ throw new Error("不运行探测"); }, log() {} });
    await m.ready;
    return m;
  };
  t.after(async () => {
    for (const row of m.list().tasks) await m.cancel(row.id);
    await fs.rm(dataDir, { recursive:true, force:true, maxRetries:3 });
  });
  const add = async (source,id) => (await m.create({source,id})).id;
  const pending = () => m.list().tasks.filter(t => t.status === "queued")
    .sort((a,b) => a.queuePosition-b.queuePosition).map(t => t.id);
  return { m:await open(), add, open, calls, file, pending };
}

test("双路优先不同平台，保留人工调序、暂停和恢复顺序，同平台可补空位", async t => {
  const { m, add, calls, pending } = await fixture(t);
  const a1 = await add("a","a1"), a2 = await add("a","a2");
  const b1 = await add("b","b1"), b2 = await add("b","b2"), c = await add("c","c");
  await m.move(c,{direction:"position", targetId:b1});
  m.startQueue();
  assert.equal(m.active(),2);
  await until(() => calls.length === 2);
  assert.deepEqual([...calls].sort(),["a1","c"]);
  assert.deepEqual(pending(),[a2,b1,b2]);
  await m.pause(c);
  await until(() => calls.includes("b1"));
  await m.cancel(b1);
  await until(() => calls.includes("b2"));
  await m.cancel(b2);
  await until(() => calls.includes("a2"));
  assert.equal(m.get(a1).status,"running");
  await m.resume(c);
  assert.deepEqual(pending(),[c]);
  await m.pause(a1);
  await until(() => calls.length === 6);
  assert.deepEqual(calls.slice(2),["b1","b2","a2","c"]);
  assert.equal(m.get(a2).status,"running");
});

test("提高总并发仍限制每平台两项，不能靠重复提交同季占两个位置", async t => {
  const { m, add, pending } = await fixture(t,6);
  const a = await add("a","a1");
  await add("a","a2");
  const a3 = await add("a","a3");
  await add("b","b1");
  await add("b","b2");
  const b3 = await add("b","b3");
  m.startQueue();
  assert.equal(m.active(),4);
  assert.deepEqual(pending(),[a3,b3]);
  assert.equal(await add("a","a1"),a);
  assert.equal(m.active(),4);
  await m.cancel(a);
  await until(() => m.get(a3).status === "running");
  assert.deepEqual(pending(),[b3]);
});

test("重启恢复时同一目标目录和同季的重复记录均不可并行，其他项可继续", async t => {
  const { add, open, pending, file } = await fixture(t,5);
  const a = await add("a","a"), b = await add("b","b"), c = await add("a","c");
  const d = await add("d","d");
  const saved = JSON.parse(await fs.readFile(file));
  const row = id => saved.tasks.find(t => t.id === id);
  row(b).dir = row(a).dir;
  row(c).seriesId = row(a).seriesId;
  await fs.writeFile(file, JSON.stringify(saved));
  const m = await open();
  m.startQueue();
  assert.equal(m.get(a).status,"running");
  assert.equal(m.get(d).status,"running");
  assert.deepEqual(pending(),[b,c]);
  await m.cancel(a);
  await until(() => pending().length === 0);
  assert.equal(m.active(),3);
});

test("VVC 一次只暂存和转码一集，取消等待项不提前放行，直存可同时执行", async t => {
  const reads = [];
  const { m, add } = await fixture(t,2,id => ({
    codec:id === "direct" ? "h264" : "vvc", total:32, quality:"1080p",
    async chunk() { reads.push(id); return new Promise(()=>{}); },
  }));
  const first = await add("a","first");
  m.startQueue();
  await until(() => reads.includes("first"));
  const second = await add("a","second");
  await until(() => m.get(second).episodes[0].codec === "vvc");
  const direct = await add("a","direct");
  await m.pause(second);
  await until(() => reads.includes("direct"));
  assert.deepEqual(reads,["first","direct"]);
  await m.resume(second);
  await m.cancel(direct);
  await until(() => m.get(second).status === "running");
  await wait(30);
  assert.deepEqual(reads,["first","direct"]);
  await m.cancel(first);
  await until(() => reads.includes("second"));
  assert.deepEqual(reads,["first","direct","second"]);
});

test("A10 故障来源留在队列，其他平台先走，恢复仅放行原顺序且不复活已暂停或取消项",async t=>{
  let ready,down=true;
  const health={blocked:source=>source==='a'&&down,onReady:fn=>{ready=fn;return ()=>{ready=null;};}};
  const {m,add,pending,calls}=await fixture(t,2,undefined,health);
  const a1=await add('a','a1'), a2=await add('a','a2'), a3=await add('a','a3');
  const b1=await add('b','b1');
  await m.pause(a2);await m.cancel(a3);
  m.startQueue();
  assert.deepEqual(pending(),[a1]);
  await until(()=>calls.length===1);assert.deepEqual(calls,['b1']);
  down=false;ready();ready();
  await until(()=>calls.length===2);
  assert.deepEqual(calls,['b1','a1']);
  assert.equal(m.get(a2).status,'paused');assert.equal(m.get(a3).status,'canceled');
  await m.cancel(a1);await m.cancel(b1);await m.shutdown();assert.equal(ready,null);
});

test("A10 取流失败按来源上报，健康指标写入失败不能吞掉下载结果",async t=>{
  const seen=[];
  const health={episode:source=>({failure:error=>{seen.push([source,error.code]);throw Error('监测不可用');}})};
  const {m,add}=await fixture(t,1,()=>{throw Object.assign(new Error('取流超时'),{code:'ETIMEDOUT'});},health);
  const first=await add('a','a'),next=await add('b','b');
  m.startQueue();
  await until(()=>m.get(next).status==='failed'&&!m.active());
  assert.deepEqual(seen,[['a','ETIMEDOUT'],['b','ETIMEDOUT']]);
  for(const id of [first,next])assert.match(m.get(id).episodes[0].error,/取流超时/);
});

test("A12 传输中仅更新内存进度，不用未校验分片反复提交整个历史，手动暂停必须持久化",async t=>{
  const chunk=Buffer.alloc(4*1024*1024);
  chunk.writeUInt32BE(chunk.length);chunk.write('free',4);
  const {m,add,file}=await fixture(t,1,()=>({total:chunk.length*4,codec:'h264',quality:'1080p',
    chunk:async offset=>offset?new Promise(()=>{}):chunk}));
  const id=await add('hongguo','season');
  m.startQueue();await until(()=>m.get(id).progress.bytes===chunk.length);
  const snapshot=()=>fs.readFile(file,'utf8');
  const before=await snapshot();
  await wait(1350);
  assert.equal(m.get(id).progress.bytes,chunk.length);
  assert.equal(await snapshot(),before);
  await m.pause(id);
  const saved=JSON.parse(await snapshot()).tasks.find(row=>row.id===id);
  assert.equal(saved.status,'paused');
  assert.equal(saved.episodes[0].status,'pending');
  assert.equal(saved.episodes[0].bytes,0);
});
