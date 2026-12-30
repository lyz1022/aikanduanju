import test from "node:test";
import assert from "node:assert/strict";
import {createSourceHealth} from "../source-health.mjs";
import {posterDefaults} from "../sources/poster-rules.mjs";
import {createPosterMonitor,samplePosters} from "../poster-probes.mjs";
import {readFileSync} from "node:fs";
import vm from "node:vm";

const entry={id:"hema",builtin:true,poster:posterDefaults("hema")};
const rows=["a","b","c","d"].map(id=>({vod_id:id,vod_name:"剧"+id,vod_pic:"https://seoali.zqkanshu.com/"+id+".png"}));
const reject=async()=>{throw Object.assign(new Error(),{code:"CODEC_UNSUPPORTED"});};

test("正常验证一张，跨剧确认、递增复检、恢复单通知，目录异常不判图床失效",async t=>{
  let now=Date.now(), limit=0, missing=false;
  const health=createSourceHealth();
  const sources={hub:{ids:()=>["hema"]},health,get:()=>entry};
  const tested=[], restored=[];
  const monitor=createPosterMonitor({sources,now:()=>now,read:async()=>({rows:missing?[]:rows}),
    check:async(_,row)=>{tested.push(row.id);if(limit-->0)await reject();},recovered:id=>restored.push(id)});
  t.after(()=>{monitor.stop();health.close();});
  await monitor.tick();
  assert.deepEqual(tested,["a"]);
  assert.equal(health.posterNextAt("hema"),now+3600000);
  now+=3599999;
  await monitor.tick();
  assert.equal(tested.length,1);
  now++;limit=1;
  await monitor.tick();
  assert.deepEqual(tested,["a","b","c"]);
  assert.equal(health.posterIncidentOpen("hema"),false);
  now+=3600000;limit=40;
  for(const wait of [1,5,15,30,60,60]){
    await monitor.tick();
    assert.equal(new Set(tested.slice(-3)).size,3);
    assert.equal(health.posterNextAt("hema"),now+wait*60000);
    assert.equal(health.posterIncidentOpen("hema"),true);
    assert.equal(health.incidentOpen("hema"),false);
    now+=wait*60000;
  }
  missing=true;
  await monitor.tick();
  assert.equal(health.snapshot("hema").posterProbe.status,"insufficient");
  assert.equal(health.posterIncidentOpen("hema"),true);
  missing=false;limit=0;now++;
  monitor.invalidate("hema");
  await monitor.tick();
  assert.deepEqual(restored,["hema"]);
  assert.equal(health.posterIncidentOpen("hema"),false);
  assert.equal(health.posterNextAt("hema"),now+3600000);
  assert.deepEqual(health.events(0).map(x=>x.type),["poster.down","poster.recovered"]);
});

test("重复剧号、拥塞、换版前的过期响应均不能制造海报事件",async()=>{
  const r=await samplePosters(entry,{rows:[rows[0],rows[0],rows[1]]},undefined,reject);
  assert.equal(r.ok,null);
  assert.equal(r.samples,2);
  const busy=await samplePosters(entry,{rows},undefined,async()=>{throw {code:"BUSY"};});
  assert.equal(busy.samples,0);
  const health=createSourceHealth();
  let active=entry;
  const m=createPosterMonitor({sources:{health,get:()=>active,hub:{ids:()=>["hema"]}},
    read:async()=>({rows}),check:async()=>{active={...entry};await reject();}});
  await m.tick();
  assert.equal(health.posterNextAt("hema"),null);
  m.stop();health.close();
});

test("浏览器只重试发生更新来源中的失败卡片，保留已显示和其他平台图片",async()=>{
  const js=readFileSync(new URL("../../web/app.js",import.meta.url),"utf8");
  const calls=[];
  const images=[["hema",false],["hema",false],["qimao",false]].map(([posterPlatform,posterFailed],index)=>
    ({posterPlatform,posterFailed,retryPoster:async revision=>calls.push([index,revision.version,revision.epoch])}));
  const ctx={document:{images}};
  vm.runInNewContext(js.slice(js.indexOf("const posterRevisions="),js.indexOf("let pollingPosters=")),ctx);
  const rows=[{id:"hema",version:"2.0.0"},{id:"qimao",version:"2.0.0"}];
  ctx.retryChangedPosters(rows);
  for (const img of images) img.posterRevision=vm.runInNewContext("posterRevisions",ctx).get(img.posterPlatform);
  images[0].posterFailed=images[2].posterFailed=true;
  rows[0].version="2.0.1";
  ctx.retryChangedPosters(rows);
  ctx.retryChangedPosters(rows);
  assert.deepEqual(calls,[[0,"2.0.1",0]]);
  rows[1].posterEpoch=5;
  ctx.retryChangedPosters(rows);
  assert.deepEqual(calls,[[0,"2.0.1",0],[2,"2.0.0",5]]);
});

test("原始页面字段改名时，河马在隔离脚本里只取签名允许的字段",async()=>{
  const {composeHubScript}=await import("../sources/hub-package.mjs");
  const read=path=>readFileSync(new URL("../../"+path,import.meta.url),"utf8");
  const poster={...posterDefaults("hema"),fields:["newCard.photo"]};
  const code=composeHubScript({...JSON.parse(read("source-hub/hema/source.json")),poster,
    code:read("source-hub/hema/adapter.js")},read("sources/builtin/hema.js"));
  const photo="https://seoali.zqkanshu.com/new.jpg";
  const data={seoColumnVos:[{id:1,name:"短剧推荐",bookInfos:[{bookId:"1",bookName:"样本",newCard:{photo,private:"omit"}}]}],typeThreeList:[]};
  const spider=vm.runInNewContext(code+"\nspider;",{URL,fetch:async()=>({ok:true,
    text:async()=>'<script id="__NEXT_DATA__">'+JSON.stringify({props:{pageProps:data}})+'</script>'})});
  const row=(await spider.home()).list[0];
  assert.deepEqual({...row.posterFields},{"newCard.photo":photo});
  const {posterItem}=await import("../poster-probes.mjs");
  assert.equal(posterItem({...entry,poster},row).cover,photo);
});

test("黄果抽检只使用选定的官方线路，不调用会触发选线的首页",async()=>{
  const item={id:"huangguo",builtin:true,poster:posterDefaults("huangguo")};
  const health=createSourceHealth(), routes=[];
  const runtime={site:"https://0fc7.cauwveawp.cc",rules:{},call:async(...args)=>{routes.push(args);return {list:rows};}};
  const monitor=createPosterMonitor({sources:{health,get:()=>item,hub:{ids:()=>[item.id]},runtime:()=>runtime},check:async()=>{}});
  await monitor.tick();
  assert.deepEqual(routes,[["via",[runtime.site,"home",[{},false],runtime.rules],25000]]);
  monitor.stop();health.close();
});
