// 仅在合成临时库中验证，不能给脚本传入站点地址。
import {chromium,webkit} from 'playwright-core';
import assert from 'node:assert/strict';
import {readFile,readdir} from 'node:fs/promises';
import {localQualityFixture} from './quality-fixture.mjs';

const {base,dir,db,close,input}=await localQualityFixture({consecutive:true,seasonLayout:true});
const saved=await readFile(input);
const engine=process.argv.includes('--webkit')?webkit:chromium;
const browser=await engine.launch(engine===chromium?{channel:'chrome'}:{});
const errors=[],sent=[];
let page;
try{
  page=await browser.newPage({viewport:{width:390,height:844},isMobile:true,hasTouch:true,serviceWorkers:'block'});
  page.setDefaultTimeout(7000);
  page.on('pageerror',err=>errors.push(err.message));
  await page.route('**/*',r=>{
    const url=new URL(r.request().url());
    if(url.origin!==base){if(!['data:','blob:'].includes(url.protocol))errors.push('站外请求');return r.abort();}
    if(['/api/home','/api/taste','/api/inbox','/api/alerts','/api/subscriptions','/api/offline/upcoming'].includes(url.pathname))
      return r.fulfill({json:{items:[]}});
    if(r.request().headers()['x-owner-token'])sent.push(url.pathname);
    return r.continue();
  });
  const b=name=>page.getByRole('button',{name,exact:true});
  const go=async()=>{
    await page.goto(base+'/?token=test-only#offline');
    await page.locator('.of-space').waitFor();
  };
  const show=async()=>{
    await page.locator('.of-space').click();
    await b('回收区').click();
  };
  const confirmButton=page.locator('.of-dialog button').filter({hasText:'确认移入回收区'});
  const panel=page.locator('.of-dialog');
  const check=async()=>{
    assert.equal(await panel.evaluate(e=>e.scrollWidth>e.clientWidth+1),false);
    assert.equal(await panel.evaluate(e=>e.querySelector('.of-panel').scrollWidth>e.querySelector('.of-panel').clientWidth+1),false);
    assert.equal(await panel.evaluate(e=>[...e.querySelectorAll('.ak-recycle button')].filter(b=>b.offsetHeight>0).some(b=>b.getBoundingClientRect().height<43.5)),false);
  };
  await go();await show();
  await b('启用回收').click();
  await page.getByLabel('核验站点所有者').fill('test-only');await check();
  await b('保存回收设置').click();await page.getByText('回收设置已保存').waitFor();
  assert.deepEqual(sent,['/api/recycle/settings']);
  await b('回收设置').click();
  await page.getByLabel('到期自动永久释放').check();
  page.once('dialog',d=>d.dismiss());
  await b('保存回收设置').click();
  assert.equal(db.prepare('SELECT automatic FROM offline_recycle_volumes').get().automatic,0);
  console.log('PASS 独立所有者核验与到期自动释放默认关闭，拒绝二次确认保留原规则');
  await page.keyboard.press('Escape');await panel.waitFor({state:'hidden'});
  await go();
  await page.locator('.of-name').first().click();
  await page.getByText('文件管理',{exact:true}).first().click();
  await b('删除本季').click();await confirmButton.waitFor();
  assert.match(await panel.innerText(),/不释放空间/);assert.doesNotMatch(await panel.innerText(),/无法撤销|预计释放/);
  await confirmButton.click();
  await panel.waitFor({state:'hidden'});
  assert.equal((await readdir(dir)).filter(v=>v.endsWith('.mp4')).length,0);
  await page.locator('.of-space').waitFor();
  assert.equal(await page.locator('.of-grid .of-card').count(),0);
  await show();await b('恢复').waitFor();
  for(const width of [360,390,768,1024,1440]){
    await page.setViewportSize({width,height:840});
    await check();
    await page.evaluate(()=>document.documentElement.style.fontSize='200%');
    await check();await page.evaluate(()=>document.documentElement.style.fontSize='');
    if(process.env.AIKAN_TEST_EVIDENCE&&[390,1024].includes(width))
      await page.screenshot({path:process.env.AIKAN_TEST_EVIDENCE+'/m7-c03-'+engine.name()+'-'+width+'.png'});
  }
  console.log('PASS 360/390/768/1024/1440 回收列表与 200% 字号，整季已从本地观看消失');
  await b('恢复').click();await b('确认恢复视频').waitFor();
  await panel.locator('summary').first().click();
  await panel.getByText('S01E01.mp4',{exact:true}).waitFor();
  await b('确认恢复视频').click();
  await panel.waitFor({state:'hidden'});
  assert.equal((await readdir(dir)).filter(v=>v.endsWith('.mp4')).length,3);
  assert.deepEqual(await readFile(input),saved);
  assert.equal(db.prepare('SELECT state FROM offline_recycle_records').get().state,'restored');
  await go();await page.locator('.of-cover').first().click();
  await page.waitForFunction(()=>document.getElementById('video').currentTime>0);
  console.log('PASS 恢复单集文件、合并原片字节一致且可实播');
  assert.deepEqual(errors,[]);
}finally{await browser.close();await close();}
