import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {chromium} from 'playwright-core';
const base='http://localhost:18954';
const web=fileURLToPath(new URL('../../web/',import.meta.url));
const rows=Array.from({length:16},(_,i)=>({source:'hongguo',id:String(i+1),title:'公开剧目 '+(i+1),tags:['仙侠']}));
const shelf=[{source:'hongguo',seriesId:'local-1',seriesName:'本地未看测试',title:'本地未看测试',ready:1,bytes:4096,episodes:[['ep-local-1',1,'']],tags:['仙侠']}];
const browser=await chromium.launch({channel:'chrome',headless:true});
try {
  const ctx=await browser.newContext({viewport:{width:1100,height:900},serviceWorkers:'block'});
  const requests=[],errors=[];
  await ctx.route('**/*',async route=>{
    const req=route.request(),{origin,pathname}=new URL(req.url());
    if(origin!==base)return route.abort();
    const token=req.headers()['x-auth-token'];
    if(pathname==='/health')return route.fulfill({json:{ok:true,tokenRequired:false,managementEnabled:true,accounts:true,version:'2.1.0'}});
    if(pathname==='/api/sources')return route.fulfill({json:{active:'hongguo',sources:[{id:'hongguo',name:'红果',builtin:true}]}});
    if(pathname==='/api/home')return route.fulfill({json:{items:rows,classes:[]}});
    if(pathname==='/api/offline')return route.fulfill({json:{shelf:true,items:shelf,settings:{},storage:{},canManage:false}});
    if(pathname==='/api/auth/me')return route.fulfill({json:{user:{id:token==='a'?1:2,username:token==='a'?'甲':'乙'}}});
    if(pathname==='/api/for-you'){
      const body=req.postDataJSON();requests.push({body,token});
      const who=body.owner, items=(body.mode==='home'?rows.slice(8,14):body.mode==='local'?body.candidates:body.batch?rows.slice(4,8):rows.slice(0,4)).map(x=>({...x,reason:who+'私有理由'}));
      return route.fulfill({json:{items,basis:{mode:'similar'}}});
    }
    if(pathname==='/api/taste')return route.fulfill({json:{ok:true,profile:[],genres:['仙侠'],preferences:{liked:[],disliked:[],feedback:[]}}});
    if(pathname.startsWith('/api/'))return route.fulfill({json:{items:[],follows:[],updates:[],seasons:[],prefs:{},tasks:[]}});
    const path=web+(pathname==='/'?'index.html':pathname.slice(1));return existsSync(path)?route.fulfill({path}):route.abort();
  });
  await ctx.addInitScript(()=>{ if(!localStorage.getItem('qa-initialized')){localStorage.setItem('qa-initialized','1');localStorage.setItem('hg_user_token','a');localStorage.setItem('hg_taste_v21:guest',JSON.stringify({events:[{kind:'watch',source:'demo',id:'guest-only'}],prefs:{0:{liked:['幽默']}}}));} });
  const page=await ctx.newPage(); page.on('pageerror',e=>errors.push(e.message)); page.setDefaultTimeout(6000);
  await page.goto(base+'/?debug=1');
  await page.locator('#homeShelves .ak-recs').getByText('u1私有理由').first().waitFor();
  assert(requests.some(r=>r.body.mode==='home'&&r.body.owner==='u1'&&r.token==='a'&&!('guest' in r.body)&&!('seeds' in r.body)));
  const switchTo=async token=>page.evaluate(async token=>{if(token)localStorage.setItem('hg_user_token',token);else localStorage.removeItem('hg_user_token');await window.__hg.refreshMe();},token);
  await switchTo('b');
  await page.locator('#homeShelves .ak-recs').getByText('u2私有理由').first().waitFor();
  assert.equal(await page.getByText('u1私有理由').count(),0);
  await page.locator('#btnForYou').click();
  await page.locator('#grid').getByText('u2私有理由').first().waitFor();
  await page.locator('#akShuffle').click();
  await page.locator('#grid .card[data-id="5"]').waitFor();
  assert(requests.some(r=>r.body.owner==='u2'&&r.body.batch===1&&r.body.exclude.includes('hongguo|1')));
  await switchTo(null);
  await page.locator('#grid').getByText('guest私有理由').first().waitFor();
  assert.equal(await page.getByText('u2私有理由').count(),0);
  assert(requests.some(r=>r.body.owner==='guest'&&!r.token&&r.body.batch===0&&r.body.guest?.events[0]?.id==='guest-only'));
  await page.locator('#btnOffline').click();
  await page.getByRole('button',{name:'推荐未看',exact:true}).click();
  await page.getByRole('button',{name:/本地未看测试.*guest私有理由/}).waitFor();
  assert(requests.some(r=>r.body.mode==='local'&&r.body.owner==='guest'&&r.body.candidates.some(i=>i.id==='local-1')));
  await switchTo('a');
  // Existing guest recommendation must disappear before an account reuses or refreshes the shelf.
  assert.equal(await page.getByRole('button',{name:/本地未看测试.*guest私有理由/}).count(),0);
  await page.getByRole('button',{name:'推荐未看',exact:true}).click();
  await page.getByRole('button',{name:/本地未看测试.*u1私有理由/}).waitFor();
  assert(requests.some(r=>r.body.mode==='local'&&r.body.owner==='u1'&&!('guest' in r.body)));
  assert.deepEqual(errors,[]);
  console.log('PASS：首页切账号、下一批排除、访客隔离和本地未看推荐');
} finally {await browser.close();}
