// node server/tests/player-rotation-fallback-ui.mjs [--webkit]
// 模拟自然横屏平板的屏幕和浏览器全屏 API，网页、视频、控件和触屏命中均走实际播放器。
import assert from 'node:assert/strict';
import {mkdir,mkdtemp,realpath} from 'node:fs/promises';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {chromium,webkit} from 'playwright-core';
import {localQualityFixture} from './quality-fixture.mjs';

const engine=process.argv.includes('--webkit')?webkit:chromium;
const tmp=fileURLToPath(new URL('../../.tmp/rotation263-test',import.meta.url));
await mkdir(tmp,{recursive:true,mode:0o700});
assert.equal(await realpath(tmp),tmp);
process.env.TMPDIR=tmp;
const shots=process.env.ROTATION_FALLBACK_SHOTS==='1'?await mkdtemp(join(tmp,engine.name()+'-')):null;
const {base,close}=await localQualityFixture({consecutive:true});
const size=angle=>angle%180?{width:800,height:1280}:{width:1280,height:800};
const axis=angle=>angle%180?'portrait':'landscape';
const delta=(lock,current)=>(lock-current+360)%360;
let browser;

function tablet({start,mode}){
  const api=new EventTarget();
  const test=window.testTablet={angle:start,requests:[],unlocks:0,loads:0};
  Object.defineProperties(api,{
    angle:{get:()=>test.angle},
    type:{get:()=>['landscape-primary','portrait-primary','landscape-secondary','portrait-secondary'][test.angle/90]}
  });
  if(mode!=='missing'){
    api.lock=async direction=>{
      test.requests.push(direction);
      if(mode!=='ignored')throw new DOMException('测试拒绝锁定',mode);
      // 部分浏览器返回成功，但系统仍随平板转向。故意不禁止后续 change。
    };
    api.unlock=()=>{test.unlocks++;};
  }
  Object.defineProperty(screen,'orientation',{get:()=>api});
  Object.defineProperty(window,'orientation',{get:()=>test.angle===270?-90:test.angle});
  test.turn=angle=>{
    test.angle=angle;
    api.dispatchEvent(new Event('change'));
    window.dispatchEvent(new Event('orientationchange'));
  };
  let full=null;
  function change(element){
    full=element;
    document.dispatchEvent(new Event('fullscreenchange'));
  }
  Object.defineProperties(document,{
    fullscreenElement:{get:()=>full},
    exitFullscreen:{value:async()=>change(null)}
  });
  Object.defineProperty(Element.prototype,'requestFullscreen',{value:async function(){change(this);}});
  document.addEventListener('loadstart',e=>{
    if(e.target.id==='video'){test.loads++;e.target.muted=true;}
  },true);
  localStorage.setItem('hg_autonext','0');
}

