import test from "node:test";
import assert from "node:assert/strict";
import {createHash,generateKeyPairSync,sign} from "node:crypto";
import {readFileSync,writeFileSync,mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import path from "node:path";
import {fileURLToPath} from "node:url";
import {SourceManager} from "../sources/manager.mjs";
import {hubPayloadBytes,hubPackageUrl,HUB_MANIFEST_URL} from "../sources/hub-package.mjs";
import {control} from "../backup-files.mjs";

const factory = JSON.parse(readFileSync(new URL("../sources/hub-factory.json",import.meta.url)));
const builtinDir = fileURLToPath(new URL("../../sources/builtin",import.meta.url));
const disabledSources = "duanju-one,heitao,jinguoduanju,xingya,yeguo,huangdou";
const hour=3600000;
const success={catalog:true,detail:true,stream:true};
function fixture(t,appVersion="2.6.0") {
  const dir = mkdtempSync(path.join(tmpdir(),"aikan-signed-"));
  const keys=generateKeyPairSync("ed25519");
  const requests=[], events=[], probes=[], files=new Map(), incidents=new Set();
  const state={now:1800000000000,idle:true};
  const names=Object.keys(factory.packages);
  const packages = new Map(names.map(id=>[id,JSON.parse(factory.packages[id])]));
  function publish(sequence,patch={}) {
    for (const [id,edit] of Object.entries(patch)) packages.set(id,{...packages.get(id), ...edit});
    const sources=[];
    for (const pkg of packages.values()) {
      const raw=Buffer.from(JSON.stringify(pkg)+"\n");
      const {schema,code,rules,poster,...meta}=pkg;
      const entry={...meta,sha256:createHash("sha256").update(raw).digest("hex"),bytes:raw.length};
      files.set(hubPackageUrl(entry),raw);
      sources.push(entry);
    }
    const payload={schema:1,sequence,publishedAt:state.now,sources};
    const manifest=JSON.stringify({payload,signature:sign(null,hubPayloadBytes(payload),keys.privateKey).toString("base64")})+"\n";
    files.set(HUB_MANIFEST_URL,Buffer.from(manifest));
    return {manifest,packages:factory.packages};
  }
  const initial=publish(1);
  let mgr;
  function open() {
    mgr?.close();
    mgr=new SourceManager({builtinDir,dataDir:dir,disabledSources,hub:{version:appVersion,factory:initial,
      publicKey:keys.publicKey,now:()=>state.now,idle:()=>state.idle,
      fetch:async (url,limit,etag)=>{
        requests.push(url);
        if(state.offline) throw new Error("do not expose credentials");
        const raw=files.get(url);
        assert.ok(raw && raw.length<=limit);
        return state.unchanged && etag ? {unchanged:true} : {raw,etag:'"test"'};
      },
      notify:e=>events.push(e),
      probe:async spec=>{probes.push(spec);return state.probe?state.probe(spec):success;}
    }});
    mgr.hub.abnormal=id=>incidents.has(id);
  }
  open();
  t.after(()=>{mgr.close();rmSync(dir,{recursive:true,force:true});});
  return {dir,state,requests,events,probes,files,incidents,publish,open,get hub(){return mgr.hub;},get manager(){return mgr;},
    act:(action,id="qimao",more={})=>mgr.hub.execute({action,id,...more}),
    view:(id="qimao")=>mgr.hub.describe(id)};
}

test("独立封装的九个出厂源离线可用，普通列表没有管理状态",t=>{
  const dir=mkdtempSync(path.join(tmpdir(),"hub-install-"));
  const m=new SourceManager({builtinDir,dataDir:dir,disabledSources,hub:{version:"2.6.0",factory}});
  t.after(()=>{m.close();rmSync(dir,{recursive:true,force:true});});
  const list=m.list({health:true});
  assert.equal(list.hub.sources.length,9);
  assert.ok(list.sources.every(s=>s.version==="2.0.0"&&!s.updateable));
  assert.ok(list.hub.sources.every(s=>s.mode==="auto"&&s.versions[0].builtin));
  assert.equal(list.hub.sources.filter(s=>s.adult).length,3);
  assert.equal(m.list().hub,undefined);
  assert.equal(m.get("niuniu"),null);
  assert.equal(m.get("qimao").approvedUrl,undefined);
  assert.ok(!m.get("xifan").script.includes("kid941005"));
  assert.ok(!JSON.stringify(list).includes("spider"));
  assert.equal(control("source-hub.json"),true);
});

test("每天共用一份清单，确认异常的单源每30分钟检查，恢复和重启不加速",async t=>{
  const f=fixture(t);
  await f.hub.tick();
  assert.deepEqual(f.requests,[HUB_MANIFEST_URL]);
  const first=f.state.now;
  f.incidents.add("qimao");
  f.state.now+=hour/2-1;
  await f.hub.tick();
  assert.equal(f.requests.length,1);
  f.state.now++;
  f.state.unchanged=true;
  await f.hub.tick();
  assert.equal(f.requests.length,2);
  assert.equal(f.view().lastCheckAt,f.state.now);
  assert.equal(f.view("hongguo").lastCheckAt,first);
  f.open();
  f.incidents.clear();
  f.state.now+=hour;
  await f.hub.tick();
  assert.equal(f.requests.length,2);
  assert.equal(f.view().nextCheckAt,first+24.5*hour);
  f.state.now=first+24*hour;
  await f.hub.tick();
  assert.equal(f.requests.length,3);
  assert.equal(f.view("hongguo").lastCheckAt,f.state.now);
});

test("繁忙期间排队，重启后仅空闲激活更新过的一个来源，真实 worker 加载并可回退",async t=>{
  const f=fixture(t);
  f.state.idle=false;
  f.publish(2,{qimao:{version:"2.0.1",code:'spider.init=function(){}; spider.home=()=>({list:[{vod_id:"55",vod_name:"已更新"}]});'}});
  await f.hub.tick();
  assert.equal(f.view().status,"waiting");
  assert.equal(f.requests.length,1);
  f.open();
  f.state.idle=true;
  await f.hub.tick();
  assert.equal(f.requests.length,2);
  assert.equal(f.probes.length,1);
  assert.equal(f.manager.get("qimao").version,"2.0.1");
  assert.equal(f.view().log[0].version,"2.0.1");
  assert.equal((await f.manager.runtime("qimao").call("home")).list[0].vod_name,"已更新");
  f.open();
  assert.equal(f.view().version,"2.0.1");
  assert.equal(f.view("hema").version,"2.0.0");
  await f.act("rollback","qimao",{version:"2.0.0"});
  assert.equal(f.view().mode,"pinned");
  assert.equal(f.view().version,"2.0.0");
  assert.equal((await f.act("apply")).results[0].status,"skipped");
  assert.deepEqual(f.events.map(e=>e.reason),["updated","rollback"]);
});

test("后台核验期间开始播放，保留待更新；确认的新故障回退且不会循环安装",async t=>{
  const f=fixture(t);
  f.publish(2,{xifan:{version:"2.0.1"}});
  f.state.probe=()=>{f.state.idle=false;return success;};
  await f.hub.tick();
  assert.equal(f.view("xifan").status,"waiting");
  f.state.idle=true;
  f.state.probe=null;
  await f.hub.tick();
  assert.equal(f.view("xifan").version,"2.0.1");
  f.incidents.add("xifan");
  await f.hub.tick();
  assert.equal(f.view("xifan").version,"2.0.0");
  assert.equal(f.view("xifan").mode,"pinned");
  assert.equal(f.events.at(-1).reason,"reverted");
  const count=f.requests.length;
  f.state.now+=2*hour;
  await f.hub.tick();
  assert.equal(f.requests.length,count);
});

test("手动、仅通知和固定版本分离，服务端跳过未显示的分级源",async t=>{
  const f=fixture(t);
  await f.act("mode","qimao",{mode:"notify"});
  await f.act("mode","xifan",{mode:"manual"});
  await f.act("mode","hema",{mode:"pinned"});
  await f.act("mode","huangguo",{mode:"manual"});
  f.publish(2,Object.fromEntries(["qimao","xifan","hema","huangguo"].map(id=>[id,{version:"2.0.1"}])));
  await f.hub.tick();
  assert.equal(f.events.length,1);
  assert.equal(f.events[0].reason,"available");
  assert.equal(f.probes.length,0);
  assert.equal(f.view("hema").lastCheckAt,0);
  await f.hub.execute({action:"apply",adult:false});
  assert.deepEqual(f.probes.map(p=>p.id).sort(),["qimao","xifan"]);
  assert.equal(f.view("huangguo").version,"2.0.0");
  assert.equal(f.view("hema").version,"2.0.0");
});

test("本机受信线路优先，可暂停或清空覆盖；线路撤销时拒绝静默覆盖",async t=>{
  const f=fixture(t), id="huangtao";
  const defaults=f.view(id).defaults;
  const [other,...backups]=defaults.backups;
  await f.act("configure",id,{settings:{primary:other,backups:[defaults.primary,...backups],timeoutMs:5000}});
  f.open();
  assert.equal(f.manager.get(id).rules.primary,other);
  await assert.rejects(f.act("configure",id,{settings:{primary:"http://127.0.0.1"}}),{code:"BAD_INPUT"});
  const rules={...JSON.parse(factory.packages[id]).rules,trusted:[defaults.primary,...backups],backups};
  f.publish(2,{[id]:{version:"2.1.0",rules}});
  await f.hub.tick();
  assert.equal(f.manager.get(id).version,"2.0.0");
  assert.equal(f.manager.get(id).rules.primary,other);
  await f.act("configure",id,{settings:{...f.view(id).settings,localFirst:false}});
  assert.equal(f.manager.get(id).rules.primary,defaults.primary);
  assert.equal(f.view(id).settings.primary,other);
  await f.act("defaults",id);
  await f.act("apply",id);
  assert.equal(f.manager.get(id).version,"2.1.0");
  assert.equal(f.view(id).custom,false);
});

test("拒绝回放清单、损坏内容、不兼容版本和核验失败，更新站故障不会加速轮询",async t=>{
  const f=fixture(t);
  const prior=f.files.get(HUB_MANIFEST_URL);
  f.publish(2,{qimao:{version:"2.0.1"},hongguo:{version:"3.0.0",minAppVersion:"2.7.0"}});
  await f.act("check");
  assert.equal(f.view("hongguo").compatible,false);
  const pkg=hubPackageUrl(f.hub.latest("qimao")),original=f.files.get(pkg);
  f.files.set(pkg,Buffer.alloc(original.length));
  assert.equal((await f.act("apply")).results[0].status,"failed");
  assert.equal(f.probes.length,0);
  f.files.set(pkg,original);
  f.state.probe=()=>({...success,stream:false});
  assert.equal((await f.act("apply")).results[0].status,"failed");
  f.files.set(HUB_MANIFEST_URL,prior);
  assert.equal((await f.act("check")).results[0].status,"failed");
  assert.equal(f.view().version,"2.0.0");
  f.state.offline=true;
  await f.hub.tick();
  const count=f.requests.length;
  f.state.now+=hour;
  await f.hub.tick();
  assert.equal(f.requests.length,count);
  assert.ok(!JSON.stringify(f.hub.view()).includes("credentials"));
});

test("新平台先展示待安装，安装、停用、重新启用独立且保留选择，不能停用默认首页",async t=>{
  const f=fixture(t);
  const code='var spider={meta:{id:"demo",name:"新平台",version:"1.0.0"}, home(){},search(){},category(){},detail(){},play(){}};';
  f.publish(2,{demo:{schema:1,id:"demo",kind:"js",adult:false,name:"新平台",version:"1.0.0",
    minAppVersion:"2.6.0",maxAppVersion:"2.9.0",changelog:"增加测试来源",rules:{},code}});
  await f.hub.tick();
  assert.equal(f.view("demo").installed,false);
  await f.act("install","demo");
  assert.equal(f.manager.get("demo").version,"1.0.0");
  await f.act("disable","demo");
  f.open();
  assert.equal(f.manager.get("demo"),null);
  assert.equal(f.view("demo").disabled,true);
  await f.act("enable","demo");
  assert.equal(f.manager.get("demo").version,"1.0.0");
  await assert.rejects(f.act("disable","hongguo"),{code:"PROTECTED"});
});

test("历史只保留当前和此前两个已验证版本，重启重新核验摘要和签名",async t=>{
  const f=fixture(t);
  for(let n=1;n<=4;n++) {
    f.publish(n+1,{qimao:{version:"2.0."+n}});
    f.state.now+=25*hour;
    await f.hub.tick();
  }
  assert.deepEqual(f.view().versions.map(v=>v.version),["2.0.4","2.0.3","2.0.2","2.0.0"]);
  const file=f.hub.file;
  const stored=JSON.parse(readFileSync(file));
  stored.rows.qimao.versions[0].digest="wrong";
  writeFileSync(file,JSON.stringify(stored));
  f.open();
  assert.equal(f.manager.get("qimao").version,"2.0.0");
  assert.equal(f.view().status,"failed");
});

test("批量应用到达预算后只挂起已核对的版本；关闭自动检查仍能执行待办",async t=>{
  const f=fixture(t);
  f.publish(2,{qimao:{version:"2.0.1"},xifan:{version:"2.0.1"}});
  await f.hub.execute({action:"check"});
  f.state.probe=()=>{f.state.now+=60000;return success;};
  const result=await f.hub.execute({action:"apply"});
  assert.equal(result.results.filter(s=>s.status==="waiting").length,1);
  assert.equal(f.view("xifan").status,"waiting");
  f.open();
  const prior=f.requests.length;
  f.state.now+=48*hour;
  await f.hub.tick(true);
  assert.equal(f.view("xifan").version,"2.0.1");
  assert.equal(f.requests.length,prior+1);
});

test("手动切换授权绑定当时的摘要，等待期间发生变化需要重新选择",async t=>{
  const f=fixture(t);
  await f.act("mode","qimao",{mode:"manual"});
  f.publish(2,{qimao:{version:"2.0.1"}});
  await f.act("check");
  f.state.idle=false;
  await f.act("apply");
  f.publish(3,{qimao:{version:"2.0.2"}});
  await f.act("check");
  f.state.idle=true;
  await f.hub.tick(true);
  assert.equal(f.view().version,"2.0.0");
  assert.equal(f.probes.length,0);
  assert.equal(f.view().status,"available");
});

test("状态损坏停止写入，不覆盖已有文件，不影响出厂来源",async t=>{
  const f=fixture(t);
  writeFileSync(f.hub.file,'{"schema":1,"rows":{"qimao":null}}');
  f.open();
  await assert.rejects(f.act("check"),{code:"PROTECTED"});
  assert.equal(f.view().status,"failed");
  assert.equal(f.manager.get("qimao").version,"2.0.0");
  assert.equal(readFileSync(f.hub.file,"utf8"),'{"schema":1,"rows":{"qimao":null}}');
});

test("首次到期判定跨越毫秒时同批检查所有自动来源，次轮不重复",async t=>{
  const f=fixture(t);
  const ids=f.hub.ids();
  assert.equal(ids.length,9);
  f.hub.now=()=>++f.state.now;
  const before=f.state.now;
  await f.hub.tick();
  assert.deepEqual(f.requests,[HUB_MANIFEST_URL]);
  const started=f.hub.state.lastCheckAt;
  assert.ok(started>before);
  for(const id of ids){
    const row=f.view(id);
    assert.equal(row.lastCheckAt,started);
    assert.equal(row.nextCheckAt,started+24*hour);
  }
  await f.hub.tick();
  assert.equal(f.requests.length,1);
});

test("2.6.1 新图床先验图，故障不切换，更新后独立海报告警触发回退并且不阻断播放",async t=>{
  const f=fixture(t,"2.6.1");
  const id="huangguo";
  const prior=f.manager.get(id).poster;
  assert.equal(prior.mode,"capture");
  const poster={...prior,priority:"original"};
  f.publish(2,{[id]:{version:"2.0.1",minAppVersion:"2.6.1",poster}});
  await f.act("check",id);
  assert.equal((await f.act("apply",id)).results[0].status,"failed");
  assert.match(f.view(id).lastError,/海报/);
  assert.deepEqual(f.manager.get(id).poster,prior);
  f.state.probe=async spec=>({...success,poster:spec.entry.poster.priority==="original"});
  assert.equal((await f.act("apply",id)).results[0].status,"updated");
  f.open();
  assert.deepEqual(f.manager.get(id).poster,poster);
  const health=f.manager.health;
  assert.ok(health.reportPosterProbe(id,{ok:false,at:f.state.now,nextAt:f.state.now+hour,samples:3,error:{code:"TIMEOUT"}}));
  assert.equal(health.incidentOpen(id),false);
  delete f.hub.abnormal;
  assert.equal(f.view(id).nextCheckAt,f.state.now+hour/2);
  f.state.idle=false;
  await f.hub.tick();
  assert.equal(f.view(id).version,"2.0.1");
  f.state.idle=true;
  await f.hub.tick();
  assert.deepEqual(f.manager.get(id).poster,prior);
  assert.equal(f.view(id).mode,"pinned");
  assert.equal(f.view("huangtao").mode,"auto");
});

test("样本不足保留当前版本和健康状态，通知只含原因，重启后可重试并轮换复核",async t=>{
  const f=fixture(t,"2.6.2");
  const id="huolong";
  const rows=[{id:"private-sample-id"},{id:"other-sample-id"}];
  let deny=true;
  f.state.probe=async ({samples})=>{
    await samples.verify(rows,async()=>{
      if(deny) throw Object.assign(new Error("sensitive-media-url"),{code:"RESTRICTED"});
    });
    return {...success,poster:true};
  };
  f.publish(2,{huolong:{version:"2.0.1"}});
  await f.act("check",id);
  for(let i=0;i<2;i++)assert.equal((await f.act("apply",id)).results[0].status,"insufficient");
  const pending=f.view(id);
  assert.equal(pending.status,"insufficient");
  assert.equal(pending.version,"2.0.0");
  assert.equal(pending.abnormal,false);
  assert.equal(pending.probe.skipped,2);
  assert.equal(pending.probe.action,"apply");
  assert.equal(pending.probe.reason,"permission");
  assert.equal(pending.lastError,"");
  assert.equal(f.events.length,1);
  assert.equal(f.events[0].reason,"insufficient");
  assert.equal(f.events[0].probeReason,"permission");
  assert.equal(f.events[0].version,"2.0.1");
  assert.equal(pending.log[0].version,"2.0.1");
  assert.equal(pending.nextCheckAt,f.state.now+24*hour);
  f.open();deny=false;
  assert.equal((await f.act("apply",id)).results[0].status,"updated");
  assert.equal(f.view(id).version,"2.0.1");
  f.open();
  assert.equal(f.view(id).probe.poolSize,1);
  assert.equal((await f.act("test",id,{settings:{}})).results[0].status,"passed");
  assert.equal(f.view(id).probe.reused,1);
  assert.equal(f.view(id).probe.action,"test");
  await f.act("rollback",id,{version:"2.0.0"});
  assert.equal(f.view(id).probe,null);
  assert.doesNotMatch(JSON.stringify([f.view(id),f.events]),/sensitive-media-url|sample-id|samplePool/);
  assert.doesNotMatch(readFileSync(f.hub.file,"utf8"),/sensitive-media-url|sample-id/);
});

test("更换待更新包的摘要后，不把上次样本不足的结论挂在新包上",async t=>{
  const f=fixture(t,"2.6.2");
  f.state.probe=async ({samples})=>{
    await samples.verify([],async()=>{ throw new Error(); });
  };
  f.publish(2,{qimao:{version:"2.0.1"}});
  await f.act("check");
  await f.act("apply");
  assert.equal(f.view().probe.status,"insufficient");
  await f.act("check");
  assert.equal(f.view().status,"insufficient");
  f.publish(3,{qimao:{version:"2.0.2"}});
  await f.act("check");
  assert.equal(f.view().status,"available");
  assert.equal(f.view().probe,null);
});
