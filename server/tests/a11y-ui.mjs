// R08。独立浏览器上下文和回环服务。测量实际按钮或关联标签，不把装饰性图标当作按钮。
import {chromium,webkit} from 'playwright-core';
import {writeFile,mkdir} from 'node:fs/promises';
import assert from 'node:assert/strict';
import {localQualityFixture} from './quality-fixture.mjs';

const {base,close,users}=await localQualityFixture({accounts:true,consecutive:true,tv:true,household:true});
const {token}=users.register('family_owner','member-only');
const source='hongguo';
const sample='山海之间的五十年：追逐四季的少年';
const items=Array.from({length:14},(_,i)=>({source,id:String(i+1),title:sample+' 第'+(i+1)+'季',
  enabled:true,quality:'best',intervalHours:6,fillMissing:true,retryFailed:true,
  mergeOnFinish:true,keepEpisodes:true,autoUpdate:true,seasonSupported:true,
  policy:{scope:'site',reason:'按订阅设置下载',actions:{autoUpdate:true,fillMissing:true,autoSeasons:false},excluded:3},
  total:600,done:45,status:'waiting',message:'等待下一次检查',desc:'我们走过山间的风雪，终于在城市的另一边重逢。'.repeat(6),tags:['都市','成长','奇幻'],
  seasons:[{id:String(i+1),season:1,episodes:5},{id:'88',season:2,episodes:320}]}));
const episodes=Array.from({length:64},(_,i)=>({id:'ep'+i,name:'第 '+(i+1)+' 集'}));
const detail={...items[0],totalEpisodes:64,episodes,lines:[{flag:'test',name:'测试线路',episodes}]};
const prefs={muted:[],quiet:{enabled:false,start:'22:00',end:'08:00'}};
const upcoming=[{source,season:2,releaseText:'预计下一季上线',available:false,queued:false}];
const calendar={source,seriesId:'quality',groupId:'family-title',title:'演练',seriesName:'演练',season:1,ready:2,total:2,upcoming,
  policy:{effective:{autoSeasons:false},reason:'只提醒'},calendarStatus:{trusted:true,status:'ok',lastSuccessAt:Date.now(),nextCheckAt:Date.now()+3600000}};
