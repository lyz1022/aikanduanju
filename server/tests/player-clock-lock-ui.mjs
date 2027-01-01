// node server/tests/player-clock-lock-ui.mjs [--webkit]
// 本机临时片库及合成视频。仅模拟全屏和方向接口，播放、时钟、控件及退出均走实际网页。
import assert from 'node:assert/strict';
import {chromium,webkit} from 'playwright-core';
import {localQualityFixture} from './quality-fixture.mjs';

const engine=process.argv.includes('--webkit')?webkit:chromium;
const {base,close}=await localQualityFixture();
let browser;

function mockScreen(){
  document.addEventListener('loadstart',e=>{if(e.target.id==='video')e.target.muted=true;},true);
  const test=window.orientationTest={mode:'success',calls:[],unlocks:0,held:null,direction:innerWidth>innerHeight?'landscape':'portrait'};
  let full=null;
  function change(next){
    full=next;
    document.dispatchEvent(new Event('fullscreenchange'));
  }
  Object.defineProperties(document,{
    fullscreenElement:{get:()=>full},
    exitFullscreen:{value:async()=>change(null)}
  });
  Object.defineProperty(Element.prototype,'requestFullscreen',{value:async function(){change(this);}});
  test.native=()=>change(document.getElementById('video'));
  const orientation=new EventTarget();
  test.rotate=direction=>{
    test.direction=direction;
    if(test.mode==='legacy')window.dispatchEvent(new Event('orientationchange'));
    else orientation.dispatchEvent(new Event('change'));
  };
  Object.defineProperties(orientation,{
    type:{get:()=>test.direction+'-primary'},
    angle:{get:()=>test.staleAngle??(test.direction==='landscape'?90:0)},
    lock:{get:()=>test.mode==='unsupported'?undefined:async direction=>{
      test.calls.push(direction);
      if(test.mode==='denied')throw new DOMException('Testing rejection','NotAllowedError');
      if(test.mode==='axisOnly'&&direction.includes('-'))throw new TypeError('Invalid orientation');
      if(test.mode==='pending')await new Promise(resolve=>{test.finish=resolve;});
      test.held=direction;
    }},
    unlock:{value:()=>{
      if(test.failUnlock)throw new DOMException('Testing unlock','SecurityError');
      test.held=null;test.unlocks++;
    }}
  });
  Object.defineProperty(screen,'orientation',{get:()=>['legacy','event','oldLock','oldDenied','oldNoUnlock'].includes(test.mode)?undefined:orientation});
  Object.defineProperty(screen,'lockOrientation',{get:()=>test.mode.startsWith('old')?direction=>{
    test.calls.push('old:'+direction);
    if(test.mode==='oldDenied')return false;
    test.held=direction;
    return true;
  }:undefined});
  Object.defineProperty(screen,'unlockOrientation',{get:()=>test.mode!=='oldNoUnlock'?()=>{
    test.held=null;test.unlocks++;
  }:undefined});
  Object.defineProperty(window,'orientation',{get:()=>test.mode==='event'?undefined:test.legacyAngle??orientation.angle});
  test.early=()=>{
    orientation.dispatchEvent(new Event('change'));
    window.dispatchEvent(new Event('orientationchange'));
  };
  test.background=hidden=>{
    Object.defineProperty(document,'hidden',{get:()=>hidden,configurable:true});
    document.dispatchEvent(new Event('visibilitychange'));
  };
}

