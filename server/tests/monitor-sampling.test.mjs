// 只用合成目录和首块，计时检查不访问上游。
import test from "node:test";
import assert from "node:assert/strict";
import {createMonitor} from "../monitor.mjs";
import {createSourceHealth} from "../source-health.mjs";

const minute = 60_000;
const failure = code => Object.assign(new Error("SECRET"), {code});
const good = channel => ({channel, chunk: async () => Buffer.from("0000ftypisom0000")});
const bad = {chunk: async () => Buffer.from("<html>oops</html>")};

function fixture(t, {ids = [1,2,3,4,5], detail, stream, intervalMs, threshold} = {}) {
  t.mock.timers.enable({apis:["Date","setTimeout"], now:1_800_000_000_000});
  const sourceHealth = createSourceHealth({threshold});
  const home = t.mock.fn(async () => ({items:ids.map(id => ({id:String(id)}))}));
  const catalog = {home, detail: detail || (async (_,id) => ({episodes:[{id}]}))};
  const calls = [];
  const provider = {async stream(vid, options) {
    calls.push(vid);
    assert.deepEqual(options, {fresh:true, track:true});
    return stream(vid);
  }};
  const monitor = createMonitor({provider,catalog,sourceHealth,intervalMs,threshold,log:{error(){}}});
  t.after(() => {monitor.stop();sourceHealth.close();});
  return {monitor,calls,home,sourceHealth,events:()=>sourceHealth.events().map(e=>e.type),
    next:()=>sourceHealth.snapshot("hongguo").nextCheckAt};
}

test("红果首个有效首块即停止，不为单个故障发通知，短时复查复用有效剧号", async t => {
  const {monitor,calls,home,events}=fixture(t,{stream:id=>{
    if(id==="1") throw failure("TIMEOUT");
    return id==="2" ? bad : good("web");
  }});
  assert.equal((await monitor.checkNow()).status,"degraded");
  assert.deepEqual(calls,["1","2","3"]);
  assert.deepEqual(events(),[]);
  await monitor.checkNow();
  assert.deepEqual(calls,["1","2","3","3"]);
  assert.equal(home.mock.calls.length,1);
});

test("红果没有三部不同剧的失败证据时，多轮累计也不报故障", async t => {
  const {monitor,calls,events,sourceHealth}=fixture(t,{ids:[1,1,2,3,4,5,6],detail:async (_,id)=>{
    if(id==="1")throw failure("NOT_FOUND");
    if(id==="2")throw failure("TIMEOUT");
    if(id==="3")return {episodes:[]};
    return {episodes:[{id:id==="5"?"4":id}]};
  },stream:id=>{
    if(id==="6")throw failure("RESTRICTED");
    return bad;
  }});
  for(let i=0;i<4;i++)assert.notEqual((await monitor.checkNow()).status,"down");
  assert.equal(calls.length,8);
  assert.deepEqual(events(),[]);
  assert.equal(sourceHealth.snapshot("hongguo").stages.stream.samples,0);
});

test("红果整轮三剧失败只提醒一次，逐个轮换复检直至恢复，并回到每小时一次",async t=>{
  let valid=false;
  const {monitor,calls,events,next}=fixture(t,{stream:()=>valid?good("official"):bad});
  const tick=async ms=>{
    assert.equal(next(),Date.now()+ms);
    const count=monitor.snapshot().checks;
    t.mock.timers.tick(ms);
    assert.equal(monitor.snapshot().checks,count+1);
    return monitor.checkNow();
  };
  assert.equal(monitor.start({initialDelayMs:1}).intervalMs,60*minute);
  const status=await tick(1);
  assert.equal(status.status,"down");
  assert.deepEqual(calls,["1","2","3"]);
  assert.deepEqual(events(),["source.down"]);
  for(const delay of [1,5,15,30,60,60,60])await tick(delay*minute);
  assert.deepEqual(calls,["1","2","3","4","5","1","2","3","4","5"]);
  assert.deepEqual(events(),["source.down"]);
  valid=true;
  assert.equal((await tick(60*minute)).status,"ok");
  assert.deepEqual(events(),["source.down","source.recovered"]);
  await tick(60*minute);
  assert.equal(calls.length,12);
  monitor.stop();
  assert.equal(next(),null);
  t.mock.timers.tick(180*minute);
  assert.equal(calls.length,12);
});

test("红果目录超时不计取流失败，恢复后按手动设定的周期和阈值运行",async t=>{
  let valid=true;
  const {monitor,calls,events,home,next}=fixture(t,{intervalMs:7*minute,threshold:6,
    stream:()=>valid?good("official"):bad});
  home.mock.mockImplementationOnce(async()=>{throw failure("TIMEOUT");});
  monitor.start({initialDelayMs:0});
  assert.equal(next(),Date.now()+7*minute);
  assert.equal((await monitor.checkNow()).status,"unknown");
  assert.deepEqual(calls,[]);
  assert.equal(next(),Date.now()+minute);
  assert.equal((await monitor.checkNow()).status,"ok");
  assert.equal(next(),Date.now()+7*minute);
  assert.deepEqual(calls,["1"]);
  valid=false;
  await monitor.checkNow();
  assert.deepEqual(calls,["1","1","2","3"]);
  assert.deepEqual(events(),[]);
  await monitor.checkNow();
  assert.deepEqual(events(),["source.down"]);
  assert.doesNotMatch(JSON.stringify(monitor.snapshot()),/SECRET/);
});

test("红果重启时沿用已打开的取流保护，停止时忽略在途结果", async t=>{
  const pending=Promise.withResolvers();
  const {monitor,calls,sourceHealth,events,next}=fixture(t,{stream:()=>pending.promise});
  sourceHealth.sample("hongguo","stream").failure(failure("TIMEOUT"),3);
  monitor.start();
  const first=monitor.checkNow();
  assert.equal(monitor.checkNow(),first);
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(calls,["1"]);
  monitor.stop();
  pending.resolve(good("official"));
  await first;
  assert.equal(next(),null);
  assert.deepEqual(events(),["source.down"]);
});
