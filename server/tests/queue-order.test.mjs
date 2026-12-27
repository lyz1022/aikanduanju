import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { DatabaseSync } from 'node:sqlite';
import { createRecommend } from '../recommend.mjs';
import { createDownloads } from "../downloads.mjs";
import { createServer } from "../http.mjs";

async function fixture(t, options = {}) {
  const dataDir = await fs.mkdtemp(path.join(tmpdir(), "aikan-order-"));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true, maxRetries: 3 }));
  const file = path.join(dataDir, "downloads", "tasks.json");
  const catalog = { async detail(source, id) {
    return { source, id, builtin: true, title: id, episodes: [{ id, name: "第1集" }] };
  }};
  const calls = [];
  const provider = { async stream(id) {
    calls.push(id);
    // 保持下载槽被占用，直到测试显式调用暂停或取消。
    return new Promise(() => {});
  }};
  async function open(opts) {
    const m = createDownloads({ dataDir, catalog, provider, log() {}, ...opts });
    await m.ready;
    return m;
  }
  const m = await open(options);
  const add = async (id, opts) => (await m.create({ source: "local", id, ...opts })).id;
  async function started(id) {
    for (let i = 0; i < 200 && !calls.includes(id); i++) await wait(10);
    assert.ok(calls.includes(id), id + " 未进入下载");
  }
  return { m, open, file, calls, started, add, catalog, provider };
}

function order(m) {
  const rows = m.list().tasks.filter(task => task.status === "queued").sort((a,b) => a.queuePosition - b.queuePosition);
  rows.forEach((row, i) => {
    assert.equal(row.queuePosition, i + 1);
    assert.equal(row.queueSize, rows.length);
  });
  return rows.map(t => t.id);
}

