// 合成的有声 MP4 及本地 HLS。只模拟浏览器的播放许可，其余使用实际媒体管线。
import assert from 'node:assert/strict';
import {chromium} from 'playwright-core';
import {localQualityFixture} from './quality-fixture.mjs';

const {base,close}=await localQualityFixture();
let browser;
async function check(mode,quality) {
  const page=await browser.newPage({viewport:{width:mode==='manual'?1120:390,height:840},isMobile:mode!=='manual',hasTouch:mode!=='manual',serviceWorkers:'block'});
  page.setDefaultTimeout(10000);
  const errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  page.on('request',r=>{if(new URL(r.url()).pathname==='/api/play')errors.push('请求了在线来源');});
  try {
    await page.addInitScript(mode=>{
      localStorage.setItem('hg_rate_v1','1.25');
      const play=HTMLMediaElement.prototype.play;
      window.denied=0;
      HTMLMediaElement.prototype.play=function(){
        if(window.armed && this.id==='video' && !this.muted &&
           (mode==='strict'||mode==='new'&&this!==window.original)){
          window.denied++;
          return Promise.reject(new DOMException('测试播放权限','NotAllowedError'));
        }
        return play.call(this);
      };
    },mode);
    await page.goto(base+'/?token=test-only&debug=1#offline');
    await page.locator('.of-grid .of-cover').first().click();
    const video=page.locator('#video');
    const ready=side=>page.waitForFunction(side=>{
      const v=document.querySelector('#video');
      return v.readyState>=2&&!v.paused&&v.currentTime>0&&Math.min(v.videoWidth,v.videoHeight)===side;
    },side);
    await ready(1080);
    if(quality){
      await page.click('#btnQuality');
      await page.click('#qualityMenu button[data-quality="720"]');
      await ready(720);
    }
    await video.evaluate((v,mode)=>{
      window.original=v;
      v.volume=.35;v.muted=mode==='mute';v.currentTime=v.duration-9;
    },mode);
    const warm=await page.waitForFunction(()=>{
      const v=document.querySelector('video[aria-hidden=true]');
      return v&&v.readyState>=2&&v;
    });
    assert(await warm.evaluate(v=>v.muted&&v.paused));
    await page.evaluate(()=>{window.armed=true;});
    if(mode==='manual')await page.locator('#btnNext').evaluate(b=>b.click());
    else await video.evaluate(v=>{v.currentTime=v.duration-.25;});
    await page.waitForFunction(()=>window.__hg.state.epIdx===1&&!window.__hg.state.epSwitching);
    if(mode==='new'||mode==='strict'){
      await page.waitForFunction(()=>window.denied>0);
      assert.equal(await video.evaluate(v=>v.muted),false,'禁止有声自动播放时不应强制静音');
      assert(await video.evaluate(v=>v===window.original),'复用前一集有声播放的节点');
      if(mode==='strict'){
        await page.waitForFunction(()=>window.denied===2);
        await page.waitForTimeout(350);
        assert(await video.evaluate(v=>v.paused&&!v.muted&&v.currentTime<.1));
        await page.evaluate(()=>{window.armed=false;});
        await page.tap('#btnCenterPlay');
      }
    }else assert(await warm.evaluate(v=>v===document.getElementById('video')));
    await ready(quality?720:1080);
    assert.deepEqual(await video.evaluate(v=>[v.muted,v.volume,v.playbackRate]),[mode==='mute',.35,1.25]);
    if(mode!=='mute'){
      const peak=await video.evaluate(async v=>{
        const ctx=new AudioContext();
        const sample=ctx.createAnalyser();
        const stream=v.captureStream();
        try {
          ctx.createMediaStreamSource(stream).connect(sample);
          await ctx.resume();
          const data=new Float32Array(sample.fftSize);
          for(let i=0;i<25;i++){
            await new Promise(r=>setTimeout(r,60));
            sample.getFloatTimeDomainData(data);
            const peak=Math.max(...data);
            if(peak>.001)return peak;
          }
          return 0;
        }finally{stream.getTracks().forEach(track=>track.stop());await ctx.close();}
      });
      assert(peak>.001,'第二集应有非零音频采样');
    }
    if(mode==='new'){
      // 再次播放同一对剧集，已确认节点受限的会话不应反复触发拒绝或多次切集。
      await page.locator('#btnPrev').evaluate(b=>b.click());
      await page.waitForFunction(()=>window.__hg.state.epIdx===0&&!window.__hg.state.epSwitching);
      await ready(quality?720:1080);
      await video.evaluate(v=>{v.currentTime=v.duration-1.8;});
      await page.waitForFunction(()=>window.__hg.state.epIdx===1&&!window.__hg.state.epSwitching);
      await ready(quality?720:1080);
      assert(await video.evaluate(v=>v===window.original&&!v.muted&&window.denied===1));
    }
    assert.deepEqual(errors,[]);
    console.log('PASS',mode,quality?'720P':'MP4',mode==='mute'?'保留主动静音':'有声轨且采样非零');
  }finally{await page.close();}
}
try {
  browser=await chromium.launch({...(process.env.CHROME_PATH?{executablePath:process.env.CHROME_PATH}:{channel:'chrome'}),args:['--mute-audio']});
  for(const mode of ['new','strict','normal','manual','mute'])await check(mode,false);
  for(const mode of ['new','strict','normal'])await check(mode,true);
}finally{await browser?.close();await close();}
