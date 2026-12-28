// 本机临时账号库与合成片库。仅访问回环地址，更新操作由浏览器拦截，不执行真实更新。
// node server/tests/settings-dialogs-ui.mjs [--webkit]
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {chromium,webkit} from 'playwright-core';
import {setup} from './release24-acl-fixture.mjs';

const engine=process.argv.includes('--webkit')?webkit:chromium;
const app=await setup({accounts:true});
// 临时源目录同时覆盖可更新与受保护的来源。仅设置夹具标志，不提供外部更新地址。
Object.assign(app.sources.get('hongguo'),{type:'builtin',version:'1.0.0'});
Object.assign(app.sources.get('hema'),{updateable:true,autoUpdate:false,version:'1.1.0'});
const faults=[],writes=[];
let browser;
const library='#akSettingsLinks #btnLibrary',sources='#akSettingsLinks #btnSettingsSources';
const manage='#manageModal',media='#libraryModal';
const variants=[[320,640],[360,800],[390,844],[768,1024],[844,390],[1024,768],[1440,900]];
const depth=p=>p.evaluate(()=>history.state.index);
const at=(p,index)=>p.waitForFunction(n=>history.state?.index===n,index);
const focus=(p,selector)=>p.waitForFunction(s=>document.activeElement===document.querySelector(s),selector);
async function load(role,width,height){
  const mobile=width<=680,p=await browser.newPage({viewport:{width,height},hasTouch:width<=1024,
    serviceWorkers:'block',colorScheme:width===360||width===1024?'dark':'light'});
  p.setDefaultTimeout(6500);
  p.on('pageerror',e=>faults.push(e.message));
  await p.route('**/*',r=>{
    const req=r.request(),url=new URL(req.url());
    if(url.origin!==app.base){faults.push('意外外部请求');return r.abort();}
    if(!['GET','HEAD'].includes(req.method())&&/^\/api\/(sources|downloads)(\/|$)/.test(url.pathname)){
      writes.push([role,req.method(),url.pathname]);return r.abort();
    }
    return r.continue();
  });
  await p.addInitScript(token=>localStorage.setItem('hg_user_token',token),app.actors[role].token);
  await p.goto(app.base);
  await p.waitForSelector('html[data-account-only=true]:not([data-account-check])');
  const tap=s=>width<=1024?p.tap(s):p.click(s);
  await tap(mobile?'#btnMobileMenu':'#btnMenuAccount');
  const menu=p.locator(mobile?'#mobileProfile[open]':'#menuAccount.open .menupanel');
  await menu.waitFor();
  assert.doesNotMatch(await menu.innerText(),/下载与媒体库|数据源管理|下载任务|订阅管理/);
  const settings=mobile?'#mobileProfile [data-profile-action=btnSettings]':'#btnSettings';
  const reads=[];
  p.on('request',r=>{
    const u=new URL(r.url());
    if(u.pathname==='/api/sources')reads.push(u.pathname+'?health='+u.searchParams.get('health'));
    if(u.pathname==='/api/downloads/settings'||u.pathname==='/api/downloads/storage-status')reads.push(u.pathname);
  });
  await tap(settings);await p.locator('#settings').waitFor();await menu.waitFor({state:'hidden'});
  return {p,tap,reads};
}
async function settingsActions(p,tap){
  const settings=p.locator('#settings'),tv=p.locator('#tvAccountsToggle');
  for(const id of ['tvAccountsToggle','familyToggle','devicesRefresh','adultContentSwitch'])
    await p.locator('#'+id).waitFor();
  const check=async (scale,expanded)=>{
    assert.equal(await tv.getAttribute('aria-expanded'),String(expanded));
    await tv.evaluate(b=>b.scrollIntoView({block:'center'}));
    const issues=await settings.evaluate(root=>{
      const bad=[],edge=root.querySelector('#adultContentSwitch').getBoundingClientRect().right;
      for(const action of root.querySelectorAll('.update-heading>button,.access-setting>button,.tv-list-head>button,.ap-actions,.ak-modes')){
        const b=action.getBoundingClientRect();
        if(!b.width)continue;
        const row=action.parentElement,copy=row.firstElementChild,r=copy.getBoundingClientRect();
        if(Math.abs(b.right-edge)>1||b.width<44||b.height<44||row.scrollWidth>row.clientWidth+1||
          copy.scrollWidth>copy.clientWidth+1||action.scrollWidth>action.clientWidth+1||
          action.matches('button')&&(r.right>b.left||b.top>=r.bottom||b.bottom<=r.top))
          bad.push({action:action.id||action.className,edge,right:b.right,left:b.left,copyRight:r.right});
      }
      return bad;
    });
    assert.deepEqual(issues,[],p.viewportSize().width+'px '+scale+'% 设置操作应靠右且不遮挡说明 '+JSON.stringify(issues));
    if(process.env.AIKAN_SETTINGS_SHOTS&&p.viewportSize().width===360)
      await p.screenshot({path:join(process.env.AIKAN_SETTINGS_SHOTS,'settings-tv-'+engine.name()+'-'+scale+(expanded?'-open':'')+'.png')});
  };
  await check(100,false);
  await tap('#tvAccountsToggle');await p.locator('#akCreateTVAccountButton').waitFor();
  await check(100,true);
  // 展开后再放大，确保动态生成的电视账号操作也用双倍字号。
  const restore=await settings.evaluateHandle(root=>{
    const fonts=[...root.querySelectorAll('*')].filter(n=>n instanceof HTMLElement)
      .map(n=>[n,n.style.fontSize,parseFloat(getComputedStyle(n).fontSize)]);
    for(const [n,,size] of fonts)n.style.fontSize=size*2+'px';
    return ()=>{for(const [n,old] of fonts)n.style.fontSize=old;};
  });
  try{
    await check(200,true);
    await tap('#tvAccountsToggle');await p.locator('#tvAccountsBody').waitFor({state:'hidden'});
    await check(200,false);
  }finally{await restore.evaluate(reset=>reset());await restore.dispose();}
}
async function layout(p,selector){
  const issues=await p.locator(selector).evaluate(async root=>{
    await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
    const bad=[];
    for(const e of [root,...root.querySelectorAll('.modal-box,.ac-content,.update-heading,.modal-actions,.srcrow,.src-update,.lib-tabs,#libOptions,#libSpaceList li')]){
      const b=e.getBoundingClientRect();
      if(!b.width||!b.height)continue;
      if(b.left< -1||b.right>innerWidth+1||e.scrollWidth>e.clientWidth+1)bad.push(e.id||e.className);
    }
    for(const button of root.querySelectorAll('button')){
      const b=button.getBoundingClientRect();
      if(!b.width||!b.height)continue;
      if(!button.getAttribute('aria-label')&&!button.textContent.trim())bad.push('按钮无名称');
      if(b.left< -1||b.right>innerWidth+1)bad.push('按钮越界 '+button.id);
      if(root.id==='akSettingsLinks'&&(b.width<43.5||b.height<43.5))bad.push('管理按钮触控区域 '+button.id);
    }
    return bad;
  });
  assert.deepEqual(issues,[],selector+' '+p.viewportSize().width+' '+JSON.stringify(issues));
}
async function exerciseUpdates(p,tap,reads,level){
  // 只模拟响应。开关状态保存于本进程的夹具，真实更新地址从未配置。
  const actions=[],demo=app.sources.get('hema');
  await p.route('**/api/sources/**',route=>{
    const r=route.request(),u=new URL(r.url());
    if(u.origin!==app.base||r.method()!=='POST'||!['/api/sources/hema/auto-update',
      '/api/sources/hema/check-update','/api/sources/check-updates'].includes(u.pathname))return route.fallback();
    const data=r.postDataJSON();
    actions.push([u.pathname,data]);
    if(u.pathname.endsWith('/auto-update')){
      demo.autoUpdate=data.enabled;
      return route.fulfill({json:{ok:true}});
    }
    const result={id:'hema',status:'not-modified'};
    return route.fulfill({json:u.pathname.endsWith('/check-updates')?{results:[result]}:{result}});
  });
  reads.length=0;
  await tap(sources);await at(p,level+1);
  const toggle='#manageModal .src-update .update-toggle',check='#manageModal .src-update .btn';
  await p.locator(toggle+'[aria-checked=false]:enabled').waitFor();
  assert.deepEqual(reads,['/api/sources?health=1']);
  const submit=async(control,message)=>{
    const refreshed=p.waitForResponse(r=>new URL(r.url()).pathname==='/api/sources'&&r.ok());
    await tap(control);
    await refreshed;
    await p.locator('#manageModal #sourceStatus').filter({hasText:message}).waitFor();
    await p.locator(control+':enabled').waitFor();
    assert.equal(await depth(p),level+1);
  };
  await submit(toggle,'已开启自动更新');
  assert.equal(await p.getAttribute(toggle,'aria-checked'),'true');
  await submit(check,'已是最新版本');
  await submit('#manageModal #updateAllSources','检查 1 个来源');
  await submit(toggle,'已关闭自动更新');
  assert.equal(await p.getAttribute(toggle,'aria-checked'),'false');
  assert.deepEqual(actions,[['/api/sources/hema/auto-update',{enabled:true}],
    ['/api/sources/hema/check-update',{force:true}],['/api/sources/check-updates',{force:true}],
    ['/api/sources/hema/auto-update',{enabled:false}]]);
  assert.equal(reads.length,5);
  assert(reads.every(r=>r==='/api/sources?health=1'));
  await layout(p,manage);
  console.log('PASS',engine.name(),p.viewportSize().width,'模拟更新回执，自动开关、仅指定源和全部更新均精确一次，未新增历史层');
}
async function exerciseSpace(p,tap,reads){
  const path='/api/downloads/storage-status',selector='#libForm [data-page=storage]';
  const MiB=1024**2,GiB=1024**3;
  const locations=[
    {role:'media',state:'ok',freeBytes:12.61*1024*GiB,reserveBytes:2*GiB},
    {role:'data',state:'ok',freeBytes:387*GiB,reserveBytes:0,sharedWith:['backup']},
    {role:'stage',state:'insufficient',freeBytes:77*MiB,reserveBytes:64*MiB,claimedBytes:9*MiB,requiredBytes:84*MiB},
    {role:'backup',state:'ok',freeBytes:387*GiB,reserveBytes:16*MiB,sharedWith:['data']}
  ];
  let count=0;
  await p.route('**'+path,route=>{
    assert.equal(route.request().method(),'GET');
    count++;
    if(count===2)return route.fulfill({status:500,json:{error:'/private/path'}});
    return route.fulfill({json:{locations}});
  });
  reads.length=0;
  await tap(library);await p.locator('#libOptions:enabled').waitFor();
  assert.deepEqual(reads,['/api/downloads/settings']);
  await tap(selector);
  const list=p.locator('#libSpaceList');
  await list.filter({hasText:'任务需 84 MiB'}).waitFor();
  assert.equal(await list.locator('li').count(),4);
  assert.match(await list.innerText(),/与备份目录共用空间/);
  assert.equal(await list.locator('li[data-state=insufficient] strong').innerText(),'转码暂存');
  assert.deepEqual(reads,['/api/downloads/settings',path]);
  await layout(p,media);
  if(process.env.AIKAN_SETTINGS_SHOTS)await p.screenshot({animations:'disabled',
    path:join(process.env.AIKAN_SETTINGS_SHOTS,'settings-space-'+engine.name()+'-'+p.viewportSize().width+'.png')});
  await tap('#libSpaceRefresh');
  await p.locator('#libSpaceMsg').filter({hasText:'刷新重试'}).waitFor();
  assert.equal(await list.innerText(),'');
  assert.doesNotMatch(await p.locator(media).innerText(),/private/);
  assert(await p.locator('#btnDlSaveDir').isEnabled());
  await tap('#libSpaceRefresh');
  await list.filter({hasText:'12.61 TiB'}).waitFor();
  await tap('#btnLibCancel');await p.locator(media).waitFor({state:'hidden'});
  assert.equal(await list.locator('li').count(),0);
  assert.equal(count,3);
  if(p.viewportSize().width===390){
    // 模拟首次查询较慢，返回设置再打开弹窗后，前一个结果不得覆盖本次读取。
    const pending=Promise.withResolvers();
    await p.route('**'+path,route=>pending.resolve(route),{times:1});
    const open=async()=>{
      await tap(library);await p.locator('#libOptions:enabled').waitFor();
      await tap(selector);
    };
    await open();
    const old=await pending.promise;
    await tap('#btnLibCancel');await p.locator(media).waitFor({state:'hidden'});
    await open();
    await list.filter({hasText:'12.61 TiB'}).waitFor();
    await old.fulfill({json:{locations:[{role:'media',state:'ok',freeBytes:1,reserveBytes:0}]}});
    await p.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
    assert.match(await list.innerText(),/12.61 TiB/);
    await tap('#btnLibCancel');await p.locator(media).waitFor({state:'hidden'});
  }
}
async function admin([width,height]){
  const {p,tap,reads}=await load('admin',width,height);
  const settings=p.locator('#settings'),level=await depth(p);
  await settingsActions(p,tap);
  assert.deepEqual(await p.locator('#akSettingsLinks h2').allTextContents(),['下载与媒体库','数据源管理']);
  assert.equal(await p.locator('#akSettingsLinks button:visible').count(),2);
  assert.equal(await p.locator('#sourceUpdatesDialog,#btnCheckUpdates,#btnSourceUpdatesClose,#updateList,#lockedList,#lockedSection').count(),0);
  for(const [button,dialog] of [[library,media],[sources,manage]]){
    assert.equal(await p.getAttribute(button,'aria-controls'),dialog.slice(1));
    assert.equal(await p.getAttribute(button,'aria-haspopup'),'dialog');
  }
  await layout(p,'#akSettingsLinks');
  assert.deepEqual(reads,[],'打开设置不预读管理弹窗');
  const close=async(how,target,button,launcher,index)=>{
    if(how==='返回')await p.goBack();
    else if(how==='Esc')await p.keyboard.press('Escape');
    else await tap(button);
    await p.locator(target).waitFor({state:'hidden'});await at(p,index);
    assert(await settings.isVisible(),target+' 关闭后停留设置页');
    await focus(p,launcher);
  };
  for(const how of ['按钮','Esc','返回']){
    reads.length=0;
    await tap(library);await at(p,level+1);
    await p.getByRole('dialog',{name:'下载与媒体库',exact:true}).waitFor();
    await p.locator('#libOptions:enabled').waitFor();
    assert.deepEqual(reads,['/api/downloads/settings']);
    if(how==='按钮'){
      await layout(p,media);
      await tap('#libForm [data-page=media]');await p.locator('#lib-media').waitFor();
      await tap('#libForm [data-page=follow]');await p.locator('#lib-follow').waitFor();
    }
    await close(how,media,'#btnLibCancel',library,level);
    await tap(sources);await at(p,level+1);
    await p.getByRole('dialog',{name:'数据源管理',exact:true}).waitFor();
    await p.locator('#srcList .srcrow').first().waitFor();
    const root=p.locator(manage),rows=root.locator('#srcList .srcrow');
    const fixed=rows.filter({hasText:'红果短剧'}),dynamic=rows.filter({hasText:'河马剧场'});
    assert.equal(await rows.count(),2);
    assert.doesNotMatch(await root.innerText(),/分级站点/);
    assert(await root.locator('#updateScope').isVisible());
    assert((await root.locator('#updateScope').innerText()).trim());
    assert.equal(await root.locator('#sourceStatus').count(),1);
    assert.equal(await fixed.locator('.src-fixed').innerText(),'随版本发布');
    assert.equal(await fixed.locator('.update-toggle,.src-update .btn').count(),0);
    const toggle=dynamic.locator('.src-update .update-toggle'),check=dynamic.locator('.src-update .btn');
    assert(await toggle.isEnabled()&&await toggle.isVisible());
    assert.equal(await toggle.getAttribute('role'),'switch');
    assert.match(await toggle.getAttribute('aria-checked'),/^(true|false)$/);
    assert(await check.isEnabled()&&await check.isVisible());
    assert.equal((await check.innerText()).trim(),'检查并更新');
    const all=root.locator('.modal-actions #updateAllSources');
    assert(await all.isVisible()&&await all.isEnabled());
    assert(await all.evaluate(b=>!!(b.compareDocumentPosition(document.querySelector('#btnManageClose'))&Node.DOCUMENT_POSITION_FOLLOWING)));
    assert.deepEqual(reads,['/api/downloads/settings','/api/sources?health=1']);
    if(how==='按钮'){
      await layout(p,manage);
      if(process.env.AIKAN_SETTINGS_SHOTS)await p.screenshot({animations:'disabled',
        path:join(process.env.AIKAN_SETTINGS_SHOTS,'settings-sources-'+engine.name()+'-'+width+'.png')});
      await p.keyboard.press('Shift+Tab');
      assert(await p.locator(manage).evaluate(d=>d.contains(document.activeElement)),'反向 Tab 不得跳到弹窗后面的设置页');
    }
    assert.equal(await depth(p),level+1);
    await close(how,manage,'#btnManageClose',sources,level);
    assert.deepEqual(reads,['/api/downloads/settings','/api/sources?health=1'],'单次打开仅查询一次来源状态');
  }
  await exerciseSpace(p,tap,reads);await at(p,level);
  if(width===390||width===1440){
    await exerciseUpdates(p,tap,reads,level);
    await close('返回',manage,'#btnManageClose',sources,level);
  }
  await p.goBack();await settings.waitFor({state:'hidden'});
  for(const id of ['#navTasks','#navSubs'])assert(await p.isVisible(id));
  await p.close();
  console.log('PASS',engine.name(),width+'×'+height,'设置入口、来源行内更新、单次读取、分级过滤、按钮、Esc、一步返回和焦点');
}
async function restricted(role,width){
  const {p,reads}=await load(role,width,844);
  for(const id of [library,sources,'#btnManage','#updateAllSources'])assert(!await p.isVisible(id));
  const before=await depth(p);
  await p.evaluate(()=>['btnLibrary','btnSettingsSources','btnManage','updateAllSources','btnDlLibrary'].forEach(id=>document.getElementById(id).click()));
  await layout(p,'#settings');
  for(const modal of [media,manage])assert(!await p.isVisible(modal),role+' '+modal);
  assert(await p.isVisible('#settings'));assert.equal(await depth(p),before);
  assert.deepEqual(reads,[]);
  await p.close();
  console.log('PASS',engine.name(),role,'隐藏管理入口且直接触发无效');
}
try{
  browser=await engine.launch(engine===chromium?{channel:'chrome'}:{});
  for(const size of variants)await admin(size);
  for(const role of ['member','trusted','child','guest'])await restricted(role,role==='trusted'?390:1280);
  assert.deepEqual(faults,[]);assert.deepEqual(writes,[]);
}finally{await browser?.close();await app.close();}
