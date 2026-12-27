// 本机账号、设置和返回手势使用实际网页。时间数据使用固定样本，绝不读取真实记录。
import assert from 'node:assert/strict';
import path from 'node:path';
import {chromium,webkit} from 'playwright-core';
import {setup} from './release24-acl-fixture.mjs';
const engine=process.argv.includes('--webkit')?webkit:chromium;
const evidence=process.env.AIKAN_VIEW_EVIDENCE;
const a=await setup({accounts:true}),{base,actors}=a;
const browser=await engine.launch(engine===chromium?{channel:'chrome'}:{});
const calls=[],errors=[],writes=[],profiles=[];
const DAY=86400000,MIN=60000,today='2026-12-20',firstDate='2026-09-01';
const names=['窗前有风','街角的那间小店','云海纪事','山月不问归期','晨光落在旧书页上','月球城堡','四季有声','这是一部很长的剧名'.repeat(7)];
const add=(date,n)=>new Date(Date.parse(date)+n*DAY).toISOString().slice(0,10);
const mins=date=>[13+Number(date.slice(-2))%10,10,7,6,5,4,2,1];
const monthDays=month=>{
  const start=month?month+'-01':add(today,-29);
  const rows=[];
  for(let d=start;d<=today&&(!month||d.startsWith(month));d=add(d,1))
    rows.push({date:d,ms:mins(d).reduce((n,x)=>n+x*MIN,0)});
  return rows;
};
let policy={revision:4,minutes:90,start:420,end:1320};
function summary(days,member=false){
  const p=member?policy:{revision:1,minutes:90,start:420,end:1320};
  const todayMs=monthDays().at(-1).ms;
  const remainingMs=p.minutes?Math.max(0,p.minutes*MIN-todayMs):null;
  return {days,totalMs:1685*MIN,todayMs,remainingMs,policy:p,allowed:remainingMs!==0,reason:remainingMs===0?'daily':''};
}
function own(month,date){
  const days=monthDays(month),selected=date||days.at(-1).date;
  const period=date?days.filter(d=>d.date===date):days;
  const titles=names.map((title,i)=>{
    const entries=period.map(day=>({date:day.date,ms:mins(day.date)[i]*MIN}));
    return {id:'synthetic-'+i,source:'hongguo',adult:false,title,ms:entries.reduce((n,d)=>n+d.ms,0),days:entries};
  });
  // 不信任残留的上次响应。即使上游给了额外的分级行也要留在当前授权范围。
  titles.push({title:'分级隐藏样本',source:'hongguo',id:'rated',adult:true,ms:420*MIN,days:period});
  const hours=Array(24).fill(0),periods=[];
  for(const day of period)mins(day.date).forEach((m,i)=>{hours[6+i*2]+=m*MIN;});
  mins(selected).forEach((m,i)=>{
    const start=((6+i*2)*60+9)*MIN;
    periods.push({start,end:start+m*MIN,ms:m*MIN});
  });
  return {...summary(days),titles,hours,today,firstDate,date:selected,periods};
}
function member(month){
  return {...summary(monthDays(month),true),today,firstDate,
    titles:[{title:'成员私密样本',id:'do-not-show',ms:500*MIN,adult:false,source:'hongguo'}],
    periods:[{start:33*MIN,end:42*MIN,ms:9*MIN}],hours:Array(24).fill(1)};
}
let release,hold,conflict=false;
function delaySave(){hold=new Promise(resolve=>{release=()=>{hold=null;resolve();};});}
const by=(scope,name)=>scope.getByRole('button',{name,exact:true});
async function open(role,adult=false,real=false){
  const p=await browser.newPage({serviceWorkers:'block',viewport:{width:1280,height:900},colorScheme:role==='child'?'dark':'light'});
  p.setDefaultTimeout(6500);
  p.on('pageerror',e=>errors.push(e.message));
  await p.addInitScript(({token,adult})=>{
    localStorage.setItem('hg_user_token',token);
    if(adult)localStorage.setItem('hg_adult_enabled_v1','1');
  },{token:actors[role].token,adult});
  await p.route('**/*',async r=>{
    const req=r.request(),u=new URL(req.url()),q=u.searchParams;
    if(u.origin!==base){errors.push('unexpected-host');return r.abort();}
    if(u.pathname==='/api/taste' && req.method()==='POST' && !real){
      const body=req.postDataJSON();
      assert.deepEqual(body,{owner:'u'+actors[role].id,adult});
      profiles.push(role);
      return r.fulfill({json:{ok:true,adultEnabled:adult,profile:[{tag:'古装',weight:83}],
        preferences:{liked:['奇幻'],disliked:['灾难'],feedback:[{title:'不应显示的反馈'}]}}});
    }
    if(real||!['/api/me/viewing','/api/accounts/viewing'].includes(u.pathname))return r.continue();
    calls.push({role,path:u.pathname,method:req.method(),...Object.fromEntries(q.entries())});
    if(u.pathname==='/api/me/viewing'){
      assert.equal(req.method(),'GET');
      assert.equal(q.get('adult'),adult?'1':'0');assert(!q.has('uid'));
      if(q.get('date')==='2026-12-11')await new Promise(resolve=>setTimeout(resolve,230));
      return r.fulfill({json:own(q.get('month'),q.get('date'))});
    }
    assert.equal(role,'admin');
    if(req.method()==='GET'){
      assert([...q.keys()].every(k=>['uid','month'].includes(k)));assert.equal(Number(q.get('uid')),actors.member.id);
      return r.fulfill({json:member(q.get('month'))});
    }
    assert.equal(req.method(),'POST');
    const body=req.postDataJSON();writes.push(body);
    assert.deepEqual(Object.keys(body).sort(),['end','minutes','revision','start','uid']);
    assert.equal(body.uid,actors.member.id);assert.equal(body.revision,policy.revision);
    if(hold)await hold;
    if(conflict)return r.fulfill({status:503,json:{code:'BUSY',error:'成员私密样本'}});
    policy={...body,revision:body.revision+1};
    return r.fulfill({json:member()});
  });
  await p.goto(base+'/');
  await p.waitForSelector('html[data-account-only=true]:not([data-account-check])');
  await p.click('#btnMenuAccount');
  await p.locator('#btnSettings:visible').click();
  await p.waitForSelector('#settings');
  return p;
}
async function sizes(page,label,views){
  for(const [width,height,zoom=1] of views){
    await page.setViewportSize({width,height});
    await page.evaluate(z=>{document.body.style.zoom=z;},zoom);
    const issues=await page.locator('#akViewingDialog').evaluate(async d=>{
      await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
      const issues=[];
      for(const el of [d,...d.querySelectorAll('.ac-content,.ac-actions,.vw-tools,.vw-trend,.vw-list,summary')]){
        const b=el.getBoundingClientRect();
        if(!b.width||!b.height)continue;
        if(el.scrollWidth>el.clientWidth+1||b.left< -1||b.right>innerWidth+1)issues.push([el.className,b.left,b.width,el.scrollWidth,el.clientWidth]);
      }
      for(const el of d.querySelectorAll('button,input,select,summary')){
        const b=el.getBoundingClientRect();
        if(!b.width||!b.height)continue;
        if(b.width<43.8||b.height<43.8)issues.push([el.id||el.className,'hit',b.width,b.height]);
        if(el.tagName==='BUTTON'&&!el.textContent.trim()&&!el.getAttribute('aria-label'))issues.push('无名称');
        if(el.closest('header,.ac-actions')&&(!el.contains(document.elementFromPoint(b.x+b.width/2,b.y+b.height/2))))issues.push('按钮遮挡');
      }
      return issues;
    });
    assert.deepEqual(issues,[],label+' '+width+' x '+height+' @'+zoom+' '+JSON.stringify(issues));
    if(evidence&&[390,844,1024,1440].includes(width)){
      await page.mouse.move(1,1);
      await page.screenshot({path:path.join(evidence,'view-'+engine.name()+'-'+label+'-'+width+'.png'),animations:'disabled'});
    }
  }
  await page.evaluate(()=>document.body.style.zoom='');await page.setViewportSize({width:1280,height:900});
}
const views=[[320,648],[360,800],[390,844],[844,390],[768,1024],[1024,768],[1440,900],[1280,960,2]];
try{
  const p=await open('member'),d=p.locator('#akViewingDialog');
  assert.equal(calls.length,0);assert(!await p.locator('#familyPanel').isVisible());
  const level=await p.evaluate(()=>history.state.index);
  const beforeProfile=profiles.length; // 首页会只读获取自己的推荐反馈。
  await p.click('#akViewingOpen');
  await d.getByText(names[0],{exact:true}).waitFor();
  assert(!/分级隐藏样本/.test(await d.innerText()));
  assert(!await p.locator('#akViewSave').isVisible());
  await sizes(p,'day',views);
  const areas=()=>d.evaluate(dialog=>[dialog,...dialog.querySelectorAll('.vw-tools,.vw-tools button,.vw-month select')].map(el=>{
    const {x,y,width,height}=el.getBoundingClientRect();return [x,y,width,height];
  }));
  const initial=await areas();
  assert.equal(profiles.length,beforeProfile);
  await by(d,'偏好').click();
  await d.getByText('古装',{exact:true}).waitFor();
  assert.match(await d.innerText(),/常看平台/);
  assert.match(await d.innerText(),/奇幻/);
  assert.doesNotMatch(await d.innerText(),/不应显示的反馈|分级隐藏样本/);
  assert.deepEqual(await areas(),initial);
  await sizes(p,'preferences',views);
  for(const name of ['按剧','按时段','偏好','按天']){
    await by(d,name).click();
    assert.deepEqual(await areas(),initial);
  }
  assert.deepEqual(profiles.slice(beforeProfile),['member']);
  await by(d,'近 30 日').click();
  assert.equal(await d.locator('.vw-bars span').count(),30);
  const dates=d.getByLabel('选择观看日期');
  await dates.selectOption('2026-12-11');await dates.selectOption('2026-12-12');
  await d.locator('.vw-entry').filter({hasText:names[0]}).getByText('15 分钟').waitFor();
  await p.waitForTimeout(290);
  assert.equal(await dates.inputValue(),'2026-12-12');
  assert.match(await d.locator('.vw-entry').first().innerText(),/15 分钟/);
  await d.getByLabel('逐日查看观看时长').press('ArrowLeft');
  await p.waitForFunction(()=>document.querySelector('[aria-label=选择观看日期]').value==='2026-12-11');
  await by(d,'今天').click();assert.equal(await dates.inputValue(),today);
  await by(d,'当日剧目下一页').click();
  await d.getByText(names.at(-1)).waitFor();await sizes(p,'long',[[390,844],[1024,768]]);
  await by(d,'按剧').click();
  await d.getByLabel('搜索看过的剧名').fill('云海');
  await d.locator('summary').click();
  await by(d,'观看日期下一页').click();await by(d,'12月15日').click();
  assert.equal(await dates.inputValue(),'2026-12-15');
  await by(d,'按剧').click();await d.locator('summary').first().click();
  await sizes(p,'titles',views);
  await by(d,'按时段').click();
  await d.getByLabel('逐小时查看观看时长').waitFor();
  assert.equal(await d.locator('.vw-bars span').count(),24);
  assert.equal(await dates.inputValue(),'2026-12-15');
  await d.getByText(/06:09:00/).first().waitFor();
  await sizes(p,'hours',views);
  await dates.selectOption('');
  assert.match(await d.innerText(),/汇总各小时/);
  await by(d,'上一月').click();
  await p.waitForFunction(()=>document.querySelector('[aria-label=统计月份]').value==='2026-11');
  await by(d,'按天').click();
  await dates.selectOption('2026-11-15');
  await d.getByText(names[0],{exact:true}).waitFor();
  assert(calls.some(c=>c.month==='2026-11'&&c.date==='2026-11-15'));
  await by(d,'下一月').click();
  await p.waitForFunction(()=>document.querySelector('[aria-label=统计月份]').value==='2026-12');
  assert.equal(await dates.locator('option').count(),20);
  await d.getByLabel('统计月份').selectOption('2026-09');
  await p.waitForFunction(()=>document.querySelector('[aria-label=上一月]').disabled&&document.querySelector('[aria-label=选择观看日期]')?.value==='2026-09-30');
  await p.goBack();await d.waitFor({state:'hidden'});
  await p.waitForFunction(level=>history.state.index===level&&document.activeElement.id==='akViewingOpen',level);
  await d.locator('.vw-body').waitFor({state:'detached'});
  await p.close();
  console.log('个人统计，按天、按剧、24 小时，月份边界、迟到响应、分页、分级和返回通过');
  const withAdult=await open('member',true);
  await withAdult.click('#akViewingOpen');await withAdult.getByText('分级隐藏样本',{exact:true}).waitFor();await withAdult.close();
  const kid=await open('child');
  await kid.click('#akViewingOpen');await kid.locator('#akViewingDialog').getByText(/06:09:00/).first().waitFor();
  assert(!await by(kid,'按剧').isVisible());
  assert(!await by(kid.locator('#akViewingDialog'),'偏好').count());
  assert(!(await kid.locator('#akViewingDialog').innerText()).includes(names[0]));
  await kid.close();
  const admin=await open('admin'),dialog=admin.locator('#akViewingDialog');
  await admin.click('#familyToggle');
  const watch=by(admin,'查看 test_member 的观看统计与限额');
  await watch.click();await dialog.locator('.vw-control').first().waitFor();
  assert(!await by(admin,'查看 test_admin 的观看统计与限额').isVisible());
  assert(!await by(dialog,'偏好').count());
  assert(!/私密样本|00:33|常看剧|按时段/.test(await dialog.innerText()));
  await by(dialog,'上一月').click();
  await admin.waitForFunction(()=>document.querySelector('[aria-label=统计月份]').value==='2026-11');
  assert.equal(await dialog.locator('.vw-bars span').count(),30);
  await dialog.getByLabel('统计月份').selectOption('');
  await by(dialog,'今天').waitFor();
  const minutes=dialog.getByLabel('分钟',{exact:true}),start=dialog.getByLabel('开始',{exact:true}),end=dialog.getByLabel('结束',{exact:true});
  const save=admin.locator('#akViewSave');
  await minutes.fill('0');assert(await save.isDisabled());
  await minutes.fill('1441');assert(await save.isDisabled());
  await minutes.fill('60');await start.fill('22:00');await end.fill('22:00');assert(await save.isDisabled());
  await end.fill('07:00');assert(await save.isEnabled());assert.match(await dialog.innerText(),/次日 07:00/);
  await sizes(admin,'limits',views);
  delaySave();await save.click();
  try{
    await dialog.locator('form[aria-busy=true]').waitFor();
    await admin.keyboard.press('Escape');await admin.goBack();
    assert(await dialog.isVisible());assert(await save.isDisabled());
  }finally{release();}
  await dialog.getByText('已保存',{exact:true}).waitFor();
  assert.deepEqual(writes.at(-1),{uid:actors.member.id,revision:4,minutes:60,start:1320,end:420});
  await dialog.getByLabel('限制每日时长').uncheck();await save.click();
  await dialog.getByText('已保存',{exact:true}).waitFor();
  assert.deepEqual(writes.at(-1),{uid:actors.member.id,revision:5,minutes:0,start:1320,end:420});
  await dialog.getByLabel('限定观看时段').uncheck();await save.click();
  await dialog.getByText('已保存',{exact:true}).waitFor();
  assert.deepEqual(writes.at(-1),{uid:actors.member.id,revision:6,minutes:0,start:null,end:null});
  await dialog.getByLabel('限制每日时长').check();conflict=true;await save.click();
  await by(dialog,'重新读取').waitFor();assert(!/成员私密样本/.test(await dialog.innerText()));
  assert.equal(writes.length,4);
  await by(dialog,'重新读取').click();await dialog.locator('.vw-control').first().waitFor();
  assert.equal(writes.length,4);await admin.keyboard.press('Escape');
  await dialog.waitFor({state:'hidden'});await admin.waitForFunction(()=>document.activeElement?.classList.contains('ac-viewing'));
  assert(await watch.evaluate(el=>el===document.activeElement));
  assert(calls.filter(v=>v.role==='admin').every(c=>c.path==='/api/accounts/viewing'));
  assert.deepEqual(errors,[]);
  console.log('管理员仅看时长汇总，儿童不显示剧名，限额、跨夜、全天、独立开关、保存中返回、冲突不重发通过');
  await admin.close();
  // 第二轮移除观看数据桩，只向回环临时服务送入一条合成计时，读写真实 SQLite。
  const actual=await a.req(actors.member,'me/viewing/pulse',{session:'ui-real-sample',seq:1,
    elapsedMs:12000,active:true,source:'hongguo',id:'1000000101',title:'本机计时样片',adult:false});
  assert.equal(actual.status,200);
  const live=await open('member',false,true);
  await live.click('#akViewingOpen');
  await by(live,'按剧').click();
  await live.locator('#akViewingDialog summary').filter({hasText:'本机计时样片'}).click();
  assert.match(await live.locator('#akViewingDialog summary').innerText(),/12 秒/);
  await by(live,'按时段').click();
  await live.locator('.vw-plot').waitFor();
  assert.equal(await live.locator('#akViewingDialog .vw-bars span').count(),24);
  await live.close();
  const actualAdmin=await open('admin',false,true);
  await actualAdmin.click('#familyToggle');
  await by(actualAdmin,'查看 test_member 的观看统计与限额').click();
  const liveDialog=actualAdmin.locator('#akViewingDialog');
  await liveDialog.locator('.vw-control').first().waitFor();
  assert(!(await liveDialog.innerText()).includes('本机计时样片'));
  assert(!await liveDialog.getByLabel('限制每日时长').isChecked());
  assert(!await liveDialog.getByLabel('限定观看时段').isChecked());
  await liveDialog.getByLabel('限制每日时长').check();
  await liveDialog.getByLabel('分钟',{exact:true}).fill('75');
  await liveDialog.getByLabel('限定观看时段').check();
  await liveDialog.getByLabel('开始',{exact:true}).fill('20:59');
  await liveDialog.getByLabel('结束',{exact:true}).fill('07:45');
  await actualAdmin.click('#akViewSave');
  await liveDialog.getByText('已保存',{exact:true}).waitFor();
  const observed=(await a.req(actors.member,'me/viewing?adult=0')).data;
  assert.equal(observed.totalMs,12000);
  assert.deepEqual(observed.policy,{revision:1,minutes:75,start:1259,end:465});
  const check=(await a.req(actors.admin,'accounts/viewing?uid='+actors.member.id)).data;
  assert(!('hours' in check||'titles' in check||'periods' in check));
  assert.equal(check.totalMs,observed.totalMs);
  await actualAdmin.close();assert.deepEqual(errors,[]);
  console.log('真实本机 HTTP 与 SQLite，计时 12 秒，默认不限，修改为 75 分钟和跨夜时段后独立读回，管理员仅获汇总');
  console.log('PASS',engine.name(),'合成观看接口及回环实测，五种状态各',views.length,'档，脚本错误和外部访问均为 0');
}finally{await browser.close();await a.close();}
