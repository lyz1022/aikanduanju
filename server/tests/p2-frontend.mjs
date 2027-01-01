#!/usr/bin/env node
// P2-13 / P3-1 / P3-2 前端专项回归：用 Node 内置 vm/assert 抽取 web/app.js 的真实函数区块，
// 在轻量 fake DOM / 计时器 / AbortController / fetch 环境里执行行为断言；不启动浏览器、无外部依赖、可重复运行。
// 用法：node server/tests/p2-frontend.mjs [repoRoot]；失败退出非零。
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(process.argv[2] || path.join(__dirname, '..', '..'));
const APP = path.join(ROOT, 'web', 'app.js');
const HTML = path.join(ROOT, 'web', 'index.html');
const SW = path.join(ROOT, 'web', 'sw.js');
const read = (p) => fs.readFileSync(p, 'utf8');
const flush = async (n = 8) => { for (let i = 0; i < n; i += 1) await Promise.resolve(); };

function between(text, start, end) {
  const a = text.indexOf(start);
  if (a < 0) throw new Error('抽取失败，找不到起点: ' + start);
  const b = text.indexOf(end, a + start.length);
  if (b < 0) throw new Error('抽取失败，找不到终点: ' + end);
  return text.slice(a, b);
}
function extractCheckVersion(app) {
  const start = app.indexOf('function checkVersionAndReload()');
  if (start < 0) throw new Error('找不到 checkVersionAndReload');
  const end = app.indexOf('function cur()', start);
  if (end < 0) throw new Error('找不到 checkVersionAndReload 结束边界');
  return app.slice(start, end);
}

function makeClassList(initial = '') {
  const set = new Set(String(initial).split(/\s+/).filter(Boolean));
  return {
    add(...c) { c.forEach((x) => set.add(x)); },
    remove(...c) { c.forEach((x) => set.delete(x)); },
    contains(c) { return set.has(c); },
    toggle(c, force) {
      if (force === undefined) { if (set.has(c)) { set.delete(c); return false; } set.add(c); return true; }
      if (force) set.add(c); else set.delete(c);
      return !!force;
    },
    toString() { return [...set].join(' '); },
  };
}

function makeEl(tag = 'div', classes = '') {
  const listeners = new Map();
  const attrs = new Map();
  const el = {
    tagName: String(tag).toUpperCase(), classList: makeClassList(classes), style: {}, dataset: {},
    textContent: '', value: '', disabled: false, parentNode: null, children: [], _src: '',
    paused: false,
    setAttribute(k, v) { attrs.set(k, String(v)); },
    getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
    removeAttribute(k) { attrs.delete(k); if (k === 'src') el._src = ''; },
    addEventListener(type, fn, opts) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push({ fn, once: !!(opts === true || (opts && opts.once)) });
    },
    removeEventListener(type, fn) {
      const arr = listeners.get(type) || [];
      listeners.set(type, arr.filter((x) => x.fn !== fn));
    },
    dispatch(type, ev = {}) {
      const arr = (listeners.get(type) || []).slice();
      for (const l of arr) {
        if (l.once) el.removeEventListener(type, l.fn);
        l.fn.call(el, Object.assign({ type, target: el, preventDefault() {}, stopPropagation() {} }, ev));
      }
    },
    listenerCount(type) { return (listeners.get(type) || []).length; },
    appendChild(c) { if (c.parentNode) c.parentNode.removeChild(c); c.parentNode = el; el.children.push(c); return c; },
    removeChild(c) { const i = el.children.indexOf(c); if (i >= 0) el.children.splice(i, 1); c.parentNode = null; return c; },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    pause() { el.paused = true; el.pauseCalls = (el.pauseCalls || 0) + 1; },
    load() { el.loadCalls = (el.loadCalls || 0) + 1; },
  };
  Object.defineProperty(el, 'src', { get() { return el._src; }, set(v) { el._src = String(v); }, configurable: true });
  return el;
}

function makeClock(start = 1_000_000) {
  let now = start;
  let nextId = 1;
  const timers = new Map();
  function setTimeoutFn(fn, ms, ...args) {
    const id = nextId++;
    timers.set(id, { id, fn, args, at: now + Math.max(0, Number(ms) || 0) });
    return id;
  }
  function clearTimeoutFn(id) { timers.delete(id); }
  function advance(ms) {
    const end = now + Math.max(0, Number(ms) || 0);
    for (;;) {
      let pick = null;
      for (const [id, t] of timers) {
        if (t.at <= end && (!pick || t.at < pick.t.at || (t.at === pick.t.at && id < pick.id))) pick = { id, t };
      }
      if (!pick) break;
      timers.delete(pick.id);
      now = pick.t.at;
      pick.t.fn(...pick.t.args);
    }
    now = end;
  }
  return {
    setTimeout: setTimeoutFn, clearTimeout: clearTimeoutFn, advance,
    pending: () => timers.size, now: () => now,
  };
}

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function makePrefetchRuntime() {
  const app = read(APP);
  const code = between(app, 'var pipRequest=', 'function pipMethod(') +
    between(app, '// ---- 下一集预取', 'function closePlayer()');
  const clock = makeClock();
  const videos = [];
  const body = makeEl('body');
  const document = {
    body,
    createElement(tag) {
      const el = makeEl(tag);
      if (String(tag).toLowerCase() === 'video') videos.push(el);
      return el;
    },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    addEventListener() {},
  };
  const state = {
    viewSource: 'srcA',
    detail: { id: 'd1', lines: [
      { flag: 'fA', episodes: [{ id: 'e1' }, { id: 'e2' }, { id: 'e3' }] },
      { flag: 'fB', episodes: [{ id: 'e1b' }, { id: 'e2b' }] },
    ] },
    line: 0, epIdx: 0, directMode: false, playToken: 7, rate: 1, playKind: 'native', qualityKey: 'auto',
  };
  const player = makeEl('div', 'player hidden');
  const calls = [];
  const fetchCalls = [];
  let apiImpl = () => Promise.resolve({ url: 'https://cdn.example/next.mp4', type: 'mp4', quality: { options: [] } });
  const ctx = {
    console, Date, Map, Promise, AbortController,
    setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
    state, document, window: {}, navigator: { connection: null },
    $: (id) => (id === 'player' ? player : null),
    api: (p, body, o) => { calls.push({ path: p, body, opts: o }); return apiImpl(p, body, o); },
    authUrl: (u) => u,
    hevcSupported: () => false,
    fetch: (url, init) => { fetchCalls.push({ url, init }); return Promise.reject(new Error('unexpected fetch')); },
  };
  vm.createContext(ctx);
  vm.runInContext(code, ctx, { filename: 'web/app.js#prefetch' });
  return {
    ctx, state, player, body, videos, calls, fetchCalls, clock,
    setApi(fn) { apiImpl = fn; },
    setFetch(fn) { ctx.fetch = (url, init) => { fetchCalls.push({ url, init }); return fn(url, init); }; },
    visible() { player.classList.remove('hidden'); },
    showError() { player.classList.remove('hidden'); },
  };
}

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

// ---------------- P2-13 预取 ----------------
test('P2-13 预取：小窗申请中和播放中保持主视频，退出后允许接管预载节点', () => {
  const { ctx, player, body } = makePrefetchRuntime();
  const current = makeEl('video');
  ctx.$ = id => id === 'video' ? current : id === 'player' ? player : null;
  function handoff(expected) {
    const next = ctx.prefetchEl = makeEl('video');
    const url = '/sample.mp4';
    next.readyState = 2;
    next._next = { key: ctx.episodePlayKey(0, 0), url };
    body.appendChild(next);
    const result = ctx.takeNextVideo(url, false);
    assert.equal(ctx.prefetchEl, null);
    if (expected) assert.equal(result.el, next);
    else {
      assert.equal(result, null);
      assert.equal(next.parentNode, null);
      assert.equal(next.pauseCalls, 1);
    }
  }
  ctx.pipRequest = { video: current };
  handoff(false);
  ctx.pipRequest = null;
  ctx.document.pictureInPictureElement = current;
  handoff(false);
  ctx.document.pictureInPictureElement = null;
  current.webkitPresentationMode = 'picture-in-picture';
  handoff(false);
  current.webkitPresentationMode = 'inline';
  handoff(true);
  assert.equal(current.pauseCalls, undefined);
});

