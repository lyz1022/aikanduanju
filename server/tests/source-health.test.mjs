import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createSourceHealth } from "../source-health.mjs";

const sources = ["hongguo", "haokan", "hema", "huangguo", "huangtao", "huangju", "huolong", "qimao", "xifan"];
const timeout = Object.assign(new Error("https://video.invalid/?token=SECRET /data/private Bearer SECRET"), {code:"TIMEOUT"});
const start = Date.UTC(2026, 11, 26, 10);

function fixture(t, options={}) {
  t.mock.timers.enable({apis:["Date", "setTimeout"], now:start});
  const db = new DatabaseSync(":memory:");
  const health = createSourceHealth({db, ...options});
  t.after(()=>{ health?.close(); db.close(); });
  return {db, health};
}

test("A10.1 · 9 个正式来源均登记检查能力，各段没有验证记录时显示未知", t => {
  const {health} = fixture(t);
  for (const source of sources) {
    const {capabilities, stages, route, nextCheckAt} = health.snapshot(source);
    assert.equal(capabilities.check, source === "hongguo" ? "header" : "catalog");
    assert.equal(capabilities.autoRoute, ["huangguo", "huangtao"].includes(source));
    assert.deepEqual(Object.keys(stages), ["catalog", "poster", "stream", "disk"]);
    for (const stage of Object.values(stages)) {
      assert.equal(stage.samples, 0);
      assert.equal(stage.status, "unknown");
      assert.equal(stage.successRate, null);
    }
    assert.equal(route, null);
    assert.equal(nextCheckAt, null);
  }
  assert.equal(health.snapshot("niuniu"), null);
  assert.equal(health.snapshot("unverified"), null);
  assert.equal(health.snapshot("__proto__"), null);
  assert.equal(health.blocked("unverified", 0), false);
});

test("A10.1 · 海报超时及磁盘写入失败仅计入各自阶段，24 小时后无样本保留历史时间", t => {
  const {health} = fixture(t);
  for(let i=0;i<4;i++) {
    health.sample("huangguo", "poster").failure(timeout);
    health.episode("huangguo").failure(Object.assign(new Error("SECRET"), {code:"ENOSPC"}));
  }
  let view = health.snapshot("huangguo");
  assert.equal(view.stages.poster.samples, 4);
  assert.equal(view.stages.disk.samples, 4);
  assert.equal(view.stages.stream.samples, 0);
  assert.equal(view.route, null);
  assert.equal(health.blocked("huangguo", 0), false);
  assert.deepEqual(health.events(), []);
  health.episode("huangguo").success();
  view = health.snapshot("huangguo");
  assert.equal(view.stages.disk.successRate, 20);
  assert.equal(view.stages.stream.successRate, 100);
  assert.equal(view.stages.stream.lastSuccessAt, start);
  assert.equal(view.stages.poster.lastFailure, "请求超时");
  assert.equal(view.stages.disk.lastFailure, "空间不足");
  assert.doesNotMatch(JSON.stringify(view), /SECRET|private|invalid/);
  t.mock.timers.tick(24*3600_000);
  view = health.snapshot("huangguo");
  assert.equal(view.stages.stream.lastSuccessAt, start);
  assert.equal(view.stages.stream.samples, 0);
  assert.equal(view.stages.stream.successRate, null);
  assert.equal(view.stages.stream.status, "unknown");
});

test("A10.2 · 一源取流超时只约束同源新任务，冷却后只放一个，验证失败延长冷却", t => {
  const {health} = fixture(t);
  let wakes=0;
  const dispose = health.onReady(()=>wakes++);
  for(let i=0;i<2;i++) health.episode("huangtao").failure(timeout);
  assert.equal(health.blocked("huangtao", 1), false);
  health.episode("huangtao").failure(timeout);
  assert.equal(health.blocked("huangtao", 0), true);
  assert.equal(health.blocked("huangtao", 0), true);
  assert.equal(health.blocked("huangguo", 0), false);
  assert.equal(health.snapshot("huangtao").retryAt, start + 30_000);
  t.mock.timers.tick(29_999);
  assert.equal(wakes, 0);
  t.mock.timers.tick(1);
  assert.equal(wakes, 1);
  assert.equal(health.blocked("huangtao", 0), false);
  assert.equal(health.blocked("huangtao", 1), true);
  health.episode("huangtao").failure(timeout);
  assert.equal(health.blocked("huangtao", 0), true);
  assert.equal(health.snapshot("huangtao").retryAt, start + 90_000);
  health.sample("huangtao", "catalog").success();
  assert.equal(health.blocked("huangtao", 0), true);
  health.sample("huangtao", "stream").success();
  assert.equal(health.blocked("huangtao", 1), false);
  assert.equal(wakes, 2);
  dispose();
  t.mock.timers.tick(60_000);
  assert.equal(wakes, 2);
});

