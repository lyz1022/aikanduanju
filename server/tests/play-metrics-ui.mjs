// 单独运行。真实 Chrome/WebKit、本地服务、SQLite、合成 MP4 和本地 FFmpeg，所有来源响应均为本机夹具。
import assert from 'node:assert/strict';
import {setTimeout as wait} from 'node:timers/promises';
import {chromium,webkit} from 'playwright-core';

process.env.TRANSCODE_ENCODER='vaapi';
process.env.VAAPI_DEVICE='/aikan-metrics-test/no-render-device';
const {localQualityFixture}=await import('./quality-fixture.mjs');
const {base,close,playMetrics,task}=await localQualityFixture({metrics:true});
const engine=process.argv.includes('--webkit')?webkit:chromium;
const errors=[],samples=[];
let browser;
const current=()=>playMetrics.report();
const expectRow=async(route,test=r=>r.frame.count)=>{
  for(let i=0;i<150;i++){
    const row=current().rows.find(r=>r.route===route);
    if(row&&test(row))return row;
    await wait(50);
  }
  assert.fail('未收到 '+route+' '+JSON.stringify(current()));
};
async function open(width=390,height=844){
  const page=await browser.newPage({viewport:{width,height},hasTouch:width<1000,serviceWorkers:'block',colorScheme:width===390?'dark':'light'});
  page.setDefaultTimeout(10000);
  page.on('pageerror',e=>errors.push(e.message));
  await page.route('**/*',route=>{
    const request=route.request(),{origin,pathname}=new URL(request.url());
    if(origin!==base){errors.push('站外请求');return route.abort();}
    if(pathname==='/api/play-metrics/sample'){
      const data=request.postDataJSON();
      samples.push(data);
      if(request.headers().referer&&request.headers().referer!==base+'/')errors.push('诊断请求包含页面地址');
    }
    if(pathname==='/api/play')return route.fulfill({json:{type:'mp4',direct:true,
      url:base+'/fixture/unavailable',proxyUrl:'/api/downloads/'+task.id+'/episodes/3'}});
    if(pathname==='/fixture/unavailable')return route.fulfill({status:404,body:''});
    if(pathname==='/api/detail')return route.fulfill({json:{source:'hongguo',id:'123',title:'合成私有标题',
      lines:[{name:'线路',flag:'a',episodes:[{name:'第1集',id:'fixture-ep-1'}]}]}});
    if(['/api/home','/api/sources','/api/poster-cache','/api/inbox','/api/downloads/local'].includes(pathname))
      return route.fulfill({json:{items:[],classes:[],sources:[{id:'hongguo',name:'红果短剧'}],active:'hongguo'}});
    return route.continue();
  });
  return page;
}
const ready=(page,side)=>page.waitForFunction(side=>{
  const v=document.querySelector('#video');
  return v.videoWidth&&Math.min(v.videoWidth,v.videoHeight)===side&&v.currentTime>.05&&!v.paused&&!v.seeking;
},side);
async function media(){
  const page=await open();
  await page.goto(base+'/?token=test-only&debug=1#offline');
  await page.locator('.of-grid .of-cover').first().click();
  await ready(page,1080);
  const video=page.locator('#video');
  await expectRow('local');
  // 合成事件只注入中断时长。首帧、切集、调档与后续读取均走真实媒体管线。
  await video.evaluate(async v=>{
    for(let i=0;i<3;i++){
      v.dispatchEvent(new Event('waiting'));
      await new Promise(resolve=>setTimeout(resolve,2000));
      v.dispatchEvent(new Event('playing'));
    }
  });
  const first=await expectRow('local',r=>r.stall.count===3);
  assert.ok(Math.abs(first.stall.totalMs-6000)<=500);
  await video.evaluate(v=>{v.currentTime=v.duration-9;});
  await page.waitForFunction(()=>{
    const warm=document.querySelector('video[aria-hidden=true]');
    return warm&&warm.readyState>=2&&warm.muted&&warm.paused;
  });
  assert.equal(current().rows.find(r=>r.route==='local').frame.count,1);
  await page.locator('#btnNext').evaluate(b=>b.click());
  await page.waitForFunction(()=>window.__hg.state.epIdx===1&&!window.__hg.state.epSwitching);
  await ready(page,1080);
  const next=await expectRow('local',r=>r.next.count===1);
  assert.equal(next.warm.count,1);
  assert.equal(next.stall.count,3);
  await page.click('#btnQuality');
  await page.click('#qualityMenu button[data-quality="720"]');
  await ready(page,720);
  await expectRow('transcode');
  assert.ok(current().encodes.some(r=>r.encoder==='libx264'&&r.decoder==='software'&&r.fallback));
  assert.equal(current().encodes.length,1);
  await page.close();
}

