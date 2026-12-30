// node server/tests/premiere-layout.mjs [--webkit]。只加载本地前端，所有 API 使用合成资料。
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {chromium,webkit} from 'playwright-core';
import {createCatalog} from '../catalog.mjs';

const root='http://localhost:18889';
const web=fileURLToPath(new URL('../../web/',import.meta.url));
const engine=process.argv.includes('--webkit')?webkit:chromium;
const browser=await engine.launch(engine===webkit?{}:process.env.CHROME_PATH?
  {executablePath:process.env.CHROME_PATH}:{channel:'chrome'});
const upcoming={source:'hongguo',id:'7704627482745375806',title:'魂武大陆，我的老婆是女帝',playable:false,
  premiere:{status:'upcoming',releaseText:'预计 1 月 3 日上线'},episodes:[],lines:[]};
const waiting={...upcoming,id:'1234567890123456789',title:'云上城',premiere:{status:'upcoming',releaseText:''}};
const episodes=[{id:'ep1',name:'第 1 集'}];
const normal={source:'hongguo',id:'1234567890123456780',title:'湖光山色',playable:true,
  episodes,lines:[{name:'正片',episodes}],seasons:[{id:'1234567890123456780',season:1,playable:true}]};
// 模拟已下载的同名旧剧和红果首播预告。检索、匹配与排序使用正式代码。
const catalog=createCatalog({sources:new Map([['hongguo',{id:'hongguo',type:'builtin',builtin:true}]]),
  provider:{
    search:async()=>({channel:'app',items:[{id:normal.id,title:upcoming.title,remarks:'全 98 集'}]}),
    premiereListings:async()=>({items:[upcoming]})
  }});
