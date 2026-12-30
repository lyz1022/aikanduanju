// Real browser: delayed verification/logout, token sign-in and local/watch history isolation.
// All network responses and account identities are synthetic.
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {chromium,webkit} from 'playwright-core';
const web=fileURLToPath(new URL('../../web/',import.meta.url)),base='http://localhost:18950';
const engine=process.env.SEARCH_UI_ENGINE||'chromium';
const browser=engine==='webkit'?await webkit.launch():await chromium.launch({channel:'chrome',args:['--mute-audio']});
async function check(width){
 const mobile=width<600,p=await browser.newPage({viewport:{width,height:820},isMobile:mobile,hasTouch:mobile,serviceWorkers:'block'});
 p.setDefaultTimeout(5000);
 const q=p.locator('#q'),popup=p.locator('.ak-suggest'),errors=[],mutations=[];
 const all=['guest','A','B','legacy'];
 const record=id=>({id,title:'观看记录'+id,source:'hongguo',episodeId:'ep1',pos:35,dur:120,at:1234});
 const histories=Object.fromEntries(all.map(id=>[id,[record(id)]]));
 const boot=Promise.withResolvers(),bootRequest=Promise.withResolvers(),logout=Promise.withResolvers(),logoutRequest=Promise.withResolvers();
 let holdBoot=true,holdLogout=true;
 const pick=async id=>{
   await q.fill('');await q.blur();await q.focus();
   const choices=await popup.locator('[data-choice]').allTextContents();
   assert.deepEqual(choices,['搜索历史'+id,'观看记录'+id]);
   assert.deepEqual(await p.evaluate(()=>window.__hg.histLoad().map(e=>[e.id,e.pos,e.dur])),[[id,35,120]]);
 };
 const dismissed=async()=>{
   assert(!await popup.isVisible(),'identity transition closes old search suggestion popup');
   assert.equal(await p.evaluate(()=>document.querySelector('.searchbox').contains(document.activeElement)),false,'identity transition releases input/suggestion focus');
 };
 p.on('pageerror',e=>errors.push(e.message));
 await p.addInitScript(({histories,all})=>{
   if(localStorage.getItem('search_account_fixture'))return;
   localStorage.setItem('search_account_fixture','1');
   localStorage.setItem('hg_user_token','alice');
   // The first launch has legacy mixed history but an unverified personal account token.
   localStorage.setItem('hg_watch_v1',JSON.stringify(histories.legacy));
   for(const id of all.filter(id=>id!=='legacy')){
     const owner=id==='guest'?id:'u'+id;
     localStorage.setItem('hg_watch_v1:'+owner,JSON.stringify(histories[id]));
     localStorage.setItem('hg_search_history_v1:'+owner,JSON.stringify({general:['搜索历史'+id],adult:[],hidden:[]}));
   }
 },{histories,all});
 await p.route('**/*',async route=>{
   const r=route.request(),{origin,pathname}=new URL(r.url());
   if(origin!==base)return route.abort();
   const id=r.headers()['x-auth-token']==='bob'?'B':'A';
   if(pathname==='/api/auth/me'){
     if(holdBoot){holdBoot=false;bootRequest.resolve();await boot.promise;}
     return route.fulfill({json:{user:{id,username:'用户'+id}}});
   }
   if(pathname==='/api/auth/logout'){
     if(holdLogout){holdLogout=false;logoutRequest.resolve();await logout.promise;}
     return route.fulfill({json:{ok:true}});
   }
   if(pathname==='/health'||pathname.startsWith('/api/')){
     if(pathname.startsWith('/api/me/history')&&r.method()!=='GET')mutations.push(r.method()+' '+pathname);
     const json={'/health':{ok:true,tokenRequired:false,managementEnabled:true},
       '/api/sources':{active:'hongguo',sources:[{id:'hongguo',name:'红果短剧',builtin:true}]},
       '/api/home':{items:[{id:'h',title:'测试主页'}],classes:[],hasMore:false},
       '/api/subscriptions':{items:[],writable:true,wishes:[{key:id,title:'私人心愿'+id,enabled:true,candidates:[]}]},
       '/api/me/history':{items:histories[id]},'/api/downloads/local':{items:[],active:false}}[pathname]||{};
     return route.fulfill({json});
   }
   const f=web+(pathname==='/'?'index.html':pathname.slice(1));return existsSync(f)?route.fulfill({path:f}):route.abort();
 });
 const user=id=>p.waitForFunction(id=>id?window.__hg?.state.user?.id===id:!!window.__hg&&!window.__hg.state.user,id);
 try{
   await p.goto(base+'/?debug=1',{waitUntil:'domcontentloaded'});await bootRequest.promise;
   await user(null);await q.focus();await q.fill('核实前输入');
   assert(await popup.isVisible());
   assert.deepEqual(await popup.locator('.ak-history-row').allTextContents(),[]);
   assert.deepEqual(await p.evaluate(()=>window.__hg.histLoad()),[]);
   boot.resolve();await user('A');await dismissed();
   await p.locator('#grid .card').first().waitFor();
   await p.click('#navSubs');await p.click('#subsWishes');
   assert.equal(await p.locator('.wish-head strong').innerText(),'私人心愿A');
   await p.click('#subWishClose');await p.click('#subsClose');
   await pick('A');
   // Account logout may wait on a slow server while a search popup is reopened and active.
   await p.evaluate(()=>window.__hg.logout());await logoutRequest.promise;
   await q.press('ArrowDown');assert(await popup.evaluate(e=>e.contains(document.activeElement)));
   logout.resolve();await user(null);await dismissed();
   await pick('guest');
   // Submit the actual existing token login form for the second account, no navigation/reload.
   await p.evaluate(()=>window.__hg.openAuth('token'));
   await p.fill('#authToken','bob');await p.locator('#btnAuthOk').click();
   await user('B');await dismissed();await pick('B');
   await q.blur();await p.click('#navSubs');await p.click('#subsWishes');
   assert.equal(await p.locator('.wish-head strong').innerText(),'私人心愿B');
   await p.fill('#subWishInput','未提交的私人心愿');
   await p.evaluate(()=>window.__hg.logout());await user(null);await dismissed();await pick('guest');
   assert.equal(await p.isVisible('#subWishDialog'),false);
   assert.equal(await p.inputValue('#subWishInput'),'');
   assert.equal(await p.locator('#subWishList').textContent(),'');
   await p.reload();await p.locator('#grid .card').first().waitFor();await user(null);await pick('guest');
   const stored=await p.evaluate(()=>Object.fromEntries(Object.keys(localStorage).filter(k=>k.startsWith('hg_watch_v1')).map(k=>[k,JSON.parse(localStorage.getItem(k))])));
   assert.deepEqual(stored,{'hg_watch_v1':histories.legacy,'hg_watch_v1:guest':histories.guest,'hg_watch_v1:uA':histories.A,'hg_watch_v1:uB':histories.B});
   assert.deepEqual(mutations,[]);assert.deepEqual(errors,[]);
   console.log('PASS',engine,width,'pending startup verification, logout focus, same-page real token login, guest/account scope, no watch mutations');
 }finally{boot.resolve();logout.resolve();await p.close();}
}
try{for(const width of [390,1120])await check(width);}finally{await browser.close();}
