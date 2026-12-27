// 本地合成接口。OFF 响应故意带入旧客户端可收到的完整任务列表。
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {chromium} from 'playwright-core';
const root='http://localhost:18941',web=fileURLToPath(new URL('../../web/',import.meta.url));
const browser=await chromium.launch({channel:'chrome',args:['--mute-audio']});
try{for(const [width,initial,drift,late,scenario] of [[390,false],[1120,false],[390,true],[390,false,true],[390,true,false,true],[390,true,false,true,'reverse'],[390,true,false,false,'queue'],[390,true,false,false,'older-expand'],[390,true,false,false,'older-date'],[390,true,false,false,'older-removed']]){
  const ctx=await browser.newContext({viewport:{width,height:830},isMobile:width===390,serviceWorkers:'block'});
  const page=await ctx.newPage();page.setDefaultTimeout(6500);
  await page.clock.install();
  await page.addInitScript(on=>{if(on)localStorage.setItem('hg_adult_enabled_v1','1')},initial);
  const calls=[],posts=[],errors=[],images=[];
  let release,arrive;const held=new Promise(r=>release=r),seen=new Promise(r=>arrive=r);
  page.on('pageerror',e=>errors.push(e.message));
  const stamp=Date.now(),rows=['general','restricted','unknown'].map((id,i)=>({id,seriesId:id,title:'示例'+i,
    source:i===1?'huangguo':'hongguo',status:'done',summary:true,createdAt:stamp,updatedAt:stamp,
    cover:'/api/offline/poster/'+id,episodes:[],progress:{done:1,total:1,percent:100},
    mediaStatus:{state:'pending',missing:['分季 JSON 档案']}}));
  if(scenario?.startsWith('older-')){
    for(const row of rows)Object.assign(row,{createdAt:stamp-259200000,updatedAt:stamp-259200000,mediaStatus:{state:'complete'}});
    Object.assign(rows[1],{source:'hongguo',adult:true}); // 同源作品由服务器返回明确标记
    if(scenario==='older-removed')for(const row of [rows[0],rows[2]])Object.assign(row,{createdAt:stamp-172800000,updatedAt:stamp-172800000});
  }
  if(scenario==='queue'){
    Object.assign(rows[0],{status:'queued',queuePosition:2,queueSize:2,mediaStatus:null});
    Object.assign(rows[1],{status:'queued',queuePosition:1,queueSize:2,mediaStatus:null});
    Object.assign(rows[2],{status:'failed',retryOf:'restricted',mediaStatus:null,episodes:[{status:'failed',epId:'1',index:0}],progress:{failed:1,total:1}});
  }
  await page.route('**/*',async route=>{
    const r=route.request(),u=new URL(r.url());if(u.origin!==root)return route.abort();
    if(r.method()!=='GET'){posts.push(u.pathname);return route.fulfill({json:{}});}
    if(u.pathname.startsWith('/api/offline/poster/')){images.push(u.pathname);return route.abort();}
    if(u.pathname==='/api/downloads'){
      const params=Object.fromEntries(u.searchParams);calls.push(params);
      if(late && calls.length===1){arrive();await held;}
      return route.fulfill({json:params.since?{unchanged:true,revision:'r'}:{tasks:rows,revision:'r'}});
    }
    if(u.pathname==='/health'||u.pathname.startsWith('/api/'))return route.fulfill({json:({
      '/health':{ok:true,tokenRequired:false,managementEnabled:true},
      '/api/sources':{active:'hongguo',sources:[{id:'hongguo',name:'普通来源'}]},
      '/api/home':{items:[],classes:[]}
    })[u.pathname]||{}});
    const path=web+(u.pathname==='/'?'index.html':u.pathname.slice(1));
    return existsSync(path)?route.fulfill({path}):route.abort();
  });
  await page.goto(root);
  // 初始鉴权和首页导航异步完成，提前触发下载会被首次导航关闭。
  await page.waitForSelector('#btnHome[aria-current=page]',{state:'attached'});
  if(drift){
    await page.waitForFunction(()=>document.querySelector('#adultContentSwitch')?.getAttribute('aria-checked')==='false');
    await page.evaluate(()=>localStorage.setItem('hg_adult_enabled_v1','1'));
  }
  if(scenario==='reverse'){
    await page.waitForFunction(()=>document.querySelector('#adultContentSwitch')?.getAttribute('aria-checked')==='true');
    await page.evaluate(()=>localStorage.removeItem('hg_adult_enabled_v1'));
  }
  await page.locator('#navTasks').dispatchEvent('click');
  if(scenario==='reverse'){
    await seen;assert.equal(calls[0].adult,'0');await page.evaluate(()=>localStorage.setItem('hg_adult_enabled_v1','1'));release();
    await page.locator('[data-row-key=restricted]').waitFor();assert.equal(calls.at(-1).adult,'1');
    assert(!calls.at(-1).since);assert.deepEqual(errors,[]);await ctx.close();console.log('PASS 旧关闭响应迟到，开启视图重新取数');continue;
  }
  if(late){await seen;await page.evaluate(()=>localStorage.removeItem('hg_adult_enabled_v1'));release();}
  const rowsEl=page.locator('#dlList [data-row-key]'),bad=page.locator('#dlList [data-row-key=restricted]');
  if(scenario?.startsWith('older-')){
    await page.waitForFunction(()=>Array.from(document.querySelectorAll('#dlList .download-day')).some(day=>day.tasks?.some(t=>t.id==='restricted')));
    assert.equal(await rowsEl.count(),0);
    assert.equal(calls.at(-1).adult,'1');assert.equal(images.length,0);
    await page.evaluate(()=>localStorage.removeItem('hg_adult_enabled_v1'));
    if(scenario==='older-expand')await page.locator('#dlDirHint .dl-expand').dispatchEvent('click');
    else await page.evaluate(()=>Array.from(document.querySelectorAll('#dlList .download-day')).find(day=>day.tasks.some(t=>t.id==='restricted')).toggle.click());
    if(scenario==='older-removed'){
      assert.equal(await page.locator('#dlList .download-day').count(),1,'仅含已隐藏分级的旧日期应移除');
      await page.locator('#dlList .download-day .dl-date').dispatchEvent('click');
    }
    await page.clock.runFor(100);
    assert.equal(await bad.count(),0);
    assert.equal(await rowsEl.count(),2,'仍可展开普通历史记录');
    assert.equal(await page.locator('#dlList .download-day .dl-date small').innerText(),'2 项','旧计数按当前可见记录重算');
    assert(!images.some(p=>p.endsWith('/restricted')));
    assert.equal(calls.length,1,'缓存重绘不得依赖轮询返回');
    assert(!posts.some(s=>s.startsWith('/api/downloads')));assert.deepEqual(errors,[]);
    await ctx.close();console.log('PASS 旧日期缓存',scenario);continue;
  }
  await page.locator('[data-row-key=general]').waitFor();assert.equal(await rowsEl.count(),initial&&!late?3:2);
  assert.equal(calls.at(-1).adult,initial&&!late?'1':'0');
  if(initial&&!late){
    // 模拟缓存还在、浏览器保存的开关已关闭；本地筛选并不发 GET。
    await page.evaluate(()=>localStorage.removeItem('hg_adult_enabled_v1'));
  }
  if(scenario==='queue'){
    await page.locator('#downloadsModal .am-search input').fill('示例');
    assert.equal(await bad.count(),0);
    assert.match(await page.locator('[data-row-key=general]').innerText(),/排队第 1 位/);
    assert.equal(await page.locator('[data-row-key=unknown]').getByText('查看原任务').count(),0);
    assert.equal(await page.locator('[data-row-key=unknown]').getByText('重试失败集').count(),1);
    assert.deepEqual(errors,[]);await ctx.close();console.log('PASS 旧缓存即时重算可见排位与重试引用');continue;
  }
  await page.locator('#downloadsModal [data-filter="待处理"]').click();
  assert.equal(await bad.count(),0);assert.equal(await rowsEl.count(),2);
  assert.equal(await page.locator('#dlList').getByText('视频已完成 · 资料待补齐').count(),2);
  assert.match(await page.locator('#downloadsModal .am-summary').innerText(),/2 项待处理/);
  const polled=page.waitForResponse(r=>new URL(r.url()).searchParams.get('adult')==='0');
  await page.clock.fastForward(2100);await polled;
  if(initial&&!late)assert.equal(calls.at(-1).since,undefined);else assert.equal(calls.at(-1).since,'r');
  await page.locator('#downloadsModal [data-filter="已隐藏"]').click();
  await page.waitForFunction(()=>document.querySelector('#dlList [data-row-key=unknown]'));
  assert.equal(calls.at(-1).view,'hidden');assert.equal(calls.at(-1).adult,'0');
  assert.equal(await bad.count(),0);
  if(!initial||late)assert(!images.some(p=>p.endsWith('/restricted')));
  assert(!posts.some(s=>s.startsWith('/api/downloads')));assert.deepEqual(errors,[]);
  await ctx.close();console.log('PASS',width,late?'旧开启响应迟到':initial?'已开启缓存转关闭':drift?'界面关闭、存储变开启':'默认关闭');
}}finally{await browser.close();}
