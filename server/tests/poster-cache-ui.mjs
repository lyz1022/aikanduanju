// 用正式设置页和独立的 HTTP 服务验证缓存设置；所有缓存读写仅在浏览器 mock 中发生。
import assert from 'node:assert/strict';
import {chromium} from 'playwright-core';
import {fileURLToPath} from 'node:url';
import {createServer} from '../http.mjs';

const app=createServer({token:'test-only',siteAccess:{enabled:false},webDir:fileURLToPath(new URL('../../web/',import.meta.url)),
  catalog:{home:async()=>({items:[],classes:[]})},provider:{},
  sources:{activeId:'demo',list:()=>({active:'demo',sources:[{id:'demo',name:'演示源'}]})}});
await new Promise(resolve=>app.listen(0,'127.0.0.1',resolve));
const root='http://127.0.0.1:'+app.address().port;
const browser=await chromium.launch({channel:'chrome',headless:true});
try {
  for (const width of [1200,768,390,320]) {
    const page=await browser.newPage({viewport:{width,height:800},serviceWorkers:'block'});
    page.setDefaultTimeout(5000);
    const errors=[],writes=[];
    page.on('pageerror',e=>errors.push(e.message));
    let failRead=true,failWrite=true,readOnly=false;
    const data={ok:true,limitMB:512,maxAgeDays:30,count:8,usedBytes:1048576};
    await page.route('**/*',async route=>{
      const request=route.request(),url=new URL(request.url());
      if(url.origin!==root)return route.abort();
      if(url.pathname==='/health'&&readOnly)return route.fulfill({json:{tokenRequired:false,managementEnabled:false}});
      if(!url.pathname.startsWith('/api/poster-cache'))return route.continue();
      if(request.method()==='GET') {
        if(failRead){failRead=false;return route.fulfill({status:503,json:{error:'暂不可用'}});}
      } else {
        assert.equal(request.method(),'POST');
        writes.push(request.postDataJSON());
        if(failWrite){failWrite=false;return route.fulfill({status:503,json:{error:'保存失败'}});}
        if(url.pathname==='/api/poster-cache/clear'||writes.at(-1).limitMB===0)Object.assign(data,{usedBytes:0,count:0});
        Object.assign(data,writes.at(-1));
      }
      return route.fulfill({json:data});
    });
    const open=async()=>{
      const mobile = await page.isVisible('#btnMobileMenu');
      await page.click(mobile?'#btnMobileMenu':'#btnMenuAccount');
      await page.click(mobile?'#mobileProfile [data-profile-action=btnSettings]':'#btnSettings');
    };
    await page.goto(root);
    await open();
    await page.locator('#posterCacheToggle',{hasText:'重试'}).click();
    await page.locator('#posterCacheToggle',{hasText:'管理'}).click();
    assert.match(await page.innerText('#posterCacheUsage'),/8 张.*1 \/ 512 MiB/);
    const limit=page.locator('#posterCacheLimit'),days=page.locator('#posterCacheDays');
    assert.equal(await limit.inputValue(),'512');
    assert.equal(await days.inputValue(),'30');
    assert(await page.isDisabled('#posterCacheSave'));
    assert(await page.evaluate(()=>document.querySelector('.poster-prefs').scrollWidth<=document.querySelector('.poster-prefs').clientWidth));
    await limit.fill('63');
    await page.click('#posterCacheSave');
    assert.equal(writes.length,0);
    await limit.fill('128');
    await days.fill('91');
    await page.click('#posterCacheSave');
    assert.equal(writes.length,0);
    await days.fill('7');
    await page.click('#posterCacheSave');
    await page.waitForSelector('#posterCacheError:visible');
    assert.equal(await limit.inputValue(),'128');
    await page.click('#posterCacheSave');
    await page.locator('#posterCacheUsage',{hasText:'128 MiB'}).waitFor();
    assert.deepEqual(writes.at(-1),{limitMB:128,maxAgeDays:7});
    page.once('dialog',d=>d.dismiss());
    await page.click('#posterCacheClear');
    assert.equal(writes.length,2);
    page.once('dialog',d=>d.accept());
    await page.click('#posterCacheClear');
    await page.waitForSelector('#posterCacheClear:disabled');
    assert.deepEqual(writes.at(-1),{});
    await page.click('#posterCacheEnabled');
    assert(await limit.isDisabled());
    page.once('dialog',d=>d.dismiss());
    await page.click('#posterCacheSave');
    assert.equal(writes.length,3);
    page.once('dialog',d=>d.accept());
    await page.click('#posterCacheSave');
    await page.locator('#posterCacheUsage',{hasText:'已关闭'}).waitFor();
    assert.deepEqual(writes.at(-1),{limitMB:0,maxAgeDays:7});
    await page.click('#posterCacheEnabled');
    await page.click('#posterCacheSave');
    await page.locator('#posterCacheUsage',{hasText:'512 MiB'}).waitFor();
    assert.deepEqual(writes.at(-1),{limitMB:512,maxAgeDays:7});
    await page.click('#posterCacheToggle');
    assert(!await page.isVisible('#posterCacheForm'));
    readOnly=true;
    await page.reload();
    await open();
    await page.locator('#posterCacheToggle',{hasText:'查看'}).click();
    for (const id of ['Save','Enabled','Days','Limit','Clear']) assert(await page.isDisabled('#posterCache'+id));
    assert.deepEqual(errors,[]);
    await page.close();
    console.log('poster cache UI passed',width);
  }
} finally {
  await browser.close();
  await new Promise(resolve=>app.close(resolve));
}
