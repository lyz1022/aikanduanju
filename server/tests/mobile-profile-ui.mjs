// node server/tests/mobile-profile-ui.mjs 仅使用本机静态文件和模拟账号、站点数据。
import assert from 'node:assert/strict';
import {existsSync,mkdirSync} from 'node:fs';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {chromium} from 'playwright-core';

const root='http://localhost:18896';
const web=fileURLToPath(new URL('../../web/',import.meta.url));
const prototype=process.env.PROFILE_PROTOTYPE;
const screenshots=process.env.PROFILE_SCREENSHOTS;
if(screenshots)mkdirSync(screenshots,{recursive:true});
const browser=await chromium.launch(process.env.CHROME_PATH?{executablePath:process.env.CHROME_PATH}:{channel:'chrome'});
try {
  for(const width of [320,390,680,1120]) {
    const mobile=width<=680, errors=[], changes=[];
    const page=await browser.newPage({viewport:{width,height:Math.min(820,width+320)},serviceWorkers:'block',colorScheme:'light'});
    page.setDefaultTimeout(5000);
    page.on('pageerror',e=>errors.push(e.message));
    await page.route('**/*',async route=>{
      const req=route.request(),{origin,pathname}=new URL(req.url());
      if(origin!==root)return route.abort();
      if(pathname==='/health')return route.fulfill({json:{ok:true,tokenRequired:false,managementEnabled:true,version:'2.1.1'}});
      if(pathname.startsWith('/api/')){
        if(req.method()==='POST'||req.method()==='DELETE')changes.push(pathname);
        const json={
          '/api/auth/login':{user:{id:5,username:'演示账号'},token:'demo-profile-token'},
          '/api/auth/me':{user:{id:5,username:'演示账号'}},
          '/api/sources':{active:'hongguo',sources:[{id:'hongguo',name:'红果短剧'}]},
          '/api/home':{items:[{id:'demo',title:'演示短剧',source:'hongguo'}],classes:[]},
          '/api/downloads':{tasks:[],dir:'/test/shorts'},
          '/api/subscriptions':{items:[],writable:true},
          '/api/me/history':{items:[]},
          '/api/me/favorites':{items:[]},
          '/api/me/follows':{items:[]}
        }[pathname]||{};
        return route.fulfill({json});
      }
      const isProto=pathname.startsWith('/prototype/');
      const file=resolve(isProto?prototype:web,isProto?pathname.slice('/prototype/'.length)||'index.html':pathname.slice(1)||'index.html');
      return existsSync(file)?route.fulfill({path:file}):route.abort();
    });
    const shown=s=>page.locator(s).waitFor();
    const hidden=s=>page.locator(s).waitFor({state:'hidden'});
    const profile='#mobileProfile[open]', avatar='#btnMobileMenu';
    const open=async()=>{await page.click(avatar);await shown(profile);};
    const choose=id=>page.click(profile+' [data-profile-action='+id+']');
    await page.goto(root+'/?debug=1');
    await shown('#grid .card');
    if(!mobile) {
      await page.click('#btnMenuAccount');await shown('#menuAccount.open #btnSettings');
      assert.doesNotMatch(await page.locator('#menuAccount .menupanel').innerText(),/下载与媒体库|数据源管理|下载任务|订阅管理/);
      await hidden(avatar);await hidden(profile);
      await page.click('#btnSettings');await shown('#settings');
    } else {
      await open();
      await page.waitForFunction(()=>document.getElementById('mpVersion').textContent==='v2.1.1');
      assert.equal(await page.getAttribute(avatar,'aria-expanded'),'true');
      assert.equal(await page.locator(profile).getByRole('heading',{name:'个人中心'}).count(),1);
      assert.deepEqual(await page.locator('#mpMain .mp-grid button').allTextContents(),
        ['个人设置','观看历史','我的收藏','追剧提醒']);
      assert.equal(await page.locator(profile).getByText('修改站点 Token',{exact:true}).count(),1);
      assert.equal(await page.locator(profile).getByText('重置原型数据',{exact:true}).count(),0);
      assert.equal(await page.locator(profile).evaluate(el=>{
        const r=el.getBoundingClientRect(), grid=el.querySelector('.mp-grid');
        return r.left>=0&&r.right<=innerWidth&&Math.abs((r.left+r.right)/2-innerWidth/2)<2
          && getComputedStyle(grid).gridTemplateColumns.split(' ').length===2
          && grid.scrollWidth<=grid.clientWidth;
      }),true);
      if(screenshots)await page.screenshot({path:resolve(screenshots,'profile-'+width+'.png')});
      await page.keyboard.press('Tab');
      assert.equal(await page.locator(profile).evaluate(el=>el.contains(document.activeElement)),true,'键盘焦点保持在弹窗内');
      await page.keyboard.press('Escape');await hidden(profile);
      assert.equal(await page.getAttribute(avatar,'aria-expanded'),'false');
      assert.equal(await page.locator(avatar).evaluate(el=>document.activeElement===el),true);
      await open();await page.mouse.click(1,1);await hidden(profile);
      await open();await choose('btnSettings');await shown('#settings');await hidden(profile);
      await page.click('#btnSettingsSources');await shown('#manageModal');
      await page.click('#btnManageClose');await shown('#settings');
      await page.click('#akSettingsLinks #btnLibrary');await shown('#libraryModal');
      await page.click('#btnLibCancel');await shown('#settings');
      await page.click('#btnSettingsBack');await shown('#grid .card');
      await open();await choose('btnHistory');await shown('#histModal');
      await page.click('#btnHistClose');
      await open();await choose('btnFavs');await shown('#authModal');
      await page.click('#btnAuthCancel');
      await open();await choose('btnFollows');await shown('#authModal');
      await page.click('#btnAuthCancel');
      await page.click('#navTasks');await shown('html[data-management=tasks]');
      await page.click('#btnDlClose');
      await page.click('#navSubs');await shown('html[data-management=subs]');
      await page.click('#subsClose');
      await open();await choose('btnAccessToken');await shown('#gateModal');
      await page.click('#btnGateCancel');
      await open();await page.click('#mpIdentity');await shown('#authModal');
      await page.click('#tabToken');await shown('#authToken');
      await page.click('#authRegisterLink');await shown('#registerModal');
      await page.click('#registerLoginLink');await shown('#authModal');
      await page.fill('#authUser','demo_profile');await page.fill('#authPass','simulated-password');
      await page.click('#btnAuthOk');await hidden('#authModal');
      await open();await choose('btnFavs');await shown('#favModal');
      await page.click('#btnFavClose');
      await open();await choose('btnFollows');await shown('#followModal');
      await page.click('#btnFollowClose');
      await open();assert.equal(await page.locator('#mpName').textContent(),'演示账号');
      await page.click('#mpIdentity');await shown('#mpAccount');
      await hidden('#mpMain');
      if(screenshots&&width===390)await page.screenshot({path:resolve(screenshots,'profile-account-'+width+'.png')});
      await page.click('#mpBack');await shown('#mpMain');
      await page.click('#mpIdentity');await choose('btnDeleteAccount');await shown('#delAccountModal');
      assert.equal(await page.locator('#delAccountName').textContent(),'演示账号');
      await page.click('#btnDelAccountOk');
      assert.match(await page.locator('#delAccountMsg').textContent(),/请输入当前账号密码/);
      await page.click('#btnDelAccountCancel');
      await open();await page.click('#mpIdentity');
      page.once('dialog',dialog=>dialog.accept());
      await choose('btnLogout');
      await page.waitForFunction(()=>!localStorage.getItem('hg_user_token'));
      await open();assert.equal(await page.locator('#mpName').textContent(),'登录 / 注册');
      await page.setViewportSize({width:860,height:500});
      await hidden(profile);await hidden(avatar);
      assert.equal(await page.getAttribute(avatar,'aria-expanded'),'false');
      assert.deepEqual(changes.filter(s=>s.startsWith('/api/auth/')),['/api/auth/login','/api/auth/logout']);
    }
    assert.deepEqual(errors,[]);
    await page.close();
    console.log('PASS',width,mobile?'个人中心、入口、账号、键盘与桌面切换':'桌面账号下拉');
  }
  if(prototype&&screenshots){
    const page=await browser.newPage({viewport:{width:390,height:710},colorScheme:'light'});
    await page.route('**/*',route=>{
      const url=new URL(route.request().url());
      if(url.origin!==root||!url.pathname.startsWith('/prototype/'))return route.abort();
      const file=resolve(prototype,url.pathname.slice('/prototype/'.length)||'index.html');
      return existsSync(file)?route.fulfill({path:file}):route.abort();
    });
    await page.goto(root+'/prototype/');
    await page.click('button[data-ui=personal]');
    await page.locator('dialog[open]').waitFor();
    await page.screenshot({path:resolve(screenshots,'profile-prototype-390.png'),animations:'disabled'});
    await page.close();
  }
} finally { await browser.close(); }
