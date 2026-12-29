import test from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync, readFileSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {OfficialRouteRuntime, officialSites} from "../sources/official-routes.mjs";
import {createSourceHealth} from "../source-health.mjs";
import {PROBE_INTERVAL_MS as hour} from "../stream-probes.mjs";

const backup="https://a111.exampletest.cc";
function fixture(t,id,dataDir) {
  const file=new URL("../../sources/builtin/"+id+".js",import.meta.url);
  const health=createSourceHealth();
  const rt=new OfficialRouteRuntime({meta:{id},file:file.pathname,code:readFileSync(file,"utf8"),dataDir,sourceHealth:health});
  const main=officialSites[id];
  const steps=[],ok=new Set([backup,main]);
  t.after(()=>{rt.dispose();health.close();});
  rt.probe=async(site,retry,round)=>{
    steps.push(site);
    const success=ok.has(site);
    round.sites.set(site,{catalog:success?"ok":"failed",cause:success?"":"ROUTE_DNS"});
    if (!success) round.failures.add("unavailable");
    return success;
  };
  return {rt,health,steps,main,ok,check:()=>health.snapshot(id).routeCheck};
}
async function tick(t,rt,time) {
  t.mock.timers.tick(time);
  assert.ok(rt.checking);
  return rt.checking;
}
for (const id of Object.keys(officialSites)) {
  test(id+" 备用正常时整点轮次独立验证主站，失败清零；前台和并发不能凑两次",async t=>{
    t.mock.timers.enable({apis:["Date","setTimeout"],now:1_800_000_000_000});
    const {rt,health,steps,main,ok,check}=fixture(t,id);
    rt.site=backup;
    rt.startChecks();
    assert(await tick(t,rt,2000));
    assert.deepEqual(steps,[backup,main]);
    assert.equal(check().primarySuccesses,1);
    assert.equal(check().primaryNextCheckAt,Date.now()+hour);
    assert.equal(rt.site,backup);
    assert.deepEqual(health.events(),[]);
    t.mock.timers.tick(15*60000);
    const front=rt.checkRoutes();
    assert.equal(front,rt.checkRoutes({scheduled:true}));
    assert(await front);
    assert.equal(check().primarySuccesses,1);
    assert.deepEqual(steps,[backup,main,backup]);
    ok.delete(main);
    assert(await tick(t,rt,45*60000));
    assert.equal(check().primarySuccesses,0);
    assert.equal(check().primary,"failed");
    assert.match(check().primaryCause,/DNS/);
    assert.equal(check().current,"ok");
    assert.equal(health.snapshot(id).stages.stream.successRate,100);
    assert.equal(health.snapshot(id).stages.catalog.successRate,100);
    assert.equal(health.blocked(id,0),false);
    assert.deepEqual(health.events(),[]);
    ok.add(main);
    assert(await tick(t,rt,hour));
    assert.equal(rt.site,backup);
    assert.equal(check().primarySuccesses,1);
    assert(await tick(t,rt,hour));
    assert.equal(rt.site,main);
    assert.equal(check().primarySuccesses,2);
    assert.equal(check().lastSwitchAt,Date.now());
    assert.equal(check().primaryNextCheckAt,null);
    assert.deepEqual(health.events().map(e=>e.type),["source.primary"]);
    steps.length=0;
    assert(await tick(t,rt,hour));
    assert.deepEqual(steps,[main]);
    assert.equal(check().lastSwitchAt,Date.now()-hour);
    assert.equal(health.events().length,1);
  });
  test(id+" 备用故障不等定时复检，主站一次验证通过即切回",async t=>{
    const {rt,health,steps,main,ok,check}=fixture(t,id);
    rt.site=backup;
    ok.delete(backup);
    assert(await rt.checkRoutes());
    assert.deepEqual(steps,[backup,main]);
    assert.equal(rt.site,main);
    assert.equal(check().primary,"ok");
    assert.equal(check().primarySuccesses,1);
    assert.equal(check().primaryNextCheckAt,null);
    assert.deepEqual(health.events().map(e=>e.type),["source.primary"]);
  });
  test(id+" 已验证缓存重启时只恢复站点与上次切换时间，连续通过须重新计数",async t=>{
    const dir=mkdtempSync(join(tmpdir(),"primary-return-"));
    t.after(()=>rmSync(dir,{recursive:true,force:true}));
    t.mock.timers.enable({apis:["Date","setTimeout"],now:1_800_000_000_000});
    const first=fixture(t,id,dir);
    first.rt.site=backup;
    await first.rt.checkRoutes({scheduled:true});
    assert.equal(first.check().primarySuccesses,1);
    first.rt.dispose();
    t.mock.timers.tick(hour);
    const second=fixture(t,id,dir);
    second.rt.startChecks();
    assert(await tick(t,second.rt,2000));
    assert.deepEqual(second.steps,[backup,second.main]);
    assert.equal(second.rt.site,backup);
    assert.equal(second.check().primarySuccesses,1);
    assert.equal(second.check().lastSwitchAt,null);
    assert.deepEqual(second.health.events(),[]);
    assert(await tick(t,second.rt,hour));
    const stamp=Date.now();
    assert.equal(second.rt.site,second.main);
    second.rt.dispose();
    t.mock.timers.tick(hour);
    const third=fixture(t,id,dir);
    third.rt.startChecks();
    assert(await tick(t,third.rt,2000));
    assert.deepEqual(third.steps,[third.main]);
    assert.equal(third.check().lastSwitchAt,stamp);
    assert.deepEqual(third.health.events(),[]);
  });
}
test("后台主站复检异常不能影响健康备用，销毁后迟到结果不可回切", async t=>{
  t.mock.timers.enable({apis:["Date","setTimeout"],now:1_800_000_000_000});
  const {rt,main,health,check}=fixture(t,"huangguo");
  rt.site=backup;
  const original=rt.probe;
  rt.probe=async(site,...args)=>{
    if(site===main)throw Object.assign(new Error("private"),{code:"ETIMEDOUT"});
    return original(site,...args);
  };
  rt.startChecks();
  assert(await tick(t,rt,2000));
  assert.equal(check().primary,"failed");
  assert.equal(check().current,"ok");
  assert.equal(rt.site,backup);
  rt.probe=original;
  assert(await tick(t,rt,hour));
  const slow=Promise.withResolvers(),entered=Promise.withResolvers();
  rt.probe=async(site,...args)=>{
    if(site===main){entered.resolve();return slow.promise;}
    return original(site,...args);
  };
  const checking=tick(t,rt,hour);
  await entered.promise;
  assert.equal(rt.site,backup);
  rt.dispose();
  slow.resolve(true);
  await checking;
  assert.equal(rt.site,backup);
  assert.deepEqual(health.events(),[]);
});

