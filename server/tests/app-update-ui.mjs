// node server/tests/app-update-ui.mjs。使用实际页面、临时片库与合成视频，仅访问本机。
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { localQualityFixture } from './quality-fixture.mjs';

const {base,close,db}=await localQualityFixture();
let browser;
try {
  // 用保留的测试域名还原普通 HTTP 局域网页面，不关闭浏览器安全检查。
  const lan=base.replace('127.0.0.1','aikan-update.test');
  browser=await chromium.launch({
    ...(process.env.CHROME_PATH?{executablePath:process.env.CHROME_PATH}:{channel:'chrome'}),
    args:['--mute-audio','--disable-background-networking','--no-proxy-server',
      '--host-resolver-rules=MAP aikan-update.test 127.0.0.1, EXCLUDE 127.0.0.1, MAP * ~NOTFOUND']
  });
  const health=await (await fetch(base+'/health')).json();
  const errors=[];
  async function open(origin, mobile) {
    const page=await browser.newPage({viewport:{width:mobile?390:1080,height:844},isMobile:mobile,hasTouch:mobile});
    page.on('pageerror',error=>errors.push(error.message));
    page.setDefaultTimeout(6500);
    await page.addInitScript(()=>{
      if(window.top===window)sessionStorage.setItem('test-loads',String(Number(sessionStorage.getItem('test-loads'))+1));
    });
    let version='2.1.17';
    await page.route('**/*',route=>{
      const url=new URL(route.request().url());
      if(url.origin!==origin)return route.abort();
      if(url.pathname==='/health')return route.fulfill({json:{...health,version}});
      return route.continue();
    });
    const loads=()=>page.evaluate(()=>Number(sessionStorage.getItem('test-loads')));
    const ready=async()=>{
      await page.locator('.of-grid .of-cover').first().waitFor();
      await page.waitForFunction(v=>window.__hg?.state.serverVersion===v,version);
      assert.equal(await page.evaluate(()=>localStorage.getItem('hg_token')),'test-only');
    };
    await page.goto(origin+'/?token=test-only&debug=1#offline');
    await ready();
    const notice=page.locator('#swUpdateNotice');
    const offer=async v=>{
      const initial=await loads();
      version=v;
      // 应用限制三秒内只检测一次，回到前台触发真实 /health 版本检查。
      await page.waitForFunction(()=>{
        if (!document.querySelector('#swUpdateNotice').classList.contains('hidden'))return true;
        window.dispatchEvent(new Event('focus'));
        return false;
      },null,{polling:250});
      await notice.waitFor();
      assert.equal(await loads(),initial,'检测到版本变化不应自行刷新');
    };
    const apply=async()=>{
      const initial=await loads();
      const button=page.locator('#swUpdateApply');
      await Promise.all([
        page.waitForEvent('domcontentloaded'),
        mobile?button.tap():button.click()
      ]);
      await ready();
      assert.equal(await page.evaluate(()=>performance.getEntriesByType('navigation')[0].type),'reload');
      await page.evaluate(()=>window.dispatchEvent(new Event('focus')));
      await page.waitForLoadState('networkidle');
      assert.equal(await loads(),initial+1);
      assert.equal(await notice.isVisible(),false,'同一版本不应重复提示');
    };
    return {page,notice,offer,apply,loads};
  }

  const local=await open(lan,true);
  const {page,offer,apply}=local;
  assert.equal(await page.evaluate(()=>'serviceWorker' in navigator),false);
  await offer('2.1.18');
  await apply();
  console.log('普通 HTTP 本地观看，手机触摸立即刷新通过');

  await page.evaluate(()=>document.getElementById('btnDownloads').click());
  await page.locator('#downloadsModal').waitFor();
  await offer('2.1.19');
  await apply();
  console.log('下载弹窗打开时立即刷新通过');

  await page.locator('#btnMobileMenu').tap();
  await page.locator('#mobileProfile[open]').waitFor();
  await offer('2.1.19.1');
  await apply();
  console.log('浏览器原生模态框打开时立即刷新通过');

  await page.locator('.of-grid .of-cover').first().tap();
  await page.waitForFunction(()=>{
    const v=document.getElementById('video');
    return !v.paused && v.currentTime>11;
  },null,{timeout:18000});
  await offer('2.1.20');
  await page.evaluate(()=>document.querySelector('.player-inner').requestFullscreen());
  await page.waitForFunction(()=>!!document.fullscreenElement);
  const pos=await page.locator('#video').evaluate(v=>v.currentTime);
  await apply();
  const history=await page.evaluate(()=>JSON.parse(localStorage.getItem('hg_watch_v1')||'[]'));
  const progress=history.find(item=>item.id==='quality');
  assert(progress?.pos>=pos-0.1 && progress.watchedMs>10000,'刷新保留真实播放进度');
  const saved=db.prepare('SELECT pos FROM offline_seen WHERE user_id=0').get();
  assert(saved?.pos>=pos-0.1,'刷新后本地观看接口也保留最新进度');
  console.log('播放中立即刷新，进度已保留',progress.pos);
  await offer('2.1.21');
  await page.locator('#swUpdateLater').tap();
  await page.evaluate(()=>window.dispatchEvent(new Event('focus')));
  assert.equal(await local.notice.isVisible(),false);
  assert.equal(await local.loads(),5);
  await page.close();

  const secure=await open(base,false);
  await secure.page.waitForFunction(()=>!!navigator.serviceWorker.controller);
  assert.equal(await secure.notice.isVisible(),false,'首次接管应静默');
  await secure.page.evaluate(()=>navigator.serviceWorker.dispatchEvent(new Event('controllerchange')));
  await secure.notice.waitFor();
  assert.equal(await secure.loads(),1);
  await secure.apply();
  assert.deepEqual(errors,[]);
  console.log('本机真实 Service Worker 首次接管静默，模拟换版后桌面点击刷新一次');
} finally {
  await browser?.close();
  await close();
}