test("A10.3 · 同源 100 次故障只开一个事故，故障段全部通过才恢复，重复及迟到回执无效", t => {
  const {health} = fixture(t);
  const before = health.episode("qimao");
  for(let i=0;i<100;i++) health.episode("qimao").failure(timeout);
  before.success();
  assert.equal(health.blocked("qimao", 0), true);
  assert.equal(health.snapshot("qimao").stages.stream.status, "failed");
  for(let i=0;i<3;i++) health.sample("qimao", "catalog").failure(timeout);
  const late = Array.from({length:4}, ()=>health.episode("qimao"));
  const verified = health.episode("qimao");
  verified.success();
  verified.failure(timeout);
  assert.equal(health.events().length, 1);
  health.sample("qimao", "catalog").success();
  for(const request of late) request.failure(timeout);
  assert.equal(health.blocked("qimao", 0), false);
  const events = health.events();
  assert.deepEqual(events.map(e=>e.type), ["source.down", "source.recovered"]);
  assert.equal(events[0].incident, events[1].incident);
  assert.equal(events[0].source, "qimao");
  assert.equal(events[0].phase, "stream");
  assert.doesNotMatch(JSON.stringify(events), /SECRET|private|invalid/);
  assert.equal(health.snapshot("qimao").stages.stream.status, "ok");
  for(let i=0;i<3;i++) health.episode("qimao").failure(timeout);
  assert.notEqual(health.events().at(-1).incident, events[0].incident);
});

test("A10.2 · 单集不可用、用户取消、授权失效、已有冷却或来源不明的异常不计作上游事故", t => {
  const {health} = fixture(t);
  for (const code of ["NOT_FOUND", "MISSING_EPISODE", "PROTECTED", "UPSTREAM_COOLDOWN", "BAD_INPUT", "DOWNLOAD", "UNKNOWN"]) {
    for(let i=0;i<3;i++) health.episode("xifan").failure({code, message:"timeout SECRET"});
  }
  assert.equal(health.snapshot("xifan").stages.stream.samples, 0);
  assert.equal(health.blocked("xifan", 0), false);
  for(let i=0;i<3;i++) health.episode("xifan").failure({code:"HTTP_503"});
  assert.equal(health.blocked("xifan", 0), true);
});

test("R05 · 事故和恢复与冷却状态一同提交，模拟两次重启，回执只补投不重复", t => {
  const {db, health} = fixture(t);
  const delivered=[];
  health.onEvent(event=>{
    assert.equal(health.events().at(-1).seq, event.seq);
    delivered.push(event);
  });
  for(let i=0;i<3;i++) health.sample("hema", "stream").failure(timeout);
  assert.equal(delivered.length, 1);
  const second = createSourceHealth({db});
  assert.equal(second.blocked("hema", 0), true);
  assert.equal(second.snapshot("hema").stages.stream.samples, 3);
  assert.equal(second.snapshot("hema").stages.stream.lastFailure, "请求超时");
  second.onEvent(event=>delivered.push(event));
  for(let i=0;i<97;i++) second.sample("hema", "stream").failure(timeout);
  second.episode("hema").success();
  second.close();
  const third = createSourceHealth({db});
  assert.equal(third.blocked("hema", 0), false);
  assert.deepEqual(third.events(), delivered);
  assert.equal(delivered.length, 2);
  assert.deepEqual(third.events(delivered[0].seq), [delivered[1]]);
  assert.equal(delivered[0].incident, delivered[1].incident);
  assert.equal(third.snapshot("hema").stages.stream.samples, 101);
  assert.equal(third.snapshot("hema").stages.disk.samples, 1);
  third.close();
});

