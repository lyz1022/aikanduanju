import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';

function browser() {
  const box={};
  vm.runInNewContext(readFileSync(new URL('../../web/play-metrics.js',import.meta.url),'utf8'),box);
  let clock=0,hidden=false,queued;
  const samples=[];
  const client=box.measurePlayback({now:()=>clock,hidden:()=>hidden,send:p=>samples.push(structuredClone(p))});
  const video={readyState:4,videoWidth:360,paused:false,seeking:false,ended:false,
    requestVideoFrameCallback:fn=>{queued=fn;return 1;},cancelVideoFrameCallback:()=>{queued=undefined;}};
  const tick=ms=>{clock+=ms;};
  const media=event=>client.media(video,event);
  function frame(ms=25){media('playing');tick(ms);queued?.();}
  function visible(v){hidden=!v;client.visibility();}
  return {tick,client,video,samples,media,frame,visible,callback:()=>queued};
}

async function server(t) {
  const {createPlayMetrics}=await import('../play-metrics.mjs');
  const db=new DatabaseSync(':memory:');
  let now=Date.UTC(2026,0,1);
  const open=()=>createPlayMetrics({db,now:()=>now});
  let api=open();
  t.after(()=>{api.stop();db.close();});
  return {db,get api(){return api;},restart(){api.stop();api=open();},
    days(n){now+=n*86400000;},sample:data=>api.sample({...data,epoch:api.config().epoch})};
}

test('B07.1 等待首帧、暂停、拖动、后台、预热均不记作卡顿，三次有效中断共 6000 毫秒',()=>{
  const {client,video,samples,tick,media,frame,visible}=browser();
  frame();media('waiting');frame();
  assert.deepEqual(samples,[]);
  const context={source:'hongguo',adult:false,next:false};
  client.begin(context);
  tick(150);client.route('local');media('waiting');frame(130);
  assert.equal(samples[0].ms,280);
  assert.equal(samples[0].kind,'frame');
  for(let n=0;n<3;n++){
    media('waiting');tick(500);media('waiting');tick(1500);frame();
  }
  media('stalled');tick(1000);frame();
  media('waiting');video.paused=true;media('pause');tick(3000);video.paused=false;frame();
  media('waiting');visible(false);tick(2000);frame();visible(true);frame();
  client.drag(true);media('waiting');tick(1000);client.drag(false);
  video.seeking=true;media('seeking');media('waiting');tick(1000);
  video.seeking=false;media('seeked');media('waiting');tick(1000);frame();
  const stalls=samples.filter(e=>e.kind==='stall');
  assert.equal(stalls.length,3);
  assert.equal(stalls.reduce((sum,e)=>sum+e.ms,0),6000);
  client.begin({...context,next:true});tick(101);client.route('local',{warm:true});frame(54);
  assert.equal(samples.at(-1).kind,'warm');assert.equal(samples.at(-1).ms,155);
  client.end();media('waiting');frame();
  assert.equal(samples.length,5);
});

test('B07.2 仅收成功编码回执，硬编与软解分开统计，直连失败由代理恢复只记一次',async t=>{
  const {api,sample}=await server(t);
  const {client,samples,video,media,frame,tick}=browser();
  client.begin({source:'hema',next:false});client.route('direct');tick(75);
  video.error={code:2,message:'https://secret.test/stream?token=secret'};media('error');
  client.fail('network');video.error=null;client.route('proxy');frame(125);frame();
  assert.deepEqual(samples.map(e=>e.kind),['failure','frame','recovered']);
  assert.equal(samples[1].ms,200);
  for(const event of samples)sample(event);
  sample({route:'local',source:'hongguo',kind:'frame',ms:454});
  const actual=api.beginEncode();
  for(const [decoder,encoder,fallback] of [
    ['software','h264_vaapi',false],['vaapi','h264_vaapi',false],['software','libx264',true],
    ['qsv','h264_qsv',false],['software','h264_qsv',true],['qsv','h264_vaapi',false],
    ['software','libx264',false],['vaapi','libx264',true],['unknown','h264_qsv',false]
  ])actual({decoder,encoder,fallback});
  const stats=api.report();
  assert.equal(stats.encodes.length,6);
  assert.equal(stats.encodes.find(e=>e.decoder==='qsv'&&e.encoder==='h264_qsv').count,1);
  assert.equal(stats.encodes.find(e=>e.decoder==='vaapi'&&e.encoder==='h264_vaapi').count,1);
  assert.equal(stats.encodes.filter(e=>e.fallback).length,2);
  const direct=stats.rows.find(e=>e.route==='direct');
  assert.equal(direct.recovered,1);assert.equal(direct.failures.network,1);
  assert.equal(stats.rows.find(e=>e.route==='proxy').frame.count,1);
  assert.equal(stats.rows.find(e=>e.route==='local').frame.count,1);
  assert.equal(JSON.stringify(stats).includes('secret'),false);
});

