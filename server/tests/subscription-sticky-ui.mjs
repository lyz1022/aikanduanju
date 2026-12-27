// Exercise real long-group sticky headers and browser scroll/focus behavior; no live network.
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {chromium,webkit} from 'playwright-core';
const base='http://localhost:18954',web=fileURLToPath(new URL('../../web/',import.meta.url));
const engine=process.argv.includes('--webkit')?webkit:chromium;
const browser=await engine.launch(engine===webkit?{}:{channel:'chrome'});
const groupTitle='合成超长系列标题'.repeat(18);
const items=Array.from({length:15},(_,i)=>({id:String(i+1),title:'第 '+(i+1)+' 季 '+(i===6?'长标题合成剧'.repeat(8):'合成剧'),
 source:'hongguo',enabled:true,seasonSupported:true,status:'waiting',quality:'best',intervalHours:6,done:18,total:30,
 policy:{reason:'按订阅设置下载',effective:{autoUpdate:true}},availability:i===0?'network':'available',lastCheckAt:1700000000000}));
const tasks=items.map((x,i)=>({id:'task'+i,seriesId:x.id,title:x.title,source:x.source,status:'done',progress:{done:18,total:30},library:{seriesName:groupTitle,season:i+1,groupId:'long'}}));
async function run(width,height){
 const mobile=width<=700,p=await browser.newPage({viewport:{width,height},isMobile:mobile,hasTouch:mobile,serviceWorkers:'block'});
 p.setDefaultTimeout(5500);
 const errors=[],writes=[];p.on('pageerror',e=>errors.push(e.message));
 await p.route('**/*',route=>{
   const r=route.request(),{origin,pathname}=new URL(r.url());
   if(origin!==base)return route.abort();
   if(pathname.startsWith('/api/')||pathname==='/health'){
     // 偏好查询和空间预估都使用 POST。继续禁止偏好变更和一切订阅写入。
     const query=r.method()==='POST'&&(pathname==='/api/downloads/storage-budget'||
       pathname==='/api/taste'&&!r.postDataJSON().change);
     if(r.method()!=='GET'&&!query)writes.push(pathname);
     return route.fulfill({json:{'/health':{ok:true,managementEnabled:true,tokenRequired:false},'/api/home':{items:[],classes:[]},
       '/api/sources':{active:'hongguo',sources:[{id:'hongguo',name:'红果短剧'}]},'/api/subscriptions':{scope:'site',writable:true,items},
       '/api/downloads':{tasks}}[pathname]||{}});
   }
   const f=web+(pathname==='/'?'index.html':pathname.slice(1));return existsSync(f)?route.fulfill({path:f}):route.abort();
 });
 const list=p.locator('#subsList'),toggle=list.locator('.am-toggle'),summary=list.locator('.am-season-heading');
 const season=n=>list.locator('.am-season-content .sub-row[data-row-key]').nth(n-1);
 const show=async control=>{
   await control.evaluate(e=>e.scrollIntoView({block:'start',inline:'nearest'}));
   const geometry=await control.evaluate(e=>{
     const r=e.getBoundingClientRect(),l=document.getElementById('subsList'),h=l.querySelector('.am-season-heading'),hr=h.getBoundingClientRect(),hit=document.elementFromPoint(r.x+r.width/2,r.y+r.height/2);
     return {position:getComputedStyle(h).position,pad:parseFloat(getComputedStyle(l).scrollPaddingTop),height:hr.height,
       stickyBottom:hr.bottom,targetTop:r.top,targetBottom:r.bottom,viewport:l.clientHeight,hit:e.contains(hit)};
   });
   console.log(engine.name(),width,height,'scrollIntoView',JSON.stringify(geometry));
   assert(geometry.hit,'scrollIntoView target must be clickable and not hidden by sticky summary');
   if(geometry.position==='sticky')assert(geometry.pad>=geometry.height,'scroll padding must cover measured sticky height');
   return geometry;
 };
 try{
   await p.goto(base);await p.locator('#navSubs').click();await toggle.waitFor();await toggle.click();
   await summary.waitFor();assert.equal(await season(15).count(),1);
   assert.equal(await list.locator('.sub-policy').count(),0);
   assert.doesNotMatch(await list.textContent(),/生效规则/);
   const title=summary.getByRole('button',{name:groupTitle,exact:true});
   assert.equal(await title.getAttribute('title'),groupTitle);
   // 限行在内部文字，按钮有独立的最小触控高度。
   const titleBox=await title.locator('.am-summary-title').evaluate(e=>({height:e.getBoundingClientRect().height,lineHeight:parseFloat(getComputedStyle(e).lineHeight)}));
   assert(titleBox.height<=titleBox.lineHeight*2+1,'summary title must stay within two lines even in WebKit: '+JSON.stringify(titleBox));
   await list.evaluate(el=>{el.scrollTop=450;});
   const edit=season(7).getByRole('button',{name:'编辑',exact:true});
   await show(edit);
   // Simulate keyboard navigation from the preceding title. Native focus must not land behind the pinned summary.
   await season(7).locator('.sub-name').focus();await p.keyboard.press(engine===webkit?'Alt+Tab':'Tab');
   assert(await edit.evaluate(e=>document.activeElement===e),JSON.stringify(await p.evaluate(()=>({active:document.activeElement?.outerHTML.slice(0,200)}))));
   await p.waitForFunction(()=>{const e=document.activeElement,r=e.getBoundingClientRect();return e.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));});
   await edit.press('Enter');await p.locator('#subSave').waitFor();await p.locator('#subCancel').click();
   await list.evaluate(el=>{el.scrollTop=1100;});
   items[0].availability='available';
   await p.locator('#subsRefresh').click();await p.waitForFunction(()=>!document.querySelector('#subsRefresh').disabled);
   await show(season(9).getByRole('button',{name:'编辑',exact:true}));
   const before=await toggle.evaluate(e=>{const r=e.getBoundingClientRect();return [r.width,r.height];});
   await toggle.click();
   assert.equal(await toggle.innerText(),'分季管理');
   assert.deepEqual(await toggle.evaluate(e=>{const r=e.getBoundingClientRect();return [r.width,r.height];}),before);
   assert.equal(await list.locator('.sub-row:visible').count(),1);
   await p.locator('#subscriptionsModal [data-filter=已暂停]').click();assert.equal(await toggle.count(),0);
   await p.locator('#subscriptionsModal [data-filter=全部]').click();await toggle.waitFor();await toggle.click();
   await show(season(12).getByRole('button',{name:'编辑',exact:true}));
   // Same mounted list changes viewport (e.g. OS keyboard or rotation), not just freshly constructed pages.
   if(width===390&&height===844){
     await p.setViewportSize({width:390,height:360});
     await p.waitForFunction(()=>document.querySelector('.am-season-heading').classList.contains('am-sticky-unpinned')&&getComputedStyle(document.getElementById('subsList')).scrollPaddingTop==='0px');
     await show(season(7).getByRole('button',{name:'编辑',exact:true}));
     await p.setViewportSize({width:844,height:390});
     await p.waitForFunction(()=>{
       const h=document.querySelector('.am-season-heading'),l=document.getElementById('subsList');
       const size=h.getBoundingClientRect().height,pad=parseFloat(getComputedStyle(l).scrollPaddingTop);
       const row=Math.max(...Array.from(h.nextElementSibling.querySelectorAll('.am-subchild'),x=>x.getBoundingClientRect().height));
       if(Math.ceil(size+row+8)>l.clientHeight)return getComputedStyle(h).position==='relative'&&pad===0;
       return getComputedStyle(h).position==='sticky'&&pad>=size;
     });
     await show(season(7).getByRole('button',{name:'编辑',exact:true}));
     await p.setViewportSize({width:390,height:844});
     await p.waitForFunction(()=>{
       const h=document.querySelector('.am-season-heading'),l=document.getElementById('subsList');
       return getComputedStyle(h).position==='sticky'&&parseFloat(getComputedStyle(l).scrollPaddingTop)>=h.getBoundingClientRect().height;
     });
     await show(season(7).getByRole('button',{name:'编辑',exact:true}));
   }
   assert.deepEqual(errors,[]);assert.deepEqual(writes,[]);
   console.log('PASS',engine.name(),width,height,'long sticky group, native scrollIntoView, keyboard and editor, scroll/refresh/filter/close');
 }finally{await p.close();}
}
try{for(const size of [[390,844],[320,568],[390,450],[390,360],[681,740],[844,390],[1120,850]])await run(...size);}finally{await browser.close();}
