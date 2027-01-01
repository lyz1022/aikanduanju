// node server/tests/player-pip-ui.mjs [--webkit]
// 默认模拟系统窗口接口和可见性。传 --native 追加桌面 Chrome 原生画中画检查。
// 全部使用回环地址上的两集合成样本，播放静音。
import assert from 'node:assert/strict';
import {chromium,webkit} from 'playwright-core';
import {localQualityFixture} from './quality-fixture.mjs';

const engine=process.argv.includes('--webkit')?webkit:chromium;
const fixture=await localQualityFixture({consecutive:true});
let browser;

function install({mode,autoplay}){
  const standard=mode==='standard'||mode==='denied';
  const safari=mode==='safari';
  let current=null,hidden=false,full=null;
  const test=window.pipTest={
    requests:0,exits:0,loads:0,blocked:false,delay:false,
    get active(){return !!current&&current===document.getElementById('video');},
    get original(){return this.first===document.getElementById('video');},
    background(value){
      hidden=value;
      document.dispatchEvent(new Event('visibilitychange'));
    },
    leave(){if(current)change(null);}
  };
  const change=next=>{
    const v=current||next;
    current=next;
    v.dispatchEvent(new Event(safari?'webkitpresentationmodechanged':
      next?'enterpictureinpicture':'leavepictureinpicture'));
  };
  function enter(v){
    test.requests++;
    if(test.blocked)throw new DOMException('permission denied','NotAllowedError');
    if(test.delay)return new Promise(resolve=>{test.finish=()=>{change(v);resolve({});};});
    change(v);
    return {};
  }
  function exit(){
    test.exits++;
    test.leave();
  }
  function fullscreen(el){
    full=el;
    document.dispatchEvent(new Event('fullscreenchange'));
  }
  Object.defineProperty(Element.prototype,'requestFullscreen',{value:async function(){fullscreen(this);}});
  Object.defineProperties(document,{
    fullscreenElement:{get:()=>full},
    exitFullscreen:{value:async()=>fullscreen(null)},
    hidden:{get:()=>hidden},visibilityState:{get:()=>hidden?'hidden':'visible'},
    pictureInPictureEnabled:{value:standard?mode!=='denied':undefined},
    pictureInPictureElement:{get:()=>standard?current:undefined},
    exitPictureInPicture:{value:standard?async()=>exit():undefined}
  });
  Object.defineProperties(HTMLVideoElement.prototype,{
    requestPictureInPicture:{value:standard?async function(){return enter(this);}:undefined},
    webkitPresentationMode:{get(){return safari?(current===this?'picture-in-picture':'inline'):undefined;}},
    webkitSupportsPresentationMode:{value:safari?value=>['picture-in-picture','inline'].includes(value):undefined},
    webkitSetPresentationMode:{value:safari?function(value){
      if(value==='picture-in-picture')enter(this);
      else if(value==='inline')exit();
      else throw Error('意外的显示模式');
    }:undefined}
  });
  document.addEventListener('loadstart',e=>{
    if(e.target.tagName==='VIDEO')e.target.muted=true;
    if(e.target.id==='video'){test.first??=e.target;test.loads++;}
  },true);
  localStorage.setItem('hg_autonext',autoplay?'1':'0');
}

