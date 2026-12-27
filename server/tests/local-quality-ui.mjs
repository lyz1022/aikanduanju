// node server/tests/local-quality-ui.mjs。仅使用本机隔离库、合成视频及真实 FFmpeg 接口。
import assert from 'node:assert/strict';
import {chromium} from 'playwright-core';
import {localQualityFixture} from './quality-fixture.mjs';

const {base,close}=await localQualityFixture();
let browser;
try {
  browser=await chromium.launch({...(process.env.CHROME_PATH?{executablePath:process.env.CHROME_PATH}:{channel:'chrome'}),
    headless:true,args:['--mute-audio']});
  for(const width of [1120,390]){
    const page=await browser.newPage({viewport:{width,height:840},serviceWorkers:'block'});
    const errors=[],segments=[],plays=[];
    page.on('pageerror',e=>errors.push(e.message));
    page.on('response',r=>{
      const path=new URL(r.url()).pathname;
      if(path.endsWith('.ts'))segments.push([path,r.status()]);
      if(path==='/api/play')plays.push(path);
    });
    await page.addInitScript(()=>localStorage.setItem('hg_rate_v1','1.25'));
    page.setDefaultTimeout(12500);
    const video=page.locator('#video');
    async function waitFrame(side,paused){
      await page.waitForFunction(({side,paused})=>{
        const v=document.getElementById('video');
        return v.readyState>=2&&Math.min(v.videoWidth,v.videoHeight)===side&&v.paused===paused&&!v.seeking&&!window.__hg.state.switching;
      },{side,paused});
    }
    async function choose(key){
      await page.mouse.move(width/2,350);
      await page.click('#btnQuality');
      const options=page.locator('#qualityMenu button[data-quality]');
      assert.deepEqual(await options.evaluateAll(els=>els.map(el=>el.dataset.quality)),['original','720','480','360']);
      await page.click('#qualityMenu button[data-quality="'+key+'"]');
    }
    try {
      await page.goto(base+'/?token=test-only&debug=1#offline');
      const cover=page.locator('.of-grid .of-cover').first();
      await cover.click();
      await waitFrame(1080,false);
      await video.evaluate(v=>{v.volume=0.42;v.pause();v.currentTime=8.75;});
      await waitFrame(1080,true);
      for (const key of [720,480,360,'original']){
        await choose(key);
        await waitFrame(key==='original'?1080:key,true);
        const status=await video.evaluate(v=>[v.currentTime,v.playbackRate,v.volume]);
        assert(Math.abs(status[0]-8.75)<0.45,JSON.stringify(status));
        assert.deepEqual(status.slice(1),[1.25,0.42]);
      }
      await video.evaluate(v=>v.play());
      await choose(720);
      await waitFrame(720,false);
      await page.waitForFunction(()=>document.querySelector('#video').currentTime>9.3);
      const warmed=await page.waitForFunction(()=>{
        const v=document.querySelector('video[aria-hidden=true]');
        return v&&v.readyState>=2&&Math.min(v.videoWidth,v.videoHeight)===720&&v;
      });
      await video.evaluate(v=>{v.currentTime=v.duration-.25;});
      await page.waitForFunction(()=>window.__hg.state.epIdx===1);
      await waitFrame(720,false);
      assert(await warmed.evaluate(v=>v===document.getElementById('video')));
      assert.equal(await video.evaluate(v=>v.playbackRate),1.25);
      await page.locator('#btnClosePlayer').evaluate(b=>b.click());
      await cover.click();
      await waitFrame(1080,false);
      assert(segments.some(([,code])=>code===200));
      assert.deepEqual(plays,[]);
      assert.deepEqual(errors,[]);
      console.log('PASS',width,'原画/720/480/360、暂停切换保留进度音量倍速、连播继承预载及关闭重置');
    }catch(err){
      console.error(width,errors,segments.slice(-4),await page.evaluate(()=>{
        const v=document.getElementById('video'),s=window.__hg?.state;
        return [s?.localHls,s?.qualityKey,s?.switching,s?.epIdx,v?.videoWidth,v?.readyState,v?.paused,v?.currentTime,document.querySelector('#btnQuality')?.textContent];
      }));
      throw err;
    }finally{await page.close();}
  }
}finally{await browser?.close();await close();}
