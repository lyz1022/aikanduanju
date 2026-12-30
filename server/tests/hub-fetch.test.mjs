import test from "node:test";
import assert from "node:assert/strict";
import https from "node:https";
import {EventEmitter} from "node:events";
import {Readable} from "node:stream";
import {readFileSync} from "node:fs";
import {gzipSync} from "node:zlib";
import {fetchHub} from "../sources/hub-fetch.mjs";
import {HUB_BASE,HUB_MANIFEST_URL as manifest,HUB_MAX_MANIFEST_BYTES as max,hubPackageUrl,verifyHubManifest,verifyHubPackage} from "../sources/hub-package.mjs";
import {HUB_PUBLIC_KEY as publicKey} from "../sources/hub-public-key.mjs";

const api = "api.github.com", raw = "raw.githubusercontent.com", dns = "dns.alidns.com";
const question = {type:1,name:api+"."};
const data = {Status:0,TC:false,Question:[question],Answer:[{...question,data:"1.1.1.1"}]};
const temporary = {code:"EAI_AGAIN"};
const refused = {code:"HUBNETWORK"};
const ok = (body,headers={})=>({body,headers,status:200});
const down = {status:503};

// 只模拟底层请求，经过安全请求、DNS 阶段识别、限长读取和签名校验的真实实现。
function fixture(t) {
  const calls=[], answers=[];
  t.mock.method(https,"request",opts=>{
    calls.push(opts);
    const req=new EventEmitter(), result=answers.shift();
    req.destroy=error=>req.emit("error",error);
    req.end=()=>queueMicrotask(()=>{
      const socket=Object.assign(new EventEmitter(),{connecting:true});
      req.emit("socket",socket);
      if (result?.connected) socket.emit("lookup",null);
      if (result?.tls) socket.emit("connect");
      if (result?.stall) return;
      if (result?.code) return req.destroy(Object.assign(new Error(),{code:result.code}));
      const body=Readable.from([Buffer.from(result?.body || "")],{objectMode:false});
      body.statusCode=result?.status ?? 404;
      body.headers=result?.headers || {};
      req.emit("response",body);
    });
    return req;
  });
  return {calls,answers,plan(...steps){calls.length=0;answers.splice(0,answers.length,...steps);}};
}

test("允许范围只含当前仓库的主分支清单与按摘要命名的包",async t=>{
  const {calls}=fixture(t);
  for (const url of [manifest+"?bad",manifest+"#test",manifest.replace("/main/","/dev/"),manifest.replace("https:", "http:"),
    manifest.replace("/lyz1022/","/other/"),manifest.replace(raw,raw+".example.org"),
    HUB_BASE+"packages/../manifest.json",HUB_BASE+"packages/"+"a".repeat(63)+".json",
    HUB_BASE+"packages/"+"A".repeat(64)+".json",HUB_BASE+"packages/"+"a".repeat(64)+".json?ref=main"])
    await assert.rejects(fetchHub(url,max),refused);
  for (const limit of [0,-1,1.5,max+1,"100"]) await assert.rejects(fetchHub(manifest,limit),refused);
  assert.equal(calls.length,0);
});

test("正常走原站，304 仅认可对应入口的 ETag，API 回原站不混用标记",async t=>{
  const {calls,plan}=fixture(t);
  const body="example";
  plan(ok(body,{etag:'"a"'}));
  const first=await fetchHub(manifest,max);
  assert.deepEqual(first,{raw:Buffer.from(body),etag:'"a"',via:"raw"});
  assert.equal(calls[0].hostname,raw);
  plan({status:304});
  assert.deepEqual(await fetchHub(manifest,max,first.etag),{unchanged:true,via:"raw"});
  assert.equal(calls[0].headers["if-none-match"],first.etag);
  plan(down,ok(body,{etag:'W/"b"'}));
  const fallback=await fetchHub(manifest,max,first.etag);
  assert.equal(fallback.via,"api");
  assert.equal(fallback.etag,'api:W/"b"');
  assert.equal(calls[1].headers["if-none-match"],undefined);
  assert.equal(calls[1].headers.accept,"application/vnd.github.raw+json");
  assert.equal(calls[1].path,"/repos/lyz1022/aikanduanju/contents/source-hub/stable/manifest.json?ref=main");
  plan({code:"ETIMEDOUT"},{status:304});
  assert.deepEqual(await fetchHub(manifest,max,fallback.etag),{unchanged:true,via:"api"});
  assert.equal(calls[0].headers["if-none-match"],undefined);
  assert.equal(calls[1].headers["if-none-match"],'W/"b"');
  plan({status:304});
  await assert.rejects(fetchHub(manifest,max,fallback.etag),refused);
  assert.equal(calls.length,1);
});

