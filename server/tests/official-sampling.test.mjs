// 内置适配器走真实的目录、详情、正片及清单解析。上游和时钟均由测试提供。
import assert from "node:assert/strict";
import test from "node:test";
import {readFileSync} from "node:fs";
import {clearTimeout as clearGuard} from "node:timers";
import {createSourceHealth} from "../source-health.mjs";
import {OfficialRouteRuntime, officialSites} from "../sources/official-routes.mjs";

const minute = 60_000;
const alternate = "https://x123.exampletest.cc";
function fixture(t, id, ids=[1,2,3,4,5]) {
  const tao = id==="huangtao";
  const file = new URL("../../sources/builtin/"+id+".js",import.meta.url);
  const health=createSourceHealth();
  const rt=new OfficialRouteRuntime({code:readFileSync(file,"utf8"),meta:{id},file:file.pathname,sourceHealth:health});
  t.after(()=>{rt.dispose();health.close();});
  const calls={list:0,details:[],posts:[],segments:[],announcements:0};
  const state={outcome:()=>"ok"};
  const listing=()=>tao ?
    '<div class="drama-grid">'+ids.map(n=>'<article class="drama-card"><a class="poster-link" href="/drama/'+n+'/"></a>'+
      '<h3>样本'+n+'</h3><span class="eps-flag">更新中 · 2集</span></article>').join("")+'</div>':
    '<div class="hg-card-grid" data-channel-panel="hot">'+ids.map(n=>'<div class="hg-drama-card">'+
      '<a class="hg-drama-card__cover-link" href="/video/'+n+'/"></a><div class="hg-drama-card__title">样本'+n+'</div></div>').join("")+'</div>';
  rt.handleFetch=({id:seq,payload})=>{
    const url=new URL(payload.url),path=url.pathname;
    const send=(text,status=200)=>rt.worker.send({type:"fetch-result",id:seq,ok:true,
      result:{ok:status===200,status,url:payload.url,text}});
    if(path==="/go-home/" || (url.origin!==officialSites[id]&&url.origin!==alternate)){
      calls.announcements++;
      if(state.alternate && !tao)return send('<article class="route-card" data-url="'+alternate+'"><span class="route-no">线路 01</span>'+
        '<span class="url-text">x123.exampletest.cc</span><a class="use-btn" href="'+alternate+'">访问</a></article>');
      if(state.alternate && path==="/go-home/")return send('<link rel="canonical" href="'+url.href+'">'+
        '<div class="homeway-lines"><div class="homeway-line" data-direct-prefix-host="x123.exampletest.cc" data-direct-prefix-card="exampletest.cc">'+
        '<div class="homeway-line-head"><b>最新地址01</b></div><a class="homeway-addr-link" href="'+alternate+'"><code>x123.exampletest.cc</code></a>'+
        '<div class="homeway-line-actions"><a href="'+alternate+'">进入</a></div></div></div>');
      return send("",403);
    }
    const canonical='<link rel="canonical" href="'+url.href+'">';
    if(path==="/ai-duanju/"){
      calls.list++;
      return state.catalogError ? send("",503) : send(canonical+listing());
    }
    const n=Number(path.match(/\d+/)?.[0]);
    const outcome=state.outcome(n,url.origin);
    if(path.endsWith("/playback")){
      calls.posts.push(n);
      if(outcome==="post")return send("",503);
      const src="https://cdn.bustvg.cn/"+n+".m3u8";
      return send(JSON.stringify({status:1,data:{id:n,n:1,ep:1,mode:1,manifest_method:"GET",
        vip:outcome==="restricted",src,cdn:{m3u8Enabled:true},streams:{main:src}}}));
    }
    calls.details.push(n);
    const title=outcome==="wrong"?"另一部":"样本"+n;
    if(tao)return send(canonical+'<div class="detail-top"><h1>'+title+'</h1><span class="detail-cover-status">更新至 2 集</span></div>'+
      '<div id="nineEpisodeGrid" data-total="2"><a href="/video/'+n+'/"><b>1</b></a></div>');
    return send(JSON.stringify({status:1,data:{id:n,title,episode_count:1,episodes:[{ep_num:1,status:1}]}}));
  };
  rt.probeRequest=async (url,options)=>{
    const n=Number(new URL(url).pathname.match(/\d+/)[0]),list=url.endsWith(".m3u8");
    const outcome=state.outcome(n);
    if(!list)calls.segments.push([n,options.headers.range,options.allowPrivate,options.redirect]);
    const res=list?new Response(outcome==="manifest"?"<html>":"#EXTM3U\n#EXTINF:1,\n"+n+".ts"):
      new Response(Buffer.alloc(1024,71),{status:outcome==="segment"?200:206,headers:{"content-range":"bytes 0-1023/4096"}});
    return {url,status:res.status,headers:res.headers,body:res.body,discard(){res.body.cancel();}};
  };
  return {rt,health,calls,state,events:()=>health.events().map(e=>e.type)};
}

