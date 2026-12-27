// node server/tests/v2-detail-ui.mjs。真实本机服务、临时媒体库和合成测试视频，平台目录仅在浏览器中模拟。
import assert from 'node:assert/strict';
import {chromium} from 'playwright-core';
import {localQualityFixture} from './quality-fixture.mjs';

const {base,close,task}=await localQualityFixture();
const first='1000000000000000001',second='1000000000000000002';
const episodes=Array.from({length:422},(_,i)=>i+1).filter(n=>n!==51&&n!==251)
  .map(number=>({id:'test-'+number,name:'第 '+number+' 集',number}));
const errors=[];
let browser;

async function check(width,height) {
  const page=await browser.newPage({viewport:{width,height},serviceWorkers:'block',hasTouch:width<1100,isMobile:width<1100});
  page.setDefaultTimeout(9000);
  page.on('pageerror',error=>errors.push(error.message));
  await page.addInitScript(id=>{
    localStorage.setItem('hg_watch_v1',JSON.stringify([{source:'hongguo',id,episodeId:'test-1',epName:'第 1 集',
      lineIdx:0,epIdx:0,pos:7,dur:20,at:Date.now()}]));
  },first);
  await page.route('**/*',route=>{
    const {origin,pathname,searchParams}=new URL(route.request().url());
    if(origin!==base)return route.abort();
    const id=searchParams.get('id');
    if(pathname==='/api/detail'){
      const seasons=[first,second].map((sid,i)=>({id:sid,season:i+1,playable:true,current:sid===id,episodes:422}));
      return route.fulfill({json:{source:'hongguo',id,title:id===first?'短剧演练':'短剧演练第二季',builtin:true,seasons,
        desc:'新的章节，沿着一条熟悉的街巷徐徐展开。'.repeat(10),tags:['都市','悬疑'],score:9.6,
        totalEpisodes:422,gapRanges:[[51,51],[251,251]],gapLabel:'第 51 集暂未提供',lines:[{flag:'hg',name:'线路',episodes}]}});
    }
    if(pathname==='/api/downloads/local'){
      const items=id===first?[1,201,401].map(n=>({id:'test-'+n,file:'/api/downloads/'+task.id+'/episodes/3',codec:'h264',quality:'1080p'})):[];
      return route.fulfill({json:{source:'hongguo',id,active:false,items}});
    }
    if(pathname==='/api/subscriptions')return route.fulfill({json:{items:[],writable:true,scope:'site'}});
    if(pathname==='/api/play')return route.abort();
    return route.continue();
  });
  try {
    const el=sel=>page.locator(sel);
    await page.goto(base+'/?token=test-only&source=hongguo&id='+first);
    await el('#dEps .epdl.done').first().waitFor();
    await el('#dDescMore').scrollIntoViewIfNeeded();
    const cover=await el('#dCover').boundingBox();
    await el('#dDescMore').click();
    assert.deepEqual(await el('#dCover').boundingBox(),cover);
    assert.match(await el('#dStart').textContent(),/续看/);
    assert.equal(await el('#dEps .ep:visible').count(),50);
    await el('#ak-detail-pages button:last-child').click();
    assert.equal(await el('#dEps .episode-gap:visible').count(),1);
    assert.equal(await el('#dEps .ep:visible').count(),49);
    assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
    await el('#dStart').click();
    await page.waitForFunction(()=>{
      const video=document.getElementById('video');
      return !video.paused && video.currentTime>=7 && video.currentSrc.includes('/api/downloads/');
    });
    await el('#btnEpisodes').click();
    const range=el('#ak-player-pages .ak-ranges');
    assert.deepEqual(await range.locator('option').allTextContents(),['1–200 集','201–400 集','401–422 集']);
    assert.equal(await el('#pEpList .p-epbtn:visible').count(),199);
    assert.equal(await el('#pEpList .episode-gap:visible').count(),1);
    assert.match(await el('#pEpList .p-epbtn:visible').last().textContent(),/200/);
    const mobile=await page.evaluate(()=>matchMedia('(max-width:859px), (pointer:coarse) and (max-width:1024px)').matches);
    async function pick(select,idx){
      if(!mobile)return select.selectOption(String(idx));
      assert(!await select.isVisible());
      const trigger=select.locator('xpath=following-sibling::button[1]');
      await trigger.click();
      const options=page.locator('#'+await trigger.getAttribute('aria-controls'));
      assert(await options.isVisible());
      await page.waitForTimeout(350);
      await page.waitForFunction(()=>{
        const panel=document.querySelector('.ak-picker-options:not([hidden])');
        const drawer=document.getElementById('pEpisodePanel');
        if(!panel||!drawer)return false;
        const d=drawer.getBoundingClientRect(),r=panel.getBoundingClientRect();
        return d.left>=-1 && d.right<=innerWidth+1 && r.left>=d.left-1 && r.right<=d.right+1;
      });
      const layout=await page.evaluate(()=>{
        const drawer=document.getElementById('pEpisodePanel'), tools=document.getElementById('ak-player-pages'), list=document.getElementById('pEpList'), opts=tools.querySelector('.ak-picker-options:not([hidden])');
        return [drawer,tools,list,opts].map(e=>({id:e.id,sw:e.scrollWidth,cw:e.clientWidth,x:e.getBoundingClientRect().x,w:e.getBoundingClientRect().width}));
      });
      assert(layout.every(e=>e.sw<=e.cw+1),JSON.stringify(layout));
      if([320,390].includes(width)&&idx===1)await page.screenshot({path:'/tmp/hg-picker-'+width+'-'+(await options.getAttribute('id'))+'.png'});
      await options.getByRole('button').nth(idx).click();
    }
    if(mobile){
      const b=range.locator('xpath=following-sibling::button[1]');
      await b.click(); await page.keyboard.press('Escape');
      assert.equal(await b.getAttribute('aria-expanded'),'false');
      assert(await b.evaluate(el=>document.activeElement===el));
    }
    await pick(range,1);
    assert.equal(await el('#pEpList .episode-gap:visible').count(),1);
    assert.equal(await el('#pEpList .p-epbtn:visible').count(),199);
    assert.match(await el('#pEpList .p-epbtn:visible').first().textContent(),/201/);
    assert.match(await el('#pEpList .p-epbtn:visible').last().textContent(),/400/);
    await pick(range,2);
    assert.equal(await el('#pEpList .p-epbtn:visible').count(),22);
    await page.getByRole('button',{name:'当前集',exact:true}).click();
    assert(await el('#pEpList .p-epbtn.current').isVisible());
    if(width===1440){
      await range.selectOption('2');
      await page.setViewportSize({width:390,height:844});
      const trigger=range.locator('xpath=following-sibling::button[1]');
      await trigger.waitFor({state:'visible'});
      assert.match(await trigger.textContent(),/401–422/);
      await page.setViewportSize({width,height});
    }
    if(width===390){
      for(const [idx,number,label] of [[1,201,'201–400'],[2,401,'401–422']]){
        await pick(range,idx);
        await el('#pEpList .p-epbtn:visible').first().click();
        await page.waitForFunction(()=>!document.getElementById('video').paused);
        await el('#btnEpisodes').click();
        assert.equal(await range.inputValue(),String(idx));
        assert.match(await range.locator('xpath=following-sibling::button[1]').textContent(),new RegExp(label));
        assert.match(await el('#pEpList .p-epbtn.current:visible').textContent(),new RegExp(String(number)));
      }
    }
    await pick(el('#ak-player-pages select:first-child'),1);
    await page.waitForFunction(()=>document.getElementById('dTitle').innerText.includes('第二季'));
    assert(!await el('#player').isVisible());
    assert(!await el('#dEps .epdl.done').count());
    console.log('PASS',width,height,'简介位置、缺集占位、分段选集、本地续看、定位当前集与切季');
  } finally {await page.close()}
}

try {
  browser=await chromium.launch({channel:'chrome',args:['--mute-audio']});
  for(const [width,height] of [[320,640],[390,844],[844,390],[768,1024],[1024,768],[1440,900]])await check(width,height);
  assert.deepEqual(errors,[]);
} finally {
  await browser?.close();
  await close();
}
