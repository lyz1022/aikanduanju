// node server/tests/follow-season-check-ui.mjs [--webkit]。全部页面使用本机文件，拦截所有请求，不接入片库。
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {chromium,webkit} from 'playwright-core';
const base='http://localhost:18994',web=fileURLToPath(new URL('../../web/',import.meta.url));
const engine=process.argv.includes('--webkit')?webkit:chromium;
const browser=await engine.launch(engine===webkit?{}:{channel:'chrome'});
const seasons=[
  ['a','我合成了全世界',5,212,'ready'],
  ['b','聚宝仙盆之杂灵根才是真BOSS',19,300,'ready'],
  ['c','大乾毒士，千古第三阳谋！',14,360,'ready'],
  ['d','晚风向北',4,122,'queued'],
  ['e','远山来信',9,195,'local'],
  ['f','漫长的春天，漫长的春天，一场春雨之后的故事',12,0,'blocked','预约剧号已变更，待核实新季详情后再下载'],
  ['g','故障剧集',2,120,'failed'],
  ['h','仅旧季',3,90,'previous'],
  ['i','手工保留',1,9,'protected'],
].map(([key,title,season,episodes,state,message])=>({source:'hongguo',key,title,season,episodes,state,message,date:'2027-01-01'}));
const path='/api/me/follows/season-check',download='/api/me/follows/season-download';
const day=86400000,job='1e6a3b8b-116c-44d8-9b79-22e00c0cdaa9';
const renewed='3b628efa-a21b-4fd0-ad1b-55bc810b698e';
const settled='84beb599-55ba-40e6-990b-d3cb249b4b04';
const prefs={muted:[],quiet:{enabled:false,start:'22:00',end:'08:00'}};
async function check(width,height){
  const mobile=width<600,page=await browser.newPage({viewport:{width,height},isMobile:mobile,hasTouch:mobile,
    serviceWorkers:'block',colorScheme:width===768?'dark':'light'});
  const errors=[],checks=[],submits=[],reminders=[],messages=[],actions=[];
  function processed(item){
    item.processed=true;item.subtitle='已全部处理';delete item.actionLabel;
  }
  const previous={source:'hongguo',id:'101',title:'四季入梦',season:1,kind:'undated',subscribed:true};
  const doneAt=Date.now(),expiresAt=doneAt+day;
  let running=true,hold,holdResult,fail=false,empty=false,overlap=0,max=0,mode='initial';
  page.on('pageerror',e=>errors.push(e.message));
  // request 在 route 回调前发出。直接统计请求事件，避免重复点击断言抢在拦截器之前执行。
  page.on('request',req=>{if(req.url()===base+download)submits.push(req.postDataJSON());});
  page.setDefaultTimeout(5500);
  try{
    await page.addInitScript(()=>localStorage.setItem('hg_user_token','synthetic'));
    await page.route('**/*',async r=>{
      const req=r.request(),url=new URL(req.url()),p=url.pathname;
      if(url.origin!==base)return r.abort();
      const send=json=>r.fulfill({json});
      if(p===path){
        const starting=req.method()==='POST',body=starting?req.postDataJSON():Object.fromEntries(url.searchParams);
        checks.push([req.method(),body]);
        if(fail)return r.fulfill({status:503,json:{error:'暂时无法获取进度'}});
        if(holdResult&&req.method()==='GET')await holdResult;
        if(!starting&&body.job===settled)return send({ok:true,job:settled,done:true,processed:true,
          doneAt:doneAt-120000,expiresAt:expiresAt-120000,total:9,checked:9,failed:0,items:[]});
        if(mode==='pending'){
          if(starting&&body.recheck)return send({ok:true,job:renewed,done:false,total:9,checked:3,failed:0,items:[]});
          return send({ok:true,job:starting?job:body.job,pending:starting,done:true,doneAt,expiresAt,
            total:9,checked:9,failed:0,items:[seasons[2]]});
        }
        const done=!running||mode==='initial'&&req.method()==='GET';
        const entries=mode==='refreshed'?seasons.map(s=>s.key==='a'?{...s,state:'queued'}:s.key==='b'?{...s,state:'local'}:s):
          mode==='unavailable'?seasons.slice(3):seasons;
        return send({ok:true,job,done,...(done&&{doneAt,expiresAt}),noticeFailed:mode==='refreshed',
          total:empty?0:9,checked:empty?0:done?9:2,failed:!empty&&done&&mode==='initial'?1:0,
          items:empty?[]:done?[...entries,{...seasons[0],key:'x',adult:true,title:'受限剧目'}]:seasons.slice(0,1)});
      }
      if(p==='/api/inbox')return send({scope:'u2',prefs,items:messages});
      if(p==='/api/inbox/action'){
        const body=req.postDataJSON();
        actions.push(body);
        const item=messages.find(m=>m.id===body.id);
        if(!item||body.scope!=='u2'||body.adult)return send({ok:false});
        item.read=true;
        if(body.action==='open'&&item.id===3)return send({ok:true,target:{kind:'seasonCheck',job,expiresAt}});
        if(body.action==='open'&&(item.id===5||item.id===6)){
          processed(item);
          if(item.id===5)return send({ok:true,changed:true});
          return send({ok:true,target:{kind:'seasonCheck',job:settled,expiresAt:item.expiresAt}});
        }
        return send({ok:true,changed:body.action==='open'});
      }
      if(p===download){
        const body=req.postDataJSON();
        max=Math.max(max,++overlap);
        if(hold)await hold;
        overlap--;
        if(body.key==='b'&&submits.length===2)return send({ok:true,state:'blocked',message:'新季资料变化，请重新核实'});
        if(mode==='background'&&body.key==='c')processed(messages.find(m=>m.id===3));
        return send({ok:true,state:body.key==='b'?'existing':'queued',message:body.key==='b'?'本季已在本地观看中':'本季已加入下载任务'});
      }
      if(p==='/api/me/follows/updates')reminders.push(url.search);
      if(p==='/health'||p.startsWith('/api/'))return send({
        '/health':{ok:true,managementEnabled:true,accounts:true,tokenRequired:false},
        '/api/sources':{active:'hongguo',sources:[{id:'hongguo',name:'红果短剧',builtin:true}]},
        '/api/home':{items:[],classes:[]},'/api/auth/me':{user:{username:'演练账号',id:2}},
        '/api/me/follows':{items:[],seasons:[]},'/api/me/follows/updates':{follows:[],updates:[],seasons:[]},
        '/api/me/follows/calendar':{items:[previous]}
      }[p]||{});
      const file=web+(p==='/'?'index.html':p.slice(1));
      return existsSync(file)?r.fulfill({path:file}):r.abort();
    });
    await page.goto(base+'/?debug=1');
    await page.waitForFunction(()=>window.__hg?.state.user?.id===2);
    const modal=page.locator('#followModal'),dialog=page.locator('#followCheckDialog'),panel=dialog.locator('.fc-scan');
    const start=modal.locator('#btnFollowCheck'),close=dialog.locator('#btnFollowCheckClose'),list=modal.locator('#followList');
    const launch=async()=>{
      if(await page.locator('#btnMobileMenu').isVisible()){
        await page.locator('#btnMobileMenu').click();
        await page.locator('#mobileProfile [data-profile-action=btnFollows]').click();
      }else{
        await page.locator('#btnMenuHistory').click();await page.locator('#btnFollows').click();
      }
      await list.getByText(previous.title,{exact:true}).waitFor();
    };
    const fit=async()=>assert.deepEqual(await dialog.evaluate(m=>[m,...m.querySelectorAll('.fc-scan,.fc-scan-head,.fc-scan-row,.fc-scan-actions,.fc-scan-list')]
      .filter(n=>n.scrollWidth>n.clientWidth+1||n===m&&(!m.open||m.getBoundingClientRect().bottom>innerHeight+1||m.getBoundingClientRect().top< -1))
      .map(n=>n.className)),[]);
    const shot=async name=>{
      if(process.env.FOLLOW_CHECK_SHOTS)await page.screenshot({path:process.env.FOLLOW_CHECK_SHOTS+'/'+engine.name()+'-'+width+'-'+name+'.png'});
    };
    const byName=(name)=>dialog.getByRole('button',{name,exact:true});
    const boxes=panel.locator('.fc-scan-row input'),all=panel.getByRole('checkbox',{name:'全选可下载'});
    await launch();
    assert.equal(checks.length,0,'登录和打开日历只读原记录');
    await start.evaluate(b=>{b.click();b.click()});
    await panel.getByText('正在检查 2 / 9 部').waitFor();
    await fit();
    assert.equal(await boxes.count(),0,'检查期间不显示尚未核实的可选项');
    await panel.getByText('已检查 9 / 9 部').waitFor();
    running=false;
    assert.deepEqual(checks,[['POST',{adult:false}],['GET',{job,adult:'0'}]]);
    assert.deepEqual(reminders,['','?force=1&calendarOnly=1'],'登录走原检查，手动检查只刷新提醒');
    assert.match(await panel.innerText(),/待下载的新季 · 3 季/);
    assert.doesNotMatch(await panel.innerText(),/近 30 天|1月1日发现|晚风向北|远山来信|漫长的春天|故障剧集|仅旧季|手工保留/);
    assert.doesNotMatch(await page.locator('#toast').textContent(),/追剧暂无更新/);
    assert.doesNotMatch(await panel.innerText(),/受限剧目/);
    assert.equal(await boxes.count(),3);
    assert.equal(await panel.locator('input:checked').count(),0);
    assert(await byName('下载所选').isDisabled());
    assert.deepEqual(await boxes.evaluateAll(b=>b.map(n=>n.disabled)),[false,false,false]);
    await all.check();
    assert.equal(await panel.locator('.fc-scan-row input:checked').count(),3);
    await all.uncheck();
    await boxes.nth(0).check();await boxes.nth(1).check();
    assert(await all.evaluate(b=>b.indeterminate));
    await fit();await shot('list');
    await byName('下载所选（2）').click();
    await panel.getByText('确认下载 2 季 · 512 集').waitFor();
    assert.equal(await panel.locator('.fc-scan-row:visible').count(),2);
    await fit();await shot('confirm');
    await byName('返回选择').click();
    assert.equal(submits.length,0);
    await byName('下载所选（2）').click();
    let complete;hold=new Promise(r=>{complete=r});
    const first=page.waitForRequest(r=>r.url().endsWith(download));
    await byName('确认下载').evaluate(b=>{b.click();b.click()});await first;
    assert.equal(submits.length,1);
    hold=null;complete();
    await panel.getByText('已处理 2 季').waitFor();
    assert.deepEqual(submits,['a','b'].map(key=>({job,key,adult:false})));
    assert.equal(max,1);
    await panel.getByText('新季资料变化，请重新核实').waitFor();
    assert.match(await panel.innerText(),/待下载的新季 · 2 季/);
    assert(await boxes.nth(0).isDisabled());
    assert(await boxes.nth(1).isEnabled());
    await fit();await shot('done');
    await boxes.nth(1).check();await byName('下载所选（1）').click();await byName('确认下载').click();
    await panel.getByText('本季已在本地观看中').waitFor();
    assert(await boxes.nth(1).isDisabled());
    await byName('返回追剧日历').click();
    await list.getByText(previous.title,{exact:true}).waitFor();
    mode='pending';
    const offset=checks.length,prevReminders=reminders.length;
    const pendingQuestion=dialog.getByText('存在待处理内容，是否现在处理？',{exact:true});
    await start.click();await pendingQuestion.waitFor();
    await dialog.getByText('上次检查还有 1 季可下载。',{exact:true}).waitFor();
    assert.equal(await boxes.count(),0);
    assert.deepEqual(checks.slice(offset),[['POST',{adult:false}]]);
    await fit();await shot('pending');
    await byName('现在处理').click();
    await panel.getByText('已检查 9 / 9 部').waitFor();
    assert.deepEqual(checks.slice(offset),[['POST',{adult:false}],['GET',{job,adult:'0'}]]);
    assert.equal(await boxes.count(),1);
    assert.equal(await boxes.first().isChecked(),false);
    assert.equal(reminders.length,prevReminders,'读取待处理内容不重复刷新提醒');
    await close.click();await start.click();
    await pendingQuestion.waitFor();
    await byName('重新检查').evaluate(b=>{b.click();b.click()});
    await panel.getByText('正在检查 3 / 9 部').waitFor();
    await panel.getByText('已检查 9 / 9 部').waitFor();
    assert.deepEqual(checks.slice(offset+2),[['POST',{adult:false}],['POST',{adult:false,recheck:job}],['GET',{job:renewed,adult:'0'}]]);
    assert.deepEqual(reminders.slice(prevReminders),['?force=1&calendarOnly=1'],'仅主动重新检查会刷新一次独立提醒');
    assert.equal(submits.length,3,'提示与查新都不能自动下载');
    await close.click();
    mode='refreshed';await start.click();await all.check();
    assert.match(await panel.innerText(),/消息保存失败/,'未写入站内消息时保留已查到的结果并提示');
    assert.match(await panel.innerText(),/待下载的新季 · 1 季/);
    assert.equal(await boxes.count(),1,'重新查新不列出已提交的两季');
    assert.doesNotMatch(await panel.innerText(),/合成了全世界|聚宝仙盆/);
    await byName('下载所选（1）').click();await close.click();
    assert.equal(submits.length,3,'关闭确认页不提交');
    await modal.locator('#btnFollowClose').click();
    await launch();fail=true;await start.click();
    await panel.getByText('检查中断').waitFor();
    fail=false;empty=true;await byName('重新检查').click();
    await panel.getByText('暂无可检查的红果订阅。').waitFor();
    assert.equal(await all.count(),0);
    await byName('返回追剧日历').click();
    empty=false;mode='unavailable';await start.click();
    await panel.getByText('暂无更新').waitFor();
    assert.equal(await boxes.count(),0);
    assert.equal(await all.count(),0);
    assert.equal(await byName('下载所选').count(),0);
    await byName('返回追剧日历').click();
    mode='initial';await start.click();await all.check();await byName('下载所选（3）').click();
    hold=new Promise(r=>{complete=r});
    const submitted=page.waitForResponse(r=>r.url().endsWith(download));
    await byName('确认下载').click();await panel.getByText('提交中…').waitFor();
    await close.click();complete();await submitted;await modal.locator('#btnFollowClose').click();await launch();
    assert.equal(submits.length,4,'关闭后不继续提交剩余季');
    const count=checks.length;
    const can=await page.evaluateHandle(()=>window.aikanFamily.can);
    await page.evaluate(fn=>window.aikanFamily.can=k=>k!=='download'&&fn(k),can);
    const checkReminder=page.waitForRequest(r=>r.url().includes('/follows/updates?force=1&calendarOnly=1'));
    await start.click();await checkReminder;
    assert.equal(checks.length,count,'没有下载权限仍可检查独立提醒');
    await page.evaluate(fn=>{window.aikanFamily.can=fn;},can);

    // 新一轮留在后台。模拟服务端在进度框和日历均已关闭后完成，独立消息才出现。
    await page.clock.setFixedTime(new Date(doneAt));
    running=true;mode='background';
    await start.click();
    await dialog.getByText('正在检查 2 / 9 部').waitFor();
    assert.equal(await dialog.evaluate(d=>d.matches(':modal')&&d.contains(document.activeElement)),true);
    assert.deepEqual(checks.slice(count),[['POST',{adult:false}]]);
    await fit();await shot('progress');
    await byName('后台检查').click();
    await dialog.waitFor({state:'hidden'});
    if(width===390||width===1280){
      await start.click();
      await dialog.getByText('正在检查 2 / 9 部').waitFor();
      assert.equal(checks.slice(count).filter(([m])=>m==='POST').length,1,'进行中再次点击只看进度');
      await page.keyboard.press('Escape');
      await dialog.waitFor({state:'hidden'});
    }
    await modal.locator('#btnFollowClose').click();
    assert.equal(await modal.isVisible(),false);
    running=false;
    const notice={kind:'seasonCheck',title:'追剧检查完成',read:false,level:'info'};
    messages.push(
      {...notice,id:3,at:doneAt,subtitle:'有 3 季更新',actionLabel:'处理更新',expiresAt},
      {...notice,id:2,at:doneAt-60000,subtitle:'暂无更新'},
      {...notice,id:4,at:doneAt-300000,subtitle:'已全部处理',processed:true,expiresAt:expiresAt-300000},
      {...notice,id:1,at:doneAt-day,subtitle:'有 2 季更新',actionLabel:'处理更新',expiresAt:doneAt}
    );
    await page.locator('[data-inbox-dot]:visible').first().waitFor();
    const inbox=page.locator('#inboxDialog'),row=id=>inbox.locator('li[data-id="'+id+'"]');
    const openInbox=async()=>{
      if(await page.locator('#btnMobileMenu').isVisible()){
        await page.locator('#btnMobileMenu').click();
        await page.locator('#mobileProfile [data-profile-action=btnInbox]').click();
      }else{
        await page.locator('#btnMenuAccount').click();await page.locator('#btnInbox').click();
      }
      await row(3).waitFor();
    };
    await openInbox();
    const handle=row(3).getByText('处理更新',{exact:true});
    await handle.waitFor();
    const until=await row(3).locator('.inbox-until').innerText();
    assert.equal(await row(3).locator('.inbox-until').getAttribute('datetime'),new Date(expiresAt).toISOString());
    assert.equal(await row(3).locator('.inbox-kind').textContent(),'新季检查');
    assert.equal(await inbox.getByText('处理更新',{exact:true}).count(),1,'无更新、已处理、满 24 小时都不可跳转');
    assert.deepEqual(await inbox.locator('.inbox-row,.inbox-open').evaluateAll(nodes=>
      nodes.filter(n=>n.scrollWidth>n.clientWidth+2).map(n=>n.className)),[],'消息和处理入口不横向溢出');
    await shot('inbox');
    for(const id of [1,2,4]){
      await row(id).locator('.inbox-open').click();
      await row(id).getByText('已读',{exact:true}).waitFor();
      assert.deepEqual(actions.at(-1),{scope:'u2',adult:false,action:'read',id});
      assert.equal(await dialog.isVisible(),false);
    }
    assert.equal(await row(4).locator('.inbox-open').getAttribute('aria-disabled'),'true');
    assert.equal(await row(4).locator('.inbox-expired').count(),0,'已处理与过期分开展示');
    // 一条在打开消息时由另一端处理完，另一条在打开成功、读取详情之前完成。
    await page.locator('#inboxBack').click();
    messages.push(...[5,6].map(id=>({...notice,id,at:doneAt-120000,expiresAt:expiresAt-120000,
      subtitle:'有 1 季更新',actionLabel:'处理更新'})));
    await openInbox();
    const beforeChanged=checks.length;
    await row(5).locator('.inbox-action').click();
    await row(5).getByText('已全部处理',{exact:true}).waitFor();
    assert.equal(await page.locator('#inboxStatus').innerText(),'已全部处理');
    assert.equal(await row(5).locator('.inbox-action').count(),0);
    assert.equal(await dialog.isVisible(),false);
    assert.equal(checks.length,beforeChanged,'服务端已判处理完毕时不能跳转');
    await row(6).locator('.inbox-action').click();
    await dialog.locator('.fc-scan-progress').filter({hasText:'已全部处理'}).waitFor();
    assert.deepEqual(checks.slice(beforeChanged),[['GET',{job:settled,adult:'0'}]]);
    assert.equal(await boxes.count(),0);
    assert.equal(await byName('下载所选').count(),0);
    assert.equal(await byName('确认下载').count(),0);
    assert.equal(await byName('重新检查').count(),0);
    await fit();await shot('processed');await close.click();
    await openInbox();await row(6).getByText('已全部处理',{exact:true}).waitFor();
    assert.equal(await row(6).locator('.inbox-action').count(),0);
    const since=checks.length,priorReminders=reminders.length;
    await handle.click();
    await dialog.getByText('已检查 9 / 9 部').waitFor();
    assert.deepEqual(actions.at(-1),{scope:'u2',adult:false,action:'open',id:3});
    assert.equal(await inbox.isVisible(),false);
    assert.equal(await modal.isVisible(),false);
    assert.deepEqual(checks.slice(since),[['GET',{job,adult:'0'}]],'消息只读取原检查结果');
    assert.equal(reminders.length,priorReminders,'处理入口不重新刷新独立提醒');
    assert.equal(await panel.locator('.fc-scan-until').innerText(),until,'消息和处理页截止时间一致');
    assert.equal(await boxes.count(),3);
    assert.equal(await panel.locator('input:checked').count(),0);
    await all.check();await byName('下载所选（3）').click();
    await fit();
    assert.equal(submits.length,4,'后台查新、已处理结果与在途撤销均不触发下载');
    if(width===768){
      const refreshed=page.waitForRequest(r=>new URL(r.url()).pathname==='/api/inbox'&&messages.find(m=>m.id===3).processed);
      await byName('确认下载').click();
      await dialog.locator('#followCheckTitle').filter({hasText:'已全部处理'}).waitFor();
      await refreshed;
      assert.deepEqual(submits.slice(4),['a','b','c'].map(key=>({job,key,adult:false})));
      assert.equal(await byName('下载所选').count(),0);
      await close.click();await openInbox();
      await row(3).getByText('已全部处理',{exact:true}).waitFor();
      assert.equal(await handle.count(),0,'最后一季已入队或已有记录后立即失效');
    }else if(width===390){
      // 前台确认页停留到有效期结束，按钮也不能继续提交。
      await page.clock.setFixedTime(new Date(expiresAt));
      await byName('确认下载').click();
      await dialog.getByText('检查结果已过期',{exact:false}).first().waitFor();
      await close.click();
      await openInbox();
      assert.equal(await handle.count(),0);
    }else{
      await close.click();
      await openInbox();
      holdResult=new Promise(resolve=>{complete=resolve});
      const pending=page.waitForRequest(r=>r.url().includes(path+'?'));
      await handle.click();await pending;
      await page.evaluate(()=>window.__hg.logout());
      await page.waitForFunction(()=>!window.__hg.state.user);
      const response=page.waitForResponse(r=>r.url().includes(path+'?'));
      complete();await response;
      await dialog.waitFor({state:'hidden'});
      assert.equal(await boxes.count(),0,'退登后不允许旧检查结果重现');
    }
    assert.equal(checks.slice(count).filter(([method])=>method==='POST').length,1);
    assert.equal(submits.length,width===768?7:4,'只允许确认的下载');
    assert.deepEqual(errors,[]);
    console.log('PASS',engine.name(),width,height,'检查弹窗、筛选、多选确认、串行下载、权限、后台完成、站内处理与过期');
  }finally{await page.close();}
}
try{for(const size of [[390,844],[320,568],[768,1024],[1280,800],[844,390]])await check(...size);}
finally{await browser.close();}
