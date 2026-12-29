// R05 在适配器返回边界回放合成的公开目录字段。真实选线的公告、清单和首片校验由
// huangguo-routes / huangtao-routes 的固定页面样本另行覆盖。所有 HTTP 请求仅到回环地址。
import test from "node:test";
import assert from "node:assert/strict";
import {mkdtemp, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import path from "node:path";
import {fileURLToPath} from "node:url";
import {SourceManager} from "../sources/manager.mjs";
import {officialSites} from "../sources/official-routes.mjs";
import {createCatalog} from "../catalog.mjs";
import {createCovers} from "../covers.mjs";
import {createMonitor} from "../monitor.mjs";
import {createServer} from "../http.mjs";

const builtinDir=fileURLToPath(new URL("../../sources/builtin", import.meta.url));
const activeSources = ["haokan","hema","hongguo","huangguo","huangju","huangtao","huolong","qimao","xifan"];
const disabledSources="duanju-one,heitao,jinguoduanju,xingya,yeguo,huangdou";
const timeout = Object.assign(new Error("https://private.invalid/?token=SECRET Bearer SECRET /data/x"),{code:"TIMEOUT"});
async function fixture(t) {
  const dataDir=await mkdtemp(path.join(tmpdir(),"source-health-"));
  const sources=new SourceManager({builtinDir,dataDir,disabledSources});
  t.after(async()=>{sources.close(); await rm(dataDir,{recursive:true,force:true});});
  return sources;
}

test("R05 · 精简配置 9 源回放正常目录、超时和恢复，缓存不计样本，管理页按需查询",async t=>{
  const sources=await fixture(t);
  const calls=[];
  const unavailable=new Set();
  function reply(id) {
    calls.push(id);
    if (unavailable.has(id)) throw timeout;
    return id==="hongguo" ? {items:[{id:"12",title:"示例"}]} :
      {list:[{vod_id:id==="huolong"?"A12345678901234":"12",vod_name:"示例"}]};
  }
  const provider={home:async()=>reply("hongguo")};
  sources.runtime=id=>({call:async method=>{assert.equal(method,"home"); return reply(id);}});
  const catalog=createCatalog({provider,sources});
  const server=createServer({sources,catalog,provider,webDir:process.cwd(),token:'test-only',siteAccess:{enabled:false}});
  await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const api=async route=>{
    const response=await fetch("http://127.0.0.1:"+server.address().port+"/api/"+route);
    assert.equal(response.status,200);
    return response.json();
  };
  const ordinary=await api("sources");
  assert.ok(ordinary.sources.every(s=>!("health" in s)));
  assert.deepEqual(ordinary.sources.map(s=>s.id).sort(),activeSources);
  const list=async()=> (await api("sources?health=1")).sources;
  assert.ok((await list()).every(s=>s.health?.stages.catalog.status==="unknown"));
  assert.equal(calls.length,0);
  for(const source of activeSources) {
    assert.equal((await catalog.home(source)).items.length,1);
    unavailable.add(source);
    await assert.rejects(catalog.home(source,1,{force:true}),{code:"TIMEOUT"});
    if(source!=="huolong") await catalog.home(source);
    const view=sources.health.snapshot(source);
    assert.equal(view.stages.catalog.samples,2);
    assert.equal(view.stages.catalog.successRate,50);
    assert.equal(view.stages.catalog.lastFailure,"请求超时");
    assert.equal(view.stages.stream.status,"unknown");
    assert.equal(sources.health.blocked(source,0),false);
    unavailable.delete(source);
    const result=await api("sources/"+source+"/health");
    assert.equal(result.health.stages.catalog.status,"ok");
  }
  const matrix=await list();
  assert.ok(matrix.every(s=>s.health.stages.catalog.samples===3));
  assert.equal(calls.length,activeSources.length*3);
  assert.doesNotMatch(JSON.stringify(matrix),/SECRET|private|\/data\//);
  for(const s of matrix) t.diagnostic([s.id, s.health.capabilities.check, "正常→超时→恢复", s.health.stages.catalog.samples].join(" "));
});

test("A10.1 · 页面抓图失败只影响海报，成功缓存命中不增样本",async t=>{
  const sources=await fixture(t);
  const source="huangtao", id="42";
  sources.runtime=()=>({});
  let empty=true;
  const covers=createCovers(sources, async(_,__,save)=>{if(!empty) save(id,Buffer.alloc(42));});
  covers.attach(sources.get(source),{id,title:"示例"},{vod_cover_page:"/ai-duanju/"});
  await assert.rejects(covers.get(source,id));
  empty=false;
  await covers.get(source,id);
  await covers.get(source,id);
  const {stages,route}=sources.health.snapshot(source);
  assert.equal(stages.poster.samples,2);
  assert.equal(stages.poster.successRate,50);
  assert.equal(stages.stream.status,"unknown");
  assert.equal(route,null);
});

test("A10.1 · 红果首块原验证通过才报告取流恢复，监控复用在途请求，失败不反射异常", async t=>{
  const sources=await fixture(t);
  let runs=0, valid=false;
  const provider={stream:async()=>({
    channel:"official",
    chunk:async(start,end)=>{
      assert.deepEqual([start,end],[0,15]);
      runs++;
      if(!valid) throw timeout;
      return Buffer.from("0000ftypisom0000");
    },
  })};
  const catalog={home:async()=>({items:[{id:"1"},{id:"2"},{id:"3"}]}),
    detail:async(_,id)=>({episodes:[{id:id+"01"}]})};
  const monitor=createMonitor({provider,catalog,sourceHealth:sources.health,log:{error(){}}});
  t.after(()=>monitor.stop());
  monitor.start({initialDelayMs:60_000});
  const read=()=>sources.health.snapshot("hongguo");
  assert.ok(read().nextCheckAt>Date.now());
  await Promise.all([monitor.checkNow(),monitor.checkNow()]);
  assert.equal(runs,3);
  assert.equal(read().stages.stream.samples,3);
  assert.equal(read().route,null);
  valid=true;
  await monitor.checkNow();
  assert.equal(read().route,"官方高清");
  assert.equal(read().stages.stream.successRate,25);
  assert.doesNotMatch(JSON.stringify(read()),/SECRET|private/);
  assert.deepEqual(sources.health.events().map(e=>e.type),["source.down","source.recovered"]);
  monitor.stop();
  assert.equal(read().nextCheckAt,null);
});

for(const source of ["huangtao","huangguo"]) test("R05 · "+source+" 复用原候选验证，校验失败不报换线或恢复",async t=>{
  const sources=await fixture(t);
  const rt=sources.runtime(source);
  const read=()=>sources.health.snapshot(source);
  const primary=officialSites[source];
  rt.site="https://abc.examplefoo.cc";
  // 先保留未验证状态，再走原 inspect 中优先回测内置主站的路径，不读外部公告。
  const original=rt.inspect;
  rt.inspect=async round=>{
    round.listed=true;
    round.failures=new Set(["1","2","3"]);
    return false;
  };
  rt.startChecks();
  assert.ok(read().nextCheckAt>Date.now());
  for(let i=0;i<3;i++) { rt.nextCheck=0; await rt.checkRoutes(); }
  assert.equal(read().route,null);
  assert.equal(read().switchReason,null);
  assert.equal(sources.health.blocked(source,0),true);
  rt.inspect=original;
  rt.probe=async site=>site===primary;
  rt.nextCheck=0;
  assert.equal(await rt.checkRoutes(),true);
  assert.equal(rt.site,primary);
  assert.equal(read().route,"内置主站");
  assert.match(read().switchReason,/验证通过/);
  assert.equal(sources.health.blocked(source,0),false);
  assert.doesNotMatch(JSON.stringify(read()),/https?:|examplefoo/);
});

test("R05 · 火龙回显上次核验片单时不得把本次目录超时当作成功",async t=>{
  const {createHuolongRuntime}=await import("../sources/huolong.mjs");
  const {setTimeout:wait}=await import("node:timers/promises");
  const sources=await fixture(t);
  const item={id:"mzc0034rxymihvg",title:"样片",vids:["f33810ascu7"],tags:[]};
  let now=Date.now(),fail=false;
  const runtime=createHuolongRuntime(sources.dataDir,{
    sourceHealth:sources.health,now:()=>now,
    catalog:{
      classes:[{type_id:"new",type_name:"最新"}],
      async get(){return item;},
      async list(){if(fail)throw timeout;return {items:[item]};},
    },
    media:{async resolve(){return {codec:"h264"};},close(){}},
  });
  sources.runtimes.set("huolong",runtime);
  const catalog=createCatalog({provider:{},sources});
  const read=()=>sources.health.snapshot("huolong");
  runtime.startChecks();
  assert.ok(read().nextCheckAt>now);
  await catalog.home("huolong");
  for(let i=0;i<100&&runtime.status().pending;i++)await wait(10);
  assert.equal(runtime.status().count,1);
  assert.equal(read().stages.stream.samples,1);
  const samples=read().stages.catalog.samples;
  assert.ok(samples>0);
  await catalog.home("huolong");
  assert.equal(read().stages.catalog.samples,samples,"读取缓存不能冒充回源");
  fail=true;
  now+=16*60_000;
  assert.equal((await catalog.home("huolong")).items.length,1);
  assert.equal(read().stages.catalog.samples,samples+1);
  assert.equal(read().stages.catalog.status,"failed");
  assert.equal(read().stages.catalog.lastFailure,"请求超时");
});

test("A10.1 · 管理摘要不重复发布旧更新错误中的私有参数，手动首块失败只返回固定提示",async t=>{
  const sources=await fixture(t);
  sources.patchState("qimao",{lastError:"https://secret.invalid/?token=SECRET /data/private"});
  const list=sources.list({health:true}).sources;
  assert.ok(list.find(s=>s.id==="qimao").lastError);
  assert.doesNotMatch(JSON.stringify(list),/SECRET|private/);
  const provider={
    home:async()=>({items:["12","13","14"].map(id=>({id,title:"示例"+id}))}),
    detail:async id=>({episodes:[{id:id+"01"}]}),
    stream:async()=>{throw timeout;},
  };
  const report=await createCatalog({provider,sources}).health("hongguo",{deep:true});
  assert.equal(report.playback.ok,false);
  assert.doesNotMatch(JSON.stringify(report),/SECRET|private/);
  assert.equal(sources.health.snapshot("hongguo").stages.stream.lastFailure,"请求超时");
});

test("红果手动深检遇到坏样本继续换剧，重复测单片不足以触发来源异常",async t=>{
  const sources=await fixture(t), calls=[];
  let ids=["11"];
  const provider={
    home:async()=>({items:ids.map(id=>({id,title:"样本"+id}))}),
    detail:async id=>({id,episodes:[{id:id+"01"}]}),
    stream:async vid=>{
      calls.push(vid);
      if(vid==="1101")throw timeout;
      return {channel:"official",total:42,chunk:async()=>Buffer.from("0000ftypisom0000")};
    },
  };
  const catalog=createCatalog({provider,sources});
  for(let i=0;i<3;i++)assert.equal((await catalog.health("hongguo",{deep:true})).playback.ok,false);
  assert.deepEqual(sources.health.events(),[]);
  ids=["11","12","13"];
  const fresh=createCatalog({provider,sources});
  assert.equal((await fresh.health("hongguo",{deep:true})).playback.ok,true);
  assert.deepEqual(calls.slice(3),["1101","1201"]);
  assert.deepEqual(sources.health.events(),[]);
});

test('A10 未配置站点口令的只读站点允许普通来源列表，拒绝查看管理统计、执行自检和访问时间线',async t=>{
  const sources=await fixture(t);
  const server=createServer({sources,catalog:{health:async()=>({ok:true})},downloads:{taskTimeline:async()=>({events:[]})},
    webDir:process.cwd()});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const get=path=>fetch('http://127.0.0.1:'+server.address().port+'/api/'+path);
  assert.equal((await get('sources')).status,200);
  for(const path of ['sources?health=1','sources/hongguo/health','downloads/dl-case/timeline'])
    assert.equal((await get(path)).status,403,path);
});

test('A10 本地推荐池检索命中不能宣告红果上游恢复',async t=>{
  const sources=await fixture(t);
  let down=false;
  const provider={search:async()=>{throw timeout;},home:async()=>{
    if(down)throw timeout;
    return {items:[{id:'121',title:'本地样本'}]};
  }};
  const catalog=createCatalog({sources,provider});
  assert.equal((await catalog.search('hongguo','本地样本',1)).items.length,1);
  down=true;
  for(let i=0;i<3;i++)await assert.rejects(catalog.home('hongguo',1,{force:true}),{code:'TIMEOUT'});
  const read=()=>sources.health.snapshot('hongguo').stages.catalog;
  const before=read();
  assert.equal(before.status,'failed');
  const result=await catalog.search('hongguo','本地样本',1);
  assert.equal(result.items.length,1);
  assert.deepEqual(read(),before);
  assert.deepEqual(sources.health.events().map(v=>v.type),['source.down']);
});
