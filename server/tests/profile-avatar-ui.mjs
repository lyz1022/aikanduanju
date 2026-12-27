// 使用本机临时账号库 + 两个独立浏览器上下文。只允许请求本地合成站点。
import assert from 'node:assert/strict';
import path from 'node:path';
import {chromium,webkit} from 'playwright-core';
import {setup} from './release24-acl-fixture.mjs';
const engine=process.argv.includes('--webkit')?webkit:chromium;
const a=await setup({accounts:true}), {base,actors}=a;
const browser=await engine.launch(engine===chromium?{channel:'chrome',args:['--mute-audio']}:{}),errors=[],writes=[];
const captures=process.env.AIKAN_AVATAR_EVIDENCE;
const shot=async(p,label)=>captures&&p.screenshot({path:path.join(captures,'r24-avatar-'+engine.name()+'-'+label+'.png'),animations:'disabled'});
async function user(actor,mobile=false){
  const page=await browser.newPage({viewport:mobile?{width:390,height:844}:{width:1280,height:900},
    isMobile:mobile,hasTouch:mobile,serviceWorkers:'block'});
  page.setDefaultTimeout(7400);
  page.on('pageerror',e=>errors.push(e.message));
  await page.route('**/*',route=>{
    const req=route.request(),u=new URL(req.url());
    if(u.origin!==base)return route.abort();
    if(u.pathname==='/api/me/prefs'&&req.method()==='PUT'&&Object.hasOwn(req.postDataJSON(),'avatar'))
      writes.push(req.postDataJSON());
    return route.continue();
  });
  await page.addInitScript(key=>localStorage.setItem('hg_user_token',key),actor.token);
  await page.goto(base+'/');
  await page.waitForSelector('html[data-account-only=true]:not([data-account-check])');
  return page;
}
const dialog='#profileAvatarDialog';
const opened=async p=>{
  await p.waitForSelector(dialog+'[open]');
  await p.waitForFunction(()=>document.querySelectorAll('#apGrid img').length===30&&
    [...document.querySelectorAll('#apGrid img')].every(i=>i.complete&&i.naturalWidth>0));
};
const closed=p=>p.locator(dialog).waitFor({state:'hidden'});
const back=async p=>p.evaluate(()=>history.back());
const visible=async(p,selector,n)=>p.waitForFunction(({selector,n})=>{
  const el=document.querySelector(selector+' .ap-thumb');
  return el&&el.getAttribute('src')==='/avatars/'+String(n).padStart(2,'0')+'.webp'&&el.naturalWidth>0&&
    el.getBoundingClientRect().width>=30&&getComputedStyle(el).visibility==='visible'&&getComputedStyle(el).opacity==='1';
},{selector,n});
const selected=p=>p.locator('#apGrid :checked').inputValue();
const sizes=[[320,640],[360,760],[390,844],[844,390],[768,1024],[1024,768],[1440,900],[1920,1080],[1280,960,2]];
async function layout(p){
  for(const [width,height,zoom=1] of sizes){
    await p.setViewportSize({width,height});
    const issues=await p.evaluate(async zoom=>{
      document.body.style.zoom=zoom;
      await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
      const issues=[],d=document.getElementById('profileAvatarDialog'),grid=document.getElementById('apGrid');
      const box=d.getBoundingClientRect();
      if(box.top<-1||box.left<-1||box.right>innerWidth+1||box.bottom>innerHeight+1)issues.push('界面越界');
      if(d.scrollWidth>d.clientWidth+1||grid.scrollWidth>grid.clientWidth+1||grid.clientHeight<44)issues.push('内容溢出');
      for(const el of d.querySelectorAll('input,button')){
        const r=el.getBoundingClientRect();
        if(r.width<43.5||r.height<43.5)issues.push([el.tagName,r.width,r.height]);
        if(el.tagName==='BUTTON'&&!el.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)))issues.push(['按钮被遮挡',el.id,r.x,r.y,r.width,r.height]);
      }
      return issues;
    },zoom);
    assert.deepEqual(issues,[],width+'x'+height+' @'+zoom+' '+JSON.stringify(issues));
    if([390,768,1440,844].includes(width))await shot(p,'dialog-'+width);
  }
  await p.evaluate(()=>document.body.style.zoom='');
  await p.setViewportSize({width:1280,height:900});
  console.log('PASS 30 张头像全部解码，'+sizes.length+' 个尺寸，含窄屏、横屏、平板、双倍缩放、44px 热区');
}
try{
  const admin=await user(actors.admin);
  await visible(admin,'#btnMenuAccount',0);
  await admin.hover('#btnMenuAccount');
  await visible(admin,'#btnMenuAccount',0);
  await admin.click('#btnMenuAccount');
  await admin.locator('#btnAccount').filter({hasText:'更换头像'}).waitFor();
  await shot(admin,'menu');
  await admin.click('#btnAccount');
  await opened(admin);
  await layout(admin);
  await admin.click('#apGrid input[value="14"]');
  await admin.keyboard.press('ArrowDown');
  assert.equal(await selected(admin),'20');
  await admin.keyboard.press('ArrowRight');
  assert.equal(await selected(admin),'21');
  await admin.click('#apSave');
  await closed(admin);
  await admin.hover('#btnMenuAccount');
  await visible(admin,'#btnMenuAccount',21);
  await admin.click('#btnMenuAccount');await admin.click('#btnSettings');
  await visible(admin,'#apSettingsImage',21);
  await shot(admin,'settings');
  await admin.click('#apSettingsEdit');await opened(admin);
  assert.equal(await selected(admin),'21');
  await admin.keyboard.press('Escape');await closed(admin);
  await admin.locator('#settings').waitFor();
  await admin.click('#apSettingsImage');await opened(admin);
  await back(admin);await closed(admin);
  assert.ok(await admin.locator('#settings').isVisible());
  console.log('PASS 桌面菜单、悬停、个人设置、键盘选图、Esc 和手势返回');
  const second=await user({token:a.users.issueToken(actors.admin.id)},true);
  await visible(second,'#btnMobileMenu',21);
  await second.tap('#btnMobileMenu');
  await visible(second,'#mpAvatarEdit',21);
  await shot(second,'mobile-menu');
  await second.tap('#mpAvatarEdit');await opened(second);
  await back(second);await closed(second);
  assert.ok(await second.locator('#mobileProfile').isVisible());
  await second.tap('#mpAvatarEdit');await opened(second);
  await second.tap('#apGrid input[value="29"]');await second.tap('#apSave');await closed(second);
  await visible(second,'#mpAvatarEdit',29);
  await second.tap('#mpIdentity');
  await visible(second,'#mpAccount',29);
  await second.tap('#mpBack');await second.tap('#btnMobileMenuClose');
  await visible(second,'#btnMobileMenu',29);
  await admin.click('#btnMenuAccount');
  await visible(admin,'#btnAccount',29);
  await admin.reload();
  await visible(admin,'#btnMenuAccount',29);
  const other=await user(actors.member);
  await visible(other,'#btnMenuAccount',0);
  await other.click('#btnMenuAccount');await other.click('#btnAccount');await opened(other);
  assert.equal(await selected(other),'0');
  console.log('PASS 手机触控、个人中心、返回与账号子页，第二设备和刷新同步，另一账号独立');
  await other.click('#apGrid input[value="9"]');
  await other.route('**/api/me/prefs',r=>r.fulfill({status:400,json:{error:'TEST'}}),{times:1});
  await other.click('#apSave');
  await other.locator('#apHint').filter({hasText:'保存失败'}).waitFor();
  assert.ok(await other.locator('#apSave').isEnabled());
  assert.equal(await selected(other),'9');
  let done;
  const ready=new Promise(r=>{done=r;});
  await other.route('**/api/me/prefs',async r=>{await ready;await r.fallback();},{times:1});
  await other.click('#apSave');
  await other.waitForSelector('#profileAvatarForm[aria-busy=true]');
  await other.keyboard.press('Escape');
  await back(other);
  await other.waitForFunction(()=>history.state.index>0);
  assert.ok(await other.locator(dialog).isVisible());
  done();await closed(other);
  await visible(other,'#btnMenuAccount',9);
  assert.equal(a.users.getPrefs(actors.member.id).avatar,9);
  assert.equal(a.users.getPrefs(actors.admin.id).avatar,29);
  assert.deepEqual(writes,[{avatar:21},{avatar:29},{avatar:9}]);
  assert.deepEqual(errors,[]);
  console.log('PASS 保存失败保留选择，保存中拦截返回与 Escape，无多余头像写入和脚本异常');
}finally{
  await browser.close();await a.close();
}
