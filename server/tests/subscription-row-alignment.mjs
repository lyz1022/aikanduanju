// Real list layout and interactions, entirely synthetic subscriptions and intercepted requests.
import assert from 'node:assert/strict';
import {existsSync,mkdirSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {chromium,webkit} from 'playwright-core';
const base='http://localhost:18953',web=fileURLToPath(new URL('../../web/',import.meta.url));
const engine=process.argv.includes('--webkit')?webkit:chromium;
const browser=await engine.launch(engine===webkit?{}:{channel:'chrome'});
const shots=process.env.SUBS_QA_DIR;if(shots)mkdirSync(shots,{recursive:true});
const items=[
 {id:'series1',title:'合成系列第一季',group:'series',season:1,availability:'network',lastCheckAt:1700000000000},
 {id:'series2',title:'合成系列第二季',group:'series',season:2},
 {id:'single1',title:'独立测试单季',group:'single1',season:1,availability:'network',lastCheckAt:1700000000000},
 {id:'single2',title:'长标题合成剧目'.repeat(10),group:'single2',season:1,availability:'partial',status:'complete',autoSeasons:true,intervalHours:12,quality:'1080p'},
].map(x=>({source:'hongguo',enabled:true,seasonSupported:true,quality:'best',intervalHours:6,done:20,total:60,status:'waiting',...x}));
const tasks=items.map(x=>({id:'task-'+x.id,seriesId:x.id,title:x.title,source:x.source,status:'done',progress:{done:x.done,total:x.total},library:{seriesName:x.group==='series'?'合成系列':x.title,groupId:x.group,season:x.season}}));
const episodes=[{id:'1',name:'第1集'}];
async function run(width,height,colorScheme='light'){
 const mobile=width<=700,p=await browser.newPage({viewport:{width,height},isMobile:mobile,hasTouch:mobile,colorScheme,serviceWorkers:'block'});
 p.setDefaultTimeout(4000);
 const errors=[],writes=[];p.on('pageerror',e=>errors.push(e.message));
 const press=e=>mobile?e.tap():e.click();
 await p.route('**/*',route=>{
   const r=route.request(),{origin,pathname,searchParams}=new URL(r.url());
   if(origin!==base)return route.abort();
   if(pathname.startsWith('/api/')||pathname==='/health'){
     if(r.method()!=='GET')writes.push({path:pathname,body:r.postDataJSON()});
     const x=items.find(i=>i.id===searchParams.get('id'))||items[0];
     const json={'/health':{ok:true,managementEnabled:true,tokenRequired:false},'/api/home':{items:[],classes:[]},
       '/api/sources':{active:'hongguo',sources:[{id:'hongguo',name:'红果短剧'}]},'/api/subscriptions':{scope:'site',writable:true,items},
       '/api/downloads':{tasks},'/api/detail':{...x,episodes,lines:[{flag:'test',name:'测试线路',episodes}]}
     }[pathname]||{};
     return route.fulfill({json});
   }
   const file=web+(pathname==='/'?'index.html':pathname.slice(1));return existsSync(file)?route.fulfill({path:file}):route.abort();
 });
 const list=p.locator('#subsList'),rows=list.locator('.sub-row:visible'),series=()=>rows.filter({has:p.getByRole('button',{name:'合成系列',exact:true})}),single=()=>rows.filter({has:p.getByRole('button',{name:'独立测试单季',exact:true})});
 const rect=e=>e.evaluate(n=>{const r=n.getBoundingClientRect();return {x:r.x,y:r.y,w:r.width,h:r.height};});
 const geometry=async row=>{
   const head=await rect(row),status=await row.locator('.sub-status').evaluate(el=>{
     const r=el.getBoundingClientRect(),css=getComputedStyle(el),dot=getComputedStyle(el,'::before');
     const text=document.createRange();text.selectNodeContents(el);const first=text.getClientRects()[0];
     return {x:r.x,y:r.y,textX:first.x,textY:first.y,firstLine:first.height,lineHeight:parseFloat(css.lineHeight),dotOffset:parseFloat(dot.marginTop),dotHeight:parseFloat(dot.height)};
   }),toggle=await rect(row.locator('.am-toggle'));
   return {status:{...status,y:status.y-head.y,textY:status.textY-head.y},toggle:{x:toggle.x,y:toggle.y-head.y,w:toggle.w,h:toggle.h},head};

 };
 const near=(a,b,msg)=>assert(Math.abs(a-b)<=1,msg+': '+a+' != '+b);
 const singleActions=async row=>{
   await row.locator('.am-toggle').evaluate(b=>b.scrollIntoView({block:'center'}));
   const buttons=await row.locator('.am-sub-primary button').evaluateAll(nodes=>nodes.map(b=>{
     const {x,y,width:w,height:h}=b.getBoundingClientRect(),cy=y+h/2;
     return {action:b.dataset.subAction,x,cy,w,h,hit:!b.disabled&&b.contains(document.elementFromPoint(x+w/2,cy))};
   }).sort((a,b)=>a.x-b.x));
   const msg=engine.name()+' '+width+' '+JSON.stringify(buttons);
   assert.deepEqual(buttons.map(b=>b.action).sort(),['edit','expand','series'],msg);
   for(const [i,b] of buttons.entries()){
     near(b.cy,buttons[0].cy,'单季编辑、检查与详情应同排 '+msg);
     assert(b.w>=44&&b.h>=44&&b.hit&&(!i||buttons[i-1].x+buttons[i-1].w<=b.x+1),'单季按钮应可点且互不遮挡 '+msg);
   }
 };
 const stable=(a,b,tag)=>{for(const k of ['x','y','w','h'])near(a.toggle[k],b.toggle[k],tag+' toggle '+k);
   near(a.status.x,b.status.x,tag+' status x');near(a.status.y,b.status.y,tag+' status row-relative y');};
 const aligns=async()=>{const s=await geometry(series()),i=await geometry(single());
   near(s.status.x,i.status.x,'series and single status columns must align');
   near(s.status.textX,i.status.textX,'series and single status text share a baseline column');
   for(const x of [s.status,i.status])near(x.dotOffset+x.dotHeight/2,x.lineHeight/2,'status dot aligns to first line center');
   return {s,i};};
 const fits=async()=>assert.deepEqual(await list.evaluate(n=>[n,...n.querySelectorAll('.sub-row:where(:not([hidden])),.am-season-heading,.sub-actions,.sub-status')].filter(el=>el.getBoundingClientRect().width&&el.scrollWidth>el.clientWidth+1).map(el=>({class:el.className,scroll:el.scrollWidth,client:el.clientWidth}))),[]);
 try{
   await p.goto(base);await press(p.locator('#navSubs'));
   await series().waitFor();await single().waitFor();
   const beforeS=await geometry(series()),beforeI=await geometry(single());
   const scan=await rect(series().locator('.am-series-check'));
   await press(single().locator('.am-toggle'));await single().locator('.am-toggle[aria-expanded=true]').waitFor();
   const afterI=await geometry(single());
   console.log(engine.name(),width,'measured geometries',JSON.stringify({beforeS,beforeI,afterI,seriesCheck:scan}));
   // Assertions independently exercise both reported defects.
   near(beforeS.status.x,beforeI.status.x,'collapsed rows must have identical status column');
   stable(beforeI,afterI,'single expansion');
   if(!mobile)near(beforeI.head.y+beforeI.toggle.y,afterI.head.y+afterI.toggle.y,'desktop single stays at same absolute screen y');
   await aligns();assert(scan.x+scan.w<=beforeS.toggle.x+1,'series check must be left of rightmost toggle');
   if(shots)await p.screenshot({path:join(shots,'subscription-single-open-'+width+'.png')});
   assert.equal(await single().locator('.am-toggle').innerText(),'收起');
   if(mobile)await singleActions(single());
   assert(await single().locator('.am-toggle').evaluate(e=>e===document.activeElement));
   const singleControlled=await single().locator('.am-toggle').getAttribute('aria-controls');
   assert(singleControlled&&await p.locator('[id="'+singleControlled+'"]').isVisible());
   assert(await single().getByRole('button',{name:'立即检查',exact:true}).isVisible());
   assert(await single().getByRole('button',{name:'暂停',exact:true}).isVisible());
   await single().getByRole('button',{name:'编辑',exact:true}).click();await p.locator('#subSave').waitFor();
   await p.locator('#subCancel').click();await single().locator('.am-toggle').waitFor();
   await single().locator('.am-toggle').focus();await single().locator('.am-toggle').press('Enter');
   stable(beforeI,await geometry(single()),'single collapse');assert.equal(await single().locator('.am-toggle').innerText(),'详情');
   const groupControl=series().locator('.am-toggle');await press(groupControl);await series().locator('.am-toggle[aria-expanded=true]').waitFor();
   stable(beforeS,await geometry(series()),'series expansion');
   await aligns();await fits();
   assert.equal(await series().locator('.am-toggle').count(),1);
   const controlled=await series().locator('.am-toggle').getAttribute('aria-controls');
   assert(controlled&&await p.locator('[id="'+controlled+'"]').isVisible());
   if(shots)await p.screenshot({path:join(shots,'subscription-series-open-'+width+'.png')});
   p.once('dialog',d=>d.accept());await press(series().locator('.am-series-check'));
   await p.waitForFunction(()=>!document.querySelector('#subsRefresh').disabled);
   assert.deepEqual(writes.filter(w=>w.path==='/api/subscriptions/check-series'),[{path:'/api/subscriptions/check-series',body:{source:'hongguo',id:'series1'}}]);
   const firstSeason=rows.filter({has:p.getByRole('button',{name:'合成系列第一季',exact:true})});
   const detail=firstSeason.locator('.am-season-detail');
   if(await detail.isVisible())await press(detail);
   await firstSeason.getByRole('button',{name:'立即检查',exact:true}).click();
   await p.waitForFunction(()=>!document.querySelector('#subsRefresh').disabled);
   assert.deepEqual(writes.filter(w=>w.path==='/api/subscriptions/check'),[{path:'/api/subscriptions/check',body:{source:'hongguo',id:'series1'}}]);
   await series().locator('.am-toggle').click();stable(beforeS,await geometry(series()),'series collapse');
   assert.equal(await series().locator('.am-toggle').innerText(),'分季管理');await aligns();await fits();
   if(mobile){
     // 已开启自动追季的单季在折叠时也有检查按钮。
     const long=rows.filter({hasText:'长标题合成剧目'});
     assert.equal(await p.locator('html').getAttribute('data-theme'),colorScheme);
     await singleActions(long);
     if(shots)await p.screenshot({path:join(shots,'subscription-single-auto-'+width+'.png')});
     await press(long.locator('.am-toggle'));
     assert.match(await long.innerText(),/每 12 小时[\s\S]*1080P/);
     await singleActions(long);await fits();
     p.once('dialog',d=>d.accept());await press(long.getByRole('button',{name:'检查全系列',exact:true}));
     await p.waitForFunction(()=>!document.querySelector('#subsRefresh').disabled);
     assert.deepEqual(writes.filter(w=>w.path==='/api/subscriptions/check-series').map(w=>w.body.id),['series1','single2']);
   }
   assert.deepEqual(errors,[]);
   console.log('PASS',engine.name(),width,'status column, stable rightmost anchored controls, touch/keyboard, series/season actions, editor, overflow');
 }finally{await p.close();}
}
try{for(const size of [[1120,850],[360,640,'dark'],[390,844],[320,680]])await run(...size);}finally{await browser.close();}