test('P2-13 预取：/api/play 带 AbortSignal，stopPrefetch 取消在途并清 timer，迟到响应不缓存不预热', async () => {
  const rt = makePrefetchRuntime();
  rt.visible();
  const d = deferred();
  rt.setApi(() => d.promise);
  rt.ctx.prefetchNext({ duration: 100, currentTime: 95 });
  assert.equal(rt.calls.length, 1);
  assert.ok(rt.calls[0].opts && rt.calls[0].opts.signal, '预取请求必须带 signal');
  assert.equal(rt.calls[0].opts.signal.aborted, false);
  assert.ok(rt.clock.pending() >= 1, '预取应设置超时 timer');
  rt.ctx.stopPrefetch();
  assert.equal(rt.calls[0].opts.signal.aborted, true, 'stopPrefetch 必须 abort 在途取流');
  assert.equal(rt.clock.pending(), 0, 'stopPrefetch 后不应残留 timer');
  d.resolve({ url: 'https://cdn.example/late.mp4', type: 'mp4', quality: { options: [] } });
  await flush();
  assert.equal(rt.ctx.prefetchCache.size, 0, '停止后迟到响应不得写缓存');
  assert.equal(rt.videos.length, 0, '停止后迟到响应不得创建预热 video');
});

test('P2-13 预取：新一轮请求作废旧代次，旧响应迟到不覆盖新缓存/不启动旧预热；新响应正常缓存并预热', async () => {
  const rt = makePrefetchRuntime();
  rt.visible();
  const d1 = deferred(); const d2 = deferred();
  let n = 0;
  rt.setApi(() => { n += 1; return n === 1 ? d1.promise : d2.promise; });
  rt.state.epIdx = 0;
  rt.ctx.prefetchNext({ duration: 100, currentTime: 95 });
  const sig1 = rt.calls[0].opts.signal;
  rt.state.epIdx = 1; // 仍在同一集播到一半时换了上下文（切集/重试）
  rt.ctx.prefetchNext({ duration: 100, currentTime: 95 });
  assert.equal(rt.calls.length, 2);
  assert.equal(sig1.aborted, true, '新请求应 abort 旧请求');
  const sig2 = rt.calls[1].opts.signal;
  const keyOld = rt.ctx.episodePlayKey(0, 1);
  const keyNew = rt.ctx.episodePlayKey(0, 2);
  d2.resolve({ url: 'https://cdn.example/new.mp4', type: 'mp4', quality: { options: [] } });
  await flush();
  assert.equal(sig2.aborted, false);
  assert.equal(rt.ctx.prefetchCache.get(keyNew).url, 'https://cdn.example/new.mp4');
  assert.equal(rt.videos.length, 1);
  d1.resolve({ url: 'https://cdn.example/old.mp4', type: 'mp4', quality: { options: [] } });
  await flush();
  assert.equal(rt.ctx.prefetchCache.has(keyOld), false, '旧代次响应不得写缓存');
  assert.equal(rt.ctx.prefetchCache.get(keyNew).url, 'https://cdn.example/new.mp4', '新缓存不得被旧响应覆盖');
  assert.equal(rt.videos.length, 1, '旧响应不得创建旧预热节点');
  assert.equal(rt.ctx.readPrefetchedPlay(keyNew).url, 'https://cdn.example/new.mp4');
  rt.ctx.stopPrefetch();
});

test('P2-13 预取：响应回来时校验当前 source/id/line/epIdx/directMode/playToken/player，任一变化都丢弃', async () => {
  const mutations = [
    ['source', (rt) => { rt.state.viewSource = 'srcB'; }],
    ['detail.id', (rt) => { rt.state.detail.id = 'd2'; }],
    ['line', (rt) => { rt.state.line = 1; }],
    ['epIdx', (rt) => { rt.state.epIdx = 1; }],
    ['directMode', (rt) => { rt.state.directMode = true; }],
    ['playToken', (rt) => { rt.state.playToken += 1; }],
    ['player hidden', (rt) => { rt.player.classList.add('hidden'); }],
  ];
  for (const [label, mutate] of mutations) {
    const rt = makePrefetchRuntime();
    rt.visible();
    const d = deferred();
    rt.setApi(() => d.promise);
    rt.ctx.prefetchNext({ duration: 100, currentTime: 95 });
    mutate(rt);
    d.resolve({ url: 'https://cdn.example/stale.mp4', type: 'mp4', quality: { options: [] } });
    await flush();
    assert.equal(rt.ctx.prefetchCache.size, 0, label + ' 变化后的过期响应不得写缓存');
    assert.equal(rt.videos.length, 0, label + ' 变化后的过期响应不得预热');
    rt.ctx.stopPrefetch();
  }
  // 响应缺少 url 也不缓存
  const rt = makePrefetchRuntime();
  rt.visible();
  rt.setApi(() => Promise.resolve({ type: 'mp4' }));
  rt.ctx.prefetchNext({});
  await flush();
  assert.equal(rt.ctx.prefetchCache.size, 0, '无 url 的响应不得写缓存');
});

test('P2-13 预取：超时 abort 在途请求并作废代次，迟到响应忽略；超时后下一轮仍可正常发起', async () => {
  const rt = makePrefetchRuntime();
  rt.visible();
  const d = deferred();
  let n = 0;
  rt.setApi(() => { n += 1; return n === 1 ? d.promise : Promise.resolve({ url: 'https://cdn.example/retry.mp4', type: 'mp4', quality: { options: [] } }); });
  rt.ctx.prefetchNext({ duration: 100, currentTime: 95 });
  const sig = rt.calls[0].opts.signal;
  rt.clock.advance(11999);
  assert.equal(sig.aborted, false, '未到 12s 不应提前超时');
  rt.clock.advance(1);
  assert.equal(sig.aborted, true, '12s 超时应 abort 请求');
  assert.equal(rt.clock.pending(), 0, '超时后应清掉自己的 timer');
  d.resolve({ url: 'https://cdn.example/late-after-timeout.mp4', type: 'mp4', quality: { options: [] } });
  await flush();
  assert.equal(rt.ctx.prefetchCache.size, 0, '超时后的迟到响应不得写缓存');
  assert.equal(rt.videos.length, 0);
  rt.ctx.prefetchNext({ duration: 100, currentTime: 95 });
  await flush();
  assert.equal(rt.ctx.prefetchCache.size, 1, '超时作废旧代次后新请求应可正常缓存');
  rt.ctx.stopPrefetch();
});

test('P2-13 预取：HLS 延迟预热仅在上下文仍属本代时启动；播放器关闭/停止不遗留 timer/video', async () => {
  const rt = makePrefetchRuntime();
  rt.visible();
  rt.state.playKind = 'native';
  rt.state.rate = 2;
  let manifest = deferred();
  rt.setFetch(() => manifest.promise);
  rt.setApi(() => Promise.resolve({ url: 'https://cdn.example/master.m3u8', type: 'hls', quality: { options: [] } }));
  // remain=30 媒体秒，warmLead=6，delay=(30-6)/2*1000=12000ms
  rt.ctx.prefetchNext({ duration: 100, currentTime: 70 });
  await flush();
  assert.equal(rt.ctx.prefetchCache.size, 1);
  assert.equal(rt.fetchCalls.length, 0, '高倍速原生 HLS 应延迟预热');
  // 同剧同集同源重播：playToken 变化，但 episodePlayKey 的下一集 key 不变；旧预热不得启动
  rt.state.playToken += 1;
  rt.clock.advance(12000);
  await flush();
  assert.equal(rt.fetchCalls.length, 0, 'playToken 变化后过期延迟预热不得发起 fetch');
  rt.ctx.stopPrefetch();
  assert.equal(rt.clock.pending(), 0);

  // 上下文仍有效时延迟到点会预热；stopPrefetch 后 HLS fetch 被 abort，后续分片不请求
  const rt2 = makePrefetchRuntime();
  rt2.visible();
  rt2.state.playKind = 'native'; rt2.state.rate = 2;
  const manifest2 = deferred();
  rt2.setFetch(() => manifest2.promise);
  rt2.setApi(() => Promise.resolve({ url: 'https://cdn.example/master.m3u8', type: 'hls', quality: { options: [] } }));
  rt2.ctx.prefetchNext({ duration: 100, currentTime: 70 });
  await flush();
  rt2.clock.advance(12000);
  assert.equal(rt2.fetchCalls.length, 1, '仍在原上下文时延迟到点应发清单请求');
  const sig = rt2.fetchCalls[0].init && rt2.fetchCalls[0].init.signal;
  assert.ok(sig, 'HLS 预热 fetch 应带 signal');
  rt2.ctx.stopPrefetch();
  assert.equal(sig.aborted, true, 'stopPrefetch 应 abort HLS 预热');
  assert.equal(rt2.clock.pending(), 0, 'stopPrefetch 应清掉预热超时 timer');
  manifest2.resolve({ ok: true, text: () => Promise.resolve('#EXTM3U\n#EXTINF:2,\nseg1.ts\n') });
  await flush();
  assert.equal(rt2.fetchCalls.length, 1, 'abort 后不得再请求分片');
});

