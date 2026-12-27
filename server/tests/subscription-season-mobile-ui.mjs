// 手机分季展开、实际可见空间、独立详情与刷新。全部读本机静态文件和合成响应。
import {join} from 'node:path';
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {chromium,webkit} from 'playwright-core';
const base='http://localhost:18957',web=fileURLToPath(new URL('../../web/',import.meta.url));
const engine=process.argv.includes('--webkit')?webkit:chromium;
const browser=await engine.launch(engine===webkit?{}:{channel:'chrome'});
const shots=process.env.SUBS_QA_DIR,groupTitle='父兄血染北关，我独守江山';
const items=Array.from({length:15},(_,i)=>({id:String(i+1),title:'第 '+(i+1)+' 季 '+(i===6?'归来篇 · '+groupTitle.repeat(3):groupTitle),
 source:'hongguo',enabled:true,seasonSupported:true,status:'waiting',quality:'best',intervalHours:6,done:18,total:30,
 policy:{reason:'按订阅设置下载',effective:{autoUpdate:true}},availability:i===0?'network':'available',lastCheckAt:1700000000000,lastSuccessAt:1699980000000,nextCheckAt:1700020000000}));
const tasks=items.map((x,i)=>({id:'task'+i,seriesId:x.id,title:x.title,source:x.source,status:'done',progress:{done:18,total:30},library:{seriesName:groupTitle,season:i+1,groupId:'long'}}));
items[1].title='归来篇 第二季';items[2].title='番外 第 13 季';items[3].title='独立标题 春日特别篇';
// 在目标组前后保留独立订阅，用于检查滚动位置。
for(let i=0;i<14;i++)items.splice(i<7?0:items.length,0,{...items[1],id:'other'+i,title:'独立剧集'+i,availability:'network'});
async function run(width,height){
 const mobile=width<=700||height<=510,p=await browser.newPage({viewport:{width,height},isMobile:mobile,hasTouch:mobile,serviceWorkers:'block'});
 p.setDefaultTimeout(5500);
 const errors=[],writes=[];p.on('pageerror',e=>errors.push(e.message));
 let seriesCheck=null;
 await p.route('**/*',route=>{
   const r=route.request(),{origin,pathname}=new URL(r.url());
   if(origin!==base)return route.abort();
   if(pathname.startsWith('/api/')||pathname==='/health'){
     // 偏好查询和空间预估都使用 POST。继续禁止偏好变更和一切订阅写入。
     const query=r.method()==='POST'&&(pathname==='/api/downloads/storage-budget'||
       pathname==='/api/taste'&&!r.postDataJSON().change);
     if(r.method()!=='GET'&&!query)writes.push(pathname);
     return route.fulfill({json:{'/health':{ok:true,managementEnabled:true,tokenRequired:false},'/api/home':{items:[],classes:[]},
       '/api/sources':{active:'hongguo',sources:[{id:'hongguo',name:'红果短剧'}]},'/api/subscriptions':{scope:'site',writable:true,items,seriesCheck},
       '/api/downloads':{tasks}}[pathname]||{}});
   }
   const f=web+(pathname==='/'?'index.html':pathname.slice(1));return existsSync(f)?route.fulfill({path:f}):route.abort();
 });
 const list=p.locator('#subsList'),toggle=list.locator('.am-series-summary .am-toggle'),summary=list.locator('.am-season-heading');
 const season=n=>list.locator('.am-season-content .sub-row[data-row-key]').nth(n-1);
 const ready=()=>p.evaluate(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done))));
 const centerHit=e=>e.evaluate(b=>{
   const r=b.getBoundingClientRect();
   return b.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));
 });
 const aim=async locator=>{
   await locator.evaluate(b=>b.scrollIntoView({block:'center',inline:'nearest'}));
   await ready();
   assert(await centerHit(locator),'滚动到操作后须可点击 '+await locator.innerText());
 };
 const shot=async key=>{
   if(shots)await p.screenshot({path:join(shots,'sub-mobile-'+key+'-'+engine.name()+'-'+width+'x'+height+'.png')});
 };
 const geometry=()=>list.evaluate(l=>{
   const heading=l.querySelector('.am-season-heading'),first=heading.nextElementSibling.querySelector('.am-subchild');
   const h=heading.getBoundingClientRect(),r=first.getBoundingClientRect(),top=l.getBoundingClientRect().top+l.clientTop;
   const tallest=Math.max(...Array.from(heading.nextElementSibling.querySelectorAll('.am-subchild'),n=>n.getBoundingClientRect().height));
   const pinned=getComputedStyle(heading).position==='sticky',pad=parseFloat(getComputedStyle(l).scrollPaddingTop);
   const overflow=[l,...l.querySelectorAll('.sub-row,.am-sub-primary,.am-sub-details,.sub-actions,.sub-status')]
      .filter(n=>n.clientWidth&&n.scrollWidth>n.clientWidth+1).map(n=>n.className);
   return {pinned,pad,tallest,head:h.height,row:r.height,viewport:l.clientHeight,overflow,
     firstVisible:r.top>=Math.max(top,pinned?h.bottom:top)-1&&r.bottom<=top+l.clientHeight+1};
 });
 const checkSticky=async()=>{
   await ready();
   const g=await geometry(),msg=JSON.stringify({width,height,...g});
   assert.equal(g.pinned,Math.ceil(g.head+g.tallest+8)<=g.viewport,msg);
   assert(g.pinned?g.pad>=g.head:g.pad===0,msg);
   assert.deepEqual(g.overflow,[],msg);
   return g;
 };
 try{
   await p.goto(base);await p.locator('#navSubs').click();await toggle.click();
   await summary.waitFor();assert.equal(await season(15).count(),1);
   const g=await checkSticky();
   assert(g.firstVisible,JSON.stringify({width,height,...g}));
   assert(await list.evaluate(l=>l.scrollTop>0));
   const first=season(1);
   if(mobile){
     assert(g.row<=92&&g.viewport>=g.row,'折叠季卡仍需完整可见 '+JSON.stringify(g));
     assert.equal(await list.locator('.am-subchild .am-sub-details:visible').count(),0);
     assert.match(await first.innerText(),/第 1 季[\s\S]*已下载 18 \/ 30 集/);
     assert.doesNotMatch(await first.innerText(),/每 6 小时|最高可用|父兄血染北关/);
     for(const r of [first,summary]){
       assert(await r.evaluate(row=>{
         const cover=row.querySelector('.histcover').getBoundingClientRect();
         return [...row.querySelectorAll('.am-sub-primary button')].every(b=>{
           const rect=b.getBoundingClientRect();
           return rect.width>=44&&rect.height>=44&&rect.x>cover.right&&rect.y<cover.bottom&&rect.bottom>cover.top;
         });
       }),'海报与操作须在同一行且保留触控热区');
     }
     for(const name of ['编辑','详情'])assert(await centerHit(first.getByRole('button',{name,exact:true})));
   }
   for(const n of [1,2,3,4,7]){
     const row=season(n);
     const result=await row.evaluate(r=>{
       const name=r.querySelector('.sub-name');
       const describes=el=>(el.getAttribute('aria-describedby')||'').split(/\s+/).map(id=>document.getElementById(id)?.textContent||'').join(' ');
       return {title:describes(name),ops:[...r.querySelectorAll('.sub-actions button')].map(describes)};
     });
     const expected=groupTitle+'，第 '+n+' 季';
     assert(result.ops.length>=2&&result.ops.every(s=>s.includes(expected)),'分季操作应读出所属剧名和季号');
     if(n===3||n===4)assert(result.title.includes(expected),'原标题缺季号或带其他编号时仍读出核实的季号');
   }
   await shot('list');
   const seventh=season(7),detail=seventh.locator('.am-season-detail'),edit=seventh.getByRole('button',{name:'编辑',exact:true});
   if(mobile){
     await aim(detail);await detail.tap();
     assert.equal(await detail.getAttribute('aria-expanded'),'true');
     assert.equal(await list.locator('.am-subchild .am-sub-details:visible').count(),1);
     assert.match(await seventh.innerText(),/归来篇[\s\S]*红果短剧[\s\S]*每 6 小时[\s\S]*最高可用/);
     assert.equal((await seventh.innerText()).match(/第 7 季/g)?.length,1);
     assert.equal(await seventh.locator('.sub-name').getAttribute('aria-label'),tasks[6].title);
   }
   await checkSticky();await shot('detail');
   const last=seventh.locator('.am-sub-secondary button').last();await aim(last);
   const top=await list.evaluate(l=>l.scrollTop);
   await p.locator('#subsRefresh').click();await p.waitForFunction(()=>!document.querySelector('#subsRefresh').disabled);
   await checkSticky();
   assert(Math.abs(await list.evaluate(l=>l.scrollTop)-top)<2,'刷新时不能改变已展开季的滚动位置');
   assert(await seventh.locator('.am-sub-details').isVisible());
   if(mobile){
     await aim(detail);await detail.tap();assert.equal(await detail.getAttribute('aria-expanded'),'false');
     await checkSticky();
   }
   await aim(edit);await edit.click();await p.locator('#subSave').waitFor();
   assert.match(await p.locator('#subTitle').innerText(),/归来篇/);
   await p.locator('#subCancel').click();
   if(!(await centerHit(toggle)))await aim(toggle);
   await toggle.click();assert.equal(await toggle.innerText(),'分季管理');
   assert(await centerHit(toggle));assert(await list.evaluate(l=>l.scrollTop>0),'收起后不能回到列表开头');
   const find=p.locator('#subscriptionsModal input[type=search]');
   await find.fill('父兄血染北关');assert.equal(await list.locator('.sub-row:visible').count(),1);
   seriesCheck={total:15,added:0,queued:0,checked:15,waiting:1,issues:[{season:2,reason:'待核实'}]};
   await p.locator('#subsRefresh').click();await p.waitForFunction(()=>!document.querySelector('#subsRefresh').disabled);
   await p.locator('#subsMsg summary').click();await p.locator('#subsMsg details[open]').waitFor();
   await toggle.click();assert.equal(await list.locator('.am-subchild:visible').count(),15);
   const withNotice=await checkSticky();
   assert(withNotice.firstVisible,JSON.stringify({width,height,withNotice}));
   await shot('notice');
   if(mobile){
     for(const [num,caption] of [[2,false],[3,true],[4,true]]){
       const r=season(num),b=r.locator('.am-season-detail');
       await aim(b);await b.tap();
       assert.equal(await r.locator('.am-season-prefix').isVisible(),false);
       assert.equal((await r.locator('.sub-name').innerText()).includes('第 '+num+' 季'),caption);
       assert((await r.innerText()).includes(await r.locator('.sub-name').getAttribute('aria-label')));
       await aim(b);await b.tap();
     }
   }
   await p.locator('#subscriptionsModal [data-filter=已暂停]').click();
   assert.equal(await toggle.count(),0);
   assert.deepEqual(errors,[]);assert.deepEqual(writes,[]);
   console.log('PASS',engine.name(),width,height,'季卡',Math.round(g.row),'列表',g.viewport,'吸顶',g.pinned,'详情、编辑、滚动、刷新、收起、过滤');
 }finally{await p.close();}
}
try{
 for(const size of [[320,568],[360,640],[390,844],[430,932],[568,320],[640,360],[844,390],[932,430],[768,1024],[1024,768],[1440,900]])
   await run(...size);
}finally{await browser.close();}
