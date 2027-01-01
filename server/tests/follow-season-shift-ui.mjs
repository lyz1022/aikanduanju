// node server/tests/follow-season-shift-ui.mjs [--webkit]。本机静态页面，所有请求均由模拟服务拦截。
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {mkdir} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {chromium,webkit} from 'playwright-core';
const base='http://localhost:18997',web=fileURLToPath(new URL('../../web/',import.meta.url));
const shots=fileURLToPath(new URL('../../.tmp/shift-views/',import.meta.url));
const engine=process.argv.includes('--webkit')?webkit:chromium;
const browser=await engine.launch(engine===webkit?{}:{channel:'chrome'});
const checkPath='/api/me/follows/season-check',shiftPath='/api/me/follows/season-shift';
const job='4efdbb5f-4332-45fa-abcd-ffe4236a7001',key='2ad98746-94fb-4fed-96a4-b6b80f023411';
const review={key,title:'聚宝仙盆之杂灵根才是真BOSS（特别篇）',from:20,to:21,episodes:99,canApply:true};
const other={...review,key:'other',title:'山海有归期',from:8,to:9,episodes:60,canApply:false};
const item={key:'ordinary',title:'春风又一年',source:'hongguo',season:4,episodes:32,state:'ready'};
const book='聚宝仙盆之杂灵根才是真BOSS',before=book+'/Season 20',after=book+'/Season 21';
const files=[];
for(let n=1;n<=99;n++){
  const ep='E'+String(n).padStart(2,'0');
  for(const [kind,ext,action] of [['video','mp4','move'],['nfo','nfo','regenerate']])
    files.push({kind,action,before:before+'/'+book+' - S20'+ep+'.'+ext,after:after+'/'+book+' - S21'+ep+'.'+ext});
}
files.push({kind:'nfo',action:'regenerate',before:before+'/season.nfo',after:after+'/season.nfo'},
  {kind:'poster',action:'move',before:book+'/season20-poster.jpg',after:book+'/season21-poster.jpg'},
  {kind:'poster',action:'keep',before:book+'/poster.jpg',after:book+'/poster.jpg'},
  {kind:'archive',action:'regenerate',before:before+'/aikanduanju-season-20.json',after:after+'/aikanduanju-season-21.json'},
  {kind:'other',action:'keep',before:before+'/<img onerror=alert(1)>.txt',after:''});
