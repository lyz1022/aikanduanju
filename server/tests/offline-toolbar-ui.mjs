// Run from the repo with node server/tests/offline-toolbar-ui.mjs. No production requests.
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {chromium} from 'playwright-core';
const base='http://localhost:18957';
const web=fileURLToPath(new URL('../../web/',import.meta.url));
const rows=Array.from({length:24},(_,i)=>({
  source:'hongguo',seriesId:String(i+1),seriesName:'本地样本 '+(i+1),title:'本地样本 '+(i+1),
  groupId:String(i+1),season:1,tags:['都市','悬疑','古装','仙侠','情感','剧情','治愈','家庭'],
  total:2,bytes:123456789000,metadata:true,finished:true,
  episodes:[{id:'one',number:1,status:'ready',file:'/sample.mp4',bytes:1234}, {id:'two',number:2,status:'missing'}]
}));
const browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_BIN||[
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome','/usr/bin/chromium','/usr/bin/google-chrome'
].find(existsSync)});
try{
  for(const width of [320,390,430,1024,1440]){
    const page=await browser.newPage({viewport:{width,height:820},serviceWorkers:'block'});
    const calls=[],errors=[];
    page.on('pageerror',e=>errors.push(e.message));
    await page.route('**/*',route=>{
      const req=route.request(),{origin,pathname}=new URL(req.url());
      if(origin!==base)return route.abort();
      if(pathname==='/health')return route.fulfill({json:{ok:true,tokenRequired:false,version:'2.1.0'}});
      if(pathname==='/api/sources')return route.fulfill({json:{active:'hongguo',sources:[{id:'hongguo',name:'红果',builtin:true}]}});
      if(pathname==='/api/home')return route.fulfill({json:{items:[],classes:[]}});
      if(pathname==='/api/offline')return route.fulfill({json:{items:rows,canManage:true}});
      if(pathname==='/api/for-you'){
        const body=req.postDataJSON();calls.push(body);
        return route.fulfill({json:{items:(body.candidates||[]).slice(0,1).map(item=>({...item,reason:'测试理由'}))}});
      }
      if(pathname.startsWith('/api/'))return route.fulfill({json:{}});
      const path=join(web,pathname==='/'?'index.html':pathname.slice(1));
      return existsSync(path)?route.fulfill({path}):route.abort();
    });
    if(width===320)await page.addInitScript(()=>localStorage.setItem('hg_adult_enabled_v1','1'));
    await page.goto(base+'/#offline');
    const root=page.locator('#offlinePage');
    const exact=(name)=>root.getByRole('button',{name,exact:true});
    const rec=exact('推荐未看'), batch=exact('批量管理'), filter=exact('筛选');
    const attention=root.getByRole('button',{name:/需处理/});
    await rec.waitFor();
    assert.equal(await attention.count(),1);
    const mid=async locator=>{const {y,height}=await locator.boundingBox();return y+height/2;};
    const sameRow=async (a,b)=>assert(Math.abs(await mid(a)-await mid(b))<2,`${width}px: ${a} and ${b} should share a row`);
    await sameRow(root.getByRole('heading',{name:'本地观看'}),batch);
    for(const locator of [attention,rec,root.getByLabel('排列顺序')]) await sameRow(filter,locator);
    assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),`${width}px：页面不应横向溢出`);
    if(process.env.OFFLINE_TOOLBAR_SCREENSHOTS){
      await page.screenshot({path:join(process.env.OFFLINE_TOOLBAR_SCREENSHOTS,`offline-toolbar-${width}.png`)});
    }

    await rec.click();
    const suggestion=exact('本地样本 1 · 测试理由');
    await suggestion.waitFor();
    assert(calls.some(b=>b.mode==='local'&&b.candidates.length===rows.length));
    await rec.click();
    assert.equal(await suggestion.isVisible(),false);
    await filter.click();
    await page.getByRole('heading',{name:'筛选本地观看'}).waitFor();
    await page.getByRole('dialog').getByRole('button',{name:'有缺集',exact:true}).click();
    await page.getByRole('button',{name:'应用筛选'}).click();
    const applied=exact('筛选 · 1');
    await applied.waitFor();
    for(const locator of [attention,rec,root.getByLabel('排列顺序')]) await sameRow(applied,locator);
    await root.getByLabel('排列顺序').selectOption('title');
    await batch.click();
    await exact('完成').waitFor();
    assert.equal(await rec.count(),0);
    await exact('完成').click();
    await rec.waitFor();
    assert.deepEqual(errors,[]);
    await page.close();
    console.log(`本地观看 ${width}px：同排、无溢出，推荐/筛选/排序/批量管理通过`);
  }
} finally { await browser.close(); }
