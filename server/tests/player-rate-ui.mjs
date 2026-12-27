// node server/tests/player-rate-ui.mjs [--webkit]。真实浏览器、临时账号和合成视频。
import assert from 'node:assert/strict';
import {chromium,webkit} from 'playwright-core';
import {localQualityFixture} from './quality-fixture.mjs';

const engine=process.argv.includes('--webkit')?webkit:chromium;
const {base,users,access,db,close}=await localQualityFixture({accounts24:true,consecutive:true});
const rates=[.75,1,1.25,1.5,2,3];
const key=id=>'hg_rate_v1:u'+id;
let browser;
try{
  const account=(username,currentPassword,newPassword)=>{
    const actor=access.auth(access.login(username,currentPassword).token);
    return access.password(actor,{currentPassword,newPassword});
  };
  const a=account('admin','adminadmin','fixture-speed-a');
  access.change(access.auth(a.token),{action:'create',revision:access.revision(),role:'member',
    username:'speed_b',password:'fixture-speed-new',platforms:['hongguo'],grants:['download']});
  const b=account('speed_b','fixture-speed-new','fixture-speed-b');
  db.prepare('INSERT INTO prefs VALUES(?,0.5,2468)').run(b.user.id);
  users.setPrefs(b.user.id,{avatar:9});
  users.setPrefs(a.user.id,{avatar:18});
  users.setPrefs(a.user.id,{rate:3});
  const original=users.getPrefs(a.user.id),checks=[],errors=[],responses=[];
  browser=await engine.launch(engine===chromium?{channel:'chrome',args:['--mute-audio','--disable-background-networking']}:{});
  const mobile=engine===chromium;
  const p=await browser.newPage({viewport:mobile?{width:390,height:844}:{width:1280,height:860},
    hasTouch:mobile,isMobile:mobile,serviceWorkers:'block'});
  p.setDefaultTimeout(9000);
  p.on('pageerror',e=>errors.push(e.message));
  const isPulse=res=>new URL(res.url()).pathname==='/api/me/viewing/pulse'&&res.request().method()==='POST';
  p.on('response',res=>{if(isPulse(res))responses.push(res.status());});
  await p.route('**/*',r=>{
    const req=r.request(),{origin,pathname}=new URL(req.url());
    if(origin!==base){errors.push('非本地请求');return r.abort();}
    if(pathname==='/api/me/prefs'&&req.method()==='PUT')checks.push(req.postDataJSON());
    if(['/api/home','/api/inbox','/api/alerts','/api/me/follows/updates','/api/taste'].includes(pathname))
      return r.fulfill({json:{items:[],classes:[]}});
    return r.continue();
  });
  await p.addInitScript(({token,key})=>{
    if(localStorage.getItem('hg_user_token'))return;
    localStorage.setItem('hg_user_token',token);
    localStorage.setItem('hg_autonext','0');
    localStorage.setItem('hg_rate_v1','0.75');
    localStorage.setItem(key,'0.5');
  },{token:b.token,key:key(b.user.id)});
  const visit=async(user,rate)=>{
    const read=p.waitForResponse(res=>new URL(res.url()).pathname==='/api/me/prefs'&&res.request().method()==='GET');
    // Chromium 对同一地址的重复跳转只处理片段，换账号时显式重载。
    if(p.url()==='about:blank')await p.goto(base+'/?debug=1#offline');
    else await p.reload();
    await p.waitForSelector('html[data-account-only=true]:not([data-account-check])');
    assert.equal((await (await read).json()).prefs.rate,rate);
    await p.waitForFunction(({key,rate})=>localStorage.getItem(key)===String(rate)&&
      window.__hg.state.rate===rate&&document.getElementById('video').playbackRate===rate,{key:key(user.id),rate});
  };
  await visit(b.user,1);
  await p.evaluate(token=>localStorage.setItem('hg_user_token',token),a.token);
  await visit(a.user,3);
  const stored=async id=>p.evaluate(k=>localStorage.getItem(k),id?key(id):'hg_rate_v1');
  assert.equal(await stored(b.user.id),'1');
  assert.equal(await stored(a.user.id),'3');
  assert.equal(await stored(), '0.75');
  assert.deepEqual(checks,[]);
  assert.deepEqual(users.getPrefs(a.user.id),original);
  console.log('PASS 旧档位读回 1×、新账号 3×、访客 0.75× 在同一浏览器保持独立，加载无写回');

  const tap=selector=>mobile?p.locator(selector).first().tap():p.locator(selector).first().click();
  const video=p.locator('#video');
  const rateIs=r=>p.waitForFunction(r=>document.getElementById('video').playbackRate===r,r);
  const pulse=async(active,after=0)=>{
    const res=await p.waitForResponse(r=>{
      if(!isPulse(r))return false;
      const body=r.request().postDataJSON();
      return body.active===active&&body.seq>after;
    });
    assert.equal(res.status(),200);
    const state=await res.json();
    assert.equal(state.allowed,true);
    return {...res.request().postDataJSON(),todayMs:state.todayMs};
  };
  const report=async actor=>{
    const res=await p.request.get(base+'/api/me/viewing',{headers:{'X-Auth-Token':actor.token}});
    assert.equal(res.status(),200);
    return res.json();
  };
  const opening=pulse(true);
  await tap('.of-grid .of-cover');
  await opening;
  await p.waitForFunction(()=>document.getElementById('video').currentTime>0);
  const paused=pulse(false);
  await video.evaluate(v=>v.pause());
  await paused;
  await rateIs(3);
  const change=async(action,rate)=>{
    const task=p.waitForResponse(res=>new URL(res.url()).pathname==='/api/me/prefs'&&res.request().method()==='PUT');
    await action();assert.equal((await task).status(),200);
    await rateIs(rate);
    assert.equal((await stored(a.user.id)),String(rate));
    assert.equal(users.getPrefs(a.user.id).rate,rate);
    assert.equal(await p.locator('.p-rateopt.active').getAttribute('data-rate'),String(rate));
  };
  for(const rate of rates){
    await tap('#btnRate');
    const opts=p.locator('#rateMenu .p-rateopt');
    assert.deepEqual(await opts.evaluateAll(list=>list.map(b=>Number(b.dataset.rate))),rates);
    assert.deepEqual(await opts.evaluateAll(list=>list.map(b=>Number(b.textContent.replace('×','')))),rates);
    await change(()=>tap('.p-rateopt[data-rate="'+rate+'"]'),rate);
    assert(!await p.locator('#rateMenu').isVisible());
  }
  await change(()=>p.keyboard.press('.'),.75);
  await change(()=>p.keyboard.press(','),3);
  assert.deepEqual(checks.map(c=>c.rate),[...rates,.75,3]);
  console.log('PASS 六档逐个选中、菜单选项和播放器实际倍速一致，3× 与 0.75× 快捷键首尾循环');

  const before=await report(a);
  const first=pulse(true),at=performance.now();
  await video.evaluate(async v=>{v.currentTime=0;await v.play();});
  const start=await first;
  await p.waitForFunction(()=>document.getElementById('video').currentTime>3);
  const cdp=mobile?await p.context().newCDPSession(p):null;
  const touch=(type,...touchPoints)=>cdp.send('Input.dispatchTouchEvent',{type,touchPoints});
  if(mobile)await touch('touchStart',{x:149,y:319});
  else{await p.mouse.move(628,318);await p.mouse.down();}
  await rateIs(2);
  assert.equal(await stored(a.user.id),'3');
  assert.equal(await p.evaluate(()=>window.__hg.state.rate),3);
  if(mobile)await touch('touchEnd');else await p.mouse.up();
  await rateIs(3);
  const periodic=await pulse(true,start.seq);
  assert.equal(periodic.session,start.session);
  assert(periodic.elapsedMs>start.elapsedMs);
  assert.deepEqual(await video.evaluate(v=>[v.paused,v.playbackRate]),[false,3]);
  const last=pulse(false,periodic.seq);
  const mediaMs=await video.evaluate(v=>{v.pause();return v.currentTime*1000;});
  const end=await last,wall=performance.now()-at,elapsed=end.elapsedMs-start.elapsedMs;
  assert.equal(end.session,start.session);
  const after=await report(a),recorded=after.totalMs-before.totalMs;
  assert.equal(after.todayMs,end.todayMs);
  assert.equal((await report(b)).totalMs,0);
  assert.deepEqual(after.titles,[]);
  assert(responses.length>=5&&responses.every(code=>code===200),JSON.stringify(responses));
  const sample={mediaMs:Math.round(mediaMs),wall:Math.round(wall),elapsed,recorded,responses};
  assert(elapsed>=3500&&elapsed<=wall+100&&mediaMs>elapsed*2,JSON.stringify(sample));
  assert(recorded>=3500&&recorded<=elapsed+100&&Math.abs(elapsed-recorded)<300,JSON.stringify(sample));
  console.log('PASS 实播心跳与服务器累计时长',JSON.stringify(sample));
  assert.equal(checks.length,8);
  assert.equal(users.getPrefs(a.user.id).avatar,18);
  assert.deepEqual(users.getPrefs(b.user.id),{avatar:9,rate:1,updatedAt:2468});
  assert.equal(db.prepare('SELECT playback_rate FROM prefs WHERE user_id=?').get(b.user.id).playback_rate,.5);
  assert.deepEqual(errors,[]);
  console.log('PASS',engine.name(),mobile?'触屏':'鼠标','长按临时 2×，松开恢复 3× 并继续播放，无偏好写入');
}finally{await browser?.close();await close();}