async function scenario(mode,task,{autoplay=true,touch=true,account}={}){
  const {base}=account||fixture;
  const p=await browser.newPage({hasTouch:touch,isMobile:touch,serviceWorkers:'block',
    viewport:touch?{width:390,height:844}:{width:1440,height:900}});
  const errors=[];
  p.setDefaultTimeout(7000);
  p.on('pageerror',e=>errors.push(e.message));
  const button=p.locator('#btnPip');
  const tap=target=>touch?target.tap():target.click();
  const pressed=async yes=>p.waitForFunction(value=>{
    const b=document.getElementById('btnPip');
    return window.pipTest.active===value&&b.getAttribute('aria-pressed')===String(value);
  },yes);
  const playback=()=>p.evaluate(()=>{
    const t=window.pipTest,v=document.getElementById('video');
    return {active:t.active,original:t.original,entered:t.requests,exited:t.exits,loads:t.loads,paused:v.paused,
      time:v.currentTime,src:v.currentSrc,episode:window.__hg.state.epIdx};
  });
  const ended=async advance=>{
    await p.evaluate(()=>{
      const v=document.getElementById('video');
      window.pipTest.background(true);
      v.currentTime=v.duration-.35;
    });
    if(advance){
      await p.waitForFunction(()=>{
        const v=document.getElementById('video'),s=window.__hg.state;
        return s.epIdx===1&&!s.epSwitching&&!v.paused&&v.currentTime>0;
      });
      const after=await playback();
      assert(after.original&&after.active&&after.entered===1,'画中画连播沿用同一播放节点与系统窗口');
      assert.equal(await p.locator('.p-next-frame').count(),0);
    }else{
      await p.waitForFunction(()=>document.getElementById('video').ended);
      await p.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
      assert.equal((await playback()).episode,0,'普通后台及关闭连播时不能自动进入下一集');
    }
    await p.evaluate(()=>window.pipTest.background(false));
  };
  try{
    await p.route('**/*',route=>{
      if(new URL(route.request().url()).origin===base)return route.continue();
      errors.push('external');return route.abort();
    });
    await p.addInitScript(install,{mode,autoplay});
    if(account){
      await p.addInitScript(token=>localStorage.setItem('hg_user_token',token),account.token);
      await p.route(/\/api\/(?:home|inbox|alerts|me\/follows\/updates|taste)(?:\?|$)/,route=>
        route.fulfill({json:{items:[],classes:[]}}));
    }
    await p.goto(base+(account?'/?debug=1#offline':'/?token=test-only&debug=1#offline'));
    await tap(p.locator('.of-grid .of-cover').first());
    await p.waitForFunction(()=>document.getElementById('video').currentTime>0);
    const initial=await playback();
    assert(initial.original&&initial.src.startsWith(base+'/api/downloads/')&&!initial.paused);
    assert.equal(initial.entered,0);
    assert.equal(await p.locator('#btnAutoNext').getAttribute('aria-pressed'),String(autoplay));
    await task({p,tap,button,pressed,playback,ended,initial});
    assert.deepEqual(errors,[]);
    console.log('PASS',engine.name(),mode,task.name);
  }finally{await p.close();}
}

async function controls({p,button,tap,pressed,playback,initial}){
  await button.waitFor();
  await pressed(false);
  await tap(p.locator('#btnFull'));
  await p.locator('#btnFull[aria-label="退出全屏"]').waitFor();
  await p.evaluate(()=>{window.pipTest.blocked=true;});
  await tap(button);
  await p.waitForFunction(()=>window.pipTest.requests===1&&!document.getElementById('btnPip').disabled);
  await pressed(false);
  assert.match(await p.locator('#pipHint').innerText(),/画中画|权限/);
  assert(await p.evaluate(()=>!!document.fullscreenElement),'浏览器拒绝请求时仍应保留全屏');
  const after=await playback();
  assert(!after.paused&&after.original&&after.time>=initial.time&&after.src===initial.src&&after.loads===initial.loads);
  await p.evaluate(()=>{window.pipTest.blocked=false;});
  await tap(button);await pressed(true);
  assert(await p.evaluate(()=>!document.fullscreenElement),'成功进入画中画后应退出网页全屏');
  assert.equal(await p.locator('#pipHint').textContent(),'');
  await p.evaluate(()=>window.pipTest.leave());
  await pressed(false);
  await tap(button);await pressed(true);
  await tap(button);await pressed(false);
  const last=await playback();
  assert(last.original&&!last.paused&&last.src===initial.src&&last.loads===initial.loads&&last.time>=after.time);
  assert.equal(last.exited,1);
}

async function background({p,button,tap,pressed,ended,playback}){
  await tap(button);await pressed(true);
  await ended(true);
  await pressed(true);
  await tap(p.locator('#btnClosePlayer'));
  await p.locator('#player').waitFor({state:'hidden'});
  await p.waitForFunction(()=>!window.pipTest.active);
  assert.equal((await playback()).exited,1);
}

async function placement({p,button,pressed}){
  await button.waitFor();
  await button.press('Space');await pressed(true);
  await button.press('Space');await pressed(false);
  await p.locator('#video').evaluate(v=>v.pause());
  for(const [width,height] of [[320,568],[390,844],[844,390],[800,1280],[1280,800],[1440,900]]){
    await p.setViewportSize({width,height});
    const result=await button.evaluate(async b=>{
      await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
      const x=b.getBoundingClientRect();
      const hit=document.elementFromPoint(x.x+x.width/2,x.y+x.height/2);
      const collisions=['btnClosePlayer','pTitle','pMeta','playerClock','resBadge'].filter(id=>{
        const y=document.getElementById(id).getBoundingClientRect();
        return y.width&&y.height&&y.left<x.right-.5&&x.left<y.right-.5&&y.top<x.bottom-.5&&x.top<y.bottom-.5;
      });
      return {x:x.toJSON(),hit:b.contains(hit),collisions};
    });
    const {x,hit,collisions}=result;
    assert(x.width>=43.9&&x.height>=43.9&&x.left>=0&&x.right<=width+.5&&x.top>=0&&x.bottom<=height+.5&&
      hit&&!collisions.length,width+' '+JSON.stringify(result));
  }
}

