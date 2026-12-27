// node server/tests/maintenance-ui.mjs [--webkit]
// 仅回环与独立临时库。在线阶段模拟停服交接响应，停服后使用真实维护服务、检查点和回执。
import assert from 'node:assert/strict';
import {existsSync,readFileSync,unlinkSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {DatabaseSync} from 'node:sqlite';
import {chromium,webkit} from 'playwright-core';
import {setup as accountSetup} from './release24-acl-fixture.mjs';
import {setup} from './backup-fixture.mjs';
import {createBackups} from '../backup.mjs';
import {startMaintenance} from '../maintenance-server.mjs';
import {categories} from '../restore-selection.mjs';

const engine=process.argv.includes('--webkit')?webkit:chromium;
const browser=await engine.launch(engine===chromium?{channel:'chrome'}:{});
const errors=[],code='synthetic-'+randomUUID(),key='ak_maintenance_code';
const webDir=fileURLToPath(new URL('../../web/',import.meta.url));
async function page(width,height,base){
  const p=await browser.newPage({viewport:{width,height},serviceWorkers:'block',hasTouch:width<768,
    colorScheme:[360,844].includes(width)?'dark':'light'});
  p.on('pageerror',e=>errors.push(e.message));
  p.setDefaultTimeout(8500);
  await p.route('**/*',r=>{
    const url=new URL(r.request().url());
    if(url.origin!==base||url.href.includes(code)){errors.push('外部请求或 URL 含恢复码');return r.abort();}
    return r.continue();
  });
  return p;
}
async function layout(p,root,name){
  const check=async()=>{
    const failures=await p.locator(root).evaluate(el=>{
      const bad=[];
      for(const n of [el,...el.querySelectorAll('button,input:not([type=checkbox],[type=radio]),select,label:has(input:is([type=checkbox],[type=radio])),.ac-content,.ac-actions,.line')]){
        const b=n.getBoundingClientRect();
        if(!b.width||!b.height)continue;
        if(b.left< -1||b.right>innerWidth+1||(!n.matches('input,select')&&n.scrollWidth>n.clientWidth+1)||
          n.matches('button,select,input,label')&&(b.width<43.5||b.height<43.5))bad.push(n.id||n.className||n.tagName);
      }
      return bad;
    });
    assert.deepEqual(failures,[],p.viewportSize().width+' '+name+' 越界或触控面积不足 '+failures.join(','));
  };
  await check();
  if(process.env.AIKAN_MAINTENANCE_SHOTS&&name!=='credential')await p.screenshot({fullPage:name==='custom'&&p.viewportSize().width>640,
    path:join(process.env.AIKAN_MAINTENANCE_SHOTS,engine.name()+'-'+p.viewportSize().width+'-'+name+'.png')});
  const restore=await p.locator(root).evaluateHandle(el=>{
    const fonts=[el,...el.querySelectorAll('*')].filter(n=>n instanceof HTMLElement)
      .map(n=>[n,n.style.fontSize,parseFloat(getComputedStyle(n).fontSize)]);
    for(const [n,,size] of fonts)n.style.fontSize=size*2+'px';
    return ()=>{for(const [n,old] of fonts)n.style.fontSize=old;};
  });
  try{await check();}finally{await restore.evaluate(reset=>reset());await restore.dispose();}
}
async function online(){
  const app=await accountSetup({accounts:true});
  try{
    for(const role of ['member','admin']){
      const p=await page(360,800,app.base);
      const point={id:'point-'+randomUUID(),kind:'daily',at:Date.now(),version:'2.4.0',files:12,bytes:18000};
      const points=[point,{...point,id:'point-'+randomUUID(),kind:'checkpoint'},
        {...point,id:'point-'+randomUUID(),pending:true},{...point,id:'point-'+randomUUID(),missing:2}],calls=[];
      let enabled=false,entered=false;
      await p.addInitScript(token=>localStorage.setItem('hg_user_token',token),app.actors[role].token);
      await p.route('**/api/backups**',r=>{
        const req=r.request(),op=new URL(req.url()).pathname.slice('/api/backups'.length),body=req.postDataJSON();
        if(req.headers()['x-auth-token']!==app.actors.admin.token)errors.push('意外调用');
        calls.push(op);
        if(!op)return r.fulfill({json:{configured:true,maintenanceAvailable:enabled,points,
          policy:{enabled:true,at:'02:00',limitMiB:1024,keep:7}}});
        if(op==='/maintenance/prepare'){
          if(body.id!==point.id||Object.keys(body).sort().join(',')!=='adult,id,password'||typeof body.adult!=='boolean')errors.push('交接范围错误');
          if(body.password!=='test-only')return r.fulfill({status:403,json:{error:'请核实密码'}});
          return r.fulfill({json:{code,expires:Date.now()+120000}});
        }
        if(op==='/maintenance/enter'){
          if(body.code!==code||!body.confirm||body.id!==point.id)errors.push('未确认交接');
          entered=true;
          return r.fulfill({json:{restarting:true}});
        }
        errors.push('未知操作');return r.abort();
      });
      await p.route('**/health',r=>entered?r.fulfill({json:{ok:true,maintenance:true}}):r.fallback());
      await p.route('**/maintenance',r=>r.fulfill({contentType:'text/html',body:'<main>维护交接</main>'}));
      await p.goto(app.base);await p.waitForSelector('html[data-account-only=true]:not([data-account-check])');
      await p.tap('#btnMobileMenu');await p.tap('#mobileProfile [data-profile-action=btnSettings]');await p.waitForSelector('#settings');
      if(role!=='admin'){
        assert(!await p.isVisible('#backupOpen'));assert.deepEqual(calls,[]);await p.close();continue;
      }
      await p.tap('#backupOpen');
      await p.waitForSelector('#backupList li');
      const enter=p.locator('#backupList button');
      assert.equal(await enter.count(),0,'未配置维护入口');
      enabled=true;await p.tap('#backupRefresh');
      await enter.waitFor();
      assert.deepEqual(await enter.allTextContents(),['恢复'],'检查点、待核、缺件不可进入');
      assert.equal(await p.locator('#backupList li').count(),4);
      await enter.scrollIntoViewIfNeeded();
      await layout(p,'#backupList','list');
      await enter.tap();
      await layout(p,'#backupEnterDialog','entry');
      const verify=async password=>{
        await p.fill('#backupEnterPassword',password);
        await p.tap('#backupEnterConfirm');
        await p.waitForFunction(()=>!document.querySelector('#backupEnterPassword').value);
      };
      await verify('invalid');await p.getByText('请核实密码').waitFor();
      await verify('test-only');await p.waitForSelector('#backupCodeSaved');
      await layout(p,'#backupEnterDialog','credential');
      assert(await p.isDisabled('#backupEnterConfirm'));
      assert.equal(await p.inputValue('#backupRecoveryCode'),code);
      await p.goBack();await p.locator('#backupEnterDialog').waitFor({state:'hidden'});
      assert.equal(await p.inputValue('#backupRecoveryCode'),'');
      assert.equal(await p.evaluate(k=>sessionStorage.getItem(k),key),null);
      assert(!calls.includes('/maintenance/enter'));
      await enter.tap();await verify('test-only');
      await p.check('#backupCodeSaved');await p.tap('#backupEnterConfirm');
      await p.waitForURL(app.base+'/maintenance');
      assert.equal(await p.evaluate(k=>sessionStorage.getItem(k),key),code);
      assert(!(await p.evaluate(()=>JSON.stringify(localStorage))).includes(code));
      assert.equal(calls.filter(c=>c.endsWith('/enter')).length,1);
      assert(!calls.includes('/preview'));
      await p.close();
    }
  }finally{await app.close();}
  console.log('PASS',engine.name(),'主管理员、日备可用性、密码、返回取消、另存确认、切换一次');
}
async function offline(width,height,mode){
  const cleanup=[],f=setup({after:fn=>cleanup.push(fn)});
  const backups=createBackups(f.ctx),point=(await backups.run()).id;
  await backups.stop();
  const {dataDir,backupDir,version}=f,task=f.tasks[0],poster=task.metadata[0].path;
  const untouched=join(task.dir,'1.mp4');
  const before=readFileSync(untouched);
  if(mode==='blocked')writeFileSync(poster,'手动更换的图片');
  else if(mode!=='exit')unlinkSync(poster);
  if(mode==='mixed')f.db.exec('UPDATE history SET updated_at=99; UPDATE offline_seen SET pos=33;');
  f.close();
  const prior=mode==='mixed'&&readFileSync(f.join('hongguo.db'));
  const checkData=updated=>{
    const db=new DatabaseSync(f.join('hongguo.db'),{readOnly:true});
    try{
      assert.equal(db.prepare('SELECT updated_at FROM history').get().updated_at,updated);
      assert.equal(db.prepare('SELECT pos FROM offline_seen').get().pos,33,'保留未选本地进度');
    }finally{db.close();}
  };
  let server,ready,leaves=0;
  const listening=new Promise(resolve=>{ready=resolve;});
  const choices=[{id:task.id,label:'合成剧 · 第 1 季'}];
  const done=startMaintenance({webDir,settings:{dataDir,backupDir,version},host:'127.0.0.1',port:0,
    onListen:s=>{server=s;ready();},control:{point,choices},authenticate:v=>v===code,leave:async()=>{leaves++;}});
  await Promise.race([listening,done]);
  const base='http://127.0.0.1:'+server.address().port,p=await page(width,height,base);
  const calls=[];
  try{
    await p.route('**/*',async r=>{
      const req=r.request(),url=new URL(req.url());
      if(url.pathname.startsWith('/api/maintenance/')){
        calls.push(url.pathname.split('/').at(-1));
        if(req.method()!=='POST'||req.headers()['x-auth-token']||req.headers().authorization||
            req.postData()?.includes(code))errors.push('维护凭据范围错误');
        if(req.headers().prefer!=='respond-async')errors.push('未使用异步核对');
        if(mode==='lost'&&url.pathname.endsWith('/apply')){
          const applied=await r.fetch();
          assert([200,202].includes(applied.status()));
          return r.abort('failed');
        }
      }else if(req.headers()['x-recovery-code'])errors.push('恢复码发往维护 API 外');
      if(leaves&&url.pathname==='/health')return r.fulfill({json:{ok:true}});
      if(leaves&&url.pathname==='/')return r.fulfill({contentType:'text/html; charset=utf-8',body:'<main id="normal">已回到首页</main>'});
      return r.fallback();
    });
    if(mode!=='season')await p.addInitScript(({key,code})=>{if(location.pathname==='/maintenance')sessionStorage.setItem(key,code);},{key,code});
    await p.goto(base+'/maintenance');
    if(mode==='season'){
      await layout(p,'main','auth');
      await p.fill('#code','wrong');await p.click('#auth button');await p.getByText(/恢复码无效/).waitFor();
      await p.fill('#code',code);await p.click('#auth button');
    }
    await p.waitForSelector('#scope [value=library]:enabled');
    assert(!await p.isVisible('#reconnect'));
    assert.equal(await p.locator('#scope input:checked').count(),0);
    assert.equal(await p.locator('#season option').count(),2);
    assert.doesNotMatch(await p.innerText('body'),/private-user|合成剧2|must-not-appear|\/Users|\/shorts/);
    assert(await p.isDisabled('#preview'));
    const confirm=async op=>{
      await p.click('#'+op);
      await p.waitForSelector('#confirmDialog[open]');
      await p.locator('#confirm').evaluate(n=>{n.click();n.click();});
    };
    if(mode==='mixed'){
      await p.check('#scope [value=custom]');
      await p.check('[data-item=history]');
      await p.check('[data-item=posters]');
    }else if(mode==='library')await p.check('#scope [value=library]');
    else{
      await p.check('#scope [value=season]');
      assert(await p.isDisabled('#preview'));
      await p.selectOption('#season',task.id);
    }
    await p.click('#preview');await p.waitForSelector('#plan');
    await layout(p,'main','preview-'+mode);
    if(mode==='exit'||mode==='blocked'){
      assert(!await p.isVisible('#apply'));
      assert.match(await p.innerText('#decision'),mode==='blocked'?/无法恢复/:/无需恢复/);
      await confirm('exit');
    }else{
      if(mode==='mixed'){
        assert.match(await p.innerText('#planItems'),/海报/);
        assert.match(await p.innerText('#planItems'),/网页观看历史/);
        assert.match(await p.innerText('#itemCounts'),/当前 1 → 备份 2/);
        assert.match(await p.innerText('#itemCounts'),/当前 1 → 备份 1/);
        assert(await p.isVisible('#countHint'));
        assert.deepEqual(await p.locator('#counts dd').allTextContents(),['1','1','0']);
      }
      await p.click('#apply');await layout(p,'#confirmDialog','confirm');
      await p.click('#cancel');assert(!existsSync(poster));assert(!calls.includes('apply'));
      if(mode==='mixed')assert.deepEqual(readFileSync(f.join('hongguo.db')),prior,'取消未改数据库');
      await confirm('apply');
      if(mode==='lost'){
        await p.waitForSelector('#check:enabled');
        assert(!await p.isVisible('#apply'));assert(!await p.isVisible('#exit'));
        await p.click('#check');
      }
      await p.getByText('已恢复，待核验').waitFor();
      assert.equal(readFileSync(poster,'utf8'),'poster1');
      assert(!await p.isVisible('#exit'));assert(!await p.isVisible('#release'));
      await p.reload();await p.waitForSelector('#review:enabled');
      await layout(p,'main','frozen');
      assert.equal(calls.filter(c=>c==='apply').length,1);
      if(mode==='rollback'){
        await confirm('rollback');
        await p.getByText('已回退，待核验').waitFor();
        assert(!existsSync(poster));assert(!await p.isVisible('#rollback'));
      }
      await p.click('#review');await p.waitForSelector('#release:enabled');
      await layout(p,'main','review');
      await confirm('release');
    }
    await p.waitForSelector('#normal');
    assert.equal(await p.evaluate(k=>sessionStorage.getItem(k),key),null,'离开维护模式清除恢复码');
    assert.equal(leaves,1);
    assert(calls.includes('progress'),'通过进度接口取得结果');
    if(mode==='mixed')checkData(1);
    assert.deepEqual(readFileSync(untouched),before);
    assert(calls.filter(c=>['exit','release'].includes(c)).length===1);
    console.log('PASS',engine.name(),width,height,mode,calls.join(' → '));
  }catch(e){
    console.error('操作停点',mode,calls,await p.textContent('#status').catch(()=>''));
    throw e;
  }finally{
    await p.close();
    if(server.listening)server.close();
    await done.catch(()=>{});
    for(const fn of cleanup.reverse())fn();
  }
}
// 动态类别使用合成回复，专测选择、重新核对和确认。上方整库/单季仍实际读写临时库。
async function custom(width,height){
  const base='http://127.0.0.1',p=await page(width,height,base);
  const group=id=>categories.find(c=>c.id===id).items.map(item=>item.id);
  const userItems=group('user'),playItems=group('play');
  const point='point-'+randomUUID(),requests=[],previews=[];
  const taskId='dl-test-000001',choices=[{id:taskId,label:'合成剧 · 第 1 季'}];
  const info={point,choices,categories,at:Date.UTC(2026,10,21,20),frozen:false};
  let applied,release;
  const delay=new Promise(resolve=>{release=resolve;});
  try{
    await p.clock.install();
    await p.addInitScript(({key,code})=>sessionStorage.setItem(key,code),{key,code});
    await p.route('**/*',async r=>{
      const req=r.request(),url=new URL(req.url()),path=url.pathname;
      if(url.origin!==base||url.href.includes(code)){errors.push('意外地址');return r.abort();}
      if(['/maintenance','/maintenance.js','/maintenance.css'].includes(path)){
        if(req.headers()['x-recovery-code'])errors.push('恢复码发往页面资源');
        return r.fulfill({path:join(webDir,path==='/maintenance'?'maintenance.html':path.slice(1))});
      }
      if(!path.startsWith('/api/maintenance/'))return r.fulfill({status:404,body:''});
      if(req.method()!=='POST'||req.headers()['x-recovery-code']!==code||req.postData().includes(code))errors.push('恢复凭据错误');
      const op=path.split('/').at(-1),body=req.postDataJSON();
      requests.push({op,body});
      if(op==='status')return r.fulfill({json:applied||info});
      if(op==='preview'){
        const items=[...body.items].reverse();
        const result={id:point,scope:'custom',items,counts:items.map(id=>({id,count:21,...(previews.length&&{current:0})})),
          revision:randomUUID(),expires:Date.now()+300000,blocked:false,missing:1,extra:0,changed:2,
          videoCount:41,mediaMismatch:0,incomplete:0,reasons:[]};
        previews.push(result);
        if(previews.length===1)await delay;
        if(previews.length===3)result.items=['unrequested'];
        return r.fulfill({json:result});
      }
      if(op==='apply'){
        applied={...info,id:randomUUID(),checkpoint:'point-'+randomUUID(),phase:'applied',scope:'custom',items:body.items,frozen:true};
        return r.fulfill({json:applied});
      }
      errors.push('多余操作');return r.abort();
    });
    await p.goto(base+'/maintenance');
    const choose=()=>p.check('#scope [value=custom]');
    await choose();
    assert(await p.isDisabled('#preview'));
    assert.equal(await p.locator('#customItems :checked').count(),0);
    const users=p.locator('[data-group=user]'),stars=p.locator('[data-item=favorites]');
    await users.check();
    assert.deepEqual(await p.locator('[data-item]:checked').evaluateAll(nodes=>nodes.map(n=>n.dataset.item)),userItems);
    await stars.uncheck();assert(await users.evaluate(n=>n.indeterminate&&!n.checked));
    await users.click();assert(await users.isChecked());
    await users.uncheck();assert(await p.isDisabled('#preview'));
    await stars.check();await p.check('[data-group=play]');
    await p.check('#scope [value=season]');assert(await p.isDisabled('#preview'));
    await choose();
    assert.equal(await p.locator('#customItems :checked').count(),0);
    await stars.check();await p.check('[data-group=play]');
    assert.deepEqual(requests.map(r=>r.op),['status']);
    await p.evaluate(()=>scrollTo(0,0));
    await layout(p,'main','custom');
    await p.click('#preview');
    await p.getByText(/已用时 [1-9]/).waitFor();
    await p.clock.fastForward(166000);
    assert.match(await p.innerText('#elapsed'),/已用时 2 分/);
    await layout(p,'main','custom-wait');
    assert(await p.isDisabled('#preview')&&await stars.isDisabled());
    assert.match(await p.innerText('#status'),/正在核对/);
    assert.deepEqual(requests[1],{op:'preview',body:{scope:'custom',items:['favorites',...playItems]}});
    release();
    await p.waitForSelector('#apply:enabled');
    assert(await p.isHidden('#elapsed'));
    assert.match(await p.innerText('#planItems'),/收藏/);
    if(!await p.locator('#available').evaluate(d=>d.open))await p.click('#available summary');
    assert.match(await p.innerText('#itemCounts'),/21/);
    assert.doesNotMatch(await p.innerText('#itemCounts'),/当前/);
    assert(await p.isHidden('#countHint'));
    await p.check('[data-item=posters]');
    assert(await p.isHidden('#plan')&&await p.isHidden('#apply'));
    await p.click('#preview');
    await p.waitForSelector('#apply:enabled');
    if(!await p.locator('#available').evaluate(d=>d.open))await p.click('#available summary');
    assert.match(await p.innerText('#itemCounts'),/当前 0 → 备份 21/);
    assert(await p.isVisible('#countHint'));
    await layout(p,'main','custom-preview');
    await p.click('#apply');
    assert.match(await p.innerText('#confirmText'),/海报/);
    assert.match(await p.innerText('#confirmText'),/覆盖所有账号的已选数据/);
    await layout(p,'#confirmDialog','custom-confirm');
    await p.click('#cancel');
    assert(!requests.some(r=>r.op==='apply')&&!applied);
    await p.click('#preview');
    await p.waitForSelector('#check:enabled');
    assert(await p.isHidden('#apply'),'不接受范围不符的结果');
    await p.reload();await choose();
    await p.check('[data-group=play]');
    await p.click('#preview');await p.click('#apply');await p.click('#confirm');
    await p.waitForSelector('#review:enabled');
    assert.match(await p.innerText('#explain'),/观看进度/);
    const {revision,expires}=previews.at(-1);
    assert.deepEqual(requests.filter(r=>r.op==='apply'),[{op:'apply',body:{
      scope:'custom',items:playItems,confirm:true,revision,expires}}]);
    await p.reload();await p.waitForSelector('#review:enabled');
    assert(await p.isHidden('#exit')&&await p.isHidden('#scope'));
    assert.match(await p.innerText('#explain'),/观看历史/);
    console.log('PASS',engine.name(),width,height,'自选多项、半选、模拟 166 秒等待、改选失效、范围不符拦截、确认、重进');
  }finally{release();await p.close();}
}
try{
  await offline(390,844,'mixed');
  await offline(1280,860,'mixed');
  await custom(390,844);
  await custom(1280,860);
  await online();
  for(const scenario of [[360,800,'season'],[320,568,'blocked'],[844,390,'rollback'],[768,1024,'exit'],
    [1440,900,'library'],[390,844,'lost']])
    await offline(...scenario);
  assert.deepEqual(errors,[]);
}finally{await browser.close();}
