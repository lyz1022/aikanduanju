// node server/tests/storage-entry-ui.mjs [--webkit] [--shots]。用真实网页和合成片库，拦截所有网络访问。
import assert from 'node:assert/strict';
import {existsSync,mkdirSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {chromium,webkit} from 'playwright-core';

const web=fileURLToPath(new URL('../../web/',import.meta.url));
const origin='http://localhost:18943';
const engine=process.argv.includes('--webkit')?webkit:chromium;
const MiB=1024**2;
const longTitle='云上来信，我在九十九个平行世界里寻找失落的那一封信';
const shelf=Array.from({length:295},(_,i)=>{
  const group=Math.floor(i/3),season=i%3+1,seriesId=String(10000+i);
  const title=group?'片库样本'+group:longTitle,ready=!group?200:i<272?176:175;
  return {source:'hongguo',seriesId,seriesName:title,title,groupId:'g'+group,season,cover:'/posters/city.webp',
    ready,total:ready,updatedAt:1760000000000+i,bytes:ready*MiB,gaps:0,compact:true,episodes:[[seriesId+'-1',1,'']],cleaned:[]};
});
// 第二部含受保护、下载中和跨账号共享的季。第三部仅第二季待核对。
shelf[3].keep=true;
shelf[4].active=true;
shelf[5].sharedReadOnly=true;
shelf[7].orderPending=true;
assert.equal(shelf.reduce((n,s)=>n+s.ready,0),51969);
// 书架只携带第一集锚点。模拟核对通过的第 37 集和它不同，防止清理范围误用摘要。
const checked=[{source:'hongguo',seriesId:'10000',season:1,groupId:'g0',updatedAt:shelf[0].updatedAt,
  episodes:[{id:'10000-37',number:37,bytes:MiB,cleanable:true}]}];
function full(s){
  return {...s,compact:false,episodes:Array.from({length:s.total},(_,i)=>({
    number:i+1,index:i,id:s.seriesId+'-'+(i+1),name:'第 '+(i+1)+' 集',status:'ready',
    bytes:MiB,file:'/synthetic/'+s.seriesId+'/'+i+'.mp4',cleanable:false
  }))};
}

function seasonPreview(groups){
  const seasons=groups.map(g=>{
    const row=shelf.find(s=>s.source===g.source&&s.seriesId===g.seriesId);
    return {source:row.source,seriesId:row.seriesId,merged:false,numbers:Array.from({length:row.ready},(_,i)=>i+1)};
  });
  const count=seasons.reduce((n,s)=>n+s.numbers.length,0);
  return {token:'synthetic-only',count,seasons,bytes:count*MiB,mergedCount:0,recycle:{days:7},
    seasonFiles:{count:count+4*groups.length,bytes:groups.length*MiB,preserved:0,folders:groups.length}};
}

async function removalChecks({space,dialog,click,shot,previews,writes}){
  const rows=space.locator('.of-storage-entry'),next=dialog.getByRole('button',{name:'预览清理范围'});
  const cancel=async()=>{await click(dialog.getByRole('button',{name:'取消',exact:true}));await dialog.waitFor({state:'hidden'});};
  const options=dialog.getByRole('checkbox'),all=options.first();
  const selection=async numbers=>{
    assert.deepEqual(await options.evaluateAll(inputs=>inputs.map(i=>i.checked)),
      [numbers.length===3,...[1,2,3].map(n=>numbers.includes(n))]);
    assert.equal(await all.evaluate(i=>i.indeterminate),numbers.length>0&&numbers.length<3);
    assert.equal(await next.isEnabled(),numbers.length>0);
    const status=dialog.locator('.of-removal-buttons [role=status]');
    assert((await status.innerText()).includes('已选 '+numbers.length+' 季'));
    if(numbers.length)assert((await status.innerText()).includes(numbers.length*200+'.00 MiB'));
  };
  const open=async index=>{
    const entry=rows.nth(index);
    const clean=entry.getByRole('button',{name:'清理',exact:true});
    const keep=entry.getByRole('button',{name:/设为保留|管理保护/});
    const a=await clean.boundingBox(),b=await keep.boundingBox();
    assert(a.x+a.width<=b.x&&Math.abs(a.y-b.y)<=1,'清理按钮需与保护按钮同行且在其左边');
    await click(clean);
    await dialog.getByRole('heading',{name:'选择清理范围'}).waitFor();
    assert.equal(await options.count(),4);
    assert.match(await all.evaluate(i=>i.labels[0].textContent),/^全系列/);
    assert.equal(await dialog.locator('input:checked').count(),0);
    assert(await next.isDisabled());
    assert(await dialog.evaluate(d=>d.scrollWidth<=d.clientWidth+1));
  };
  const before=previews.length;
  await open(1);
  for(const option of await options.all())assert(await option.isDisabled());
  await cancel();
  await open(2);
  assert(await all.isDisabled(),'有受保护的季便不能全选');
  assert(await options.nth(2).isDisabled());
  await click(options.nth(1));await click(options.nth(3));
  assert.deepEqual(await options.evaluateAll(inputs=>inputs.map(i=>i.checked)),[false,true,false,true]);
  assert(await next.isEnabled());
  await shot('protected');
  await cancel();
  await open(0);
  await selection([]);
  await click(options.nth(1));await selection([1]);
  await click(all);await selection([1,2,3]);
  await click(options.nth(2));await selection([1,3]);
  await click(options.nth(2));await selection([1,2,3]);
  await click(all);await selection([]);
  await cancel();
  assert.equal(previews.length,before);
  for(const [stage,clicks,numbers] of [['single',[2],[2]],['multiple',[3,1],[1,3]],['series',[0],[1,2,3]]]){
    await open(0);
    for(const n of clicks)await click(options.nth(n));
    await selection(numbers);
    const rows=numbers.map(n=>shelf[n-1]);
    await shot(stage+'-range');
    await click(next);
    const confirm=dialog.getByRole('button',{name:/确认移入回收区/});
    await confirm.waitFor();
    assert.deepEqual(previews.at(-1),{wholeSeasons:true,removeSeasonFiles:true,watchedOnly:false,adult:false,
      groups:rows.map(({source,seriesId,groupId,season,updatedAt,ready})=>
        ({source,seriesId,groupId,season,updatedAt,ready,merged:false,includeMerged:true}))});
    assert.equal(await dialog.locator('.of-line').count(),rows.length);
    assert((await confirm.innerText()).includes(rows.length*200+' 集'));
    for(const row of rows)assert((await dialog.innerText()).includes('第 '+row.season+' 季'));
    assert(await dialog.evaluate(d=>d.scrollWidth<=d.clientWidth+1));
    await shot(stage+'-preview');
    await cancel();
    assert(await space.isVisible());
    assert.deepEqual(writes,[],'预览和取消均不能提交删除');
  }
  assert.equal(previews.length,before+3);
  // 最后一部只有一季，避免提供两个效果相同的复选框。
  await click(rows.last().getByRole('button',{name:'清理',exact:true}));
  assert.equal(await options.count(),1);
  await click(options.first());
  assert(await next.isEnabled());
  assert(await dialog.locator('.of-removal-options').evaluate(el=>
    Math.abs(el.clientHeight-el.querySelector('label').offsetHeight)<=1),'单季弹窗应紧贴唯一选项');
  await shot('only-season');
  await cancel();
}

async function longSeriesChecks({space,dialog,click,shot}){
  await click(space.locator('.of-storage-clean').first());
  const choices=dialog.getByRole('checkbox'),all=choices.first();
  assert.equal(await choices.count(),20);
  await click(dialog.getByText('第 1 季',{exact:true}));
  await click(dialog.getByText('第 19 季',{exact:true}));
  assert(await choices.nth(1).isChecked()&&await choices.last().isChecked());
  assert(await all.evaluate(i=>i.indeterminate));
  const status=dialog.locator('.of-removal-buttons [role=status]');
  assert.match(await status.innerText(),/已选 2 季/);
  for(const item of [all,choices.last(),status]){
    assert(await item.evaluate(el=>{
      const box=el.getBoundingClientRect();
      return el.contains(document.elementFromPoint(box.x+box.width/2,box.y+box.height/2));
    }),'滚到最后一季后，全系列、末季及已选范围都应可见');
  }
  assert(await dialog.evaluate(d=>d.scrollWidth<=d.clientWidth+1));
  await shot('long');
  await click(all);
  assert.equal(await choices.evaluateAll(inputs=>inputs.filter(i=>i.checked).length),20);
  await all.press('Space');
  assert.equal(await dialog.locator('input:checked').count(),0);
  await click(dialog.getByRole('button',{name:'取消',exact:true}));
}

async function exercise(browser,width){
  const mobile=width<=768,page=await browser.newPage({viewport:{width,height:width===768?1024:844},isMobile:mobile,hasTouch:mobile,serviceWorkers:'block'});
  const errors=[],requests=[],writes=[],checks=[],previews=[];
  let admin=true,items=shelf;
  const base={storage:{free:7*1024*MiB,total:90*1024*MiB},settings:{},canManage:true};
  const button=name=>page.getByRole('button',{name,exact:true});
  const space=page.locator('#offlinePage .of-storage');
  const list=page.locator('#offlinePage .of-grid');
  const first=space.locator('.of-line button.of-desc').first();
  const click=target=>mobile?target.tap():target.click();
  const preview=space.getByRole('button',{name:/预览清理/});
  const shot=async state=>{
    if(!process.argv.includes('--shots'))return;
    const dir=fileURLToPath(new URL('../../.tmp/space-multi240/ui/',import.meta.url));
    mkdirSync(dir,{recursive:true});
    await page.screenshot({path:dir+engine.name()+'-'+width+'-'+state+'.png',animations:'disabled'});
  };
  const hold=Promise.withResolvers();
  const flush=()=>page.evaluate(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(()=>done()))));
  const nextCheck=async()=>{
    for(let i=0;i<100&&!checks.length;i++)await new Promise(done=>setTimeout(done,15));
    assert(checks.length,'未收到后台空间核对请求');
    const route=checks.shift();
    return async (items,status=200)=>{
      const json=status===200?{storageCheck:true,items}:{error:'临时读取失败'};
      await route.fulfill({json,status});
      await flush();
    };
  };
  page.setDefaultTimeout(4000);
  await page.addInitScript(()=>{
    localStorage.setItem('hg_user_token','test-only');
    // 排除浏览器自动化点击前的滚动、选中等耗时，记录网页点击到对应列表进入渲染帧。
    document.addEventListener('click',e=>{
      if(!e.target.closest('.of-tools button.of-space'))return;
      const start=performance.now();
      window.storageDelay=null;
      requestAnimationFrame(()=>{
        const first=document.querySelector('.of-storage .of-line button.of-desc');
        if(first?.getBoundingClientRect().width)window.storageDelay=Math.round(performance.now()-start);
      });
    },true);
  });
  page.on('pageerror',e=>errors.push(e.message));
  await page.route('**/*',async route=>{
    const req=route.request(),{origin:site,pathname,searchParams:q}=new URL(req.url());
    if(site!==origin)return route.abort();
    if(pathname==='/api/offline'){
      const view=q.get('view')||'full';
      requests.push({view,id:q.get('seriesId'),adult:q.get('adult')});
      if(view==='shelf')return route.fulfill({json:{...base,items,shelf:true}});
      if(view==='storage'){checks.push(route);return;}
      if(view==='season'){
        const s=shelf.find(item=>item.seriesId===q.get('seriesId')&&item.source===q.get('source'));
        return s?route.fulfill({json:{...base,items:[full(s)]}}):route.abort();
      }
      await hold.promise;
      return route.fulfill({json:{...base,items:[]}});
    }
    if(pathname==='/api/offline/preview'&&req.method()==='POST'){
      const body=req.postDataJSON();
      previews.push(body);
      if(body.wholeSeasons)return route.fulfill({json:seasonPreview(body.groups)});
      return route.fulfill({json:{token:'synthetic-only',bytes:MiB,count:1}});
    }
    if(pathname.startsWith('/api/offline/')&&req.method()==='POST'){
      writes.push(pathname);return route.abort();
    }
    if(pathname==='/health'||pathname.startsWith('/api/')){
      const json={
        '/health':{ok:true,version:'2.4.0',familyEnabled:true,accountsRequired:true,managementEnabled:true},
        '/api/auth/me':{user:{id:admin?1:2,username:admin?'管理测试':'成员测试'}},
        '/api/family/session':{enabled:true,role:admin?'admin':'member',limited:false,revision:1,
          actions:['watch','download','personal','progress',...(admin?['admin','files','tasks']:[])],platforms:['hongguo']},
        '/api/sources':{active:'hongguo',sources:[{id:'hongguo',name:'红果短剧',builtin:true}]},
        '/api/home':{items:[{source:'hongguo',title:'首页样本',id:'77'}],classes:[]},
        '/api/for-you':{items:[]},'/api/downloads':{tasks:[]},'/api/subscriptions':{items:[]}
      }[pathname]||{};
      return route.fulfill({json});
    }
    const path=web+(pathname==='/'?'index.html':pathname.slice(1));
    return existsSync(path)?route.fulfill({path}):route.abort();
  });
  try{
    await page.goto(origin+'/');
    await page.locator('#grid .card').first().waitFor();
    await click(page.locator('#btnOffline'));
    await list.locator('.of-name').first().waitFor();
    const position=async()=>first.evaluate(el=>{
      const box=el.getBoundingClientRect();
      const range=document.createRange();
      range.selectNodeContents(el.querySelector('strong'));
      const lines=[...range.getClientRects()];
      return {start:Math.round(box.top+scrollY),overflow:document.documentElement.scrollWidth>innerWidth||
        el.scrollWidth>el.clientWidth+1||lines.some(r=>r.left<box.left-1||r.right>box.right+1||r.bottom>box.bottom+1)};
    });
    const open=async()=>{
      const start=Date.now();
      await click(button('空间管理'));
      try{await first.waitFor({timeout:1500});}
      catch(err){
        console.error('进入超时',width,'ms',Date.now()-start,'请求',requests,'页面异常',errors);
        throw err;
      }
      await flush();
      const delay=await page.evaluate(()=>window.storageDelay);
      assert(Number.isFinite(delay),'首个渲染帧应已创建空间列表');
      console.log('点击至首行渲染帧',engine.name(),width,'ms',delay);
      await space.getByText(/核对中/).first().waitFor();
      assert.equal(await preview.count(),0);
      assert.equal(new URL(page.url()).hash,'#offline/storage');
      assert(!requests.some(r=>r.view==='full'),'进入空间管理不应查询整库分集');
      assert.equal(await space.locator('.of-line button.of-desc').count(),99);
      assert.match(await first.innerText(),/云上来信[\s\S]*600\.00 MiB[\s\S]*600 集/);
      assert.match(await space.innerText(),/50\.75\sGiB/);
      assert.equal(await first.locator('strong').innerText(),longTitle);
      assert.equal((await position()).overflow,false,'长剧名溢出');
      return nextCheck();
    };
    const stale=await open();await shot('pending');
    await page.goBack();await list.waitFor();
    const current=await open(),initial=await position();
    await stale(checked);
    assert.equal(await preview.count(),0,'旧核对结果不可带到重新进入的空间页');
    assert(await first.isVisible());
    await current([],503);
    const retry=space.getByRole('button',{name:/重新核对/});
    await retry.waitFor();assert(await first.isVisible());await shot('retry');
    const failed=await position();
    await click(retry);
    const outdated=await nextCheck();
    await outdated([{...checked[0],updatedAt:checked[0].updatedAt-1}]);
    const refresh=space.getByRole('button',{name:/刷新片库/});
    await refresh.waitFor();
    assert.equal(await preview.count(),0,'身份已变化的季不能进入预览');
    await click(refresh);
    const resumed=await nextCheck();
    await resumed(checked);await preview.waitFor();await shot('checked');
    const ready=await position();
    console.log('首行坐标',engine.name(),width,'核对中、失败和成功',initial.start,failed.start,ready.start);
    for(const loc of [failed,ready]){
      assert(!loc.overflow);
      assert(Math.abs(initial.start-loc.start)<=1,'核对状态变化导致占用列表跳动');
    }
    await click(preview);
    const dialog=page.locator('.of-dialog[open]');
    await dialog.getByRole('button',{name:/确认删除/}).waitFor();
    assert.match(await dialog.innerText(),/第 37 集/);
    assert.equal(previews.length,1);
    assert.equal(previews[0].watchedOnly,true);
    assert.deepEqual(previews[0].groups,[{source:'hongguo',seriesId:'10000',ids:['10000-37']}]);
    await click(dialog.getByRole('button',{name:'取消'}));
    await removalChecks({space,dialog,click,shot,previews,writes});
    await click(button('返回本地观看'));await list.waitFor();
    const pending=await open();
    await click(first.locator(mobile?'.of-thumb':'strong'));
    const files=page.locator('.of-detail[data-tab=files]');
    await files.waitFor();
    await pending(checked);
    assert(await files.isVisible(),'迟到的空间核对响应不能将本季详情拉回空间管理');
    assert.deepEqual(requests.filter(r=>r.view==='season'),[{view:'season',id:'10000',adult:'0'}]);
    assert(!requests.some(r=>r.view==='full'));
    await click(button('返回本地观看'));await list.waitFor();
    const empty=await open();
    await empty([]);
    await space.getByText('0 B',{exact:true}).waitFor();
    assert.equal(await preview.count(),0);
    assert(Math.abs(initial.start-(await position()).start)<=1);
    await click(button('返回本地观看'));await list.waitFor();
    const leaving=await open();
    await click(page.locator('#btnHome'));await page.locator('#grid .card').first().waitFor();
    await leaving(checked);
    assert(await space.isHidden(),'离开后不能重开空间管理');
    items=Array.from({length:19},(_,i)=>({...shelf[0],seriesId:String(11000+i),season:i+1,
      episodes:[[String(11000+i)+'-1',1,'']]}));
    await page.emulateMedia({colorScheme:'dark'});
    await page.goto(origin+'/?scope=long#offline/storage');
    const longCheck=await nextCheck();
    await longCheck([]);
    await longSeriesChecks({space,dialog,click,shot});
    admin=false;
    items=shelf;
    await page.goto(origin+'/?scope=member#offline/storage');
    await list.waitFor();
    assert.equal(await button('空间管理').count(),0,'普通成员不能通过路由访问空间管理');
    assert.equal(await space.count(),0);
    assert.equal(requests.filter(r=>r.view==='storage').length,8);
    assert(requests.every(r=>r.view!=='full'&&r.adult==='0'));
    assert.equal(previews.length,4);assert.deepEqual(writes,[]);assert.deepEqual(errors,[]);
    console.log('PASS',engine.name(),width,'空间管理即开、统计、失败重试、已看、单季、多季和全系列预览取消、受保护拦截、进入单季及离开后的迟到响应');
  }finally{hold.resolve();await page.close();}
}

const browser=await engine.launch(engine===webkit?{}:{channel:'chrome'});
try{
  for(const width of [390,768,1440,320]){
    try{await exercise(browser,width);}
    catch(e){console.error('FAIL',engine.name(),width,e.stack);process.exitCode=1;}
  }
}finally{await browser.close();}