test('P2-13 预取：MP4 隐藏 video 在 loadeddata/error 或 15s 超时后暂停、清 src、load 并移除；stopPrefetch 同步清理', async () => {
  for (const mode of ['loadeddata', 'error', 'timeout', 'stop']) {
    const rt = makePrefetchRuntime();
    rt.visible();
    rt.setApi(() => Promise.resolve({ url: 'https://cdn.example/direct.mp4', type: 'mp4', quality: { options: [] } }));
    rt.ctx.prefetchNext({ duration: 100, currentTime: 95 });
    await flush();
    assert.equal(rt.videos.length, 1, mode + ': 应创建 1 个预热 video');
    const v = rt.videos[0];
    assert.equal(v.src, 'https://cdn.example/direct.mp4');
    assert.ok(rt.body.children.includes(v), mode + ': 应挂到 body');
    if (mode === 'timeout') rt.clock.advance(15000);
    else if (mode === 'stop') rt.ctx.stopPrefetch();
    else v.dispatch(mode);
    if (mode !== 'stop') assert.equal(rt.ctx.prefetchEl, null, mode + ': 应清空 prefetchEl 引用');
    assert.equal(v.src, '', mode + ': 应清空 src');
    assert.equal(v.paused, true, mode + ': 应暂停');
    assert.ok(v.loadCalls >= 1, mode + ': 应调用 load() 释放资源');
    assert.equal(v.parentNode, null, mode + ': 应从 DOM 移除');
    assert.equal(rt.clock.pending(), 0, mode + ': 不应残留 timer');
  }
});

test('P2-13 预取：缓存键/TTL 校验；debug 3 参 warmPrefetchUrl 向后兼容', async () => {
  const rt = makePrefetchRuntime();
  rt.visible();
  rt.setApi(() => Promise.resolve({ url: 'https://cdn.example/first.mp4', type: 'mp4', quality: { options: [] } }));
  rt.ctx.prefetchNext({});
  await flush();
  assert.equal(rt.calls.length, 1);
  const key = rt.ctx.episodePlayKey(0, 1);
  // 同 key 且有效 TTL：不重复请求
  rt.ctx.prefetchNext({});
  await flush();
  assert.equal(rt.calls.length, 1, '有效缓存应命中且不再请求');
  // 过期 TTL：重新请求
  rt.ctx.prefetchCache.get(key).at = Date.now() - 301000;
  rt.setApi(() => Promise.resolve({ url: 'https://cdn.example/second.mp4', type: 'mp4', quality: { options: [] } }));
  rt.ctx.prefetchNext({});
  await flush();
  assert.equal(rt.calls.length, 2, '过期 TTL 应重新预取');
  assert.equal(rt.ctx.prefetchCache.get(key).url, 'https://cdn.example/second.mp4');
  // 旧格式缓存没有 key：不得误命中
  rt.ctx.prefetchCache.set(key, { at: Date.now(), play: { url: 'https://cdn.example/legacy.mp4' }, url: 'https://cdn.example/legacy.mp4' });
  assert.equal(rt.ctx.readPrefetchedPlay(key), null, '无 key 归属的旧缓存不得命中');
  rt.ctx.stopPrefetch();
  // debug 3 参兼容
  const rt2 = makePrefetchRuntime();
  rt2.visible();
  rt2.setFetch(() => Promise.resolve({ ok: true, text: () => Promise.resolve('#EXTM3U\n#EXT-X-ENDLIST\n') }));
  rt2.ctx.warmPrefetchUrl('https://cdn.example/direct.mp4', 'mp4', rt2.ctx.episodePlayKey(0, 1));
  assert.equal(rt2.videos.length, 1, '3 参调试调用仍应能预热 MP4');
  rt2.ctx.stopPrefetch();
  assert.equal(rt2.clock.pending(), 0);
});

// ---------------- P2-13 回退 ----------------
function makeFallbackRuntime() {
  const app = read(APP);
  const code = between(app, 'function stableEpisodeId(', 'function identityIndex(') + '\n' +
    between(app, '// ---- 播放错误提示、加载超时与一键切源 ----', '// 倍速播放时按倍速放大');
  const clock = makeClock();
  const els = new Map();
  function el(id) {
    if (!els.has(id)) {
      const hidden = id === 'playerError' || id === 'btnPlayerFallback';
      const e = makeEl('div', hidden ? 'hidden' : '');
      if (id === 'btnPlayerSwitch') e.disabled = false;
      els.set(id, e);
    }
    return els.get(id);
  }
  const state = {
    viewSource: 'srcA', detail: { id: 'd1', title: '测试剧', lines: [] }, line: 0, epIdx: 0, playToken: 5,
    fallback: null, fallbackLoading: false, rate: 1, qualityKey: 'auto', qualityOptions: [], sources: [],
  };
  const calls = [];
  const events = [];
  let apiImpl = () => Promise.resolve({ candidates: [] });
  const ctx = {
    console, Date, Promise, AbortController,
    setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
    state, document: { querySelector() { return null; }, querySelectorAll() { return []; }, addEventListener() {} },
    $: el,
    api: (p, body, o) => { calls.push({ path: p, body, opts: o }); return apiImpl(p, body, o); },
    toast: (m) => events.push('toast:' + m),
    closePlayer: () => events.push('closePlayer'),
    openDetail: (id, source) => events.push('openDetail:' + id + ':' + source),
    setActiveSource: (id) => { events.push('setActiveSource:' + id); return Promise.resolve(); },
    doSearch: () => events.push('doSearch'),
    clearSwipeMotion() {},
    clearNextFrame() {},
    hidePlayerLoading: () => events.push('hidePlayerLoading'),
    showPlayerUi: (v) => events.push('showPlayerUi:' + v),
    optionByKey: () => null,
    window: { prompt: () => null },
    addEventListener() {}, removeEventListener() {},
  };
  vm.createContext(ctx);
  vm.runInContext(code, ctx, { filename: 'web/app.js#fallback' });
  return {
    ctx, state, calls, events, clock,
    el,
    setApi(fn) { apiImpl = fn; },
  };
}

test('P2-13 回退：hidePlayerError/showPlayerError 同步复位 loading 并 abort 在途请求，迟到响应不回写候选/按钮', async () => {
  const rt = makeFallbackRuntime();
  const d = deferred();
  rt.setApi(() => d.promise);
  rt.ctx.showPlayerError('播放失败');
  assert.equal(rt.calls.length, 1, 'showPlayerError 应触发降级检索');
  assert.equal(rt.state.fallbackLoading, true);
  const sig = rt.calls[0].opts && rt.calls[0].opts.signal;
  assert.ok(sig, '降级请求必须带 AbortSignal');
  assert.equal(rt.el('playerError').classList.contains('hidden'), false);
  assert.equal(rt.el('btnPlayerFallback').classList.contains('hidden'), true);
  rt.ctx.hidePlayerError();
  assert.equal(rt.state.fallbackLoading, false, 'hidePlayerError 必须同步复位 fallbackLoading');
  assert.equal(sig.aborted, true, 'hidePlayerError 必须 abort 在途降级请求');
  assert.equal(rt.clock.pending(), 0, 'hidePlayerError 必须清掉超时 timer');
  assert.equal(rt.el('playerError').classList.contains('hidden'), true);
  d.resolve({ candidates: [{ id: 'other', source: 'sOther', name: '其它源', targetIndex: 2, episodeName: '第 3 集' }] });
  await flush();
  assert.equal(rt.state.fallback, null, '隐藏后迟到响应不得写候选');
  assert.equal(rt.el('btnPlayerFallback').classList.contains('hidden'), true, '隐藏后不得重新显示降级按钮');
  // 新一轮同上下文请求立即生效（不被旧 loading 布尔锁死）
  rt.setApi(() => Promise.resolve({ candidates: [{ id: 'n', source: 'sn', name: '新源', targetIndex: 0, episodeName: '第 1 集' }] }));
  rt.ctx.loadFallback();
  await flush();
  assert.equal(rt.calls.length, 2, 'hide 后再次 loadFallback 应发起新请求');
  assert.equal(rt.state.fallback.name, '新源');
  assert.equal(rt.el('btnPlayerFallback').classList.contains('hidden'), false);
});

