import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { OfficialRouteRuntime, officialSites, validRoute, verifyManifest } from "../sources/official-routes.mjs";
import { pageUrl } from "../poster-browser.mjs";

const alt = "https://x123.exampletest.cc";
const other = "https://other.cloudfront.net";
const file = new URL("../../sources/builtin/huangguo.js", import.meta.url);
const code = readFileSync(file, "utf8");
const card = (site, ref = site) => '<article class="route-card" data-url="'+site+'"><span class="route-no">线路 01</span>'+
  '<span class="url-text">'+site.slice(8)+'</span><a class="use-btn" href="'+ref+'">使用</a></article>';
const listing = '<div class="hg-card-grid" data-channel-panel="hot"><div class="hg-drama-card">'+
  '<a class="hg-drama-card__cover-link" href="/video/23/"></a><div class="hg-drama-card__title">测试</div></div></div>';
const book = JSON.stringify({status:1,data:{id:23,title:"测试",episode_count:1,episodes:[{ep_num:1,status:1}]}});
const playlist = "https://cdn.bustvg.cn/public.m3u8";
const playback = JSON.stringify({status:1,data:{id:23,ep:1,manifest_method:"GET",streams:{main:playlist}}});
function fixture(t, fail) {
  const rt = new OfficialRouteRuntime({code, meta:{id:"huangguo"},file:file.pathname});
  t.after(()=>rt.dispose());
  const requests = [];
  rt.handleFetch = ({ id, payload }) => {
    const {origin, pathname} = new URL(payload.url);
    requests.push({origin,pathname,method:payload.method});
    assert.equal(payload.redirect,"manual");
    let text = origin==="https://hgai60.com" ? card(alt,other)+card("https://127.0.0.1")+card(alt)+card(other) :
      pathname==="/ai-duanju/" ? listing : pathname.endsWith("/playback") ? playback : book;
    const result={url:payload.url, ok:true, status:200, text, ...fail?.(origin,pathname,payload.method)};
    rt.worker.send({type:"fetch-result",id,ok:true,result});
  };
  return {rt,requests};
}

test("只提取真实公告卡片，拒绝不一致的链接、私网和无关域名", async t=>{
  const {rt}=fixture(t);
  assert.deepEqual((await rt.call("officialRoutes")).filter(s=>validRoute("huangguo",s)),[alt,other]);
  for (const s of ["http://x123.exampletest.cc","https://user@abc.example.cc","https://abc.example.cc:443",
      alt+"/x",alt+"?q=x",alt+".example.org","https://127.0.0.1","https://localhost","https://example.org"]) {
    assert.equal(validRoute("huangguo",s),false);
  }
  assert.equal(pageUrl("huangguo","/ai-duanju/",alt),alt+"/ai-duanju/");
  assert.equal(pageUrl("huangtao","/",other),"https://aihuangdou.com/");
});

test("并发故障只读一次公告，验证后在新线路重试原 GET，原有线路可用时不切换",async t=>{
  const {rt,requests}=fixture(t,site=>site===officialSites.huangguo?{ok:false,status:502}:null);
  rt.probe=async site=>site===other;
  const jobs=await Promise.all([rt.call("detail",["23"]),rt.call("detail",["23"])]);
  assert.ok(jobs.every(d=>d.list[0].vod_id==="23"));
  assert.equal(rt.site,other);
  assert.equal(requests.filter(r=>r.origin==="https://hgai60.com").length,1);
  assert.equal(requests.filter(r=>r.origin===other).length,2);
  rt.nextCheck=0;
  assert.equal(await rt.checkRoutes(),true);
  assert.equal(requests.filter(r=>r.origin==="https://hgai60.com").length,1);
});

test("候选全失败保留原地址且冷却期不反复探测，允许恢复后再选",async t=>{
  const {rt,requests}=fixture(t);
  rt.probe=async()=>false;
  assert.equal(await rt.checkRoutes(),false);
  assert.equal(await rt.checkRoutes(),false);
  assert.equal(rt.site,officialSites.huangguo);
  assert.equal(requests.length,1);
  rt.nextCheck=0;
  rt.probe=async site=>site===alt;
  assert.equal(await rt.checkRoutes(),true);
  assert.equal(rt.site,alt);
});

test("剧目下架不探测，实际已提交的播放请求不自动重发",async t=>{
  const {rt,requests}=fixture(t,(site,path,method)=>method==="POST"?{ok:false,status:502}:null);
  rt.probe=async site=>site===alt;
  await assert.rejects(rt.call("play",["","23:2"]),/未公开/);
  assert.equal(requests.length,1);
  await assert.rejects(rt.call("play",["","23:1"]),/502/);
  await rt.checking;
  assert.equal(rt.site,alt);
  assert.equal(requests.filter(r=>r.method==="POST").length,1);
});