test("API 的 DNS 超时或临时错误使用 HTTPS 公网解析，严格固定原主机、SNI 及单次连接",async t=>{
  const {calls,plan}=fixture(t);
  const factory=JSON.parse(readFileSync(new URL("../sources/hub-factory.json",import.meta.url)));
  plan({status:502},temporary,ok(JSON.stringify(data)),ok(factory.manifest));
  const read=await fetchHub(manifest,max);
  assert.equal(read.via,"apiDoH");
  const verified=verifyHubManifest(read.raw,{publicKey});
  assert.deepEqual(calls.map(c=>c.hostname),[raw,api,dns,api]);
  assert.equal(calls[2].path,"/resolve?name=api.github.com&type=A");
  assert.equal(calls[2].headers["if-none-match"],undefined);
  const last=calls[3];
  assert.equal(last.servername,api);
  assert.equal(last.rejectUnauthorized,true);
  assert.equal(last.agent,false);
  assert.equal(last.path,calls[1].path);
  assert.equal(last.headers.accept,"application/vnd.github.raw+json");
  last.lookup(api,{all:true},(err,ips)=>{assert.ifError(err);assert.deepEqual(ips,[{address:"1.1.1.1",family:4}]);});
  last.lookup(api,{},(err,ip,family)=>{assert.ifError(err);assert.equal(ip,"1.1.1.1");assert.equal(family,4);});
  last.lookup(raw,{},err=>assert(err));
  const entry=verified.sources[0];
  plan({code:"TIMEOUT"},{code:"TIMEOUT"},ok(JSON.stringify(data)),ok(factory.packages[entry.id]));
  const pkg=await fetchHub(hubPackageUrl(entry),entry.bytes);
  assert.equal(verifyHubPackage(pkg.raw,entry).id,entry.id);
  assert.equal(calls[3].path,"/repos/lyz1022/aikanduanju/contents/source-hub/stable/packages/"+entry.sha256+".json?ref=main");
});

test("原站和 API 解析都卡住时分别在 4 秒截止，不等待系统 20 秒超时",async t=>{
  const {calls,plan}=fixture(t);
  t.mock.timers.enable({apis:["setTimeout"]});
  plan({stall:true},{stall:true},ok(JSON.stringify(data)),ok("bytes"));
  const task=fetchHub(manifest,max);
  const turn=()=>new Promise(resolve=>setImmediate(resolve));
  await turn();
  t.mock.timers.tick(3999);
  assert.equal(calls.length,1);
  t.mock.timers.tick(1);
  await turn();
  assert.equal(calls.length,2);
  t.mock.timers.tick(4000);
  assert.equal((await task).via,"apiDoH");
  assert.deepEqual(calls.map(c=>c.hostname),[raw,api,dns,api]);
});

test("证书、内网、重定向、限流、超限、不合法签名或摘要绝不通过重试绕开",async t=>{
  const {calls,plan}=fixture(t);
  for(const result of [{code:"BAD_URL"},{code:"CERT_HAS_EXPIRED"},{code:"ERR_TLS_CERT_ALTNAME_INVALID"},
    {status:302,headers:{location:manifest}},{status:403},{status:404},{status:429},
    ok("12345"),ok(gzipSync("12345"),{"content-encoding":"gzip"})]){
    for(const prior of [[],[down]]) {
      plan(...prior,result);
      await assert.rejects(fetchHub(manifest,4),refused);
      assert.equal(calls.length,prior.length+1);
    }
  }
  plan(ok("{}"));
  const bad=await fetchHub(manifest,max);
  assert.throws(()=>verifyHubManifest(bad.raw,{publicKey}));
  assert.equal(calls.length,1);
  const factory=JSON.parse(readFileSync(new URL("../sources/hub-factory.json",import.meta.url)));
  const entry=verifyHubManifest(factory.manifest,{publicKey}).sources[0];
  plan(down,ok("bad"));
  const body=await fetchHub(hubPackageUrl(entry),entry.bytes);
  assert.throws(()=>verifyHubPackage(body.raw,entry));
  assert.equal(calls.length,2);
});

test("备用 API 的连接错误、TLS 和 HTTP 超时均不能触发额外 DNS 查询",async t=>{
  const {calls,plan}=fixture(t);
  for (const response of [{code:"TIMEOUT",connected:true},{code:"TIMEOUT",connected:true,tls:true},
    {code:"ENOTFOUND"},{code:"ECONNRESET"},{status:504},{status:500}]) {
    plan(down,response);
    await assert.rejects(fetchHub(manifest,max),refused);
    assert.equal(calls.length,2);
  }
});

test("公共解析拒绝异名、截断、保留或混入私网的结果，备用数据路径继续拒绝重定向和超限",async t=>{
  const {calls,plan}=fixture(t);
  for(const altered of [
    {Status:2},{TC:true},{Question:[{...question,name:raw}]},{Question:{...question,type:28}},
    {Question:[]},{Question:[question,question]},{Question:null},{Answer:[]},
    {Answer:[{name:raw,type:1,data:"1.1.1.1"}]},
    ...["127.0.0.1","192.168.1.1","198.18.3.5","::1","192.0.2.3"].map(ip=>({Answer:[...data.Answer,{...question,data:ip}]}))
  ]) {
    plan(temporary,temporary,ok(JSON.stringify({...data,...altered})));
    await assert.rejects(fetchHub(manifest,max),refused);
    assert.equal(calls.length,3);
  }
  for(const final of [{status:302},{code:"UNABLE_TO_VERIFY_LEAF_SIGNATURE"},ok("12345")]){
    plan(down,temporary,ok(JSON.stringify(data)),final);
    await assert.rejects(fetchHub(manifest,4),refused);
    assert.equal(calls.length,4);
  }
});

test("阿里实际单对象格式的解析只用于 API 域名，已建立连接后的错误不重做 DNS",async t=>{
  const {calls,plan}=fixture(t);
  plan({code:"ECONNRESET"},temporary,ok(JSON.stringify({...data,Question:question})),ok("bytes"));
  assert.equal((await fetchHub(manifest,max)).via,"apiDoH");
  assert.deepEqual(calls.map(x=>x.hostname),[raw,api,dns,api]);
  for (const result of [{code:"TIMEOUT",connected:true},{code:"ECONNRESET"},{code:"ENOTFOUND"}]){
    plan({code:"ENOTFOUND"},result);
    await assert.rejects(fetchHub(manifest,max),refused);
    assert.deepEqual(calls.map(x=>x.hostname),[raw,api]);
  }
});
