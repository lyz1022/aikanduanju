// node server/tests/local-playback.mjs，使用 Chrome 和 FFmpeg。所有接口均在本机拦截。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const web = fileURLToPath(new URL('../../web/', import.meta.url));
const base = 'http://localhost:18891';
const source = 'hongguo';
const series = '1000000000000000001';
const other = '1000000000000000002';
const episodes = [147, 149, 150].map(n => ({ name: '第 ' + n + ' 集', id: '7000000000000000' + n }));
const local = ['/api/downloads/dl-test-abc123/episodes/0', '/api/downloads/dl-test-abc123/episodes/1'];
const online = '/api/media/test.mp4';

function sample() {
  const dir = mkdtempSync(join(tmpdir(), 'aikan-play-'));
  try {
    const file = join(dir, 'sample.mp4');
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=blue:s=64x96:r=10:d=60',
      '-c:v', 'libx264', '-g', '10', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', file]);
    return readFileSync(file);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

const clip = sample();
async function test(browser, width) {
  const page = await browser.newPage({ viewport: { width, height: 820 }, serviceWorkers: 'block' });
  page.setDefaultTimeout(6000);
  const errors = [], plays = [], files = [], lookups = [];
  let unavailable = false;
  page.on('pageerror', e => errors.push(e.message));
  await page.addInitScript(({ source, id, epName }) => {
    localStorage.setItem('hg_token', 'test-only');
    localStorage.setItem('hg_watch_v1', JSON.stringify([
      { source, id, epName, lineIdx: 0, epIdx: 0, pos: 7, dur: 60, at: Date.now() },
      { source, id:'old', episodeId:'old-trial', pos:1, dur:60, at:Date.now() },
      { source, id:'keep', episodeId:'unrelated', pos:1, dur:60, at:Date.now() }
    ]));
  }, { source, id: series, epName: episodes[0].name });
  await page.route('**/*', route => {
    const req = route.request();
    const { origin, pathname, searchParams } = new URL(req.url());
    if (origin !== base) return route.abort();
    const id = searchParams.get('id');
    if (pathname === '/api/offline/removedtrials') {
      const rows=req.postDataJSON().rows;
      assert.deepEqual(rows.map(e=>e.id),['old-trial','unrelated']);
      return route.fulfill({json:{ok:true,indexes:[0]}});
    }
    if (pathname === '/api/downloads/local') {
      lookups.push([searchParams.get('source'), id]);
      // 乱序返回，确保按分集 ID 而非数组位置或显示集号匹配。
      const items = local.map((file, i) => ({ id: episodes[i].id, file, codec: 'h264', quality: '1080p' })).reverse();
      return route.fulfill({ json: { source, id, active: false, items: id === series ? items : [] } });
    }
    if (pathname === '/api/play') {
      plays.push(id);
      return route.fulfill({ json: { type: 'mp4', url: online } });
    }
    if (local.includes(pathname) || pathname === online) {
      if (searchParams.get('at') !== 'test-only') return route.fulfill({ status: 401, body: '' });
      files.push(pathname);
      if (unavailable && local.includes(pathname)) return route.fulfill({ status: 404, body: '' });
      const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers().range || '');
      const start = range ? +range[1] : 0;
      const end = range?.[2] ? Math.min(+range[2], clip.length - 1) : clip.length - 1;
      const headers = { 'accept-ranges': 'bytes', 'cache-control': 'no-store' };
      if (range) headers['content-range'] = 'bytes ' + start + '-' + end + '/' + clip.length;
      return route.fulfill({ status: range ? 206 : 200, headers, contentType: 'video/mp4', body: clip.subarray(start,end+1) });
    }
    if (pathname.startsWith('/api/') || pathname === '/health') {
      const seasons = [series, other].map((sid, i) => ({
        id: sid, season: i+1, playable: true, current: sid === id, episodes: 3, title: '样本 ' + (i+1)
      }));
      const json = {
        '/health': { ok: true, version: '0.19.2', tokenRequired: true },
        '/api/sources': { active: source, sources: [{id: source, name: '红果短剧'}] },
        '/api/home': { items: [], classes: [] },
        '/api/subscriptions': { items: [], writable: true, scope: 'site' },
        '/api/detail': { source, id, title: '测试季 ' + id, builtin: true, seasons, episodes,
          lines: [{ flag: 'hg', name: '线路', episodes }] }
      }[pathname] || {};
      return route.fulfill({ json });
    }
    const file = join(web, pathname === '/' ? 'index.html' : pathname);
    return existsSync(file) ? route.fulfill({ path: file }) : route.abort();
  });

  const playing = (path, seconds = 0) => page.waitForFunction(({ path, seconds }) => {
    const v = document.querySelector('#video');
    return v.currentSrc && new URL(v.currentSrc).pathname === path &&
      !v.error && !v.paused && v.currentTime > seconds && v.videoWidth === 64 && v.videoHeight === 96;
  }, { path, seconds });
  const button = i => page.locator('#dEps .ep-play').nth(i);
  const close = () => page.locator('#btnClosePlayer').click({ force: true });
  try {
    await page.goto(base + '/?source=' + source + '&id=' + series);
    await page.waitForFunction(() => document.querySelectorAll('#dEps .epdl.done').length === 2);
    assert.deepEqual(await page.locator('#dEps .epdl').evaluateAll(list => list.map(b => b.classList.contains('done'))),
      [true, true, false]);
    assert.deepEqual(lookups[0], [source, series]);
    await page.click('#dResume button:first-of-type');
    // 越过后台补问在线画质的时间窗口，不能在本地视频起播后悄悄换成在线流。
    await playing(local[0], 9);
    assert.deepEqual(plays, []);
    await page.locator('#video').evaluate(v => { v.currentTime = v.duration - 0.25; });
    await playing(local[1], 1.5);
    assert.deepEqual(plays, [], '本地续播或自动下一集不应请求在线取流');
    await close();
    await page.locator('#dEps .epdl.done').first().click();
    await playing(local[0]);
    assert.deepEqual(plays, [], '已下载角标应直接播放');
    await page.click('#btnEpisodes');
    await page.locator('#pEpList .downloaded').first().waitFor();
    assert.equal(await page.locator('#pEpList .downloaded').count(), 2);
    await page.click('#btnEpClose');
    await page.click('#btnQuality');
    const quality = page.locator('#btnQuality');
    const current = page.locator('#qualityMenu button[aria-pressed="true"] .qlabel');
    assert.equal(await quality.textContent(), '原画');
    assert.equal(await current.textContent(), '原画');
    const widthBefore = (await quality.boundingBox()).width;
    await page.locator('#qualityMenu button').filter({ hasText: '切换至在线播放' }).click();
    await playing(online);
    assert.equal(plays[0], episodes[0].id);
    await quality.click();
    assert.equal(await current.textContent(), '64P');
    assert.equal(await quality.textContent(), '64P');
    assert.equal(await page.locator('#qualityMenu button[aria-pressed=true]').isDisabled(), true);
    assert.equal((await quality.boundingBox()).width, widthBefore);
    await quality.click();
    await close();
    plays.length = 0;
    await button(2).click();
    await playing(online);
    assert.equal(plays[0], episodes[2].id);
    await close();
    unavailable = true;
    plays.length = files.length = 0;
    await button(1).click();
    await playing(online);
    assert.equal(files[0], local[1]);
    assert.deepEqual(plays, [episodes[1].id], '文件失效仅回退一次且集号不变');
    await close();
    await page.locator('#dSeasons button').last().click();
    await page.locator('#dTitle').filter({ hasText: other }).waitFor();
    await page.waitForFunction(() => document.querySelectorAll('#dEps .epdl.done').length === 0);
    unavailable = false;
    plays.length = files.length = 0;
    await button(0).click();
    await playing(online);
    assert.deepEqual(lookups.at(-1), [source, other]);
    assert.equal(files[0], online, '另一季不能复用上一季的本地分集');
    // 短暂续播、拖到结尾、切换在线和切季都不能覆盖原进度。
    const kept=await page.evaluate(()=>JSON.parse(localStorage.getItem('hg_watch_v1')).map(e=>[e.id,e.pos]));
    assert.deepEqual(kept,[[series,7],['keep',1]]);
    assert.deepEqual(errors, []);
    console.log('PASS ' + width + 'px 本地角标与选集、手动换源、跳号匹配、续播、自动连播、在线集、失效回退与换季隔离');
  } catch (err) {
    console.error({ width, errors, plays, files, lookups });
    throw err;
  } finally { await page.close(); }
}

const browser = await chromium.launch({
  ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: 'chrome' }),
  headless: true, args: ['--mute-audio']
});
try { for (const width of [1120, 390]) await test(browser, width); }
finally { await browser.close(); }
