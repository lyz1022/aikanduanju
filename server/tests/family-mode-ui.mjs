import {chromium,webkit} from 'playwright-core';
import assert from 'node:assert/strict';
import {localQualityFixture} from './quality-fixture.mjs';
const {base,family,users,close}=await localQualityFixture({accounts:true,consecutive:true,household:true});
const {token,user}=users.register('family_owner','member-only'),adult=users.auth(token);
const engine=process.argv.includes('--webkit')?webkit:chromium;
const browser=await engine.launch(engine===chromium?{channel:'chrome'}:{});
const errors=[];
const evidence=process.env.EVIDENCE;
try{
  const page=await browser.newPage({viewport:{width:1190,height:860},serviceWorkers:'block'});
  page.on('pageerror',e=>errors.push(e.message));
  page.setDefaultTimeout(7000);
  await page.addInitScript(({token})=>{
    if(!localStorage.getItem('hg_user_token'))localStorage.setItem('hg_user_token',token);
    localStorage.setItem('hg_adult_enabled_v1','1');
    localStorage.setItem('hg_watch_v1:u1',JSON.stringify([{id:'x',source:'huangguo',title:'隐藏作品',pos:50,dur:90,episodeId:'aaa',at:100}]));
  },{token});
  await page.route('**/*',route=>{
    const u=new URL(route.request().url());
    if(u.origin!==base){errors.push('external');return route.abort();}
    if(['/api/taste','/api/inbox','/api/for-you','/api/alerts','/api/me/follows/updates'].includes(u.pathname))return route.fulfill({json:{items:[]}});
    if(u.pathname==='/api/home'&&!family.enabled())return route.fulfill({json:{items:[{source:'hongguo',id:'t',title:'本地演练'}]}});
    return route.continue();
  });
  await page.goto(base+'/?token=test-only&debug=1#offline');
  const settings=async()=>{
    if(await page.isVisible('#btnMobileMenu')){
      await page.click('#btnMobileMenu');await page.click('[data-profile-action=btnSettings]');
    }else {await page.click('#btnMenuAccount');await page.click('#btnSettings');}
    await page.locator('#familyPanel').waitFor();
  };
  await settings();
  await page.click('#familyToggle');
  await page.fill('#familyBody input[type=password]','test-only');
  await page.getByRole('button',{name:'验证并启用'}).click();
  await page.waitForSelector('html.ak-family');
  await page.waitForFunction(()=>window.__hg?.state?.user?.username==='family_owner');
  assert.equal(family.can(user.id,'admin'),true);
  if(!await page.isVisible('#settings'))await settings();
  await page.click('#familyToggle');
  await page.getByText('添加家庭账号',{exact:true}).click();
  await page.getByPlaceholder('新账号').fill('child_user');
  await page.getByPlaceholder('新密码').fill('child-only');
  await page.getByLabel('初始角色').selectOption('child');
  await page.getByRole('button',{name:'创建',exact:true}).click();
  await page.waitForFunction(()=>document.querySelector('select[aria-label="家庭账号"]')?.options.length===2);
  await page.getByText('儿童与访客的可看内容',{exact:true}).click();
  await page.getByLabel('选择观看范围').selectOption('2');
  await page.getByRole('button',{name:'核准观看'}).click();
  await page.waitForFunction(()=>!document.querySelector('#familyBody details:nth-child(3)').open);
  await page.getByLabel('家庭账号').selectOption('2');
  if(evidence)await page.screenshot({path:evidence+'/m6-family-'+engine.name()+'-manage.png'});
  page.once('dialog',d=>d.accept());
  await page.getByRole('button',{name:'进入儿童档案'}).click();
  await page.waitForSelector('html.ak-limited');
  await page.locator('.of-grid .of-cover').first().waitFor();
  assert.equal(users.auth(adult.token),null);
  console.log('PASS 家长显式开启、创建儿童账号、核准单季、本机家长登录失效');
  assert.equal(await page.locator('.of-grid .of-cover').count(),1);
  for(const width of [320,390,768,1024,1440]){
    await page.setViewportSize({width,height:844});
    await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r()))));
    const snapshot=await page.evaluate(()=>({text:document.body.innerText,w:document.documentElement.scrollWidth}));
    assert.doesNotMatch(snapshot.text,/隐藏作品|黄果|18\+|订阅管理|文件管理/);
    assert(snapshot.w<=width+1,JSON.stringify({width,actual:snapshot.w}));
    if(evidence&&[390,1440].includes(width))await page.screenshot({path:evidence+'/m6-family-'+engine.name()+'-'+width+'.png'});
  }
  await page.locator('.of-grid .of-cover').first().click();
  await page.waitForFunction(()=>document.getElementById('video').currentTime>0);
  await page.locator('#video').evaluate(v=>v.pause());
  assert.equal(await page.evaluate(()=>localStorage.getItem('hg_watch_v1:u1').includes('隐藏作品')),true);
  console.log('PASS 五档视口、本地海报与受限实播、旧家长记录保留且不可见');
  await page.click('#btnClosePlayer');await settings();
  assert.equal(await page.locator('#siteAccessSwitch').isVisible(),false);
  assert.equal(await page.locator('#adultContentSwitch').isVisible(),false);
  await page.click('#familyToggle');await page.locator('#authUser').waitFor();
  assert.equal(await page.locator('#authPass').inputValue(),'');
  await page.fill('#authUser','family_owner');await page.fill('#authPass','member-only');
  await page.click('#btnAuthOk');
  await page.waitForSelector('html.ak-family:not(.ak-limited)');
  assert.deepEqual(errors,[]);
  console.log('PASS 返回家长账号必须重新登录，不能由返回手势解除');
}finally{await browser.close();await close();}