async function proxy(){
  const page=await open(1120,820);
  await page.goto(base+'/?token=test-only&source=hongguo&id=123&debug=1');
  await page.locator('#dEps .ep-play').first().click();
  await ready(page,1080);
  await expectRow('proxy');
  const direct=await expectRow('direct',r=>r.recovered===1);
  assert.equal(Object.values(direct.failures).reduce((a,b)=>a+b),1);
  await page.close();
}

async function settings(width,height){
  const page=await open(width,height);
  await page.goto(base+'/?token=test-only&debug=1');
  await page.locator('#btnSettings').evaluate(b=>b.click());
  await page.locator('#playDiagOpen').click();
  await page.locator('#playDiagResults .play-diag-card').first().waitFor();
  const panel=page.locator('#playDiagSettings');
  assert.match(await panel.innerText(),/P95/);
  assert.doesNotMatch(await panel.innerText(),/secret|test-only|合成私有标题|fixture|https?:|@|会员|黄桃|黄果/);
  for(const x of [1,2]){
    if(x===2)await page.addStyleTag({content:'#playDiagSettings, #playDiagSettings *{font-size:28px!important}'});
    const sizes=await panel.evaluate(el=>({overflow:el.scrollWidth-el.clientWidth,
      min:Math.min(...[...el.querySelectorAll('button')].map(b=>Math.min(b.offsetHeight,b.offsetWidth)))}));
    assert.ok(sizes.overflow<=1,JSON.stringify(sizes));assert.ok(sizes.min>=44);
  }
  await page.locator('#playDiagOpen').focus();await page.keyboard.press('Enter');
  assert.equal(await page.locator('#playDiagBody').isVisible(),false);
  await page.close();
}

async function controls(){
  const page=await open();
  await page.goto(base+'/?token=test-only&debug=1');
  await page.locator('#btnSettings').evaluate(b=>b.click());
  await page.click('#playDiagOpen');
  await page.locator('#playDiagResults .play-diag-card').first().waitFor();
  await page.click('#playDiagEnable');
  await page.waitForSelector('#playDiagEnable[aria-checked=false]');
  assert.equal(current().enabled,false);
  const before=JSON.stringify(current());
  const total=samples.length;
  const second=await open();
  await second.goto(base+'/?token=test-only&debug=1#offline');
  await second.locator('.of-grid .of-cover').first().click();
  await ready(second,1080);
  await second.close();
  assert.equal(samples.length,total);
  assert.equal(JSON.stringify(current()),before);
  page.once('dialog',d=>d.dismiss());
  await page.click('#playDiagClear');
  assert.equal(JSON.stringify(current()),before);
  page.once('dialog',d=>d.accept());
  await page.click('#playDiagClear');
  await page.getByText('播放诊断已清空').waitFor();
  assert.deepEqual(current().rows,[]);
  assert.deepEqual(current().encodes,[]);
  await page.close();
}

try{
  browser=await engine.launch(engine===chromium?{channel:'chrome'}:{});
  console.log(engine.name(),browser.version());
  await media();
  await proxy();
  console.log('events',JSON.stringify(samples));
  console.log('report',JSON.stringify(current()));
  for(const [width,height] of [[360,800],[390,844],[768,1024],[1024,768],[1440,900]])await settings(width,height);
  await controls();
  assert.doesNotMatch(JSON.stringify(samples),/fixture|secret|test-only|私人|标题|@|https?:/);
  assert.deepEqual(errors,[]);
  console.log('本地、热切集、HLS 软件回退与代理恢复通过。五种屏宽、两档文字、键盘、停采与清理通过。');
}catch(e){
  console.error('events',JSON.stringify(samples),errors);
  throw e;
}finally{
  await browser?.close();
  await close();
}
