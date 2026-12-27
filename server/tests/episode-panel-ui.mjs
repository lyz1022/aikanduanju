// node server/tests/episode-panel-ui.mjs — 本机临时片库，验证选集面板和播放区域。
import {chromium} from 'playwright-core';
import assert from 'node:assert/strict';
import {localQualityFixture} from './quality-fixture.mjs';

const {base,close}=await localQualityFixture();
let browser;
try {
  browser=await chromium.launch({channel:'chrome',args:['--mute-audio']});
  const p=await browser.newPage({viewport:{width:390,height:844},isMobile:true,hasTouch:true});
  const errors=[];
  p.on('pageerror',e=>errors.push(e.message));
  p.setDefaultTimeout(8000);
  const el=sel=>p.locator(sel);
  const tap=sel=>el(sel).tap();
  const open=async()=>{
    await tap('#btnEpisodes');
    await el('#pEpisodePanel.open').waitFor();
    await el('#pEpisodePanel').evaluate(panel=>Promise.all(panel.getAnimations().map(a=>a.finished)));
  };
  const playing=()=>el('#video').evaluate(v=>[v.currentTime,v.paused,v.currentSrc]);
  await p.goto(base+'/?token=test-only&debug=1#offline');
  await tap('.of-grid .of-cover >> nth=0');
  await p.waitForFunction(()=>document.getElementById('video').currentTime>0);
  // 仅比较 video 外框无法发现 object-position 改动导致的画面位移。
  const videoLayout=()=>el('#video').evaluate(v=>{
    const {x,y,width,height}=v.getBoundingClientRect(),style=getComputedStyle(v);
    return {x,y,width,height,fit:style.objectFit,position:style.objectPosition,transform:style.transform};
  });
  const original=await videoLayout();
  const start=await playing();
  await open();
  assert.deepEqual(await videoLayout(),original);
  const small=await el('#pEpisodePanel').boundingBox();
  assert(small.height<175);
  const cdp=await p.context().newCDPSession(p);
  await cdp.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x:165,y:320}]});
  await p.waitForFunction(()=>document.getElementById('video').playbackRate===2);
  assert(await el('#pHoldRate').isVisible());
  assert((await el('#pHoldRate').boundingBox()).y<small.y-12);
  await cdp.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
  assert(await el('#pEpisodePanel.open').isVisible());
  await p.touchscreen.tap(186,250);
  await p.waitForTimeout(350);
  assert(!await el('#pEpisodePanel').isVisible());
  assert.deepEqual(await videoLayout(),original);
  const after=await playing();
  assert(after[0]>start[0]&&!after[1]&&after[2]===start[2]);
  await open();
  await tap('#pEpList .current');
  await p.waitForTimeout(300);
  assert((await playing())[0]>after[0]);
  console.log('PASS 短列表按需收紧。轻点面板外或当前集收起，不暂停、不重置进度');
  await open();
  await tap('#pEpList .p-epbtn:not(.current) >> nth=0');
  await p.waitForFunction(src=>{
    const v=document.querySelector('#video');
    return v.currentSrc!==src && !v.paused && v.currentTime>0;
  },start[2]);
  assert(!await el('#pEpisodePanel').isVisible());
  console.log('PASS 切换另一集后继续播放');
  // 保留当前集并扩展前后列表，验证几百集时的滚动和旋转。
  await p.evaluate(()=>{
    const s=window.__hg.state,line=s.detail.lines[s.line],ep=line.episodes[s.epIdx];
    line.episodes=Array.from({length:606},(_,i)=>({...ep,name:'第'+(i+1)+'集',number:i+1}));
    window.__hg.playEpisode(s.line,451,0,false);
  });
  await p.waitForFunction(()=>window.__hg.state.epIdx===451 && !document.querySelector('#video').paused);
  await open();
  assert.deepEqual(await videoLayout(),original);
  assert.match(await el('#pEpList .current').innerText(),/452/);
  for(const [width,height,docked] of [[390,844,false],[844,390,true],[560,320,true],[568,320,true],[700,1000,true],
    [768,1024,true],[820,1180,true],[1024,768,true],[1194,834,true],[1366,1024,true],[1920,1080,true],
    [320,568,false],[430,932,false]]){
    await p.setViewportSize({width,height});
    await p.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r()))));
    const info=await p.evaluate(()=>{
      const rect=sel=>document.querySelector(sel).getBoundingClientRect();
      const d=rect('#pEpisodePanel'),v=rect('#video'),list=rect('#pEpList'),c=rect('#pEpList .current');
      const btns=['btnPrev','btnPlayToggle','btnNext','btnSeekBack','btnSeekForward','btnMute','btnRate','btnQuality','btnEpisodes','btnAutoNext','btnFull']
        .map(id=>rect('#'+id)).filter(b=>b.width>0);
      return {x:d.x,y:d.y,h:d.height,w:d.width,end:v.right,fit:getComputedStyle(document.querySelector('#video')).objectFit,
        bg:getComputedStyle(document.querySelector('#pEpisodePanel')).backgroundImage,
        centered:c.top>=list.top-1&&c.bottom<=list.bottom+1,
        controls:btns.every((b,i)=>b.x>=0 && b.right<=v.right+.1 && (!i||btns[i-1].right<=b.x+.1))};
    });
    const msg=width+' '+JSON.stringify(info);
    assert.equal(info.fit,'contain');
    assert(info.centered,msg);
    if(docked)assert(info.x>=width*.60&&Math.abs(info.end-info.x)<1&&info.h===height&&info.controls,msg);
    else assert(info.end===width&&info.w===width&&info.h<=height*.36+1&&info.y+info.h===height&&info.bg.includes('gradient'),msg);
    if(!docked)assert.deepEqual(await videoLayout(),{...original,width,height});
    if(width===844){
      await tap('#btnQuality');
      await p.keyboard.press('Escape');
      assert(await el('#pEpisodePanel.open').isVisible() && !await el('#qualityMenu').isVisible());
      await tap('#btnQuality');
    }
    if(width===560)assert(!await el('#qualityMenu').isVisible());
    if(process.env.LAYOUT_SHOTS && [390,568,768,1024,1366].includes(width))
      await p.screenshot({path:process.env.LAYOUT_SHOTS+'/episodes-'+width+'.png'});
  }
  await tap('#btnEpClose');
  assert.equal((await el('#video').boundingBox()).width,430);
  assert(!(await playing())[1]);
  assert.deepEqual(errors,[]);
  console.log('PASS 13 种尺寸、606 集旋转定位、分栏无重叠、关闭后还原画幅');
} finally {
  await browser?.close();
  await close();
}
