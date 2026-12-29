import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

import {OfficialRouteRuntime, officialSites, verifyManifest} from "../sources/official-routes.mjs";
import {createSourceHealth} from "../source-health.mjs";

const alt="https://w123.exampletest.cc";
const hosts={huangtao:"yd-ymwq-hls.bustvg.cn",huangguo:"yd-lphu-hls.bustvg.cn"};
const media=(host,i)=>"https://"+host+"/path/"+i+".ts?auth_key=private";
const playlist=(...urls)=>"#EXTM3U\n#EXT-X-TARGETDURATION:5\n"+urls.map(u=>"#EXTINF:4,\n"+u+"\n").join("")+"#EXT-X-ENDLIST";
function fakeNetwork(list, status=206, range="bytes 0-1023/4000") {
  const calls=[];
  const request=async(url,opts)=>{
    calls.push({url,opts});
    const first=!opts.headers?.range;
    const r=first?new Response(list):new Response(Buffer.alloc(1024,71),{status,headers:{"content-range":range}});
    return {url,status:r.status,headers:r.headers,body:r.body,discard(){r.body.cancel();}};
  };
  return {calls,request};
}
for(const [id,host] of Object.entries(hosts)) {
  test(id+" 已核实节点和未来域名轮换仅限受信清单，保留公网上的首片核验",async()=>{
    const url="https://"+host+"/index.m3u8";
    for(const h of ["tp3.efzstic.cn","tp2.futurecdn.cn","tp4.nextnode.cn"]) {
      const list=h.includes("efzstic")?playlist(media(h,1)):playlist(media(h,1),media(h,2));
      const {request,calls}=fakeNetwork(list);
      assert.equal(await verifyManifest(url,alt,null,request,{source:id}),true);
      assert.equal(calls.length,2);
      assert.equal(calls[1].url,media(h,1));
      for(const c of calls) {
        assert.equal(c.opts.allowPrivate,false);
        assert.equal(c.opts.redirect,"manual");
        assert.equal(c.opts.strictGlobal,true);
      }
      assert.equal(calls[1].opts.headers.range,"bytes=0-1023");
    }
  });
}
test("新 CDN 不接受单条、重复路径、混入异站、不可信主机和不匹配来源",async()=>{
  const first=media("tp1.futurecdn.cn",1), second=media("tp1.futurecdn.cn",2);
  for(const [list,master=hosts.huangguo] of [
    [playlist(first)],[playlist(first,first.replace("private","another"))],
    [playlist(first,second,media("tp1.anothercdn.cn",3))],[playlist(first,second)+"\nhttps://bad.example/index.ts"],
    [playlist(first,second),"foo.bustvg.cn"],[playlist(first,second),hosts.huangtao],
    ...["127.0.0.1","tp1.futurecdn.cn.evil","tp0.futurecdn.cn","bad@tp2.futurecdn.cn","tp1.example.cn:123",
      "tp2.example.com","tp2.test.local","tp2.foo.cn","tp10.futurecdn.cn"].map(h=>[playlist(media(h,1),media(h,2))]),
    [playlist(first.replace("https:","http:"),second)],[playlist(first,second.replace(".ts",".mp4"))]
  ]){
    const {calls,request}=fakeNetwork(list);
    assert.equal(await verifyManifest("https://"+master+"/index.m3u8",alt,null,request,{source:"huangguo"}),false);
    assert.equal(calls.length,1);
  }
});
test("未来 CDN 不接受改向、200 或错误范围，一份清单成功不会信任下次单个陌生地址",async()=>{
  const verify=async(network)=>verifyManifest("https://"+hosts.huangtao+"/x.m3u8",alt,null,network.request,{source:"huangtao"});
  const h="tp1.examplecdn.cn", list=playlist(media(h,1),media(h,2));
  for(const network of [fakeNetwork(list,302),fakeNetwork(list,200),fakeNetwork(list,206,"bytes 0-1023/1")])
    assert.equal(await verify(network),false);
  assert(await verify(fakeNetwork(list)));
  assert.equal(await verify(fakeNetwork(playlist(media(h,3)))),false);
});