const engine=process.argv.includes('--webkit')?webkit:chromium;
const browser=await engine.launch(engine===chromium?{channel:'chrome',args:['--mute-audio']}:{});
const evidence=process.env.A11Y_EVIDENCE,strict=!process.argv.includes('--report');
if(evidence)await mkdir(evidence,{recursive:true});
const all=[],errors=[];
function measure({root,zoom}){
  const area=document.querySelector(root);
  if(!area)throw Error(root);
  const visible=n=>!!n.getClientRects().length&&!n.closest('[hidden],.hidden,[inert],[aria-hidden=true]')&&
    getComputedStyle(n).clipPath!=='inset(50%)'&&n.checkVisibility({opacityProperty:true,visibilityProperty:true});
  const key=n=>n.id?'#'+n.id:n.tagName.toLowerCase()+'.'+Array.from(n.classList).slice(0,2).join('.');
  const desc=n=>[key(n),key(n.parentElement),(n.getAttribute('aria-label')||n.innerText||n.title||'').trim().slice(0,18)];
  const selected=[...area.querySelectorAll('button,input:not([type=hidden]),textarea,select,summary,a[href],[role=button],[role=slider]')].filter(visible);
  const hits=[],cuts=[],obscured=[],hidden=[],labels=[];
  for(const n of selected){
    const row=n.getBoundingClientRect();
    const candidates=[n,...(n.labels||[])].filter(visible).map(x=>x.getBoundingClientRect());
    if(!candidates.some(r=>r.width>=43.9&&r.height>=43.9))hits.push([...desc(n),Math.round(row.width),Math.round(row.height)]);
    if(!n.disabled&&n.tabIndex<0&&n.matches('button')&&!n.closest('[role=tablist],[role=radiogroup]'))hidden.push(desc(n));
    const x=row.x+row.width/2,y=row.y+row.height/2;
    if(x>=0&&y>=0&&x<innerWidth&&y<innerHeight&&!n.disabled){
      const over=document.elementFromPoint(x,y);
      if(over&&!n.contains(over)&&!Array.from(n.labels||[]).some(l=>l.contains(over))&&!n.closest('label')?.contains(over)){
        let inside=true;
        for(let p=n.parentElement;p&&p!==document.body;p=p.parentElement){
          const a=p.getBoundingClientRect(),cs=getComputedStyle(p);
          const left=a.left+p.clientLeft,top=a.top+p.clientTop;
          if(cs.overflowX!=='visible'&&(x<left||x>=left+p.clientWidth)||
             cs.overflowY!=='visible'&&(y<top||y>=top+p.clientHeight))inside=false;
        }
        if(inside)obscured.push([...desc(n),key(over)]);
      }
    }
    if(!n.matches('input,select,textarea')&&(n.scrollWidth>n.clientWidth+2||n.scrollHeight>n.clientHeight+2))
      cuts.push([...desc(n),n.scrollWidth-n.clientWidth,n.scrollHeight-n.clientHeight]);
    if(n.querySelector('svg')&&!n.innerText?.trim()&&!n.getAttribute('aria-label')&&!n.getAttribute('aria-labelledby')&&!n.title)labels.push(desc(n));
  }
  const textCuts=[];
  for(const n of area.querySelectorAll('h1,h2,h3,p,span,label,strong,.ctitle,.of-name,.dltitle,.dlbadge,.sub-title')){
    if(n.clientWidth<1||!visible(n)||!n.textContent.trim()||n.closest('svg'))continue;
    if(n.matches('.of-play-caption,.of-sr')&&getComputedStyle(n).clipPath!=='none')continue;
    if(n.id==='hhDesc'&&visible(document.getElementById('hhMore'))&&document.getElementById('hhMore').getAttribute('aria-expanded')==='false')continue;
    const dx=n.scrollWidth-n.clientWidth,dy=n.scrollHeight-n.clientHeight;
    const cs=getComputedStyle(n);
    if(dx>2&&cs.overflowX==='hidden'||dy>2&&cs.overflowY==='hidden')textCuts.push([...desc(n),dx,dy]);
  }
  const unique=arr=>[...new Map(arr.map(x=>[x.slice(0,2).join('|'),x])).values()];
  return {zoom,n:selected.length,hits:unique(hits),cuts:unique(cuts),obscured:unique(obscured),
    labels:unique(labels),hidden:unique(hidden),textCuts:unique(textCuts),pageOverflow:Math.max(0,document.documentElement.scrollWidth-innerWidth)};
}
async function run(width,height){
  const page=await browser.newPage({viewport:{width,height},serviceWorkers:'block',hasTouch:width<=1024,colorScheme:width===390?'dark':'light'});
  page.setDefaultTimeout(6500);
  const cdp=engine===chromium?await page.context().newCDPSession(page):null;
  await cdp?.send('Accessibility.enable');
  page.on('pageerror',e=>errors.push([width,e.message]));
  await page.addInitScript(token=>localStorage.setItem('hg_user_token',token),token);
  await page.route('**/*',route=>{
    const req=route.request(),{origin,pathname}=new URL(req.url());
    if(origin!==base){errors.push([width,'unexpected-host']);return route.abort();}
    const json={
      '/api/home':{items,classes:[{id:'1',name:'热播'},{id:'2',name:'都市'}]},
      '/api/category':{items},'/api/search':{items},'/api/detail':detail,
      '/api/subscriptions':{items:items.slice(0,3),writable:true},
      '/api/subscriptions/preview':{policy:{reason:'只发送站内提醒',notice:'站点共享订阅仍在执行',actions:{},excluded:1},preview:{missing:1}},
      '/api/offline/calendar':{ok:true,items:[calendar]},'/api/offline/upcoming':{ok:true,items:upcoming},
      '/api/me/follows/calendar':{items:[{source,id:'1',title:sample,season:2,subscribed:true,
        kind:'expected',date:new Date(Date.now()+8*3600000).toISOString().slice(0,10)}]},
      '/api/inbox':{scope:'u1',prefs,items:[{kind:'attention',id:2,title:sample,subtitle:'需要核实已下载的分集目录与季档案',at:Date.now(),read:false}]}
    }[pathname];
    if(json)return route.fulfill({json});
    if(['/api/taste','/api/for-you','/api/alerts','/api/me/follows/updates'].includes(pathname))return route.fulfill({json:{items:[]}});
    return route.continue();
  });
  const marker=async (label,root,zoom)=>{
    if(zoom===200){
      await page.evaluate(root=>{
        const area=document.body;
        const nodes=[area,...area.querySelectorAll('*')].filter(n=>!n.closest('svg,style,script')&&n instanceof HTMLElement);
        const sizes=nodes.map(n=>[n,parseFloat(getComputedStyle(n).fontSize),n.style.fontSize,n.style.getPropertyPriority('font-size')]);
        window.restoreA11y=()=>sizes.forEach(([n,size,old,priority])=>n.style.setProperty('font-size',old,priority));
        for(const [n,size] of sizes)if(size)n.style.setProperty('font-size',(size*2)+'px','important');
      },root);
      await page.waitForTimeout(115);
    }
    const shot={engine:engine.name(),label,width,height,...await page.evaluate(measure,{root,zoom})};
    if(['quality','ratio','inbox','profile','source','tvAccounts'].includes(label)){
      const box=await page.locator(root).boundingBox();
      if(!box||box.x< -1||box.y< -1||box.x+box.width>width+1||box.y+box.height>height+1)
        errors.push([width,label,zoom,'overlay',box]);
    }
    if(zoom===100&&cdp){
      const {nodes}=await cdp.send('Accessibility.getFullAXTree');
      const buttons=nodes.filter(n=>!n.ignored&&['button','switch','slider','combobox','searchbox'].includes(n.role?.value));
      const unnamed=[];
      for(const b of buttons.filter(n=>!n.name?.value?.trim())){
        const {node}=await cdp.send('DOM.describeNode',{backendNodeId:b.backendDOMNodeId});
        const attrs=Object.fromEntries(Array.from({length:node.attributes.length/2},(_,i)=>node.attributes.slice(2*i,2*i+2)));
        unnamed.push([b.role.value,attrs.id||attrs.class||node.localName]);
      }
      shot.ax={n:buttons.length,
        examples:buttons.filter(b=>/播放|选集|本地|切换|画质|订阅|搜索|个人|消息|电视|返回|标签|连播/.test(b.name?.value))
          .map(b=>[b.role.value,b.name.value.slice(0,30)]).slice(-9),unnamed:[...new Set(unnamed.map(a=>a.join(':')))]};
    }
    if(evidence&&process.env.A11Y_SHOTS?.split(',').includes(label))
      await page.screenshot({path:evidence+'/'+width+'-'+label+'-'+zoom+'.png',animations:'disabled'});
    all.push(shot);
    if(zoom===200)await page.evaluate(()=>{window.restoreA11y();delete window.restoreA11y;});
  };
  const inspect=async(label,root)=>{
    await page.waitForTimeout(230);
    await marker(label,root,100);
    const controls=page.locator(root).locator('button:visible:enabled,select:visible,input:visible:not([type=hidden]),a[href]:visible');
    if(await controls.count()>1){
      const first=controls.first();
      await first.focus();
      await page.keyboard.press(engine===webkit?'Alt+Tab':'Tab');
      const keyboard=await page.evaluate(()=>{
        const n=document.activeElement;
        return {code:n.id||n.className||n.tagName,visible:n!==document.body&&n.checkVisibility({opacityProperty:true,visibilityProperty:true}),
          hidden:!!n.closest('[hidden],.hidden,[inert],[aria-hidden=true]')};
      });
      all.at(-1).keyboard=keyboard;
      if(!keyboard.visible||keyboard.hidden)errors.push([label,width,'keyboard',keyboard.code]);
    }
    await marker(label,root,200);
  };
  const profile=async name=>{
    if(await page.isVisible('#btnMobileMenu')){
      await page.click('#btnMobileMenu');await page.click('[data-profile-action='+name+']');
    }else {await page.click(name==='btnFollows'?'#btnMenuHistory':'#btnMenuAccount');await page.click('#'+name);}
  };
  try{
    await page.goto(base+'/?token=test-only&debug=1');
    await page.waitForFunction(()=>window.__hg?.state.user?.username==='family_owner'&&document.querySelector('#grid .card'));
    await inspect('header','.topbar');
    await page.click('#btnMenuSource');await inspect('source','#menuSource .menupanel');
    await page.keyboard.press('Escape');
    if(await page.isVisible('#btnMobileMenu')){
      await page.click('#btnMobileMenu');await inspect('profile','#mobileProfile');
    }else {await page.click('#btnMenuAccount');await inspect('profile','#menuAccount .menupanel');}
    await page.keyboard.press('Escape');
    if(await page.locator('#hhMore').isVisible()){
      await page.click('#hhMore');
      await page.locator('#hhMore[aria-expanded=true]').waitFor();
      await page.click('#hhMore');
      await page.evaluate(()=>window.scrollTo(0,0));
    }
    await inspect('home','#main');
    await page.locator('#q').fill('山海之间');
    await page.keyboard.press('Enter');
    await page.waitForFunction(()=>window.__hg?.state.mode==='search'&&document.querySelector('#grid .card'));
    await inspect('search','#main');
    await page.locator('#grid .card').first().focus();
    await page.keyboard.press('Enter');
    await page.locator('#dStart').waitFor();
    await inspect('detail','#detail');
    await page.click('#btnBack');
    await page.click('#navTasks');
    await page.getByRole("button",{name:"展开较早记录"}).first().click();
    await page.locator('#dlList .dlrow').first().waitFor();
    await inspect('tasks','#downloadsModal');
    await page.click('#btnDlClose');
    await page.click('#navSubs');
    await page.locator('.sub-actions button').first().waitFor();
    await inspect('subs','#subscriptionsModal');
    await page.locator('.sub-actions button').first().click();
    await page.locator('#subSave').waitFor();
    await inspect('subedit','#subscribeModal');
    // 360px 时该按钮中心恰好落在滚动区的 1px 底边框。滚入可视区后仍须能直接命中。
    const help=page.getByRole('button',{name:'补齐已上线的其他季说明',exact:true});
    await help.evaluate(n=>n.scrollIntoView({block:'center',behavior:'instant'}));
    await help.click({trial:true});
    await page.click('#subCancel');
    await page.keyboard.press('Escape');
    await page.click('#btnOffline');
    await page.locator('.of-grid .of-name').first().waitFor();
    await inspect('local','#offlinePage');
    assert.equal(await page.locator('#offlinePage .of-calendar-toggle').count(),0);
    await profile('btnFollows');
    await page.locator('#followList .fc-grid [aria-current=date]').waitFor();
    await page.locator('#followList .fc-entry').first().waitFor();
    await inspect('calendar','#followModal');
    await page.click('#btnFollowClose');
    await page.locator('#followModal').waitFor({state:'hidden'});
    await page.locator('.of-grid .of-name').first().click();
    await page.locator('.of-episodes [data-number="1"]').waitFor();
    await inspect('localDetail','#offlinePage');
    await page.locator('.of-episodes [data-number="1"]').click();
    await page.waitForFunction(()=>document.querySelector('#video').currentTime>0);
    await page.keyboard.press('Space');
    await inspect('player','#player');
    await page.click('#btnQuality');await inspect('quality','#qualityMenu');
    await page.keyboard.press('Escape');
    if(await page.locator('#btnPicture').isVisible())await page.click('#btnPicture');
    else {await page.click('#btnQuality');await page.click('#btnPictureTab');}
    await inspect('ratio','#qualityMenu');
    await page.keyboard.press('Escape');
    await page.click('#btnEpisodes');
    await inspect('episodes','#pEpisodePanel');
    await page.click('#btnEpClose');
    await page.click('#btnClosePlayer');
    await profile('btnInbox');
    await page.locator('#inboxDialog[open]').waitFor();
    await inspect('inbox','#inboxDialog');
    await page.keyboard.press('Escape');
    await profile('btnSettings');
    await page.locator('#familyPanel').waitFor();
    await inspect('settings','#settings');
    const tv=page.locator('#tvAccountPanel');
    await tv.getByRole('button',{name:'管理',exact:true}).click();
    await tv.getByRole('button',{name:'创建电视账号'}).click();
    await page.locator('#akCreateTVAccount').getByLabel('电视昵称',{exact:true}).waitFor();
    await inspect('tvAccounts','#akCreateTVAccount');
    console.log('完成',width,height,'CSS 像素和 200% 文字');
  }catch(e){
    console.error(width,all.at(-1)?.label,(await page.locator('body').innerText()).slice(-230),errors);
    throw e;
  }finally{await page.close();}
}
try{
  for(const [width,height] of [[360,800],[390,844],[768,1024],[1024,768],[1440,900]]){
    if(!process.env.A11Y_WIDTHS||process.env.A11Y_WIDTHS.split(',').includes(String(width)))await run(width,height);
  }
  const problems=all.filter(s=>s.pageOverflow>1||s.hits.length||s.cuts.length||s.labels.length||s.ax?.unnamed.length||s.obscured.length||s.textCuts.length||s.hidden.length);
  console.log(engine.name(),browser.version(),all.length,'轮测量，有异常的页面样本',problems.length);
  for(const s of problems)console.warn(s.label,s.width,s.zoom,JSON.stringify(Object.fromEntries(
    Object.entries({...s,unnamed:s.ax?.unnamed}).filter(([,rows])=>Array.isArray(rows)&&rows.length).map(([k,rows])=>[k,rows.slice(0,2)]))));
  if(strict){assert.deepEqual(errors,[]);assert.equal(problems.length,0);}
}finally{
  if(evidence)await writeFile(evidence+'/audit.json',JSON.stringify({all,errors},null,2));
  await browser.close();await close();
}