for (const id of ["huangguo","huangtao"]) {
  test(id+" 正常只测一部，清单或首片失败顺序换剧，第三部通过后不查公告、不告警",async t=>{
    const {rt,health,calls,state,events}=fixture(t,id);
    assert.equal(await rt.checkRoutes(),true);
    assert.deepEqual(calls.posts,[1]);
    assert.equal(calls.list,1);
    state.outcome=n=>n===2?"manifest":n===3?"segment":"ok";
    rt.nextCheck=0;
    const first=rt.checkRoutes();
    assert.equal(first,rt.checkRoutes());
    assert.equal(await first,true);
    assert.deepEqual(calls.details,[1,2,3,4]);
    assert.deepEqual(calls.posts,[1,2,3,4]);
    assert.deepEqual(calls.segments,[1,3,4].map(n=>[n,"bytes=0-1023",false,"manual"]));
    assert.equal(calls.list,2);
    assert.equal(calls.announcements,0);
    assert.equal(health.blocked(id,0),false);
    assert.deepEqual(events(),[]);
  });

  test(id+" 剧号重复、错剧、受限不凑三票，多轮证据不足不冻结队列",async t=>{
    const {rt,health,calls,state,events}=fixture(t,id,[1,1,2,3]);
    state.outcome=n=>n===1?"wrong":n===2?"restricted":"segment";
    for(let i=0;i<4;i++){
      rt.nextCheck=0;
      assert.equal(await rt.checkRoutes(),false);
    }
    assert.equal(calls.posts.length,8);
    assert(!calls.posts.includes(1));
    assert.deepEqual(events(),[]);
    assert.equal(health.blocked(id,0),false);
  });

  test(id+" 第一部播放接口失败后第二部通过，不请求第三部",async t=>{
    const {rt,calls,state,events}=fixture(t,id);
    state.outcome=n=>n===1?"post":"ok";
    assert(await rt.checkRoutes());
    assert.deepEqual(calls.posts,[1,2]);
    assert.equal(calls.list,1);
    assert.equal(calls.announcements,0);
    assert.deepEqual(events(),[]);
  });

  test(id+" 三部主站样本失败，先核实官方备用线路再决定是否通知",async t=>{
    const {rt,health,calls,state,events}=fixture(t,id);
    state.alternate=true;
    state.outcome=(_,site)=>site===officialSites[id]?"post":"ok";
    const request=rt.probeRequest;
    const before=[];
    rt.probeRequest=(url,options)=>{
      before.push([rt.site,events(),health.blocked(id,0)]);
      return request(url,options);
    };
    assert(await rt.checkRoutes());
    assert.deepEqual(calls.posts,[1,2,3,4]);
    assert.deepEqual(before,Array(2).fill([officialSites[id],[],false]));
    assert.equal(rt.site,alternate);
    assert.deepEqual(events(),[]);
    assert.equal(health.snapshot(id).route,"已验证备用线路");
  });

  test(id+" 复检同轮主备共用剧号，轮次之间切换剧号，不重复累积失败",async t=>{
    const {rt,health,calls,state,events}=fixture(t,id,[1,2,3]);
    state.outcome=()=>"post";
    assert.equal(await rt.checkRoutes(),false);
    state.alternate=true;
    rt.nextCheck=0;
    assert.equal(await rt.checkRoutes(),false);
    assert.equal(health.snapshot(id).stages.stream.samples,4);
    assert.deepEqual(calls.posts,[1,2,3,1,1]);
    state.outcome=n=>n===2?"ok":"post";
    rt.nextCheck=0;
    assert(await rt.checkRoutes());
    assert.deepEqual(calls.posts,[1,2,3,1,1,2]);
    assert.deepEqual(events(),["source.down","source.recovered"]);
  });

  test(id+" 目录连续不可达不算取流失败，不拦截可用的下载",async t=>{
    const {rt,health,calls,state}=fixture(t,id);
    state.catalogError=true;
    for(let i=0;i<3;i++){
      rt.nextCheck=0;
      assert.equal(await rt.checkRoutes(),false);
    }
    assert.equal(calls.posts.length,0);
    assert.equal(health.snapshot(id).stages.stream.samples,0);
    assert.equal(health.streamOpen(id),false);
    assert.deepEqual(health.events().map(e=>e.phase),["catalog"]);
    state.catalogError=false;
    rt.nextCheck=0;
    assert(await rt.checkRoutes());
    assert.deepEqual(health.events().map(e=>e.type),["source.down","source.recovered"]);
  });

  test(id+" 整轮三部失败才发一次，复检每轮只换一部，最长与正常抽检同为一小时",async t=>{
    const {rt,health,calls,state,events}=fixture(t,id);
    // 沙箱 IPC 不阻止进程退出。模拟调度时钟前保留一个真实的超时保护。
    const guard=setTimeout(()=>rt.dispose(),15_000);
    t.after(()=>clearGuard(guard));
    t.mock.timers.enable({apis:["Date","setTimeout"],now:1_800_000_000_000});
    state.outcome=n=>n===1?"post":n===2?"manifest":"segment";
    const tick=async delay=>{
      assert.equal(health.snapshot(id).nextCheckAt,Date.now()+delay);
      t.mock.timers.tick(delay);
      assert(rt.checking);
      return rt.checking;
    };
    rt.startChecks();
    rt.nextCheck=Date.now()+2001;
    t.mock.timers.tick(2000);
    assert.equal(calls.list,0);
    assert.equal(await tick(1),false);
    assert.deepEqual(calls.posts,[1,2,3]);
    assert.deepEqual(events(),["source.down"]);
    assert.equal(health.snapshot(id).stages.stream.samples,3);
    assert(health.blocked(id,0));
    for(const minutes of [1,5,15,30,60,60,60]){
      assert(rt.nextCheck<=Date.now()+3*minute,"前台失败后的换线冷却不随后台延长");
      assert.equal(await tick(minutes*minute),false);
    }
    assert.deepEqual(calls.posts,[1,2,3,4,5,1,2,3,4,5]);
    assert.deepEqual(events(),["source.down"]);
    state.outcome=()=>"ok";
    assert(await tick(60*minute));
    assert.equal(health.blocked(id,0),false);
    assert(await tick(60*minute));
    assert.deepEqual(events(),["source.down","source.recovered"]);
    assert.equal(calls.posts.length,12);
    rt.dispose();
    t.mock.timers.tick(180*minute);
    assert.equal(health.snapshot(id).nextCheckAt,null);
  });
}
