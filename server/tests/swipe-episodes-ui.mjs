// node server/tests/swipe-episodes-ui.mjs。Chrome 实际触摸事件、合成视频和隔离的本地片库。
import assert from 'node:assert/strict';
import {chromium} from 'playwright-core';
import {localQualityFixture} from './quality-fixture.mjs';

const {base,close}=await localQualityFixture();
let browser;
try {
  browser=await chromium.launch({
    ...(process.env.CHROME_PATH?{executablePath:process.env.CHROME_PATH}:{channel:'chrome'}),
    args:['--mute-audio']
  });
  const page=await browser.newPage({
    viewport:{width:390,height:844},isMobile:true,hasTouch:true,serviceWorkers:'block'
  });
  const errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  page.setDefaultTimeout(10000);
  const cdp=await page.context().newCDPSession(page);
  const touch=(type,...touchPoints)=>cdp.send('Input.dispatchTouchEvent',{type,touchPoints});
  async function drag(x,y,dx,dy,hold=false) {
    await touch('touchStart',{x,y});
    if(hold)await page.waitForFunction(()=>document.querySelector('#video').playbackRate===2);
    for(let i=1;i<=5;i++)await touch('touchMove',{x:x+dx*i/5,y:y+dy*i/5});
    await touch('touchEnd');
  }
  const up=()=>drag(132,530,8,-215);
  const down=()=>drag(150,290,6,210);
  const tap=()=>page.touchscreen.tap(143,350);
  const video=page.locator('#video');
  const idle=()=>page.waitForSelector('.player-inner.ui-idle');
  const shown=()=>page.waitForSelector('.player-inner:not(.ui-idle)');
  const playing=(index,width=1080)=>page.waitForFunction(({index,width})=>{
    const v=document.querySelector('#video'), s=window.__hg.state;
    return s.epIdx===index&&!s.epSwitching&&!s.switching&&!v.paused&&!v.seeking&&
      v.videoWidth===width&&v.readyState>=2&&v.currentTime>0;
  },{index,width});
  const playback=()=>video.evaluate(v=>[window.__hg.state.epIdx,v.paused,v.muted,v.playbackRate,
    document.querySelector('.player-inner').classList.contains('ui-idle')]);
  await page.addInitScript(()=>{
    localStorage.setItem('hg_autonext','0');
    localStorage.setItem('hg_rate_v1','1.25');
  });
  await page.goto(base+'/?token=test-only&debug=1#offline');
  await page.locator('.of-grid .of-cover').first().tap();
  await playing(0);
  await idle();
  const first=await video.elementHandle();
  const clear=()=>page.waitForFunction(()=>!document.querySelector('.p-swipe-track') &&
    !document.querySelector('#pStage').classList.contains('swipe-entering') &&
    getComputedStyle(document.querySelector('#video')).transform==='none');
  const offset=()=>video.evaluate(v=>new DOMMatrixReadOnly(getComputedStyle(v).transform).m42);
  const follows=delta=>page.waitForFunction(delta=>
    new DOMMatrixReadOnly(getComputedStyle(document.querySelector('#video')).transform).m42===delta,delta);
  const card=page.locator('.p-swipe-panel');
  const move=y=>touch('touchMove',{x:158,y});
  const press=()=>touch('touchStart',{x:158,y:480});
  await press();
  await move(610);await card.waitFor();
  assert((await offset())>0 && (await offset())<42);
  await touch('touchEnd');await clear();
  await press();
  await move(400);
  await follows(-80);
  const nextFrame=card.locator('canvas');
  await nextFrame.waitFor({state:'visible'});
  assert(await nextFrame.evaluate(c=>{
    // 预览现在按舞台画幅绘制，分辨率随设备变化。核对真实像素和可见边缘。
    const stage=document.querySelector('#pStage');
    const ctx=c.getContext('2d');
    return c.width===stage.clientWidth && c.height===stage.clientHeight &&
      [5,c.height/2].every(y=>{
        const [r,g,b]=ctx.getImageData(c.width/2,y,1,1).data;
        return r<30 && g>90 && b>90;
      });
  }));
  console.log('PASS 关闭连播后，松手前已显示本地下一集真实画面');
  assert.equal(await card.evaluate(p=>p.classList.contains('ready')),false);
  await move(330);
  await follows(-150);
  assert.equal(await card.evaluate(p=>p.classList.contains('ready')),true);
  assert.equal((await playback())[0],0);
  await move(368);await follows(-112);                           // 已越过阈值再拉回，112px 不足 16%
  assert.equal(await card.evaluate(p=>p.classList.contains('ready')),false);
  await touch('touchEnd');
  assert(await offset()<0);                 // 回弹期间并非瞬移
  await clear();
  await press();await move(273);await touch('touchCancel');await clear();
  assert.deepEqual(await playback(),[0,false,false,1.25,true]);
  console.log('PASS 逐帧跟手、首集阻尼、越过阈值后拉回、回弹与系统取消');
  await down();                            // 第 1 集下滑
  await drag(165,415,0,-26);              // 未达到切集距离
  const seekHint=page.locator('#pSeekHint');
  const time=()=>video.evaluate(v=>v.currentTime);
  const settled=()=>page.waitForFunction(()=>!document.querySelector('#video').seeking&&document.querySelector('#video').readyState>=2);
  const before=await time();
  await touch('touchStart',{x:100,y:400});
  await touch('touchMove',{x:295,y:374});
  await seekHint.waitFor();
  assert.match(await seekHint.textContent(),/\+10 秒/);
  assert((await time())-before<1.5);
  await touch('touchEnd');await settled();
  assert((await time())-before>9.6);
  await drag(295,400,-195,10);await settled();
  assert(Math.abs(await time()-before)<1.5);
  assert.equal(await seekHint.isVisible(),false);
  console.log('PASS 横滑预览，松手快进和后退，隐藏控制栏保持不变');
  await drag(140,526,5,-210,true);        // 已触发长按，随后移动
  await page.waitForTimeout(360);         // 覆盖延迟单击
  assert.deepEqual(await playback(),[0,false,false,1.25,true]);
  assert(await first.evaluate(v=>v===document.querySelector('#video')&&v.currentTime>2));
  console.log('PASS 首集、短滑、横滑、长按 2× 后移动均未切集、暂停或唤醒');

  await tap();await shown();await page.waitForTimeout(360);
  assert.deepEqual(await playback(),[0,false,false,1.25,false]);
  await tap();await page.waitForFunction(()=>document.querySelector('#video').paused);
  assert.equal(await page.getAttribute('#btnAutoNext','aria-pressed'),'false');
  const pos=await time();
  await touch('touchStart',{x:100,y:400});await touch('touchMove',{x:190,y:395});
  await seekHint.waitFor();await touch('touchCancel');await seekHint.waitFor({state:'hidden'});
  assert.equal(await time(),pos);
  await page.setViewportSize({width:844,height:390});
  await drag(150,135,190,3);await settled();
  assert(Math.abs(await time()-pos-20*190/844)<.25);
  assert((await playback())[1]);
  await drag(340,135,-190,0);await settled();
  await page.setViewportSize({width:390,height:844});
  assert(Math.abs(await time()-pos)<.25);
  const pausedAt=await video.evaluate(v=>v.currentTime);
  console.log('PASS 暂停状态竖屏拖动取消、横屏前后调进度均保持暂停');
  assert(pausedAt>3 && pausedAt<18);
  await up();
  assert.equal(await page.locator('#pStage.swipe-entering').count(),1);
  await playing(1);await clear();
  await up();                              // 末集上滑
  await page.waitForTimeout(350);
  assert.deepEqual(await playback(),[1,false,false,1.25,false]);
  const secondAt=await video.evaluate(v=>v.currentTime);
  assert(secondAt>0 && secondAt<3);
  await page.emulateMedia({reducedMotion:'reduce'});
  await press();await move(655);
  assert.equal(await card.count(),0);
  assert.equal(await offset(),0);
  await touch('touchEnd');await playing(0);
  const returnedAt=await video.evaluate(v=>v.currentTime);
  assert(returnedAt>=pausedAt-.1 && returnedAt<=pausedAt+1);
  assert.deepEqual(await page.evaluate(()=>JSON.parse(localStorage.getItem('hg_watch_v1')||'[]')),[]);
  console.log('PASS 暂停后切集再滑回保持原位置，短暂观看不写入历史');
  await page.emulateMedia({reducedMotion:'no-preference'});
  assert.equal(await page.getAttribute('#btnAutoNext','aria-pressed'),'false');
  console.log('PASS 轻点唤醒、再点暂停、暂停时上滑、末集边界、下滑及关闭自动连播');

  const r=await page.locator('#pProgress').boundingBox();
  await drag(r.x+r.width*.2,r.y+r.height/2,r.width*.27,-180);
  await page.waitForFunction(()=>document.querySelector('#video').currentTime>=9);
  assert.equal((await playback())[0],0);
  await page.tap('#btnEpisodes');
  const panel=await page.locator('#pEpisodePanel.open').boundingBox();
  await drag(panel.x+panel.width/2,panel.y+panel.height*.85,0,-panel.height*.66);
  await page.waitForTimeout(300);
  assert.equal((await playback())[0],0);
  await page.tap('#btnEpClose');
  console.log('PASS 拖动进度条与滚动选集抽屉不切集');

  await page.tap('#btnAutoNext');
  await page.tap('#btnQuality');
  await page.tap('#qualityMenu button[data-quality="720"]');
  await playing(0,720);
  await video.evaluate(v=>{v.currentTime=7;});
  const warmed=await page.waitForFunction(()=>{
    const v=document.querySelector('video[aria-hidden=true]');
    return v?.readyState>=2&&v.videoWidth===720&&v;
  });
  await idle();
  await press();await move(285);await follows(-195);
  assert.equal(await card.locator('canvas').count(),1);
  assert.equal((await playback())[0],0);
  const firstAt=await video.evaluate(v=>v.currentTime);
  await touch('touchEnd');await playing(1,720);await clear();
  assert(await video.evaluate((v,at)=>v.currentTime>=at-.05 && v.currentTime<at+2,secondAt));
  assert(await warmed.evaluate(v=>v===document.getElementById('video')));
  assert.deepEqual(await playback(),[1,false,false,1.25,true]);
  await down();await playing(0,720);await clear();
  await page.waitForTimeout(350);
  assert.deepEqual(await playback(),[0,false,false,1.25,true]);
  assert(await video.evaluate((v,at)=>v.currentTime>=at-.1 && v.currentTime<at+2,firstAt));
  console.log('PASS 连续往返、前 3 秒位置和 720P 预载换集均保留各自位置');
  assert.deepEqual(errors,[]);
  console.log('PASS 720P 上下滑复用预载、保留声音、倍速及控制栏隐藏状态');
}finally{await browser?.close();await close();}
