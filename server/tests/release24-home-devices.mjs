// Local Chromium with real decoder, WebKit for independent visibility-event replay.
// All application requests go to the same loopback service and disposable account DB.
import assert from 'node:assert/strict';
import {chromium,webkit} from 'playwright-core';
import {setTimeout as wait} from 'node:timers/promises';
import {localQualityFixture} from './quality-fixture.mjs';

const engine=process.argv.includes('--webkit')?webkit:chromium;
const {base,db,users,playSessions,close}=await localQualityFixture({accounts:true,consecutive:true});
const browser=await engine.launch(engine===webkit?{}:{channel:'chrome'});
const user=users.auth(users.register('watcher1','synthetic-person-1').token);
const other=users.auth(users.register('watcher2','synthetic-person-2').token);
const route='/api/me/play-sessions',status=route+'/status';
const created=[],reports=[],histories=[],media=[],errors=[];
const devices=()=>playSessions.list(user).items;
async function until(check,ms=3600){
  const start=performance.now();
  while(performance.now()-start<ms){if(check())return;await wait(50);}
  assert.ok(check(),'等待会话状态超时');
}
try{
  const p=await browser.newPage({viewport:{width:390,height:844},hasTouch:true,serviceWorkers:'block'});
  p.on('pageerror',e=>errors.push(e.name));
  p.setDefaultTimeout(9000);
  await p.addInitScript(token=>{
    localStorage.setItem('hg_user_token',token);
    localStorage.setItem('hg_autonext','1');
    window.visibility=[];
    document.addEventListener('visibilitychange',()=>window.visibility.push(document.visibilityState));
  },user.token);
  await p.route('**/*',r=>{
    const request=r.request(),url=new URL(request.url()),path=url.pathname;
    if(url.origin!==base){errors.push('unexpected-origin');return r.abort();}
    if(path===route&&request.method()==='POST')created.push(request.postDataJSON().episodeId);
    if(path===status)reports.push(request.postDataJSON());
    if(path==='/api/me/history'&&request.method()==='PUT')histories.push(request.postDataJSON());
    if(path.startsWith('/api/downloads/'))media.push(path);
    if(['/api/home','/api/for-you','/api/inbox','/api/alerts','/api/taste','/api/me/follows/updates'].includes(path))
      return r.fulfill({json:{items:[],preferences:{feedback:[]}}});
    return r.continue();
  });
  await p.goto(base+'/?token=test-only&debug=1#offline');
  await p.locator('.of-grid .of-cover').first().click();
  await p.waitForFunction(()=>!document.querySelector('#video').paused&&document.querySelector('#video').currentTime>0);
  await until(()=>devices()[0]?.active===true);
  const video=p.locator('#video');
  await video.evaluate(v=>{v.currentTime=v.duration-9;});
  await p.waitForFunction(()=>{
    const v=document.querySelector('video[aria-hidden=true]');
    return v&&v.readyState>=2&&v.paused&&v.muted;
  });
  assert.deepEqual(created,['test-3']);
  assert.equal(media.filter(path=>path.endsWith('/7')).length>0,true);
  assert.equal(devices().length,1);
  assert.equal(users.listHistory(user.id).length,0);
  assert.equal(db.prepare('SELECT count(*) n FROM offline_seen').get().n,0);
  console.log('PASS 预载下一集首帧时只有当前分集一个真实会话，未记观看');
  await video.evaluate(v=>{v.currentTime=.6;});
  await p.waitForFunction(()=>!document.querySelector('#video').seeking&&document.querySelector('#video').currentTime>.85);
  const cdp=engine===chromium?await p.context().newCDPSession(p):null;
  // Chromium headless does not dispatch visibilitychange on a freeze. Drive the
  // browser event and confirm it reached the server before separately freezing.
  await p.evaluate(()=>{
    Object.defineProperties(document,{hidden:{configurable:true,value:true},visibilityState:{configurable:true,value:'hidden'}});
    document.dispatchEvent(new Event('visibilitychange'));
  });
  try{
    await until(()=>devices()[0]?.active===false);
    if(cdp)await cdp.send('Page.setWebLifecycleState',{state:'frozen'});
    const sent=reports.length;
    await wait(1000);
    if(process.argv.includes('--continued-audio')){
      assert.equal(cdp,null,'仅在回放可见性的环境检测后台持续解码');
      await p.waitForFunction(()=>document.querySelector('#video').currentTime>=11.5,null,{timeout:16000});
      await video.evaluate(v=>v.pause());
      await wait(500);
      console.log('hidden playback',JSON.stringify({deviceActive:devices()[0].active,
        history:users.listHistory(user.id).length,watched:histories.map(h=>h.watchedMs)}));
      await video.evaluate(v=>{v.currentTime=.2;});
    }
    assert.equal(devices()[0].active,false);
    assert.equal(reports.length,sent);
    assert.deepEqual(created,['test-3']);
    console.log('PASS 后台设备停止活跃，无重复激活',cdp?'Chromium 生命周期冻结':'WebKit 可见性事件回放');
  } finally {
    if(cdp){
      await cdp.send('Page.setWebLifecycleState',{state:'active'});
      await p.bringToFront();
    }
    await p.evaluate(()=>{
      delete document.hidden;delete document.visibilityState;
      document.dispatchEvent(new Event('visibilitychange'));
    });
    console.log('visibility',await p.evaluate(()=>window.visibility),'activity',reports.map(v=>[v.seq,v.active]));
  }
  assert.deepEqual(await p.evaluate(()=>window.visibility),['hidden','visible']);
  await video.evaluate(v=>v.play());
  await until(()=>devices()[0]?.active===true);
  assert.deepEqual(created,['test-3']);
  await p.waitForFunction(()=>document.querySelector('#video').currentTime>12,null,{timeout:18000});
  await video.evaluate(v=>v.pause());
  await until(()=>!devices()[0]?.active&&histories.length&&users.listHistory(user.id).length===1);
  await wait(350);
  const list=devices();
  assert.equal(list.length,1);
  assert.deepEqual(Object.keys(list[0]).sort(),['active','at','current','device','id','name']);
  assert.doesNotMatch(JSON.stringify(list),/演练|test-3|quality|http|Bearer|token/i);
  assert.ok(!JSON.stringify(list).includes(user.token));
  assert.deepEqual(playSessions.list(other).items,[]);
  const before=users.listHistory(user.id);
  const original=histories.at(-1);
  assert.equal(original.episodeId,'test-3');
  const request=async(path,method,body)=>{
    const result=await p.request.fetch(base+path,{method,headers:{origin:base,authorization:'Bearer test-only','x-auth-token':user.token},data:body});
    assert.equal(result.status(),200);
    return result.json();
  };
  const previous=reports.find(item=>item.active);
  assert.ok(previous);
  for(let i=0;i<3;i++){
    assert.equal((await request(status,'POST',previous)).ignored,true);
    assert.equal((await request('/api/me/history','PUT',original)).ignored,true);
  }
  assert.deepEqual(devices(),list);
  assert.deepEqual(users.listHistory(user.id),before);
  assert.deepEqual(users.listHistory(other.id),[]);
  assert.equal(db.prepare('SELECT count(*) n FROM offline_seen').get().n,1);
  assert.deepEqual(created,['test-3']);
  assert.deepEqual(errors,[]);
  console.log('PASS 回前台后续用原会话，旧活跃和进度各重放三次，保持已暂停、1 条历史和 1 条本地进度，其他账号 0 条');
}finally{await browser.close();await close();}