function fixture(t,id,dir) {
  const file=new URL("../../sources/builtin/"+id+".js",import.meta.url);
  const health=createSourceHealth();
  const rt=new OfficialRouteRuntime({code:fs.readFileSync(file,"utf8"),meta:{id},file:file.pathname,sourceHealth:health,dataDir:dir});
  t.after(()=>{rt.dispose();health.close();});
  return {rt,health};
}
test("最近验证成功的站点跨实例优先复检，失效时重新验主站，不将待检站点直接用于前台",async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"cdn-test-"));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const id="huangguo",main=officialSites[id];
  const first=fixture(t,id,dir);
  first.rt.site=alt;
  first.rt.probe=async()=>true;
  assert(await first.rt.checkRoutes());
  const second=fixture(t,id,dir),seen=[];
  assert.equal(second.rt.site,main);
  second.rt.probe=async site=>{seen.push(site);return site===alt;};
  assert(await second.rt.checkRoutes());
  assert.deepEqual(seen,[alt]);
  assert.equal(second.rt.site,alt);
  const third=fixture(t,id,dir);
  third.rt.probe=async site=>{seen.push(site);return site===main;};
  assert(await third.rt.checkRoutes());
  assert.deepEqual(seen,[alt,alt,main]);
  const fourth=fixture(t,id,dir);
  fourth.rt.probe=async site=>{seen.push(site);return true;};
  assert(await fourth.rt.checkRoutes());
  assert.equal(seen.at(-1),main);
});

test("缓存不是告警证据，黄桃优先站解析超时在主备均失败后仍延后复查",async t=>{
  const {rt,health}=fixture(t,"huangtao");
  rt.preferred=alt;
  let repeat=0;
  rt.waitForLookups=async()=>{repeat++;};
  rt.handleFetch=({id})=>rt.worker.send({type:"fetch-result",id,ok:false,error:{code:"TIMEOUT",message:"timeout"}});
  rt.probe=async (site,retry,round)=>{
    if(site===alt){
      if(repeat)return true;
      retry.add(site);
      round.failures.add("1");
      return false;
    }
    assert.equal(round.failures?.size,0);
    return false;
  };
  assert(await rt.checkRoutes());
  assert.equal(rt.site,alt);
  assert.equal(repeat,1);
  assert.equal(health.snapshot("huangtao").routeCheck.candidate,"ok");
  assert.deepEqual(health.events(),[]);
});

test("候选站只有目录成功不能解除当前站的目录告警",async t=>{
  const id="huangguo",{rt,health}=fixture(t,id);
  for(let i=0;i<3;i++)health.sample(id,"catalog").failure({code:"ROUTE_DNS"});
  rt.inspect=async round=>{
    round.sites.set(rt.site,{catalog:"failed",cause:"ROUTE_DNS"});
    round.sites.set(alt,{catalog:"ok",cause:"ROUTE_CDN"});
    return false;
  };
  assert.equal(await rt.checkRoutes(),false);
  const h=health.snapshot(id);
  assert.equal(h.routeCheck.current,"failed");
  assert.equal(h.routeCheck.candidate,"failed");
  assert.match(h.routeCheck.candidateCause,/域名/);
  assert.equal(h.stages.catalog.status,"failed");
  assert.deepEqual(health.events().map(e=>e.type),["source.down"]);
});
test("并发告警不被旧复检清除，下一轮在一分钟后独立重新核实",async t=>{
  const id="huangtao",{rt,health}=fixture(t,id);
  rt.inspect=async()=>{
    for(let i=0;i<3;i++)health.sample(id,"catalog").failure({code:"ROUTE_CONNECT"});
    return true;
  };
  rt.startChecks();
  rt.nextCheck=0;
  assert(await rt.checkRoutes());
  assert(health.incidentOpen(id));
  assert(Math.abs(health.snapshot(id).nextCheckAt-Date.now()-60000)<1000);
  rt.nextCheck=0;
  rt.inspect=async()=>true;
  assert(await rt.checkRoutes());
  assert(!health.incidentOpen(id));
  assert.deepEqual(health.events().map(e=>e.type),["source.down","source.recovered"]);
});
test("首片长度和范围正确也不得误接收 JSON 错误响应",async()=>{
  const m="https://yd-lphu-hls.bustvg.cn/test.m3u8";
  const {request}=fakeNetwork(playlist(media("tp2.efzstic.cn",1)));
  let cause;
  assert.equal(await verifyManifest(m,alt,null,async(u,o)=>{
    const r=await request(u,o);
    if(o.headers)r.body=new Response(Buffer.from('{"error":true}'.padEnd(1024))).body;
    return r;
  },{failed:c=>{cause=c;}}),false);
  assert.equal(cause,"ROUTE_SEGMENT");
});
