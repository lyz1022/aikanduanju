// R05. Sanitized, synthetic directory responses conforming to the public structures in our
// existing adapter tests. No URLs from users, real media, upstream probes or network calls.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {Socket} from 'node:net';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {createCatalog} from '../catalog.mjs';
import {createSourceHealth} from '../source-health.mjs';
import {SourceRuntime,validateMeta} from '../sources/runtime.mjs';
import {OfficialRouteRuntime,officialSites} from '../sources/official-routes.mjs';
import {createHuangjuRuntime} from '../sources/huangju.mjs';
import {createHuolongRuntime} from '../sources/huolong.mjs';

const deadline=()=>Object.assign(new Error('合成请求超时'),{code:'TIMEOUT'});
const expected=new Map([
  ['hongguo','7100000000000000001'],['hema','123'],['qimao','456'],['xifan','123#online'],
  ['haokan','18446744073709551614'],['huolong','mzc0034rxymihvg'],['huangju','test-10'],['huangguo','33'],['huangtao','23']
]);

// Home pages intentionally differ: JSON feed, Next data, HTML listing and two-step category.
function reply(source,url,phase){
  // Rotate the first category on recovery so cached pages cannot prove a fresh lookup.
  const recovered=phase==='recovered';
  const id=expected.get(source);
  switch(source){
    case 'hema':{
      const data={typeThreeList:[{typeThreeIds:[0],name:'全部'}],seoColumnVos:[{id:1,name:'短剧推荐',
        bookInfos:[{bookId:id,bookName:'合成河马',statusDesc:'完本',totalChapterNum:'8'}]}]};
      return '<script id="__NEXT_DATA__">'+JSON.stringify({props:{pageProps:data}})+'</script>';
    }
    case 'haokan':return {status:0,data:{has_more:0,list:[{playlet_id:id,playlet_title:'合成好看',
      episodes_num:10,is_end:1,progress_vid:'9438211661083909020',playlet_type:'2'}]}};
    case 'qimao':return {data:{tag_items:[{tag_id:recovered?1:0,tag_name:'都市'}],list:[
      {playlet_id:id,title:'合成七猫',total_episode_num:8,is_over:1}]}};
    case 'xifan':return {ret:0,result:{elements:[{contents:[url.searchParams.get('reqType')==='duanjuCategory'
      ?{type:['duanjuCategory'],categoryItemVo:{categoryId:recovered?69:68,oppoCategory:'都市'}}
      :{duanjuVo:{duanjuId:123,source:'online',title:'合成西饭',updateStatus:'over',total:10}}]}]}};
    case 'huangguo':return '<div class="hg-card-grid" data-channel-panel="hot">'+
      '<div class="hg-drama-card"><a class="hg-drama-card__cover-link" href="/video/33/"></a>'+
      '<h2 class="hg-drama-card__title"><a>合成黄果</a></h2><span class="hg-drama-card__episode">更新至3集</span></div></div>';
    case 'huangtao':return '<link rel="canonical" href="'+url.href+'">'+
      '<div class="drama-grid"><article class="drama-card"><a class="poster-link" href="/drama/23/"></a>'+
      '<h3>合成黄桃</h3><span class="eps-flag">更新中 · 2集</span></article></div>'+
      '<div class="page-jump" data-page="1" data-pages="1"></div>';
    default:throw Error('未定义的目录样本');
  }
}

