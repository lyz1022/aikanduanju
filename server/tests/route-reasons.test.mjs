import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createSourceHealth } from "../source-health.mjs";
import { createNoticeCenter } from "../notice-center.mjs";
import { subscriptionSchema } from "../subscriptions.mjs";

const id = "huangtao";
const sensitive = "https://cdn.invalid/signed?token=SECRET";
const hidden = /SECRET|cdn\.invalid|token=|private/;

test("当前线路目录与候选站核验结果相互独立，未识别字段不得进面板或统计", t=>{
  const health=createSourceHealth();
  t.after(()=>health.close());
  assert.equal(health.snapshot(id).routeCheck, null);
  const check={active:"primary", current:"failed", candidate:"failed", cause:"ROUTE_DNS",
    candidateCause:"ROUTE_CDN", url:sensitive, checkedAt:-1};
  health.routeCheck(id,check);
  const view=health.snapshot(id);
  assert.ok(view.routeCheck.checkedAt>0);
  assert.equal(view.routeCheck.active,"primary");
  assert.match(view.routeCheck.cause,/DNS/);
  assert.match(view.routeCheck.candidateCause,/域名/);
  assert.equal(view.stages.catalog.samples,0);
  assert.equal(view.route,null);
  assert.doesNotMatch(JSON.stringify(view), hidden);
  view.routeCheck.candidate="ok";
  assert.equal(health.snapshot(id).routeCheck.candidate,"failed");
  health.routeCheck(id,{...check,active:sensitive});
  assert.equal(health.snapshot(id).routeCheck.active,"primary");
  health.routeCheck(id,{...check,cause:sensitive,candidateCause:sensitive,current:sensitive,candidate:sensitive});
  const safe=health.snapshot(id).routeCheck;
  assert.equal(safe.cause,null);
  assert.equal(safe.current,"unknown");
  assert.equal(safe.candidate,"unknown");
  assert.doesNotMatch(JSON.stringify(safe),hidden);
  health.routeCheck("hongguo",check);
  assert.equal(health.snapshot("hongguo").routeCheck,undefined);
  health.routeCheck(id,{...check,current:"ok",candidate:"ok",active:"backup",candidateCause:""});
  assert.equal(health.snapshot(id).routeCheck.active,"backup");
  assert.equal(health.snapshot(id).routeCheck.candidateCause,null);
  health.routeCheck(id,{active:"backup",current:"ok",candidate:"ok"});
  health.sample(id,"stream").success("backup",true);
  assert.equal(health.snapshot(id).switchReason,"备用线路验证通过");
});

test("自动检查和前台异常均按固定原因区分，无有效样本不算失败", t=>{
  const health=createSourceHealth();
  t.after(()=>health.close());
  for(const phase of ["catalog","stream"]) {
    health.sample(id,phase).failure({code:"ROUTE_SAMPLE"},3);
    assert.equal(health.snapshot(id).stages[phase].samples,0);
  }
  health.routeCheck(id,{active:"primary",current:"ok",candidate:"unknown",cause:"ROUTE_SAMPLE"});
  assert.match(health.snapshot(id).routeCheck.cause,/样本不足/);
  assert.deepEqual(health.events(),[]);
  const checks=[
    ["catalog","TIMEOUT",/请求超时/,sensitive],
    ["catalog","TIMEOUT",/DNS/,"ROUTE_DNS"],
    ["catalog","HTTP_0",/连接/,"ROUTE_CONNECT"],
    ["catalog","HTTP_0",/TLS/,"ROUTE_TLS"],
    ["catalog","EAI_AGAIN",/DNS/],
    ["catalog","ROUTE_DNS",/DNS/],
    ["catalog","ROUTE_CATALOG",/目录/],
    ["stream","ROUTE_CONNECT",/网络连接/],
    ["stream","ROUTE_TLS",/TLS/],
    ["stream","ROUTE_MANIFEST",/播放清单/],
    ["stream","ROUTE_CDN",/分片域名/],
    ["stream","ROUTE_SEGMENT",/首片/],
  ];
  for(const [phase,code,pattern,routeCause] of checks) {
    health.sample(id,phase).failure({code,routeCause,message:sensitive});
    const view=health.snapshot(id);
    assert.match(view.stages[phase].lastFailure,pattern);
    assert.doesNotMatch(JSON.stringify(view),hidden);
    health.sample(id,phase).success();
  }
  assert.deepEqual(health.events(),[]);
});

function fixture(t) {
  const db=new DatabaseSync(":memory:");
  db.exec("CREATE TABLE users(id INTEGER PRIMARY KEY); INSERT INTO users VALUES(1),(2),(3);"+subscriptionSchema);
  db.exec("INSERT INTO subscriptions VALUES(2,'huangtao','1','test',1,'{}','{}',0,100)");
  let health,center;
  const stop=()=>{center?.stop();health?.close();};
  const boot=()=>{
    stop();
    health=createSourceHealth({db});
    center=createNoticeCenter({db,sources:{get:()=>({id,name:"样本来源"}),health},downloads:{shelfTasks:()=>[]},
      can:(uid,action)=>uid===1||uid===2&&action==="subscribe"});
    center.start();
  };
  boot();
  t.after(()=>{stop();db.close();});
  return {db,boot,get center(){return center;},get health(){return health;},
    list:(uid=1,adult=true)=>center.list(uid,adult).items};
}

test("来源具体原因可跨重启补投，同一事故换原因、分阶段恢复只投递一次", t=>{
  const f=fixture(t);
  f.center.stop();
  f.health.sample(id,"stream").failure({code:"ROUTE_CDN",message:sensitive},3);
  f.boot();
  for(const uid of [1,2]) {
    assert.equal(f.list(uid).length,1);
    assert.match(f.list(uid)[0].subtitle,/分片域名/);
    assert.deepEqual(f.list(uid,false),[]);
  }
  assert.deepEqual(f.list(3),[]);
  assert.deepEqual(f.list(0),[]);
  f.health.sample(id,"stream").failure({code:"ROUTE_SEGMENT"});
  for(let i=0;i<3;i++)f.health.sample(id,"catalog").failure({code:"ROUTE_DNS"});
  f.health.sample(id,"stream").success("backup",true);
  assert.deepEqual(f.list().map(m=>m.category),["来源异常"]);
  f.health.sample(id,"catalog").success();
  f.health.sample(id,"catalog").success();
  f.boot();
  for(const uid of [1,2]) {
    assert.deepEqual(f.list(uid).map(m=>m.category),["已恢复","已解除"]);
    assert.match(f.list(uid)[1].subtitle,/分片域名/);
  }
  f.db.exec("DELETE FROM subscriptions");
  assert.deepEqual(f.list(2),[]);
  assert.equal(f.list().length,2);
  const raw=f.db.prepare("SELECT payload FROM inbox_event").all();
  assert.doesNotMatch(JSON.stringify(raw),hidden);
});

test("旧版无原因的来源异常正常解除，未知原因既不显示也不入库",t=>{
  const f=fixture(t);
  const event={kind:"source",source:id,incident:"test",adult:true,sequence:1,version:"1"};
  f.center.inbox.record(event);
  f.center.inbox.record({...event,recovered:true,sequence:2,version:"2",reason:"ROUTE_DNS"});
  assert.deepEqual(f.list().map(m=>m.category),["已恢复","已解除"]);
  f.center.inbox.record({...event,incident:"second",reason:"private",sequence:3,version:"3"});
  assert.doesNotMatch(JSON.stringify(f.db.prepare("SELECT payload FROM inbox_event").all()),hidden);
  assert.equal(f.list()[0].level,"error");
});
