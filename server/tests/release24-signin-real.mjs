// 本机独立 HTTP 服务、临时 SQLite 和合成片库。验证真实登录、媒体会话、管理员二次验证和撤销。
import assert from 'node:assert/strict';
import {chromium,webkit} from 'playwright-core';
import {randomBytes} from 'node:crypto';
import {setup} from './release24-acl-fixture.mjs';

const engine=process.argv.includes('--webkit')?webkit:chromium;
const fixture=await setup({accounts:true});
const {base,db,actors,users,downloads}=fixture;
const first=randomBytes(12).toString('hex'),password=randomBytes(12).toString('hex');
const credentials=[first,password],faults=[];
const admin=actors.admin;
const browser=await engine.launch(engine===chromium?{channel:'chrome'}:{});
const context=await browser.newContext({viewport:{width:1280,height:800},serviceWorkers:'block'});
context.setDefaultTimeout(8000);
let passwordCount=0,showLibrary=false,requireMedia=false,legacyRequest=false;
await context.route('**/*',async route=>{
  const r=route.request(),u=new URL(r.url());
  if(u.origin!==base){faults.push('external');return route.abort();}
  if(r.headers().authorization||r.headers()['x-owner-token'])faults.push('owner-header');
  if(credentials.some(c=>r.url().includes(c)))faults.push('query');
  if(u.pathname==='/api/auth/register')legacyRequest=true;
  if(u.pathname==='/api/sources')showLibrary=true;
  if(u.pathname==='/api/family/session')requireMedia=true;
  if(r.method()==='POST'&&u.pathname==='/api/downloads/settings'){
    const body=r.postDataJSON();
    if(!r.headers()['x-auth-token']||body.adminPassword!==password||body.library.autoRepairOrder!==true)
      faults.push('reauth-body');
    passwordCount++;
  }
  return route.continue();
});
const p=await context.newPage();
p.on('pageerror',e=>faults.push(e.name));
try{
  users.resetPassword(admin.id,first);
  db.prepare('UPDATE family_accounts SET password_suggested=1 WHERE uid=?').run(admin.id);
  await p.goto(base);
  await p.locator('#akSignInSubmit').waitFor();
  assert.ok(!showLibrary&&!requireMedia);
  await p.fill('#akUsername',admin.username);
  await p.fill('#akPassword',first);
  await p.click('#akSignInSubmit');
  await p.getByText('现在修改',{exact:true}).click();
  await p.fill('#akCurrent',first);
  await p.fill('#akNew',password);
  await p.fill('#akRepeat',password);
  await p.click('#akPasswordDialog .as-primary');
  await p.locator('html[data-account-only=true]:not([data-account-check])').waitFor();
  assert.ok(requireMedia&&showLibrary&&!legacyRequest&&users.verifyPassword(admin.id,password));
  assert.equal(db.prepare('SELECT password_suggested FROM family_accounts WHERE uid=?').get(admin.id).password_suggested,0);
  console.log('PASS 真实 HTTP 授权与首次改密，登录前未初始化目录和媒体会话');
  await p.click('#btnMenuAccount');
  const menu=await p.locator('#menuAccount .menupanel').innerText();
  assert.doesNotMatch(menu,/Token|注册|访客|下载与媒体库|数据源管理/);
  await p.click('#btnSettings');
  await p.click('#akSettingsLinks #btnLibrary');
  await p.click('#libForm [data-page=follow]');
  await p.check('#lib-autoRepairOrder');
  await p.fill('#libAutoOrderToken',password);
  p.once('dialog',d=>d.dismiss());
  await p.click('#btnDlSaveDir');
  assert.equal(await p.inputValue('#libAutoOrderToken'),'');
  assert.equal(passwordCount,0);
  assert.equal(downloads.getSettings().library.autoRepairOrder,false);
  await p.fill('#libAutoOrderToken',password);
  p.once('dialog',d=>d.accept());
  await p.click('#btnDlSaveDir');
  await p.locator('#libraryModal').waitFor({state:'hidden'});
  assert.equal(passwordCount,1);
  assert.equal(downloads.getSettings().library.autoRepairOrder,true);
  assert.ok(!JSON.stringify(downloads.getSettings()).includes(password));
  console.log('PASS 取消二次确认不提交，确认后仅带当前管理员密码和个人会话，未持久化密码');
  const prior=await p.evaluate(()=>localStorage.getItem('hg_user_token'));
  assert.ok(prior&&users.auth(prior));
  p.once('dialog',d=>d.accept());
  await p.click('#btnMenuAccount');await p.click('#btnLogout');
  await p.locator('#akSignInSubmit').waitFor();
  assert.equal(users.auth(prior),null);
  await p.fill('#akUsername',admin.username);await p.fill('#akPassword',first);
  await p.click('#akSignInSubmit');
  await p.locator('#akSignInForm .as-message').waitFor();
  assert.deepEqual(faults,[]);
  console.log('PASS',engine.name(),'服务端撤销退出会话，原密码登录失败');
}finally{
  await browser.close();
  await fixture.close();
}
