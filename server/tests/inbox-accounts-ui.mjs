// 真实登录、消息 HTTP 与 SQLite 在同一浏览器切换，片源与首页只读合成样本。
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {chromium,webkit} from 'playwright-core';
import {openDb} from '../db.mjs';
import {UserStore} from '../users.mjs';
import {createNoticeCenter} from '../notice-center.mjs';
import {createServer} from '../http.mjs';

const root=mkdtempSync(join(tmpdir(),'aikan-inbox-browser-')),db=openDb(root),users=new UserStore(db);
const names=['reader1','reader2'],pass='test-inbox-only';
for(const name of names)users.register(name,pass);
const source='hongguo',sources={get:()=>({id:source,name:'红果短剧',builtin:true})};
const blocked=new Set(),tasks=[];
const local={source,seriesId:'12',title:'甲的剧',seriesName:'甲的剧',season:1,groupId:'a',
  ready:1,total:1,bytes:50,episodes:[{id:'ep148',number:148,status:'ready',name:'第 148 集',bytes:50,file:'/fixture.mp4'}]};
const admins=new Set();
let offset=0;
const inbox=createNoticeCenter({db,sources,now:()=>Date.now()+offset,downloads:{shelfTasks:()=>tasks,noticeAttention:e=>e.reason==='episodes'},
  can:uid=>admins.has(uid),allowed:(_,e)=>!blocked.has(e.seriesId)});