test("下载队列 HTTP 调序和增量刷新，运行中不抢占，暂停继续排到队尾，取消不再执行", async t => {
  const { m, calls, add, started, provider, catalog } = await fixture(t);
  const server = createServer({ provider, catalog, downloads: m, sources: {}, token: "example", webDir: process.cwd() });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const origin = "http://127.0.0.1:" + server.address().port;
  const post = (id, action, body = {}) => fetch(origin + "/api/downloads/" + id + "/" + action, {
    method: "POST", headers: { authorization: "Bearer example", origin, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const move = (id, direction) => post(id, "move", { direction });
  const current = await add("current"), a = await add("a"), b = await add("b"), c = await add("c");
  await started("current");
  const first = await m.downloadSummary();
  assert.deepEqual(order(m), [a,b,c]);
  assert.equal((await move(current, "bottom")).status, 400);
  assert.equal((await move(a, "bad")).status, 400);
  const place = (id, targetId) => post(id, "move", {direction:"position", targetId});
  assert.equal((await place(a, c)).status, 200);
  assert.deepEqual(order(m), [b,c,a]);
  assert.equal((await place(a, current)).status, 400);
  assert.equal((await place(a, undefined)).status, 400);
  assert.deepEqual(order(m), [b,c,a]);
  assert.equal((await place(a, b)).status, 200);
  assert.deepEqual(order(m), [a,b,c]);
  assert.equal((await move(b, "up")).status, 200);
  const second = await m.downloadSummary(first.revision);
  assert.notEqual(first.revision, second.revision);
  assert.equal(second.tasks.find(t => t.id === b).queuePosition, 1);
  assert.equal((await (await move(c, "top")).json()).queuePosition, 1);
  assert.deepEqual(order(m), [c,b,a]);
  await move(c, "down");
  await move(b, "bottom");
  assert.deepEqual(order(m), [c,a,b]);
  assert.deepEqual(calls, ["current"]);
  assert.equal((await (await post(c, "pause")).json()).status, "paused");
  assert.equal((await move(c, "top")).status, 400);
  assert.equal((await (await post(c, "resume")).json()).queuePosition, 3);
  assert.deepEqual(order(m), [a,b,c]);
  await post(b, "cancel");
  await post(current, "pause");
  await started("a");
  await post(current, "cancel");
  await post(a, "cancel");
  await started("c");
  await m.cancel(c);
  assert.deepEqual(calls, ["current","a","c"]);
  assert.deepEqual(order(m), []);
});

test("重启按已保存顺序派发，服务未就绪时不派发，订阅任务仍需重新核验", async t => {
  const { m, add, open, file, calls, started } = await fixture(t, { deferQueueStart: true });
  const a = await add("a"), b = await add("b"), c = await add("c"), d = await add("d", { subscription: true, mode: "selection", episodeIds: ["d"] });
  const e = await add("e", { mode: "missing" });
  await m.move(c, { direction: "top" });
  await m.pause(b);
  assert.deepEqual(JSON.parse(await fs.readFile(file)).queue, [c,a,d,e]);
  const next = await open({ deferQueueStart: true });
  assert.deepEqual(order(next), [c,a]);
  assert.equal(next.get(d).status, "interrupted");
  assert.equal(next.get(e).status, "interrupted");
  assert.equal(next.get(b).status, "paused");
  assert.deepEqual(calls, []);
  next.startQueue();
  await started("c");
  await next.cancel(c);
  await started("a");
  await next.cancel(a);
  assert.deepEqual(calls, ["c","a"]);
});

test("并发移动与取消保持唯一序号，写盘失败还原原顺序，旧版队列仍按已中断处理", async t => {
  const { m, add, open, file, calls } = await fixture(t, { deferQueueStart: true });
  const a = await add("a"), b = await add("b"), c = await add("c"), d = await add("d");
  await Promise.all([m.move(c, { direction: "top" }), m.move(b, { direction: "bottom" }), m.cancel(d)]);
  assert.deepEqual(order(m), [c,a,b]);
  const dir = path.dirname(file);
  await fs.rename(dir, dir + "-backup");
  try {
    await assert.rejects(m.move(b, { direction: "top" }), { code: "ENOENT" });
    await assert.rejects(m.pause(c), { code: "ENOENT" });
    assert.deepEqual(order(m), [c,a,b]);
  } finally {
    await fs.rename(dir + "-backup", dir);
  }
  const state = JSON.parse(await fs.readFile(file));
  assert.deepEqual(state.queue, [c,a,b]);
  delete state.queue;
  await fs.writeFile(file, JSON.stringify(state));
  const next = await open();
  assert.deepEqual(order(next), []);
  assert.deepEqual(calls, []);
  assert.equal(next.get(d).status, "canceled");
  for (const id of [a,b,c]) assert.equal(next.get(id).status, "interrupted");
});

test("下载历史 OFF 下按已知分级过滤，分视图增量，普通档案待补不消失",async t=>{
  const {file,open,add,provider,catalog}=await fixture(t,{deferQueueStart:true});
  const ids=await Promise.all(['general','restricted','tagged','restored','unknown','imported'].map(id=>add(id)));
  const [general,restricted,tagged,restored,unknown,imported]=ids;
  const saved=JSON.parse(await fs.readFile(file));
  const set=(id,props)=>Object.assign(saved.tasks.find(t=>t.id===id),props);
  // 全部来自合成任务，不进行下载或访问外部内容。
  for(const id of ids)set(id,{status:'done',mediaStatus:{state:'pending',missing:['分季 JSON 档案']}});
  set(restricted,{source:'huangguo'});
  set(tagged,{libraryData:{tags:['18＋']}});
  set(restored,{source:'archive',archiveSource:'huangtao'});
  set(imported,{source:'synthetic'});
  await fs.writeFile(file,JSON.stringify(saved));
  const m=await open({deferQueueStart:true});
  const sources=new Map([['synthetic',{adult:true}]]);
  const server=createServer({provider,catalog,downloads:m,sources,webDir:process.cwd()});
  await new Promise(r=>server.listen(0,'127.0.0.1',r));t.after(()=>server.close());
  const url='http://127.0.0.1:'+server.address().port+'/api/downloads?';
  const get=async(query)=>{const res=await fetch(url+query);assert.equal(res.status,200);return res.json();};
  const keys=b=>b.tasks.map(r=>r.id).sort();
  const on=await get('view=tasks&adult=1');
  assert.deepEqual(keys(on),[...ids].sort());
  const off=await get('view=tasks&adult=0&since='+on.revision);
  assert.deepEqual(keys(off),[general,unknown].sort());assert(off.tasks.every(r=>r.mediaStatus.state==='pending'));
  assert.equal((await get('view=tasks&adult=0&since='+off.revision)).unchanged,true);
  assert.deepEqual(keys(await get('view=tasks&adult=1&since='+off.revision)),[...ids].sort());
  assert.deepEqual(keys(await get('view=tasks')),[...ids].sort());
  assert.deepEqual(keys(await get('view=groups&adult=0')),[general,unknown].sort());
  await m.hide(general);await m.hide(restricted);
  assert.deepEqual(keys(await get('view=hidden&adult=0')), [general]);
  assert.deepEqual(keys(await get('view=hidden&adult=1')), [general,restricted].sort());
  const a=(await m.create({source:'local',id:'first'})).id;
  const hidden=(await m.create({source:'huangguo',id:'middle'})).id;
  const c=(await m.create({source:'local',id:'last'})).id;
  const positions=b=>b.tasks.filter(r=>r.queuePosition).sort((a,b)=>a.queuePosition-b.queuePosition).map(r=>[r.id,r.queuePosition,r.queueSize]);
  assert.deepEqual(positions(await get('view=tasks&adult=1')),[[a,1,3],[hidden,2,3],[c,3,3]]);
  assert.deepEqual(positions(await get('view=tasks&adult=0')),[[a,1,2],[c,2,2]]);
  assert.equal(m.get(restricted).status,'done');assert.equal(m.get(restricted).mediaStatus.state,'pending');
});

test("下载分级以同源作品正向证据为准，覆盖首建/追加、隐藏重试与重启，不按标题或任务 ID 判定",async t=>{
  const {m,catalog,provider,add,file,open}=await fixture(t,{deferQueueStart:true});
  const detail=catalog.detail.bind(catalog);
  let append=false;
  catalog.detail=async(s,id)=>({...await detail(s,id),...(id==="explicit"&&{rating:"１８＋"}),
    ...(id==="append"&&append&&{isAdult:true})});
  const explicit=await add('explicit'),dynamic=await add('append'),clean=await add('plain');
  const sibling=await add('same'),archive=await add('saved'),mixed=await add('exact');
  const catalogOnly=await add('known'),idOnly=await add('taskonly'),legacy=await add('legacy');
  append=true;await add('append');
  const saved=JSON.parse(await fs.readFile(file));
  const task=id=>saved.tasks.find(t=>t.id===id);
  assert.equal(task(explicit).libraryData.adult,true);assert.equal(task(dynamic).libraryData.adult,true);
  task(explicit).hidden=true;task(sibling).seriesId='explicit';
  Object.assign(task(archive),{archiveSource:'local',archiveSeriesId:'known',source:'archive',seriesId:'locally-assigned'});
  Object.assign(task(mixed),{source:'other',seriesId:'explicit'});
  task(legacy).libraryData={desc:'仅供成年'};
  for(const row of saved.tasks){row.title='合成同名';row.status='done';row.mediaStatus={state:'pending'};}
  await fs.writeFile(file,JSON.stringify(saved));
  const fresh=await open({deferQueueStart:true});
  const db=new DatabaseSync(':memory:');db.exec('CREATE TABLE users(id INTEGER PRIMARY KEY)');t.after(()=>db.close());
  const sources=new Map([['local',{}],['other',{}]]);
  const rec=createRecommend({db,catalog,sources});t.after(()=>rec.stop());
  const q=db.prepare('INSERT INTO taste_mature_keys(k) VALUES(?)');
  // 只有目录主键表有证据，没有候选、标题和标签；误入库的下载任务ID绝不当作作品ID。
  q.run('local|known');q.run('local|'+idOnly);
  const server=createServer({downloads:fresh,provider,catalog,sources,recommend:rec,webDir:process.cwd()});
  await new Promise(r=>server.listen(0,'127.0.0.1',r));t.after(()=>server.close());
  const get=async(view,adult,since='')=>(await fetch('http://127.0.0.1:'+server.address().port+'/api/downloads?'+new URLSearchParams({view,adult,since}))).json();
  for(const view of ['tasks','groups']){
    const on=await get(view,'1'),off=await get(view,'0',on.revision);
    assert.deepEqual(off.tasks.map(t=>t.id).sort(),[clean,mixed,idOnly].sort());
    for(const id of [dynamic,sibling,archive,catalogOnly,legacy])assert.equal(on.tasks.find(t=>t.id===id)?.adult,true);
  }
  assert.deepEqual((await get('hidden','0')).tasks,[]);assert.equal((await get('hidden','1')).tasks[0].id,explicit);
  const before=await get('tasks','0');q.run('local|plain');
  const after=await get('tasks','0',before.revision);assert(after.tasks.every(t=>t.id!==clean));assert.notEqual(before.revision,after.revision);
  assert.equal((await get('tasks','0',after.revision)).unchanged,true);
  assert.equal(fresh.get(clean).status,'done');
});
