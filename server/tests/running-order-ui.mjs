// Only synthetic metadata and local assets; no downloads or live queue operations.
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {chromium} from 'playwright-core';
const site='http://localhost:18897', files=fileURLToPath(new URL('../../web/',import.meta.url));
const browser=await chromium.launch({channel:'chrome',headless:true});
try { for(const width of [390,1080]){
 const page=await browser.newPage({viewport:{width,height:820},serviceWorkers:'block'});
 await page.clock.install();
 const now=Date.now(), make=(id,createdAt)=>({id,seriesId:id,title:id,source:'hongguo',createdAt,processedAt:now,status:'running',summary:true,episodes:[],progress:{done:0,total:10}});
 const a=make('alpha',now-2000),b=make('beta',now-1000);
 let tasks=[b,a];
 await page.route('**/*',r=>{
   const u=new URL(r.request().url());
   if(u.origin!==site) return r.abort();
   if(u.pathname.startsWith('/api/')||u.pathname==='/health')return r.fulfill({json:u.pathname==='/api/downloads'?{tasks}:u.pathname==='/health'?{ok:true}:u.pathname==='/api/sources'?{active:'hongguo',sources:[{id:'hongguo',name:'测试'}]}:{items:[],classes:[]}});
   const f=files+(u.pathname==='/'?'index.html':u.pathname.slice(1));
   return existsSync(f)?r.fulfill({path:f}):r.abort();
 });
 const open=async()=>{if(width<680)return page.click('#navTasks');await page.click('#btnMenuHistory');await page.click('#btnDownloads')};
 const rows=page.locator('#dlList .dlrow');
 const order=()=>rows.evaluateAll(nodes=>nodes.map(n=>n.dataset.rowKey));
 await page.goto(site);await open();await rows.nth(1).waitFor();
 const first=await order(); const refs=await rows.elementHandles();
 for(let i=1;i<=4;i++){
   const changed=i%2?a:b;
   changed.progress.done=Math.ceil(i/2);changed.processedAt=now+i*1000;
   tasks.reverse();await page.clock.fastForward(3000);
   await page.locator('#dlList [data-row-key="'+changed.id+'"] .dlmeta').filter({hasText:changed.progress.done+'/10 集'}).waitFor();
   assert.deepEqual(await order(),first,'progress poll moved a running task');
   for(let k=0;k<refs.length;k++)assert.ok(await rows.nth(k).evaluate((n,ref)=>n===ref,refs[k]));
 }
 await page.click('#btnDlClose');await page.reload();await open();await rows.nth(1).waitFor();assert.deepEqual(await order(),first);
 a.status='done';a.progress.done=10;await page.click('#btnDlRefresh');
 await page.locator('#dlList [data-row-key="alpha"] .dlbadge.done').waitFor();assert.deepEqual(await order(),['beta','alpha']);
 console.log(width,'stable concurrent downloads, progress, identity, reload, completion OK');await page.close();
}}finally{await browser.close()}