test('P2-13 回退：同上下文在途去重；上下文变化后只保留最新请求，旧成功/旧失败不覆盖候选、不复位新 loading/按钮', async () => {
  const rt = makeFallbackRuntime();
  const d1 = deferred(); const d2 = deferred();
  let n = 0;
  rt.setApi(() => { n += 1; return n === 1 ? d1.promise : d2.promise; });
  rt.ctx.loadFallback();
  assert.equal(rt.calls.length, 1);
  assert.equal(rt.state.fallbackLoading, true);
  rt.ctx.loadFallback();
  assert.equal(rt.calls.length, 1, '同上下文重复失败触发应去重');
  const sig1 = rt.calls[0].opts.signal;
  rt.state.epIdx = 1; // 新的一集
  rt.ctx.loadFallback();
  assert.equal(rt.calls.length, 2, '上下文变化后必须发起新请求，不能被旧 loading 拦住');
  assert.equal(sig1.aborted, true, '新请求应取消旧请求');
  const sig2 = rt.calls[1].opts.signal;
  d2.resolve({ candidates: [{ id: 'b', source: 'sB', name: 'B源', targetIndex: 2, episodeName: '第 3 集' }] });
  await flush();
  assert.equal(rt.state.fallbackLoading, false);
  assert.equal(rt.state.fallback && rt.state.fallback.name, 'B源');
  assert.equal(rt.el('btnPlayerFallback').textContent, '换到「B源」看第 3 集');
  assert.equal(rt.el('btnPlayerFallback').classList.contains('hidden'), false);
  d1.resolve({ candidates: [{ id: 'a', source: 'sA', name: 'A源', targetIndex: 0, episodeName: '第 1 集' }] });
  await flush();
  assert.equal(rt.state.fallback && rt.state.fallback.name, 'B源', '旧请求迟到成功不得覆盖最新候选');
  assert.equal(rt.el('btnPlayerFallback').textContent, '换到「B源」看第 3 集', '旧请求不得改 UI 文案');
  rt.ctx.hidePlayerError();
  assert.equal(rt.state.fallbackLoading, false);

  // 旧请求失败不得复位新请求仍在途的 loading
  const rt2 = makeFallbackRuntime();
  const a = deferred(); const b = deferred();
  let m = 0;
  rt2.setApi(() => { m += 1; return m === 1 ? a.promise : b.promise; });
  rt2.ctx.loadFallback();
  rt2.state.epIdx = 2;
  rt2.ctx.loadFallback();
  const sigB = rt2.calls[1].opts.signal;
  a.reject(new Error('old failed'));
  await flush();
  assert.equal(rt2.state.fallbackLoading, true, '旧请求失败不得复位新请求的 loading');
  assert.equal(sigB.aborted, false, '旧请求收尾不得取消新请求');
  b.resolve({ candidates: [{ id: 'c', source: 'sC', name: 'C源', targetIndex: 4, episodeName: '第 5 集' }] });
  await flush();
  assert.equal(rt2.state.fallbackLoading, false);
  assert.equal(rt2.state.fallback.name, 'C源');
  assert.equal(rt2.el('btnPlayerFallback').textContent, '换到「C源」看第 5 集');
});

test('P2-13 回退：最新请求超时/网络错误干净复位 loading，超时 abort；之后同上下文可重新检索', async () => {
  const rt = makeFallbackRuntime();
  const d = deferred();
  let n = 0;
  rt.setApi(() => { n += 1; return n === 1 ? d.promise : Promise.resolve({ candidates: [{ id: 'ok', source: 'sOk', name: 'OK源', targetIndex: 1, episodeName: '第 2 集' }] }); });
  rt.ctx.loadFallback();
  const sig = rt.calls[0].opts.signal;
  rt.clock.advance(7999);
  assert.equal(sig.aborted, false, '未到 8s 不应提前超时');
  assert.equal(rt.state.fallbackLoading, true);
  rt.clock.advance(1);
  assert.equal(sig.aborted, true, '8s 超时应 abort 请求');
  assert.equal(rt.state.fallbackLoading, false, '最新请求超时应复位 loading');
  assert.equal(rt.clock.pending(), 0, '超时后不应残留 timer');
  d.reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
  await flush();
  assert.equal(rt.state.fallbackLoading, false);
  assert.equal(rt.state.fallback, null);
  rt.ctx.loadFallback();
  await flush();
  assert.equal(rt.calls.length, 2, '超时后同上下文应可重新检索');
  assert.equal(rt.state.fallback.name, 'OK源');
  assert.equal(rt.el('btnPlayerFallback').classList.contains('hidden'), false);

  // 最新请求网络错误
  const rt2 = makeFallbackRuntime();
  let k = 0;
  rt2.setApi(() => { k += 1; return k === 1 ? Promise.reject(new Error('network down')) : Promise.resolve({ candidates: [{ id: 'ok2', source: 's2', name: '二次源', targetIndex: 0, episodeName: '第 1 集' }] }); });
  rt2.ctx.loadFallback();
  await flush();
  assert.equal(rt2.state.fallbackLoading, false, '最新请求网络错误应复位 loading');
  assert.equal(rt2.clock.pending(), 0, '失败后应清掉 timer');
  assert.equal(rt2.el('btnPlayerFallback').classList.contains('hidden'), true);
  rt2.ctx.loadFallback();
  await flush();
  assert.equal(rt2.state.fallback.name, '二次源');
});

test('P2-13 回退：过期候选 useFallback 静默（不关播放器/不跳转/不设 pendingPlay/不 toast），当前候选正常跳转', async () => {
  const rt = makeFallbackRuntime();
  rt.setApi(() => Promise.resolve({ candidates: [{ id: 'other', source: 'sOther', name: '其它源', targetIndex: 2, episodeName: '第 3 集' }] }));
  rt.ctx.loadFallback();
  await flush();
  assert.equal(rt.state.fallback.name, '其它源');
  rt.state.playToken += 1; // 重开播放器/上下文换代
  rt.ctx.useFallback();
  assert.equal(rt.state.fallback, null, '过期候选应清掉');
  assert.equal(rt.el('btnPlayerFallback').classList.contains('hidden'), true);
  assert.equal(rt.state.pendingPlay, undefined, '过期候选不得设置 pendingPlay');
  assert.equal(rt.events.some((e) => e.startsWith('closePlayer') || e.startsWith('openDetail') || e.startsWith('toast')), false, '过期候选不得操作界面/提示');
  // 无候选仍走旧 toast
  rt.ctx.useFallback();
  assert.ok(rt.events.includes('toast:暂时没找到同剧的其它源'));
  // 当前候选正常
  rt.events.length = 0;
  rt.state.epIdx = 1;
  rt.ctx.loadFallback();
  await flush();
  rt.ctx.useFallback();
  assert.equal(rt.state.pendingPlay.targetIndex, 2);
  assert.equal(rt.state.pendingPlay.episodeName, '第 3 集');
  assert.ok(rt.events.includes('closePlayer'));
  assert.ok(rt.events.includes('openDetail:other:sOther'));
  assert.ok(rt.events.some((e) => e.startsWith('toast:正在换到 其它源 第 3 集')));
});