async function replay(t,id){
  const root=await mkdtemp(path.join(tmpdir(),'aikan-catalog-replay-'));
  const health=createSourceHealth();
  const previous=process.env.DATA_DIR;
  let adapter,provider,phase='normal',now=Date.now();
  const requests={normal:0,timeout:0,recovered:0},probes=[];
  const reject=()=>assert.fail('目录回放不可联网');
  const network=t.mock.method(globalThis,'fetch',reject);
  const socket=t.mock.method(Socket.prototype,'connect',reject);
  t.after(async()=>{
    adapter?.dispose?.();
    health.close();
    if(previous===undefined)delete process.env.DATA_DIR;else process.env.DATA_DIR=previous;
    await rm(root,{recursive:true,force:true,maxRetries:3});
    assert.equal(network.mock.calls.length,0);
    assert.equal(socket.mock.calls.length,0);
  });
  const entry={id,type:id==='hongguo'?'builtin':'js',builtin:true};
  function get(){
    requests[phase]++;
    if(phase==='timeout')throw deadline();
  }
  if(id==='hongguo'){
    process.env.DATA_DIR=root;
    const live=await import('../provider.mjs');
    provider=live.provider;
    t.mock.method(live.vendor,'categoryPage',async()=>{
      get();
      return {loaderData:{category_page:{pagination:{totalPages:1},recommendList:[
        {video_data:{series_name:'合成红果',series_id:expected.get(id),episode_cnt:12}}
      ]}}};
    });
  }else if(id==='huangju'){
    adapter=createHuangjuRuntime(async target=>{
      get();
      return Response.json(new URL(target).pathname==='/api/theater-list'
        ?{items:[{id:10,slug:'test',title:'合成剧果',totalEpisodes:6}],page:1,total:1,pageSize:30}
        :[{name:'都市',slug:'test'}]);
    });
  }else if(id==='huolong'){
    const item={id:expected.get(id),title:'合成火龙',vids:['f33810ascu7','b3381wyqzei','v3381krpmez'],tags:['都市']};
    adapter=createHuolongRuntime(root,{sourceHealth:health,now:()=>now,
      catalog:{classes:[{type_id:'new',type_name:'最新'}],list:async()=>{get();return {items:[item]};},
        get:async()=>{get();return item;}},
      media:{async resolve({number}){probes.push(number);return {codec:'h264'};},close(){}}});
  }else{
    const file=new URL('../../sources/builtin/'+id+'.js',import.meta.url);
    const code=await readFile(file,'utf8');
    const {meta,problems}=validateMeta(code);
    assert.deepEqual(problems,[]);
    assert.equal(meta.id,id);
    adapter=new SourceRuntime({meta,code,file:file.pathname});
    // Intercept before any actual DNS, transport, priority queues or fallback hosts.
    adapter.handleFetch=({id:requestId,payload})=>{
      const envelope={type:'fetch-result',id:requestId};
      requests[phase]++;
      if(phase==='timeout'){
        adapter.worker.send({...envelope,ok:false,error:{code:'TIMEOUT',message:'合成请求超时'}});
        return;
      }
      const body=reply(id,new URL(payload.url),phase);
      adapter.worker.send({...envelope,ok:true,result:{ok:true,status:200,url:payload.url,
        text:typeof body==='string'?body:JSON.stringify(body)}});
    };
  }
  const sources={get:source=>source===id?entry:null,runtime:()=>adapter,health};
  const catalog=createCatalog({provider,sources});
  const read=()=>catalog.home(id,1,{force:true});
  const snap=()=>health.snapshot(id).stages.catalog;
  const catalogOk=data=>{
    assert.equal(data.source,id);
    assert.deepEqual(data.items.map(v=>v.id),[expected.get(id)]);
    assert.match(data.items[0].title,/合成/);
    assert.equal(snap().status,'ok');
  };
  assert.equal(snap().status,'unknown');
  if(id==='huolong'){
    await read();
    for(let n=0;n<100&&adapter.status().pending;n++)await delay(10);
    assert.equal(adapter.status().count,1);
    assert.deepEqual(probes.toSorted(),[1,2,3]);
  }
  catalogOk(await read());
  const normal=snap();
  await catalog.home(id);
  assert.deepEqual(snap(),normal,'缓存读取不应累加健康样本');
  phase='timeout';
  now+=16*60_000;
  let error;
  if(id==='huolong'){
    const previous=await read();
    assert.equal(previous.items.length,1);
    assert.ok(previous.verification);
    error='verified-cache';
  }else{
    await assert.rejects(read(),e=>{error=e.code;return !!error;});
  }
  const failed=snap();
  t.diagnostic(JSON.stringify({id,normal:normal.status,timeout:error,status:failed.status,
    reason:failed.lastFailure,requests:{...requests}}));
  assert.equal(error,id==='huolong'?'verified-cache':'TIMEOUT');
  assert.equal(failed.lastFailure,'请求超时');
  assert.ok(requests.timeout>0);
  assert.equal(failed.status,'failed');
  assert.equal(failed.samples,normal.samples+1);
  assert.equal(health.snapshot(id).route,null);
  assert.equal(health.blocked(id,0),false,'目录故障不应阻断独立取流');
  phase='recovered';
  now+=16*60_000;
  catalogOk(await read());
  assert.ok(snap().samples>failed.samples);
  assert.ok(requests.normal>0&&requests.recovered>0);
  if(['qimao','xifan'].includes(id))assert.equal(requests.recovered,2);
  const state=health.snapshot(id);
  assert.equal(state.capabilities.autoRoute,['huangguo','huangtao'].includes(id));
  assert.equal(state.route,null,'单靠目录成功不能切换播放线路');
  assert.equal(state.stages.disk.samples+state.stages.poster.samples,0);
  assert.doesNotMatch(JSON.stringify(state),/https?:|fixture\.invalid|Bearer/i);
  t.diagnostic(JSON.stringify({id,normal:normal.status,timeout:error,failure:failed.status,
    recovered:snap().status,route:state.route,autoRoute:state.capabilities.autoRoute,requests,outbound:0}));
}

