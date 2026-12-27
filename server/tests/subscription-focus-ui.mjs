// Actual browser keyboard focus across the automatic 8-second subscription poll and group reordering.
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {chromium,webkit} from 'playwright-core';
const base='http://localhost:18955',web=fileURLToPath(new URL('../../web/',import.meta.url));
const engine=process.argv.includes('--webkit')?webkit:chromium;
const browser=await engine.launch(engine===webkit?{}:{channel:'chrome'});
async function run(width){
 const p=await browser.newPage({viewport:{width,height:840},isMobile:width<700,hasTouch:width<700,serviceWorkers:'block'});
 p.setDefaultTimeout(5000);
 const errors=[],writes=[];
 p.on('pageerror',e=>errors.push(e.message));
 await p.clock.install();
 const items=['A1','A2','B1','B2'].map(id=>({id,title:'系列'+id,source:'hongguo',enabled:true,seasonSupported:true,quality:'best',intervalHours:6,
   total:50,done:20,status:id==='A1'?'downloading':'waiting',availability:'available'}));
 const tasks=items.map(x=>({id:'task-'+x.id,seriesId:x.id,title:x.title,source:x.source,status:'done',progress:{done:20,total:50},
   library:{seriesName:'系列'+x.id[0],groupId:x.id[0],season:Number(x.id[1])}}));
 let reads=0;
 await p.route('**/*',route=>{
   const r=route.request(),{origin,pathname}=new URL(r.url());if(origin!==base)return route.abort();
   if(pathname==='/api/subscriptions'){
     if(r.method()!=='GET'){
       const body=r.postDataJSON();writes.push({path:pathname,body});const item=items.find(x=>x.id===body.id);
       if(item)Object.assign(item,body);
       return route.fulfill({json:{item}});
     }
     reads++;
     return route.fulfill({json:{scope:'site',writable:true,items}});
   }
   if(pathname.startsWith('/api/')||pathname==='/health')return route.fulfill({json:{
     '/health':{ok:true,managementEnabled:true,tokenRequired:false},'/api/home':{items:[],classes:[]},
     '/api/sources':{active:'hongguo',sources:[{id:'hongguo',name:'红果短剧'}]},'/api/downloads':{tasks}
   }[pathname]||{}});
   const f=web+(pathname==='/'?'index.html':pathname.slice(1));return existsSync(f)?route.fulfill({path:f}):route.abort();
 });
 const list=p.locator('#subsList');
 const head=id=>list.locator('.am-series-summary').filter({has:p.getByRole('button',{name:'系列'+id,exact:true})});
 const toggle=id=>head(id).locator('.am-toggle');
 const row=id=>list.locator('.sub-row[data-row-key]').filter({has:p.getByRole('button',{name:'系列'+id,exact:true})});
 const edit=id=>row(id).getByRole('button',{name:'编辑',exact:true});
 const pause=id=>row(id).getByRole('button',{name:/^(暂停|恢复)$/});
 // 网络异常等待系统复查，改用确实需要人工核对的顺序问题触发重排。
 const setProblem=id=>{for(const item of items)item.orderPending=item.id===id;};
 const order=async ids=>await p.waitForFunction(ids=>JSON.stringify([...document.querySelectorAll('#subsList .am-series-summary .sub-name')].map(x=>x.textContent))===JSON.stringify(ids.map(x=>'系列'+x)),ids);
 const focused=async control=>await control.evaluate(e=>e===document.activeElement);
 const active=()=>p.evaluate(()=>({text:document.activeElement?.textContent,group:document.activeElement?.dataset.group,row:document.activeElement?.closest('.sub-row')?.dataset.rowKey}));
 async function poll(ids){
   const before=reads,resp=p.waitForResponse(r=>new URL(r.url()).pathname==='/api/subscriptions'&&r.request().method()==='GET');
   await p.clock.fastForward(8200);await resp;assert(reads>before);await order(ids);
 }
 async function refresh(){
   const resp=p.waitForResponse(r=>new URL(r.url()).pathname==='/api/subscriptions'&&r.request().method()==='GET');
   await p.locator('#subsRefresh').evaluate(e=>e.click());await resp;
   await p.waitForFunction(()=>!document.querySelector('#subsRefresh').disabled);
 }
 try{
   await p.goto(base);await p.locator('#navSubs').click();await toggle('A').waitFor();await order(['A','B']);
   await toggle('A').click();await toggle('B').click();await toggle('A').focus();
   setProblem('B1');await poll(['B','A']);
   assert(await focused(toggle('A')),'focused expanded series must remain A after automatic reordering; actual '+JSON.stringify(await active()));
   await p.keyboard.press('Enter');
   assert.equal(await toggle('A').getAttribute('aria-expanded'),'false');assert.equal(await toggle('B').getAttribute('aria-expanded'),'true');
   await toggle('A').click();
   await edit('A1').focus();setProblem('A1');await poll(['A','B']);
   assert(await focused(edit('A1')),'same season edit must retain focus after second reorder; actual '+JSON.stringify(await active()));
   await p.keyboard.press('Enter');await p.locator('#subSave').waitFor();assert.equal(await p.locator('#subTitle').innerText(),'系列A1');
   await p.locator('#subCancel').click();
   const details=row('B1').locator('.am-season-detail');
   if(await details.isVisible())await details.click();
   await pause('B1').focus();
   items.find(i=>i.id==='B1').enabled=false;setProblem('B1');await poll(['B','A']);
   assert(await focused(pause('B1')),'pause/resume control must retain focus by action and ID, not text; actual '+JSON.stringify(await active()));
   assert.equal(await pause('B1').innerText(),'恢复');
   const post=p.waitForResponse(r=>new URL(r.url()).pathname==='/api/subscriptions'&&r.request().method()==='POST');
   await p.keyboard.press('Space');await post;await p.waitForFunction(()=>!document.querySelector('#subsRefresh').disabled);
   assert.deepEqual(writes,[{path:'/api/subscriptions',body:{enabled:true,source:'hongguo',id:'B1'}}]);
   // If a formerly focused group action is now disabled, no other button inherits its focus.
   const scanB=head('B').getByRole('button',{name:'检查全系列',exact:true});await scanB.focus();
   for(const item of items.filter(x=>x.id.startsWith('B')))item.enabled=false;
   setProblem('A1');await refresh();assert(await scanB.isDisabled());
   assert(await list.evaluate(e=>e===document.activeElement),'disabled action must fall back to non-action list');
   // A filter can discard the row while the UI retains keyboard focus. The safe fallback is the list.
   await edit('B1').focus();
   await p.locator('#subscriptionsModal [data-filter=需处理]').evaluate(e=>e.click());
   assert.equal(await head('B').count(),0);
   assert(await list.evaluate(e=>e===document.activeElement),'filtered out row must fall back to non-action list');
   await p.keyboard.press('Enter');await p.keyboard.press('Space');assert.equal(writes.length,1);
   await p.locator('#subscriptionsModal [data-filter=全部]').click();await toggle('A').waitFor();
   await edit('A1').focus();items.splice(items.findIndex(x=>x.id==='A1'),1);
   await refresh();await p.waitForFunction(()=>![...document.querySelectorAll('#subsList .sub-row[data-row-key]')].some(r=>r.dataset.rowKey===JSON.stringify(['hongguo','A1'])));
   assert(await list.evaluate(e=>e===document.activeElement),'deleted row focus must fall back to non-action list');
   const n=writes.length;await p.keyboard.press('Enter');await p.keyboard.press('Space');assert.equal(writes.length,n);
   assert(!await p.locator('#subSave').isVisible());assert.deepEqual(errors,[]);
   console.log('PASS',engine.name(),width,'automatic poll order swaps, correct Enter/Space targets, changing pause label, disabled/filtered/removed control safe fallback');
 }finally{await p.close();}
}
try{for(const width of [390,1120])await run(width);}finally{await browser.close();}