async function check({start,mode,lock,turns,manual=false}){
  const p=await browser.newPage({viewport:size(start),hasTouch:true,isMobile:true,serviceWorkers:'block'});
  const label=engine.name()+' '+mode+' '+lock+'°',errors=[];
  p.setDefaultTimeout(6000);
  p.on('pageerror',e=>errors.push(e.name));
  const button='#btnOrientationLock';
  const frames=()=>p.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
  const hidden=sel=>p.locator(sel).waitFor({state:'hidden'});
  const pressed=async value=>{
    await p.waitForFunction(v=>document.getElementById('btnOrientationLock').getAttribute('aria-pressed')===String(v),value);
  };
  const state=()=>p.evaluate(()=>{
    const v=document.getElementById('video');
    return {paused:v.paused,time:v.currentTime,loads:testTablet.loads,src:v.currentSrc,rate:v.playbackRate};
  });
  const turn=async angle=>{
    await p.setViewportSize(size(angle));
    await p.evaluate(a=>window.testTablet.turn(a),angle);
    await frames();
  };
  // 使用布局后的物理坐标和命中对象，避免脚本直接触发 DOM click 掩盖触屏坐标错位。
  const target=async (selector,degree=0,ratio=.5)=>{
    const el=p.locator(selector);
    await el.waitFor();
    const box=await el.evaluate((e,{degree,ratio})=>{
      const r=e.getBoundingClientRect(),x=r.left+r.width*({0:ratio,180:1-ratio}[degree]??.5),
        y=r.top+r.height*({90:ratio,270:1-ratio}[degree]??.5);
      let visible=true;
      for(let parent=e;parent;parent=parent.parentElement){
        const style=getComputedStyle(parent);
        if(+style.opacity<.9||style.visibility!=='visible')visible=false;
      }
      const hit=document.elementFromPoint(x,y);
      return {x,y,visible,hit:e.contains(hit),cover:hit?.id||hit?.tagName,
        inside:r.left>=-1&&r.right<=innerWidth+1&&r.top>=-1&&r.bottom<=innerHeight+1};
    },{degree,ratio});
    assert(box.inside&&box.visible&&box.hit,label+' '+selector+' '+JSON.stringify(box));
    return {x:box.x,y:box.y};
  };
  const tap=async (selector,degree,ratio)=>{
    const {x,y}=await target(selector,degree,ratio);
    await p.touchscreen.tap(x,y);
  };
  const geometry=async (angle,locked=true)=>{
    const degree=locked?delta(lock,angle):0;
    const expected=locked?size(lock):size(angle);
    await p.waitForFunction(({degree,width,height})=>{
      const el=document.getElementById('pViewport');
      if(!el)return false;
      const css=getComputedStyle(el);
      const m=css.transform==='none'?new DOMMatrix():new DOMMatrix(css.transform);
      const rotation=Math.round(Math.atan2(m.b,m.a)*180/Math.PI+(parseFloat(css.rotate)||0));
      return (rotation+360)%360===degree&&Math.abs(el.offsetWidth-width)<2&&Math.abs(el.offsetHeight-height)<2;
    },{...expected,degree});
    const facts=await p.evaluate(()=>{
      const root=document.getElementById('pViewport');
      const full=e=>{
        const b=e.getBoundingClientRect();
        return Math.abs(b.left)<2&&Math.abs(b.top)<2&&Math.abs(b.right-innerWidth)<2&&Math.abs(b.bottom-innerHeight)<2;
      };
      return {width:innerWidth,height:innerHeight,screen:full(root),video:full(document.getElementById('video')),
        controls:['btnEpisodes','btnFull','btnRate','pProgress','pEpisodePanel'].every(id=>root.contains(document.getElementById(id)))};
    });
    assert.deepEqual(facts,{...size(angle),screen:true,video:true,controls:true},label+' 旋转到 '+angle+'°');
    await pressed(locked);
    for(const control of ['#btnPlayToggle','#btnFull','#btnEpisodes','#btnRate','#pProgress','#btnClosePlayer'])await target(control);
    if(locked)await target(button);
  };
  async function progress(degree){
    const expect=ratio=>p.waitForFunction(r=>{
      const v=document.getElementById('video');
      return v.paused&&!v.seeking&&Math.abs(v.currentTime/v.duration-r)<.025;
    },ratio);
    for(const ratio of [.23,.71]){
      await tap('#pProgress',degree,ratio);
      await expect(ratio);
    }
    if(engine===chromium){
      const cdp=await p.context().newCDPSession(p);
      for(const ratio of [.71,.60,.49,.38,.27]){
        const point=await target('#pProgress',degree,ratio);
        await cdp.send('Input.dispatchTouchEvent',{type:ratio===.71?'touchStart':'touchMove',touchPoints:[point]});
      }
      await cdp.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
      await cdp.detach();
      await expect(.27);
    }
  }
  // 横屏固定在 1280×800，系统已转至 90°。逻辑横滑对应物理竖滑，纵滑反之。
  async function swipes(){
    const session=await p.context().newCDPSession(p);
    const drag=async(x,y,dx,dy)=>{
      for(let i=0;i<=5;i++)await session.send('Input.dispatchTouchEvent',{
        type:i?'touchMove':'touchStart',touchPoints:[{x:y+dy*i/5,y:1280-x-dx*i/5}]
      });
      await session.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
    };
    const playing=async index=>{
      await p.waitForFunction(i=>{
        const s=window.__hg.state,v=document.getElementById('video');
        return s.epIdx===i&&!s.epSwitching&&!s.switching&&!v.paused&&!v.seeking&&v.currentTime>0&&
          !document.querySelector('.p-swipe-track');
      },index);
      assert.equal(await p.locator('#pViewport').getAttribute('data-turn'),'270',label+' 切集后应保持锁定');
    };
    try{
      const before=await state();
      await drag(350,315,320,0);
      await p.waitForFunction(t=>{
        const v=document.getElementById('video');
        return v.paused&&!v.seeking&&Math.abs(v.currentTime-t-v.duration/4)<.15;
      },before.time);
      await tap('#btnAutoNext');
      assert.equal(await p.locator('#btnAutoNext').getAttribute('aria-pressed'),'true');
      await drag(380,470,0,-211);await playing(1);
      await drag(380,265,0,222);await playing(0);
      await p.locator('#video').evaluate(v=>{v.currentTime=v.duration-.25;});
      await playing(1);
      await p.locator('#video').evaluate(v=>v.pause());
      await pressed(true);
      console.log('PASS',label,'横滑调进度、上下切集和自动连播保持锁定');
    }finally{await session.detach();}
  }
  async function menus(){
    const before=await state();
    await tap('#btnRate');
    const rate='#rateMenu .p-rateopt[data-rate="1.25"]';
    await p.locator(rate).waitFor();
    await frames();
    await tap(rate);
    await hidden('#rateMenu');
    assert.equal((await state()).rate,1.25,label);
    await tap('#btnPicture');
    await p.locator('#pictureMenu').waitFor();
    await frames();
    assert.match(await p.locator('#btnPictureDefault').innerText(),lock%180?/竖屏/:/横屏/);
    await tap('#btnZoomIn');
    assert.notEqual(await p.locator('#pictureScale').innerText(),'100%');
    await tap('#btnPictureReset');
    assert.equal(await p.locator('#pictureScale').innerText(),'100%');
    await tap('#btnPicture');
    await hidden('#qualityMenu');
    await tap('#btnEpisodes');
    await p.locator('#pEpisodePanel.open').waitFor();
    await p.locator('#pEpisodePanel').evaluate(el=>Promise.all(el.getAnimations().map(a=>a.finished)));
    await target('#btnEpClose');
    await target('#pEpList .p-epbtn:not(.current)');
    await tap('#pEpList .p-epbtn.current');
    await hidden('#pEpisodePanel');
    assert.deepEqual(await state(),{...before,rate:1.25},label+' 选中当前集应收起，不重载');
  }
  try{
    await p.route('**/*',route=>{
      if(new URL(route.request().url()).origin===base)return route.continue();
      errors.push('external');return route.abort();
    });
    await p.addInitScript(tablet,{start,mode});
    await p.goto(base+'/?token=test-only&debug=1#offline');
    await p.locator('.of-grid .of-cover').first().tap();
    await p.waitForFunction(()=>document.getElementById('video').currentTime>0);
    const initial=await state();
    assert(!initial.paused&&initial.loads>0&&initial.src.startsWith(base+'/api/downloads/'));
    await tap('#btnFull');
    await p.locator('#btnFull[aria-label="退出全屏"]').waitFor();
    assert(!await p.locator(button).isVisible());
    await turn(lock);
    await p.locator(button).waitFor();
    await tap(button);
    await pressed(true);
    const requests=await p.evaluate(()=>window.testTablet.requests);
    if(mode==='missing')assert.deepEqual(requests,[]);
    else {
      const exact=axis(lock)+(lock>=180?'-secondary':'-primary');
      assert.deepEqual(requests,mode==='NotSupportedError'?[exact,axis(lock)]:[exact],label);
    }
    for(const [index,angle] of turns.entries()){
      const before=await state();
      await turn(angle);
      await geometry(angle);
      if(!index){
        await p.waitForFunction(begin=>{
          const v=document.getElementById('video');
          return !v.paused&&v.currentTime>begin;
        },before.time);
        await tap('#btnPlayToggle');
        await p.waitForFunction(()=>document.getElementById('video').paused);
      }else assert.deepEqual(await state(),before,label+' 转屏时应保持暂停和位置');
      if(shots)await p.screenshot({path:join(shots,mode+'-'+angle+'.png')});
      await progress(delta(lock,angle));
      if(!index)await menus();
      const after=await state();
      assert(after.paused&&after.src===initial.src&&after.loads===initial.loads,label+' 转屏、拖动和菜单不应重载视频');
    }
    const last=turns.at(-1);
    if(engine===chromium&&lock===0&&last===90)await swipes();
    const before=await state();
    if(manual){
      await tap(button);
      await geometry(last,false);
      assert.deepEqual(await state(),before,label+' 手动解锁应保留进度');
      await tap('#btnFull');
    }else await p.evaluate(()=>document.exitFullscreen());
    await hidden(button);
    await p.locator('#btnFull[aria-label="全屏"]').waitFor();
    await geometry(last,false);
    assert.deepEqual(await state(),before,label+' 退出全屏应保留进度并还原方向');
    if(mode==='ignored')assert(await p.evaluate(()=>window.testTablet.unlocks>0),'原生成功但未生效，退出时仍需解除原生锁');
    await tap('#btnClosePlayer');
    await hidden('#player');
    assert.deepEqual(errors,[]);
    console.log('PASS',label,'旋转至',turns.join('/'),'触控、倍速、选集、进度、复位');
  }finally{await p.close();}
}

try{
  browser=await engine.launch(engine===chromium?{channel:'chrome',args:['--mute-audio','--disable-background-networking']}:{});
  await check({start:90,mode:'SecurityError',lock:0,turns:[90,180,270],manual:true});
  await check({start:0,mode:'NotSupportedError',lock:90,turns:[0,270]});
  await check({start:0,mode:'missing',lock:270,turns:[0],manual:true});
  await check({start:270,mode:'ignored',lock:180,turns:[270,0,90]});
  await check({start:270,mode:'ignored',lock:0,turns:[270,0,90]});
  if(shots)console.log('本机截图',shots);
}finally{await browser?.close();await close();}
