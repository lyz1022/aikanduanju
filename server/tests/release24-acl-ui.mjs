// 同一全新浏览器上下文顺序切换身份。合成库真实登录、受限媒体和页面，保留正常浏览器缓存和 SW。
import assert from 'node:assert/strict';
import {chromium,webkit} from 'playwright-core';
import {setup,source,markers} from './release24-acl-fixture.mjs';
const engine=process.argv.includes('--webkit')?webkit:chromium;
const a=await setup(),browser=await engine.launch(engine===chromium?{channel:'chrome',args:['--mute-audio']}:{});
const {actors,users,base,task,req}=a;
const mistakes=[],external=[],pageErrors=[],matrix=[];
const check=(condition,key)=>{if(!condition)mistakes.push(key);};
try{
  for(const [actor,id] of [[actors.admin,'1000000102'],[actors.member,'1000000101'],[actors.child,'1000000102']]){
    const item={source,id,title:markers[Number(id)-1000000101],pos:21,dur:70,episodeId:'ep'+id,at:Date.now(),epName:'第 1 集'};
    users.putHistory(actor.id,item);users.addFavorite(actor.id,item);
    if(actor===actors.child)continue;
    const saved=await req(actor,'subscriptions',{source,id,delivery:'notify'});
    assert.equal(saved.status,200);
    const list=await req(actor,'me/playlists',{scope:'u'+actor.id,action:'create',name:'私人片单'+actor.id,item});
    assert.equal(list.status,200);
  }
  const page=await browser.newPage({viewport:{width:1280,height:900}});
  page.setDefaultTimeout(5500);
  page.on('pageerror',e=>pageErrors.push(e.message.slice(0,80)));
  page.on('request',r=>{
    const u=new URL(r.url());
    if(u.protocol.startsWith('http')&&u.origin!==base)external.push(u.origin);
  });
  const hiddenTaskIds=[task(1000000102).id,task(1000000103).id];
  await page.addInitScript(({token,hiddenTaskIds,markers})=>{
    if(!sessionStorage.getItem('aclStarted')){
      sessionStorage.setItem('aclStarted','1');
      localStorage.setItem('hg_user_token',token);
      localStorage.setItem('hg_adult_enabled_v1','1');
      localStorage.setItem('hg_search_history_v1:u1',JSON.stringify({general:['隐私词条'],adult:['隐私词条']}));
    }
    const watch=sessionStorage.getItem('aclRole');
    window.exposure={watch,frames:0,dom:0,excluded:new Set(),max:0};
    if(!['child','anonymous','guest'].includes(watch))return;
    const forbidden=[markers[1],markers[2],'未授权样片','隐私词条','私人片单'];
    if(watch!=='child')forbidden.push(markers[0]);
    const detect=()=>{
      const out=window.exposure;
      if(!document.body||getComputedStyle(document.documentElement).visibility==='hidden')return;
      const names=document.body.innerText;
      for(const word of forbidden)if(names.includes(word))out.excluded.add('文字 '+word);
      const field=document.getElementById('q');
      if(field&&forbidden.some(w=>field.value.includes(w)))out.excluded.add('搜索词');
      for(const img of document.querySelectorAll('img,video')){
        if(!img.getClientRects().length)continue;
        if(hiddenTaskIds.some(id=>(img.currentSrc||img.src||'').includes(id)))out.excluded.add('旧媒体');
      }
      const tip=document.getElementById('searchSuggestions');
      if(tip?.getClientRects().length&&tip.innerText.trim())out.excluded.add('搜索建议');
      out.max=Math.max(out.max,document.querySelectorAll('#offlinePage .of-grid article').length);
    };
    function frame(){window.exposure.frames++;detect();requestAnimationFrame(frame);}
    requestAnimationFrame(frame);
    new MutationObserver(()=>{window.exposure.dom++;detect();}).observe(document,{subtree:true,childList:true,attributes:true,attributeFilter:['class','hidden','src']});
  },{token:actors.admin.token,hiddenTaskIds,markers});
  const flag=role=>page.evaluate(role=>sessionStorage.setItem('aclRole',role),role);
  const expectFocus=async username=>{
    await page.waitForFunction(name=>document.documentElement.classList.contains('ak-family')&&
      (name?window.__hg?.state.user?.username===name:window.__hg&&!window.__hg.state.user),username);
  };
  const menu=async name=>{await page.click('#btnMenuAccount');await page.click('#'+name);};
  const openSettings=async()=>{
    if(!await page.isVisible('#settings'))await menu('btnSettings');
    await page.locator('#familyPanel').waitFor();
  };
  const limited=async who=>{
    await page.waitForSelector('html.ak-limited');await expectFocus(actors[who]?.username||'');
    await page.locator('.of-grid .of-name').first().waitFor();
    const visible=await page.locator('.of-grid .of-name').allTextContents();
    const ids=who==='child'?[markers[0],markers[3]]:[markers[3]];
    check(visible.length===ids.length&&ids.every(name=>visible.includes(name)),who+' 书架');
    await page.locator('#q').focus();
    await page.keyboard.press('ArrowDown');await page.waitForTimeout(130);
    await page.locator('#q').fill('山');await page.waitForTimeout(220);
    check(await page.locator('.of-grid article').count()===0,who+' 限制搜索');
    await page.locator('#q').clear();await page.waitForTimeout(170);
    await page.keyboard.press('Escape');
  };
  const auditLimited=async who=>{
    const result=await page.evaluate(()=>{
      const r=window.exposure;
      return {watch:r.watch,frames:r.frames,dom:r.dom,excluded:[...r.excluded],max:r.max};
    });
    console.log('C02.1',who,JSON.stringify(result));
    check(result.watch===who&&result.frames>0&&result.dom>0&&result.excluded.length===0,who+' 过程帧');
    check(result.max===(who==='child'?2:1),who+' 数量');
  };
  const expect=async(role,label,actual,want)=>{
    matrix.push({role,label,actual,want});
    if(want!==actual)mistakes.push(role+' '+label+' '+actual+' 期望 '+want);
  };
  const roles=async role=>{
    const admin=role==='admin',personal=admin||role==='member'||role==='trusted',files=admin||role==='trusted';
    const test=async(label,selector,want)=>expect(role,label,await page.locator(selector).first().isVisible(),want);
    if(!personal)await limited(role);
    await test('下载任务','#navTasks',files);
    await test('订阅管理','#navSubs',personal);
    await test('来源选择','#btnMenuSource',personal);
    await test('推荐','#btnForYou',personal);
    if(personal){
      await page.locator('#q').fill('未授权样片');await page.keyboard.press('Enter');
      await page.locator('#grid .card[data-id="1000000105"]').first().click();
      await page.locator('#dEps .ep-play').first().waitFor();
      await test('订阅','#dSubscribe',true);
      await test('整剧下载','#dDownload',files);
      await test('单集下载','#dEps .epdl:not(.done)',files);
      if(role==='member'){
        let submitted=0;
        const guard=r=>{if(r.method()==='POST'&&new URL(r.url()).pathname==='/api/downloads')submitted++;};
        page.on('request',guard);
        await page.locator('#dEps .epdl:not(.done)').first().evaluate(b=>b.click());
        await page.waitForTimeout(80);
        await page.locator('#q').fill(markers[0]);await page.keyboard.press('Enter');
        await page.locator('#grid .card[data-id="1000000101"]').first().click();
        await page.locator('#dEps .epdl.done').first().click();
        await page.waitForFunction(()=>document.querySelector('#video').currentTime>0);
        const url=await page.locator('#video').evaluate(v=>v.currentSrc);
        await expect('member','本地单集播放',url.includes('/api/downloads/'),true);
        await expect('member','未授权下载请求',submitted,0);
        page.off('request',guard);
        await page.click('#btnClosePlayer');
      }
      await page.click('#btnOffline');await page.locator('.of-grid .of-name').first().waitFor();
    }
    await page.locator('.of-grid .of-name').first().click();
    await page.locator('.of-episodes button').first().waitFor();
    const filesTab=page.getByRole('button',{name:'文件管理',exact:true});
    if(await filesTab.count()&&await filesTab.first().isVisible())await filesTab.first().click();
    for(const label of ['编辑资料','分集 NFO','版本管理','补齐本季档案']){
      const b=page.getByRole('button',{name:label,exact:true});
      await expect(role,label,await b.count()!==0&&await b.first().isVisible(),files);
    }
    await openSettings();
    for(const [label,id] of [['站点开关','siteAccessSwitch'],['日备','backupOpen'],['播放诊断','playDiagOpen'],['下载与媒体库','btnLibrary'],['来源管理','btnSettingsSources']])
      await test(label,'#'+id,admin);
    if(admin){
      await page.click('#btnSettingsSources');
      await page.locator('#manageModal #srcList .srcrow .src-fixed').first().waitFor();
    }
    await test('更新来源','#manageModal .modal-actions #updateAllSources',admin);
    if(admin){await page.click('#btnManageClose');await page.locator('#settings').waitFor();}
    await test('分级开关','#adultContentSwitch',personal);
    await test('个人设备管理','#playDevices',personal);
    await test('电视账号','#tvAccountPanel',personal);
    console.log('C01.2',role,matrix.filter(r=>r.role===role).map(r=>r.label+'='+Number(r.actual)).join(' '));
  };
  const links=['/api/offline/poster/'+task(1000000102).id,'/api/downloads/'+task(1000000102).id+'/episodes/0'];
  links.push(links[1]+'/preview.jpg',links[1]+'/hls/480/index.m3u8');
  const cacheCheck=async(expected,withSegment=false)=>{
    const result=await page.evaluate(async({links,withSegment})=>{
      const statuses=[];
      for(const link of links){
        const r=await fetch(link,{cache:'force-cache'});
        if(withSegment&&link.endsWith('.m3u8')){
          const part=(await r.text()).split('\n').find(s=>s&&!s.startsWith('#'));
          if(part)links.push(new URL(part,r.url).pathname);
        }else await r.arrayBuffer();
        statuses.push(r.status);
      }
      const cached=[];
      for(const key of await caches.keys())for(const request of await (await caches.open(key)).keys())
        if(new URL(request.url).pathname.startsWith('/api/'))cached.push('api');
      return {statuses,links,cached};
    },{links,withSegment});
    if(withSegment){assert.equal(result.links.length,5);links.push(result.links[4]);}
    assert(result.statuses.every(s=>s===expected),JSON.stringify(result.statuses));
    assert.deepEqual(result.cached,[]);
  };
  const auth=async role=>{
    await openSettings();await page.click('#familyToggle');
    await page.locator('#authUser').waitFor();
    assert.equal(await page.inputValue('#authPass'),'');
    await flag(role);
    await page.fill('#authUser','test_'+role);await page.fill('#authPass','test-only-'+role);
    await Promise.all([page.waitForEvent('domcontentloaded'),page.click('#btnAuthOk')]);
    await expectFocus('test_'+role);
  };
  const leave=async()=>{
    await flag('anonymous');
    page.once('dialog',d=>d.accept());
    await menu('btnLogout');
    await page.waitForSelector('html.ak-limited');
  };
  try{
    await page.goto(base+'/?debug=1');await expectFocus('test_admin');
    await page.locator('#q').focus();
    await page.waitForFunction(()=>document.getElementById('searchSuggestions').innerText.includes('隐私词条'));
    await page.keyboard.press('Escape');
    await cacheCheck(200,true);
    await roles('admin');
    await page.click('#familyToggle');
    await page.getByLabel('家庭账号').selectOption(String(actors.child.id));
    await flag('child');page.once('dialog',d=>d.accept());
    await page.getByRole('button',{name:'进入儿童档案'}).click();
    await roles('child');await cacheCheck(403);await auditLimited('child');
    assert.equal(users.auth(actors.admin.token),null);
    await auth('member');await roles('member');
    await leave();await roles('anonymous');await cacheCheck(403);await auditLimited('anonymous');
    await auth('trusted');await roles('trusted');
    await leave();await limited('anonymous');await auth('guest');await roles('guest');await cacheCheck(403);await auditLimited('guest');
    await openSettings();await page.click('#familyToggle');await page.locator('#authUser').waitFor();
    assert.equal(await page.inputValue('#authPass'),'');
    assert((await page.evaluate(()=>localStorage.getItem('hg_search_history_v1:u1'))).includes('隐私词条'));
    assert.equal(users.listHistory(actors.admin.id,10).length,1);
    console.log('R07 角色页面断言',matrix.length,'不匹配',mistakes);
    assert.deepEqual(external,[]);assert.deepEqual(pageErrors,[]);assert.deepEqual(mistakes,[]);
  }catch(e){
    console.error(await page.evaluate(()=>({mode:window.__hg?.state.mode,role:document.documentElement.className,view:document.body.innerText.slice(0,275)})),mistakes,pageErrors,external);
    throw e;
  }finally{await page.close();}
}finally{await browser.close();await a.close();}
