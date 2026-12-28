import {chromium,webkit} from 'playwright-core';
import assert from 'node:assert/strict';
import {localQualityFixture} from './quality-fixture.mjs';
const {base,family,users,close}=await localQualityFixture({accounts:true,consecutive:true,tv:true,household:true});
const {token,user}=users.register('family_owner','member-only'),adult=users.auth(token);
const engine=process.argv.includes('--webkit')?webkit:chromium;
const browser=await engine.launch(engine===chromium?{channel:'chrome'}:{});
const errors=[];
const evidence=process.env.EVIDENCE;
try{
  const page=await browser.newPage({viewport:{width:process.argv.includes('--mobile')?390:1190,height:860},serviceWorkers:'block'});
  page.on('pageerror',e=>errors.push(e.message));
  page.setDefaultTimeout(7000);
  await page.addInitScript(({token})=>{
    if(!localStorage.getItem('hg_user_token'))localStorage.setItem('hg_user_token',token);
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
  await page.waitForFunction(()=>window.__hg?.state?.user?.username==='family_owner');
  await settings();
  const root=page.locator('#tvAccountPanel');
  await root.getByRole('button',{name:'管理',exact:true}).click();
  await root.getByRole('button',{name:'创建电视账号'}).click();
  const dialog=page.getByRole('dialog',{name:'创建电视账号',exact:true});
  await dialog.getByLabel('电视昵称',{exact:true}).fill('客厅');
  await dialog.getByLabel('六位数字密码',{exact:true}).fill('000072');
  await dialog.getByRole('button',{name:'选择头像'}).click();
  const radios=dialog.getByRole('radio');
  assert.equal(await radios.count(),30);
  await page.waitForFunction(()=>[...document.querySelectorAll('.tv-avatars img')].length===30&&[...document.querySelectorAll('.tv-avatars img')].every(i=>i.naturalWidth===384));
  assert.equal(await dialog.getByText('黄果').count(),0);
  assert.equal(await dialog.getByLabel('同步观看记录').isChecked(),false);
  await dialog.getByText(/置顶只在网页管理/).waitFor();
  await radios.last().check();
  await dialog.getByLabel('河马剧场').check();
  assert.ok(await dialog.evaluate(r=>r.scrollWidth<=r.clientWidth+1));
  if(evidence){
    await page.screenshot({path:evidence+'/tv-management-'+engine.name()+'-'+page.viewportSize().width+'.png'});
  }
  await dialog.getByRole('button',{name:'创建电视账号',exact:true}).click();
  await root.getByText('客厅',{exact:true}).waitFor();
  assert.equal(await root.locator('img').first().getAttribute('src'),'/avatars/29.webp');
  const {items}=await (await fetch(base+'/api/tv/accounts')).json();
  assert.equal(items.length,1);assert.equal(items[0].avatar,29);
  const login=async pin=>(await fetch(base+'/api/tv/login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({id:items[0].id,pin})})).json();
  let data=await login('000072');
  assert.equal(data.permissions.sync,false);
  assert.deepEqual(data.permissions.platforms.map(p=>p.id),['hema']);
  await root.getByRole('button',{name:'编辑'}).click();
  await root.getByText('独立观看记录，不显示创建者的本地置顶',{exact:true}).waitFor();
  await root.getByLabel('红果短剧').check();
  await root.getByRole('button',{name:'保存',exact:true}).click();
  await root.getByText(/红果短剧.*河马剧场/).waitFor();
  const check=()=>fetch(base+'/api/tv/me',{headers:{'X-Auth-Token':data.token}});
  assert.equal((await (await check()).json()).permissions.platforms.length,2);
  page.once('dialog',d=>d.accept());
  await root.getByRole('button',{name:'停用'}).click();
  await root.getByRole('button',{name:'启用',exact:true}).waitFor();
  assert.equal((await check()).status,401);
  page.once('dialog',d=>d.accept());
  await root.getByRole('button',{name:'启用',exact:true}).click();
  await root.getByRole('button',{name:'停用',exact:true}).waitFor();
  data=await login('000072');
  assert.equal((await check()).status,200);
  const revoke=page.waitForResponse(r=>new URL(r.url()).pathname==='/api/me/tv-accounts'&&r.request().method()==='POST');
  page.once('dialog',d=>d.accept());
  await root.getByRole('button',{name:'退出设备'}).click();
  assert((await revoke).ok());
  assert.equal((await check()).status,401);
  data=await login('000072');
  await root.getByRole('button',{name:'重设密码'}).click();
  await root.getByLabel('六位数字密码').fill('009041');
  page.once('dialog',d=>d.accept());
  await root.getByRole('button',{name:'保存',exact:true}).click();
  await root.getByText('客厅',{exact:true}).waitFor();
  await root.getByRole('button',{name:'编辑'}).waitFor();
  assert.equal((await check()).status,401);
  data=await login('009041');
  assert.equal((await check()).status,200);
  assert.equal(data.permissions.sync,false);
  assert.deepEqual(errors,[]);
  console.log('PASS',engine.name(),page.viewportSize(), '30 avatars / PIN / scope / update / disable / enable / revoke / reset');
}finally{await browser.close();await close();}
