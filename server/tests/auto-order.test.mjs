import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import {execFileSync} from "node:child_process";
import {setTimeout as wait} from "node:timers/promises";
import {once} from "node:events";
import {fileURLToPath} from "node:url";
import {createServer} from "../http.mjs";
import {createSiteAccess} from "../site-access.mjs";
import {openDb} from "../db.mjs";
import {createDownloads} from "../downloads.mjs";
import {createOffline} from "../offline.mjs";
import {createSubscriptions} from "../subscriptions.mjs";

async function fixture(t) {
  const dataDir=await fs.mkdtemp(path.join(os.tmpdir(),"aikan-auto-order-"));
  const db=openDb(dataDir), source="hongguo", id="1234567890123456789";
  const keys=["1000000000000000001","1000000000000000002","1000000000000000003"];
  const good=keys.map((id,i)=>({id,name:"第 "+(i+1)+" 集"}));
  const make=(episodes)=>({source,id,title:"顺序演练",builtin:true,episodes,
    seasons:[{id,season:1,episodes:3,playable:true,current:true}],seasonLookupOk:true,
    lines:[{flag:"hg",name:"红果",episodes}],finished:true,totalEpisodes:3,subscriptionComplete:true});
  let detail=make([keys[1],keys[0],keys[2]].map((id,i)=>({id,name:"第 "+(i+1)+" 集"})));
  const catalog={detail:async()=>structuredClone(detail)};
  const clips=new Map();
  for(const [i,key] of keys.entries()) {
    const file=path.join(dataDir,key+".mp4");
    execFileSync("ffmpeg",["-v","error","-f","lavfi","-i","color=s=64x96:r=12:d=1:c="+["red","green","blue"][i],"-c:v","libx264","-movflags","+faststart",file]);
    clips.set(key,await fs.readFile(file));
  }
  let streams=0;
  const provider={async stream(key){streams++;const bytes=clips.get(key);return {codec:"h264",total:bytes.length,async chunk(){return bytes;}};}};
  const downloads=createDownloads({dataDir,catalog,provider,log(){}});
  await downloads.ready;
  const options={db,dataDir,downloads,canManage:true,canDownload:true,catalog,provider};
  const offline=createOffline(options);
  let time=100000, sub=createSubscriptions({...options,now:()=>time});
  t.after(async()=>{sub.stop();offline.stop();db.close();await fs.rm(dataDir,{recursive:true,force:true,maxRetries:4});});
  const job=await downloads.create({source,id,mode:"all",merge:false});
  for(let n=0;n<300&&["queued","running","merging"].includes(downloads.get(job.id).status);n++)await wait(20);
  const task=downloads.get(job.id);
  assert.equal(task.status,"done");
  const filename=n=>path.join(task.dir,"顺序演练 - S01E0"+n+".mp4");
  await sub.save(0,{source,id,enabled:true,autoUpdate:true,fillMissing:true,intervalHours:1,mergeOnFinish:false});
  detail={...make(good),numberRepaired:true};
  const count=streams;
  return {downloads,db,keys,clips,filename,source,id,detail:()=>structuredClone(detail),sub:()=>sub,
    correct:()=>detail={...make(good),numberRepaired:true},dispute:()=>{detail.countDisputed=true;detail.totalEpisodes=4;detail.subscriptionComplete=false;},
    missing:()=>{detail.episodes=[...detail.episodes,{id:"1000000000000000004",name:"第 4 集"}];detail.totalEpisodes=4;detail.seasons[0].episodes=4;},
    tick:async()=>{time+=3600000;await sub.scan();},
    restart:()=>{sub.stop();sub=createSubscriptions({...options,now:()=>time});},
    assertNoMedia:()=>{assert.equal(streams,count);assert.equal(downloads.list().tasks.length,1);},
    async assertOriginal(){assert.deepEqual(await fs.readFile(filename(1)),clips.get(keys[1]));assert.deepEqual(await fs.readFile(filename(2)),clips.get(keys[0]));},
    async assertFixed(){assert.deepEqual(await fs.readFile(filename(1)),clips.get(keys[0]));assert.deepEqual(await fs.readFile(filename(2)),clips.get(keys[1]));}
  };
}

test("默认关闭；开启后仅定时检查执行，保留真实文件内容与稳定 ID，不触发补集合并，重启不重做",async t=>{
  const f=await fixture(t);
  assert.equal(f.downloads.getSettings().library.autoRepairOrder,false);
  await f.tick(); await f.assertOriginal();
  await f.downloads.setSettings({library:{autoRepairOrder:true}},{autoOrderAuthorized:true});
  await f.sub().check(0,f.source,f.id); await f.assertOriginal();
  await f.downloads.setSettings({library:{autoRepairOrder:false}});
  await f.tick();await f.assertOriginal();
  await f.downloads.setSettings({library:{autoRepairOrder:true}},{autoOrderAuthorized:true});
  await f.tick(); await f.assertFixed();
  const row=f.sub().list(0)[0]; assert.equal(row.autoOrderResult,"complete"); assert.equal(row.autoOrderChanged,2);
  assert.match(row.message,/已自动校正/); f.assertNoMedia();
  f.restart(); await f.tick(); await f.assertFixed(); f.assertNoMedia();
});

