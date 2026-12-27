// Run with node server/tests/search-history-ui.mjs; every request is intercepted locally.
import assert from 'node:assert/strict';
import {existsSync, mkdirSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {chromium,webkit} from 'playwright-core';

const web=fileURLToPath(new URL('../../web/',import.meta.url)), base='http://localhost:18949';
const a='测试甲', b='测试乙ABC', long='测试丙：'+'很长的合成剧名'.repeat(10), typed='测试搜索词';
const watch=[a,b,long].map((title,i)=>({id:'w'+i,title,source:'hongguo',ep:1,pos:23,dur:120}));
const shots=process.env.SEARCH_UI_SHOTS;
if(shots)mkdirSync(shots,{recursive:true});
const engine=process.env.SEARCH_UI_ENGINE || 'chromium';
const browser=engine==='webkit'?await webkit.launch():await chromium.launch({channel:'chrome',args:['--mute-audio']});
async function run(width){
 const touch=width<600, p=await browser.newPage({viewport:{width,height:840},hasTouch:touch,isMobile:touch,serviceWorkers:'block'});
 p.setDefaultTimeout(3000);
 const errors=[], requests=[], mutations=[], details=[];
 const tap=e=>touch?e.tap():e.click();
 const q=p.locator('#q'), pop=p.locator('.ak-suggest');
 const del=word=>pop.getByRole('button',{name:'删除搜索记录：'+word,exact:true});
 const choice=word=>pop.getByRole('button',{name:word,exact:true});
 const open=async()=>{await q.fill(''); await q.blur(); await q.focus();};
 const settled=word=>p.waitForFunction(word=>window.__hg?.state.mode==='search' && window.__hg.state.q===word && !window.__hg.state.searching,word,{timeout:3000});
 const reload=async()=>{await p.goto(base+'/?debug=1'); await p.locator('#grid .card').first().waitFor();};
 const readWatch=()=>p.evaluate(()=>localStorage.getItem('hg_watch_v1'));
 p.on('pageerror',err=>errors.push(err.message));
 await p.route('**/*',route=>{
   const r=route.request(), {origin,pathname,searchParams}=new URL(r.url());
   if(origin!==base)return route.abort();
   if(pathname==='/api/search'){
     const word=searchParams.get('q');requests.push(word);
     return route.fulfill({json:{items:[{id:'hit',title:word,match:{score:1000,kind:'main',ranges:[[0,word.length]]}}],hasMore:false}});
   }
   if(pathname.startsWith('/api/')||pathname==='/health'){
     if(pathname==='/api/detail')details.push(searchParams.get('id'));
     if(pathname.startsWith('/api/me/history')&&r.method()!=='GET')mutations.push(r.method()+' '+pathname);
     const user={id:r.headers()['x-auth-token']==='bob'?'B':'A',username:'测试账号'};
     const json={'/health':{ok:true,tokenRequired:false,managementEnabled:true},'/api/auth/me':{user},
       '/api/home':{items:[{id:'h',title:'测试首页'}],classes:[],hasMore:false},
       '/api/sources':{active:'hongguo',sources:[{id:'hongguo',name:'红果短剧',builtin:true}]},
       '/api/downloads/local':{items:[],active:false},'/api/me/history':{items:[]},
       '/api/detail':{source:'hongguo',id:'hit',title:'测试同名即时剧集',episodes:[{id:'ep1',name:'第1集',number:1}],lines:[{flag:'hg',name:'红果',episodes:[{id:'ep1',name:'第1集',number:1}]}]}}[pathname]||{};
     return route.fulfill({json});
   }
   const f=web+(pathname==='/'?'index.html':pathname.slice(1));return existsSync(f)?route.fulfill({path:f}):route.abort();
 });
 try{
   await reload();
   await p.evaluate(w=>{localStorage.setItem('hg_watch_v1',JSON.stringify(w));},watch);
   // 手机点击后整行让给搜索，键盘弹起时末行也可滚到。收起后导航必须复位。
   const metrics=()=>p.evaluate(()=>{
     const rect=s=>document.querySelector(s).getBoundingClientRect();
     const node=s=>getComputedStyle(document.querySelector(s));
     const q=rect('#q'),outer=rect('.searchbox'),list=rect('#searchSuggestions');
     return {input:q.width,focus:node('#q').outlineStyle,box:outer.width,ring:node('.searchbox').boxShadow,
       font:parseFloat(node('#q').fontSize),list:[list.left,list.right,list.top,list.bottom],
       height:rect('.topbar').height,brand:rect('#brand').width,nav:rect('#btnHome').top,doc:document.documentElement.scrollWidth,
       ww:innerWidth,h:visualViewport?.height||innerHeight};
   });
   await p.evaluate(list=>localStorage.setItem('hg_search_history_v1:guest',JSON.stringify({general:list,adult:[]})),
     ['山月不问归期','我在旧城等你','星河纪事','我们在暮色里相遇','大雪落在长安街头']);
   const initial=await metrics();
   if(shots)await p.screenshot({path:join(shots,'search-rest-'+width+'.png'),clip:{x:0,y:0,width,height:165}});
   await tap(q);
   await pop.waitFor();
   if(shots)await p.screenshot({path:join(shots,'search-history-open-'+width+'.png'),clip:{x:0,y:0,width,height:360}});
   await q.fill('山');
   await pop.waitFor();
   await p.waitForTimeout(90);
   const activated=await metrics();
   if(shots)await p.screenshot({path:join(shots,'search-on-'+width+'.png'),clip:{x:0,y:0,width,height:370}});
   console.log('FOCUS',width,initial.input,JSON.stringify(activated));
   assert.equal(activated.focus,'none');
   assert.notEqual(activated.ring,'none');
   assert.equal(activated.height,initial.height);
   assert(activated.doc<=activated.ww+1);
   if(touch){
     assert(activated.input>=width-170 && activated.font>=16);
     const back=p.locator('#searchCancel');
     assert(await back.isVisible());
     await q.fill('');
     await p.setViewportSize({width,height:332});await p.waitForTimeout(90);
     const fit=await metrics();
     assert(fit.list[3]<=fit.h&&fit.list[0]>=0&&fit.list[1]<=fit.ww);
     await pop.locator('[data-choice]').last().scrollIntoViewIfNeeded();
     const end=await pop.locator('[data-choice]').last().boundingBox();
     assert(end.y+end.height<=fit.h);
     await tap(back);
     assert(!await pop.isVisible()&&!await back.isVisible());
     const reset=await metrics();assert.equal(reset.brand,initial.brand);
     assert.equal(reset.height,initial.height);assert.equal(reset.nav,initial.nav);
     await p.setViewportSize({width,height:840});
   }
   await q.fill('');await q.blur();
   await p.evaluate(()=>localStorage.removeItem('hg_search_history_v1:guest'));
   // First, reproduce both actions independently on the same real search page.
   await q.fill(typed); await pop.waitFor(); await q.press('Enter'); await settled(typed);
   const enterHidden=!(await pop.isVisible());
   await q.fill('下拉无匹配'); await pop.waitFor();
   // Safari does not focus buttons on pointer activation. Trace the real event order if it loses the click.
   await p.evaluate(()=>{window.searchTrace=[];for(const name of ['pointerdown','mousedown','focusout','click'])document.addEventListener(name,e=>window.searchTrace.push([name,e.target.tagName,e.target.id,e.relatedTarget?.tagName||null]),true);});
   await tap(pop.getByRole('button',{name:'搜索「下拉无匹配」',exact:true}));
   console.log(engine,width,'dropdown click trace',await p.evaluate(()=>window.searchTrace));
   await settled('下拉无匹配');assert(!await pop.isVisible());assert.equal(await p.locator('#lhTitle').textContent(),'下拉无匹配');
   const resultTitle=await p.locator('#grid .card .ctitle').first().textContent();
   await Promise.all([p.waitForResponse(r=>new URL(r.url()).pathname==='/api/search'),q.press('Enter')]);await settled('下拉无匹配');
   assert.equal(await p.locator('#grid .card .ctitle').first().textContent(),resultTitle,'same query by Enter and dropdown must render the same result');
   await q.fill('点击测试'); await pop.waitFor(); await tap(p.locator('#btnSearch')); await settled('点击测试');
   const clickHidden=!(await pop.isVisible());
   assert.deepEqual(requests,[typed,'下拉无匹配','下拉无匹配','点击测试']);
   console.log(width,'explicit submissions / requests: 4 /',requests.length,'Enter and magnifier close popup:',enterHidden,clickHidden);
   assert(enterHidden&&clickHidden,'click and Enter should both close the popup after submitting');
   await open();
   assert(await choice(typed).isVisible(),'submitted search terms should be available on refocus');
   const before=await readWatch(), n=requests.length;
   assert(await del(b).isVisible(),'legacy history must have a per-row delete control');
   const box=await del(b).boundingBox();assert(box.width>=40 && box.height>=40);
   await del(b).focus(); await del(b).press('Enter');
   assert.equal(await del(b).count(),0);assert(await choice(a).isVisible());
   assert.equal(await readWatch(),before);assert.deepEqual(mutations,[]);assert.equal(requests.length,n);
   await p.evaluate(w=>localStorage.setItem('hg_watch_v1',JSON.stringify([...w])),watch); // history sync repeats identical rows
   await reload(); await open(); assert.equal(await choice(b).count(),0);assert(await choice(a).isVisible());
   // 新来源、不同作品 ID 的同名记录由同步重新出现时，仍不得复活已删搜索建议。
   const remapped={id:'other-source-id',source:'hema',title:'　'+b.replace('ABC','Ａｂｃ')+'　',pos:4,dur:120};
   await p.evaluate(w=>localStorage.setItem('hg_watch_v1',JSON.stringify(w)),[remapped,{...watch[1],title:'同 ID 改名记录'},watch[0],watch[2]]);
   await reload();await open();
   assert.equal(await del(remapped.title).count(),0,'normalized title deletion must suppress newly synchronized cross-source records');
   assert.equal(await choice(remapped.title).count(),0,'legacy duplicate must not return under another ID');
   assert.equal(await choice('同 ID 改名记录').count(),0,'the original source/ID remains suppressed even if renamed');
   // The original ID is absent at the moment of explicit re-search.
   await p.evaluate(w=>localStorage.setItem('hg_watch_v1',JSON.stringify(w)),[watch[0],watch[2]]);
   await reload();await open();
   if(shots){await p.screenshot({path:join(shots,'search-history-'+width+'.png'),clip:{x:0,y:0,width,height:Math.min(420,840)}});}
   assert(await choice(long).evaluate(e=>e.scrollWidth<=e.clientWidth && e.getBoundingClientRect().right<=innerWidth));
   await q.fill('测试搜'); await tap(del(typed));
   assert.equal(await q.inputValue(),'测试搜');assert.equal(requests.length,n);assert.deepEqual(mutations,[]);
   await q.fill(b);await q.press('Enter');await settled(b);await open();
   assert(await del(b).isVisible(),'deliberately re-searching a deleted term re-enables it');
   // Restore previously absent source ID and simulate the term aging out of the bounded MRU list.
   await p.evaluate(({w,b})=>{
     localStorage.setItem('hg_watch_v1',JSON.stringify(w));
     const k='hg_search_history_v1:guest',v=JSON.parse(localStorage.getItem(k));v.general=v.general.filter(t=>t!==b);
     localStorage.setItem(k,JSON.stringify(v));
   },{w:watch,b});
   await reload();await open();
   assert(await del(b).isVisible(),'explicit search cleared both title and absent old ID guards');
   await q.fill(b);await q.press('Enter');await settled(b);await open();
   await tap(choice(b));await settled(b);assert.deepEqual(requests.slice(-2),[b,b]);assert(!await pop.isVisible());
   // 输入过的词与当前片单的真实详情重名，不得由历史占位遮掉详情。
   const same='测试同名即时剧集';
   await q.fill(same);await q.press('Enter');await settled(same);await q.blur();await q.focus();
   assert.equal(await del(same).count(),1,'same-title search history retains its delete control');
   const sameDetail=pop.locator('[data-suggestion-kind="detail"]').filter({hasText:same});
   assert.equal(await sameDetail.count(),1,'same-title live detail must coexist with history row');
   const historyRow=del(same).locator('..');
   assert(await sameDetail.evaluate((e,other)=>!!(e.compareDocumentPosition(other)&Node.DOCUMENT_POSITION_FOLLOWING),await historyRow.elementHandle()),'instant detail is shown before duplicate history');
   if(shots){await p.screenshot({path:join(shots,'search-detail-history-'+width+'.png'),clip:{x:0,y:0,width,height:Math.min(380,840)}});}
   const beforeDetailSearch=requests.length;
   await tap(del(same));
   assert.equal(await sameDetail.count(),1);assert.equal(await del(same).count(),0);
   assert.equal(await q.inputValue(),same);assert.equal(requests.length,beforeDetailSearch);
   await tap(sameDetail);await p.waitForFunction(()=>window.__hg.state.mode==='detail');
   assert.equal(details.at(-1),'hit');assert.equal(requests.length,beforeDetailSearch);
   await reload();
   await open();await q.press('ArrowDown');assert(await pop.evaluate(el=>el.contains(document.activeElement)));
   await p.keyboard.press('Escape');assert(!await pop.isVisible());assert(await q.evaluate(el=>el===document.activeElement));
   const n2=requests.length;
   await q.fill('输入法组合');await q.dispatchEvent('keydown',{key:'Enter',code:'Enter',isComposing:true,bubbles:true,cancelable:true});
   await q.fill(' ');await tap(p.locator('#btnSearch'));assert.equal(requests.length,n2);
   await open();while(await pop.isVisible()) { const x=pop.getByRole('button',{name:/^删除搜索记录：/}).first();await tap(x); }
   assert.equal(await readWatch(),before);assert.deepEqual(mutations,[]);
   // Same origin and storage, different guests/users and visibility profiles.
   async function identity(token){await p.evaluate(t=>{if(t)localStorage.setItem('hg_user_token',t);else localStorage.removeItem('hg_user_token')},token);await reload();if(token)await p.waitForFunction(()=>!!window.__hg.state.user);}
   await identity('alice');await q.fill('仅甲可见');await q.press('Enter');await settled('仅甲可见');await open();assert(await choice('仅甲可见').isVisible());
   await identity('bob');await open();assert.equal(await choice('仅甲可见').count(),0);
   // Upgrade compatibility for the former ID-only storage.
   const oldTitle='旧版合成词 ABC', oldWatch={source:'hongguo',id:'old-v1-id',title:oldTitle,pos:9,dur:120};
   await p.evaluate(w=>{
     localStorage.setItem('hg_search_history_v1:uB',JSON.stringify({general:['旧搜索词'],adult:[],hidden:[JSON.stringify([w.source,w.id])]}));
     localStorage.setItem('hg_watch_v1:uB',JSON.stringify([w]));
   },oldWatch);
   await reload();await p.waitForFunction(()=>window.__hg.state.user?.id==='B');await open();
   assert.equal(await choice(oldTitle).count(),0);assert(await choice('旧搜索词').isVisible());
   const migrated=await p.evaluate(()=>JSON.parse(localStorage.getItem('hg_search_history_v1:uB')));
   assert.equal(migrated.hidden.length,0);assert.equal(migrated.hiddenTitles.length,1);assert.equal(migrated.hiddenRecords.length,1);
   assert(!JSON.stringify(migrated).includes(oldTitle),'tombstones do not preserve deleted titles verbatim');
   const newWatch={...oldWatch,source:'hema',id:'new-v1-id',title:'　旧版合成词 Ａｂｃ　'};
   await p.evaluate(w=>localStorage.setItem('hg_watch_v1:uB',JSON.stringify([w])),newWatch);
   await reload();await p.waitForFunction(()=>window.__hg.state.user?.id==='B');await open();
   assert.equal(await choice(newWatch.title).count(),0,'migrated title guard survives replacement of old ID');
   assert(await choice('旧搜索词').isVisible());
   await q.fill(oldTitle);await q.press('Enter');await settled(oldTitle);await open();
   assert(await del(oldTitle).isVisible());
   assert.deepEqual(await p.evaluate(()=>{const v=JSON.parse(localStorage.getItem('hg_search_history_v1:uB'));return [v.hidden,v.hiddenTitles,v.hiddenRecords]}),[[],[],[]]);
   await identity('alice');await open();assert(await choice('仅甲可见').isVisible());
   await identity('');await open();assert.equal(await choice('仅甲可见').count(),0);assert.equal(await choice(a).count(),0);
   await p.evaluate(()=>localStorage.setItem('hg_adult_enabled_v1','1'));await reload();await q.fill('开启时的查询');await q.press('Enter');await settled('开启时的查询');
   await p.evaluate(()=>localStorage.removeItem('hg_adult_enabled_v1'));await reload();await open();assert.equal(await choice('开启时的查询').count(),0);
   assert.deepEqual(errors,[]);
   console.log('PASS',width,'single click/tap, Enter, row delete, IME, keyboard, reload, watch isolation, account isolation, display scope, cross-source tombstones, legacy upgrade, distinct detail/history');
 }finally{await p.close();}
}
try{for(const width of [320,390,1120])await run(width);}finally{await browser.close();}