async function check(profile,sizes){
  const touch=profile!=='桌面';
  const [width,height]=sizes[0];
  const page=await browser.newPage({viewport:{width,height},hasTouch:touch,isMobile:touch,timezoneId:'Asia/Shanghai',serviceWorkers:'block'});
  try{
    const errors=[];
    page.setDefaultTimeout(7000);
    page.on('pageerror',e=>errors.push(e.message));
    await page.route('**/*',r=>new URL(r.request().url()).origin===base?r.continue():r.abort());
    await page.addInitScript(mockScreen);
    // 跨越 09:59 → 10:00，使用浏览器本地时间，避免依赖运行主机的时间和时区。
    await page.clock.install({time:new Date('2026-12-31T09:59:03+08:00')});
    const click=sel=>touch?page.tap(sel):page.click(sel);
    const clock=page.locator('#playerClock'),lock=page.locator('#btnOrientationLock'),full=page.locator('#btnFull');
    const visible=()=>page.waitForFunction(()=>{
      const clock=document.getElementById('playerClock');
      if(!clock?.getClientRects().length)return false;
      for(let e=clock;e;e=e.parentElement)if(+getComputedStyle(e).opacity<.95||getComputedStyle(e).visibility==='hidden')return false;
      return true;
    });
    const pressed=async value=>{
      await page.waitForFunction(value=>document.getElementById('btnOrientationLock')?.getAttribute('aria-pressed')===String(value),value);
    };
    const status=()=>page.evaluate(()=>{
      const {held,calls,unlocks}=window.orientationTest;
      return {held,calls,unlocks};
    });
    const mode=value=>page.evaluate(value=>{window.orientationTest.mode=value;},value);
    const idle=async()=>{
      await lock.waitFor({state:'hidden'});await pressed(false);
      assert.equal((await status()).held,null,'退出后还保留了屏幕方向锁');
    };
    const layout=async(shown=false)=>{
      await visible();
      const boxes=await page.evaluate(()=>{
        const ids=['pTitle','pMeta','playerClock','btnClosePlayer','btnOrientationLock','resBadge'];
        return ids.flatMap(id=>{
          const e=document.getElementById(id),r=e.getBoundingClientRect();
          if(!r.width||!r.height||getComputedStyle(e).visibility==='hidden')return [];
          return [{id,left:r.left,top:r.top,right:r.right,bottom:r.bottom}];
        });
      });
      const {width,height}=page.viewportSize(),ctx=JSON.stringify({profile,width,height,boxes});
      for(const id of ['playerClock','pTitle','btnClosePlayer'])assert(boxes.some(b=>b.id===id),ctx);
      assert.equal(boxes.some(b=>b.id==='btnOrientationLock'),shown,ctx);
      for(const [i,b] of boxes.entries()){
        assert(b.left>=-1&&b.right<=width+1&&b.top>=-1&&b.bottom<=height+1,ctx);
        if(b.id==='btnOrientationLock')assert(b.right-b.left>=44&&b.bottom-b.top>=44&&b.right<=width-11.9,ctx);
        if(b.id==='pTitle')assert(b.right-b.left>=70,ctx);
        for(const a of boxes.slice(0,i))assert(a.right<=b.left+.5||b.right<=a.left+.5||a.bottom<=b.top+.5||b.bottom<=a.top+.5,ctx);
      }
      assert(await clock.evaluate(e=>e.scrollWidth<=e.clientWidth+1),'时间显示不完整');
      assert(await page.locator('#pTitle').evaluate(e=>e.getBoundingClientRect().height<=parseFloat(getComputedStyle(e).lineHeight)*2+1),'长标题最多两行');
      return boxes;
    };
    const signal=()=>page.evaluate(()=>window.orientationTest.rotate(innerWidth>innerHeight?'landscape':'portrait'));
    const resize=async(width,height)=>{
      await page.setViewportSize({width,height});
      await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
    };
    const noOffer=async label=>{
      await page.clock.fastForward(450);
      assert(!await lock.isVisible(),label);
      await pressed(false);
    };
    const rotate=async(w,h)=>{
      await resize(w,h);await signal();
      await lock.waitFor();
      await pressed(false);
    };
    const enter=async(w,h)=>{
      // 先在非全屏下建立反向基准。只有进入网页全屏后的真实旋转可以弹出快捷键。
      await resize(h,w);await signal();await noOffer('非全屏旋转不显示方向锁');
      await click('#btnFull');
      assert.equal(await full.getAttribute('aria-label'),'退出全屏');
      await noOffer('刚进入全屏不显示方向锁');
      await signal();await noOffer('相同方向的重复事件不显示方向锁');
      await resize(w,h);await noOffer('仅调整窗口宽高比不显示方向锁');
      await signal();await lock.waitFor();await pressed(false);
    };
    const notice=async pattern=>{
      const note=page.locator('#orientationNotice');
      await note.waitFor();
      assert.match(await note.innerText(),pattern);
      assert(await note.evaluate(e=>document.fullscreenElement?.contains(e)),'方向提示应在全屏可见范围内');
    };

    await page.goto(base+'/?token=test-only&debug=1#offline');
    await page.locator('.of-grid .of-cover').first().click();
    await page.waitForFunction(()=>document.getElementById('video').currentTime>0);
    await visible();
    assert.equal((await clock.innerText()).trim(),'09:59');
    await idle();
    const fade=async()=>{
      await page.clock.fastForward(3200);
      await page.waitForFunction(()=>{
        const clock=document.getElementById('playerClock');
        if(!document.querySelector('.player-inner.ui-idle'))return false;
        for(let e=clock;e;e=e.parentElement){
          const css=getComputedStyle(e);
          if(css.display==='none'||+css.opacity<.05||css.visibility==='hidden')return true;
        }
        return false;
      });
    };
    await fade();
    await page.evaluate(()=>{
      document.getElementById('video').pause();
      document.getElementById('pTitle').textContent='春日长歌，山海之间再相遇，愿与君共赴此生'.repeat(5);
    });
    await visible();
    const before=await layout();
    await page.clock.fastForward(61000);
    await page.waitForFunction(()=>document.getElementById('playerClock').textContent.trim()==='10:00');
    assert.deepEqual(await layout(),before,'跨小时后时钟挤动标题或相邻控件');
    await page.locator('#pTitle').evaluate(e=>{e.textContent='春日长歌，山海之间再相遇，愿与君共赴此生';});
    let position;
    if(profile==='手机'){
      const label=async text=>{
        await page.clock.runFor(750);
        assert(await lock.isVisible(),text+' 应在下一次转向后出现');
        assert.equal(await lock.getAttribute('aria-label'),text);
      };
      await enter(height,width);
      await page.clock.fastForward(4300);
      await noOffer('首次未操作，提示已收起');
      // 第二次事件先到，角度和方向晚几帧返回，浏览器没有再发 change。
      await page.evaluate(()=>window.orientationTest.early());
      await page.clock.runFor(100);
      await resize(width,height);
      await page.evaluate(()=>{window.orientationTest.direction='portrait';});
      await label('锁定竖屏');
      await page.clock.fastForward(3450);
      await noOffer('复查不能重置四秒时限');
      // 这次只有屏幕尺寸变化通知，但方向接口值已经变了。
      await page.evaluate(()=>{window.orientationTest.direction='landscape';});
      await resize(height,width);
      await label('锁定横屏');
      await page.clock.fastForward(4200);
      // 新接口的 type 还停在横屏，旧方向角和实际布局已切换。
      await resize(width,height);
      await page.evaluate(()=>{
        window.orientationTest.legacyAngle=0;
        window.dispatchEvent(new Event('orientationchange'));
      });
      await label('锁定竖屏');
      await page.clock.fastForward(4200);
      // 横屏 type 仍未恢复，再次进入当前竖屏时需以实际画面建立基准。
      await click('#btnFull');await idle();
      await click('#btnFull');await noOffer('旧方向值不能在重入时误触发');
      await page.evaluate(()=>{window.orientationTest.legacyAngle=null;});
      await resize(height,width);
      await label('锁定横屏');
      await page.evaluate(()=>window.orientationTest.background(true));
      await resize(width,height);await signal();
      assert(!await lock.isVisible());
      await page.evaluate(()=>window.orientationTest.background(false));
      await label('锁定竖屏');
      await page.evaluate(()=>window.orientationTest.early());
      await page.evaluate(()=>document.exitFullscreen());
      await resize(height,width);
      await signal();
      await page.clock.runFor(850);
      await idle();
      // 仅上报旧转向事件的浏览器，后到的 resize 不应取消本次转向。
      await mode('event');
      await click('#btnFull');
      await page.evaluate(()=>window.dispatchEvent(new Event('orientationchange')));
      await page.clock.runFor(100);
      await resize(width,height);
      await label('锁定竖屏');
      await click('#btnFull');await idle();
      await mode('success');
      assert.deepEqual((await status()).calls,[],'提示超时或未点击时不能发出锁定请求');
      console.log('PASS',engine.name(),'忽略第一次提示，后续延迟转向、缺事件、旧角度、恢复可见和退出清理');
    }
    for(const [w,h] of sizes){
      await enter(w,h);
      await layout(true);
      if(w===width){
        await page.clock.fastForward(3400);
        assert(await lock.isVisible(),'旋转后应保留约 4 秒供操作');
        await page.clock.fastForward(900);
        await noOffer('超时后自动收起方向锁');
        await signal();await noOffer('重复旋转事件不能重新弹出');
        await rotate(h,w);await rotate(w,h);
      }
      if(process.env.ROTATION_SHOTS&&(w===390||w===844)){
        await page.screenshot({path:process.env.ROTATION_SHOTS+'/rotation-'+(w>h?'landscape':'portrait')+'.png'});
      }
      const direction=w>h?'landscape':'portrait',start=await status();
      await click('#btnOrientationLock');await pressed(true);
      assert.deepEqual((await status()).calls.slice(start.calls.length),[direction+'-primary']);
      assert.equal((await status()).held,direction+'-primary');
      assert.equal(await lock.getAttribute('data-lock-mode'),'system');
      assert.match(await lock.innerText(),/解除锁定|解锁/);
      if(w===width){
        await page.locator('#video').evaluate(v=>v.play());
        await page.waitForFunction(()=>!document.getElementById('video').paused);
        await fade();
        assert(!await lock.isVisible(),'已锁定后，控制栏收起时不应常驻解锁键');
        await page.locator('#video').evaluate(v=>v.pause());
        await visible();await lock.waitFor();await pressed(true);
        position=await page.locator('#video').evaluate(v=>v.currentTime);
      }
      await click('#btnOrientationLock');await pressed(false);
      await notice(/已解除|已解锁|已取消|已恢复/);
      assert.equal((await status()).held,null);
      assert.equal((await status()).unlocks,start.unlocks+1);
      await rotate(h,w);await rotate(w,h);
      await click('#btnOrientationLock');await pressed(true);
      await page.evaluate(()=>document.exitFullscreen());
      await idle();
      assert.equal((await status()).unlocks,start.unlocks+2);
      console.log('PASS',engine.name(),profile,w,h,'时钟、真实旋转才提示、锁定后唤起、手动解锁和退出');
    }
    for(const reason of ['denied','unsupported','legacy']){
      await mode(reason);await enter(width,height);
      const n=(await status()).calls.length;
      await click('#btnOrientationLock');
      await pressed(true);
      assert.equal(await lock.getAttribute('data-lock-mode'),'player');
      assert.match(await lock.innerText(),/画面/);
      assert.equal(await page.locator('#orientationNotice').textContent(),'');
      assert.equal((await status()).held,null);
      assert.equal((await status()).calls.length,n+Number(reason==='denied'));
      await resize(height,width);await signal();
      await page.clock.runFor(800);
      await pressed(true);
      assert.deepEqual(await page.locator('#pViewport').evaluate(e=>[e.clientWidth,e.clientHeight]),[width,height]);
      await click('#btnOrientationLock');await pressed(false);
      assert.equal(await page.locator('#pViewport').getAttribute('data-turn'),null);
      await click('#btnFull');await idle();
    }
    if(profile==='平板'){
      for(const reason of ['axisOnly','oldLock','oldDenied','oldNoUnlock']){
        await mode(reason);await enter(height,width);
        const before=await status();
        await click('#btnOrientationLock');await pressed(true);
        const active=await status(),native=['axisOnly','oldLock'].includes(reason);
        assert.deepEqual(active.calls.slice(before.calls.length),reason==='axisOnly'?
          ['landscape-primary','landscape']:reason==='oldNoUnlock'?[]:['old:landscape']);
        assert.equal(active.held,native?'landscape':null);
        assert.equal(await lock.getAttribute('data-lock-mode'),native?'system':'player');
        await click('#btnFull');await idle();
        assert.equal((await status()).unlocks,before.unlocks+Number(native));
      }
      // 浏览器先按新方向排版，两个角度接口在同一帧稍后才更新，不再派发事件。
      await mode('denied');await enter(width,height);
      await click('#btnOrientationLock');await pressed(true);
      await resize(height,width);
      const earlyTurn=await page.evaluate(async()=>{
        const test=window.orientationTest;
        test.staleAngle=0;
        test.rotate('landscape');
        test.staleAngle=null;
        return new Promise(resolve=>requestAnimationFrame(()=>resolve(document.getElementById('pViewport').dataset.turn)));
      });
      assert.equal(earlyTurn,'270','新角度就绪的第一帧就应补偿转向');
      await click('#btnFull');await idle();
      // type 已更新，两个角度值比点击锁定慢 100 毫秒。不能用过期角度当作基准。
      await mode('denied');
      await page.evaluate(()=>{window.orientationTest.staleAngle=90;});
      await enter(width,height);
      await click('#btnOrientationLock');await page.clock.runFor(100);
      await page.evaluate(()=>{window.orientationTest.staleAngle=null;});
      await page.clock.runFor(750);
      await resize(height,width);await signal();await page.clock.runFor(800);
      await pressed(true);
      const frame=page.locator('#pViewport');
      assert.equal(await frame.getAttribute('data-turn'),'270');
      // 浏览器重报相同方向，但暂时给出与横屏布局矛盾的 0°，应保留已核实的转角。
      await page.evaluate(()=>{window.orientationTest.staleAngle=0;window.orientationTest.early();});
      await page.clock.runFor(850);
      assert.equal(await frame.getAttribute('data-turn'),'270');
      await page.evaluate(()=>{window.orientationTest.staleAngle=null;});
      await click('#btnFull');await idle();
      // 浏览器拒绝原生解锁时不能假报已解除，用户仍能退出全屏。
      await mode('success');await enter(width,height);
      await click('#btnOrientationLock');await pressed(true);
      await page.evaluate(()=>{window.orientationTest.failUnlock=true;});
      await click('#btnOrientationLock');await notice(/退出全屏/);await pressed(true);
      await page.evaluate(()=>{window.orientationTest.failUnlock=false;});
      await click('#btnFull');await idle();
    }
    // 只给转向事件，没有角度就无法确定顺逆时针，不能猜测后把画面倒过来。
    await mode('event');
    await resize(height,width);await click('#btnFull');
    await page.evaluate(()=>window.dispatchEvent(new Event('orientationchange')));
    await resize(width,height);await lock.waitFor();await pressed(false);
    await click('#btnOrientationLock');await notice(/转向角度/);await pressed(false);
    await click('#btnFull');await idle();
    // 接口一直不返回也必须能用同一按钮解锁。迟到的原生成功不能覆盖手动解除。
    await mode('pending');await enter(width,height);
    await click('#btnOrientationLock');await page.clock.runFor(1300);
    await pressed(true);
    assert.equal(await lock.getAttribute('data-lock-mode'),'player');
    await click('#btnOrientationLock');
    await page.evaluate(async()=>{window.orientationTest.finish();await new Promise(requestAnimationFrame);});
    await idle();await click('#btnFull');await idle();
    // 模拟权限弹窗还没返回时用户已退出；迟到的成功也不能再次锁住窗口。
    await mode('pending');await enter(width,height);
    await click('#btnOrientationLock');
    await page.waitForFunction(()=>!!window.orientationTest.finish);
    await pressed(false);
    const attempts=(await status()).unlocks;
    await page.evaluate(()=>document.exitFullscreen());
    await idle();assert((await status()).unlocks>attempts,'未撤销进行中的方向锁定');
    await page.evaluate(async()=>{window.orientationTest.finish();await new Promise(requestAnimationFrame);});
    await idle();
    await page.evaluate(()=>window.orientationTest.native());
    await resize(height,width);await signal();
    await noOffer('系统视频全屏不显示网页方向锁');
    await page.evaluate(()=>document.exitFullscreen());
    await mode('success');await enter(width,height);
    await click('#btnOrientationLock');await pressed(true);
    const end=await page.locator('#video').evaluate(v=>({paused:v.paused,time:v.currentTime}));
    assert(end.paused&&Math.abs(end.time-position)<.1,'方向调整不应跳播或改变暂停状态 '+JSON.stringify({position,end}));
    await click('#btnClosePlayer');
    await page.locator('#player').waitFor({state:'hidden'});
    await idle();
    assert.equal(await page.evaluate(()=>!!document.fullscreenElement),false);
    assert.deepEqual(errors,[]);
    console.log('PASS',engine.name(),profile,'拒绝或缺失时保持播放器方向、无角度提示、超时和迟到成功、全屏退出复位');
  }finally{await page.close();}
}
try{
  browser=await engine.launch(engine===webkit?{}:{channel:'chrome',args:['--mute-audio']});
  await check('手机',[[390,844],[320,568],[844,390]]);
  await check('平板',[[768,1024],[1024,768]]);
  await check('桌面',[[1440,900]]);
}finally{await browser?.close();await close();}