function completed(seriesId,title,owner,adult=false){
  tasks.push({source,seriesId,title,adult,library:{season:1},episodes:[{epId:'ep148',number:148,status:'done',file:'fixture.mp4',bytes:50}]});
  for(let i=0;i<100;i++)inbox.inbox.record({source,seriesId,owner,adult,kind:'download',version:'done',
    sequence:1,season:1,count:1000});
}
completed('14','受限作品',null,true);
completed('11','全家共享');
completed('13','乙的剧',2);
const space={kind:'storage',incident:'1',version:'1',sequence:1,reason:'space',change:'stage',origin:'stage'};
inbox.inbox.record(space);
const webDir=fileURLToPath(new URL('../../web/',import.meta.url));
const server=createServer({webDir,inbox,users,sources});
const engine=process.argv.includes('--webkit')?webkit:chromium;
let browser;
try{
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const origin='http://127.0.0.1:'+server.address().port;
  const errors=[],actions=[];
  let page,box;
  const respond=route=>{
    const r=route.request(),u=new URL(r.url()),path=u.pathname;
    if(u.origin!==origin){errors.push('外部请求');return route.abort();}
    if(path==='/api/inbox/action'){
      const {scope,action}=r.postDataJSON();actions.push([scope,action]);
    }
    if(path.startsWith('/api/inbox')||path.startsWith('/api/auth/'))return route.continue();
    if(path==='/health'||path.startsWith('/api/'))return route.fulfill({json:{
      '/health':{ok:true,accounts:true,tokenRequired:false},
      '/api/sources':{active:source,sources:[sources.get()]},
      '/api/home':{items:[{id:'11',source,title:'首页'}],classes:[]},
      '/api/offline':{items:[local]}
    }[path]||{items:[]}});
    return route.continue();
  };
  async function launch(){
    browser=await engine.launchPersistentContext(join(root,'profile'),{
      ...(engine===chromium&&{channel:'chrome'}),viewport:{width:1024,height:768},serviceWorkers:'block'
    });
    page=browser.pages()[0]||await browser.newPage();
    box=page.locator('#inboxDialog');
    page.on('pageerror',e=>errors.push(e.message));
    page.setDefaultTimeout(5500);
    await page.route('**/*',respond);
    await page.goto(origin);
  }
  const menu=async target=>{await page.click('#btnMenuAccount');await page.click('#'+target);};
  const hide=selector=>page.locator(selector).first().waitFor({state:'hidden'});
  const login=async name=>{
    await menu('btnAccount');
    await page.fill('#authUser',name);await page.fill('#authPass',pass);
    await page.click('#btnAuthOk');await hide('#authModal');
    await page.locator('#btnAccount').filter({hasText:name}).waitFor({state:'attached'});
  };
  const logout=async()=>{
    page.once('dialog',d=>d.accept());
    await menu('btnLogout');await page.waitForFunction(()=>!localStorage.getItem('hg_user_token'));
    await page.keyboard.press('Escape');
  };
  const check=async(titles,fresh)=>{
    await menu('btnInbox');
    await box.getByText('全家共享',{exact:true}).waitFor();
    assert.deepEqual(await box.locator('li strong').allTextContents(),titles);
    assert.equal(await box.locator('li .inbox-new').count(),fresh);
    assert.match(await box.innerText(),/1000 集已下载/);
    assert.doesNotMatch(await box.innerText(),/可用空间不足/);
  };
  const close=async()=>{await page.click('#inboxBack');await hide('#inboxDialog');};
  const display=async show=>{
    await menu('btnSettings');
    if(show)page.once('dialog',d=>d.accept());
    await page.click('#adultContentSwitch');
    await page.locator('#adultContentSwitch[aria-checked="'+show+'"]').waitFor();
    await page.click('#btnSettingsBack');
    await page.locator('#grid .card').first().waitFor();
  };
  const readAll=async()=>{await page.click('#inboxReadAll');await hide('#inboxList .inbox-new');};
  await launch();
  await check(['全家共享'],1);await readAll();
  await page.click('#inboxPrefsToggle');
  await page.uncheck('#inboxPrefs [value=download]');
  await page.click('#inboxSave');
  await hide('#inboxPrefs');await close();
  await browser.close();
  completed('12','甲的剧',1);
  await launch();
  await check(['全家共享'],0);
  await page.click('#inboxPrefsToggle');
  assert.equal(await page.isChecked('#inboxPrefs [value=download]'),false);
  await page.keyboard.press('Escape');await close();
  assert.deepEqual(actions,[]);
  await login(names[0]);await check(['甲的剧','全家共享'],2);
  await readAll();await close();
  await display(true);await check(['甲的剧','全家共享','受限作品'],1);await close();
  await display(false);await check(['甲的剧','全家共享'],0);await close();
  await logout();await check(['全家共享'],0);await close();
  await login(names[1]);await check(['乙的剧','全家共享'],2);
  blocked.add('13');
  await box.getByText('乙的剧',{exact:true}).click();
  await box.getByText('记录已变化',{exact:true}).waitFor();
  await box.getByText('全家共享',{exact:true}).waitFor();
  assert.doesNotMatch(await box.textContent(),/乙的剧|甲的剧|受限作品/);
  await box.getByLabel('标为已读').click();
  await hide('#inboxList .inbox-new');await close();
  await logout();await login(names[0]);await check(['甲的剧','全家共享'],0);
  await close();
  inbox.inbox.record({kind:'filled',seriesId:'12',source,season:1,version:'repair',sequence:2,owner:1,numbers:[148],episodeIds:['ep148']});
  await menu('btnInbox');
  await box.getByText(/已补回第 148 集/).click();
  await page.locator('#offlinePage .of-located[data-number="148"]').waitFor();
  assert.equal(await page.locator('#player').isVisible(),false);
  assert.deepEqual(actions,[['u1','all'],['u2','open'],['u2','read'],['u1','open']]);
  admins.add(1);
  inbox.inbox.record({source,seriesId:'12',owner:1,kind:'attention',reason:'episodes',sequence:3,version:'retry',season:1});
  await menu('btnInbox');
  await box.getByRole('button',{name:'重要消息，2 条未读'}).click();
  assert.deepEqual(await box.locator('li .inbox-kind').allTextContents(),['转码空间','下载失败']);
  assert.equal(await page.locator('#accountDot').getAttribute('data-level'),'error');
  const color=()=>page.locator('#accountDot').evaluate(el=>getComputedStyle(el).backgroundColor);
  const faultColor=await color();
  await close();
  inbox.inbox.record({...space,sequence:2,recovered:true});
  await menu('btnInbox');
  await box.getByRole('button',{name:'重要消息，1 条未读'}).click();
  assert.deepEqual(await box.locator('li .inbox-kind').allTextContents(),['下载失败']);
  assert.equal(await page.locator('#accountDot').getAttribute('data-level'),'warning');
  assert.notEqual(await color(),faultColor);
  await page.click('#inboxAll');
  await box.getByText('已解除',{exact:true}).waitFor();
  await close();
  admins.clear();await menu('btnInbox');
  await page.click('#inboxImportant');
  await box.getByText('暂无重要消息',{exact:true}).waitFor();
  await hide('#accountDot');
  assert.doesNotMatch(await box.textContent(),/转码空间|下载失败/);
  // 两个账号都能收到同一批全家消息。使用真实表单、HTTP 和 SQLite 只移除当前账号选中的那些。
  await close();
  for(let i=0;i<12;i++)completed(String(110+i),'清理样片'+i);
  const otherBefore=inbox.list(2,false).items;
  const adminBefore=inbox.list(1,false).items;
  const originals=db.prepare('SELECT count(*) AS n FROM inbox_event').get().n;
  await menu('btnInbox');
  await box.getByText('清理样片11',{exact:true}).waitFor();
  await page.fill('#inboxQuery','清理样片');
  await page.click('#inboxCleanup');
  await page.selectOption('#inboxCleanupAge','all');
  await page.check('#inboxCleanupUnread');
  await page.click('#inboxCleanupReview');
  await box.getByText('将清理 12 条',{exact:true}).waitFor();
  completed('200','清理样片（刚收到）');
  await page.click('#inboxCleanupConfirm');
  await box.getByText('已清理 12 条消息',{exact:true}).waitFor();
  await box.getByText('清理样片（刚收到）',{exact:true}).waitFor();
  assert.deepEqual(await box.locator('#inboxList li strong').allTextContents(),['清理样片（刚收到）']);
  assert.deepEqual(actions.filter(([,a])=>a==='removeMany'),[['u1','removeMany']]);
  assert.deepEqual(inbox.list(1,false).items.slice(1),adminBefore.filter(r=>!r.title.startsWith('清理样片')));
  assert.deepEqual(inbox.list(2,false).items.slice(1),otherBefore);
  assert.equal(db.prepare('SELECT count(*) AS n FROM inbox_event').get().n,originals+1);
  console.log('PASS',engine.name(),'真实 HTTP 跨页批量清理仅影响本账号，保留原始事件、确认后到达的消息和另一账号状态');
  await close();
  completed('201','自动清理样本');
  admins.add(1);
  inbox.inbox.record({...space,incident:'new',sequence:3,version:'3'});
  await menu('btnInbox');
  for(const title of ['自动清理样本','下载任务']){
    const entry=box.locator('#inboxList li').filter({has:page.getByText(title,{exact:true})}).first();
    await entry.getByLabel('标为已读').click();
    await entry.locator('.inbox-new').waitFor({state:'hidden'});
  }
  await page.click('#inboxPrefsToggle');
  const auto=box.getByRole('switch',{name:'自动清理已读消息'}),days=box.getByLabel('已读消息保留天数');
  assert.equal(await auto.getAttribute('aria-checked'),'false');
  assert(!await days.isVisible());
  await auto.click();
  assert.equal(await days.inputValue(),'30');
  assert.match(await box.innerText(),/每天按接收时间清理/);
  if(process.env.INBOX_SCREENSHOTS){
    const viewport=page.viewportSize();
    for(const [width,height] of [[390,844],[1440,900]]){
      await page.setViewportSize({width,height});
      await page.mouse.move(1,1);
      await box.screenshot({path:join(process.env.INBOX_SCREENSHOTS,'inbox-auto-'+engine.name()+'-'+width+'.png'),animations:'disabled'});
    }
    await page.setViewportSize(viewport);
  }
  await days.fill('7');
  await page.click('#inboxSave');await hide('#inboxPrefs');
  assert.deepEqual(inbox.list(1).prefs.autoCleanup,{enabled:true,days:7});
  assert.deepEqual(inbox.list(2).prefs.autoCleanup,{enabled:false,days:30});
  const before=inbox.list(1).items,other=inbox.list(2);
  assert(before.some(m=>m.read&&m.level==='error'));
  assert(before.some(m=>!m.read&&m.level==='info'));
  assert(before.some(m=>m.read&&m.title==='自动清理样本'));
  await browser.close();browser=null;
  offset=8*86400000;
  await inbox.flush();
  assert.deepEqual(inbox.list(1).items,before.filter(m=>!m.read||m.level!=='info'));
  assert.deepEqual(inbox.list(2),other);
  await launch();
  await page.locator('#btnAccount').filter({hasText:names[0]}).waitFor({state:'attached'});
  await menu('btnInbox');
  await box.getByText('清理样片（刚收到）',{exact:true}).waitFor();
  assert.doesNotMatch(await box.innerText(),/自动清理样本/);
  await page.click('#inboxPrefsToggle');
  assert.equal(await page.getAttribute('#inboxAutoCleanup','aria-checked'),'true');
  assert.equal(await page.inputValue('#inboxRetentionDays'),'7');
  await page.click('#inboxAutoCleanup');await page.click('#inboxSave');await hide('#inboxPrefs');
  assert.deepEqual(inbox.list(1).prefs.autoCleanup,{enabled:false,days:7});
  console.log('PASS',engine.name(),'网页开启，关闭浏览器后服务端清理，重开保留天数并可关闭，重要、未读和其他账号均保留');
  assert.deepEqual(errors,[]);
  console.log('PASS',engine.name(),'真实 HTTP 重要消息、桌面头像分级、恢复消警、撤权同步');
  console.log('PASS',engine.name(),'关浏览器后积压、100 次重复回执、访客本机偏好、两账号切换重登、真实分级开关、旧链接撤权、补回后定位第 148 集');
}finally{
  await browser?.close();
  await new Promise(done=>server.close(done));
  inbox.stop();db.close();rmSync(root,{recursive:true,force:true});
}
