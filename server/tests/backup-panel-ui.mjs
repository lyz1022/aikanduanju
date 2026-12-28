// 只在回环地址启动临时服务，使用独立 SQLite 和合成目录，拦截其他站点。
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {chromium,webkit} from 'playwright-core';
import {createServer} from '../http.mjs';
import {createBackups} from '../backup.mjs';
import {createRestore} from '../restore-preview.mjs';
import {setup} from './backup-fixture.mjs';

const cleanup=[],f=setup({after:fn=>cleanup.push(fn)});
const backups=createBackups(f.ctx);
const restore=createRestore({...f.ctx,api:backups});
const point=await backups.run();
const engine=process.argv.includes('--webkit')?webkit:chromium;
const errors=[],calls=[];
const webDir=fileURLToPath(new URL('../../web/',import.meta.url));
const sources={activeId:'hongguo',list:()=>({sources:[]})};
const server=createServer({webDir,backups,restore,sources,token:'synthetic-owner',siteAccess:{enabled:false},version:'2.4.0'});
let browser;
try{
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const base='http://127.0.0.1:'+server.address().port;
  browser=await engine.launch(engine===chromium?{channel:'chrome'}:{});
  const warnings=new Map([[360,['disk',/备份盘可用空间不足/]],[390,['limit',/超过备份容量上限/]],[768,['quota',/配额已用尽/]]]);
  for(const [width,height] of [[360,800],[390,844],[768,1024],[1024,768],[1440,900]]){
    const page=await browser.newPage({viewport:{width,height},serviceWorkers:'block',hasTouch:width<1000,colorScheme:width===390?'dark':'light'});
    page.setDefaultTimeout(9000);
    page.on('pageerror',e=>errors.push(e.message));
    await page.route('**/*',async route=>{
      const req=route.request(),{origin,pathname}=new URL(req.url());
      if(origin!==base){errors.push('unexpected-host');return route.abort();}
      if(pathname.startsWith('/api/backups')){
        if(req.headers()['x-owner-token']!=='synthetic-owner')errors.push('missing-owner-auth');
        calls.push(pathname);
        if(pathname==='/api/backups'&&warnings.has(width)){
          const response=await route.fetch();
          return route.fulfill({response,json:{...await response.json(),alert:true,spaceCause:warnings.get(width)[0]}});
        }
        return route.continue();
      }
      if(req.headers()['x-owner-token'])errors.push('leaked-owner-auth');
      if(pathname.startsWith('/api/'))return route.fulfill({json:{
        '/api/sources':{active:'hongguo',sources:[{id:'hongguo',name:'合成测试'}]},
        '/api/home':{items:[],classes:[]},'/api/family':{enabled:false}
      }[pathname]||{items:[]}});
      return route.continue();
    });
    await page.goto(base+'/?debug=1');
    await page.waitForFunction(()=>window.__hg?.state.managementEnabled===true);
    await page.locator('#btnSettings').evaluate(el=>el.click());
    await page.click('#backupOpen');
    await page.fill('#backupProof','synthetic-owner');
    await page.keyboard.press('Enter');
    await page.locator('#backupList li').first().waitFor();
    if(warnings.has(width))assert.match(await page.locator('#backupStatus').innerText(),warnings.get(width)[1]);
    const before=calls.length;
    await page.locator('#backupGuide summary').click();
    const guide=await page.locator('#backupGuide').innerText();
    assert.match(guide,/分季|单季/);
    assert.match(guide,/整库/);
    assert.match(guide,/视频|原片/);
    assert.equal(before,calls.length);
    assert.equal(await page.locator('#backupList button').count(),0,'未配置主管理员入口时仅展示记录');
    const panel=page.locator('#backupSettings');
    assert.match(await panel.innerText(),/日备/);
    assert.doesNotMatch(await panel.innerText(),/must-not-appear|pass-hash|synthetic-owner|private-user|\/Users|\/shorts/);
    assert.equal(await page.inputValue('#backupProof'),'');
    for(const size of [100,200]){
      if(size===200)await panel.evaluate(el=>{
        const nodes=[el,...el.querySelectorAll('*')],sizes=nodes.map(e=>parseFloat(getComputedStyle(e).fontSize));
        nodes.forEach((n,i)=>n.style.setProperty('font-size',sizes[i]*2+'px','important'));
      });
      const shape=await panel.evaluate(el=>({overflow:el.scrollWidth-el.clientWidth,
        min:Math.min(...[...el.querySelectorAll('button')].filter(b=>b.offsetWidth).map(b=>Math.min(b.offsetWidth,b.offsetHeight)))}));
      assert.ok(shape.overflow<=1&&shape.min>=44,JSON.stringify({width,size,shape}));
    }
    if(width===1440){
      await page.fill('#backupKeep','5');
      await page.locator('#backupRules button').click();
      await page.waitForFunction(()=>!document.querySelector('#backupKeep').disabled);
      assert.equal((await backups.status()).policy.keep,5);
      page.once('dialog',dialog=>dialog.dismiss());
      await page.click('#backupRun');
      assert.equal((await backups.status()).points[0].id,point.id);
    }
    await page.locator('#backupOpen').focus();
    await page.keyboard.press('Enter');
    assert.equal(await page.locator('#backupBody').isVisible(),false);
    assert.equal(await page.locator('#backupGuide').evaluate(e=>e.open),false);
    assert.equal(await page.locator('#backupList').innerText(),'');
    assert.equal(await page.evaluate(()=>JSON.stringify(localStorage).includes('synthetic-owner')),false);
    await page.close();
    console.log(engine.name(),browser.version(),width,height,'验证、仅看记录、200% 文字和键盘收起通过');
  }
  assert.ok(!calls.some(p=>/preview|maintenance/.test(p)));
  assert.ok(!calls.some(p=>/apply|run|release/.test(p)));
  assert.deepEqual(errors,[]);
}finally{
  await browser?.close();
  server.closeAllConnections();server.close();
  await backups.stop();
  for(const fn of cleanup.reverse())fn();
}