test("缓存站点复核后立即响应前台，主站仍在检测时也能在备用站拿到分集",async t=>{
  const {rt,main}=fixture(t,"huangtao");
  const {SourceRuntime}=await import("../sources/runtime.mjs");
  const address=[];
  t.mock.method(SourceRuntime.prototype,"call",async(method,[origin,op])=>{
    assert.equal(method,"via");
    assert.equal(op,"play");
    address.push(origin);
    return {url:"https://example.invalid/1.m3u8"};
  });
  const during=Promise.withResolvers(),started=Promise.withResolvers();
  rt.preferred=backup;
  rt.probe=async site=>{
    if(site===main){started.resolve();return during.promise;}
    return site===backup;
  };
  rt.startChecks();
  const front=rt.call("play",["","1:1"]);
  await started.promise;
  const result=await front;
  assert.equal(result.url,"https://example.invalid/1.m3u8");
  assert.deepEqual(address,[backup]);
  assert.ok(rt.checking);
  during.resolve(true);
  await rt.checking;
  assert.equal(rt.site,backup);
});

test("主站独立复检不拿更多样本凑成功，不占用正常线路下一部样本",async t=>{
  const {rt,health,main,check}=fixture(t,"huangguo");
  const {SourceRuntime}=await import("../sources/runtime.mjs");
  delete rt.probe;
  rt.site=backup;
  const calls=[];
  t.mock.method(SourceRuntime.prototype,"call",async(method,[site,op,args])=>{
    if(op==="probeList")return [1,2,3].map(id=>({id}));
    calls.push([site,args[0].id]);
    if(site===main)throw Object.assign(new Error("not available"),{code:"NOT_FOUND"});
    return {url:backup+"/x.m3u8"};
  });
  rt.probeRequest=async url=>{
    const list=url.endsWith(".m3u8");
    const r=list?new Response("#EXTM3U\n#EXTINF:3,\n1.ts"):new Response(Buffer.alloc(1024,71),
      {status:206,headers:{"Content-Range":"bytes 0-1023/3000"}});
    return {url,status:r.status,headers:r.headers,body:r.body,discard(){}};
  };
  assert(await rt.checkRoutes({scheduled:true}));
  assert.equal(check().primary,"failed");
  assert.match(check().primaryCause,/样本不足/);
  assert.equal(check().primarySuccesses,0);
  assert.equal(health.snapshot("huangguo").stages.stream.samples,1);
  rt.nextCheck=0;
  assert(await rt.checkRoutes());
  assert.deepEqual(calls,[[backup,1],[main,1],[backup,2]]);
});