function share(fields={}) {
  const app=new URL('https://applink.novelquickapp.com');
  app.searchParams.set('schemeParams',JSON.stringify({vs_id_type:'1',video_series_id:'',video_id:upcoming.id,...fields}));
  const link=new URL('https://novelquickapp.com/hongguo/ug/pages/video-remind-share');
  link.searchParams.set('zlink',app.href);
  link.searchParams.set('device','test-device-'+ 'A'.repeat(800));
  return link.href;
}
try{
  const p=await browser.newPage({viewport:{width:390,height:844},hasTouch:true,isMobile:true,serviceWorkers:'block'});
  p.setDefaultTimeout(5500);
  const posted=[],saved=[],errors=[],leaks=[],probes=[],searches=[];
  const items=[{...normal,enabled:true,status:'waiting',intervalHours:6,total:1,delivery:'auto',triage:{kind:'ok',label:'已订阅'}}];
  let wishes=[],granted=true,red=true;
  p.on('pageerror',e=>errors.push(e.message));
  p.on('dialog',d=>d.accept());
  await p.route('**/*',async route=>{
    const req=route.request(),u=new URL(req.url()),path=u.pathname;
    if([u.href,req.postData()].some(v=>/test-device-|novelquickapp/.test(v)))leaks.push(path);
    if(u.origin!==root)return route.abort();
    if(path==='/api/search'){
      const q=u.searchParams.get('q');searches.push(q);
      return route.fulfill({json:await catalog.searchTitles('hongguo',q,1,(_,id)=>({downloaded:id===normal.id}))});
    }
    if(path==='/api/subscriptions/wishes'){
      const body=req.postDataJSON();
      posted.push(body);
      if(body.action==='resolve')return route.fulfill({json:body.title===upcoming.id?{item:upcoming}:{unbound:true,title:'云上城',message:'只能核实预告'}});
      if(body.action==='add')wishes=[{key:'my-wish',title:body.title,enabled:true,candidates:[],message:'等待首次检查'}];
      if(body.action==='check')Object.assign(wishes[0],{candidates:[waiting,normal],message:'请核对剧名'});
      if(body.action==='remove')wishes=[];
      if(['pause','resume'].includes(body.action))wishes[0].enabled=body.action==='resume';
      return route.fulfill({json:{wishes}});
    }
    if(path==='/api/subscriptions'&&req.method()==='POST'){
      const body=req.postDataJSON();
      saved.push(body);
      const d=[upcoming,waiting,normal].find(d=>d.id===body.id);
      const item=items.find(i=>i.id===body.id)||{};
      Object.assign(item,{status:'waiting',triage:body.enabled===false?{kind:'paused',label:'已暂停'}:
        d.premiere?{kind:'premiere',label:'待上线'}:{kind:'ok',label:'已订阅'}},body,d);
      if(!items.includes(item))items.unshift(item);
      if(body.wishKey)wishes=wishes.filter(w=>w.key!==body.wishKey);
      return route.fulfill({json:{item}});
    }
    if(path==='/api/subscriptions'&&req.method()==='DELETE'){
      items.splice(items.findIndex(i=>i.id===u.searchParams.get('id')),1);
      return route.fulfill({json:{ok:true}});
    }
    if(path==='/api/subscriptions/check')probes.push(req.postDataJSON());
    if(path.startsWith('/api/')||path==='/health')return route.fulfill({json:{
      '/health':{ok:true,managementEnabled:true},
      '/api/sources':red?{active:'hongguo',sources:[{id:'hongguo',name:'红果短剧',builtin:true}]}:
        {active:'qimao',sources:[{id:'qimao',name:'七猫',builtin:true}]},
      '/api/home':{items:[],classes:[]},
      '/api/subscriptions':{items,writable:true,...granted&&{wishes}},
      '/api/detail':[upcoming,waiting,normal].find(d=>d.id===u.searchParams.get('id')),
      '/api/downloads/local':{source:normal.source,id:normal.id,items:[]}
    }[path]||{}});
    const file=web+(path==='/'?'index.html':path);
    return existsSync(file)?route.fulfill({path:file}):route.abort();
  });
  const tap=sel=>p.locator(sel).tap();
  const text=sel=>p.locator(sel).innerText();
  const visible=sel=>p.locator(sel).isVisible();
  const byText=str=>p.getByText(str,{exact:true});
  const submit=async value=>{await p.fill('#subWishInput',value);await tap('#subWishAdd');};
  const openForm=async()=>{await tap('#dSubscribe');await p.waitForSelector('#subscribeModal:not(.hidden)');};
  const confirm=async()=>{await tap('#subSave');await p.waitForSelector('#subscribeModal.hidden',{state:'attached'});};
  await p.goto(root);
  await p.waitForSelector('#btnHome[aria-current=page]',{state:'attached'});
  assert.equal(await visible('#subsWishes'),false);
  await p.fill('#q',upcoming.title);await p.press('#q','Enter');
  await p.waitForSelector('#grid .card');
  const card=p.locator('#grid .card');
  assert.equal(await card.count(),2);
  assert.equal(await card.first().getAttribute('data-id'),upcoming.id);
  assert.match(await card.first().innerText(),/待上线/);
  assert.match(await card.first().innerText(),/预计 1 月 3 日上线/);
  assert.match(await card.last().innerText(),/已下载/);
  assert(!await card.first().locator('.card-play').isVisible());
  await card.first().tap();await byText('预约订阅').waitFor();
  assert.match(await text('#dMeta'),/1 月 3 日/);
  for(const sel of ['#dStart','#dDownload','#dFollow','#dEpCount'])assert(!await visible(sel),sel);
  assert.doesNotMatch(await text('#detail'),/暂无可播|来源不可用|0 集/);
  await openForm();
  assert(!await visible('#sub-template'));assert(!await visible('#sub-autoUpdate'));
  assert(!await visible('#subOtherSeasons'));
  assert(await p.isEnabled('#sub-autoSeasons'));
  await p.selectOption('#sub-quality','720p');
  await tap('#sub-autoSeasons');await confirm();
  assert.deepEqual(saved[0],{enabled:true,source:'hongguo',id:upcoming.id,delivery:'auto',autoUpdate:true,autoSeasons:true,
    intervalHours:6,template:'custom',includeSeasons:false,quality:'720p',premiere:true,retryFailed:true,
    fillMissing:true,mergeOnFinish:false,keepEpisodes:true});
  await byText('已预约').waitFor();
  await tap('#navSubs');await tap('[data-filter="待上线"]');
  assert(await p.evaluate(()=>Array.from(document.querySelectorAll('input[type=search]')).every(e=>
    e.autocomplete==='off'&&e.form?.getAttribute('role')==='search'&&!e.form.querySelector('input[type=password]'))));
  assert.equal(await p.locator('#subsList .sub-row').count(),1);
  assert.match(await text('#subsList'),/1 月 3 日/);assert.match(await text('#subsList'),/自动下载并追更/);
  assert.doesNotMatch(await text('#subsList'),/已下载|检查全系列/);
  for(const [width,height] of [[1280,800],[768,1024],[844,390],[320,680],[390,844]]){
    await p.setViewportSize({width,height});
    const overflow=await p.evaluate(()=>['#subsList','#subscriptionsModal .am-head','#subscriptionsModal .am-bar'].filter(sel=>{
      const el=document.querySelector(sel);
      return el.scrollWidth>el.clientWidth+1;
    }));
    assert.deepEqual(overflow,[],width+' 页面横向溢出 '+overflow);
    assert(await visible('#subsWishes'));assert(await visible('[data-sub-action="check"]'));
  }
  await tap('[data-sub-action="check"]');await p.waitForSelector('#subsRefresh:enabled');
  assert.deepEqual(probes,[{source:'hongguo',id:upcoming.id}]);
  await tap('[data-sub-action="edit"]');await p.selectOption('#sub-delivery','notify');
  assert(await p.isDisabled('#sub-autoSeasons'));await confirm();await p.waitForSelector('#subsRefresh:enabled');
  assert.equal(saved[1].delivery,'notify');assert.equal(saved[1].autoUpdate,true);
  await tap('[data-sub-action="expand"]');await tap('[data-sub-action="toggle"]');
  await p.waitForSelector('#subsRefresh:enabled');assert.match(await text('#subsList'),/已暂停/);
  assert.equal(saved[2].premiere,true);assert.equal(saved[2].enabled,false);
  await tap('[data-sub-action="toggle"]');await p.waitForSelector('#subsRefresh:enabled');
  assert.equal(saved[3].enabled,true);
  await tap('[data-sub-action="remove"]');await p.waitForSelector('#subsRefresh:enabled');
  assert(!await visible('#subRemovalModal'));
  await tap('#subsWishes');
  assert.doesNotMatch(await text('#subWishDialog'),/链接|粘贴/);
  for(const link of [share({vs_id_type:'2'}),share({video_series_id:normal.id}),share().replace('applink.','else.'),share().replace('https://','http://')]){
    await submit(link);assert.match(await text('#subWishMsg'),/无法核对/);
  }
  assert.equal(posted.length,0);
  await submit(share());await byText('预约订阅').waitFor();
  assert.deepEqual(posted,[{action:'resolve',source:'hongguo',title:upcoming.id}]);
  assert.equal(saved.length,4);
  assert.deepEqual(leaks,[]);
  assert(!await p.evaluate(()=>/test-device-|novelquickapp/.test([JSON.stringify(localStorage),JSON.stringify(sessionStorage),location.href,document.body.innerText].join(''))));
  await tap('#navSubs');await tap('#subsWishes');
  await submit('https://hongguoduanju.com/detail?series_id='+waiting.id+'&device=test-device-a');
  await byText('只能核实预告').waitFor();
  assert.equal(posted[1].title,waiting.id);assert.deepEqual(leaks,[]);
  await submit(waiting.id);
  await p.waitForSelector('#subWishInput:enabled');
  await byText('只能核实预告').waitFor();
  assert.equal(await p.inputValue('#subWishInput'),'云上城');
  await tap('#subWishAdd');await byText('已加入心愿单').waitFor();
  assert.equal(posted[3].action,'add');
  await tap('#subWishList .btn:has-text("暂停")');await p.waitForSelector('#subWishList .btn:has-text("恢复")');
  await tap('#subWishList .btn:has-text("恢复")');await tap('#subWishList .btn:has-text("立即检查")');
  await p.waitForSelector('.wish-match');assert.equal(saved.length,4);
  await tap('.wish-match:first-of-type');await byText('预约订阅').waitFor();
  assert.match(await text('#dMeta'),/日期待定/);
  await openForm();assert(await visible('#subFromWish'));assert.equal(saved.length,4);
  await p.selectOption('#sub-delivery','notify');await confirm();
  assert.equal(saved[4].wishKey,'my-wish');assert.equal(saved[4].delivery,'notify');
  assert.equal(wishes.length,0);
  await tap('#navSubs');await tap('#subsList .sub-name:has-text("湖光山色")');
  await p.waitForSelector('#dStart');
  assert(await visible('#dDownload'));assert(await visible('#dFollow'));assert(await visible('#dEpCount'));
  await openForm();assert(await visible('#sub-template'));assert(await visible('#sub-autoUpdate'));assert(!await visible('#subFromWish'));
  await p.waitForFunction(()=>!document.getElementById('subBudget').textContent.includes('正在估算'));
  await tap('#subCancel');granted=false;items.splice(0,1);await tap('#navSubs');await p.waitForSelector('#subsList .sub-row');
  assert(!await visible('#subsWishes'));assert(!await visible('[data-filter="待上线"]'));
  await tap('#subsClose');await p.goto(root);
  await p.waitForSelector('#btnHome[aria-current=page]',{state:'attached'});
  const authorized=posted.length;
  const search=async input=>{await p.fill('#q',input);await p.press('#q','Enter');};
  await search(share({video_series_id:normal.id}));
  await search('https://other.invalid/?id='+upcoming.id);
  assert.equal(posted.length,authorized);
  await search(share());await byText('预约订阅').waitFor();
  assert.equal(posted.length,authorized+1);
  assert.deepEqual(posted.at(-1),{action:'resolve',source:'hongguo',title:upcoming.id});
  assert.equal(saved.length,5);assert.equal(await p.inputValue('#q'),'');
  assert(!await p.evaluate(()=>/test-device-|novelquickapp|other\.invalid/.test([JSON.stringify(localStorage),JSON.stringify(sessionStorage),location.href,document.body.innerText].join(''))));
  red=false;await p.goto(root);await p.waitForSelector('#btnHome[aria-current=page]',{state:'attached'});
  await search(share());
  assert.equal(await p.inputValue('#q'),'');
  assert.deepEqual(searches,[upcoming.title]);
  assert.equal(posted.length,authorized+1);assert.deepEqual(leaks,[]);
  assert.deepEqual(errors,[]);
  console.log('PASS',engine.name(),'红果搜索、预约和编辑、待上线筛选、暂停恢复、取消、链接隐私、心愿确认、普通订阅及权限');
}finally{await browser.close();}
