// node server/tests/download-layout.mjs。真实页面和模拟任务，比较加载、折叠及长列表下的可视区域。
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {chromium} from 'playwright-core';

const root='http://localhost:18896';
const web=fileURLToPath(new URL('../../web/',import.meta.url));
const browser=await chromium.launch(process.env.CHROME_PATH?{executablePath:process.env.CHROME_PATH}:{channel:'chrome'});
const now=Date.now();
const tasks=Array.from({length:32},(_,i)=>({
  id:'dl-test-'+i,seriesId:'test'+i,title:'示例短剧 '+i,source:'hongguo',status:'done',summary:true,
  createdAt:now-(i<20?0:86400000),cover:'/api/offline/poster/'+i,
  progress:{total:10,done:10,percent:100},episodes:[],dir:'/app/data/shorts/示例短剧/Season 01'
}));
async function verify(width,height) {
  const p=await browser.newPage({viewport:{width,height},serviceWorkers:'block'});
  p.setDefaultTimeout(5000);
  let rows=tasks;
  const gate=Promise.withResolvers();
  await p.route('**/*',async route=>{
    const u=new URL(route.request().url()),path=u.pathname;
    if(u.origin!==root)return route.abort();
    if(path.startsWith('/api/offline/poster/'))return route.fulfill({contentType:'image/svg+xml',
      body:'<svg xmlns="http://www.w3.org/2000/svg" width="12" height="16"/>'});
    if(path==='/api/downloads'){
      await gate.promise;
      return route.fulfill({json:{tasks:rows}});
    }
    if(path.startsWith('/api/')||path==='/health')return route.fulfill({json:{
      '/health':{ok:true,managementEnabled:true},'/api/sources':{active:'hongguo',sources:[{id:'hongguo',name:'红果短剧'}]},
      '/api/home':{items:[],classes:[]}
    }[path]||{}});
    const file=web+(path==='/'?'index.html':path);
    return existsSync(file)?route.fulfill({path:file}):route.abort();
  });
  await p.goto(root);
  await p.waitForSelector('#btnHome[aria-current=page]',{state:'attached'});
  await p.evaluate(()=>{
    document.body.style.minHeight='300vh';
    window.scrollTo(0,175);
    document.getElementById('btnDownloads').click();
  });
  const measure=()=>p.evaluate(()=>{
    const box=document.querySelector('#downloadsModal .modal-box'), list=document.getElementById('dlList');
    const bounds=el=>{
      const {x,y,width,height}=el.getBoundingClientRect();
      return [x,y,width,height].map(Math.round);
    };
    return {box:bounds(box),title:bounds(box.querySelector('h3')),list:bounds(list),
      actions:bounds(box.querySelector('.modal-actions')),close:bounds(document.getElementById('btnDlClose')),
      inside:list.clientWidth,outerScroll:box.scrollTop,pageScroll:window.scrollY};
  });
  const loading=await measure();
  assert.equal(loading.pageScroll,175);
  gate.resolve();
  const buttons=p.locator('#dlList .dl-date');
  await buttons.first().waitFor();
  const full=await measure();
  const list=p.locator('#dlList');
  rows=tasks.map((task,i)=>i<10?{...task,status:'running'}:i<20?{...task,status:'paused'}:task);
  await p.click('#btnDlRefresh');
  await p.locator('#dlDirHint').getByText(/10 个进行中/).waitFor();
  assert.deepEqual(await measure(),full,'进度和需处理数量变化不应影响布局');
  rows=tasks;
  await p.click('#btnDlRefresh');
  await list.locator('.dlbadge.done').first().waitFor();
  await buttons.first().click();
  await p.mouse.move(width/2,height/2);
  await p.mouse.wheel(0,400);
  await p.waitForTimeout(100);
  const folded=await measure();
  console.log(width,height,'loading/expanded/folded',loading.box,full.box,folded.box);
  assert.deepEqual(folded,full,'日期折叠不应移动弹窗、列表、底栏或背景');
  assert.deepEqual(loading,full,'首批任务到达时布局保持不变');
  assert(full.box[1]>=0&&full.box[1]+full.box[3]<=height && full.list[3]>=70);
  await buttons.last().click();
  assert.deepEqual(await measure(),full);
  const more=list.locator('.dl-more').first();
  await more.click();
  assert.deepEqual(await measure(),full);
  await list.locator('dialog[open]').getByRole('button',{name:'关闭'}).click();
  await list.evaluate(el=>el.scrollTop=el.scrollHeight);
  assert(await list.evaluate(el=>el.scrollTop>0));
  assert.deepEqual(await measure(),full);
  await p.locator('#dlDirHint .dl-expand').click();
  assert.deepEqual(await measure(),full);
  await p.locator('#dlDirHint .dl-expand').click();
  assert.deepEqual(await measure(),full);
  rows=[];
  await p.click('#btnDlRefresh');
  await list.locator('.srcloading').waitFor();
  assert.deepEqual(await measure(),full,'空列表不应让弹窗缩小');
  await p.click('#btnDlClose');
  await p.close();
}
try {
  for (const [w,h] of [[1280,900],[768,820],[390,844],[320,568],[844,390],[568,320]]) await verify(w,h);
}finally{await browser.close();}
