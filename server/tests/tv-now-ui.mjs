// node server/tests/tv-now-ui.mjs [--webkit]
// 只有电视状态的 GET 使用本机回放。其余网页、登录、权限、海报和视频来自同一个回环临时站。
import assert from 'node:assert/strict';
import {mkdir,mkdtemp,realpath,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {chromium,webkit} from 'playwright-core';
import {setup} from './release24-acl-fixture.mjs';

const engine=process.argv.includes('--webkit')?webkit:chromium;
const dir=fileURLToPath(new URL('../../.tmp/tv-now-ui',import.meta.url));
await mkdir(dir,{recursive:true,mode:0o700});
assert.equal(await realpath(dir),dir);
const shots=await mkdtemp(join(dir,engine.name()+'-'));
const app=await setup({accounts:true});
const {base,actors}=app;
const profiles=[
  {width:1440,height:900},
  {width:390,height:844,mobile:true},
  {width:320,height:640,mobile:true,reduce:true},
  {width:768,height:1024,mobile:true},
  {width:820,height:1180,mobile:true}
];
const first={source:'hongguo',adult:false,seriesId:'1000000101',id:'tv:12345678-0000-4000-8000-000000000011',deviceName:'客厅电视',title:'风从沧海来，且听长风万里送我归故乡的漫漫旅途',
  episode:'第 3 集',season:1,cover:'/api/cover?source=hongguo&id=1000000101'};
const second={source:'hongguo',adult:false,seriesId:'1000000102',id:'tv:12345678-0000-4000-8000-000000000012',deviceName:'书房电视',title:'春草',episode:'第 2 集',season:0,cover:''};
const mature={...first,adult:true,seriesId:'1000000103',title:'分级测试剧目',deviceName:'分级测试设备',cover:'/api/cover?source=hongguo&id=1000000103'};
const other={...second,title:'成员专属剧目',deviceName:'成员电视'};
const stale={...first,title:'延迟回执不得显示',deviceName:'上一轮电视'};
const isTV=u=>u.pathname==='/api/me/play-sessions' && u.searchParams.get('view')==='tv';
let browser;

function init(token){
  if (!sessionStorage.getItem('ak-tv-fixture')) {
    sessionStorage.setItem('ak-tv-fixture','1');
    localStorage.setItem('hg_user_token',token);
    localStorage.setItem('hg_adult_enabled_v1','0');
  }
  document.addEventListener('loadstart',e=>{if(e.target.id==='video')e.target.muted=true;},true);
  // 只在模拟后台期间覆写。正常导航交回浏览器，避免旧页面卸载时被误报为前台。
  window.testHidden=value=>{
    if (value) Object.defineProperties(document,{
      hidden:{configurable:true,value:true},
      visibilityState:{configurable:true,value:'hidden'}
    });
    else {
      delete document.hidden;
      delete document.visibilityState;
    }
    document.dispatchEvent(new Event('visibilitychange'));
  };
}

async function exercise({width,height,mobile=false,reduce=false}){
  const p=await browser.newPage({viewport:{width,height},isMobile:mobile,hasTouch:mobile,serviceWorkers:'block',
    colorScheme:width===320||width===768?'dark':'light',reducedMotion:reduce?'reduce':'no-preference'});
  const label=engine.name()+'-'+width+'x'+height;
  const root=p.locator('#tvNow'),toggle=p.locator('#tvNowToggle');
  const caption=root.locator('.ak-now-caption'),device=root.locator('.ak-now-device'),cover=root.locator('.ak-now-cover');
  const handle=root.locator('.ak-now-handle');
  // Chromium 使用真实触控事件，WebKit 使用鼠标拖动，触屏点按由 Playwright 的 tap 另测。
  const cdp=mobile&&engine===chromium?await p.context().newCDPSession(p):null;
  const ready=()=>p.waitForSelector('html[data-account-only=true]:not([data-account-check])');
  const hide=()=>root.waitFor({state:'hidden'});
  const click=locator=>mobile?locator.tap():locator.click();
  async function menu(id){
    const small=await p.locator('#btnMobileMenu').isVisible();
    await click(p.locator(small?'#btnMobileMenu':'#btnMenuAccount'));
    if (small && id==='btnLogout') await click(p.locator('#mpIdentity'));
    await click(p.locator(small?'#mobileProfile [data-profile-action='+id+']':'#'+id));
  }
  const requests=[],errors=[];let phase='boot';
  let items=[first],held,recover,outdatedAdult=false;
  const background=hidden=>p.evaluate(v=>window.testHidden(v),hidden);
  const settle=()=>p.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
  const next=()=>p.waitForResponse(r=>isTV(new URL(r.url())));
  async function refresh(ms=11100){
    const response=next();
    await p.clock.fastForward(ms);
    assert.equal((await response).status(),200);
    await settle();
  }
  async function show(item){
    await toggle.waitFor();
    await p.waitForFunction(({title,deviceName})=>{
      const box=document.querySelector('#tvNow');
      return box?.querySelector('.ak-now-caption')?.textContent.includes(title) &&
        box.querySelector('.ak-now-device')?.textContent.includes(deviceName);
    },item);
    await caption.waitFor();
    assert.equal(await toggle.getAttribute('aria-expanded'),'true');
    assert.match((await caption.textContent()).replace(/\s/g,''),new RegExp(item.episode.replace(/\s/g,'')));
    assert((await device.textContent()).includes(item.deviceName));
    await cover.waitFor();
    if (item.cover) await p.waitForFunction(()=>document.querySelector('#tvNow .ak-now-cover img')?.naturalWidth>0);
    else assert(await cover.evaluate(el=>!el.querySelector('img') || !!el.querySelector('img').naturalWidth),'缺图兜底不能显示损坏的图片');
    await settle();
  }
  async function layout(open){
    const facts=await root.evaluate((box,open)=>{
      const rect=box.getBoundingClientRect();
      const toggle=box.querySelector('#tvNowToggle');
      const button=toggle.getBoundingClientRect();
      const art=box.querySelector('.ak-now-cover');
      const radius=open?getComputedStyle(art).borderTopLeftRadius:'';
      const words=box.querySelector('.ak-now-caption');
      const transparent=el=>{
        const style=getComputedStyle(el);
        return style.backgroundImage==='none' && ['transparent','rgba(0, 0, 0, 0)'].includes(style.backgroundColor);
      };
      const animations=root=>root.getAnimations({subtree:true}).filter(a=>
        a.playState==='running' && a.effect?.getTiming().iterations===Infinity);
      return {right:innerWidth-rect.right,inside:rect.left>=-1&&rect.right<=innerWidth+1&&rect.top>=-1&&rect.bottom<=innerHeight+1,
        overflow:document.documentElement.scrollWidth>innerWidth+1,
        hit:toggle.contains(document.elementFromPoint(button.x+button.width/2,button.y+button.height/2)),
        label:!!(toggle.getAttribute('aria-label')||toggle.innerText.trim()),
        background:open?transparent(box.querySelector('.ak-now-info'))&&transparent(words):
          !transparent(box.querySelector('.ak-now-handle')),
        ...(open&&{circle:art.offsetWidth>0 && Math.abs(art.offsetHeight-art.offsetWidth)<2 &&
            parseFloat(radius)>=(radius.endsWith('%')?50:art.offsetWidth/2)-1,
          single:words.clientHeight<=(parseFloat(getComputedStyle(words).lineHeight)||parseFloat(getComputedStyle(words).fontSize)*1.3)*1.5,
          scroll:animations(words).length,spin:animations(art).length})};
    },open);
    const context=label+' '+JSON.stringify(facts);
    assert(facts.inside&&!facts.overflow&&facts.right<2&&facts.hit&&facts.label&&facts.background,context);
    if (open) {
      assert(facts.circle&&facts.single,context);
      assert.equal(facts.scroll>0,!reduce,context);
      assert.equal(facts.spin>0,!reduce,context);
      if(reduce)assert(await caption.evaluate(el=>{
        const frame=el.getBoundingClientRect(),ep=el.querySelector('.ak-now-episode').getBoundingClientRect();
        return ep.width>0 && ep.left>=frame.left-1 && ep.right<=frame.right+1;
      }),'关闭动画时集数应完整显示');
    }
  }
  async function position(){
    return root.evaluate(el=>{
      const b=el.getBoundingClientRect();
      return {right:innerWidth-b.right,mid:b.top+b.height/2,scrollY};
    });
  }
  // 只验未拖动的初始位置。重叠区域下层确实能点中该操作才算遮挡，排除横向裁切和隐藏副本。
  async function checkActions(list=false){
    if(list)await p.locator('#grid .card').first().waitFor();
    else {
      await p.locator('#homeHero').waitFor();
      await p.locator('#akActivity').waitFor();
    }
    await p.waitForTimeout(450);
    const blocked=await root.evaluate(box=>{
      const frame=box.getBoundingClientRect();
      const actions=document.querySelectorAll(':is(.topbar,#homeHero,#akActivity,#listHead,#chipbar,#grid) :is(button,[role=button],a[href],input,select)');
      const hidden=[];
      for (const el of actions) {
        if (el.matches(':disabled,[aria-disabled=true]')||el.closest('[inert],[hidden]'))continue;
        const rect=el.getBoundingClientRect();
        const left=Math.max(frame.left,rect.left),right=Math.min(frame.right,rect.right);
        const top=Math.max(frame.top,rect.top),bottom=Math.min(frame.bottom,rect.bottom);
        if (right-left<2||bottom-top<2)continue;
        let invisible=false;
        for(let a=el;a;a=a.parentElement)if(getComputedStyle(a).opacity==='0')invisible=true;
        if(invisible)continue;
        const hit=[.5,.2,.8].some(x=>[.5,.2,.8].some(y=>{
          const stack=document.elementsFromPoint(left+(right-left)*x,top+(bottom-top)*y);
          return box.contains(stack[0]) && el.contains(stack.find(node=>!box.contains(node)));
        }));
        if(hit)hidden.push({action:el.id||el.getAttribute('aria-label')||el.className,
          overlap:[left,top,right,bottom].map(Math.round)});
      }
      return hidden;
    });
    assert.deepEqual(blocked,[],label+' '+phase+' 浮窗初始位置挡住页面操作');
  }
  async function drag(open){
    const before=await position();
    const hit=await (open?cover:handle).boundingBox();
    const start={x:Math.round(hit.x+hit.width/2),y:Math.round(hit.y+hit.height/2)};
    if(cdp)await cdp.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[start]});
    else {
      await p.mouse.move(start.x,start.y);
      await p.mouse.down();
    }
    for(let i=1;i<=6;i++){
      const point={x:start.x-25*i,y:start.y+20*i};
      if(cdp)await cdp.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[point]});
      else await p.mouse.move(point.x,point.y);
    }
    // Chromium 会把最后几次触控移动合并到下一帧。先等最后一次位移生效再松手。
    await p.waitForFunction(()=>innerWidth-document.getElementById('tvNow').getBoundingClientRect().right>=145,
      null,{timeout:1500});
    const moved=await position();
    if(cdp)await cdp.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
    else await p.mouse.up();
    await p.waitForTimeout(450);
    const after=await position();
    const context=label+' '+(open?'展开':'收起')+JSON.stringify({before,moved,after});
    assert(moved.right>=145&&moved.mid-before.mid>=100,'拖动应跟随指针 '+context);
    assert(Math.abs(after.right)<2&&Math.abs(after.mid-moved.mid)<3,'松手应向右吸附并保留高度 '+context);
    assert.equal(after.scrollY,before.scrollY,'拖动不应滚动页面 '+context);
    assert.equal(await toggle.getAttribute('aria-expanded'),String(open),'拖动不应触发点击 '+context);
    return after.mid;
  }
  async function shot(tag){
    const result=await p.screenshot({animations:'disabled',fullPage:false});
    await writeFile(join(shots,label+'-'+tag+'.png'),result,{flag:'wx',mode:0o600});
  }
  p.setDefaultTimeout(7500);
  p.on('pageerror',e=>{
    const path=String(e.message).match(/\/api\/[a-z-]+(?:\/[a-z-]+)?/i)?.[0];
    errors.push([phase,e.name,path||'other']);
  });
  await p.route(u=>u.origin!==base||isTV(u),async route=>{
    const req=route.request(),u=new URL(req.url());
    if (u.origin!==base) {errors.push('external request');return route.abort();}
    assert(isTV(u));
    const adult=u.searchParams.get('adult');
    const user=app.access.auth(req.headers()['x-auth-token']||'');
    const owner=user?.id===actors.admin.id?'admin':user?.id===actors.member.id?'member':'unverified';
    if (req.method()!=='GET'||owner==='unverified'||!['0','1'].includes(adult))errors.push('invalid tv request');
    requests.push({owner,adult});
    const rows=owner==='member'?[other]:items.filter(item=>outdatedAdult||!item.adult||adult==='1');
    const hold=held;
    if (hold) {
      held=null;
      await hold.release.promise;
    }
    try {
      await route.fulfill({json:{items:rows.map((item,i)=>({...item,at:Date.now()-i*1000}))}});
    } catch(e) {
      if (!hold && !p.isClosed()) errors.push(e.name);
    } finally {hold?.done.resolve();}
  });
  try{
    await p.clock.install({time:new Date()});
    await p.addInitScript(init,app.access.login(actors.admin.username,'test-only-admin').token);
    await p.goto(base);
    await ready();
    await show(first);
    assert.deepEqual(requests[0],{owner:'admin',adult:'0'});
    await checkActions();
    await layout(true);
    await shot('open');
    const initialHeight=(await position()).mid;
    if(mobile){
      phase='initial-landscape';
      await p.setViewportSize({width:height,height:width});
      await checkActions();
      await layout(true);
      await shot('initial-landscape');
      if(width<=390){
        for(const [id,view] of [['btnRecommend','recommend'],['btnForYou','foryou']]){
          phase='landscape-'+view;
          await click(p.locator('#'+id));
          await p.locator('#content[data-view="'+view+'"]').waitFor();
          await checkActions(true);
          await layout(true);
          await shot(phase);
        }
        await click(p.locator('#btnHome'));
      }
      await p.setViewportSize({width,height});
      await checkActions();
    }
    if(!mobile) {
      // 顶栏有自己的堆叠上下文，展开后整个菜单都应在贴边按钮之上。
      for(const selector of ['#btnMenuAccount','#btnMenuSource']){
        phase=selector;
        const opener=p.locator(selector);
        await click(opener);
        await p.locator('.tbmenu.open .menupanel').waitFor();
        await checkActions();
        await click(opener);
      }
      phase='keyboard';
      await toggle.press('ArrowDown');
      assert((await position()).mid>initialHeight+10);
      await toggle.press('Home');
      assert(Math.abs((await position()).mid-initialHeight)<3);
    }
    phase='drag-open';
    await drag(true);
    await layout(true);
    await click(toggle);
    await p.waitForFunction(()=>document.getElementById('tvNowToggle').getAttribute('aria-expanded')==='false');
    await caption.waitFor({state:'hidden'});
    await cover.waitFor({state:'hidden'});
    await device.waitFor({state:'hidden'});
    async function checkHandle(){
      await handle.waitFor();
      await p.waitForTimeout(420);
      const visible=await handle.evaluate(el=>{
        const b=el.getBoundingClientRect(),style=getComputedStyle(el);
        const tv=el.querySelector('svg use[href="#ak-i-tv-play"]')?.getBBox();
        return tv?.width>0 && tv.height>0 && b.width>=28 && b.height>=44 && b.left>=0 && b.right<=innerWidth+1 && b.right>=innerWidth-1 &&
          b.top>=0 && b.bottom<=innerHeight && +style.opacity>.95 && style.visibility==='visible' &&
          el.contains(document.elementFromPoint(b.left+b.width/2,b.top+b.height/2));
      });
      assert(visible,'收起后右侧把手应全部露出并能直接点中');
    }
    await checkHandle();
    phase='drag-folded';
    const savedHeight=await drag(false);
    await checkHandle();
    await layout(false);
    await shot('fold');
    phase='reload';
    await p.reload();
    await ready();
    await toggle.waitFor();
    assert.equal(await toggle.getAttribute('aria-expanded'),'false');
    await checkHandle();
    assert(Math.abs((await position()).mid-savedHeight)<3,'本账号刷新后应保留拖动高度');
    await click(handle);
    await show(first);
    if (mobile) {
      phase='landscape';
      await p.setViewportSize({width:height,height:width});
      await settle();
      await p.waitForTimeout(450);
      await layout(true);
      await shot('landscape');
      await p.setViewportSize({width,height});
      await settle();
    }
    phase='settings';
    await menu('btnSettings');
    await p.locator('#settings').waitFor();
    await hide();
    await click(p.locator('#btnSettingsBack'));
    await show(first);
    await menu('btnInbox');
    await p.locator('#inboxDialog[open]').waitFor();
    await hide();
    await p.keyboard.press('Escape');
    await show(first);

    phase='no-items';
    items=[];
    await refresh(5600);
    await hide();
    items=[first,second];
    await refresh();
    await show(first);
    await refresh(9000);
    assert((await device.textContent()).includes(first.deviceName),'多台电视应至少留出 9 秒阅读时间');
    await refresh(5600);
    await show(second);
    assert.equal(await caption.evaluate(el=>el.getAnimations({subtree:true}).filter(a=>
      a.playState==='running' && a.effect?.getTiming().iterations===Infinity).length),0,'能放下的标题不应滚动');
    const fallback=cover.locator('svg');
    await fallback.waitFor();
    assert.equal(await fallback.evaluate(el=>[el,el.parentElement].every(e=>e.getAnimations().length===0)),true,
      '缺图时应显示静止的电视图标');
    await shot('no-cover');
    items=[first];
    await refresh(5600);
    await show(first);
    if (width===1440 || width===390) {
      phase='player';
      await click(p.locator('#btnOffline'));
      await click(p.locator('.of-grid .of-cover').first());
      await p.waitForFunction(()=>document.querySelector('#video')?.currentTime>0);
      assert((await p.locator('#video').evaluate(v=>v.currentSrc)).includes('/api/downloads/'));
      await hide();
      await click(p.locator('#btnClosePlayer'));
      await p.locator('#player').waitFor({state:'hidden'});
      await show(first);
    }
    if (width===1440) {
      phase='stale';
      items=[stale];
      const slow=held={release:Promise.withResolvers(),done:Promise.withResolvers()};
      recover=slow.release.resolve;
      const started=p.waitForRequest(r=>isTV(new URL(r.url())));
      await p.clock.fastForward(5600);
      await started;
      phase='hidden';
      await background(true);
      await hide();
      const count=requests.length;
      slow.release.resolve();
      await slow.done.promise;
      await p.clock.fastForward(21000);
      assert.equal(requests.length,count);
      assert(!await root.isVisible());
      assert(!await root.evaluateAll((boxes,title)=>boxes.some(b=>b.textContent.includes(title)),stale.title));
      items=[first];
      phase='restoring';
      await background(false);
      await show(first);
    }
    if (width===390) {
      // 模拟旧服务错误返回分级条目，浏览器仍应在展示前再次核对。
      phase='age';
      items=[mature];outdatedAdult=true;
      await refresh(5600);
      outdatedAdult=false;
      await hide();
      assert.equal(requests.at(-1).adult,'0');
      await menu('btnSettings');
      const toggleAge=p.locator('#adultContentSwitch');
      p.once('dialog',d=>d.accept());
      await Promise.all([p.waitForEvent('domcontentloaded'),click(toggleAge)]);
      await ready();await p.locator('#settings').waitFor();
      await click(p.locator('#btnSettingsBack'));
      await show(mature);
      assert.equal(requests.at(-1).adult,'1');
      await menu('btnSettings');
      await Promise.all([p.waitForEvent('domcontentloaded'),click(toggleAge)]);
      await ready();await p.locator('#settings').waitFor();
      await click(p.locator('#btnSettingsBack'));
      await refresh();
      await hide();
      assert.equal(requests.at(-1).adult,'0');
      assert(!await root.evaluateAll((boxes,title)=>boxes.some(b=>b.textContent.includes(title)),mature.title));
    }
    if (width===1440 || width===390) {
      phase='switch';
      items=[first];
      await refresh();
      await show(first);
      await click(toggle);
      p.once('dialog',d=>d.accept());
      phase='logout';
      await menu('btnLogout');
      await p.locator('#akUsername').waitFor();
      await hide();
      const count=requests.length;
      await p.clock.fastForward(12000);
      assert.equal(requests.length,count);
      phase='member';
      await p.fill('#akUsername',actors.member.username);
      await p.fill('#akPassword','test-only-member');
      await p.click('#akSignInSubmit');
      await ready();
      await show(other);
      assert.equal(requests.at(-1).owner,'member');
      assert(Math.abs((await position()).mid-initialHeight)<3,'新账号应有独立的初始高度');
      assert(!(await root.textContent()).includes(first.title));
    }
    assert.deepEqual(errors,[]);
    console.log('PASS',label,'侧边浮窗、拖动吸附、单行标题、账号偏好、设备轮换和遮挡检查');
  } finally {
    recover?.();
    await p.close();
  }
}
try {
  browser=await engine.launch(engine===chromium?{channel:'chrome',args:['--mute-audio']}:{});
  await writeFile(join(shots,'profiles.json'),JSON.stringify({browser:engine.name(),version:browser.version(),profiles},null,2),{flag:'wx',mode:0o600});
  for(const profile of profiles)await exercise(profile);
  console.log('本机截图',shots);
} finally {
  await browser?.close();
  await app.close();
}