test("A10.1 · 统计写入按分钟合并，24 小时到期，无新增探测，关闭开关保留原行为", t => {
  const {db, health} = fixture(t);
  const changes = ()=>db.prepare("SELECT total_changes() n").get().n;
  const before = changes();
  for(let i=0;i<1000;i++) health.episode("hongguo").success();
  assert.equal(changes(), before);
  assert.equal(health.snapshot("hongguo").stages.disk.samples, 1000);
  t.mock.timers.tick(60_000);
  assert.ok(changes()-before > 0 && changes()-before <= 4);
  health.episode("hongguo").success();
  health.close();
  const second = createSourceHealth({db});
  assert.equal(second.snapshot("hongguo").stages.stream.samples, 1001);
  t.mock.timers.tick(24*3600_000-60_000);
  assert.equal(second.snapshot("hongguo").stages.stream.samples, 1);
  t.mock.timers.tick(60_000);
  assert.equal(second.snapshot("hongguo").stages.stream.samples, 0);
  second.close();
  assert.equal(createSourceHealth({db, enabled:false}), null);
});

test("A10.3 · 事件入库失败不投递、不阻断原下载器，不反射底层错误", t => {
  const logs = [];
  const {db, health} = fixture(t, {log:msg=>logs.push(msg)});
  const delivered=[];
  health.onEvent(event=>delivered.push(event));
  db.exec("CREATE TRIGGER break_health BEFORE INSERT ON source_health_events BEGIN SELECT RAISE(ABORT,'SECRET'); END");
  for(let i=0;i<3;i++) health.episode("hongguo").failure(timeout);
  assert.equal(delivered.length, 0);
  assert.equal(health.blocked("hongguo", 0), false);
  assert.equal(health.snapshot("hongguo"), null);
  assert.match(logs.join(""), /source_health_disabled/);
  assert.doesNotMatch(logs.join(""), /SECRET/);
});

test("R05 · 半开验证再次失败后立即重启，保持延长后的冷却", t=>{
  const {health,db}=fixture(t);
  for(let i=0;i<3;i++) health.episode("haokan").failure(timeout);
  t.mock.timers.tick(30_000);
  health.episode("haokan").failure(timeout);
  const next=createSourceHealth({db});
  assert.equal(next.snapshot("haokan").retryAt,start+90_000);
  assert.equal(next.blocked("haokan",0),true);
  next.close();
});

test("A10.3 · 异步投递失败只记固定告警，保留可补投回执", async t=>{
  const logs=[];
  const {health}=fixture(t,{log:msg=>logs.push(msg)});
  health.onEvent(async()=>{throw timeout;});
  for(let i=0;i<3;i++) health.episode("haokan").failure(timeout);
  await new Promise(resolve=>setImmediate(resolve));
  assert.match(logs.join(""),/source_health_delivery_failed/);
  assert.doesNotMatch(logs.join(""),/SECRET/);
  assert.equal(health.events().length,1);
});

test("A10.1 · 取流探针未到达上游时不重复计算已有熔断、访问限制或单集下架",t=>{
  const {health}=fixture(t);
  for(const code of ["UPSTREAM_COOLDOWN","RESTRICTED","NOT_FOUND","BUSY"])
    health.sample("hongguo","stream").failure({code});
  assert.equal(health.snapshot("hongguo").stages.stream.samples,0);
  assert.equal(health.blocked("hongguo",0),false);
});

test("A10.3 · 单个队列监听器异常不能破坏已通过的线路校验或其他监听器",t=>{
  const logs=[];
  const {health}=fixture(t,{log:msg=>logs.push(msg)});
  let ready=0;
  health.onReady(()=>{throw timeout;});
  health.onReady(()=>ready++);
  for(let i=0;i<3;i++)health.episode("huangtao").failure(timeout);
  health.sample("huangtao","stream").success("backup",true);
  assert.equal(ready,1);
  assert.equal(health.snapshot("huangtao").route,"已验证备用线路");
  assert.equal(health.events().length,2);
  assert.match(logs.join(""),/source_health_wake_failed/);
  assert.doesNotMatch(logs.join(""),/SECRET/);
});

test("A10.1 · 重启后只读固定故障文案，不把未知线路或异常存档中的路径和凭据带到管理摘要",t=>{
  const {health,db}=fixture(t);
  health.sample("hongguo","catalog").failure(timeout);
  health.close();
  db.exec("UPDATE source_health_state SET reason='Bearer SECRET /data/secret'");
  const next=createSourceHealth({db});
  next.sample("hongguo","stream").success("https://secret.invalid/?token=SECRET");
  assert.equal(next.snapshot("hongguo").route,null);
  assert.doesNotMatch(JSON.stringify(next.snapshot("hongguo")),/SECRET|secret/);
  next.close();
});
