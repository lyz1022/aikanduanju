// 强制登录版。新建本机临时库和测试家庭，真实 HTTP、SQLite 与网页，不连接站外。
import assert from 'node:assert/strict';
import path from 'node:path';
import {chromium,webkit} from 'playwright-core';
import {setup,markers} from './release24-acl-fixture.mjs';
const engine=process.argv.includes('--webkit')?webkit:chromium;
const a=await setup({accounts:true});
const browser=await engine.launch(engine===chromium?{channel:'chrome',args:['--mute-audio']}:{});
const {base,access,actors}=a,errors=[],external=[],requests=[],writes=[],denials=[];
const actor=name=>access.members().find(row=>row.username===name);
const localCalls=from=>requests.slice(from).filter(([,p])=>/^\/api\/(subscriptions|downloads|offline)(\/|$)/.test(p));
async function mobileMenu(page,downloads,subs) {
  await page.setViewportSize({width:390,height:844});
  for(const [id,expected] of [['navTasks',downloads],['navSubs',subs],['btnOffline',downloads]])
    assert.equal(await page.locator('#'+id).isVisible(),expected,id);
  await page.click('#btnMobileMenu');
  await page.locator('#mobileProfile[open]').waitFor();
  for(const id of ['btnDownloads','navSubs','btnManage','btnLibrary'])
    assert(!await page.locator('#mobileProfile [data-profile-action='+id+']').isVisible(),id);
  if(captures)await page.screenshot({path:path.join(captures,'r24-create-'+engine.name()+'-mobile-'+(subs?'both':downloads?'downloads':'watch')+'.png'),animations:'disabled'});
  await page.click('#btnMobileMenuClose');
  await page.locator('#mobileProfile[open]').waitFor({state:'detached'});
  await page.setViewportSize({width:1280,height:900});
}
async function grantLinks(panel) {
  const checkbox=name=>panel.getByLabel(name,{exact:true});
  const download=checkbox('下载与本地观看'),share=checkbox('分享片单');
  const related=['个人订阅','管理下载任务','文件管理'].map(checkbox);
  await download.uncheck();
  await share.check();
  assert(!await download.isChecked());
  for(const el of related){
    assert(await el.isEnabled()&&!await el.isChecked());
    await el.check();assert(await download.isChecked());
    await el.uncheck();assert(await download.isChecked());
    await download.uncheck();
  }
  for(const el of related)await el.check();
  await download.focus();await download.press('Space');
  assert(!await download.isChecked()&&await share.isChecked());
  for(const el of related)assert(!await el.isChecked()&&await el.isEnabled());
  await share.uncheck();
}
const profiles=[[360,760,1],[390,844,1],[768,1024,1],[1024,768,1],[1440,900,1],[1920,1080,1],[1280,960,2]];
const captures=process.env.AIKAN_CREATE_EVIDENCE;
async function createSizes(page,dialog,variant=''){
  const dimensions=[...profiles,[320,640,1],[844,390,1],[960,720,2]];
  for(const [width,height,zoom] of dimensions){
    await page.setViewportSize({width,height});
    await page.evaluate(zoom=>document.body.style.zoom=zoom,zoom);
    const problems=await dialog.evaluate(async(d)=>{
      await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
      const box=d.getBoundingClientRect(),content=d.querySelector('.ac-content');
      const problems=[];
      if(box.top< -1||box.bottom>innerHeight+1||box.left< -1||box.right>innerWidth+1)problems.push('弹窗越界');
      if(content.scrollWidth>content.clientWidth+1||d.scrollWidth>d.clientWidth+1||content.clientHeight<44)problems.push('表单溢出');
      for(const el of d.querySelectorAll('button,.ac-field,.ac-checks label,.tv-avatars label,.tv-recording label')){
        const b=el.getBoundingClientRect();
        if(!b.width||!b.height)continue;
        if(b.left<0||b.right>innerWidth+1||b.width<43.5||b.height<43.5)problems.push(['操作热区',el.className,el.textContent.slice(0,12),b.left,b.right,b.height]);
        if(el.tagName==='BUTTON'&&(!el.textContent.trim()&&!el.getAttribute('aria-label')||
            b.top<0||b.bottom>innerHeight+1||!el.contains(document.elementFromPoint(b.x+b.width/2,b.y+b.height/2))))
          problems.push('按钮遮挡');
      }
      return problems;
    });
    assert.deepEqual(problems,[],width+'×'+height+' @'+zoom+' '+JSON.stringify(problems));
    await page.mouse.move(1,1);
    if(captures&&[390,844,768,1024,1440,1280].includes(width))
      await page.screenshot({path:path.join(captures,'r24-create-'+variant+engine.name()+'-'+width+'x'+height+'-'+zoom+'.png'),animations:'disabled'});
  }
  await page.evaluate(()=>document.body.style.zoom='');
  await page.setViewportSize({width:1280,height:900});
  console.log(variant?'电视账号创建弹窗布局':'创建弹窗布局',dimensions.length,'个尺寸，含手机横屏和双倍缩放');
}
const open=async(user,path='/',mature=false)=>{
  const page=await browser.newPage({viewport:{width:1280,height:900},serviceWorkers:'block'});
  await page.route('**/*',route=>new URL(route.request().url()).origin===base?route.continue():route.abort());
  page.setDefaultTimeout(12000);
  page.on('pageerror',err=>errors.push(err.name+': '+err.message.slice(0,90)));
  page.on('response',r=>{
    const pathname=new URL(r.url()).pathname;
    if(r.status()>=400&&pathname.startsWith('/api/'))denials.push([r.status(),pathname]);
  });
  page.on('request',r=>{
    const u=new URL(r.url());
    if(u.protocol.startsWith('http')&&u.origin!==base)external.push(u.origin);
    if(u.pathname==='/api/accounts'&&r.method()==='POST'){
      const {password,...input}=r.postDataJSON();
      writes.push(input);
    }
    if(u.pathname.startsWith('/api/'))requests.push([r.method(),u.pathname,u.searchParams.get('source')]);
  });
  await page.addInitScript(({key,mature})=>{
    if(!sessionStorage.getItem('user-started')){
      if(mature)localStorage.setItem('hg_adult_enabled_v1','1');
      localStorage.setItem('hg_user_token',key);sessionStorage.setItem('user-started','1');
    }
  },{key:user.token,mature});
  await page.goto(base+path);
  await page.waitForSelector('html[data-account-only=true]:not([data-account-check])');
  return page;
};
const by=(root,name)=>root.getByRole('button',{name,exact:true});
async function settings(page){
  await page.click('#btnMenuAccount');
  await page.locator('#btnSettings:visible,[data-profile-action=btnSettings]:visible').first().click();
  await page.locator('#settings').waitFor();
  assert(!/Token|关闭家庭模式|启用家庭模式|注册/.test(await page.locator('#settings').innerText()));
}
const sizes=async(page,view)=>{
  for(const [width,height,zoom] of profiles){
    await page.setViewportSize({width,height});
    await page.evaluate(zoom=>document.body.style.zoom=zoom,zoom);
    const issues=await page.evaluate(async()=>{
      await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
      const el=document.getElementById('familyPanel'),problems=[];
      if(document.documentElement.scrollWidth>window.innerWidth+1)problems.push('横向滚动');
      for(const button of el.querySelectorAll('button,select,input:not([type=checkbox]),label:has(input[type=checkbox])')){
        const b=button.getBoundingClientRect();
        if(!b.width||!b.height)continue;
        if(b.left<-1||b.right>innerWidth+1||b.height<43.5||b.width<43.5)
          problems.push([button.tagName,button.textContent,b.left,b.width,b.height]);
        if(button.tagName==='BUTTON'&&!button.textContent.trim()&&!button.getAttribute('aria-label'))problems.push('按钮无名称');
      }
      return problems;
    });
    assert.deepEqual(issues,[],view+' '+width+'×'+height+' @'+zoom+' '+JSON.stringify(issues));
  }
  await page.evaluate(()=>document.body.style.zoom='');
  await page.setViewportSize({width:1280,height:900});
  console.log('账号布局',view,profiles.map(([w,h,z])=>w+'×'+h+'@'+z).join(' '));
};
const adminPanel=async page=>{
  await settings(page);
  const panel=page.locator('#familyPanel');
  await page.click('#familyToggle');
  await by(panel,'创建账号').waitFor();
  assert.equal(await by(panel,'编辑 test_admin').count(),0);
  return panel;
};
const waitSaved=async(page,text)=>page.waitForFunction(text=>document.getElementById('familyStatus').textContent===text,text);
const yes=page=>page.once('dialog',d=>d.accept());
const closeLayer=async(page,button)=>{
  const level=await page.evaluate(()=>history.state.index);
  await page.click(button);
  await page.waitForFunction(level=>history.state.index<level,level);
};
const expectSources=async(page,ids,active)=>{
  assert.deepEqual(await page.locator('#sourceSelect option').evaluateAll(list=>list.map(r=>r.value)),ids);
  assert.deepEqual(await page.locator('#sourceChoices button').evaluateAll(list=>list.map(r=>r.dataset.source)),ids);
  assert.equal(await page.locator('#sourceSelect').inputValue(),active);
};
let page;
try{
  page=await open(actors.admin);
  await mobileMenu(page,true,true);
  const panel=await adminPanel(page);
  for(const id of ['btnLibrary','btnSettingsSources'])assert(await page.locator('#settings #'+id).isVisible(),id);
  assert.match(await panel.innerText(),/旧受限档案/);
  await sizes(page,'账号列表');
  const dialog=page.getByRole('dialog',{name:'创建账号',exact:true});
  const launch=by(panel,'创建账号');
  const depth=await page.evaluate(()=>history.state.index);
  const startCreate=async()=>{
    await launch.click();
    await dialog.waitFor();
    await page.waitForFunction(depth=>history.state.index===depth+1,depth);
    assert.equal(await panel.locator('form').count(),0);
    assert.equal(await dialog.getByLabel('初始密码').inputValue(),'');
    assert.equal(await dialog.getByLabel('账号名',{exact:true}).inputValue(),'');
  };
  for(const close of ['cancel','escape','back','cross']){
    await startCreate();
    await dialog.getByLabel('账号名',{exact:true}).fill('取消样本');
    await dialog.getByLabel('初始密码').fill('discard-only-here');
    if(close==='cancel')await by(dialog,'取消').click();
    else if(close==='escape')await page.keyboard.press('Escape');
    else if(close==='back')await page.goBack();
    else await by(dialog,'关闭创建账号').click();
    await dialog.waitFor({state:'hidden'});
    await page.waitForFunction(depth=>history.state.index===depth&&document.activeElement?.id==='akCreateAccountButton',depth);
    assert(await panel.isVisible());
    await page.locator('#akCreateAccount input').first().waitFor({state:'detached'});
    assert.equal(actor('取消样本'),undefined);
  }
  await startCreate();
  assert(!/分级站点|18\+/.test(await dialog.innerText()));
  assert.equal(await dialog.locator('input[type=checkbox]:checked').count(),0);
  await dialog.getByLabel('角色',{exact:true}).selectOption('child');
  assert(!await dialog.getByLabel('个人订阅').isVisible());
  await dialog.getByLabel('角色',{exact:true}).selectOption('member');
  await dialog.getByLabel('河马剧场').check();
  await grantLinks(dialog);
  await dialog.getByLabel('个人订阅').check();
  await createSizes(page,dialog);
  await dialog.getByLabel('账号名',{exact:true}).fill('test_member');
  await dialog.getByLabel('初始密码').fill('duplicate-local-test');
  await by(dialog,'创建账号').click();
  await dialog.getByText('账号名已被占用',{exact:true}).waitFor();
  assert.deepEqual(denials.splice(0),[[409,'/api/accounts']]);
  assert.equal(await dialog.getByLabel('初始密码').inputValue(),'');
  assert(await dialog.getByLabel('河马剧场').isChecked());
  assert(await dialog.getByLabel('个人订阅').isChecked());
  let resume;
  const responseAllowed=new Promise(resolve=>{resume=resolve;});
  await page.route('**/api/accounts',async route=>{await responseAllowed;await route.fallback();},{times:1});
  await dialog.getByLabel('账号名',{exact:true}).fill('新成员');
  await dialog.getByLabel('初始密码').fill('only-local-test');
  await by(dialog,'创建账号').click();
  try{
    await dialog.locator('form[aria-busy=true]').waitFor();
    assert(await by(dialog,'取消').isDisabled());
    await page.keyboard.press('Escape');
    await page.goBack();
    await page.waitForFunction(depth=>history.state.index===depth+1,depth);
    assert(await dialog.isVisible());
    assert(await panel.isVisible());
  }finally{resume();}
  await waitSaved(page,'账号已创建');
  assert(!await dialog.isVisible());
  assert(await by(panel,'编辑 新成员').evaluate(el=>el===document.activeElement));
  assert.equal(writes.filter(w=>w.action==='create'&&w.username==='新成员').length,1);
  const uid=actor('新成员').id;
  assert.equal(writes.at(-1).adult,false);
  assert.deepEqual(actor('新成员').platforms,['hema']);
  assert.deepEqual(actor('新成员').grants.sort(),['download','subscribe']);
  const edit=()=>by(panel,'编辑 新成员').click();
  await edit();await sizes(page,'编辑成员');
  await grantLinks(panel);
  for(const flag of ['文件管理','个人订阅','管理下载任务','分享片单'])await panel.getByLabel(flag,{exact:true}).check();
  await panel.getByLabel('红果短剧').check();
  yes(page);await by(panel,'保存授权').click();
  await waitSaved(page,'授权已保存');
  assert.deepEqual(actor('新成员').grants.sort(),['download','files','share','subscribe','tasks']);
  console.log('创建与编辑','订阅、任务或文件管理自动勾选下载，取消下载会清除这三项，分享片单保持独立。');
  await edit();page.once('dialog',d=>d.dismiss());await by(panel,'停用账号').click();
  assert.equal(actor('新成员').enabled,true);
  yes(page);await by(panel,'停用账号').click();await waitSaved(page,'账号已停用');
  assert.equal(actor('新成员').enabled,false);
  await edit();await by(panel,'启用账号').click();await waitSaved(page,'账号已启用');
  assert.equal(actor('新成员').enabled,true);
  await edit();await by(panel,'重设密码').click();
  await panel.getByLabel('新密码').fill('only-local-reset');
  yes(page);await by(panel,'确认重设').click();
  await waitSaved(page,'密码已重设');
  assert.equal(a.users.verifyPassword(uid,'only-local-reset'),true);
  assert.equal(a.users.verifyPassword(uid,'only-local-test'),false);
  assert.equal(await panel.locator('input[type=password]').count(),0);
  assert(!await page.evaluate(()=>Object.values(localStorage).concat(Object.values(sessionStorage)).some(v=>/only-local-(reset|test)/.test(v))));
  await by(panel,'编辑 test_guest').click();
  assert.equal(await panel.getByLabel('角色',{exact:true}).inputValue(),'');
  assert(await by(panel,'保存授权').isDisabled());
  await by(panel,'取消').click();
  console.log('管理',writes.map(w=>w.action),'新建、独立授权、取消停用、停用、启用、重设和旧账号保护通过');
  await page.close();
  page=await open(actors.admin,'/',true);
  const maturePanel=await adminPanel(page);
  await by(maturePanel,'编辑 新成员').click();
  await maturePanel.getByLabel('分级站点').check();
  yes(page);await by(maturePanel,'保存授权').click();await waitSaved(page,'授权已保存');
  assert.equal(writes.at(-1).adult,true);
  assert(actor('新成员').platforms.includes('huangguo'));
  await page.close();
  page=await open(actors.admin);
  const hidden=await adminPanel(page);
  await by(hidden,'编辑 新成员').click();
  assert(!/分级站点|18\+/.test(await hidden.innerText()));
  await hidden.getByLabel('红果短剧').uncheck();
  yes(page);await by(hidden,'保存授权').click();await waitSaved(page,'授权已保存');
  assert.deepEqual(writes.at(-1).platforms,['hema']);
  assert.deepEqual(actor('新成员').platforms,['hema','huangguo']);
  await page.close();
  page=await open(actors.admin,'/',true);
  const adultPanel=await adminPanel(page);
  await by(adultPanel,'编辑 新成员').click();
  assert.equal(await adultPanel.getByLabel('角色',{exact:true}).count(),0);
  assert.match(await adultPanel.locator('.ac-kind').innerText(),/成员/);
  await adultPanel.getByLabel('分级站点',{exact:false}).uncheck();
  for(const box of await adultPanel.locator('fieldset').last().locator('input').all())if(await box.isChecked())await box.uncheck();
  yes(page);await by(adultPanel,'保存授权').click();await waitSaved(page,'授权已保存');
  assert.equal(actor('新成员').role,'member');
  assert.deepEqual(actor('新成员').platforms,['hema']);
  console.log('分级','关闭时隐藏并保留，编辑时类型只读，修改平台不改变成员类型');
  await page.close();
  const member=access.auth(access.login('新成员','only-local-reset').token);
  const before=requests.length;
  page=await open(member,'/?source=hongguo&id=1000000101');
  await expectSources(page,['__all','hema'],'hema');
  assert.equal(await page.locator('#brand').getAttribute('title'),'返回河马剧场首页');
  await page.click('#btnMenuSource');
  await page.click('#sourceChoices [data-source=__all]');
  await expectSources(page,['__all','hema'],'__all');
  await page.click('#brand');
  await expectSources(page,['__all','hema'],'hema');
  assert.equal(await page.isVisible('#navSubs'),false);
  assert.equal(await page.isVisible('#navTasks'),false);
  assert(!await page.isVisible('#btnOffline'));
  await mobileMenu(page,false,false);
  await page.click('#btnMenuHistory');
  assert(!await page.isVisible('#btnDownloads'));
  assert(!requests.slice(before).some(([method,path,source])=>path==='/api/sources/active'||source==='hongguo'||path==='/api/detail'));
  await settings(page);
  assert(!/下载与媒体库|订阅管理/.test(await page.locator('#settings').innerText()));
  for(const id of ['btnLibrary','btnSettingsSources'])assert(!await page.locator('#settings #'+id).isVisible(),id);
  assert(!await page.isVisible('#familyPanel'));
  await page.click('#tvAccountsToggle');
  const tv=page.locator('#tvAccountsBody');
  const tvDialog=page.getByRole('dialog',{name:'创建电视账号',exact:true});
  const openTV=by(tv,'创建电视账号'),tvDepth=await page.evaluate(()=>history.state.index);
  async function startTV(){
    await openTV.click();await tvDialog.waitFor();
    await page.waitForFunction(depth=>history.state.index===depth+1,tvDepth);
    assert.equal(await tv.locator('form').count(),0);
    assert.equal(await tvDialog.getByLabel('电视昵称').inputValue(),'');
    assert.equal(await tvDialog.getByLabel('六位数字密码').inputValue(),'');
    assert.equal(await tvDialog.getByLabel('同步观看记录').isChecked(),false);
    assert(!/红果|分级站点/.test(await tvDialog.innerText()));
  }
  for(const method of ['cancel','escape','back','cross']){
    await startTV();
    await tvDialog.getByLabel('六位数字密码').fill('005038');
    if(method==='cancel')await by(tvDialog,'取消').click();
    else if(method==='escape')await page.keyboard.press('Escape');
    else if(method==='back')await page.goBack();
    else await by(tvDialog,'关闭创建电视账号').click();
    await tvDialog.waitFor({state:'hidden'});
    await page.waitForFunction(depth=>history.state.index===depth&&document.activeElement?.id==='akCreateTVAccountButton',tvDepth);
    await page.locator('#akCreateTVAccount input').first().waitFor({state:'detached'});
  }
  await startTV();
  await createSizes(page,tvDialog,'tv-');
  await tvDialog.getByRole('button',{name:/选择头像/}).click();
  assert.equal(await tvDialog.getByRole('radio').count(),30);
  await tvDialog.getByRole('radio',{name:'熊猫侠'}).check();
  await page.setViewportSize({width:390,height:844});
  if(captures)await page.screenshot({path:path.join(captures,'r24-create-tv-'+engine.name()+'-avatars.png'),animations:'disabled'});
  await page.setViewportSize({width:1280,height:900});
  await tvDialog.getByRole('button',{name:/选择头像/}).click();
  await tvDialog.getByLabel('电视昵称').fill('夏日屏幕');
  await tvDialog.getByLabel('六位数字密码').fill('654832');
  await by(tvDialog,'创建电视账号').click();
  await tvDialog.getByText('请至少选择一个平台').waitFor();
  await tvDialog.getByLabel('河马剧场').check();
  await tvDialog.getByLabel('同步观看记录').check();
  let releaseTV;
  const tvReady=new Promise(resolve=>{releaseTV=resolve;});
  await page.route('**/api/me/tv-accounts',async route=>{await tvReady;await route.fallback();},{times:1});
  await by(tvDialog,'创建电视账号').click();
  try{
    await tvDialog.locator('form[aria-busy=true]').waitFor();
    assert(await by(tvDialog,'取消').isDisabled());
    await page.keyboard.press('Escape');await page.goBack();
    await page.waitForFunction(depth=>history.state.index===depth+1,tvDepth);
    assert(await tvDialog.isVisible());
  }finally{releaseTV();}
  await tv.getByText('夏日屏幕',{exact:true}).waitFor();
  assert(!await tvDialog.isVisible());
  assert(await by(tv,'编辑').evaluate(el=>el===document.activeElement));
  assert.match(await tv.innerText(),/同步记录/);
  assert.equal(await tv.locator('img').first().getAttribute('src'),'/avatars/29.webp');
  assert.equal(requests.filter(([method,path])=>method==='POST'&&path==='/api/me/tv-accounts').length,1);
  await startTV();
  await tvDialog.getByLabel('电视昵称').fill('夏日屏幕');
  await tvDialog.getByLabel('六位数字密码').fill('005038');
  await tvDialog.getByLabel('河马剧场').check();
  await by(tvDialog,'创建电视账号').click();
  await tvDialog.getByText(/电视昵称已使用/).waitFor();
  assert.equal(await tvDialog.getByLabel('六位数字密码').inputValue(),'');
  assert(await tvDialog.getByLabel('河马剧场').isChecked());
  assert.deepEqual(denials.splice(0),[[400,'/api/me/tv-accounts']]);
  await by(tvDialog,'取消').click();
  assert(!(await a.req(actors.admin,'me/tv-accounts')).text.includes('夏日屏幕'));
  console.log('子账号','仅河马，禁止链接访问红果，品牌与菜单回到河马，自建电视账号对管理员的个人列表不可见');
  assert.deepEqual(localCalls(before),[]);
  await page.close();
  const noDownload=requests.length;
  page=await open(actors.member,'/?manage=1');
  assert(!await page.isVisible('#manageModal'));
  for(const id of ['navTasks','navSubs','btnOffline'])assert(!await page.isVisible('#'+id));
  await expectSources(page,['__all','hongguo','hema'],'hongguo');
  await page.click('#btnMenuSource');
  await page.click('#sourceChoices [data-source=hema]');
  await expectSources(page,['__all','hongguo','hema'],'hema');
  await page.click('#brand');await expectSources(page,['__all','hongguo','hema'],'hongguo');
  await page.locator('#q').fill('未授权样片');await page.keyboard.press('Enter');
  await page.locator('#grid .card[data-id="1000000105"]').first().click();
  await page.locator('#dEps .ep-play').first().waitFor();
  for(const id of ['dDownload','dSubscribe'])assert(!await page.isVisible('#'+id));
  assert(!await page.locator('#dEps .epdl:not(.done)').first().isVisible());
  await page.locator('#dEps .epdl:not(.done)').first().evaluate(b=>b.click());
  await page.evaluate(()=>['btnOffline','navTasks','navSubs','dDownload','dSubscribe'].forEach(id=>document.getElementById(id).click()));
  assert(!await page.isVisible('#offlinePage'));assert(!await page.isVisible('#subscriptionsModal'));
  await page.goto(base+'/#offline/detail?source=hongguo&seriesId=1000000101');
  await page.waitForSelector('html[data-account-only=true]:not([data-account-check])');
  await page.locator('#grid .card').first().waitFor();
  assert(!page.url().includes('#offline'));assert(!await page.isVisible('#offlinePage'));
  assert.deepEqual(localCalls(noDownload),[]);
  console.log('无下载授权','普通成员可浏览授权源。搜索、详情、旧链接、隐藏入口均不访问任务、订阅或片库。');
  await page.close();
  await a.family.library.ready;
  a.family.claimLocal(actors.trusted.id,'hongguo','1000000101');
  page=await open(actors.trusted);
  await mobileMenu(page,true,true);
  await page.locator('#q').fill(markers[0]);await page.keyboard.press('Enter');
  await page.locator('#grid .card[data-id="1000000101"]').first().click();
  await page.locator('#dEps .epdl.done').first().click();
  await page.waitForFunction(()=>document.querySelector('#video').currentTime>0);
  assert((await page.locator('#video').evaluate(v=>v.currentSrc)).includes('/api/downloads/'));
  assert(!requests.some(([method,path])=>method==='POST'&&path==='/api/downloads'));
  await closeLayer(page,'#btnClosePlayer');
  console.log('分集','已授权并关联本季的成员可点选并播放本地文件');
  await page.click('#dSubscribe');
  await page.waitForSelector('#subscribeModal');
  assert.equal(await page.inputValue('#sub-delivery'),'auto');
  assert(await page.isEnabled('#sub-delivery option[value=auto]'));
  assert(await page.isEnabled('#sub-template option[value=notify]'));
  assert(!/站点共享/.test(await page.locator('#subscribeModal').innerText()));
  await closeLayer(page,'#subCancel');
  await page.click('#navSubs');
  await page.waitForSelector('#subscriptionsModal');
  assert(await page.isVisible('#subsDownloads'));
  await page.waitForSelector('#subsList .sub-empty');
  await page.click('#subsClose');
  await page.close();
  const granted=async(name,grants)=>{
    const r=access.change(actors.admin,{action:'create',role:'member',username:name,password:'local-grants',
      platforms:['hongguo'],grants,revision:access.revision()});
    const user=access.auth(access.login(name,'local-grants').token);
    assert.equal(user.id,r.uid);return user;
  };
  const submit=await granted('仅下载',['download']);
  const dlOnly=requests.length;
  page=await open(submit,'/?source=hongguo&id=1000000105');
  await mobileMenu(page,true,false);
  await page.waitForSelector('#dEps .epdl:not(.done)');
  assert(!await page.isVisible('#dSubscribe'));
  assert(!await page.isVisible('#navSubs'));assert(await page.isVisible('#btnOffline'));
  assert(await page.isVisible('#navTasks'));
  await page.click('#dDownload');
  await page.waitForSelector('#downloadModal');
  assert(!await page.isVisible('#btnDlOrganize'));
  const result=page.waitForResponse(r=>new URL(r.url()).pathname==='/api/downloads'&&r.request().method()==='POST');
  await page.click('#btnDlOk');
  assert((await result).ok());
  await page.waitForSelector('#downloadModal',{state:'hidden'});
  await page.waitForSelector('#downloadsModal .histtitle');
  assert(!await page.isVisible('#btnDlLibrary'));assert(!await page.isVisible('#tasksSubscriptions'));
  assert(!await page.isVisible('#downloadsModal [data-filter="已隐藏"]'));
  assert.equal(await page.locator('#dlList .dlacts button:not(.dl-more)').count(),0);
  await page.locator('#dlList .dl-more').first().click();
  assert.equal(await page.locator('.dl-more-panel[open] .dl-secondary button').count(),0);
  await page.locator('.dl-more-panel[open] button[aria-label=关闭]').click();
  await closeLayer(page,'#btnDlClose');
  await page.close();
  page=await open(submit,'/?source=hongguo&id=1000000101');
  await page.waitForSelector('#dEps .epdl:not(.done)');
  const count=a.downloads.list().tasks.length;
  const duplicate=page.waitForResponse(r=>new URL(r.url()).pathname==='/api/downloads'&&r.request().method()==='POST');
  await page.locator('#dEps .epdl:not(.done)').first().click();
  const reuse=await (await duplicate).json();
  assert.equal(reuse.reused,true);assert.equal(reuse.status,'done');
  assert.equal(a.downloads.list().tasks.length,count);
  await page.waitForSelector('#dEps .epdl.done');
  assert.match(await page.textContent('#toast'),/已下载/);
  await page.click('#btnOffline');
  await page.locator('.of-grid .of-name').filter({hasText:markers[0]}).click();
  await page.waitForSelector('.of-episodes button');
  assert(!await page.isVisible('.of-subscription'));
  if(captures)await page.screenshot({path:path.join(captures,'r24-create-'+engine.name()+'-member-season.png'),animations:'disabled'});
  assert(!await page.isVisible('.of-edit'));
  assert(!await by(page,'文件管理').first().isVisible());
  await page.click('.of-unlist');
  await page.locator('dialog.of-dialog[open] button').filter({hasText:'返回'}).click();
  assert(a.family.localScope(submit.id)('hongguo','1000000101'));
  await page.click('.of-unlist');
  await page.locator('dialog.of-dialog[open] button').filter({hasText:'移出本季'}).click();
  await page.waitForSelector('.of-grid .of-name');
  assert(!a.family.localScope(submit.id)('hongguo','1000000101'));
  assert(a.family.localScope(actors.trusted.id)('hongguo','1000000101'));
  assert(!a.family.localScope(actors.admin.id)('hongguo','1000000105'));
  assert(!localCalls(dlOnly).some(([,p])=>p.startsWith('/api/subscriptions')));
  assert(!/查缺补集|订阅/.test(await page.locator('.of-grid').innerText()));
  console.log('独立授权','仅下载可查看自己的任务和片单，不能调序、订阅或删文件。重复下载复用，移出本季不影响其他账号。');
  await page.close();
  const shared=await granted('共享清理样本',['download']);
  a.family.claimLocal(shared.id,'hongguo','1000000104');
  page=await open(actors.admin);
  const usage=await adminPanel(page);
  const clear=by(usage,'清空 共享清理样本 的下载内容');
  await clear.waitFor();
  assert(!await by(usage,'清空 test_admin 的下载内容').count());
  assert.equal(await usage.locator('.ac-usage').count(),access.members().length-1);
  const usageText=await usage.innerText();
  assert(![...markers,'未授权样片'].some(label=>usageText.includes(label)));
  for(const [width,height] of [[390,844],[1024,768]]){
    await page.setViewportSize({width,height});
    await clear.scrollIntoViewIfNeeded();
    assert(await clear.isEnabled());
    assert(await usage.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
    if(captures)await page.screenshot({path:path.join(captures,'r24-create-'+engine.name()+'-usage-'+width+'.png'),animations:'disabled'});
  }
  const planned=async accept=>{
    const confirmation=page.waitForEvent('dialog');
    const click=clear.click();
    const prompt=await confirmation;
    const text=prompt.message();
    assert(![...markers,'未授权样片'].some(label=>text.includes(label)));
    assert.match(text,/共用.*将保留/);assert.match(text,/不会释放磁盘空间/);
    assert.match(text,/自动补集/);assert.match(text,/失败重试/);
    await (accept?prompt.accept():prompt.dismiss());
    await click;
  };
  await planned(false);
  assert(a.family.localScope(shared.id)('hongguo','1000000104'));
  assert(!requests.some(([,p])=>p==='/api/accounts/storage/clear'));
  await planned(true);
  await waitSaved(page,'已清空该成员的下载内容');
  assert(!a.family.localScope(shared.id)('hongguo','1000000104'));
  assert(a.family.localScope(actors.admin.id)('hongguo','1000000104'));
  assert.equal(a.downloads.list().tasks.length,count);
  assert.equal(requests.filter(([,p])=>p==='/api/accounts/storage/clear').length,1);
  assert(await clear.isDisabled());
  console.log('成员空间','主管理员仅见空间汇总，取消不清理，确认仅发送一次清理。共用内容保留，账号不切换。');
  // 此成员拥有一份独占合成视频，与其他账号共用的另一季已从本人片库隐藏。
  const privateClear=by(usage,'清空 仅下载 的下载内容');
  await privateClear.click();
  await page.waitForFunction(()=>document.getElementById('familyStatus').textContent.includes('同卷回收区'));
  assert.deepEqual(denials.splice(0),[[403,'/api/accounts/storage/preview']]);
  assert(a.family.localScope(submit.id)('hongguo','1000000105'));
  const volumes=(await a.req(actors.admin,'recycle')).data.volumes;
  assert.equal(volumes.length,1);
  const volume=volumes[0];
  assert.equal((await a.req(actors.admin,'recycle/settings',{volume:volume.id,revision:volume.revision,
    enabled:true,days:7,limitGiB:20,automatic:false})).status,200);
  const snapshot=page.waitForEvent('dialog');
  const click=privateClear.click();
  const modal=await snapshot;
  assert.match(modal.message(),/独占视频.*同卷回收区.*不会立即释放空间/);
  assert(![...markers,'未授权样片'].some(label=>modal.message().includes(label)));
  await modal.accept();await click;
  await waitSaved(page,'已清空该成员的下载内容');
  assert(!a.family.localScope(submit.id)('hongguo','1000000105'));
  assert(a.family.localScope(actors.trusted.id)('hongguo','1000000101'));
  assert(await privateClear.isDisabled());
  console.log('独占文件','未开同卷回收区先阻止。开启后预览空间，不含私有剧名，确认清理后共享季仍保留。');
  await page.close();
  const create=access.change(actors.admin,{action:'create',role:'member',username:'未分配',password:'no-source-test',
    platforms:[],grants:[],revision:access.revision()});
  const empty=access.auth(access.login('未分配','no-source-test').token);
  assert.equal(empty.id,create.uid);
  const initial=requests.length;
  page=await open(empty,'/?source=hongguo&id=1000000101');
  await page.click('#brand');
  assert.equal(await page.locator('#sourceSelect option').count(),0);
  assert.equal(await page.locator('#sourceChoices button').count(),0);
  assert(!await page.locator('#btnMenuSource').isVisible());
  assert(!requests.slice(initial).some(([,path])=>['/api/home','/api/detail'].includes(path)));
  assert.deepEqual(localCalls(initial),[]);
  await page.close();
  console.log('无可见平台','不请求红果默认源，无菜单残留');
  page=await open(actors.admin,'/',true);
  await page.evaluate(id=>localStorage.setItem('hg_search_history_v1:u'+id,
    JSON.stringify({general:['隐私词条'],adult:['隐私词条']})),actors.admin.id);
  await page.locator('#q').focus();
  await page.waitForFunction(()=>document.getElementById('searchSuggestions').innerText.includes('隐私词条'));
  await page.keyboard.press('Escape');
  const guardian=await adminPanel(page);
  await by(guardian,'编辑 test_child').click();
  await sizes(page,'儿童账号');
  await by(guardian,'核准短剧').click();
  const options=guardian.getByLabel('本地分季');
  await options.waitFor();
  const titles=await options.locator('option').allTextContents();
  assert(!titles.some(t=>t.includes(markers[2])));
  await options.selectOption({index:titles.findIndex(t=>t.includes(markers[0]))});
  await by(guardian,'核准观看').click();
  await by(guardian,'撤销核准').waitFor();
  assert(a.family.allowed(actors.child.id,{source:'hongguo',seriesId:'1000000101'}));
  await by(guardian,'撤销核准').click();await by(guardian,'核准观看').waitFor();
  assert(!a.family.allowed(actors.child.id,{source:'hongguo',seriesId:'1000000101'}));
  await by(guardian,'核准观看').click();await by(guardian,'撤销核准').waitFor();
  await by(guardian,'返回编辑').click();
  // 从管理员切入儿童，保留既有浏览器缓存、分级显示偏好及管理员搜索词。
  await page.addInitScript(({forbidden,hidden})=>{
    if(sessionStorage.getItem('check-transition'))return;
    sessionStorage.setItem('check-transition','1');
    const stats=window.visibilityStats={frames:0,dom:0,leaks:new Set(),shown:0};
    const inspect=()=>{
      if(!document.body)return;
      const text=document.body.innerText,q=document.getElementById('q');
      if(forbidden.some(word=>text.includes(word)||q?.getClientRects().length&&q.value.includes(word)))stats.leaks.add('名称');
      for(const img of document.querySelectorAll('img,video')){
        if(img.getClientRects().length&&hidden.some(id=>(img.currentSrc||img.src||'').includes(id)))stats.leaks.add('媒体链接');
      }
      stats.shown=Math.max(stats.shown,document.querySelectorAll('#offlinePage .of-grid article').length);
      const tip=document.getElementById('searchSuggestions');
      if(tip?.getClientRects().length&&tip.innerText.trim())stats.leaks.add('搜索建议');
    };
    const frame=()=>{stats.frames++;inspect();requestAnimationFrame(frame);};
    requestAnimationFrame(frame);
    new MutationObserver(()=>{stats.dom++;inspect();}).observe(document,{childList:true,subtree:true,attributes:true,
      attributeFilter:['class','hidden','src','data-account-check']});
  },{forbidden:[...markers.slice(1),'未授权样片','隐私词条','分级站点'],hidden:[a.task(1000000102).id,a.task(1000000103).id,a.task(1000000104).id]});
  yes(page);await by(guardian,'进入儿童档案').click();
  await page.waitForSelector('html.ak-limited:not([data-account-check])');
  assert(!await page.isVisible('#btnOffline'));
  await page.locator('.of-grid .of-name').first().waitFor();
  assert.deepEqual(await page.locator('.of-grid .of-name').allTextContents(),[markers[0]]);
  await page.locator('#q').focus();await page.keyboard.press('ArrowDown');await page.waitForTimeout(180);
  await page.keyboard.press('Escape');
  const checked=await page.evaluate(()=>({...window.visibilityStats,leaks:[...window.visibilityStats.leaks]}));
  assert(checked.frames>0&&checked.dom>0);assert.deepEqual(checked.leaks,[]);assert.equal(checked.shown,1);
  console.log('C02.1 账号制',checked);
  assert.equal(access.auth(actors.admin.token),null);
  await settings(page);
  assert(!await page.isVisible('#familyPanel'));assert(!await page.isVisible('#tvAccountPanel'));
  await page.click('#btnMenuAccount');yes(page);await page.click('#btnLogout');
  await page.waitForSelector('#akSignInForm');
  assert.equal(await page.inputValue('#akPassword'),'');
  assert(!/Token|注册|家庭模式/.test(await page.locator('body').innerText()));
  for(const role of ['member','trusted','guest','admin']){
    await page.fill('#akUsername','test_'+role);await page.fill('#akPassword','test-only-'+role);
    await page.click('#akSignInSubmit');await page.waitForSelector('html[data-account-only=true]:not([data-account-check])');
    const full=role==='admin',usable=role!=='guest',privileged=full||role==='trusted';
    assert.equal(await page.isVisible('#navSubs'),privileged);
    assert.equal(await page.isVisible('#navTasks'),privileged);
    assert.equal(await page.isVisible('#btnOffline'),privileged);
    assert.equal(await page.isVisible('#btnMenuSource'),usable);
    if(!usable)assert.equal(await page.locator('.of-grid .of-name').count(),0);
    if(privileged){
      await page.click('#btnOffline');
      await page.locator('.of-grid .of-name').filter({hasText:markers[full?1:0]}).click();
      await page.waitForSelector('.of-episodes button');
      await by(page,'文件管理').first().click();
      assert.equal(await by(page,'删除本季').first().isVisible(),full);
      for(const name of ['编辑资料','分集 NFO','版本管理'])
        assert.equal(await by(page,name).first().isVisible(),full,role+' '+name);
    }
    await settings(page);
    assert.equal(await page.isVisible('#familyPanel'),full);
    assert.equal(await page.isVisible('#tvAccountPanel'),usable);
    assert.equal(await page.isVisible('#backupOpen'),full);
    assert(!await page.isVisible('#siteAccessSwitch'));
    assert.equal(await page.textContent('#akSignedName'),'test_'+role);
    if(full)break;
    await page.click('#btnMenuAccount');yes(page);await page.click('#btnLogout');
    await page.waitForSelector('#akSignInForm');
    assert.equal(await page.inputValue('#akPassword'),'');
  }
  console.log('R07 账号制','同一浏览器 管理员 → 儿童 → 未登录 → 成员 → 获授权成员 → 旧受限档案 → 管理员');
  console.log('自然访问拒绝',denials);assert.deepEqual(denials,[]);
  assert.deepEqual(errors,[]);assert.deepEqual(external,[]);
  console.log('儿童','分季核准、撤销、再核准、儿童仅见本地已核准、注销原管理员会话、退出后严格要求重新登录。');
  console.log('完成',engine.name(),{actions:writes.length,checks:profiles.length*4,errors,external});
}catch(e){
  if(page&&!page.isClosed())console.error(await page.evaluate(()=>({view:document.body.innerText.slice(0,330),status:document.getElementById('familyStatus')?.textContent})).catch(()=>null),errors);
  throw e;
}finally{await browser.close();await a.close();}
