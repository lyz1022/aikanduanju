// node server/tests/season-release-ui.mjs。仅合成分季目录和临时本机媒体库。
import assert from 'node:assert/strict';
import {chromium} from 'playwright-core';
import {localQualityFixture} from './quality-fixture.mjs';

const {base,task,close}=await localQualityFixture();
const first='1000000000000000001',second='1000000000000000002';
const upcoming=['预计12月28日上线','预计1月上线','待上线','预计2028年12月31日上线'];
const errors=[];
let browser;

async function check(width,height){
  const touch=width<1100;
  const page=await browser.newPage({viewport:{width,height},hasTouch:touch,isMobile:touch,serviceWorkers:'block'});
  page.setDefaultTimeout(9000);
  page.on('pageerror',e=>errors.push(e.message));
  const el=sel=>page.locator(sel);
  const episodes=[{id:'test-1',number:1,name:'第 1 集'}];
  const requested=[];
  await page.route('**/*',route=>{
    const {origin,pathname,searchParams}=new URL(route.request().url());
    if(origin!==base||pathname==='/api/play')return route.abort();
    const id=searchParams.get('id');
    if(pathname==='/api/detail'){
      requested.push(id);
      const seasons=[first,second].map((sid,i)=>({id:sid,season:i+1,current:sid===id,playable:true,episodes:1}));
      seasons.push(...upcoming.map((status,i)=>({id:'100000000000000000'+(i+3),season:i+3,title:'合成剧',
        episodes:0,playable:false,status,remarks:status})));
      return route.fulfill({json:{source:'hongguo',id,builtin:true,seasons,title:id===first?'合成剧':'合成剧第二季',
        totalEpisodes:1,lines:[{flag:'hg',name:'线路',episodes}]}});
    }
    if(pathname==='/api/downloads/local')return route.fulfill({json:{source:'hongguo',id,active:false,
      items:[{id:'test-1',file:'/api/downloads/'+task.id+'/episodes/3',codec:'h264',quality:'1080p'}]}});
    if(pathname==='/api/subscriptions')return route.fulfill({json:{items:[],writable:true,scope:'site'}});
    return route.continue();
  });
  try{
    await page.goto(base+'/?token=test-only&source=hongguo&id='+first);
    await el('#dEps .epdl.done').first().waitFor();
    const disabled=el('#dSeasons .chip.disabled');
    assert.deepEqual(await disabled.locator('small').allTextContents(),upcoming);
    for(const [i,text] of upcoming.entries()){
      const button=disabled.nth(i);
      assert(await button.isDisabled());
      assert.equal(await button.getAttribute('title'),'合成剧 · '+text);
      await button.scrollIntoViewIfNeeded();
      assert(await button.evaluate(b=>b.scrollWidth<=b.clientWidth+1 && b.offsetWidth<=b.parentElement.clientWidth+1));
    }
    assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
    await el('#dStart').click();
    await page.waitForFunction(()=>!document.getElementById('video').paused);
    await el('#btnEpisodes').click();
    const choice=el('#ak-player-pages select:first-child');
    const labels=upcoming.map((text,i)=>'第 '+(i+3)+' 季 · '+text);
    assert.deepEqual(await choice.locator('option:disabled').allTextContents(),labels);
    if(touch){
      await el('#ak-player-pages .ak-picker-trigger').first().click();
      const panel=el('#ak-picker-season');
      await panel.waitFor({state:'visible'});
      assert.deepEqual(await panel.locator('button:disabled').allTextContents(),labels);
      assert(await panel.evaluate(p=>p.scrollWidth<=p.clientWidth+1 && [...p.querySelectorAll('button:disabled')].every(b=>
        b.scrollWidth<=b.clientWidth+1 && b.scrollHeight<=b.clientHeight+1 && b.offsetWidth>=p.clientWidth-12)));
      await panel.locator('button').nth(1).click();
    }else await choice.selectOption('1');
    await page.waitForFunction(()=>document.getElementById('dTitle').innerText.includes('第二季'));
    assert.deepEqual(requested,[first,second]);
    console.log('PASS',width,height,'详情及播放器排期、待上线禁选、已上线正常切季');
  }finally{await page.close()}
}

try{
  browser=await chromium.launch({channel:'chrome',args:['--mute-audio']});
  for(const [width,height] of [[320,640],[390,844],[844,390],[768,1024],[1024,768],[1440,900]])await check(width,height);
  assert.deepEqual(errors,[]);
}finally{await browser?.close();await close();}
