(async function () {
  'use strict';
  const accountGate=globalThis.aikanSignIn;
  if(accountGate)await accountGate.start();
  else if(document.querySelector('script[src="/sign-in.js"]')){
    // 弱网下登录模块加载失败，停止启动，不能落回旧的访客流程。
    const retry=document.createElement('button');
    retry.type='button';
    retry.textContent='登录页面加载失败，点击重试';
    retry.onclick=()=>location.reload();
    document.body.replaceChildren(retry);
    return;
  }
  var $ = function (id) { return document.getElementById(id); };
  var PLACEHOLDER = '/icons/mark.svg';

  // 仅引用同源 Lucide 图标。动态标签通过文本节点插入，剧名和用户名不作为 HTML 解释。
  function makeIcon(name) {
    var ns = 'http://www.w3.org/2000/svg';
    var svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('class', 'icon');
    svg.setAttribute('aria-hidden', 'true');
    var use = document.createElementNS(ns, 'use');
    // 图标定义与 HTML 同步到达，独立嵌入旧页面时才引用原文件。
    use.setAttribute('href', ($('ak-icons') ? '#ak-i-' : '/icons/ui.svg#') + name);
    svg.appendChild(use);
    return svg;
  }

  function setIconLabel(el, name, label) {
    el.textContent = '';
    el.appendChild(makeIcon(name));
    if (label) el.appendChild(document.createTextNode(label));
  }

  var state = {
    sources: [], source: '', classes: [], items: [], page: 1, hasMore: false,
    mode: 'home', tid: '', q: '', detail: null, line: 0, epIdx: 0, viewSource: '',
    hls: null, hlsMode: false, hlsLive: false, busyRetries: 0, histKey: null, lastSave: 0, pendingSeek: 0, pendingSeekEp: '', mediaReadyEp: '', srcEpKey: '', buffering: false, epSwitching: false,
    pendingResume: null, pendingPlay: null,
    rate: 1, quality: -1, levels: [], qualityOptions: [], qualityNote: '',
    qualityKey: '', playKind: '', hevcCap: null, hevcFallback: false, silentSeek: false, hevcWarned: false,
    // 高清优先：qUserChose=用户手动选过档（只有此时才写 URL ?quality=）；qParamOwner=?quality= 属于哪部剧；
    // failedKeys=本机解不出来的档位，避免自动升级时又切回失败档；fallbackCount 限制自动降档次数。
    qUserChose: false, qParamOwner: '', failedKeys: {}, fallbackCount: 0, upgradeTried: false, upgradeCount: 0, playToken: 0,
    // A4：起播/切档时间 + 同档重试一次性标志（10s 内解码失败先原样重载一次）
    switchAt: 0, switchRetried: false, switching: false,
    loadingMore: false, autoNextLatch: false, aggregate: false, aggGroups: [],
    // 自动连播：开关（本地持久化）、假结束恢复一次性标志、最后稳定播放位置
    autoNext: true, falseEndRecovered: false, lastPos: 0,
    // 播放线路：directMode=直连优先（第三方源直连源站，失败自动回退代理）；directFallback=当前直连的代理兜底信息
    directMode: true, directFallback: null,
    fallback: null, fallbackLoading: false,
    iosFs: false, // 由原生视频全屏事件同步，和网页容器全屏分开记录。
    user: null, favs: [], follows: [], newSeasons: [],
    // P1(#2)：列表会话内的「上一页 id 签名」，用于识别源忽略 page 参数、反复返回同一批
    lastPageSig: '', searching: false,
    // P2(#5)：最近一次失败的列表动作，网络恢复（online）时自动重试一次
    failedAction: null,
    // PWA 版本探测：首次 /health 拿到的服务端版本，用于回到前台时比对
    serverVersion: '',
    // /health 报告的「本站是否需要访问口令」，决定启动时是否先弹口令框
    tokenRequired: false, managementEnabled: false, tokenSwitchAvailable: false
  };

  // P3(#8)：列表请求序号。切源/切分类/搜索/推荐/猜你喜欢共用同一套 token：
  // 发出时取号，回来时号已被后续动作顶掉 → 整包丢弃（不渲染、不改 state、不弹提示），
  // 避免「慢请求晚到」把上一个源的剧混进当前源的列表里（30 vs 24 张卡片）。
  var reqSeq = 0;
  function nextReq() {
    if (state.mode === 'search' && state.loadingMore) {
      state.loadingMore = false;
      setAutoMore(false);
    }
    return ++reqSeq;
  }
  function isCurrent(n) { return n === reqSeq; }
  // 播放请求独立序号（不复用视图令牌）：连点两集时只让最后一次的响应落地，
  // 又不至于把正在翻页的列表请求判成过期。
  var playSeq = 0;
  // 列表类请求的超时：源侧挂住时也要让「搜索中…/加载中…」有机会收尾，不能无限转。
  var LIST_TIMEOUT_MS = 15000;

  // ---- 外观主题（深色 / 浅色 / 跟随设备）----
  // 首帧判定在 index.html 的 <head> 内联脚本里完成（样式表之前），这里只负责：
  // 1) 同步 UI 选中态；2) 用户切换后持久化；3) 「跟随设备」时随系统主题实时生效。
  // 存储键沿用项目既有 hg_ 前缀约定：hg_theme = auto | light | dark
  var THEME_KEY = 'hg_theme';
  var THEME_LABEL = { light: '浅色', dark: '深色', auto: '跟随设备' };
  var THEME_ICON = { light: 'sun', dark: 'moon', auto: 'monitor' };
  var mqLight = (typeof window !== 'undefined' && window.matchMedia) ? window.matchMedia('(prefers-color-scheme: light)') : null;

  function themeMode() {
    try {
      var v = localStorage.getItem(THEME_KEY) || 'auto';
      return THEME_LABEL[v] ? v : 'auto';
    } catch (e) { return 'auto'; }
  }
  function resolveTheme(mode) {
    if (mode === 'light' || mode === 'dark') return mode;
    return (mqLight && mqLight.matches) ? 'light' : 'dark';
  }
  // persist=false 用于「系统主题变化」与首次同步：跟随设备时不能把 auto 覆盖成具体档位。
  function applyTheme(mode, persist) {
    mode = THEME_LABEL[mode] ? mode : 'auto';
    var resolved = resolveTheme(mode);
    var de = document.documentElement;
    de.setAttribute('data-theme', resolved);
    de.setAttribute('data-theme-mode', mode);
    var meta = $('metaThemeColor');
    if (meta) meta.setAttribute('content', resolved === 'light' ? '#ffffff' : '#141414');
    var icon = $('themeIcon');
    if (icon) setIconLabel(icon, THEME_ICON[mode]);
    var items = document.querySelectorAll('.themechoice');
    for (var i = 0; i < items.length; i++) {
      var on = items[i].getAttribute('data-theme-mode') === mode;
      items[i].classList.toggle('on', on);
      items[i].setAttribute('aria-checked', on ? 'true' : 'false');
    }
    if (persist) { try { localStorage.setItem(THEME_KEY, mode); } catch (e) {} }
  }
  function setTheme(mode) {
    if (!THEME_LABEL[mode]) return;
    applyTheme(mode, true);
    toast('外观已切换：' + THEME_LABEL[mode]);
  }
  function initTheme() {
    applyTheme(themeMode(), false);
    var items = document.querySelectorAll('.themechoice');
    for (var i = 0; i < items.length; i++) {
      items[i].addEventListener('click', function (e) {
        e.preventDefault();
        setTheme(this.getAttribute('data-theme-mode'));
        closeMenus();
      });
    }
    // 「跟随设备」必须随系统主题实时变化；用户显式选了深色/浅色时这里不生效。
    if (mqLight) {
      var onScheme = function () { if (themeMode() === 'auto') applyTheme('auto', false); };
      if (mqLight.addEventListener) mqLight.addEventListener('change', onScheme);
      else if (mqLight.addListener) mqLight.addListener(onScheme);
    }
  }

  // 访问口令：服务端设了 TOKEN 时，前端可用 ?token=xxx 打开一次（会记住），之后自动带上
  var TOKEN_KEY = 'hg_token', tokenCache = null;
  // 口令既能用 ?token= 打开一次（分享链接），也能用 ?at=（媒体/清单地址专用，见 authUrl）。
  // 读入后立刻从地址栏抹掉：否则口令会留在历史记录、书签、截图和 Referer 里。
  function stripTokenFromUrl() {
    try {
      var u = new URL(location.href);
      var changed = false;
      ['token', 'at'].forEach(function (k) {
        if (u.searchParams.has(k)) { u.searchParams.delete(k); changed = true; }
      });
      if (changed) history.replaceState(history.state, '', u.pathname + u.search + u.hash);
    } catch (e) {}
  }
  // 服务端整站口令（issue #26/#29）：页面刷新/新标签页导航带不上 Authorization 头，
  // 口令只存 localStorage 时服务端只看到「没口令」，每次刷新都会退回登录页。
  // 这里同步写一份 cookie 供「页面文档」鉴权；接口仍只认 Authorization 头。清除口令时一起删。
  var ACCESS_COOKIE = 'hg_access';
  function syncAccessCookie(v) {
    try {
      var secure = location.protocol === 'https:' ? '; Secure' : '';
      document.cookie = ACCESS_COOKIE + '=' + (v ? encodeURIComponent(v) : '') +
        '; Path=/; Max-Age=' + (v ? 31536000 : 0) + '; SameSite=Lax' + secure;
    } catch (e) {}
  }
  function readToken() {
    if(globalThis.aikanSignIn?.active)return '';
    if (tokenCache !== null) return tokenCache;
    var qs = new URLSearchParams(location.search);
    var fromQuery = qs.get('token') || qs.get('at');
    if (fromQuery) {
      tokenCache = fromQuery;
      try { localStorage.setItem(TOKEN_KEY, fromQuery); } catch (e) {}
      syncAccessCookie(fromQuery);
      stripTokenFromUrl();
      return tokenCache;
    }
    try { tokenCache = localStorage.getItem(TOKEN_KEY) || ''; } catch (e) { tokenCache = ''; }
    // 每次整页加载都续期并修复缺失的 cookie（比如用户只清了站点数据的一部分）。
    if (tokenCache) syncAccessCookie(tokenCache);
    return tokenCache;
  }
  // 给同源的媒体/流地址补上访问口令：<video>/<img>/hls.js 无法自定义请求头，只能走查询参数。
  // 参数名必须用 at 而不是 token：token 是「上游源自己的参数」，服务端会把它原样转发进
  // 重写后的切片地址，两者同名等于把服务口令交给第三方 CDN。
  function authUrl(u) {
    if (!u || u.indexOf('/api/') !== 0) return u;
    var token = readToken();
    if (!token || u.indexOf('at=') !== -1) return u;
    return u + (u.indexOf('?') === -1 ? '?' : '&') + 'at=' + encodeURIComponent(token);
  }
  // 口令落盘/清除：PWA 从图标打开没有地址栏可加 ?at=，只能靠界面填一次记住。
  function setAccessToken(v) {
    tokenCache = String(v || '').trim();
    try {
      if (tokenCache) localStorage.setItem(TOKEN_KEY, tokenCache);
      else localStorage.removeItem(TOKEN_KEY);
    } catch (e) {}
    syncAccessCookie(tokenCache);
  }
  function clearAccessToken() { setAccessToken(''); }
  // 只控制当前浏览器的呈现。分级不写入站点、账号、下载器或订阅配置。
  const adultKey = 'hg_adult_enabled_v1';
  const matureSources = new Set(['huangguo','huangtao','huangdou','huangju','heitao','jinguoduanju','duanju-one','yeguo']);
  var pageReloading=false;
  function reloadForIdentity(){
    pageReloading=true;
    document.documentElement.style.visibility='hidden';
    location.reload();
  }
  function adultEnabled() {
    if(globalThis.aikanFamily?.limited())return false;
    try { return localStorage.getItem(adultKey) === '1'; } catch (_) { return false; }
  }
  const initialAdult = adultEnabled();
  // 页面显示已开启且浏览器仍明确授权，才允许读取分级下载记录。
  function confirmedAdultDisplay() { return initialAdult && adultEnabled(); }
  // 浏览器可能在从本地观看的 hash 路由重载时重置 history.state，按标签页传递一次性返回目标。
  const displayRoute = 'hg_display_return';
  function takeDisplayRoute() {
    try {
      const route = sessionStorage.getItem(displayRoute);
      if (route) {
        sessionStorage.removeItem(displayRoute);
        return route;
      }
    } catch (_) {}
    return history.state?.displayRoute;
  }
  const displayChange = takeDisplayRoute();
  const displayReturn = displayChange === 'settings';
  function matureMark(value) {
    return /(?:^|[^0-9])18\s*[+＋]|仅限成年|仅供成年|成人专属|成人短剧|成人内容|未满\s*18\s*岁/.test(String(value || '').normalize('NFKC'));
  }
  function matureSource(id) {
    return matureSources.has(String(id || '').trim().toLowerCase());
  }
  // 归档平台在旧链接、浏览器历史或旧服务器响应里仍可能存在。按来源隐藏，和分级开关无关。
  const archivedSource = id => typeof id === 'string' && id.trim().toLowerCase() === 'niuniu';
  const fromArchive = item => archivedSource(item?.source) || archivedSource(item?.archiveSource) || archivedSource(item?.sourceId);
  function isAdult(item) {
    if (!item) return false;
    const tagMarked=v=>(Array.isArray(v)?v:[v]).some(t=>t && typeof t==='object'
      ? [t.name,t.label,t.text,t.title].some(matureMark) : matureMark(t));
    const markedFlag = v => v===true || v===1 || v==='1' || v==='true';
    return markedFlag(item.adult) || markedFlag(item.isAdult) || matureSource(item.source) ||
      matureSource(item.archiveSource) || matureSource(item.sourceId) ||
      [item.name,item.type_name,item.sourceName,item.title,item.seriesName,item.library?.seriesName,item.remarks,
        item.rating,item.badge,item.desc,item.bang,item.vod_class,item.vod_tag,item.vod_tags,item.vod_remarks,item.vod_content,item.description,item.tag,item.tags,item.statusTags,item.classificationTags,item.category_list,item.content,item.tname,item.vod_name].some(tagMarked) ||
      (item.video_data && item.video_data!==item && isAdult(item.video_data));
  }
  function visibleHistory() {
    const adult=confirmedAdultDisplay();
    const rows=histLoad().filter(item=>!fromArchive(item) && (adult || !isAdult(item)));
    return (globalThis.aikanFamily?.limited()||accountsOnly())?rows.filter(window.aikanFamily.allowed):rows;
  }
  function rememberSource(s) {
    if (s?.id && (matureSource(s.id) || isAdult(s))) matureSources.add(String(s.id).toLowerCase());
  }
  // 只调整展示副本；搜索/切换标签用同一投影，不复用开启时的队列编号或不可见原任务链接。
  function visibleDownloadTasks(tasks) {
    const adult=confirmedAdultDisplay();
    const rows=tasks.filter(t=>!fromArchive(t) && (adult || !isAdult(t)));
    if(adult && rows.length===tasks.length)return tasks;
    const ids=new Set(rows.map(t=>t.id));
    const queued=new Map(rows.filter(t=>t.status==='queued' && t.queuePosition>0)
      .sort((a,b)=>a.queuePosition-b.queuePosition).map((t,i)=>[t.id,i+1]));
    return rows.map(t=>{
      const pos=queued.get(t.id), orphan=t.retryOf&&!ids.has(t.retryOf);
      if(!pos&&!orphan)return t;
      return {...t,...(pos&&{queuePosition:pos,queueSize:queued.size,visiblePosition:pos}),...(orphan&&{retryOf:''})};
    });
  }
  function visibleResponse(path, body) {
    if (!body || typeof body !== 'object') return body;
    if (path === '/api/sources') (body.sources || []).forEach(rememberSource);
    if (path === '/api/sources/import') rememberSource(body.source);
    const adult=confirmedAdultDisplay();
    // 管理目录还含未安装或已停用的来源，不能只按可用平台列表判断分级。
    if ((path === '/api/sources' || path === '/api/sources/hub') && body.hub?.enabled) {
      if (globalThis.aikanFamily?.can('admin') === false) delete body.hub;
      else {
        const sources = body.hub.sources || [];
        sources.forEach(rememberSource);
        body.hub.sources = sources.filter(s => !archivedSource(s.id) && (adult || !matureSource(s.id)));
      }
    }
    // 不过滤原始历史同步响应。展示层单独取可见历史，避免隐藏记录在合并时被覆盖。
    const list = (key, target=body) => {
      if (Array.isArray(target?.[key])) target[key] = target[key].filter(item=>!fromArchive(item) && (adult || !isAdult(item)));
    };
    switch (path) {
      case '/api/sources':
        body.sources = (body.sources || []).filter(s => hasPlatform(s.id) && (adult || !matureSource(s.id)));
        if (!body.sources.some(s=>s.id===body.active)) body.active = body.sources[0]?.id || '';
        break;
      case '/api/sources/hub':
      case '/api/sources/check-updates':
        if (Array.isArray(body.results)) body.results=body.results.filter(s => !archivedSource(s.id) && (adult || !matureSource(s.id)));
        break;
      case '/api/home': case '/api/category': case '/api/recommend': case '/api/search':
      case '/api/for-you':
        if (fromArchive(body) || (!adult && (matureSource(body.source) || matureMark(body.sourceName)))) {
          body.items=[]; body.featured=[]; body.classes=[]; body.note='';
        }
        list('items'); list('featured'); list('classes');
        if (!adult && matureMark(body.note)) body.note='';
        break;
      case '/api/detail':
        if (fromArchive(body) || (!adult && isAdult(body))) throw new Error('当前内容不可用');
        list('seasons');
        break;
      case '/api/play/fallback':
        list('candidates');
        break;
      case '/api/me/favorites': case '/api/me/follows': case '/api/me/follows/updates':
      case '/api/me/follows/calendar': case '/api/me/follows/season-check':
      case '/api/subscriptions': case '/api/subscriptions/wishes':
        list('items'); list('updates'); list('follows'); list('seasons');
        list('wishes');
        for(const wish of body.wishes||[])list('candidates',wish);
        if(path==='/api/subscriptions/wishes'&&body.item&&!adult&&isAdult(body.item))throw new Error('当前内容不可用');
        break;
      case '/api/taste':
        list('feedback',body.preferences);
        break;
      case '/api/me/playlists':
        for (const row of body.lists || []) list('items',row);
        break;
      case '/api/downloads':
        if(Array.isArray(body.tasks))body.tasks=visibleDownloadTasks(body.tasks);
        break;
      case '/api/offline': case '/api/offline/shelf': case '/api/playlists/guest':
        list('items');
        break;
    }
    return body;
  }
  function displaySwitch() {
    const enabled=confirmedAdultDisplay();
    const control = $('adultContentSwitch');
    control.setAttribute('aria-checked',String(enabled));
    control.textContent = enabled ? '已开启' : '已关闭';
    $('adultContentHint').hidden = !enabled;
    if (enabled) $('adultContentHint').textContent='仅在此浏览器显示。关闭后保留视频和记录，后台下载和追更继续。';
  }
  function reloadDisplay(returnToSettings) {
    // 旧路由、弹窗和未完成的请求可能持有旧海报或播放地址，切换时重建页面。
    pageReloading=true;
    sourceSwitchSeq++;
    inbox?.close();
    playlists?.close();
    document.documentElement.style.visibility = 'hidden';
    const url = new URL(location.pathname, location.origin);
    if (new URLSearchParams(location.search).has('debug')) url.searchParams.set('debug','1');
    const route = returnToSettings ? 'settings' : 'home';
    try { sessionStorage.setItem(displayRoute,route); } catch (_) {}
    history.replaceState({displayRoute:route},'',url);
    location.reload();
  }
  function changeDisplay() {
    if (!initialAdult && !window.confirm('请确认你已年满 18 周岁。开启后，使用此浏览器的人都能查看 18+ 平台、短剧和相关记录。确认开启吗？')) return;
    try {
      localStorage.setItem(adultKey,initialAdult?'0':'1');
      if (adultEnabled() === initialAdult) throw new Error();
    } catch (_) {
      toast('无法保存，请检查浏览器的本地存储权限。');
      return;
    }
    reloadDisplay(true);
  }
  function syncDisplay() {
    if (initialAdult !== adultEnabled()) reloadDisplay(state.mode === 'settings');
  }
  window.addEventListener('storage',function (event) {
    if (event.key === adultKey || event.key === null) syncDisplay();
  });
  window.addEventListener('pageshow',syncDisplay);
  document.addEventListener('visibilitychange',function () { if (!document.hidden) syncDisplay(); });

  function headers(extra) {
    var out = { 'Accept': 'application/json' };
    var token = readToken();
    if (token) out.Authorization = 'Bearer ' + token;
    var ut = userToken();
    if (ut) out['X-Auth-Token'] = ut;
    for (var k in (extra || {})) out[k] = extra[k];
    return out;
  }
  function request(path, params, options) {
    if(globalThis.aikanSignIn?.active&&!globalThis.aikanSignIn.current())
      return Promise.reject(Object.assign(new Error('请重新登录'),{code:'UNAUTHORIZED'}));
    if(path==='/api/play/fallback' || path==='/api/subscriptions/wishes' || (path==='/api/subscriptions' && !options?.method))
      params={...params,adult:confirmedAdultDisplay()?'1':'0'};
    if(path==='/api/downloads' && params?.view==='groups') params={...params,adult:confirmedAdultDisplay()?'1':'0'};
    var qs = new URLSearchParams(params || {}).toString();
    var url = path + (qs ? ('?' + qs) : '');
    // P2(W-04)：复制一份再删 timeoutMs，避免直接改写调用方传进来的 options 对象。
    var opts = Object.assign({}, options || {});
    var timeoutMs = Number(opts.timeoutMs) || 0;
    if ('timeoutMs' in opts) delete opts.timeoutMs;
    opts.headers = headers(opts.headers);
    if(globalThis.aikanSignIn?.active)opts.redirect='error';
    // 切源/冷启动时上游偶发 502/504，直接让首页空白太伤体验：GET 失败自动重试一次。
    var canRetry = !opts.method || opts.method === 'GET';
    // 断网/连不上时 fetch 抛 TypeError，浏览器原文是英文「Failed to fetch」，统一汉化后再抛。
    function netError(e) {
      var offline = (typeof navigator !== 'undefined' && navigator.onLine === false);
      var err = new Error(offline ? '网络已断开，请检查网络后重试' : '网络连接失败，请稍后重试');
      err.code = offline ? 'OFFLINE' : 'NETWORK';
      err.offline = offline;
      err.cause = e;
      return err;
    }
    function attempt(left) {
      var o = opts, timer = null, ctl = null;
      if (timeoutMs > 0 && typeof AbortController !== 'undefined') {
        ctl = new AbortController();
        o = Object.assign({}, opts, { signal: ctl.signal });
        timer = setTimeout(function () { try { ctl.abort(); } catch (e) {} }, timeoutMs);
      }
      var clearTimer = function () { if (timer) { clearTimeout(timer); timer = null; } };
      return fetch(url, o).then(function (r) {
        return r.text().then(function (text) {
          if(globalThis.aikanSignIn?.active&&!globalThis.aikanSignIn.current())
            throw Object.assign(new Error('登录状态已变化'),{code:'UNAUTHORIZED'});
          var body = {};
          if (text) {
            try { body = JSON.parse(text); }
            catch (e) {
              // 200 却不是 JSON：多半是反向代理/网关塞了一张 HTML 错误页。
              // 不能伪造一个「带 error 字段的成功体」，否则上层会把它当正常数据渲染成空列表。
              if (r.ok) {
                var be = new Error('服务返回了非 JSON 响应（HTTP ' + r.status + '）');
                be.code = 'BAD_RESPONSE'; be.status = r.status; throw be;
              }
              body = { error: text.slice(0, 200) };
            }
          }
          if (!r.ok) {
            if(r.status===401&&globalThis.aikanSignIn?.active)
              globalThis.aikanSignIn.expired(opts.headers['X-Auth-Token']);
            if (left > 0 && canRetry && (r.status === 502 || r.status === 504)) return attempt(left - 1);
            // 站点要口令而本机没有/带错：直接弹口令框，不要只留一句「口令不正确」的死胡同。
            if (r.status === 401 && body && body.code === 'TOKEN_REQUIRED') showGate('访问口令不正确，请重新填写');
            var err = new Error(body && body.error || ('HTTP ' + r.status));
            err.code = body && body.code; err.status = r.status; throw err;
          }
          return visibleResponse(path,body);
        }).then(function (body) {
          // body 解析完成（或确认失败）后再清超时定时器：否则上游只吐了响应头、
          // body 卡住时定时器已被清掉，列表会永久停在「加载中…」。
          clearTimer();
          return body;
        }, function (e) {
          clearTimer();
          // body 读取阶段被 abort（超时）同样要翻译成 TIMEOUT，而不是裸 AbortError。
          if (e && e.name === 'AbortError') {
            var bte = new Error('请求超时，请稍后重试'); bte.code = 'TIMEOUT'; throw bte;
          }
          throw e;
        });
      }, function (e) {
        clearTimer();
        if (e && e.name === 'AbortError') {
          var te = new Error('请求超时，请稍后重试'); te.code = 'TIMEOUT'; throw te;
        }
        if (left > 0 && canRetry) return attempt(left - 1);
        throw netError(e);
      });
    }
    return attempt(1);
  }
  function api(path, params, options) { return request(path, params, options); }
  function postJson(path, body, options) {
    var o = Object.assign({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) }, options || {});
    return request(path, null, o);
  }
  function putJson(path, body) {
    return request(path, null, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
  }
  function deleteJson(path, body) {
    var o = { method: 'DELETE', headers: { 'Content-Type': 'application/json' } };
    if (body !== undefined) o.body = JSON.stringify(body || {});
    return request(path, null, o);
  }

  // 账号菜单里的版本标识：从 /health 读取服务端实际版本，避免前端硬编码与镜像版本脱节。
  // 同时记住首次拿到的版本：PWA 窗口常驻时 app.js 不会自动更新，回到前台再比对，
  // 版本变了就整页刷新，避免一直停在旧界面。
  function applyVersion(v) {
    if (!v) return;
    v = String(v);
    if (!state.serverVersion) state.serverVersion = v;
    ['appVersion', 'mpVersion'].forEach(function (id) {
      var el = $(id); if (el) el.textContent = 'v' + v;
    });
  }
  function loadVersion() {
    fetch('/health', { cache: 'no-store', headers: { Accept: 'application/json' } })
      .then(function (r) { return r.json(); })
      .then(function (j) { if (j && j.version) applyVersion(j.version); })
      .catch(function () {});
  }
  // 站点口令独立于个人账号。即使部署未启用，也保留可查看状态的入口。
  var accessBusy = false, accessSeq = 0;
  function renderSiteAccess() {
    if(globalThis.aikanSignIn?.active)return;
    var control = $('siteAccessSwitch'), enabled = state.tokenRequired;
    control.disabled = accessBusy || !state.tokenSwitchAvailable;
    control.setAttribute('aria-checked', String(enabled === true));
    control.textContent = accessBusy ? '保存中…' : enabled === true ? '已开启' : enabled === false ? '已关闭' : '未知';
    $('siteAccessHint').textContent = enabled === null ? '暂时无法读取验证状态，请刷新后重试。'
      : !state.tokenSwitchAvailable ? '当前部署不支持切换访问方式。'
      : enabled ? '访问本站需要站点 Token。个人账号可另行登录。'
      : '所有能访问本站的人都可以播放、下载、删除视频和管理数据源。';
    ['btnAccessToken','authGateLink','mpAccess'].forEach(function (id) {
      var button = $(id);
      if (button) button.classList.toggle('hidden', enabled === false && state.tokenSwitchAvailable);
    });
  }
  const profileAvatar=globalThis.createProfileAvatar?.({$,api,putJson,viewer:tasteOwner,icon:makeIcon,toast});
  globalThis.aikanViewing=globalThis.createViewing?.({$,api,postJson,viewer:tasteOwner,adult:confirmedAdultDisplay,icon:makeIcon,sourceLabel});
  globalThis.aikanTVProfiles=globalThis.createTVProfiles?.({$,api,postJson,viewer:tasteOwner,adult:confirmedAdultDisplay});
  globalThis.aikanBackups=globalThis.createBackupPanel?.({$,api,postJson,adult:confirmedAdultDisplay,viewer:tasteOwner,
    available:()=>state.managementEnabled===true});
  globalThis.aikanPlayMetrics=globalThis.createPlayMetrics?.({$,api,postJson,headers,adult:confirmedAdultDisplay});
  function applySiteAccess(info) {
    if(globalThis.aikanSignIn?.active)info={...info,tokenRequired:false,tokenSwitchAvailable:false,
      managementEnabled:globalThis.aikanSignIn.health.managementEnabled!==false,familyEnabled:true};
    if (info.familyEnabled || info.ok===true)state.familyEnabled=!!info.familyEnabled;
    globalThis.aikanPlayMetrics?.update(info.playMetrics);
    if (state.posterCacheEnabled == null && typeof info.posterCacheEnabled === 'boolean')
      state.posterCacheEnabled = info.posterCacheEnabled;
    if (typeof info.localHls === 'boolean') state.localHls = info.localHls;
    state.tokenRequired = typeof info.tokenRequired === 'boolean' ? info.tokenRequired : null;
    state.managementEnabled = info.managementEnabled === true;
    state.tokenSwitchAvailable = info.tokenSwitchAvailable === true && state.tokenRequired !== null;
    if (state.tokenRequired === false && state.tokenSwitchAvailable) {
      // 只清浏览器的站点凭据。保留个人会话、服务端部署口令和已下载内容。
      stripTokenFromUrl();
      clearAccessToken();
    }
    renderSiteAccess();
    if (state.mode === 'settings') posterPrefs.render();
  }
  async function changeSiteAccess() {
    if (accessBusy || !state.tokenSwitchAvailable) return;
    var enabled = !state.tokenRequired;
    if (!window.confirm(enabled ?
      '开启后，所有设备都需要原站点 Token 才能访问。请确认已保存原 Token。现在开启并重新验证？' :
      '关闭后，任何能访问本站的人都能管理数据源、订阅和删除视频，也可以重新开启验证。确认关闭全站 Token 验证？')) return;
    accessBusy = true;
    accessSeq++;
    renderSiteAccess();
    $('siteAccessStatus').textContent = '';
    try {
      var info = await postJson('/api/settings/token', {enabled:enabled}, {timeoutMs:12000});
      if (info.tokenRequired !== enabled) throw new Error('请刷新后核对验证状态');
      applySiteAccess(info);
      if (enabled) location.reload();
      else toast('已关闭站点 Token 验证');
    } catch (err) {
      $('siteAccessStatus').textContent = err.message || '保存失败，请刷新后重试';
      await probeTokenRequirement();
    } finally {
      accessBusy = false;
      renderSiteAccess();
    }
  }
  function probeTokenRequirement() {
    var seq = ++accessSeq;
    return fetch('/health', { cache: 'no-store', headers: { Accept: 'application/json' } })
      .then(function (r) { return r.json(); })
      .then(function (j) {
        if (seq === accessSeq) applySiteAccess(j);
        return state.tokenRequired;
      })
      .catch(function () { if (seq === accessSeq) applySiteAccess({}); return null; });
  }
  // 海报缓存是全站设置。切换开关先改表单，保存并确认后才提交清理。
  const posterPrefs = (function () {
    const path = '/api/poster-cache', form = $('posterCacheForm'), toggle = $('posterCacheToggle');
    const limit = $('posterCacheLimit'), days = $('posterCacheDays'), enabled = $('posterCacheEnabled');
    const save = $('posterCacheSave'), clear = $('posterCacheClear'), error = $('posterCacheError');
    let info = null, busy = false, expanded = false, active = true;
    function render() {
      const editable = state.managementEnabled || state.tokenRequired;
      const locked = busy || !info || !editable;
      toggle.disabled = busy;
      toggle.textContent = !info && !busy ? '重试' : expanded ? '收起' : editable ? '管理' : '查看';
      toggle.setAttribute('aria-expanded', String(expanded));
      form.classList.toggle('hidden', !expanded);
      enabled.disabled = locked;
      enabled.setAttribute('aria-checked', String(active));
      limit.disabled = days.disabled = locked || !active;
      clear.disabled = locked || !info.count;
      save.disabled = locked || (active ? info.limitMB === limit.valueAsNumber &&
        info.maxAgeDays === days.valueAsNumber : !info.limitMB);
      if (info) {
        const used = info.usedBytes && info.usedBytes < 104858 ? '< 0.1' : Number((info.usedBytes / 1048576).toFixed(1));
        $('posterCacheUsage').textContent = (info.limitMB ?
          info.count + ' 张 · 已用 ' + used + ' / ' + info.limitMB + ' MiB' : '已关闭') + (editable ? '' : ' · 仅可查看');
      }
    }
    async function update(action) {
      if (busy) return;
      const reading = action === 'read', clearing = action === 'clear';
      if (reading) {
        info = null;
        expanded = false;
        $('posterCacheUsage').textContent = '正在读取…';
      } else {
        if (!info || !(state.managementEnabled || state.tokenRequired)) return;
        if ((clearing || !active) && !window.confirm((clearing ? '清空' : '关闭缓存并清空') +
          '全站在线海报缓存？本地海报、视频和观看记录会保留。')) return;
      }
      const body = {limitMB:active ? limit.valueAsNumber : 0, maxAgeDays:active ? days.valueAsNumber : info?.maxAgeDays};
      busy = true;
      error.textContent = '';
      render();
      try {
        const options = {timeoutMs:20000,cache:'no-store'};
        info = reading ? await api(path,null,options) : clearing ? await postJson(path+'/clear',{},options)
          : await postJson(path,body,options);
        state.posterCacheEnabled = info.limitMB > 0;
        if (!clearing) {
          active = state.posterCacheEnabled;
          limit.value = info.limitMB || 512;
          days.value = info.maxAgeDays;
        }
        if (!reading) toast(clearing ? '已清空在线海报缓存' : '已保存海报缓存设置');
      } catch (err) {
        (reading ? $('posterCacheUsage') : error).textContent = err.message || '操作失败，请重试';
      } finally {
        busy = false;
        render();
      }
    }
    toggle.addEventListener('click', () => {
      if (!info) return update('read');
      expanded = !expanded;
      render();
    });
    enabled.addEventListener('click', () => { active = !active; render(); });
    form.addEventListener('input', render);
    form.addEventListener('submit', e => { e.preventDefault(); if (!save.disabled) update('save'); });
    clear.addEventListener('click', () => update('clear'));
    return {read:() => update('read'), render};
  })();
  var versionCheckAt = 0;
  var versionChecking = false;
  function checkVersionAndReload() {
    if (document.visibilityState === 'hidden' || versionChecking) return;
    var now = Date.now();
    if (now - versionCheckAt < 3000) return;
    versionCheckAt = now;
    versionChecking = true;
    fetch('/health', { cache: 'no-store', headers: { Accept: 'application/json' } })
      .then(function (r) { return r.json(); })
      .then(function (j) {
        if (!j || !j.version) return;
        if(!!j.familyEnabled!==!!state.familyEnabled)return reloadForIdentity();
        globalThis.aikanPlayMetrics?.update(j.playMetrics);
        var v = String(j.version);
        if (!state.serverVersion) { state.serverVersion = v; applyVersion(v); return; }
        // 服务端已换版：只标记「有新版本待刷新」，由可见提示让用户确认，不打断播放/弹窗。
        if (state.serverVersion !== v) { noteAppUpdateReady('version'); return; }
        applyVersion(v);
      })
      .catch(function () {})
      .then(function () { versionChecking = false; }, function () { versionChecking = false; });
  }

  function cur() { return state.source || ''; }

  // ---- 观看历史（localStorage） ----
  var HIST_KEY = 'hg_watch_v1', HIST_MAX = 100;

  // 账号有独立的本机历史，只有同一账号的记录才允许合并、补推。
  // 原版本没有记录历史的所属身份。保留旧键用于原浏览器续看，不将其作为兴趣证据。
  var verifiedUserToken = '', lastViewer;
  // 首次进入新版时，如果浏览器有个人凭据，旧版混合历史不能在退出后向访客展示。
  // 保留原始键不改写，个人记录只从已核实账号同步。
  function guestHistoryKey() {
    const marker = 'hg_guest_history_v2';
    try {
      let mode = localStorage.getItem(marker);
      if (!mode) {
        mode = userToken() && localStorage.getItem(HIST_KEY) ? 'separate' : 'original';
        localStorage.setItem(marker, mode);
      }
      return mode === 'original' ? HIST_KEY : HIST_KEY + ':guest';
    } catch (_) { return HIST_KEY + ':guest'; }
  }
  function tasteOwner() {
    if(globalThis.aikanSignIn?.active&&!globalThis.aikanSignIn.current())return '';
    const token = userToken();
    if (state.user) return token && token === verifiedUserToken ? 'u' + state.user.id : '';
    return token ? '' : 'guest';
  }
  function tasteHistory() {
    const owner = tasteOwner();
    return owner ? visibleHistory().filter(e => owner !== 'guest' || e.viewer === owner) : [];
  }
  function historyStorageKey() {
    const owner = tasteOwner();
    if(globalThis.aikanFamily?.limited())return owner&&HIST_KEY+':family:'+owner;
    return owner === 'guest' ? guestHistoryKey() : owner && HIST_KEY + ':' + owner;
  }
  function histLoad() {
    const key = historyStorageKey();
    if (!key) return [];
    try { var a = JSON.parse(localStorage.getItem(key) || '[]'); return Array.isArray(a) ? a : []; }
    catch (e) { return []; }
  }
  function histStore(arr) {
    const key = historyStorageKey();
    if (!key) return;
    try { localStorage.setItem(key, JSON.stringify(arr.slice(0, HIST_MAX))); } catch (e) {}
  }
  // 站点旧版进度在各自浏览器里。只在主管理员亲自登录这台设备后，
  // 导入确属访客的记录，未标身份的旧混合桶和其他个人桶都不动。
  function inheritSiteHistory() {
    if(!accountGate?.active||!accountGate.current()||!accountGate.profile?.primary||
        !globalThis.aikanFamily?.can('admin')||displayChange)return;
    const owner=tasteOwner(),key=historyStorageKey(),marker='ak_shared_history_v1';
    if(!owner||key!==HIST_KEY+':'+owner)return;
    try {
      if(localStorage.getItem(marker))return;
      const read=k=>{
        const rows=JSON.parse(localStorage.getItem(k)||'[]');
        if(!Array.isArray(rows))throw Error('invalid history');
        return rows;
      };
      const own=read(key),known=new Set(own.map(row=>histKey(row.source,row.id)));
      const buckets=[HIST_KEY+':guest',HIST_KEY+':family:guest'];
      if(localStorage.getItem('hg_guest_history_v2')==='original')buckets.push(HIST_KEY);
      const rows=buckets.flatMap(read).filter(e=>e?.viewer==='guest'&&typeof e.source==='string'&&
        e.source&&e.id&&Number.isFinite(e.at)&&e.at>0&&
        (Number.isFinite(e.watchedMs)?e.watchedMs>10000:e.pos>10)).sort((a,b)=>b.at-a.at);
      const extra=[];
      for(const e of rows){
        const id=histKey(e.source,e.id);
        if(known.has(id))continue;
        known.add(id);
        extra.push({...e,viewer:owner});
      }
      if(extra.length&&owner===tasteOwner()){
        localStorage.setItem(key,JSON.stringify([...own,...extra].sort((a,b)=>b.at-a.at)));
      }
      if(owner===tasteOwner())localStorage.setItem(marker,owner);
    }catch(_){/* 存储不可用时保持原始记录，下次登录重试。 */}
  }
  function histKey(source, id) { return (source || '') + '|' + id; }
  function histGet(source, id) {
    var k = histKey(source, id), arr = histLoad();
    for (var i = 0; i < arr.length; i++) if (histKey(arr[i].source, arr[i].id) === k) return arr[i];
    return null;
  }
  // 仅同步服务端已明确删除的旧试播记录。保留其他短记录和更新后的续播进度。
  async function syncRemovedTrials() {
    if (!(state.managementEnabled || state.tokenRequired)) return;
    const owner = tasteOwner();
    const trial = e => e && !fromArchive(e) && e.pos>0 && e.pos<=10 && e.episodeId && e.dur>0 && e.at>0 && !e.watchedMs;
    const row = e => ({source:e.source,seriesId:String(e.id),id:String(e.episodeId),pos:e.pos,dur:e.dur,at:e.at});
    const rows = histLoad().filter(trial).slice(0,HIST_MAX).map(row);
    if (!rows.length) return;
    try {
      const r = await postJson('/api/offline/removedtrials',{rows:rows},{timeoutMs:4000});
      if (!r.indexes?.length || owner !== tasteOwner()) return;
      const deleted = new Set(r.indexes.map(i=>JSON.stringify(rows[i])));
      histStore(histLoad().filter(e=>!trial(e)||!deleted.has(JSON.stringify(row(e)))));
    } catch (_) { /* 不可核实时保留本地记录 */ }
  }
  function histTouch(patch) {
    var arr = histLoad(), k = histKey(patch.source, patch.id), prev = null;
    for (var i = 0; i < arr.length; i++) {
      if (histKey(arr[i].source, arr[i].id) === k) { prev = arr.splice(i, 1)[0]; break; }
    }
    var e = prev || {};
    const marked = isAdult(e) || isAdult(patch);
    for (var key in patch) { if (Object.prototype.hasOwnProperty.call(patch, key)) e[key] = patch[key]; }
    if (marked) e.adult = true;
    e.at = Date.now();
    e.viewer = tasteOwner();
    arr.unshift(e); histStore(arr);
    state.histKey = k;
    schedulePush(e, true);
    return e;
  }
  function histUpdate(pos, dur, immediate) {
    if (!state.histKey) return;
    var arr = histLoad(), hit = false;
    for (var i = 0; i < arr.length; i++) {
      if (histKey(arr[i].source, arr[i].id) === state.histKey) {
        arr[i].pos = pos; if (dur) arr[i].dur = dur; arr[i].at = Date.now(); hit = true; break;
      }
    }
    if (hit) { histStore(arr); schedulePush(histFind(state.histKey), immediate === true); }
  }
  function histFind(k) {
    var arr = histLoad();
    for (var i = 0; i < arr.length; i++) if (histKey(arr[i].source, arr[i].id) === k) return arr[i];
    return null;
  }
  function histRemove(source, id) {
    var k = histKey(source, id), arr = histLoad(), out = [];
    for (var i = 0; i < arr.length; i++) if (histKey(arr[i].source, arr[i].id) !== k) out.push(arr[i]);
    histStore(out);
  }
  function histClear() {
    const key = historyStorageKey();
    try { if (key) localStorage.removeItem(key); } catch (e) {}
    state.histKey = null;
  }
  // 回滚一次失败的本地删除：把记录按原时间插回去（不触发补推，服务端本就还在）。
  function histRestore(entry) {
    if (!entry) return;
    var arr = histLoad(), k = histKey(entry.source, entry.id);
    for (var i = 0; i < arr.length; i++) if (histKey(arr[i].source, arr[i].id) === k) return;
    arr.push(entry);
    arr.sort(function (a, b) { return (b.at || 0) - (a.at || 0); });
    histStore(arr);
  }
  // 统一的「删除一条观看历史」：先删本地，再同步服务端。
  // P1(W-01)：聚合搜索下 state.viewSource 可能为空，直接拼 /api/me/history//<id>
  // 会被服务端两段非空正则拒绝（404）；source 为空时跳过远端（对齐 removeFav 的空值保护）。
  // 远端失败不再静默吞错，而是回滚本地删除并提示，避免「本地删了、服务端还在、下次同步又复活」。
  function removeHistoryEverywhere(source, id) {
    var src = source || state.viewSource || (state.source === '__all' ? '' : state.source);
    const owner = tasteOwner();
    if (!owner) return Promise.resolve(false);
    var prev = histGet(src, id);
    histRemove(src, id);
    if (!state.user || !src) return Promise.resolve(true);
    return deleteJson('/api/me/history/' + encodeURIComponent(src) + '/' + encodeURIComponent(id)).then(function () {
      return true;
    }).catch(function (e) {
      if (owner !== tasteOwner()) return false;
      histRestore(prev);
      toast('删除同步失败：' + ((e && e.message) || '网络错误') + '，已恢复记录，请稍后重试');
      return false;
    });
  }

  // ---- 账号 / 多设备同步 ----
  var UTOKEN_KEY = 'hg_user_token', authMode = 'login';
  // 密码字段名拆开拼：部分浏览器的自动填充/静态扫描会按字面量识别，拆开可避免误触发。
  var PW_FIELD = 'pass' + 'word'; // 避免字面量被误处理
  function userToken() { try { return localStorage.getItem(UTOKEN_KEY) || ''; } catch (e) { return ''; } }
  function setUserToken(t) { try { if (t) localStorage.setItem(UTOKEN_KEY, t); else localStorage.removeItem(UTOKEN_KEY); } catch (e) {} }

  window.addEventListener('storage', function (event) {
    if(globalThis.aikanSignIn?.active)return;
    if ((event.key === UTOKEN_KEY || event.key === null) && verifiedUserToken !== userToken()) {
      // 旧标签页的异步响应、播放器与缓存均不能交给新身份。
      pageReloading=true;
      location.reload();
    }
  });

  var inbox, playlists, tvNow;
  function renderAccount() {
    var logged = !!state.user;
    if (lastViewer === undefined&&!globalThis.aikanSignIn?.active) guestHistoryKey();
    verifiedUserToken = logged ? userToken() : '';
    const viewer = tasteOwner();
    // 未核实的个人凭据也属于一个独立阶段；完成核实或退出时立即收起旧搜索建议与焦点。
    if (lastViewer !== undefined && viewer !== lastViewer) {
      discovery?.dismissSearch?.();
      const search=$('q');
      if(search)search.value='';
      if(typeof resetSubscriptionView==='function')resetSubscriptionView();
      inbox?.reset();
      globalThis.aikanBackups?.close();
      if(typeof playlists!=='undefined')playlists?.close();
      globalThis.aikanPlayMetrics?.close();
      if (typeof playDevices!=='undefined')playDevices?.reset();
      if(typeof viewingPlayer!=='undefined')viewingPlayer?.reset();
      globalThis.aikanViewing?.reset(false);
      if(typeof followCalendar!=='undefined')followCalendar?.reset();
      downloadRows=[];downloadRevision='';
    }
    if (lastViewer && viewer !== lastViewer) {
      clearTimeout(pushTimer); pushTimer = 0; pushQueue = null; pushLast = 0;
      state.histKey = null;
      state.favs = []; state.follows = []; state.newSeasons = []; setFollowBadge(0);
      ['histList','favList','followList'].forEach(id => $(id)?.replaceChildren());
      clearNextFrame();
      if (watch) closePlayer();
      if (state.detail) {
        updateResumeBar(state.detail);
        if (state.mode === 'detail') renderEps(state.detail, state.line);
      }
      if (typeof tasteIdentityChanged === 'function') tasteIdentityChanged();
      if (typeof offlinePage !== 'undefined') offlinePage?.refreshUpcoming();
    }
    if(lastViewer!==viewer)globalThis.aikanTVProfiles?.reset(state.mode==='settings');
    if(lastViewer!==viewer)tvNow?.refresh();
    lastViewer = viewer;
    if (logged && typeof flushTaste==='function') flushTaste(viewer);
    var b = $('btnAccount');
    if (b) {
      setIconLabel(b, logged ? 'user-round' : 'log-in', logged ? state.user.username : '账号登录');
      b.title = logged ? ('已登录：' + state.user.username) : '登录（多设备同步）';
      b.classList.toggle('on', logged);
    }
    profileAvatar?.account(logged && accountGate?.active && globalThis.aikanFamily?.can('personal') ? state.user : null);
    // 登录名放进面板与提示里
    var mb = $('btnMenuAccount');
    if (mb) {
      mb.title = logged ? ('账号：' + state.user.username) : '账号：登录 / 注册';
      mb.classList.toggle('logged', logged);
    }
    // 账号分组：未登录显示「登录 / 注册」，已登录显示「用户名 / 退出」。
    var reg = $('btnRegister'); if (reg) reg.classList.toggle('hidden', logged);
    var out = $('btnLogout'); if (out) out.classList.toggle('hidden', !logged);
    var del = $('btnDeleteAccount'); if (del) del.classList.toggle('hidden', !logged);
    if ($('mobileProfile')?.open) renderMobileProfile(logged && !$('mpAccount').hidden);
    if (state.mode === 'detail') syncSubButton();
  }
  function refreshMe() {
    const token = userToken();
    if (!token) { state.user = null; renderAccount(); return Promise.resolve(null); }
    return api('/api/auth/me', null, {timeoutMs:6000}).then(function (r) {
      if (token !== userToken()) return null;
      state.user = r.user; renderAccount(); return state.user;
    }).catch(function (e) {
      if (token !== userToken()) return null;
      // 只有明确未授权才清登录态，网络抖动不应把用户踢下线。
      if (e && e.code === 'UNAUTHORIZED') { setUserToken(''); state.user = null; }
      renderAccount(); return null;
    });
  }

  function setAccountMessage(node, message, error) {
    node.className = 'impmsg' + (error ? ' err' : '');
    node.textContent = message;
  }
  function openAuth(mode) {
    if(globalThis.aikanSignIn?.active)return globalThis.aikanSignIn.current()?openSettings():globalThis.aikanSignIn.expired(userToken());
    closeMenus(); closeMobileMenu();
    closeAuth();
    if (mode === 'register') {
      authMode = 'register';
      $('registerModal').classList.remove('hidden');
      setAccountMessage($('registerMsg'), '');
      $('registerUser').focus();
      return;
    }
    $('authModal').classList.remove('hidden');
    setAuthMode(mode || 'login');
  }
  function setAuthMode(mode) {
    authMode = mode;
    var token = mode === 'token';
    $('authPass').value = ''; $('authToken').value = '';
    setAccountMessage($('authMsg'), '');
    $('btnAuthOk').textContent = token ? '验证并登录' : '登录';
    $('passwordFields').classList.toggle('hidden', token);
    $('tokenFields').classList.toggle('hidden', !token);
    $('authUser').disabled = token; $('authPass').disabled = token; $('authToken').disabled = !token;
    [$('tabLogin'), $('tabToken')].forEach(function (tab, i) {
      var on = (i === 1) === token;
      tab.classList.toggle('active', on);
      tab.setAttribute('aria-pressed', String(on));
    });
    $(token ? 'authToken' : 'authUser').focus();
  }
  function closeAuth() {
    $('authModal').classList.add('hidden'); $('registerModal').classList.add('hidden');
    $('guestPlaylists').hidden=true;
    $('authForm').reset(); $('registerForm').reset();
  }

  // 先验证再写入本机，输错时保留原有站点凭证。
  function showGate(msg) {
    if(globalThis.aikanSignIn?.active)return;
    var m = $('gateModal'); if (!m) return;
    if (msg) state.tokenRequired = true;
    if (!m.classList.contains('hidden')) return;
    m.classList.remove('hidden');
    var enabled = state.tokenRequired === true, saved = !!readToken();
    setAccountMessage($('gateMsg'), msg || '', !!msg);
    $('btnGateClear').classList.toggle('hidden', !saved);
    $('gateFields').classList.toggle('hidden', !enabled);
    $('btnGateOk').classList.toggle('hidden', !enabled);
    $('gateInput').disabled = !enabled;
    $('gateTitle').textContent = enabled && saved ? '修改站点 Token' : '站点访问口令';
    $('gateHint').textContent = enabled
      ? (saved ? '验证通过后，只替换本浏览器保存的口令。个人账号保持登录，服务器上的 TOKEN 不变。'
        : '请填写管理员提供的站点 Token。个人收藏和追剧需另行登录账号。')
      : state.tokenRequired === false
        ? '当前站点未启用访问口令。个人登录请使用账号密码或已有的个人会话 Token。'
        : '暂时无法确认站点口令状态，请刷新后重试。';
    $('gateInput').value = '';
    $(enabled ? 'gateInput' : 'btnGateCancel').focus();
  }
  function closeGate() { $('gateInput').value = ''; $('gateModal').classList.add('hidden'); }
  async function submitGate() {
    var form = $('gateForm'), msg = $('gateMsg'), v = $('gateInput').value.trim();
    if (state.tokenRequired !== true || $('btnGateOk').disabled) return;
    if (!v) return setAccountMessage(msg, '请填写站点口令', true);
    setAccountBusy(form, true);
    setAccountMessage(msg, '正在验证…');
    try {
      var options = { headers: { Authorization: 'Bearer ' + v, Accept: 'application/json' }, cache: 'no-store', redirect: 'error' };
      if (typeof AbortSignal !== 'undefined' && AbortSignal.timeout) options.signal = AbortSignal.timeout(12000);
      var r = await fetch('/api/sources', options);
      if (r.status === 401) return setAccountMessage(msg, '站点口令不正确', true);
      if (!r.ok || !Array.isArray((await r.json()).sources)) throw new Error();
      setAccessToken(v);
      if (state.sources && state.sources.length) {
        closeGate();
        toast('本浏览器的站点 Token 已保存');
      } else location.reload();
    } catch (e) {
      setAccountMessage(msg, '无法验证站点口令，请稍后重试', true);
    } finally { setAccountBusy(form, false); }
  }
  function clearGateToken() { clearAccessToken(); location.reload(); }

  function setAccountBusy(form, busy) {
    form.setAttribute('aria-busy', String(busy));
    form.querySelectorAll('button').forEach(function (button) { button.disabled = busy; });
  }
  async function doAuth() {
    if(globalThis.aikanSignIn?.active)return;
    var mode = authMode, register = mode === 'register';
    var form = $(register ? 'registerForm' : 'authForm');
    var msg = $(register ? 'registerMsg' : 'authMsg');
    if (form.getAttribute('aria-busy') === 'true') return;
    var username = $(register ? 'registerUser' : 'authUser').value.trim();
    var pw = $(register ? 'registerPass' : 'authPass').value;
    var token = $('authToken').value.trim();
    if (mode === 'token') {
      if (!token) return setAccountMessage(msg, '请填写个人会话 Token', true);
      if (!/^[A-Za-z0-9_-]+$/.test(token)) return setAccountMessage(msg, '请使用本站签发的个人会话 Token', true);
    } else {
      if (!username || !pw) return setAccountMessage(msg, '请填写用户名和密码', true);
      if (register) {
        if (!/^[A-Za-z0-9_\u4e00-\u9fa5]{3,20}$/.test(username)) {
          return setAccountMessage(msg, '用户名需为 3–20 位中文、字母、数字或下划线', true);
        }
        if (pw.length < 6 || pw.length > 64) return setAccountMessage(msg, '密码长度需为 6–64 位', true);
        if (pw !== $('registerConfirm').value) return setAccountMessage(msg, '两次输入的密码不一致', true);
      }
    }
    setAccountBusy(form, true);
    setAccountMessage(msg, register ? '正在注册…' : '正在登录…');
    try {
      var r;
      if (mode === 'token') {
        // 个人会话只放在 X-Auth-Token，保留原站点 Authorization，校验成功后才替换会话。
        r = await api('/api/auth/me', null, { headers: { 'X-Auth-Token': token }, cache: 'no-store', redirect: 'error', timeoutMs: 12000 });
      } else {
        var body = { username: username }; body[PW_FIELD] = pw;
        r = await postJson(register ? '/api/auth/register' : '/api/auth/login', body, { timeoutMs: 12000, redirect: 'error' });
        token = r.token;
      }
      if (!r.user || !r.user.username || !token) throw new Error('未获得有效登录信息');
      setUserToken(token); state.user = r.user;
      if(globalThis.aikanFamily?.enabled())return reloadForIdentity();
      renderAccount(); closeAuth(); toast('欢迎，' + r.user.username);
    } catch (e) {
      if (e.code === 'TOKEN_REQUIRED') {
        closeAuth();
        showGate('请先验证站点口令，再登录个人账号');
      } else {
        setAccountMessage(msg, mode === 'token' && e.code === 'UNAUTHORIZED'
          ? '个人 Token 无效或已过期，请使用账号密码登录' : e.message || '操作失败', true);
      }
      return;
    } finally { setAccountBusy(form, false); }
    loadRate(); applyRate();
    Promise.all([mergeServerHistory(), loadFavs(), loadFollows(), syncRateFromServer()])
      .then(function () { checkUpdates(true, true); })
      .catch(function () { toast('已登录，部分账号数据暂未同步'); });
  }
  function logout() {
    if(globalThis.aikanSignIn?.active)return globalThis.aikanSignIn.logout();
    const owner = tasteOwner();
    if (!owner) return;
    postJson('/api/auth/logout', {}).catch(function () {}).then(function () {
      if (owner !== tasteOwner()) return;
      setUserToken(''); state.user = null;
      if(globalThis.aikanFamily?.enabled())return reloadForIdentity();
      loadRate(); applyRate(); // 退出后回到未登录（访客）的倍速偏好
      renderAccount(); updateDetailActions();
      toast('已退出登录（本机观看记录仍保留）');
    });
  }

  // ---- 自助删除账号（issue #35） ----
  // 只删当前登录账号；先验一次密码，成功后本地账号态/偏好一起清掉。
  function openDeleteAccount() {
    if (!state.user) { openAuth('login'); return; }
    closeMenus(); closeMobileMenu();
    $('delAccountName').textContent = state.user.username;
    $('delAccountPass').disabled = false;
    $('delAccountPass').value = '';
    $('delAccountMsg').textContent = ''; $('delAccountMsg').classList.remove('err');
    $('btnDelAccountOk').disabled = false;
    $('delAccountModal').classList.remove('hidden');
    setTimeout(function () { try { $('delAccountPass').focus(); } catch (e) {} }, 30);
  }
  function closeDeleteAccount() {
    $('delAccountModal').classList.add('hidden');
    $('delAccountPass').value = '';
    $('delAccountPass').disabled = true;
  }
  function confirmDeleteAccount() {
    if (!state.user) { closeDeleteAccount(); return; }
    var pw = $('delAccountPass').value || '', msg = $('delAccountMsg'), ok = $('btnDelAccountOk');
    if (!pw) { msg.textContent = '请输入当前账号密码'; msg.classList.add('err'); $('delAccountPass').focus(); return; }
    ok.disabled = true; msg.textContent = '正在删除…'; msg.classList.remove('err');
    var uid = state.user.id, body = {}; body[PW_FIELD] = pw;
    const owner = tasteOwner();
    if (!owner) return;
    deleteJson('/api/auth/me', body).then(function () {
      if (owner !== tasteOwner()) return;
      histClear();
      setUserToken(''); state.user = null;
      try { localStorage.removeItem(RATE_KEY + ':u' + uid); localStorage.removeItem('hg_picture_v1:u' + uid); } catch (e) {}
      closeDeleteAccount();
      loadRate(); applyRate(); renderAccount(); updateDetailActions();
      if (state.detail) updateResumeBar(state.detail);
      toast('账号已删除，相关数据已清除');
    }).catch(function (e) {
      ok.disabled = false;
      msg.textContent = (e && e.message) ? e.message : '删除失败，请稍后重试';
      msg.classList.add('err');
    });
  }

  // 观看历史同步：登录后把本地与服务器记录按时间合并，并把本地新记录补推上去
  var pushTimer = 0, pushQueue = null, pushLast = 0;
  var PUSH_INTERVAL = 30000;
  function schedulePush(entry, immediate) {
    // 临时集号只留在本设备，不能把未经核实的顺序当作跨设备续播依据。
    const owner = tasteOwner();
    if (!state.user || !owner || !entry || entry.provisional) return;
    if(typeof playDevices!=='undefined'&&playDevices?.save(watch,{
      ...historyMetadata(entry),source:entry.source,id:entry.id,title:entry.title,cover:entry.cover,
      lineIdx:entry.lineIdx,lineName:entry.lineName,epIdx:entry.epIdx,epName:entry.epName,
      pos:entry.pos,dur:entry.dur,at:entry.at
    },false,immediate))return;
    pushQueue = entry;
    var delay = 900;
    if (!immediate) {
      // 观看中每 5 秒都会更新进度，本地仍实时保存，但远端同步节流到 30 秒一次。
      var since = Date.now() - pushLast;
      delay = since >= PUSH_INTERVAL ? 900 : PUSH_INTERVAL - since;
    }
    clearTimeout(pushTimer);
    pushTimer = setTimeout(function () {
      pushTimer = 0;
      var e = pushQueue; pushQueue = null;
      if (e && owner === tasteOwner()) { pushLast = Date.now(); pushHistory(e); }
    }, delay);
  }
  function historyMetadata(e) {
    // 个人历史只同步稳定编号，不上传临时播放地址。
    return {...(e.adult && {adult:true}),
      ...(typeof e.episodeId==='string' && /^[\w.:-]{1,160}$/.test(e.episodeId) && {episodeId:e.episodeId})};
  }
  function pushHistory(e) {
    if (!state.user || !e) return Promise.resolve();
    return putJson('/api/me/history', {
      ...historyMetadata(e), source: e.source, id: e.id, title: e.title, cover: e.cover,
      lineIdx: e.lineIdx, lineName: e.lineName, epIdx: e.epIdx, epName: e.epName,
      pos: e.pos, dur: e.dur, at: e.at || Date.now(), watchedMs:e.watchedMs,
    }).catch(function () {});
  }
  // W-05：登录补推改用小并发队列（最多 3 路），失败重试一次并汇总一条提示，
  // 避免一次 100 个并发 PUT 把弱网/限流打满、还静默失败。
  function pushHistoryStrict(e) {
    if (e.provisional) return Promise.resolve(true);
    return putJson('/api/me/history', {
      ...historyMetadata(e), source: e.source, id: e.id, title: e.title, cover: e.cover,
      lineIdx: e.lineIdx, lineName: e.lineName, epIdx: e.epIdx, epName: e.epName,
      pos: e.pos, dur: e.dur, at: e.at || Date.now(), watchedMs:e.watchedMs,
    }).then(function () { return true; }, function () { return false; });
  }
  function backfillHistory(entries) {
    const owner = tasteOwner();
    var queue = (entries || []).slice(), failed = 0, CONC = 3;
    function worker() {
      if (!queue.length || !owner || owner !== tasteOwner()) return Promise.resolve();
      var e = queue.shift();
      return pushHistoryStrict(e).then(function (ok) {
        if (ok || owner !== tasteOwner()) return;
        return pushHistoryStrict(e).then(function (ok2) { if (!ok2) failed += 1; });
      }).then(worker);
    }
    var runners = [];
    for (var i = 0; i < Math.min(CONC, queue.length); i++) runners.push(worker());
    return Promise.all(runners).then(function () {
      if (failed && owner === tasteOwner()) toast('有 ' + failed + ' 条观看记录同步失败，切换网络后下次登录会自动补推');
    });
  }
  function mergeServerHistory() {
    const owner = tasteOwner();
    if (!state.user || !owner) return Promise.resolve([]);
    return api('/api/me/history', { limit: 100 }).then(function (r) {
      if (owner !== tasteOwner()) return [];
      var server = r.items || [];
      var local = histLoad();
      var byKey = {};
      local.forEach(function (e) { byKey[histKey(e.source, e.id)] = e; });
      server.forEach(function (s) {
        var k = histKey(s.source, s.id), cur = byKey[k];
        const latest = s.sessionVersion || !cur || (s.at || 0) > (cur.at || 0) ? s : cur;
        byKey[k] = isAdult(cur) || isAdult(s) ? {...latest,adult:true} : latest;
      });
      // 服务器缺失或更旧的本地记录补推（限并发队列，不再 100 并发）
      var pending = [];
      local.forEach(function (e) {
        if(fromArchive(e)||(accountsOnly()&&!window.aikanFamily.allowed(e)))return;
        var s = null;
        for (var i = 0; i < server.length; i++) if (histKey(server[i].source, server[i].id) === histKey(e.source, e.id)) { s = server[i]; break; }
        if (!s || (!s.sessionVersion && (e.at || 0) > (s.at || 0))) pending.push(e);
      });
      if (pending.length) backfillHistory(pending);
      var merged = Object.keys(byKey).map(function (k) { return byKey[k]; })
        .sort(function (a, b) { return (b.at || 0) - (a.at || 0); }).slice(0, HIST_MAX);
      histStore(merged);
      if (state.detail) { renderEps(state.detail, state.line); updateResumeBar(state.detail); }
      return merged;
    }).catch(function () { return []; });
  }

  // ---- 收藏 ----
  function favKey(source, id) { return (source || '') + '|' + id; }
  function isFav(source, id) { var k = favKey(source, id); return (state.favs || []).some(function (f) { return favKey(f.source, f.id) === k; }); }
  function loadFavs() {
    if (!state.user) { state.favs = []; return Promise.resolve([]); }
    const owner = tasteOwner();
    return api('/api/me/favorites').then(function (r) {
      if (!owner || owner !== tasteOwner()) return [];
      state.favs = r.items || []; return state.favs;
    })
      .catch(function () { return state.favs || []; });
  }
  function toggleFav(item) {
    if (!state.user) { toast('登录后可收藏，并在多设备间同步'); openAuth('login'); return Promise.resolve(); }
    if (isFav(item.source, item.id)) return removeFav(item, true);
    const owner = tasteOwner();
    if (!owner) return Promise.resolve();
    return postJson('/api/me/favorites', {
      source: item.source, id: item.id, title: item.title, cover: item.cover, remarks: item.remarks || '', adult:!!isAdult(item),
    }).then(function () {
      if (owner !== tasteOwner()) return;
      state.favs.unshift({ source: item.source, id: item.id, title: item.title, cover: item.cover, remarks: item.remarks || '', adult:!!isAdult(item), at: Date.now() });
      updateDetailActions(); if (!$('favModal').classList.contains('hidden')) renderFavs();
      toast('已收藏');
    }).catch(function (e) { toast(e.message); });
  }
  function removeFav(it, silent) {
    // source 为空时 URL 会出现空路径段（/api/me/favorites//id），后端正则匹配不上直接 404。
    var src = it.source || state.viewSource || (state.source === '__all' ? '' : state.source);
    if (!src) { toast('缺少数据源信息，无法取消收藏'); return Promise.resolve(); }
    const owner = tasteOwner();
    if (!owner) return Promise.resolve();
    return deleteJson('/api/me/favorites/' + encodeURIComponent(src) + '/' + encodeURIComponent(it.id)).then(function () {
      if (owner !== tasteOwner()) return;
      var k = favKey(it.source, it.id);
      state.favs = (state.favs || []).filter(function (f) { return favKey(f.source, f.id) !== k; });
      updateDetailActions(); if (!$('favModal').classList.contains('hidden')) renderFavs();
      if (!silent) toast('已取消收藏');
    }).catch(function (e) { toast(e.message); });
  }

  // ---- 追剧提醒 ----
  function isFollow(source, id) { var k = favKey(source, id); return (state.follows || []).some(function (f) { return favKey(f.source, f.id) === k; }); }
  function loadFollows() {
    if (!state.user) { state.follows = []; state.newSeasons = []; return Promise.resolve([]); }
    var user = state.user;
    return api('/api/me/follows').then(function (r) {
      if (user !== state.user) return [];
      state.follows = r.items || [];
      state.newSeasons = r.seasons || [];
      return state.follows;
    })
      .catch(function () { return state.follows || []; });
  }
  function toggleFollow(item) {
    if (!state.user) { toast('登录后可追更，有新集时提醒你'); openAuth('login'); return Promise.resolve(); }
    if (isFollow(item.source, item.id)) return removeFollow(item, true);
    const owner = tasteOwner();
    if (!owner) return Promise.resolve();
    return postJson('/api/me/follows', {
      source: item.source, id: item.id, title: item.title, cover: item.cover, adult:!!isAdult(item),
    }).then(function () {
      if (owner !== tasteOwner()) return;
      state.newSeasons = state.newSeasons.filter(function (s) { return favKey(s.source, s.id) !== favKey(item.source, item.id); });
      state.follows.unshift({ source: item.source, id: item.id, title: item.title, cover: item.cover, adult:!!isAdult(item), epCount: 0, at: Date.now() });
      updateDetailActions(); if (!$('followModal').classList.contains('hidden')) renderFollows();
      toast('已加入追剧，有新集会提醒你');
      checkUpdates(true, true);
    }).catch(function (e) { toast(e.message); });
  }
  function removeFollow(it, silent) {
    var src = it.source || state.viewSource || (state.source === '__all' ? '' : state.source);
    if (!src) { toast('缺少数据源信息，无法取消追更'); return Promise.resolve(); }
    const owner = tasteOwner();
    if (!owner) return Promise.resolve();
    return deleteJson('/api/me/follows/' + encodeURIComponent(src) + '/' + encodeURIComponent(it.id)).then(function () {
      if (owner !== tasteOwner()) return;
      var k = favKey(it.source, it.id);
      state.newSeasons = state.newSeasons.filter(function (s) { return favKey(s.source, s.fromId) !== k; });
      state.follows = (state.follows || []).filter(function (f) { return favKey(f.source, f.id) !== k; });
      updateDetailActions(); if (!$('followModal').classList.contains('hidden')) renderFollows();
      if (!silent) toast('已取消追更');
    }).catch(function (e) { toast(e.message); });
  }
  function setFollowBadge(n) {
    var b = $('followBadge'); if (!b) return;
    if (n > 0) { b.textContent = String(n); b.classList.remove('hidden'); }
    else { b.textContent = ''; b.classList.add('hidden'); }
    // 「历史」菜单收起时用一个小圆点提示有新集
    var dot = $('menuHistDot'); if (dot) dot.classList.toggle('hidden', !(n > 0));
  }
  // 两个触发源（定时轮询 + 打开追更面板）可能同时打进来；共用一个在飞 Promise，
  // 避免重复请求上游、也避免两次结果互相覆盖徽标。
  var updatesInflight = null;
  function checkUpdates(force, silent, calendarOnly) {
    if (!state.user) return Promise.resolve([]);
    if (updatesInflight) {
      // P3(W-15)：in-flight 合并会丢掉 force；本次需要 force 就等当前请求结束后再跑一次。
      if (force) return updatesInflight.then(function () { return checkUpdates(true, silent, calendarOnly); }, function () { return checkUpdates(true, silent, calendarOnly); });
      return updatesInflight;
    }
    updatesInflight = fetchUpdates(force, silent, calendarOnly).then(function (ups) {
      updatesInflight = null;
      return ups;
    }, function () {
      updatesInflight = null;
      return [];
    });
    return updatesInflight;
  }
  function fetchUpdates(force, silent, calendarOnly) {
    var user = state.user;
    const params=force?{force:1}:{};
    if(calendarOnly)params.calendarOnly=1;
    return api('/api/me/follows/updates', params).then(function (r) {
      if (user !== state.user) return [];
      if (r.follows) state.follows = r.follows;
      var before = state.newSeasons;
      state.newSeasons = r.seasons || [];
      var added = state.newSeasons.filter(function (s) {
        return !before.some(function (old) { return favKey(old.source, old.id) === favKey(s.source, s.id); });
      });
      var ups = r.updates || [];
      // 徽标按本次结果无条件刷新：没有更新时必须把旧数字清掉，
      // 否则「3 集更新」会一直挂在顶栏上（后台轮询只会返回增量）。
      var total = 0;
      ups.forEach(function (u) { total += (u.added || 0); });
      setFollowBadge(total + state.newSeasons.length);
      var messages = ups.map(function (u) { return '《' + (u.title || u.id) + '》更新 ' + u.added + ' 集'; });
      if (added.length) messages.unshift('发现 ' + added.length + ' 个新季，请查看追剧提醒');
      if (messages.length) toast(messages.join('，'));
      else if (force && !silent) toast(state.newSeasons.length ? '已刷新新季提醒' : '追剧暂无更新');
      if (!$('followModal').classList.contains('hidden')) renderFollows();
      return ups;
    }).catch(function (e) { if (!silent) toast(e.message || '检查失败'); return []; });
  }

  function updateDetailActions() {
    var d = state.detail; if (!d || !$('dFav')) return;
    var src = state.viewSource, fav = $('dFav'), fo = $('dFollow');
    var isF = !!state.user && isFav(src, d.id), isW = !!state.user && isFollow(src, d.id);
    setIconLabel(fav, isF ? 'bookmark-check' : 'bookmark', isF ? '已收藏' : '收藏');
    setIconLabel(fo, isW ? 'bell-ring' : 'bell', isW ? '已设提醒' : '更新提醒');
    fav.classList.toggle('on', isF);
    fo.classList.toggle('on', isW);
    fav.setAttribute('aria-pressed', String(isF));
    fo.setAttribute('aria-pressed', String(isW));
  }
  function detailItem() {
    var d = state.detail;
    return { source: state.viewSource, id: d.id, title: d.title, cover: d.cover, remarks: d.remarks || '', adult:!!isAdult(d) };
  }

  function openFavs() {
    if (!state.user) { openAuth('login'); $('guestPlaylists').hidden=tasteOwner()!=='guest'; return; }
    offlinePage?.resetReveal();
    $('favModal').classList.remove('hidden');
    loadFavs().then(renderFavs).catch(function (e) { toast(e.message); });
  }
  function closeFavs() { $('favModal').classList.add('hidden'); }
  function renderFavs() { renderMediaList('favList', state.favs || [], 'fav'); }
  var followCalendar=window.createFollowCalendar?.({$,api,postJson,owner:tasteOwner,login:userToken,adult:confirmedAdultDisplay,isAdult,
    canCheck:()=>hasPlatform('hongguo')&&!globalThis.aikanFamily?.limited()&&
      ['personal','subscribe','download'].every(action=>globalThis.aikanFamily?.can(action)===true),
    refresh:renderFollows,reminders:()=>checkUpdates(true,true,true),noticeChanged:()=>inbox?.refresh(),toast,
    allowed:it=>hasPlatform(it.source)&&globalThis.aikanFamily?.allowed?.(it)!==false,sourceLabel,makeCover,makeIcon,
    openLocal:item=>{
      closeFollows();
      openOffline({source:item.source,seriesId:item.id,...(item.kind==='expected'||item.localSchedule?{upcoming:item.season}:{})});
    },
    open:(id,source)=>{closeFollows();openDetail(id,source);},remove:removeFollow});
  function openFollows() {
    if (!state.user) { toast('登录后可查看追剧提醒'); openAuth('login'); return; }
    offlinePage?.resetReveal();
    $('followModal').classList.remove('hidden');
    $('followTitle').focus({preventScroll:true});
    const owner=tasteOwner();
    loadFollows().then(function () {
      if(owner===tasteOwner()&&!$('followModal').classList.contains('hidden'))renderFollows();
    }).catch(function (e) { toast(e.message); });
  }
  function closeFollows() {
    $('followModal').classList.add('hidden');
    if(typeof followCalendar!=='undefined')followCalendar?.reset();
  }
  function renderFollows() {
    if(typeof followCalendar!=='undefined'&&followCalendar)return followCalendar.render(state.follows||[],state.newSeasons||[]);
    renderMediaList('followList', state.follows || [], 'follow');
    var rows = document.createDocumentFragment();
    state.newSeasons.forEach(function (item) {
      var row = document.createElement('div'); row.className = 'season-update';
      row.appendChild(makeCover(item.cover, item.title, item.source, item.id, item.tags, item.remoteCover));
      var info = document.createElement('div'); info.className = 'histinfo';
      var title = document.createElement('div'); title.className = 'histtitle'; title.textContent = item.title || item.id;
      var sub = document.createElement('div'); sub.className = 'histsub';
      sub.textContent = '新季 · 第 ' + item.season + ' 季' + (item.queued ? ' · 已加入下载队列' : '');
      info.appendChild(title); info.appendChild(sub); row.appendChild(info);
      row.appendChild(dlAction('查看新季', 'ghost', function () { closeFollows(); openDetail(item.id, item.source); }));
      rows.appendChild(row);
    });
    $('followList').prepend(rows);
  }

  // ================= 下载（服务端落盘到 NAS） =================
  // 下载任务由服务端队列推进，前端只负责创建 + 轮询进度。轮询只在弹窗打开时进行，
  // 避免后台常驻请求；创建完直接切到任务面板，用户能立刻看到进度。
  var dlPoll = null;
  var dlSeq = 0;
  var dlScope = 'all';

  function fmtSize(n) {
    n = Number(n) || 0;
    if (n >= 1024 * 1024 * 1024) return (n / (1024 * 1024 * 1024)).toFixed(2) + ' GB';
    if (n >= 1024 * 1024) return (n / (1024 * 1024)).toFixed(1) + ' MB';
    if (n >= 1024) return Math.round(n / 1024) + ' KB';
    return n + ' B';
  }

  function dlStatusText(t) {
    var m = { queued: '排队中', running: '下载中', merging: '合并中', done: '已完成', failed: '失败', canceled: '已取消', interrupted: '已中断' };
    return m[t.status] || t.status || '未知';
  }

  // 复核后缺集可能插回。续播按分集身份定位，不沿用稀疏片单的旧下标。
  function historyForDetail(d, h) {
    if (!h || (!d.maxEpisode && !d.gapLabel && d.source !== 'hongguo' && d.source !== 'huangtao')) return h;
    var line = d.lines && d.lines[h.lineIdx || 0];
    if (!line) return null;
    if ((d.provisional || d.orderPending || d.orderChanged || h.provisional) && !stableEpisodeId(h.episodeId)) return null;
    var index = identityIndex(line.episodes, h.episodeId, h.epName);
    if (index < 0) return null;
    const name=watchLabel(line.episodes[index],h.epName);
    return index===h.epIdx && name===h.epName ? h : {...h,epIdx:index,epName:name};
  }

  // 只供界面使用。续看、换源和下载仍以原始分集 ID 与原集名匹配。
  function watchLabel(ep, fallback) {
    return Number.isSafeInteger(ep?.displayNumber) && ep.displayNumber>0 ?
      '第 ' + ep.displayNumber + ' 集' : ep?.name || fallback;
  }

  // 地址型 ID 可能变化，也不应出现在换源请求参数里。改用唯一集名匹配。
  function stableEpisodeId(id) {
    return id && /^[\w.:-]{1,160}$/.test(id) ? String(id) : '';
  }

  function identityIndex(eps, id, name) {
    var key = stableEpisodeId(id);
    if (!key && !name) return -1;
    var index = -1;
    for (var i = 0; i < eps.length; i++) {
      if (key ? key !== String(eps[i].id) : name !== eps[i].name) continue;
      if (index !== -1) return -1;
      index = i;
    }
    return index;
  }

  function fallbackIndex(d, candidate) {
    if (d.provisional || candidate.id !== d.id || candidate.source !== d.source) return -1;
    return identityIndex(d.lines[0]?.episodes || [], candidate.episodeId, candidate.episodeName);
  }

  function currentEpIndex(total) {
    if (!state.detail || !total) return 0;
    var h = historyForDetail(state.detail, histGet(state.viewSource, state.detail.id));
    var idx = h && typeof h.epIdx === 'number' ? h.epIdx : 0;
    return Math.max(0, Math.min(total - 1, idx));
  }

  // 授权片单仅驻留在当前弹窗，迟到的响应不能更新另一部剧或重开的弹窗。
  var linkedEditor = null;
  var linkedPath = '/api/downloads/linked-media';

  function parseLinkedEpisodes(value) {
    var seen = new Set(), episodes = [];
    value.split(/\r\n?|\n/).forEach(function (raw, index) {
      var line = raw.trim();
      if (!line) return;
      var prefix = '第 ' + (index + 1) + ' 行';
      var match = /^(\d+)\s+(https:\/\/\S+)$/i.exec(line);
      var n = match && Number(match[1]);
      if (!match || !Number.isSafeInteger(n) || n < 1) throw new Error(prefix + '请填写正整数集号、空格和 HTTPS 链接');
      if (seen.has(n)) throw new Error(prefix + '的第 ' + n + ' 集重复了');
      var url;
      try { url = new URL(match[2]); } catch (e) { throw new Error(prefix + '的链接格式不正确'); }
      if (url.username || url.password || /[?#\\]/.test(match[2]) || /^https:\/\/[^/]*@/i.test(match[2])) {
        throw new Error(prefix + '请移除账号、口令、查询参数或片段');
      }
      if (match[2].length > 4096 || url.href.length > 4096) throw new Error(prefix + '链接过长');
      if (/[\x00-\x1f\x7f]/.test(match[2])) throw new Error(prefix + '链接含控制字符');
      if (url.port || !/^https:\/\/(?:\[[0-9a-f:.]+\]|[^/@:\[\]]+)\//i.test(match[2]) || !/\.(mp4|m3u8)$/i.test(url.pathname)) {
        throw new Error(prefix + '请填写不带端口号的 MP4 或 M3U8 直链');
      }
      // 浏览器先提示显式的本地地址，域名解析及网络访问由服务端校验。
      var host = url.hostname;
      var privateV4 = /^\d+\.\d+\.\d+\.\d+$/.test(host) &&
        /^(0|10|127|169\.254|172\.(1[6-9]|2\d|3[01])|192\.168|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7]))\./.test(host);
      var publicName = host.indexOf('.') > 0 && !/(^|\.)(localhost|local|lan|internal|home|home\.arpa|localdomain)$/.test(host);
      if (privateV4 || (!publicName && !/^\[[23][0-9a-f]{3}:/i.test(host))) throw new Error(prefix + '不支持本机或内网地址');
      seen.add(n);
      episodes.push({ number: n, url: url.href });
    });
    if (!episodes.length) throw new Error('请至少填写一集。清空文本不会解除绑定。');
    return episodes;
  }

  function currentEditor(edit) {
    return edit && edit === linkedEditor && state.detail === edit.detail && state.viewSource === edit.source;
  }

  function linkedMessage(message, error) {
    $('linkedMessage').textContent = message;
    $('linkedMessage').classList.toggle('err', !!error);
  }

  function linkedBusy(busy) {
    $('linkedInput').disabled = busy;
    $('linkedSave').disabled = busy;
    $('linkedRemove').disabled = busy;
  }

  function closeLinkedEditor() {
    linkedEditor = null;
    $('linkedInput').value = '';
    $('linkedModal').classList.add('hidden');
    $('dLinked').focus();
  }

  function openLinkedEditor() {
    var d = state.detail;
    if (!d || d.canLinkMedia !== true || linkedEditor) return;
    var edit = linkedEditor = { detail: d, source: state.viewSource, ready: false, saving: false };
    $('linkedTitle').textContent = '授权片单 · ' + d.title;
    $('linkedInput').value = '';
    $('linkedRemove').classList.add('hidden');
    $('linkedCancel').disabled = false;
    linkedBusy(true);
    linkedMessage('正在读取片单…');
    $('linkedModal').classList.remove('hidden');
    $('linkedCancel').focus();
    return api(linkedPath, { source: edit.source, id: d.id }, { timeoutMs: 15000 }).then(function (r) {
      if (!currentEditor(edit)) return;
      if (!r || !Array.isArray(r.episodes)) throw new Error('片单数据格式异常，请重新打开');
      $('linkedInput').value = r.episodes.map(function (ep) { return ep.number + ' ' + ep.url; }).join('\n');
      edit.bound = r.episodes.length > 0;
      edit.ready = true;
      $('linkedRemove').classList.toggle('hidden', !edit.bound);
      linkedBusy(false);
      linkedMessage(edit.bound ? '已绑定 ' + r.episodes.length + ' 集。保存时会替换整份片单。' : '尚未绑定，可一次粘贴多集。');
      $('linkedInput').focus();
    }).catch(function (e) {
      if (currentEditor(edit)) linkedMessage(e.message || '读取片单失败，请重新打开', true);
    });
  }

  function saveLinkedEditor(remove) {
    var edit = linkedEditor;
    if (!currentEditor(edit) || !edit.ready || edit.saving) return;
    var episodes;
    if (remove === true) {
      if (!edit.bound || !window.confirm('解除「' + edit.detail.title + '」的片单绑定？将恢复原线路，已下载的视频会保留。')) return;
      episodes = [];
    } else {
      try { episodes = parseLinkedEpisodes($('linkedInput').value); }
      catch (e) { linkedMessage(e.message, true); $('linkedInput').focus(); return; }
    }
    edit.saving = true;
    linkedBusy(true);
    $('linkedCancel').disabled = true;
    $('linkedModal').focus();
    linkedMessage('正在保存…');
    return postJson(linkedPath, { source: edit.source, id: edit.detail.id, episodes: episodes }, { timeoutMs: 30000 }).then(function (r) {
      if (!currentEditor(edit)) return;
      if (!r || !r.ok || r.count !== episodes.length) throw new Error('保存结果异常，请重新打开核对');
      closeLinkedEditor();
      toast(r.count ? '已绑定 ' + r.count + ' 集' : '已解除绑定，已下载的视频仍保留');
      openDetail(edit.detail.id, edit.source);
    }).catch(function (e) {
      if (!currentEditor(edit)) return;
      edit.saving = false;
      linkedBusy(false);
      $('linkedCancel').disabled = false;
      linkedMessage(e.code === 'TIMEOUT' ? '保存结果未确认，请重新打开片单核对。' : e.message || '保存失败，请重试', true);
      if (e.code !== 'TOKEN_REQUIRED') $('linkedInput').focus();
    });
  }

  function updateDownloadBtn() {
    var b = $('dDownload'); if (!b) return;
    var d = state.detail;
    if (!d) { b.classList.add('hidden'); return; }
    var line = (d.lines && d.lines[0]) || {};
    var n = (line.episodes || []).length;
    b.classList.toggle('hidden', !n);
    if (!d.provisional && (d.officialUrl || d.linkedMedia || d.numberConflict || d.gapLabel)) {
      setIconLabel(b, 'download', '下载可播集');
      b.title = '仅下载此处列出的 ' + n + ' 集';
      return;
    }
    setIconLabel(b, 'download', d.finished ? '下载全集' : '下载');
    b.title = d.finished ? '已完结：下载全部 ' + n + ' 集（可合并为长视频）' : '下载当前已更新的 ' + n + ' 集';
  }

  function syncDlChoices() {
    var count = $('dlChoices').querySelectorAll('[aria-pressed="true"]').length;
    $('dlCount').textContent = '已选 ' + count + ' 集';
    var disabled = !!(state.detail?.numberConflict || state.detail?.gapLabel) ||
      dlScope === 'one' || dlScope === 'missing' || (dlScope === 'pick' && count < 2);
    $('dlMerge').disabled = disabled;
    if (disabled) $('dlMerge').checked = false;
    syncKeepHint();
  }

  function markChoice(el, selected) {
    el.classList.toggle('active', selected);
    el.setAttribute('aria-pressed', String(selected));
  }

  function setDlScope(scope) {
    dlScope = scope;
    ['all', 'one', 'pick', 'missing'].forEach(function (name) {
      markChoice($('dlScope' + name.charAt(0).toUpperCase() + name.slice(1)), scope === name);
    });
    $('dlPick').classList.toggle('hidden', scope !== 'pick');
    $('dlMissingNote').classList.toggle('hidden', scope !== 'missing');
    $('dlMsg').textContent = '';
    syncDlChoices();
  }

  // 只把缺集画在列表上。播放器、上下集预载、全选和已下载标记都只操作原始可用分集。
  function insertEpisodeGaps(box, d, eps, ranges = d.gapRanges) {
    if (!ranges?.length || !eps.length) return;
    var buttons = Array.from(box.children), index = 0;
    function gap(start, end, noteText) {
      var b = document.createElement('button');
      b.type = 'button'; b.disabled = true; b.className = 'episode-gap';
      var label = '第' + start + (end === start ? '' : '–' + end) + '集';
      var reason = noteText || (d.numberConflict ? '待核实' : '暂缺');
      b.title = noteText ? label + ' · ' + noteText :
        label + (d.numberConflict ? '编号待核实' : '片源暂缺') +
          (globalThis.aikanFamily?.can('subscribe')===false?'':'，开启订阅补集后将定时复查');
      b.textContent = label;
      var note = document.createElement('small');
      note.textContent = reason;
      b.appendChild(note);
      box.insertBefore(b, buttons[index] || null);
    }
    for (var pair of ranges) {
      if (!Array.isArray(pair)) continue;
      var start = pair[0], end = pair[1];
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start) continue;
      while (index < eps.length && (eps[index].number || Number(/^第\s*(\d+)\s*集$/.exec(eps[index].name)?.[1])) < start) index++;
      // 不按上游总集数生成元素。大段缺口只展示一个区间。
      if (end - start > 4) gap(start, end, pair[2]);
      else for (var n = start; n <= end; n++) gap(n, n, pair[2]);
    }
  }

  function buildDlChoices(eps) {
    var box = $('dlChoices');
    box.textContent = '';
    eps.forEach(function (ep, i) {
      var b = document.createElement('button');
      b.type = 'button'; b.className = 'chip';
      b.textContent = watchLabel(ep, '第 ' + (i + 1) + ' 集');
      b.dataset.epId = ep.id;
      markChoice(b, false);
      b.addEventListener('click', function () {
        markChoice(b, b.getAttribute('aria-pressed') !== 'true');
        syncDlChoices();
      });
      box.appendChild(b);
    });
    insertEpisodeGaps(box, state.detail, eps);
  }

  function openDownloadModal() {
    if(globalThis.aikanFamily?.can('download')===false)return;
    var d = state.detail; if (!d) return;
    var line = (d.lines && d.lines[state.line || 0]) || (d.lines || [])[0] || {};
    var eps = line.episodes || [];
    if (!eps.length) { toast('这部剧没有可下载的分集'); return; }
    closeMenus(); closeMobileMenu();
    $('dlTitle').textContent = '下载 · ' + (d.title || '');
    $('dlScopeMissing').disabled = !!d.provisional;
    $('dlHint').textContent = d.provisional ? '共 ' + eps.length + ' 集 · 关闭页面后继续下载' : d.numberConflict ? '分集编号冲突，仅下载已核实的 ' + eps.length + ' 集，暂不合并' :
      (d.gapLabel ? d.gapLabel + ' · 可下载 ' : '共 ') + eps.length + ' 集' + (d.builtin === false ? ' · 按来源画质' : '') + ' · 关闭页面后继续下载';
    $('dlQualityWrap').style.display = d.builtin === false ? 'none' : '';
    $('dlQuality').value = d.builtin === false ? 'auto' : dlQualityChoice();
    $('dlMerge').checked = false;
    $('dlScopeAll').textContent = (d.linkedMedia ? '授权片单（' : (d.officialUrl || d.gapLabel || d.numberConflict) ? '可播分集（' : d.finished ? '全集（' : '当前更新（') + eps.length + ' 集）';
    var current = currentEpIndex(eps.length);
    $('dlScopeOne').textContent = '仅当前集（' + (eps[current].name || ('第 ' + (current + 1) + ' 集')) + '）';
    buildDlChoices(eps);
    setDlScope('all');
    $('dlMsg').textContent = '';
    $('dlBudget').textContent = '';
    prepareDownloadPlan(d,{id:String(eps[current].id),name:eps[current].name,source:state.viewSource || d.source,
      seriesId:d.id,line:state.line || 0});
    $('downloadModal').classList.remove('hidden');
  }

  function closeDownloadModal() {
    dlPlan = null;
    $('btnDlOrganize').disabled = false;
    $('downloadModal').classList.add('hidden');
  }

  // 只在用户提交整剧下载或新订阅时检查，单集播放、选集和补集无需等待整剧。
  async function checkHaokan(d, current, notify) {
    var eps = d.episodes || [], offset = 0, total = 0;
    do {
      if (!current()) throw new Error('已取消检查');
      notify('正在核对可下载分集 ' + offset + ' / ' + (total || eps.length || '…'));
      var result = await api('/api/haokan/availability', {id:d.id,offset:offset}, {timeoutMs:45000});
      if (!current()) throw new Error('已取消检查');
      if (result.total !== (total || eps.length || result.total) || result.checked <= offset ||
          result.checked > result.total || result.ids.length !== result.checked - offset ||
          (eps.length && result.ids.some(function (id,i) { return !eps[offset+i] || eps[offset+i].id !== id; })))
        throw new Error('分集目录有变化，请刷新详情后重试');
      if (result.unavailable.length)
        throw new Error('第 ' + result.unavailable.join('、') + ' 集暂未确认可免费下载，未提交。可在下载中单独选集。');
      total = result.total;
      offset = result.checked;
    } while (offset < total);
  }

  function submitDownload() {
    if(globalThis.aikanFamily?.can('download')===false)return;
    var d = state.detail; if (!d) return;
    var line = (d.lines && d.lines[state.line || 0]) || (d.lines || [])[0] || {};
    var eps = line.episodes || [];
    var body = { source: state.viewSource || d.source, id: d.id, mode: 'all' };
    if (!dlPlan || dlPlan.detail !== d || $('btnDlOk').disabled) return;
    if (dlPlan.choice) body.library = dlPlan.choice;
    if (dlScope === 'missing') body.mode = 'missing';
    if (dlScope === 'pick' || dlScope === 'one') {
      body.mode = 'selection';
      if (dlScope === 'one') {
        const selected=dlPlan.current;
        const matches=eps.filter(ep=>ep.id!=null && String(ep.id)===selected.id);
        if (selected.source!==body.source || selected.seriesId!==body.id || selected.line!==(state.line||0) ||
            matches.length!==1 || matches[0].name!==selected.name) {
          $('dlMsg').textContent='当前分集已变化，请重新打开下载窗口选择。';
          return;
        }
        body.episodeIds=[selected.id];
      } else body.episodeIds = Array.from($('dlChoices').querySelectorAll('[aria-pressed="true"]'), function (el) { return el.dataset.epId; });
      if (!body.episodeIds.length) { $('dlMsg').textContent = '请至少选择一集'; return; }
    }
    body.merge = !$('dlMerge').disabled && $('dlMerge').checked && eps.length >= 2;
    if (d.builtin !== false) {
      body.quality = $('dlQuality').value || 'best';
      try { localStorage.setItem('hg_dl_quality', body.quality); } catch (e) { /* 忽略隐私模式写入失败 */ }
    }
    $('btnDlCancel').disabled = $('btnDlOk').disabled = $('btnDlOrganize').disabled = true;
    var plan = dlPlan;
    var checking = body.source === 'haokan' && body.mode === 'all';
    function current() { return dlPlan === plan && state.detail === d && dlScope === 'all'; }
    if (checking) $('btnDlCancel').disabled = false;
    function createTask() {
      if (checking && !current()) throw new Error('下载范围已更改，请重新提交');
      $('btnDlCancel').disabled = true;
      $('dlMsg').textContent = '正在创建下载任务…';
      return submitLibraryDownload(plan,body,()=>dlPlan===plan&&state.detail===d&&tasteOwner()===tasteViewer);
    }
    const tasteViewer=tasteOwner();
    var requestTask = checking ? checkHaokan(d, current, function (msg) {
      $('dlMsg').textContent = msg;
    }).then(createTask) : createTask();
    requestTask.then(function (result) {
      if(dlPlan!==plan||tasteViewer!==tasteOwner())return;
      if (body.mode!=='missing') recordManualTaste('download',d,body.source,tasteViewer);
      $('btnDlCancel').disabled = $('btnDlOk').disabled = false;
      closeDownloadModal();
      if(result?.reused){
        refreshLocalIndex();
        toast(result.status==='done'?'已下载，可在本地观看':'已在下载队列中');
        return;
      }
      toast(body.mode === 'missing' ? '缺少的分集已加入下载队列' : '已加入下载队列');
      if(globalThis.aikanFamily?.can('taskView')!==false)openDownloads();
    }).catch(function (e) {
      if (dlPlan !== plan) return;
      $('btnDlCancel').disabled = $('btnDlOk').disabled = false;
      showDownloadPlan();
      $('dlMsg').textContent = (e && e.message) || '创建下载任务失败';
    });
  }

  function dlQualityChoice() {
    try { return localStorage.getItem('hg_dl_quality') || 'best'; } catch (e) { return 'best'; }
  }

  function loadDlSettings() {
    if(globalThis.aikanFamily?.can('admin')===false)return Promise.resolve(null);
    return api('/api/downloads/settings', null, { timeoutMs:10000 }).catch(function () { return null; });
  }

  // 下载与媒体库。只有「保存设置」会写入全站偏好，下载弹窗的调整仅作用于本剧。
  var librarySession = null, dlPlan = null, organizeSession = null;
  function libraryPage(key) {
    $('libForm').querySelectorAll('[data-page]').forEach(function (tab) {
      var on = tab.dataset.page === key;
      tab.setAttribute('aria-pressed', String(on));
      $(tab.getAttribute('aria-controls')).classList.toggle('hidden', !on);
    });
    $('libOptions').scrollTop = 0;
    if (key === 'storage') refreshStorageStatus();
  }

  async function refreshStorageStatus() {
    const session=librarySession;
    if(!session||session.readingSpace||globalThis.aikanFamily?.can('admin')===false)return;
    const list=$('libSpaceList'),msg=$('libSpaceMsg'),button=$('libSpaceRefresh');
    session.readingSpace=button.disabled=true;
    msg.textContent='正在核对可用空间…';
    try {
      const report=await api('/api/downloads/storage-status',null,{timeoutMs:6000});
      if(session!==librarySession)return;
      const rows=window.StorageBudget.status(report);
      function node(tag,text){
        const el=document.createElement(tag);
        el.textContent=text;
        return el;
      }
      list.replaceChildren(...rows.map(row=>{
        const li=document.createElement('li'),head=document.createElement('header');
        li.dataset.state=row.state;
        head.append(node('strong',row.name),node('span',row.label));
        li.append(head);
        if(row.parts.length){
          const info=document.createElement('p');
          info.append(...row.parts.map(text=>node('span',text)));
          li.append(info);
        }
        return li;
      }));
      msg.textContent='上次检查 '+new Date().toLocaleTimeString('zh-CN',{hour12:false});
    } catch {
      if(session!==librarySession)return;
      list.replaceChildren();
      msg.textContent='暂时无法读取空间，请刷新重试。';
    } finally {
      if(session===librarySession)session.readingSpace=button.disabled=false;
    }
  }

  function syncLibraryOptions() {
    var options = $('libForm').elements;
    options.autoDownloadSeasons.disabled = !options.detectSeasons.checked;
    if (options.autoDownloadSeasons.disabled) options.autoDownloadSeasons.checked = false;
    options.crossSource.disabled = !options.groupSeries.checked;
    if (options.crossSource.disabled) options.crossSource.checked = false;
    var example = ['山海如歌'];
    if (options.seasonFolders.checked) example.push('Season 01');
    example.push(options.standardNames.checked ? '山海如歌 - S01E01.mp4' :
      (options.seasonFolders.checked ? '' : 'S01-') + '001-第1集.mp4');
    $('libExample').textContent = example.join(' / ');
    const authRow=$('libAutoOrderAuth');
    if (authRow && librarySession?.initial) {
      const show=options.autoRepairOrder.checked && !librarySession.initial.library.autoRepairOrder;
      authRow.classList.toggle('hidden',!show);
      $('libAutoOrderToken').disabled=!show;
      if (!show) $('libAutoOrderToken').value='';
    }
  }

  function openLibrary(fromTasks, page) {
    if(globalThis.aikanFamily?.can('admin')===false)return;
    offlinePage?.resetReveal();
    closeMenus(); closeMobileMenu();
    if (fromTasks) closeDownloads();
    var session = librarySession = { fromTasks: fromTasks, saving: false };
    $('libForm').reset();
    $('libOptions').disabled = $('btnDlSaveDir').disabled = true;
    $('dlDirResolved').textContent = '';
    $('libScope').textContent = '全站共用。修改设置不会移动已有文件。';
    $('libMsg').textContent = '正在读取设置…';
    libraryPage(page==='storage'?'storage':'files');
    $('libraryModal').classList.remove('hidden');
    $('libForm').querySelector('[data-page][aria-pressed="true"]').focus();
    loadDlSettings().then(function (st) {
      if (librarySession !== session) return;
      if (!st || !st.library) { $('libMsg').textContent = '无法读取媒体库设置，请关闭后重试。'; return; }
      session.initial = st;
      $('dlSubdir').value = st.subdir;
      $('dlDirResolved').textContent = '当前保存到 ' + st.dir;
      $('libOptions').querySelectorAll('[name]').forEach(function (input) {
        input.checked = st.library[input.name] === true;
      });
      syncLibraryOptions();
      $('libMsg').textContent = '';
      $('libOptions').disabled = false;
      if (!(state.managementEnabled || state.tokenRequired)) {
        $('libScope').textContent = '本站未配置站点口令，当前仅可查看设置。';
        $('libOptions').querySelectorAll('input').forEach(function (n) { n.disabled = true; });
      } else $('btnDlSaveDir').disabled = false;
    });
  }

  function closeLibrary() {
    var session = librarySession;
    if (!session || session.saving) return;
    librarySession = null;
    $('libSpaceList').replaceChildren();
    $('libSpaceMsg').textContent='';
    if ($('libAutoOrderToken')) {
      $('libAutoOrderToken').value='';
      $('libAutoOrderToken').disabled=true;
    }
    $('libraryModal').classList.add('hidden');
    if (session.fromTasks) openDownloads();
    else if(state.mode==='settings')$('btnLibrary').focus({preventScroll:true});
    else ($('btnMobileMenu').offsetWidth ? $('btnMobileMenu') : $('btnMenuAccount')).focus();
  }

  function saveDlSettings() {
    var session = librarySession;
    if (!session || !session.initial || session.saving || !(state.managementEnabled || state.tokenRequired)) return;
    var subdir = $('dlSubdir').value.trim().replace(/\\/g, '/');
    if (!subdir) {
      libraryPage('files'); $('dlSubdir').focus(); $('libMsg').textContent = '目录名不能为空'; return;
    }
    var prefs = {};
    $('libOptions').querySelectorAll('[name]').forEach(function (input) { prefs[input.name] = input.checked; });
    if (!prefs.keepEpisodes && session.initial.library.keepEpisodes &&
        !window.confirm('以后合并长视频成功后会删除对应分集。确认关闭「保留原始分集」？')) return;
    if (prefs.autoDownloadSeasons && !session.initial.library.autoDownloadSeasons &&
        !window.confirm('开启后，全站追剧新发现的季度会自动下载，消耗存储空间和流量。确认开启？')) return;
    let requestOptions,adminPassword;
    if (prefs.autoRepairOrder && !session.initial.library.autoRepairOrder) {
      const input=$('libAutoOrderToken'),password=globalThis.aikanSignIn?.active?input?.value:input?.value.trim();
      if (!password) {
        $('libMsg').textContent=globalThis.aikanSignIn?.active?'请输入当前管理员密码。':
          '开启自动校正需要输入本站管理口令（不是个人会话 Token）。';
        input?.focus();return;
      }
      if (!window.confirm("确认允许自动校正已全面核实的本地文件名与分集索引？不完整或失败仍需人工核对。")) {input.value='';return;}
      if(globalThis.aikanSignIn?.active)adminPassword=password;
      else requestOptions={headers:{'Content-Type':'application/json',Authorization:'Bearer '+password}};
      input.value='';
    }
    session.saving = true;
    $('libOptions').disabled = $('btnLibCancel').disabled = $('btnDlSaveDir').disabled = true;
    $('libMsg').textContent = '正在保存…';
    postJson('/api/downloads/settings', { subdir: subdir, library: prefs,...(adminPassword&&{adminPassword}) }, requestOptions).then(function () {
      session.saving = false;
      $('btnLibCancel').disabled = false;
      closeLibrary();
      toast('已保存下载与媒体库设置');
    }).catch(function (e) {
      session.saving = false;
      $('libOptions').disabled = $('btnLibCancel').disabled = $('btnDlSaveDir').disabled = false;
      $('libMsg').textContent = e.message || '设置未保存，请重试';
    });
  }

  function seriesLabel(lib) {
    return lib.seriesName + ' · 第 ' + lib.season + ' 季';
  }

  function libraryGroups(tasks) {
    var groups = new Map();
    tasks.forEach(function (task) {
      var lib = task.library;
      if (!lib || !lib.groupId || lib.detached) return;
      var group = groups.get(lib.groupId);
      if (!group) {
        group = { id: lib.groupId, name: lib.seriesName, seasons: new Set(), sources: new Set() };
        groups.set(group.id, group);
      }
      group.seasons.add(lib.season);
      group.sources.add(sourceLabel(task.source));
    });
    return Array.from(groups.values());
  }

  function showDownloadPlan() {
    var p = dlPlan, lib = p.choice || p.initial;
    $('dlSeriesLabel').textContent = lib ? seriesLabel(lib) : '媒体库归档';
    $('btnDlOrganize').textContent = p.task ? '查看任务' : '调整归属';
    $('btnDlOrganize').disabled = !p.ready || (!lib && !p.task);
    $('dlSeriesHint').textContent = lib?.detached ? '本季独立归档。已清理的分集需要再次确认才能重新下载。' :
      p.task ? '沿用已有目录。可在「本地观看」的文件管理中整理系列。' :
      !p.ready ? '无法读取已有任务，将按服务器设置保存。' :
      p.choice ? '已手动指定系列与季号。' :
      lib && lib.candidate ? '季号取自剧名，默认单独存放。可手动加入已有系列。' :
      '按媒体库设置保存，可手动指定系列与季号。';
  }

  function syncKeepHint() {
    var checked = $('dlMerge').checked;
    globalThis.StorageBudget?.download($('dlBudget'),postJson,dlPlan,dlScope,$('dlChoices'),$('dlQuality').value,checked);
    $('dlKeepHint').classList.toggle('hidden', !checked);
    var keep = dlPlan && dlPlan.prefs && dlPlan.prefs.keepEpisodes;
    $('dlKeepHint').textContent = keep === false ? '合并成功后将移除对应分集。' :
      keep === true ? '合并成功后也会保留原始分集。' : '合并后按全站设置处理原始分集。';
  }

  function prepareDownloadPlan(d,current) {
    var plan = dlPlan = { detail: d, current, hint: $('dlHint').textContent, initial: d.library, choice: null, ready: false };
    $('dlSeriesLabel').textContent = '媒体库归档';
    $('dlSeriesHint').textContent = '正在确认系列与季号…';
    $('btnDlOrganize').disabled = true;
    $('btnDlOrganize').textContent = '调整归属';
    $('btnDlOk').disabled = true;
    if(globalThis.aikanFamily?.can('admin')===false){
      $('dlSeriesHint').textContent='按媒体库设置保存。';
      $('btnDlOk').disabled=false;
      syncKeepHint();
      return;
    }
    Promise.all([loadDlSettings(), api('/api/downloads', {view:'groups'}, {timeoutMs:10000}).catch(function () { return null; })])
      .then(function (results) {
        if (dlPlan !== plan) return;
        var st = results[0], listing = results[1];
        plan.prefs = st && st.library;
        plan.ready = !!listing && Array.isArray(listing.tasks);
        plan.tasks = plan.ready ? listing.tasks : [];
        plan.task = plan.tasks.find(function (t) {
          return t.source === (state.viewSource || d.source) && String(t.seriesId) === String(d.id);
        });
        if (plan.task) plan.initial = plan.task.library;
        $('dlHint').textContent = plan.hint + (st && st.dir ? ' · ' + st.dir : '');
        if (!$('dlMerge').disabled && !plan.mergeTouched) $('dlMerge').checked = !!(plan.prefs && plan.prefs.merge);
        syncKeepHint();
        showDownloadPlan();
        $('btnDlOk').disabled = false;
      });
  }

  // 取消关联的空季已离开本地书架。只能从下载弹窗显式重下，自动补集继续跳过。
  async function submitLibraryDownload(plan,body,current) {
    const lib=plan.task?.library;
    if(lib?.detached && body.mode!=='missing'){
      const key={source:body.source,seriesId:body.id};
      const season=(await api('/api/offline',{...key,view:'season'},{timeoutMs:30000})).items?.[0];
      if(!current()||season?.source!==key.source||season.seriesId!==key.seriesId||season.groupId!==lib.groupId)
        throw new Error('分季归属或账号已变化，请重新打开下载');
      const selected=body.episodeIds&&new Set(body.episodeIds);
      const ids=season.episodes.filter(ep=>ep.status==='cleaned'&&(!selected||selected.has(ep.id))).map(ep=>ep.id);
      if(ids.length){
        if(!window.confirm('本次仅重新下载已清理的 '+ids.length+' 集，按最佳可用画质独立归档，不合并。其他分集和订阅不变。确认重新下载？'))
          throw new Error('已取消重新下载');
        return postJson('/api/offline/restore',{...key,groupId:lib.groupId,ids});
      }
    }
    return postJson('/api/downloads',body);
  }

  function updateOrganizeMode() {
    var editor = organizeSession;
    var mode = $('organizeTarget').value;
    var group = editor.groups.find(function (g) { return 'join:' + g.id === mode; });
    var original = editor.initial;
    var shared = editor.task && editor.groups.some(function (g) { return g.id === original.groupId && g.seasons.size > 1; });
    $('organizeName').readOnly = !!group || (mode === 'current' && shared);
    $('organizeName').value = group ? group.name : original.seriesName;
    $('organizeSeason').value = original.season;
    $('organizeMsg').textContent = '';
    if (group) {
      var used = Array.from(group.seasons).sort(function (a,b) { return a - b; });
      $('organizeHint').textContent = group.name + ' · 已有第 ' + used.join('、') + ' 季。请指定未占用的季号。';
    } else if (mode === 'split') {
      $('organizeHint').textContent = '本季将独立归档，其他季位置不变。';
    } else {
      $('organizeHint').textContent = shared ? '当前系列包含多季。若要改名，请先选择「拆为独立系列」。' :
        editor.task ? '本季的其他下载任务会一起整理。' : '可调整剧名与季号，也可选择加入已下载的系列。';
    }
  }

  function openOrganizer(task, tasks) {
    var initial = task ? task.library || { seriesName: task.title, season: 1 } : dlPlan.initial;
    var editor = organizeSession = { task: task, initial: initial, groups: TitleSearch.organizeGroups(libraryGroups(tasks),initial.seriesName,initial.season), saving: false };
    if (task) closeDownloads(); else $('downloadModal').classList.add('hidden');
    var target = $('organizeTarget');
    target.textContent = '';
    target.add(new Option(task ? '调整本季归档' : '默认归档', 'current'));
    target.add(new Option(task ? '拆为独立系列' : '单独存放', 'split'));
    editor.groups.forEach(function (group) {
      if (task && group.id === initial.groupId) return;
      target.add(new Option('加入「' + group.name + '」 · ' + Array.from(group.sources).join('、'), 'join:' + group.id));
    });
    $('organizeFrom').textContent = (task ? task.title : dlPlan.detail.title) + ' · ' + sourceLabel(task ? task.source : state.viewSource);
    $('btnOrganizeOk').textContent = task ? '移动并归档' : '确认归属';
    var choice = !task && dlPlan.choice;
    if (choice) target.value = choice.split ? 'split' : choice.groupId ? 'join:' + choice.groupId : 'current';
    updateOrganizeMode();
    if (choice) {
      $('organizeName').value = choice.seriesName;
      $('organizeSeason').value = choice.season;
    }
    $('organizeModal').classList.remove('hidden');
    target.focus();
  }

  function closeOrganizer() {
    var editor = organizeSession;
    if (!editor || editor.saving) return;
    organizeSession = null;
    $('organizeModal').classList.add('hidden');
    if (editor.task && state.mode==='offline') offlinePage.refresh();
    else if (editor.task) openDownloads();
    else {
      $('downloadModal').classList.remove('hidden');
      $('btnDlOrganize').focus();
    }
  }

  function organizeChoice(editor, mode, name, number) {
    var group = editor.groups.find(function (g) { return 'join:' + g.id === mode; });
    var season = Number(number);
    if (!Number.isInteger(season) || season < 1 || season > 999) throw new Error('季号应为 1 至 999 之间的整数');
    if (mode !== 'current' && mode !== 'split' && !group) throw new Error('请重新选择系列');
    if (group && group.seasons.has(season)) throw new Error('该季号已被占用，请选择其他季号');
    var seriesName = group ? group.name : name.trim();
    if (!seriesName || Array.from(seriesName).length > 50 || /[\\/:*?"<>|]/.test(seriesName) || /^\.+$/.test(seriesName))
      throw new Error('请输入 1 至 50 个字符的系列名，不能包含路径或特殊文件名字符');
    if (!editor.task && mode === 'current' && seriesName === editor.initial.seriesName && season === editor.initial.season) return null;
    return {seriesName:seriesName, season:season, groupId:group ? group.id : '', split:mode === 'split'};
  }

  function saveOrganization() {
    var editor = organizeSession;
    if (!editor || editor.saving) return;
    var choice;
    try {
      choice = organizeChoice(editor, $('organizeTarget').value, $('organizeName').value, $('organizeSeason').value);
    } catch (e) { $('organizeMsg').textContent = e.message; return; }
    if (!editor.task) {
      dlPlan.choice = choice;
      showDownloadPlan(); closeOrganizer(); return;
    }
    if (!window.confirm('将《' + editor.task.title + '》本季已下载的文件移至「' + seriesLabel(choice) + '」？')) return;
    editor.saving = true;
    $('btnOrganizeOk').disabled = $('btnOrganizeCancel').disabled = true;
    $('organizeMsg').textContent = '正在整理文件…';
    postJson('/api/downloads/' + encodeURIComponent(editor.task.id) + '/organize', choice).then(function (result) {
      editor.saving = false;
      $('btnOrganizeOk').disabled = $('btnOrganizeCancel').disabled = false;
      closeOrganizer();
      toast(result?.message || '已整理本季文件');
    }).catch(function (e) {
      editor.saving = false;
      $('btnOrganizeOk').disabled = $('btnOrganizeCancel').disabled = false;
      $('organizeMsg').textContent = e.message || '整理失败，请稍后重试';
    });
  }

  // 选集角标直接下这一集：用上次在弹窗里选过的清晰度，默认自动。
  function quickDownloadEp(epIdx, node) {
    if(globalThis.aikanFamily?.can('download')===false)return;
    if (node && node.classList.contains('busy')) return;
    var d = state.detail; if (!d) return;
    var line = (d.lines && d.lines[state.line || 0]) || (d.lines || [])[0];
    var ep = line && line.episodes && line.episodes[epIdx];
    if (!ep) return;
    var body = { source: state.viewSource || d.source, id: d.id, mode: 'selection', episodeIds: [String(ep.id)], merge: false };
    if (d.builtin !== false) body.quality = dlQualityChoice();
    if (node) node.classList.add('busy');
    const tasteViewer=tasteOwner();
    postJson('/api/downloads', body).then(function (result) {
      if(tasteViewer!==tasteOwner())return;
      recordManualTaste('download',d,body.source,tasteViewer);
      if (node) node.classList.remove('busy');
      refreshLocalIndex();
      if(result?.reused)return toast(result.status==='done'?'本集已下载，可直接播放':'本集已在下载队列中');
      toast('已加入下载：' + watchLabel(ep, '第 ' + (epIdx + 1) + ' 集') + (globalThis.aikanFamily?.can('taskView')===false?'':'（可在「下载」面板看进度）'));
    }).catch(function (e) {
      if (node) node.classList.remove('busy');
      toast('下载失败：' + ((e && e.message) || '请稍后重试'));
    });
  }

  // 订阅属于当前站点或个人账号，下载目录仍由媒体库统一管理。
  // 管理页只负责展示和筛选，所有写入仍由已有下载、订阅及文件管理流程执行。
  var management = window.AikanManagement = window.createAikanManagement({
    api, makeIcon, makeCover, sourceLabel, subStatusText, subScope,
    openDownloads, closeDownloads, openSubscriptions, closeSubscriptions, openOffline,
    refreshDownloads, renderDownloads, renderSubscriptions, subAction, resetDownloadDays,
    showOriginalTask, showTaskEvent, confirmedAdultDisplay, recheckDownloadVisibility,
    getPanel: function () { return subPanel; }
  });
  var subPath = '/api/subscriptions';
  var subPanel = null, subEditor = null, subDetailSeq = 0;
  var subStatus = {
    paused:'已暂停', downloadPaused:'下载已暂停', checking:'检查中', downloading:'下载中', failed:'需处理',
    merged:'已合并', complete:'已完成', waiting:'等待检查'
  };
  var subAvailability = {
    restricted:'访问受限', conflict:'分集编号冲突',
    network:'网络异常', unavailable:'片单暂不可用', partial:'部分片源暂缺',
    suspected:'疑似下架', delisted:'来源已下架', restored:'已恢复上架'
  };
  function subStatusText(status,item) {
    var availability = subAvailability[item.availability];
    if (item.availability === 'network' && item.lastCheckAt) availability = '上次连接失败';
    if (!availability || status === 'paused' || status === 'checking') return subStatus[status] || '待检查';
    return status === 'waiting' ? availability : availability + ' · ' + (subStatus[status] || '待检查');
  }
  function subMatch(item, d) {
    return item.source === d.source && String(item.id) === String(d.id);
  }
  function premiereDate(item) {
    const {releaseText,status,stale}=item.premiere;
    if(status==='canceled')return '排期已取消';
    if(status==='review'||stale)return '排期待复核';
    return releaseText||'上线日期待定';
  }
  function subScope(data) {
    return data.scope === 'personal' ? '个人订阅' : globalThis.aikanFamily?.accounts?.()?'主管理员订阅':'站点共享订阅';
  }
  function subStamp(time) {
    return time ? new Date(time).toLocaleString('zh-CN', {
      month:'numeric', day:'numeric', hour:'2-digit', minute:'2-digit', hour12:false
    }) : '';
  }
  function subNotice(id, text, error) {
    var node = $(id);
    node.textContent = text;
    node.classList.toggle('err', !!error);
  }
  function setSubButton(item) {
    var b = $('dSubscribe');
    if (!b) return;
    b.disabled = !state.detail;
    const pending=item?!!item.premiere:!!state.detail?.premiere;
    if(pending)setIconLabel(b,item?'circle-check':'calendar-check-2',item?(item.enabled?'已预约':'预约已暂停'):'预约订阅');
    else setIconLabel(b, item ? 'circle-check' : 'refresh-cw', item ? (item.enabled ? '已订阅' : '订阅已暂停') : '订阅');
    b.classList.toggle('on', !!item);
    b.title = item ? '编辑本剧的订阅设置' : pending?'设置上线提醒或自动下载':'订阅自动下载';
  }
  // 其他标签页退出或更换账号后，旧表单不可写入站点订阅或新账号。
  function subSessionValid(data,notice) {
    if (data.currentSession()) return true;
    subNotice(notice,'登录状态已变化，请重新打开订阅。',true);
    return false;
  }
  function readSubs() {
    var owner = userToken(), viewer=tasteOwner();
    return api(subPath, null, { cache:'no-store', timeoutMs:15000 }).then(function (r) {
      if (!Array.isArray(r.items)) throw new Error('无法读取订阅列表');
      r.currentSession = function () { return !pageReloading&&owner===userToken()&&viewer===tasteOwner(); };
      if (!r.currentSession()) throw new Error('登录状态已变化，请重新打开订阅。');
      return r;
    });
  }
  function syncSubButton() {
    if(globalThis.aikanFamily?.can('subscribe')===false)return;
    var d = state.detail, seq = ++subDetailSeq;
    setSubButton(null);
    if (!d || state.mode !== 'detail' || !(state.managementEnabled || state.tokenRequired)) return;
    readSubs().then(function (r) {
      if (seq === subDetailSeq && state.detail === d) setSubButton(r.items.find(function (x) { return subMatch(x,d); }));
    }).catch(function () { /* 点击时重新读取，避免依据过期信息创建订阅。 */ });
  }
  // 仅把焦点还给用户刚操作的可见入口。菜单或弹层已经收起时回到同名顶栏按钮。
  const managementOrigin = new Map();
  function rememberManagementOrigin(tab) {
    if(!managementOrigin.has(tab))managementOrigin.set(tab,document.activeElement);
  }
  function restoreManagementOrigin(tab) {
    const origin=managementOrigin.get(tab);
    managementOrigin.delete(tab);
    const button=origin?.matches('button')&&origin.isConnected&&!origin.disabled&&
      origin.getClientRects().length&&!origin.closest('[inert]') ? origin : $(tab);
    if(button?.getClientRects().length)button.focus({preventScroll:true});
  }
  function openSubscriptions(options) {
    if(globalThis.aikanFamily?.can('subscribe')===false)return;
    offlinePage?.resetReveal();
    rememberManagementOrigin('navSubs');
    management.enter('subs');
    closeMenus(); closeMobileMenu();
    var panel = subPanel = { seq:0, busy:false, timer:null, openWishes:options?.wishes===true };
    $('subsWishes').classList.add('hidden');
    $('subsList').textContent = '';
    $('subsScope').textContent = '';
    $('subscriptionsModal').classList.remove('hidden');
    $('subsClose').focus();
    refreshSubscriptions(panel);
  }
  function closeSubscriptions() {
    if (subPanel) clearTimeout(subPanel.timer);
    subPanel = null;
    if ($('subWishDialog').open) $('subWishDialog').close();
    management.leave('subs');
    $('subscriptionsModal').classList.add('hidden');
    restoreManagementOrigin('navSubs');
  }
  // 本地页按当前账号、来源和季 ID 取状态。无需访问在线详情即可查看或取消。
  function localSubscriptionButton(season) {
    if(globalThis.aikanFamily?.can('subscribe')===false)return null;
    var d = {source:season.source,id:String(season.seriesId),title:season.title || season.seriesName};
    var b = document.createElement('button'), seq = 0;
    b.type = 'button'; b.className = 'btn ghost of-subscription';
    function load(open) {
      var ticket = ++seq;
      b.disabled = true;
      if (!open) setIconLabel(b,'refresh-cw','读取订阅…');
      readSubs().then(function (data) {
        if (ticket !== seq || !b.isConnected || !data.currentSession()) return;
        var item = data.items.find(function (x) { return subMatch(x,d); });
        var triage = item && management.subTriage(item);
        var text = !item ? '订阅本季' : !item.enabled ? '订阅已暂停' : triage.kind==='action' ? '订阅需处理' :
          item.status==='downloadPaused' ? '下载已暂停' : '已订阅';
        setIconLabel(b,item ? 'circle-check' : 'refresh-cw',text);
        b.title = subScope(data) + ' · ' + (item ? triage.label || subStatusText(item.enabled?item.status:'paused',item) : '未订阅');
        b.disabled = !data.writable;
        if (open && data.writable && !subEditor && state.mode==='offline') {
          openSubEditor(data,d,item,null,{button:b,refresh:function () { load(false); }});
        }
      }).catch(function () {
        if (ticket !== seq) return;
        b.disabled = false;
        setIconLabel(b,'refresh-cw','重试读取订阅');
      });
    }
    b.onclick = function () { load(true); };
    load(false);
    return b;
  }

  function subscriptionNotice(policy) {
    return globalThis.aikanFamily?.accounts?.()&&policy?.sharedAlso?
      '主管理员的订阅仍在执行，相关分集可能继续入库。':policy?.notice||'';
  }
  function confirmUnsubscribe(data,item) {
    if(item.premiere)return window.confirm('取消《'+item.title+'》的预约订阅？取消后将停止检查上线情况。');
    return window.confirm('取消《'+item.title+'》的'+subScope(data)+'？保留已下载视频，未开始的分集将重新核对授权。'+subscriptionNotice(item.policy)+(globalThis.aikanFamily?.can('removeFiles')===false?'':'删除文件需另行确认。'));
  }
  var removalOffer = null;
  function closeRemovalOffer() {
    if (removalOffer?.busy) return;
    removalOffer = null;
    $('subRemovalModal').classList.add('hidden');
  }
  // 先完成取消，再按最新文件索引预览该季。关闭、返回、核验失败都保留本地文件。
  async function offerSeasonRemoval(data,item) {
    if(item.premiere){toast('已取消预约');return;}
    if(globalThis.aikanFamily?.can('removeFiles')===false){toast('已取消订阅，本地文件已保留');return;}
    var offer = removalOffer = {data:data};
    var remove = $('subDeleteFiles'), keep = $('subKeepFiles'), note = $('subRemovalText');
    remove.classList.add('hidden');
    keep.disabled = false;
    note.textContent = '正在核对本季视频和媒体资料…';
    $('subRemovalModal').classList.remove('hidden');
    keep.focus({preventScroll:true});
    try {
      var key = {source:item.source,seriesId:String(item.id)};
      var response = await api('/api/offline',Object.assign({view:'season'},key),{timeoutMs:30000});
      if (offer !== removalOffer) return;
      var s = response.items?.[0];
      if (data.currentSession() && response.items?.length===0) {
        closeRemovalOffer();toast('订阅已取消，本季没有本地记录');return;
      }
      if (!data.currentSession() || !response.canManage || response.shelf || !s ||
          s.source!==key.source || s.seriesId!==key.seriesId || s.external || s.recovered ||
          response.items.length!==1) throw new Error();
      if (s.keep || s.active || s.sharedReadOnly) {
        note.textContent = '本季'+(s.keep?'已设为保留':s.sharedReadOnly?'有其他账号使用':'仍有任务在处理')+'，已保留文件。';
        return;
      }
      var ids = s.episodes.filter(function (e) { return e.status==='ready' && e.file; }).map(function (e) { return e.id; });
      var merged = s.merged?.file ? 1 : 0;
      if (!ids.length && !merged && (s.seasonFilesRemoved===true || !s.episodes.some(e=>e.status==='cleaned'))) {
        closeRemovalOffer();toast('订阅已取消，本季没有可删除的文件');return;
      }
      var plan = await postJson('/api/offline/preview',{groups:[Object.assign(key,{ids:ids,includeMerged:true})],watchedOnly:false,removeSeasonFiles:true},{timeoutMs:900000});
      if (offer !== removalOffer) return;
      var media=window.createOffline.seasonRemoval(plan);
      if (!data.currentSession() || !plan.token || !media || plan.count!==ids.length+merged || (plan.mergedCount||0)!==merged) throw new Error();
      if(!plan.count&&!media.count&&!media.folders){note.textContent='没有可删除的本地文件。'+media.notice;return;}
      offer.token = plan.token;
      var videos=[ids.length&&ids.length+' 集',merged&&'1 个合并长视频'].filter(Boolean).join('、');
      note.textContent = '《'+s.title+'》'+(s.season?'第 '+s.season+' 季':'本季')+'。'+
        (videos?'视频 '+videos+'（'+(plan.bytes/1048576).toFixed(1)+' MiB）。':'本季视频已清理。')+media.notice+
        (plan.recycle?'移入回收区后保留 '+plan.recycle.days+' 天，可在空间管理中恢复。':'删除影响所有账号，无法撤销。')+
        '保留观看记录，已删除的集不会自动补回。';
      remove.textContent=plan.recycle?'移入回收区':!media.count?(videos?'删除本季视频':'删除空目录'):videos?'删除本季视频和资料':'删除本季资料';
      remove.classList.remove('hidden');
    } catch (_) {
      if (offer === removalOffer) note.textContent = '无法核实本季的清理范围，已保留文件。';
    }
  }
  async function deleteOfferedSeason() {
    var offer = removalOffer;
    if (!offer || !offer.token || offer.busy) return;
    if (!offer.data.currentSession()) {closeRemovalOffer();toast('账号已变化，未删除视频');return;}
    offer.busy = true;
    $('subKeepFiles').disabled = $('subDeleteFiles').disabled = true;
    $('subRemovalText').textContent = '正在处理本季文件。核对文件及创建恢复检查点可能需要几分钟，请勿重复提交。';
    try {
      var result = await postJson('/api/offline/confirm',{token:offer.token},{timeoutMs:900000});
      toast(result.message || '已按确认范围清理本季文件');
    } catch (e) { toast(e.message || '删除未完成，请核对本季文件'); }
    finally {
      offer.busy = false;
      $('subKeepFiles').disabled = $('subDeleteFiles').disabled = false;
      closeRemovalOffer();
      if (state.mode==='offline') offlinePage.refresh();
      if (state.mode==='detail') refreshLocalIndex();
    }
  }
  async function cancelEditedSubscription() {
    var editor = subEditor;
    if (!editor || editor.saving || !editor.item || !editor.data.writable ||
        !confirmUnsubscribe(editor.data,editor.item) || !subSessionValid(editor.data,'subMsg')) return;
    editor.saving = true;
    $('subRemove').disabled = $('subSave').disabled = $('subCancel').disabled = $('subManage').disabled = $('subOptions').disabled = true;
    try {
      await deleteJson(subPath + '?' + new URLSearchParams({source:editor.item.source,id:editor.item.id}));
      if(editor!==subEditor||!editor.data.currentSession())return;
      editor.saving = false;
      closeSubEditor();
      if (state.mode==='detail') syncSubButton();
      offerSeasonRemoval(editor.data,editor.item);
    } catch (e) {
      if(editor!==subEditor||!editor.data.currentSession())return;
      editor.saving = false;
      $('subRemove').disabled = $('subSave').disabled = $('subCancel').disabled = $('subManage').disabled = $('subOptions').disabled = false;
      subNotice('subMsg',e.message || '未能取消订阅',true);
    }
  }
  function subAction(panel, item, action) {
    if (panel.busy || !panel.data.writable) return;
    if (action === 'series' && !window.confirm('检查该系列所有已启用的分季？红果新发现并核实的后续季会按本系列订阅设置加入下载；不会恢复暂停或已取消的季，也不会开启长期自动追季。')) return;
    if (action === 'remove' && !confirmUnsubscribe(panel.data,item)) return;
    if(action==='toggle'&&item.premiere&&!item.enabled&&item.delivery==='auto'&&
       !window.confirm('恢复《'+item.title+'》的预约？若已上线，核实分集后会按原设置自动下载。'))return;
    if (action === 'toggle' && !item.premiere && !item.enabled && item.fillMissing &&
        !window.confirm('恢复《' + item.title + '》后将立即检查并按设置补集，继续吗？')) return;
    if (!subSessionValid(panel.data,'subsMsg')) return;
    var key = {source:item.source, id:item.id}, task;
    panel.seq++;
    clearTimeout(panel.timer);
    panel.busy = true;
    $('subsRefresh').disabled = true;
    $('subsList').querySelectorAll('button').forEach(function (b) { b.disabled = true; });
    subNotice('subsMsg', action === 'check' ? '正在检查《' + item.title + '》…' : '正在更新订阅…');
    if (action === 'series') {
      subNotice('subsMsg','正在启动全系列检查…');
      task = postJson(subPath + '/check-series',key,{timeoutMs:15000});
    } else if (action === 'remove') task = deleteJson(subPath + '?' + new URLSearchParams(key));
    else if (action === 'toggle') task = postJson(subPath, Object.assign({enabled:!item.enabled}, key,
      item.premiere?{premiere:true,delivery:item.delivery}:{},
      globalThis.aikanFamily?.can('download')===false?{delivery:item.delivery}:{}), {timeoutMs:120000});
    else task = postJson(subPath + '/check', key, {timeoutMs:120000});
    task.then(function () {
      if (state.detail && subMatch(item,state.detail)) syncSubButton();
      if (panel !== subPanel) return;
      panel.busy = false;
      if (action==='remove') offerSeasonRemoval(panel.data,item);
      refreshSubscriptions(panel);
    }).catch(function (e) {
      if (panel !== subPanel) return;
      panel.busy = false;
      $('subsRefresh').disabled = false;
      renderSubscriptions(panel);
      subNotice('subsMsg', e.message || '操作失败，请刷新后重试。', true);
    });
  }
  function subText(row, tag, cls, value) {
    var node = document.createElement(tag);
    node.className = cls;
    node.textContent = value;
    row.appendChild(node);
    return node;
  }
  // 候选只带到本次打开的详情，切换账号或剧目后不再携带心愿标识。
  const detailWishes=new WeakMap();
  // 账号控制器可能先于订阅界面初始化。只有已经挂载的面板才有需要丢弃的个人草稿。
  var resetSubscriptionView=function(){
    if(subPanel){
      closeSubscriptions();
      $('subsList').replaceChildren();
    }
    if(subEditor){
      subEditor=null;
      $('subscribeModal').classList.add('hidden');
    }
    if(state.detail)detailWishes.delete(state.detail);
  };
  const isSeriesLink=value=>/:\/\/|^https?:|novelquickapp\.com|hongguoduanju\.com|(?:encrypt_did|zlink|schemeParams|user_id|video_id)=/i.test(value);
  // 红果分享页可能携带设备标识。只在浏览器解析，不访问链接，向服务器提交剧号重新核验。
  function wishSeriesId(value) {
    if(value.length>4096)return null;
    const validId=id=>typeof id==='string'&&/^[1-9]\d{9,29}$/.test(id);
    if(validId(value))return value;
    try{
      const url=new URL(value);
      if(url.username||url.password)return null;
      if(url.origin==='https://hongguoduanju.com'&&url.pathname==='/detail'){
        const ids=url.searchParams.getAll('series_id');
        return ids.length===1&&validId(ids[0])?ids[0]:null;
      }
      if(url.origin!=='https://novelquickapp.com'||url.pathname!=='/hongguo/ug/pages/video-remind-share')return null;
      const links=url.searchParams.getAll('zlink');
      if(links.length!==1)return null;
      const app=new URL(links[0]);
      if(app.origin!=='https://applink.novelquickapp.com'||app.username||app.password)return null;
      const schemes=app.searchParams.getAll('schemeParams');
      if(schemes.length!==1)return null;
      const data=JSON.parse(schemes[0]);
      if(data?.vs_id_type!=='1'||!validId(data.video_id))return null;
      if(data.video_series_id!=null&&data.video_series_id!==''&&data.video_series_id!==data.video_id)return null;
      return data.video_id;
    }catch{return null;}
  }
  function openWishDialog() {
    const panel=subPanel,dialog=$('subWishDialog'),data=panel?.data;
    if(!data?.writable||!Array.isArray(data.wishes)||!hasPlatform('hongguo')||panel.busy||dialog.open||
       !subSessionValid(data,'subsMsg'))return;
    clearTimeout(panel.timer);
    const seq=++panel.seq;
    const input=$('subWishInput'),form=$('subWishForm'),list=$('subWishList');
    const resolveInput=title=>/^\d+$/.test(title)||isSeriesLink(title);
    function updateButton(){
      const text=input.value.trim();
      $('subWishAdd').textContent=resolveInput(text)?'核对剧目':'加入心愿';
    }
    const valid=()=>panel===subPanel&&panel.seq===seq&&dialog.open;
    let busy=false;
    function visit(item,wishKey) {
      if(!valid()||!subSessionValid(data,'subWishMsg'))return;
      if(item?.source!=='hongguo'||typeof item.id!=='string'||!/^[1-9]\d{9,29}$/.test(item.id)){
        subNotice('subWishMsg','暂时无法核对红果剧号，请稍后再查。',true);return;
      }
      closeSubscriptions();
      openDetail(item.id,item.source,wishKey?{wishKey,currentSession:data.currentSession}:undefined);
    }
    function draw() {
      list.replaceChildren();
      for(const wish of data.wishes) {
        const row=subText(list,'section','wish-row','');
        const head=subText(row,'div','wish-head','');
        subText(head,'strong','',wish.title);
        subText(head,'span','sub-status'+(wish.candidates?.length?' active':''),!wish.enabled?'已暂停':wish.candidates?.length?'待确认':'匹配中');
        if(wish.message)subText(row,'p','sub-info',wish.message);
        for(const item of wish.enabled?wish.candidates||[]:[]) {
          const link=dlAction('','ghost wish-match',()=>visit(item,wish.key));
          link.append(makeCover(item.cover,item.title,item.source,item.id));
          const text=subText(link,'span','','');
          subText(text,'strong','',item.title);
          subText(text,'span','sub-info',item.premiere?premiereDate(item):'查看详情');
          link.append(makeIcon('chevron-right'));
          row.append(link);
        }
        const times=[];
        if(wish.lastCheckAt)times.push('上次检查 '+subStamp(wish.lastCheckAt));
        if(wish.enabled&&wish.nextCheckAt)times.push('下次检查 '+subStamp(wish.nextCheckAt));
        if(times.length)subText(row,'div','sub-times',times.join(' · '));
        const actions=subText(row,'div','sub-actions','');
        if(wish.enabled)actions.append(dlAction('立即检查','ghost',()=>change('check',wish)));
        actions.append(dlAction(wish.enabled?'暂停':'恢复','ghost',()=>change(wish.enabled?'pause':'resume',wish)),
          dlAction('移除','ghost danger',()=>change('remove',wish)));
      }
      if(!data.wishes.length)subText(list,'div','sub-empty','还没有心愿');
    }
    function setBusy(value) {
      busy=value;
      for(const b of dialog.querySelectorAll('form input, form button, #subWishList button'))b.disabled=value;
    }
    async function change(action,wish,title) {
      if(busy||!valid()||!subSessionValid(data,'subWishMsg'))return;
      if(action==='remove'&&!window.confirm('从心愿单移除《'+wish.title+'》？'))return;
      setBusy(true);
      subNotice('subWishMsg',action==='resolve'?'正在核对红果剧号…':action==='check'?'正在查找匹配的短剧…':'正在更新心愿单…');
      try {
        const r=await postJson(subPath+'/wishes',{source:'hongguo',action,key:wish?.key,title},{timeoutMs:60000});
        if(!valid()||!subSessionValid(data,'subWishMsg'))return;
        if(action==='resolve'){
          if(r.unbound){
            input.value=r.title||'';
            subNotice('subWishMsg',r.message||'暂未确认正式剧号，可以先按剧名添加心愿。');
          }else if(r.item?.id!==title)subNotice('subWishMsg','返回的红果剧号不一致，请重新核对。',true);
          else visit(r.item);
          return;
        }
        if(!Array.isArray(r.wishes))throw new Error('心愿单已变化，请重新打开。');
        data.wishes=r.wishes;
        if(action==='add'){input.value='';list.scrollTop=0;}
        draw();
        subNotice('subWishMsg',action==='add'?'已加入心愿单':'');
      }catch(e){
        if(valid())subNotice('subWishMsg',e.message||'操作失败，请稍后重试。',true);
      }finally{
        if(valid()){setBusy(false);updateButton();if(action==='resolve')input.focus();}
      }
    }
    input.oninput=updateButton;
    form.onsubmit=e=>{
      e.preventDefault();
      if(busy)return;
      const title=input.value.trim();
      if(!title)return subNotice('subWishMsg','请输入红果剧名。',true);
      if(resolveInput(title)){
        const id=wishSeriesId(title);
        input.value='';updateButton();
        if(!id)return subNotice('subWishMsg','无法核对红果剧号，请按剧名添加心愿。',true);
        change('resolve',null,id);
      }else if(title.length>80)subNotice('subWishMsg','剧名请控制在 80 字以内。',true);
      else change('add',null,title);
    };
    dialog.onclose=()=>{
      input.oninput=form.onsubmit=dialog.onclose=null;
      input.value='';list.replaceChildren();
      if(panel===subPanel&&panel.seq===seq&&data.currentSession())refreshSubscriptions(panel,true);
    };
    input.value='';updateButton();subNotice('subWishMsg','');draw();setBusy(false);
    dialog.showModal();
    list.scrollTop=0;
  }
  // 轮询时按任务或订阅身份复用整行。即使多季共用同一张图，也不以图片地址作为行标识。
  function syncPosterRows(list, items, kind, update) {
    var downloads = kind === 'dlrow';
    var rows = new Map();
    Array.from(list.children).forEach(function (row) {
      if (row.dataset.rowKey) rows.set(row.dataset.rowKey, row);
      else row.remove();
    });
    var keys = items.map(function (item) {
      return downloads ? item.id : JSON.stringify([item.source, item.id]);
    });
    var keep = new Set(keys);
    rows.forEach(function (row, key) { if (!keep.has(key)) row.remove(); });
    items.forEach(function (item, index) {
      var key = keys[index], row = rows.get(key);
      if (!row) {
        row = document.createElement(downloads ? 'div' : 'article');
        row.className = kind;
        row.dataset.rowKey = key;
      }
      var id = downloads ? item.seriesId : item.id;
      var img = row.firstElementChild;
      var next = makeCover(item.cover, item.title, item.source, id, null, item.remoteCover, img);
      if (!img) row.appendChild(next);
      else if (img !== next) img.replaceWith(next);
      update(row, item);
      if (list.children[index] !== row) list.insertBefore(row, list.children[index] || null);
    });
  }

  // 异步轮询可按待处理状态重排序。只能恢复原业务行的同一种操作，不能复用旧 DOM 序号。
  function subscriptionFocusKey(button) {
    const row=button?.closest('.sub-row'), action=button?.dataset.subAction;
    const group=button?.dataset.group||row?.dataset.subGroup, id=group||row?.dataset.rowKey;
    return action&&id ? JSON.stringify([group?'group':'season',id,action]) : null;
  }
  function renderSubscriptions(panel) {
    var list = $('subsList'), top = list.scrollTop;
    const active=document.activeElement, hadFocus=active!==list&&list.contains(active);
    const focus=hadFocus?subscriptionFocusKey(active):null;
    const before=hadFocus?active.getBoundingClientRect():null, viewport=list.getBoundingClientRect();
    const wasVisible=before&&before.bottom>viewport.top&&before.top<viewport.bottom;
    var data = management.subscriptions(panel);
    if (!data.items.length) {
      list.textContent = '';
      var empty = subText(list,'div','sub-empty','');
      subText(empty,'strong','','还没有订阅');
      subText(empty,'span','',globalThis.aikanFamily?.can('download')===false?'打开短剧详情，点击“订阅”设置站内提醒。':'打开短剧详情，点击“订阅”设置自动下载。');
    }
    if (data.items.length) syncPosterRows(list, data.items, 'sub-row', function (row, item) {
      while (row.children.length > 1) row.lastElementChild.remove();
      var info = subText(row,'div','','');
      var header = subText(info,'div','sub-row-head','');
      var go = subText(header,'button','sub-name',item.title || item.id);
      go.type = 'button';go.dataset.subAction='title';
      var offline = item.done > 0 && ['network','restricted','conflict','unavailable','suspected','delisted'].includes(item.availability);
      if (offline) go.title = '打开本地分集';
      go.addEventListener('click', function () {
        closeSubscriptions();
        if (offline) openOffline({source:item.source,seriesId:item.id});
        else openDetail(item.id,item.source);
      });
      var status = !item.enabled ? 'paused' : item.status;
      var problem = item.triage.kind === 'action';
      var cls = problem ? ' error' : item.triage.kind === 'active' || status === 'merged' || item.availability === 'restored' ? ' active' : '';
      subText(header,'span','sub-status' + cls,item.triage.label || subStatusText(status,item));
      if(item.premiere){
        subText(info,'div','sub-info',sourceLabel(item.source)+' · '+premiereDate(item));
        subText(info,'div','sub-progress',item.delivery==='notify'?'上线后仅提醒':'上线后自动下载并追更');
      }else{
        subText(info,'div','sub-info',sourceLabel(item.source) + ' · 每 ' + (item.effectiveIntervalHours || item.intervalHours) + ' 小时' +
          (item.quality && item.quality !== 'auto' ? ' · ' + (item.quality === 'best' ? '最高可用' : item.quality === 'compat' ? '兼容 360P' : item.quality.toUpperCase()) : ''));
        var progress = subText(info,'div','sub-progress','');
        var displayTotal = item.facts?.displayTotal || item.total;
        var downloadedCount = item.facts?.onDisk ?? item.facts?.playable ?? (item.done || 0);
        if (displayTotal > 0) {
          var bar = subText(progress,'progress','','');
          bar.max = displayTotal; bar.value = downloadedCount;
          bar.setAttribute('aria-label','下载进度');
        }
        subText(progress,'span','','已下载 ' + downloadedCount + ' / ' + (displayTotal || '—') + ' 集' +
          (item.failed > 0 ? ' · 失败 ' + item.failed + ' 集' : ''));
      }
      const message=item.premiere?.reason||(item.premiere?.releaseText!==item.message&&item.message);
      if (message) subText(info,'div','sub-message' + (problem ? ' sub-error' : ''),message);
      var dates = [];
      if (item.lastSuccessAt) dates.push('最近成功 ' + subStamp(item.lastSuccessAt));
      if (item.lastCheckAt && item.lastCheckAt!==item.lastSuccessAt) dates.push('上次检查 ' + subStamp(item.lastCheckAt));
      if (item.enabled && item.nextCheckAt) dates.push('下次检查 ' + subStamp(item.nextCheckAt));
      if (dates.length) subText(info,'div','sub-times',dates.join(' · '));
      var actions = subText(row,'div','sub-actions','');
      function action(text, name, disabled) {
        var button = dlAction(text, name === 'remove' ? 'ghost danger' : 'ghost', function () {
          if (name === 'edit') openSubEditor(panel.data,item,item,panel);
          else subAction(panel,item,name);
        });
        button.dataset.subAction=name;
        button.disabled = !data.writable || !!disabled;
        actions.appendChild(button);
      }
      action('编辑','edit');
      action('立即检查','check',!item.enabled || status === 'checking');
      if(globalThis.aikanFamily?.can('download')!==false||['manual','notify'].includes(item.delivery))
        action(item.enabled ? '暂停' : '恢复','toggle');
      action(item.premiere?'取消预约':'取消订阅','remove');
    });
    management.groupRows(panel,list);
    list.scrollTop = top;
    if(hadFocus){
      const button=focus&&Array.from(list.querySelectorAll('button[data-sub-action]')).find(b=>
        subscriptionFocusKey(b)===focus&&!b.disabled&&b.getClientRects().length>0);
      if(button){
        button.focus({preventScroll:true});
        const rect=button.getBoundingClientRect();
        if(wasVisible&&(rect.top<viewport.top||rect.bottom>viewport.bottom))button.scrollIntoView({block:'nearest',inline:'nearest'});
      }else{
        // 原条目消失、筛掉、折叠或操作被禁用，不将 Enter / 空格交给其他订阅。
        list.tabIndex=-1;list.focus({preventScroll:true});
      }
    }
  }
  function refreshSubscriptions(panel, silent) {
    if (!panel || panel !== subPanel || panel.busy || subEditor) return;
    clearTimeout(panel.timer);
    var seq = ++panel.seq;
    if (!silent) {
      panel.refreshFailures = 0;
      $('subsRefresh').disabled = true;
      subNotice('subsMsg', '正在读取订阅…');
    }
    Promise.all([readSubs(),management.loadGroups(panel)]).then(function ([r,queue]) {
      if (panel !== subPanel || panel.seq !== seq) return;
      if (!r.currentSession()) throw new Error('登录状态已变化，请重新打开订阅。');
      panel.queue = queue;
      panel.refreshFailures = 0;
      var batch = r.seriesCheck?.hidden ? null : r.seriesCheck;
      subNotice('subsMsg',batch ? (batch.running?'全系列检查中':'上次全系列检查')+'：已查 '+batch.checked+'/'+batch.total+' 季，新增订阅 '+batch.added+' 季，本次入队 '+batch.queued+' 季'+
        (batch.paused?'，跳过 '+batch.paused+' 季':'')+(batch.waiting?'，等待更新 '+batch.waiting+' 季':'')+(batch.attention?'，需处理 '+batch.attention+' 季':'')+
        (batch.discovery==='unverified'?'；未核实官方季表，未确认是否有新季':batch.discovery==='unsupported'?'；此来源仅检查已订阅季':'') : '',!!batch?.attention&&!batch.waiting);
      if (batch?.issues?.length) {
        var details = document.createElement('details'), summary=document.createElement('summary');
        summary.textContent='查看各季检查结果';details.append(summary);
        batch.issues.forEach(function (x) {
          var line=document.createElement('div');
          if (!x.waiting) line.className='sub-error';
          line.textContent=(x.season?'第 '+x.season+' 季':'季号待核（'+x.id+'）')+' · '+(x.waiting?'等待更新':'需处理')+' · '+x.reason;
          details.append(line);
        });
        $('subsMsg').append(details);
      }
      $('subsRefresh').disabled = false;
      panel.data = r;
      renderSubscriptions(panel);
      const canWish=Array.isArray(r.wishes)&&r.writable&&hasPlatform('hongguo');
      $('subsWishes').classList.toggle('hidden',!canWish);
      if(panel.openWishes){
        panel.openWishes=false;
        if(canWish)return openWishDialog();
      }
      if (r.seriesCheck?.running || r.items.some(function (s) { return s.status === 'checking' || s.status === 'downloading' || management.queued(panel,s); })) {
        panel.timer = setTimeout(function () { refreshSubscriptions(panel, true); }, 8000);
      }
    }).catch(function (e) {
      if (panel !== subPanel || panel.seq !== seq) return;
      $('subsRefresh').disabled = false;
      // 只重试列表读取，不重复提交订阅操作。短暂超时保留上次成功的列表。
      if (['TIMEOUT','NETWORK','OFFLINE'].includes(e.code) && (!panel.data || panel.data.currentSession())) {
        var failures = panel.refreshFailures = (panel.refreshFailures || 0) + 1;
        if (failures <= 3) {
          var delay = [3000,8000,15000][failures-1];
          subNotice('subsMsg', (panel.data ? '暂时无法刷新，已保留上次结果。' : '暂时无法读取订阅。') +
            (delay/1000) + ' 秒后重试。');
          panel.timer = setTimeout(function () { refreshSubscriptions(panel, true); }, delay);
          return;
        }
      }
      subNotice('subsMsg', e.message || '无法读取订阅，请稍后重试。', true);
    });
  }
  function subOptions(el) {
    var body = {};
    if(el.delivery)body.delivery=el.delivery.value;
    if(el.template)body.template=el.template.value;
    ['enabled','autoUpdate','fillMissing','retryFailed','autoSeasons','includeSeasons','mergeOnFinish','keepEpisodes'].forEach(function (key) {
      body[key] = el[key].checked;
    });
    body.intervalHours = Number(el.intervalHours.value);
    body.quality = el.quality.disabled ? 'auto' : el.quality.value;
    if (el.autoSeasons.disabled && (!el.delivery || el.delivery.value === 'auto')) body.autoSeasons = body.includeSeasons = false;
    if (!body.mergeOnFinish) body.keepEpisodes = true;
    return body;
  }
  var waitingSeasonHint = '红果暂未提供分季信息。开启后会定期检查，首次关联时已上线的新季也会在核实后自动下载。';
  // 已有订阅（包括暂停的季）不参与本次新增量估算，最后由服务端再核对季表。
  function otherSeasonSummary(d, items) {
    if (!d || d.seasonLookupOk === false || !Array.isArray(d.seasons)) return null;
    // 只有红果明确答复尚无季表，才允许先追新季。查询失败或过滤后的空列表不作此判断。
    if (!d.seasons.length) {
      if (d.source !== 'hongguo' || d.builtin !== true || d.noSeasonTable !== true || d.seasonLookupOk !== true ||
          !Array.isArray(d.episodes) || !d.episodes.length ||
          d.numberConflict || d.directoryPending || d.provisional || d.countDisputed) return null;
      return {more:false,available:false,canFollow:true,waitingSeasonTable:true,text:'暂无可补齐的其他季'};
    }
    if (d.noSeasonTable === true || d.seasons.some(s=>!s)) return null;
    var rows = d.seasons.filter(function (s) { return s.playable !== false; });
    if (rows.length && !rows.some(function (s) { return String(s.id) === String(d.id); })) return null;
    var others = rows.filter(function (s) { return String(s.id) !== String(d.id); });
    var pending = others.filter(function (s) {
      return !items.some(function (item) { return item.source === d.source && String(item.id) === String(s.id); });
    });
    var known = pending.every(function (s) { return Number.isSafeInteger(s.episodes) && s.episodes > 0; });
    var count = pending.reduce(function (n,s) { return n + s.episodes; },0);
    return {
      more: others.length > 0, available: pending.length > 0,
      canFollow:rows.some(s=>String(s.id)===String(d.id))&&
        d.seasons.every(s=>Number.isSafeInteger(s.season)&&s.season>0&&/^[1-9]\d{0,29}$/.test(s.id))&&
        new Set(d.seasons.map(s=>String(s.id))).size===d.seasons.length&&
        new Set(d.seasons.map(s=>s.season)).size===d.seasons.length&&
        !d.numberConflict&&!d.directoryPending&&!d.provisional,
      confirmedSeasons: pending.map(s=>({id:String(s.id),season:s.season,episodes:s.episodes||0,...(s.adult===true&&{adult:true})})),
      text: pending.length ? '另有 ' + pending.length + ' 季' + (known ? '，共 ' + count + ' 集' : '，部分集数待确认')
        : others.length ? '其他已上线的季均已订阅' : '暂无其他已上线的季'
    };
  }
  function syncSeasonOptions(editor) {
    const el=$('subForm').elements,summary=editor.seasonSummary;
    const allowed=editor.supportsSeason&&editor.data.writable&&globalThis.aikanFamily?.can('download')!==false;
    const active=allowed&&el.delivery.value==='auto';
    el.template.querySelector('[value=seasons]').disabled=!allowed||!summary?.canFollow;
    el.includeSeasons.disabled=!active||!editor.canInclude;
    // 暂时无法核对时仍可保留或手动关闭原有追季设置。
    el.autoSeasons.disabled=!active||!(editor.item?.autoSeasons||summary?.canFollow);
    const waiting=summary?.waitingSeasonTable,hint=$('subSeasons');
    const text=!editor.supportsSeason?'仅红果':active&&waiting?waitingSeasonHint:'';
    if (hint.textContent!==text) hint.textContent=text;
    el.autoSeasons.previousElementSibling.querySelector('.option-help').dataset.help=!editor.supportsSeason
      ? '本来源没有可核对的官方季表，暂不支持自动下载新季。仍可逐季订阅。'
      : waiting ? '只跟踪红果官方确认的后续季，不会按相似剧名匹配，也不会补齐往季。'
      : '本季负责跟踪红果官方季表，今后新上线的季会自动订阅并下载。已上线的季需另选补齐。';
  }
  function setupOtherSeasons(editor) {
    var d = editor.d, row = $('subOtherSeasons');
    row.classList.toggle('hidden', !editor.supportsSeason);
    if (!editor.supportsSeason) return;
    var enabledBefore = !!(editor.item && editor.item.includeSeasons);
    function display(summary) {
      if (editor !== subEditor) return;
      editor.seasonSummary = summary;
      editor.canInclude=!!(enabledBefore || summary && summary.available);
      row.classList.toggle('hidden', !!(summary && !summary.more && !enabledBefore));
      $('subSeasonCount').textContent = summary ? summary.text : '暂时无法核对季表，请稍后再试';
      syncSeasonOptions(editor);
    }
    if(editor.premiere){
      display({more:false,available:false,canFollow:true,text:''});
      return;
    }
    if (Array.isArray(d.seasons)) {
      display(otherSeasonSummary(d,editor.data.items));
    } else {
      $('subSeasonCount').textContent = '正在核对已上线的季…';
      api('/api/detail',{source:d.source,id:d.id},{timeoutMs:30000}).then(function (detail) {
        display(detail.source===d.source && detail.id===d.id ? otherSeasonSummary(detail,editor.data.items) : null);
      }).catch(function () { display(null); });
    }
  }
  function chooseSubscriptionPreset(event){
    if(!subEditor)return;
    const el=$('subForm').elements,editor=subEditor;
    editor.plan=null;editor.previewSeq=(editor.previewSeq||0)+1;
    $('subPreview').classList.add('hidden');
    const applying=event.target===el.template;
    if(applying&&el.template.value!=='custom'){
      const preset=el.template.value;
      el.enabled.checked=true;
      el.delivery.value=preset==='notify'?'notify':'auto';
      el.autoUpdate.checked=el.retryFailed.checked=preset!=='notify';
      el.fillMissing.checked=!['notify','new'].includes(preset);
      el.includeSeasons.checked=!!(preset==='archive'&&editor.canInclude&&editor.seasonSummary?.available);
      el.autoSeasons.checked=preset==='seasons';
      el.mergeOnFinish.checked=false;el.keepEpisodes.checked=true;
    }
    $('subSave').textContent=el.template.value==='custom'?(editor.item?'保存设置':editor.premiere?'确认预约':'确认订阅'):'预览设置';
    syncSubOptions();
  }
  function previewSubscription(editor,body){
    const target=$('subPreview'),seq=editor.previewSeq=(editor.previewSeq||0)+1;
    $('subSave').disabled=true;
    subNotice('subMsg','正在核对可用分集…');
    postJson(subPath+'/preview',body,{timeoutMs:60000}).then(function(plan){
      if(editor!==subEditor||seq!==editor.previewSeq)return;
      if(!editor.data.currentSession()||!plan.previewId)throw new Error('预览已失效，请重新打开订阅');
      editor.plan=plan;
      const extra=plan.seasons>1?' · 其他 '+(plan.seasons-1)+' 季'+(plan.additional!=null?'共 '+plan.additional+' 集':''):'';
      const budget=globalThis.StorageBudget?.text(plan.budget)||'空间未知，运行前仍会复核。';
      const impact=plan.policy?.excluded&&plan.policy.actions?.fillMissing?'自动补集将跳过已排除的 '+plan.policy.excluded+' 集。':'';
      const waiting=body.enabled&&body.delivery==='auto'&&body.autoSeasons&&plan.waitingSeasonTable===true;
      target.textContent=['目录范围　本季 '+plan.episodes+' 集'+extra+'。',waiting&&waitingSeasonHint,impact,subscriptionNotice(plan.policy),budget].filter(Boolean).join('　');
      target.classList.remove('hidden');subNotice('subMsg','');
      $('subSave').textContent='确认应用';
      $('subScroll').scrollTop=0;
    }).catch(function(e){
      if(editor===subEditor&&seq===editor.previewSeq)subNotice('subMsg',e.message||'无法核对设置',true);
    }).finally(function(){if(editor===subEditor)$('subSave').disabled=false;});
  }
  function syncSubOptions() {
    var el = $('subForm').elements;
    const readOnly=!subEditor.data.writable;
    const silent=el.delivery?.value!=='auto'&&!!el.delivery;
    for(const key of ['autoUpdate','fillMissing','retryFailed','mergeOnFinish','keepEpisodes'])el[key].disabled=readOnly||silent;
    syncSeasonOptions(subEditor);
    $('subKeepRow').classList.toggle('hidden', !el.mergeOnFinish.checked || silent);
    var note = !el.enabled.checked ? '暂停期间不会自动检查或创建下载。'
      : el.includeSeasons.checked && !el.autoSeasons.disabled && !(subEditor.item && subEditor.item.includeSeasons)
        ? '其他季将分别订阅并下载，已订阅的季保持原设置。'
      : el.fillMissing.checked ? '保存后将立即检查并补齐本季可下载的缺集。'
      : '保存后立即检查，按本剧设置处理。';
    if(silent&&el.enabled.checked)note=el.delivery.value==='notify'?'只接收站内提醒，不自动下载。':'保留订阅与文件，不自动下载。';
    if(subEditor.premiere){
      globalThis.StorageBudget?.preview($('subBudget'),postJson,null);
      if(el.enabled.checked)note='首播前按排期自动调整检查频率。'+
        (silent?'上线后仅在站内提醒，不自动下载。':'核实首播分集后自动下载，继续追更。');
    }else globalThis.StorageBudget?.subscription($('subBudget'),postJson,subEditor,subOptions(el));
    $('subImpact').textContent = subEditor.data.writable ? note : '本站未设置访问口令，无法创建或修改订阅。';
  }
  function openSubEditor(data, d, item, panel, local) {
    if (panel) {
      panel.seq++;
      clearTimeout(panel.timer);
    }
    const premiere=d.source==='hongguo'&&(item?item.premiere:d.premiere);
    const wish=detailWishes.get(d);
    subEditor = { data:data, d:d, item:item, panel:panel, local:local, saving:false,
      premiere:!!premiere,wishKey:!item&&wish?.currentSession()?wish.wishKey:null };
    $('subFromWish').classList.toggle('hidden',!subEditor.wishKey);
    $('subRemove').classList.toggle('hidden',!item || !data.writable);
    $('subRemove').textContent=premiere?'取消预约':'取消订阅';
    $('subRemove').disabled = false;
    var form = $('subForm'), el = form.elements;
    form.reset();
    form.classList.toggle('premiere',!!premiere);
    el.template.parentElement.classList.toggle('hidden',!!premiere);
    el.autoUpdate.closest('.lib-row').classList.toggle('hidden',!!premiere);
    const manual=el.delivery.querySelector('[value="manual"]');
    manual.disabled=manual.hidden=!!premiere;
    el.delivery.querySelector('[value="auto"]').textContent=premiere?'自动下载并追更':'按设置下载';
    el.delivery.querySelector('[value="notify"]').textContent=premiere?'仅提醒':'只提醒';
    form.querySelector('[for="sub-intervalHours"]').textContent=premiere?'上线后检查频率':'检查频率';
    form.querySelector('[for="sub-delivery"]').textContent=premiere?'上线后':'处理方式';
    $('subOptions').disabled = false;
    const grant=globalThis.aikanFamily?.can('download')!==false;
    el.delivery.querySelector('[value="auto"]').disabled=!grant;
    for(const opt of el.template.options)if(!['custom','notify'].includes(opt.value))opt.disabled=!grant;
    el.delivery.value=grant?item?.delivery||'auto':item?.delivery==='manual'?'manual':'notify';
    el.template.value='custom';
    $('subPreview').classList.add('hidden');
    if (item) {
      $('subOptions').querySelectorAll('input[type="checkbox"]').forEach(function (input) {
        input.checked = !!item[input.name];
      });
    }
    el.intervalHours.value = item ? String(item.intervalHours) : '6';
    el.quality.disabled = d.source !== 'hongguo';
    el.quality.querySelector('[value=auto]').textContent = el.quality.disabled ? '按来源画质' : '自动';
    el.quality.value = el.quality.disabled ? 'auto' : item ? item.quality : 'best';
    subEditor.supportsSeason=d.source==='hongguo'&&(!item||item.seasonSupported||!!premiere);
    $('subEditTitle').textContent = premiere?(item?'编辑预约':'预约订阅'):item ? '编辑订阅' : '订阅短剧';
    $('subTitle').textContent = d.title || d.id;
    $('subSource').textContent = sourceLabel(d.source) + ' · ' + (premiere?premiereDate(item||d):subScope(data));
    $('subSave').textContent = item ? '保存设置' : premiere?'确认预约':'确认订阅';
    $('subSave').disabled = !data.writable;
    $('subManage').disabled = $('subCancel').disabled = false;
    $('subManage').classList.toggle('hidden',!!panel || !!local);
    $('subOptions').querySelectorAll('input,select').forEach(function (input) {
      if (input !== el.quality) input.disabled = !data.writable;
      else if (!data.writable) input.disabled = true;
    });
    setupOtherSeasons(subEditor);
    syncSubOptions(); subNotice('subMsg','');
    $('subscribeModal').classList.remove('hidden');
    $('subScroll').scrollTop = 0;
    (data.writable ? el.enabled : $('subCancel')).focus({preventScroll:true});
  }
  function openDetailSubscription() {
    if(globalThis.aikanFamily?.can('subscribe')===false)return;
    var d = state.detail;
    if (!d || subEditor) return;
    var seq = ++subDetailSeq;
    $('dSubscribe').disabled = true;
    readSubs().then(function (data) {
      if (seq !== subDetailSeq || state.detail !== d || state.mode !== 'detail') return;
      var item = data.items.find(function (x) { return subMatch(x,d); });
      setSubButton(item);
      openSubEditor(data,d,item,null);
    }).catch(function (e) {
      if (seq === subDetailSeq) toast(e.message || '读取订阅失败，请重试');
    }).finally(function () { if (seq === subDetailSeq) $('dSubscribe').disabled = false; });
  }
  function closeSubEditor() {
    var editor = subEditor;
    if (!editor || editor.saving) return;
    subEditor = null;
    $('subscribeModal').classList.add('hidden');
    if (editor.panel) {
      $('subscriptionsModal').classList.remove('hidden');
      $('subsClose').focus();
      refreshSubscriptions(editor.panel);
    } else if (editor.local) {
      editor.local.button.focus({preventScroll:true});
      editor.local.refresh();
    } else $('dSubscribe').focus({preventScroll:true});
  }
  function saveSubscription() {
    var editor = subEditor;
    if (!editor || editor.saving || editor.checking || !editor.data.writable) return;
    var body = subOptions($('subForm').elements);
    if(body.delivery&&body.delivery!=='auto'){
      // 暂时停止下载的订阅保留原规则，不在未核实范围时隐式放大权限。
      body.includeSeasons=!!editor.item?.includeSeasons;
      body.autoSeasons=!!editor.item?.autoSeasons;
      body.keepEpisodes=true;
    }
    var old = editor.item || {};
    if(!subSessionValid(editor.data,'subMsg'))return;
    body.source=editor.d.source;body.id=editor.d.id;
    if(editor.wishKey)body.wishKey=editor.wishKey;
    if(editor.premiere){
      Object.assign(body,{premiere:true,template:'custom',includeSeasons:false,autoUpdate:true});
    }
    if(body.template&&body.template!=='custom'){
      if(!editor.plan){
        if(body.includeSeasons&&!old.includeSeasons&&editor.seasonSummary?.available)body.confirmedSeasons=editor.seasonSummary.confirmedSeasons;
        previewSubscription(editor,body);
        return;
      }
      body.previewId=editor.plan.previewId;
      editor.plan=null;
      $('subSave').textContent='预览设置';
    }
    if (!body.keepEpisodes && old.keepEpisodes !== false &&
        !window.confirm('合并校验成功后会移除本订阅下载且其他任务未使用的原始分集。确定继续吗？')) return;
    var include = body.includeSeasons && !old.includeSeasons;
    var future = body.autoSeasons && !old.autoSeasons;
    if (include && !(editor.seasonSummary && editor.seasonSummary.available)) {
      subNotice('subMsg','请先核对其他季的数量。',true);
      return;
    }
    if (include || future) {
      var notice = include ? editor.seasonSummary.text + '。仅订阅并下载本次确认的其他季，已订阅的季保持原设置。' : '';
      if (include) body.confirmedSeasons=editor.seasonSummary.confirmedSeasons;
      if (future) notice += editor.seasonSummary?.waitingSeasonTable ? waitingSeasonHint : '今后上线的新季将自动订阅并下载。';
      if (!body.previewId && !window.confirm(notice + '请确认 NAS 空间充足，继续吗？')) return;
    }
    if (!subSessionValid(editor.data,'subMsg')) return;
    body.source = editor.d.source; body.id = editor.d.id;
    editor.saving = true;
    $('subRemove').disabled = $('subOptions').disabled = $('subSave').disabled = $('subManage').disabled = $('subCancel').disabled = true;
    var checking = body.source === 'haokan' && !editor.item && body.enabled;
    if (checking) {
      editor.saving = false;
      editor.checking = true;
      $('subCancel').disabled = false;
    }
    function save() {
      if (checking && (subEditor !== editor || !subSessionValid(editor.data,'subMsg'))) throw new Error('订阅窗口或登录状态已变化');
      editor.checking = false;
      editor.saving = $('subCancel').disabled = true;
      subNotice('subMsg','正在保存订阅…');
      return postJson(subPath,body,{timeoutMs:120000});
    }
    const tasteViewer=tasteOwner();
    var requestSub = checking ? checkHaokan(editor.d, function () { return subEditor === editor; },
      function (msg) { subNotice('subMsg',msg); }).then(save) : save();
    requestSub.then(function (r) {
      if (!editor.item && body.enabled) recordManualTaste('subscribe',editor.d,body.source,tasteViewer);
      if (subEditor !== editor) return;
      editor.saving = false;
      if(body.wishKey)detailWishes.delete(editor.d);
      if (state.detail && subMatch(body,state.detail)) setSubButton(r.item);
      closeSubEditor();
      toast(r.item?.premiere?'已保存预约':r.item && r.item.status === 'failed' ? '订阅已保存，请在订阅管理查看检查结果' : '已保存订阅');
    }).catch(function (e) {
      if (subEditor !== editor) return;
      editor.checking = editor.saving = false;
      $('subRemove').disabled = $('subOptions').disabled = $('subSave').disabled = $('subManage').disabled = $('subCancel').disabled = false;
      subNotice('subMsg',e.message || '无法保存订阅，请稍后重试',true);
    });
  }

  // 说明浮层不参与表单提交。悬停和键盘焦点临时展示，点按可固定，再点或点外部关闭。
  function bindOptionHelp() {
    var current = null, pinned = false;
    var tip = document.createElement('div');
    tip.id = 'optionTooltip'; tip.className = 'option-tooltip hidden';
    tip.setAttribute('role','tooltip');
    function close() {
      if (!current) return;
      current.removeAttribute('aria-describedby');
      current.setAttribute('aria-expanded','false');
      tip.classList.add('hidden');
      current = null; pinned = false;
    }
    function show(button, pin) {
      close();
      current = button; pinned = pin;
      button.closest('.modal').appendChild(tip);
      tip.textContent = button.dataset.help;
      tip.classList.remove('hidden');
      tip.style.left = '0px'; tip.style.top = '0px';
      button.setAttribute('aria-describedby',tip.id);
      button.setAttribute('aria-expanded','true');
      var r = button.getBoundingClientRect(), h = tip.offsetHeight;
      var x = Math.min(window.innerWidth - tip.offsetWidth - 12, r.left + r.width/2 - tip.offsetWidth/2);
      var y = r.top - h - 4;
      if (y < 12) y = r.bottom + 4;
      tip.style.left = Math.max(12,x) + 'px';
      tip.style.top = Math.max(12,Math.min(window.innerHeight - h - 12,y)) + 'px';
    }
    document.querySelectorAll('.option-help').forEach(function (button) {
      button.addEventListener('pointermove', function (e) {
        if (e.pointerType === 'mouse' && !pinned && current !== button) show(button,false);
      });
      button.addEventListener('pointerleave', function () {
        if (current === button && !pinned && !button.matches(':focus-visible')) close();
      });
      button.addEventListener('focus',function () { if (button.matches(':focus-visible')) show(button,false); });
      button.addEventListener('blur',function () { if (current === button) close(); });
      button.addEventListener('click',function () {
        if (current === button && pinned) close(); else show(button,true);
      });
    });
    document.addEventListener('pointerdown',function (e) {
      if (current && !current.contains(e.target)) close();
    },true);
    document.addEventListener('keydown', function (e) {
      if (current && e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); }
    },true);
    document.addEventListener('scroll',close,true);
    window.addEventListener('resize',close);
  }

  function openDownloads(taskId) {
    if(globalThis.aikanFamily?.can('taskView')===false)return;
    offlinePage?.resetReveal();
    rememberManagementOrigin('navTasks');
    management.enter('tasks');
    closeMenus(); closeMobileMenu();
    var modal = $('downloadsModal');
    const opening=modal.classList.contains('hidden');
    if (opening) resetDownloadDays();
    modal.classList.remove('hidden');
    if (opening) $('btnDlClose').focus({preventScroll:true});
    if (!$('dlList').children.length) updateText($('dlDirHint'),'正在读取下载任务…');
    const initial=refreshDownloads();
    if(typeof taskId==='string'){
      const seq=dlSeq;
      initial?.then(()=>{
        if(seq!==dlSeq||modal.classList.contains('hidden'))return;
        const row=downloadRows.find(t=>t.id===taskId||t.memberIds?.includes(taskId));
        if(row)showOriginalTask($('dlList'),row.id);else toast('记录已变化');
      });
    }
    if (!dlPoll) dlPoll = setInterval(function () {
      if (document.hidden) return;
      if (!downloadRequest) refreshDownloads(true);
      taskDialogRow?.view.refreshNfo?.();
    }, 2000);
  }

  function closeDownloads() {
    closeTaskDialog();
    management.leave('tasks');
    refreshLocalIndex();
    $('downloadsModal').classList.add('hidden');
    restoreManagementOrigin('navTasks');
    dlSeq++;
    if (dlPoll) { clearInterval(dlPoll); dlPoll = null; }
    downloadRows=[]; downloadRevision='';
  }

  // 页面内缓存和增量版本只属于读取时的分级与视图；未确认开启时一律按关闭处理。
  var downloadRequest = 0, downloadRevision = '', downloadDay = '', downloadScope = '';
  var downloadRows=[];
  function applyDownloadPatch(rows,version,res){
    if(!res.base)return res.tasks||[];
    if(version!==res.base||!Array.isArray(res.order)||!Array.isArray(res.tasks))return null;
    const byId=new Map(rows.map(t=>[t.id,t]));
    for(const t of res.tasks)byId.set(t.id,t);
    if(new Set(res.order).size!==res.order.length||res.order.some(id=>!byId.has(id)))return null;
    return res.order.map(id=>byId.get(id));
  }
  function refreshDownloads(poll) {
    if (globalThis.aikanFamily?.can('taskView')===false||$('downloadsModal').classList.contains('hidden')) return;
    // 轮询与「操作后立即刷新」会并发，慢响应晚到会把刚删掉的行画回来：只认最后一次请求。
    var seq = ++dlSeq;
    downloadRequest = seq;
    var query = {view:management.taskView(), adult:confirmedAdultDisplay() ? '1' : '0'};
    if (query.view === 'tasks') query.aggregate = query.patch = '1';
    var viewer=tasteOwner();
    var scope = query.view + ':' + query.adult + ':' + viewer;
    if(scope!==downloadScope){downloadRows=[];downloadRevision='';}
    recheckDownloadVisibility();
    var today = new Date().toDateString();
    if (poll === true && downloadRevision && downloadDay === today && scope === downloadScope) query.since = downloadRevision;
    return api('/api/downloads', query, {timeoutMs:60000}).then(function (res) {
      if (seq !== dlSeq) return;
      if (viewer!==tasteOwner() || query.adult !== (confirmedAdultDisplay() ? '1' : '0')) return refreshDownloads();
      if (res.unchanged) return;
      if (downloadDay && downloadDay !== today) resetDownloadDays();
      var rows=applyDownloadPatch(downloadRows,downloadRevision,res);
      if(!rows){
        if(!query.since)throw Error('下载列表已变化，请刷新重试');
        downloadRevision='';return refreshDownloads();
      }
      downloadRows=rows;
      renderDownloads(rows);
      downloadRevision = res.revision || '';
      downloadDay = today;
      downloadScope = scope;
    }).catch(function (err) {
      if (seq !== dlSeq) return;
      downloadRevision = '';
      updateText($('dlDirHint').label || $('dlDirHint'),err.message || '刷新失败，稍后重试');
    }).finally(function () { if (downloadRequest === seq) downloadRequest = 0; });
  }

  function dlAction(text, cls, fn) {
    var b = document.createElement('button');
    b.className = 'btn ' + (cls || 'ghost') + ' mini';
    b.type = 'button';
    b.textContent = text;
    b.addEventListener('click', fn);
    return b;
  }

  var metadataPending = new Set();
  function metadataButton(task) {
    var hint = '从来源补全标签、简介和分季海报。保留手动修改的文件，不重新下载视频。';
    var button = dlAction(metadataPending.has(task.id) ? '补全中…' : '补全资料', 'ghost', function () {
      if (metadataPending.has(task.id) || !window.confirm('补全《' + task.title + '》的媒体资料？\n' + hint)) return;
      metadataPending.add(task.id);
      button.disabled = true;
      button.textContent = '补全中…';
      postJson('/api/downloads/' + encodeURIComponent(task.id) + '/metadata', {}, {timeoutMs:120000})
        .then(function (r) {
          var msg = r.updated ? '已更新 ' + r.updated + ' 个文件' : '未更新文件';
          if (r.missing && r.missing.length) msg += '，仍缺少' + r.missing.join('、');
          toast(msg);
        }).catch(function (e) { toast(e.message || '资料补全失败，请稍后重试'); })
        .finally(function () {
          metadataPending.delete(task.id);
          button.disabled = false;
          button.textContent = '补全资料';
          refreshDownloads();
        });
    });
    button.disabled = metadataPending.has(task.id);
    button.title = hint;
    return button;
  }

  var retryPending = new Set();
  function downloadSeriesKey(t) {
    return JSON.stringify([t.source,t.seriesId || t.id]);
  }
  function downloadActive(t) {
    return ['running','queued','merging','paused'].includes(t.status);
  }
  function retryButton(t, label, blocked, ep) {
    var key = downloadSeriesKey(t);
    var button = dlAction(label, ep ? 'ghost' : '', function () {
      if (!canManageTask(t)||button.disabled || retryPending.has(key)) return;
      closeTaskDialog();
      retryPending.add(key);
      button.disabled = true;
      const target=ep?.taskId || t.retryTaskId || t.id;
      postJson('/api/downloads/' + encodeURIComponent(target) + '/retry', ep ? {index:ep.index} : {})
        .then(function () { toast(ep ? ep.name + '已重新排队' : '已重新排队'); })
        .catch(function (e) { toast(e.message); })
        .finally(function () {
          retryPending.delete(key);
          button.disabled = false;
          refreshDownloads();
        });
    });
    button.disabled = blocked;
    if (ep) button.setAttribute('aria-label','重试' + ep.name);
    if (blocked) button.title = '本季已有任务，结束后可重试';
    return button;
  }

  function downloadFailureLabel(error) {
    if (/^ffmpeg 处理失败/.test(error) && /Error muxing a packet/.test(error)) {
      return '视频封装失败，未能写入完整的 MP4 文件';
    }
    return error;
  }

  function showFailedEpisodes(view, task, failed, blocked) {
    var box = view.failures;
    var signature = JSON.stringify([canManageTask(task),blocked,task.verificationPending,task.status,task.error,
      failed.map(function (ep) { return [ep.taskId,ep.index,ep.name,ep.error,ep.canRetry]; })]);
    if (view.failureKey === signature) return;
    view.failureKey = signature;
    box.hidden = !failed.length;
    box.textContent = '';
    if (!failed.length) { box.open = false; return; }
    subText(box,'summary','','失败详情（' + failed.length + ' 集）');
    // 单一原因的多集失败只显示一次处理建议，保留每一集原有的重试入口。
    var common = failed.length>1 && failed[0].failure &&
      failed.every(ep=>ep.failure?.kind===failed[0].failure.kind) && failed[0].failure;
    if (common) subText(box,'div','retry-cause',common.label+'。'+common.hint+'。');
    if (task.subscription&&globalThis.aikanFamily?.can('subscribe')!==false) subText(box,'p','retry-help','订阅开启失败重试后，依次等待 1、5、15 分钟，之后按本剧检查间隔巡检仍缺的分集。');
    var list = subText(box,'div','retry-list','');
    failed.forEach(function (ep) {
      var row = subText(list,'div','retry-item','');
      row.dataset.taskId=ep.taskId || task.id;
      row.dataset.index=ep.index;
      row.tabIndex=-1;
      var info = subText(row,'div','','');
      subText(info,'strong','',ep.name);
      if(task.memberIds?.length>1)subText(info,'small','',row.dataset.taskId);
      if (!common && ep.failure) {
        subText(info,'div','',ep.failure.label);
        subText(info,'small','',ep.failure.hint);
      } else if (!common) subText(info,'div','',downloadFailureLabel(ep.error || task.error || '下载未完成'));
      if (canManageTask(task)&&!task.verificationPending && (ep.canRetry ?? (task.status === 'done' || task.status === 'failed')))
        row.appendChild(retryButton(task, '重试', blocked, ep));
    });
  }

  function showTaskEvent(row,event) {
    openTaskDialog(row);
    if(taskDialogRow!==row)return;
    const view=row.view;
    const target=event.kind==='metadata'?view.mediaNote:Array.from(view.failures.querySelectorAll('.retry-item'))
      .find(item=>item.dataset.taskId===event.taskId&&item.dataset.index===String(event.index));
    if(!target||target.hidden)return;
    target.tabIndex=-1;
    target.focus({preventScroll:true});
    target.scrollIntoView({block:'nearest'});
  }

  // 弹窗重开或跨日时恢复默认。轮询只更新数据，保留本次手动展开的日期。
  function recheckDownloadVisibility() {
    if (!confirmedAdultDisplay()) management.recheckTasks?.(isAdult);
  }
  function resetDownloadDays() {
    recheckDownloadVisibility();
    var box = $('dlList'), today = new Date().toDateString();
    box.scrollTop = 0;
    Array.from(box.children).forEach(function (section) {
      if (!section.dayKey) return;
      section.expanded = null;
      paintDay(section, section.dayKey === today);
    });
    syncEarlierDays();
  }
  function syncEarlierDays() {
    var hint = $('dlDirHint');
    if (!hint.expand) return;
    updateText(hint.expand,hint.earlier.some(function (section) { return !section.opened; })?'展开较早记录':'收起较早记录');
  }
  function syncDownloadDays(box, tasks, states, update) {
    var today = new Date(), yesterday = new Date(today);
    yesterday.setDate(yesterday.getDate() - 1);
    var batches = new Map(), old = new Map(), attention = 0, inProgress = 0;
    Array.from(box.children).forEach(function (section) {
      if (section.dayKey) old.set(section.dayKey, section);
      else section.remove();
    });
    // 日期按最后处理时间归档。正在处理和需处理的任务跨日后仍放在今天。
    tasks.slice().sort(function (a,b) {
      var sa = states.get(a), sb = states.get(b);
      // 排队次序来自服务端，不能用任务的更新时间推算。
      if (sa.order !== sb.order) return sa.order - sb.order;
      // 进度、转码与资料更新都会改变处理时间；并行运行中的卡片不能因此互换位置。
      if (sa.order === 0) return (a.createdAt || 0) - (b.createdAt || 0) || String(a.id).localeCompare(String(b.id));
      return (a.queuePosition || 0) - (b.queuePosition || 0) || sb.at - sa.at;
    }).forEach(function (task) {
      var status = states.get(task);
      var date = status.current ? today : new Date(status.at || NaN);
      var day = Number.isFinite(date.getTime()) ? date.toDateString() : '未知日期';
      if (!batches.has(day)) batches.set(day, { date: date, tasks: [] });
      batches.get(day).tasks.push(task);
    });
    old.forEach(function (section, day) { if (!batches.has(day)) section.remove(); });
    var pos = 0;
    batches.forEach(function (batch, day) {
      var date = batch.date, isToday = today.toDateString() === day;
      var section = old.get(day);
      if (!section) {
        section = document.createElement('section');
        section.className = 'download-day';
        section.dayKey = day;
        var toggle = subText(section, 'button', 'dl-date', '');
        toggle.type = 'button';
        section.toggle = toggle;
        section.dayLabel = subText(toggle, 'span', '', '');
        section.count = subText(toggle, 'small', '', '');
        toggle.appendChild(makeIcon('chevron-down'));
        section.list = subText(section, 'div', 'dl-day-list', '');
        toggle.onclick = function () {
          recheckDownloadVisibility();
          // 本地开关漂移后，这个日期可能已无任何可见任务而被重绘移除。
          if (!section.isConnected) return;
          section.expanded = !section.opened;
          paintDay(section, section.expanded);
          syncEarlierDays();
        };
      }
      if (box.children[pos] !== section) box.insertBefore(section,box.children[pos] || null);
      pos++;
      var label = day === '未知日期' ? day :
        (today.getFullYear() === date.getFullYear() ? '' : date.getFullYear()+'年') +
        (date.getMonth()+1)+'月'+date.getDate()+'日';
      if (isToday || yesterday.toDateString() === day) label = (isToday ? '今天' : '昨天') + '　' + label;
      updateText(section.dayLabel,label);
      var actionable = 0, active = 0;
      batch.tasks.forEach(function (task) {
        var status = states.get(task);
        if (status.inProgress) active++;
        if (status.attention) actionable++;
      });
      inProgress += active;
      attention += actionable;
      updateText(section.count,batch.tasks.length+' 项'+(active?' · '+active+' 进行中':'')+(actionable?' · '+actionable+' 需处理':''));
      section.tasks = batch.tasks;
      section.update = update;
      section.isToday = isToday;
      paintDay(section, section.expanded == null ? isToday : section.expanded);
    });
    var hint = $('dlDirHint');
    if (!hint.label) {
      hint.textContent = '';
      hint.label = subText(hint,'span','','');
      hint.expand = subText(hint,'button','dl-expand','');
      hint.expand.type = 'button';
      hint.expand.onclick = function () {
        recheckDownloadVisibility();
        if (!hint.expand || !hint.earlier?.length) return;
        var expand = hint.earlier.some(function (section) { return !section.opened; });
        hint.earlier.forEach(function (section) {
          section.expanded = expand;
          paintDay(section,expand);
        });
        updateText(hint.expand, expand?'收起较早记录':'展开较早记录');
      };
    }
    hint.earlier = Array.from(box.children).filter(function (section) { return !section.isToday; });
    hint.expand.hidden = !hint.earlier.length;
    syncEarlierDays();
    updateText(hint.label,(inProgress?inProgress+' 个进行中 · ':'')+(attention?attention+' 个需处理 · ':'')+'关闭后继续下载');
  }
  function paintDay(section, open) {
    section.opened = open;
    section.toggle.setAttribute('aria-expanded', String(open));
    // 历史日期只画标题和统计，不创建任务行，也不触发海报请求。
    if (open) syncPosterRows(section.list,confirmedAdultDisplay()
      ? section.tasks : section.tasks.filter(t=>!isAdult(t)),'dlrow',section.update);
    else if (section.list.firstChild) section.list.replaceChildren();
  }
  var taskDialogRow = null, visibleQueue = [];
  // 仅核对当前打开的一季。列表轮询和调序不读取分集资料，关闭后停止跟踪后台作业。
  const nfoSubmitting = new Set();
  function openTaskNfo(row) {
    const v=row.view,task=v.task;
    if(!task.library||!task.seriesId||!task.source||task.replacement||task.mergeOnly)return;
    const adult=confirmedAdultDisplay(),viewer=tasteOwner(),key=downloadSeriesKey(task);
    const box=document.createElement('div');
    box.className='dl-nfo';box.hidden=true;
    const info=subText(box,'div','','');
    info.setAttribute('role','status');
    const line=subText(info,'strong','','');
    subText(line,'span','','分集 NFO').title='按本季已下载的独立视频统计，补集与重复任务不重复计数。';
    const count=subText(line,'span','',''),gap=subText(line,'span','',''),note=subText(info,'span','','');
    const action=dlAction('重试 NFO','ghost',()=>check(unavailable?'read':'retry'));
    action.hidden=true;box.append(action);v.mediaNote.after(box);
    let busy=false,unavailable=false,jobId='',last='',nextRead=0,status;
    const current=()=>taskDialogRow===row&&box.isConnected&&v.details.open&&v.order.hidden&&
      tasteOwner()===viewer&&confirmedAdultDisplay()===adult&&downloadSeriesKey(v.task)===key&&
      (adult||!isAdult(v.task))&&globalThis.aikanFamily?.can('taskView')!==false;
    const writable=()=>!v.task.sharedReadOnly&&globalThis.aikanFamily?.can('files')!==false&&
      status?.canRetry===true&&['pending','review'].includes(status.state);
    function paint(data,message) {
      status=data;unavailable=false;
      if(!data||!data.total){box.hidden=true;return;}
      box.hidden=false;
      updateText(count,data.ready+'/'+data.total+' 份');
      updateText(gap,data.pending>0?(data.state==='review'?'待核 ':'待补 ')+data.pending+' 份':'');
      updateText(note,message||data.message||({processing:'正在核对分集资料…',off:'自动生成已关闭'})[data.state]||'');
      box.dataset.state=data.state;
      action.hidden=!writable();updateText(action,'重试 NFO');
      action.title='仅补本季核实缺失的分集 NFO，不覆盖原文件，不重新下载视频。';
    }
    async function check(mode) {
      if(!current()||busy||nfoSubmitting.has(key))return;
      const t=v.task,signature=[t.progress?.done,t.progress?.recovered,t.status,t.mediaStatus?.state,t.sharedReadOnly].join();
      if(!unavailable&&!writable())action.hidden=true;
      if(mode==='poll'&&!jobId&&(unavailable||!v.hasFiles||Date.now()<nextRead||
        last===signature&&status?.state!=='processing'&&status?.state!=='pending'))return;
      const retry=mode==='retry';
      if(retry&&(jobId||!writable()))return;
      busy=true;action.disabled=true;
      if(box.hidden){box.hidden=false;updateText(note,'正在核对…');}
      try {
        let notice='';
        if(retry){
          nfoSubmitting.add(key);
          updateText(action,'补齐中…');
          const result=await postJson('/api/offline/episodenforetry',
            {source:t.source,seriesId:t.seriesId,adult},{timeoutMs:30000});
          if(!current())return;
          jobId=result.jobId;
          if(jobId){updateText(note,result.message||'正在核对本季分集 NFO…');return;}
          notice=result.message;
        }else if(jobId){
          const job=await api('/api/offline/job',{id:jobId},{timeoutMs:15000});
          if(!current())return;
          if(job.status==='running'){updateText(note,job.message||'正在补齐…');return;}
          jobId='';notice=job.message;
        }
        const result=await api('/api/downloads/'+encodeURIComponent(t.id),
          {view:'episodenfo',adult:adult?'1':'0'},{timeoutMs:30000});
        if(!current())return;
        paint(result.episodeNfo,notice);
        last=signature;nextRead=Date.now()+(status?.state==='processing'?3500:8000);
      }catch{
        if(!current())return;
        unavailable=true;jobId='';status=null;
        updateText(note,retry?'未能确认提交结果，请重新读取。':'暂时无法核对分集资料。');
        updateText(action,'重新读取');action.title='重新读取本季分集 NFO 状态';action.hidden=false;
      }finally{
        if(retry)nfoSubmitting.delete(key);
        busy=false;action.disabled=!!jobId;
      }
    }
    v.refreshNfo=()=>check('poll');
    v.refreshNfo();
  }
  function closeTaskDialog() {
    if (!taskDialogRow) return;
    var v = taskDialogRow.view;
    taskDialogRow = null;
    v.refreshNfo=null;
    v.options.querySelector('.dl-nfo')?.remove();
    if (v.details.open) v.details.close();
    backNav.schedule();
  }
  function openTaskDialog(row, order) {
    if(order&&!canManageTask(row.view.task))return;
    recheckDownloadVisibility();
    if (!row.isConnected || (!confirmedAdultDisplay() && isAdult(row.view.task))) return;
    var v = row.view;
    v.orderKey = '';
    v.options.hidden = !!order;
    v.order.hidden = !order;
    if (!v.failures.hidden) v.failures.open = true;
    taskDialogRow = row;
    updateTaskDialog(row);
    if (!taskDialogRow) return;
    v.details.showModal();
    v.details.scrollTop = 0;
    if(!order)openTaskNfo(row);
    backNav.schedule();
  }
  function updateTaskDialog(row) {
    var v = row.view, t = v.task;
    if (!row.isConnected || t.hidden || (!confirmedAdultDisplay() && isAdult(t))) return closeTaskDialog();
    if(!v.order.hidden&&!canManageTask(t))return closeTaskDialog();
    var heading = !v.order.hidden ? '调整下载顺序' :
      !canManageTask(t)?'下载详情':
      !v.failures.hidden ? '下载异常' : downloadActive(t) ? '下载选项' : '下载记录';
    updateText(v.heading, heading);
    v.details.setAttribute('aria-label', heading);
    updateText(v.subject, (t.title || t.id) + (t.library?.season ? ' · 第 ' + t.library.season + ' 季' : ''));
    if (!v.order.hidden) {
      if (visibleQueue.length < 2 || !visibleQueue.includes(t.id)) return closeTaskDialog();
      // 每次轮询仅在排队顺序确有变化时刷新位置，不能把选择套用到另一条任务上。
      var key = JSON.stringify(visibleQueue);
      if (v.orderKey !== key) {
        renderQueueOrder(v, t);
        v.orderKey = key;
      }
    }
  }
  function showOriginalTask(box, id) {
    recheckDownloadVisibility();
    var section = Array.from(box.children).find(function (day) {
      return day.tasks && day.tasks.some(function (task) { return task.id === id; });
    });
    if (!section) return management.revealOriginal(id);
    if (!section.opened) {
      section.expanded = true;
      paintDay(section,true);
      syncEarlierDays();
    }
    var target = Array.from(section.list.children).find(function (el) { return el.dataset.rowKey === id; });
    if (!target) return;
    target.scrollIntoView({block:'nearest'});
    openTaskDialog(target);
  }
  var pendingActions = new Set();
  function taskAction(task, op, label, question, message, body) {
    var b = dlAction(label, question ? 'ghost danger' : 'ghost', function () {
      if (!canManageTask(task)||b.disabled || pendingActions.has(task.id) || (question && !window.confirm(question))) return;
      var row = b.closest('.dlrow');
      closeTaskDialog();
      pendingActions.add(task.id);
      row.setAttribute('aria-busy','true');
      postJson('/api/downloads/' + encodeURIComponent(task.id) + '/' + op, typeof body === 'function' ? body() : body || {})
        .then(function () { toast(message); }, function (e) { toast(e.message); })
        // 操作失败时任务也可能已由排队转为运行，重新同步可用按钮。
        .then(function () { return refreshDownloads(); })
        .finally(function () {
          pendingActions.delete(task.id);
          row.removeAttribute('aria-busy');
          if (op === 'move' && row.isConnected && !$('downloadsModal').classList.contains('hidden')) {
            row.scrollIntoView({block:'nearest'});
          }
        });
    });
    return b;
  }
  function renderQueueOrder(view, task) {
    var box = view.order;
    box.replaceChildren();
    if (view.orderKey) subText(box,'p','dlfailure','队列已变化，请重新选择排队位置。').setAttribute('role','status');
    var field = subText(box,'label','dl-position','排队位置');
    var select = subText(field,'select','','');
    select.setAttribute('aria-label','排队位置');
    visibleQueue.forEach(function (id,i) {
      var option = subText(select,'option','','第 ' + (i + 1) + ' 位');
      option.value = id;
    });
    select.value = task.id;
    subText(box,'p','dl-help','位置按全部可见的排队任务计算。空位优先分给尚未开始下载的平台，不打断正在下载的任务。');
    var footer = subText(box,'div','dl-secondary','');
    var first = taskAction(task,'move','移到最前',null,'已移到队列最前',{direction:'position',targetId:visibleQueue[0]});
    first.disabled = task.id === visibleQueue[0];
    var save = taskAction(task,'move','确认调整',null,'已调整排队顺序',function () {
      return {direction:'position',targetId:select.value};
    });
    save.classList.remove('ghost');
    save.disabled = true;
    select.onchange = function () { save.disabled = select.value === task.id; };
    footer.append(first,save);
  }
  function mediaRetryHint(media) {
    var parts = [];
    if (media.missing && media.missing.length) parts.push('缺少' + media.missing.join('、'));
    if (media.message) parts.push(media.message);
    if (media.attempts > 0) parts.push('已重试 ' + media.attempts + ' 次');
    if (media.nextRetryAt > 0) {
      var next = new Date(media.nextRetryAt);
      parts.push('自动重试时间 ' + next.toLocaleString('zh-CN',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'}));
    }
    parts.push('重试只补齐媒体资料，不会重新下载视频。');
    return parts.join(' · ');
  }
  function makeDownloadView(row) {
    var info = subText(row,'div','histinfo','');
    var title = subText(info,'button','histtitle','');
    title.type = 'button';
    var acts = subText(row,'div','dlacts','');
    var details = subText(row,'dialog','dl-more-panel','');
    var head = subText(details,'header','','');
    var heading = subText(head,'h3','','');
    var close = dlAction('','ghost dl-square',closeTaskDialog);
    setIconLabel(close,'x'); close.setAttribute('aria-label','关闭');
    head.appendChild(close);
    details.oncancel = function (e) { e.preventDefault(); closeTaskDialog(); };
    details.onclick = function (e) {
      if (e.target !== details) return;
      var b = details.getBoundingClientRect();
      if (e.clientX < b.left || e.clientX > b.right || e.clientY < b.top || e.clientY > b.bottom) closeTaskDialog();
    };
    var subject = subText(details,'p','dl-subject','');
    var options = subText(details,'div','dl-options','');
    var more = dlAction('','ghost dl-square dl-more',function () { openTaskDialog(row); });
    setIconLabel(more,'ellipsis');
    more.setAttribute('aria-haspopup','dialog');
    var orderButton = dlAction('','ghost dl-square',function () { openTaskDialog(row,true); });
    setIconLabel(orderButton,'arrow-up-down');
    orderButton.title = '调整下载顺序';
    orderButton.setAttribute('aria-label',orderButton.title);
    orderButton.setAttribute('aria-haspopup','dialog');
    var view = {
      heading, subject, options, orderButton,
      format: subText(options,'div','dl-format',''),
      help: subText(options,'p','dl-help',''),
      title: title, name: title.appendChild(document.createTextNode('')),
      badge: subText(title,'span','dlbadge',''), meta: subText(info,'div','dlmeta',''),
      fill: subText(subText(info,'div','histtrack',''),'div','histfill',''),
      details: details, order: subText(details,'div','dl-order',''),
      note: subText(options,'div','dlfailure',''),
      mediaNote: subText(options,'div','dlfailure',''),
      failures: subText(options,'details','retry-details',''),
      path: subText(options,'div','dlpath',''), actions: acts, more: more,
      secondary: subText(options,'div','dl-secondary','')
    };
    view.order.hidden = true;
    row.addEventListener('click',function (event) {
      if (event.target.closest('.dlacts,.dl-more-panel,.dl-timeline')) return;
      var t = view.task;
      if (!view.hasFiles) { openTaskDialog(row); return; }
      openOffline({source:t.source, seriesId:t.seriesId, season:t.library && t.library.season});
    });
    return view;
  }

  function canManageTask(task){
    return !task.sharedReadOnly&&globalThis.aikanFamily?.can('tasks')!==false;
  }
  function renderDownloads(tasks) {
    var box = $('dlList'); if (!box) return;
    // 本地搜索、标签切换也经过这里，不能信任上次请求留下的可见列表。
    tasks = visibleDownloadTasks(tasks);
    management.remember(tasks);
    visibleQueue = tasks.filter(t=>canManageTask(t)&&t.status==='queued' && t.queuePosition>0)
      .sort((a,b)=>a.queuePosition-b.queuePosition).map(t=>t.id);
    if (!tasks.length) {
      closeTaskDialog();
      var dlHint = $('dlDirHint');
      dlHint.label = dlHint.expand = dlHint.earlier = null;
      updateText(dlHint,'关闭后继续下载');
      box.textContent = '';
      var em = document.createElement('div'); em.className = 'srcloading';
      em.textContent = globalThis.aikanFamily?.can('download')===false?'还没有下载任务。':'还没有下载任务。打开剧集详情，点「下载」选择清晰度与范围。';
      box.appendChild(em); management.taskEmpty(em); return;
    }
    var busy = new Set(retryPending), original = new Map();
    tasks.forEach(function (task) {
      var key = downloadSeriesKey(task);
      if (downloadActive(task)) busy.add(key);
      // 只认同季、同分集 ID 的重试记录，不能按标题或集数推断。
      if (!task.summary && task.subscription && task.episodes.some(function (ep) { return ep.status === 'done'; })) {
        if (!original.has(key)) original.set(key, []);
        original.get(key).push({id:task.id, episodes:new Set(task.episodes.map(function (ep) { return ep.epId; }))});
      }
    });
    // 同一份状态用于日期统计和按需展开的任务行，避免失败重试记录重复计数。
    var states = new Map();
    tasks.forEach(function (t) {
      var key = downloadSeriesKey(t), p = t.progress || {}, active = downloadActive(t);
      var failed = t.summary ? t.episodes : t.episodes.filter(function (ep) { return ep.status === 'failed' && !ep.recovered; });
      var recovered = p.recovered || 0, ready = (p.done || 0) + recovered;
      var total = p.total || t.episodes.length;
      var settled = t.status === 'done' || t.status === 'failed';
      var repaired = settled && !t.finalizationFailed && (recovered || t.supplemented) && ready === total && !failed.length;
      var related = original.get(key);
      var history = t.summary ? !repaired && t.retryOf : !repaired && t.subscription && related && t.status === 'failed' && !p.done &&
        failed.length && related.find(function (other) {
          return t.episodes.every(function (ep) { return ep.epId && other.episodes.has(ep.epId); });
        });
      if (history && !t.summary) history = history.id;
      var partial = settled && ready > 0 && failed.length > 0;
      // 视频与媒体资料分别跟踪。缺集时主操作保留给视频重试。
      var media = !history && t.mediaStatus || {};
      var processing = media.state === 'processing';
      var retryMedia = media.state === 'pending' || media.state === 'failed';
      var inProgress = (active && t.status !== 'paused') || processing;
      // 暂停和短重试保留在今天，人工待办只列需要干预的任务。旧失败仍可展开追溯。
      var autoRetry = !history && !repaired && !t.finalizationFailed && settled && t.retryMode === 'short';
      var attention = retryMedia || t.verificationPending || (t.status === 'paused' && t.pauseReason === 'space') ||
        (!history && !autoRetry && (t.merged?.status === 'failed' ||
          (!repaired && (partial || ['failed','interrupted'].includes(t.status)))));
      var at = t.processedAt || t.updatedAt || t.createdAt || 0;
      states.set(t, { active, failed, repaired, history, partial, media, processing, retryMedia, recovered, ready, total, settled,
        at, inProgress, attention, autoRetry, current:inProgress || attention || active || autoRetry,
        order:t.status === 'queued' ? 1 : inProgress ? 0 : attention || active || autoRetry ? 2 : 3 });

    });
    var shown = management.tasks(tasks,states);
    syncDownloadDays(box, shown, states, function (row, t) {
      if (!row.view) row.view = makeDownloadView(row);
      var v = row.view, p = t.progress || {}, blocked = busy.has(downloadSeriesKey(t));
      var { active, failed, repaired, history, partial, media, processing, retryMedia, recovered, ready, total, settled, autoRetry } = states.get(t);
      const mergeFailed=settled && t.merged?.status==='failed' && !failed.length && ready===total;
      var badge = mergeFailed ? 'failed' : repaired ? 'done' : history ? 'history' : partial ? 'partial' : t.status;
      var mediaLabel = processing ? '正在整理媒体资料' : media.state === 'failed' ? '媒体资料补齐失败' : retryMedia ? '资料待补齐' : '';
      if (t.memberIds && retryMedia) mediaLabel = '资料待补';
      var finishing = processing && (t.status === 'running' || t.status === 'merging') && ready === total && !failed.length;
      var mediaPrimary = finishing || (badge === 'done' && !failed.length && ready === total && !!mediaLabel);
      if (mediaPrimary) {
        badge = 'media-' + media.state;
        if (media.state === 'pending' || (t.memberIds && retryMedia)) mediaLabel = '视频已完成 · ' + mediaLabel;
      }
      updateText(v.name, t.title || t.id);
      if (autoRetry) badge = 'retry-wait';
      if (v.badge.className !== 'dlbadge ' + badge) v.badge.className = 'dlbadge ' + badge;
      var queued = t.status === 'queued' && t.queuePosition > 0;
      var label = queued && t.waitingForSource ? '等待来源恢复' : queued ? '排队第 ' + (t.visiblePosition || t.queuePosition) + ' 位' :
        t.status === 'paused' ? (t.pauseReason === 'space' ? '空间不足，已暂停' : '已暂停') :
          total && t.progress?.excluded===total ? '已主动清理' : dlStatusText(t);
      updateText(v.badge, autoRetry ? '等待自动重试' : mergeFailed ? '分集已完成 · 合并失败' : t.finalizationFailed ? '收尾失败' :
        mediaPrimary ? mediaLabel : repaired ? '已补齐' : history ? '重试记录' : partial ? '部分失败' : label);
      var parts = [ready + '/' + total + ' 集'];
      if (t.replacement==='revision') parts.unshift('替换片源');
      if (t.library) parts.unshift('第 '+t.library.season+' 季');
      var status = states.get(t);
      if (status.at) {
        var processed = new Date(status.at);
        var earlier = status.current && processed.toDateString() !== new Date().toDateString();
        parts.unshift(processed.toLocaleString('zh-CN',earlier ?
          {month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'} : {hour:'2-digit',minute:'2-digit'}));
      }
      if (recovered || t.supplemented) parts.push('其他任务已补 ' + (recovered || t.supplemented) + ' 集');
      if (p.excluded) parts.push('已主动清理 ' + p.excluded + ' 集');
      if (failed.length && !history) {
        parts.push('失败 ' + failed.length + ' 集');
        var causes = new Set(failed.map(ep=>ep.failure?.label));
        if (!causes.has(undefined) && (causes.size>1 || failed[0].failure.kind!=='unknown'))
          parts.push(causes.size===1 ? failed[0].failure.label : causes.size+' 种失败原因');
      }
      if (mediaLabel && !mediaPrimary) parts.push(mediaLabel);
      // 沿用这一条任务的分集字节数。已合并的任务由下方长视频显示实际大小。
      if (Number.isSafeInteger(p.bytes) && p.bytes > 0 && (active || t.status === 'done' || repaired) &&
          t.merged?.status !== 'done' && !(total && p.excluded === total)) parts.push(fmtSize(p.bytes).replace(' ', '\u00a0'));
      if (t.merged && t.merged.status === 'done') parts.push('长视频 ' + fmtSize(t.merged.bytes) + (t.merged.duration ? ' · ' + Math.round(t.merged.duration) + 's' : ''));
      else if (t.merged && t.merged.status === 'merging') parts.push('合并中…');
      else if (t.merged && t.merged.status === 'skipped') parts.push('未合并');
      updateText(v.meta, parts.join(' · '));
      var percent = settled && total && (failed.length || recovered) ? 100 * ready / total : p.percent;
      var width = Math.max(0, Math.min(100, Number(percent) || 0)) + '%';
      if (v.fill.style.width !== width) v.fill.style.width = width;
      var note = (t.merged && ['skipped','failed'].includes(t.merged.status) && t.merged.error) ||
        t.fallback || (t.episodes.find(function (e) { return e.fallback; }) || {}).fallback || '';
      if (!repaired) {
        if (history) note = '与本季原任务为同一批分集，失败数不重复累计。';
        else if (failed.length && settled) note = blocked ? '本季正在处理，结束后可重试。' : '';
        else if (t.error) note = t.error;
      }
      if(t.verificationPending)note='本地文件核验未完成，请检查存储后刷新。';
      v.orderButton.disabled = visibleQueue.length < 2;
      showFailedEpisodes(v, t, history ? [] : failed, blocked);
      updateText(v.note, note);
      var mediaHint = retryMedia ? mediaRetryHint(media) : '';
      updateText(v.mediaNote, mediaHint);
      if (v.mediaNote.hidden !== !retryMedia) v.mediaNote.hidden = !retryMedia;
      updateText(v.path, t.dir || '');
      if (v.note.hidden !== !note) v.note.hidden = !note;
      if (v.path.hidden !== !t.dir) v.path.hidden = !t.dir;
      v.task = t;
      v.hasFiles = !!(t.merged?.hasFile || t.merged?.file) || ready > 0 || t.episodes.some(function (ep) { return !!ep.file; });
      v.fill.parentElement.hidden = t.status !== 'running' || finishing;
      v.title.title = v.hasFiles ? '前往本地观看' : '查看任务详情';
      var hasFailure = !v.failures.hidden || (note && (t.status === 'failed' || t.merged?.status === 'failed'));
      var quality = t.quality === 'best' ? '最高可用' : t.quality === 'compat' ? '兼容 360P' :
        t.quality && t.quality !== 'auto' ? t.quality.toUpperCase() : '自动';
      if (t.revisionEpisodes) {
        const {applied, remaining} = t.revisionEpisodes;
        updateText(v.format, ['替换片源', applied && '已替换第 ' + applied + ' 集',
          remaining && (active ? '待替换第 ' : '未替换第 ') + remaining + ' 集'].filter(Boolean).join(' · '));
      } else {
        updateText(v.format, quality + (t.merge ? ' · 合并长视频' : ' · 保留分集') +
          (t.memberIds?.length>1 ? ' · 当前任务 ' + t.id : ''));
      }
      updateText(v.help, !canManageTask(t)?(t.sharedReadOnly?'本季有其他账号使用，仅可查看进度。':''):
        active && !finishing ? '取消后保留已下载的分集'+(globalThis.aikanFamily?.can('subscribe')!==false?'和原订阅设置':'')+'。' :
        t.retryWhole ? '重试整个任务会重新排队失败和未完成的分集，已完成的分集不会重新下载。' :
        processing ? '资料整理完成后可隐藏记录。' : '隐藏后可从「已隐藏」恢复记录，视频和订阅保持不变。');
      management.taskRow(row, t, status, width);
      var actionsKey = JSON.stringify([canManageTask(t),!!t.hidden,badge,history,t.status,blocked,failed.length,t.title,!!t.mergeOnly,
        media.state,mediaHint,hasFailure,queued,finishing,mergeFailed,t.finalizationFailed,t.retryWhole,t.hideIds,t.mediaTaskId,t.retryTaskId,t.retryIds,t.verificationPending]);
      if (actionsKey === v.actionsKey) return;
      v.actionsKey = actionsKey;
      var acts = v.actions;
      acts.textContent = '';
      v.secondary.textContent = '';
      if(!canManageTask(t)){
        v.more.title='查看下载详情';
        v.more.setAttribute('aria-label',v.more.title+' · '+(t.title||t.id));
        acts.appendChild(v.more);
        return;
      }
      v.more.title = hasFailure ? '查看失败原因和更多操作' : '更多下载操作';
      v.more.setAttribute('aria-label',v.more.title+' · '+(t.title || t.id));
      if (t.hidden) {
        acts.appendChild(taskAction(t,'unhide','恢复显示',null,'已恢复显示，不会重新下载'));
        return;
      }
      if (active && !finishing) {
        var merging = t.status === 'merging' || t.mergeOnly;
        if (!merging) {
          var paused = t.status === 'paused';
          var pause = taskAction(t, paused?'resume':'pause',paused?'继续':'暂停',null,paused?'已重新排队':'已暂停下载');
          pause.title = paused ? '排到队尾继续未完成的分集' : '保留已下载分集，当前未完成的一集会重新下载';
          acts.appendChild(pause);
        }
        var stop = merging ? '取消合并' : '取消下载';
        var cancel = taskAction(t,'cancel',stop,stop+'《'+(t.title||t.id)+'》'+(t.memberIds?.length>1?' 的任务 '+t.id:'')+'？已下载的分集文件会保留。','已请求取消');
        cancel.title = stop;
        cancel.setAttribute('aria-label',stop);
        v.secondary.appendChild(cancel);
      } else {
        if ((mergeFailed || t.finalizationFailed)&&globalThis.aikanFamily?.can('files')!==false) {
          acts.appendChild(dlAction('文件管理','ghost',function () {
            openOffline({source:t.source,seriesId:t.seriesId,tab:'files'});
          }));
        } else if (history) {
          acts.appendChild(dlAction('查看原任务', 'ghost', function () { showOriginalTask(box,history); }));
        } else if (t.memberIds && !t.retryTaskId && (failed.length || t.retryIds?.length)) {
          acts.appendChild(dlAction(t.verificationPending?'查看详情':failed.length?'选择失败集':'选择任务','ghost',function () { openTaskDialog(row); }));
        } else if (t.retryWhole) {
          acts.appendChild(retryButton(t,'重试整个任务',blocked));
        } else if (settled && failed.length) {
          acts.appendChild(retryButton(t,'重试失败集',blocked));
        } else if (!repaired && (!t.memberIds||t.retryTaskId) && ['failed','interrupted','canceled'].includes(t.status)) {
          acts.appendChild(retryButton(t,'重试',blocked));
        }
        if (retryMedia&&globalThis.aikanFamily?.can('admin')!==false) {
          var retry = taskAction({id:t.mediaTaskId||t.id},'metadata-retry','重试资料',null,'媒体资料已加入补齐队列');
          retry.title = mediaHint;
          (mediaPrimary ? acts : v.secondary).appendChild(retry);
        }
        if (!processing && !t.hideIds) v.secondary.appendChild(taskAction(t,'hide','隐藏记录','从当前列表隐藏这条下载记录？可从「已隐藏」恢复显示，视频、订阅和本地索引保持不变。','已隐藏，可从「已隐藏」恢复'));
      }
      if(t.hideIds?.length){
        const field=subText(v.secondary,'label','dl-child','选择已结束记录');
        const child=subText(field,'select','','');
        child.add(new Option('请选择任务',''));
        for(const id of t.hideIds)child.add(new Option(id,id));
        const action=subText(field,'span','','');
        child.onchange=function(){
          action.replaceChildren();
          if(t.retryIds?.includes(child.value))action.appendChild(retryButton({...t,retryTaskId:child.value},'重试此任务',blocked));
          if(child.value)action.appendChild(taskAction({id:child.value},'hide','隐藏记录',
            '隐藏任务 '+child.value+'？其他任务、视频和订阅保持不变。','已隐藏，可从「已隐藏」恢复'));
        };
      }
      if (queued) acts.appendChild(v.orderButton);
      acts.appendChild(v.more);
    });
    management.finishTasks(box,shown);
    if (taskDialogRow) updateTaskDialog(taskDialogRow);
  }

  function updateText(node, text) {
    if (node.textContent !== text) node.textContent = text;
  }

  function renderMediaList(boxId, items, kind) {
    var box = $(boxId); if (!box) return;
    box.textContent = '';
    if (!items.length) {
      var em = document.createElement('div'); em.className = 'srcloading';
      em.textContent = kind === 'fav' ? '还没有收藏。打开任意剧集点「收藏」即可。' : '还没有追更。打开剧集点「追更」，有新集时会提醒你。';
      box.appendChild(em); return;
    }
    items.forEach(function (it) {
      var row = document.createElement('div'); row.className = 'histrow';
      var img = makeCover(it.cover, it.title, it.source, it.id, it.tags, it.remoteCover);
      row.appendChild(img);
      var info = document.createElement('div'); info.className = 'histinfo';
      var t = document.createElement('div'); t.className = 'histtitle'; t.textContent = it.title || it.id;
      var sub = document.createElement('div'); sub.className = 'histsub';
      sub.textContent = kind === 'follow'
        ? ('已收录 ' + (it.epCount || 0) + ' 集 · 追更于 ' + ago(it.at))
        : (it.remarks || ('收藏于 ' + ago(it.at)));
      info.appendChild(t); info.appendChild(sub); row.appendChild(info);
      var acts = document.createElement('div'); acts.className = 'histacts';
      var go = document.createElement('button'); go.className = 'btn mini'; go.textContent = '打开';
      go.addEventListener('click', function (ev) { ev.stopPropagation(); closeFavs(); closeFollows(); openDetail(it.id, it.source || ''); });
      var del = document.createElement('button'); del.className = 'btn ghost mini danger';
      del.textContent = kind === 'fav' ? '取消收藏' : '取消追更';
      del.addEventListener('click', function (ev) {
        ev.stopPropagation();
        (kind === 'fav' ? removeFav : removeFollow)(it).then(function () {
          renderMediaList(boxId, kind === 'fav' ? state.favs : state.follows, kind);
        });
      });
      if(kind==='fav'&&playlists){
        const pick=document.createElement('button');
        pick.type='button';pick.className='btn ghost mini';pick.textContent='加片单';
        pick.onclick=e=>{e.stopPropagation();playlists.open(it);};
        acts.appendChild(pick);
      }
      acts.appendChild(go); acts.appendChild(del); row.appendChild(acts);
      row.addEventListener('click', function () { closeFavs(); closeFollows(); openDetail(it.id, it.source || ''); });
      box.appendChild(row);
    });
  }


  function fmtDur(sec) {
    sec = Math.max(0, Math.floor(sec || 0));
    var h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
    var mm = (h ? (m < 10 ? '0' + m : m) : m);
    return (h ? h + ':' : '') + mm + ':' + (s < 10 ? '0' + s : s);
  }
  function ago(ts) {
    var d = Math.max(0, Date.now() - (ts || 0)) / 1000;
    if (d < 60) return '刚刚';
    if (d < 3600) return Math.floor(d / 60) + ' 分钟前';
    if (d < 86400) return Math.floor(d / 3600) + ' 小时前';
    if (d < 86400 * 30) return Math.floor(d / 86400) + ' 天前';
    return new Date(ts).toLocaleDateString();
  }


  function toast(msg) {
    var t = $('toast'); t.textContent = msg; t.classList.remove('hidden');
    clearTimeout(toast._t); toast._t = setTimeout(function () { t.classList.add('hidden'); }, 3200);
  }

  // 顶部两条横幅（公告 + 播放通道告警）共用一个容器，都隐藏时把容器也收起，避免占位。
  function syncBanners() {
    var wrap = $('banners'); if (!wrap) return;
    var any = !$('healthBar').classList.contains('hidden') || !$('notice').classList.contains('hidden');
    wrap.classList.toggle('hidden', !any);
  }
  function showNotice(text) {
    var n = $('notice');
    if (!text) { n.classList.add('hidden'); n.textContent = ''; syncBanners(); return; }
    n.textContent = text; n.classList.remove('hidden'); syncBanners();
  }

  // 空态区统一入口：文案 + 可选小字说明 + 可选「重试」按钮。
  // 断网/请求失败/无结果都走这里，保证占位文案一定被替换掉、并且能一键回到当前动作。
  function setEmptyState(text, opts) {
    var el = $('empty'); if (!el) return;
    opts = opts || {};
    el.textContent = '';
    var msg = document.createElement('div'); msg.className = 'emptymsg';
    msg.textContent = text || '';
    el.appendChild(msg);
    if (opts.note) {
      var note = document.createElement('div'); note.className = 'emptynote';
      note.textContent = opts.note;
      el.appendChild(note);
    }
    if (typeof opts.retry === 'function') {
      var bar = document.createElement('div'); bar.className = 'emptyacts';
      var btn = document.createElement('button'); btn.type = 'button'; btn.className = 'btn ghost mini';
      btn.textContent = opts.retryText || '重试';
      btn.addEventListener('click', function () { el.classList.add('hidden'); opts.retry(); });
      bar.appendChild(btn); el.appendChild(bar);
    }
    el.classList.remove('hidden');
  }
  function clearEmptyState() {
    var el = $('empty');
    if (!el) return;
    el.classList.add('hidden'); el.textContent = '';
  }

  // ---- 播放通道健康横幅（/api/alerts）----
  // 与 #notice 分开：聚合搜索的进度提示很频繁，混在一条里会互相覆盖。
  function renderHealthBar(s) {
    var el = $('healthBar'); if (!el) return;
    if (!s || !s.enabled || s.status === 'ok' || s.status === 'unknown') {
      el.classList.add('hidden'); el.textContent = ''; syncBanners();
      return;
    }
    var txt = s.status === 'down'
      ? '红果播放通道不可用：' + (s.reason || '上游异常') + '。可点播放器里的「换数据源」，或直接换一部剧。'
      : '红果官网播放通道异常，已回落到备用通道' + (s.channel === 'app' ? '（画质可能降低）' : '') + '。';
    el.textContent = txt;
    el.classList.remove('hidden'); syncBanners();
  }
  function loadHealth() {
    return api('/api/alerts').then(renderHealthBar).catch(function () {});
  }

  // 只在没有可显示原图时绘制剧名海报。只插入经过 XML 转义的标题，无外部资源。
  function titlePoster(title, artwork) {
    var letters = Array.from(String(title || '').trim().replace(/[\x00-\x1f]/g, ''));
    if (!letters.length) return artwork || PLACEHOLDER;
    var art = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 300 400" width="630" height="840">' +
      '<rect width="300" height="400" fill="#30232a"/>' +
      (artwork ? '<image href="' + artwork + '" width="300" height="400"/>' : '') +
      '<defs><linearGradient id="shade" x2="0" y2="1"><stop stop-color="#0b060e" stop-opacity="0"/>' +
      '<stop offset=".7" stop-color="#100911" stop-opacity=".68"/><stop offset="1" stop-color="#100911" stop-opacity=".85"/></linearGradient></defs>' +
      '<rect y="166" width="300" height="234" fill="url(#shade)"/>';
    if (letters.length > 30) letters = letters.slice(0, 29).concat('…');
    var lines = Math.min(3, Math.ceil(letters.length / 7));
    var perLine = Math.ceil(letters.length / lines);
    var size = Math.min(lines === 3 ? 32 : 45, Math.floor(254 / perLine) - 1);
    for (var j = 0; j < lines; j++) {
      var line = letters.slice(j * perLine, (j + 1) * perLine).join('').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
      var baseline = 309 + (j - (lines - 1) / 2) * size * 1.22;
      art += '<text x="150" y="' + baseline + '" text-anchor="middle" fill="#fff4d7" font-family="Songti SC,SimSun,serif" letter-spacing="1" font-size="' + size + '" font-weight="bold">' + line + '</text>';
    }
    return 'data:image/svg+xml,' + encodeURIComponent(art + '</svg>');
  }

  function posterTheme(title, tags) {
    var genres = [
      ['immortal', /仙侠|修仙|玄幻|飞升|渡劫|仙尊|修真|魔尊|神话/],
      ['palace', /古装|宫廷|宫斗|王爷|陛下|贵妃|皇后|太子|王妃|公主|侯府|古言|嫡女/],
      ['mystery', /推理|悬疑|惊悚|探案|谜案|迷雾|刑侦|诡异|凶手|恐怖/],
      ['action', /动作|武侠|战神|格斗|热血|龙王|特工|复仇|高手|兵王|逆袭/],
      ['home', /亲情|家庭|萌宝|乡村|年代|田园|团圆|治愈|故乡|妈妈|父亲/],
      ['city', /恋爱|爱情|总裁|都市|爱上|心动|甜宠|言情|契约|婚|前任|暗恋/]
    ];
    var name = String(title || '');
    for (var hint of [String(tags || ''), name]) {
      for (var g of genres) if (g[1].test(hint)) return g[0];
    }
    var seed = 0;
    for (var ch of name) seed = (seed * 31 + ch.codePointAt(0)) >>> 0;
    return genres[seed % genres.length][0];
  }

  // SVG 作为 img 使用时不能引用外部图片。按题材共享六张底图，失败后允许下次重新加载。
  var posterArtCache = Object.create(null);
  function loadPosterArt(theme) {
    if (!posterArtCache[theme]) {
      posterArtCache[theme] = fetch('/posters/' + theme + '.webp').then(function (r) {
        if (!r.ok) throw new Error('海报不可用');
        return r.blob();
      }).then(function (blob) {
        return new Promise(function (resolve, reject) {
          var reader = new FileReader();
          reader.onload = function () {
            if (/^data:image\/webp;base64,/.test(reader.result)) resolve(reader.result);
            else reject();
          };
          reader.onerror = reject;
          reader.readAsDataURL(blob);
        });
      }).catch(function () { delete posterArtCache[theme]; return ''; });
    }
    return posterArtCache[theme];
  }

  // 浏览器直连 NAS 时，同源 HTTP/1.1 通常只有六个连接。给交互和播放留出余量。
  // 图片按可见范围排队，精选、背景、缩略图共用一次解码，离开列表后释放未完成的请求。
  const posterJobs = new Map();
  const localPosters = {active:0, max:3, timeout:25000};
  const directPosters = {active:0, max:5, timeout:6500};
  let posterTree, posterFrame;
  // 管理页覆盖在主视图上，后面的海报即使还在视口中也应暂停，返回后再继续。
  function posterVisible(img) {
    return img.isConnected && !(document.documentElement.dataset.management && img.closest('#main'));
  }
  const posterObserver = typeof IntersectionObserver === 'function' && new IntersectionObserver(entries => {
    for (const entry of entries) entry.target.posterWatch?.visible(entry.isIntersecting && posterVisible(entry.target));
  }, {rootMargin:'320px 0px'});

  // 缓存卡片可能先离开文档，之后重新插入。断开时只保留卡片自己的重试信息。
  function trackPosterTree() {
    if (posterTree) return;
    function sync(img) {
      if (!img.posterWatch) return;
      if (!posterVisible(img)) {
        if (posterObserver) posterObserver.unobserve(img);
        img.posterWatch.visible(false);
      } else if (posterObserver) posterObserver.observe(img);
      else img.posterWatch.visible(true);
    }
    function visit(nodes) {
      for (const node of nodes) {
        if (node.nodeType !== 1) continue;
        if (node.tagName === 'IMG') sync(node);
        else node.querySelectorAll('img[aria-busy]').forEach(sync);
      }
    }
    posterTree = new MutationObserver(records => {
      for (const record of records) {
        if (record.type === 'attributes') document.querySelectorAll('#main img[aria-busy]').forEach(sync);
        else { visit(record.removedNodes); visit(record.addedNodes); }
      }
    });
    posterTree.observe(document.body, {childList:true, subtree:true});
    posterTree.observe(document.documentElement, {attributeFilter:['data-management']});
  }

  // 同一批移除和重排结束后再分配空位，避免切页时把旧列表剩余的图片逐个启动。
  function schedulePosters() {
    if (!posterFrame && posterJobs.size) posterFrame = requestAnimationFrame(pumpPosters);
  }
  function pumpPosters() {
    posterFrame = null;
    for (const job of posterJobs.values()) {
      if (job.loader || job.pool.active >= job.pool.max) continue;
      job.pool.active++;
      const loader = job.loader = new Image();
      loader.referrerPolicy = 'no-referrer';
      loader.onload = () => finishPoster(job, true);
      loader.onerror = () => finishPoster(job, false);
      // /api/cover 冷启动约束为浏览器启动 12 秒和页面取图 37 秒。
      const timeout = job.url.startsWith('/api/cover?') ? 51000 : job.pool.timeout;
      job.timer = setTimeout(() => finishPoster(job, false, true), timeout);
      loader.src = job.url;
    }
  }

  function finishPoster(job, success, timedOut = false) {
    if (posterJobs.get(job.url) !== job) return;
    posterJobs.delete(job.url);
    if (job.loader) {
      job.pool.active--;
      clearTimeout(job.timer);
      job.loader.onload = job.loader.onerror = null;
      if (!success) job.loader.removeAttribute('src');
    }
    for (const watch of job.users) watch.done(success, timedOut);
    schedulePosters();
  }

  function queuePoster(img, url, done) {
    let job;
    const watch = img.posterWatch = {
      visible(show) {
        if (!show) {
          if (!job) return;
          job.users.delete(watch);
          if (!job.users.size) finishPoster(job, false);
          job = null;
        } else if (!job) {
          job = posterJobs.get(url);
          if (!job) {
            job = {url, users:new Set(), pool:slowPoster(url)?localPosters:directPosters};
            posterJobs.set(url, job);
          }
          job.users.add(watch);
          schedulePosters();
        }
      },
      stop() {
        if (posterObserver) posterObserver.unobserve(img);
        img.posterWatch = null;
        watch.visible(false);
      },
      done(success, timedOut) {
        job = null;
        watch.stop();
        done(success, timedOut);
      }
    };
    trackPosterTree();
    if (posterVisible(img)) {
      if (posterObserver) posterObserver.observe(img);
      else watch.visible(true);
    }
  }

  function slowPoster(url) {
    return url.startsWith('/api/offline/poster/') || url.startsWith('/api/cover?') ||
      (url.startsWith('/api/media?') && new URLSearchParams(url.slice('/api/media?'.length)).get('poster') === '1');
  }

  function bindPoster(img, src, title, background, tags, exhausted, retain) {
    var original = src || '', generation = {};
    img.posterWatch?.stop();
    img.posterGeneration = generation;
    img.posterFailed = false;
    function set(url) {
      if (img.posterGeneration !== generation) return;
      img.src = url;
      if (background) background(url);
    }
    function useTitle(timedOut) {
      if (img.posterGeneration !== generation) return;
      if (exhausted?.(timedOut === true)) return;
      img.posterFailed = true;
      img.onerror = null;
      img.title = title ? '剧名海报' : '';
      set(titlePoster(title));
      if (typeof FileReader !== 'undefined' && typeof fetch === 'function') {
        loadPosterArt(posterTheme(title, tags)).then(function (art) {
          if (art && img.posterGeneration === generation) set(titlePoster(title, art));
        });
      }
    }
    img.title = '';
    img.onload = null; img.removeAttribute?.('aria-busy');
    if (!original) { useTitle(); return; }
    function scheduled(url, fail = useTitle) {
      if (typeof Image === "undefined") { img.onerror = fail; set(authUrl(url)); return; }
      img.onerror = null;
      img.setAttribute('aria-busy', 'true');
      if (!retain) set(titlePoster(title));
      if (img.retryEpoch && url.startsWith('/api/media?') && slowPoster(url))
        url+='&ps='+encodeURIComponent(img.posterPlatform)+'&pe='+img.retryEpoch;
      const target = authUrl(url);
      queuePoster(img, target, function (ok, timedOut) {
        if (img.posterGeneration !== generation) return;
        img.removeAttribute('aria-busy');
        if (!ok) { fail(timedOut); return; }
        img.onerror = fail;
        set(target);
      });
    }
    img.onerror = function (timedOut) {
      if (img.posterGeneration !== generation) return;
      if (/^https?:\/\//i.test(original)) {
        scheduled('/api/media?u=' + encodeURIComponent(original) + '&poster=1');
      } else useTitle(timedOut);
    };
    if (/^https?:\/\//i.test(original) && state.posterCacheEnabled) {
      // 先按完整地址从本站读取。图床拒绝 NAS 或网络超时时保留浏览器直连，不重复代理。
      scheduled('/api/media?u=' + encodeURIComponent(original) + '&poster=1',
        function () { scheduled(original); });
    }
    else if (slowPoster(original)) scheduled(original, img.onerror);
    else if (/^https?:\/\//i.test(original) && typeof cur === 'function' &&
        matureSource(state.mode === 'detail' ? state.viewSource : cur())) {
      // 直连挂起时也要进入原有的海报代理流程，不能无限等 onerror。
      scheduled(original, img.onerror);
    }
    else set(original);
  }

  const localPosterPath=/^(\/api\/offline\/poster\/dl-[a-z0-9]+-[a-f0-9]{6})(?:(\?v=\d+)(?:&fallback=1)?|\?fallback=1)?$/;
  const posterViewer=()=>typeof state==='undefined'?null:state.user?.id;
  function canFillCover(source,id) {
    const family=globalThis.aikanFamily;
    return !!source && !!id && !['archive','external','__all'].includes(source) && !archivedSource(source) &&
      !family?.limited?.() && !family?.child?.() && family?.allowed?.({source,id})!==false;
  }
  function remotePoster(url,source,id) {
    if(typeof url!=='string')return '';
    if(/^https?:\/\//i.test(url))return url;
    if(url.startsWith('/api/cover?')){
      const query=new URLSearchParams(url.slice('/api/cover?'.length));
      if(query.get('source')===source&&query.get('id')===String(id))return url;
    }
    if(url.startsWith('/api/media?')&&slowPoster(url))return url;
    return '';
  }
  // 每个候选至多走一遍。先查本地，显式原图的缓存及直连也不可用时，才向本站核对同任务的海报。
  function itemPoster(img,src,title,source,id,tags,remoteCover,background,reuse=false,epoch=0){
    const owner=posterViewer(),allow=canFillCover(source,id);
    const remote=allow?remotePoster(remoteCover,source,id):'';
    const local=localPosterPath.exec(src);
    const path=local&&local[1]+(local[2]||'');
    const retry=allow&&local&&path===src?path+(local[2]?'&':'?')+'fallback=1':'';
    let primary=local&&!allow?path:src||remote;
    if (!primary && allow && /^(huangguo|huangtao)$/.test(source) && /^[1-9]\d{0,19}$/.test(id))
      primary='/api/cover?source='+source+'&id='+id;
    img.posterSource=src||'';
    // 只给可重新取图的卡片保留重试入口。已显示的海报不清空，切换账号或回收节点后旧任务作废。
    if (!reuse) {
      img.posterPlatform=source;
      img.retryEpoch=epoch;
      img.posterRevision=typeof posterRevisions==='undefined'?null:posterRevisions.get(source);
      img.retryPoster=allow ? async function(revision) {
        const generation=img.posterGeneration;
        const valid=()=>img.isConnected && img.posterFailed && img.posterGeneration===generation &&
          owner===posterViewer() && canFillCover(source,id);
        if (!valid()) return;
        let current=primary;
        if (!local && (!primary || /^https?:\/\//i.test(primary))) {
          try {
            const next=await api('/api/detail',{source,id});
            if (next?.source===source && String(next.id)===String(id))
              current=remotePoster(next.cover,source,id)||current;
          } catch {}
        }
        if (valid()) itemPoster(img,current,title,source,id,tags,img.posterRemote,background,false,revision.epoch);
      } : null;
    }
    if(reuse){
      if(img.posterRemote===remote)return;
      img.posterRemote=remote;
      // 本地命中或仍在读取时只更新备选。仅当正在显示旧备选或剧名图时换图。
      if(src&&(!remote||!img.posterFailed&&(img.posterAttempt===primary||img.posterAttempt===retry)))return;
      if(src)primary=remote;
    }else{
      img.posterProbed=false;
      img.posterRemote=remote;
    }
    const tried=new Set();
    function load(url){
      tried.add(url);
      img.posterAttempt=url;
      if(url&&url===retry)img.posterProbed=true;
      bindPoster(img,url,title,background,tags,timedOut=>{
        if(!allow||owner!==posterViewer()||!canFillCover(source,id))return false;
        if(img.posterRemote&&!tried.has(img.posterRemote))load(img.posterRemote);
        else if(retry&&!img.posterProbed&&!timedOut)load(retry);
        else return false;
        return true;
      },reuse);
    }
    load(primary);
  }

  function makeCover(src, title, source, id, tags, remoteCover, previous) {
    // 轮询只比较输入，不能把代理地址或剧名图当成新输入。已加载本地图时更新备选不闪图。
    const identity=JSON.stringify([posterViewer(),source,id,src||'',title,canFillCover(source,id)]);
    if(previous&&previous.posterIdentity===identity){
      itemPoster(previous,src,title,source,id,tags,remoteCover,null,true);
      return previous;
    }
    var img = document.createElement('img');
    img.posterIdentity=identity;
    img.className = 'histcover';
    img.referrerPolicy = 'no-referrer';
    img.loading = 'lazy';
    itemPoster(img,src,title,source,id,tags,remoteCover);
    return img;
  }

  function tagList(tags) {
    if (Array.isArray(tags)) return tags.map(function (t) { return String(t || '').trim(); }).filter(Boolean);
    if (typeof tags === 'string') return tags.split(/[\/,，|]/).map(function (t) { return String(t || '').trim(); }).filter(Boolean);
    return [];
  }

  function renderTagEls(box, tags, cls, max) {
    var list = tagList(tags).slice(0, max || 30);
    box.textContent = '';
    list.forEach(function (text) {
      var el = document.createElement('span'); el.className = cls; el.textContent = text; box.appendChild(el);
    });
    box.classList.toggle('hidden', !list.length);
    return list.length;
  }

  function makeCard(item) {
    var card = document.createElement('div'); card.className = 'card';
    // 卡片带上是哪条数据、来自哪个源：便于排障与快速切源后的结果核对
    card.dataset.id = item.id == null ? '' : String(item.id);
    card.dataset.source = item.source || cur();
    const pending=card.dataset.source==='hongguo'&&item.premiere?.status==='upcoming';
    var img = document.createElement('img'); img.className = 'poster'; img.loading = 'lazy'; img.referrerPolicy = 'no-referrer';
    img.alt = item.title || '';
    itemPoster(img,item.cover,item.title,card.dataset.source,item.id,item.tags,item.remoteCover);
    var wrap = document.createElement('div'); wrap.className = 'poster-wrap';
    wrap.appendChild(img);
    var play = document.createElement('span'); play.className = 'card-play'; play.setAttribute('aria-hidden', 'true');
    var ico = document.createElement('span'); ico.className = 'cp-ico'; ico.appendChild(makeIcon('play'));
    play.appendChild(ico); if(!pending)wrap.appendChild(play);
    if (item.sourceName) {
      var badge = document.createElement('div'); badge.className = 'cbadge'; badge.textContent = item.sourceName;
      wrap.appendChild(badge);
    }
    if (Number.isSafeInteger(item.rank) && item.rank > 0 && !item.sourceName) {
      var rank = document.createElement('span'); rank.className = 'card-rank';
      rank.classList.toggle('leading', item.rank <= 3);
      rank.textContent = String(item.rank);
      rank.setAttribute('aria-label', '第' + item.rank + '名'); wrap.appendChild(rank);
    }
    if (item.score && Number(item.score) > 0) {
      var sb = document.createElement('div'); sb.className = 'scorebadge';
      setIconLabel(sb, 'star', Number(item.score).toFixed(1));
      wrap.appendChild(sb);
    }
    var body = document.createElement('div'); body.className = 'cbody';
    var t = document.createElement('div'); t.className = 'ctitle'; t.textContent = item.title || '未命名';
    if(item.match)TitleSearch.highlight(t,t.textContent,item.match.ranges);
    if(pending){
      subText(wrap,'span','search-local',item.subscribed?'待上线 · 已预约':'待上线');
    }else if(item.downloaded || item.subscribed){
      const status=subText(wrap,'span','search-local',item.downloaded?'已下载':'已订阅');
      status.title=item.downloaded?'本地有已下载内容':'已订阅此剧';
    }
    var r = document.createElement('div'); r.className = pending?'crem premiere-date':'crem'; r.textContent = pending?premiereDate(item):item.remarks || '';
    body.appendChild(t); body.appendChild(r);
    var ct = document.createElement('div'); ct.className = 'ctags';
    var tagCount = renderTagEls(ct, item.tags, 'ctag', item.reason ? 2 : 3);
    if (item.reason) {
      var reasonEl = document.createElement('span');
      reasonEl.className = 'ctag reason';
      reasonEl.textContent = item.reason;
      ct.appendChild(reasonEl); ct.classList.remove('hidden'); tagCount += 1;
    }
    if (tagCount) body.appendChild(ct);
    if (!pending && item.remarks && /^(?:更新至|已更|全|共)?\s*\d+\s*集(?:全|完结)?$/.test(item.remarks) && !item.score) {
      wrap.appendChild(r); r.className = 'ak-count';
    }
    card.appendChild(wrap); card.appendChild(body);
    card.tabIndex = 0;
    card.setAttribute('role', 'button');
    card.setAttribute('aria-label', (item.title || '未命名') + (pending?'，待上线，'+premiereDate(item):'') + '，查看详情');
    var open = function () { openDetail(item.id, item.source || ''); };
    card.addEventListener('click', open);
    if (item.reason || item.explanation) {
      tasteUi?.bind(card,item);
      observeTasteExposure(card,item);
    }
    card.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); }
    });
    return card;
  }

  function renderItems(items, append) {
    var grid = $('grid');
    items = items || [];
    // 新一次列表渲染（不是翻页追加）代表换了视图：自动补页预算与上一页签名都按新会话重置
    if (!append) { autoBudget = 0; state.lastPageSig = pageSig(items); }
    if (!append) grid.textContent = '';
    else {
      // 翻页去重兜底：源忽略 page 参数时会把同一批反复返回，已经渲染过的 id 不再追加，
      // 否则页面会出现重复卡片，看起来像「同一页被加了两次」。
      // 去重键必须带 source：聚合搜索下不同源可能撞 id，只按 id 会把合法结果误删。
      var seen = {};
      Array.prototype.forEach.call(grid.querySelectorAll('.card'), function (c) {
        if (c && c.dataset && c.dataset.id) seen[(c.dataset.source || '') + '|' + c.dataset.id] = 1;
      });
      items = items.filter(function (it) {
        var key = it && it.id != null ? String(it.id) : '';
        if (!key) return true;
        var k = (it.source || cur()) + '|' + key;
        if (seen[k]) return false;
        seen[k] = 1;
        return true;
      });
    }
    items.forEach(function (it) { grid.appendChild(makeCard(it)); });
    // 有结果就必须收起空态/占位；搜索进行中不要用「没有内容」盖住「搜索中…」
    if (grid.children.length) clearEmptyState();
    else if (!state.searching) setEmptyState('没有内容');
    $('btnMore').classList.toggle('hidden', !state.hasMore);
    syncListCount();
    if (!append) discovery?.shelves();
    // 结果不足一屏时不会产生滚动，IntersectionObserver 也不会再次触发，
    // 这里主动补一次「是否已到底」的判定，让后续分页能继续加载。
    // 定时器要带上视图令牌：视图已经换掉时不能再替新视图翻页（否则会把新视图的页码推错）。
    var token = reqSeq;
    if (state.hasMore && items.length) setTimeout(function () { if (token === reqSeq) maybeAutoMore(); }, 700);
  }

  function hideChipbar() {
    var bar = $('chipbar');
    if (channelObserver) channelObserver.disconnect();
    if (bar) bar.classList.add('hidden');
  }

  // 按可用行宽折叠完整选项，始终保留被选中的题材。
  function fitChannel(list) {
    var row = list.closest('.channel-row');
    if (!row || !list.clientWidth || row.classList.contains('expanded')) return;
    var buttons = Array.from(list.children);
    buttons.forEach(function (b) { b.hidden = false; });
    var active = list.querySelector('.active');
    if (active) active.style.order = '';
    function fit() {
      var top = buttons[0].offsetTop;
      var rest = buttons.filter(function (b) { return b.offsetTop > top + 1; });
      if (active && rest.indexOf(active) !== -1 && !active.style.order) {
        active.style.order = '-1';
        top = active.offsetTop;
        rest = buttons.filter(function (b) { return b.offsetTop > top + 1; });
      }
      rest.forEach(function (b) { b.hidden = true; });
    }
    if (buttons.length) fit();
  }
  var channelObserver = typeof ResizeObserver === 'function' ? new ResizeObserver(function (entries) {
    entries.forEach(function (entry) { fitChannel(entry.target); });
  }) : null;
  var groupLabels = { channel: '频道', rank: '榜单', genre: '题材', topic: '专题', setting: '设定', attraction: '看点', item: '画风' };

  function renderChips() {
    var box = $('chips'); box.textContent = '';
    if (channelObserver) channelObserver.disconnect();
    if (!state.classes.length) { hideChipbar(); return; }
    $('chipbar').classList.remove('hidden');
    Object.keys(groupLabels).forEach(function (key) {
      var tabs = state.classes.filter(function (tab) { return (tab.group || 'channel') === key; });
      if (!tabs.length) return;
      var label = groupLabels[key];
      var row = document.createElement('div'); row.className = 'channel-row';
      row.dataset.group = key;
      var heading = document.createElement('span'); heading.className = 'channel-label';
      heading.textContent = label; row.appendChild(heading);
      var body = document.createElement(tabs.length>12?'form':'div'); body.className = 'channel-body';
      var list = document.createElement('div'); list.className = 'chips';
      list.setAttribute('role', 'group'); list.setAttribute('aria-label', label);
      list.id = 'channels-' + key;
      body.appendChild(list); row.appendChild(body); box.appendChild(row);
      var expanded = false, search, more;
      function draw() {
        list.textContent = '';
        var query = search && expanded ? search.value.trim().toLowerCase() : '';
        var visible = query ? tabs.filter(function (tab) {
          return tab.name.toLowerCase().indexOf(query) !== -1;
        }) : tabs;
        if (more && !expanded) {
          var selected = tabs.find(function (tab) { return tab.id === state.tid; });
          visible = tabs.slice(0, 12);
          if (selected && visible.indexOf(selected) < 0) visible.unshift(selected);
        }
        visible.forEach(function (tab) {
          var btn = document.createElement('button');
          btn.type = 'button'; btn.className = 'chip';
          var active = state.tid === tab.id;
          btn.classList.toggle('active', active);
          btn.setAttribute('aria-pressed', String(active));
          btn.textContent = tab.name; btn.title = tab.name;
          btn.addEventListener('click', function () { loadCategory(tab.id); });
          list.appendChild(btn);

        });
        if (!expanded && more) fitChannel(list);
        if (!visible.length) {
          var msg = document.createElement('span'); msg.className = 'channel-empty';
          msg.textContent = '没有匹配的' + label; list.appendChild(msg);
        }
      }
      if (tabs.length > 6 || (tabs.length > 3 && key === 'topic')) {
        more = document.createElement('button'); more.type = 'button'; more.className = 'channel-toggle';
        more.setAttribute('aria-controls', list.id);
        row.appendChild(more);
        if (tabs.length > 12) {
          body.setAttribute('role','search');body.setAttribute('aria-label',label);
          body.autocomplete='off';body.onsubmit=e=>e.preventDefault();
          search = document.createElement('input'); search.type = 'search'; search.className = 'channel-search';
          search.name='channelSearch';search.autocomplete='off';search.inputMode=search.enterKeyHint='search';
          search.placeholder = '搜索' + label; search.setAttribute('aria-label', search.placeholder);
          search.addEventListener('input', draw);
          search.addEventListener('keydown', function (event) {
            if (event.key === 'Escape') { event.preventDefault(); toggle(false); more.focus(); }
          });
          body.insertBefore(search, list);
        }
        function toggle(open) {
          expanded = open;
          row.classList.toggle('expanded', open);
          more.setAttribute('aria-expanded', String(open));
          more.textContent = open ? '收起' : '全部 ' + tabs.length;
          more.appendChild(makeIcon(open ? 'chevron-up' : 'chevron-down'));
          more.setAttribute('aria-label', open ? '收起' + label : '全部' + label + '，共' + tabs.length + '项');
          if (search) search.value = '';
          draw();
          if (open && search) search.focus();
        }
        more.addEventListener('click', function () { toggle(!expanded); });
        toggle(false);
        if (channelObserver) channelObserver.observe(list);
      } else draw();
    });
  }

  // ---- 首页/列表页头部 ----
  function sourceLabel(id) {
    var sid = id || (state.source === '__all' ? '' : state.source);
    var hit = (state.sources || []).filter(function (s) { return s.id === sid; })[0];
    return hit ? hit.name : (sid || '红果短剧');
  }

  function setListHead(o) {
    discovery?.clear();
    delete $('lhSub').dataset.progress;
    $('content').dataset.view = state.mode;
    $('searchFilters')?.replaceChildren();
    $('searchRelated')?.replaceChildren();
    o = o || {};
    var k = $('lhKicker'), t = $('lhTitle'), s = $('lhSub'), c = $('lhCount'), u = $('lhCountLabel');
    if (k) {
      k.textContent = o.kicker || '';
      k.classList.toggle('hidden', !o.kicker || o.kicker === '今日片单' || o.kicker === '频道片单');
    }
    if (t) t.textContent = o.title || '热播片单';
    if (s) {
      s.textContent = o.sub || '';
      s.classList.toggle('hidden', !o.sub);
    }
    if (u) u.textContent = o.unit || '部短剧';
    if (c) {
      c.classList.toggle('loading', !!o.loading);
      c.textContent = o.loading ? '…' : (o.count != null ? String(o.count) : '0');
    }
  }

  function syncListCount() {
    var grid = $('grid'), c = $('lhCount');
    if (!grid || !c) return;
    var n = grid.querySelectorAll('.card').length;
    if (state.mode === 'home' && !state.keepHomeList && state.heroPool) n += state.heroPool.length;
    c.textContent = String(n);
    c.classList.remove('loading');
  }

  // ---- 今日精选 ----
  function heroKey(it) { return ((it && it.source) || '') + '|' + (it && it.id != null ? it.id : ''); }

  function sameFeatured(items) {
    return Array.isArray(items) && items.length===state.heroPool?.length &&
      items.every((it,i)=>heroKey(it)===heroKey(state.heroPool[i]));
  }

  function hideHero() {
    discovery?.stopTurn();
    discovery?.setDaily?.();
    state.heroPool = [];
    state.heroIndex = 0;
    state.heroItem = null;
    var el = $('homeHero');
    if (el) el.classList.add('hidden');
  }

  function renderHeroPool(featured, daily, animate) {
    // 返回空的每日精选同样是明确的筛选结果，不能从下方热播榜补回已排除的作品。
    var independent = !!(daily || featured?.length);
    var items = independent ? featured : state.items;
    if (state.mode !== 'home') { hideHero(); return; }
    var pool = [], seen = {};
    (items || []).forEach(function (it) {
      if (pool.length >= 6 || !it || !it.title) return;
      if (daily && ((it.source && it.source !== cur()) || !hasPlatform(cur()) ||
          !confirmedAdultDisplay() && isAdult(it))) return;
      var k = heroKey(it);
      if (seen[k]) return;
      seen[k] = 1; pool.push(it);
    });
    // 独立精选位不占用榜单名次或片单计数。小片单也应保留全部可点选的卡片。
    state.keepHomeList = independent || state.items.length <= pool.length;
    if (animate && pool.length) discovery?.turn(1);
    else discovery?.stopTurn();
    state.heroPool = pool;
    renderHeroStrip(pool);
    state.heroIndex = 0;
    state.heroItem = null;
    if (!pool.length) hideHero();
    discovery?.setDaily?.(daily);
    if (pool.length) renderHero();
  }

  function renderHeroStrip(pool) {
    var strip = $('hhStrip');
    strip.textContent = '';
    $('hhPager').classList.toggle('hidden', pool.length < 2);
    strip.classList.toggle('hidden', pool.length < 2);
    if (pool.length < 2) return;
    pool.forEach(function (item, index) {
      var button = document.createElement('button');
      button.type = 'button';
      button.title = item.title;
      button.setAttribute('aria-label', '查看精选 · ' + item.title);
      var thumb = document.createElement('img');
      thumb.alt = ''; thumb.loading = 'lazy'; thumb.referrerPolicy = 'no-referrer';
      itemPoster(thumb,item.cover,item.title,item.source||cur(),item.id,item.tags,item.remoteCover);
      button.appendChild(thumb);
      button.addEventListener('click', function () { stepHero(index - state.heroIndex); });
      strip.appendChild(button);
    });
  }

  // 折叠摘要按句子收尾，不截断单词。若首句本身很长则直接完整展示。
  function synopsisEnd(text, minLength) {
    if (text.length < minLength + 32) return text.length;
    var end = text.slice(minLength).search(/[。！？!?]/);
    var cutoff = end === -1 ? text.length : end + minLength + 1;
    return text.length - cutoff > 15 ? cutoff : text.length;
  }

  function renderSynopsis(item, open) {
    var text = String(item.desc || '').trim(), desc = $('hhDesc'), more = $('hhMore');
    var cutoff = synopsisEnd(text, 32);
    var canFold = cutoff < text.length;
    desc.textContent = canFold && !open ? text.slice(0, cutoff) : text;
    desc.parentElement.classList.toggle('hidden', !text);
    more.classList.toggle('hidden', !canFold);
    more.setAttribute('aria-expanded', String(open));
    more.textContent = open ? '收起' : '展开';
    more.appendChild(makeIcon(open ? 'chevron-up' : 'chevron-down'));
  }

  function stepHero(delta, automatic) {
    var n = state.heroPool?.length;
    if (!n || delta % n === 0) return;
    state.heroIndex = (state.heroIndex + delta + n) % n;
    discovery?.turn(Math.sign(delta));
    renderHero(automatic);
  }

  function renderHero(automatic) {
    var el = $('homeHero');
    var pool = state.heroPool || [];
    if (!el || state.mode !== 'home' || !pool.length) { hideHero(); return; }
    var idx = state.heroIndex % pool.length;
    var it = pool[idx];
    state.heroItem = it;
    el.classList.remove('hidden');

    var bg = $('hhBg'), img = $('hhImg');
    if (img) itemPoster(img,it.cover,it.title,it.source||cur(),it.id,it.tags,it.remoteCover,function (url) {
      if (bg) bg.style.backgroundImage = 'url("' + String(url).replace(/"/g, '%22') + '")';
    });
    var kicker = $('hhKicker');
    if (kicker) {
      var label = it.bang && it.rank > 0 ? it.bang + ' 第 ' + it.rank + ' 名' : '今日精选';
      kicker.textContent = label;
      $('hhPosition').textContent = String(idx + 1).padStart(2, '0') + ' / ' + String(pool.length).padStart(2, '0');
      Array.prototype.forEach.call($('hhStrip').children, function (button, i) {
        button.setAttribute('aria-pressed', String(i === idx));
      });
    }
    discovery?.featured(it);
    var title = $('hhTitle');
    if (title) {
      title.setAttribute('aria-live', automatic ? 'off' : 'polite');
      title.textContent = it.title || '未命名';
    }

    var meta = $('hhMeta'); if (meta) {
      meta.textContent = '';
      [it.remarks, it.year].forEach(function (text) {
        if (!text) return;
        var span = document.createElement('span'); span.textContent = text; meta.appendChild(span);
      });
    }
    renderSynopsis(it, false);
    var tags = $('hhTags');
    if (tags) {
      tags.textContent = '';
      tagList(it.tags).slice(0, 4).forEach(function (text) {
        var span = document.createElement('span'); span.className = 'hh-tag'; span.textContent = text; tags.appendChild(span);
      });
      tags.classList.toggle('hidden', !tags.children.length);
    }
    // 部分源的榜单不含简介。仅为当前可见的一部读取详情，切源或换片后忽略旧响应。
    if (!it.desc && !it.checkedDesc && (cur() === 'huangju' || cur() === 'huangtao')) {
      it.checkedDesc = true;
      api('/api/detail', { source: cur(), id: it.id }).then(function (detail) {
        if (detail.desc && detail.desc !== it.title) it.desc = detail.desc;
        if (tagList(detail.tags).length) it.tags = detail.tags;
        if (state.mode === 'home' && state.heroItem === it && (it.desc || tagList(it.tags).length)) renderHero();
      }).catch(function () { it.checkedDesc = false; });
    }

  }

  function withoutHero(items) {
    var pool = state.heroPool || [];
    if (!pool.length || state.keepHomeList) return items || [];
    var skip = {};
    pool.forEach(function (it) { skip[heroKey(it)] = 1; });
    return (items || []).filter(function (it) { return !skip[heroKey(it)]; });
  }

  // 离线页不依赖在线详情。播放器使用已经核实过的可播分集，按源内 ID 记忆进度。
  var offlinePage;
  function offlinePlayerLine(season, selected) {
    var line = {name:'本地播放', flag:'offline', episodes:[], gaps:[]};
    if (selected === season.merged) { line.episodes.push(selected); return line; }
    var occupied = new Set();
    season.episodes.forEach(function (ep) {
      if (!(ep.status === 'ready' && ep.file) && !onlineAfterRemoval(season,ep)) return;
      // 复核后的真实集号可能已更新。保留原始文件索引和 ID，不改写媒体库记录。
      if (Number.isSafeInteger(ep.number) && ep.number > 0) {
        occupied.add(ep.number);
        var label = /^第\s*(\d+)\s*集$/.exec(ep.name || '');
        if (!ep.name || (label && Number(label[1]) !== ep.number))
          ep = Object.assign({}, ep, {name:'第' + ep.number + '集'});
      }
      line.episodes.push(ep);
    });
    // 只投影本季实际登记的不可播记录，不按总集数猜缺口（部分季沿用整剧编号）。
    var notes = {missing:'未下载', damaged:'文件异常', active:'下载中', canceled:'已取消',
      merged:'已合并', cleaned:'已清理'};
    season.episodes.forEach(function (ep) {
      var n = ep.number;
      if (!Number.isSafeInteger(n) || n < 1 || occupied.has(n)) return;
      occupied.add(n);
      var note = notes[ep.status];
      var last = line.gaps[line.gaps.length - 1];
      if (last && last[1] + 1 === n && last[2] === note) last[1] = n;
      else line.gaps.push([n,n,note]);
    });
    return line;
  }

  function readLocalShelf(adult){
    if(globalThis.aikanFamily?.can('offline')===false)return Promise.resolve({items:[],shelf:true});
    const anchors=[];
    for(const h of visibleHistory().slice(0,HIST_MAX)){
      if(!(h.pos>0&&h.at>0)||!adult&&isAdult(h))continue;
      const id=h.episodeId||h.epName;
      if(![h.source,h.id,id].every(v=>typeof v==='string'&&v.length&&v.length<=2048))continue;
      anchors.push({source:h.source,seriesId:h.id,...(h.episodeId?{id}:{name:id})});
    }
    const options={timeoutMs:120000};
    if(anchors.length)return postJson('/api/offline/shelf',{adult,anchors},options);
    return api('/api/offline',{view:'shelf',compact:'1',adult:adult?'1':'0'},options);
  }
  function openOffline(target) {
    if(globalThis.aikanFamily?.can('offline')===false){
      if(location.hash.startsWith('#offline'))history.replaceState(history.state,'',location.pathname+location.search);
      if(noPlatforms())return loadHome();
      if(target?.restore)return openBrandHome();
      return;
    }
    backNav.visit('offline');
    closeDownloads();
    nextReq();
    state.hasMore = false;
    state.searching = false;
    setView('offline');
    setNav('offline');
    window.scrollTo(0, 0);
    if (!offlinePage) offlinePage = window.createOffline({
      getJson:api, postJson:postJson, noticeChanged:()=>inbox?.refresh(), readShelf:readLocalShelf, toast:toast, cover:makeCover, adultEnabled:confirmedAdultDisplay, isAdult:isAdult,
      navigation:backNav, subscriptionButton:localSubscriptionButton, viewer:tasteOwner,
      recommendLocal:globalThis.aikanFamily?.limited()?null:candidates=>tasteRequest('/api/for-you',{mode:'local',candidates}).then(r=>r.items||[]),
      isFav:isFav, toggleFav:toggleFav, history:visibleHistory, openDownloads:openDownloads,
      login:function () { return !!state.user; },
      sourceLabel:function (id) { return id==='external' ? '本地导入' : sourceLabel(id); },
      organize:function (id) {
        Promise.all([api('/api/downloads/'+encodeURIComponent(id)),api('/api/downloads',{view:'groups'})]).then(function (results) {
          if(state.mode==='offline')openOrganizer(results[0],results[1].tasks);
        }).catch(function (e) {toast(e.message);});
      },
      play:function (s, ep, pos) {
        var line = offlinePlayerLine(s, ep);
        var index = line.episodes.findIndex(function (item) { return item.id === ep.id; });
        if (index<0 || (!ep.file && !onlineAfterRemoval(s,ep))) return toast('分集不可用，请重新检查');
        prefetchCache.clear();
        state.viewSource=s.source;
        state.detail={id:s.seriesId,title:s.title,source:s.source,cover:s.cover,offline:s,
          provisional:!!s.orderWatch,numberConflict:s.availability==='conflict',totalEpisodes:ep===s.merged?1:(s.facts?.displayTotal||s.total),lines:[line]};
        playEpisode(0,index,pos||0,false);
      }
    });
    return offlinePage.open(target);
  }
  function recordLocal(pos,dur,ended) {
    var d=state.detail, ep=d && d.lines && d.lines[state.line] && d.lines[state.line].episodes[state.epIdx];
    if(globalThis.aikanFamily?.can('progress')===false)return;
    if(!ep || (!d.offline && !localEpisode(ep)) || !dur || !(state.managementEnabled || state.tokenRequired) || state.epSwitching)return;
    const payload={source:state.viewSource,seriesId:String(d.id),id:String(ep.id),
      pos:pos,dur:dur,ended:!!ended,watchedMs:watch.elapsed};
    if(!playDevices?.save(watch,payload,true))postJson('/api/offline/progress',payload).catch(function () {});
  }

  function setView(view) {
    globalThis.aikanViewing?.reset(view==='settings');
    globalThis.aikanBackups?.close();
    if(view!=='settings'){
      if ($('transcodeDialog')?.open) $('transcodeDialog').close();
      globalThis.aikanPlayMetrics?.close();
      globalThis.aikanFamily?.reset();
    }
    window.AikanManagement?.close();
    if(view!=='offline' && view!=='settings' && offlinePage && (state.mode==='offline' ||
        state.mode==='settings' && sourcePage.origin?.mode==='offline')) offlinePage.close();
    if ($('content')) $('content').classList.toggle('hidden',view==='offline');
    if (view !== 'detail' || (state.localFiles && state.localFiles.detail !== state.detail)) stopLocalIndex();
    if (linkedEditor) closeLinkedEditor();
    if (view === 'home') window.scrollTo(0, 0);
    state.mode = view;
    $('main').classList.toggle('hidden', view === 'detail' || view === 'settings');
    $('detail').classList.toggle('hidden', view !== 'detail');
    var settingsEl = $('settings');
    if (settingsEl) settingsEl.classList.toggle('hidden', view !== 'settings');
    globalThis.aikanTVProfiles?.reset(view==='settings');
    if (view === 'settings'&&globalThis.aikanFamily?.can('admin')!==false) posterPrefs.read();
  }

  // 站内页面和临时浮层共用一条浏览器历史。刷新时仅恢复站内路径和位置，
  // 不保存账号、表单、剧集数据或播放地址。回退使用各层原有关闭逻辑。
  var backNav = (function () {
    let session = Date.now().toString(36);
    const pages = [], entries = [];
    let cursor = -1, pending = null, scheduled = false, restoring = false;
    let base, list, offlineHash = '', observer;
    const dialogs = {
      importModal:closeImport, manageModal:closeManage, histModal:closeHistory,
      authModal:closeAuth, registerModal:closeAuth, delAccountModal:closeDeleteAccount,
      favModal:closeFavs, followModal:closeFollows, linkedModal:closeLinkedEditor,
      downloadModal:closeDownloadModal, downloadsModal:closeDownloads,
      subscriptionsModal:closeSubscriptions, subscribeModal:closeSubEditor, subRemovalModal:closeRemovalOffer,
      libraryModal:closeLibrary, organizeModal:closeOrganizer, gateModal:closeGate
    };
    const shown = id => !$(id).classList.contains('hidden');
    function layers() {
      const result = [];
      const add = (key,close) => result.push({key,close});
      if (pages.at(-1)?.mode==='offline' && offlinePage) {
        if (offlineHash && offlineHash!=='#offline') add('offlineChild',offlinePage.showList);
        if (offlinePage.selecting()) add('selection',offlinePage.cancelSelection);
        if (offlinePage.dialog.open) add('panel',offlinePage.closePanel);
      }
      if (state.mode==='settings') {
        if (sourcePage.origin?.manage) add('manageModal',closeManage);
        add('settings',closeSettings);
        if ($('backupEnterDialog')?.open) add('backupEnterDialog',()=>globalThis.aikanBackups?.cancelEnter());
        if ($('transcodeDialog')?.open) add('transcodeDialog',()=>$('transcodeDialog').close());
        if ($('akCreateAccount')?.open) add('akCreateAccount',()=>$('akCreateAccount').close());
        if ($('akCreateTVAccount')?.open) add('akCreateTVAccount',()=>$('akCreateTVAccount').close());
        if ($('akViewingDialog')?.open) add('akViewingDialog',()=>{
          if($('akViewForm')?.getAttribute('aria-busy')!=='true')$('akViewingDialog').close();
        });
      }
      if (shown('player')) {
        add('player',closePlayer);
        if ($('pEpisodePanel').classList.contains('open')) add('episodes',closeEpisodePanel);
        if (shown('rateMenu')) add('rate',closeRateMenu);
        if (shown('qualityMenu')) add('quality',closeQualityMenu);
      }
      for (const [id,close] of Object.entries(dialogs)) {
        if (!shown(id)) continue;
        if (id==='libraryModal' && librarySession?.fromTasks) add('downloadsModal',closeDownloads);
        if (id==='organizeModal' && organizeSession) {
          if (!organizeSession.task) add('downloadModal',closeDownloadModal);
          else if (state.mode!=='offline') add('downloadsModal',closeDownloads);
        }
        if (id==='subscribeModal' && subEditor?.panel && !shown('subscriptionsModal')) add('subscriptionsModal',closeSubscriptions);
        add(id,close);
        if (id==='downloadsModal' && taskDialogRow) add('taskDialog',closeTaskDialog);
      }
      if ($('subWishDialog')?.open) add('subWishDialog',()=>$('subWishDialog').close());
      if ($('playlistDialog')?.open&&playlists) {
        add('playlistDialog',playlists.close);
        if(playlists.selected())add('playlistDetail',playlists.back);
        if(!$('plForm').hidden)add('plForm',playlists.back);
      }
      if ($('inboxDialog')?.open&&inbox){
        add('inboxDialog',inbox.close);
        if(!$('inboxPrefs').hidden)add('inboxPrefs',inbox.back);
        if(!$('inboxCleanupForm').hidden){
          add('inboxCleanup',inbox.back);
          if(!$('inboxCleanupPreview').hidden)add('inboxCleanupPreview',inbox.back);
        }
      }
      if($('followCheckDialog')?.open)add('followCheckDialog',followCalendar.endScan);
      if (mobileMenuIsOpen()) {
        add('menu',closeMobileMenu);
        const account = $('mpAccount');
        if (account && !account.hidden) add('mobileAccount',()=>renderMobileProfile(false));
      } else if (document.querySelector('.tbmenu.open')) add('menu',closeMenus);
      if ($('profileAvatarDialog')?.open) add('profileAvatarDialog',()=>$('profileAvatarDialog').close());
      return result;
    }
    function schedule() {
      if (scheduled || !base) return;
      scheduled = true;
      queueMicrotask(()=>{ scheduled=false; sync(); });
    }
    function address(page, child) {
      const url = new URL(base);
      if (page.source && page.source!=='hongguo') url.searchParams.set('source',page.source);
      if (page.mode==='offline') url.hash=child ? (page===pages.at(-1)?offlineHash:page.hash) : '#offline';
      if (page.mode==='detail') {
        url.searchParams.set('id',page.arg);
        if (page.src) url.searchParams.set('source',page.src);
        if (state.mode==='detail') {
          const quality = new URL(location.href).searchParams.get('quality');
          if (quality) url.searchParams.set('quality',quality);
        }
      }
      if (page.mode==='category') url.searchParams.set('tid',page.arg);
      if (page.mode==='recommend') url.searchParams.set('rec','1');
      if (page.mode==='foryou') url.searchParams.set('foryou','1');
      if (page.mode==='search') url.searchParams.set('q',page.arg);
      return url.href;
    }
    // 从本地管理切到其他页面时，片库和管理页各保留一步。
    function stack() {
      const frames=[];
      for (const page of pages) {
        frames.push(page);
        if (page!==pages.at(-1) && page.mode==='offline' && page.hash && page.hash!=='#offline')
          frames.push({key:'offlineChild'});
      }
      return frames.concat(layers());
    }
    function write(i,frames,push) {
      const path=frames.slice(0,i+1);
      const parents=path.filter(f=>f.mode);
      const page=parents.pop();
      const child=path.slice(path.lastIndexOf(page)+1).some(f=>f.key==='offlineChild');
      const url=address(page,child);
      if (push || entries[i]?.url!==url || history.state?.aikan!==session || history.state?.index!==i) {
        const trail=parents.map(({mode,arg,src,source,y,hash})=>({mode,arg,src,source,y,hash}));
        history[push?'pushState':'replaceState']({aikan:session,index:i,trail},'',url);
      }
      if (push) entries.length=i;
      entries[i]={path,url};
      cursor=i;
    }
    function sync() {
      if (pageReloading)return;
      if (pending!==null || restoring || !pages.length) return;
      const frames=stack();
      const last=frames.length-1;
      if (last<cursor) {
        // 页面内点击关闭已经完成清理，只消费对应的历史，不再次关闭下一层。
        pending=last;
        history.go(last-cursor);
        return;
      }
      // 同一深度的切换（菜单打开弹窗、切季、翻页）只替换当前项。
      if (cursor>=0) write(cursor,frames,false);
      for (let i=cursor+1;i<=last;i++) write(i,frames,i>0);
    }
    function start() {
      // 刷新时当前页面由 URL 恢复，复用原来的浏览器记录，避免再压入整条路径。
      const saved=history.state;
      if (typeof saved?.aikan==='string' && Number.isSafeInteger(saved.index) &&
          saved.index>=0 && saved.index<history.length && Array.isArray(saved.trail)) {
        session=saved.aikan;
        cursor=saved.index;
        pages.push(...saved.trail);
      }
      base=new URL(location.href);
      for (const k of ['token','at','source','id','ep','q','quality','rec','foryou','hist','manage','tid']) base.searchParams.delete(k);
      base.hash='';
      history.scrollRestoration='manual';
      observer=new MutationObserver(schedule);
      for (const el of document.querySelectorAll('.modal,.topbar,.tbmenu,#player,#settings,#pEpisodePanel,#qualityMenu,#rateMenu')) {
        observer.observe(el,{attributes:true,attributeFilter:['class']});
      }
      for(const node of [$('inboxPrefs'),$('inboxCleanupForm'),$('inboxCleanupPreview')]){
        if(node)observer.observe(node,{attributes:true,attributeFilter:['hidden']});
      }
      for(const node of [$('akCreateAccount'),$('akCreateTVAccount'),$('profileAvatarDialog'),$('akViewingDialog'),$('backupEnterDialog')]){
        if(node)observer.observe(node,{attributes:true,attributeFilter:['open']});
      }
      var mobileAccount = $('mpAccount');
      if (mobileAccount) observer.observe(mobileAccount,{attributes:true,attributeFilter:['hidden']});
      window.addEventListener('popstate',pop);
    }
    function visit(mode,arg,src) {
      if (restoring || !base) return;
      const prev=pages.at(-1);
      if (prev && entries[cursor]) {
        const origin=state.mode==='settings' ? sourcePage.origin : null;
        prev.y=origin ? origin.y : window.scrollY;
        if (prev===list) {
          prev.listMode=origin ? origin.mode : state.mode;
          prev.hasMore=state.hasMore;
          prev.focus=(mode==='detail' || mode==='offline') ? document.activeElement : null;
        }
        if (prev.mode==='offline') prev.hash=offlineHash;
      }
      const page={mode,arg,src,source:cur(),y:0};
      if (mode==='home') pages.length=0;
      else if (!prev) pages.push({mode:'home',source:cur(),y:0});
      else if (mode===prev.mode) pages.pop(); // 切季、同类筛选及重试不堆叠历史。
      pages.push(page);
      if (mode!=='offline' && mode!=='detail') list=page;
      if (mode==='category') page.classes=state.classes;
      schedule();
    }
    function offline(hash) {
      offlineHash=hash;
      schedule();
    }
    function restorePage(page) {
      if ((page.src&&!hasPlatform(page.src))||(page.source&&!hasPlatform(page.source))) return openBrandHome();
      if (!adultEnabled() && (matureSource(page.src) || matureSource(page.source))) return openBrandHome();
      nextReq();
      state.pendingResume=state.pendingPlay=state.failedAction=null;
      $('q').value=page.mode==='search'?page.arg:'';
      if (page.source && page.source!==cur()) {
        state.source=page.source; $('sourceSelect').value=page.source; syncSourceLabel();
      }
      let loaded;
      if (page.mode==='offline') loaded=openOffline({restore:true});
      else if (page.mode==='detail') loaded=openDetail(page.arg,page.src);
      else if (list===page && $('grid').children.length && !(page.mode==='search' && (state.searching || state.loadingMore))) {
        setView('home'); state.mode=page.listMode || page.mode; setNav(state.mode);
        if (page.hasMore!==undefined) state.hasMore=page.hasMore;
        if (page.focus?.isConnected) page.focus.focus({preventScroll:true});
      } else {
        list=page;
        if (page.mode==='category') { state.classes=page.classes || []; loaded=loadCategory(page.arg); }
        else if (page.mode==='search') loaded=doSearch();
        else if (page.mode==='recommend') loaded=loadRecommend();
        else if (page.mode==='foryou') loaded=loadForYou();
        else loaded=loadHome();
      }
      const restore=()=>{ if (pages.at(-1)===page && (state.mode===page.mode || state.mode===page.listMode)) window.scrollTo(0,page.y); };
      if (loaded?.then) loaded.then(restore,()=>{});
      else restore();
    }
    function pop(event) {
      if (event.state?.aikan!==session) return;
      const target=event.state.index;
      const entry=entries[target] || {path:stack().slice(0,target+1)};
      if (!entry.path.length) return;
      if (pending!==null && target===pending) {
        pending=null; cursor=target;
        // 画质菜单关闭会退回打开前的地址。仅为同一部正在播放的剧恢复刚选择的清晰度。
        if (state.mode==='detail' && state.qUserChose && state.qParamOwner===dramaKey() &&
            !$('player').classList.contains('hidden')) syncQualityParam(state.qualityKey);
        sync(); return;
      }
      pending=null;
      const forward=target>cursor;
      cursor=target;
      restoring=true;
      try {
        const wanted=entry.path.filter(f=>f.mode);
        const keep=entry.path.slice(entry.path.lastIndexOf(wanted.at(-1))+1);
        const current=layers();
        let common=0;
        while (common<keep.length && current[common]?.key===keep[common].key) common++;
        for (let i=current.length-1;i>=common;i--) {
          const frame=current[i];
          if ($(frame.key)?.querySelector('form[aria-busy="true"]') ||
              (frame.key==='linkedModal' && linkedEditor?.saving)) break;
          frame.close();
          if (layers().some(f=>f.key===frame.key)) break; // 保存中，保留该层。
        }
        if (layers().length>common) return;
        if (pages.at(-1)!==wanted.at(-1)) {
          pages.splice(0,pages.length,...wanted);
          restorePage(pages.at(-1));
        } else if (forward && keep[common]?.key==='offlineChild') {
          offlineHash=location.hash;
          offlinePage.restoreRoute();
        }
      } finally {
        restoring=false;
        sync();
      }
    }
    return {start,visit,offline,schedule,
      observeDialog:dialog=>observer?.observe(dialog,{attributes:true,attributeFilter:['open']}),
      back:()=>{ if (!restoring && cursor>0 && pending===null) { history.back(); return true; } return false; }
    };
  })();

  // 受管理的来源使用独立目录。手动导入的来源沿用原有更新接口。
  var sourcePage = { origin: null, busy: false, seq: 0, results: new Map(), scheduler: false, hub: null, panel: null };

  function sourceResult(r) {
    if (!r) return '';
    switch (r.status) {
      case 'updated': return '已更新至 v' + r.to;
      case 'not-modified': return '已是最新版本';
      case 'older': return '保留较新的本地版本';
      case 'busy': return '此来源正在检查中';
      case 'failed': return '更新失败，已保留原版本。' + (r.error || '');
      default: return '未确认更新结果';
    }
  }

  function sourceStatus(message, error) {
    var notice = $('sourceStatus');
    notice.classList.toggle('hidden', !message);
    notice.classList.toggle('error', !!error);
    notice.textContent = message || '';
  }

  function updateRow(s) {
    var row = document.createElement('div'); row.className = 'src-update update-row';
    var info = document.createElement('div'); info.className = 'update-info';
    var note = document.createElement('p');
    var result = sourcePage.results.get(s.id);
    var last = s.lastCheckAt ? '上次检查 ' + new Date(s.lastCheckAt).toLocaleString('zh-CN', {month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit',hour12:false}) : '尚未检查';
    note.textContent = sourceResult(result) || s.lastError || last;
    note.classList.toggle('error', result ? result.status === 'failed' : !!s.lastError);
    info.appendChild(note); row.appendChild(info);
    var auto = document.createElement('button'); auto.type = 'button'; auto.className = 'update-toggle';
    auto.setAttribute('role', 'switch'); auto.setAttribute('aria-checked', String(!!s.autoUpdate && sourcePage.scheduler));
    auto.setAttribute('aria-label', '自动更新' + s.name);
    auto.textContent = '自动更新';
    auto.disabled = !(state.managementEnabled || state.tokenRequired) || !sourcePage.scheduler || sourcePage.busy;
    auto.addEventListener('click', function () { runSourceUpdate(s, !s.autoUpdate); });
    row.appendChild(auto);
    var btn = document.createElement('button'); btn.type = 'button'; btn.className = 'btn ghost mini';
    btn.disabled = !(state.managementEnabled || state.tokenRequired) || sourcePage.busy;
    btn.textContent = '检查并更新';
    btn.setAttribute('aria-label','检查并更新'+s.name);
    btn.addEventListener('click', function () { runSourceUpdate(s); });
    row.appendChild(btn);
    return row;
  }

  function renderUpdateList(sources) {
    if (sourcePage.hub) {
      if (!sourcePage.panel) {
        if (!globalThis.createSourceHub) {
          $('updateAllSources').disabled = true;
          $('srcList').textContent = '数据源管理组件未加载，请刷新页面。';
          return;
        }
        sourcePage.panel = globalThis.createSourceHub({
          $, state, page: sourcePage, postJson, adult: confirmedAdultDisplay, status: sourceStatus,
          refresh: readUpdateList, sourceRow, tag, makeIcon, renderSourceHealth, checkSourceHealth, toggleLog,
          use: id => setActiveSource(id).then(refreshManage).catch(e => sourceStatus(e.message,true))
        });
      }
      return sourcePage.panel.render();
    }
    sourcePage.panel?.reset();
    var list=$('srcList'),count=0,scroll=list.scrollTop;
    var current=document.activeElement;
    var focused=current?.closest?.('.src-update')?current.getAttribute('aria-label'):null;
    list.textContent='';
    sources.forEach(function (s) {
      if(s.updateable)count++;
      list.appendChild(sourceRow(s,cur()));
    });
    if(!sources.length)list.textContent='没有可管理的数据源。';
    list.scrollTop=scroll;
    const returnTo=sourcePage.focus||focused;
    if(returnTo&&!sourcePage.busy){
      if(!$('manageModal').classList.contains('hidden')&&(!current||current===document.body||focused))
        Array.from(list.querySelectorAll?.('.src-update button')||[]).find(b=>b.getAttribute('aria-label')===returnTo)?.focus({preventScroll:true});
      sourcePage.focus=null;
    }
    $('updateAllSources').disabled = !count || !(state.managementEnabled || state.tokenRequired) || sourcePage.busy;
    var note = !count?'当前没有配置独立更新地址的数据源。':!(state.managementEnabled || state.tokenRequired) ? '本站未配置站点口令，仅可查看更新状态。' :
      !sourcePage.scheduler ? '服务器已关闭自动检查，仍可手动更新。' : '仅更新数据源，应用版本保持不变。';
    $('updateScope').textContent = note;
  }

  // 只在当前页面存在失败图片时查版本。页面上的成功图、本地文件、其他来源都保持不动。
  const posterRevisions=new Map();
  function retryChangedPosters(list) {
    const retry=new Map();
    for (const row of list||[]) {
      const version=row.version||'', epoch=row.posterEpoch||0;
      const prior=posterRevisions.get(row.id);
      if (!prior || prior.version!==version || prior.epoch!==epoch) posterRevisions.set(row.id,{version,epoch});
      retry.set(row.id,posterRevisions.get(row.id));
    }
    const pending=Array.from(document.images||[]).filter(img=>img.posterFailed && img.retryPoster &&
      retry.has(img.posterPlatform) && img.posterRevision!==retry.get(img.posterPlatform));
    async function run() {
      while(pending.length) {
        const img=pending.shift();
        const revision=retry.get(img.posterPlatform);
        if (img.posterRevision===revision) continue;
        img.posterRevision=revision;
        await img.retryPoster?.(revision);
      }
    }
    for (let i=0;i<2 && pending.length;i++) run().catch(()=>{});
  }
  let pollingPosters=false;
  async function checkPosterChanges() {
    if (pollingPosters || document.visibilityState==='hidden' ||
        !Array.from(document.images||[]).some(img=>img.posterFailed && img.retryPoster)) return;
    pollingPosters=true;
    const owner=posterViewer();
    try {
      const r=await api('/api/sources');
      if (owner===posterViewer()) retryChangedPosters(r.sources);
    } catch {} finally {pollingPosters=false;}
  }
  setInterval(checkPosterChanges,60000);
  document.addEventListener('visibilitychange',checkPosterChanges);

  function readUpdateList() {
    var seq = ++sourcePage.seq;
    return api('/api/sources',{health:1}).then(function (r) {
      if (seq !== sourcePage.seq) return;
      sourcePage.scheduler = r.schedulerEnabled !== false;
      sourcePage.hub = r.hub?.enabled ? r.hub : null;
      state.sources = r.sources || [];
      retryChangedPosters(state.sources);
      if (sourcePage.hub && state.source !== '__all' && !state.sources.some(s=>s.id===state.source)) {
        state.source = r.active || state.sources[0]?.id || '';
        if (sourcePage.origin?.mode === 'home') sourcePage.origin.refreshTaste = true;
      }
      renderSourceOptions();
      renderUpdateList(state.sources);
    }).catch(function (e) {
      if (seq !== sourcePage.seq)return;
      if(!$('srcList').querySelector?.('.srcrow'))$('srcList').textContent='';
      else renderUpdateList(state.sources);
      sourceStatus('无法读取数据源。' + e.message, true);
    });
  }

  function runSourceUpdate(source, enabled) {
    if (sourcePage.hub && (!source || sourcePage.hub.sources.some(s=>s.id===source.id))) return;
    if (globalThis.aikanFamily?.can('admin')===false || sourcePage.busy || !(state.managementEnabled || state.tokenRequired) || (source && !source.updateable)) return;
    var toggle = typeof enabled === 'boolean';
    if (toggle && (!source || !sourcePage.scheduler)) return;
    var path = source ? '/api/sources/' + encodeURIComponent(source.id) +
      (toggle ? '/auto-update' : '/check-update') : '/api/sources/check-updates';
    sourcePage.focus=document.activeElement?.closest?.('.src-update')?document.activeElement.getAttribute('aria-label'):null;
    sourcePage.busy = true;
    sourcePage.seq++;
    if (!toggle) {
      if (source) sourcePage.results.delete(source.id);
      else sourcePage.results.clear();
    }
    renderUpdateList(state.sources);
    sourceStatus(toggle ? '正在保存设置…' : '正在检查并验证' + (source ? source.name : '可更新的数据源') + '…');
    return postJson(path, toggle ? { enabled: enabled } : { force: true }, { timeoutMs: 180000 }).then(function (r) {
      if (toggle) {
        sourceStatus(source.name + (enabled ? '已开启自动更新' : '已关闭自动更新'));
        return;
      }
      var results = source ? [r.result] : r.results;
      if (!results || !results.length) { sourceStatus('本次没有可检查的数据源。'); return; }
      results.forEach(function (item) { sourcePage.results.set(item.id, item); });
      var updated = results.filter(function (item) { return item.status === 'updated'; }).length;
      var failures = results.filter(function (item) { return item.status === 'failed'; }).length;
      sourceStatus(source ? source.name + ' · ' + sourceResult(r.result) :
        '检查 ' + results.length + ' 个来源，更新 ' + updated + ' 个' + (failures ? '，失败 ' + failures + ' 个' : ''), failures > 0);
    }).catch(function (e) {
      sourceStatus((toggle ? '设置未保存。' : '无法完成检查。') + e.message, true);
    }).then(function () {
      sourcePage.busy = false;
      return readUpdateList();
    });
  }

  function openSettings() {
    if (state.mode === 'settings') return;
    offlinePage?.resetReveal();
    var nav = $('btnRecommend').classList.contains('active') ? 'recommend' :
      $('btnForYou').classList.contains('active') ? 'foryou' : $('btnHome').classList.contains('active') ? 'home' : '';
    sourcePage.origin = { mode: state.mode, nav: state.mode==='offline'?'offline':nav, y: window.scrollY, manage: !$('manageModal').classList.contains('hidden') };
    closeManage(); closeMenus(); closeMobileMenu();
    setView('settings'); setNav('');
    profileAvatar?.refresh();
    globalThis.aikanFamily?.reset();
    if(!globalThis.aikanFamily?.limited())playDevices?.show();
    window.scrollTo(0, 0);
    if (!sourcePage.busy) { sourcePage.results.clear(); sourceStatus(''); }
    // 数据源列表和更新状态只在管理弹窗请求。
  }
  function closeSettings() {
    if (state.mode !== 'settings') return;
    playDevices?.reset();
    var origin = sourcePage.origin || {mode:'home', y:0};
    setView(origin.mode);
    if(origin.mode==='home')discovery?.activity?.load().catch(()=>{});
    setNav(origin.nav);
    window.scrollTo(0, origin.y);
    if (origin.refreshTaste) return origin.nav==='foryou'?loadForYou():loadHome();
    if (origin.manage) openManage();
  }

  function accountsOnly(){return document.documentElement.dataset.accountOnly==='true';}
  function hasPlatform(id){return !archivedSource(id)&&(!accountsOnly()||globalThis.aikanFamily?.hasPlatform(id)===true);}
  function preferredPlatform(){
    return !accountsOnly()||state.sources.some(s=>s.id==='hongguo')?'hongguo':state.sources[0]?.id||'';
  }
  function noPlatforms(){return accountsOnly()&&!state.sources.length;}
  function loadSources() {
    return api('/api/sources').then(function (r) {
      state.sources = r.sources || [];
      retryChangedPosters(state.sources);
      // 新页面默认打开红果；本页刷新源列表时保留刚刚切换的选择。
      var desired = state.source || 'hongguo';
      state.source = state.sources.some(function (s) { return s.id === desired; }) ?
        desired : accountsOnly()?preferredPlatform():r.active || (state.sources[0] && state.sources[0].id) || '';
      renderSourceOptions();
    });
  }

  function renderSourceOptions() {
    var sel = $('sourceSelect'); sel.textContent = '';
    document.documentElement.classList.toggle('ak-no-platforms',noPlatforms());
    if(accountsOnly())$('brand').title=noPlatforms()?(globalThis.aikanFamily?.can('offline')?'返回本地观看':'返回首页'):'返回'+sourceLabel(preferredPlatform())+'首页';
    if(noPlatforms()){syncSourceLabel();return;}
    state.sources.forEach(function (s) {
      var o = document.createElement('option'); o.value = s.id;
      o.textContent = s.name;
      if (s.id === state.source) o.selected = true;
      sel.appendChild(o);
    });
    var all = document.createElement('option'); all.value = '__all';
    all.textContent = '全部源（聚合搜索）';
    if (state.source === '__all') all.selected = true;
    sel.insertBefore(all, sel.firstChild);
    sel.value = state.source;
    syncSourceLabel();
  }

  function syncSourceLabel() {
    discovery?.choices();
    var mb = $('btnMenuSource');
    var name = cur() === '__all' ? '全部源' : sourceLabel(cur());
    var label = $('currentSource');
    if (label) label.textContent = name.length > 14 ? '切换来源' : name;
    if (mb) {
      mb.title = '切换来源 · ' + name;
      mb.setAttribute('aria-label', mb.title);
    }
  }

  function firstHome() {
    const source=cur(), owner=tasteOwner(), adult=confirmedAdultDisplay();
    return api('/api/home',{source,page:1,daily:1,adult:adult?'1':'0'}, {timeoutMs:LIST_TIMEOUT_MS}).then(r=>
      !pageReloading && cur()===source && owner===tasteOwner() && adult===confirmedAdultDisplay() ? r : null);
  }

  // 首页校验只刷新进度；有新剧通过时再增量追加，避免轮播和滚动位置重置。
  function watchHuolong(seq, result) {
    if (!isCurrent(seq) || cur() !== 'huolong' || state.mode !== 'home') return;
    var info = result.verification;
    if (!info) return;
    var note = '腾讯火龙漫剧 · 仅显示已逐集核验的免费剧目';
    if (info.pending) note += ' · 后台核验中' + (info.total ? ' ' + info.checked + '/' + info.total + ' 集' : '');
    $('lhSub').dataset.progress='true'; $('lhSub').textContent = note;
    if (!state.items.length) setEmptyState(info.pending ? '正在核验免费分集，通过后自动显示' : '暂未找到全集可下载的漫剧',
      { retry: loadHome });
    if (!info.pending || state.page !== 1) return;
    setTimeout(function refresh() {
      if (!isCurrent(seq) || cur() !== 'huolong' || state.mode !== 'home' || state.page !== 1) return;
      if (document.hidden) { setTimeout(refresh,10000); return; }
      const currentDaily=discovery?.dailyState?.();
      firstHome().then(function (r) {
        if (!r || !isCurrent(seq) || state.mode !== 'home' || cur() !== 'huolong' || state.page !== 1) return;
        var list = r.items || [], before = state.items;
        var changed = before.some(function (item,i) { return !list[i] || list[i].id !== item.id; });
        const rebuild=changed || (!before.length && list.length);
        // 旧的核验响应不能把用户刚换的精选复位。未变的批次只更新按钮和时间。
        if(currentDaily===discovery?.dailyState?.()&&!currentDaily?.busy){
          if(r.daily && (r.daily.batch!==currentDaily?.batch || !sameFeatured(r.featured)))renderHeroPool(r.featured,r.daily);
          else if(r.daily)discovery?.setDaily?.(r.daily);
        }
        if (rebuild) {
          state.items = list;
          if(!r.daily&&!currentDaily)renderHeroPool(r.featured);
          renderItems(withoutHero(list),false);
          if (list.length) clearEmptyState();
        } else if (list.length > before.length) {
          state.items = list;
          renderItems(list.slice(before.length),true);
        }
        state.hasMore = !!r.hasMore;
        watchHuolong(seq,r);
      }).catch(function () { setTimeout(refresh,15000); });
    },state.items.length ? 15000 : 5000);
  }

  function loadHome() {
    if((globalThis.aikanFamily?.limited()||noPlatforms())&&globalThis.aikanFamily?.can('offline')!==false)return openOffline();
    backNav.visit('home');
    setView('home'); setNav('home'); showNotice('');
    state.searching = false;   // 离开搜索视图后「搜索中」不再有效，别让它压住后续空态
    state.hasMore = false;     // 先关掉上一视图的分页：否则底部哨兵会在新视图请求还没回来时替它翻页
    var seq = nextReq();
    state.aggregate = false; state.aggGroups = [];
    state.mode = 'home'; state.tid = ''; state.q = ''; state.page = 1;
    hideHero();
    $('chips').textContent = '';
    hideChipbar();
    if(noPlatforms()){
      state.classes=[];state.items=[];state.hasMore=false;
      $('grid').textContent='';$('btnMore').classList.add('hidden');
      setListHead({title:'暂无可观看的平台',sub:'',count:0});
      setEmptyState('请联系管理员分配可观看的平台。');
      return;
    }
    if (state.source === '__all') {
      setListHead({
        kicker: '聚合模式', title: '先搜索，再聚合',
        sub: '输入关键词回车，同时检索所有已启用的数据源',
        unit: '个源', count: (state.sources || []).length
      });
      $('grid').textContent = ''; $('btnMore').classList.add('hidden');
      state.classes = []; state.items = []; state.hasMore = false;
      setEmptyState('「全部源」模式只用于聚合搜索：输入关键词回车，会同时检索所有已启用的源。');
      return;
    }
    setListHead({
      kicker: '今日片单', title: '热播片单',
      sub: cur() === 'huangdou' ? '读取本地短剧库的黄豆索引' :
        cur() === 'yeguo' ? '野果官网目录 · 搜索仅限首页推荐' :
        cur() === 'huangguo' ? '黄果 AI 短剧 · 公开分集可选集下载' :
        cur() === 'huangtao' ? '黄桃短剧（原黄豆）· 公开分集可选集下载' :
        cur() === 'heitao' ? '黑桃免费专区 · 可前往原站观看' :
        cur() === 'jinguoduanju' ? '禁果短剧 · 按最新或热门浏览' :
        cur() === 'duanju-one' ? '短剧one · 可在本站播放公开免费分集' :
        cur() === 'huangju' ? '剧果短剧 · 浏览剧目与分集信息' :
        cur() === 'huolong' ? '腾讯火龙漫剧 · 仅显示已逐集核验的免费剧目' :
        cur() === 'haokan' ? '百度好看短剧 · 公开免费分集' :
        cur() === 'hema' ? '河马剧场 · 仅限免费分集' :
        cur() === 'hongguo' ? '红果实时热播 · 向下滚动自动加载' : '热播短剧 · 向下滚动自动加载',
      unit: '部短剧', loading: true
    });
    $('grid').textContent = ''; $('btnMore').classList.add('hidden');
    setEmptyState('加载中…');
    return firstHome().then(function (r) {
      if (!r || !isCurrent(seq)) return;              // 已切走：整包丢弃
      state.failedAction = null;
      state.classes = r.classes || [];
      if (r.note && cur() === 'huangju') showNotice(r.note);
      state.items = r.items || []; state.hasMore = !!r.hasMore;
      state.tid = r.homeTid || '';
      var current = state.classes.find(function (tab) { return tab.id === state.tid; });
      if (current) $('lhTitle').textContent = current.name;
      renderChips();
      renderHeroPool(r.featured,r.daily);
      renderItems(withoutHero(state.items), false);
      if (state.heroPool.length) clearEmptyState();
      if (cur() === 'huolong' && r.verification) {
        watchHuolong(seq,r);
        return;
      }
      if (!state.items.length && state.classes.length) {
        // 无首页内容的来源直接展示首个分类，不能让返回反复进入同一个分类。
        return loadCategory(state.classes[0].id, true);
      }
      if (!state.items.length) setEmptyState('这个源没有返回任何内容', { retry: loadHome });
    }).catch(function (e) {
      if (!isCurrent(seq)) return;
      state.failedAction = loadHome;
      showError(e);
      syncListCount();
    });
  }

  function loadCategory(tid, initial) {
    if (!initial) backNav.visit('category',tid);
    setView('home'); setNav(''); showNotice('');
    state.searching = false;
    state.hasMore = false;
    var seq = nextReq();
    state.aggregate = false; state.aggGroups = []; state.mode = 'category'; state.tid = tid; state.page = 1; state.q = '';
    hideHero();
    var cls = (state.classes || []).filter(function (c) { return c.id === tid; })[0];
    setListHead({ kicker: cls && groupLabels[cls.group] || '频道片单', title: cls ? cls.name : '分类',
      sub: sourceLabel(cur()), unit: '部短剧', loading: true });
    renderChips();
    setEmptyState('加载中…'); $('grid').textContent = ''; $('btnMore').classList.add('hidden');
    return api('/api/category', { source: cur(), tid: tid, page: 1 }, { timeoutMs: LIST_TIMEOUT_MS }).then(function (r) {
      if (!isCurrent(seq)) return;
      state.failedAction = null;
      state.items = r.items || []; state.hasMore = !!r.hasMore;
      renderItems(state.items, false);
      if (!state.items.length) {
        setEmptyState('该分类暂无内容', { note: cur()==='huolong' ? '仅显示通过全部分集检查的免费漫剧，新片正在后台核验。' : r.note || '', retry: function () { loadCategory(tid); } });
      }
    }).catch(function (e) {
      if (!isCurrent(seq)) return;
      state.failedAction = function () { loadCategory(tid); };
      showError(e);
      syncListCount();
    });
  }

  function loadMore() {
    if (state.loadingMore || !state.hasMore) return Promise.resolve();
    state.loadingMore = true;
    if (state.mode === 'search') {
      // 分平台翻页，失败时保留页码供手动重试。
      setAutoMore(true);
      return aggFetchPage(true);
    }
    // 翻页不推进「视图令牌」：令牌属于当前视图（首页/分类/搜索…），只有切视图才换号。
    // 旧实现翻页也取号，会把所属视图的 seq 顶掉，导致该视图的收尾逻辑（如清「搜索中…」）被误判过期。
    var viewSeq = reqSeq;
    state.page += 1;
    var p = state.page;
    var req;
    // 剧果可能临时显示其他官方榜单。翻页沿用屏幕上的榜单，避免首页缓存刷新后混入另一榜。
    var sameChart = cur() === 'huangju' && (state.mode === 'home' || state.mode === 'recommend') &&
      ['completed', 'hot', 'new'].includes(state.tid);
    if (sameChart) req = api('/api/category', { source: cur(), tid: state.tid, page: p }, { timeoutMs: LIST_TIMEOUT_MS });
    else if (state.mode === 'recommend') req = api('/api/recommend', { source: cur(), page: p }, { timeoutMs: LIST_TIMEOUT_MS });
    else if (state.mode === 'category') req = api('/api/category', { source: cur(), tid: state.tid, page: p }, { timeoutMs: LIST_TIMEOUT_MS });
    else req = api('/api/home', { source: cur(), page: p }, { timeoutMs: LIST_TIMEOUT_MS });
    $('btnMore').classList.add('hidden');
    setAutoMore(true);
    var done = function () { state.loadingMore = false; setAutoMore(false); };
    return req.then(function (r) {
      if (viewSeq !== reqSeq) { done(); return; }   // 翻页途中切走了：丢弃，别把旧源混进来
      var incoming = r.items || [];
      // P1(#2) 去重兜底：源忽略 page 参数时会反复返回同一批（hasMore 恒真），
      // 连续两页 id 集合完全相同即判定到底，避免无限请求。
      var sig = pageSig(incoming);
      var samePage = !!sig && sig === state.lastPageSig;
      if (incoming.length) state.lastPageSig = sig;
      // 空列表仍报 hasMore=true 的源也要强制收尾。
      state.hasMore = (incoming.length && !!r.hasMore && !samePage) ? true : false;
      if (samePage) {
        state.hasMore = false;
        $('btnMore').classList.add('hidden');
      }
      renderItems(state.mode === 'home' ? withoutHero(incoming) : incoming, true);
      done();
    }).catch(function (e) {
      if (viewSeq === reqSeq) state.page -= 1;
      done();
      if (viewSeq === reqSeq) {
        state.failedAction = loadMore;
        // 翻页失败时把「加载更多」还回去，否则按钮被藏起来后只能靠滚动或重进页面重试。
        if ($('grid').children.length) $('btnMore').classList.remove('hidden');
        showError(e);
      }
    });
  }

  // ---- 推荐页（跟随来源，聚合模式保留红果榜单） ----
  function loadRecommend() {
    backNav.visit('recommend');
    setView('home'); setNav('recommend'); showNotice('');
    state.searching = false;
    state.hasMore = false;
    var seq = nextReq();
    state.aggregate = false; state.aggGroups = [];
    state.mode = 'recommend'; state.tid = ''; state.q = ''; state.page = 1; state.classes = [];
    hideHero(); hideChipbar();
    var builtin = !cur() || cur() === 'hongguo' || cur() === '__all';
    setListHead({ kicker: builtin ? '必看榜单' : '精选片单', title: '为你推荐',
      sub: builtin ? '红果 · 综合评分、热度与更新排序' : sourceLabel(cur()), unit: '部短剧', loading: true });
    $('chips').textContent = ''; $('grid').textContent = ''; $('btnMore').classList.add('hidden');
    setEmptyState('加载推荐中…');
    setAutoMore(true);
    state.loadingMore = true;
    return api('/api/recommend', { source: cur(), page: 1 }, { timeoutMs: LIST_TIMEOUT_MS }).then(function (r) {
      if (!isCurrent(seq)) { state.loadingMore = false; setAutoMore(false); return; }
      if (!builtin) {
        state.classes = r.classes || [];
        state.tid = r.tid || '';
        if (cur() === 'huangju' && r.note) showNotice(r.note);
        var tab = state.classes.find(function (item) { return item.id === state.tid; });
        setListHead({ kicker: '精选片单', title: tab ? tab.name : '来源推荐', sub: sourceLabel(cur()), unit: '部短剧' });
        renderChips();
      }
      state.failedAction = null;
      state.items = r.items || []; state.hasMore = !!r.hasMore;
      state.loadingMore = false; setAutoMore(false);
      renderItems(state.items, false);
      if (!state.items.length) setEmptyState('推荐暂不可用', { retry: loadRecommend });
    }).catch(function (e) {
      state.loadingMore = false; setAutoMore(false);
      if (!isCurrent(seq)) return;
      state.failedAction = loadRecommend;
      showError(e);
    });
  }

  const tasteKey='hg_taste_v21:';
  function tasteRead(owner) {
    try { return JSON.parse(localStorage.getItem(tasteKey+owner)) || {}; } catch (_) { return {}; }
  }
  function tasteWrite(owner,data) {
    try { localStorage.setItem(tasteKey+owner,JSON.stringify(data)); return true; } catch (_) { return false; }
  }
  function tasteRequest(path, data) {
    const owner=tasteOwner();
    if (!owner) return Promise.reject(new Error('正在确认登录状态，请稍后再试'));
    const display=data.mode==='featured'?confirmedAdultDisplay:adultEnabled;
    const payload={...data,owner,adult:display()};
    if (owner==='guest') {
      payload.guest=tasteRead(owner);
      if(Array.isArray(payload.guest.events))payload.guest.events=payload.guest.events.filter(e=>!fromArchive(e));
      payload.seeds=tasteHistory().filter(e=>!fromArchive(e)).slice(0,100);
    }
    return postJson(path,payload,{timeoutMs:LIST_TIMEOUT_MS}).then(result=>{
      if (owner!==tasteOwner() || payload.adult!==display()) throw new Error('登录或显示状态已变化');
      if (result.patch && owner==='guest') {
        const store=tasteRead(owner);
        const {prefs,scope,keepFeedback}=result.patch;
        if(keepFeedback?.length) prefs.feedback=[...prefs.feedback,
          ...keepFeedback.map(i=>payload.guest?.prefs?.[scope]?.feedback?.[i]).filter(Boolean)];
        if(!tasteWrite(owner,{...store,prefs:{...store.prefs,[scope]:prefs}}))
          throw new Error('浏览器未能保存推荐偏好，请检查本地存储');
      }
      return result;
    });
  }
  function recordManualTaste(kind,item,source,owner) {
    if (!owner || owner!==tasteOwner() || !item?.id) return;
    Promise.resolve(recordTaste({kind,source,id:String(item.id),title:item.title,tags:item.tags,
      adult:isAdult(item),groupId:item.groupId,collectionId:item.collectionId,at:Date.now()})).catch(()=>{});
  }
  const tasteEventKey=e=>JSON.stringify([e.kind,e.source,e.id,e.episodeId,e.sessionId]);
  const tasteSending=new Map();
  function flushTaste(owner=tasteOwner()) {
    if (!owner || owner==='guest' || owner!==tasteOwner()) return Promise.resolve();
    if (tasteSending.has(owner)) return tasteSending.get(owner);
    const drain=async()=>{
      while(owner===tasteOwner()) {
        const batch=(tasteRead(owner).events||[]).filter(e=>!fromArchive(e)).slice(0,48);
        if(!batch.length)return;
        await tasteRequest('/api/taste',{change:{type:'event',events:batch}});
        if(owner!==tasteOwner())return;
        const latest=tasteRead(owner), delivered=new Map(batch.map(e=>[tasteEventKey(e),e.at]));
        if(!tasteWrite(owner,{...latest,events:(latest.events||[]).filter(e=>!delivered.has(tasteEventKey(e)) || e.at>delivered.get(tasteEventKey(e)))}))return;
      }
    };
    const request=Promise.resolve().then(drain).catch(()=>{}).finally(()=>tasteSending.delete(owner));
    tasteSending.set(owner,request);
    return request;
  }
  function recordTaste(event) {
    const owner=tasteOwner();
    if (!owner || !event.source || !event.id) return;
    const store=tasteRead(owner);
    const saved=tasteWrite(owner,{...store,events:[event,...(store.events||[]).filter(e=>tasteEventKey(e)!==tasteEventKey(event))].slice(0,600)});
    if(owner!=='guest') {
      if(!saved)
        return tasteRequest('/api/taste',{change:{type:'event',events:[event]}});
      return flushTaste(owner);
    }
  }
  const tasteExposureCards=new WeakMap(), tasteExposureRecent=new Map();
  const tasteExposureObserver=typeof IntersectionObserver==='function' ? new IntersectionObserver(entries=>{
    for(const entry of entries) {
      const card=entry.target, info=tasteExposureCards.get(card);
      if (!info || !card.isConnected || info.owner!==tasteOwner()) {
        tasteExposureObserver.unobserve(card);
        continue;
      }
      if(!entry.isIntersecting || entry.intersectionRatio<0.5 || document.hidden)continue;
      tasteExposureObserver.unobserve(card);
      const {item,owner}=info, source=item.source||cur(), at=Date.now();
      const key=JSON.stringify([owner,source,item.id]);
      if(at-(tasteExposureRecent.get(key)||0)<3600000)return;
      tasteExposureRecent.set(key,at);
      if(tasteExposureRecent.size>500)tasteExposureRecent.delete(tasteExposureRecent.keys().next().value);
      Promise.resolve(recordTaste({kind:'seen',source,id:String(item.id),title:item.title,tags:item.tags,
        adult:isAdult(item),groupId:item.groupId,collectionId:item.collectionId,at})).catch(()=>{});
    }
  },{threshold:0.5}) : null;
  function observeTasteExposure(card,item) {
    const owner=tasteOwner();
    if(!owner || !item.id || !tasteExposureObserver)return;
    tasteExposureCards.set(card,{item,owner});
    tasteExposureObserver.observe(card);
  }
  let tasteBatch=0,tasteExclude=[];
  function tasteIdentityChanged() {
    tasteBatch=0;tasteExclude=[];
    tasteExposureObserver?.disconnect();
    tasteUi?.close();
    offlinePage?.clearRecommendations();
    // 旧版同页登录或退出不能沿用上一个账号的精选。详情返回时也重新取本账号的片单。
    if(discovery?.dailyState?.()){
      hideHero();
      $('grid').replaceChildren();
    }
    if (state.mode==='foryou') loadForYou();
    else if (state.mode==='home') {
      if(!$('grid').childElementCount)return loadHome();
      discovery?.clear();
      if (state.items.length && !$('grid').classList.contains('hidden')) renderItems(withoutHero(state.items),false);
    } else if (state.mode==='settings' && ['home','foryou'].includes(sourcePage.origin?.nav)) {
      discovery?.clear();
      $('grid').replaceChildren();
      sourcePage.origin.refreshTaste=true;
    }
  }
  function refreshForYou() {
    tasteBatch++;
    return loadForYou(true);
  }
  function forYouNote(r) {
    return r?.basis?.mode==='similar' ? '按你的观看行为和题材偏好推荐' : '先为你精选热门短剧';
  }
  function loadForYou(nextBatch) {
    if (nextBatch !== true) { tasteBatch=0; tasteExclude=[]; }
    backNav.visit('foryou');
    setView('home'); setNav('foryou'); showNotice('');
    state.searching = false;
    state.hasMore = false;
    var seq = nextReq();
    var act = function () { loadForYou(); };
    state.aggregate = false; state.aggGroups = [];
    state.mode = 'foryou'; state.tid = ''; state.q = ''; state.page = 1; state.classes = [];
    hideHero(); hideChipbar();
    setListHead({ kicker: '专属片单', title: '猜你喜欢', sub: '根据你的观看记录实时计算', unit: '部短剧', loading: true });
    $('chips').textContent = ''; $('grid').textContent = ''; $('btnMore').classList.add('hidden');
    setEmptyState('正在为你挑选…');
    setAutoMore(false); state.loadingMore = true;
    var done = function () { if (isCurrent(seq)) { state.loadingMore = false; setAutoMore(false); } };
    return tasteRequest('/api/for-you',{batch:tasteBatch,exclude:tasteExclude}).then(function (r) {
      done();
      if (!isCurrent(seq)) return;
      state.failedAction = null;
      state.items = (r && r.items) || [];
      tasteExclude=[...new Set([...state.items.map(it=>it.source+'|'+it.id),...tasteExclude])].slice(0,5000);
      renderItems(state.items, false);
      showNotice(forYouNote(r));
      if (!state.items.length) {
        if (r.basis?.exhausted) setEmptyState('已看完这批推荐', { note:'暂时没有更多可推荐作品。',retry:act,retryText:'从头浏览' });
        else setEmptyState('暂无符合条件的推荐', { note: '多看几部之后这里会变成专属推荐。', retry: act, retryText: '重新加载' });
      }
    }).catch(function (e) {
      done();
      if (!isCurrent(seq)) return;
      state.failedAction = act;
      showError(e);
    });
  }

  function setNav(id) {
    [['btnHome','home'], ['btnRecommend','recommend'], ['btnForYou','foryou'], ['btnOffline','offline']].forEach(function (pair) {
      var button = $(pair[0]), selected = id === pair[1];
      if (!button) return;
      button.classList.toggle('active', selected);
      if (selected) button.setAttribute('aria-current', 'page');
      else button.removeAttribute('aria-current');
    });
  }

  function setAutoMore(show) {
    var el = $('autoMore');
    if (el) el.classList.toggle('hidden', !show);
  }

  // 划到底部自动加载下一页；分页按钮仍保留作为兜底
  var AUTO_MODES = { home: 1, category: 1, search: 1, recommend: 1 };
  var autoLockAt = 0;
  // 结果不足一屏时会连续自动补页；给个上限，避免源忽略 page 参数时无限自增。
  // P1(#2)：预算按「本次列表会话」计，滚动事件不再重置它（旧实现一滚动就归零 → 上限形同虚设）；
  // 只有用户显式点「加载更多」才会再续一次预算。
  var AUTO_BUDGET_MAX = 5;
  var autoBudget = 0;

  // 一页结果的 id 集合签名：连续两页完全相同 → 源忽略了 page 参数，直接判定到底。
  function pageSig(items) {
    return (items || []).map(function (it) {
      return (it && it.source ? it.source : '') + '|' + (it && it.id != null ? it.id : '');
    }).sort().join('\u0001');
  }

  // 空态「重试」按钮 / 断网恢复都走这里：重跑当前视图对应的动作。
  function retryCurrent() {
    if (state.mode === 'search' && state.q) { $('q').value = state.q; return doSearch(); }
    if (state.mode === 'category' && state.tid) return loadCategory(state.tid);
    if (state.mode === 'recommend') return loadRecommend();
    if (state.mode === 'foryou') return loadForYou();
    return loadHome();
  }

  function maybeAutoMore() {
    if (!AUTO_MODES[state.mode] || !state.hasMore || state.loadingMore) return;
    if (state.mode==='search' && (!state.items.length || state.aggGroups.some(g=>g.error && g.hasMore))) return;
    if (!$('detail').classList.contains('hidden')) return;
    // 结果少时页面撑不满一屏（没有滚动条），此时也算「到底」，否则第二页永远加载不出来
    var doc = document.documentElement;
    var fits = doc.scrollHeight <= window.innerHeight + 200;
    if (!fits && window.innerHeight + window.scrollY < doc.scrollHeight - 600) return;
    if (Date.now() - autoLockAt < 600) return;
    if (autoBudget >= AUTO_BUDGET_MAX) return;
    autoLockAt = Date.now();
    autoBudget += 1;
    loadMore();
  }

  // 每个源独立翻页，按批次合并排序。卡片按平台和作品 ID 复用。
  let searchFilter = '';
  function paintSearch() {
    const groups=state.aggGroups, grid=$('grid'), related=$('searchRelated'), filters=$('searchFilters');
    const anchor=window.scrollY>100 && Array.from(grid.children).find(c=>c.getBoundingClientRect().top>=0);
    const top=anchor && anchor.getBoundingClientRect().top;
    const available=groups.filter(g=>g.count>0);
    const active=groups.filter(g=>!searchFilter || searchFilter===g.id);
    const rows=active.flatMap(g=>g.items).sort(TitleSearch.compare);
    const main=rows.filter(it=>it.match.kind==='main');
    const loading=groups.filter(g=>g.loading).length;
    const bad=groups.filter(g=>g.error);
    const note=active.filter(g=>g.note && (!state.aggregate || g.id!=='huolong' || searchFilter)).map(g=>state.aggregate?g.name+' · '+g.note:g.note);
    state.items=main;
    state.hasMore=!loading && active.some(g=>g.hasMore);
    $('btnMore').classList.toggle('hidden',!state.hasMore);
    const status=state.aggregate ? ['已检索 '+(groups.length-loading)+' / '+groups.length+' 个平台'] : [groups[0]?.name || ''];
    if(bad.length)status.push('暂不可用 · '+bad.map(g=>g.name).join('、'));
    if(!loading && note.length)status.push(...note);
    $('lhSub').textContent=status.join('　');
    filters.replaceChildren();
    if(state.aggregate && available.length) {
      for(const g of [{id:'',name:'全部',count:groups.reduce((n,x)=>n+x.count,0)},...available]){
        const b=subText(filters,'button','chip',g.name+' '+g.count);
        b.type='button';
        b.setAttribute('aria-pressed',String(g.id===searchFilter));
        b.classList.toggle('active',g.id===searchFilter);
        b.onclick=()=>{
          if(g.id===searchFilter)return;
          searchFilter=g.id;
          paintSearch();
          filters.querySelector('[aria-pressed=true]')?.focus({preventScroll:true});
        };
      }
    }
    function syncCards(parent,items) {
      const nodes=items.map(item=>item.node || (item.node=makeCard(item)));
      const keep=new Set(nodes);
      for(const old of Array.from(parent.children))if(!keep.has(old))old.remove();
      nodes.forEach((n,i)=>{if(parent.children[i]!==n)parent.insertBefore(n,parent.children[i] || null);});
    }
    syncCards(grid,main);
    for(const [kind,label] of [['similar','相似剧名'],['topic','相关题材']]) {
      const items=rows.filter(it=>it.match.kind===kind);
      let section=related.querySelector('.'+kind);
      if(!items.length){section?.remove();continue;}
      if(!section) {
        section=subText(related,'details',kind,'');
        subText(section,'summary','','');
        subText(section,'div','grid','');
        if(kind==='similar')related.prepend(section);
      }
      section.firstChild.textContent=label+' · '+items.length;
      section.lastChild.classList.toggle('compact',grid.classList.contains('compact'));
      syncCards(section.lastChild,items);
    }
    if(main.length)clearEmptyState();
    else if(loading)setEmptyState('搜索中…');
    else if(bad.length && bad.length===groups.length)setEmptyState('搜索暂不可用',{retry:retryCurrent});
    else setEmptyState('没有找到与「'+state.q+'」匹配的剧名',{
      note:rows.length?'可展开下方的相关结果':'试试缩短剧名，或用空格分隔关键词',
      retry:bad.length?retryCurrent:null
    });
    syncListCount();
    if(anchor?.isConnected)window.scrollBy(0,anchor.getBoundingClientRect().top-top);
  }

  async function aggFetchPage(append) {
    const seq=reqSeq, groups=state.aggGroups, word=state.q;
    const pending=groups.filter(g=>!append || (g.hasMore && (!searchFilter || g.id===searchFilter)));
    let timer;
    const live=()=>seq===reqSeq && groups===state.aggGroups;
    for(const g of pending){g.loading=true;g.error=false;}
    state.hasMore=false;
    $('btnMore').classList.add('hidden');
    await Promise.all(pending.map(async g=>{
      try{
        const next=g.page+1;
        const params={source:g.id,q:word,page:next};
        if(g.continueExtra)params.extra=1;
        const r=await api('/api/search',params,{timeoutMs:LIST_TIMEOUT_MS});
        if(!live())return;
        const incoming=r.fallback ? [] : r.items || [];
        const seen=new Set(g.items.map(it=>it.id));
        const prior=g.items.length;
        for(const it of incoming){
          if(!it.id || seen.has(it.id))continue;
          const match=it.match || TitleSearch.match(g.query,it);
          if(!match)continue;
          seen.add(it.id);
          g.items.push({...it,id:it.id,source:g.id,sourceName:state.aggregate?g.name:'',sourceOrder:g.order,match});
          if(match.kind==='main')g.count++;
        }
        g.page=next;
        g.continueExtra=!!r.continueExtra;
        g.hasMore=!r.fallback && !!r.hasMore && (r.explicitPages || g.items.length>prior);
        g.note=r.partial?'部分检索未完成':r.note || '';
      }catch(e){g.error=true;}
      finally{
        g.loading=false;
        if(live() && !timer)timer=setTimeout(()=>{timer=null;if(live())paintSearch();},300);
      }
    }));
    clearTimeout(timer);
    if(!live())return;
    state.failedAction=groups.some(g=>g.error)?retryCurrent:null;
    state.searching=false;
    state.loadingMore=false;
    state.page=Math.max(1,...groups.map(g=>g.page));
    setAutoMore(false);
    paintSearch();
    if(state.hasMore && state.items.length)setTimeout(()=>{if(live())maybeAutoMore();},700);
  }

  function doSearch() {
    if(noPlatforms())return loadHome();
    const q=$('q').value.trim();
    // 旧路由或重试不能把疑似链接再次作为普通搜索词发送给来源。
    if(isSeriesLink(q)){$('q').value='';return loadHome();}
    if(!q){loadHome();return;}
    backNav.visit('search',q);
    nextReq();
    setView('home');setNav('');showNotice('');
    state.mode='search';state.q=q;state.page=1;state.tid='';state.items=[];
    state.searching=true;state.hasMore=false;state.loadingMore=false;
    autoBudget=0;setAutoMore(false);searchFilter='';
    state.aggregate=cur()==='__all';
    const list=state.aggregate?state.sources.filter(s=>s.id):[{id:cur() || 'hongguo',name:sourceLabel(cur())}];
    const query=TitleSearch.compile(q);
    state.aggGroups=list.map((s,order)=>({id:s.id,name:s.name,query,order,page:0,count:0,items:[]}));
    state.failedAction=retryCurrent;
    $('chips').textContent='';$('grid').textContent='';$('btnMore').classList.add('hidden');
    hideHero();hideChipbar();
    setListHead({kicker:'搜索结果',title:q,sub:state.aggregate?'正在检索 '+list.length+' 个平台':sourceLabel(cur()),unit:'条结果',loading:true});
    setEmptyState('搜索中…');
    return aggFetchPage(false);
  }

  function updateDescMore(d) {
    var btn = $('dDescMore');
    var hero = $('detail') && $('detail').querySelector('.detail-hero');
    if (hero) hero.classList.remove('desc-open');
    if (!btn) return;
    btn.setAttribute('aria-expanded', 'false');
    btn.textContent = '展开简介';
    var text = String(d && d.desc || '').trim();
    var cutoff = synopsisEnd(text, window.innerWidth <= 680 ? 32 : 64);
    var desc = $('dDesc');
    desc.textContent = text.slice(0, cutoff);
    if (cutoff < text.length) {
      var rest = document.createElement('span');
      rest.className = 'desc-rest';
      rest.textContent = text.slice(cutoff);
      desc.appendChild(rest);
    }
    btn.classList.toggle('hidden', cutoff === text.length);
  }

  function setDetailBackdrop(src) {
    var bd = $('dBackdrop'); if (!bd) return;
    bd.style.backgroundImage = src ? 'url("' + String(src).replace(/"/g, '%22') + '")' : 'none';
  }

  // 详情和列表共用页面，返回时保留原筛选、位置与翻页方式。
  var detailOrigin = null;
  function returnToList() {
    if (backNav.back()) return;
    var origin = detailOrigin;
    detailOrigin = null;
    nextReq();
    state.pendingPlay = null;
    state.pendingResume = null;
    if (!origin || !$('grid').children.length) return loadHome();
    setView('home');
    state.mode = origin.mode;
    if(state.mode==='home')discovery?.activity?.load().catch(()=>{});
    setNav(origin.nav);
    if (origin.focus && origin.focus.isConnected) origin.focus.focus({ preventScroll: true });
    window.scrollTo(0, origin.y);
  }

  function openDetail(id, src, playFeatured) {
    if(!hasPlatform(src||cur())){toast('该平台不可用');return Promise.resolve();}
    if (!adultEnabled() && matureSource(src || cur())) return openBrandHome();
    backNav.visit('detail',id,src);
    if (state.mode !== 'detail') {
      detailOrigin = { mode: state.mode, nav:state.mode, y: window.scrollY, focus: document.activeElement };
    }
    // 取视图令牌：连点两部剧时，慢响应晚到会被判过期丢弃，避免「点 A 显示 B」。
    var seq = nextReq();
    state.viewSource = src || (state.source === '__all' ? '' : cur());
    state.detail = null;
    updateDownloadBtn();
    setView('detail');
    $('detail').classList.remove('is-premiere');
    $('dTitle').textContent = '加载中…'; $('dMeta').textContent = ''; $('dDesc').textContent = ''; $('dTags').textContent = '';
    $('dStart').classList.add('hidden');
    window.AikanEpisodes?.resetDetail();
    bindPoster($('dCover'), PLACEHOLDER); $('dEps').textContent = ''; $('dLines').textContent = '';
    $('dSeasons').textContent = ''; $('dSeasons').classList.add('hidden');
    $('dSource').textContent = '';
    $('dLinked').classList.add('hidden');
    $('dOfficial').classList.add('hidden');
    $('dOfficial').removeAttribute('href');
    $('dPlaylist').disabled=true;
    $('dFollow').disabled = true;
    syncSubButton();
    $('dFollow').title = '';
    $('dResume').classList.add('hidden');
    updateDescMore(null);
    setDetailBackdrop('');
    $('dEpsTitle').textContent = '选集';
    $('dEpsSub').textContent = '正在加载剧集…';
    $('dEpCount').textContent = '0';
    return api('/api/detail', { source: state.viewSource, id: id }).then(function (d) {
      if (!isCurrent(seq)) return;
      // 只允许本次请求的剧目使用“官方暂未提供分季”的证据。
      if (d.noSeasonTable === true && (d.source !== state.viewSource || d.id !== String(id))) delete d.noSeasonTable;
      const verified=d.source==='hongguo'&&d.source===state.viewSource&&String(d.id)===String(id);
      if(d.premiere&&(!verified||d.premiere.status!=='upcoming'||d.playable!==false||d.episodes?.length||
          d.lines?.some(line=>line.episodes?.length)))delete d.premiere;
      if(verified&&playFeatured?.wishKey)detailWishes.set(d,playFeatured);
      state.detail = d; state.line = 0;
      if (d.source) state.viewSource = d.source;
      state.localFiles = { detail:d, items:new Map(), at:0 };
      if(!d.premiere)refreshLocalIndex();
      $('dSource').textContent = sourceLabel(state.viewSource);
      $('dTitle').textContent = d.title || '未命名';
      $('dMeta').textContent = d.facts?.displayTotal
        ? [d.facts.displayTotal+' 集', d.facts.playable?'本地可播 '+d.facts.playable+' 集':''].filter(Boolean).join(' · ')
        : d.remarks || '';
      $('dMeta').title = d.facts?.listed?'平台标注 '+d.facts.listed+' 集':d.remarks || '';
      renderTagEls($('dTags'), d.tags, 'dtag'); window.AikanEpisodes?.facts(d,makeIcon);
      updateDescMore(d);
      itemPoster($('dCover'),d.cover,d.title,state.viewSource,d.id,d.tags,d.remoteCover,setDetailBackdrop);
      $('dLinked').classList.toggle('hidden', d.canLinkMedia !== true);
      $('dLinked').classList.toggle('on', d.linkedMedia === true);
      setIconLabel($('dLinked'), 'link', d.linkedMedia ? '编辑授权片单' : '授权片单');
      if (d.officialUrl) {
        $('dOfficial').href = d.officialUrl;
        $('dOfficial').classList.remove('hidden');
      }
      $('dPlaylist').disabled=!playlists;
      if(d.premiere){
        $('detail').classList.add('is-premiere');
        $('dMeta').textContent=$('dMeta').title='待上线 · '+premiereDate(d);
        state.pendingPlay=state.pendingResume=null;
        renderEps(d,0);updateDetailActions();syncSubButton();
        window.scrollTo(0,0);
        return;
      }
      $('dFollow').disabled = !!(d.officialUrl || d.localIndex) && !d.totalEpisodes;
      if ($('dFollow').disabled) $('dFollow').title = '原站未提供可核实的集数，暂时只能收藏';
      renderSeasons(d); renderLines(d); renderEps(d, 0);
      updateResumeBar(d); updateDetailActions(); updateDownloadBtn(); syncSubButton();
      var pr = state.pendingResume; state.pendingResume = null;
      if(playFeatured?.resume){
        const h=playFeatured.resume;
        if(h.id!==d.id||h.source!==state.viewSource||!visibleHistory().some(r=>r.id===h.id&&r.source===h.source&&r.at===h.at)){
          toast('观看记录已变化，请重新选择分集');
        }else{
          const li=h.lineIdx||0,episodes=d.lines?.[li]?.episodes;
          const choice=window.AikanActivity.resolve(h,episodes,d.provisional||d.orderPending||d.numberConflict);
          if(choice.ep)playEpisode(li,episodes.indexOf(choice.ep),choice.position);
          else toast(choice.message);
        }
        pr=null;
      }
      if (playFeatured === true && !pr && state.pendingPlay == null) {
        // 仅通过现有分集身份和播放入口续播，不以页面序号替代分集 ID。
        const entry = histGet(state.viewSource, d.id);
        if (entry?.pos) pr = entry.dur && entry.pos >= entry.dur-2 ? {...entry,pos:0} : entry;
        else if (d.lines?.[0]?.episodes?.length) $('dStart').click();
      }
      if (pr && pr.id === d.id) {
        var resume = historyForDetail(d, pr);
        if (resume) playEpisode(resume.lineIdx || 0, resume.epIdx || 0, resume.pos || 0);
        else toast('上次观看的分集暂不可用，请重新选集');
      }
      var pp = state.pendingPlay; state.pendingPlay = null;
      if (pp !== null && pp !== undefined && !(pr && pr.id === d.id)) {
        // 换源检索与详情返回之间目录仍可能变化，按分集身份复核一次。
        var target = typeof pp === 'number' ? (d.provisional ? -1 : pp) : fallbackIndex(d, pp);
        if (target >= 0) playEpisode(0, target, 0);
        else toast('目标分集暂不可用，请重新选集');
      }
      window.scrollTo(0, 0);
    }).catch(function (e) {
      if (!isCurrent(seq)) return;
      state.pendingResume = null; state.pendingPlay = null;
      $('dTitle').textContent = '打开失败';
      showError(e);
    });
  }

  // 季选择器：只有一季时不显示（老片/单季剧不引入多余 UI）。
  // 季在上游是不共享 id 的独立作品，所以切季 = 换 id 重新拉详情；
  // openDetail 已有 nextReq/isCurrent 防错播，历史键 source|id 让每季进度天然隔离。
  function renderSeasons(d) {
    var box = $('dSeasons'); if (!box) return;
    box.textContent = '';
    var list = Array.isArray(d.seasons) ? d.seasons : [];
    if (list.length <= 1) { box.classList.add('hidden'); return; }
    box.classList.remove('hidden');
    var label = document.createElement('span');
    label.className = 'seasons-label';
    label.textContent = '季';
    box.appendChild(label);
    list.forEach(function (s) {
      var b = document.createElement('button');
      var count = s.playable === false ? s.episodes : s.facts?.displayTotal || s.episodes;
      b.className = 'chip season' + (s.current ? ' active' : '') + (s.playable ? '' : ' disabled');
      b.textContent = s.season ? '第 ' + s.season + ' 季' : (s.title || '未命名季');
      if (count || s.status) subText(b, 'small', '', count ? count + ' 集' : s.status);
      if (s.current) b.setAttribute('aria-current','true');
      b.title = (s.title || '') + (s.remarks ? ' · ' + s.remarks : '') + (s.status && s.status !== s.remarks ? ' · ' + s.status : '');
      if (s.current || !s.playable) b.disabled = true;
      else b.addEventListener('click', function () { switchSeason(s.id, s.season); });
      box.appendChild(b);
    });
  }

  function switchSeason(id, season) {
    if (!id) return;
    if (state.detail && String(state.detail.id) === String(id)) return;
    toast('正在切换到第 ' + (season || '') + '季…');
    openDetail(String(id), state.viewSource);
  }

  function renderLines(d) {
    var box = $('dLines'); box.textContent = '';
    if (!d.lines || d.lines.length <= 1) return;
    d.lines.forEach(function (l, i) {
      var b = document.createElement('button');
      b.className = 'chip' + (i === state.line ? ' active' : '');
      b.textContent = l.name + '（' + l.episodes.length + '）';
      b.addEventListener('click', function () { state.line = i; renderLines(d); renderEps(d, i); });
      box.appendChild(b);
    });
  }

  // 每份索引只属于一次详情加载，切季后的旧响应不能污染当前列表。
  function stopLocalIndex() {
    if (state.localFiles) clearTimeout(state.localFiles.timer);
    state.localFiles = null;
  }

  function refreshLocalIndex() {
    var current = state.localFiles;
    if (globalThis.aikanFamily?.can('offline')===false||!current || current.detail !== state.detail || state.mode !== 'detail') return Promise.resolve();
    if (current.pending) return current.pending;
    clearTimeout(current.timer);
    var d = current.detail;
    current.pending = api('/api/downloads/local', { source: d.source, id: d.id },
      { timeoutMs: 3000, cache: 'no-store' }).then(function (result) {
      if (state.localFiles !== current || result.source !== d.source || String(result.id) !== String(d.id)) return;
      var items = new Map();
      result.items.forEach(function (item) {
        if (/^\/api\/downloads\/[\w-]+\/episodes\/\d+$/.test(item.file)) items.set(String(item.id), item);
      });
      current.items = items;
      current.active = result.active;
      current.at = Date.now();
      paintLocalStatus();
    }).catch(function () {
      // 临时不可达不清空已有标记，播放文件时服务器会再次核对。
      current.active = true;
    }).finally(function () {
      current.pending = null;
      if (state.localFiles !== current || document.hidden) return;
      current.timer = setTimeout(refreshLocalIndex, current.active ? 4000 : 45000);
    });
    return current.pending;
  }

  function paintLocalStatus() {
    var d = state.detail, line = d && d.lines[state.line];
    if (!line || !state.localFiles || state.localFiles.detail !== d) return;
    var cells = $('dEps').querySelectorAll('.ep'), count = 0;
    var drawer = $('pEpisodePanel').classList.contains('open') ? $('pEpList').querySelectorAll('.p-epbtn') : [];
    line.episodes.forEach(function (ep, index) {
      var done = !!localEpisode(ep);
      if (done) count++;
      var button = cells[index] && cells[index].querySelector('.epdl');
      if (button && button.classList.contains('done') !== done) {
        button.classList.toggle('done', done);
        button.title = done ? '已下载，点击本地播放' : '下载本集';
        button.setAttribute('aria-label', (done ? '已下载，播放本地视频 ' : '下载') + watchLabel(ep, '第 ' + (index+1) + ' 集'));
        setIconLabel(button, done ? 'check' : 'download');
      }
      if (drawer[index]) markLocalDrawer(drawer[index], ep);
    });
    var hint = count ? '已下载 ' + count + ' 集 · 优先本地播放' : (line.name ? line.name + ' · ' : '') + '点击任意一集开始播放';
    var notice = d.provisional ? '' : d.numberConflict ? '分集编号冲突，' +
      (d.gapLabel ? d.gapLabel.replace(/暂未提供$/, '待核实') : '仅展示已核实分集') :
      d.gapLabel || (d.numberRepaired ? '已按官方目录核实集号' : '');
    if (d.gapLabel&&globalThis.aikanFamily?.can('subscribe')!==false&&globalThis.aikanFamily?.can('download')!==false) notice += ' · 开启订阅补集后定时复查';
    updateText($('dEpsSub'), notice ? notice + (count ? ' · ' + hint : '') : hint);
  }

  function markLocalDrawer(button, ep) {
    var done = !!localEpisode(ep);
    var label = done ? '已下载' : '在线播放';
    button.title = watchLabel(ep, '') + ' · ' + label;
    button.setAttribute('aria-label', button.title);
    if (button.classList.contains('downloaded') === done) return;
    button.classList.toggle('downloaded', done);
    if (done) button.appendChild(makeIcon('check'));
    else button.querySelector('.icon').remove();
  }

  document.addEventListener('visibilitychange', function () {
    if (!document.hidden && state.localFiles) refreshLocalIndex();
  });

  function renderEps(d, lineIdx) {
    var box = $('dEps'); box.textContent = '';
    if(d.premiere){
      $('dEpsTitle').textContent='等待首播';
      $('dEpCount').textContent='';
      $('dEpsSub').textContent=globalThis.aikanFamily?.can('subscribe')===false?'红果暂未发布正片。':
        '可提前预约，选择上线后自动下载或仅接收站内提醒。';
      return;
    }
    var line = d.lines && d.lines[lineIdx];
    var start = $('dStart');
    var first = line && line.episodes[0];
    start.classList.toggle('hidden', !first);
    if (first) setIconLabel(start, 'play', '播放' + watchLabel(first, '第 1 集'));
    if (window.AikanEpisodes) window.AikanEpisodes.start(lineIdx,first,setIconLabel);
    if (!line) {
      if (d.localIndex) {
        $('dEpCount').textContent = String(d.totalEpisodes || '—');
        $('dEpsTitle').textContent = '黄豆本地剧库';
        $('dEpsSub').textContent = d.canLinkMedia ? '更新本地索引后可检查追更。绑定授权片单后可播放和下载。' :
          '此处仅同步剧目和集数。更新本地索引后可检查追更。';
        return;
      }
      $('dEpCount').textContent = d.officialUrl ? String(d.totalEpisodes || '—') : '0';
      $('dEpsTitle').textContent = d.officialUrl ? '原站剧集' : '选集';
      $('dEpsSub').textContent = d.canLinkMedia ? '暂无可播放分集，可通过授权片单添加自己的媒体链接。' : d.officialUrl
        ? '本站仅展示剧目信息，请前往原站查看可观看的分集。' : '暂无可播放剧集';
      return;
    }
    $('dEpsTitle').textContent = d.linkedMedia ? '授权片单' : d.officialUrl ? '可播放分集' : '选集';
    $('dEpCount').textContent = (d.facts?.displayTotal && d.facts.displayTotal !== line.episodes.length ? '本线路 ' : '') + line.episodes.length;
    var h = historyForDetail(d, histGet(state.viewSource, d.id));
    line.episodes.forEach(function (ep, i) {
      var cls = 'ep';
      if (h && h.lineIdx === lineIdx) {
        if (i === h.epIdx) cls += ' current';
        else if (i < h.epIdx) cls += ' seen';
      }
      var cell = document.createElement('div'); cell.className = cls;
      var b = document.createElement('button'); b.type = 'button'; b.className = 'ep-play';
      b.textContent = watchLabel(ep, '第 ' + (i + 1) + ' 集');
      b.title = b.textContent;
      b.addEventListener('click', function () { playEpisode(lineIdx, i); });
      // 单集下载入口：少一步（不必先开「下载」弹窗），点角标直接加入下载任务。
      var dl = document.createElement('button'); dl.type = 'button';
      dl.className = 'epdl';
      dl.appendChild(makeIcon('download'));
      dl.title = '下载本集';
      dl.setAttribute('aria-label', '下载' + b.textContent);
      dl.addEventListener('click', function (ev) {
        ev.stopPropagation();
        ev.preventDefault();
        if (localEpisode(ep)) playEpisode(lineIdx, i);
        else if(globalThis.aikanFamily?.can('download')!==false) quickDownloadEp(i, dl);
      });
      cell.appendChild(b); cell.appendChild(dl);
      box.appendChild(cell);
    });
    insertEpisodeGaps(box, d, line.episodes);
    window.AikanEpisodes?.detail(box);
    paintLocalStatus();
  }

  // 当前集高亮统一用 .current（renderEps 也用这一套），旧的 .active 会和历史渲染出的
  // .current 同时存在，出现「两集都是当前集」。已看集同步用 .seen。
  function markActiveEp(lineIdx, epIdx) {
    var kids = $('dEps').querySelectorAll('.ep');
    var sameLine = state.line === lineIdx;
    for (var i = 0; i < kids.length; i++) {
      kids[i].classList.toggle('current', sameLine && i === epIdx);
      kids[i].classList.toggle('seen', sameLine && i < epIdx);
    }
    if (sameLine && kids[epIdx]) window.AikanEpisodes?.locateDetail();
  }

  // 仅本次打开播放器有效，以分集对象区分剧、季和线路。短暂停留不进入持久历史。
  var sessionPositions = new WeakMap();
  function rememberEpisode(v, automatic) {
    if (!watch.episode || state.epSwitching || watch.id !== state.srcEpKey ||
        watch.id !== state.mediaReadyEp || state.localTarget?.pending || v.seeking) return;
    if (automatic || watch.finished || v.ended) {
      sessionPositions.delete(watch.episode);
    } else if (Number.isFinite(v.duration) && v.currentTime > 0 && v.currentTime < v.duration) {
      sessionPositions.set(watch.episode,v.currentTime);
    }
  }

  // recovering=true 表示这是假结束后的自动恢复：保留「每集只恢复一次」标志，防止恢复→再假结束的死循环。
  function playEpisode(lineIdx, epIdx, startAt, trigger, recovering, onlineOnly) {
    // 滑动属于手动选集，仅沿用自动连播保持控制栏状态的行为。
    var autoNext = trigger === true, swipe = trigger === 'swipe';
    var keepControls = autoNext || swipe;
    if (!swipe) clearSwipeMotion();
    var lastFrame = tailFrame;
    clearNextFrame();
    var d = state.detail; if (!d) return;
    var line = d.lines[lineIdx]; if (!line) return;
    var ep = line.episodes[epIdx]; if (!ep) return;
    if (localPreference && localPreference.owner !== dramaKey()) localPreference = localProbe = null;
    stopRateHold();
    // 仅保留即将播放的那集，最终还要比对实际地址和播放方式。
    stopPrefetch(episodePlayKey(lineIdx, epIdx));
    // 换集期间先锁住自动连播：旧 video 还停在片尾，/api/play 尚未回来时它的
    // timeupdate/ended 不能再次触发 scheduleAutoNext，否则一次自动连播会连跳两集。
    if (watch && !recovering) {
      var leaving = $('video');
      sampleWatch(leaving,'pause');
      if(typeof viewingPlayer!=='undefined')viewingPlayer?.end(watch);
      saveProgress(leaving);
      rememberEpisode(leaving,autoNext);
      if (!autoNext && !startAt && watch.episode !== ep) startAt = sessionPositions.get(ep) || 0;
    }
    // 只接同一作品中确实已播出的画面；跟手滑动使用自己的双画面轨道，不能叠加第二次切换。
    if (!recovering && !swipeMotion?.committed && !state.epSwitching && state.srcEpKey === epSeekKey() &&
        state.mediaReadyEp === state.srcEpKey && lineIdx === state.line && epIdx !== state.epIdx) {
      holdNextFrame($('video'),lastFrame,epIdx > state.epIdx ? 1 : -1);
    }
    if(!recovering)globalThis.aikanPlayMetrics?.begin({source:d.source||state.viewSource,
      adult:isAdult(d.offline)||isAdult(d),same:watch?.episode===ep,
      next:!!watch&&lineIdx===state.line&&epIdx===state.epIdx+1});
    state.epSwitching = true;
    state.switchWantsPlay = true; // 等待取址时保存目标集的播放/暂停意图，而不是旧媒体节点状态。
    state.autoNextLatch = true;
    $('video').pause(); // 等待新地址时停止上一集的声音。
    syncPlayUi();
    // 换集时立刻丢弃上一集遗留的续播点：旧 video 的 loadedmetadata / 失败重载
    // 晚一步到达时不能把「新一集」直接跳到上一集的 40 多秒。
    state.pendingSeek = 0;
    state.pendingSeekEp = '';
    state.mediaReadyEp = '';
    state.srcEpKey = '';
    state.buffering = true;
    if (!recovering) state.falseEndRecovered = false; // 换集/手动重播才重置；自动恢复保留一次性标志
    state.lastPos = Math.max(0, Math.floor(startAt || 0));
    state.line = lineIdx; state.epIdx = epIdx;
    // 原画、在线播放和转码都在同一层等待片源。未就绪时允许关闭，防止重复点播。
    if ($('player').classList.contains('hidden')) {
      resetPlayerUi();
      $('player').classList.remove('hidden');
      syncPlayerClock();
      document.documentElement.classList.add('player-open');
    }
    hidePlayerError();
    clearDiag();
    showPlayerLoading();
    if (d.offline) {
      if (!startAt && ep!==d.offline.merged) startAt=d.offline.skipStart||0;
      syncPlayerChrome(d,line,ep,!!ep.file);
      startWatch(ep===d.offline.merged || d.offline.external ? null : {source:d.source,id:d.id,title:d.title,cover:d.cover,lineIdx:0,
        lineName:ep.file?line.name:'在线播放',epIdx:ep.index,epName:ep.name,episodeId:ep.id,provisional:!!d.provisional},recovering,autoNext);
      if (ep.file) {
        ++playSeq;
        openLocal(ep, startAt, keepControls);
        return;
      }
      // 取址期间允许退出或换集。停止旧集，不让它的声音、延迟事件或进度落到目标集。
      $('video').pause();
    } else {
      markActiveEp(lineIdx, epIdx);
      syncPlayerChrome(d, line, ep);
      startWatch({
        source: state.viewSource, id: d.id, title: d.title, cover: d.cover,
        lineIdx: lineIdx, lineName: line.name, epIdx: epIdx, epName: ep.name, episodeId: ep.id, provisional:!!d.provisional
      },recovering,autoNext);
    }
    var playKey = episodePlayKey(lineIdx, epIdx);
    var mySeq = ++playSeq;
    var mode = d.offline ? 'offline' : 'detail';
    var index = !d.offline && state.localFiles;
    var warmed = prefetchEl && prefetchEl._next && prefetchEl._next.key === playKey;
    var ready = !onlineOnly && index && (!index.at || (Date.now() - index.at > 2000 && !localEpisode(ep) && (!warmed || index.active)))
      ? refreshLocalIndex() : Promise.resolve();
    ready.then(function () {
      if (mySeq !== playSeq || state.detail !== d || state.mode !== mode) return;
      var local = !onlineOnly && localEpisode(ep);
      if (local) return { localFile: local };
      var prefetched = readPrefetchedPlay(playKey);
      if (prefetched) return prefetched;
      // 快速滑动时沿用正在解析的地址，不等待抽帧结束，也不重复提交播放请求。
      var preview = swipeJobs.get(playKey);
      if (preview?.play && swipeOwner === d && !onlineOnly) return preview.play;
      return resolveEpisodePlay(d,line,ep);
    }).then(function (r) {
      if (!r || state.mode !== mode) return;
      // 过期响应（用户又点了别的集/关了播放器）直接丢弃，避免「点 A 播 B」。
      if (mySeq !== playSeq || state.detail !== d) return;
      if (r.localFile) {
        syncPlayerChrome(d, line, ep, true);
        return openLocal(r.localFile, startAt, keepControls);
      }
      openPlayer(r.url, r.type, startAt, keepControls, r.quality, r);
    }).catch(function (e) {
      if (mySeq !== playSeq || state.detail !== d) return;
      state.epSwitching = false;
      state.switchWantsPlay = false;
      state.autoNextLatch = false;
      syncPlayUi();
      if (!state.srcEpKey) {
        // 目标地址获取失败，旧视频仍绑定上一集。清除它，重试也不能沿用旧集进度。
        destroyHls();
        $('video').removeAttribute('src');
        $('video').load();
        state.qualityOptions = [];
        state.localTarget = null;
      }
      globalThis.aikanPlayMetrics?.fail(e?.code==='TIMEOUT'?'timeout':['NETWORK','OFFLINE'].includes(e?.code)?'network':'source');
      var msg = (e && e.message) || '未知错误';
      if (d.offline) {
        prefetchCache.delete(playKey);
        d.onlineLine = null;
        showPlayerError('原来源无法播放本集：' + msg);
      } else {
        showPlayerError((autoNext && !onlineOnly ? '下一集播放失败：' : '播放失败：') + msg);
      }
    });
  }

  // ---- 倍速（记住选择；登录后随账号跨设备同步到服务端） ----
  var pictureView = window.createPictureView?.($('pStage'), function () {
    return {detail:state.detail, source:state.viewSource, user:state.user};
  }, syncPictureMenu, playerSpace);

  var RATES = [0.75, 1, 1.25, 1.5, 2, 3];
  var RATE_KEY = 'hg_rate_v1';
  var rateSetAt = 0;
  var rateChoice = 0;
  // 未登录用同一 key；登录后按账号隔离成 <key>:u<id>，避免同一浏览器不同账号串味。
  function rateKey() { return state.user ? (RATE_KEY + ':u' + state.user.id) : RATE_KEY; }
  function readLocalRate() {
    var raw = '';
    try { raw = localStorage.getItem(rateKey()) || ''; } catch (e) { /* 隐私模式 / localStorage 被禁用 */ }
    var r = Number(raw);
    return (isFinite(r) && RATES.indexOf(r) !== -1) ? r : null;
  }
  function writeLocalRate(r) { try { localStorage.setItem(rateKey(), String(r)); } catch (e) {} }
  // 读本地缓存；从没存过（首次 / 缓存被清空）就回落到 1.0×。
  function loadRate() {
    var r = readLocalRate();
    state.rate = (r == null) ? 1 : r;
    return state.rate;
  }
  function rateLabel(r) { return (r === 1 ? '1.0' : String(r)) + '×'; }
  // 长按只改变实际播放速度，不写入本地或账号的倍速偏好。
  var rateHold = null;
  var ignoreHoldTap = false;
  var stageClickTimer = null;
  var stageSecondTap = false;
  var stageWakeOnly = false;
  function cancelStageTap() {
    if (stageClickTimer !== null) clearTimeout(stageClickTimer);
    stageClickTimer = null;
  }
  function effectiveRate() { return rateHold && rateHold.active ? 2 : state.rate; }
  // 只在手指拖动时平移真实画面，松手那一帧才冻结旧画面。换源、起播仍在
  // pointerup 内同步开始，绝不等待动画结束，避免移动浏览器丢失有声播放授权。
  var swipeMotion = null;
  // 手势只需要一张可显示的相邻集画面。独立于片尾连播预热，不占用它的播放器或声音。
  var swipeFrames = new Map(), swipeOwner = null;
  function keepSwipeFrame(key, frame) {
    if (!frame || !key) return;
    swipeFrames.delete(key);
    swipeFrames.set(key,frame);
    while (swipeFrames.size > 5) swipeFrames.delete(swipeFrames.keys().next().value);
    if (swipeMotion?.key === key) paintSwipeFrame(swipeMotion,frame);
  }
  function paintSwipeFrame(m, frame) {
    if (m.revealed || !frame || m.panel.querySelector('canvas')) return;
    m.panel.prepend(pictureView ? pictureView.preview(frame) : frame);
    m.panel.classList.add('has-frame');
  }
  function forgetSwipeFrames() {
    for (var job of swipeJobs.values()) job.cancel();
    swipeJobs.clear();
    swipeFrames.clear();
    swipeOwner = null;
  }
  function prepareSwipeFrame(index) {
    var detail = state.detail, line = detail?.lines[state.line], ep = line?.episodes[index];
    if (!ep || document.hidden || (ep.id == null && !ep.file)) return;
    var key = episodePlayKey(state.line,index);
    if (swipeFrames.has(key) || swipeJobs.has(key)) return;
    var local = localEpisode(ep);
    if (!local && ((detail.offline && !onlineAfterRemoval(detail.offline,ep)) || navigator.connection?.saveData)) return;
    var ctrl = new AbortController(), el, hls, img, timer, disposed = false;
    var job = {cancel:finish};
    swipeJobs.set(key,job);
    timer = setTimeout(finish, 14000);
    function finish(frame) {
      if (disposed) return;
      disposed = true;
      clearTimeout(timer);
      ctrl.abort();
      if (img) { img.onload = img.onerror = null; img.removeAttribute('src'); }
      if (hls) hls.destroy();
      if (el) {
        el.onloadedmetadata = el.onloadeddata = el.onseeked = el.onerror = null;
        el.removeAttribute('src'); el.load();
      }
      if (swipeJobs.get(key) !== job) return;
      swipeJobs.delete(key);
      if (frame && frame.tagName === 'CANVAS' && swipeOwner === detail) keepSwipeFrame(key,frame);
    }
    if (local) {
      // 从 NAS 读取小图，无需在手机上同时解码多个 HEVC 或触发额外的降档转码。
      img = new Image();
      img.onload = function () {
        var frame = document.createElement('canvas');
        frame.width = img.naturalWidth; frame.height = img.naturalHeight;
        try { frame.getContext('2d').drawImage(img,0,0); finish(frame); }
        catch (err) { finish(); }
      };
      img.onerror = function () { finish(); };
      img.src = authUrl(local.file + '/preview.jpg');
      return;
    }
    // 在线只解码开头一帧，媒体元素保持静音、暂停且不进入页面，取完即释放。
    var cached = readPrefetchedPlay(key);
    job.play = cached ? Promise.resolve(cached) : resolveEpisodePlay(detail,line,ep,{signal:ctrl.signal});
    job.play.then(function (r) {
      if (disposed || !r?.url || state.detail !== detail || episodePlayKey(state.line,index) !== key) return finish();
      var target = prefetchTarget(r);
      // 第三方直连可能被跨域策略拦截。仅取帧用同一集的站内地址，正片依旧沿用用户的线路偏好。
      var viaSite = r.direct && target.url === r.url && /^\/api\/(?:hls|media)\?/.test(r.proxyUrl);
      var u = authUrl(viaSite ? r.proxyUrl : target.url);
      if (!u || !/^(?:\/api\/|https?:\/\/)/i.test(u)) return finish();
      var isHls = target.type === 'hls' || /\.m3u8(\?|$)/i.test(u);
      el = document.createElement('video');
      el.preload = 'auto';
      el.defaultMuted = el.muted = el.playsInline = true;
      el.setAttribute('webkit-playsinline', '');
      el.onerror = function () { finish(); };
      var capture = function () {
        if (disposed || el.seeking || el.readyState < 2) return;
        var frame = swipeFrame(el,800);
        if (!frame) return;
        if (!cached && !readPrefetchedPlay(key)) {
          prefetchCache.set(key,{key:key,at:Date.now(),play:r,url:r.url,previewOnly:true});
          trimPrefetch();
        }
        finish(frame);
      };
      el.onloadedmetadata = function () {
        if (isFinite(el.duration) && el.duration > 1) el.currentTime = Math.min(1,el.duration/4);
      };
      el.onseeked = el.onloadeddata = capture;
      if (isHls && window.Hls?.isSupported()) {
        hls = new window.Hls({startPosition:0,maxBufferLength:1,maxMaxBufferLength:2,
          maxBufferSize:2*1024*1024,backBufferLength:0});
        hls.on(window.Hls.Events.ERROR,function (_,d) { if (d.fatal) finish(); });
        hls.loadSource(u);
        hls.attachMedia(el);
      } else el.src = u;
    }).catch(function () { finish(); });
  }
  function prepareSwipeNeighbours(v) {
    if (v !== $('video') || !navigator.maxTouchPoints || state.epSwitching || document.hidden ||
        !$('pStage').animate || window.matchMedia('(prefers-reduced-motion: reduce)').matches ||
        $('player').classList.contains('hidden') || !state.detail || state.srcEpKey !== epSeekKey()) return;
    if (swipeOwner !== state.detail) {
      forgetSwipeFrames();
      swipeOwner = state.detail;
    }
    var i = state.epIdx;
    var sides = [episodePlayKey(state.line,i-1),episodePlayKey(state.line,i+1)];
    for (var pair of swipeJobs) if (!sides.includes(pair[0])) pair[1].cancel();
    prepareSwipeFrame(i+1);
    prepareSwipeFrame(i-1);
  }
  function swipeFrame(v, limit) {
    if (!v || !v.videoWidth || v.readyState < 2 || v.seeking) return null;
    var frame = document.createElement('canvas');
    var scale = Math.min(1, (limit || 1200) / Math.max(v.videoWidth, v.videoHeight));
    frame._sourceWidth = v.videoWidth;
    frame._sourceHeight = v.videoHeight;
    frame.width = Math.round(v.videoWidth * scale);
    frame.height = Math.round(v.videoHeight * scale);
    try { frame.getContext('2d').drawImage(v,0,0,frame.width,frame.height); }
    catch (err) { return null; }
    return frame;
  }
  // 部分解码器在 ended 时已释放最后一帧。只在连播前短暂留一张备用画面，不预播音轨。
  var nextFrame = null, tailFrame = null;
  function rememberTail(v) {
    var left = (v.duration - v.currentTime) / v.playbackRate;
    if (left <= 0 || left > .6 || v.ended || state.epSwitching || !canAutoNext() || !autoNextAllowed() ||
        state.mediaReadyEp !== epSeekKey() || state.iosFs || inPlayerPip(v) ||
        document.fullscreenElement === v || v.webkitDisplayingFullscreen) return;
    if (tailFrame?.video === v && tailFrame.token === state.playToken && left > .2) return;
    var frame = swipeFrame(v,1200);
    if (frame) tailFrame = {frame,video:v,token:state.playToken,key:state.srcEpKey};
  }
  document.addEventListener('visibilitychange',function () { if (document.hidden) clearNextFrame(); });
  function clearNextFrame() {
    tailFrame = null;
    var hold = nextFrame;
    if (!hold) return;
    nextFrame = null;
    clearTimeout(hold.timer);
    window.removeEventListener('resize',hold.resize);
    hold.unbind?.();
    hold.slide?.cancel();
    hold.layer.remove();
  }
  function holdNextFrame(v,last,direction) {
    if (state.iosFs || inPlayerPip(v) || document.fullscreenElement === v ||
        v.webkitDisplayingFullscreen || $('player').classList.contains('hidden')) return;
    var frame = swipeFrame(v,1200);
    if (!frame && last?.video === v && last.token === state.playToken && last.key === state.srcEpKey)
      frame = last.frame;
    if (!frame) return;
    var stage = $('pStage'), layer = document.createElement('div');
    layer.className = 'p-next-frame';
    layer.setAttribute('aria-hidden','true');
    var hold = nextFrame = {layer,detail:state.detail,owner:tasteOwner(),seq:playSeq+1,direction,started:performance.now()};
    var paint = pictureView?.freezePreview(frame) || function () { return frame; };
    hold.resize = function () {
      if (nextFrame !== hold) return;
      if (hold.slide) return clearNextFrame();
      try { layer.replaceChildren(paint()); }
      catch (e) { clearNextFrame(); }
    };
    stage.insertBefore(layer,$('pLoading'));
    hold.resize();
    if (nextFrame !== hold) return;
    window.addEventListener('resize',hold.resize);
    // 硬性上限只作弱网/解码故障的兜底，不是常规切换等待条件。
    hold.timer = setTimeout(function () { if (nextFrame === hold) clearNextFrame(); },10000);
  }
  function revealNextFrame(v) {
    var hold = nextFrame;
    if (!hold) return;
    if (hold.detail !== state.detail || hold.owner !== tasteOwner() || hold.seq !== playSeq) {
      clearNextFrame(); return;
    }
    if (hold.slide) return clearNextFrame();
    hold.unbind?.();
    var token = state.playToken, key = state.srcEpKey, callback, raf;
    function current() {
      return nextFrame === hold && hold.unbind === unbind && v === $('video') &&
        token === state.playToken && key === state.srcEpKey && hold.seq === playSeq &&
        hold.owner === tasteOwner() && hold.detail === state.detail;
    }
    function ready() {
      return current() && !state.epSwitching && state.mediaReadyEp === key &&
        !v.seeking && v.readyState >= 2 && v.videoWidth > 0;
    }
    function unbind() {
      if (callback != null) v.cancelVideoFrameCallback?.(callback);
      if (raf != null) cancelAnimationFrame(raf);
      for (var name of events) v.removeEventListener(name,paint);
      hold.unbind = null;
    }
    function show() {
      raf = null;
      if (!ready()) return;
      unbind();
      // 快切直接交接。等待较久时旧画面向上翻出，新视频已在下层原位播放。
      // 保持新画面和控制栏固定，两个画幅的上下留白就不会拼成一条移动的黑带。
      if (performance.now() - hold.started < 120 || !hold.layer.animate || swipeMotion ||
          matchMedia('(prefers-reduced-motion: reduce)').matches) return clearNextFrame();
      var slide = hold.slide = hold.layer.animate([
        {transform:'translateY(0)'},{transform:'translateY('+(-hold.direction * 100)+'%)'}
      ],{duration:190,easing:'cubic-bezier(.22,.72,.25,1)',fill:'both'});
      slide.onfinish = slide.oncancel = function () { if (nextFrame === hold) clearNextFrame(); };
    }
    function paint() {
      if (!ready() || raf != null) return;
      // 预取节点的首帧可能早已提交，低帧率或暂停时不能一直等下一次视频回调。
      raf = requestAnimationFrame(function () {
        raf = null;
        if (ready()) raf = requestAnimationFrame(show);
      });
    }
    var events = ['loadeddata','playing','seeked','canplay'];
    hold.unbind = unbind;
    for (var name of events) v.addEventListener(name,paint);
    if (v.requestVideoFrameCallback) callback = v.requestVideoFrameCallback(function submitted() {
      callback = null;
      if (!current()) return;
      if (!ready()) { callback = v.requestVideoFrameCallback(submitted); return; }
      if (raf != null) cancelAnimationFrame(raf);
      raf = requestAnimationFrame(show);
    });
    paint();
  }
  function clearSwipeMotion() {
    var m = swipeMotion;
    if (!m) return;
    swipeMotion = null;
    if (m.bounce) m.bounce.cancel();
    m.stage.classList.remove('swipe-entering');
    m.track.remove();
    m.video.style.removeProperty('transform');
  }
  function swipeFrameReady() {
    var m = swipeMotion;
    if (!m || !m.committed || state.epSwitching || state.srcEpKey !== epSeekKey() ||
        state.mediaReadyEp !== state.srcEpKey || $('video').seeking || $('video').readyState < 2 ||
        !m.settled || m.revealed) return;
    m.revealed = true;
    m.stage.classList.remove('swipe-entering');
    m.track.animate([{opacity:1},{opacity:0}], {duration:90,fill:'forwards'}).onfinish = function () {
      if (swipeMotion === m) clearSwipeMotion();
    };
  }
  function beginSwipeMotion(stage, hold) {
    if (nextFrame?.slide) clearNextFrame();
    clearSwipeMotion();
    var target = state.epIdx - hold.direction;
    hold.target = state.detail?.lines[state.line]?.episodes[target];
    if (!stage.animate || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    var track = subText(stage,'div','p-swipe-track','');
    track.setAttribute('aria-hidden','true');
    var panel = subText(track,'div','p-swipe-panel','');
    panel.style.top = (-hold.direction * 100) + '%';
    var m = swipeMotion = {stage:stage, track:track, video:$('video'), panel:panel};
    if (hold.target) {
      m.key = episodePlayKey(state.line,target);
      panel.style.backgroundImage = $('pBackdrop').style.backgroundImage;
      var preview = swipeFrames.get(m.key) ||
        (prefetchEl?._next?.key === m.key && swipeFrame(prefetchEl,800));
      if (preview) paintSwipeFrame(m,preview);
      else {
        if (swipeOwner !== state.detail) { forgetSwipeFrames(); swipeOwner = state.detail; }
        prepareSwipeFrame(target);
      }
      var label = watchLabel(hold.target, '第 ' + (target + 1) + ' 集');
      subText(panel,'div',hold.direction < 0 ? 'swipe-next' : 'swipe-prev',label);
    }
  }
  function moveSwipeMotion(hold, dy) {
    var m = swipeMotion;
    if (!m) return;
    var delta = Math.max(0,dy * hold.direction);
    // 首末集只有轻微阻尼。正常滑动跟手，到达门槛后才有切集反馈。
    var offset = hold.direction * (hold.target ? delta : 48 * delta / (120 + delta));
    m.panel.classList.toggle('ready', !!hold.target && delta >= hold.distance);
    m.track.style.transform = m.video.style.transform = 'translate3d(0,' + offset + 'px,0)';
  }
  function settleSwipeMotion(hold, commit) {
    var m = swipeMotion;
    if (!m || m.committed || m.bounce) return;
    var from = m.track.style.transform;
    var to = 'translate3d(0,' + (commit ? 100 * hold.direction : 0) + '%,0)';
    var timing = {duration:commit ? 245 : 195, easing:'cubic-bezier(.22,.76,.26,1)', fill:'forwards'};
    m.committed = commit;
    if (commit) {
      var still = swipeFrame(m.video);
      if (still) m.track.appendChild(pictureView ? pictureView.preview(still,true) : still);
      m.stage.classList.add('swipe-entering');
      m.video.style.removeProperty('transform');
    } else {
      m.bounce = m.video.animate([{transform:from},{transform:to}],timing);
    }
    m.track.animate([{transform:from},{transform:to}],timing).onfinish = function () {
      if (swipeMotion !== m) return;
      if (!commit) return clearSwipeMotion();
      m.settled = true;
      swipeFrameReady();
    };
  }
  function stopRateHold(shortTap) {
    cancelStageTap(); // 切集或关闭时，上一集的延迟单击不能暂停下一集。
    var hold = rateHold;
    if (!hold) return;
    rateHold = null;
    if (hold.direction) settleSwipeMotion(hold, false);
    if (hold.scrub) {
      globalThis.aikanPlayMetrics?.drag(false);
      $('pSeekHint').classList.add('hidden');
    }
    clearTimeout(hold.timer);
    // 主线程忙时 400ms 定时器可能晚于松手事件，仍须吞掉这次长按。
    ignoreHoldTap = hold.active || shortTap !== true || Date.now() - hold.start >= 400;
    if (hold.active) {
      $('pHoldRate').classList.add('hidden');
      applyRate();
    }
  }

  function bindHoldVideo(video) {
    ['pause', 'ended', 'seeking', 'error', 'emptied', 'webkitbeginfullscreen', 'webkitendfullscreen'].forEach(function (name) {
      video.addEventListener(name, function () {
        if (video === $('video')) stopRateHold();
      });
    });
  }

  function bindPictureTouch(stage, surface) {
    // 第二指落下即取消单指识别。两指全部离开前不将剩余手指重新交给轻点/长按/切集。
    var fingers = new Map(), multi = false;
    function stop() {
      fingers.clear();
      if (multi) pictureView.finish();
      multi = false;
    }
    function point(e) { return playerSpace().point(e); }
    function start(e) {
      if (e.pointerType !== 'touch' || !surface(e)) return;
      if (e.isPrimary) stop();
      if (!e.isPrimary && !fingers.size) return;
      fingers.set(e.pointerId,point(e));
      if (fingers.size < 2) return;
      e.preventDefault();
      e.stopPropagation();
      if (multi || fingers.size > 2) { pictureView.finish(); return; }
      multi = true;
      stopRateHold();
      ignoreHoldTap = true;
      stageWakeOnly = stageSecondTap = false;
      if (swipeMotion && !swipeMotion.committed) clearSwipeMotion();
      if (!state.epSwitching && !$('player').classList.contains('hidden')) {
        pictureView.start(fingers.values());
      }
    }
    function move(e) {
      if (!fingers.has(e.pointerId)) return;
      fingers.set(e.pointerId,point(e));
      if (!multi) return;
      e.preventDefault();
      e.stopPropagation();
      if (fingers.size === 2) pictureView.move(fingers.values());
    }
    function end(e) {
      if (!fingers.delete(e.pointerId) || !multi) return;
      pictureView.finish();
      if (!fingers.size) stop();
    }
    stage.addEventListener('pointerdown',start,true);
    window.addEventListener('pointermove',move,{capture:true,passive:false});
    window.addEventListener('pointerup',end,true);
    window.addEventListener('pointercancel',end,true);
    window.addEventListener('blur',stop);
    window.addEventListener('pagehide',stop);
    document.addEventListener('visibilitychange',stop);
    document.addEventListener('fullscreenchange',stop);
    document.addEventListener('webkitfullscreenchange',stop);
    $('pViewport')?.addEventListener('playerlayout',stop);
  }

  function bindRateHold(stage, video) {
    bindHoldVideo(video);
    function available() {
      var video = $('video');
      return !video.paused && !video.ended && !video.error && !state.epSwitching &&
        !document.hidden && !$('player').classList.contains('hidden');
    }
    function surface(e) { return e.target === stage || e.target === $('video'); }
    function canSwipe() {
      var v = $('video'), panel = $('pEpisodePanel'), rate = $('rateMenu'), quality = $('qualityMenu');
      return !state.epSwitching && !state.switching && !document.hidden &&
        !$('player').classList.contains('hidden') && !v.error && !v.seeking &&
        !panel?.classList.contains('open') &&
        (!rate || rate.classList.contains('hidden')) && (!quality || quality.classList.contains('hidden'));
    }
    // 一次拖动只用起始位置和同一段可定位范围。片源、节点或区间变化时丢弃预览。
    function seekRange(hold) {
      var v=hold.video;
      if(!canSwipe() || v!==$('video') || v.currentSrc!==hold.src || state.srcEpKey!==hold.episode ||
         v.readyState<2 || v.ended || !Number.isFinite(v.duration) || !(v.duration>0.2) ||
         !Number.isFinite(hold.from) || state.hlsMode&&state.hlsLive || state.buffering ||
         typeof progressDragging!=='undefined'&&progressDragging || !hold.width) return;
      var spans=v.seekable;
      for(var i=0;i<spans?.length;i++) {
        var start=spans.start(i),end=Math.min(spans.end(i),v.duration)-.2;
        if(start<=hold.from && hold.from<=end+.2 && end>start) return {start,end};
      }
    }
    function previewSeek(hold,dx) {
      var range=seekRange(hold);
      if(!range) { stopRateHold(); return; }
      var v=hold.video;
      var next=hold.from+dx/hold.width*Math.min(90,v.duration);
      if(!hold.scrub)globalThis.aikanPlayMetrics?.drag(true);
      hold.scrub=true;
      hold.seek=Math.abs(dx)<=14 ? hold.from : Math.max(range.start,Math.min(range.end,next));
      var hint=$('pSeekHint'), delta=hold.seek-hold.from;
      hint.textContent=fmtDur(hold.seek)+' / '+fmtDur(v.duration)+'　'+(delta<0?'−':'+')+Math.round(Math.abs(delta))+' 秒';
      hint.style.setProperty('--position',(hold.seek/v.duration*100)+'%');
      hint.classList.remove('hidden');
    }
    // 控制层可能在按住期间出现，合成 click 也可能落到按钮。捕获阶段先拦住，
    // 下一次真实按下即解除，保留键盘激活按钮的行为。
    function blockHoldClick(e) {
      if (!(ignoreHoldTap || rateHold) || (!surface(e) && !e.detail)) return;
      e.preventDefault();
      e.stopPropagation();
    }
    if (window.createPictureView) bindPictureTouch(stage,surface);
    stage.addEventListener('click', blockHoldClick, true);
    stage.addEventListener('dblclick', blockHoldClick, true);
    stage.addEventListener('pointerdown', function (e) {
      if (rateHold) { stopRateHold(); return; }
      ignoreHoldTap = false;
      // 触屏松手后可能先合成 mousemove 唤醒控制栏，需记住按下时的状态。
      stageWakeOnly = surface(e) && fsBox().classList.contains('ui-idle');
      stageSecondTap = stageClickTimer !== null;
      cancelStageTap(); // 新手势可能是长按，不能让上次的单击在按住期间暂停视频。
      if (e.button !== 0 || !e.isPrimary || !surface(e)) return;
      var view = playerSpace(), rect = view.rect(stage), p = view.point(e);
      if (p.y >= rect.bottom - 64) return;
      // 只在画面上接管单指横滑和纵滑，左右各留 24px 给系统返回。暂停时也可切集。
      var swipe = e.pointerType === 'touch' && p.x > rect.left + 24 &&
        p.x < rect.right - 24 && canSwipe();
      if (!swipe && !available()) return;
      var hold = { id: e.pointerId, x: p.x, y: p.y, start: Date.now(), active: false,
        video:$('video'), src:$('video').currentSrc, episode:state.srcEpKey,
        from:$('video').currentTime, width:rect.right-rect.left,
        swipe: swipe, direction: 0, distance: Math.max(64, Math.min(150, rect.height * 0.16)) };
      rateHold = hold;
      // 离开画面后松开也能收到 pointerup；浏览器会在抬起或取消时释放捕获。
      try { e.target.setPointerCapture(e.pointerId); } catch (err) {}
      if (!available()) return;
      hold.timer = setTimeout(function () {
        if (rateHold !== hold || hold.direction || hold.scrub) return;
        if (!available()) { stopRateHold(); return; }
        hold.active = true;
        applyRate();
        if ($('video').playbackRate !== 2) {
          stopRateHold();
          toast('当前播放线路不支持临时倍速');
          return;
        }
        $('pHoldRate').classList.remove('hidden');
      }, 400);
    });
    function trackMove(e) {
      var hold = rateHold;
      if (!hold || hold.id !== e.pointerId) return;
      var p = playerSpace().point(e), dx = p.x - hold.x, dy = p.y - hold.y;
      if (hold.scrub) return previewSeek(hold,dx);
      if (hold.direction) {
        // 手指跨过起点后，跟着当前方向展示另一侧。仅松手坐标突变不算新方向。
        if (e.type === 'pointermove' && dy * hold.direction < -14 && Math.abs(dy) >= Math.abs(dx) * 1.5) {
          hold.direction = Math.sign(dy);
          beginSwipeMotion(stage,hold);
        }
        return moveSwipeMotion(hold,dy);
      }
      if (Math.hypot(dx, dy) <= 14) return;
      // 达到阈值就锁定轴向，斜滑和已生效的长按不参与拖动。
      if (hold.swipe&&!hold.active&&Date.now()-hold.start<400&&Math.abs(dx)>=Math.abs(dy)*1.5) {
        clearTimeout(hold.timer);
        return previewSeek(hold,dx);
      }
      if (!hold.swipe || hold.active || Date.now() - hold.start >= 400 || Math.abs(dy) < Math.abs(dx) * 1.5) {
        stopRateHold();
        return;
      }
      clearTimeout(hold.timer);
      hold.direction = Math.sign(dy);
      beginSwipeMotion(stage, hold);
      moveSwipeMotion(hold,dy);
    }
    stage.addEventListener('pointermove', trackMove);
    function release(e) {
      if (!rateHold || rateHold.id !== e.pointerId) return;
      if (e.type !== 'pointerup') { stopRateHold(); return; }
      trackMove(e);
      var hold = rateHold;
      if (!hold) return;
      if (hold.scrub) {
        stopRateHold();
        if (Math.abs(hold.seek-hold.from)>.1) seekToRatio(hold.seek/hold.video.duration);
        return;
      }
      if (!hold.direction) { stopRateHold(true); return; }
      var p = playerSpace().point(e), dy = (p.y - hold.y) * hold.direction;
      var commit = !!hold.target && canSwipe() && dy >= hold.distance && dy >= Math.abs(p.x - hold.x) * 1.5;
      settleSwipeMotion(hold,commit);
      stopRateHold(); // 先消费可能的合成点击，松手后最多切一次。
      if (!commit) return;
      if (hold.direction < 0) nextEpisode({ swipe:true });
      else prevEpisode({ swipe:true });
    }
    window.addEventListener('pointerup', release, true);
    window.addEventListener('pointercancel', release, true);
    stage.addEventListener('lostpointercapture', release);
    stage.addEventListener('contextmenu', function (e) {
      if (surface(e) && (rateHold || ignoreHoldTap)) e.preventDefault();
    });
    window.addEventListener('blur', stopRateHold);
    window.addEventListener('pagehide', stopRateHold);
    document.addEventListener('visibilitychange', function () { if (document.hidden) stopRateHold(); });
    document.addEventListener('fullscreenchange', stopRateHold);
    document.addEventListener('webkitfullscreenchange', stopRateHold);
  }

  function applyRate() {
    var v = $('video');
    var rate = effectiveRate();
    rateSetAt = Date.now();
    try { v.playbackRate = rate; } catch (e) {}
    syncHlsBuffer();
    var btn = $('btnRate');
    if (btn) {
      btn.textContent = rateLabel(rate);
      btn.setAttribute('aria-label', '播放倍速 ' + btn.textContent);
      btn.classList.toggle('on', rate !== 1);
    }
    syncRateMenu();
  }
  function pushRate(r) {
    if (!state.user || tasteOwner() !== 'u' + state.user.id) return;
    putJson('/api/me/prefs', { rate: r }).catch(function () {});
  }
  // 登录后以服务端为准：服务端有记录就套用它（跨设备一致），没有就把本机当前倍速存上去。
  function syncRateFromServer() {
    if (!state.user) return Promise.resolve();
    const owner=tasteOwner(), choice=rateChoice;
    return (profileAvatar?.preferences() || api('/api/me/prefs')).then(function (res) {
      // 用户已切换账号或手动改了倍速时，忽略先前发出的读取请求。
      if(!owner || owner!==tasteOwner() || choice!==rateChoice)return;
      var srv = res && res.prefs ? Number(res.prefs.rate) : NaN;
      if (srv === 0.5) srv = 1; // 兼容旧服务端，读取时不回写已退役的档位。
      if (RATES.indexOf(srv) !== -1) { state.rate = srv; writeLocalRate(srv); applyRate(); }
      else pushRate(state.rate);
    }).catch(function () {});
  }
  function setRate(r) {
    if (RATES.indexOf(r) === -1) return;
    rateChoice++;
    state.rate = r;
    writeLocalRate(r);
    // 原生播转码清单时倍速会被播放器忽略（issue #21）：先切到直连兼容线路，倍速才真的生效。
    var compatSwitched = (r !== 1 && liveRateLimited()) ? switchToCompatForRate() : false;
    applyRate();
    var note = compatSwitched ? '（已切到 360P 兼容线路以启用倍速）'
      : (liveRateLimited() ? '（当前清晰度是实时转码流，倍速可能不生效）' : '');
    toast('倍速 ' + rateLabel(r) + note);
    pushRate(r);
  }
  function cycleRate(dir) {
    var i = RATES.indexOf(state.rate);
    // 快捷键按菜单顺序首尾循环，未知值先归一到 1×。
    if (i < 0) { setRate(1); return; }
    i = (i + (dir || 1) + RATES.length) % RATES.length;
    setRate(RATES[i]);
  }

  // ---- HEVC 能力探测 ----
  // 红果官方高清档全部是 HEVC(hvc1)，Chrome 在 Windows 上默认不能解码，会直接报
  // MEDIA_ERR_SRC_NOT_SUPPORTED。先探测能力，能省掉一次必然失败的起播；
  // 用户也可以用 localStorage hg_hevc=1/0 手动覆盖（例如装了 HEVC 扩展的 Edge）。
  var HEVC_KEY = 'hg_hevc';
  var HEVC_CODECS = ['video/mp4; codecs="hvc1.1.6.L120.90"', 'video/mp4; codecs="hev1.1.6.L120.90"'];
  // 只有一份实现：统一走 probeHevcCap，避免两处判定逻辑分叉（一处 some、一处只看首个 codec）。
  function hevcSupported() { return probeHevcCap(false); }
  function optionByKey(key) {
    var opts = state.qualityOptions || [];
    for (var i = 0; i < opts.length; i++) if (opts[i].key === key) return opts[i];
    return null;
  }
  // P2(#4)：启动时就把 HEVC 能力探测好（state.hevcCap），清晰度菜单构建时直接可用，
  // 不必等到第一次起播才知道本机能不能解 HEVC。
  function probeHevcCap(force) {
    if (!force && state.hevcCap != null) return state.hevcCap;
    var ok = false;
    var forced = null;
    try { forced = localStorage.getItem(HEVC_KEY); } catch (e) { /* 隐私模式 */ }
    if (forced === '1') ok = true;
    else if (forced === '0') ok = false;   // 显式覆盖优先，不再被下面的 canPlayType 兜底翻回 true
    else {
      try {
        if (window.MediaSource && window.MediaSource.isTypeSupported) {
          ok = HEVC_CODECS.some(function (c) { return window.MediaSource.isTypeSupported(c); });
        }
      } catch (e) { ok = false; }
      if (!ok) {
        // isTypeSupported 说不行时再用 canPlayType 兜一次（部分平台只实现了后者）
        try {
          var probe = document.createElement('video');
          ok = !!(probe.canPlayType && HEVC_CODECS.some(function (c) { return probe.canPlayType(c) === 'probably'; }));
        } catch (e) { ok = false; }
      }
    }
    state.hevcCap = ok;
    return ok;
  }
  // hls.js 是否真的可用：iOS Safari 没有 MSE，Hls.isSupported() 恒为 false，
  // 此时转码清单交给原生 <video> 播——AVPlayer 会把没有 ENDLIST 的清单当直播流，
  // playbackRate 被直接忽略（表现为手机倍速失效，见 issue #21）。
  function hlsJsUsable() {
    try { return !!(window.Hls && window.Hls.isSupported()); } catch (e) { return false; }
  }
  // 当前档位是不是「原生播转码清单」：能播但倍速/拖动都不生效，只在提示里说明，不阻断播放。
  function liveRateLimited() {
    if (!state.hlsMode || !state.hlsLive) return false;
    if (hlsJsUsable()) return false;
    var o = optionByKey(state.qualityKey);
    return !!(o && o.hls);
  }
  // 原生播转码清单时用户改倍速：切到直连兼容线路（H.264 直链），倍速与拖动才生效。
  function switchToCompatForRate() {
    var compat = optionByKey('compat');
    return !!(compat && compat.url && switchNativeQuality(compat));
  }
  // iOS 原生播放器起播、全屏进出、seek 之后会把 playbackRate 重置回 1，
  // 这里在关键事件上补写一次；300ms 内刚写过就跳过，避免和用户正在设的倍速打架。
  function reassertRate() {
    var v = $('video');
    if (!v) return;
    var want = Number(effectiveRate()) || 1;
    if (Math.abs((Number(v.playbackRate) || 1) - want) < 0.01) return;
    if (Date.now() - rateSetAt < 300) return;
    try { v.playbackRate = want; } catch (e) { return; }
    syncHlsBuffer();
  }

  // 档位可播性判定：codec 为 vvc/hevc 时可能本机解不了，但服务端 transcode:true 表示
  // 该档位会被转码成 H.264（浏览器能播），此时仍可点。
  // 返回 { dead, badge, title }：dead=true 表示置灰不可点。
  function qualityGate(o, options) {
    if (!o) return { dead: false, badge: '', title: '' };
    // 「自动（最高）」按最高档判定：服务端 auto 等价于最高档，本机解不了最高档时同样置灰，
    // 否则在无 HEVC 的浏览器里会默认起播必然黑屏的 HEVC 档。
    if (o.key === 'auto') {
      var best = (options || state.qualityOptions || []).filter(function (x) { return x.key !== 'auto'; })[0];
      if (best) {
        var bg = qualityGate(best);
        if (bg.dead) return { dead: true, badge: '本机不支持最高档', title: '最高档「' + best.label + '」' + bg.badge + '，请选择其它清晰度' };
      }
      return { dead: false, badge: '', title: '' };
    }
    var codec = String(o.codec || '').toLowerCase();
    var transcoded = o.transcode === true;
    if (codec === 'vvc') {
      if (transcoded) return { dead: false, badge: '服务端转码', title: '原片为 H.266(VVC)，由服务端转码为 H.264 播放' };
      return { dead: true, badge: 'H.266 浏览器不支持', title: 'H.266(VVC) 编码浏览器无法解码，且服务端未提供转码' };
    }
    if (codec === 'hevc') {
      if (transcoded) return { dead: false, badge: '服务端转码', title: '该档位由服务端转码为 H.264 后播放' };
      if (!hevcSupported()) return { dead: true, badge: 'HEVC·本机不支持', title: '本机浏览器不支持 HEVC(hvc1) 解码，该档位无法播放' };
      return { dead: false, badge: '', title: '' };
    }
    return { dead: false, badge: '', title: '' };
  }
  // 默认起播档位：高清优先——始终选「自动（最高）」，不按设备/网络自动降分辨率。
  // 只有最高档本机确实解不了时，才退到本机可播的最高档；360P 兼容永远只做最后兜底。
  function defaultPlayableOption(options) {
    var opts = (options || state.qualityOptions || []).filter(function (o) { return o.url && !qualityGate(o, options).dead; });
    if (!opts.length) return null;
    var auto = opts.filter(function (o) { return o.key === 'auto'; })[0];
    if (auto) return auto;
    var cmp = function (a, b) {
      var ha = a.height || 0, hb = b.height || 0;
      if (hb !== ha) return hb - ha;
      if (!!a.transcode !== !!b.transcode) return a.transcode ? 1 : -1;
      return 0;
    };
    // 没有「自动」档时取可播档里分辨率最高的；同分辨率优先不转码（省 CPU、可拖动）。
    var ranked = opts.filter(function (o) { return o.key !== 'compat'; }).sort(cmp);
    if (ranked.length) return ranked[0];
    return opts.filter(function (o) { return o.key === 'compat'; })[0] || opts[0];
  }
  // 本机可直连播放的最高档（非 auto/compat、不依赖 hls.js）：手机 Safari 没有 MSE，
  // 转码清单只能交给原生播放器，倍速与拖动都会失效，所以优先选这类直连档。
  function directPlayableOption(options) {
    var opts = (options || state.qualityOptions || []).filter(function (o) {
      return o.url && o.key !== 'auto' && o.key !== 'compat' && !o.hls && o.transcode !== true && !qualityGate(o, options).dead;
    });
    opts.sort(function (a, b) { return (Number(b.height) || 0) - (Number(a.height) || 0); });
    return opts[0] || null;
  }
  // 实际起播档位：默认仍取「自动（最高）」，但浏览器没有 hls.js 时优先直连档，
  // 避免一开机就是原生播的转码清单（倍速失效）。找不到直连档才回落到 auto。
  function startPlayableOption(options) {
    var best = defaultPlayableOption(options);
    if (best && best.hls && !hlsJsUsable()) {
      var direct = directPlayableOption(options);
      if (direct) return direct;
    }
    return best;
  }
  // 当前剧的键（源|剧 id）：地址栏 ?quality= 只在同一部剧内沿用，换剧即失效。
  function dramaKey() {
    return String(state.viewSource || '') + '|' + String((state.detail && state.detail.id) || '');
  }
  // 统一把 /api/play 返回的档位写进 state（起播与后台补档共用）。
  function applyQualityOptions(qi) {
    state.qualityOptions = ((qi && qi.options) || []).map(function (o) {
      return {
        key: o.key, label: o.label, height: o.height,
        codec: String(o.codec || '').toLowerCase(), url: o.url || '',
        // transcode=true：服务端会转码成 H.264，浏览器能播 → 不置灰
        transcode: o.transcode === true,
        // hls=true：该档位是服务端转码出来的 HLS 清单，必须交给 hls.js 播（<video> 不认 m3u8）
        hls: o.hls === true, levelIndex: null
      };
    });
    state.qualityNote = (qi && qi.note) || '';
  }
  // 菜单里是否已有「真实档位」（不只是 auto/compat 两条兜底项）。
  function hasRealTiers() {
    return (state.qualityOptions || []).some(function (o) { return o.key !== 'auto' && o.key !== 'compat'; });
  }
  // 比当前档低、且本机可播的最高分辨率档；都不可播时回落 360P 兼容。
  function lowerPlayableOption() {
    var cur = optionByKey(state.qualityKey);
    var curH = cur && cur.height ? cur.height : 1e9;
    var cands = (state.qualityOptions || []).filter(function (o) {
      // P2(W-06)：跳过已经自动降档失败过的档位，避免从失败档再降到另一个同样解不出的档。
      return o.url && o.key !== 'auto' && o.key !== 'compat' && !qualityGate(o).dead && !state.failedKeys[o.key] && (o.height || 0) < curH;
    }).sort(function (a, b) { return (b.height || 0) - (a.height || 0); });
    if (cands[0]) return cands[0];
    if (cur && cur.key === 'compat') return null;
    return optionByKey('compat');
  }
  // 解码失败时的自动降档：先降到「本机可播的下一档高清」，360P 兼容只做最后一档。
  function autoFallbackOnce() {
    if (state.fallbackCount >= 3) { state.hevcFallback = true; return false; }
    var from = optionByKey(state.qualityKey);
    var next = lowerPlayableOption();
    if (!next || !next.url) { state.hevcFallback = true; return false; }
    state.fallbackCount += 1;
    if (from && from.key) state.failedKeys[from.key] = 1;
    var toCompat = next.key === 'compat';
    if (!switchNativeQuality(next)) { state.hevcFallback = true; return false; }
    if (toCompat) {
      toast('该清晰度无法解码，已自动切换到 360P 兼容线路');
      tryUpgradeQuality(true);
    } else {
      toast('该清晰度无法解码，已切换到「' + next.label + '」');
    }
    return true;
  }
  // 后台补问档位：起播时官方档位没取到（上游慢/超时）时，一旦拿到更高且本机可播的档位就第一时间切上去。
  function tryUpgradeQuality(force) {
    if (state.playKind !== 'native' || state.qUserChose) return;
    if (state.upgradeTried && !force) return;
    if (state.upgradeCount >= 2) return;
    var d = state.detail, li = state.line, ei = state.epIdx;
    var line = d && d.lines[li], ep = line && line.episodes[ei];
    if (!ep) return;
    var token = state.playToken;
    var hadTiers = hasRealTiers();
    state.upgradeTried = true;
    var ready = hadTiers ? Promise.resolve(true) : resolveEpisodePlay(d,line,ep).then(function (r) {
      if (!r || !r.quality || !Array.isArray(r.quality.options) || r.quality.options.length < 2) return false;
      applyQualityOptions(r.quality); updateQualityBtn(); return true;
    }).catch(function () { return false; });
    ready.then(function (ok) {
      if (!ok) return;
      if (token !== state.playToken || state.playKind !== 'native' || state.qUserChose) return;
      if (state.detail !== d || state.line !== li || state.epIdx !== ei) return;
      if (!hasRealTiers()) return;
      // 只在「低清兜底档」或「起播时还没有真实档位的自动档」上升级，避免在已能播的高档之间来回切。
      if (state.qualityKey && state.qualityKey !== 'compat' && (state.qualityKey !== 'auto' || hadTiers)) return;
      // 目标档：默认就是最高档（1080P），后台补档也只往上补，不按设备降分辨率。
      var best = startPlayableOption();
      if (!best || !best.url || best.key === 'compat') return;
      if (state.failedKeys[best.key]) return;
      // 只在当前是具体档位时才比较高度；auto/compat 兜底态的高度没有参考意义（新档位表已覆盖旧值）。
      if (state.qualityKey && state.qualityKey !== 'auto' && state.qualityKey !== 'compat') {
        var cur = optionByKey(state.qualityKey);
        if (cur && best.key !== 'auto' && (cur.height || 0) >= (best.height || 0)) return;
      }
      state.upgradeCount += 1;
      hidePlayerError();
      if (switchNativeQuality(best)) toast('已切换到更高清晰度「' + best.label + '」');
    });
  }
  // 切换到指定档位：native 直链靠换 src，HLS 靠 hls.js 的 level。
  // 本地档位只跟随本次同剧播放。连播与预热共用选档规则，不把转码结果当作原视频尺寸。
  var localPreference = null, localProbe = null;
  function localSide(item) {
    return Math.min(Number(item.width), Number(item.height)) || 0;
  }
  function localTarget(item, done) {
    var file = item.file;
    var enabled = state.localHls &&
      /^\/api\/(?:downloads\/[\w-]+\/(?:file|episodes\/\d+)|offline\/external\/[a-f0-9]{32})$/.test(file) &&
      (hlsJsUsable() || $('video').canPlayType('application/vnd.apple.mpegurl'));
    var height = enabled && localPreference ? localPreference.height : 0;
    function resolve(side) {
      done({file:file, enabled:enabled, side:side, height:side > height ? height : 0});
    }
    var side = localSide(item);
    if (!height || side > 0) return resolve(side);
    // 旧档案无宽高时仅为已选降档的下一集探测一次，探测失败仍可直接播放原画。
    if (!localProbe || localProbe.file !== file) localProbe = {file:file, result:probeLocalSide(file)};
    localProbe.result.then(resolve);
  }
  function probeLocalSide(file) {
    return api(file + '/hls/info', null, {timeoutMs:4000, cache:'no-store'})
      .then(localSide).catch(function () { return 0; });
  }
  function localUrl(target, height) {
    return height ? target.file + '/hls/' + height + '/index.m3u8' : target.file;
  }
  function openLocal(item, startAt, auto) {
    var seq = playSeq, d = state.detail;
    localTarget(item, function (target) {
      if (seq !== playSeq || d !== state.detail) return;
      openPlayer(target.file, 'mp4', startAt, auto, null, {localFile:target});
    });
  }
  function localOptions(target) {
    var opts = [{key:'original', label:'原画', url:target.file}];
    if (target.enabled) [720, 480, 360].forEach(function (height) {
      if (height < target.side) opts.push({key:String(height), label:height + 'P', hls:true, url:localUrl(target, height)});
    });
    return opts;
  }

  function switchNativeQuality(o, byUser) {
    if (state.epSwitching && (swipeMotion?.committed || !state.srcEpKey || state.srcEpKey !== epSeekKey())) return false;
    if (byUser) clearNextFrame();
    // P2(W-09)：播放器已关闭时不再换流/写地址栏（1.2s 补档定时器或迟到回调会走到这里）。
    if ($('player').classList.contains('hidden')) return false;
    var v = $('video'); if (!v || !o || !o.url) return false;
    var at = v.currentTime || 0;
    var wasPlaying = !v.paused || (state.srcEpKey === epSeekKey() && state.mediaReadyEp !== state.srcEpKey && state.switchWantsPlay === true);
    var local = state.localTarget;
    if (local) {
      if (state.epSwitching || optionByKey(o.key) !== o) return false;
      local.failed = false;
      if (local.pending) {
        at = local.pending.at;
        wasPlaying = local.pending.play;
      } else {
        at = state.pendingSeek || at;
        if (v.error) wasPlaying = local.playing;
      }
      sampleWatch(v, 'pause');
      local.pending = {at:at, play:wasPlaying};
      localPreference = o.hls ? {owner:dramaKey(), height:Number(o.key)} : null;
      stopPrefetch();
      clearDiag();
    }
    clearSwipeMotion();
    if (!local && byUser) state.qUserChose = true;   // 只有用户手动点档位才把该档写进地址栏
    state.qualityKey = o.key;
    state.hevcFallback = o.key === 'compat';
    state.switchAt = Date.now();
    state.switchRetried = false;
    state.pendingSeek = local ? at : Math.floor(at);
    state.pendingSeekEp = epSeekKey();
    state.mediaReadyEp = '';
    state.srcEpKey = epSeekKey();
    state.silentSeek = !!local || at > 3;
    state.switching = true;
    if (!local) syncQualityParam(o.key);
    hidePlayerError();
    var prevSrc = v.getAttribute('src') || '';
    var nextSrc = authUrl(o.url);
    // 转码档是 HLS 清单（hls=true）：必须换 hls.js 播放；直连档仍走 <video>。
    var wantHls = !!o.hls || /\.m3u8(\?|$)/.test(String(o.url || ''));
    globalThis.aikanPlayMetrics?.route(local?(wantHls?'transcode':'local'):'proxy',{quality:true,paused:!wasPlaying});
    destroyHls();
    v.removeAttribute('src');
    try { v.load(); } catch (e) {}
    if (wantHls) {
      attachHls(nextSrc);
    } else {
      state.hlsMode = false;
      // 同一个地址重新加载（例如自动档在官方档位补齐后重取）时加一个一次性参数，否则浏览器不会重新请求。
      if (nextSrc === prevSrc) nextSrc += (nextSrc.indexOf('?') >= 0 ? '&' : '?') + '_r=' + Date.now();
      v.src = nextSrc;
      try { v.load(); } catch (e) {}
    }
    if (local) {
      applyRate();
      armPlayWatchdog();
    }
    revealNextFrame(v); // 同一目标集重载会取消原帧回调，绑定新加载的媒体。
    if (wasPlaying && state.switchWantsPlay !== false) {
      var pr = v.play();
      if (pr && pr.catch) pr.catch(function () {});
    }
    updateQualityBtn();
    return true;
  }

  // ---- 清晰度 / 当前分辨率 ----
  function levelLabel(lv) {
    if (!lv) return '自动';
    if (lv.name) { var n = String(lv.name).trim(); return /p$/i.test(n) ? n.toUpperCase() : n + 'P'; }
    if (lv.height) return lv.height + 'P';
    if (lv.bitrate) return Math.round(lv.bitrate / 1000) + 'K';
    return '码率';
  }
  // 视频元素实际解码出的分辨率才是权威：360x640→360P、1280x720→720P、1920x1080→1080P。
  function resLabelFromSize(w, h) {
    if (!w || !h) return '';
    return Math.min(w, h) + 'P';
  }
  function currentResolutionLabel() {
    var v = $('video');
    return v ? resLabelFromSize(v.videoWidth, v.videoHeight) : '';
  }
  function updateResBadge() {
    var v = $('video'); var b = $('resBadge'); if (!b) return;
    var w = v ? v.videoWidth : 0, h = v ? v.videoHeight : 0;
    var lab = resLabelFromSize(w, h);
    b.textContent = lab;
    b.title = lab ? ('当前播放分辨率 ' + w + '×' + h) : '当前播放分辨率';
    b.classList.toggle('hidden', !lab);
  }
  // 同一组选项同时驱动按钮与菜单。源内单档只是播放信息，不显示可切换的假档位。
  function selectedQuality(opts) {
    if (opts.length === 1) return opts[0];
    return state.playKind === 'hls'
      ? opts.find(function (o) { return o.levelIndex === state.quality; })
      : optionByKey(state.qualityKey);
  }
  function qualityLabel(o) {
    if (!o) return currentResolutionLabel() || '原画';
    if (o.levelIndex != null && o.levelIndex >= 0) {
      // 竖屏不能把清单里的长边当成清晰度。没声明宽高时保留源的档位名或码率。
      var level = state.hls?.levels?.[o.levelIndex] || state.levels[o.levelIndex];
      if (level) return resLabelFromSize(level.width, level.height) || String(level.name || '').trim() || o.label;
    }
    return o.label || currentResolutionLabel() || '原画';
  }
  function compactQualityLabel(o, label) {
    if (o?.key === 'auto' || o?.levelIndex === -1) return '自动';
    if (o?.key === 'original') return '原画';
    var match = /^(\d{1,4}[PK])/i.exec(label);
    if (match) return match[1].toUpperCase();
    var actual = currentResolutionLabel();
    return /^\d{1,4}P$/.test(actual) ? actual : '画质';
  }
  function updateQualityBtn() {
    var btn = $('btnQuality'); if (!btn) return;
    var opts = state.qualityOptions || [];
    var picked = selectedQuality(opts);
    var full = qualityLabel(picked);
    btn.textContent = state.switching ? '切换中' : compactQualityLabel(picked, full);
    btn.title = '清晰度：' + full + (compactPictureMenu() ? ' · 画面比例' : '');
    btn.setAttribute('aria-label', state.switching ? '画质切换中' : btn.title);
    btn.setAttribute('aria-controls', 'qualityMenu');
    btn.classList.toggle('on', state.switching || opts.length > 1);
    // 首帧或后台档位迟于菜单到达时同步刷新，避免已打开的菜单停在旧片源。
    var open = !$('qualityMenu').classList.contains('hidden');
    btn.setAttribute('aria-expanded', String(open && $('qualityMenu').dataset.anchor !== 'btnPicture'));
    if (open && !$('qualityMenu').classList.contains('show-picture')) { buildQualityMenu(); positionQualityMenu(); }
  }
  function buildQualityMenu() {
    var menu = $('qualityOptions') || $('qualityMenu'); if (!menu) return;
    menu.textContent = '';
    var opts = state.qualityOptions || [];
    var selected = selectedQuality(opts);
    var local = state.playKind === 'local';
    var single = opts.length <= 1;
    var activeDead = null;
    var rows = opts.length ? opts : [null];
    rows.forEach(function (o) {
      var gate = qualityGate(o);
      var active = single || o === selected;
      var label = qualityLabel(o);
      var btn = subText(menu, 'button', 'qitem' + (active ? ' active' : '') + (gate.dead ? ' disabled' : ''), '');
      btn.type = 'button';
      btn.disabled = single || gate.dead;
      btn.setAttribute('aria-pressed', String(active));
      if (o) btn.dataset.quality = o.key != null ? o.key : String(o.levelIndex);
      subText(btn, 'span', 'qlabel', label);
      var badge = gate.badge;
      if (local && o) {
        var side = state.localTarget?.side;
        badge = o.hls ? '实时转码' : (side ? side + 'P' : '本地视频');
      } else if (single && !badge) {
        badge = '仅此一档';
      }
      if (badge) subText(btn, 'span', 'qbadge' + (gate.dead ? ' dead' : gate.badge ? ' ok' : ''), badge);
      if (gate.title) btn.title = gate.title;
      if (!btn.disabled) btn.addEventListener('click', function () { selectQuality(o); });
      if (active && gate.dead) activeDead = gate;
    });
    if (activeDead) {
      var other = opts.some(function (o) { return !qualityGate(o).dead; });
      subText(menu, 'div', 'qnote dead', '当前设备无法解码此档位' + (other ? '，请选择其他画质。' : '。'));
    }
    if (state.qualityNote) subText(menu, 'div', 'qnote', state.qualityNote);
    if (local && !state.detail.offline) {
      var online = subText(menu, 'button', 'qitem q-online', '切换至在线播放');
      online.type = 'button';
      online.addEventListener('click', function () { closeQualityMenu(); switchLocalToOnline($('video'), true); });
    }
  }
  // 浏览器坐标 → 播放器坐标。所有手势和弹层共用同一套四分之一圈逆变换。
  function playerSpace() {
    const frame=$('pViewport'),turn=Number(frame?.dataset.turn)||0;
    const width=turn?frame.clientWidth:window.innerWidth;
    const height=turn?frame.clientHeight:window.innerHeight;
    function point({clientX:x,clientY:y}){
      if(turn===90)return {x:y,y:height-x};
      if(turn===270)return {x:width-y,y:x};
      if(turn===180)return {x:width-x,y:height-y};
      return {x,y};
    }
    function rect(el){
      const r=el.getBoundingClientRect();
      if(!turn)return r;
      const a=point({clientX:r.left,clientY:r.top}),b=point({clientX:r.right,clientY:r.bottom});
      return {left:Math.min(a.x,b.x),right:Math.max(a.x,b.x),top:Math.min(a.y,b.y),bottom:Math.max(a.y,b.y),
        width:Math.abs(a.x-b.x),height:Math.abs(a.y-b.y)};
    }
    return {width,height,turn,point,rect};
  }
  function compactPictureMenu() {
    const {width,height}=playerSpace();
    return width < 700 || height <= 460;
  }
  function syncPictureMenu() {
    var panel = $('pictureMenu');
    if (!panel || panel.classList.contains('hidden') || !pictureView) return;
    var p = pictureView.get();
    panel.querySelectorAll('[data-picture]').forEach(function (item) {
      item.setAttribute('aria-current', String(item.dataset.picture === p.mode));
    });
    $('pictureScale').textContent = Math.round(p.zoom * 100) + '%';
    $('btnZoomIn').disabled = p.zoom >= 3;
    $('btnZoomOut').disabled = p.zoom <= 1;
    $('btnPictureReset').disabled = p.zoom === 1 && !p.moved;
    var view = playerSpace();
    var direction = view.width > view.height ? '横屏' : '竖屏';
    $('btnPictureDefault').textContent = (p.mode === p.defaultMode ? '已是' : '设为') + direction + '默认';
    $('btnPictureDefault').disabled = p.mode === p.defaultMode;
    $('btnPictureInherit').disabled = !p.custom;
  }
  function showQualitySection(picture) {
    var m = $('qualityMenu');
    m.classList.toggle('show-picture', picture);
    $('qualityOptions').classList.toggle('hidden', picture);
    $('pictureMenu').classList.toggle('hidden', !picture);
    $('btnQualityTab').setAttribute('aria-current', String(!picture));
    $('btnPictureTab').setAttribute('aria-current', String(picture));
    if (!picture) buildQualityMenu();
    m.scrollTop = 0;
    positionQualityMenu();
  }
  function bindPictureMenu() {
    if (!pictureView) {
      $('btnPicture').classList.add('hidden');
      $('btnPictureTab').parentElement.classList.add('hidden');
      return;
    }
    $('btnPicture').addEventListener('click', toggleQualityMenu);
    $('btnPictureTab').addEventListener('click', function () { showQualitySection(true); });
    $('btnQualityTab').addEventListener('click', function () { showQualitySection(false); });
    $('pictureMenu').addEventListener('click', function (e) {
      var item = e.target.closest('button');
      if (!item || item.disabled) return;
      if (item.dataset.picture) {
        pictureView.choose(item.dataset.picture);
        closeQualityMenu();
        return;
      }
      if (item.id === 'btnZoomIn') pictureView.scaleBy(1.1);
      if (item.id === 'btnZoomOut') pictureView.scaleBy(1/1.1);
      if (item.id === 'btnPictureReset') pictureView.reset();
      if (item.id === 'btnPictureDefault') pictureView.setDefault();
      if (item.id === 'btnPictureInherit') pictureView.inherit();
      syncPictureMenu();
    });
  }
  // 画质和比例共用弹层和返回层级。旋转后按当前可见按钮及播放区域重新定位。
  function positionQualityMenu() {
    var m = $('qualityMenu'); if (!m) return;
    var picture = m.classList.contains('show-picture') && !!$('btnPicture');
    var b = $(picture && !compactPictureMenu() ? 'btnPicture' : 'btnQuality');
    if (!b) return;
    m.dataset.anchor = b.id;
    if ($('btnPicture')) {
      $('btnPicture').setAttribute('aria-expanded', String(b.id === 'btnPicture'));
      $('btnQuality').setAttribute('aria-expanded', String(b.id === 'btnQuality'));
    }
    if (picture) syncPictureMenu();
    var view = playerSpace(), r = view.rect(b);
    var bar = b.closest('.p-bottom');
    var timeline = bar?.querySelector?.('.p-timeline');
    var top = timeline ? view.rect(timeline).top : r.top;
    var above = top - 16;
    var below = view.height - r.bottom - 16;
    m.style.position = 'fixed';
    m.style.zIndex = '110';
    m.style.right = 'auto';
    m.style.maxHeight = Math.min(Math.round(view.height * (picture ? .78 : .55)), 410, Math.max(0, above, below)) + 'px';
    // 菜单可能已移到 body，仍按原控制栏的安全区对齐。
    var pad = bar && getComputedStyle(bar);
    var left = Math.max(8, parseFloat(pad?.paddingLeft) || 0);
    var right = Math.max(8, parseFloat(pad?.paddingRight) || 0);
    var stage = $('pStage') && view.rect($('pStage'));
    if (stage) {
      left += stage.left;
      right += view.width - stage.right;
    }
    m.style.maxWidth = Math.max(0, view.width - left - right) + 'px';
    var w = m.offsetWidth;
    var h = m.offsetHeight;
    m.style.left = Math.max(left, Math.min(r.right - w, view.width - right - w)) + 'px';
    m.style.top = (h <= above ? top - h - 8 : r.bottom + 8) + 'px';
  }
  function toggleQualityMenu(e) {
    if (e) e.stopPropagation();
    var m = $('qualityMenu'); if (!m) return;
    if (!m.classList.contains('hidden') && e?.currentTarget?.id === m.dataset.anchor) return closeQualityMenu();
    closeRateMenu();
    var target = playerSpace().turn ? $('pViewport') : document.fullscreenElement || document.webkitFullscreenElement || document.body;
    if (m.parentElement !== target) target.appendChild(m);
    m.classList.remove('hidden');
    showPlayerUi(true);
    showQualitySection(e?.currentTarget?.id === 'btnPicture');
    window.addEventListener('resize', positionQualityMenu);
  }
  function closeQualityMenu() {
    var m = $('qualityMenu'); if (!m || m.classList.contains('hidden')) return;
    m.classList.add('hidden');
    $('btnQuality').setAttribute('aria-expanded', 'false');
    $('btnPicture').setAttribute('aria-expanded', 'false');
    $('pictureMenu').classList.add('hidden');
    window.removeEventListener('resize', positionQualityMenu);
    releasePlayerUi();
  }
  function selectQuality(o) {
    closeQualityMenu();
    // native 直链（红果官方多档）：换 src 重载，保留播放进度。
    if (o) {
      // 置灰档位即使被脚本调用也不允许起播（菜单点击已拦截，这里兜底）
      var gate = qualityGate(o);
      if (gate.dead) { toast(gate.title || (o.label + ' 本机无法解码')); return; }
    }
    // 有具体地址的档位（直连或服务端转码 HLS）都走换源；纯 HLS 多码率档只有 levelIndex。
    if (o && o.url) {
      if (o.key === state.qualityKey) {
        if (state.localTarget && o.key === 'original') localPreference = null;
        toast('已是 ' + o.label); return;
      }
      if (switchNativeQuality(o, true)) { toast('清晰度：' + o.label); }
      return;
    }
    if (o.levelIndex != null && state.hls && (state.qualityOptions || []).length > 1) {
      // P2(W-03)：点当前已选档位时不要进入 switching，否则按钮永久卡「切换中…」，
      // 还会让 HEVC「有音无画」的自动降档被 state.switching 永久短路。
      if (state.quality === o.levelIndex) { toast('已是 ' + qualityLabel(o)); return; }
      // 自动档的实际播放分辨率可能刚好等于用户要锁定的档位。
      var previous = state.quality;
      state.quality = o.levelIndex;
      state.switching = true;
      try { state.hls.currentLevel = o.levelIndex; } catch (e) {
        state.quality = previous;
        state.switching = false;
        updateQualityBtn();
        toast('画质切换失败，请重试');
        return;
      }
      updateQualityBtn();
      // 兜底：LEVEL_SWITCHED 偶尔不来（同档/无切流），1.5s 后强制清掉进行中状态。
      setTimeout(function () { if (state.switching) { state.switching = false; updateQualityBtn(); } }, 1500);
      toast('清晰度：' + (o.levelIndex < 0 ? '自动' : qualityLabel(o)));
    } else {
      toast('该源仅提供 ' + (currentResolutionLabel() || '单一') + ' 清晰度');
    }
  }
  // 兼容旧调试钩子：无多档时提示，有 HLS 多档时在档位间循环。
  function cycleQuality() {
    if ((state.qualityOptions || []).some(function (x) { return x.url; })) {
      // 只在「本机可播」的档位之间循环（vvc / 不可解 hevc 已被置灰）
      var nat = state.qualityOptions.filter(function (o) { return !qualityGate(o).dead; });
      if (!nat.length) { toast('没有本机可播放的清晰度档位'); return; }
      var cur = -1;
      for (var i = 0; i < nat.length; i++) if (nat[i].key === state.qualityKey) cur = i;
      selectQuality(nat[(cur + 1) % nat.length]);
      return;
    }
    var opts = (state.qualityOptions || []).filter(function (o) { return o.levelIndex != null; });
    if (opts.length <= 1) { toast('该视频只有单一清晰度'); return; }
    var idx = opts.findIndex(function (o) { return o.levelIndex === state.quality; });
    selectQuality(opts[(idx + 1) % opts.length]);
  }

  // ---- 全屏 ----
  // 双击只切换网页容器全屏，保留选集、手势和自定义控制栏。
  // 只有明确点击全屏按钮或按 F，才允许在无容器全屏的设备上调用系统播放器。
  function isFullscreen() {
    return !!(document.fullscreenElement || document.webkitFullscreenElement || state.iosFs);
  }
  function toggleFullscreen(explicit) {
    var box = fsBox() || $('player'), v = $('video');
    if (state.iosFs) { try { v.webkitExitFullscreen(); } catch (e) {} return; }
    if (isFullscreen()) {
      (document.exitFullscreen || document.webkitExitFullscreen || function () {}).call(document);
      return;
    }
    var request = box.requestFullscreen || box.webkitRequestFullscreen;
    if (!request && explicit !== true) return;
    try {
      if (request) {
        Promise.resolve(request.call(box)).catch(function () { toast('全屏被浏览器拒绝'); });
      } else if (v.webkitEnterFullscreen) {
        v.webkitEnterFullscreen();
        state.iosFs = !!v.webkitDisplayingFullscreen;
      } else {
        toast('当前浏览器不支持全屏');
      }
    } catch (e) { toast('全屏被浏览器拒绝'); }
  }
  // 只有浏览器确认的当前视频可在后台连播。不把「已点按钮」或别的标签页当作画中画。
  var pipRequest=null,pipFeedback;
  function inPlayerPip(v=$('video')){
    return !!v && (document.pictureInPictureElement===v || v.webkitPresentationMode==='picture-in-picture');
  }
  function pipMethod(v){
    if(document.pictureInPictureEnabled===false || v.disablePictureInPicture ||
       v.readyState<1 || !v.videoWidth || v.error)return '';
    if(typeof v.requestPictureInPicture==='function' && typeof document.exitPictureInPicture==='function')return 'standard';
    try{
      if(typeof v.webkitSetPresentationMode==='function'&&
         v.webkitSupportsPresentationMode?.('picture-in-picture'))return 'webkit';
    }catch{/* 旧 WebKit 可能只在首帧解码后才允许查询。 */}
    return '';
  }
  function syncPip(){
    const button=$('btnPip'),v=$('video');
    if(!button||!v)return;
    const active=inPlayerPip(v);
    button.hidden=window.AikanTV?.enabled()||(!active&&!pipMethod(v));
    button.disabled=pipRequest?.video===v;
    button.setAttribute('aria-pressed',String(active));
    button.title=active?'退出画中画':'画中画';
    button.setAttribute('aria-label',button.title);
  }
  function exitPip(v){
    if(document.pictureInPictureElement===v)return document.exitPictureInPicture();
    if(v.webkitPresentationMode==='picture-in-picture')return v.webkitSetPresentationMode('inline');
  }
  function dismissPip(v){
    // 关闭播放器和切换账号时，只能退出本站当前视频的小窗。
    if(pipRequest?.video===v)pipRequest=null;
    try{Promise.resolve(exitPip(v)).catch(()=>{});}catch{}
  }
  function pipMessage(text){
    clearTimeout(pipFeedback);
    const hint=$('pipHint');
    if(!hint)return;
    hint.textContent=text;
    if(text){
      showPlayerUi();
      pipFeedback=setTimeout(()=>{hint.textContent='';},2600);
    }
  }
  function pipChanged(v){
    if(v!==$('video')||$('player').classList.contains('hidden')){
      if(inPlayerPip(v))dismissPip(v);
      return;
    }
    if(inPlayerPip(v)){
      clearNextFrame();
      const full=document.fullscreenElement||document.webkitFullscreenElement;
      if(full===fsBox()||full===$('player')){
        try{Promise.resolve((document.exitFullscreen||document.webkitExitFullscreen).call(document)).catch(()=>{});}catch{}
      }
    }
    syncPip();
    if(!document.hidden)showPlayerUi();
  }
  async function togglePip(event){
    event.stopPropagation();
    const v=$('video');
    if(!v||pipRequest||$('player').classList.contains('hidden'))return;
    const active=inPlayerPip(v),method=pipMethod(v);
    if(!active&&!method){syncPip();return;}
    const op=pipRequest={video:v};
    pipMessage('');
    syncPip();
    try{
      // 在点击手势里直接请求，避免等待全屏退出或网络响应耗掉用户激活。
      if(active)await exitPip(v);
      else if(method==='standard')await v.requestPictureInPicture();
      else v.webkitSetPresentationMode('picture-in-picture');
      if(!active && (pipRequest!==op || v!==$('video') || $('player').classList.contains('hidden'))){
        if(!pipRequest&&inPlayerPip(v))dismissPip(v);
      }
    }catch(error){
      if(pipRequest!==op||v!==$('video'))return;
      pipMessage(active?'请在小窗里点返回网页':error?.name==='InvalidStateError'?'请等视频开始播放后再试':
        '无法开启画中画，请检查浏览器和系统权限');
    }finally{
      if(pipRequest===op){pipRequest=null;syncPip();}
    }
  }

  // 只在控制层可见时按设备时间对齐下一分钟，唤醒时立刻重新读钟。
  var clockTimer=null;
  function stopPlayerClock(){
    clearTimeout(clockTimer);
    clockTimer=null;
  }
  function syncPlayerClock(){
    const clock=$('playerClock');
    if(!clock||document.hidden||$('player').classList.contains('hidden')||fsBox()?.classList.contains('ui-idle')){
      stopPlayerClock();
      return;
    }
    const now=new Date();
    const time=[now.getHours(),now.getMinutes()].map(n=>String(n).padStart(2,'0')).join(':');
    if(clock.textContent!==time){
      clock.textContent=clock.dateTime=time;
      clock.setAttribute('aria-label','当前时间 '+time);
    }
    if(!clockTimer)clockTimer=setTimeout(()=>{
      clockTimer=null;
      syncPlayerClock();
    },60000-now.getSeconds()*1000-now.getMilliseconds());
  }

  // 仅网页播放器全屏时监听设备转向。进入全屏、缩放、键盘和选集分栏都不是转向。
  function bindRotationLock(){
    const button=$('btnOrientationLock'),label=$('orientationLabel'),notice=$('orientationNotice');
    const frame=$('pViewport');
    const layout=matchMedia('(orientation: landscape)');
    const viewAxis=()=>layout.matches?'landscape':'portrait';
    // 保留正反方向。平板的自然方向可以是横屏，不能固定假定竖屏是 0 度。
    const degrees=value=>Number.isFinite(value)&&value%90===0?(value%360+360)%360:null;
    const axes=['angle','legacy'];
    function readScreen(){
      const api=window.screen?.orientation;
      const direction=api?.type;
      return {
        direction,type:/^(landscape|portrait)-/.exec(direction)?.[1]||'',
        angle:degrees(api?.angle),legacy:degrees(window.orientation)
      };
    }
    const inPlayer=()=>{
      const element=document.fullscreenElement||document.webkitFullscreenElement;
      return !!element&&(element===fsBox()||element===$('player'))&&!state.iosFs&&!$('player').classList.contains('hidden');
    };
    let last='',initial,observed,held=null,timer,feedback,recheck,beforePaint;
    let legacyEvent=false;
    function stopChecking(){
      clearTimeout(recheck);
      cancelAnimationFrame(beforePaint);
      legacyEvent=false;
    }
    function hide(){
      clearTimeout(timer);
      clearTimeout(feedback);
      notice.textContent='';
      button.hidden=true;
      button.disabled=false;
      button.setAttribute('aria-pressed','false');
      delete button.dataset.lockMode;
    }
    function explain(text){
      hide();
      notice.textContent=text;
      feedback=setTimeout(()=>{notice.textContent='';},2600);
    }
    // 全屏元素保持不动。只旋转内部的播放器，视频节点、播放地址和进度不变。
    function orient(turn){
      if((Number(frame.dataset.turn)||0)===turn)return;
      stopRateHold();
      closeQualityMenu();
      closeRateMenu();
      if(turn)frame.dataset.turn=String(turn);
      else delete frame.dataset.turn;
      frame.dispatchEvent(new Event('playerlayout'));
      pictureView?.render();
      if($('pEpisodePanel').classList.contains('open'))centerCurrentEpisode();
    }
    function baseline(){
      observed=readScreen();
      last=viewAxis();
      initial={...observed,axis:last};
    }
    function release(manual=false){
      const current=held;
      try{current?.api?.unlock();}
      catch{
        // 退出全屏时系统可能已释放。手动解锁被拒绝时保留按钮，不能展示成功。
        if(manual){notice.textContent='请退出全屏解除方向锁定';return false;}
      }
      held=null;
      hide();
      if(!current)return true;
      clearTimeout(current.timeout);
      orient(0);
      return true;
    }
    function locked(request,mode){
      clearTimeout(request.timeout);
      if(button.dataset.lockMode===mode)return;
      button.disabled=false;
      button.dataset.lockMode=mode;
      button.setAttribute('aria-pressed','true');
      const action=mode==='player'?'解除画面锁定':'解除屏幕方向锁定';
      button.setAttribute('aria-label',action);
      button.title=action;
      label.textContent='解除锁定';
      if(mode==='player'){
        label.textContent='仅锁定画面';
        feedback=setTimeout(()=>{if(held===request)label.textContent=action;},1800);
      }
      showPlayerUi();
    }
    function unavailable(){
      release();
      baseline();
      explain('无法获取转向角度，请使用系统旋转锁定');
    }
    // type 有时先于角度更新。以进入全屏时的方向为参照，分别记录两个接口可信的起始角。
    function captureAngles(request,current){
      for(const key of axes){
        if(request.origin[key]!=null||current[key]===null)continue;
        if(initial[key]!==null && (!initial.type||initial.type===initial.axis)){
          const sameAxis=current[key]%180===initial[key]%180;
          if(sameAxis!==(request.axis===initial.axis))continue;
        }
        request.origin[key]=current[key];
      }
    }
    function compensate(request,current,view,final){
      const swapped=request.axis!==view;
      if(!swapped)captureAngles(request,current);
      // 只比较同一接口的前后读数，角度差与实际横竖布局须吻合。
      for(const key of axes){
        if(request.origin[key]==null||current[key]===null)continue;
        const turn=degrees(request.origin[key]-current[key]);
        if((turn%180!==0)!==swapped)continue;
        if(request.usePlayer||turn)locked(request,'player');
        if(current.type===view)request.verifiedDirection=current.direction;
        orient(turn);
        return !current.type||current.type===view;
      }
      if(!final)return;
      // 同一个已确认的方向有时会重报错误角度。保留已核实的变换，但不能沿用到另一方向。
      if(current.type===view && current.direction===request.verifiedDirection)return;
      // 仅调整窗口或出现软键盘不能解除锁定。没有可靠角度时也不能猜测旋转方向。
      if((request.usePlayer && !button.dataset.lockMode) ||
         ((swapped||frame.dataset.turn) && (current.type===view||legacyEvent)))unavailable();
    }
    function fallback(request){
      if(held!==request)return;
      if(!inPlayer()){reset();return;}
      request.usePlayer=true;
      checkRotation();
    }
    function reset(){
      stopChecking();
      last='';
      initial=observed=null;
      release();
    }
    function sync(){
      if(!inPlayer()){reset();return;}
      if(!last)baseline();
    }
    function changed(final=false){
      if(!inPlayer()||document.hidden||!last)return;
      const current=readScreen(),view=viewAxis();
      if(held){
        compensate(held,current,view,final);
        return;
      }
      let next=current.type;
      if(!next||next===observed.type){
        // resize 仅用于复查。角度必须确实变化，并与全屏布局的横竖方向吻合。
        const turned=axes.some(key=>{
          if(initial[key]===null||current[key]===null||current[key]%180===observed[key]%180)return false;
          return current[key]%180===initial[key]%180?view===initial.axis:view!==initial.axis;
        });
        const legacyOnly=legacyEvent&&!next&&current.angle===null&&current.legacy===null;
        if(!turned&&!legacyOnly)return;
        next=view;
      }
      observed=current;
      if(next===last)return;
      last=next;
      hide();
      const text=next==='landscape'?'锁定横屏':'锁定竖屏';
      button.title=label.textContent=text;
      button.setAttribute('aria-label',text);
      button.hidden=false;
      timer=setTimeout(hide,4000);
      return true;
    }
    function checkRotation(event){
      clearTimeout(recheck);
      cancelAnimationFrame(beforePaint);
      if(!inPlayer()||document.hidden||!last)return;
      // 布局比角度先变时，尽量在下一帧绘制前补偿。仅在转向初期短暂复核，不猜测旋转方向。
      if(held&&event){
        const request=held;
        let frames=6;
        function readTurn(){
          if(held!==request||!inPlayer()||document.hidden)return;
          if(!compensate(request,readScreen(),viewAxis(),false)&&--frames)
            beforePaint=requestAnimationFrame(readTurn);
        }
        beforePaint=requestAnimationFrame(readTurn);
      }
      // 转向事件有时早于接口值，有时只收到尺寸变化。最多再读四次，重复信号不延长提示。
      if(event?.type==='orientationchange')legacyEvent=true;
      let delay=48;
      function probe(){
        if(changed(delay>384)||delay>384||!inPlayer()||document.hidden)return stopChecking();
        recheck=setTimeout(probe,delay);
        delay*=2;
      }
      probe();
    }
    function nativeLock(){
      const screen=window.screen,api=screen?.orientation;
      if(typeof api?.lock==='function'&&typeof api.unlock==='function')return api;
      // 旧接口必须成对可用，并且明确返回成功。标准接口被拒绝后不再调用另一套接口。
      for(const [lock,unlock] of [['lockOrientation','unlockOrientation'],['mozLockOrientation','mozUnlockOrientation'],
          ['msLockOrientation','msUnlockOrientation']]){
        if(typeof screen?.[lock]==='function'&&typeof screen[unlock]==='function'){
          return {lock:axis=>screen[lock](axis),unlock:()=>screen[unlock](),legacy:true};
        }
      }
    }
    button.addEventListener('click',async e=>{
      e.stopPropagation();
      if(button.disabled||button.hidden||!inPlayer())return;
      if(held){
        if(!release(true))return;
        stopChecking();
        baseline();
        explain('已解除方向锁定');
        return;
      }
      if(changed())return;
      clearTimeout(timer);
      button.disabled=true;
      const api=nativeLock(),current=readScreen();
      const request=held={axis:last,origin:{},api:null,usePlayer:false};
      captureAngles(request,current);
      if(!api)return fallback(request);
      request.api=api;
      // 单独指定横屏或竖屏仍允许翻转 180°。只在实际布局和方向一致时锁定当前正反朝向。
      const exact=!api.legacy&&current.type===last&&last===viewAxis()&&
        /^(landscape|portrait)-(primary|secondary)$/.test(current.direction)&&
        (current.angle===null||request.origin.angle!=null);
      // 个别浏览器提供接口却不返回结果，不能让解锁按钮一直不可用。
      request.timeout=setTimeout(()=>fallback(request),1200);
      try{
        if(api.legacy){
          if(api.lock(request.axis)!==true){request.api=null;return fallback(request);}
        }else if(exact){
          try{await api.lock(current.direction);}
          catch(error){
            // 只在浏览器不接受精确参数时重试轴向。权限拒绝、方向改变或已退出都不重试。
            if(!['TypeError','NotSupportedError'].includes(error?.name)||held!==request||request.usePlayer||
                !inPlayer()||document.hidden||viewAxis()!==request.axis||readScreen().direction!==current.direction)throw error;
            await api.lock(request.axis);
          }
        }else await api.lock(request.axis);
      }catch{
        if(held!==request)return;
        request.api=null;
        return fallback(request);
      }
      if(held!==request||!inPlayer()){
        if(held===request)reset();
        else if(!held)try{api.unlock();}catch{}
        return;
      }
      // 某些浏览器返回成功后仍会转向。保留同一个锁定基准，后续按实际角度补偿。
      if(!button.dataset.lockMode)locked(request,'system');
      checkRotation();
    });
    window.screen?.orientation?.addEventListener?.('change',checkRotation);
    window.addEventListener('orientationchange',checkRotation);
    window.addEventListener('resize',checkRotation);
    layout.addEventListener?.('change',checkRotation);
    window.addEventListener('pagehide',()=>{reset();stopPlayerClock();});
    window.addEventListener('pageshow',()=>{sync();syncPlayerClock();});
    document.addEventListener('visibilitychange',()=>{
      syncPlayerClock();
      if(document.hidden){
        stopChecking();
        if(!held)hide();
      }else{
        sync();
        checkRotation();
      }
    });
    return {sync,reset};
  }
  // 播放器控制层自动淡出：播放中 2.6 秒无操作就收起，暂停 / 打开菜单 / 选集面板时保持显示。
  // 以前只在全屏生效，普通窗口里控制条常驻反而压缩画面；现在全尺寸统一。
  var fsIdleTimer = null;
  function fsBox() { return document.querySelector('.player-inner'); }
  function showPlayerUi(sticky) {
    var box = fsBox(); if (!box) return;
    box.classList.remove('ui-idle');
    if(!clockTimer)syncPlayerClock();
    if (sticky) box.classList.add('ui-sticky');
    if (fsIdleTimer) { clearTimeout(fsIdleTimer); fsIdleTimer = null; }
    if (box.classList.contains('ui-sticky')) return;
    var v = $('video');
    if (!v || v.paused) return;
    fsIdleTimer = setTimeout(function () {
      fsIdleTimer = null;
      var b = fsBox(); if (!b || b.classList.contains('ui-sticky')) return;
      var vv = $('video');
      if (vv && !vv.paused) { b.classList.add('ui-idle'); stopPlayerClock(); }
    }, 2600);
  }
  function releasePlayerUi() {
    var box = fsBox(); if (!box) return;
    if (!$('qualityMenu').classList.contains('hidden')) return;
    box.classList.remove('ui-sticky');
    // 缓冲完成、起播等媒体事件不应唤醒控制栏。手势和键盘仍会直接调用 showPlayerUi。
    if (box.classList.contains('ui-idle')) return;
    showPlayerUi();
  }
  function resetPlayerUi() {
    if (fsIdleTimer) { clearTimeout(fsIdleTimer); fsIdleTimer = null; }
    var box = fsBox(); if (box) box.classList.remove('ui-idle', 'ui-sticky');
  }
  function syncFullBtn() {
    rotationLock?.sync();
    syncPip();
    var b = $('btnFull'); if (!b) return;
    setIconLabel(b, isFullscreen() ? 'minimize' : 'maximize', isFullscreen() ? '退出全屏' : '全屏');
    var box = fsBox();
    var systemOnly = box && !box.requestFullscreen && !box.webkitRequestFullscreen && $('video').webkitEnterFullscreen;
    var label = isFullscreen() ? '退出全屏' : systemOnly ? '系统全屏' : '全屏';
    b.setAttribute('aria-label', label);
    b.title = label + '（快捷键 F）';
    b.classList.toggle('on', isFullscreen());
    if (isFullscreen()) showPlayerUi(); else { resetPlayerUi(); syncPlayerClock(); }
  }

  function destroyHls() {
    if (state.hls) { try { state.hls.destroy(); } catch (e) {} state.hls = null; }
  }

  // ---- 播放错误提示、加载超时与一键切源 ----
  var playWatchdog = null;   // 硬超时：明显「一点数据都没来」才报错
  var playSlowHint = null;   // 软提示：慢网络先提醒一句「正在加载」，不打断播放
  function clearPlayWatchdog() {
    if (playWatchdog) { clearTimeout(playWatchdog); playWatchdog = null; }
    if (playSlowHint) { clearTimeout(playSlowHint); playSlowHint = null; }
  }
  function hidePlayerError() {
    clearPlayWatchdog();
    var box = $('playerError'); if (box) box.classList.add('hidden');
    var fb = $('btnPlayerFallback'); if (fb) fb.classList.add('hidden');
    // P2-13：隐藏错误条时必须同步取消在途的降级检索并复位 loading，
    // 否则旧 bool 会拦住下一轮请求，旧响应还会回写已经换掉的播放上下文。
    cancelFallback();
  }
  function showPlayerError(msg, kind) {
    globalThis.aikanPlayMetrics?.fail(['hevc','bvc2'].includes(kind)?'decode':'other');
    clearNextFrame();
    clearSwipeMotion();
    clearPlayWatchdog();
    var box = $('playerError'); if (!box) return;
    $('playerErrorText').textContent = msg || '播放失败，请重试或切换数据源。';
    var retry = $('btnPlayerRetry');
    var compat = optionByKey('compat');
    var canCompat = !!(compat && compat.url && state.qualityKey !== 'compat');
    // 编码类问题（bvc2/hevc）重试同一档没有意义：按钮改成「切到 360P 兼容」，没有兼容档就干脆不给重试。
    if (retry) {
      var coding = kind === 'bvc2' || kind === 'hevc';
      retry.dataset.mode = coding && canCompat ? 'compat' : 'retry';
      retry.textContent = coding && canCompat ? '切到 360P 兼容' : '重试';
      retry.classList.toggle('hidden', coding && !canCompat);
    }
    hidePlayerLoading();
    box.classList.remove('hidden');
    showPlayerUi(true);
    var switchSource = $('btnPlayerSwitch');
    if (switchSource) switchSource.classList.toggle('hidden', !!(state.detail && state.detail.offline));
    if (state.detail && state.detail.offline) {
      // 本地观看不请求在线候选。浏览器无法解码原片时仍可手动选择本地转码档。
      var lower = state.qualityOptions.find(function (o) { return o.hls; });
      if (kind === 'local' && retry && lower) {
        retry.dataset.mode = 'local';
        retry.textContent = '切到 ' + lower.label;
      }
      return;
    }
    loadFallback(); // 顺手找同剧的其它源，播放失败时给一条能直接续上的路
  }

  // 播放降级：向后端要「同一部剧在其它源」的候选，直接跳到对应集继续看。
  var FALLBACK_TIMEOUT_MS = 8000;
  var fallbackSeq = 0;
  var fallbackReq = null;
  var fallbackCtxKey = '';

  // 降级请求属于哪个播放上下文：源、剧、集、播放器代次（每次 openPlayer/closePlayer 自增）。
  function fallbackContextKey() {
    var d = state.detail;
    return state.viewSource + '|' + (d && d.id ? d.id : '') + '|' + (state.line || 0) + '|' + (state.epIdx || 0) + '|' + (state.playToken || 0);
  }

  // 取消在途降级请求并同步复位所有可见状态：隐藏错误条、换源、切集、成功取到候选之后都走这里。
  function cancelFallback() {
    fallbackSeq++;
    var req = fallbackReq;
    fallbackReq = null;
    state.fallbackLoading = false;
    state.fallback = null;
    fallbackCtxKey = '';
    if (req) {
      if (req.timer) { clearTimeout(req.timer); req.timer = null; }
      if (req.ctrl) { try { req.ctrl.abort(); } catch (e) {} }
      if (req.kind === 'switch') { var sw = $('btnPlayerSwitch'); if (sw) sw.disabled = false; }
    }
    var btn = $('btnPlayerFallback'); if (btn) btn.classList.add('hidden');
  }

  // 只允许「当前在途请求」复位 loading 和按钮禁用态；旧请求、被取消请求的收尾不得影响新请求。
  function finishFallbackRequest(req) {
    if (req.timer) { clearTimeout(req.timer); req.timer = null; }
    if (fallbackReq !== req) return;
    fallbackReq = null;
    state.fallbackLoading = false;
    if (req.kind === 'switch') { var sw = $('btnPlayerSwitch'); if (sw) sw.disabled = false; }
  }

  function startFallbackRequest(kind, key, onTimeout) {
    var req = { id: ++fallbackSeq, kind: kind, key: key, ctrl: null, timer: null, promise: null };
    fallbackReq = req;
    state.fallbackLoading = true;
    var ctrl = (typeof AbortController === 'function') ? new AbortController() : null;
    req.ctrl = ctrl;
    // 不再把超时交给 request()：外部 AbortController 才能把「超时」与「被新一轮取消」区分开。
    var ep = state.detail?.lines?.[state.line]?.episodes[state.epIdx];
    var episodeId = stableEpisodeId(ep?.id);
    req.promise = api('/api/play/fallback', {
      source: state.viewSource, id: state.detail ? state.detail.id : '', index: state.epIdx || 0,
      episodeId: episodeId, episodeName: episodeId ? '' : ep?.name || '',
    }, ctrl ? { signal: ctrl.signal } : undefined);
    req.timer = setTimeout(function () {
      req.timer = null;
      if (fallbackReq !== req) return;
      finishFallbackRequest(req);
      if (ctrl) { try { ctrl.abort(); } catch (e) {} }
      if (onTimeout) onTimeout();
    }, FALLBACK_TIMEOUT_MS);
    return req;
  }

  function loadFallback() {
    var btn = $('btnPlayerFallback');
    var d = state.detail;
    if (!btn || !d || !d.id || d.provisional) return;
    var key = fallbackContextKey();
    btn.classList.add('hidden');
    // 同一上下文的重复失败触发去重；上下文变了则必须取消旧请求、重新发起。
    if (fallbackReq && fallbackReq.kind === 'load' && fallbackReq.key === key) return;
    cancelFallback();
    var req = startFallbackRequest('load', key);
    req.promise.then(function (r) {
      if (fallbackReq !== req) return;
      if (key !== fallbackContextKey()) { finishFallbackRequest(req); return; }
      finishFallbackRequest(req);
      var list = (r && r.candidates) || [];
      if (!list.length) return;
      state.fallback = list[0];
      fallbackCtxKey = key;
      btn.textContent = '换到「' + list[0].name + '」' + (list[0].episodeName ? '看' + list[0].episodeName : '观看');
      btn.classList.remove('hidden');
    }).catch(function () {
      // 降级检索失败/超时/被取消不影响原有重试/换源按钮；仅最新请求复位 loading。
      finishFallbackRequest(req);
    });
  }
  function useFallback() {
    var fb = state.fallback;
    if (!fb) { toast('暂时没找到同剧的其它源'); return; }
    // 播放上下文已经变化（错误条早已隐藏/换了集或播放器）：过期的候选不得再关闭播放器、跳转或弹 toast。
    if (!fallbackCtxKey || fallbackCtxKey !== fallbackContextKey()) {
      state.fallback = null;
      fallbackCtxKey = '';
      var staleBtn = $('btnPlayerFallback'); if (staleBtn) staleBtn.classList.add('hidden');
      return;
    }
    closePlayer();
    state.pendingPlay = fb;
    toast('正在换到 ' + fb.name + (fb.episodeName ? ' ' + fb.episodeName : '') + '…');
    openDetail(fb.id, fb.source);
  }
  // 加载监测分两级，避免把「网络慢」误判成「源坏了」：
  //   8 秒还没数据 → 只弹一句非阻断的「网络较慢，正在加载」，用户继续等，不吓人；
  //   HLS/服务端转码 25 秒、直连 15 秒仍一点数据都没有 → 才弹错误横幅并给重试/换源。
  // 期间只要拿到元数据/缓冲/首帧（见 bindPlayerEvents 的 loadedmetadata/progress），就立刻清掉这两级。
  function armPlayWatchdog() {
    clearPlayWatchdog();
    var hardMs = state.hlsMode ? 25000 : 15000;
    playSlowHint = setTimeout(function () {
      playSlowHint = null;
      var v = $('video');
      if (v && v.readyState < 1 && !v.error) toast('网络较慢，正在加载，请稍候…');
    }, 8000);
    playWatchdog = setTimeout(function () {
      playWatchdog = null;
      var v = $('video');
      if (v && v.readyState < 1 && !v.error) {
        globalThis.aikanPlayMetrics?.fail('timeout');
        if (state.playKind === 'local') return switchLocalToOnline(v);
        // 超时可能连 error 事件都不来，这里兜底把「切换中…」清掉，别让按钮永远卡住。
        if (state.switching) { state.switching = false; updateQualityBtn(); }
        showPlayerError('播放加载超时（' + Math.round(hardMs / 1000) + ' 秒未收到数据），可能是当前数据源或网络较慢，请换源或重试。');
      }
    }, hardMs);
  }
  function switchLocalToOnline(v, manual) {
    if (state.playKind !== 'local' || state.epSwitching || !state.detail ||
        $('player').classList.contains('hidden') || state.srcEpKey !== epSeekKey()) return;
    if (!manual && state.hlsMode && state.localTarget) {
      if (switchNativeQuality(optionByKey('original'), false)) toast('本地转码失败，正在切回原画');
      return;
    }
    if (state.detail.offline) {
      var local = state.localTarget;
      if (!local || local.failed) return;
      local.failed = true;
      if (!local.pending) local.pending = {at:state.pendingSeek || v.currentTime || 0, play:local.playing};
      clearPlayWatchdog();
      clearDiag();
      v.pause();
      state.switching = false;
      updateQualityBtn();
      var unavailable = '本地文件无法播放，请在「本地观看」中检查视频';
      if (!local.enabled) return showPlayerError(unavailable);
      // 浏览器不支持原片编码时 videoWidth 可能始终为 0。重新核实文件可读、尺寸足够再提示。
      var seq = playSeq;
      probeLocalSide(local.file).then(function (side) {
        if (seq !== playSeq || local !== state.localTarget || !local.failed) return;
        local.side = side;
        state.qualityOptions = localOptions(local);
        updateQualityBtn();
        if (state.qualityOptions.length > 1) showPlayerError('原画无法播放，可尝试降低清晰度', 'local');
        else showPlayerError(unavailable);
      });
      return;
    }
    var pos = v.currentTime || state.pendingSeek || state.lastPos || 0;
    clearPlayWatchdog();
    clearDiag();
    v.pause();
    if (!manual) {
      toast('本地视频无法播放，正在切换在线源');
      refreshLocalIndex();
    }
    showPlayerLoading('正在切换在线源…');
    playEpisode(state.line, state.epIdx, pos, true, true, true);
  }

  function onVideoError() {
    var v = $('video'); if (!v || !state.detail) return;
    if (state.playKind === 'local') {
      if (v.error && v.error.code !== 1) switchLocalToOnline(v);
      return;
    }
    // 直链（native）有自己的三级降级阶梯（见 bindPlayerEvents），由它给出具体原因；
    // 这里只管 HLS 等其它播放方式，否则阶梯刚决定「先重试一次」，这条又立刻弹一句通用失败。
    if (state.playKind === 'native') return;
    // 原生 HLS（Safari 等）直连失败同样先回退代理。
    if (state.directFallback && !state.directFallback.tried) {
      if (fallbackToProxy()) return;
    }
    var code = v.error ? v.error.code : 0;
    var msg = code === 4
      ? '视频源不可用或格式不受支持（MEDIA_ERR_SRC_NOT_SUPPORTED），可能是当前数据源受限，请换源或重试。'
      : '播放失败（错误码 ' + code + '），请换源或重试。';
    showPlayerError(msg);
    toast('播放失败，请换源或重试');
  }
  function retryPlayback() {
    hidePlayerError();
    if (!state.detail) { toast('请重新选择剧集'); return; }
    playEpisode(state.line || 0, state.epIdx || 0, $('video').currentTime || 0, false);
  }
  // P1(W-02)：播放失败时的「换数据源」不再丢掉当前剧。
  // 优先复用 loadFallback 已取到的同剧候选（state.fallback），没有就现取一次
  // /api/play/fallback（按剧名找同剧）；仍没有才让用户从源列表里选，
  // 选中后用 openDetail(同一部剧 id, 新源) 打开并续上当前集号，全程保留 state.detail。
  function switchPlaybackSource() {
    var d = state.detail;
    if (!d || !d.id) { toast('请先选择要播放的剧集'); return; }
    if (d.provisional) return chooseSourceForCurrentDrama(d);
    var key = fallbackContextKey();
    if (state.fallback && fallbackCtxKey === key) { useFallback(); return; }
    // 同一上下文里换源按钮被连点：只保留一个在途请求，避免旧响应替新请求解锁或跳转。
    if (fallbackReq && fallbackReq.kind === 'switch' && fallbackReq.key === key) return;
    cancelFallback();
    var btn = $('btnPlayerSwitch'); if (btn) btn.disabled = true;
    var req = startFallbackRequest('switch', key, function () {
      // 超时：按钮已由 finishFallbackRequest 恢复；只有仍在原上下文才退回普通换源面板。
      if (key !== fallbackContextKey()) return;
      chooseSourceForCurrentDrama(d);
    });
    req.promise.then(function (r) {
      if (fallbackReq !== req) return;
      if (key !== fallbackContextKey()) { finishFallbackRequest(req); return; }
      finishFallbackRequest(req);
      var list = (r && r.candidates) || [];
      if (list.length) { state.fallback = list[0]; fallbackCtxKey = key; useFallback(); return; }
      chooseSourceForCurrentDrama(d);
    }).catch(function () {
      // 被取消/已被新上下文取代的旧请求：不碰新请求的 loading、按钮或弹窗。
      if (fallbackReq !== req) return;
      if (key !== fallbackContextKey()) { finishFallbackRequest(req); return; }
      finishFallbackRequest(req);
      chooseSourceForCurrentDrama(d);
    });
  }
  // 没有同剧候选时，让用户从其它源里选一个，切源后按剧名重新搜索（不同源剧 id 不通用）。
  function chooseSourceForCurrentDrama(d) {
    var list = (state.sources || []).filter(function (s) {
      return s && s.id && s.id !== state.viewSource && s.id !== '__all';
    });
    if (!list.length) { toast('没有其他可用数据源'); return; }
    var names = list.map(function (s, i) { return (i + 1) + '. ' + (s.name || s.id); }).join('\n');
    var ans = window.prompt('没找到同剧的其它源，选择要切换到的数据源（输入序号）：\n' + names, '1');
    if (ans === null) return;
    var idx = parseInt(ans, 10) - 1;
    if (!(idx >= 0 && idx < list.length)) { toast('无效的选择'); return; }
    var nextId = list[idx].id;
    // 不同源的剧 id 不通用，直接把原 id 丢给新源大概率 404；切源后用剧名在新源里搜一次更靠谱。
    closePlayer();
    toast('已切换到「' + (list[idx].name || nextId) + '」，正在按剧名搜索该剧…');
    setActiveSource(nextId).then(function () {
      if (cur() !== nextId) return;
      if (d.title) { $('q').value = d.title; doSearch(); }
      else toast('已切换数据源，请重新选择剧集');
    }).catch(function (e) { toast('切换失败：' + ((e && e.message) || '网络错误')); });
  }


  // 倍速播放时按倍速放大 hls.js 的前向缓冲：默认 30 秒是「媒体秒」，2× 只有 15 秒墙钟，
  // 弱 NAS 转码稍慢就会每十几秒断一次。backBufferLength 限制回看缓冲，避免长剧集占满内存。
  function hlsBufferConfig(rate) {
    var r = (typeof rate === "number" && rate > 1) ? rate : 1;
    // 本地分片按需生成，限制预读以免暂停或拖动时转码整集。
    if (state.playKind === 'local') return {
      maxBufferLength: Math.min(30, Math.round(12 * r)), maxMaxBufferLength: 30,
      maxBufferSize: 4 * 1024 * 1024, backBufferLength: 15
    };
    var len = Math.min(120, Math.round(30 * r));
    return {
      maxBufferLength: len,
      maxMaxBufferLength: Math.min(600, len * 4),
      maxBufferSize: Math.min(240 * 1024 * 1024, Math.round(60 * 1024 * 1024 * r)),
      backBufferLength: 30
    };
  }
  function syncHlsBuffer() {
    var h = state.hls;
    if (!h || !h.config) return;
    var c = hlsBufferConfig(effectiveRate());
    h.config.maxBufferLength = c.maxBufferLength;
    h.config.maxMaxBufferLength = c.maxMaxBufferLength;
    h.config.maxBufferSize = c.maxBufferSize;
    h.config.backBufferLength = c.backBufferLength;
  }

  // 把一条 HLS 地址挂到 <video> 上。多码率 master 清单才生成码率档位；服务端转码清单是单码率，
  // 档位仍由 state.qualityOptions（/api/play 给的菜单）决定，这里不覆盖。
  function attachHls(url, prepared) {
    var v = $('video');
    state.hlsMode = true;
    // 服务端转码清单是 EVENT 类型：转码没结束时清单会一直追加分片，video.duration 也随之变长。
    // 这期间不能用「临近片尾」判断自动连播，否则刚播到当前已产出的末尾就被当成播完而跳集。
    state.hlsLive = state.playKind !== 'local';
    if (window.Hls && window.Hls.isSupported()) {
      var hlsCfg = hlsBufferConfig(state.rate);
      if (state.playKind === 'local') hlsCfg.startPosition = state.pendingSeek || 0;
      // 服务端转码清单是 EVENT、分片从 0 开始，但 hls.js 会把「还没有 ENDLIST 的清单」当直播，
      // 默认从 liveSyncPosition（末尾前 3 个分片）起播。下一集在片尾前已经预热出若干分片，
      // 切集时就会从中间起播、丢掉开头几秒。对「从 0 起播」的转码流显式指定 startPosition=0。
      // 续播/切档不覆盖：避免深续播时还要等转码从 0 追到目标位置。
      if (state.playKind === 'native' && Math.floor(state.pendingSeek || 0) <= 0 &&
          (state.qualityOptions || []).some(function (o) { return o && o.transcode; })) {
        hlsCfg.startPosition = 0;
      }
      var hls = prepared || new window.Hls(hlsCfg);
      state.hls = hls;
      function syncManifest() {
        state.levels = (hls.levels || []).map(function (lv) {
          return { height: lv.height, bitrate: lv.bitrate, name: lv.name || '' };
        });
        // 真正的多码率 HLS（master playlist）才给出多档选项；单码率只显示实际分辨率。
        if (state.levels.length > 1) {
          state.qualityOptions = [{ label: '自动', levelIndex: -1 }].concat(state.levels.map(function (lv, i) {
            return { label: levelLabel(lv), levelIndex: i };
          }));
        }
        state.busyRetries = 0;
        updateQualityBtn();
      }
      hls.on(window.Hls.Events.MANIFEST_PARSED, syncManifest);
      // 清单里出现 EXT-X-ENDLIST 后 hls.js 会把 details.live 置 false：那一刻起 duration 才是真实总长。
      function syncLive(d) { if (d && d.details) state.hlsLive = d.details.live !== false; }
      hls.on(window.Hls.Events.LEVEL_LOADED, function (_e, data) { syncLive(data); });
      hls.on(window.Hls.Events.LEVEL_UPDATED, function (_e, data) { syncLive(data); });
      hls.on(window.Hls.Events.LEVEL_SWITCHED, function () {
        if (state.switching) state.switching = false;
        updateResBadge(); updateQualityBtn();
      });
      var recovered = false;
      hls.on(window.Hls.Events.ERROR, function (_e, data) {
        if (!data || !data.fatal || state.hls !== hls) return;
        globalThis.aikanPlayMetrics?.fail(data.type===window.Hls.ErrorTypes.NETWORK_ERROR?'network':
          data.type===window.Hls.ErrorTypes.MEDIA_ERROR?'decode':'other');
        if (state.playKind === 'local') return switchLocalToOnline(v);
        // 直连 HLS 的清单/分片是 XHR 拉取，上游不回 ACAO 时就是致命的 NETWORK_ERROR；
        // 这时切到代理地址即可（代理由服务端取流并重写分片），不要当成源故障。
        if (state.directFallback && !state.directFallback.tried &&
            data.type === window.Hls.ErrorTypes.NETWORK_ERROR) {
          if (fallbackToProxy()) return;
        }
        if (state.playKind === 'native') {
          // 服务端转码档：转码失败/分片取不到时走和直链一样的降档阶梯，而不是干等一个通用报错。
          if (state.switching) { state.switching = false; updateQualityBtn(); }
          // 503/429 是「转码槽位暂时排满」而不是这一档播不了：先原地等一会儿重试同一档，
          // 不要降清晰度——否则一次排队就会把整部剧永久压到 540P。
          var busyCode = data && data.response && data.response.code;
          if ((busyCode === 503 || busyCode === 429) && (state.busyRetries || 0) < 6) {
            state.busyRetries = (state.busyRetries || 0) + 1;
            toast('转码排队中，正在重试…');
            setTimeout(function () { try { hls.startLoad(); } catch (e) {} }, 2000);
            return;
          }
          if (!state.hevcFallback && autoFallbackOnce()) return;
          showPlayerError('HLS 流播放失败：' + (data.details || '流错误'));
          toast('转码线路播放失败：' + (data.details || '流错误'));
          return;
        }
        if (!recovered) {
          recovered = true;
          if (data.type === window.Hls.ErrorTypes.NETWORK_ERROR) hls.startLoad();
          else if (data.type === window.Hls.ErrorTypes.MEDIA_ERROR) hls.recoverMediaError();
          else recovered = false;
          if (recovered) { toast('播放异常，正在自动重试…'); return; }
        }
        showPlayerError('HLS 流播放失败：' + (data.details || '流错误'));
        toast('播放失败：' + (data.details || '流错误'));
      });
      if (prepared) {
        syncHlsBuffer();
        syncManifest();
        syncLive(hls.levels[hls.currentLevel] || hls.levels[0]);
      } else {
        hls.loadSource(url); hls.attachMedia(v);
      }
    } else {
      v.src = url;
    }
  }

  function openPlayer(url, type, startAt, auto, qualityInfo, playMeta) {
    var originalUrl = url;
    stopRateHold();
    var v = $('video');
    state.directFallback = null;
    // 直连优先：服务端在 direct=1 时返回上游直链 + proxyUrl。HTTPS 页面不能直连 HTTP 源
    // （混合内容会被浏览器直接拦掉），这种源一开始就走代理，避免先黑屏再回退。
    if (playMeta && playMeta.direct && playMeta.proxyUrl) {
      if (location.protocol === 'https:' && /^http:\/\//i.test(String(url || ''))) {
        url = playMeta.proxyUrl;
      } else {
        state.directFallback = { proxyUrl: playMeta.proxyUrl, type: type, tried: false };
      }
    }
    var returning = startAt > 0 && watch && sessionPositions.get(watch.episode) === startAt;
    state.pendingSeek = returning || (state.detail?.offline?.merged && state.detail.offline.merged.file === url)
      ? Math.max(0, Number(startAt) || 0) : Math.max(0, Math.floor(startAt || 0));
    state.pendingSeekEp = epSeekKey();
    state.mediaReadyEp = '';
    state.srcEpKey = epSeekKey();
    state.buffering = true;
    startHud();
    state.lastSave = 0;
    state.quality = -1;
    state.levels = [];
    state.qualityOptions = [];
    state.qualityNote = '';
    state.qualityKey = '';
    state.hevcFallback = false;
    state.hevcWarned = false;   // 每次起播/换剧都允许再提示一次「最高档解不了，已换档」
    // 高清优先后每次起播都重新评估：用户手选标志、失败档、降档/补档计数全部归零。
    state.qUserChose = false;
    state.failedKeys = {};
    state.fallbackCount = 0;
    state.upgradeTried = false;
    state.upgradeCount = 0;
    state.silentSeek = !!returning;
    // 只有「源自己给的 HLS」才算 hls 播放方式；内置红果的多档转码仍走 native 的档位体系
    // （playKind 保持 native，转码档用 state.hlsMode 标记为 hls.js 播放）。
    state.playKind = playMeta && playMeta.localFile ? 'local' : type === 'hls' && !(qualityInfo && qualityInfo.options) ? 'hls' : 'native';
    state.hlsMode = false;
    state.hlsLive = false;
    state.busyRetries = 0;
    state.switchAt = Date.now();
    state.switchRetried = false;
    state.switching = false;
    state.localTarget = state.playKind === 'local' ? playMeta.localFile : null;
    if (state.localTarget) {
      state.localTarget.playing = true;
      state.qualityKey = String(state.localTarget.height || 'original');
      state.qualityOptions = localOptions(state.localTarget);
    } else if (qualityInfo && Array.isArray(qualityInfo.options) && qualityInfo.options.length) {
      applyQualityOptions(qualityInfo);
      // 地址栏里的 ?quality= 只在「属于当前这部剧」时才认：上一部剧残留的低清档
      // 不能把新剧也压在 360P（高分辨率永远优先）。
      var wantQ = urlQualityParam();
      var wantOpt = wantQ ? optionByKey(wantQ) : null;
      var owned = !state.qParamOwner || state.qParamOwner === dramaKey();
      if (wantOpt && wantOpt.url && owned && !qualityGate(wantOpt).dead) {
        url = wantOpt.url;
        state.qualityKey = wantOpt.key;
        state.hevcFallback = wantOpt.key === 'compat';
        state.qUserChose = true;   // 是用户当初手选/分享链接带过来的档位，换集/刷新继续沿用
      } else if (state.playKind === 'native') {
        // 最高档本机解不出来（HEVC/VVC 且未转码）时，直接起播「本机可播的最高分辨率」；
        // 首选是高清（含服务端转码档），360P 兼容只做最后兜底。默认不因设备降低档位。
        var top = state.qualityOptions[0];
        var playable = startPlayableOption();
        // 目标档不是「自动」那一路流时要换地址：既包括降到较低的高清档，
        // 也包括最高档本身是 VVC——这时「自动」给的是服务端转码清单，必须用它的地址。
        if (playable && playable.url && (playable.key !== 'auto' || playable.hls)) {
          url = playable.url;
          state.qualityKey = playable.key;
          state.hevcFallback = playable.key === 'compat';
          if (playable.key !== 'auto' && top && qualityGate(top).dead && !state.hevcWarned) {
            state.hevcWarned = true;
            toast('「' + top.label + '」' + qualityGate(top).badge + '，已改用本机可播的最高档「' + playable.label + '」');
          }
        }
      }
    }
    if (state.playKind === 'native' && !state.qualityKey) {
      // 默认就是「自动（最高）」，不按设备降分辨率。
      var p0 = startPlayableOption();
      if (p0) { state.qualityKey = p0.key; if (p0.url) url = p0.url; state.hevcFallback = p0.key === 'compat'; }
    }
    state.playToken = (state.playToken || 0) + 1;
    if (state.playKind !== 'local') syncQualityParam(state.playKind === 'native' ? state.qualityKey : '');
    // 起播时没拿到官方档位（上游慢/超时）→ 后台补问一次，拿到更高可播档就第一时间切上去。
    if (state.playKind === 'native' && !hasRealTiers()) {
      var upToken = state.playToken;
      setTimeout(function () { if (upToken === state.playToken) tryUpgradeQuality(); }, 1200);
    }
    // 选中的档位是服务端转码 HLS（hls=true）时交给 hls.js；否则仍走 <video> 直连。
    var chosenOpt0 = state.qualityKey ? optionByKey(state.qualityKey) : null;
    state.hlsMode = state.playKind === 'hls' || !!(chosenOpt0 && chosenOpt0.hls);
    if (state.hlsMode && chosenOpt0 && chosenOpt0.url) url = chosenOpt0.url;
    url = authUrl(url);
    updateResBadge();
    updateQualityBtn();
    destroyHls();
    hidePlayerError();
    resetPlayerChrome(auto);
    showPlayerLoading('正在加载…');
    clearDiag();
    var prepared = takeNextVideo(url, state.hlsMode);
    globalThis.aikanPlayMetrics?.route(state.playKind==='local'?(state.hlsMode?'transcode':'local'):
      state.directFallback?'direct':'proxy',{warm:prepared?.el?.readyState>=2});
    $('player').classList.remove('hidden');
    syncPlayerClock();
    document.documentElement.classList.add('player-open');
    if (prepared) {
      var old = v;
      v = prepared.el;
      var volume = old.volume, muted = old.muted;
      old.replaceWith(v);
      old.pause();
      old.removeAttribute('src');
      old.load();
      v.id = 'video';
      v.removeAttribute('aria-hidden');
      v.removeAttribute('style');
      v.setAttribute('controlslist','nofullscreen');
      // 接管后才恢复声音，避免在屏外解除静音。主动静音的用户保持静音。
      if (v.volume !== volume) v.volume = volume;
      v.muted = muted;
      bindHoldVideo(v);
      var metadataReady = bindActiveMedia(v);
      if (state.hlsMode) attachHls(url, prepared.hls);
    } else {
      v.removeAttribute('src');
      try { v.load(); } catch (e) {}
      if (state.hlsMode) attachHls(url);
      else v.src = url;
    }
    applyRate();
    // 新地址已经挂上：这时才允许下一轮自动连播，并解除换集锁。
    state.epSwitching = false;
    state.autoNextLatch = false;
    armPlayWatchdog();
    swipeFrameReady();
    if (prepared && v.readyState >= 1) {
      // 预加载期间 metadata 已到达，不会因换入播放区再发一遍。
      metadataReady();
      syncPlayerTimeline(); syncVolumeUi();
      if (v.readyState >= 2) hidePlayerLoading();
    }
    revealNextFrame(v);
    if (state.switchWantsPlay === false) { v.pause(); syncPlayUi(); showPlayerUi(true); }
    var p = state.switchWantsPlay === false ? null : v.play();
    // 起播稳定后再预热下一集：只在「内置红果 + 有档位」时生效，失败静默，不抢当前集的起播带宽。
    var playingToken = state.playToken, seq = playSeq, quality = state.qualityKey, playingHls = state.hls;
    setTimeout(function () {
      if (playingToken === state.playToken && !v.paused) prewarmNextEpisode();
    }, 3000);
    if (p && p.catch) p.catch(function (err) {
      if (!err || playingToken !== state.playToken || seq !== playSeq || v !== $('video') ||
          quality !== state.qualityKey || playingHls !== state.hls) return;
      if (err.name === 'NotAllowedError') {
        if (!v.paused) return;
        if (prepared && !v.muted && v.volume > 0) {
          // 换节点后被拒时，用上一集已有权限的节点再试一次。保留本集和档位，
          // 不重新解析剧集、不写观看记录。本次播放后续各集继续沿用同一节点。
          state.keepPlaybackNode = true;
          old.muted = v.muted;
          if (old.volume !== v.volume) old.volume = v.volume;
          v.replaceWith(old);
          destroyHls();
          cleanupPrefetchEl(v);
          return openPlayer(originalUrl, type, startAt, auto, qualityInfo, playMeta);
        }
        // 要求真实点击的浏览器保持暂停，不能替用户静音或在无声状态消耗进度。
        clearNextFrame();
        state.switchWantsPlay = false;
        clearPlayWatchdog();
        hidePlayerLoading();
        syncPlayUi();
        showPlayerUi(true);
        toast('浏览器限制了自动播放，请点画面中央的播放按钮继续');
        return;
      }
      // 换集/切档/深链自动起播被新的 load 取代时，play() 会以 AbortError 拒绝，这不是播放失败，静默忽略。
      if (err.name === 'AbortError') return;
      // 已经有 MediaError、或错误本身就是「没有可播放的源」（NotSupportedError），都交给 error 事件的
      // 三级阶梯处理：play() 的 reject 常常比 error 事件早一步到达，这里再弹一次会把它的话术盖掉。
      if (v.error || err.name === 'NotSupportedError') return;
      var msg = '播放失败：' + (err.message || '未知错误');
      // 浏览器给的 message 常以 "." 结尾，别再补一个句号，否则会拼出「…was found.。可尝试换源」
      showPlayerError(msg + (/[。.!！?？]$/.test(msg) ? '' : '。') + '可尝试换源或重试。');
    });
  }

  // 直连失败（跨域被拦、防盗链 403、源站超时）时自动回退到同一响应的代理地址。
  // 只有一次机会：代理也失败就交回原来的播放失败阶梯，不制造重试循环。
  function fallbackToProxy() {
    var fb = state.directFallback;
    if (!fb || fb.tried || !fb.proxyUrl) return false;
    fb.tried = true;
    var v = $('video');
    var pos = 0;
    try { pos = Math.floor(v.currentTime || 0); } catch (e) {}
    if (!pos) pos = Math.max(0, state.pendingSeek || 0);
    toast('直连线路不可用，已自动切换本站代理播放');
    hidePlayerError();
    openPlayer(fb.proxyUrl, fb.type, pos, false, null, null);
    return true;
  }

  // 时间轴的位置会受片头跳过、拖动、倍速和续播影响，不能直接用 currentTime 判断观看时长。
  var watch = null;
  var WATCH_MIN_MS = 10000;
  function startWatch(entry, recovering, autoNext) {
    const id = epSeekKey();
    if (recovering && watch && watch.id === id) {
      watch.sample = null;
      return;
    }
    state.histKey = null;
    const d = state.detail, season = d.offline || d;
    const episode = d.lines[state.line].episodes[state.epIdx];
    watch = {id, entry, episode, elapsed:0, sample:null, saved:false, finished:false,
      owner:tasteOwner(), intervals:[], lastReport:0,
      signal:{
        kind:'watch', sessionId:Date.now().toString(36) + '-' + Math.random().toString(36).slice(2),
        source:d.source || state.viewSource, id:String(d.id), title:d.title, cover:d.cover,
        tags:season.tags || d.tags || [], adult:isAdult(season) || isAdult(d),
        groupId:season.groupId, collectionId:season.collectionId,
        episodeId:String(episode.id || ''), totalEpisodes:season.total || d.totalEpisodes,
        auto:!!autoNext
      }};
  }

  // 观看时间按墙钟累计，覆盖范围按视频时间轴合并，重看同一秒不增加完播率。
  function coverWatchRange(ranges, from, to) {
    const start = Math.max(0, Math.round(from * 1000)), end = Math.round(to * 1000);
    if (!(end > start)) return;
    let i = 0;
    while (i < ranges.length && ranges[i][1] < start) i++;
    let first = start, last = end, j = i;
    while (j < ranges.length && ranges[j][0] <= last) {
      first = Math.min(first, ranges[j][0]);
      last = Math.max(last, ranges[j][1]);
      j++;
    }
    ranges.splice(i, j - i, [first,last]);
    // 反复拖动可能留下大量孤立碎片，超限只舍弃最短一段，不跨越未看区间。
    if (ranges.length > 128) {
      let shortest = 0;
      for (let k = 1; k < ranges.length; k++) {
        if (ranges[k][1]-ranges[k][0] < ranges[shortest][1]-ranges[shortest][0]) shortest = k;
      }
      ranges.splice(shortest, 1);
    }
  }

  function reportWatch(pos, dur, finish) {
    if (!watch.signal.episodeId || typeof recordTaste !== 'function') return;
    if (watch.lastReport && !finish && watch.elapsed - watch.lastReport < 15000) return;
    const coveredMs = watch.intervals.reduce((n, pair) => n + pair[1] - pair[0], 0);
    if (!coveredMs) return;
    watch.lastReport = watch.elapsed;
    const live = state.hlsMode && state.hlsLive;
    // 转码未完时播放清单会增长；拖到尾部或自动略过片尾不等于完整观看。
    const signal = Object.assign({}, watch.signal, {
      at:Date.now(), pos, dur: live ? 0 : dur, watchedMs:Math.ceil(watch.elapsed), coveredMs,
      complete:!live && dur > 0 && coveredMs >= dur * 900,
      intervals:watch.intervals.slice()
    });
    // 统计不可影响播放器切集、进度和续播。
    try { Promise.resolve(recordTaste(signal)).catch(function () {}); } catch (_) {}
  }

  function sampleWatch(v, event) {
    if (state.localTarget && state.localTarget.pending) return;
    if (!watch || watch.id !== epSeekKey() || state.epSwitching || state.srcEpKey !== watch.id) return;
    if (v.seeking || event === 'seeking' || event === 'emptied') {
      if(typeof viewingPlayer!=='undefined')viewingPlayer?.sample(watch,false);
      watch.sample = null;
      return;
    }
    const previous = watch.sample;
    const now = performance.now();
    if (previous) {
      const advanced = 1000 * (v.currentTime - previous.pos) / previous.rate;
      // 仅计入视频实际推进的时间，卡顿、跳转和倍速均不会加速达标。
      const wall = now - previous.time;
      if (advanced > 0 && wall > 0 && advanced <= wall + 500) {
        watch.elapsed += Math.min(wall, advanced);
        coverWatchRange(watch.intervals, previous.pos, v.currentTime);
      }
    }
    watch.sample = !v.paused && !v.ended && v.readyState>=2 && v.playbackRate>0 &&
      (event==='playing' || event==='timeupdate' || event==='ratechange') ?
      {time:now, pos:v.currentTime, rate:v.playbackRate} : null;
    if(typeof playDevices!=='undefined')playDevices?.sample(watch,!!watch.sample);
    if(typeof viewingPlayer!=='undefined')viewingPlayer?.sample(watch,!!watch.sample);
  }

  function saveProgress(v, ended) {
    if (state.localTarget && state.localTarget.pending) return;
    v = v || $('video');
    if (!watch || watch.finished || watch.id !== epSeekKey() || state.epSwitching ||
        state.srcEpKey !== watch.id || v.seeking) return;
    if (v.paused || ended) sampleWatch(v,'pause');
    if (watch.elapsed <= WATCH_MIN_MS || !watch.owner || watch.owner !== tasteOwner()) return;
    const dur = Number.isFinite(v.duration) ? Math.floor(v.duration) : 0;
    const pos = ended && dur ? dur : Math.floor((v.currentTime || 0) * 1000) / 1000;
    if (pos <= 0) return;
    if (!watch.saved) {
      watch.saved = true;
      if (watch.entry) {
        histTouch(Object.assign({},watch.entry,{pos:pos,dur:dur,watchedMs:watch.elapsed,adult:!!watch.signal.adult}));
        if (!state.detail.offline) updateResumeBar(state.detail);
      }
    } else if (state.histKey) {
      histUpdate(pos, dur, !!ended);
    }
    watch.finished = !!ended;
    recordLocal(pos,dur,ended || v.ended);
    reportWatch(pos, dur, ended || v.paused || !watch.sample);
  }

  function canAutoNext() {
    var d = state.detail; if (!d) return false;
    var line = d.lines[state.line]; if (!line) return false;
    return (state.epIdx || 0) + 1 < line.episodes.length;
  }

  // ---- 自动连播开关（语义对齐糖葫芦 playback_preferences.autoAdvance：默认开、可关、本地持久化）----
  // 存储键沿用项目既有 hg_ 前缀约定：hg_autonext = '1' | '0'
  var AUTO_NEXT_KEY = 'hg_autonext';
  function loadAutoNext() {
    var raw = '';
    try { raw = localStorage.getItem(AUTO_NEXT_KEY) || ''; } catch (e) { /* 隐私模式 / localStorage 被禁用 */ }
    state.autoNext = raw !== '0'; // 只认显式 '0' 为关闭；缺省与脏值一律回到默认开
    applyAutoNext();
    return state.autoNext;
  }
  function writeAutoNext() { try { localStorage.setItem(AUTO_NEXT_KEY, state.autoNext ? '1' : '0'); } catch (e) {} }
  function applyAutoNext() {
    var btn = $('btnAutoNext');
    if (!btn) return;
    setIconLabel(btn, 'skip-forward', state.autoNext ? '连播 开' : '连播 关');
    btn.classList.toggle('on', state.autoNext);
    btn.setAttribute('aria-pressed', state.autoNext ? 'true' : 'false');
  }
  function toggleAutoNext() {
    state.autoNext = !state.autoNext;
    writeAutoNext();
    applyAutoNext();
    state.autoNextLatch = false;
    if (state.autoNext) {
      toast('自动连播已开启');
      // 开关是在片尾停住后才打开的：补一次连播（末集仍然不切）
      var v = $('video');
      if (v && v.ended && canAutoNext() && autoNextAllowed()) scheduleAutoNext();
    } else {
      stopPrefetch();
      toast('自动连播已关闭，播完停在当前集');
    }
  }

  // ---- 播放线路：直连优先 / 代理优先（第三方 JS 源；内置红果始终走本站）----
  // 直连优先：/api/play?direct=1 会让服务端额外返回上游直链，浏览器先直连源站，
  // 不经过 NAS 上行；直连被跨域/防盗链拦截时自动回退到同一响应的 proxyUrl。
  // 代理优先：保持旧行为，所有媒体都走 /api/media、/api/hls，兼容性最好但占 NAS 上行。
  var DIRECT_KEY = 'hg_direct';
  function directModeFromLocal() {
    try {
      var raw = localStorage.getItem(DIRECT_KEY);
      return raw !== '0'; // 缺省/脏值一律直连优先
    } catch (e) { return true; }
  }
  function applyDirectMode() {
    var btn = $('btnPlayRoute');
    if (!btn) return;
    var on = state.directMode !== false;
    setIconLabel(btn, 'route', on ? '直连优先' : '代理优先');
    btn.classList.toggle('on', on);
    btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    btn.title = on
      ? '第三方源优先直连源站（不走 NAS 上行），失败自动回退本站代理；内置红果始终走本站'
      : '所有视频都经本站代理转发（兼容性最好，但占用 NAS 上行）';
  }
  function initDirectMode() {
    state.directMode = directModeFromLocal();
    applyDirectMode();
    return state.directMode;
  }
  function toggleDirectMode() {
    forgetSwipeFrames();
    state.directMode = !state.directMode;
    try { localStorage.setItem(DIRECT_KEY, state.directMode ? '1' : '0'); } catch (e) {}
    applyDirectMode();
    // 已缓存的预取响应带着旧的线路地址，切线路后清掉，避免下一次播放误用。
    stopPrefetch();
    if (typeof prefetchCache !== 'undefined' && prefetchCache && prefetchCache.clear) prefetchCache.clear();
    toast(state.directMode ? '已切换为直连优先：下次播放优先走源站，失败自动回退代理' : '已切换为代理优先：视频都经本站转发');
  }

  // 片尾判定：时长有效且已播到片尾 2 秒内才算「真结束」。
  // 取流中断 / 解码失败 / HLS 断流时浏览器也可能抛 ended 或停表；若直接切集，等于把没播完的一集吞掉。
  function realEnd(v) {
    var dur = v.duration;
    if (!isFinite(dur) || dur <= 0) return false;
    return (v.currentTime || 0) >= dur - 2;
  }

  // 自动切集的三重守卫（对齐糖葫芦 _autoAdvance && _foreground && !_panelOpen）：
  // ① 连播开关；② 页面在前台或当前视频处于系统画中画；③ 没有弹层挡着（本项目没有独立剧集面板，取「任一遮罩弹层打开」为等价条件）。
  function autoNextAllowed() {
    if (!state.autoNext) return false;
    if ($('player').classList.contains('hidden')) return false;
    if (document.visibilityState && document.visibilityState !== 'visible' && !inPlayerPip()) return false;
    var modals = document.querySelectorAll('.modal:not(.hidden)');
    if (modals && modals.length) return false;
    var epPanel = $('pEpisodePanel');
    if (epPanel && epPanel.classList.contains('open')) return false;
    return true;
  }

  // 末集播完 / 开关关闭 / 后台：只暂停 + 落盘，绝不跨季（季切换是手动功能，这里不引入任何季级跳转）。
  function finishEpisode(v) {
    state.autoNextLatch = true;
    try { v.pause(); } catch (e) {} // 无条件暂停：起播 promise 尚未 resolve 时 v.paused 可能还是 true，按状态判断会漏停
    saveProgress(v,true);
  }

  // 假结束：不切集，重取当前集并从最后稳定位置续播；每集只恢复一次，避免「恢复→又假结束」死循环。
  function recoverFromFalseEnd(v) {
    if (state.playKind === 'local') return switchLocalToOnline(v);
    if (state.falseEndRecovered) return;
    state.falseEndRecovered = true;
    var dur = isFinite(v.duration) ? v.duration : 0;
    var pos = state.lastPos || 0;
    if (dur > 0 && pos >= dur - 2) pos = Math.max(0, dur - 5);
    toast('播放中断，正在恢复当前集…');
    playEpisode(state.line, state.epIdx, pos, true, true);
  }

  // 片尾自动连播：ended 事件在某些浏览器/HLS 场景不稳定，timeupdate 临近片尾作为兜底。
  function scheduleAutoNext() {
    if (state.epSwitching) return;   // 正在切集：旧 video 的片尾事件不能重复触发下一集
    if (state.autoNextLatch) return;
    var v = $('video');
    if (!v) return;
    if (!autoNextAllowed()) return;           // 开关关闭 / 后台 / 弹层打开：不切集
    if (!canAutoNext()) { finishEpisode(v); return; } // 末集：只暂停 + 落盘
    var key = String(state.line) + ':' + String(state.epIdx);
    state.autoNextLatch = true;
    setTimeout(function () {
      if ($('player').classList.contains('hidden') || !autoNextAllowed() ||
          String(state.line) + ':' + String(state.epIdx) !== key) {
        state.autoNextLatch = false;
        return;
      }
      nextEpisode({ auto: true });
    }, 0);
  }

  // ---- 播放失败三级阶梯（A4）----
  // 浏览器的 MediaError.code 只有 4 个值，原文是英文且不区分「网络抖动」和「真解不了」。
  var MEDIA_ERR_TEXT = { 1: '加载被中断', 2: '网络错误', 3: '解码失败', 4: '格式不支持' };
  function mediaErrLabel(code) { return MEDIA_ERR_TEXT[code] || ('媒体错误 ' + code); }
  // 第一级：同档原样重载一次。首包损坏、切档瞬间旧管线残留、CDN 单节点抖动都能靠它救回来，
  // 而且不用降清晰度。加时间戳参数强制绕过浏览器缓存里的失败响应。
  function replaySameSource(label) {
    var v = $('video');
    var src = v.currentSrc || v.getAttribute('src') || '';
    if (!src) return false;
    state.switchRetried = true;
    // 只信任「当前这一集已经出过元数据」时的 currentTime。换集瞬间新 src 还没 ready 时，
    // video.currentTime 仍是上一集的位置（40 多秒），盲目保存会让新一集从那里起播。
    var epKey = epSeekKey();
    if (state.mediaReadyEp === epKey) {
      state.pendingSeek = Math.floor(v.currentTime || 0);
    } else if (state.pendingSeekEp === epKey) {
      state.pendingSeek = Math.max(0, Math.floor(state.pendingSeek || 0));
    } else {
      state.pendingSeek = 0;
    }
    state.pendingSeekEp = epKey;
    state.mediaReadyEp = '';
    state.silentSeek = state.pendingSeek > 3;
    hidePlayerError();
    v.removeAttribute('src');
    try { v.load(); } catch (e) {}
    v.src = src + (src.indexOf('?') === -1 ? '?' : '&') + '_r=' + Date.now();
    revealNextFrame(v); // load() 可能已取消旧回调。
    var pr = state.switchWantsPlay === false ? null : v.play();
    if (pr && pr.catch) pr.catch(function () {});
    toast(label + '，正在同档重试…');
    return true;
  }

  // ---- 播放失败诊断（B6）：把「黑屏 / 报错」分成四种可操作的原因 ----
  // no-source：流本身取不到（502/503/网络断）→ 重试有意义
  // bvc2：档位是 H.266/VVC，设备解不了 → 重试无意义，应切兼容档或换源
  // hevc：容器与音轨能解、视频轨解不了（有声音没画面，往往不触发 error）→ 同样切兼容档
  // playable：地址其实可用，错误另有原因 → 仍给重试
  var diagTimers = [];
  function clearDiag() { while (diagTimers.length) clearTimeout(diagTimers.pop()); }
  function currentCodec() {
    var opt = optionByKey(state.qualityKey);
    return (opt && opt.codec) || '';
  }
  // 用 1 字节 Range 探一次真地址，只为拿 HTTP 状态（服务端只解这一小块，代价很小）。
  function probeStream(url) {
    if (!url) return Promise.resolve({ ok: false, status: 0 });
    var ctrl = window.AbortController ? new AbortController() : null;
    var timer = ctrl ? setTimeout(function () { ctrl.abort(); }, 4000) : null;
    return fetch(url, { headers: { Range: 'bytes=0-1' }, cache: 'no-store', signal: ctrl ? ctrl.signal : undefined })
      .then(function (r) {
        var status = r.status;
        // 只有 206 才去读那 1 字节；上游/代理忽略 Range 回 200 时立刻掐断连接，
        // 否则会把整集视频读进内存（4 秒 abort 只能兜时间，流量已经花掉了）。
        if (status !== 206) { try { if (r.body) r.body.cancel(); } catch (e) {} return status; }
        return r.arrayBuffer().then(function () { return status; }, function () { return status; });
      })
      .then(function (status) { return { ok: status === 200 || status === 206, status: status }; })
      .catch(function () { return { ok: false, status: 0 }; })
      .then(function (res) { if (timer) clearTimeout(timer); return res; });
  }
  function classifyPlayback(v, probe) {
    if (probe && probe.status === 415) return 'bvc2'; // 服务端明确说「这个编码浏览器解不了」
    if (probe && !probe.ok) return 'no-source';
    if (!v) return 'playable';
    if (v.videoWidth > 0) return 'playable';
    return currentCodec() === 'vvc' ? 'bvc2' : 'hevc';
  }
  var DIAG_TEXT = {
    'no-source': function (probe) {
      return '内容源暂时不可用（' + (probe && probe.status ? 'HTTP ' + probe.status : '连接失败') + '），可稍后重试或切换数据源。';
    },
    bvc2: function () { return '当前设备不支持该视频编码（H.266/VVC），重试同一档没有意义，请切到 360P 兼容线路或换源。'; },
    hevc: function () { return '当前设备解不了这一档画面（常见于 HEVC 有声音无画面），请切到 360P 兼容线路或换源。'; },
    playable: function () { return '播放异常，但视频地址本身可用，可重试或换一集。'; },
  };
  // 阶梯（同档重试 → 降档）都走完仍失败时调用：先探地址，再按分类给具体话术。
  function diagnoseAndReport(v, fallbackMsg) {
    var url = (v && (v.currentSrc || v.getAttribute('src'))) || '';
    probeStream(url).then(function (probe) {
      var kind = classifyPlayback(v, probe);
      if (kind === 'playable') { showPlayerError(fallbackMsg || DIAG_TEXT.playable(probe), 'playable'); return; }
      showPlayerError(DIAG_TEXT[kind](probe), kind);
      toast(kind === 'no-source' ? '内容源暂时不可用' : '当前设备解不了该编码，建议切 360P 兼容');
    });
  }
  // 有音无画的兜底检查：loadeddata +400ms、loadedmetadata +1200ms 各查一次，仍没画面就提示换档。
  function armStallCheck(v, delay) {
    // P3(W-16)：回调执行后把 id 从数组移除，避免已触发的定时器 id 一直累积。
    var id = setTimeout(function () {
      var at = diagTimers.indexOf(id);
      if (at !== -1) diagTimers.splice(at, 1);
      if (!v || v.paused || v.readyState < 2 || v.videoWidth > 0) return;
      if (state.playKind === 'local') return switchLocalToOnline(v);
      if (state.playKind !== 'native' || state.hevcFallback) return;
      var kind = classifyPlayback(v, null);
      if (kind === 'playable') return;
      showPlayerError(DIAG_TEXT[kind](null), kind);
    }, delay);
    diagTimers.push(id);
  }

  // ---- 新版播放器控制层（标题 / 进度 / 音量 / 倍速菜单 / 选集抽屉） ----
  // 只对经核验的整季偏移使用季内显示号，其他剧仍保留真实空位。
  function playingNumber(ep, index) {
    if (Number.isSafeInteger(ep?.displayNumber) && ep.displayNumber > 0) return ep.displayNumber;
    if (Number.isSafeInteger(ep?.number) && ep.number > 0) return ep.number;
    return Number(/^第\s*(\d+)\s*集$/.exec(ep?.name)?.[1]) || index + 1;
  }
  function syncPlayerChrome(d, line, ep, local) {
    var t = $('pTitle'); if (t) t.textContent = t.title = d.title || '';
    var idx = (line && line.episodes) ? line.episodes.indexOf(ep) : -1;
    var total = (line && line.episodes) ? line.episodes.length : 0;
    var bits = [];
    var number = playingNumber(ep, idx);
    if (d.offline && ep === d.offline.merged) bits.push('合并长视频');
    else if (total && number > (d.totalEpisodes || total)) bits.push('第 ' + number + ' 集');
    else if (total) bits.push('第 ' + number + ' / ' + (d.totalEpisodes || total) + ' 集');
    var source = d.source || state.viewSource;
    if (source && source !== 'external' && source !== 'archive') bits.push(sourceLabel(source));
    bits.push(local ? '本地播放' : '在线播放');
    var m = $('pMeta');
    if (m) {
      m.textContent = '';
      bits.forEach(function (part, index) {
        subText(m, 'span', '', (index ? ' · ' : '') + part);
      });
    }
    var bd = $('pBackdrop');
    const backdrop = !d.offline && (slowPoster(d.cover || '') || matureSource(state.viewSource)) ?
      $('dCover').src : authUrl(d.cover);
    if (bd) bd.style.backgroundImage = backdrop ? ('url("' + String(backdrop).replace(/"/g, '%22') + '")') : '';
    var panel = $('pEpisodePanel');
    if (panel && panel.classList.contains('open')) renderEpisodePanel();
  }
  function syncVolumeUi() {
    var v = $('video'); if (!v) return;
    var vol = $('pVolume');
    if (vol) {
      vol.value = String(v.muted ? 0 : (v.volume == null ? 1 : v.volume));
      var percent = Math.round(vol.valueAsNumber * 100) + '%';
      vol.style.setProperty('--volume-fill', percent);
      vol.setAttribute('aria-valuetext', percent);
    }
    var box = fsBox(); if (box) box.classList.toggle('is-muted', !!v.muted || v.volume === 0);
  }
  function syncPlayUi() {
    var v = $('video'), box = fsBox(); if (!box) return;
    var pending = state.epSwitching || (!!state.srcEpKey && state.srcEpKey === epSeekKey() && state.mediaReadyEp !== state.srcEpKey && state.switchWantsPlay != null && !v?.error);
    box.classList.toggle('is-playing', pending ? state.switchWantsPlay !== false : !!v && !v.paused && !v.ended);
    updateHud();
  }
  // ---- 常显进度小面板（#17） ----
  // 控制条会淡出，但播放进度/集数/播放状态不应该跟着消失。独立于 .p-ui，
  // 400ms 轮询 + 播放事件即时刷新；右下角显示，控制条出现时自动抬高避免遮挡。
  var hudTimer = null;
  function updateHud() {
    var el = $('pHud'); if (!el) return;
    var v = $('video'); if (!v) return;
    var dur = (isFinite(v.duration) && v.duration > 0) ? v.duration : 0;
    var cur = v.currentTime || 0;
    var line = state.detail && state.detail.lines ? state.detail.lines[state.line] : null;
    var epEl = $('pHudEp');
    if (epEl) {
      var active = line?.episodes[state.epIdx || 0];
      var number = playingNumber(active, state.epIdx || 0);
      var total = state.detail?.totalEpisodes || line?.episodes.length;
      epEl.textContent = active && active === state.detail?.offline?.merged ? '合并长视频' :
        active ? '第 ' + number + (number <= total ? '/' + total : '') + ' 集' : '';
      epEl.classList.toggle('hidden', !epEl.textContent);
    }
    var timeEl = $('pHudTime');
    if (timeEl) timeEl.textContent = fmtDur(cur) + ' / ' + (dur ? fmtDur(dur) : '--:--');
    var stEl = $('pHudState');
    if (stEl) {
      var txt = state.epSwitching ? (state.switchWantsPlay === false ? '已暂停' : '缓冲中') :
        v.ended ? '已结束' : (v.paused ? '已暂停' : (state.buffering ? '缓冲中' : '播放中'));
      stEl.textContent = txt;
      stEl.classList.toggle('playing', txt === '播放中');
    }
  }
  function startHud() {
    if (hudTimer) { clearInterval(hudTimer); hudTimer = null; }
    updateHud();
    hudTimer = setInterval(updateHud, 400);
  }
  function stopHud() {
    if (hudTimer) { clearInterval(hudTimer); hudTimer = null; }
  }
  function syncPlayerTimeline() {
    var v = $('video'); if (!v) return;
    var dur = (isFinite(v.duration) && v.duration > 0) ? v.duration : 0;
    var cur = v.currentTime || 0;
    var pct = dur ? Math.max(0, Math.min(100, cur / dur * 100)) : 0;
    var played = $('pPlayed'); if (played) played.style.width = pct + '%';
    var curEl = $('pCur'); if (curEl) curEl.textContent = fmtDur(cur);
    var durEl = $('pDur'); if (durEl) durEl.textContent = dur ? fmtDur(dur) : '--:--';
    var buf = 0;
    try { if (v.buffered && v.buffered.length) buf = v.buffered.end(v.buffered.length - 1); } catch (e) {}
    var bpct = dur ? Math.max(0, Math.min(100, buf / dur * 100)) : 0;
    var bufEl = $('pBuffer'); if (bufEl) bufEl.style.width = bpct + '%';
    var pr = $('pProgress'); if (pr) pr.setAttribute('aria-valuenow', String(Math.round(pct)));
    updateHud();
  }
  function showPlayerLoading(text) {
    var el = $('pLoading'); if (!el) return;
    var t = $('pLoadingText'); if (t) t.textContent = text || '正在加载…';
    el.classList.remove('hidden');
    // 控制栏已经显示时才在缓冲期间固定它，避免切集短暂等待时闪现。
    var box = fsBox();
    if (box && !box.classList.contains('ui-idle')) showPlayerUi(true);
  }
  function hidePlayerLoading() {
    var el = $('pLoading'); if (!el) return;
    var wasVisible = !el.classList.contains('hidden');
    el.classList.add('hidden');
    // 起播/缓冲期间 showPlayerLoading 会把控制层设为 sticky；数据就绪后必须释放，
    // 否则 ui-sticky 永远留着，控制条再也不会按时淡出（常显 HUD 也就失去意义）。
    if (wasVisible) releasePlayerUi();
  }
  function togglePlay() {
    var v = $('video'); if (!v) return;
    var targetBound = !!state.srcEpKey && state.srcEpKey === epSeekKey();
    if (state.epSwitching || (targetBound && state.mediaReadyEp !== state.srcEpKey && state.switchWantsPlay != null && !v.error)) {
      state.switchWantsPlay = state.switchWantsPlay === false;
      // 尚未绑定目标源时绝不能播放旧集；已经绑定但还在读 metadata 时，立即取消/继续新源 play。
      if (targetBound) {
        if (state.switchWantsPlay) { var pending = v.play(); if (pending && pending.catch) pending.catch(function () {}); }
        else v.pause();
      }
      syncPlayUi();
      return;
    }
    state.switchWantsPlay = v.paused;
    if (v.paused) { var pr = v.play(); if (pr && pr.catch) pr.catch(function () {}); }
    else v.pause();
  }
  function resetPlayerChrome(auto) {
    closeRateMenu(); closeQualityMenu(); closeEpisodePanel();
    var box = fsBox(); if (box) box.classList.remove('is-playing', 'ui-sticky');
    hidePlayerLoading();
    syncVolumeUi(); syncPlayerTimeline();
    if (auto && box && box.classList.contains('ui-idle')) return;
    showPlayerUi();
  }
  function seekToRatio(ratio) {
    var v = $('video'); if (!v || !isFinite(v.duration) || v.duration <= 0) return;
    var t = Math.max(0, Math.min(v.duration - 0.2, ratio * v.duration));
    try { v.currentTime = t; } catch (e) {}
    syncPlayerTimeline();
  }
  // 使用同一进度入口，跟拖动一致，避免越过片尾触发意外连播。
  function skipPlayback(direction) {
    var v = $('video');
    if (!v || !Number.isFinite(v.duration) || v.duration <= 0) return;
    seekToRatio(((v.currentTime || 0) + 15 * direction) / v.duration);
    showPlayerUi();
  }
  var progressDragging = false;
  function bindProgressBar() {
    var el = $('pProgress'), pointer; if (!el) return;
    function ratio(e) {
      var view = playerSpace(), r = view.rect(el);
      return r.width ? Math.max(0, Math.min(1, (view.point(e).x - r.left) / r.width)) : 0;
    }
    el.addEventListener('pointerdown', function (e) {
      if (e.button != null && e.button !== 0) return;
      e.preventDefault();
      if (progressDragging) return;
      pointer = e.pointerId;
      progressDragging = true; globalThis.aikanPlayMetrics?.drag(true); el.classList.add('dragging');
      try { el.setPointerCapture(e.pointerId); } catch (err) {}
      seekToRatio(ratio(e)); showPlayerUi(true);
    });
    el.addEventListener('pointermove', function (e) { if (progressDragging && e.pointerId===pointer) seekToRatio(ratio(e)); });
    function end(e) {
      if (!progressDragging || (e.pointerId!=null && e.pointerId!==pointer)) return;
      progressDragging = false; globalThis.aikanPlayMetrics?.drag(false); el.classList.remove('dragging');
      try { el.releasePointerCapture(pointer); } catch (err) {}
      releasePlayerUi();
    }
    el.addEventListener('pointerup', end);
    el.addEventListener('pointercancel', end);
    $('pViewport')?.addEventListener('playerlayout',end);
  }
  function syncRateMenu() {
    var opts = document.querySelectorAll('.p-rateopt');
    for (var i = 0; i < opts.length; i++) {
      opts[i].classList.toggle('active', Number(opts[i].getAttribute('data-rate')) === Number(state.rate));
    }
  }
  function closeRateMenu() {
    var m = $('rateMenu'); if (!m) return;
    var wasOpen = !m.classList.contains('hidden');
    m.classList.add('hidden');
    if (wasOpen) releasePlayerUi();
  }
  function toggleRateMenu(e) {
    if (e) e.stopPropagation();
    var m = $('rateMenu'); if (!m) return;
    var show = m.classList.contains('hidden');
    closeQualityMenu();
    if (show) { syncRateMenu(); m.classList.remove('hidden'); showPlayerUi(true); }
    else closeRateMenu();
  }
  function renderEpisodePanel() {
    var d = state.detail; if (!d) return;
    var line = d.lines[state.line] || d.lines[0]; if (!line) return;
    var list = $('pEpList'); if (!list) return;
    list.textContent = '';
    var gaps = line.gaps || d.gapRanges;
    var meta = $('pEpMeta');
    if (meta) meta.textContent = d.offline?.merged === line.episodes[0] ? '长视频' :
      (gaps?.length || d.gapLabel ? '可播 ' : '') + line.episodes.length + ' 集';
    for (var i = 0; i < line.episodes.length; i++) {
      (function (idx) {
        var ep = line.episodes[idx];
        var b = document.createElement('button');
        b.type = 'button';
        if (idx === state.epIdx) b.setAttribute('aria-current', 'true');
        b.className = 'p-epbtn' + (idx === state.epIdx ? ' current' : '');
        b.textContent = watchLabel(ep, '第' + (idx + 1) + '集').replace(/^第\s*(\d+)\s*集$/, '第$1集');
        markLocalDrawer(b, ep);
        b.addEventListener('click', function () {
          closeEpisodePanel();
          if (idx !== state.epIdx || $('video').ended || $('video').error) playEpisode(state.line, idx, 0, false);
        });
        list.appendChild(b);
      })(i);
    }
    insertEpisodeGaps(list, d, line.episodes, gaps);
    if (window.AikanEpisodes) {
      var seasons = d.offline ? offlinePage?.seasonsForPlayer?.(d.offline) : d.seasons?.map(function (s) {
        return {
          text:(s.season ? '第 ' + s.season + ' 季' : s.title) +
            (!s.playable && !s.episodes && s.status ? ' · ' + s.status : ''),
          current:s.current,
          choose:s.playable && s.id ? function () { switchSeason(s.id, s.season); } : null
        };
      });
      window.AikanEpisodes.player(list, seasons, centerCurrentEpisode, function (item) {
        if (state.detail!==d || !item.choose || item.current) return;
        closePlayer();
        item.choose();
      });
    }
    centerCurrentEpisode();
  }
  function centerCurrentEpisode() {
    var list = $('pEpList');
    var cur = list.querySelector('.p-epbtn.current');
    if (cur) {
      var view = playerSpace();
      list.scrollTop += view.rect(cur).top - view.rect(list).top - (list.clientHeight - cur.offsetHeight) / 2;
    }
  }
  function resizeEpisodePanel() {
    // 画质菜单可能已移到 body，旋转到手机底框前收起，避免悬浮在列表上。
    closeQualityMenu();
    closeRateMenu();
    centerCurrentEpisode();
  }
  function openEpisodePanel() {
    if (!state.detail) { toast('请先选择剧集'); return; }
    var panel = $('pEpisodePanel'); if (!panel) return;
    closeRateMenu();
    closeQualityMenu();
    panel.classList.add('open');
    panel.setAttribute('aria-hidden', 'false');
    $('btnEpisodes').setAttribute('aria-expanded', 'true');
    var box = fsBox(); if (box) box.classList.add('panel-open');
    renderEpisodePanel();
    window.addEventListener('resize', resizeEpisodePanel);
    showPlayerUi();
  }
  function closeEpisodePanel() {
    var panel = $('pEpisodePanel'); if (!panel) return;
    var wasOpen = panel.classList.contains('open');
    if (wasOpen) { closeQualityMenu(); closeRateMenu(); }
    window.removeEventListener('resize', resizeEpisodePanel);
    panel.classList.remove('open');
    panel.setAttribute('aria-hidden', 'true');
    $('btnEpisodes').setAttribute('aria-expanded', 'false');
    var box = fsBox(); if (box) box.classList.remove('panel-open');
    if (wasOpen) showPlayerUi();
  }
  function toggleEpisodePanel(e) {
    if (e) e.stopPropagation();
    var panel = $('pEpisodePanel');
    if (panel && panel.classList.contains('open')) closeEpisodePanel();
    else openEpisodePanel();
  }
  function bindPlayerChrome() {
    bindProgressBar();
    var play = $('btnPlayToggle'); if (play) play.addEventListener('click', function (e) { e.stopPropagation(); togglePlay(); });
    var center = $('btnCenterPlay'); if (center) center.addEventListener('click', function (e) { e.stopPropagation(); togglePlay(); });
    var stage = $('pStage');
    if (stage) bindRateHold(stage, $('video'));
    if (stage) stage.addEventListener('click', function (e) {
      if (ignoreHoldTap && (e.target === stage || e.target === $('video'))) return;
      if (e.target && e.target.closest && e.target.closest('button, input, .p-drawer, .p-menu, .qmenu, .p-bottom, .p-top')) return;
      var menu = $('qualityMenu');
      if (menu && !menu.classList.contains('hidden')) {
        cancelStageTap();
        closeQualityMenu();
        return;
      }
      var view = playerSpace(), r = view.rect(stage);
      // 底框打开时轻点画面只收起选集。并排布局下仍可直接控制左侧播放。
      var panel = $('pEpisodePanel');
      if (panel?.classList.contains('open') && panel.offsetWidth >= stage.clientWidth) {
        cancelStageTap();
        closeEpisodePanel();
        return;
      }
      // 底部 64px 留给控制条/手势，单击只唤出控制条，不切换播放状态。
      if (view.point(e).y >= r.bottom - 64) { showPlayerUi(); return; }
      var wakeOnly = stageWakeOnly || fsBox().classList.contains('ui-idle');
      stageWakeOnly = false;
      showPlayerUi();
      // 双击的第二次 click 不参与播放/暂停，留给 dblclick 去全屏。
      if (e.detail > 1 && stageSecondTap) return;
      cancelStageTap();
      stageClickTimer = setTimeout(function () {
        stageClickTimer = null;
        // 首次轻点只唤醒，仍保留双击全屏的判定时间。
        if (!wakeOnly) togglePlay();
      }, 240);
    });
    if (stage) stage.addEventListener('dblclick', function (e) {
      if (ignoreHoldTap && (e.target === stage || e.target === $('video'))) return;
      if (e.target && e.target.closest && e.target.closest('button, input, .p-drawer, .p-menu, .qmenu, .p-bottom, .p-top')) return;
      if (!stageSecondTap) return;
      stageSecondTap = false;
      cancelStageTap();
      e.preventDefault();
      toggleFullscreen();
    });
    var back = $('btnSeekBack'), fwd = $('btnSeekForward');
    if (back && fwd) {
      back.addEventListener('click', function () { skipPlayback(-1); });
      fwd.addEventListener('click', function () { skipPlayback(1); });
      // 窄屏把同一对按钮移到进度条两端，避免挤压倍速与选集，不额外增加控制栏。
      var narrow = matchMedia('(max-width:940px)'), next = $('btnNext'), track = $('pProgress');
      function positionSkip() {
        var focused = document.activeElement;
        if (playerSpace().width <= 940) { track.before(back); track.after(fwd); }
        else next.after(back, fwd);
        if (focused === back || focused === fwd) focused.focus({ preventScroll: true });
      }
      positionSkip();
      narrow.addEventListener('change', positionSkip);
      $('pViewport')?.addEventListener('playerlayout',positionSkip);
    }
    var mute = $('btnMute'); if (mute) mute.addEventListener('click', function () { var v = $('video'); if (!v) return; v.muted = !v.muted; syncVolumeUi(); showPlayerUi(true); });
    var vol = $('pVolume');
    if (vol) vol.addEventListener('input', function () {
      var v = $('video'); if (!v) return;
      v.volume = Number(vol.value);
      if (v.volume > 0) v.muted = false;
      syncVolumeUi(); showPlayerUi(true);
    });
    var ep = $('btnEpisodes'); if (ep) ep.addEventListener('click', toggleEpisodePanel);
    var epClose = $('btnEpClose'); if (epClose) epClose.addEventListener('click', function (e) { e.stopPropagation(); closeEpisodePanel(); });
    var rm = $('rateMenu');
    if (rm) rm.addEventListener('click', function (e) {
      var t = e.target && e.target.closest ? e.target.closest('.p-rateopt') : null;
      if (!t) return;
      e.stopPropagation();
      closeRateMenu();
      setRate(Number(t.getAttribute('data-rate')));
    });
    document.addEventListener('click', function (e) {
      var wrap = document.querySelector('.p-ratewrap'); var menu = $('rateMenu');
      if ((!wrap || !wrap.contains(e.target)) && (!menu || !menu.contains(e.target))) closeRateMenu();
    });
  }

  function bindPlayerEvents() {
    bindActiveMedia($('video'));
    // 全屏浮层靠这些事件唤出；手机触发不了 mousemove，必须绑 touchstart/pointerdown。
    var fsEl = fsBox();
    if (fsEl) {
      ['mousemove', 'pointerdown', 'touchstart'].forEach(function (ev) {
        fsEl.addEventListener(ev, function (e) {
          // 原地按下也可能先产生零位移的 mousemove，不能提前唤醒并把同一次点击判成暂停。
          if (ev === 'mousemove' && e.movementX === 0 && e.movementY === 0) return;
          // 隐藏时先等待画面手势判定，轻点由 click 唤醒，按住只显示倍速。
          if (fsEl.classList.contains('ui-idle') && (e.target === $('video') || e.target === $('pStage')) &&
              (ev !== 'mousemove' || e.buttons || rateHold || e.sourceCapabilities?.firesTouchEvents)) return;
          showPlayerUi();
        }, { passive: true });
      });
    }
    document.addEventListener('keydown', onPlayerKeyCapture, true);
    document.addEventListener('keydown', onPlayerKey);
    document.addEventListener('fullscreenchange', closeQualityMenu);
    document.addEventListener('webkitfullscreenchange', closeQualityMenu);
    document.addEventListener('fullscreenchange', syncFullBtn);
    document.addEventListener('webkitfullscreenchange', syncFullBtn);
    document.addEventListener('visibilitychange',function(){
      if(document.hidden&&watch){
        sampleWatch($('video'),$('video').paused?'pause':'timeupdate');
        saveProgress($('video'));
      }
    });
    window.addEventListener('pagehide',function () {
      var v = $('video');
      sampleWatch(v,'pause');
      saveProgress(v);
    });
    document.addEventListener('fullscreenchange', reassertRate);
    document.addEventListener('fullscreenchange',function () { if (document.fullscreenElement === $('video')) clearNextFrame(); });
    bindPlayerChrome();
  }

  // 全局快捷键和手势只注册一次。离开播放区的旧视频不再更新进度或触发连播。
  function bindActiveMedia(v) {
    function onMedia(name, fn) {
      v.addEventListener(name, function (event) {
        if (v !== $('video')) return;
        if (state.epSwitching && !state.srcEpKey && ['error','ended','loadedmetadata','loadeddata','canplay','playing','timeupdate'].includes(name)) return;
        fn.call(v, event);
      });
    }
    onMedia('resize', function () { pictureView?.render();syncPip(); });
    for(const name of ['enterpictureinpicture','leavepictureinpicture','webkitpresentationmodechanged'])
      v.addEventListener(name,()=>pipChanged(v));
    for(const name of ['loadeddata','playing','emptied','error'])onMedia(name,syncPip);
    onMedia('webkitbeginfullscreen',clearNextFrame);
    ['play','playing','timeupdate','waiting','pause','seeking','ended','error','emptied'].forEach(name=>{
      onMedia(name,()=>globalThis.aikanPlayMetrics?.media(v,name));
    });
    onMedia('error', onVideoError);
    onMedia('playing', hidePlayerError);
    function metadataReady() {
      syncPip();
      pictureView?.render();
      // 元数据已到 = 流是活的，慢提示/超时监测到此为止（真实故障由 error / hls ERROR 负责）。
      clearPlayWatchdog();
      // 有些浏览器在换源/换集后会把 playbackRate 复位，元数据就绪时按记住的倍速再设一次。
      try { v.playbackRate = effectiveRate(); } catch (e) {}
      $('btnRate').textContent = rateLabel(effectiveRate());
      var local = state.localTarget;
      if (local && state.qualityKey === 'original' && v.videoWidth && v.videoHeight) {
        local.side = Math.min(v.videoWidth, v.videoHeight);
        state.qualityOptions = localOptions(local);
      }
      updateResBadge();
      updateQualityBtn();
      // 续播点带集标识：只有「属于当前这集」的 pendingSeek 才允许落 seek，
      // 晚到的旧事件/旧重载不会把刚换的新一集拖回上一集的位置。
      var metaKey = state.srcEpKey || epSeekKey();
      // 同集切档即使在开头或结尾三秒内也要保留位置。
      var switchingLocal = local && local.pending;
      // 临时位置允许在开头三秒内续播，保留小数并避免弹出历史续播提示。
      var returning = state.silentSeek && watch && sessionPositions.get(watch.episode) === state.pendingSeek;
      var seek = switchingLocal ? Math.min(state.pendingSeek, v.duration - 0.01) : state.pendingSeek;
      if (state.pendingSeekEp === metaKey && isFinite(v.duration) &&
          (switchingLocal || returning ? seek > 0 && seek < v.duration : seek > 3 && seek < v.duration - 3)) {
        try { v.currentTime = seek; } catch (e) {}
        // 切换清晰度时也走 pendingSeek，但那是同一个位置，不必提示「已续播」。
        if (!state.silentSeek) toast('已续播至 ' + fmtDur(state.pendingSeek));
      }
      state.pendingSeek = 0;
      state.pendingSeekEp = '';
      state.silentSeek = false;
      if (local) local.pending = null;
      state.mediaReadyEp = metaKey;
      state.buffering = false;
      if (state.switching) { state.switching = false; updateQualityBtn(); }
      // 不在元数据就绪时立刻预取整集（离片尾还早，白占带宽）；续播点已经临近片尾时才提前预取，
      // 正常播放由 timeupdate 的临近片尾分支触发。
      maybePrefetchNext(v);
      clearDiag();
      armStallCheck(v, 1200);
    }
    onMedia('loadedmetadata', metadataReady);
    onMedia('seeking', function () { tailFrame = null; });
    onMedia('seeked', swipeFrameReady);
    // 首帧就绪的早检查：有音无画时 videoWidth 一直是 0，早一点提示能少等几秒。
    onMedia('loadeddata', function () {
      prepareSwipeNeighbours(v);
      swipeFrameReady();
      clearDiag();
      armStallCheck(v, 400);
    });
    onMedia('progress', function () {
      // 只要已经缓冲到数据，就说明是「慢」而不是「坏」，撤掉慢提示与超时监测。
      if (!v.buffered || !v.buffered.length) return;
      if (v.buffered.end(v.buffered.length - 1) > 0) clearPlayWatchdog();
    });
    ['playing','waiting','seeking','ratechange','emptied'].forEach(function (event) {
      onMedia(event,function () {sampleWatch(v,event);});
    });
    onMedia('timeupdate', function () {
      sampleWatch(v,'timeupdate');
      // 已经看过的集可直接向回滑，无需再向平台请求一遍地址。
      if (swipeOwner && swipeOwner === state.detail && !state.epSwitching && !v.seeking &&
          v.currentTime >= 0.6 && state.srcEpKey === epSeekKey()) {
        var current = episodePlayKey(state.line,state.epIdx);
        if (!swipeFrames.has(current)) keepSwipeFrame(current,swipeFrame(v,800));
      }
      // 记录最后稳定位置：假结束时用它续播，避免从头再来
      if (!v.seeking && v.currentTime > 0) state.lastPos = v.currentTime;
      if (!watch || watch.elapsed <= WATCH_MIN_MS) return;
      var now = Date.now();
      if (now - state.lastSave < 5000) return;
      state.lastSave = now;
      saveProgress(v);
    });
    // 临近片尾兜底：有些浏览器/流不会稳定触发 ended，用 timeupdate 补一次。
    onMedia('timeupdate', function () {
      if (v.paused || v.seeking) return;
      if (!isFinite(v.duration) || v.duration <= 1) return;
      // 转码 HLS 还在追加分片时 duration 会一路变长，此时「close to duration」不代表播完；
      // 等清单 ENDLIST（hlsLive=false）后再判断，否则会在第 3–4 秒就把没播完的一集跳过。
      if (state.hlsMode && state.hlsLive) return;
      if (v.currentTime < Math.min(5, v.duration / 4)) return;
      // 临近片尾提前抓下一集的分集直链：切集时直接复用，避免「切了再等取址」的卡顿。
      var offline=state.detail && state.detail.offline;
      if(offline && offline.skipEnd>0 && v.duration>offline.skipEnd+(offline.skipStart||0)+5 &&
          v.duration-v.currentTime<=offline.skipEnd && !state.autoNextLatch && autoNextAllowed() && canAutoNext()){
        saveProgress(v,true);
        scheduleAutoNext();return;
      }
      maybePrefetchNext(v);
      rememberTail(v);
      if (v.duration - v.currentTime <= 0.05) scheduleAutoNext();
    });
    onMedia('pause', function () { saveProgress(v); });
    onMedia('ended', function () {
      // 转码清单尚未结束（没有 ENDLIST）：浏览器只是播到了「当前已产出」的末尾，
      // 后面还有分片要追加，继续播即可，绝不能当成片尾去切下一集。
      if (state.hlsMode && state.hlsLive) { try { v.play(); } catch (e) {} return; }
      // 假结束（时长为 0 或离片尾还差得远）说明是取流/解码中断，重播当前集而不是切下一集
      if (!realEnd(v)) { recoverFromFalseEnd(v); return; }
      state.buffering = false; updateHud();
      saveProgress(v,true);
      scheduleAutoNext();
    });
    // HEVC 在 Chrome/Edge 上常见「有声音没画面」：容器与音轨能解，视频轨不支持，且不触发 error。
    // 播了 2 秒还拿不到 videoWidth 就判定该档解不出来：先降到「本机可播的下一档高清」，
    // 360P 兼容只做最后一档（以前直接掉到 360P，明明还有 720P 转码档可用）。
    onMedia('timeupdate', function () {
      if (state.playKind === 'local' && !v.videoWidth && !v.paused && v.readyState >= 2 && v.currentTime >= 2)
        return switchLocalToOnline(v);
      if (state.playKind !== 'native') return;
      if (v.videoWidth > 0) { clearDiag(); return; }
      if (state.hevcFallback || state.switching) return;
      if (v.paused || v.readyState < 2) return;
      if (v.currentTime < 2) return;
      autoFallbackOnce();
    });
    // 播放失败三级阶梯：同档重试一次 → 回退 360P 兼容线路一次 → 给出具体原因。
    // 旧实现只处理 code 3/4 且直接降档，网络类错误（code 2）完全没提示，页面就那么黑着。
    onMedia('error', function () {
      var err = v.error;
      if (!err) return;
      // 换源/切档时我们自己 removeAttribute('src')+load() 也会触发 ABORTED，不是真故障。
      if (err.code === 1) return;
      if (state.switching) { state.switching = false; updateQualityBtn(); }
      if (state.playKind !== 'native') return;
      // 直连 mp4 被防盗链/跨域/源站拒绝时，先回退到同一响应的代理地址，再谈降档与换源。
      if (state.directFallback && !state.directFallback.tried) {
        if (fallbackToProxy()) return;
      }
      var label = mediaErrLabel(err.code);
      // 第一级：刚起播/刚切档 10 秒内失败，先原样重载一次同档（一次性标志，避免失败循环）。
      if (!state.switchRetried && Date.now() - state.switchAt < 10000 && replaySameSource(label)) return;
      // 第二级：先降到「本机可播的下一档高清」，都不可播才回退 360P 兼容（整段播放有次数上限）。
      if (!state.hevcFallback && autoFallbackOnce(label)) return;
      // 第三级：阶梯走完还失败，探一次真地址再给结论——「源挂了」和「设备解不了」要分开说，
      // 否则用户对着编码问题一直点重试，或者对着源故障去切清晰度。
      var msg = '播放失败：' + label + '，可尝试切换数据源或换一集';
      diagnoseAndReport(v, msg);
      toast(msg);
    });
    // iOS 原生视频全屏没有 fullscreenchange，只能靠这组 webkit 事件同步按钮与 state
    onMedia('webkitbeginfullscreen', function () { state.iosFs = true; syncFullBtn(); });
    onMedia('webkitendfullscreen', function () { state.iosFs = false; syncFullBtn(); });
    // 手机端倍速（issue #21）：原生播放器在起播、进出全屏、seek 之后会把 playbackRate 重置回 1，
    // 这几个时机各补写一次；ratechange 也走同一处理，覆盖系统控件改倍速的情况。
    ['loadedmetadata', 'loadeddata', 'canplay', 'playing', 'seeked'].forEach(function (ev) {
      onMedia(ev, reassertRate);
    });
    onMedia('ratechange', reassertRate);
    onMedia('webkitbeginfullscreen', reassertRate);
    onMedia('timeupdate', syncPlayerTimeline);
    onMedia('durationchange', syncPlayerTimeline);
    onMedia('progress', syncPlayerTimeline);
    onMedia('loadedmetadata', syncPlayerTimeline);
    onMedia('loadedmetadata', hidePlayerLoading);
    onMedia('canplay', function () { state.buffering = false; hidePlayerLoading(); updateHud(); });
    onMedia('playing', function () { prepareSwipeNeighbours(v); swipeFrameReady(); state.buffering = false; hidePlayerLoading(); syncPlayUi(); updateHud(); });
    onMedia('waiting', function () { state.buffering = true; showPlayerLoading('正在缓冲…'); updateHud(); });
    onMedia('stalled', function () { state.buffering = true; showPlayerLoading('正在缓冲…'); updateHud(); });
    onMedia('play', function () {
      if (state.localTarget && !v.paused) state.localTarget.playing = true;
      syncPlayUi(); releasePlayerUi();
    });
    onMedia('pause', function () {
      if (state.localTarget && !state.localTarget.pending && !v.error && v.paused) state.localTarget.playing = false;
      state.buffering = false;
      syncPlayUi();
      updateHud();
      // 起播时 openPlayer 的 v.pause() 可能晚于 play 事件到达：只有真的仍处于暂停才固定控制层，
      // 否则会把刚清掉的 ui-sticky 又加回来，控制条永远不淡出。
      // 自然播完时浏览器会先发 pause 再发 ended。连播期间保留原本的控制栏状态。
      if (v.paused && !state.epSwitching && !(v.ended && canAutoNext() && autoNextAllowed())) showPlayerUi(true);
    });
    onMedia('volumechange', syncVolumeUi);
    return metadataReady;
  }

  // 空格抢占：在 capture 阶段吃掉事件，原生控制条/浏览器滚动不会再和我们各触发一次。
  function onPlayerKeyCapture(e) {
    if (e.key !== ' ' && e.key !== 'Spacebar') return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    var p = $('player'); if (!p || p.classList.contains('hidden')) return;
    var t = e.target || {};
    if (/^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName || '') || t.isContentEditable || t.closest?.('.qmenu') || t.id==='btnOrientationLock'||t.id==='btnPip') return;
    e.preventDefault();
    e.stopImmediatePropagation();
    if (e.repeat) return;
    showPlayerUi();
    togglePlay();
  }
  function onPlayerKey(e) {
    if ($('player').classList.contains('hidden')) return;
    var t = e.target || {};
    if (/^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName || '') || t.isContentEditable) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    var v = $('video'), k = e.key;
    if (k !== 'Escape' && t.closest?.('.qmenu')) return;
    if ((t.id==='btnOrientationLock'||t.id==='btnPip') && (k===' '||k==='Spacebar')) return;
    showPlayerUi();
    if (k === 'Escape') {
      var rateMenu = $('rateMenu');
      if (rateMenu && !rateMenu.classList.contains('hidden')) { closeRateMenu(); return; }
      if (!$('qualityMenu').classList.contains('hidden')) { closeQualityMenu(); return; }
      var epPanel = $('pEpisodePanel');
      if (epPanel && epPanel.classList.contains('open')) { closeEpisodePanel(); return; }
      // 正常浏览器 Esc 会自己退出元素全屏；PWA / iframe 里不一定，这里补一刀保证退得掉。
      if (isFullscreen()) { toggleFullscreen(); return; }
      // 不在全屏时 Esc 直接关播放器，与关闭按钮的 title 一致。
      closePlayer();
      return;
    }
    if (k === ' ' || k === 'Spacebar' || k === 'k' || k === 'K') {
      e.preventDefault();
      togglePlay();
    } else if (k === 'ArrowLeft') {
      e.preventDefault(); skipPlayback(-1); toast('后退 15 秒');
    } else if (k === 'ArrowRight') {
      e.preventDefault(); skipPlayback(1); toast('前进 15 秒');
    } else if (k === 'ArrowUp') {
      e.preventDefault(); v.volume = Math.min(1, Math.round((v.volume + 0.1) * 10) / 10);
      toast('音量 ' + Math.round(v.volume * 100) + '%');
    } else if (k === 'ArrowDown') {
      e.preventDefault(); v.volume = Math.max(0, Math.round((v.volume - 0.1) * 10) / 10);
      toast('音量 ' + Math.round(v.volume * 100) + '%');
    } else if (k === 'm' || k === 'M') {
      v.muted = !v.muted; toast(v.muted ? '已静音' : '取消静音');
    } else if (k === 'f' || k === 'F') {
      e.preventDefault(); toggleFullscreen(true);
    } else if (k === ',' || k === '<') {
      e.preventDefault(); cycleRate(-1);
    } else if (k === '.' || k === '>') {
      e.preventDefault(); cycleRate(1);
    } else if (k === 'n' || k === 'N') {
      e.preventDefault(); nextEpisode();
    } else if (k === 'b' || k === 'B') {
      e.preventDefault(); prevEpisode();
    }
  }

  // 清晰度写进地址栏（?quality=compat）：刷新、前进后退、把链接发给别人时还是这一档。
  // 注意不能叫 q——?q= 是搜索关键词（bootFromQuery 会拿它直接 doSearch）。其它参数原样保留。
  // 只把「用户手动选过的档位」写进地址栏；自动选择/自动降档一律不写，
  // 否则自动兜底到 360P 后参数会残留，下一部剧/下一集也被压在低清（高分辨率永远优先）。
  function syncQualityParam(key) {
    try {
      var k = state.qUserChose ? (key || '') : '';
      state.qParamOwner = k ? dramaKey() : '';
      var u = new URL(location.href);
      var cur = u.searchParams.get('quality') || '';
      if (cur === k) return;
      if (k) u.searchParams.set('quality', k); else u.searchParams.delete('quality');
      history.replaceState(history.state, '', u.pathname + u.search + u.hash);
    } catch (e) {}
  }
  function urlQualityParam() {
    try { return new URLSearchParams(location.search).get('quality') || ''; } catch (e) { return ''; }
  }

  // ---- 下一集预取（临近片尾提前加载） ----
  // 单个静音备用视频只加载下一集，不播放、不绑定进度事件；匹配后连同解码缓冲一起换入。
  var PREFETCH_MAX = 6;
  var PREFETCH_TTL = 5 * 60 * 1000;
  function prefetchAhead(v) {
    var offline = state.detail && state.detail.offline;
    var skip = offline && v.duration > offline.skipEnd + (offline.skipStart || 0) + 5 ? offline.skipEnd : 0;
    return (skip || 0) + 12 * Math.max(1, v.playbackRate || state.rate || 1);
  }
  var swipeJobs = new Map();
  var prefetchCache = new Map();
  var prefetchEl = null;
  var prefetchKey = '';
  var prefetchAbort = null;
  var prefetchWarmTimer = null;
  // P2-13：预取/预热可能跨越多次用户操作（切集、换源、换线路、关播放器）。
  // 每次启动新一代替换 epoch，异步回调只认自己那一代；停止时同步取消在途请求并清理隐藏媒体。
  var prefetchEpoch = 0;
  var prefetchPlayAbort = null;
  var prefetchPlayTimer = null;
  var prefetchWarmTimeout = null;
  var prefetchElTimer = null;
  var PREFETCH_PLAY_TIMEOUT = 12000;
  var PREFETCH_WARM_TIMEOUT = 15000;
  var PREFETCH_EL_TIMEOUT = 15000;

  function onlineAfterRemoval(season,ep) {
    return !season.external && !season.recovered && ep.status==='cleaned' && !ep.file && !!ep.id;
  }

  // 下载使用原详情的第一条线路。按来源、季 ID 和稳定分集 ID 核验，不能用数组下标猜集号。
  // 只在播放或预览已删除的集时读取一次季表。请求失败或用户重试时重新核对。
  function resolveEpisodePlay(d,line,ep,opts) {
    var source=state.viewSource, direct=state.directMode ? 1 : 0;
    function play(flag) { return api('/api/play',{source:source,flag:flag,id:ep.id,direct:direct},opts); }
    if (!d.offline) return play(line.flag);
    if (!onlineAfterRemoval(d.offline,ep) || source!==d.source)
      return Promise.reject(new Error('本地分集不支持在线播放'));
    if (!d.onlineLine) {
      d.onlineLine=api('/api/detail',{source:source,id:d.id},{timeoutMs:20000}).then(function (detail) {
        var first=detail.lines?.[0];
        if (detail.source!==source || String(detail.id)!==String(d.id) || !Array.isArray(first?.episodes))
          throw new Error('无法核实原剧或季信息');
        return first;
      }).catch(function (error) { d.onlineLine=null; throw error; });
    }
    return d.onlineLine.then(function (first) {
      if (state.detail!==d || opts?.signal?.aborted) throw new Error('播放请求已取消');
      if (first.episodes.filter(function (e) {return String(e.id)===String(ep.id);}).length!==1)
        throw new Error('原来源未提供可唯一匹配的分集');
      return play(first.flag);
    });
  }
  function localEpisode(ep) {
    if (state.detail && state.detail.offline) return ep && ep.file ? ep : null;
    var index = state.localFiles;
    return index && index.detail === state.detail && ep && index.items.get(String(ep.id));
  }

  // 缓存键含「源 + 剧 + 线路 + 集序号」，换源/换剧/换线路都不会误命中。
  function episodePlayKey(lineIdx, epIdx) {
    var id = state.detail ? String(state.detail.id || '') : '';
    var line = state.detail && state.detail.lines[lineIdx];
    var ep = line && line.episodes[epIdx];
    return JSON.stringify([state.viewSource,id,lineIdx,epIdx,ep && ep.id,!!state.directMode]);
  }
  // 续播点的归属标识：源 + 剧 + 线路 + 集。只用于判断 pendingSeek 属于哪一集。
  function epSeekKey() {
    var id = state.detail ? String(state.detail.id || '') : '';
    return state.viewSource + '|' + id + '|' + state.line + '|' + state.epIdx;
  }
  // playEpisode 命中预取时直接拿完整 /api/play 响应；过期则回落到正常请求。
  function readPrefetchedPlay(key) {
    var hit = prefetchCache.get(key);
    if (hit && hit.play && hit.key === key && (Date.now() - hit.at) < PREFETCH_TTL) return hit.play;
    return null;
  }
  // 预取上下文快照：响应回来时逐项核对「当前源 / 剧 id / 线路 / 集 / 播放器令牌 / 线路模式 / 下一集 key」。
  function prefetchContext(key) {
    return {
      key: key,
      source: state.viewSource,
      id: state.detail ? String(state.detail.id || '') : '',
      line: state.line || 0,
      epIdx: state.epIdx || 0,
      directMode: !!state.directMode,
      playToken: state.playToken || 0
    };
  }
  function prefetchContextMatches(ctx) {
    if (!ctx) return false;
    var player = $('player');
    if (!player || player.classList.contains('hidden')) return false;
    if (state.viewSource !== ctx.source) return false;
    var curId = state.detail ? String(state.detail.id || '') : '';
    if (curId !== ctx.id) return false;
    if ((state.line || 0) !== ctx.line) return false;
    if ((state.epIdx || 0) !== ctx.epIdx) return false;
    if ((state.playToken || 0) !== ctx.playToken) return false;
    if (!!state.directMode !== ctx.directMode) return false;
    if (episodePlayKey(ctx.line, ctx.epIdx + 1) !== ctx.key) return false;
    return true;
  }
  function prefetchWarmCurrent(token, ctx, key) {
    if (token === undefined || token === null) return true; // debug 直调兼容：未带代次时保留旧行为
    if (token !== prefetchEpoch) return false;
    if (ctx && !prefetchContextMatches(ctx)) return false;
    if (key && episodePlayKey(ctx ? ctx.line : state.line, (ctx ? ctx.epIdx : (state.epIdx || 0)) + 1) !== key) return false;
    return true;
  }
  function abortPrefetchPlay() {
    if (prefetchPlayTimer) { clearTimeout(prefetchPlayTimer); prefetchPlayTimer = null; }
    if (prefetchPlayAbort) {
      var a = prefetchPlayAbort;
      prefetchPlayAbort = null;
      try { a.abort(); } catch (e) {}
    }
  }
  function cleanupPrefetchEl(el) {
    if (!el) return;
    if (prefetchEl === el) {
      prefetchEl = null;
      if (prefetchElTimer) { clearTimeout(prefetchElTimer); prefetchElTimer = null; }
    }
    if (el._next && el._next.hls) el._next.hls.destroy();
    el._next = null;
    // 先停掉加载再摘掉 src，避免隐藏 <video> 在关闭播放器后仍继续拉整集流量。
    try { el.pause(); } catch (e) {}
    try { el.removeAttribute('src'); } catch (e) {}
    try { el.load(); } catch (e) {}
    try { if (el.parentNode) el.parentNode.removeChild(el); } catch (e) {}
  }
  function takeNextVideo(url, isHls) {
    var el = prefetchEl, next = el && el._next;
    if (!next) { if (prefetchEl) cleanupPrefetchEl(prefetchEl); return null; }
    var active = $('video');
    if (next.key !== episodePlayKey(state.line,state.epIdx) || next.url !== url ||
        !!next.hls !== !!isHls || el.error || !el.readyState || state.iosFs ||
        inPlayerPip(active) || pipRequest?.video === active || document.fullscreenElement === active) {
      cleanupPrefetchEl(el);
      return null;
    }
    prefetchEl = null;
    clearTimeout(prefetchElTimer);
    prefetchElTimer = null;
    el._next = null;
    if (next.hls) next.hls.off(window.Hls.Events.ERROR,next.onError);
    return {el:el,hls:next.hls};
  }

  // 尚在追加的转码流没有可靠的片尾时间。
  function maybePrefetchNext(v) {
    if (!v || !isFinite(v.duration) || v.duration <= 0) return;
    // 起播/续播刚开始时 currentTime 还在 0 附近：此时 duration 可能只是转码清单的「已生成部分」
    // （红果 HLS 一开始只报十几秒），不能把它误当成「这一集只剩十几秒」而立刻预取下一集。
    if (state.epSwitching || state.hlsMode && state.hlsLive || v.paused || v.seeking || state.buffering) return;
    if ((v.currentTime || 0) < Math.min(5,v.duration/4)) return;
    if (v.duration - (v.currentTime || 0) > prefetchAhead(v)) return;
    if (v.readyState < 3) return;
    prefetchNext(v);
  }
  // 预取要挑「下一集真正会播的那一档」：默认 auto 可能是 HEVC/VVC，不支持 HEVC 的机子预热了也白费。
  function prefetchTarget(r) {
    var opts = r.quality && Array.isArray(r.quality.options) ? r.quality.options : [];
    if (!opts.length) return r;
    var want = urlQualityParam();
    var pick = want && (!state.qParamOwner || state.qParamOwner === dramaKey()) &&
      opts.find(function (o) { return o.key === want && o.url && !qualityGate(o,opts).dead; });
    pick = pick || startPlayableOption(opts);
    return {url:pick && pick.url || r.url, type:pick && pick.hls ? 'hls' : 'mp4'};
  }
  function warmPrefetchUrl(url, type, key, token, ctx) {
    if(window.AikanTV?.enabled())return; // 电视模式保留来源预取，不启动第二个视频解码器。
    if (!url) return;
    var u = authUrl(url);
    if (!u) return;
    if (!prefetchWarmCurrent(token, ctx, key)) return;
    clearPrefetchWarm();
    var hasToken = token !== undefined && token !== null;
    var isHls = type === 'hls' || /\.m3u8(\?|$)/i.test(String(url));
    var reusable = state.autoNext && ctx && !state.iosFs && !state.keepPlaybackNode && !inPlayerPip();
    var mse = reusable && isHls && window.Hls && window.Hls.isSupported();
    if (isHls && !mse) {
      var ctrl = (typeof AbortController === 'function') ? new AbortController() : null;
      prefetchAbort = ctrl;
      var stillCurrent = function () {
        if (ctrl && prefetchAbort !== ctrl) return false;
        if (hasToken && !prefetchWarmCurrent(token, ctx, key)) return false;
        return true;
      };
      if (ctrl) {
        prefetchWarmTimeout = setTimeout(function () {
          prefetchWarmTimeout = null;
          if (prefetchAbort === ctrl) {
            prefetchAbort = null;
            try { ctrl.abort(); } catch (e) {}
          }
        }, PREFETCH_WARM_TIMEOUT);
      }
      // 清单可能是「主清单 → 子清单 → 分片」两级，逐层解析，最多下探两层，
      // 直到拿到真正的分片再按 Range 拉首段（只拿首段，不整集偷流量）。
      function resolveHlsUrl(raw, base) {
        try {
          if (/^https?:/i.test(raw)) return raw;
          return new URL(raw, base || location.href).href;
        } catch (e) { return ''; }
      }
      function warmHls(manifestUrl, depth) {
        if (!stillCurrent()) return Promise.resolve(null);
        if (!manifestUrl || depth > 2) return Promise.resolve(null);
        var target = authUrl(manifestUrl);
        if (!target) return Promise.resolve(null);
        return fetch(target, { cache: 'no-store', headers: { Accept: 'application/vnd.apple.mpegurl' }, signal: ctrl ? ctrl.signal : undefined })
          .then(function (res) {
            if (!stillCurrent()) return null;
            if (!res.ok) throw new Error('HTTP ' + res.status);
            return res.text();
          })
          .then(function (text) {
            if (text === null || text === undefined || !stillCurrent()) return null;
            var firstSeg = '';
            String(text).split(/\r?\n/).some(function (line) {
              var s = line.trim();
              if (!s || s.charAt(0) === '#') return false;
              firstSeg = s;
              return true;
            });
            if (!firstSeg) return null;
            var nextUrl = resolveHlsUrl(firstSeg, manifestUrl);
            if (!nextUrl) return null;
            // 子清单继续下探；分片才真正预拉首段。
            var isManifest = /\.m3u8(\?|$)/i.test(firstSeg) || /\/api\/(?:hls|tc)\b/i.test(firstSeg);
            if (isManifest) return depth < 2 ? warmHls(nextUrl, depth + 1) : null;
            if (!stillCurrent()) return null;
            return fetch(authUrl(nextUrl), { cache: 'no-store', headers: { Range: 'bytes=0-262143' }, signal: ctrl ? ctrl.signal : undefined })
              .then(function (x) { return stillCurrent() ? x.arrayBuffer() : null; });
          });
      }
      warmHls(u, 0)
        .catch(function () {
          // 预热失败不影响正常播放：真正切集时还会按正常链路重取。
        })
        .then(function () {
          if (prefetchAbort === ctrl) {
            prefetchAbort = null;
            if (prefetchWarmTimeout) { clearTimeout(prefetchWarmTimeout); prefetchWarmTimeout = null; }
          }
        });
      return;
    }
    // MP4 由浏览器按需缓冲，HLS 只为下一集准备开头几个分片。
    if (!prefetchWarmCurrent(token, ctx, key)) return;
    var el = document.createElement('video');
    el.preload = 'auto';
    el.muted = true;
    el.playsInline = true;
    el.setAttribute('webkit-playsinline', '');
    el.setAttribute('aria-hidden', 'true');
    el.style.cssText = 'position:fixed;left:-9999px;top:0;width:1px;height:1px;opacity:0;pointer-events:none';
    var cleanup = function () { if (prefetchEl === el) cleanupPrefetchEl(el); };
    if (reusable) {
      el._next = {url:u,key:key,hls:null};
      var skip = state.detail.offline && state.detail.offline.skipStart;
      if (skip > 0) el.addEventListener('loadedmetadata',function () {
        if (el === prefetchEl && skip < el.duration - 3) el.currentTime = skip;
      },{once:true});
    } else el.addEventListener('loadeddata', cleanup, { once: true });
    el.addEventListener('error', cleanup, { once: true });
    el.addEventListener('abort', cleanup, { once: true });
    prefetchEl = el;
    prefetchElTimer = setTimeout(function () {
      if (prefetchEl === el) { prefetchElTimer = null; cleanupPrefetchEl(el); }
    }, reusable ? 45000 : PREFETCH_EL_TIMEOUT);
    if (!prefetchWarmCurrent(token, ctx, key)) { cleanupPrefetchEl(el); return; }
    document.body.appendChild(el);
    if (!prefetchWarmCurrent(token, ctx, key)) { cleanupPrefetchEl(el); return; }
    if (!mse) { el.src = u; return; }
    try {
      var hls = new window.Hls({startPosition:0,maxBufferLength:5,maxMaxBufferLength:6,
        maxBufferSize:4*1024*1024,backBufferLength:0});
      el._next.hls = hls;
      el._next.onError = function (_event, data) { if (data && data.fatal) cleanup(); };
      hls.on(window.Hls.Events.ERROR,el._next.onError);
      hls.loadSource(u);
      hls.attachMedia(el);
    } catch (e) { cleanup(); }
  }

  function clearPrefetchWarm() {
    if (prefetchWarmTimer) { clearTimeout(prefetchWarmTimer); prefetchWarmTimer = null; }
    if (prefetchWarmTimeout) { clearTimeout(prefetchWarmTimeout); prefetchWarmTimeout = null; }
    if (prefetchAbort) {
      var oldAbort = prefetchAbort;
      prefetchAbort = null;
      try { oldAbort.abort(); } catch (e) {}
    }
    if (prefetchEl) cleanupPrefetchEl(prefetchEl);
    if (prefetchElTimer) { clearTimeout(prefetchElTimer); prefetchElTimer = null; }
  }
  // 倍速下预热下一集转码清单要更晚：太早等于多起一个 ffmpeg 抢当前集的 CPU（v0.14.27 的教训），
  // 太晚又赶不上切集。取「距片尾约 10 个媒体秒」再开始预热，2× 折合 5 秒墙钟，够首段转出来。
  function warmNextLater(url, type, key, v, isHls, ctx, token) {
    if (!prefetchWarmCurrent(token, ctx, key)) return;
    clearPrefetchWarm();
    var rate = Math.max(1, state.rate || 1);
    var nativeHls = state.playKind === "native" && isHls;
    if (state.autoNext || !nativeHls || rate <= 1.25) {
      warmPrefetchUrl(url, type, key, token, ctx);
      return;
    }
    var remain = (v && isFinite(v.duration)) ? Math.max(0, v.duration - (v.currentTime || 0)) : 0;
    var warmLead = Math.max(6, 10 / rate);   // 媒体秒
    var delay = Math.max(0, (remain - warmLead) / rate * 1000);
    var runWarm = function () {
      prefetchWarmTimer = null;
      if (!prefetchWarmCurrent(token, ctx, key)) return;
      if ($('player').classList.contains('hidden')) return;
      // 剧/线路/集已经变了就不再为旧 key 起转码。
      if (episodePlayKey(state.line, (state.epIdx || 0) + 1) !== key) return;
      warmPrefetchUrl(url, type, key, token, ctx);
    };
    if (delay <= 0) runWarm();
    else prefetchWarmTimer = setTimeout(runWarm, Math.round(delay));
  }

  // 下一集解密缓存预热：播放器起播 3 秒后，把下一集完整拉成服务端本地 MP4。
  // 只对内置红果有意义（第三方源没有 native 档位，也不经过 /api/stream），
  // 同一「源+剧+档位+集」只发一次；失败/队列满都静默，不影响正常播放。
  function prewarmNextEpisode() {
    if (!state.autoNext || document.hidden) return;
    if ($('player').classList.contains('hidden')) return;
    if (state.playKind !== 'native' || !state.detail || state.detail.offline) return;
    if (!state.qualityOptions || !state.qualityOptions.length) return;
    if (navigator.connection && navigator.connection.saveData) return;
    var line = state.detail.lines && state.detail.lines[state.line];
    if (!line) return;
    var next = line.episodes[(state.epIdx || 0) + 1];
    if (!next || localEpisode(next)) return;
    var quality = state.qualityKey || 'auto';
    var key = state.viewSource + '|' + state.detail.id + '|' + quality + '|' + next.id;
    if (state.prewarmKey === key) return;
    state.prewarmKey = key;
    postJson('/api/prewarm', {
      source: state.viewSource,
      id: String(next.id),
      quality: quality,
    }).catch(function () {
      // 预热只是锦上添花：服务端未启用缓存、队列满或上游失败都不提示用户。
    });
  }

  var localWarmAttempt = null;
  function prefetchNext(v) {
    if ($('player').classList.contains('hidden')) return;
    var d = state.detail; if (!d) return;
    var line = d.lines[state.line]; if (!line) return;
    var nextIdx = (state.epIdx || 0) + 1;
    var next = line.episodes[nextIdx]; if (!next) return;
    if (state.autoNext === false || document.hidden || (navigator.connection && navigator.connection.saveData)) return;
    var key = episodePlayKey(state.line, nextIdx);
    var local = localEpisode(next);
    if (prefetchEl && prefetchEl._next && prefetchEl._next.key === key &&
        (!local || prefetchEl._next.url === authUrl(local.file))) return;
    if (local) {
      if (localWarmAttempt === key) return;
      stopPrefetch();
      localWarmAttempt = key;
      var epoch = prefetchEpoch, context = prefetchContext(key);
      localTarget(local, function (target) {
        if (!prefetchWarmCurrent(epoch, context, key)) return;
        warmPrefetchUrl(localUrl(target, target.height), target.height ? 'hls' : 'mp4', key, epoch, context);
      });
      return;
    }
    if (d.offline && !onlineAfterRemoval(d.offline,next)) return;
    if (swipeJobs.has(key)) return;
    var cached = prefetchCache.get(key);
    if (cached && cached.play && cached.key === key && (Date.now() - cached.at) < PREFETCH_TTL) {
      if (cached.previewOnly) {
        cached.previewOnly = false;
        var target = prefetchTarget(cached.play);
        warmPrefetchUrl(target.url, target.type, key, prefetchEpoch, prefetchContext(key));
      }
      return;
    }
    if (prefetchKey === key) return;
    // 新一轮：先撤销上一轮的在途取流与预热，再取新的 epoch。
    abortPrefetchPlay();
    clearPrefetchWarm();
    prefetchKey = '';
    var token = ++prefetchEpoch;
    var ctx = prefetchContext(key);
    prefetchKey = key;
    var ctrl = (typeof AbortController === 'function') ? new AbortController() : null;
    prefetchPlayAbort = ctrl;
    prefetchPlayTimer = setTimeout(function () {
      prefetchPlayTimer = null;
      if (token !== prefetchEpoch) return;
      // 超时：作废本代并取消请求；预取失败完全静默，不影响正常播放。
      prefetchEpoch++;
      if (prefetchPlayAbort === ctrl) prefetchPlayAbort = null;
      if (prefetchKey === key) prefetchKey = '';
      if (ctrl) { try { ctrl.abort(); } catch (e) {} }
    }, PREFETCH_PLAY_TIMEOUT);
    var settle = function () {
      if (token !== prefetchEpoch) return;
      if (prefetchPlayTimer) { clearTimeout(prefetchPlayTimer); prefetchPlayTimer = null; }
      if (prefetchPlayAbort === ctrl) prefetchPlayAbort = null;
      if (prefetchKey === key) prefetchKey = '';
    };
    resolveEpisodePlay(d,line,next,ctrl ? {signal:ctrl.signal} : undefined).then(function (r) {
      // 过期代次/已停止：不写缓存、不预热、不碰新请求的状态。
      if (token !== prefetchEpoch || prefetchKey !== key) return;
      // 即使仍是本代，只要用户已切源/切剧/切集/重开播放器或换了线路，旧响应就作废。
      if (!r || !r.url || !prefetchContextMatches(ctx)) { settle(); return; }
      // 先缓存完整响应：切集时 playEpisode 直接用它，连 /api/play 都不再打一次。
      prefetchCache.set(key, { at: Date.now(), play: r, url: r.url, key: key });
      trimPrefetch();
      settle();
      // 再按实际会播的档位预拉首段：HLS 清单请求会让服务端提前开始转码。
      var target = prefetchTarget(r);
      var isHls = target.type === 'hls' || /\.m3u8(\?|$)/i.test(String(target.url));
      warmNextLater(target.url, target.type, key, v, isHls, ctx, token);
    }).catch(function () {
      // 取消 / 超时 / 网络异常都静默；只有仍属本代当前请求时才清状态。
      settle();
    });
  }
  function trimPrefetch() {
    while (prefetchCache.size > PREFETCH_MAX) prefetchCache.delete(prefetchCache.keys().next().value);
  }
  function stopPrefetch(keepKey) {
    prefetchEpoch++;
    prefetchKey = '';
    localWarmAttempt = null;
    abortPrefetchPlay();
    if (keepKey && prefetchEl && prefetchEl._next && prefetchEl._next.key === keepKey) return;
    clearPrefetchWarm();
  }
  function closePlayer() {
    rotationLock?.reset();
    dismissPip($('video'));
    pipMessage('');
    globalThis.aikanPlayMetrics?.end();
    clearNextFrame();
    pictureView?.close();
    sessionPositions = new WeakMap();
    forgetSwipeFrames();
    clearSwipeMotion();
    state.keepPlaybackNode = false;
    localPreference = localProbe = null;
    stopRateHold();
    // 先退全屏：全屏元素留在 top layer 时只隐藏 .player，会留下一块不可交互的黑屏。
    if (isFullscreen()) (document.exitFullscreen || document.webkitExitFullscreen || function () {}).call(document);
    var v = $('video');
    if (v.webkitDisplayingFullscreen && v.webkitExitFullscreen) { try { v.webkitExitFullscreen(); } catch (e) {} }
    // 关掉播放器后，仍在路上的 /api/play 响应不应再把播放器打开。
    playSeq++;
    // P2(W-09)：让起播后 1.2s 的「后台补档」定时器失效，避免关闭后仍重新取流、写回 ?quality=。
    state.playToken = (state.playToken || 0) + 1;
    closeQualityMenu();
    closeRateMenu();
    closeEpisodePanel();
    hidePlayerError();
    hidePlayerLoading();
    resetPlayerUi();
    clearDiag();
    sampleWatch(v,'pause');
    saveProgress(v);
    if(typeof viewingPlayer!=='undefined')viewingPlayer?.end(watch);
    watch = null;
    state.histKey = null;
    state.autoNextLatch = false;
    state.epSwitching = false;
    state.switchWantsPlay = undefined;
    state.pendingSeek = 0;
    state.pendingSeekEp = '';
    state.mediaReadyEp = '';
    state.srcEpKey = '';
    state.buffering = false;
    stopHud();
    try { v.pause(); } catch (e) {}
    v.removeAttribute('src'); try { v.load(); } catch (e) {}
    stopPrefetch();
    destroyHls();
    state.hlsMode = false;
    state.localTarget = null;
    state.switching = false;
    $('player').classList.add('hidden');
    stopPlayerClock();
    if (state.detail && state.detail.offline) {
      state.detail=null;state.histKey=null;
      if(offlinePage && state.mode==='offline')offlinePage.resumeList();
    }
    document.documentElement.classList.remove('player-open');
    // 用户确认过刷新但当时正在播放：播放器关闭后再执行刷新。
    flushAppUpdate();
  }

  function prevEpisode(opts) {
    var d = state.detail; if (!d) return;
    var line = d.lines[state.line]; if (!line) return;
    var prev = (state.epIdx || 0) - 1;
    if (prev < 0) { toast('已经是第一集'); return; }
    playEpisode(state.line, prev, 0, opts && opts.swipe ? 'swipe' : false);
  }

  function nextEpisode(opts) {
    var auto = !!(opts && opts.auto);
    var d = state.detail; if (!d) return;
    var line = d.lines[state.line]; if (!line) return;
    var next = (state.epIdx || 0) + 1;
    if (next >= line.episodes.length) {
      state.autoNextLatch = false;
      if (!auto) toast('已经是最后一集');
      return;
    }
    playEpisode(state.line, next, 0, opts && opts.swipe ? 'swipe' : auto);
  }

  function showError(e) {
    var msg = (e && e.message) || '出错了';
    // P2(#5) 兜底：任何路径都不把浏览器英文原文（Failed to fetch / NetworkError…）甩给用户
    if (/Failed to fetch|NetworkError|Load failed|ERR_INTERNET_DISCONNECTED|ERR_NETWORK|net::/i.test(msg)) {
      msg = (typeof navigator !== 'undefined' && navigator.onLine === false)
        ? '网络已断开，请检查网络后重试' : '网络连接失败，请稍后重试';
    }
    toast(msg);
    // 空态区带「重试」按钮：重跑当前视图对应的动作（首页/分类/搜索/推荐/猜你喜欢）
    setEmptyState(msg, {
      note: (e && e.code === 'OFFLINE') ? '恢复网络后会自动重试一次，也可以直接点重试。' : '',
      retry: state.failedAction || retryCurrent
    });
  }

  // ---- 导入源 ----
  function openImport() { if(globalThis.aikanFamily?.can('admin')===false)return; offlinePage?.resetReveal(); $('importModal').classList.remove('hidden'); $('impMsg').textContent = ''; }
  function closeImport() { $('importModal').classList.add('hidden'); }
  function submitImport() {
    var url = $('impUrl').value.trim();
    var code = $('impCode').value;
    if (!url && !code.trim()) { $('impMsg').textContent = '请填写 URL 或粘贴源码'; return; }
    $('impMsg').className = 'impmsg'; $('impMsg').textContent = '导入中…';
    postJson('/api/sources/import', { url: url || undefined, code: url ? undefined : code }).then(function (res) {
      if (!adultEnabled() && matureSource(res.source.id)) {
        $('impMsg').textContent = '导入成功';
        setTimeout(closeImport,700);
        return;
      }
      $('impMsg').textContent = '导入成功：' + res.source.name + '（v' + res.source.version + '）';
      toast('已导入源：' + res.source.name);
      // 导入只写文件，不会自动成为当前源：这里显式切过去，否则刷新页面又退回原来的源。
      setActiveSource(res.source.id)
        .then(function () { refreshManage(); })
        .catch(function (e) { toast((e && e.message) || '导入后切换源失败'); });
      setTimeout(closeImport, 700);
    }).catch(function (e) {
      $('impMsg').className = 'impmsg err';
      $('impMsg').textContent = e.message;
    });
  }


  // ---- 续播条 / 历史弹窗 ----
  function updateResumeBar(d) {
    var bar = $('dResume'); if (!bar) return;
    bar.textContent = '';
    if(d?.premiere){bar.classList.add('hidden');return;}
    var e = d ? historyForDetail(d, histGet(state.viewSource, d.id)) : null;
    if (!e || !e.pos) {
      bar.classList.add('hidden');
      if (d && !d.offline) window.AikanEpisodes?.start(state.line,d.lines?.[state.line]?.episodes[0],setIconLabel);
      return;
    }
    bar.classList.remove('hidden');
    var finished = e.dur > 0 && e.pos >= e.dur - 2;
    var txt = document.createElement('div'); txt.className = 'resume-txt';
    var pct = e.dur ? Math.min(100, Math.round(e.pos / e.dur * 100)) : 0;
    txt.textContent = (finished ? '已看完 ' : '上次看到 ') + (e.epName || ('第 ' + ((e.epIdx || 0) + 1) + ' 集')) +
      ' · ' + fmtDur(e.pos) + (e.dur ? ' / ' + fmtDur(e.dur) : '') +
      (e.dur ? '（' + pct + '%）' : '') + ' · ' + ago(e.at);
    var go = document.createElement('button'); go.className = 'btn'; setIconLabel(go, finished ? 'rotate-ccw' : 'play', finished ? '重新播放' : '继续播放');
    go.addEventListener('click', function () { playEpisode(e.lineIdx || 0, e.epIdx || 0, finished ? 0 : (e.pos || 0)); });
    var del = document.createElement('button'); del.className = 'btn ghost mini'; del.textContent = '清除';
    del.addEventListener('click', function () {
      removeHistoryEverywhere(state.viewSource, d.id).then(function () {
        updateResumeBar(d);
        if (state.detail) renderEps(state.detail, state.line);
      });
    });
    bar.appendChild(txt); bar.appendChild(go); bar.appendChild(del);
    go.dataset.resumeLine = String(e.lineIdx || 0);
    go.dataset.resumeEpisode = e.epName || ('第 ' + ((e.epIdx || 0) + 1) + ' 集');
    go.dataset.finished = finished ? 'yes' : 'no';
    if (!d.offline) window.AikanEpisodes?.start(state.line,d.lines?.[state.line]?.episodes[0],setIconLabel);
  }

  function openHistory() { offlinePage?.resetReveal(); $('histModal').classList.remove('hidden'); renderHistory(); }
  function closeHistory() { $('histModal').classList.add('hidden'); }

  function renderHistory() {
    var box = $('histList'); box.textContent = '';
    var arr = visibleHistory();
    if (!arr.length) {
      var em = document.createElement('div'); em.className = 'srcloading';
      em.textContent = '还没有观看记录。播放任意一集后，这里会记住看到哪里。';
      box.appendChild(em); return;
    }
    arr.forEach(function (e) {
      var row = document.createElement('div'); row.className = 'histrow';
      var img = makeCover(e.cover, e.title, e.source, e.id, e.tags, e.remoteCover);
      row.appendChild(img);

      var info = document.createElement('div'); info.className = 'histinfo';
      var title = document.createElement('div'); title.className = 'histtitle'; title.textContent = e.title || e.id;
      var sub = document.createElement('div'); sub.className = 'histsub';
      var pct = e.dur ? Math.min(100, Math.round((e.pos || 0) / e.dur * 100)) : 0;
      sub.textContent = (e.epName || ('第 ' + ((e.epIdx || 0) + 1) + ' 集')) +
        ' · ' + fmtDur(e.pos) + (e.dur ? ' / ' + fmtDur(e.dur) : '') + ' · ' + ago(e.at);
      var track = document.createElement('div'); track.className = 'histtrack';
      var fill = document.createElement('div'); fill.className = 'histfill';
      fill.style.width = (pct || (e.pos ? 2 : 0)) + '%';
      track.appendChild(fill);
      info.appendChild(title); info.appendChild(sub); info.appendChild(track);
      row.appendChild(info);

      var acts = document.createElement('div'); acts.className = 'histacts';
      var finished = e.dur > 0 && (e.pos || 0) >= e.dur - 2;
      var go = document.createElement('button'); go.className = 'btn mini'; go.textContent = finished ? '重播' : '续播';
      go.addEventListener('click', function (ev) {
        ev.stopPropagation();
        closeHistory();
        state.pendingResume = finished ? Object.assign({}, e, { pos: 0 }) : e;
        openDetail(e.id, e.source || '');
      });
      var del = document.createElement('button'); del.className = 'btn ghost mini danger'; del.textContent = '删除';
      del.addEventListener('click', function (ev) {
        ev.stopPropagation();
        removeHistoryEverywhere(e.source, e.id).then(function () { renderHistory(); });
      });
      acts.appendChild(go); acts.appendChild(del);
      row.appendChild(acts);

      row.addEventListener('click', function () {
        closeHistory();
        state.pendingResume = finished ? Object.assign({}, e, { pos: 0 }) : e;
        openDetail(e.id, e.source || '');
      });
      box.appendChild(row);
    });
  }

  // ---- 源管理面板 ----
  var manageReturn;
  function openManage(event) {
    if(globalThis.aikanFamily?.can('admin')===false)return;
    offlinePage?.resetReveal();
    manageReturn=event?.currentTarget===$('btnSettingsSources')?$('btnSettingsSources'):$('btnMenuSource');
    closeMenus();closeMobileMenu();
    $('manageModal').classList.remove('hidden');
    $('sourceManagerTitle').focus({preventScroll:true});
    if(!sourcePage.busy){sourcePage.results.clear();sourceStatus('');}
    refreshManage();
  }
  function closeManage() {
    if(!sourcePage.busy)sourcePage.seq++;
    if($('manageModal').classList.contains('hidden'))return;
    $('manageModal').classList.add('hidden');
    sourcePage.panel?.reset();
    manageReturn?.focus({preventScroll:true});
  }
  function tag(text, cls) {
    var t = document.createElement('span'); t.className = 'tag ' + cls; t.textContent = text; return t;
  }

  function refreshManage() {
    if($('manageModal').classList.contains('hidden')||sourcePage.busy)return;
    $('srcList').textContent='正在读取数据源…';
    $('updateAllSources').disabled=true;
    return readUpdateList();
  }

  function sourceRow(s, activeId) {
    var row = document.createElement('div'); row.className = 'srcrow';
    var head = document.createElement('div'); head.className = 'srchead';

    var info = document.createElement('div'); info.className = 'srcinfo';
    var name = document.createElement('div'); name.className = 'srcname'; name.textContent = s.name || s.id;
    var idEl = document.createElement('div'); idEl.className = 'srcid'; idEl.textContent = s.id;
    name.title = s.id;
    var tags = document.createElement('div'); tags.className = 'srctags';
    tags.appendChild(tag(s.builtin ? '内置' : '导入', s.builtin ? 'builtin' : 'user'));
    tags.appendChild(tag('v' + s.version, 'ver'));
    tags.appendChild(tag(s.type === 'builtin' ? '红果解密' : s.type === 'local' ? '本地索引' : s.type === 'native' ? '原生源' : 'JS 源', 'kind'));
    if (!s.updateable) tags.appendChild(tag(s.builtin?'随版本发布':'手动维护','src-fixed'));
    if (s.lastError) {
      var errTag = tag('更新失败', 'warn');
      errTag.title = s.lastError;
      tags.appendChild(errTag);
    }
    if (s.id === activeId) tags.appendChild(tag('使用中', 'on'));
    info.appendChild(name); info.appendChild(idEl); info.appendChild(tags);
    head.appendChild(info);

    var acts = document.createElement('div'); acts.className = 'srcacts';
    if (s.id !== activeId) {
      var use = document.createElement('button'); use.className = 'btn mini src-use'; use.textContent = '启用';
      use.addEventListener('click', function () {
        setActiveSource(s.id).then(function () { refreshManage(); toast('已切换到 ' + s.id); })
          .catch(function (e) { toast(e.message); });
      });
      acts.appendChild(use);
    }
    var healthBtn = document.createElement('button'); healthBtn.className = 'btn ghost mini'; healthBtn.textContent = '自检';
    healthBtn.title = s.health?.capabilities?.check === 'header' || s.type === 'builtin'
      ? '检查目录，按住 Shift 点击可额外校验取流首块' : '检查来源目录';
    healthBtn.addEventListener('click', function (e) { checkSourceHealth(row, s.id, healthBtn, e.shiftKey); });
    acts.appendChild(healthBtn);
    var logBtn = document.createElement('button'); logBtn.className = 'btn ghost mini'; logBtn.textContent = '日志';
    logBtn.addEventListener('click', function () { toggleLog(row, s.id, logBtn); });
    acts.appendChild(logBtn);
    if (!s.builtin) {
      var del = document.createElement('button'); del.className = 'btn ghost mini danger'; del.textContent = '删除';
      del.addEventListener('click', function () { removeSource(s); });
      acts.appendChild(del);
    }
    head.appendChild(acts);
    row.appendChild(head);
    if(s.updateable)row.appendChild(updateRow(s));
    renderSourceHealth(row, s.health);
    return row;
  }

  function renderSourceHealth(row, health) {
    if (!health?.stages) return;
    const stages = health.stages, report = row.querySelector('.src-report') || document.createElement('details');
    const rate = item => item?.successRate == null ? '未知' : item.successRate + '%';
    const when = time => time ? new Date(time).toLocaleString('zh-CN', {hour12:false}) : '未知';
    const summary = document.createElement('summary');
    summary.textContent = '24 小时 · 目录 ' + rate(stages.catalog) + ' · 取流 ' + rate(stages.stream);
    summary.title='最近 24 小时成功率，展开查看明细';
    report.className = 'src-report';
    report.replaceChildren(summary);
    const grid = document.createElement('div');
    for (const [key, name] of [['catalog','目录'], ['poster','海报'], ['stream','取流'], ['disk','落盘']]) {
      const item = stages[key];
      const cell = document.createElement('div'), label = document.createElement('strong');
      label.textContent = name + ' ' + rate(item) + ' · ' + item.samples + ' 次';
      cell.append(label, document.createElement('br'), '最近成功 ' + when(item.lastSuccessAt));
      if (item.lastFailure) cell.append(document.createElement('br'), '最近失败 ' + when(item.lastFailureAt) + ' · ' + item.lastFailure);
      if (key === 'poster' && health.posterProbe) {
        const probe = health.posterProbe;
        const result = probe.status === 'ok' ? '通过' : probe.status === 'failed' ? '异常' :
          probe.incidentOpen ? '样本不足，待复核' : '样本不足';
        const checked = document.createElement('strong');
        checked.textContent = '海报抽检 · ' + result + (probe.samples ? ' · ' + probe.samples + ' 部' : '');
        cell.append(document.createElement('br'), checked, document.createElement('br'), '上次抽检 ' + when(probe.checkedAt));
        if (probe.incidentOpen && probe.lastFailure && probe.lastFailure !== item.lastFailure)
          cell.append(document.createElement('br'), '告警原因 ' + probe.lastFailure);
        if (probe.nextAt) cell.append(document.createElement('br'), '下次抽检 ' + when(probe.nextAt));
      }
      grid.appendChild(cell);
    }
    const note = document.createElement('p');
    const lines = [health.capabilities?.check === 'header' ? '支持目录和首块校验' : '支持目录自检'];
    if (health.capabilities?.autoRoute) lines.push('支持自动选线');
    if (health.capabilities?.poster === 'signed') lines.push('海报仅核验签名地址');
    const route = health.routeCheck;
    if (route) {
      const active = route.active === 'primary' ? '主站' : '备用站';
      summary.textContent = active + ' · ' + summary.textContent;
      const cause = route.cause && (route.candidate === 'ok' ? '原线路 ' : '') + route.cause;
      const current = route.current === 'ok' ? '目录可用' : route.current === 'failed' ? '目录不可用' : '目录待核实';
      const candidate = route.candidate === 'ok' ? '已通过验证' : route.candidate === 'failed' ? '未通过验证' : '本轮未核实';
      const switched = route.lastSwitchAt ? '上次切换 ' + when(route.lastSwitchAt) : '上次切换 暂无记录';
      function routeCell(title, ...rows) {
        const cell = document.createElement('div'), label = document.createElement('strong');
        label.textContent = title;
        cell.append(label);
        for (const text of rows) if (text) cell.append(document.createElement('br'), text);
        grid.appendChild(cell);
      }
      if (route.active === 'backup' && route.primary) {
        // 主站复检单独展示，不能把复检失败渲染成正在使用的备用线路异常。
        const passedOnce = route.primary === 'ok' && route.primarySuccesses === 1;
        const status = passedOnce ? '已通过 1/2' : route.primary === 'ok' ? '已通过' : route.primary === 'failed' ? '未通过' : '待检查';
        const sameCause = route.candidate === 'ok' && route.cause === route.primaryCause;
        routeCell('当前线路 · ' + active, current, switched, !sameCause && cause,
          route.candidate !== 'unknown' && '候选线路 ' + candidate, route.candidateCause);
        routeCell('主站复检 · ' + status, passedOnce ? '下次通过后自动切回' : route.primaryCause,
          route.primaryCheckedAt && '上次复检 ' + when(route.primaryCheckedAt),
          route.primaryNextCheckAt && '下次复检 ' + when(route.primaryNextCheckAt));
      } else {
        routeCell('当前线路 · ' + active, current, switched, cause);
        routeCell('候选线路', candidate, route.candidateCause);
      }
      lines.push('最近验线 ' + when(route.checkedAt));
    } else lines.push('线路 ' + (health.route || '未知'));
    lines.push('切换原因 ' + (health.switchReason || '暂无'), '下次检查 ' + when(health.nextCheckAt));
    if (health.retryAt) lines.push(health.retryAt > Date.now() ? '同源排队任务 ' + when(health.retryAt) + ' 后复查' : '取流待验证');
    note.textContent = lines.join(' · ');
    const metadata=row.querySelector('.srcinfo');
    const identity=document.createElement('p');
    identity.textContent=[metadata?.querySelector('.srcid')?.textContent,metadata?.querySelector('.tag.kind')?.textContent].filter(Boolean).join(' · ');
    report.append(grid, note,identity);
    if (!report.parentNode) row.appendChild(report);
  }

  // 手动触发单个源健康检查（内置红果会真实取流校验）。
  function checkSourceHealth(row, id, btn, deep) {
    var old = row.querySelector('.srchealth');
    if (old) old.remove();
    btn.disabled = true; btn.textContent = '自检中…';
    var line = document.createElement('div'); line.className = 'srchealth';
    line.textContent = '正在检查 ' + id + ' …';
    row.appendChild(line);
    api('/api/sources/' + encodeURIComponent(id) + '/health' + (deep ? '?deep=1' : '')).then(function (r) {
      renderSourceHealth(row, r.health);
      var parts = ['首页 ' + (r.items || 0) + ' 条'];
      if (r.playback) parts.push('取流 ' + (r.playback.ok ? '正常' : '异常') + (r.playback.backup ? '（已用备用线路）' : '') + '（' + (r.playback.total || 0) + ' 字节）');
      if (r.playback && r.playback.error) parts.push('取流错误：' + r.playback.error);
      if (r.error) parts.push('错误：' + r.error);
      var level = !r.ok ? 'circle-x' : (r.degraded ? 'triangle-alert' : 'circle-check');
      setIconLabel(line, level, id + ' · ' + parts.join(' · ') + ' · ' + (r.ms || 0) + 'ms');
      line.className = 'srchealth ' + (!r.ok ? 'bad' : (r.degraded ? 'warn' : 'ok'));
    }).catch(function (e) {
      setIconLabel(line, 'circle-x', id + ' 自检失败：' + e.message);
      line.className = 'srchealth bad';
    }).then(function () { btn.disabled = false; btn.textContent = '自检'; });
  }

  function toggleLog(row, id, btn) {
    var pre = row.querySelector('.srclog');
    if (pre) { pre.remove(); btn.textContent = btn.dataset.logLabel || '日志'; return; }
    btn.textContent = '收起';
    pre = document.createElement('pre'); pre.className = 'srclog'; pre.textContent = '加载日志…';
    row.appendChild(pre);
    api('/api/sources/' + encodeURIComponent(id) + '/log').then(function (r) {
      var lines = (r.log || []);
      pre.textContent = lines.length ? lines.join('\n') : '（暂无日志：源还没有被调用过，或运行正常无输出）';
    }).catch(function (e) { pre.textContent = '日志获取失败：' + e.message; });
  }

  // 标题直达已授权的红果或第一个可见平台。只切换当前页面，不等待或改写服务器的共享启用源。
  var sourceSwitchSeq = 0;
  function openBrandHome() {
    if(globalThis.aikanFamily?.limited()||noPlatforms())return openOffline();
    sourceSwitchSeq++;
    closeMenus();
    closeMobileMenu();
    state.source = preferredPlatform();
    $('sourceSelect').value = state.source;
    syncSourceLabel();
    $('q').value = '';
    detailOrigin = null;
    state.items = []; state.classes = [];
    state.loadingMore = false; setAutoMore(false);
    state.viewSource = '';
    state.pendingResume = state.pendingPlay = state.failedAction = null;
    var url = new URL(location.href);
    ['source','q','rec','foryou','id','ep','tid','manage','hist'].forEach(function (key) {
      url.searchParams.delete(key);
    });
    url.hash = '';
    if (url.href !== location.href) history.replaceState(null, '', url);
    loadHome();
  }

  // 菜单已取得可用来源，立即切换本页。持久化按点击顺序串行，过时响应不能覆盖新选择。
  var sourceSave = Promise.resolve();
  function setActiveSource(id, localFirst) {
    if(!hasPlatform(id)||noPlatforms())return Promise.resolve();
    if (!adultEnabled() && matureSource(id)) return Promise.resolve();
    var seq = ++sourceSwitchSeq;
    function current() {
      return seq === sourceSwitchSeq && (adultEnabled() || !matureSource(id));
    }
    function showSource() {
      state.source = id;
      state.items = []; state.classes = [];
      $('sourceSelect').value = id;
      syncSourceLabel();
      closeMenus();
      closeMobileMenu();
      return loadHome();
    }
    if (id === '__all'||accountsOnly()&&!globalThis.aikanFamily?.can('admin')) { showSource(); return Promise.resolve(); }
    if (localFirst) showSource();
    var save = sourceSave.then(function () {
      if (!current()) return;
      return postJson('/api/sources/active', {id:id}, {timeoutMs:8000});
    });
    sourceSave = save.catch(function () {});
    return save.then(function (r) {
      if (!current()) return;
      // 启用接口已返回来源清单，沿用与 /api/sources 相同的可见范围。
      if (!localFirst) {
        if (r?.sources) state.sources = visibleResponse('/api/sources', r).sources;
        renderSourceOptions();
        return showSource();
      }
    },function (e) {
      if (!current()) return;
      if (!localFirst) throw e;
      toast('已切换本页，未能保存来源设置：' + e.message);
    });
  }

  function removeSource(s) {
    if (!window.confirm('确定删除源「' + (s.name || s.id) + '」？文件会从数据卷里移除。')) return;
    deleteJson('/api/sources/' + encodeURIComponent(s.id)).then(function () {
      toast('已删除 ' + s.id);
      return loadSources().then(function () { refreshManage(); loadHome(); });
    }).catch(function (e) { toast(e.message); });
  }

  // ---- 事件绑定 ----
  let shareLookup=0;
  function canOpenShare(){
    return hasPlatform('hongguo')&&state.sources.some(s=>s.id==='hongguo'&&s.builtin===true)&&
      globalThis.aikanFamily?.can('subscribe')!==false&&(state.managementEnabled||state.tokenRequired)&&
      (!accountsOnly()||globalThis.aikanSignIn?.current());
  }
  async function searchShare(value) {
    $('q').value='';
    discovery?.dismissSearch();
    const id=wishSeriesId(value),request=++shareLookup,seq=reqSeq,owner=userToken();
    if(!id)return toast('无法核对这部剧，请直接搜索红果剧名');
    if(!canOpenShare())return toast('当前账号无法使用红果预约');
    const current=()=>seq===reqSeq&&request===shareLookup&&owner===userToken()&&canOpenShare()&&
      !$('q').value&&!document.documentElement.dataset.management&&!document.querySelector('dialog[open],.modal:not(.hidden)');
    toast('正在核对红果剧号…');
    try{
      const r=await postJson(subPath+'/wishes',{source:'hongguo',action:'resolve',title:id},{timeoutMs:60000});
      if(!current())return;
      if(r.unbound)return toast(r.message||'暂未确认正式剧号，可在订阅管理中按剧名添加心愿');
      if(r.item?.id!==id||r.item.source!=='hongguo')return toast('红果剧号不一致，请重新核对');
      openDetail(id,'hongguo');
    }catch(e){if(current())toast(e.message||'无法核对红果剧号，请稍后重试');}
  }
  // 仅用户提交会写入本机搜索历史；恢复路由、网络重试仍直接调用 doSearch。
  function submitSearch() {
    const input=$('q').value.trim();
    if(isSeriesLink(input))return searchShare(input);
    discovery?.commitSearch?.($('q').value.trim());
    return doSearch();
  }
  // 各搜索框单独归入检索表单，避免浏览器把无归属输入框与后台口令框配对。
  // 搜索按钮和回车沿用既有分流，拦截原生提交，防止输入法确认时重复搜索或跳转。
  $('titleSearchForm').addEventListener('submit',e=>e.preventDefault());
  $('inboxSearchForm').addEventListener('submit',e=>e.preventDefault());
  $('btnSearch').addEventListener('click', submitSearch);
  $('q').addEventListener('keydown', function (e) {
    if (e.key !== 'Enter' || e.isComposing || e.keyCode === 229) return;
    e.preventDefault(); submitSearch();
  });
  $('btnMore').addEventListener('click', function () {
    // 用户显式点「加载更多」：续一次自动补页预算（滚动不会续，见 maybeAutoMore）
    autoBudget = Math.max(0, autoBudget - 1);
    loadMore();
  });
  if ($('btnOffline')) $('btnOffline').addEventListener('click', function () { openOffline(); });
  var playDevices=window.createPlayDevices?.({$,inPlayerPip,owner:tasteOwner,login:userToken,adult:confirmedAdultDisplay,api,postJson,putJson,merge:mergeServerHistory,toast});
  var viewingPlayer=window.createViewingPlayer?.({$,owner:tasteOwner,login:userToken,postJson,
    sampleNow:w=>{if(watch===w)sampleWatch($('video'),'timeupdate');},
    limited:()=>!!globalThis.aikanFamily?.timeLimited?.(),stop:message=>{closePlayer();toast(message);}});
  var tasteUi = window.createRecommendUI?.({
    load:()=>tasteRequest('/api/taste',{}),
    save:change=>tasteRequest('/api/taste',{change}),
    toast,
    changed:()=>{
      offlinePage?.clearRecommendations();
      if (state.mode==='home') {
        discovery?.clear();
        if(state.items.length&&!$('grid').classList.contains('hidden'))renderItems(withoutHero(state.items),false);
      }
      if (state.mode==='foryou') loadForYou();
      if (state.mode==='settings' && ['home','foryou'].includes(sourcePage.origin?.nav))
        sourcePage.origin.refreshTaste=true;
    }
  });
  var discovery = window.createDiscovery?.({ $, state, cur, stepHero, histGet, makeCard, makeIcon, tagList, bindPoster,
    firstHome, tasteRequest, renderHeroPool, sameFeatured, viewToken:()=>reqSeq,
    loadHome, loadCategory, loadForYou, loadRecommend, loadMore, openDetail, setActiveSource, visibleHistory, sourceLabel,
    openDownloads, openSubscriptions, closeMenus, closeMobileMenu, doSearch:submitSearch, submitSearch, toast, refreshForYou,
    searchOwner:tasteOwner, searchAdult:confirmedAdultDisplay, isAdult, isSeriesLink, canOpenShare,
    activity:{$,state,owner:tasteOwner,adult:confirmedAdultDisplay,hidden:isAdult,history:visibleHistory,cover:makeCover,
      feedback:()=>tasteRequest('/api/taste',{}).then(r=>r.preferences?.feedback),
      icon:makeIcon,format:fmtDur,ago,openOffline,sync:mergeServerHistory,
      local:adult=>state.managementEnabled||state.tokenRequired?readLocalShelf(adult):Promise.resolve({}),
      online:h=>{openDetail(h.id,h.source,{resume:h});}},
    rankHome:(candidates,source)=>tasteRequest('/api/for-you',{mode:'home',source,candidates:candidates.map(it=>({...it,source:it.source||source}))}).then(r=>r.items||[]) });
  $('btnHome').addEventListener('click', function () { loadHome(); });
  $('btnRecommend').addEventListener('click', function () { loadRecommend(); });
  $('btnForYou').addEventListener('click', function () { loadForYou(); });
  // P1(#2)：滚动只触发「是否该补页」的判断，不再重置自动补页预算
  // （旧实现 autoChain = 0 让 5 页上限失效，源 hasMore 恒真时能一直翻下去）。
  window.addEventListener('scroll', function () { maybeAutoMore(); }, { passive: true });
  // P2(#5)：网络恢复时自动重试一次最近失败的动作，用户不用手动点。
  window.addEventListener('online', function () {
    flushTaste();
    var act = state.failedAction;
    if (!act) return;
    state.failedAction = null;
    toast('网络已恢复，正在重试…');
    try { act(); } catch (e) {}
  });
  // 底部哨兵：若滚动事件在容器/内嵌场景不触发，IntersectionObserver 仍能兜住自动加载
  if ('IntersectionObserver' in window) {
    new IntersectionObserver(function (entries) {
      for (var i = 0; i < entries.length; i += 1) if (entries[i].isIntersecting) maybeAutoMore();
    }, { rootMargin: '600px 0px' }).observe($('sentinel'));
  }
  $('btnBack').addEventListener('click', returnToList);
  $('dStart').addEventListener('click', function () {
    if (!state.detail || !state.detail.lines[state.line]) return;
    var resume = window.AikanEpisodes?.resumeButton();
    if (resume) resume.click();
    else playEpisode(state.line, 0);
  });
  $('dDescMore').addEventListener('click', function () {
    var hero = $('detail').querySelector('.detail-hero');
    var open = hero.classList.toggle('desc-open');
    this.setAttribute('aria-expanded', String(open));
    this.textContent = open ? '收起简介' : '展开简介';
  });
  $('btnClosePlayer').addEventListener('click', closePlayer);
  $('btnPlayerRetry').addEventListener('click', function () {
    var btn = $('btnPlayerRetry');
    if (btn && btn.dataset.mode === 'local' && state.localTarget) {
      var lower = state.qualityOptions.find(function (o) { return o.hls; });
      if (lower) return selectQuality(lower);
    }
    if (btn && btn.dataset.mode === 'compat') {
      var compat = optionByKey('compat');
      if (compat && compat.url) {
        hidePlayerError();
        if (switchNativeQuality(compat)) { toast('已切换到 360P 兼容线路'); return; }
      }
    }
    retryPlayback();
  });
  $('btnPlayerSwitch').addEventListener('click', switchPlaybackSource);
  $('btnPlayerFallback').addEventListener('click', useFallback);
  $('btnPrev').addEventListener('click', prevEpisode);
  $('btnNext').addEventListener('click', nextEpisode);
  $('btnAutoNext').addEventListener('click', toggleAutoNext);
  // ---- 顶栏二级菜单（账号 / 历史 / 源）----
  // 顶栏同时只展开一个菜单。
  function closeMenus(except) {
    var nodes = document.querySelectorAll('.tbmenu');
    for (var i = 0; i < nodes.length; i++) {
      var m = nodes[i];
      if (except && m === except) continue;
      m.classList.remove('open');
      var p = m.querySelector('.menupanel'); if (p) p.classList.add('hidden');
      var b = m.querySelector('.menubtn'); if (b) b.setAttribute('aria-expanded', 'false');
    }
  }
  function toggleMenu(menu) {
    var open = menu.classList.contains('open');
    if (!open && menu.id==='menuAccount') profileAvatar?.refresh();
    closeMenus(menu);
    menu.classList.toggle('open', !open);
    var panel = menu.querySelector('.menupanel'); if (panel) panel.classList.toggle('hidden', open);
    var btn = menu.querySelector('.menubtn'); if (btn) btn.setAttribute('aria-expanded', open ? 'false' : 'true');
  }
  // 手机头像使用第三版原型的个人中心，入口仍复用已验证的桌面动作。
  function mobileMenuIsOpen() { return !!$('mobileProfile')?.open; }
  function renderMobileProfile(account) {
    var logged = !!state.user;
    $('mobileProfileTitle').textContent = account ? '我的账号' : '个人中心';
    $('mpName').textContent = logged ? state.user.username : '登录 / 注册';
    $('mpHint').textContent = logged ? '管理个人账号' : '账号密码或个人 Token 登录';
    $('mpAccountName').textContent = logged ? state.user.username : '';
    $('mpMain').hidden = !!account;
    $('mpAccount').hidden = !account;
  }
  function closeMobileMenu() {
    var dialog = $('mobileProfile');
    if (!dialog?.open) return;
    dialog.close();
    syncMobileProfile();
  }
  function syncMobileProfile() {
    var open = mobileMenuIsOpen();
    document.querySelector('.topbar')?.classList.toggle('profile-open',open);
    $('btnMobileMenu')?.setAttribute('aria-expanded',String(open));
  }
  [['menuTheme', 'btnMenuTheme'], ['menuAccount', 'btnMenuAccount'], ['menuHistory', 'btnMenuHistory'], ['menuSource', 'btnMenuSource']].forEach(function (pair) {
    var menu = $(pair[0]), btn = $(pair[1]);
    if (!menu || !btn) return;
    btn.addEventListener('click', function (e) { e.stopPropagation(); toggleMenu(menu); });
    // 点面板里的任意按钮后收起（源下拉框保持展开，方便连续切换；外观切换留在抽屉里方便对比）
    menu.querySelector('.menupanel').addEventListener('click', function (e) {
      if (e.target && e.target.tagName === 'SELECT') return;
      var action = e.target.closest && e.target.closest('.menuitem');
      if (action) {
        closeMenus();
        if (!action.classList.contains('themechoice')) closeMobileMenu();
      }
    });
  });
  var mobileProfile = $('mobileProfile');
  if (mobileProfile) {
    $('btnMobileMenu').addEventListener('click', function (e) {
      e.stopPropagation();
      closeMenus();
      renderMobileProfile(false);
      profileAvatar?.refresh();
      if (!mobileProfile.open) mobileProfile.showModal();
      syncMobileProfile();
    });
    $('btnMobileMenuClose').addEventListener('click',closeMobileMenu);
    $('mpIdentity').addEventListener('click',function () {
      if (!state.user) {
        closeMobileMenu();
        openAuth('login');
      } else {
        renderMobileProfile(true);
        $('mpBack').focus();
      }
    });
    $('mpBack').addEventListener('click',function () {
      renderMobileProfile(false);
      $('mpIdentity').focus();
    });
    mobileProfile.addEventListener('close',syncMobileProfile);
    mobileProfile.addEventListener('cancel',function (e) { e.preventDefault(); closeMobileMenu(); });
    mobileProfile.addEventListener('click',function (e) {
      e.stopPropagation();
      if (e.target === mobileProfile) {
        var r = mobileProfile.getBoundingClientRect();
        if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) closeMobileMenu();
      }
      var action = e.target.closest('[data-profile-action]');
      if (!action) return;
      var target = $(action.getAttribute('data-profile-action'));
      closeMobileMenu();
      if (target) target.click();
    });
  }
  document.addEventListener('click', function (e) {
    var t = e.target;
    if (t && t.closest && t.closest('.tbmenu')) return; // 面板内部由各自处理器决定何时收起
    closeMenus();
  });
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape') closeMenus();
  });
  // 转回桌面宽度时清掉抽屉状态，避免 body 滚动锁残留
  var mqMobile = (typeof window !== 'undefined' && window.matchMedia) ? window.matchMedia('(max-width: 680px)') : null;
  if (mqMobile) {
    var onMobileMq = function () { if (!mqMobile.matches) closeMobileMenu(); updateQualityBtn(); };
    if (mqMobile.addEventListener) mqMobile.addEventListener('change', onMobileMq);
    else if (mqMobile.addListener) mqMobile.addListener(onMobileMq);
  }
  $('btnImport').addEventListener('click', openImport);
  if ($('btnPlayRoute')) $('btnPlayRoute').addEventListener('click', toggleDirectMode);
  $('btnManage').addEventListener('click', openManage);
  $('btnManageClose').addEventListener('click', closeManage);
  $('btnSettingsSources').addEventListener('click',openManage);
  $('btnRate').addEventListener('click', toggleRateMenu);
  $('btnQuality').addEventListener('click', toggleQualityMenu);
  bindPictureMenu();
  document.addEventListener('click', function (e) {
    var w = document.querySelector('.qwrap'); var m = $('qualityMenu');
    if ((!w || !w.contains(e.target)) && (!m || !m.contains(e.target))) closeQualityMenu();
  });
  var rotationLock=bindRotationLock();
  $('btnPip')?.addEventListener('click',togglePip);
  $('btnFull').addEventListener('click', function () { toggleFullscreen(true); });
  $('btnHistory').addEventListener('click', openHistory);
  $('btnHistClose').addEventListener('click', closeHistory);
  $('btnHistClear').addEventListener('click', async function () {
    if (!confirmedAdultDisplay()) {
      const shown = visibleHistory();
      if (!shown.length || !window.confirm('清空当前列表中的观看记录？此操作不可撤销。')) return;
      // 仅删除已展示的条目，不能向服务器发出整库清空请求。
      const viewer=state.user;
      let failed = 0;
      for (const item of shown) {
        if (state.user !== viewer) return;
        if (!await removeHistoryEverywhere(item.source,item.id)) failed++;
      }
      renderHistory();
      if (state.detail) updateResumeBar(state.detail);
      if (!failed) toast('已清空当前观看列表');
      return;
    }
    if (!window.confirm('清空全部观看记录？此操作不可撤销。')) return;
    histClear(); renderHistory();
    if (state.user) deleteJson('/api/me/history').catch(function () {});
    if (state.detail) updateResumeBar(state.detail);
    toast('已清空观看历史');
  });
  $('btnAccount').addEventListener('click', function () {
    if(accountGate?.active)return profileAvatar?.allowed() ? profileAvatar.open($('btnMenuAccount')) : openSettings();
    if (state.user&&!globalThis.aikanFamily?.limited()) toast('已登录：' + state.user.username);
    else openAuth('login');
  });
  $('btnRegister').addEventListener('click', function () { openAuth('register'); });
  $('btnLogout').addEventListener('click', function () {
    if (window.confirm('退出登录？本机观看记录会保留。')) logout();
  });
  $('btnDeleteAccount').addEventListener('click', openDeleteAccount);
  $('btnFavs').addEventListener('click', openFavs);
  $('btnFollows').addEventListener('click', openFollows);
  $('btnDownloads').addEventListener('click', openDownloads);
  $('dLinked').addEventListener('click', openLinkedEditor);
  $('linkedCancel').addEventListener('click', closeLinkedEditor);
  $('linkedSave').addEventListener('click', function () { saveLinkedEditor(false); });
  $('linkedRemove').addEventListener('click', function () { saveLinkedEditor(true); });
  $('linkedModal').addEventListener('keydown', function (e) {
    if (!linkedEditor) return;
    if (e.key === 'Escape' && !linkedEditor.saving) { e.preventDefault(); closeLinkedEditor(); }
    if (e.key !== 'Tab') return;
    var controls = Array.from($('linkedModal').querySelectorAll('textarea, button')).filter(function (el) {
      return !el.disabled && !el.classList.contains('hidden');
    });
    var first = controls[0], last = controls[controls.length - 1];
    if (!first) { e.preventDefault(); return; }
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  });
  $('dDownload').addEventListener('click', openDownloadModal);
  $('dlScopeAll').addEventListener('click', function () { setDlScope('all'); });
  $('dlScopeOne').addEventListener('click', function () { setDlScope('one'); });
  $('dlScopePick').addEventListener('click', function () { setDlScope('pick'); });
  $('dlScopeMissing').addEventListener('click', function () { setDlScope('missing'); });
  ['dlSelectAll', 'dlClear'].forEach(function (id) {
    $(id).addEventListener('click', function () {
      $('dlChoices').querySelectorAll('[data-ep-id]').forEach(function (el) { markChoice(el, id === 'dlSelectAll'); });
      syncDlChoices();
    });
  });
  $('btnDlOk').addEventListener('click', submitDownload);
  $('btnDlCancel').addEventListener('click', closeDownloadModal);
  $('btnDlRefresh').addEventListener('click', refreshDownloads);
  bindOptionHelp();
  $('dSubscribe').addEventListener('click',openDetailSubscription);
  $('subsWishes').addEventListener('click',openWishDialog);
  $('subWishClose').addEventListener('click',()=>$('subWishDialog').close());
  $('subsRefresh').addEventListener('click',function () { refreshSubscriptions(subPanel); });
  $('subsClose').addEventListener('click',closeSubscriptions);
  $('subsDownloads').addEventListener('click',function () { closeSubscriptions(); openDownloads(); });
  $('subForm').addEventListener('submit',function (e) { e.preventDefault(); saveSubscription(); });
  $('subOptions').addEventListener('change',chooseSubscriptionPreset);
  $('subCancel').addEventListener('click',closeSubEditor);
  $('subRemove').addEventListener('click',cancelEditedSubscription);
  $('subKeepFiles').addEventListener('click',closeRemovalOffer);
  $('subDeleteFiles').addEventListener('click',deleteOfferedSeason);
  $('subManage').addEventListener('click',function () { closeSubEditor(); openSubscriptions(); });
  $('btnLibrary').addEventListener('click', function () { openLibrary(false); });
  $('btnDlLibrary').addEventListener('click', function () { openLibrary(true); });
  $('btnLibCancel').addEventListener('click', closeLibrary);
  $('libSpaceRefresh').addEventListener('click', refreshStorageStatus);
  $('libForm').addEventListener('submit', function (e) { e.preventDefault(); saveDlSettings(); });
  $('libForm').querySelectorAll('[data-page]').forEach(function (tab) {
    tab.addEventListener('click', function () { libraryPage(tab.dataset.page); });
  });
  $('libOptions').addEventListener('change', syncLibraryOptions);
  $('dlSubdir').addEventListener('invalid', function () { libraryPage('files'); });
  $('dlQuality').addEventListener('change',syncKeepHint);
  $('dlMerge').addEventListener('change', function () { if (dlPlan) dlPlan.mergeTouched = true; syncKeepHint(); });
  $('btnDlOrganize').addEventListener('click', function () {
    if (!dlPlan || !dlPlan.ready) return;
    if (dlPlan.task) { closeDownloadModal(); openDownloads(); return; }
    openOrganizer(null, dlPlan.tasks);
  });
  $('organizeTarget').addEventListener('change', updateOrganizeMode);
  $('organizeForm').addEventListener('submit', function (e) { e.preventDefault(); saveOrganization(); });
  $('btnOrganizeCancel').addEventListener('click', closeOrganizer);
  [$('manageModal'), $('followModal'), $('organizeModal'), $('libraryModal'), $('subscriptionsModal'), $('subscribeModal'), $('subRemovalModal'), $('downloadsModal')].forEach(function (modal) {
    modal.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') {
        e.preventDefault(); e.stopPropagation();
        if (modal === $('manageModal')) closeManage();
        else if(modal === $('followModal'))closeFollows();
        else if (modal === $('libraryModal')) closeLibrary();
        else if (modal === $('subscriptionsModal')) closeSubscriptions();
        else if (modal === $('downloadsModal') && taskDialogRow) closeTaskDialog();
        else if (modal === $('downloadsModal')) closeDownloads();
        else if (modal === $('subscribeModal')) closeSubEditor();
        else if (modal === $('subRemovalModal')) closeRemovalOffer();
        else closeOrganizer();
      }
      if (e.key !== 'Tab') return;
      var elems = Array.from(modal.querySelectorAll('button,input,select')).filter(function (n) {
        return n.offsetWidth && !n.matches(':disabled');
      });
      var first = elems[0], last = elems[elems.length - 1];
      if (!first) { e.preventDefault(); return; }
      if (e.shiftKey && (document.activeElement === first||document.activeElement?.matches('#sourceManagerTitle,#followTitle'))) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    });
  });
  $('btnDlClose').addEventListener('click', closeDownloads);
  $('btnFavClose').addEventListener('click', closeFavs);
  $('btnFollowClose').addEventListener('click', closeFollows);
  $('btnFollowCheck').addEventListener('click', function () {
    // 手动查新独立于登录和定时提醒。没有独立追剧时也可能有订阅新季。
    if(!followCalendar?.checkSeasons?.())checkUpdates(true,false,true).then(renderFollows);
  });
  $('tabLogin').addEventListener('click', function () { setAuthMode('login'); });
  $('tabToken').addEventListener('click', function () { setAuthMode('token'); });
  $('authRegisterLink').addEventListener('click', function () { openAuth('register'); });
  $('registerLoginLink').addEventListener('click', function () { openAuth('login'); });
  $('authGateLink').addEventListener('click', function () { closeAuth(); showGate(); });
  $('btnRegisterCancel').addEventListener('click', closeAuth);
  ['authForm', 'registerForm', 'gateForm'].forEach(function (id) {
    var form = $(id);
    form.addEventListener('submit', function (e) {
      e.preventDefault();
      if (id === 'gateForm') submitGate(); else doAuth();
    });
    form.addEventListener('keydown', function (e) {
      if (e.key === 'Tab') {
        var focusable = Array.prototype.filter.call(form.elements, function (field) {
          return !field.disabled && field.getClientRects().length;
        });
        var first = focusable[0], last = focusable[focusable.length - 1];
        if (!first) { e.preventDefault(); return; }
        if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
        if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
      }
      if (e.key === 'Escape' && form.getAttribute('aria-busy') !== 'true') {
        e.stopPropagation();
        if (id === 'gateForm') closeGate(); else closeAuth();
      }
    });
  });
  $('btnAccessToken').addEventListener('click', function () { closeMenus(); closeMobileMenu(); showGate(); });
  $('btnGateCancel').addEventListener('click', closeGate);
  $('btnGateClear').addEventListener('click', clearGateToken);
  $('btnAuthCancel').addEventListener('click', closeAuth);
  $('btnDelAccountCancel').addEventListener('click', closeDeleteAccount);
  $('delAccountForm').addEventListener('submit',function(e) {
    e.preventDefault();
    if (!$('delAccountPass').disabled&&!$('btnDelAccountOk').disabled) confirmDeleteAccount();
  });
  $('dFav').addEventListener('click', function () { if (state.detail) toggleFav(detailItem()); });
  $('dFollow').addEventListener('click', function () { if (state.detail) toggleFollow(detailItem()); });
  document.addEventListener('visibilitychange', function () { if (!document.hidden && state.user) checkUpdates(false, true); });
  setInterval(function () { if (state.user) checkUpdates(false, true); }, 10 * 60 * 1000);
  $('btnImpCancel').addEventListener('click', closeImport);
  $('btnImpOk').addEventListener('click', submitImport);
  $('brand').addEventListener('click', openBrandHome);
  $('sourceSelect').addEventListener('change', function (e) {
    var id = e.target.value;
    setActiveSource(id, true).catch(function (er) {
      toast(er.message);
      $('sourceSelect').value = state.source; // 切换失败时把下拉框退回原值
    });
  });

  // 只读调试钩子：无头浏览器验证/排障用，正常使用不依赖它。
  // P3(W-12)：只在 ?debug 下挂载，且不暴露 state 本体——通过 getter 返回浅拷贝快照（顶层只读）。
  var DEBUG_HOOK = (function () { try { return new URLSearchParams(location.search).has('debug'); } catch (e) { return false; } })();
  if (DEBUG_HOOK) {
  window.__hg = {
    pictureView: pictureView,
    get state() { return Object.freeze(Object.assign({}, state)); },
    openPlayer: openPlayer, playEpisode: playEpisode, prevEpisode: prevEpisode, nextEpisode: nextEpisode,
    replaySameSource: replaySameSource, togglePlay: togglePlay,
    debugPlayer: function () {
      var v = $('video');
      return {
        line: state.line, epIdx: state.epIdx, pendingSeek: state.pendingSeek,
        pendingSeekEp: state.pendingSeekEp, mediaReadyEp: state.mediaReadyEp,
        srcEpKey: state.srcEpKey, epSeekKey: epSeekKey(), buffering: state.buffering,
        currentTime: v ? v.currentTime : 0, duration: v ? v.duration : 0,
        paused: v ? v.paused : true, ended: v ? v.ended : false,
        hud: $('pHud') ? $('pHud').textContent.trim() : ''
      };
    },
    cycleQuality: cycleQuality,
    cycleRate: cycleRate, toggleFullscreen: toggleFullscreen, histLoad: histLoad,
    toggleAutoNext: toggleAutoNext, autoNextAllowed: autoNextAllowed, realEnd: realEnd,
    loadRecommend: loadRecommend, loadForYou: loadForYou, loadMore: loadMore, maybeAutoMore: maybeAutoMore,
    openAuth: openAuth, logout: logout, refreshMe: refreshMe, checkUpdates: checkUpdates,
    loadFavs: loadFavs, loadFollows: loadFollows, toggleFav: toggleFav, toggleFollow: toggleFollow,
    mergeServerHistory: mergeServerHistory, closeMenus: closeMenus,
    selectQuality: selectQuality, switchNativeQuality: switchNativeQuality,
    qualityGate: qualityGate, probeHevcCap: probeHevcCap, buildQualityMenu: buildQualityMenu,
    defaultPlayableOption: defaultPlayableOption, hevcSupported: hevcSupported,
    doSearch: doSearch, loadHome: loadHome, loadCategory: loadCategory, retryCurrent: retryCurrent,
    // 翻页/请求序号的内部计数（只读）：验证「自动补页预算与滚动解耦」时用来取证
    debugList: function () {
      return {
        mode: state.mode, page: state.page, hasMore: state.hasMore, loadingMore: state.loadingMore,
        autoBudget: autoBudget, autoLockAt: autoLockAt, reqSeq: reqSeq, lastPageSig: state.lastPageSig,
        searching: state.searching, hevcCap: state.hevcCap, hevcSupported: hevcSupported()
      };
    },
    diagnose: { probe: probeStream, classify: classifyPlayback, report: diagnoseAndReport, arm: armStallCheck, clear: clearDiag },
    prefetch: { cache: prefetchCache, el: function () { return prefetchEl; }, next: prefetchNext, trim: trimPrefetch, warm: warmPrefetchUrl, stop: stopPrefetch }
  };
  }

  // ---- 启动 ----
  function bootFromQuery() {
    if (/^#offline(?:$|\/)/.test(location.hash)) { openOffline({restore:true}); return true; }
    var sp = new URLSearchParams(location.search);
    var src = sp.get('source') || '';
    if(src&&!hasPlatform(src)){openBrandHome();return true;}
    if (!adultEnabled() && matureSource(src)) { openBrandHome(); return true; }
    if (src) {
      var sel = $('sourceSelect');
      var matched = false;
      for (var i = 0; i < sel.options.length; i++) {
        if (sel.options[i].value === src) { sel.value = src; state.source = src; matched = true; break; }
      }
      // 链接里的源不在下拉中时回退到下拉当前值，避免地址与 state 不一致。
      if (!matched && sel.value) state.source = sel.value;
      syncSourceLabel();
    }
    if (sp.get('foryou') === '1') { loadForYou(); return true; }
    if (sp.get('tid')) { loadCategory(sp.get('tid')); return true; }
    if (sp.get('rec') === '1') { loadRecommend(); return true; }
    var q = sp.get('q') || '';
    if (q) { $('q').value = q; doSearch(); return true; }
    var id = sp.get('id') || '';
    if (id) {
      var ep = sp.get('ep');
      if (ep !== null && ep !== '') state.pendingPlay = Math.max(0, parseInt(ep, 10) || 0);
      openDetail(id, sp.get('source') || '');
      return true;
    }
    return false;
  }

  $('hhOpen').addEventListener('click', function () {
    var it = state.heroItem;
    if (it) openDetail(it.id, it.source || '');
  });
  $('hhMore').addEventListener('click', function () {
    if (state.heroItem) renderSynopsis(state.heroItem, this.getAttribute('aria-expanded') !== 'true');
  });
  $('hhPrev').addEventListener('click', function () { stepHero(-1); });
  $('hhShuffle').addEventListener('click', function () { stepHero(1); });
  function setCompact(compact) {
    $('grid').classList.toggle('compact', compact);
    $('homeShelves')?.querySelectorAll('.grid').forEach(el=>el.classList.toggle('compact',compact));
    document.querySelectorAll('#searchRelated .grid').forEach(el=>el.classList.toggle('compact',compact));
    $('viewLarge').setAttribute('aria-pressed', String(!compact));
    $('viewCompact').setAttribute('aria-pressed', String(compact));
    try { localStorage.setItem('hg_density', compact ? 'compact' : 'large'); } catch (e) {}
  }
  $('viewLarge').addEventListener('click', function () { setCompact(false); });
  $('viewCompact').addEventListener('click', function () { setCompact(true); });
  try { if (localStorage.getItem('hg_density') === 'compact') setCompact(true); } catch (e) {}
  displaySwitch();
  $('adultContentSwitch').addEventListener('click', changeDisplay);
  $('siteAccessSwitch').addEventListener('click', changeSiteAccess);
  $('btnSettings').addEventListener('click', openSettings);
  $('btnSettings').addEventListener('click', function () {
      if (accessBusy) return;
      $('siteAccessStatus').textContent = '';
      $('siteAccessSwitch').disabled = true;
      probeTokenRequirement();
  });
  $('btnSettingsBack').addEventListener('click', closeSettings);
  $('updateAllSources').addEventListener('click', function () { runSourceUpdate(); });
  document.addEventListener('keydown', function (e) {
    if (!e.defaultPrevented && e.key === 'Escape' && state.mode === 'settings' && !document.querySelector('dialog[open]') && !librarySession && !organizeSession) { e.preventDefault(); closeSettings(); }
  });

  window.AikanTV?.attach({
    mode:()=>state.mode==='offline'&&document.querySelector('#offlinePage .of-detail')?'offlineDetail':state.mode,
    back:backNav.back,closeMenus,closeQuality:closeQualityMenu,closeRate:closeRateMenu,
    wake:showPlayerUi,play:togglePlay,episode:epSeekKey,duration:fmtDur
  });
  bindPlayerEvents();
  window.watchPlayerMenuSize?.(positionQualityMenu);
  // P2(#4)：启动即探测 HEVC 解码能力，清晰度菜单才能给出「HEVC·本机不支持」标注
  probeHevcCap();
  initTheme();
  loadRate(); applyRate(); loadAutoNext(); initDirectMode(); syncFullBtn(); renderAccount(); loadVersion(); loadHealth();
  setInterval(loadHealth, 60 * 1000);
  // PWA：注册 service worker（仅 http(s) 下有效）
  // /health 也会在不支持 Service Worker 的局域网 HTTP 页面提示更新。
  // 提示只控制显示。用户明确选择立即刷新后，不再等其他界面关闭。
  var appUpdate = { ready: false, reason: '', dismissed: false, applying: false };
  function flushAppUpdate() {
    var box = $('swUpdateNotice');
    if (!box) return;
    var show = appUpdate.ready && !appUpdate.dismissed && document.visibilityState !== 'hidden';
    // 原生模态会阻止外层按钮接收点击，网页全屏也只能显示全屏元素的子节点。
    if (show && document.querySelector && box.parentNode) {
      var layer = document.querySelector('dialog[open]') || document.fullscreenElement || document.webkitFullscreenElement || document.body;
      if (layer && layer.tagName !== 'VIDEO' && box.parentNode !== layer) layer.appendChild(box);
    }
    box.classList.toggle('hidden', !show);
  }
  if (typeof MutationObserver === 'function' && document.body) {
    new MutationObserver(function (records) {
      if (appUpdate.ready && records.some(function (m) { return m.target.tagName === 'DIALOG'; })) flushAppUpdate();
    }).observe(document.body, {subtree:true,attributes:true,attributeFilter:['open']});
  }
  document.addEventListener('fullscreenchange',flushAppUpdate);
  document.addEventListener('webkitfullscreenchange',flushAppUpdate);
  function noteAppUpdateReady(reason) {
    if (appUpdate.ready) return;
    appUpdate.ready = true;
    appUpdate.reason = reason || '';
    flushAppUpdate();
  }
  function applyAppUpdateNow() {
    if (!appUpdate.ready || appUpdate.dismissed || appUpdate.applying) return false;
    appUpdate.applying = true;
    swUpdateBtn.disabled = true;
    try {
      // 正常重载会触发播放器的 pagehide，复用原有的进度保存和十秒门槛。
      pageReloading=true;
      location.reload();
      return true;
    } catch (error) {
      pageReloading=false;
      appUpdate.applying = false;
      swUpdateBtn.disabled = false;
      $('swUpdateText').textContent = '页面未能刷新，请重试。';
      return false;
    }
  }
  function dismissAppUpdate() {
    if (!appUpdate.ready || appUpdate.applying) return;
    appUpdate.dismissed = true;
    flushAppUpdate();
  }
  var swUpdateBtn = $('swUpdateApply');
  if (swUpdateBtn) swUpdateBtn.addEventListener('click', applyAppUpdateNow);
  var swLaterBtn = $('swUpdateLater');
  if (swLaterBtn) swLaterBtn.addEventListener('click', dismissAppUpdate);
  var sw = null;
  try { sw = navigator.serviceWorker; } catch (error) { /* 浏览器禁用了站点存储 */ }
  var swControlled = !!(sw && sw.controller);
  // 给注册对象安装「有新 worker 等待/安装完成」观察器：只发提示，不调用 skipWaiting，不刷新。
  function watchSwRegistration(reg) {
    if (!reg) return;
    function noteInstalled() { noteAppUpdateReady('sw-installed'); }
    function watchWorker(worker) {
      if (!worker) return;
      if (worker.state === 'installed') { noteInstalled(); return; }
      if (worker.addEventListener) worker.addEventListener('statechange', function () {
        if (worker.state === 'installed') noteInstalled();
      });
    }
    if (reg.waiting) noteAppUpdateReady('sw-waiting');
    if (reg.installing) watchWorker(reg.installing);
    if (reg.addEventListener) reg.addEventListener('updatefound', function () { watchWorker(reg.installing || reg.waiting); });
  }
  if (sw && location.protocol.indexOf('http') === 0) {
    // skipWaiting/clients.claim 后的 controllerchange 只代表接管完成；首次 claim 静默，后续只提示，绝不直接刷新。
    sw.addEventListener('controllerchange', function () {
      if (!swControlled) { swControlled = true; return; }
      noteAppUpdateReady('controllerchange');
    });
    function registerStaticWorker() {
      sw.register('/sw.js').then(function (reg) {
        if (swControlled) watchSwRegistration(reg);
      }).catch(function () {});
    }
    if(document.readyState==='complete')registerStaticWorker();
    else window.addEventListener('load',registerStaticWorker);
    // PWA 独立窗口可能长期不重新导航：回到前台时主动检查一次 sw.js，有新版本就安装接管
    //（接管后 controllerchange 只给出提示），前后台检查本身不刷新页面。
    function checkSwUpdate() {
      sw.getRegistration().then(function (reg) {
        if (!reg) return null;
        if (swControlled) watchSwRegistration(reg);
        return reg.update();
      }).catch(function () {});
    }
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'visible') { flushAppUpdate(); checkSwUpdate(); }
    });
    window.addEventListener('focus', function () { flushAppUpdate(); checkSwUpdate(); });
  } else {
    document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'visible') flushAppUpdate(); });
    window.addEventListener('focus', flushAppUpdate);
  }
  // 版本探测：PWA 常驻窗口回到前台时，已加载的 app.js 不会自己更新；
  // 对比 /health，服务端版本变了只提示待刷新（由用户确认）。与 serviceWorker 是否可用无关。
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'visible') checkVersionAndReload();
  });
  window.addEventListener('focus', checkVersionAndReload);
  // 启动先问 /health：服务端设了 TOKEN 而本地没有口令时，先把口令框弹出来，
  // 否则首页会刷成一屏「服务访问口令不正确」，用户既不知道要填什么、也无处可填。
  window.aikanFamily=window.createFamilyUI?.({$,inPlayerPip,api,post:postJson,token:userToken,setToken:setUserToken,
    reload:reloadForIdentity,login:()=>openAuth('login'),viewer:tasteOwner,toast,adult:confirmedAdultDisplay});
  const authenticated=accountGate?.active;
  if(authenticated)applySiteAccess(accountGate.health);
  (authenticated?Promise.resolve(false):probeTokenRequirement()).then(async function (required) {
    if (required && !readToken()) { showGate(); return null; }
    try{
      await window.aikanFamily?.init(state.familyEnabled);
      if(authenticated){
        if(!accountGate.current()||!window.aikanFamily?.enabled())return accountGate.failed();
        state.user=accountGate.profile.user;
        renderAccount();
        inheritSiteHistory();
      }
    }catch(e){if(authenticated)accountGate.failed();else showError(e);return;}
    const restricted=window.aikanFamily?.limited();
    // 个人凭据尚未核实时，不应用访客的历史、推荐和续播点。
    return Promise.all([loadSources(), (authenticated?Promise.resolve():refreshMe()).then(function () {
      if (!restricted&&!displayChange && tasteOwner()) return syncRemovedTrials();
    })]).then(function () {
    if(authenticated){
      if(!accountGate.current())return;
      accountGate.ready();
    }
    var sp = new URLSearchParams(location.search);
    backNav.start();
    tvNow=window.createTVNow?.({$,api,owner:()=>pageReloading?'':tasteOwner(),login:userToken,
      adult:confirmedAdultDisplay,isAdult,permitted:item=>!fromArchive(item)&&window.aikanFamily?.allowed?.(item)!==false,
      canView:()=>!window.aikanFamily?.limited()&&window.aikanFamily?.can('personal')!==false,
      icon:makeIcon,cover:makeCover});
    backNav.observeDialog($('subWishDialog'));
    backNav.observeDialog($('followCheckDialog'));
    if(window.setupTranscodeSettings && $('transcodeDialog')){
      window.setupTranscodeSettings({$,api,postJson,allowed:()=>accountGate?.current()&&
        accountGate.profile?.primary&&window.aikanFamily?.can('admin')});
      backNav.observeDialog($('transcodeDialog'));
    }
    if(window.createPlaylists&&$('playlistDialog')){
      playlists=window.createPlaylists({getJson:api,postJson,viewer:tasteOwner,adult:confirmedAdultDisplay,
        icon:makeIcon,cover:makeCover,isAdult,sourceLabel,toast,changed:backNav.schedule,
        go:target=>{
          closeFavs();
          if(target.kind==='local'&&globalThis.aikanFamily?.can('offline')!==false)return openOffline({source:target.source,seriesId:target.id});
          return openDetail(target.id,target.source).then(()=>{
            if(state.mode==='detail'&&!state.detail&&state.viewSource===target.source)
              toast('片源暂不可用，已保留在片单中');
          });
        }});
      backNav.observeDialog($('playlistDialog'));
      $('dPlaylist').onclick=()=>{if(state.detail)playlists.open(detailItem());};
      $('browsePlaylists').onclick=()=>playlists.open();
      $('guestPlaylists').onclick=()=>{closeAuth();playlists.open();};
    }
    if(window.createInbox && $('inboxDialog')){
      inbox=window.createInbox({getJson:api,postJson,viewer:()=>pageReloading?'':tasteOwner(),adult:confirmedAdultDisplay,
        admin:()=>globalThis.aikanFamily?.can('admin')===true,
        closeMenus:()=>{closeMenus();closeMobileMenu();},toast,icon:makeIcon,go:target=>{
          if(target.kind==='local'&&globalThis.aikanFamily?.can('offline')!==false)return openOffline(target);
          if(target.kind==='seasonCheck'){
            if(!followCalendar?.checkSeasons(target))toast('检查结果已过期或当前账号无法查看');
            return;
          }
          if(target.kind==='tasks'&&globalThis.aikanFamily?.can('taskView')!==false)return openDownloads(target.taskId);
          if(target.kind==='subscriptions'&&globalThis.aikanFamily?.can('subscribe')!==false)return openSubscriptions(target);
          if(target.kind==='detail'&&target.source==='hongguo')return openDetail(target.id,target.source);
          if(target.kind==='sources')return openManage();
          if(target.kind==='storage')return openLibrary(false,'storage');
          if(target.kind==='accountRequests'&&globalThis.aikanFamily?.can('admin')){
            openSettings();
            if($('familyToggle').getAttribute('aria-expanded')!=='true')$('familyToggle').click();
            $('familyHeading').scrollIntoView({block:'start'});return;
          }
          if(target.kind==='childRequests'&&globalThis.aikanFamily?.child?.())return openOffline({childRequests:true});
          if(target.kind==='backups'){openSettings();globalThis.aikanBackups?.expand();return;}
          toast('记录已变化');
        }});
      backNav.observeDialog($('inboxDialog'));
      inbox.start();
    }
    if(restricted||noPlatforms()) {
      profileAvatar?.refresh();
      if(state.user&&window.aikanFamily.can('progress'))loadRate();
      return openOffline();
    }
    if (!bootFromQuery()) loadHome();
    if (displayReturn) openSettings();
    if (sp.get('manage') === '1') openManage();
    if (sp.get('hist') === '1') openHistory();
    if (!state.user) return null;
    loadRate(); applyRate(); // 已登录：先套用该账号本地缓存的倍速
    // 只是切换显示范围时不执行历史合并、补推、清理旧试播记录或追新检查。
    if (displayChange) {
      profileAvatar?.refresh();
      return Promise.all([loadFavs(), loadFollows()]);
    }
    return Promise.all([loadFavs(), loadFollows(), mergeServerHistory(), syncRateFromServer()]).then(function () { return checkUpdates(false, true); });
    }).catch(function (e) {
      if(authenticated&&document.documentElement.hasAttribute('data-account-check'))accountGate.failed();
      else showError(e);
    });
  });
})();