test("审查目录、剧名、公开集号以及正片地址，拒绝答非所问的详情",async t=>{
  const {rt}=fixture(t,(site,path)=>site===alt&&path==="/ai-duanju/"?{text:listing.replace("测试","不符")}:null);
  assert.equal((await rt.call("via",[other,"probe",[]])).url,playlist);
  await assert.rejects(rt.call("via",[alt,"probe",[]]),/不符/);
});

test("清单与首片均通过才可用，禁止重定向、内网或异常分片",async()=>{
  async function verify(text,status=206,manifest=playlist) {
    return verifyManifest(manifest,alt,undefined,async (url,options)=>{
      assert.equal(options.allowPrivate,false);
      assert.equal(options.redirect,"manual");
      const first=url===manifest;
      const res=new Response(first?text:Buffer.alloc(1024,71),{status:first?200:status,
        headers:first?{}:{"content-range":"bytes 0-1023/3000"}});
      return {url,status:res.status,headers:res.headers,body:res.body,discard(){res.body.cancel();}};
    });
  }
  const ok="#EXTM3U\n#EXTINF:4,\nhttps://tp1.hfdqcn.cn/video.ts";
  assert.equal(await verify(ok),true);
  const tao="https://yd-ymwq-hls.bustvg.cn/playlist.m3u8";
  for (const host of ["tp1.xafakw.cn","tp2.xafakw.cn"]) {
    const line=ok.replace("tp1.hfdqcn.cn",host);
    assert.equal(await verify(line,206,tao),true);
    assert.equal(await verify(line,206),false);
    assert.equal(await verify(line,200,tao),false);
    for(const other of [host+".example.org","tp3.xafakw.cn","user@"+host,host+":444"])
      assert.equal(await verify(line.replace(host,other),206,tao),false);
  }
  assert.equal(await verify(ok,302),false);
  assert.equal(await verify(ok.replace("tp1.hfdqcn.cn","127.0.0.1")),false);
  assert.equal(await verify("<html>denied</html>"),false);
});

test("新分片主机仅接受已确认的黄果与黄桃清单，仍须通过 HTTPS 和首片范围验证",async()=>{
  for (const name of ["yd-ymwq-hls","yd-lphu-hls","unrelated"]) {
    const manifest="https://"+name+".bustvg.cn/play.m3u8";
    for (const host of ["tp2.bnghgs.cn","tp5.bnghgs.cn","tp8.bnghgs.cn","tp0.bnghgs.cn","tp20.bnghgs.cn",
      "tp2.bnghgs.cn.invalid","user@tp2.bnghgs.cn","tp2.bnghgs.cn:8080","127.0.0.1"]) {
      const valid=name!=="unrelated" && /^tp[258]\.bnghgs\.cn$/.test(host);
      for (const status of [206,200,302]) {
        let reads=0;
        const good=await verifyManifest(manifest,alt,undefined,async (url,options)=>{
          reads++;
          assert.equal(options.allowPrivate,false);
          assert.equal(options.redirect,"manual");
          const first=url===manifest;
          const res=new Response(first?"#EXTM3U\n#EXTINF:4,\nhttps://"+host+"/test.ts":Buffer.alloc(1024,71),
            {status:first?200:status,headers:first?{}:{"content-range":"bytes 0-1023/4096"}});
          return {url,status:res.status,headers:res.headers,body:res.body,discard(){res.body.cancel();}};
        });
        assert.equal(good,valid && status===206);
        assert.equal(reads,valid?2:1);
      }
    }
  }
});

test("黄果公告只在网络中断时使用已验证候选，候选仍必须实测",async t=>{
  for(const failure of ["TIMEOUT","HTTP_0","HTTP_403","INVALID_RESPONSE","BAD_URL","RATE_LIMITED"]) {
    const {rt}=fixture(t,()=>failure==="HTTP_403" ? {ok:false,status:403} : {text:"<html>invalid</html>"});
    if (!["HTTP_403","INVALID_RESPONSE"].includes(failure)) {
      rt.handleFetch=({id})=>rt.worker.send({type:"fetch-result",id,ok:false,error:{code:failure,message:"unavailable"}});
    }
    const calls=[];
    rt.probe=async site=>{calls.push(site);return site==="https://6fca.urmzmurai.cc";};
    const expected=["TIMEOUT","HTTP_0"].includes(failure);
    assert.equal(await rt.checkRoutes(),expected);
    assert.equal(rt.site,expected?"https://6fca.urmzmurai.cc":officialSites.huangguo);
    assert.equal(calls.length,expected?3:1);
  }
});
