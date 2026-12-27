// node server/tests/v2-manage-ui.mjs，仅加载本地静态页面和受控接口响应；--webkit 可复核 WebKit。
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { chromium,webkit } from 'playwright-core';
import { seasonStatus } from '../season-status.mjs';

const root='http://127.0.0.1:18377';
const web=fileURLToPath(new URL('../../web/',import.meta.url));
const engine=process.argv.includes('--webkit')?webkit:chromium;
const browser=await engine.launch(engine===webkit?{}:process.env.CHROME_PATH?{executablePath:process.env.CHROME_PATH}:{channel:'chrome'});
async function check(width,height){
  const p=await browser.newPage({viewport:{width,height},serviceWorkers:'block',isMobile:width<1100,hasTouch:width<1100});
  const errors=[],writes=[],seriesBodies=[];let seriesCheck=null;
  p.on('pageerror',e=>errors.push(e.message));
  const tasks=['凤归长安','凤归长安 第二季','后妈养出来的省状元','翻身账户','眼看就无敌，师尊突然答应嫁给我第三季','不过尔尔','与君尽朝暮','凤归长安'].map((title,i)=>({
    title,seriesId:'id'+i,source:'hongguo',createdAt:Date.now(),id:'t-'+i,summary:true,
    status:['done','queued','running','failed'][i]||'done',progress:{done:9,total:60,percent:15},
    episodes:i===3?[{index:9,name:'第10集',error:'取流超时'}]:[],
    library:{seriesName:i<2?'凤归长安':title,season:i===1?2:1,groupId:i<2?'a':'group'+i},hidden:i===6
  }));
  const items=tasks.map((t,i)=>({
    title:t.title,source:t.source,id:t.seriesId,seasonSupported:true,enabled:i!==5,orderPending:i===0,done:9,total:60,
    intervalHours:6,failed:i===3?3:0,status:['waiting','complete','waiting','failed'][i]||'complete',
    availability:['available','partial','delisted','available'][i]||'unknown',nextCheckAt:Date.now()+500000
  }));
  // 一季需核对、一季已重新排队，同组的真实待处理数应为 1。
  items[0].facts={displayTotal:11,playable:9};items[1].facts={displayTotal:13,playable:9};
  Object.assign(items[1],{failed:9,status:'downloading',availability:'available'});
  items[4].autoSeasons=true; // 单季折叠时也显示已有自动续季入口
  Object.assign(tasks[1],{subscription:true,progress:{failed:0,total:9}});
  tasks[2].subscription=true;
  for(let i=1;i<=8;i++){
    const title='长剧分季 '+i,id='queue'+i;
    items.push({title,id,source:'hongguo',enabled:true,status:i===1?'downloading':'waiting',intervalHours:6,
      availability:i===2?'network':i===3?'conflict':'available',failed:i===1?2:0,total:30,done:28});
    tasks.push({title,seriesId:id,source:'hongguo',createdAt:Date.now(),id:'task'+i,hidden:false,summary:true,
      subscription:true,status:'queued',progress:{failed:0,total:2},library:{seriesName:'长剧分季',season:i,groupId:'queue'}});
  }
  await p.route('**/*',route=>{
    const url=new URL(route.request().url()),path=url.pathname;
    if(url.origin!==root)return route.abort();
    if(route.request().method()!=='GET')writes.push(path);
    if(path==='/api/subscriptions/check-series'){
      seriesBodies.push(route.request().postDataJSON());
      seriesCheck={running:false,total:2,added:1,queued:1,checked:2,attention:0,paused:0,discovery:'verified'};
      return route.fulfill({status:202,json:{seriesCheck}});
    }
    if(path==='/api/downloads'){
      const view=url.searchParams.get('view'),rows=view==='groups'?tasks:tasks.slice(0,8);
      return route.fulfill({json:{tasks:rows.filter(t=>t.hidden===(view==='hidden'))}});
    }
    if(path==='/api/downloads/t-6/unhide'){tasks[6].hidden=false;return route.fulfill({json:{ok:true}});}
    if(path.startsWith('/api/')||path==='/health')return route.fulfill({json:{
      '/health':{ok:true,managementEnabled:true},'/api/sources':{active:'hongguo',sources:[{id:'hongguo',name:'红果短剧'}]},
      '/api/home':{items:[],classes:[]},'/api/subscriptions':{items,seriesCheck,scope:'site',writable:true}
    }[path]||{}});
    const file=web+(path==='/'?'index.html':path);
    return existsSync(file)?route.fulfill({path:file}):route.abort();
  });
  p.setDefaultTimeout(6000);
  await p.goto(root);
  const tap=sel=>p.locator(sel).first().click();
  const openSeason=async row=>{
    const toggle=row.locator('.am-season-detail[aria-expanded=false]');
    if(await toggle.isVisible())await toggle.click();
  };
  const fits=async()=>assert.deepEqual(await p.evaluate(()=>Array.from(document.querySelectorAll('.am-page:not(.hidden) :is(.am-head,.am-tabs,.sub-row,.dlrow,#subsList,#dlList)'))
    .filter(n=>n.scrollWidth>n.clientWidth+1).map(n=>n.className)),[]);
  // 矩形几何：只测无溢出会漏掉 inline-flex 匿名文本贴左上角的问题。
  const centered=async(host,stage,{sideBySide=false,equalWidth=false}={})=>{
    const pairs=[];
    for(const sel of ['.am-toggle','.am-series-check']){
      const loc=host.locator(sel);
      await loc.waitFor();
      const box=await loc.evaluate(btn=>{
        const rect=btn.getBoundingClientRect(),css=getComputedStyle(btn);
        const text=btn.querySelector('span')||Array.from(btn.childNodes).find(n=>n.nodeType===Node.TEXT_NODE && n.textContent.trim());
        const range=document.createRange();range.selectNodeContents(text);
        const glyph=range.getBoundingClientRect(),icon=btn.querySelector('.icon')?.getBoundingClientRect();
        const label=glyph.width?glyph:icon;
        const left=icon?.width?Math.min(label.left,icon.left):label.left,right=icon?.width?Math.max(label.right,icon.right):label.right;
        return {x:rect.x,y:rect.y,w:rect.width,h:rect.height,font:css.fontSize,padding:css.padding,
          dx:(left+right)/2-rect.x-rect.width/2,dy:(label.top+label.bottom)/2-rect.y-rect.height/2};
      });
      assert(Math.abs(box.dx)<=1.5&&Math.abs(box.dy)<=1.5,JSON.stringify({width,height,stage,sel,...box}));
      pairs.push(box);
    }
    const [a,b]=pairs;
    assert.equal(a.font,b.font,stage+' 字号一致');assert(Math.abs(a.h-b.h)<=1,stage+' 高度一致');
    assert.equal(a.padding,b.padding,stage+' 内边距一致');
    if(sideBySide)assert(Math.abs(a.y-b.y)<=1&&b.x+b.w<=a.x+1,stage+' 两按钮同一行且检查在左、展开控制在右');
    if(equalWidth)assert(Math.abs(a.w-b.w)<=1,stage+' 两按钮等宽');
  };
  await p.waitForSelector('#btnHome[aria-current=page]',{state:'attached'});
  await tap('#navTasks');await p.waitForSelector('.dlrow');
  await p.waitForSelector('#navTasks[aria-current=page]');await fits();
  await tap('#downloadsModal [data-filter=待处理]');
  assert.equal(await p.locator('.dlrow').count(),1);
  await tap('#downloadsModal [data-filter=已隐藏]');
  await p.getByText('恢复显示',{exact:true}).click();
  await p.waitForSelector('#dlList .srcloading');
  await tap('#downloadsModal [data-filter=全部]');await p.waitForSelector('#dlList [data-row-key=t-6]');
  await tap('#navSubs');await p.waitForSelector('#navSubs[aria-current=page]');
  const group=p.getByText('分季管理',{exact:true});await group.first().waitFor();
  assert.equal(await group.count(),2);
  assert.equal(await p.locator('#subsList .sub-row:visible').count(),8);
  const rows=p.locator('#subsList .sub-row:visible'),summary=p.locator('#subscriptionsModal .am-summary');
  assert.equal(await rows.first().locator('.sub-status').innerText(),'第 1 季 · 顺序待核对');
  assert.match(await rows.first().locator('.sub-info').innerText(),/2 季 · 24 集/);
  await centered(rows.first(),'多季折叠',{sideBySide:true});
  const singleAuto=rows.filter({hasText:'眼看就无敌'});
  await centered(singleAuto,'自动续季的单季折叠');
  if(width===390&&process.env.BUTTON_QA_DIR){
    await rows.first().screenshot({path:process.env.BUTTON_QA_DIR+'/collapsed-390.png'});
  }

  assert.equal(await rows.filter({hasText:'长剧分季'}).locator('.sub-status').innerText(),'重试排队中');
  const single=rows.filter({hasText:'翻身账户'});
  assert.equal(await single.locator('.am-series-check').count(),0);
  await single.locator('.am-toggle').click();await single.locator('.am-series-check').waitFor();
  await single.getByRole('button',{name:'立即检查',exact:true}).waitFor();
  await centered(single,'普通单季详情');
  await single.locator('.am-toggle').click();
  const scan=rows.first().getByRole('button',{name:'检查全系列',exact:true});
  p.once('dialog',dialog=>dialog.dismiss());await scan.click();assert.equal(seriesBodies.length,0);
  p.once('dialog',dialog=>dialog.accept());await scan.click();
  await p.getByText(/上次全系列检查：已查 2\/2 季，新增订阅 1 季，本次入队 1 季/).waitFor();
  assert.deepEqual(seriesBodies,[{source:'hongguo',id:'id0'}]);
  await fits();await group.first().click();await fits();
  const heading=p.locator('#subsList .am-season-heading');
  await centered(heading,'多季展开',{sideBySide:true});
  if(width===390&&process.env.BUTTON_QA_DIR)await heading.screenshot({path:process.env.BUTTON_QA_DIR+'/expanded-390.png'});
  await openSeason(p.locator('#subsList .am-season-block .am-subchild').first());
  await p.locator('#subsList .am-season-block').getByRole('button',{name:'立即检查',exact:true}).first().waitFor();
  await p.getByText('去文件管理核对',{exact:true}).waitFor();
  await tap('#subscriptionsModal [data-filter=需处理]');await fits();
  // 来源已下架且正在下载的季保留说明，不能充当人工任务。
  assert.equal(await summary.innerText(),'2 部短剧　2 季');
  assert.equal(await rows.filter({hasText:'长剧分季'}).count(),0);
  assert.equal(await rows.filter({hasText:'凤归长安 第二季'}).count(),0);
  const more=p.locator('.am-others');
  assert.equal(await more.innerText(),'另有 1 季');
  assert.equal(await more.getAttribute('aria-expanded'),'false');
  await more.click();
  assert.equal(await more.getAttribute('aria-expanded'),'true');
  assert.equal(await rows.filter({hasText:'凤归长安 第二季'}).locator('.sub-status').innerText(),'重试排队中');
  assert.equal(await rows.filter({hasText:'凤归长安 第二季'}).getByText(/失败/).count(),0);
  await tap('#subsList .am-season-heading .am-toggle');
  assert.equal(await rows.count(),2);
  await tap('#subscriptionsModal [data-filter=全部]');
  if(await heading.count())await heading.locator('.am-toggle').click();
  const long=rows.filter({hasText:'长剧分季'});
  await long.locator('.am-toggle').click();await fits();
  const collapse=p.locator('#subsList .am-season-heading .am-toggle');
  assert.equal(await collapse.innerText(),'收起');
  assert.equal(await long.count(),9); // 固定系列摘要头 + 8 条真实季记录
  assert.equal(await long.locator('xpath=self::*[@data-row-key]').count(),8);
  assert.equal(await long.locator('.sub-status.caution,.sub-status.error').count(),0);
  await p.evaluate(()=>{
    const list=document.querySelector('#subsList');
    list.scrollTop=list.querySelector('.am-season-block').offsetTop+300;
  });
  const clickable=()=>collapse.evaluate(b=>{
    const box=b.getBoundingClientRect();
    return b.contains(document.elementFromPoint(box.x+box.width/2,box.y+box.height/2));
  });
  const reachable=async()=>{
    const g=await collapse.evaluate(btn=>{
      const h=btn.closest('.am-season-heading'),l=document.getElementById('subsList');
      const row=Math.max(...Array.from(h.nextElementSibling.querySelectorAll('.am-subchild'),x=>x.getBoundingClientRect().height));
      return {unpinned:h.classList.contains('am-sticky-unpinned'),height:h.getBoundingClientRect().height,viewport:l.clientHeight,row};
    });
    if(g.unpinned){
      assert(g.height+g.row+8>g.viewport,'only an insufficient scrollport may disable pinning');
      const edit=long.locator('xpath=self::*[@data-row-key]').nth(4).getByRole('button',{name:'编辑',exact:true});
      await edit.evaluate(e=>e.scrollIntoView({block:'start'}));
      assert(await edit.evaluate(e=>{const r=e.getBoundingClientRect();return e.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));}));
      await collapse.evaluate(e=>e.scrollIntoView({block:'start'}));
    }else assert(g.height+g.row+8<=g.viewport,'sticky header leaves room for a complete season');
    assert.ok(await clickable(),'summary toggle remains reachable, pinned whenever space permits');
  };
  await reachable();
  tasks[8].status='running';
  await tap('#subsRefresh');
  await p.locator('#subsList .sub-row[data-row-key] .sub-status',{hasText:'重试中'}).waitFor();
  assert.equal(await p.locator('#subsList .am-season-heading .sub-status').innerText(),'重试中');
  await reachable();
  await collapse.click();
  assert.equal(await long.count(),1);
  assert.equal(await long.locator('.am-toggle').innerText(),'分季管理');
  assert.ok(await long.evaluate(row=>row.getBoundingClientRect().top>=document.querySelector('#subsList').getBoundingClientRect().top-1));
  tasks[8].progress.failed=1;
  await tap('#subsRefresh');
  await p.waitForFunction(()=>!document.querySelector('#subsRefresh').disabled);
  assert.equal(await long.locator('.sub-status').innerText(),'重试中','任务进行中的分集失败还会重试');
  tasks[8].status='failed';
  Object.assign(items[8],{status:'failed',retryMode:'periodic'});
  await tap('#subsRefresh');
  await long.getByText('第 1 季 · 重试未成功',{exact:true}).waitFor();
  await tap('#subscriptionsModal [data-filter=需处理]');
  assert.equal(await summary.innerText(),'3 部短剧　3 季');
  await p.fill('#subscriptionsModal input[type=search]','翻身');
  assert.equal(await p.locator('#subsList .sub-row:visible').count(),1);
  await tap('#subsClose');await p.waitForSelector('#btnHome[aria-current=page]',{state:'attached'});
  // A04.1 原先统一显示为 partial 的 8 部 15 季。覆盖明确缺口、目录差和已保留的本地文件。
  const examples=[
    ['万妖',4],['万妖',5],['万妖',9],['九恶妃',4],['九恶妃',5,'retained'],
    ['典狱长',1,'disputed'],['大乾',8],['大乾',12],['心动',4,'disputed'],
    ['聚宝仙盆',9],['聚宝仙盆',10],['聚宝仙盆',11],['逆江湖',13],['仙帝',1],['仙帝',3,'disputed']
  ];
  items.length=tasks.length=0;
  for(const [name,season,reason='gap'] of examples){
    const id=name+'-'+season,source='hongguo',title=name+' 第 '+season+' 季';
    const item={id,source,title,enabled:true,status:'waiting',availability:'partial',intervalHours:6,
      lastSuccessAt:1700000000000,nextCheckAt:1700021600000,message:'保留上次目录说明',
      facts:{reason,displayTotal:129,onDisk:129,playable:129,missing:0,damaged:0,excluded:0,waiting:0,retained:0,
        ...reason==='gap'?{waiting:1,waitingNumbers:[106],onDisk:128,playable:128}:
           reason==='disputed'?{verified:129,listed:130,...name==='心动'&&{playable:128,onDisk:128,missing:1}}:
           {retained:1,retainedNumbers:[93],protectedTotal:403,displayTotal:403,onDisk:403,playable:403}}};
    items.push({...item,triage:seasonStatus(item)});
    tasks.push({id:'task-'+id,source,seriesId:id,title,hidden:false,status:'done',
      library:{seriesName:name,groupId:name,season}});
  }
  seriesCheck={running:false,total:15,checked:15,queued:0,added:0,attention:0,waiting:14,
    issues:[{season:9,reason:'第 106 集暂未提供',waiting:true}]};
  const readsOnly=writes.length;
  await tap('#navSubs');await rows.first().waitFor();
  const sub=p.locator('#subscriptionsModal'),seasonRows=p.locator('#subsList .sub-row[data-row-key]:visible');
  const filter=label=>sub.locator('[data-filter="'+label+'"]').click();
  const refresh=async()=>{
    await tap('#subsRefresh');
    await p.waitForFunction(()=>!document.querySelector('#subsRefresh').disabled);
  };
  assert.match(await p.locator('#subsMsg').innerText(),/等待更新 14 季/);
  assert.doesNotMatch(await p.locator('#subsMsg').textContent(),/需处理/);
  const nine=rows.filter({hasText:'九恶妃'}).first();
  assert.equal(await nine.locator('.sub-status').innerText(),'第 4 季 · 第 106 集等待片源');
  assert.equal(await rows.filter({hasText:'万妖'}).first().locator('.sub-status').innerText(),'3 季等待片源');
  assert.equal(await rows.filter({hasText:'仙帝'}).first().locator('.sub-status').innerText(),'1 季等待片源、1 季平台集数标注不一');
  await nine.locator('.am-toggle').click();
  const kept=seasonRows.filter({hasText:'九恶妃 第 5 季'});
  await openSeason(kept);
  assert.equal(await kept.locator('.sub-status').innerText(),'本地已齐');
  assert.match(await kept.locator('.am-season-note').innerText(),/第 93 集.*本地.*本季已齐/);
  assert.match(await kept.locator('.sub-progress').innerText(),/403 \/ 403/);
  await nine.locator('.am-toggle').click();
  await filter('需处理');assert.equal(await summary.innerText(),'0 部短剧　0 季');
  await filter('等待更新');await fits();
  assert.equal(await summary.innerText(),'8 部短剧　14 季');
  assert.equal(await seasonRows.count(),14);
  assert.equal(await kept.count(),0);
  const disputed=seasonRows.filter({hasText:'典狱长'});
  await openSeason(disputed);
  assert.match(await disputed.locator('.am-season-note').innerText(),/已核实 129 集.*标为 130 集.*本地可看 129 集.*未发现明确缺集.*暂不自动合并.*重新核对/);
  assert.doesNotMatch(await disputed.innerText(),/第 130 集|缺 1 集/);
  assert.doesNotMatch(await seasonRows.filter({hasText:'心动'}).locator('.am-season-note').textContent(),/未发现明确缺集/);
  for(const [label,n] of [['等待片源',11],['平台集数标注不一',3],['本地已保留',0]])
    assert.equal(await seasonRows.locator('.sub-status').filter({hasText:label}).count(),n);
  assert.equal(await sub.locator('.sub-status.error,.sub-status.caution,.sub-error').count(),0);
  assert.equal(await seasonRows.filter({hasText:'每 6 小时'}).count(),14);
  await openSeason(seasonRows.first());
  assert.match(await seasonRows.first().locator('.sub-times').innerText(),/最近成功.*下次/);
  // A04.3 同季缺片和损坏同时存在，先定位有操作的第 9 季，保留目录说明和正常季。
  const broken=items[2];broken.facts.damaged=1;broken.triage=seasonStatus(broken);
  Object.assign(tasks[2],{subscription:true,status:'running'});
  const oldCheck=seriesCheck;
  seriesCheck={...oldCheck,waiting:13,attention:1,issues:[...oldCheck.issues,{season:9,reason:'文件损坏',waiting:false}]};
  await refresh();await filter('需处理');await fits();
  assert.equal(await p.locator('#subsMsg.err').count(),0,'混合检查结果不能把等待项也标红');
  assert.equal(await p.locator('#subsMsg .sub-error').count(),1);
  assert.match(await p.locator('#subsMsg .sub-error').textContent(),/需处理.*文件损坏/);
  assert.equal(await summary.innerText(),'1 部短剧　1 季');
  assert.equal(await seasonRows.count(),1);
  await openSeason(seasonRows);
  assert.match(await seasonRows.innerText(),/万妖 第 9 季[\s\S]*文件损坏[\s\S]*保留上次目录说明/);
  assert(await seasonRows.getByRole('button',{name:'查缺补集'}).isVisible());
  const others=sub.locator('.am-others');
  assert.equal(await others.innerText(),'另有 2 季');
  await others.focus();await p.keyboard.press('Enter');
  assert.equal(await seasonRows.count(),3);
  assert.equal(await others.getAttribute('aria-expanded'),'true');
  await refresh();
  assert.equal(await seasonRows.count(),3);
  assert.equal(await summary.innerText(),'1 部短剧　1 季');
  broken.facts.damaged=0;broken.triage=seasonStatus(broken);tasks[2].status='done';seriesCheck=oldCheck;
  await refresh();assert.equal(await summary.innerText(),'0 部短剧　0 季');
  await filter('等待更新');assert.equal(await summary.innerText(),'8 部短剧　14 季');
  // A04.2 手动暂停、停订和短重试未产生待办，空间不足能直接转到对应下载。
  Object.assign(items[0],{status:'downloadPaused',pauseReason:'manual'});
  Object.assign(items[1],{status:'failed',failed:1,retryMode:'short'});
  Object.assign(items[2],{enabled:false,status:'paused',failed:1});
  for(const item of items.slice(0,3))item.triage=seasonStatus(item);
  await refresh();await filter('需处理');assert.equal(await summary.innerText(),'0 部短剧　0 季');
  await filter('等待更新');
  assert.equal(await seasonRows.locator('.sub-status').filter({hasText:'等待自动重试'}).count(),1);
  assert.equal(await sub.locator('.sub-status.error,.sub-status.caution,.sub-error').count(),0);
  Object.assign(tasks[0],{status:'paused',pauseReason:'space',progress:{done:1,total:2},episodes:[]});
  tasks[1].title=tasks[0].title;
  for(const task of tasks)Object.assign(task,{summary:true,episodes:[],createdAt:Date.now()});
  await refresh();await filter('需处理');
  assert.equal(await summary.innerText(),'1 部短剧　1 季');
  assert.equal(await seasonRows.locator('.sub-status').innerText(),'空间不足');
  await openSeason(seasonRows);
  await seasonRows.getByRole('button',{name:'查看下载任务'}).click();
  await p.locator('#dlList .dlrow').first().waitFor();
  assert.equal(await p.locator('#dlList .dlrow').count(),1,'同名任务按来源和季号隔离');
  assert.equal(await p.locator('#dlList .dlrow').getAttribute('data-row-key'),tasks[0].id);
  await p.locator('#downloadsModal input[type=search]').fill('万妖');
  assert.equal(await p.locator('#dlList .dlrow').count(),3,'手动改搜索词后不再锁定原季');
  assert.equal(writes.length,readsOnly);
  await tap('#btnDlClose');
  assert.deepEqual(errors,[]);
  assert.deepEqual(writes.filter(path=>path.startsWith('/api/downloads')),['/api/downloads/t-6/unhide']);
  console.log('PASS',engine.name(),width,height,'分季、检查、恢复隐藏、队列及同名隔离。A04.1–3 8 部 15 季，11 季等片、3 季待核、1 季本地已齐，人工 0 → 损坏 1 → 0，短重试、暂停和低空间去向正确');
  await p.close();
}
try{await Promise.all([[320,568],[390,844],[768,1024],[1024,768],[1440,900],[844,390]].map(([w,h])=>check(w,h)));}
finally{await browser.close();}
