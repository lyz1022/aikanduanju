// node server/tests/offline-tasks-ui.mjs。真实网页、模拟 HTTP；不会连接部署服务。
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {chromium} from 'playwright-core';
const site='http://localhost:18891';
const web=fileURLToPath(new URL('../../web/',import.meta.url));
const browser=await chromium.launch({channel:'chrome',headless:true});
async function test(width) {
  const page=await browser.newPage({viewport:{width,height:820},serviceWorkers:'block'});
  const errors=[],posts=[];
  page.on('pageerror',e=>errors.push(e.message));
  await page.addInitScript(()=>localStorage.setItem('hg_token','test-only'));
  page.setDefaultTimeout(4000);
  const task=(id,status,age,n)=>{
    const date=new Date();
    date.setDate(date.getDate()-age);
    return {source:'hongguo',seriesId:id,id,library:{season:n,groupId:'a'},title:'九恶妃每日一问，陛下驾崩了吗？',
      status,createdAt:date.getTime(),progress:{done:1,total:1,percent:100},cover:'',
      episodes:[{status:'done',index:0,epId:'1',file:'/api/downloads/'+id+'/episodes/0'}]};
  };
  const tasks=[task('a','running',0,3),task('b','done',1,2),task('c','done',3,1)];
  const items=tasks.map(t=>({...t,groupId:'a',season:t.library.season,bytes:100,total:1,
    episodes:[{status:'ready',number:1,id:'1',index:0,file:t.episodes[0].file}]}));
  await page.route('**/*',route=>{
    const req=route.request();
    const {origin,pathname}=new URL(req.url());
    if (origin!==site) return route.abort();
    if (pathname.startsWith('/api/')||pathname==='/health'){
      if (req.method()!=='GET') {
        posts.push([pathname,req.method()]);
        if(pathname.endsWith('/pause'))tasks[0].status='paused';
        if(pathname.endsWith('/resume'))tasks[0].status='running';
        if(pathname.endsWith('/hide'))tasks.splice(1,1);
      }
      const json={
        '/health':{ok:true,tokenRequired:true,version:'0.19.2'},
        '/api/sources':{active:'hongguo',sources:[{id:'hongguo',name:'红果短剧'}]},
        '/api/home':{items:[],classes:[]},
        '/api/downloads':{tasks},'/api/offline':{items,storage:{},canManage:true}
      }[pathname]||{ok:true};
      return route.fulfill({json});
    }
    const path=web+(pathname==='/'?'index.html':pathname.slice(1));
    return existsSync(path)?route.fulfill({path}):route.abort();
  });
  await page.goto(site);
  assert.equal(await page.locator('#btnOffline').innerText(),'本地观看');
  const open=async()=>{await page.click('#btnMenuHistory');await page.click('#btnDownloads');};
  await open();
  const list=page.locator('#dlList');
  await list.locator('.dlrow').first().waitFor();
  assert.equal(await list.locator('.dlrow').count(),1);
  assert.equal(await list.locator('.dl-date').nth(1).getAttribute('aria-expanded'),'false');
  assert.equal(await list.locator('.dl-date').last().getAttribute('aria-expanded'),'false');
  assert.equal(await list.getByRole('button',{name:/播放/}).count(),0);
  await list.getByText('暂停',{exact:true}).click();
  await list.getByText('继续',{exact:true}).click();
  await list.getByText('下载中',{exact:true}).waitFor();
  await list.locator('.dl-date').last().click();
  assert.equal(await list.locator('.dlrow:visible').count(),2);
  await list.locator('[data-row-key="c"] .histcover').click();
  const detail=page.locator('#offlinePage section.of-detail');
  await detail.waitFor();
  assert.equal(await page.locator('.of-dialog[open]').count(),0);
  assert.match(await detail.locator('.of-media').innerText(),/第 1 季/);
  await detail.getByRole('button',{name:'第 2 季',exact:true}).click();
  await detail.getByRole('button',{name:'文件管理',exact:true}).click();
  await page.reload();
  await detail.waitFor();
  assert.match(await detail.locator('.of-media').innerText(),/第 2 季/);
  assert.equal(await detail.getByRole('button',{name:'文件管理',exact:true}).getAttribute('aria-pressed'),'true');
  await detail.getByRole('button',{name:'返回本地观看'}).click();
  await page.locator('#offlinePage .of-grid').waitFor();
  await open();
  await list.locator('.dl-date').nth(1).click();
  await list.locator('[data-row-key="b"] .dl-more').click();
  page.once('dialog',d=>d.accept());
  await list.getByRole('button',{name:'隐藏记录'}).click();
  await page.waitForFunction(()=>!document.querySelector('[data-row-key="b"]'));
  assert.deepEqual(posts.filter(([u])=>u.startsWith('/api/downloads')),[
    ['/api/downloads/a/pause','POST'],['/api/downloads/a/resume','POST'],['/api/downloads/b/hide','POST']]);
  await page.click('#btnDlClose');
  assert.equal(await page.locator('#offlinePage article').count(),1);
  // 下载任务跳转及旧详情链接均不能绕过默认的本地观看隐藏状态。
  const hidden={...task('secret','done',0,1),title:'测试隐藏剧',source:'huangguo',library:{groupId:'hidden',season:1}};
  tasks.push(hidden);
  items.push({...hidden,groupId:'hidden',season:1,bytes:200,total:1,episodes:[{status:'ready',number:1,id:'1',index:0,file:'/local/hidden'}]});
  const toggle=page.locator('#offlinePage .of-visibility');
  assert.equal(await toggle.count(),0);
  await open();
  await list.locator('[data-row-key="a"]').waitFor();
  assert.equal(await list.locator('[data-row-key="secret"]').count(),0);
  assert.doesNotMatch(await list.innerText(),/测试隐藏剧/);
  await page.click('#btnDlClose');
  await page.goto(site+'/?test=closed#offline/detail?source=huangguo&seriesId=secret&tab=files&start=0');
  await page.locator('#offlinePage .of-grid').waitFor();
  assert.equal(await detail.count(),0);
  assert.equal(await toggle.count(),0);
  assert.doesNotMatch(await page.locator('#offlinePage').innerText(),/测试隐藏剧/);
  // 显式启用后，本地观看仍默认隐藏。任务和旧路由均不得绕过眼睛开关。
  await page.evaluate(()=>localStorage.setItem('hg_adult_enabled_v1','1'));
  await page.goto(site+'/?test=enabled#offline');
  await toggle.waitFor();
  await open();
  await list.locator('[data-row-key="secret"] .histcover').click();
  await toggle.waitFor();
  assert.equal(await toggle.getAttribute('aria-pressed'),'true');
  assert.equal(await detail.count(),0);
  assert.doesNotMatch(await page.locator('#offlinePage').innerText(),/测试隐藏剧/);
  await toggle.click();
  await page.locator('.of-name').filter({hasText:'测试隐藏剧'}).click();
  await detail.waitFor();
  assert.match(await detail.innerText(),/测试隐藏剧/);
  await page.reload();
  await toggle.waitFor();
  assert.equal(await toggle.getAttribute('aria-pressed'),'true');
  assert.equal(await detail.count(),0);
  assert.doesNotMatch(await page.locator('#offlinePage').innerText(),/测试隐藏剧/);
  assert.deepEqual(errors,[]);
  await page.close();
  console.log('offline tasks',width,'OK');
}
try { for(const width of [1120,390,320,768])await test(width); }
finally {await browser.close();}