test('P2-13 回退：switchPlaybackSource 只在当前上下文用候选/回退选源；去重、超时、错误和过期响应不误解锁或误弹窗', async () => {
  // 当前候选直接跳转，不再请求
  const rt = makeFallbackRuntime();
  rt.setApi(() => Promise.resolve({ candidates: [{ id: 'other', source: 'sOther', name: '其它源', targetIndex: 2, episodeName: '第 3 集' }] }));
  rt.ctx.loadFallback();
  await flush();
  rt.ctx.switchPlaybackSource();
  assert.equal(rt.calls.length, 1, '已有当前候选时不应重复请求');
  assert.ok(rt.events.includes('openDetail:other:sOther'));
  assert.equal(rt.state.pendingPlay.targetIndex, 2);
  assert.equal(rt.state.pendingPlay.episodeName, '第 3 集');

  // 无候选：请求在途去重，成功结果跳转并恢复按钮/loading
  const rt2 = makeFallbackRuntime();
  const d = deferred();
  rt2.setApi(() => d.promise);
  rt2.ctx.switchPlaybackSource();
  assert.equal(rt2.calls.length, 1);
  assert.equal(rt2.el('btnPlayerSwitch').disabled, true, '换源检索期间按钮应禁用');
  assert.equal(rt2.state.fallbackLoading, true);
  const sig = rt2.calls[0].opts && rt2.calls[0].opts.signal;
  assert.ok(sig, '换源检索应带 AbortSignal');
  rt2.ctx.switchPlaybackSource();
  assert.equal(rt2.calls.length, 1, '同上下文在途换源请求应去重');
  d.resolve({ candidates: [{ id: 'n', source: 'sN', name: '新源', targetIndex: 0, episodeName: '第 1 集' }] });
  await flush();
  assert.equal(rt2.state.fallbackLoading, false);
  assert.equal(rt2.el('btnPlayerSwitch').disabled, false);
  assert.ok(rt2.events.includes('openDetail:n:sN'));
  assert.equal(rt2.state.pendingPlay.targetIndex, 0);
  assert.equal(rt2.state.pendingPlay.episodeName, '第 1 集');

  // 上下文变化后的新请求：旧请求失败不得解锁/弹选源；新请求空结果才回退选源
  const rt3 = makeFallbackRuntime();
  const d1 = deferred(); const d2 = deferred();
  let n = 0;
  rt3.setApi(() => { n += 1; return n === 1 ? d1.promise : d2.promise; });
  rt3.ctx.switchPlaybackSource();
  const sig1 = rt3.calls[0].opts.signal;
  rt3.state.playToken += 1;
  rt3.ctx.switchPlaybackSource();
  assert.equal(rt3.calls.length, 2, '上下文变化后换源检索应能重新发起');
  assert.equal(sig1.aborted, true, '新一轮应 abort 旧换源请求');
  const sig2 = rt3.calls[1].opts.signal;
  d1.reject(new Error('old switch failed'));
  await flush();
  assert.equal(rt3.state.fallbackLoading, true, '旧换源失败不得复位新请求 loading');
  assert.equal(rt3.el('btnPlayerSwitch').disabled, true, '旧换源失败不得提前恢复按钮');
  assert.equal(rt3.events.some((e) => e.startsWith('toast:没有其他可用数据源')), false, '旧请求不得触发选源面板');
  d2.resolve({ candidates: [] });
  await flush();
  assert.equal(sig2.aborted, false);
  assert.equal(rt3.state.fallbackLoading, false);
  assert.equal(rt3.el('btnPlayerSwitch').disabled, false);
  assert.ok(rt3.events.filter((e) => e.startsWith('toast:没有其他可用数据源')).length === 1, '最新请求无候选时应回退到普通选源');

  // 超时只触发一次选源并恢复按钮；迟到 reject 不重复触发
  const rt4 = makeFallbackRuntime();
  const t = deferred();
  rt4.setApi(() => t.promise);
  rt4.ctx.switchPlaybackSource();
  const sigT = rt4.calls[0].opts.signal;
  rt4.clock.advance(8000);
  assert.equal(sigT.aborted, true);
  assert.equal(rt4.state.fallbackLoading, false);
  assert.equal(rt4.el('btnPlayerSwitch').disabled, false);
  assert.equal(rt4.events.filter((e) => e.startsWith('toast:没有其他可用数据源')).length, 1);
  t.reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
  await flush();
  assert.equal(rt4.events.filter((e) => e.startsWith('toast:没有其他可用数据源')).length, 1, '超时后的迟到 reject 不得重复弹选源');
  assert.equal(rt4.clock.pending(), 0);

  // 网络错误：复位按钮/loading 并回退选源
  const rt5 = makeFallbackRuntime();
  rt5.setApi(() => Promise.reject(new Error('fallback down')));
  rt5.ctx.switchPlaybackSource();
  await flush();
  assert.equal(rt5.state.fallbackLoading, false);
  assert.equal(rt5.el('btnPlayerSwitch').disabled, false);
  assert.equal(rt5.events.filter((e) => e.startsWith('toast:没有其他可用数据源')).length, 1);
});

// ---------------- P3-1 定制版只更新来源 ----------------
function makeSourceRuntime({ token = true, scheduler = true } = {}) {
  const app = read(APP);
  const code = between(app, 'var sourcePage =', 'function loadSources()') +
    between(app, 'function tag(', 'function renderSourceHealth(');
  const els = new Map(), gets = [], posts = [];
  function el(id) {
    if (els.has(id)) return els.get(id);
    const node = makeEl();
    // 列表重绘时与浏览器一样，写入 textContent 会清空之前的子元素。
    let value = '';
    Object.defineProperty(node, 'textContent', {
      get: () => value,
      set(next) {
        value = next;
        while (node.children.length) node.removeChild(node.children[0]);
      },
    });
    els.set(id, node);
    return node;
  }
  const source = { id: 'news', name: '公开源', version: '1.0.0', updateable: true, autoUpdate: false };
  const locked = { id: 'custom', name: '定制源', version: '3.0.0', updateable: false, builtin: true };
  const response = { schedulerEnabled: scheduler, sources: [source, locked] };
  const ctx = {
    $: el, state: { mode: 'category', tokenRequired: token, sources: [] }, offlinePage: null,
    profileAvatar: null, playDevices: null,
    document: { ...makeEl('document'), createElement: tag => makeEl(tag) },
    setInterval() {}, // 此处仅测试手动更新，不启动常驻的海报轮询。
    window: { scrollY: 194, scrollTo(_, y) { this.scrollY = y; } },
    setView(mode) { ctx.state.mode = mode; }, setNav(id) { ctx.nav = id; }, renderSourceOptions() {}, closeMenus() {}, closeMobileMenu() {},
    closeManage() { el('manageModal').classList.add('hidden'); },
    openManage() { el('manageModal').classList.remove('hidden');return ctx.refreshManage(); },
    cur(){return 'news';},renderSourceHealth(){},
    async api(url) { gets.push(url); return response; },
    async postJson(url, body) {
      posts.push([url, JSON.parse(JSON.stringify(body))]);
      return ctx.reply();
    },
    reply: () => ({ result: { id: 'news', status: 'not-modified' } }),
  };
  vm.runInNewContext(code, ctx, { filename: 'web/source-updates.js' });
  const header = (i=0) => el('srcList').children[i].children[0].children[0].children;
  const row = (i=0) => el('srcList').children[i].children[1].children;
  return { ctx, source, locked, response, posts, gets, el, row, header };
}

