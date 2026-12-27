// 升级中的登录页。临时账号、片库和回环请求均使用独立夹具，模拟切换时序。
import assert from 'node:assert/strict';
import {chromium,webkit} from 'playwright-core';
import {setup} from './release24-acl-fixture.mjs';

const engine=process.argv.includes('--webkit')?webkit:chromium;
const fixture=await setup({accounts:true});
const {base,actors}=fixture;
let browser;
try{
  browser=await engine.launch(engine===chromium?{channel:'chrome'}:{});
  for(const mode of ['guest','stored','transition','normal-error']){
    const mobile=engine===webkit;
    const context=await browser.newContext({viewport:{width:mobile?390:1280,height:840},
      hasTouch:mobile,isMobile:mobile,serviceWorkers:'block'});
    context.setDefaultTimeout(9000);
    await context.addCookies([{name:'hg_access',value:'test-cookie',url:base}]);
    const page=await context.newPage();
    let held=mode==='guest'||mode==='stored',interrupt=false,checks=0,family=0;
    const faults=[],attempts=[];
    page.on('pageerror',e=>faults.push(e.name));
    await context.route('**/*',async route=>{
      const req=route.request(),url=new URL(req.url()),path=url.pathname;
      if(url.origin!==base){faults.push('external');return route.abort();}
      if(path==='/health'){
        checks++;
        const headers=await req.allHeaders();
        if(req.method()!=='GET'||url.search||headers.cookie||headers.authorization||headers['x-auth-token']||
          headers.referer||req.postData())faults.push('credentialed probe');
        if(interrupt){interrupt=false;return route.fulfill({status:503,json:{code:'BUSY'}});}
        if(held)return route.fulfill({json:{ok:true,version:'2.4.0',service:'aikanduanju',
          accountsRequired:true,familyEnabled:true,releaseReview:true}});
      }
      if(path.startsWith('/api/')){
        attempts.push(path);
        if(held){faults.push('early '+path);return route.fulfill({status:503,json:{code:'BUSY'}});}
        if(path==='/api/family/session'){
          family++;
          if(mode==='transition'&&family===1)held=true;
          if(held||mode==='normal-error')return route.fulfill({status:503,json:{code:'BUSY'}});
        }
      }
      return route.continue();
    });
    const original=mode==='guest'?null:actors.admin.token;
    if(original)await page.addInitScript(t=>{
      if(!sessionStorage.getItem('seed')){
        sessionStorage.setItem('seed','1');
        localStorage.setItem('hg_user_token',t);
      }
    },original);
    const session=()=>page.evaluate(()=>localStorage.getItem('hg_user_token'));
    const heading=page.locator('#akSignInTitle');
    const reconnect=page.getByRole('button',{name:'重新连接'});
    try{
      await page.goto(base+'/?token=old&at=test',{waitUntil:'domcontentloaded'});
      if(mode==='normal-error'){
        await page.getByText('暂时无法进入',{exact:true}).waitFor();
        assert.ok(await reconnect.isVisible());
      }else{
        await page.getByText('正在升级爱看短剧',{exact:true}).waitFor({timeout:3000});
        assert.match(await page.locator('#akSignIn').innerText(),/核验完成后会自动进入/);
        assert.equal(new URL(page.url()).search,'');
        assert.equal(await session(),original);
        assert.equal(await page.locator('#akSignInForm').count(),0);
        assert.equal(await page.locator('.topbar').first().isVisible(),false);
        if(mode!=='transition')assert.deepEqual(attempts,[]);
        assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
        if(mode==='guest'){
          interrupt=true;
          await reconnect.click();
          await page.waitForFunction(()=>!document.querySelector('#akSignIn button')?.disabled);
          assert.equal(await heading.innerText(),'正在升级爱看短剧');
          assert.equal(checks,2);
        }
        held=false;
        if(mode!=='stored')await reconnect.click();
        if(mode==='guest'){
          await page.locator('#akSignInSubmit').waitFor();
          assert.deepEqual(attempts,[]);
        }else{
          await page.locator('html[data-account-only=true]:not([data-account-check])').waitFor();
          assert.equal(family,mode==='transition'?2:1);
          assert.equal(await page.locator('#akSignIn').count(),0);
        }
      }
      assert.equal(await session(),original);
      assert.ok(!attempts.includes('/api/auth/login')&&!attempts.includes('/api/auth/logout'));
      assert.deepEqual(faults,[]);
      console.log('PASS',engine.name(),mode,'health',checks,'family',family);
    }finally{await context.close();}
  }
}finally{
  await browser?.close();
  await fixture.close();
}