const message='确认后同步本季档案、订阅和追剧日历。保留观看进度、订阅规则和其他季，不重新下载视频。';
const prefs={muted:[],quiet:{enabled:false,start:'22:00',end:'08:00'}};
async function check(width,height,theme){
  const mobile=width<600;
  const page=await browser.newPage({viewport:{width,height},isMobile:mobile,hasTouch:mobile,serviceWorkers:'block',colorScheme:theme});
  const errors=[],checks=[],calls=[],downloads=[],traffic=[];
  const now=Date.now(),expiresAt=now+86400000,until=now+600000;
  const notice={kind:'seasonCheck',id:8,level:'warning',title:'追剧检查完成',subtitle:'1 部季号变动待复核',
    read:false,at:now,actionLabel:'处理更新',expiresAt};
  let mode='mixed',hold,processed=false,first=true,token,stage='';
  page.setDefaultTimeout(6500);
  page.on('pageerror',e=>errors.push(e.message));
  try{
    await page.clock.setFixedTime(new Date(now));
    await page.addInitScript(()=>localStorage.setItem('hg_user_token','synthetic'));
    await page.route('**/*',async r=>{
      const req=r.request(),url=new URL(req.url()),p=url.pathname;
      if(url.origin!==base)return r.abort();
      const send=json=>r.fulfill({json});
      if(p===checkPath){
        const post=req.method()==='POST',body=post?req.postDataJSON():Object.fromEntries(url.searchParams);
        checks.push([req.method(),body]);
        const done=!first;
        first=false;
        if(mode==='async'){
          const entry=stage==='processing'?{...review,canApply:false,processing:true,progressText:'正在核对 99 个视频文件'}:
            stage==='failed'?{...review,error:'原目录已变化，请重新预览。'}:review;
          return send({ok:true,job,done:true,total:36,checked:36,doneAt:now,expiresAt,
            pending:post&&stage==='processing',failed:stage==='complete'?0:1,processed:mobile&&stage==='complete',
            items:mobile?[]:[item],reviews:stage==='complete'?[]:[entry]});
        }
        return send({ok:true,job,done,total:36,checked:done?36:27,doneAt:now,expiresAt,processed,
          pending:post&&mode==='pending',failed:mode==='mixed'?2:1,items:mode==='mixed'?[item]:[],
          reviews:processed?[]:mode==='mixed'?[review,other,{...review,key:'hidden',title:'受限内容',adult:true}]:[review]});
      }
      if(p===shiftPath){
        const body=req.postDataJSON();
        calls.push(body);
        if(hold)await hold.promise;
        if(body.token){
          if(mode==='async'){
            stage='processing';
            return send({ok:true,state:'processing',message:'已在后台调整季号，完成后会发送站内消息'});
          }
          if(mode==='blocked')return send({ok:true,state:'blocked',message:'目标季目录已存在，请重新核对'});
          processed=true;
          return send({ok:true,state:'applied',message:'已调整为第 21 季，订阅和追剧日历已同步'});
        }
        token='preview-'+calls.length;
        if(mode==='denied')return r.fulfill({status:403,json:{error:'需要管理员文件整理权限'}});
        const aligned=mode==='pending';
        return send({ok:true,state:'preview',title:review.title,from:20,to:mode==='mismatch'?22:21,episodes:99,
          directory:{before:aligned?after:before,after},files:aligned?[]:files,token,expiresAt:until,
          message:aligned?'本地目录已经匹配，仅同步订阅和追剧日历，不再调整文件。':message});
      }
      if(p==='/api/me/follows/season-download'){
        downloads.push(req.postDataJSON());
        return send({ok:true,state:'queued'});
      }
      if(p==='/api/inbox/action')return send({ok:true,target:{kind:'seasonCheck',job,expiresAt}});
      if(p==='/health'||p.startsWith('/api/')){
        traffic.push(p);
        return send({
          '/health':{ok:true,managementEnabled:true,accounts:true,tokenRequired:false},
          '/api/sources':{active:'hongguo',sources:[{id:'hongguo',name:'红果短剧',builtin:true}]},
          '/api/home':{items:[],classes:[]},'/api/auth/me':{user:{username:'演练账号',id:2}},
          '/api/me/follows':{items:[],seasons:[]},'/api/me/follows/updates':{follows:[],updates:[],seasons:[]},
          '/api/me/follows/calendar':{items:[{source:'hongguo',id:'101',title:'山川故里',season:1,kind:'undated',subscribed:true}]},
          '/api/inbox':{scope:'u2',prefs,items:[notice]}
        }[p]||{});
      }
      const file=web+(p==='/'?'index.html':p.slice(1));
      return existsSync(file)?r.fulfill({path:file}):r.abort();
    });
    await page.goto(base+'/?debug=1');
    await page.waitForFunction(()=>window.__hg?.state.user?.id===2);
    const dialog=page.locator('#followCheckDialog'),modal=page.locator('#followModal');
    const byName=name=>dialog.getByRole('button',{name,exact:true});
    const preview=byName('预览调整'),apply=byName('确认调整'),cancel=byName('取消');
    const start=modal.locator('#btnFollowCheck'),close=dialog.locator('#btnFollowCheckClose');
    const menu=async(id,trigger)=>{
      if(await page.locator('#btnMobileMenu').isVisible()){
        await page.locator('#btnMobileMenu').click();
        await page.locator('#mobileProfile [data-profile-action='+id+']').click();
      }else{
        await page.locator('#'+trigger).click();
        await page.locator('#'+id).click();
      }
    };
    const fit=async()=>assert.deepEqual(await dialog.evaluate(root=>{
      const rect=root.getBoundingClientRect();
      const result=[root,...root.querySelectorAll('.fc-shift-row,.fc-shift-content,.fc-shift-file,.fc-shift-route,.fc-scan-actions,summary')]
        .filter(n=>n.offsetWidth>0&&n.scrollWidth>n.clientWidth+2).map(n=>n.className||n.tagName);
      if(rect.bottom>innerHeight+1||rect.top< -1)result.push('弹窗超高');
      const button=root.querySelector('.fc-shift-page .btn:not([hidden])');
      if(button&&button.getBoundingClientRect().bottom>innerHeight+1)result.push('按钮不可见');
      return result;
    }),[]);
    const twice=b=>b.evaluate(el=>{el.click();el.click();});
    await menu('btnFollows','btnMenuHistory');
    await modal.getByText('山川故里').waitFor();
    await start.click();
    await dialog.getByText('正在检查 27 / 36 部').waitFor();
    assert.equal(await preview.count(),0);
    await preview.waitFor();
    assert.equal(await preview.count(),1);
    assert.equal(await dialog.locator('.fc-shift-row').count(),2);
    assert.match(await dialog.innerText(),/季号变更待复核 · 2 项/);
    assert.match(await dialog.innerText(),/文件整理权限的管理员/);
    assert.doesNotMatch(await dialog.innerText(),/受限内容|暂未核实/);
    assert.equal(await dialog.locator('.fc-scan-row input').count(),1);
    await fit();
    await dialog.getByRole('checkbox',{name:'全选可下载'}).check();
    hold=Promise.withResolvers();
    await twice(preview);
    await dialog.getByText('正在核对本季目录和文件…').waitFor();
    assert.equal(await apply.count(),0);
    hold.resolve();hold=null;
    await apply.waitFor();
    assert.deepEqual(calls,[{job,key,adult:false}]);
    assert.deepEqual(downloads,[]);
    assert.equal(await dialog.locator('.fc-shift-files details').count(),5);
    assert.equal(await dialog.locator('.fc-shift-file').count(),203);
    assert.match(await dialog.innerText(),/观看进度、订阅规则和其他季/);
    assert.doesNotMatch(await dialog.innerText(),/preview-|ordinary|synthetic/);
    await fit();
    if(engine===chromium && (width===1280||width===390)){
      if(width===1280)await dialog.locator('summary').filter({hasText:'海报'}).click();
      await page.screenshot({path:shots+(mobile?'mobile-dark':'desktop-light')+'.png'});
    }
    const search=dialog.getByRole('searchbox');
    await dialog.locator('summary').filter({hasText:'视频'}).click();
    await dialog.locator('.fc-shift-content').evaluate(el=>el.scrollTop=el.scrollHeight);
    if(height>480)assert.ok(await search.evaluate(el=>
      el.getBoundingClientRect().top>=el.closest('.fc-shift-content').getBoundingClientRect().top-1));
    await search.fill('s21e98');
    assert.equal(await dialog.locator('.fc-shift-file:visible').count(),2);
    assert.match(await dialog.innerText(),/S20E98\.mp4/);
    assert.match(await dialog.innerText(),/S21E98\.nfo/);
    await fit();
    await search.fill('<img');
    assert.equal(await dialog.locator('.fc-shift-page img').count(),0);
    assert.match(await dialog.innerText(),/<img onerror=alert\(1\)>/);
    await search.fill('unmatched');
    await dialog.getByText('没有匹配的文件').waitFor();
    await cancel.click();
    assert.equal(calls.length,1);
    assert.equal(await dialog.locator('.fc-shift-page').count(),0);
    await byName('下载所选（1）').click();
    assert.equal(await preview.count(),0);
    await byName('确认下载').click();
    await dialog.getByText('已处理 1 季').waitFor();
    assert.deepEqual(downloads,[{job,key:item.key,adult:false}]);
    assert.equal(await dialog.locator('#followCheckTitle').innerText(),'处理更新');
    await close.click();
    mode='pending';
    await start.click();
    await dialog.getByText('上次检查还有 1 项季号变更待复核。').waitFor();
    await byName('现在处理').click();
    await preview.waitFor();
    assert.equal(await dialog.locator('input[type=checkbox]:visible').count(),0);
    await preview.click();await apply.waitFor();
    await dialog.getByText('目录和文件名保持不变').waitFor();
    await cancel.click();
    mode='mismatch';
    await preview.click();await dialog.getByText('预览资料不完整或已变化，请重新检查更新。').waitFor();
    assert.equal(await apply.count(),0);
    await byName('返回处理页').click();
    mode='denied';
    await preview.click();await dialog.getByText('需要管理员文件整理权限').waitFor();
    assert.equal(await apply.count(),0);
    await byName('返回处理页').click();
    mode='blocked';
    await preview.click();await apply.click();
    await dialog.getByText('目标季目录已存在，请重新核对').waitFor();
    assert.deepEqual(calls.at(-1),{job,key,adult:false,token});
    await byName('返回处理页').click();
    await preview.click();await apply.waitFor();
    const can=await page.evaluateHandle(()=>window.aikanFamily.can);
    await page.evaluate(fn=>window.aikanFamily.can=k=>k!=='files'&&fn(k),can);
    const granted=calls.length;
    await apply.click();await dialog.getByText('整理权限已变化，请联系管理员。').waitFor();
    assert.equal(calls.length,granted);
    await page.evaluate(fn=>window.aikanFamily.can=fn,can);
    await byName('返回处理页').click();
    mode='ready';
    await preview.click();await apply.waitFor();
    const former=calls.length,prior=traffic.length;
    await twice(apply);
    await dialog.getByText('已全部处理').waitFor();
    await dialog.getByText('已调整为第 21 季，订阅和追剧日历已同步').waitFor();
    assert.equal(calls.length,former+1);
    assert.deepEqual(calls.at(-1),{job,key,adult:false,token});
    assert.deepEqual(checks.at(-1),['GET',{job,adult:'0'}]);
    assert.ok(traffic.slice(prior).includes('/api/inbox'));
    assert.ok(traffic.slice(prior).includes('/api/me/follows/calendar'));
    await close.click();
    if(width===1280||width===390){
      mode='async';processed=false;
      const busy=byName('后台调整中'),all=dialog.getByRole('checkbox',{name:'全选可下载'});
      await start.click();
      await preview.waitFor();
      if(!mobile)await all.check();
      await preview.click();await apply.waitFor();
      const submitted=calls.length;
      await twice(apply);
      await busy.waitFor();
      assert.equal(calls.length,submitted+1);
      assert.ok(await busy.isDisabled());
      assert.match(await dialog.innerText(),/可.*关闭处理页/);
      await dialog.getByText('正在核对 99 个视频文件').waitFor();
      assert.match(await dialog.innerText(),/检查结果有效至/);
      assert.equal((await dialog.innerText()).match(/关闭处理页/g).length,1);
      assert.equal(await preview.count(),0);
      if(!mobile)assert.ok(await all.isChecked());
      await fit();
      if(engine===chromium)await page.screenshot({path:shots+(mobile?'background-mobile-dark':'background-desktop-light')+'.png'});
      await close.click();
      const stopped=checks.length;
      await page.waitForTimeout(2400);
      assert.equal(checks.length,stopped,'关页立即停止进度轮询');
      await start.click();
      await dialog.getByText(/1 项季号正在后台调整/).waitFor();
      await byName('现在处理').click();
      await dialog.getByText('正在核对 99 个视频文件').waitFor();
      assert.ok(await busy.isDisabled());
      stage='failed';
      await dialog.getByText('原目录已变化，请重新预览。').waitFor();
      assert.ok(await preview.isEnabled());
      if(!mobile)await all.check();
      await preview.click();await apply.click();await busy.waitFor();
      const updates=traffic.length;
      stage='complete';
      await dialog.getByText('后台调整已结束，可在消息中心查看结果。').waitFor();
      assert.equal(await dialog.locator('.fc-shift-row').count(),0);
      assert.ok(traffic.slice(updates).includes('/api/inbox'));
      assert.ok(traffic.slice(updates).includes('/api/me/follows/calendar'));
      if(mobile)await dialog.getByText('已全部处理').waitFor();
      else assert.ok(await all.isChecked());
      assert.equal(downloads.length,1);
      await close.click();
      mode='ready';
    }
    await modal.locator('#btnFollowClose').click();
    processed=false;
    notice.category='季号调整';
    notice.subtitle='季号调整未完成，请重新预览。';
    await menu('btnInbox','btnMenuAccount');
    const prev=checks.length;
    await page.locator('#inboxDialog .inbox-action').click();
    await preview.waitFor();
    assert.deepEqual(checks.slice(prev),[['GET',{job,adult:'0'}]]);
    if(width===390||width===1280){
      await preview.click();await apply.waitFor();
      let n=calls.length;
      await page.clock.setFixedTime(new Date(until));
      await apply.click();
      await dialog.getByText(/预览已过期/).waitFor();
      assert.equal(calls.length,n);
      await byName('返回处理页').click();
      await page.clock.setFixedTime(new Date(expiresAt));
      await preview.click();
      await dialog.getByText('检查结果已过期',{exact:false}).first().waitFor();
      assert.equal(calls.length,n);
    }else{
      hold=Promise.withResolvers();
      const request=page.waitForRequest(r=>r.url().endsWith(shiftPath));
      await preview.click();await request;
      await page.evaluate(()=>window.__hg.logout());
      await page.waitForFunction(()=>!window.__hg.state.user);
      hold.resolve();
      await dialog.waitFor({state:'hidden'});
      assert.equal(await dialog.locator('.fc-shift-page').count(),0);
    }
    assert.deepEqual(errors,[]);
    console.log('PASS',engine.name(),width,height,theme,'待复核、消息入口、双确认、逐项筛选、撤权与过期',
      width===1280||width===390?'后台进度、关闭重开与失败重试':'退出登录');
  }finally{await page.close();}
}
try{
  await mkdir(shots,{recursive:true});
  for(const size of [[1280,860,'light'],[390,844,'dark'],[320,568,'light'],[844,390,'dark']])await check(...size);
}finally{await browser.close();}