for(const id of expected.keys())test('R05 '+id+' 公开目录结构、注入超时与恢复',t=>replay(t,id));

// The announcement and directory/episode resolution are isolated here. Their parser
// tests live in huangguo-routes and huangtao-routes. Exercise the real approval boundary:
// no state/health switch during a currently pending or invalid first segment.
for(const id of ['huangguo','huangtao'])test('R05 '+id+' 首片到达并验证之前不切换',{timeout:6000},async t=>{
  const sourceHealth=createSourceHealth({threshold:3});
  const file=new URL('../../sources/builtin/'+id+'.js',import.meta.url);
  const code=await readFile(file,'utf8');
  const {meta}=validateMeta(code);
  const rt=new OfficialRouteRuntime({code,meta,file:file.pathname,sourceHealth});
  const blocked=t.mock.method(Socket.prototype,'connect',()=>assert.fail('不能建立真实连接'));
  t.after(()=>{rt.dispose();sourceHealth.close();assert.equal(blocked.mock.calls.length,0);});
  const primary=officialSites[id],alternate='https://test.exampletest.cc';
  const outcomes=['invalid-manifest','wrong-range','short','valid'];
  const samples=[];
  const theList=t.mock.method(SourceRuntime.prototype,'call',async (method,[site,action,args]=[])=>{
    if(method==='officialRoutes')return [alternate];
    assert.equal(method,'via');
    if(site===primary)throw Object.assign(new Error(),{code:'TIMEOUT'});
    assert.equal(site,alternate);
    if(action==='probeList')return outcomes.map((_,i)=>({id:String(i+1)}));
    assert.equal(action,'probe');
    samples.push(args[0].id);
    return {url:site+'/index.m3u8'};
  });
  const arrived=Promise.withResolvers(),release=Promise.withResolvers();
  const checks=[];
  rt.probeRequest=async (url,opts)=>{
    const state=outcomes[Number(samples.at(-1))-1];
    assert.equal(opts.allowPrivate,false);
    assert.equal(opts.redirect,'manual');
    const playlist=url.endsWith('/index.m3u8');
    checks.push([state,playlist?'index':'segment']);
    let body,status=200,headers={};
    if(playlist)body=state==='invalid-manifest'?'<html>failed</html>':'#EXTM3U\n#EXTINF:4,\nfirst.ts';
    else {
      assert.equal(opts.headers.range,'bytes=0-1023');
      status=state==='wrong-range'?200:206;
      headers={'content-range':'bytes 0-1023/4096'};
      body=Buffer.alloc(state==='short'?512:1024,71);
      if(state==='valid'){arrived.resolve();await release.promise;}
    }
    const res=new Response(body,{status,headers});
    return {url,status,headers:res.headers,body:res.body,discard(){res.body.cancel();}};
  };
  assert.equal(await rt.checkRoutes(),false);
  assert.deepEqual(samples,['1','2','3']);
  assert.equal(rt.site,primary);
  assert.equal(sourceHealth.snapshot(id).route,null);
  assert.equal(sourceHealth.blocked(id,0),true);
  rt.nextCheck=0;
  const check=rt.checkRoutes();
  assert.equal(check,rt.checkRoutes(),'并发检测应共享同一次验证');
  await arrived.promise;
  assert.equal(rt.site,primary);
  assert.equal(sourceHealth.snapshot(id).route,null);
  assert.deepEqual(sourceHealth.events().map(event=>event.type),['source.down']);
  release.resolve();
  assert.equal(await check,true);
  assert.equal(rt.site,alternate);
  const health=sourceHealth.snapshot(id);
  assert.equal(health.route,'已验证备用线路');
  assert.equal(sourceHealth.blocked(id,0),false);
  assert.deepEqual(sourceHealth.events().map(event=>event.type),['source.down','source.recovered']);
  assert.deepEqual(samples,['1','2','3','4']);
  assert.equal(theList.mock.calls.filter(c=>c.arguments[0]==='officialRoutes').length,2);
  assert.equal(checks.length,7);
  t.diagnostic(JSON.stringify({id,checks,heldUntilVerified:true,after:health.route,externalRequests:blocked.mock.calls.length}));
});
