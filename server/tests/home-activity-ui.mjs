// 使用实际账号、双浏览器上下文、合成 H.264 和本地 HTTP 服务，不访问外部片源。
import {chromium,webkit} from 'playwright-core';
import assert from 'node:assert/strict';
import {localQualityFixture} from './quality-fixture.mjs';
const gap=process.argv.includes('--gap');
const {db,base,close,users,playSessions}=await localQualityFixture({accounts:true,consecutive:!gap});
const engine=process.argv.includes('--webkit')?webkit:chromium;
const browser=await engine.launch(engine===chromium?{channel:'chrome'}:{});
const issues=[];
const accounts=[users.register('reader1','device1-test'),users.register('reader2','device2-test')];
const token=accounts[0].token,user=users.auth(token),otherLogin=users.issueToken(user.id);
const home={items:Array.from({length:15},(_,i)=>({id:String(i),source:'hongguo',title:'本地演练'+i,cover:'/icons/mark.svg'})),classes:[]};
const source='hongguo',id='quality';
async function visit(token,width,hash=''){
  const p=await browser.newPage({viewport:{width,height:844},hasTouch:width<900,serviceWorkers:'block'});
  p.on('pageerror',e=>issues.push(e.message));
  p.setDefaultTimeout(8700);
  await p.addInitScript(token=>{
    if(token)localStorage.setItem('hg_user_token',token);
    localStorage.setItem('hg_autonext','0');
  },token);
  await p.route('**/*',r=>{
    const {origin,pathname}=new URL(r.request().url());
    if(origin!==base){issues.push('站外请求');return r.abort();}
    if(pathname==='/api/home')return r.fulfill({json:home});
    if(['/api/for-you','/api/inbox','/api/alerts','/api/taste','/api/me/follows/updates'].includes(pathname))return r.fulfill({json:{items:[]}});
    return r.continue();
  });
  await p.goto(base+'/?token=test-only&debug=1'+hash);
  return p;
}
const playing=(p,i)=>p.waitForFunction(i=>{
  const v=document.getElementById('video');
  return window.__hg?.state.epIdx===i&&!v.paused&&v.readyState>1&&v.currentTime>0;
},i);
try{
  const p=await visit(token,390,'#offline');
  await p.locator('.of-grid .of-cover').first().click();
  await playing(p,0);
  await p.waitForTimeout(1700);
  assert.equal(playSessions.list(user).items.length,1);
  assert.equal(users.listHistory(user.id).length,0);
  console.log('PASS 实播 1.7 秒只有一个真播放会话，没有短看历史');
  await p.waitForTimeout(9400);
  await p.locator('video#video').evaluate(v=>v.pause());
  await p.waitForTimeout(700);
  const record=users.listHistory(user.id)[0];
  assert.equal(record.episodeId,'test-3');
  assert(record.pos>10&&record.pos<17);
  assert.equal(playSessions.list(user).items[0].active,false);
  assert.equal(db.prepare('select count(*) n from offline_seen').get().n,1);
  const q=await visit(otherLogin,768);
  await q.locator('.ak-activity-card').first().waitFor();
  assert.equal(await q.locator('.ak-activity-card').count(),1);
  await q.locator('.ak-activity-card').first().click();
  await playing(q,0);
  assert.ok(await q.locator('#video').evaluate((v,at)=>v.currentTime>=at-.25&&v.currentTime<=at+2,record.pos));
  console.log('PASS 同账号平板接着看，本地一键定位，时间误差小于 2 秒');
  await q.locator('#video').evaluate(v=>v.pause());
  const s=playSessions.open(user,{source,id,episodeId:'test-3',device:'phone'});
  playSessions.history(user,{title:'演练',source,id,episodeId:'test-3',watchedMs:19000,dur:20,pos:20,play:{...s,seq:1,active:false}},r=>users.putHistory(user.id,r));
  const r=await visit(token,1280);
  await r.locator('.ak-activity-card').first().click();
  if(gap){
    await r.waitForFunction(()=>document.querySelector('#offlinePage .of-feedback')?.innerText?.includes('暂不可用')||
      [...document.querySelectorAll('[role="status"],.of-msg,.toast')].some(n=>n.innerText?.includes('第 5 集')));
    assert(await r.locator('#player').evaluate(el=>el.classList.contains('hidden')));
    console.log('PASS 缺第 5 集不能跨到第 8 集，停在查缺页');
  }else{
  await playing(r,1);
  console.log('PASS 原集完播后进入本季第 2 集，保留实际 ID 和稀疏下载下标');
  await r.locator('#video').evaluate(v=>v.pause());
  await r.locator('#btnClosePlayer').click();
  }
  await r.locator('#btnMenuAccount').click();
  await r.locator('#btnSettings').click();
  await r.locator('#devicesToggle').click();
  await r.locator('#deviceItems .ak-device-revoke').waitFor();
  assert.equal(await r.locator('.ak-device-row').count(),2);
  r.once('dialog',d=>d.accept());
  await r.locator('#deviceItems .ak-device-revoke').click();
  await r.waitForFunction(()=>document.querySelectorAll('.ak-device-row').length===1);
  assert.equal(users.auth(otherLogin),null);
  console.log('PASS 设置中两台设备，退出另一台后只能保留本机');
  for(const identity of [accounts[1].token,'']){
    const x=await visit(identity,390);
    await x.waitForSelector('#grid .card');
    await x.waitForTimeout(350);
    assert.equal(await x.locator('#akActivity').isVisible(),false);
  }
  assert.deepEqual(issues,[]);
  console.log('PASS 另一账号和访客无历史，空模块无占位');
}finally{await browser.close();await close();}