test('B07.3 停采、重启、再启与清空均拒绝旧批次。聚合按最近 30 天保留，不改历史、不留身份',async t=>{
  const s=await server(t),{db}=s;
  db.exec("CREATE TABLE history (mark INTEGER);INSERT INTO history VALUES (1)");
  const event={route:'local',source:'unknown-id',kind:'stall',ms:2000,title:'私人标题',uid:'user@example.com',
    url:'https://example.test/stream?token=secret',session:'session-private'};
  const old=s.api.config(),late=s.api.beginEncode();
  assert.equal(s.sample(event).accepted,true);
  s.api.change({epoch:old.epoch,enabled:false});
  assert.equal(s.sample(event).accepted,false);
  s.restart();
  assert.equal(s.api.config().enabled,false);
  s.api.change({epoch:s.api.config().epoch,enabled:true});
  late({decoder:'software',encoder:'libx264'});
  assert.equal(s.api.sample({...event,epoch:old.epoch}).accepted,false);
  assert.equal(s.api.report().encodes.length,0);
  const raw=db.prepare("SELECT * FROM play_metric_counts").all();
  assert.equal(raw.length,1);
  assert.equal(/unknown-id|私人标题|@|https|secret|session-private/.test(JSON.stringify([raw,s.api.report()])),false);
  s.days(29);
  assert.equal(s.api.report().rows[0].stall.totalMs,2000);
  s.sample({...event,source:'huangtao'});
  s.days(1);s.restart();
  assert.deepEqual(s.api.report().rows,[]);
  assert.equal(s.api.report({adult:true}).rows.length,1);
  const before=s.api.config();
  s.api.change({epoch:before.epoch,clear:true});
  assert.equal(s.api.sample({...event,epoch:before.epoch}).accepted,false);
  assert.deepEqual(s.api.report({adult:true}).rows,[]);
  assert.equal(db.prepare('SELECT mark FROM history').get().mark,1);
});

test('B07.1 迟到的首帧、预热未接管、播放取消与无逐帧回调的设备不记假样本',()=>{
  const {client,video,callback,samples,tick,media}=browser();
  client.begin({source:'huolong',next:true});
  tick(120);media('playing');assert.equal(callback(),undefined);
  client.route('proxy');media('playing');
  const previous=callback();
  client.begin({source:'hema'});client.route('direct');media('playing');
  const latest=callback();tick(234);
  previous();assert.deepEqual(samples,[]);
  latest();assert.equal(samples.length,1);assert.equal(samples[0].ms,234);
  assert.equal(samples[0].source,'hema');
  client.end();
  client.begin({source:'https://example.test/?token=SECRET',adult:false});client.route('direct');
  delete video.requestVideoFrameCallback;
  media('playing');video.currentTime=1;media('timeupdate');
  media('waiting');tick(100);media('playing');
  assert.deepEqual(samples[1],{route:'direct',source:'other',adult:false,kind:'stall',ms:100});
  assert.equal(samples.length,2);
});

test('B07.2 首帧与切集 P50/P95 按每一条样本的近秩求值，空组与测量失败不能记零',async t=>{
  const {sample,api}=await server(t);
  for(let i=1;i<=100;i++)sample({source:'hongguo',route:'local',kind:i<=10?'warm':i<=20?'next':'frame',ms:25*i});
  const [group]=api.report().rows;
  assert.equal(group.frame.count,100);assert.equal(group.frame.p50,1250);assert.equal(group.frame.p95,2375);
  assert.equal(group.next.count,20);assert.equal(group.next.p95,475);assert.equal(group.warm.count,10);
  assert.equal(group.stall.p95,null);
  for(const e of [{ms:0},{ms:-1},{ms:Infinity},{ms:1.1},{route:'broken'},{kind:'source'},{kind:'failure',reason:'私有地址'}])
    assert.throws(()=>sample({route:'local',kind:'frame',ms:1,...e}),{code:'BAD_INPUT'});
  assert.equal(api.report().rows.length,1);
});

test('B07.3 真实 HTTP 拒绝越权查看和修改诊断，旧版本清空与停采冲突时不误写',async t=>{
  const {createServer}=await import('../http.mjs');
  const {api}=await server(t);
  async function endpoint(token,siteAccess){
    const srv=createServer({webDir:process.cwd(),token,siteAccess,sources:{list:()=>({sources:[]})},playMetrics:api});
    await new Promise(resolve=>srv.listen(0,'127.0.0.1',resolve));
    t.after(()=>new Promise(resolve=>{srv.close(resolve);srv.closeAllConnections();}));
    return (suffix='',body,auth=false)=>fetch('http://127.0.0.1:'+srv.address().port+'/api/play-metrics'+suffix,{
      method:body?'POST':'GET',headers:{'content-type':'application/json',...(auth&&{authorization:'Bearer fixture'})},
      body:body?JSON.stringify(body):undefined});
  }
  const secure=await endpoint('fixture'),unmanaged=await endpoint(''),open=await endpoint('fixture',{enabled:false});
  const payload={route:'local',kind:'frame',source:'hongguo',ms:301,epoch:1};
  const clear={clear:true,epoch:1};
  for(const [url,status] of [[secure,401],[unmanaged,403]]){
    assert.equal((await url()).status,status);
    assert.equal((await url('/settings',clear)).status,status);
    assert.equal((await url('/sample',payload)).status,status);
  }
  assert.equal((await open('/sample',payload)).status,200);
  const report=await secure('',undefined,true);
  assert.equal(report.status,200);
  assert.match(report.headers.get('cache-control'),/no-store/);
  assert.equal((await report.json()).rows[0].frame.count,1);
  assert.equal((await secure('/settings',{enabled:false,epoch:1},true)).status,200);
  assert.equal((await (await open('/sample',payload)).json()).accepted,false);
  assert.notEqual((await secure('/settings',clear,true)).status,200);
  assert.equal(api.report().rows[0].frame.count,1);
});