test("真实缺集、计数争议、用户近期播放都必须保留人工核对",async t=>{
  const f=await fixture(t);
  await f.downloads.setSettings({library:{autoRepairOrder:true}},{autoOrderAuthorized:true});
  f.dispute(); await f.tick(); await f.assertOriginal();
  f.correct(); f.missing();await f.tick();await f.assertOriginal();
  f.correct();
  f.db.prepare("INSERT INTO offline_seen(user_id,k,seen,at,pos,dur) VALUES(?,?,?,?,?,?)").run(0,JSON.stringify([f.source,f.id,f.keys[0]]),0,Date.now(),1,3);
  await f.tick(); await f.assertOriginal();f.assertNoMedia();
});

test("自动改号失败后保留原名，审核记录跨重启阻止重复写及追更",async t=>{
  const f=await fixture(t);
  await f.downloads.setSettings({library:{autoRepairOrder:true}},{autoOrderAuthorized:true});
  const real=fs.open;let injected=0;
  try {
    fs.open=async(file,flags,...args)=>{
      if(file===f.filename(1)&&typeof flags==="number"&&injected===0) {
        injected++;throw new Error("synthetic failure");
      }
      return real(file,flags,...args);
    };
    await f.tick();
  } finally { fs.open=real; }
  assert.equal(injected,1);
  const row=f.sub().list(0)[0];
  assert.equal(row.autoOrderResult,"stopped");assert.equal(row.orderPending,true);
  await f.assertOriginal(); f.restart(); await f.tick(); await f.assertOriginal();
  assert.equal(f.sub().list(0)[0].autoOrderResult,"stopped");f.assertNoMedia();
  const plan=await f.downloads.reviewOrder(f.source,f.id);
  assert(plan.pending && plan.revision);
  const confirmed=await f.downloads.reviewOrder(f.source,f.id,plan.revision);
  assert(confirmed.ok && !confirmed.recoveryPending);
  assert.equal(f.sub().list(0)[0].autoOrderResult,"manual");
  await f.tick();await f.assertFixed();f.assertNoMedia();
  assert.equal(f.sub().list(0)[0].status,"complete");
});

test("已暂停订阅不触发自动校正；恢复清单存在时不重复触碰文件",async t=>{
  const f=await fixture(t);
  await f.downloads.setSettings({library:{autoRepairOrder:true}},{autoOrderAuthorized:true});
  await f.sub().save(0,{source:f.source,id:f.id,enabled:false});
  await f.tick();await f.assertOriginal();
  await f.sub().save(0,{source:f.source,id:f.id,enabled:true});
  const journal=path.join(path.dirname(f.filename(1)),".aikan-reorder-S01.json");
  await fs.writeFile(journal,"synthetic recovery", {flag:"wx"});
  await f.tick();await f.assertOriginal();
  assert.equal(await fs.readFile(journal,"utf8"),"synthetic recovery");
  f.assertNoMedia();
});

test("免站点验证时访客、个人Token和URL参数不能开启后台校正，仅正确管理请求头可开启，关闭保持现有权限",async t=>{
  const f=await fixture(t), siteAccess=createSiteAccess(f.db), token="synthetic-admin-only";
  siteAccess.setEnabled(false);
  const server=createServer({token,siteAccess,downloads:f.downloads,provider:{},catalog:{},sources:{list:()=>({sources:[]})},
    webDir:fileURLToPath(new URL("../../web/",import.meta.url))});
  server.listen(0,"127.0.0.1");await once(server,"listening");
  t.after(()=>{server.closeAllConnections();server.close();});
  const base="http://127.0.0.1:"+server.address().port;
  const write=(value,header={},query="")=>fetch(base+"/api/downloads/settings"+query,{method:"POST",
    headers:{"content-type":"application/json",origin:base,...header},
    body:JSON.stringify({library:{autoRepairOrder:value}})});
  for(const [header,q] of [[{},""],[{"X-Auth-Token":"personal-test"},""],
    [{authorization:"Bearer wrong"},""],[{},"?token="+token],[{cookie:"hg_access="+token},""]]) {
    assert.equal((await write(true,header,q)).status,403);
    assert.equal(f.downloads.getSettings().library.autoRepairOrder,false);
  }
  assert.equal((await write(true,{authorization:"Bearer "+token})).status,200);
  assert.equal(f.downloads.getSettings().library.autoRepairOrder,true);
  assert.equal((await write(false)).status,200);
  assert.equal(f.downloads.getSettings().library.autoRepairOrder,false);
});