async function limit({p,button,tap,pressed}){
  await tap(button);await pressed(true);
  const inactive=[];
  p.on('request',r=>{
    if(new URL(r.url()).pathname==='/api/me/play-sessions/status'&&r.postDataJSON()?.active===false)inactive.push(true);
  });
  await p.evaluate(()=>window.pipTest.background(true));
  // 看过的时长走临时账号的真实记账逻辑。仅在第一条已实际累计的后台心跳里模拟额度用完。
  let used,interrupted;
  await p.route(new URL('/api/me/viewing/pulse',p.url()).href,async route=>{
    const pulse=route.request().postDataJSON();
    if(!pulse.active||pulse.elapsedMs<1000)return route.continue();
    const response=await route.fetch();
    used=await response.json();
    interrupted=inactive.length;
    await route.fulfill({json:{allowed:false,limited:true,reason:'daily',untilMs:0,remainingMs:0}});
  });
  await p.locator('#player').waitFor({state:'hidden',timeout:12500});
  assert(used?.todayMs>0&&used.allowed);
  assert.equal(interrupted,0,'小窗播放期间设备仍在使用');
  await p.waitForFunction(()=>!window.pipTest.active&&window.pipTest.exits===1&&document.getElementById('video').paused);
}

async function nativeChrome(){
  const context=await browser.newContext({serviceWorkers:'block'});
  try{
    const p=await context.newPage();
    // 模拟 NAS 的普通 HTTP 网页，.test 域名只在本次浏览器内转到测试库。
    const origin='http://aikan-pip.test';
    await p.route('**/*',route=>{
      const url=new URL(route.request().url());
      if(url.origin!==origin)return route.abort();
      return route.continue({url:fixture.base+url.pathname+url.search});
    });
    p.setDefaultTimeout(8500);
    await p.goto(origin+'/?token=test-only&debug=1#offline');
    assert.equal(await p.evaluate(()=>window.isSecureContext),false);
    await p.locator('.of-grid .of-cover').first().click();
    await p.waitForFunction(()=>document.getElementById('video').currentTime>0);
    await p.locator('#btnFull').click();
    await p.waitForFunction(()=>document.fullscreenElement);
    await p.locator('#btnPip').click();
    await p.waitForFunction(()=>!document.fullscreenElement&&document.pictureInPictureElement===document.getElementById('video'));
    const other=await context.newPage();
    await other.bringToFront();
    await p.evaluate(()=>{
      const v=document.pictureInPictureElement;
      v.currentTime=v.duration-.7;
    });
    await p.waitForFunction(()=>{
      const v=document.getElementById('video');
      return window.__hg.state.epIdx===1&&document.pictureInPictureElement===v&&!v.paused&&v.currentTime>.25&&v.currentTime<5;
    },null,{polling:100});
    await p.bringToFront();
    await p.mouse.move(180,180);
    await p.locator('#btnPip').click();
    await p.waitForFunction(()=>!document.pictureInPictureElement&&!document.getElementById('video').paused);
    console.log('PASS Chrome HTTP 原生画中画、切换标签、连播和返回网页');
  }finally{await context.close();}
}

try{
  browser=await engine.launch(engine===chromium?{channel:'chrome',args:['--mute-audio','--disable-background-networking']}:{});
  if(engine===chromium&&process.argv.includes('--native'))await nativeChrome();
  for(const mode of ['missing','denied']){
    await scenario(mode,async function unavailable({button,ended}){
      assert(!await button.isVisible());
      if(mode==='missing')await ended(false);
    });
  }
  for(const mode of ['standard','safari']){
    await scenario(mode,controls);
    await scenario(mode,background);
  }
  await scenario('standard',placement,{touch:false});
  await scenario('standard',async function noAutoplay({button,tap,pressed,ended}){
    await tap(button);await pressed(true);
    await ended(false);
  },{autoplay:false});
  await scenario('standard',async function lateRequest({p,button,tap}){
    await p.evaluate(()=>{window.pipTest.delay=true;});
    await tap(button);
    await p.waitForFunction(()=>!!window.pipTest.finish);
    await tap(p.locator('#btnClosePlayer'));
    await p.locator('#player').waitFor({state:'hidden'});
    await p.evaluate(()=>window.pipTest.finish());
    await p.waitForFunction(()=>window.pipTest.exits>0&&!window.pipTest.active);
    assert(!await button.isVisible());
  });
  const account=await localQualityFixture({accounts24:true,consecutive:true});
  try{
    const {access}=account;
    const actor=access.auth(access.login('admin','adminadmin').token);
    const {token}=access.password(actor,{currentPassword:'adminadmin',newPassword:'test-pip-pass'});
    await scenario('standard',limit,{account:{base:account.base,token}});
  }finally{await account.close();}
}finally{await browser?.close();await fixture.close();}