test('P3-1 仅来源更新：入口、只读分区与可更新列表存在，前端不再请求整站更新接口', () => {
  const html = read(HTML), app = read(APP);
  for (const id of ['btnSettings','btnSettingsBack','btnSettingsSources','manageModal','srcList','updateHeading','updateScope','sourceStatus','updateAllSources']) {
    assert.ok(html.includes('id="' + id + '"'), '缺少控件 ' + id);
  }
  assert.doesNotMatch(html,/id="(?:sourceUpdatesDialog|btnCheckUpdates|btnSourceUpdatesClose)"/);
  assert.match(html, /id="sourceStatus"[^>]*role="status"/);
  assert.doesNotMatch(html, /otaManualCard|btnOta|otaWindowStart|otaArchiveFile/);
  assert.doesNotMatch(app, /\/api\/update(?:\/|['"])/);
  assert.match(app, /updateAllSources.*runSourceUpdate\(\)/);
});

test('P3-1 仅来源更新：正确分组、保护定制源、空列表不启用批量按钮，返回原管理页', async () => {
  const {ctx, el, row, gets, posts, locked,header} = makeSourceRuntime();
  el('btnRecommend').classList.add('active');
  ctx.openSettings(); await flush();
  assert.equal(ctx.state.mode, 'settings');
  assert.deepEqual(gets, [], '进入设置页不应额外预读数据源更新列表');
  await ctx.openManage();
  assert.deepEqual(gets, ['/api/sources']);
  assert.equal(el('srcList').children.length, 2);
  assert.equal(header()[0].textContent, '公开源');
  assert.equal(header()[2].children[1].textContent, 'v1.0.0');
  assert.equal(header(1)[0].textContent, '定制源');
  assert.equal(el('srcList').children[1].children.length,1);
  assert.equal(header(1)[2].children.at(-1).textContent,'随版本发布');
  assert.equal(el('updateAllSources').disabled, false);
  ctx.runSourceUpdate(locked);
  ctx.runSourceUpdate(locked, true);
  assert.equal(posts.length, 0);
  ctx.renderUpdateList([locked]);
  assert.equal(el('srcList').children.length, 1);
  assert.match(el('updateScope').textContent, /没有配置/);
  assert.equal(el('updateAllSources').disabled, true);
  assert.equal(el('manageModal').classList.contains('hidden'), false);
  ctx.closeManage();
  ctx.closeSettings();
  assert.equal(ctx.state.mode, 'category');
  assert.equal(ctx.nav, 'recommend');
  assert.equal(ctx.window.scrollY, 194);
  assert.equal(el('manageModal').classList.contains('hidden'), false);
});

test('P3-1 仅来源更新：手动更新只提交所选来源，禁止重复提交，成功后以服务端版本重绘', async () => {
  const {ctx,el,source,row,posts,gets,header} = makeSourceRuntime();
  await ctx.readUpdateList();
  const hold = deferred();
  ctx.reply = () => hold.promise;
  row()[2].dispatch('click');
  assert.equal(ctx.sourcePage.busy, true);
  assert.ok(row()[1].disabled && row()[2].disabled && el('updateAllSources').disabled);
  ctx.runSourceUpdate(source);
  ctx.runSourceUpdate();
  assert.deepEqual(posts, [['/api/sources/news/check-update', {force:true}]]);
  source.version = '1.2.0';
  hold.resolve({result:{id:'news', status:'updated', to:'1.2.0'}});
  await flush(16);
  assert.equal(ctx.sourcePage.busy, false);
  assert.deepEqual(gets, ['/api/sources','/api/sources']);
  assert.equal(header()[2].children[1].textContent, 'v1.2.0');
  assert.match(row()[0].children[0].textContent, /已更新至 v1.2.0/);
  assert.equal(row()[2].disabled,false);
});

test('P3-1 仅来源更新：批量结果按来源显示，部分失败保留原版本与错误说明', async () => {
  const {ctx,el,response,source,posts,header,row} = makeSourceRuntime();
  response.sources.push({...source,id:'other',name:'备用源'});
  await ctx.readUpdateList();
  ctx.reply = () => ({results:[
    {id:'news',status:'updated',to:'1.4.1'},
    {id:'other',status:'failed',error:'元数据不匹配'},
  ]});
  await ctx.runSourceUpdate();
  assert.deepEqual(posts, [['/api/sources/check-updates',{force:true}]]);
  const status = el('sourceStatus');
  assert.ok(status.classList.contains('error'));
  assert.match(status.textContent,/检查 2 .*更新 1 .*失败 1/);
  const failed = row(2)[0].children[0];
  assert.equal(header(2)[2].children[1].textContent, 'v1.0.0');
  assert.match(failed.textContent, /保留原版本.*元数据不匹配/);
  assert.ok(failed.classList.contains('error'));
  assert.match(ctx.sourceResult({status:'older'}), /保留/);
  assert.match(ctx.sourceResult({status:'not-modified'}), /最新/);
  assert.match(ctx.sourceResult({status:'busy'}), /正在检查/);
});

test('P3-1 仅来源更新：未配置站点口令时只读，调度关闭时仍可手动检查，自动开关读回实际状态', async () => {
  const {ctx,el,row,posts,source,response} = makeSourceRuntime({token:false,scheduler:false});
  await ctx.readUpdateList();
  assert.match(el('updateScope').textContent,/仅可查看/);
  assert.ok(row()[1].disabled && row()[2].disabled && el('updateAllSources').disabled);
  ctx.runSourceUpdate(source);
  ctx.runSourceUpdate();
  ctx.runSourceUpdate(source,true);
  assert.equal(posts.length,0);
  ctx.state.tokenRequired = true;
  await ctx.readUpdateList();
  assert.ok(row()[1].disabled);
  assert.equal(row()[2].disabled,false);
  ctx.runSourceUpdate(source,true);
  assert.equal(posts.length,0);
  response.schedulerEnabled = true;
  await ctx.readUpdateList();
  assert.equal(row()[1].getAttribute('role'),'switch');
  assert.equal(row()[1].getAttribute('aria-checked'),'false');
  assert.equal(row()[1].disabled,false);
  ctx.reply = () => { source.autoUpdate = true; return {ok:true}; };
  row()[1].dispatch('click');
  await flush(16);
  assert.deepEqual(posts, [['/api/sources/news/auto-update', {enabled:true}]]);
  assert.equal(row()[1].getAttribute('aria-checked'),'true');
  ctx.reply = () => { throw new Error('权限不足'); };
  await ctx.runSourceUpdate(source,false);
  assert.equal(row()[1].getAttribute('aria-checked'),'true');
  assert.match(el('sourceStatus').textContent,/未保存.*权限不足/);
});

test('P3-1 仅来源更新：检查失败保留提示和重试入口，延迟的列表响应不得覆盖新状态', async () => {
  const {ctx,el,row,source,header} = makeSourceRuntime();
  const readSources = ctx.api, old = deferred();
  ctx.api = () => old.promise;
  const pending = ctx.readUpdateList();
  ctx.api = readSources;
  await ctx.readUpdateList();
  old.resolve({sources:[]});
  await pending;
  assert.equal(el('srcList').children.length,2);
  ctx.reply = () => { throw new Error('校验失败'); };
  await ctx.runSourceUpdate(source);
  assert.equal(ctx.sourcePage.busy,false);
  assert.match(el('sourceStatus').textContent,/校验失败/);
  assert.equal(row()[2].disabled,false);
  assert.equal(header()[2].children[1].textContent,'v1.0.0');
  ctx.api = async () => { throw new Error('网络断开'); };
  await ctx.readUpdateList();
  assert.match(el('sourceStatus').textContent,/无法读取数据源.*网络断开/);
});

// ---------------- P3-2 Service Worker / 版本更新提示 ----------------
function makeSwRuntime({ controller = false, support = true } = {}) {
  const app = read(APP);
  const code = between(app, '// PWA：注册 service worker', '// 版本探测：PWA');
  const clock = makeClock();
  const els = new Map();
  function el(id) {
    if (els.has(id)) return els.get(id);
    let e;
    if (id === 'player') e = makeEl('div', 'player hidden');
    else if (id === 'swUpdateNotice') e = makeEl('div', 'sw-update hidden');
    else if (id === 'rateMenu') e = makeEl('div', 'p-menu hidden');
    else if (id === 'qualityMenu') e = makeEl('div', 'qmenu hidden');
    else if (id === 'pEpisodePanel') e = makeEl('div', 'p-drawer');
    else if (id === 'swUpdateApply' || id === 'swUpdateLater') e = makeEl('button');
    else e = makeEl('div');
    els.set(id, e);
    return e;
  }
  const docListeners = new Map();
  const document = {
    visibilityState: 'visible', activeElement: null, openModals: [], topbar: null, tbmenu: null,
    querySelectorAll(sel) { return String(sel).includes('.modal') ? document.openModals : []; },
    querySelector(sel) {
      if (sel === '.topbar.profile-open') return document.topbar;
      if (sel === '.tbmenu.open') return document.tbmenu;
      return null;
    },
    addEventListener(type, fn) { if (!docListeners.has(type)) docListeners.set(type, []); docListeners.get(type).push(fn); },
    removeEventListener(type, fn) { docListeners.set(type, (docListeners.get(type) || []).filter((f) => f !== fn)); },
    dispatch(type, ev = {}) { (docListeners.get(type) || []).slice().forEach((fn) => fn(Object.assign({ type, target: makeEl('body'), preventDefault() {}, stopPropagation() {} }, ev))); },
  };
  const location = { protocol: 'http:', reloadCalls: 0, reload() { location.reloadCalls += 1; } };
  const regListeners = new Map();
  const reg = {
    waiting: null, installing: null, updateCalls: 0,
    addEventListener(type, fn) { if (!regListeners.has(type)) regListeners.set(type, []); regListeners.get(type).push(fn); },
    dispatch(type, ev = {}) { (regListeners.get(type) || []).slice().forEach((fn) => fn(Object.assign({ type }, ev))); },
    update() { reg.updateCalls += 1; return Promise.resolve(); },
  };
  const calls = { register: 0, getRegistration: 0, registerArgs: [] };
  const swListeners = new Map();
  const sw = {
    controller: controller ? {} : null,
    addEventListener(type, fn) { if (!swListeners.has(type)) swListeners.set(type, []); swListeners.get(type).push(fn); },
    dispatch(type, ev = {}) { (swListeners.get(type) || []).slice().forEach((fn) => fn(Object.assign({ type }, ev))); },
    register(url) { calls.register += 1; calls.registerArgs.push(url); return Promise.resolve(reg); },
    getRegistration() { calls.getRegistration += 1; return Promise.resolve(reg); },
  };
  const navigator = support ? { serviceWorker: sw } : {};
  if (support === 'denied') {
    Object.defineProperty(navigator, 'serviceWorker', { get() { throw new Error('storage disabled'); } });
  }
  const winListeners = new Map();
  const window = {
    addEventListener(type, fn) { if (!winListeners.has(type)) winListeners.set(type, []); winListeners.get(type).push(fn); },
    dispatch(type, ev = {}) { (winListeners.get(type) || []).slice().forEach((fn) => fn(Object.assign({ type }, ev))); },
  };
  const ctx = {
    console, Date, Promise, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
    state: {}, document, location, navigator, window, $: el,
  };
  vm.createContext(ctx);
  vm.runInContext(code, ctx, { filename: 'web/app.js#sw' });
  return { ctx, el, els, document, location, navigator, sw, reg, window, clock, calls };
}
function makeWorker(state) {
  const listeners = new Map();
  return {
    state,
    addEventListener(type, fn) { if (!listeners.has(type)) listeners.set(type, []); listeners.get(type).push(fn); },
    setState(s) { this.state = s; (listeners.get('statechange') || []).slice().forEach((fn) => fn({ type: 'statechange', target: this })); },
  };
}

test('P3-2 SW：controllerchange 绝不直接 reload；首次 claim 静默；后续接管只显示非打断提示，用户点「立即刷新」才 reload 一次', async () => {
  // 已有 controller（老页面收到新 SW 接管）：这是 P2-13/P3-2 的直接回归点
  const rt = makeSwRuntime({ controller: true });
  rt.sw.dispatch('controllerchange');
  assert.equal(rt.location.reloadCalls, 0, 'controllerchange 本身绝不能直接 location.reload()');
  assert.equal(rt.ctx.appUpdate.ready, true);
  assert.equal(rt.ctx.appUpdate.reason, 'controllerchange');
  assert.equal(rt.el('swUpdateNotice').classList.contains('hidden'), false, '安全时应展示非打断更新提示');
  assert.match(read(HTML), /id="swUpdateText">新版本已准备好/);
  assert.equal(rt.el('swUpdateApply').classList.contains('hidden'), false);
  assert.match(read(HTML), /id="swUpdateLater"[^>]*>稍后</);
  rt.el('swUpdateApply').dispatch('click');
  assert.equal(rt.location.reloadCalls, 1, '只有用户点击立即刷新才 reload');
  assert.equal(rt.ctx.appUpdate.applying, true);
  rt.ctx.flushAppUpdate();
  rt.el('swUpdateApply').dispatch('click');
  assert.equal(rt.location.reloadCalls, 1, '已在刷新中不得重复 reload');

  // 首次安装/首次 claim：静默，不提示不刷新；之后再次 controllerchange 才提示
  const rt2 = makeSwRuntime({ controller: false });
  rt2.window.dispatch('load');
  await flush();
  assert.equal(rt2.calls.register, 1);
  assert.equal(rt2.calls.registerArgs[0], '/sw.js');
  rt2.sw.controller = {};
  rt2.sw.dispatch('controllerchange');
  await flush();
  assert.equal(rt2.location.reloadCalls, 0);
  assert.equal(rt2.ctx.appUpdate.ready, false, '首次 claim 不应提示新版本');
  assert.equal(rt2.el('swUpdateNotice').classList.contains('hidden'), true);
  rt2.sw.dispatch('controllerchange');
  assert.equal(rt2.ctx.appUpdate.ready, true, '受控页面后续再接管应提示');
  assert.equal(rt2.location.reloadCalls, 0, '再次 controllerchange 也不得直接 reload');
  assert.equal(rt2.el('swUpdateNotice').classList.contains('hidden'), false);
});

test('P3-2 版本提示：普通 HTTP 没有 SW 或存储被禁用时，立即刷新和稍后均独立可用', () => {
  for (const support of [false, 'denied']) {
    const rt = makeSwRuntime({ support });
    rt.ctx.noteAppUpdateReady('version');
    assert.equal(rt.el('swUpdateNotice').classList.contains('hidden'), false);
    assert.equal(rt.location.reloadCalls, 0);
    rt.el('swUpdateApply').dispatch('click');
    assert.equal(rt.location.reloadCalls, 1);
    assert.equal(rt.el('swUpdateApply').disabled, true);
    rt.el('swUpdateApply').dispatch('click');
    assert.equal(rt.location.reloadCalls, 1);

    const later = makeSwRuntime({ support });
    later.ctx.noteAppUpdateReady('version');
    later.el('swUpdateLater').dispatch('click');
    later.window.dispatch('focus');
    later.ctx.noteAppUpdateReady('version');
    later.ctx.flushAppUpdate();
    assert.equal(later.el('swUpdateNotice').classList.contains('hidden'), true);
    assert.equal(later.location.reloadCalls, 0);
  }
});

test('P3-2 SW：常驻层、弹窗或播放不阻塞主动刷新，单击只刷新一次，关闭界面不触发自动刷新', () => {
  const cases = [
    rt => { rt.el('player').classList.remove('hidden'); },
    rt => { rt.document.openModals.push(makeEl('div', 'modal')); },
    rt => { rt.document.openModals.push(Object.assign(makeEl('dialog'), { open: true })); },
    rt => { rt.el('pEpisodePanel').classList.add('open'); },
    rt => { rt.document.topbar = makeEl('div', 'topbar profile-open'); },
    rt => { rt.document.tbmenu = makeEl('div', 'tbmenu open'); },
    rt => { rt.el('rateMenu').classList.remove('hidden'); },
    rt => { rt.el('qualityMenu').classList.remove('hidden'); },
    rt => { rt.document.activeElement = makeEl('input'); },
  ];
  for (const open of cases) {
    const rt = makeSwRuntime({ controller:true });
    open(rt);
    rt.sw.dispatch('controllerchange');
    assert.equal(rt.el('swUpdateNotice').classList.contains('hidden'), false);
    assert.equal(rt.location.reloadCalls, 0);
    rt.el('swUpdateApply').dispatch('click');
    assert.equal(rt.location.reloadCalls, 1);
    rt.sw.dispatch('controllerchange');
    rt.ctx.flushAppUpdate();
    rt.el('swUpdateApply').dispatch('click');
    assert.equal(rt.location.reloadCalls, 1);
  }
  const rt = makeSwRuntime({ controller:true });
  rt.document.visibilityState = 'hidden';
  rt.sw.dispatch('controllerchange');
  assert.equal(rt.el('swUpdateNotice').classList.contains('hidden'), true);
  rt.document.visibilityState = 'visible';
  rt.document.dispatch('visibilitychange');
  assert.equal(rt.el('swUpdateNotice').classList.contains('hidden'), false);
  rt.el('swUpdateLater').dispatch('click');
  rt.sw.dispatch('controllerchange');
  rt.ctx.flushAppUpdate();
  assert.equal(rt.el('swUpdateNotice').classList.contains('hidden'), true);
  assert.equal(rt.location.reloadCalls, 0);
});

test('P3-2 版本提示：浏览器拒绝本次重载时恢复按钮，允许再次点击', () => {
  const rt = makeSwRuntime({ support:false });
  rt.ctx.noteAppUpdateReady('version');
  const reload = rt.location.reload;
  rt.location.reload = () => { throw new Error('navigation denied'); };
  rt.el('swUpdateApply').dispatch('click');
  assert.equal(rt.el('swUpdateApply').disabled, false);
  assert.match(rt.el('swUpdateText').textContent,/请重试/);
  rt.location.reload = reload;
  rt.el('swUpdateApply').dispatch('click');
  assert.equal(rt.location.reloadCalls, 1);
});

test('P3-2 SW：前后台/focus 的 update 检查不打断；发现 waiting 或 installing→installed 仅提示', async () => {
  const rt = makeSwRuntime({ controller: true });
  rt.window.dispatch('load');
  await flush();
  assert.equal(rt.calls.register, 1);
  rt.reg.waiting = makeWorker('installed');
  rt.window.dispatch('focus');
  await flush();
  assert.ok(rt.calls.getRegistration >= 1, 'focus 应检查注册');
  assert.ok(rt.reg.updateCalls >= 1, 'focus 应调用 reg.update()');
  assert.equal(rt.location.reloadCalls, 0, 'update 检查不得刷新页面');
  assert.equal(rt.ctx.appUpdate.ready, true);
  assert.equal(rt.ctx.appUpdate.reason, 'sw-waiting');
  assert.equal(rt.el('swUpdateNotice').classList.contains('hidden'), false);

  // installing→installed：只给提示，不自动打断播放
  const rt2 = makeSwRuntime({ controller: true });
  const worker = makeWorker('installing');
  rt2.reg.installing = worker;
  rt2.el('player').classList.remove('hidden');
  rt2.document.dispatch('visibilitychange');
  await flush();
  assert.ok(rt2.calls.getRegistration >= 1, '回到前台应检查注册');
  assert.equal(rt2.location.reloadCalls, 0);
  worker.setState('installed');
  assert.equal(rt2.ctx.appUpdate.ready, true, '新 worker 装好应记录待更新');
  assert.equal(rt2.el('swUpdateNotice').classList.contains('hidden'), false, '播放中可自主选择刷新或稍后');
  assert.equal(rt2.location.reloadCalls, 0);
  rt2.el('player').classList.add('hidden');
  rt2.ctx.flushAppUpdate();
  assert.equal(rt2.el('swUpdateNotice').classList.contains('hidden'), false, '播放结束后显示提示');
  assert.equal(rt2.location.reloadCalls, 0);
  // 后台不触发 update 检查
  const before = rt2.calls.getRegistration;
  rt2.document.visibilityState = 'hidden';
  rt2.document.dispatch('visibilitychange');
  await flush();
  assert.equal(rt2.calls.getRegistration, before, '后台 visibilitychange 不应发起 update 检查');
});

function makeVersionRuntime({ version = '0.18.0', server = '0.18.0', fail = false } = {}) {
  const app = read(APP);
  const code = extractCheckVersion(app);
  const calls = { fetch: [], notes: [], reloads: 0, applied: [] };
  const ctx = {
    console, Date, Promise,
    document: { visibilityState: 'visible' },
    state: { serverVersion: server },
    location: { reload() { calls.reloads += 1; } },
    noteAppUpdateReady: (reason) => calls.notes.push(reason),
    applyVersion: (v) => calls.applied.push(v),
    fetch: (url, opts) => { calls.fetch.push({ url, opts }); return fail ? Promise.reject(new Error('offline')) : Promise.resolve({ json: () => Promise.resolve({ version }) }); },
    versionCheckAt: 0,
    versionChecking: false,
  };
  vm.createContext(ctx);
  vm.runInContext(code, ctx, { filename: 'web/app.js#checkVersion' });
  return { ctx, calls };
}

test('P3-2 版本探测：/health 版本变化只发待刷新通知，不直接 location.reload；同版本/首次/失败行为不变', async () => {
  let rt = makeVersionRuntime({ version: '0.19.0', server: '0.18.0' });
  rt.ctx.checkVersionAndReload();
  await flush();
  assert.equal(rt.calls.fetch.length, 1);
  assert.equal(rt.calls.fetch[0].url, '/health');
  assert.equal(rt.calls.reloads, 0, '服务端版本变化不得直接 reload');
  assert.equal(JSON.stringify(rt.calls.notes), JSON.stringify(['version']), '版本变化应交给应用更新提示控制器');
  assert.equal(rt.ctx.versionChecking, false, '检查完成后应复位 checking');
  // 同版本：只更新展示版本
  rt = makeVersionRuntime({ version: '0.18.0', server: '0.18.0' });
  rt.ctx.checkVersionAndReload();
  await flush();
  assert.equal(rt.calls.reloads, 0);
  assert.equal(rt.calls.notes.length, 0);
  assert.equal(JSON.stringify(rt.calls.applied), JSON.stringify(['0.18.0']));
  // 首次：记录版本，不提示不刷新
  rt = makeVersionRuntime({ version: '0.18.0', server: '' });
  rt.ctx.checkVersionAndReload();
  await flush();
  assert.equal(rt.calls.reloads, 0);
  assert.equal(rt.calls.notes.length, 0);
  assert.equal(JSON.stringify(rt.calls.applied), JSON.stringify(['0.18.0']));
  // 请求失败：静默并复位 checking
  rt = makeVersionRuntime({ fail: true });
  rt.ctx.checkVersionAndReload();
  await flush();
  assert.equal(rt.calls.reloads, 0);
  assert.equal(rt.calls.notes.length, 0);
  assert.equal(rt.ctx.versionChecking, false);
});

test('P3-2 SW：源码静态检查——控制器不直接 reload，提示可被用户操作，SW 缓存策略未改敏感媒体', () => {
  const app = read(APP);
  const swBlock = between(app, '// PWA：注册 service worker', '// 版本探测：PWA');
  assert.ok(!/if\s*\(\s*hadSwController\s*\)\s*location\.reload\s*\(/.test(app), '旧的 controllerchange 直接 reload 必须移除');
  assert.ok(!/if\s*\(\s*state\.serverVersion\s*!==\s*v\s*\)\s*\{\s*location\.reload\s*\(/.test(app), '版本探测不得直接 reload');
  assert.ok(swBlock.includes("noteAppUpdateReady('controllerchange')"));
  assert.ok(swBlock.includes('applyAppUpdateNow') && swBlock.includes('dismissAppUpdate'));
  const swjs = read(SW);
  assert.ok(swjs.includes("req.method !== 'GET'"), 'sw.js 仍应只处理 GET');
  assert.ok(swjs.includes("url.pathname.indexOf('/api/') === 0") && (swjs.includes("url.pathname === '/health'") || swjs.includes("startsWith('/health')")), 'sw.js 仍应排除 /api 与 /health，不缓存动态/媒体接口');
  assert.ok(!/controllerchange/.test(swjs), 'sw.js 不应包含 controllerchange 直接刷新逻辑');
});

// TESTS_INSERT

async function main() {
  console.log('P2 frontend regression target=' + ROOT);
  let failed = 0;
  for (const t of tests) {
    try {
      await t.fn();
      console.log('PASS ' + t.name);
    } catch (e) {
      failed += 1;
      const msg = String((e && e.stack) || e).split('\n').slice(0, 4).join(' | ');
      console.log('FAIL ' + t.name + ' :: ' + msg);
    }
  }
  console.log('SUMMARY total=' + tests.length + ' pass=' + (tests.length - failed) + ' fail=' + failed);
  process.exitCode = failed ? 1 : 0;
}
main().catch((e) => { console.error(e); process.exitCode = 1; });
