// 仅在回环地址使用隔离片库，确认动作不接触实际服务。
import {chromium,webkit} from 'playwright-core';
import {readFile,readdir} from 'node:fs/promises';
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {createServer} from '../http.mjs';
import {fixture,key} from './field-editor-fixture.mjs';
const engine=process.argv.includes('--webkit')?webkit:chromium;
const app=await fixture(),errors=[],sent=[];
const webDir=fileURLToPath(new URL('../../web/',import.meta.url));
const sources={activeId:'hongguo',list:()=>({active:'hongguo',sources:[{id:'hongguo',name:'红果短剧'}]})};
const server=createServer({webDir,offline:app.offline,downloads:app.downloads,sources,token:'synthetic-owner',version:'2.4.0'});
let browser;
try{
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const base='http://127.0.0.1:'+server.address().port;
  browser=await engine.launch(engine===chromium?{channel:'chrome'}:{});
  const page=await browser.newPage({viewport:{width:390,height:844},serviceWorkers:'block',isMobile:true,hasTouch:true});
  page.setDefaultTimeout(9000);
  page.on('pageerror',e=>errors.push(e.message));
  await page.route('**/*',r=>{
    const url=new URL(r.request().url());
    if(url.origin!==base){if(!['data:','blob:'].includes(url.protocol))errors.push('站外请求');return r.abort();}
    if(['/api/home','/api/taste','/api/inbox','/api/alerts','/api/subscriptions','/api/offline/upcoming'].includes(url.pathname))
      return r.fulfill({json:{items:[]}});
    if(r.request().headers()['x-owner-token'])sent.push(url.pathname);
    return r.continue();
  });
  const b=name=>page.getByRole('button',{name,exact:true});
  await page.goto(base+'/?token=synthetic-owner#offline');
  await page.locator('.of-name').first().click();
  await page.getByText('文件管理',{exact:true}).first().click();
  await b('分集 NFO').click();
  const panel=page.locator('.of-dialog'),task=app.current();
  await b('确认生成 1 份').waitFor();
  const before=await readdir(task.dir);
  await panel.getByText('预览内容',{exact:true}).click();
  const text=await panel.locator('pre').textContent();
  assert.match(text,/<episodedetails>/);
  await panel.getByText('预览内容',{exact:true}).click();
  for(const width of [360,390,768,1024,1440]){
    await page.setViewportSize({width,height:840});
    for(const size of ['200%','']){
      await page.evaluate(s=>document.documentElement.style.fontSize=s,size);
      assert.equal(await panel.evaluate(e=>e.scrollWidth>e.clientWidth+1),false);
      assert.equal(await panel.evaluate(e=>e.querySelector('.of-panel').scrollWidth>e.querySelector('.of-panel').clientWidth+1),false);
      assert.equal(await panel.evaluate(e=>[...e.querySelectorAll('.ak-ep-nfo button,.ak-ep-nfo summary')].filter(b=>b.offsetHeight>0).some(b=>b.getBoundingClientRect().height<43.5)),false);
    }
    if(process.env.AIKAN_TEST_EVIDENCE&&[390,1024].includes(width))
      await page.screenshot({path:process.env.AIKAN_TEST_EVIDENCE+'/m7-c08-nfo-'+engine.name()+'-'+width+'.png'});
  }
  assert.deepEqual(await readdir(task.dir),before);
  console.log('PASS 只读预览、5 种宽度、200% 字号与按钮区域');
  await b('开启自动生成').click();
  await page.getByLabel('核验站点所有者').fill('synthetic-owner');
  await b('确认开启').click();
  await b('关闭自动生成').waitFor();
  assert.deepEqual(sent,['/api/offline/episodenfopolicy']);
  assert.deepEqual(await readdir(task.dir),before);
  await b('确认生成 1 份').click();await panel.getByText(/已生成并核对 1 份/).waitFor();
  assert.equal(await b('确认生成 1 份').count(),0);
  const added=(await readdir(task.dir)).filter(x=>!before.includes(x));
  assert.equal(added.length,1);assert.match(added[0],/S01E01[.]nfo$/);
  assert.equal(await readFile(task.dir+'/'+added[0],'utf8'),text);
  assert.deepEqual(errors,[]);
  assert.equal((await app.downloads.localEpisodes(key.source,key.seriesId)).items.length,1);
  console.log('PASS 自动开关单独站点核验，手动确认生成的 XML 与预览完全一致');
}finally{
  await browser?.close();server.closeAllConnections();server.close();await app.clean();
}
