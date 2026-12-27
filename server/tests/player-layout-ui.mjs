// node server/tests/player-layout-ui.mjs。合成视频和临时片库，验证控件几何位置与触摸交互。
import {chromium} from 'playwright-core';
import assert from 'node:assert/strict';
import {localQualityFixture} from './quality-fixture.mjs';

const {base,close}=await localQualityFixture();
let browser;
try {
  browser=await chromium.launch({channel:'chrome',args:['--mute-audio']});
  const p=await browser.newPage({viewport:{width:390,height:844},isMobile:true,hasTouch:true,serviceWorkers:'block'});
  const errors=[];
  p.on('pageerror',e=>errors.push(e.message));
  p.setDefaultTimeout(10000);
  const cdp=await p.context().newCDPSession(p);
  const touch=(type,...touchPoints)=>cdp.send('Input.dispatchTouchEvent',{type,touchPoints});
  const visible=sel=>p.locator(sel).isVisible();
  const snap=async name=>{if(process.env.LAYOUT_SHOTS)await p.screenshot({path:process.env.LAYOUT_SHOTS+'/'+name+'.png'})};
  const until=fn=>p.waitForFunction(fn);
  await p.addInitScript(()=>localStorage.setItem('hg_rate_v1','1.25'));
  await p.goto(base+'/?token=test-only&debug=1#offline');
  await p.locator('.of-grid .of-cover').first().tap();
  await until(()=>document.querySelector('#video').currentTime>0);
  await p.locator('.player-inner.ui-idle').waitFor();
  await touch('touchStart',{x:155,y:345});
  await until(()=>document.getElementById('video').playbackRate===2);
  assert(await visible('#pHud #pHoldRate'));
  assert(!await visible('#pHudEp'));
  assert(await visible('#pHudTime'));
  const rect=await p.locator('#pHoldRate').boundingBox();
  assert(rect.width<48 && rect.height<=22 && rect.y>790 && rect.x>195);
  await snap('hold');
  await touch('touchEnd');
  await p.waitForTimeout(300);
  assert(await visible('#pHudEp') && !await visible('#pHoldRate'));
  assert.deepEqual(await p.locator('video#video').evaluate(v=>[v.paused,v.playbackRate,v.controls]),[false,1.25,false]);
  await p.touchscreen.tap(140,350);
  await p.locator('.player-inner:not(.ui-idle)').waitFor();
  await touch('touchStart',{x:151,y:339});
  await until(()=>document.getElementById('video').playbackRate===2);
  assert.equal(await p.textContent('#btnRate'),'2×');
  assert(!await visible('#pHoldRate'));
  await touch('touchEnd');
  await p.waitForTimeout(300);
  assert(!await p.locator('#video').evaluate(v=>v.paused));
  console.log('PASS 长按仅在既有时间角标或倍速按钮显示，松手恢复 1.25×，不暂停');
  await p.locator('#video').evaluate(v=>v.pause());
  await p.waitForTimeout(280);
  const measure=()=>p.evaluate(()=>{
    const ids=['btnPrev','btnPlayToggle','btnNext','btnSeekBack','btnSeekForward','btnMute','btnRate','btnQuality','btnEpisodes','btnAutoNext','btnFull'];
    return ids.map(id=>{const r=document.getElementById(id).getBoundingClientRect();return {id,x:r.left,y:r.top,w:r.width,end:r.right}}).filter(i=>i.w>0&&document.getElementById(i.id).closest('.p-bar'));
  });
  const checkMenu=async id=>{
    const r=await p.locator('#'+id).boundingBox();
    const {width,height}=p.viewportSize();
    assert(r&&r.x>=0&&r.y>=0&&r.x+r.width<=width+1&&r.y+r.height<=height+1,JSON.stringify(r));
  };
  for (const [width,height] of [[320,568],[360,780],[375,812],[390,844],[471,844],[568,320],[720,390],[844,390],[1024,768],[1120,840]]){
    await p.setViewportSize({width,height});
    await p.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
    const skips=await p.evaluate(()=>['btnSeekBack','pProgress','btnSeekForward'].map(id=>{
      const el=document.getElementById(id),r=el.getBoundingClientRect();
      return {x:r.x,y:r.y+r.height/2,w:r.width,end:r.right,track:!!el.closest('.p-timeline')};
    }));
    assert(skips[0].w>=43.9&&skips[2].w>=43.9&&skips[1].w>=76,JSON.stringify(skips));
    if(width<=940)assert(skips.every(b=>b.track&&Math.abs(b.y-skips[1].y)<1)&&
      skips[0].end<=skips[1].x&&skips[1].end<=skips[2].x,JSON.stringify(skips));
    if(width===360||width===1120){
      const time=async n=>{
        const now=await p.locator('#video').evaluate(v=>v.currentTime);
        assert(Math.abs(now-n)<.12,now+' 预期 '+n);
      };
      await p.evaluate(()=>{document.querySelector('#video').currentTime=1;});
      await p.tap('#btnSeekForward');await time(16);
      await p.tap('#btnSeekBack');await time(1);
      await p.keyboard.press('ArrowLeft');await time(0);
      await p.keyboard.press('ArrowRight');await time(15);
      await p.tap('#btnSeekForward');await time(await p.locator('#video').evaluate(v=>v.duration-.2));
      await p.evaluate(()=>{document.querySelector('#video').currentTime=1;});
      await snap('skip-'+width);
    }
    const icons=await p.locator('.p-skip svg').evaluateAll(els=>els.map(el=>{
      const icon=el.getBoundingClientRect(),area=el.parentElement.getBoundingClientRect();
      return icon.width===25&&icon.height===25&&area.width>=44&&area.height>=44;
    }));
    assert.deepEqual(icons,[true,true],width+' 的 15 秒图标和热区');
    const original=await measure();
    assert.equal(original[0].x>=0 && original.at(-1).end<=width,true,JSON.stringify(original));
    for(let i=1;i<original.length;i++){
      assert(original[i-1].end<=original[i].x+.1,JSON.stringify(original));
      assert(Math.abs(original[0].y-original[i].y)<1,JSON.stringify(original));
    }
    await p.tap('#btnQuality');await checkMenu('qualityMenu');
    if([320,390,844,1120].includes(width))await snap('quality-'+width);
    await p.tap('#btnQuality');await p.tap('#btnRate');await checkMenu('rateMenu');await p.tap('#btnRate');
    const saved=await p.evaluate(()=>{
      const ids=['btnRate','btnQuality','btnFull'];
      const original=ids.map(id=>document.getElementById(id).innerHTML);
      document.querySelector('#btnRate').textContent='0.75×';
      document.querySelector('#btnQuality').textContent='1080P';
      document.querySelector('#btnFull').lastChild.textContent='退出全屏';
      return original;
    });
    assert.deepEqual(await measure(),original);
    assert(await p.evaluate(()=>['btnQuality','btnRate','btnFull'].every(id=>{
      const b=document.getElementById(id);return b.scrollWidth<=b.clientWidth+1;
    })),String(width));
    await p.evaluate(values=>['btnRate','btnQuality','btnFull'].forEach((id,i)=>document.getElementById(id).innerHTML=values[i]),saved);
    if([390,844,1120].includes(width))await snap('controls-'+width);
  }
  console.log('PASS 10 种窗口下按钮不重叠、不跳位，倍速与画质菜单都在屏幕内');
  await p.setViewportSize({width:390,height:844});
  await p.evaluate(()=>{
    const box=document.querySelector('.player-inner');
    Object.defineProperties(box,{requestFullscreen:{value:undefined},webkitRequestFullscreen:{value:undefined}});
    window.nativeRequests=0;
    document.querySelector('#video').webkitEnterFullscreen=()=>window.nativeRequests++;
  });
  await p.mouse.dblclick(147,275,{delay:35});
  assert.equal(await p.evaluate(()=>window.nativeRequests),0);
  await p.tap('#btnFull');
  assert.equal(await p.evaluate(()=>window.nativeRequests),1);
  assert.deepEqual(errors,[]);
  console.log('PASS 模拟只有视频原生全屏的设备，双击不进入，主动点击全屏仍可用');
} finally {
  await browser?.close();
  await close();
}
