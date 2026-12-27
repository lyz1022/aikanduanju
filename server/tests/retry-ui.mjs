// node server/tests/retry-ui.mjs。仅使用 Chrome 中的本地模拟接口。
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const root = 'http://localhost:18891';
const web = fileURLToPath(new URL('../../web/', import.meta.url));
const browser = await chromium.launch({
  ...(process.env.CHROME_PATH ? {executablePath:process.env.CHROME_PATH} : {channel:'chrome'}),
  headless:true,
});

async function check(width) {
  const page = await browser.newPage({viewport:{width,height:820},serviceWorkers:'block'});
  page.setDefaultTimeout(5000);
  const calls = [], errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.clock.install();
  await page.addInitScript(() => localStorage.setItem('hg_token','local-test'));
  const done = {name:'第 1 集',index:0,epId:'first',status:'done'};
  const failed = {name:'第 5 集',index:3,epId:'fifth',status:'failed',error:'视频暂时无法转换'};
  const recovered = {name:'第 7 集',index:5,epId:'seventh',status:'failed',recovered:true};
  const task = {
    createdAt:Date.now(),title:'测试剧第五季',id:'original',seriesId:'series',source:'hongguo',
    episodes:[done,failed,recovered],status:'done',subscription:true,error:'2 集下载失败（可重试）',
    progress:{total:3,done:1,failed:2,recovered:1,percent:100},
  };
  const history = {...task,id:'history',episodes:[failed],status:'failed',progress:{done:0,total:1,failed:1}};
  const tasks = [history,task];
  await page.route('**/*',route => {
    const r=route.request(), {origin,pathname}=new URL(r.url());
    if (origin !== root) return route.abort();
    if (pathname.endsWith('/metadata-retry')) {
      calls.push([pathname,r.postDataJSON(),r.method()]);
      task.mediaStatus={state:'processing'};
      return route.fulfill({json:{ok:true}});
    }
    if (pathname.endsWith('/retry')) {
      calls.push([pathname,r.postDataJSON()]);
      return route.fulfill({json:{ok:true}});
    }
    if (pathname.startsWith('/api/') || pathname==='/health') {
      const json = {
        '/health': {ok:true,tokenRequired:true,version:'0.19.2'},
        '/api/sources': {active:'hongguo',sources:[{id:'hongguo',name:'红果短剧'}]},
        '/api/downloads': {tasks,dir:'/test'},
        '/api/home': {items:[],classes:[]},
      }[pathname] || {};
      return route.fulfill({json});
    }
    const path=web+(pathname==='/'?'index.html':pathname.slice(1));
    return existsSync(path) ? route.fulfill({path}) : route.abort();
  });
  await page.goto(root);
  await page.click('#btnMenuHistory');
  await page.click('#btnDownloads');
  const row=page.locator('[data-row-key="original"]');
  const previous=page.locator('[data-row-key="history"]');
  await row.getByText('部分失败').waitFor();
  assert.match(await row.locator('.dlmeta').textContent(),/2\/3 集.*其他任务已补 1 集.*失败 1/);
  assert.doesNotMatch(await row.textContent(),/2 集下载失败/);
  assert.equal(await row.locator('.retry-item').count(),1);
  assert.equal(await previous.locator('.dlbadge').textContent(),'重试记录');
  await previous.getByText('查看原任务').click();
  const retry=row.getByRole('button',{name:'重试第 5 集'});
  await retry.waitFor();
  assert.match(await row.locator('.retry-item').textContent(),/视频暂时无法转换/);
  assert.equal(await row.evaluate(el=>el.scrollWidth<=el.clientWidth+1),true);
  const img=await row.locator('img').elementHandle();
  await Promise.all([page.waitForResponse(r=>new URL(r.url()).pathname==='/api/downloads'),page.clock.fastForward(2000)]);
  await Promise.all([page.waitForResponse(r=>r.url().endsWith('/retry')),retry.click()]);
  await row.getByText('重试失败集').click();
  await page.waitForFunction(()=>document.querySelector('[data-row-key="original"] .dlacts .btn').disabled===false);
  assert.deepEqual(calls,[['/api/downloads/original/retry',{index:3}],['/api/downloads/original/retry',{}]]);
  task.mediaStatus={state:'failed',message:'海报暂时不可用',missing:['海报','本地档案'],attempts:3};
  await page.click('#btnDlRefresh');
  await row.locator('.dl-more').click();
  await row.locator('.dl-secondary').getByText('重试资料').waitFor();
  assert.equal(await row.locator('.dlbadge').textContent(),'部分失败');
  assert.equal(await row.locator('.dlacts').getByText('重试失败集').count(),1);
  assert.match(await row.locator('.dl-more-panel').innerText(),/缺少海报、本地档案.*海报暂时不可用.*已重试 3 次/);
  await page.keyboard.press('Escape');
  delete task.mediaStatus;
  tasks.push({...task,id:'other',status:'queued',episodes:[],progress:{}});
  await page.click('#btnDlRefresh');
  await page.locator('[data-row-key="other"]').waitFor();
  await row.locator('.dl-more').click();
  assert(await retry.isDisabled());
  await page.keyboard.press('Escape');
  assert(await row.getByText('重试失败集').isDisabled());
  tasks.pop();
  failed.recovered=true;
  task.progress.recovered=2;
  history.progress.recovered=1;
  await page.click('#btnDlRefresh');
  await row.getByText('已补齐').waitFor();
  assert.equal(await previous.locator('.dlbadge').textContent(),'已补齐');
  assert.equal(await row.getByText('重试失败集').count(),0);
  task.mediaStatus={state:'pending',missing:['本地档案'],nextRetryAt:Date.now()+60000,attempts:0};
  await page.clock.fastForward(2000);
  await row.getByText('视频已完成 · 资料待补齐').waitFor();
  assert.match(await row.locator('.dl-more-panel').innerText(),/缺少本地档案.*自动重试时间.*不会重新下载视频/);
  assert.equal(await row.evaluate(el=>el.scrollWidth<=el.clientWidth+1),true);
  const metadata=row.locator('.dlacts').getByText('重试资料');
  await metadata.click();
  await row.getByText('正在整理媒体资料').waitFor();
  assert.equal(await row.getByText('重试资料').count(),0);
  assert.equal(await row.locator('.dl-secondary').getByText('隐藏记录',{exact:true}).count(),0);
  assert.deepEqual(calls.slice(2),[['/api/downloads/original/metadata-retry',{},'POST']]);
  task.mediaStatus={state:'failed',missing:['海报'],attempts:3};
  await page.clock.fastForward(2000);
  await row.getByText('媒体资料补齐失败').waitFor();
  assert(await metadata.isEnabled());
  task.mediaStatus={state:'complete'};
  await page.clock.fastForward(2000);
  await row.getByText('已补齐',{exact:true}).waitFor();
  assert.equal(await row.getByText('重试资料').count(),0);
  assert.doesNotMatch(await row.innerText(),/缺少海报|自动重试时间|播放/);
  task.status='running';
  task.episodes=[done];
  task.progress={done:1,total:1,percent:100};
  task.mediaStatus={state:'processing'};
  await page.clock.fastForward(2000);
  await row.locator('.dlbadge.media-processing').waitFor();
  assert.equal(await row.locator('.dlbadge').innerText(),'正在整理媒体资料');
  assert.doesNotMatch(await row.innerText(),/下载中|暂停|取消下载/);
  task.status='done';
  task.mediaStatus={state:'complete'};
  await page.clock.fastForward(2000);
  await row.getByText('已完成',{exact:true}).waitFor();
  assert(await row.locator('img').evaluate((node,original)=>node===original,img));
  assert.deepEqual(errors,[]);
  await page.close();
  console.log('PASS',width,'部分失败、补齐状态、单集和批量重试、同季互斥、媒体资料独立重试、轮询保留展开');
}
try { await Promise.all([check(320),check(390),check(1120)]); }
finally { await browser.close(); }
