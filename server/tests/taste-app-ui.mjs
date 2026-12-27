import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {chromium} from 'playwright-core';
const base='http://localhost:18952';
const web=fileURLToPath(new URL('../../web/',import.meta.url));
const rows=Array.from({length:16},(_,i)=>({source:'hongguo',id:String(i+1),title:'普通样本 '+(i+1),tags:['仙侠']}));
const browser=await chromium.launch({channel:'chrome',headless:true});
try {
  const context=await browser.newContext({viewport:{width:1080,height:820},serviceWorkers:'block'});
  const requests=[],errors=[];
  await context.route('**/*',async route=>{
    const req=route.request(),{origin,pathname}=new URL(req.url());
    if(origin!==base)return route.abort();
    if(pathname==='/health')return route.fulfill({json:{ok:true,tokenRequired:false,version:'2.1.0'}});
    if(pathname==='/api/sources')return route.fulfill({json:{active:'hongguo',sources:[{id:'hongguo',name:'红果',builtin:true}]}});
    if(pathname==='/api/home')return route.fulfill({json:{items:rows,classes:[]}});
    if(pathname==='/api/for-you'){
      const body=req.postDataJSON(); requests.push([pathname,body]);
      const items=(body.mode==='home'?rows.slice(8,14):body.batch?rows.slice(4,8):rows.slice(0,4))
        .map(r=>({...r,reason:'常看的仙侠题材'}));
      return route.fulfill({json:{items,basis:{mode:'similar'}}});
    }
    if(pathname==='/api/taste'){
      const body=req.postDataJSON(); requests.push([pathname,body]);
      const prefs={liked:body.change?.liked||[],disliked:[],feedback:[]};
      return route.fulfill({json:{ok:true,profile:[],genres:['仙侠'],preferences:prefs,...(body.change?{patch:{scope:0,prefs}}:{})}});
    }
    if(pathname.startsWith('/api/'))return route.fulfill({json:{}});
    const path=web+(pathname==='/'?'index.html':pathname.slice(1));
    return existsSync(path)?route.fulfill({path}):route.abort();
  });
  const page=await context.newPage();
  page.on('pageerror',e=>errors.push(e.message));
  page.setDefaultTimeout(6000);
  await page.goto(base);
  await page.locator('#homeShelves .ak-recs .card[data-id="9"]').waitFor();
  assert(requests.some(([p,b])=>p==='/api/for-you' && b.mode==='home' && b.candidates.length===16));
  await page.locator('#btnForYou').click();
  await page.locator('#grid .card[data-id="1"]').waitFor();
  await page.locator('#grid .card[data-id="1"]').scrollIntoViewIfNeeded();
  await page.waitForFunction(()=>JSON.parse(localStorage.getItem('hg_taste_v21:guest'))?.events?.some(e=>e.kind==='seen'&&e.id==='1'));

  await page.locator('#akShuffle').click();
  await page.locator('#grid .card[data-id="5"]').waitFor();
  assert(requests.some(([p,b])=>p==='/api/for-you' && b.batch===1 && b.exclude.includes('hongguo|1')));
  await page.locator('#btnMenuAccount').click();
  await page.locator('#btnSettings').click();
  await page.locator('#recToggle').click();
  await page.locator('.rec-tabs button').nth(1).click();
  await page.locator('.rec-tag').filter({hasText:'仙侠'}).click();
  await page.locator('#recBody').getByRole('button',{name:/保存/}).click();
  await page.waitForFunction(()=>JSON.parse(localStorage.getItem('hg_taste_v21:guest'))?.prefs?.[0]?.liked?.includes('仙侠'));
  assert(requests.some(([p,b])=>p==='/api/taste' && b.owner==='guest' && b.change?.liked.includes('仙侠')));
  assert.deepEqual(errors,[]);
  console.log('真实页面入口通过：首页推荐、可见曝光、重新请求下一批、访客偏好保存（全部外部请求拦截）');
} finally { await browser.close(); }
