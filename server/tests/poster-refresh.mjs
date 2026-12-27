// 单独运行 node server/tests/poster-refresh.mjs。需要本机 Chrome，可通过 CHROME_PATH 指定路径。
// 所有请求均由本测试拦截，不连接实际下载服务。
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const root = 'http://localhost:18891';
const web = fileURLToPath(new URL('../../web/', import.meta.url));
const browser = await chromium.launch({
  ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: 'chrome' }),
  headless: true
});

async function test(width) {
  const page = await browser.newPage({ viewport: { width, height: 820 }, serviceWorkers: 'block' });
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.clock.install();
  await page.addInitScript(() => localStorage.setItem('hg_token', 'local-test'));
  const task = (id, done = 0) => ({
    id, createdAt: Date.now(), seriesId: id, source: 'hongguo', title: '测试剧 ' + id, cover: root + '/covers/' + id,
    status: done === 10 ? 'done' : done ? 'running' : 'queued',
    episodes: [{ status: done ? 'done' : 'pending' }],
    progress: { done, total: 10, percent: done * 10 }
  });
  let tasks = [task('a'), task('b')];
  let subscribed = 1, failOnce = false,local='dl-test-123456';
  const seen = [];
  await page.route('**/*', route => {
    const { origin, pathname } = new URL(route.request().url());
    if (origin !== root) return route.abort();
    if (pathname === '/api/subscriptions' && failOnce) {
      failOnce=false;
      return route.fulfill({status:503,json:{code:'TIMEOUT',error:'请求超时，请稍后重试'}});
    }
    if (pathname === '/api/downloads' && new URL(route.request().url()).searchParams.get('view')==='groups') {
      return route.fulfill({json:{tasks:[
        {...task('s'),source:'huangtao',id:'dl-other-654321',localCover:'/api/offline/poster/dl-other-654321'},
        {...task('s'),id:local,localCover:'/api/offline/poster/'+local}
      ]}});
    }
    if (pathname.startsWith('/covers/') || pathname.startsWith('/api/offline/poster/')) {
      seen.push(pathname);
      if(pathname.endsWith('/dl-gone-123456'))return route.fulfill({status:404,body:''});
      return route.fulfill({
        contentType: 'image/svg+xml',
        body: '<svg xmlns="http://www.w3.org/2000/svg" width="12" height="16"><rect width="12" height="16"/></svg>'
      });
    }
    if (pathname.startsWith('/api/') || pathname === '/health') {
      const json = {
        '/health': { ok: true, tokenRequired: true, version: '0.19.2' },
        '/api/sources': { active: 'hongguo', sources: [{ id: 'hongguo', name: '红果短剧' }] },
        '/api/home': { items: [], classes: [] },
        '/api/downloads': { tasks, dir: '/test' },
        '/api/subscriptions': { scope: 'site', writable: true, items: [{
          ...task('s'), status: 'downloading', done: subscribed, total: 10, enabled: true, intervalHours: 6
        }] }
      }[pathname] || {};
      return route.fulfill({ json });
    }
    const path = web + (pathname === '/' ? 'index.html' : pathname.slice(1));
    return existsSync(path) ? route.fulfill({ path }) : route.abort();
  });
  const menu = id => page.click(id);
  async function watch(selector) {
    const cover = page.locator(selector).first();
    await cover.evaluate(img => img.decode());
    const original = await cover.elementHandle();
    await original.evaluate(img => {
      img.srcWrites = 0;
      new MutationObserver(records => { img.srcWrites += records.length; })
        .observe(img, { attributeFilter: ['src'] });
    });
    return async (index = 0) => {
      const same = await page.locator(selector).nth(index).evaluate((img, first) => img === first, original);
      assert.ok(same, selector + ' 刷新时替换了原海报');
      assert.equal(await original.evaluate(img => img.srcWrites), 0, selector + ' 重复写入图片地址');
    };
  }
  await page.goto(root);
  await menu('#btnMenuHistory');
  await page.click('#btnDownloads');
  const check = await watch('#dlList img');
  for (const n of [1, 2]) {
    tasks[0] = task('a', n);
    await page.clock.fastForward(2000);
    await page.locator('#dlList .dlmeta').filter({ hasText: n + '/10 集' }).first().waitFor();
    assert.equal(await page.locator('#dlList .histfill').first().evaluate(el => el.style.width), n * 10 + '%');
    await check();
  }
  tasks = [task('c'), task('b'), task('a', 10)];
  await page.click('#btnDlRefresh');
  await page.locator('#dlList .dlrow').nth(2).locator('.dlbadge.done').waitFor();
  await check(2);
  tasks = [task('a', 10)];
  await page.click('#btnDlRefresh');
  await page.waitForFunction(() => document.querySelectorAll('#dlList .dlrow').length === 1);
  await check();
  await page.click('#btnDlClose');
  await page.click('#navSubs');
  await page.waitForFunction(() => document.querySelector('#subsList img')?.src.includes('/api/offline/poster/'));
  const checkSub = await watch('#subsList img');
  assert.equal(new URL(await page.locator('#subsList img').first().getAttribute('src'),root).pathname,'/api/offline/poster/'+local);
  assert(!seen.includes('/covers/s'));
  subscribed = 2;
  await page.clock.fastForward(8000);
  // 手机仅显示文字进度，原生进度条仍保留当前值。
  await page.locator('#subsList progress[value="2"]').waitFor({state:'attached'});
  await checkSub();
  subscribed = 3;
  await page.click('#subsRefresh');
  await page.locator('#subsList progress[value="3"]').waitFor({state:'attached'});
  await checkSub();
  failOnce=true;
  await page.click('#subsRefresh');
  await page.locator('#subsMsg').filter({hasText:'保留上次结果'}).waitFor();
  await checkSub();
  subscribed=4;
  await page.clock.fastForward(3000);
  await page.locator('#subsList progress[value="4"]').waitFor({state:'attached'});
  assert.equal(await page.locator('#subsMsg').textContent(),'');
  await checkSub();
  local='dl-gone-123456';
  await page.click('#subsRefresh');
  await page.waitForFunction(()=>document.querySelector('#subsList img').src.endsWith('/covers/s'));
  assert(seen.includes('/api/offline/poster/'+local));
  assert.deepEqual(errors, []);
  await page.close();
  console.log('PASS ' + width + 'px 下载与订阅刷新、任务重排、状态变化和海报复用');
}

try { await Promise.all([test(390), test(1120)]); }
finally { await browser.close(); }