test("完成改号后即使其他owner或删除重建订阅也无法绕过目录恢复清单；手动下载/合并拒绝且只读预览说明",async t=>{
  const f=await fixture(t);
  await f.downloads.setSettings({library:{autoRepairOrder:true}},{autoOrderAuthorized:true});
  await f.tick();await f.assertFixed();
  const file=path.join(path.dirname(f.filename(1)),".aikan-reorder-S01.json");
  await fs.writeFile(file,"synthetic recovery",{flag:"wx"});
  f.sub().remove(0,f.source,f.id);
  const uid=Number(f.db.prepare("INSERT INTO users(username,phash,salt,created_at) VALUES(?,?,?,?)").run("synthetic-viewer","test","test",1).lastInsertRowid);
  for(const owner of [uid,0]) {
    const row=await f.sub().save(owner,{source:f.source,id:f.id,mergeOnFinish:true});
    assert.match(row.message,/恢复清单/);assert.equal(row.orderPending,true);
  }
  await f.tick();
  const preview=await f.downloads.reviewOrder(f.source,f.id);
  assert.equal(preview.recoveryPending,true);assert.equal(preview.changes.length,0);
  await assert.rejects(f.downloads.create({source:f.source,id:f.id,mode:"all"}),/恢复清单/);
  await assert.rejects(f.downloads.mergeSeries(f.source,f.id,f.detail()),/恢复清单/);
  assert.equal(await fs.readFile(file,"utf8"),"synthetic recovery");
  await f.assertFixed();f.assertNoMedia();
});

test("共享订阅允许合并或追季时不自动校正，保留订阅偏好",async t=>{
  const f=await fixture(t), uid=Number(f.db.prepare("INSERT INTO users(username,phash,salt,created_at) VALUES(?,?,?,?)").run("synthetic-viewer","test","test",1).lastInsertRowid);
  await f.downloads.setSettings({library:{autoRepairOrder:true}},{autoOrderAuthorized:true});
  await f.sub().save(uid,{source:f.source,id:f.id,mergeOnFinish:true,autoSeasons:true});
  await f.tick();await f.assertOriginal();f.assertNoMedia();
  assert.equal(f.sub().list(uid)[0].mergeOnFinish,true);
  assert.equal(f.sub().list(uid)[0].autoSeasons,true);
});

test("原生提交后清理失败真实返回 recoveryPending，自动与手工写入口拦截且保留已提交的新标签",async t=>{
  const f=await fixture(t);
  await f.downloads.setSettings({library:{autoRepairOrder:true}},{autoOrderAuthorized:true});
  const real=fs.unlink;let injected=0;
  const journal=path.join(path.dirname(f.filename(1)),".aikan-reorder-S01.json");
  try {
    fs.unlink=async(file,...args)=>{
      if(file===journal&&injected===0){injected++;throw new Error("synthetic journal cleanup failure");}
      return real(file,...args);
    };
    await f.tick();
  } finally {fs.unlink=real;}
  assert.equal(injected,1);
  assert.equal(f.sub().list(0)[0].autoOrderResult,"recoveryPending");
  assert.equal(f.sub().list(0)[0].orderPending,true);
  await f.assertFixed();
  const prior=await fs.readFile(journal,"utf8");
  f.restart();await f.tick();
  await assert.rejects(f.downloads.create({source:f.source,id:f.id,mode:"all"}),/恢复清单/);
  await assert.rejects(f.downloads.mergeSeries(f.source,f.id,f.detail()),/恢复清单/);
  assert.equal(await fs.readFile(journal,"utf8"),prior);
  await f.assertFixed();f.assertNoMedia();
});

test("真实本地读取锁阻止自动改号；释放后下一周期校正，整理期间新读取拒绝",async t=>{
  const f=await fixture(t);
  await f.downloads.setSettings({library:{autoRepairOrder:true}},{autoOrderAuthorized:true});
  const job=f.downloads.list().tasks[0];
  const req={method:"GET",headers:{}};
  const {PassThrough}=await import("node:stream");
  const response=new PassThrough({highWaterMark:1});response.writeHead=()=>{};
  await f.downloads.serveFile(req,response,job.id,0);
  await f.tick();await f.assertOriginal();f.assertNoMedia();
  await new Promise(resolve=>{response.once("end",resolve);response.resume();});await wait(25);
  await f.downloads.withOfflineLock(f.source,f.id,async()=>{
    await assert.rejects(f.downloads.serveFile(req,response,job.id,0),{code:"BUSY"});
  });
  await f.tick();await f.assertFixed();f.assertNoMedia();
});
