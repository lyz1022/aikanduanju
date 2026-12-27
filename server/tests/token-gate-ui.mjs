// 在独立库中使用真实页面与 HTTP 服务，全程不访问远端。
import assert from 'node:assert/strict';
import {chromium,webkit} from 'playwright-core';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {openDb} from '../db.mjs';
import {createSiteAccess} from '../site-access.mjs';
import {createServer} from '../http.mjs';

const dir=mkdtempSync(join(tmpdir(),'aikan-browser-')), db=openDb(dir);
const siteAccess=createSiteAccess(db),token='test-only-site-credential';
const app=createServer({token,siteAccess,webDir:fileURLToPath(new URL('../../web/',import.meta.url)),
  catalog:{home:async()=>({items:[],classes:[]})},provider:{},
  sources:{activeId:'demo',list:()=>({active:'demo',sources:[{id:'demo',name:'演示源',updateable:true}]})}});
await new Promise(resolve=>app.listen(0,'127.0.0.1',resolve));
const root='http://127.0.0.1:'+app.address().port;
const engine=process.argv.includes('--webkit')?webkit:chromium;
const browser=await engine.launch(engine===webkit?{}:{channel:'chrome',headless:true});
try{
  for(const width of [1120,390]){
    const errors=[];
    const page=await browser.newPage({viewport:{width,height:820},serviceWorkers:'block'});
    page.setDefaultTimeout(5000);
    page.on('pageerror',e=>errors.push(e.message));
    await page.route('**/*',r=>new URL(r.request().url()).origin===root?r.continue():r.abort());
    const open=async()=>{
      await page.click(width<680?'#btnMobileMenu':'#btnMenuAccount');
      await page.click(width<680?'#mobileProfile [data-profile-action=btnSettings]':'#btnSettings');
      await page.waitForSelector('#siteAccessSwitch:enabled');
    };
    const toggle=page.getByRole('switch',{name:'站点 Token 验证'});
    assert.equal((await page.goto(root)).status(),401);
    await page.goto(root+'/?at='+token);
    await open();
    assert.equal(await toggle.getAttribute('aria-checked'),'true');
    page.once('dialog',d=>d.dismiss());
    await toggle.click();
    assert(siteAccess.enabled);
    page.once('dialog',d=>d.accept());
    await toggle.click();
    await page.waitForSelector('#siteAccessSwitch[aria-checked=false]:enabled');
    assert.equal(siteAccess.enabled,false);
    assert.equal(await page.evaluate(()=>localStorage.getItem('hg_token')),null);
    await page.reload();
    await open();
    assert.equal(await page.locator('#btnAccessToken').isVisible(),false);
    await page.click('#btnSettingsSources');
    await page.locator('#manageModal #updateAllSources:enabled').waitFor();
    await page.locator('#manageModal #srcList .src-update .btn:enabled').waitFor();
    assert.equal(await page.locator('#srcList .src-update .update-toggle').count(),1);
    await page.click('#btnManageClose');
    await page.locator('#settings').waitFor();
    assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
    const clean=await browser.newPage({serviceWorkers:'block'});
    assert.equal((await clean.goto(root)).status(),200);
    await clean.waitForSelector('#brand');
    assert.equal((await clean.request.get(root+'/api/sources')).status(),200);
    await clean.close();
    page.once('dialog',d=>d.accept());
    await toggle.click();
    await page.waitForSelector('input[name=at]');
    assert.equal(siteAccess.enabled,true);
    assert.deepEqual(errors,[]);
    await page.close();
    console.log('site token UI passed',width);
  }
}finally{
  await browser.close();
  await new Promise(resolve=>app.close(resolve));
  db.close();
  rmSync(dir,{force:true,recursive:true});
}
