// node server/tests/play-devices-ui.mjs [--webkit]
// 本机回环站点与临时账号，普通设备使用真实 HTTP，电视设备使用合成回执。
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {chromium,webkit} from 'playwright-core';
import {setup} from './release24-acl-fixture.mjs';

const engine=process.argv.includes('--webkit')?webkit:chromium;
const app=await setup({accounts:true});
const {base,actors,req}=app,viewer=actors.admin;
const route='/api/me/play-sessions';
const desktop='Mozilla/5.0 (Windows NT 10.0) Chrome/124.0 Edg/124.0';
const current=await req(viewer,route,{source:'hongguo',id:'1000000101',episodeId:'ep1000000101',device:'desktop'},
  {'user-agent':desktop});
assert.equal(current.status,200);
assert.equal((await req(viewer,route+'/status',{...current.data,seq:1,active:false})).status,200);
const errors=[];
let browser;
async function checkLayout(page){
  const bad=await page.locator('#playDevices').evaluate(root=>{
    const issues=[];
    for(const node of [root,...root.querySelectorAll('*')]){
      const box=node.getBoundingClientRect();
      if(!box.width||!box.height)continue;
      if(box.left< -1||box.right>innerWidth+1||node.tagName!=='INPUT'&&node.scrollWidth>node.clientWidth+1||
        node.matches('button,input')&&(box.width<43.5||box.height<43.5))issues.push(node.id||node.className||node.tagName);
    }
    return issues;
  });
  assert.deepEqual(bad,[]);
}
try{
  browser=await engine.launch(engine===chromium?{channel:'chrome'}:{});
  for(const width of [320,390,768,1440]){
    const mobile=width<=680,enabled=width===390;
    const page=await browser.newPage({viewport:{width,height:860},hasTouch:width<1024,
      colorScheme:[320,768].includes(width)?'dark':'light',serviceWorkers:'block'});
    page.on('pageerror',e=>errors.push(e.name));
    page.setDefaultTimeout(7000);
    const tv={id:'tv:12345678-0000-4000-8000-123456789012',device:'tv',name:'家庭电视终端备注'.repeat(3),
      active:true,current:false,at:Date.now()};
    let reads=0,writes=0,delayed=null,exists=true;
    await page.route('**/*',async r=>{
      const request=r.request(),url=new URL(request.url());
      if(url.origin!==base){errors.push('unexpected-origin');return r.abort();}
      if(url.pathname===route&&request.method()==='GET'&&!url.searchParams.has('view')){
        reads++;
        assert.equal(url.searchParams.get('adult'),enabled?'1':'0');
        if(delayed){
          const gate=delayed;
          delayed=null;
          gate.start();
          await gate.ready;
          return r.fulfill({json:{items:[{...tv,name:'旧回执不能重新展现'}]}});
        }
        const actual=await (await r.fetch()).json();
        if(exists)actual.items.push(tv);
        return r.fulfill({json:actual});
      }
      if(request.method()==='POST'&&[route+'/rename',route+'/revoke'].includes(url.pathname)){
        writes++;
        const body=request.postDataJSON();
        if(body.id===tv.id){
          if(url.pathname.endsWith('/revoke'))exists=false;
          else tv.name=body.name||'电视';
          return r.fulfill({json:{ok:true,name:tv.name}});
        }
      }
      return r.continue();
    });
    await page.addInitScript(({token,enabled})=>{
      localStorage.setItem('hg_user_token',token);
      localStorage.setItem('hg_adult_enabled_v1',enabled?'1':'0');
    },{token:viewer.token,enabled});
    await page.goto(base);
    await page.waitForSelector('html[data-account-only=true]:not([data-account-check])');
    const open=async()=>{
      await page.click(mobile?'#btnMobileMenu':'#btnMenuAccount');
      await page.click(mobile?'#mobileProfile [data-profile-action=btnSettings]':'#btnSettings');
      await page.locator('#devicesToggle').waitFor();
      assert.equal(await page.locator('#devicesToggle').getAttribute('aria-expanded'),'false');
      assert.equal(await page.locator('#devicesBody').isVisible(),false);
      assert.equal(await page.locator('.ak-device-row').count(),0);
    };
    await open();
    assert.equal(reads,0);
    const toggle=page.locator('#devicesToggle'),refresh=page.locator('#devicesRefresh');
    const local=page.locator('.ak-device-row:has(.ak-device-current)');
    const remote=page.locator('.ak-device-row:has(.ak-device-revoke)');
    await toggle.press('Enter');
    await local.waitFor();
    assert.equal(reads,1);
    assert.equal(await local.locator('strong').innerText(),'Windows · Edge');
    assert.equal(await local.locator('.ak-device-revoke').count(),0);
    assert.match(await local.innerText(),/在线/);
    assert.match(await remote.innerText(),/正在播放/);
    assert.match(await remote.innerText(),/上次活动/);
    await checkLayout(page);
    if(process.env.AIKAN_SETTINGS_SHOTS)await page.locator('#playDevices').screenshot({
      path:join(process.env.AIKAN_SETTINGS_SHOTS,'devices-'+width+'-'+engine.name()+'.png')});
    const modify=local.locator('.ak-device-rename');
    const input=page.locator('#deviceAlias');
    await modify.press('Enter');
    await input.waitFor();
    assert.ok(await input.evaluate(n=>n===document.activeElement));
    await checkLayout(page);
    await input.fill('字'.repeat(25));
    await input.press('Enter');
    await page.locator('#deviceAlias[aria-invalid=true]').waitFor();
    assert.equal(writes,0);
    await input.press('Escape');
    assert.ok(await modify.evaluate(n=>n===document.activeElement));
    await modify.click();
    await input.fill('卧室电脑');
    await input.press('Enter');
    await local.getByText('卧室电脑',{exact:true}).waitFor();
    assert.equal(writes,1);
    await refresh.click();
    await page.locator('#devicesRefresh:enabled').waitFor();
    assert.equal(reads,2);
    await local.getByText('卧室电脑',{exact:true}).waitFor();
    await modify.click();
    await input.fill(' ');
    await page.locator('.ak-device-save').click();
    await local.getByText('Windows · Edge',{exact:true}).waitFor();
    await remote.locator('.ak-device-rename').click();
    await input.fill('客厅电视');
    await input.press('Enter');
    await remote.getByText('客厅电视',{exact:true}).waitFor();
    page.once('dialog',dialog=>dialog.accept());
    await remote.locator('.ak-device-revoke').click();
    await remote.waitFor({state:'detached'});
    assert.equal(writes,4);
    const started=Promise.withResolvers(),finish=Promise.withResolvers();
    delayed={start:started.resolve,ready:finish.promise};
    await refresh.click();
    await started.promise;
    await toggle.click();
    const response=page.waitForResponse(r=>new URL(r.url()).pathname===route&&!new URL(r.url()).searchParams.has('view'));
    finish.resolve();
    await response;await page.waitForTimeout(80);
    assert.equal(await page.locator('.ak-device-row').count(),0);
    await toggle.click();await local.waitFor();
    assert.equal(reads,4);
    assert.equal(await page.locator('.ak-device-row').count(),1);
    await page.click('#btnSettingsBack');
    await open();
    assert.equal(reads,4);
    await page.close();
    console.log('PASS',engine.name(),width,'设备按需读取、改名清空、电视退出、键盘、迟到回执与重开折叠');
  }
  assert.deepEqual(errors,[]);
}finally{await browser?.close();await app.close();}
