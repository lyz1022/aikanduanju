// 本地观看。任务历史可清除，文件、集号与管理权限一律使用服务端的媒体索引。
(function () {
  'use strict';

  function el(tag, cls, ...children) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    for (const child of children) if (child != null && child !== false && child !== 0) node.append(child);
    return node;
  }
  function icon(id) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('class', 'icon');
    svg.setAttribute('aria-hidden', 'true');
    const use = document.createElementNS(svg.namespaceURI, 'use');
    use.setAttribute('href', (document.getElementById('ak-icons') ? '#ak-i-' : '/icons/ui.svg#') + id);
    svg.append(use);
    return svg;
  }
  const row = (...nodes) => el('div', 'of-row', ...nodes);
  const actions = (...nodes) => el('div', 'of-actions', ...nodes);
  const note = text => el('p', 'of-note', text);
  const small = text => el('span', 'of-muted', text);
  const summary = (label, detail) => el('span', 'of-desc', el('strong', '', label), detail && small(detail));
  const line = (label, detail, action) => el('div', 'of-row of-line', summary(label, detail), action);
  const total = (items, fn) => items.reduce((a, b) => a + (Number(fn(b)) || 0), 0);
  function bytes(n) {
    if (n == null || n < 0) return '未知';
    const i = Math.min(4, Math.floor(Math.log(Math.max(1, n)) / Math.log(1024)));
    return (n / (1024 ** i)).toFixed(i > 1 ? 2 : 0) + ' ' + ['B', 'KiB', 'MiB', 'GiB', 'TiB'][i];
  }
  // 整季删除和取消订阅后的二次确认共用服务端清单。旧版只支持删除视频。
  function seasonRemoval(plan) {
    const info=plan.seasonFiles;
    if(info===undefined)return {count:0,bytes:0,folders:0,notice:'当前服务只清理视频，保留媒体资料。'};
    if(!info||!['count','bytes','preserved','folders'].every(k=>Number.isSafeInteger(info[k])&&info[k]>=0)||
        !Number.isSafeInteger(plan.bytes)||plan.bytes<0||!Number.isSafeInteger(plan.bytes+info.bytes))return null;
    const kept=info.preserved?'保留 '+info.preserved+' 项共用或归属不明的文件。':'';
    const folders=info.folders?(plan.recycle?'永久清空回收区时才移除':'预计移除')+' '+info.folders+' 个空目录。':'';
    const detail=info.count?'媒体资料 '+info.count+' 份（'+bytes(info.bytes)+'），包括核实的海报、NFO 和分季档案。':'没有可清理的媒体资料。';
    return {count:info.count,bytes:info.bytes,folders:info.folders,notice:detail+kept+folders};
  }
  function button(label, click, cls = 'btn ghost', hint) {
    const b = el('button', cls, ...(Array.isArray(label) ? label : [label]));
    b.type = 'button';
    if (hint) { b.title = hint; b.setAttribute('aria-label', hint); }
    b.onclick = click;
    return b;
  }
  const iconButton = (id, title, click) => button(icon(id), click, 'of-link of-icon', title);
  const link = (label, click) => button(label, click, 'of-link');
  function chip(label, click, on, cls = 'of-link of-chip') {
    const b = button(label, click, cls);
    b.setAttribute('aria-pressed', String(!!on));
    return b;
  }
  function select(label, pairs, current, change) {
    const box = el('select', 'select');
    box.setAttribute('aria-label', label);
    for (const [value, text] of pairs) box.add(new Option(text, value));
    box.value = current;
    box.onchange = () => change(box.value);
    return box;
  }
  function ranges(episodes) {
    const nums = episodes.map(ep => ep.number).sort((a, b) => a - b);
    const chunks = [];
    for (let i = 0; i < nums.length; i++) {
      const start = nums[i];
      while (nums[i + 1] === nums[i] + 1) i++;
      chunks.push(start === nums[i] ? start : start + '–' + nums[i]);
    }
    return chunks.join('、');
  }
  const seasonKey = s => JSON.stringify([s.source, String(s.seriesId)]);
  // 沿用用户明确选择的跨平台系列。同组分季和所有写操作始终按来源、剧号分别核对。
  const groupKey = s => s.groupId || seasonKey(s);
  const keyBody = s => ({ source:s.source, seriesId:s.seriesId });
  const pinTime = s => Number.isSafeInteger(s.pinnedAt)&&s.pinnedAt>0 ? s.pinnedAt : 0;
  function pinIcon() {
    const ns='http://www.w3.org/2000/svg';
    const svg=document.createElementNS(ns,'svg'),path=document.createElementNS(ns,'path');
    svg.setAttribute('class','icon');
    svg.setAttribute('viewBox','0 0 24 24');
    svg.setAttribute('aria-hidden','true');
    path.setAttribute('d','M8 3h8a1 1 0 0 1 .8 1.6L15.5 6l.8 5.2 2.3 2.4a.8.8 0 0 1-.6 1.4H6a.8.8 0 0 1-.6-1.4l2.3-2.4.8-5.2-1.3-1.4A1 1 0 0 1 8 3ZM12 15v7');
    path.setAttribute('transform','rotate(36 12 12)');
    svg.append(path);
    return svg;
  }
  // 只用于展示。清理、合并和修复条件始终读取原始字段。
  const shownTotal = s => s.facts?.displayTotal || s.total;
  // 季内集号只取服务端核实的映射。精简书架可能只有续播锚点，不能据下标推断。
  const watchNumber = (s,ep) => s.seasonRelative===true && Number.isSafeInteger(ep?.displayNumber) &&
    ep.displayNumber>0 ? ep.displayNumber : ep?.number;
  const fileHint = s => s.seasonRelative===true ? '文件按原集号显示' : '';
  const playableCount = s => s.facts?.playable ?? (s.summary?s.ready:s.episodes.filter(ready).length);
  const ready = ep => ep.status === 'ready' && !!ep.file;
  // 摘要只能用来画卡片、匹配续播。播放和清理始终要求单季或全库核验返回的真实文件。
  const online = (s,ep) => ep?.status==='cleaned' && !s.external && !s.recovered;
  const listed = (s,ep) => s.summary || ready(ep) || online(s,ep);
  const playableSeason = s => available(s) || s.episodes.some(ep=>online(s,ep));
  const available = s => s.summary ? !!(s.ready || s.merged) : !!s.merged?.file || s.episodes.some(ready);
  const seasonCleared = s => !available(s)&&!s.merged&&!s.bytes&&s.episodes.some(ep=>ep.status==='cleaned');
  const seasonRemovable = s => available(s) || (seasonCleared(s)&&s.seasonFilesRemoved!==true);
  function shelfSeason(s) {
    const unpack=([id,number,name,displayNumber])=>({
      id, number, name:name||'第 '+number+' 集',
      ...(s.seasonRelative===true&&Number.isSafeInteger(displayNumber)&&displayNumber>0&&{displayNumber}),
      ...(id===s.resume?.id ? s.resume : {})
    });
    const episodes=s.episodes.map(unpack);
    if (s.cleaned?.length && !s.external && !s.recovered) {
      for (const record of s.cleaned) episodes.push({...unpack(record),status:'cleaned'});
      episodes.sort((a,b)=>a.number-b.number);
    }
    return {...s, summary:true, episodes};
  }
  const problem = ep => ['missing','damaged','unavailable'].includes(ep.status);
  const repairable = ep => ['missing','damaged'].includes(ep.status);
  const stored = ep => ready(ep) || ep.status === 'damaged';
  const issues = s => s.episodes.filter(problem);
  const gapCount = s => s.summary ? s.gaps : issues(s).length;
  const tags = s => Array.isArray(s.tags) ? s.tags : [];
  const seasonName = s => s.season ? '第 ' + s.season + ' 季' : '单季';
  const caption = s => [s.seriesName || s.title, seasonName(s)].join(' · ');
  const statusText = {
    missing:'缺少文件', damaged:'文件异常', unavailable:'片源暂缺', active:'下载中', paused:'下载已暂停',
    cleaned:'已清理', canceled:'已取消', merged:'已合并', ready:'本地可播'
  };
  const episodeName = ep => ep.name || '第 ' + ep.number + ' 集';

  window.createOffline = function createOffline(deps) {
    const root = document.getElementById('offlinePage');
    const toolbar = el('div');
    const grid = el('div','grid of-grid');
    const cards = new Map();
    const heading = el('h2');
    const feedback = el('div', 'of-feedback');
    const body = el('div','of-panel');
    const dialog = el('dialog','of-dialog',
      el('div','of-heading',heading,iconButton('x','关闭',closePanel)),body,feedback);
    heading.id = 'offlineHeading';
    dialog.setAttribute('aria-labelledby',heading.id);
    feedback.setAttribute('role','status');
    document.body.append(dialog);
    deps.navigation?.observeDialog(dialog);
    let page = 0, version = 0, visible = false, lock = false, editing = false;
    let data = {items:[]}, books = [], query = '', order = 'watch', filters = {}, filtered = [];
    let searchOrder = 'score';
    const expandedMatches = new Set();
    let stars, resume, currentPanel;
    // 只在本次本地浏览中临时显示。站点开关由设置页单独管理。
    let revealAdult = false, allSeasons = [];
    const adultEnabled = () => deps.adultEnabled?.() === true;
    const hideAdult = () => !revealAdult || !adultEnabled();
    // 停用来源后在线来源表可能已没有其名称，旧档案仍有原平台编号。
    const matureSources = new Set(['huangguo','huangtao','huangdou','huangju','heitao','jinguoduanju','duanju-one','yeguo']);
    const selected = new Set();
    const pendingPins=new Set(),pinChanges=new Map();
    let shelfOwner,pinVersion=0;
    const pinKey=(id,owner=shelfOwner)=>JSON.stringify([owner,id]);
    const sourceName = id => deps.sourceLabel?.(id) || id;
    const lookup = id => data.items.find(s => seasonKey(s) === id);
    const shelfBook = s => s && books.find(b => b.id===groupKey(s));
    const selectedBooks = () => books.filter(b => selected.has(b.id));
    const writable = s => data.canManage && !s.external && !s.recovered && !s.sharedReadOnly;
    const protectionTargets = s => data.items.filter(v=>writable(v)&&groupKey(v)===groupKey(s))
      .map(v=>({...keyBody(v),groupId:groupKey(v),season:v.season}));
    const may=action=>globalThis.aikanFamily?.can(action)!==false;
    const accountMode=()=>globalThis.aikanFamily?.accounts?.()===true;
    const personalLibrary=()=>accountMode()&&may('personal')&&may('download')&&!may('admin');
    const canRemove=()=>data.canManage&&may('removeFiles');
    const canPin=()=>shelfOwner&&shelfOwner!=='guest'&&shelfOwner===deps.viewer?.()&&deps.login?.()!==false&&may('offline');
    const sourceTitle = s => s.sourceName || (s.recovered ? '本地档案' : sourceName(s.source));
    const markedAdult = value => /(?:^|[^0-9])18\s*[+＋]/.test(String(value || ''));
    function isAdult(s) {
      if (deps.isAdult) return deps.isAdult(s);
      return s.adult === true || [s.source, s.archiveSource].some(id =>
        id && (matureSources.has(id) || markedAdult(sourceName(id)))) ||
        [s.sourceName, s.rating, s.remarks, s.title, s.seriesName, ...tags(s)].some(markedAdult);
    }
    function hiddenSeason(key) {
      return adultEnabled() && !revealAdult && allSeasons.some(s => seasonKey(s) === key && isAdult(s));
    }
    function setReveal(show) {
      version++;
      revealAdult = show;
      expandedMatches.clear();
      // 跨范围切换时不能把原来选择的剧目带入批量清理。
      editing = false;
      selected.clear();
      expandedGenres = false;
      if (hideAdult()) {
        body.replaceChildren();
        query = '';
      }
      rebuild();
    }
    function toggleAdult() {
      if (!adultEnabled()) return;
      setReveal(!revealAdult);
      render();
      root.querySelector('.of-visibility').focus({preventScroll:true});
      if (revealAdult) refreshCalendar();
    }
    // 订阅、下载等覆盖式页面会保留下层 DOM。切出时同步隐藏，返回前无需等待网络。
    function resetReveal() {
      if (!visible || !revealAdult) return;
      closePanel();
      setReveal(false);
      if (!view) return render();
      if (view.kind==='storage') return storage(null,true);
      const season=lookup(seasonKey(view.season));
      if (!shelfBook(season)) return showList();
      // 普通季仍停留在原页，但重建混合剧的选季栏，移除不再可见的分季。
      root.replaceChildren();
      details(season,view.tab,view.start,null,true);
    }
    window.addEventListener('pagehide',event=>{if(event.persisted)resetReveal();});
    // 片库与管理页共用一份索引。切季和翻页只替换当前记录，返回一次就回到片库。
    let view = null, listTop = 0, focusedBook, expandedGenres = false;
    const pageSize = 50;
    const pageFeedback = el('div','of-feedback');
    pageFeedback.setAttribute('role','status');
    function route(next, push) {
      const hash = !next ? '#offline' : next.kind==='storage' ? '#offline/storage' :
        '#offline/detail?' + new URLSearchParams({...keyBody(next.season),tab:next.tab,start:next.start,...next.target});
      if (deps.navigation) return deps.navigation.offline(hash);
      const state = { offlineChild: !!next && (push || !!history.state?.offlineChild) };
      if (push || location.hash!==hash) history[push?'pushState':'replaceState'](state,'',hash);
    }
    // 顶栏进入本地观看后仅检索可见片库，退出即解除，不接管其他页面的在线搜索。
    let releaseSearch=()=>{};
    function localSearch(update) {
      const input=document.getElementById('q');
      if(!input)return;
      const searchButton=document.getElementById('btnSearch');
      const original=[input.placeholder,input.getAttribute('aria-label')];
      const active=()=>visible&&!view&&!editing&&!root.classList.contains('hidden');
      input.placeholder=window.innerWidth<405?'本地':'搜本地剧名';
      input.setAttribute('aria-label','搜索本地观看');
      input.value=query;
      function handle(ev){
        if(!active()||ev.type==='keydown'&&ev.key!=='Enter')return;
        ev.stopImmediatePropagation();
        if(ev.type==='keydown'||ev.type==='click')ev.preventDefault();
        if(ev.isComposing)return;
        update(input.value);
        if(ev.type==='click'||ev.type==='keydown')input.blur();
      }
      const events=['input','compositionend','search','keydown'];
      events.forEach(event=>input.addEventListener(event,handle,true));
      searchButton?.addEventListener('click',handle,true);
      releaseSearch=()=>{
        events.forEach(event=>input.removeEventListener(event,handle,true));
        searchButton?.removeEventListener('click',handle,true);
        input.placeholder=original[0];
        if(original[1])input.setAttribute('aria-label',original[1]);else input.removeAttribute('aria-label');
        if(input.value===query)input.value='';
        releaseSearch=()=>{};
      };
      return input;
    }
    function enter(next, restoring) {
      releaseSearch();
      version++;
      closePanel();
      if (!view) {
        listTop=window.scrollY;
        focusedBook=next.season && groupKey(next.season);
      }
      route(next,!view && !restoring);
      view=next;
      currentPanel=view;
      pageFeedback.textContent='';
    }
    function showList() {
      version++;
      closePanel();
      view=currentPanel=null;
      plotObserver?.disconnect();
      route(null,false);
      render();
      window.scrollTo(0,listTop);
      const focus=books.find(b=>b.id===focusedBook)?.node?.querySelector('.of-name');
      focus?.focus({preventScroll:true});
    }
    function backToList() {
      if (deps.navigation?.back()) return;
      if (history.state?.offlineChild) history.back();
      else showList();
    }
    function restoreRoute() {
      if (location.hash==='#offline/storage') return storage(null,true);
      if (location.hash.startsWith('#offline/detail?')) {
        const q=new URLSearchParams(location.hash.split('?')[1]);
        const key=seasonKey({source:q.get('source'),seriesId:q.get('seriesId')});
        const s=lookup(key);
        if(q.has('upcoming')||q.has('number'))return linkedDetail(s,{
          ...(q.has('upcoming')&&{upcoming:Number(q.get('upcoming'))}),
          ...(q.has('number')&&{number:Number(q.get('number'))})
        },true);
        if (!s && hiddenSeason(key)) message('该剧已隐藏，可用标题旁的眼睛按钮显示');
        if (shelfBook(s)) return details(s,q.get('tab'),Number(q.get('start')),null,true);
      }
      showList();
    }
    if (!deps.navigation) window.addEventListener('popstate',()=>{
      if (!location.hash.startsWith('#offline'))return;
      if (visible) restoreRoute();
      else deps.reopen?.();
    });
    function breadcrumb(label) {
      return el('div','detail-crumb',
        button([icon('arrow-left'),'返回本地观看'],backToList,'btn ghost back'),
        el('span','detail-crumb-text',label));
    }
    function closePanel() {
      currentPanel?.dispose?.();
      currentPanel = view;
      if (dialog.open) dialog.close();
    }
    dialog.addEventListener('cancel', () => { currentPanel?.dispose?.(); currentPanel = view; });
    function panel(name, ...children) {
      version++;
      currentPanel?.dispose?.();
      currentPanel = {};
      heading.textContent = name;
      body.replaceChildren(...children.filter(Boolean));
      feedback.textContent = '';
      if (!dialog.open) dialog.showModal();
      dialog.scrollTop = 0;
    }
    function message(text) {
      if (dialog.open) feedback.textContent = text;
      else if(view)pageFeedback.textContent=text;
      else deps.toast(text);
    }
    function close() {
      releaseSearch();
      clearInterval(calendarTimer);
      page++; version++;
      visible = false; lock = false; view=null; revealAdult=false;
      plotObserver?.disconnect();
      if (!deps.navigation && location.hash.startsWith('#offline')) history.replaceState(null,'',location.pathname+location.search);
      closePanel();
      selected.clear(); editing = false;
      shelfOwner=undefined;pinChanges.clear();
      books = []; filtered = []; allSeasons = []; data = {items:[]};
      expandedMatches.clear(); searchOrder = 'score';
      cards.clear(); grid.replaceChildren(); toolbar.replaceChildren();
      root.replaceChildren(); root.classList.add('hidden');
    }
    async function open(target) {
      const address = target?.restore ? location.hash : '#offline';
      const previous = history.state;
      close(); visible = true;
      if (deps.navigation) deps.navigation.offline(address);
      else history.replaceState(target?.restore ? previous : null,'',address);
      listTop=0;focusedBook=null;expandedGenres=false; query = ''; filters = {}; order = 'watch';
      root.classList.remove('hidden');
      root.append(el('div','of-empty','正在读取本地观看…'));
      calendarTimer=setInterval(refreshCalendar,5*60*1000);
      if (!await refresh(false,true)) return;
      if(target?.childRequests&&globalThis.aikanFamily?.child?.())return requestPanel();
      if (target?.restore && address!=='#offline') return restoreRoute();
      if (target?.seriesId != null) {
        const s = lookup(seasonKey(target));
        if(target.activity){
          const a=target.activity;
          if(a.owner!==deps.viewer?.()||!s||!shelfBook(s)||a.groupId!==s.groupId||a.season!==s.season)
            return message('记录已变化，请刷新首页');
          if(a.mode==='recent')return playUpdate(s);
        }
        if(target.upcoming!=null||target.number!=null)return linkedDetail(s,target);
        if(target.resume&&s&&shelfBook(s))return continueOnce(s,target.resume);
        if (!s && hiddenSeason(seasonKey(target))) return message('该剧已隐藏，可用标题旁的眼睛按钮显示');
        const book = shelfBook(s);
        if (!book) return message('本剧暂无本地视频');
        if(target.tab==='files')return details(s,'files');
        if(target.tab==='gaps'||target.tab==='check'||!playableSeason(s))return details(s,'check');
        book.node.scrollIntoView({block:'center'});
        book.node.querySelector('.of-name').focus({preventScroll:true});
        return details(s);
      }
    }
    // 消息和日历只定位。用本季实查结果校验目标，缺号、重号、已隐藏和不再可播都不能按下标猜。
    function playUpdate(s){
      if(s.summary)return loadSeason(s,full=>groupKey(full)===groupKey(s)?playUpdate(full):message('记录已变化'));
      const result=window.AikanActivity.updated(s,deps.history?.()||[]);
      if(!result.ep||!ready(result.ep)){
        details(s,result.tab||'check');
        return message(result.message||'本地分集已变化，请手动选择');
      }
      details(s,'info',s.episodes.indexOf(result.ep));
      return play(s,result.ep,result.position);
    }
    function continueOnce(s,h){
      if(s.summary)return loadSeason(s,full=>groupKey(full)===groupKey(s)?continueOnce(full,h):message('记录已变化'));
      if(!deps.history?.().some(r=>r.source===h.source&&r.id===h.id&&r.at===h.at))return message('观看记录已变化，请重新选择分集');
      const result=window.AikanActivity.resolve(h,s.episodes,s.orderPending||s.orderWatch);
      if(!result.ep||!ready(result.ep)){
        details(s,'check');
        return message(result.message||'本地未找到对应分集，请选择在线分集或手动补齐');
      }
      details(s,'info',s.episodes.indexOf(result.ep));
      return play(s,result.ep,result.position);
    }
    function linkedDetail(s,target,restoring=false){
      const changed=()=>{if(restoring)showList();message('记录已变化');};
      if(!shelfBook(s))return changed();
      if(s.summary)return loadSeason(s,full=>groupKey(full)===groupKey(s)?linkedDetail(full,target,restoring):changed());
      const {number,upcoming}=target;
      if(upcoming!=null){
        if(number!=null||!Number.isSafeInteger(upcoming)||!shelfBook(s).calendar.sources.includes(s)||
           !shelfBook(s).upcoming.some(item=>item.season===upcoming))return changed();
        return details(s,'info',undefined,null,restoring,false,{upcoming});
      }
      if(!Number.isSafeInteger(number)||number<1||s.orderPending||s.orderWatch)return changed();
      const matches=s.episodes.filter(ep=>ep.number===number);
      if(matches.length!==1||!ready(matches[0]))return changed();
      return details(s,'info',s.episodes.indexOf(matches[0]),null,restoring,false,{number});
    }
    async function refresh(deferRender=false,shelfOnly=false) {
      if (!visible) return false;
      const request = ++version,owner=deps.viewer?.(),pinsAt=pinVersion;
      const hint=!shelfOnly && setTimeout(()=>{
        if(request===version && visible && !dialog.open) deps.toast('正在核对本地文件…');
      },600);
      try {
        const response = shelfOnly && deps.readShelf ? await deps.readShelf(!hideAdult()) : await deps.getJson('/api/offline',
          {adult:hideAdult()?'0':'1',...(shelfOnly&&{view:'shelf'})}, {timeoutMs:120000});
        if (request !== version || !visible || owner!==deps.viewer?.()) return false;
        if (!shelfOnly && response.shelf) throw new Error('未能核对本地文件，请刷新重试');
        shelfOwner=owner;
        allSeasons = response.shelf ? response.items.map(shelfSeason) : response.items;
        for(const s of allSeasons)syncPin(s,pinsAt);
        data = {...response};
        rebuild();
        // 重拉索引时释放已移除剧目的卡片，允许加载失败的海报重试一次。
        const groups = new Set(allSeasons.map(groupKey));
        const seasons = new Set(allSeasons.map(seasonKey));
        for (const [id,card] of cards) {
          if (!groups.has(id)) { card.node.remove(); cards.delete(id); continue; }
          for (const [key,image] of card.images)
            if (image.failed || !seasons.has(key)) card.images.delete(key);
        }
        if (deferRender!==true) {
          if (view?.kind==='storage') storage();
          else if(view){
            const s=lookup(seasonKey(view.season));
            if(shelfBook(s)) details(s,view.tab,view.start,view.picking);
            else showList();
          }else render();
        }
        return true;
      } catch (err) {
        if (request !== version || !visible || owner!==deps.viewer?.()) return false;
        if (books.length || dialog.open) message(err.message);
        else root.replaceChildren(el('div', 'of-empty', note(err.message), button('重新加载',()=>refresh(false,shelfOnly))));
        return false;
      } finally {
        if(hint) clearTimeout(hint);
      }
    }
    // 重复点击同一季时共用请求，只执行最后一次操作。换页、切换可见范围或刷新会作废旧响应。
    const loading=new WeakMap();
    async function loadSeason(s,done,fromStorage=false) {
      const request=++version,viewer=deps.viewer?.();
      const current=()=>visible && request===version && viewer===deps.viewer?.() && lookup(seasonKey(s))===s;
      const hint=setTimeout(()=>{if(current())message('正在核对本季分集…');},600);
      let full;
      try {
        if (!loading.has(s)) loading.set(s,{pinsAt:pinVersion,request:deps.getJson('/api/offline',
          {view:'season',...keyBody(s),adult:hideAdult()?'0':'1'},{timeoutMs:30000})});
        const pending=loading.get(s),response=await pending.request;
        if (!current()) return;
        full=response.items?.[0];
        if (response.shelf || !full || response.items.length!==1 || seasonKey(full)!==seasonKey(s) ||
            full.season!==s.season || groupKey(full)!==groupKey(s) || !Array.isArray(full.episodes) || (hideAdult() && isAdult(full))) {
          return message('本季信息已变化，请刷新本地列表');
        }
        syncPin(full,pending.pinsAt);
        for(const item of allSeasons)if(groupKey(item)===groupKey(full))item.pinnedAt=pinTime(full);
      } catch (error) {
        if (current()) message(error.message || '无法读取本季分集，请重试');
        return;
      } finally {
        clearTimeout(hint);
        loading.delete(s);
      }
      // 单季回执比整架快照新。同组其余季仍保留旧排期时，以这次回执为准，包括明确的空列表。
      if (full.source==='hongguo'&&writable(full)){
        if(Array.isArray(full.upcoming)){
          for(const item of shelfBook(s)?.calendar.sources||[])item.upcoming=full.upcoming;
        }else if(s.summary)full.upcoming=s.upcoming;
      }
      allSeasons[allSeasons.indexOf(s)]=full;
      rebuild();
      // 整部都已清空的剧在书架中隐藏，空间管理仍需能查看这一季的查缺结果。
      if (!shelfBook(full) && !(fromStorage&&view?.kind==='storage'&&lookup(seasonKey(full))===full)) return showList();
      return done(full);
    }
    function poster(s, cls = 'of-poster', previous) {
      const img = deps.cover(s.cover, s.title || s.seriesName, s.source, s.seriesId, s.tags, s.remoteCover,previous);
      img.className = cls; img.alt = '';
      return img;
    }
    function rebuild() {
      // 先过滤分季，选季、续播、合集封面、题材、统计和空间管理都只使用可见项。
      if (!adultEnabled()) revealAdult = false;
      data.items = hideAdult() ? allSeasons.filter(s => !isAdult(s)) : allSeasons;
      // 打开播放器、手动标记已看/未看都会更新时间，但不一定产生播放进度。
      const history = new Map((deps.history?.() || []).map(h => [seasonKey({source:h.source,seriesId:h.id}),h]));
      resume = new Map();
      for (const s of data.items) {
        const key=seasonKey(s);
        const h=history.get(key);
        // 下载任务里的索引可能不同，只认稳定的分集 ID 或唯一同名的可播分集。
        if (h?.pos>0 && h.at>0) {
          const matches=s.episodes.filter(ep=>listed(s,ep) && (h.episodeId ? ep.id===h.episodeId :
            (!s.compact||s.anchor===ep.id) && !s.orderPending && !s.orderWatch && !s.orderChanged && ep.name && ep.name===h.epName));
          if (matches.length===1) resume.set(key,{...h,episode:matches[0]});
        }
        const last=s.episodes.reduce((prev,ep)=>listed(s,ep)&&ep.pos>0&&ep.at>(prev?.at||0)?ep:prev,null);
        if (last && last.at>=(resume.get(key)?.at||0)) {
          resume.set(key,{at:last.at, pos:last.pos, dur:last.dur, episode:last});
        }
      }
      stars = s => !!deps.isFav?.(s.source,s.seriesId);
      const groups = new Map(), localByGroup = new Map();
      for(const s of allSeasons){
        const id=groupKey(s);
        if(!localByGroup.has(id))localByGroup.set(id,[]);
        localByGroup.get(id).push(s);
      }
      for (const s of data.items) {
        const id = groupKey(s);
        if (!groups.has(id)) groups.set(id, []);
        groups.get(id).push(s);
      }
      const ownPins=canPin();
      books = [];
      for (const [id, seasons] of groups) {
        seasons.sort((a,b) => a.season - b.season);
        // 入列只看可见季是否有本地分集或合并片。在线集仅用于仍在片库中的剧的切季和续播。
        if (!seasons.some(available)) continue;
        const present = seasons.filter(playableSeason);
        // 季序已升序。没有历史或时间相同时，保留最早可播放的季。
        const recent = present.reduce((a,b) => (historyOf(b)?.at || 0) > (historyOf(a)?.at || 0) ? b : a);
        const title = recent.seriesName || recent.title;
        const last = seasons.reduce((v,s) => Math.max(v,s.updatedAt || 0),0);
        // 合并长视频也参与观看排序，不把长片的时间轴套用到单集续播。
        const seen=present.reduce((at,s)=>Math.max(at,s.merged?.pos>0?s.merged.at||0:0),historyOf(recent)?.at||0);
        const issue=seasons.find(needsAction);
        const local=localByGroup.get(id);
        const sources=local.some(s=>['pending','frozen'].includes(s.archiveProtection)) ? [] :
          seasons.filter(s=>s.source==='hongguo'&&s.seriesId&&writable(s)&&available(s));
        const calendar={sources,known:new Set(local.map(s=>s.season))};
        const upcoming=visibleSchedule(calendar,sources.flatMap(s=>s.upcoming||[]));
        books.push({id, title, seasons, present, recent, last, seen, issue, calendar, upcoming,
          pinnedAt:ownPins?pinTime(recent):0,
          count:total(seasons,playableCount),
          bytes:total(seasons,s => s.bytes), keep:seasons.some(s => s.keep), gaps:total(seasons,gapCount)});
      }
      if (filters.source && !books.some(b=>b.seasons.some(s=>s.source===filters.source))) delete filters.source;
      if (!data.canManage) delete filters.release;
      for (const id of selected) if (!books.some(b => b.id === id)) selected.delete(id);
    }
    function historyOf(s) { return resume.get(seasonKey(s)); }
    function next(s) {
      // 原始分集已全部清理时，海报优先播放本地长片，不将单集时间写进长片。
      if(s.merged && (s.summary?!s.ready:!s.episodes.some(ready))){
        const {pos,dur}=s.merged;
        return {ep:s.merged,pos:pos>0&&(!dur||pos<dur-2)?pos:0};
      }
      const h = historyOf(s);
      const episode = h?.episode;
      if (episode && h.dur > 0 && h.pos >= h.dur - 2) {
        const later=s.episodes.filter(ep=>listed(s,ep)&&ep.number===episode.number+1);
        if(later.length===1&&!s.orderWatch&&!s.orderPending)return {ep:later[0],pos:0,continuing:true};
        if(s.episodes.some(ep=>ep.number>episode.number))return {ep:episode,pos:0,needsChoice:true};
      }
      if (episode && h.pos > 0 && (!h.dur || h.pos < h.dur - 2)) return {ep:episode, pos:h.pos};
      return {ep:s.episodes.find(ep=>listed(s,ep)) || s.merged, pos:0};
    }
    function play(s, ep, pos = 0) {
      if (s.summary) return loadSeason(s,full=>{
        const nextPlay=next(full);
        if (!nextPlay.ep?.file && !online(full,nextPlay.ep)) {
          details(full,'check');
          return message('本季暂无可播放的本地文件');
        }
        render();
        return play(full,nextPlay.ep,nextPlay.pos);
      });
      version++;
      closePanel();
      Promise.resolve(deps.play(s, ep, pos)).catch(err => message(err.message));
    }
    // 每一部剧在同一题材中只计一次。相同数量按名称排序，避免切换排序后标签跳动。
    function genres() {
      const counts=new Map();
      for(const b of books)for(const tag of new Set(b.seasons.flatMap(tags))){
        if(tag)counts.set(tag,(counts.get(tag)||0)+1);
      }
      if(filters.tag&&!counts.has(filters.tag))delete filters.tag;
      if(!counts.size)return;
      const choices=[...counts.keys()].sort((a,b)=>counts.get(b)-counts.get(a)||a.localeCompare(b,'zh-CN'));
      const list=el('div','chips');
      const bar=el('div','of-genres channel-row',el('span','channel-label','题材'),list);
      bar.setAttribute('role','group');bar.setAttribute('aria-label','题材');
      const toggle=button('',()=>{expandedGenres=!expandedGenres;update();},'channel-toggle');
      for(const tag of ['',...choices]){
        const choice=chip(tag||'全部',()=>{
          if(tag)filters.tag=tag;else delete filters.tag;
          update();shelf();
        },false,'chip');
        choice.dataset.tag=tag;
        list.append(choice);
      }
      if(choices.length>5)list.append(toggle);
      function update(){
        let activeMore='';
        [...list.querySelectorAll('.chip')].forEach((c,i)=>{
          const on=(filters.tag||'')===c.dataset.tag;
          c.classList.toggle('active',on);
          c.setAttribute('aria-pressed',String(on));
          c.hidden=i>5&&!expandedGenres;
          if(c.hidden&&on)activeMore=c.dataset.tag;
        });
        toggle.classList.toggle('active',!!activeMore);
        toggle.setAttribute('aria-expanded',String(expandedGenres));
        toggle.replaceChildren(expandedGenres?'收起':activeMore||'更多',icon(expandedGenres?'chevron-up':'chevron-down'));
      }
      update();return bar;
    }
    function render() {
      deps.navigation?.schedule();
      const title=el('div','of-watch-title',el('h1','lh-title','本地观看'));
      if (adultEnabled()) {
        const hidden = hideAdult();
        const visibility=button(icon(hidden?'eye-off':'eye'),toggleAdult,'of-link of-visibility');
        visibility.setAttribute('aria-label','隐藏 18+ 短剧');
        visibility.setAttribute('aria-pressed',String(hidden));
        visibility.title=hidden?'已隐藏 18+ 短剧，点击显示':'正在显示 18+ 短剧，点击隐藏';
        title.append(visibility);
      }
      releaseSearch();
      const usage=[books.length+' 部',el('span','of-space-bytes',' · '+bytes(total(books,b=>b.bytes)))];
      const space=accountMode()&&!may('admin')?el('span','of-space',...usage):
        button([...usage,icon('chevron-right')],()=>storage(),'of-link of-space','空间管理');
      const library=actions();
      const controls=actions();
      const tools=el('div','of-tools',actions(title,space),library);
      toolbar.replaceChildren(tools);
      let recommendTrigger, suggestions;
      if (!editing && deps.recommendLocal && books.some(b=>!b.seen)) {
        suggestions=el('div','of-note');
        suggestions.hidden=true;
        suggestions.id='of-local-recommendations';
        suggestions.dataset.tasteRecommendations='true';
        recommendTrigger=button('推荐未看',async()=>{
          if(!suggestions.hidden){suggestions.hidden=true;recommendTrigger.setAttribute('aria-expanded','false');return;}
          suggestions.hidden=false;
          recommendTrigger.setAttribute('aria-expanded','true');
          const epoch=String(Number(suggestions.dataset.epoch||0)+1);
          suggestions.dataset.epoch=epoch;
          suggestions.textContent='正在整理本地推荐…';
          recommendTrigger.disabled=true;
          const scope=version, candidates=[], byKey=new Map();
          for(const b of books) {
            if(b.seen)continue;
            const s=b.present.find(available);
            if(!s)continue;
            const item={source:s.source,id:String(s.seriesId),title:s.seriesName||s.title,tags:tags(s),
              groupId:s.groupId,adult:deps.isAdult(s)};
            byKey.set(item.source+'|'+item.id,s);candidates.push(item);
          }
          try{
            const items=await deps.recommendLocal(candidates);
            if(scope!==version || !visible || !suggestions.isConnected || suggestions.dataset.epoch!==epoch)return;
            suggestions.replaceChildren(...items.slice(0,8).flatMap(item=>{
              const s=byKey.get(item.source+'|'+item.id);
              return s?[button(item.title+(item.reason?' · '+item.reason:''),()=>details(s),'of-link')]:[];
            }));
            if(!suggestions.childElementCount)suggestions.textContent='暂无符合条件的本地推荐';
          }catch(_){if(suggestions.isConnected)suggestions.textContent='暂时无法读取推荐，请重新打开试试';}
          finally{recommendTrigger.disabled=false;}
        },'of-link of-recommend');
        recommendTrigger.setAttribute('aria-expanded','false');
        recommendTrigger.setAttribute('aria-controls',suggestions.id);
      }

      const min=data.settings?.minFreeGB??2;
      if (data.settings?.lowSpaceWarning && data.storage?.free!=null && data.storage.free<min*1024**3)
        toolbar.append(el('p','of-note of-warn','硬盘只剩 '+bytes(data.storage.free)+'，已低于预留空间。'));
      controls.classList.add('of-filters');
      if (editing) {
        library.append(small((query.trim()?'按整剧选择 · ':'')+'已选择 '+ selected.size +' 部'));
        controls.append(link('全选当前结果',()=>{
          filtered.forEach(b=>{ if (canSelect(b)) selected.add(b.id); });render();
        }),button('删除所选',()=>preview(selectedBooks().flatMap(b=>b.seasons),false,null,true),'btn ghost danger'),
          button('完成',()=>{ selected.clear();editing=false;render(); }));
        controls.children[1].disabled = !selected.size;
        controls.classList.add('of-batch');
        toolbar.append(controls);
      } else {
        function sorting() {
          const choices=[['watch','最近观看'],['recent','最近下载'],['count','下载集数'],['large','占用空间'],['title','按剧名']];
          if (query.trim()) choices.unshift(['score','相关度']);
          return select('排列顺序',choices,query.trim()?searchOrder:order,value=>{
            if (query.trim()) searchOrder=value; else order=value;
            shelf();
          });
        }
        let sort=sorting();
        function search(value) {
          const wasSearching=!!query.trim();
          query=value;
          expandedMatches.clear();
          if (wasSearching!==!!query.trim()) {
            searchOrder='score';
            const updated=sorting();
            sort.replaceWith(updated);
            sort=updated;
          }
          shelf();
        }
        if (!localSearch(search)) {
          const input=el('input');
          input.type='search';input.placeholder=window.innerWidth<355?'本地':'搜本地剧名';input.value=query;
          input.name='localSearch';input.autocomplete='off';input.inputMode=input.enterKeyHint='search';
          input.setAttribute('aria-label','搜索本地观看');
          input.oninput=()=>search(input.value);
          const filter=el('form','',input);
          filter.setAttribute('role','search');filter.setAttribute('aria-label','本地片库');
          filter.autocomplete='off';filter.onsubmit=e=>e.preventDefault();
          tools.insertBefore(filter,library);
        }
        const num=books.filter(b=>b.issue).length;
        if(num)controls.append(chip([icon('triangle-alert'),'需处理 '+num+' 部'],()=>{
          if(filters.file==='issue')delete filters.file;else filters.file='issue';
          render();
        },filters.file==='issue','of-link of-attention'));
        const applied=['source','state','file','release'].filter(k=>filters[k]).length;
        controls.append(button([icon('sliders-horizontal'),applied?'筛选 · '+applied:'筛选'],filterPanel,'of-link'));
        if (recommendTrigger) controls.append(recommendTrigger);
        controls.append(el('div','of-sort',icon('chevrons-up-down'),sort));
        if(globalThis.aikanFamily?.child?.())library.append(button('申请观看',requestPanel,'btn ghost of-edit of-ask'));
        if (canRemove()) library.append(button([icon('list-filter'),'批量管理'],()=>{
          // 选择只需要已显示的分季索引。点「删除所选」才由服务端核对实际文件。
          version++;editing=true;render();
        },'btn ghost of-edit'));
        const density=iconButton('grid-3x3','切换海报密度',()=>{
          const compact=grid.classList.toggle('compact');
          document.getElementById(compact?'viewCompact':'viewLarge')?.click();
          density.setAttribute('aria-pressed',String(compact));
          density.replaceChildren(icon(compact?'layout-grid':'grid-3x3'));
        });
        const layout=document.getElementById('grid');
        if(layout)grid.classList.toggle('compact',layout.classList.contains('compact'));
        density.setAttribute('aria-pressed',String(grid.classList.contains('compact')));
        library.append(density,iconButton('refresh-cw','刷新本地列表',refresh));
        toolbar.append(el('div','of-refine',genres(),controls));
        if (suggestions) toolbar.append(suggestions);
      }
      shelf();
      if (grid.parentNode!==root) root.replaceChildren(toolbar,grid);
    }
    function requestPanel(){
      if(!globalThis.aikanFamily?.child?.())return;
      const owner=deps.viewer(),form=el('form','of-request'),title=el('input','input'),season=el('input','input');
      const list=el('div','of-request-list'),submit=el('button','btn','提交申请');
      title.required=true;title.maxLength=80;title.placeholder='输入想看的剧名';title.autocomplete='off';
      season.required=true;season.type='number';season.inputMode='numeric';season.min='1';season.max='999';season.value='1';
      form.append(el('label','','短剧名称',title),el('label','','季号',season),submit);
      panel('申请观看',note('家长同意后，这一季会出现在本地观看里。'),form,list);
      const here=currentPanel,active=()=>currentPanel===here&&dialog.open&&deps.viewer()===owner&&globalThis.aikanFamily?.child?.();
      const labels={pending:'等待家长确认',approved:'家长已同意',rejected:'家长未同意',withdrawn:'已撤回'};
      async function send(data){
        if(!active()||form.inert)return;
        form.inert=list.inert=true;
        feedback.textContent=data?'正在提交…':'正在读取申请…';
        try{
          const result=data?await deps.postJson('/api/me/requests',data):await deps.getJson('/api/me/requests');
          if(!active())return;
          if(data?.action==='ask'){form.reset();season.value='1';}
          feedback.textContent=data?.action==='ask'?'申请已发给家长。':'';
          list.replaceChildren();
          if(result.items.length)list.append(el('h3','','我的申请'));
          for(const r of result.items){
            const date=new Date(r.at).toLocaleDateString('zh-CN',{timeZone:'Asia/Shanghai'});
            const withdraw=r.state==='pending'?link('撤回',()=>send({action:'withdraw',id:r.id})):null;
            list.append(line(r.title+' · 第 '+r.season+' 季',labels[r.state]+' · '+date,withdraw));
          }
          const ids=result.items.filter(r=>r.resolved&&!r.acknowledged).map(r=>r.id);
          if(ids.length&&active())await deps.postJson('/api/me/requests',{action:'ack',ids});
          if(active())deps.noticeChanged?.();
        }catch(e){
          if(active())feedback.textContent=e.message||'暂时无法读取申请，请重试。';
        }finally{form.inert=list.inert=false;}
      }
      form.onsubmit=e=>{e.preventDefault();if(title.value.trim())send({action:'ask',title:title.value.trim(),season:season.valueAsNumber});
        else{title.focus();feedback.textContent='请填写短剧名称。';}};
      send();
    }
    function filterPanel() {
      const pending={...filters};
      function field(title,key,pairs) {
        const group=el('div','of-options');
        group.setAttribute('role','group');group.setAttribute('aria-label',title);
        for(const [value,label] of [['','全部'],...pairs]) {
          const option=chip(label,()=>{
            if(value)pending[key]=value;else delete pending[key];
            for(const item of group.children)item.setAttribute('aria-pressed',String(item===option));
          },(pending[key]||'')===value);
          group.append(option);
        }
        return el('section','of-filtergroup',el('h3','',title),group);
      }
      panel('筛选本地观看',
        field('观看状态','state',[['seen','看过'],['unseen','未看'],['fav','已收藏'],...(may('subscribe')?[['sub','已订阅']]:[])]),
        data.canManage && field('新季状态','release',[['soon','待上线'],['live','新季已上线']]),
        field('本地文件','file',[['issue','需处理'],['wait','等待更新'],['gap','有缺集'],['complete','已下齐'],['keep','已保护'],['better','可升级'],['merged','已合并']]),
        field('来源','source',[...new Map(books.flatMap(b=>b.seasons.map(s=>[s.source, sourceTitle(s)])))]),
        actions(button('清除筛选',()=>{filters={};closePanel();render();}),
          button('应用筛选',()=>{filters=pending;closePanel();render();},'btn')));
    }
    // 仍用原 concern 保护清理。非人工事项只从展示筛选中分离。
    function needsAction(s){return s.triage?s.triage.kind==='action':!!concern(s);}
    function concern(s){
      if(s.orderPending)return ['待核对顺序','files'];
      if(s.downloadPaused)return ['下载已暂停','check'];
      if(s.sourceReport)return ['来源待核对','check'];
      if(s.availability==='delisted')return ['来源已下架','files'];
      if(s.unavailable||s.episodes.some(ep=>ep.status==='unavailable'))return ['片源暂缺','check'];
      if(gapCount(s))return ['查缺 '+gapCount(s),'check'];
      if(s.mediaState==='failed'||s.mediaState==='pending')return ['资料待补','files'];
      if(availability[s.availability]&&!['available','restored'].includes(s.availability))return [availability[s.availability],'files'];
    }
    function canSelect(book) {
      return !book.keep && book.seasons.some(available) && book.seasons.every(s=>writable(s)&&!s.active&&!s.archiveProtection);
    }
    function shelfMatch(b,search) {
      // 只在已通过可见性检查的可播放季中定位。明确指定季时，海报、播放和详情共用这一季。
      const candidates=search.season ? b.present.filter(s=>s.season===search.season &&
        (!filters.source || filters.source===s.source) && (!filters.tag || tags(s).includes(filters.tag))) : b.present;
      if (!candidates.length) return;
      const target=search.season?candidates[0]:b.recent;
      const hit=TitleSearch.match(search,{title:b.title,season:target.season,tags:candidates.flatMap(tags)});
      if (hit?.kind==='main') return {...hit,target};
      // 分季可能有独立副标题。只显示真正命中的季名，避免把高亮位置套在整剧名上。
      for (const s of candidates) {
        if (!s.title || s.title===b.title) continue;
        const alias=TitleSearch.match(search,{title:s.title,season:s.season});
        if (alias?.kind==='main') return {...alias,target:s,title:s.title};
      }
      return hit && {...hit,target};
    }
    function shelf() {
      const search=query.trim()?TitleSearch.compile(query):null;
      const hits=new Map();
      const results = books.filter(b=>{
        if (filters.source && !b.seasons.some(s=>s.source===filters.source)) return false;
        if (filters.release && !b.upcoming.some(item=>matchesRelease(item,filters.release))) return false;
        if (filters.tag && !b.seasons.some(s=>tags(s).includes(filters.tag))) return false;
        if (filters.state && !({seen:b.seen,unseen:!b.seen,fav:b.seasons.some(stars),sub:b.seasons.some(s=>s.subscribed)}[filters.state])) return false;
        if(filters.file==='wait'&&!b.seasons.some(s=>s.triage?.kind==='wait'))return false;
        if(filters.file==='issue'&&!b.issue || filters.file==='keep'&&!b.keep || filters.file==='gap'&&!b.gaps)return false;
        if(filters.file==='complete'&&!b.seasons.every(s=>s.total && !s.orderPending &&
          playableCount(s)===shownTotal(s)&&!['disputed','gap'].includes(s.facts?.reason)))return false;
        if(filters.file==='merged'&&!b.seasons.some(s=>!!s.merged))return false;
        if(filters.file==='better'&&!b.seasons.some(s=>s.summary?s.upgradeable:s.episodes.some(ep=>ep.better&&ready(ep))))return false;
        if (!search) return true;
        const hit=shelfMatch(b,search);
        if (hit) hits.set(b.id,hit);
        return !!hit;
      });
      const by=search?searchOrder:order;
      results.sort((a,b)=>{
        if (by==='title') return a.title.localeCompare(b.title,'zh-CN');
        if (by==='large') return b.bytes-a.bytes;
        if (by==='count') return b.count-a.count;
        if (by==='watch') return (!search&&b.pinnedAt-a.pinnedAt) || b.seen-a.seen || b.last-a.last;
        const rank=by==='score'?hits.get(b.id).score-hits.get(a.id).score:0;
        return rank || b.last-a.last;
      });
      const group=kind=>results.filter(b=>hits.get(b.id).kind===kind);
      // 批量操作始终只处理主列表。可展开的近似匹配不参与全选。
      filtered=search?group('main'):results;
      grid.querySelectorAll('.of-related').forEach(node=>node.remove());
      // 先移除不再可见的卡片，再按顺序插入。未改变相对顺序的海报不离开文档。
      const visibleIds = new Set(filtered.map(b=>b.id));
      for (const [id,card] of cards) if (!visibleIds.has(id)) card.node.remove();
      grid.querySelector('.of-empty')?.remove();
      let cursor = grid.firstChild;
      for (const b of filtered) {
        const node = bookCard(b,hits.get(b.id));
        if (node!==cursor) grid.insertBefore(node,cursor);
        cursor=node.nextSibling;
      }
      if (!filtered.length) grid.append(el('div','of-empty',books.length?'没有匹配的本地短剧':'暂无可播放的本地短剧',
        books.length&&!editing&&button('清除筛选',()=>{query='';filters={};expandedMatches.clear();render();})));
      if (!search || editing) return;
      for (const [kind,label] of [['similar','相似剧名'],['topic','相关题材']]) {
        const rows=group(kind);
        if (!rows.length) continue;
        const list=el('div',grid.classList.contains('compact')?'grid compact':'grid');
        const fold=el('details','of-related',el('summary','',label,small(rows.length+' 部'),icon('chevron-down')),list);
        const fill=()=>{if (!list.childElementCount) for (const b of rows) list.append(bookCard(b,hits.get(b.id)));};
        if (expandedMatches.has(kind)) { fold.open=true; fill(); }
        fold.ontoggle=()=>{
          if (!fold.isConnected) return;
          if (fold.open) { expandedMatches.add(kind); fill(); }
          else expandedMatches.delete(kind);
        };
        grid.append(fold);
      }
    }
    // 只为实际展示过的季保留海报。混合来源切换续播季时可复用各自的图。
    function cardPoster(card,s) {
      const key=seasonKey(s);
      const signature=JSON.stringify([s.cover,s.remoteCover,s.title||s.seriesName,s.tags]);
      const cached=card.images.get(key);
      if (cached?.signature===signature) return cached.img;
      const img=poster(s,'of-poster',cached?.img);
      if(cached?.img===img){cached.signature=signature;return img;}
      const image={img,signature};
      img.addEventListener('error',()=>{image.failed=true;},{once:true});
      card.images.set(key,image);
      return img;
    }
    // 末字、句末标点、异常标记和图钉始终作为一个整体换行，沿用搜索高亮的 UTF-16 下标。
    const titleSegments=typeof Intl.Segmenter==='function'?new Intl.Segmenter('zh'):null;
    function cardTitle(name,title,ranges,badge,pinned){
      if(!badge&&!pinned){
        if(ranges)TitleSearch.highlight(name,title,ranges);
        else name.textContent=title;
        return;
      }
      const stem=title.replace(/[\p{P}\s]{1,2}$/u,'')||title;
      const start=titleSegments?.segment(stem).containing?.(stem.length-1)?.index ??
        stem.replace(/.\p{M}*$/u,'').length;
      const tail=el('span','of-name-end');
      if(ranges){
        TitleSearch.highlight(name,title.slice(0,start),ranges.map(([l,r])=>[l,Math.min(r,start)]));
        TitleSearch.highlight(tail,title.slice(start),ranges.map(([l,r])=>[Math.max(0,l-start),r-start]));
      }else{
        name.textContent=title.slice(0,start);
        tail.textContent=title.slice(start);
      }
      if(badge)tail.append(badge);
      if(pinned){
        const mark=el('span','of-pin-mark',pinIcon());
        mark.setAttribute('role','img');
        mark.setAttribute('aria-label','已置顶');
        tail.append(mark);
      }
      name.append(tail);
    }
    // 仅在同一账号内，用读请求发起之后的保存回执纠正旧快照。下一次刷新仍以服务器为准。
    function syncPin(s,started) {
      const saved=pinChanges.get(pinKey(groupKey(s)));
      if(saved&&saved.version>started)s.pinnedAt=saved.at;
    }
    function pinButton(book,previous) {
      const btn=previous||button([pinIcon(),el('span')],null,'btn ghost of-pin');
      const pinned=!!book.pinnedAt,busy=pendingPins.has(pinKey(book.id));
      btn.title=pinned?'取消置顶':'置顶到本地观看';
      btn.lastChild.textContent=pinned?'取消置顶':'置顶';
      btn.setAttribute('aria-pressed',String(pinned));
      btn.setAttribute('aria-busy',String(busy));
      btn.setAttribute('aria-disabled',String(busy));
      btn.onclick=()=>togglePin(book.id,btn);
      return btn;
    }
    async function togglePin(id,btn) {
      const book=books.find(b=>b.id===id),s=book?.present.find(available),key=pinKey(id);
      if(!s||!canPin()||!btn.isConnected||editing||pendingPins.has(key))return;
      const owner=shelfOwner,pinned=!book.pinnedAt,adult=!hideAdult();
      // 切出再返回时，上一页已提交的请求可能仍在等待。不得重复提交或更新别人的卡片。
      const current=()=>visible&&owner===deps.viewer?.()&&may('offline');
      pendingPins.add(key);
      pinButton(book,btn);
      let saved;
      try {
        const result=await deps.postJson('/api/offline/pin',{...keyBody(s),groupId:s.groupId||'',pinned,adult},
          {timeoutMs:10000});
        if(!current())return;
        if(!result?.ok||!(pinned?pinTime(result):result.pinnedAt===0))throw new Error('未能确认置顶状态，请刷新后重试');
        saved=pinTime(result);
        pinChanges.set(key,{version:++pinVersion,at:saved});
        if(owner!==shelfOwner)return;
        for(const item of allSeasons)if(groupKey(item)===id)item.pinnedAt=saved;
      } catch(error) {
        if(current()&&btn.isConnected&&adult===!hideAdult())deps.toast(error.message||'置顶状态保存失败');
      } finally {
        pendingPins.delete(key);
      }
      const latest=current()&&books.find(b=>b.id===id);
      if(!latest)return;
      if(saved!==undefined)latest.pinnedAt=saved;
      const control=view?.season&&groupKey(view.season)===id&&root.querySelector('.of-media .of-pin');
      if(control)pinButton(latest,control);
      if(saved!==undefined&&!view&&!editing)shelf();
    }
    function bookCard(b,hit) {
      const s=hit?.target || b.recent, {ep,pos,continuing}=next(s);
      const seasonLabel = b.seasons.length>1||s.season>1?'第'+s.season+'季':'';
      const actionLabel = ep===s.merged?'播放长视频':online(s,ep)?'在线播放':pos||continuing?'续看第 '+watchNumber(s,ep)+' 集':'开始播放';
      const text = [seasonLabel,actionLabel].filter(Boolean).join(' · ');
      const mark = selected.has(b.id);
      const choose = () => { if (mark) selected.delete(b.id); else selected.add(b.id); render(); };
      const label = editing?el('span','of-pick',mark&&icon('check')):el('span','of-cover-label',icon('play'),el('span','of-play-caption',seasonLabel&&el('span','',seasonLabel),el('span','',actionLabel)));
      let card=cards.get(b.id);
      if (!card) {
        const cover=button([],null,'of-link of-cover');
        const name=button('',null,'of-link of-name'), foot=actions();
        const node=el('article','',cover,el('div','of-item-title',name),foot);
        card={node,cover,name,foot,images:new Map()};
        cards.set(b.id,card);
      }
      const {cover,node,name,foot}=card;
      window.AikanTV?.identify(node,b.id);
      const img=cardPoster(card,s);
      if (cover.firstChild!==img) cover.replaceChildren(img,label);
      else cover.children[1].replaceWith(label);
      cover.onclick=editing?choose:()=>next(s).needsChoice?details(s,'check'):play(s,ep,pos);
      const title=hit?.title || b.title;
      cover.title=title+' '+(editing?'选择':text);
      cover.setAttribute('aria-label',cover.title);
      if (editing) cover.setAttribute('aria-pressed',String(mark));
      else cover.removeAttribute('aria-pressed');
      name.onclick=editing?choose:()=>details(s);
      name.disabled=cover.disabled=editing&&!canSelect(b);
      // 总数按当前可见分季汇总。保留缺集提示，合并片不重复计入。
      const known=b.seasons.every(v=>shownTotal(v)>0);
      const episodes=known?total(b.seasons,shownTotal):b.count;
      const countText=episodes?episodes+' 集':'长视频';
      const stats=el('span','of-muted of-facts',el('span','',b.seasons.length+' 季'),el('span','of-count',countText));
      foot.title=[b.seasons.length+' 季',countText,bytes(b.bytes),sourceTitle(s)].join(' · ');
      node.querySelector('.of-flag')?.remove();
      cover.querySelector('.of-track')?.remove();
      if(!editing&&pos&&ep?.number&&historyOf(s)?.dur>0){
        const progress=el('i');
        progress.style.width=Math.min(100,100*pos/historyOf(s).dur)+'%';
        cover.append(el('span','of-track',progress));
      }
      foot.replaceChildren(stats);
      if((pos||continuing)&&ep?.number){
        foot.append(el('span','of-muted of-continue','续看 '+seasonLabel+'第'+watchNumber(s,ep)+'集'));
      }else if((hit && TitleSearch.compile(query).season) || (b.seasons.length===1 && s.season>1)){
        foot.append(small(seasonName(s)));
      }
      if (s.recovered && !editing) foot.append(small('已恢复 · 只读'));
      if (editing && !canSelect(b)) foot.append(small(b.keep?'已保护':'使用中或只读'));
      // 续看和附加说明共享第二行，首行只放季集数。
      if(foot.childElementCount>2)foot.append(el('div','of-extra',...Array.from(foot.children).slice(1)));
      let badge;
      if(b.issue&&!editing){
        badge=el('span','of-badge',icon('triangle-alert'));
        badge.setAttribute('role','img');
        badge.setAttribute('aria-label','有待检查事项');
      }else if(b.keep&&!s.recovered&&!s.external&&!editing){
        node.append(el('span','of-flag','已保护'));
      }
      cardTitle(name,title,hit?.ranges,badge,!editing&&b.pinnedAt>0);
      if (!editing)seasonSignal(name,b);
      b.node=node;
      return node;
    }
    function seasonSignal(name,b){
      name.querySelector('.of-season-signal')?.remove();
      const item=b.upcoming.find(v=>matchesRelease(v,filters.release||'live')) ||
        b.upcoming.find(v=>matchesRelease(v,'soon'));
      if(!item)return;
      const pill=el('span','of-season-signal'+(item.available?' is-live':''),item.available?'新季':'待上线');
      pill.title=[seasonName(item),item.stale?'上次记录':'',item.releaseText||'上线时间未公布'].filter(Boolean).join(' · ');
      name.prepend(pill);
    }

    // 快照重拉后再渲染，不把尚未通过校验的文件当作已下载。
    async function submit(action, payload, done, readOnly = false) {
      if (lock) { message('上一项操作还在处理'); return; }
      const session = page, origin = currentPanel, originalView = view;
      const archivePanel = ['archive','posterapply','fieldsapply'].includes(action);
      const stillHere = () => session===page && visible && currentPanel===origin && (dialog.open || (!archivePanel && !!view));
      lock=true; message('正在处理…');
      try {
        const fileCheck=action==='confirm'||(action==='preview'&&payload.removeSeasonFiles);
        let result = await deps.postJson('/api/offline/'+action,payload,{timeoutMs:fileCheck?900000:120000});
        if (session!==page) return;
        if (result.jobId) {
          const id = result.jobId;
          do {
            result = await deps.getJson('/api/offline/job',{id});
            if (session!==page) return;
            if (result.status==='failed') throw new Error(result.message || '检查失败');
            if (result.status==='done') break;
            if (result.status!=='running') throw new Error('未知任务状态');
            if (stillHere()) {
              const label = {merge:'正在核对本地分集',backfill:'正在补档',archive:'正在补档',rebuild:'正在重建索引',check:'正在检查'}[action] || '正在扫描';
              message(label+(result.total?' '+result.done+' / '+result.total:'')+'，关闭后继续');
            }
            await new Promise(resolve=>setTimeout(resolve,1300));
          } while (session===page);
          if (session!==page) return;
        }
        if (archivePanel) {
          // 只重读本季，不让全库扫描占用确认时间。旧响应不能跳回原季或打断新弹窗。
          if (view!==originalView || (!stillHere() && dialog.open)) return;
          if (!await loadSeason(originalView.season,after=>{
            details(after,'files',originalView.start,null,false,true);
            if(!dialog.open)currentPanel=view;
            return true;
          })) return;
        } else if (!readOnly && !await refresh(!!stillHere(),
          originalView?.kind==='storage'||action==='confirm'&&!originalView&&!view)) return;
        if (stillHere()) {
          if (archivePanel) feedback.textContent='';
          done(result);
          if (!readOnly && !archivePanel) message(result.message || '操作已完成');
        } else if (visible && !dialog.open && !readOnly) deps.toast(result.message || '操作已完成');
      } catch (error) {
        if(action==='preview'&&payload.removeSeasonFiles&&stillHere())removalError(error);
        else if(action==='confirm'&&stillHere())panel('清理未完成',note(error.message||'请重新核对清理范围。'),button('关闭',closePanel,'of-link of-full'));
        else if (session===page && (!archivePanel || stillHere())) message(error.message || '操作失败');
      } finally {
        if (session===page) lock=false;
      }
    }
    function perform(s, tab, action, payload={}) {
      submit(action,{...keyBody(s),...payload},()=>{
        const after = lookup(seasonKey(s));
        if (after) details(after,tab);
        else showList();
      });
    }
    function budgetAsk(s,operation,episodes,title,text,label,go,cancel){
      const budget=note('');
      budget.setAttribute('role','status');
      panel(title,note(text),fileHint(s)&&small(fileHint(s)),budget,button(label,go,'btn of-full'),button('返回',cancel,'of-link of-full'));
      globalThis.StorageBudget?.preview(budget,deps.postJson,{source:s.source,id:String(s.seriesId),
        ids:episodes.map(e=>String(e.id)),operation,quality:s.source==='hongguo'?'best':'auto'});
    }
    function ask(title, text, label, go, cancel, danger=false) {
      panel(title,note(text),button(label,go,(danger?'btn ghost danger':'btn')+' of-full'),
        button('返回',cancel,'of-link of-full'));
    }
    const availability = {
      restricted:'访问受限', conflict:'分集编号冲突',
      network:'网络异常', unavailable:'片单暂不可用', partial:'部分片源暂缺',
      missing:'来源未返回本剧', suspected:'疑似下架', delisted:'来源已下架',
      restored:'已恢复上架', available:'可用'
    };
    function archiveInfo(s) {
      if(s.seasonFilesRemoved)return '本季资料已清理';
      const state = s.recovered ? '从本地恢复 · 只读' : s.archive ?
        (s.archiveComplete?'完整档案':'已保存，待核实完整性') : '待补齐';
      const art = s.localPoster ? '本地海报' : '缺少本地海报';
      return [state,art].join(' · ');
    }
    function archiveView(s) {
      const people = values => (Array.isArray(values) ? values : [])
        .map(v=>typeof v==='string'?v:v?.name).filter(Boolean).join('、');
      const verified = new Date(s.lastVerifiedAt);
      const rows = [
        ['档案状态',archiveInfo(s)],
        ['来源',sourceTitle(s)+(s.recovered?(s.archiveSource?' · '+s.archiveSource:''): ' · '+(sourceNotice(s)?.title||availability[s.availability]||'尚未核验'))],
        ['上次核验',s.lastVerifiedAt && Number.isFinite(verified.getTime()) && verified.toLocaleString('zh-CN',{hour12:false})],
        ['本季集数',playableCount(s)+' 集可播放'+(shownTotal(s)?' · 共 '+shownTotal(s)+' 集':'')],
        ['年份',s.year],['评分',Number(s.score)>0 && s.score],['题材',people(s.tags)],
        ['导演',people(s.directors)],['演员',people(s.actors)],['本季简介',s.desc]
      ];
      panel('本季档案',el('h3','',caption(s)),el('dl','of-archive',...rows.filter(([,v])=>v)
        .flatMap(([label,value])=>[el('dt','',label),el('dd','',String(value))])),
        button('返回文件管理',()=>details(s,'files'),'btn ghost of-full'));
    }
    function archiveResult(s,report,stats,back) {
      const {poster,fields}=report;
      const comparePoster=poster?.state==='review';
      const compareFields=Array.isArray(fields?.changes)&&fields.changes.length;
      const review=el('div','of-archive-review',el('h3','',caption(s)));
      if(poster?.message&&!comparePoster)review.append(note(poster.message));
      if(report.problems?.length||report.failed||report.skipped||report.conflicts)review.append(note(report.problems?.[0]?.reason||'本季补档未完成，请稍后重试。'));
      const pending=new Set();
      const retry=()=>archiveAction('archive',lookup(seasonKey(s))||s);
      const returnButton=button('返回文件管理',back,'btn ghost of-full');
      panel('本季补档结果',review,comparePoster||compareFields?
        el('details','of-review-stats',el('summary','','补档统计'),stats):stats,
        poster?.state==='unavailable'&&button('重新补齐',retry,'btn of-full'),returnButton);
      const origin=currentPanel;
      const active=()=>visible&&dialog.open&&currentPanel===origin;
      origin.dispose=()=>{
        for(const entry of pending)clearTimeout(entry.timer);
        review.replaceChildren();
      };
      // 海报和文字分别确认，只提交本次预览的令牌。关闭、保留、过期均不写入。
      function choice(proposal,action,title,content,applyLabel,keepLabel,validate,select) {
        const hint=note('正在核对…');
        hint.setAttribute('role','status');
        const apply=button(applyLabel,accept,'btn');
        const keep=button(keepLabel,()=>finish(keepLabel));
        const group=el('section','of-review-choice',el('h3','',title),content,hint,
          el('div','of-review-actions',keep,apply));
        review.append(group);
        const entry={};
        pending.add(entry);
        const current=()=>active()&&pending.has(entry);
        const deadline=proposal.expiresAt??Date.now()+120000;
        const expired=()=>!Number.isFinite(deadline)||Date.now()>=deadline;
        const disable=text=>{
          if(!current())return;
          apply.disabled=true;
          hint.textContent=text;
        };
        const expire=()=>disable('预览已失效，请返回文件管理重新补齐。');
        function finish(text) {
          if(!current())return;
          clearTimeout(entry.timer);
          pending.delete(entry);
          group.replaceChildren(el('h3','',title),note(text));
        }
        async function accept() {
          if(!current()||apply.disabled)return;
          if(lock)return message('上一项操作还在处理');
          if(expired())return expire();
          const selected=select?.();
          if(selected&&!selected.length){hint.textContent='请勾选要更新的字段，或选择保留原资料。';return;}
          clearTimeout(entry.timer);
          apply.disabled=keep.disabled=true;
          hint.textContent='正在保存…';
          await submit(action,{...keyBody(s),token:proposal.token,...(selected&&selected.length!==proposal.changes.length&&{selected})},result=>finish(result.message||'已更新'));
          if(current()){
            keep.disabled=false;
            disable('未能确认保存结果，请返回文件管理重新核对。');
          }
        }
        apply.disabled=true;
        Promise.resolve().then(validate).then(()=>{
          if(!current())return;
          if(!proposal.token||expired())return expire();
          entry.timer=setTimeout(expire,deadline-Date.now());
          hint.textContent='预览 2 分钟内有效，关闭即保留未确认的内容。';
          apply.disabled=false;
        }).catch(err=>disable(err.message));
      }
      if(comparePoster){
        const images=[];
        const figure=(title,src)=>{
          const img=el('img');
          img.alt=title;
          if(typeof src==='string'&&src.startsWith('data:image/jpeg;base64,'))img.src=src;
          images.push(img);
          return el('figure','',img,el('figcaption','',title));
        };
        const range=poster.includesSeries?'本季和整剧':'本季';
        const pictures=el('div','of-review-pictures',figure('当前海报',poster.current),figure('平台海报',poster.candidate));
        choice(poster,'posterapply','海报有变化',el('div','',pictures,
          note('仅更换'+range+'的 '+poster.count+' 个海报文件，保留视频和档案。')),'确认更换','保留原图',async()=>{
          try{await Promise.all(images.map(img=>img.decode()));}
          catch{throw new Error('海报无法显示，请返回文件管理重新补齐。');}
          if(poster.unchanged||poster.current===poster.candidate)throw new Error('两张海报相同，无需更换。');
        });
      }
      if(compareFields){
        const value=v=>Array.isArray(v)?v.map(value).join('、')||'未填写':String(v?.name??v??'')||'未填写';
        const options=[];
        const changes=fields.changes.map(({label,field,before,after})=>{
          const input=Object.assign(el('input'),{type:'checkbox',checked:true,value:field});
          options.push(input);
          return el('div','of-review-field',
            el('label','af-select',input,el('strong','',label||field)),el('dl','of-archive',el('dt','','当前'),el('dd','',value(before)),
              el('dt','','平台'),el('dd','',value(after))));
        });
        choice(fields,'fieldsapply','资料有变化',el('div','',note('只更新勾选的字段，未勾选的保留本地值。'),...changes),
          '确认更新资料','保留原资料',undefined,()=>options.filter(x=>x.checked).map(x=>x.value));
      }
    }
    function fieldEditor(s){
      if(lock)return message('上一项操作还在处理');
      const root=el('div','af-editor'),viewer=deps.viewer?.();
      panel('编辑资料',root);
      const origin=currentPanel;
      const active=()=>visible&&dialog.open&&currentPanel===origin&&deps.viewer?.()===viewer;
      origin.dispose=window.AikanFieldEditor({root,active,season:s.season,
        scroll:()=>{dialog.scrollTop=0;feedback.textContent='';},
        read:payload=>deps.postJson('/api/offline/fieldeditor',{...keyBody(s),...payload},{timeoutMs:60000}),
        apply:payload=>submit('fieldeditor',{...keyBody(s),...payload},result=>{
          if(!active())return;
          const current=lookup(seasonKey(s));
          closePanel();
          if(current)details(current,'files');
          message(result.message);
        })});
    }
    function archiveAction(action,s) {
      if(lock)return message('上一项操作还在处理');
      const back=()=>s?details(lookup(seasonKey(s))||s,'files'):storage();
      const rebuild=action==='rebuild';
      const label=rebuild?'重建媒体索引':s?'补齐本季档案':'补齐本地档案';
      const help=rebuild?'扫描下载目录内的档案和媒体文件，将找回的剧集加入只读索引。保留已有记录和视频，冲突项跳过。':
        '检查已下载的各季，只补缺失的档案、海报和 NFO，可能联网取回资料或从本地视频提取封面，不重新下载视频。';
      function run(){
        panel(label,note(s?'正在补齐缺项并核对平台资料。已识别的截图会自动换回平台海报，其他变化由你确认。':'任务正在提交，关闭后会在后台继续。'));
        const pending=currentPanel;
        submit(action,s?keyBody(s):{},result=>{
          // 结果面板关闭后应看到补档后的数据，关闭按钮和返回按钮保持一致。
          const report=result.report || {};
          const fields=[
            ['seasons','季度'],['episodes','分集'],['archives','本地档案'],['posters','有可用海报的季数'],
            ['addedPosters','新增海报'],['keptPosters','保留海报'],
            ['verified','已核对来源'],['complete','可离线合并'],['generated','视频取帧'],['nfo','NFO'],['skipped','跳过'],['conflicts','冲突'],['failed','失败']
          ].filter(([key])=>report[key]!=null);
          const stats=el('dl','of-archive',...fields.flatMap(([key,name])=>[
            el('dt','',name),el('dd',(report[key]>0&&['failed','conflicts'].includes(key))?'of-warn':'',String(report[key]))
          ]));
          if(s)return archiveResult(lookup(seasonKey(s))||s,report,stats,back);
          back();
          panel(label,stats,button('返回空间管理',back,'btn ghost of-full'));
        }).then(()=>{
          if(s&&dialog.open&&currentPanel===pending)body.replaceChildren(
            note('暂时无法确认本季补档结果。'),button('重新补齐',run,'btn of-full'),
            button('返回文件管理',back,'btn ghost of-full'));
        });
      }
      if(s)return run();
      ask(label,help,rebuild?'确认重建':'确认补齐',run,back);
    }
    function fitSynopsis(plot) {
      if(!plot.isConnected || plot.classList.contains('of-expanded'))return;
      const toggle=plot.nextElementSibling;
      const hide=plot.scrollHeight<=plot.clientHeight+1;
      if(toggle.hidden!==hide)toggle.hidden=hide;
    }
    const plotObserver=typeof ResizeObserver==='function' ?
      new ResizeObserver(entries=>requestAnimationFrame(()=>entries.forEach(e=>fitSynopsis(e.target)))) : null;
    function synopsis(s) {
      const text=(s.desc||'').trim();
      if(!text)return small('暂无本季简介');
      const plot=el('p','of-plot',text);
      plot.id='ofSeasonPlot';
      plot.setAttribute('aria-label',seasonName(s)+'简介');
      const toggle=link('展开',()=>{
        const expanded=plot.classList.toggle('of-expanded');
        toggle.setAttribute('aria-expanded',String(expanded));
        toggle.textContent=expanded?'收起':'展开';
      });
      toggle.setAttribute('aria-controls',plot.id);
      toggle.setAttribute('aria-expanded','false');
      toggle.hidden=true;
      if(plotObserver){plotObserver.disconnect();plotObserver.observe(plot);}
      else requestAnimationFrame(()=>fitSynopsis(plot));
      return el('div','of-synopsis',plot,toggle);
    }
    function media(s) {
      const {ep,pos}=next(s);
      const playLabel=ep===s.merged?'播放长视频':(online(s,ep)?'在线':'')+(pos?'续看':'播放')+'第 '+watchNumber(s,ep)+' 集';
      const count=playableCount(s);
      const num=count+(shownTotal(s)?' / '+shownTotal(s):'')+' 集';
      const cover=poster(s), backdrop=el('div','d-backdrop');
      cover.loading='eager';
      cover.addEventListener('load',()=>{backdrop.style.backgroundImage='url("'+cover.src.replace(/"/g,'%22')+'")';});
      const fav=button([icon(stars(s)?'bookmark-check':'bookmark'),stars(s)?'已收藏':'收藏'],async()=>{
        await deps.toggleFav({source:s.source,id:s.seriesId,title:s.title,cover:s.cover,adult:!!isAdult(s)});
        fav.replaceChildren(icon(stars(s)?'bookmark-check':'bookmark'),stars(s)?'已收藏':'收藏');
      });
      const list=[...new Set(tags(s))];
      const labels=el('div','of-tags',...list.slice(0,5).map(t=>el('span','dtag',t)));
      if(list.length>5){
        const more=link('+'+(list.length-5),()=>{
          const open=more.getAttribute('aria-expanded')==='false';
          more.setAttribute('aria-expanded',String(open));
          more.textContent=open?'收起':'+'+(list.length-5);
          for(const t of labels.querySelectorAll('.of-tag-extra'))t.hidden=!open;
        });
        more.setAttribute('aria-expanded','false');
        for(const t of list.slice(5)){
          const label=el('span','dtag of-tag-extra',t);
          label.hidden=true;
          labels.append(label);
        }
        labels.append(more);
      }
      const title=el('div','of-media-title',
        small([sourceTitle(s),seasonName(s)].join(' · ')),
        el('h1','',s.seriesName || s.title),
        el('div','of-note of-facts',el('span','','本地可播 '+num),el('span','',bytes(s.bytes))),
        list.length && labels);
      const plays=el('div','of-play-row',
        ep&&button([icon('play'),next(s).needsChoice?'选择分集':playLabel],()=>next(s).needsChoice?details(s,'check'):play(s,ep,pos),'btn'),
        ep!==s.merged && s.merged?.file && button('长视频',()=>play(s,s.merged)));
      const extra=el('div','of-media-extra',synopsis(s),
        actions(plays.childElementCount&&plays,
          !s.external && !s.recovered && may('personal') && deps.toggleFav && fav,
          !s.external && !s.recovered && deps.subscriptionButton?.(s),
          canPin()&&pinButton(shelfBook(s)),
          personalLibrary() && !s.external && !s.recovered && available(s) &&
            button('移出本季',()=>unlistSeason(s),'btn ghost of-unlist','从我的本地观看移出本季')));
      return el('div','of-media detail-hero',backdrop,el('div','d-shade'),cover,title,extra);
    }
    function unlistSeason(s){
      const owner=deps.viewer?.();
      if(!owner||!personalLibrary()||view?.season!==s)return;
      ask('从我的本地观看移出本季？',caption(s)+'。只从当前账号隐藏本季，不删除视频，不影响其他季或其他账号。'+
        (may('subscribe')?'订阅保留，再次下载或订阅可重新加入。':'再次下载可重新加入。'),
        '移出本季',()=>{
          if(owner!==deps.viewer?.()||view?.season!==s||!personalLibrary())return closePanel();
          submit('unlist',{source:s.source,id:String(s.seriesId)},showList);
        },closePanel);
    }
    // 平台的目录和磁盘上的文件分别核对。目录数量差异无法推导具体缺集。
    function sourceNotice(s){
      const advice={
        partial:'平台目录信息不完整，尚未确认具体缺集编号。',
        network:'上次连接平台失败，无法核实最新目录。请在网络恢复后重试。',
        unavailable:'暂时无法读取分集目录，请稍后重试。',
        restricted:'平台限制了在线访问，暂时无法补齐受限分集。',
        missing:'上次查询没有找到本剧，请稍后重新核对目录。',
        suspected:'多次查询未找到本剧，请等待平台恢复或重新上架。',
        delisted:'来源已下架，当前无法从该来源补集。本地文件会保留。',
        conflict:'平台集号有冲突，暂不自动补集。如需核对文件顺序，请进入文件管理。'
      };
      const report=s.sourceReport;
      if(s.availability!=='partial' && Object.hasOwn(advice,s.availability)){
        const prior=report?.gaps?.map(number=>({number}))||issues(s).filter(e=>e.status==='unavailable');
        const hint=prior.length?'上次记录的片源缺口为第 '+ranges(prior)+' 集。':'';
        return {title:availability[s.availability],help:advice[s.availability]+hint};
      }
      if(report?.verified){
        const count=playableCount(s);
        return {
          title:'目录标注 '+report.listed+' 集，已核实 '+report.verified+' 集',
          help:'本地可播 '+count+' 集。仅凭数量差异无法确定缺哪一集。已保留本地文件，待目录确认后再合并。'
        };
      }
      const gaps=new Set(report?.gaps||[]);
      for(const e of s.episodes)if(e.status==='unavailable')gaps.add(e.number);
      if(gaps.size){
        const saved=s.episodes.filter(e=>(ready(e)||e.status==='merged')&&gaps.has(e.number));
        const nums=[...gaps].map(number=>({number}));
        const removed=s.episodes.filter(e=>e.status==='cleaned'&&gaps.has(e.number));
        const allSaved=saved.length===gaps.size||s.facts?.retained===gaps.size;
        const title=(nums.length>5?nums.length+' 集':'第 '+ranges(nums)+' 集')+'片源暂缺';
        const help=[];
        if(nums.length>5)help.push('平台暂未提供第 '+ranges(nums)+' 集。');
        if(saved.length)help.push('第 '+ranges(saved)+' 集已保存在本地，可直接播放，无需补集。');
        if(removed.length)help.push('第 '+ranges(removed)+' 集已手动移除，不自动补回。');
        if((s.facts?.retained||0)>saved.length)help.push('合并长视频中已保留对应分集。');
        if(!allSaved&&(s.facts?s.facts.waiting>0:removed.length+saved.length<gaps.size))help.push('请等待平台恢复片源。'+(s.autoFill?'订阅巡检会按补集设置处理。':'恢复后可在此检查并补集。'));
        return {title:title+(allSaved?'，本地可播':''),help:help.join('')};
      }
      if(s.availability==='partial')return {title:'平台目录待核实',help:advice.partial};
    }
    function issueNotes(s,seasons){
      const notes=el('div','of-issues');
      const add=(text,target,tab,label)=>{
        const go=link([text,el('span','',label,icon('chevron-right'))],()=>details(target,tab));
        notes.append(go);
      };
      const source=sourceNotice(s);
      const broken=issues(s).filter(repairable);
      if(broken.length)add(broken.length+' 集文件缺失或异常',s,'check','查缺补集');
      if(source)add(source.title,s,'check','查看说明');
      if(may('files')&&(s.mediaState==='failed'||s.mediaState==='pending'))add('本季资料待补',s,'files','查看档案');
      if(s.orderPending&&may('files'))add('分集顺序待核对',s,'files','文件管理');
      if(s.downloadPaused&&may('taskView'))add('下载已暂停',s,'check','查看任务');
      if(!notes.childElementCount){
        const others=seasons.filter(v=>v!==s && concern(v));
        if(others.length)add(others.length===1?seasonName(others[0])+' 有待检查事项':others.length+' 季有待检查事项',others[0],'info','查看分季');
      }
      return notes.childElementCount?notes:null;
    }
    // 排期独立于本地分季。不能参与集数、续播、播放器选季或文件清理。
    function matchesRelease(item,mode){
      return !item.stale && !item.queued && !item.verifying && (mode==='live'?item.available:!item.available);
    }
    const calendarDate=v=>v?new Date(v).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai',month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit',hour12:false}):'暂无记录';
    const calendarReasons={timeout:'排期查询超时',network:'无法连接排期来源',unavailable:'排期来源不可用',rejected:'排期查询被拒绝',
      invalid:'季表无效或存在冲突',short:'季表不完整',expired:'排期已过期',unverified:'尚未核实排期',
      replacement:'预约剧号已变更，新季资料待核实',conflict:'分季归属冲突',directory:'分集目录待核实',incomplete:'官方季表不完整'};
    function calendarText(status){
      return ['排期最近尝试 '+calendarDate(status.lastAttemptAt),'排期最近成功 '+calendarDate(status.lastSuccessAt),
        '排期复查 '+(status.nextCheckAt?calendarDate(status.nextCheckAt):'待检查'),
        status.trusted?(status.status==='empty'?'已核实暂无分季记录':''):calendarReasons[status.reason]||'排期待复查'].filter(Boolean).join(' · ');
    }
    // 选季按钮保持紧凑。相同检查结果再次同步时，保留手动检查返回的具体原因。
    function seasonFeedback(book,status,detail){
      if(!book.calendar.sources.includes(view?.season))return;
      const bar=root.querySelector('.of-choices');
      if(!bar)return;
      let node=root.querySelector('.of-season-feedback');
      const reason=status?.trusted===false&&book.upcoming.some(item=>item.stale)&&calendarReasons[status.reason];
      if(!detail&&!reason)return node?.remove();
      if(!detail&&node&&node.attempt===status.lastAttemptAt&&node.reason===status.reason)return;
      if(!node){
        node=el('p','of-note of-warn of-season-feedback');
        node.setAttribute('role','status');
        bar.after(node);
      }
      node.attempt=status?.lastAttemptAt;
      node.reason=status?.reason;
      node.textContent=detail||reason;
    }
    function releaseSummary(){
      const n=view?.target?.upcoming,s=view?.season;
      const node=root.querySelector('.of-release-summary');
      if(!node)return;
      if(!n)return node.remove();
      const item=shelfBook(s)?.upcoming.find(row=>row.season===n);
      if(!item)return void(node.textContent='记录已变化');
      const status=s.calendarStatus,policy=s.policy;
      const verified=!item.stale&&status?.trusted;
      const tracking=item.tracking&&(item.tracking.auto?
        (item.tracking.shared?(accountMode()?'主管理员订阅将按规则追季':'站点共享订阅将按规则追季'):'已开启自动追季'):'未开启本季自动下载');
      node.textContent=[seasonName(item),item.verifying?'分集待复核':
        item.previousText?item.previousText+' → '+item.releaseText:item.releaseText,
        verified?'排期已核实':'上次记录，排期待复核',policy?.reason,tracking,
        '排期复查 '+(status?.nextCheckAt?calendarDate(status.nextCheckAt)+'（北京时间）':'待检查')].filter(Boolean).join(' · ');
    }
    function visibleSchedule(calendar,rows) {
      if(!calendar.sources.length)return [];
      const incoming=new Map();
      for(const item of rows){
        const n=item?.season;
        if(item?.source!=='hongguo'||!Number.isSafeInteger(n)||n<1||calendar.known.has(n)||
           (hideAdult()&&isAdult(item)))continue;
        if(!incoming.has(n)||item.queued)incoming.set(n,item);
      }
      return [...incoming.values()].sort((a,b)=>a.season-b.season);
    }
    function updateSchedule(book,rows,status){
      if(status){
        for(const s of book.calendar.sources)s.calendarStatus=status;
        if(status.trusted===false)rows=rows.map(r=>({...r,stale:true}));
        const text=root.querySelector('.of-calendar-check');
        if(text&&book.calendar.sources.includes(view?.season))text.textContent=calendarText(status);
      }
      const next=visibleSchedule(book.calendar,rows);
      const changed=JSON.stringify(book.upcoming)!==JSON.stringify(next);
      if(changed){
        book.upcoming=next;
        for(const s of book.calendar.sources)s.upcoming=next;
      }
      seasonFeedback(book,status);
      if(view?.target?.upcoming&&shelfBook(view.season)===book)releaseSummary();
      return changed;
    }
    // 停留在片库时只读服务端已落库的排期，不向平台逐项发请求，也不重载分集和海报。
    const seasonChecks=new Map();
    let upcomingVersion=0,calendarTimer,calendarVersion=0;
    document.addEventListener('visibilitychange',()=>{if(!document.hidden)refreshCalendar();});
    async function refreshCalendar() {
      if(!visible||document.hidden||root.classList.contains('hidden')||editing||dialog.open||lock||
         document.documentElement.classList.contains('player-open')||
         seasonChecks.size||!books.some(b=>b.calendar.sources.length))return;
      const viewer=deps.viewer?.(),adult=!hideAdult(),session=version;
      if(!viewer)return;
      const request=++calendarVersion;
      let result;
      try{
        result=await deps.getJson('/api/offline/calendar',{adult:adult?'1':'0'},
          {cache:'no-store',timeoutMs:12000});
      }catch{result=null;}
      if(request!==calendarVersion||session!==version||
         viewer!==deps.viewer()||adult!==!hideAdult()||!visible||editing||document.hidden)return;
      const rows=result?.ok&&Array.isArray(result.items)?new Map(result.items.map(r=>[r?.groupId,r])):null;
      let changed=false;
      for(const book of books){
        if(!book.calendar.sources.length)continue;
        const row=rows?.get(book.id);
        if(row&&(!Array.isArray(row.upcoming)||(hideAdult()&&isAdult(row))||
            !book.calendar.sources.some(s=>seasonKey(s)===seasonKey(row))))continue;
        const next=rows?(row?.upcoming||[]):book.upcoming.map(r=>({...r,stale:true}));
        if(!updateSchedule(book,next,row?.calendarStatus))continue;
        changed=true;
        if(view?.season&&shelfBook(view.season)===book)showUpcoming();
        else if(!view&&!filters.release&&book.node?.isConnected)seasonSignal(cards.get(book.id).name,book);
      }
      if(!view&&changed&&filters.release)shelf();
    }
    async function refreshUpcoming() {
      const request=++upcomingVersion;
      const context=showUpcoming();
      if(!context)return;
      const {book,current,base,adult}=context;
      let result;
      try{
        result=await deps.getJson('/api/offline/upcoming',{...base,adult:adult?'1':'0'},
          {cache:'no-store',timeoutMs:12000});
      }catch{result=null;}
      if(!current()||request!==upcomingVersion)return;
      if(!result?.ok||!Array.isArray(result.items)||(result.message&&!result.items.length&&!result.calendarStatus)){
        if(updateSchedule(book,book.upcoming.map(r=>({...r,stale:true}))))showUpcoming();
        return;
      }
      calendarVersion++;
      if(updateSchedule(book,result.items,result.calendarStatus))showUpcoming();
    }
    function showUpcoming() {
      const s=view?.season,bar=root.querySelector('.of-choices');
      if(!s||!bar)return;
      const book=shelfBook(s),viewer=deps.viewer?.(),adult=!hideAdult(),session=page;
      const anchor=book?.calendar.sources.find(v=>v===s) || book?.calendar.sources[0];
      const local=bar.querySelector('.of-local-seasons');
      if(!anchor||!viewer||s.source!=='hongguo'||!writable(s)){
        bar.querySelectorAll('.of-upcoming').forEach(node=>node.remove());
        bar.hidden=local.childElementCount<2;
        return;
      }
      const base=keyBody(anchor);
      seasonFeedback(book,anchor.calendarStatus);
      const current=()=>visible&&page===session&&view?.season===s&&shelfBook(s)===book&&bar.isConnected&&
        deps.viewer()===viewer&&adult===!hideAdult()&&writable(s);
      bar.hidden=local.childElementCount<2&&!book.upcoming.length;
      const old=new Set(bar.querySelectorAll('.of-upcoming'));
      let cursor=local.nextSibling;
      for(let item of book.upcoming){
        const {season}=item,name=seasonName(item);
        const key=JSON.stringify([viewer,adult,s.source,groupKey(s),season]);
        const signature=JSON.stringify([key,item]);
        const unchanged=Array.from(old).find(btn=>btn.scheduleKey===signature);
        if(unchanged){
          old.delete(unchanged);
          if(unchanged!==cursor)bar.insertBefore(unchanged,cursor);
          cursor=unchanged.nextSibling;
          continue;
        }
        const btn=button([],check,'of-link of-chip of-upcoming');
        btn.scheduleKey=signature;
        btn.dataset.season=String(season);
        let release=item.releaseText,available=item.available===true;
        function show(state) {
          const busy=state==='checking',done=state==='queued'||state==='existing';
          const status=busy?'检查中…':state==='queued'?'已加入下载':state==='existing'?'已下载或已有任务':
            state==='blocked'?'暂不可下载':
            (item.stale?'上次记录 · ':'')+(item.verifying?'分集待复核':available?'已上线':release||'上线时间未公布');
          const live=available&&!item.stale&&!item.verifying;
          const action=live?'加入下载':'检查上线，已上线将加入下载';
          btn.disabled=busy||done||!may('download');
          btn.setAttribute('aria-busy',String(busy));
          btn.title=btn.disabled?status:action;
          btn.setAttribute('aria-label',[name,status,!btn.disabled&&action].filter(Boolean).join(' · '));
          btn.replaceChildren(el('span','',name),small(status));
          if(!btn.disabled)btn.append(el('span','of-check-action',live?'下载':'检查并下载'));
        }
        async function check() {
          if(btn.disabled||!btn.isConnected||!current())return;
          // 手动检查总是查询最新状态，较早的后台查询不得覆盖按钮或重复入队。
          calendarVersion++;upcomingVersion++;
          show('checking');
          let job=seasonChecks.get(key);
          try{
            if(!job){
              job=deps.postJson('/api/offline/checkseason',{...base,season,adult},{timeoutMs:60000});
              seasonChecks.set(key,job);
            }
            const response=await job;
            if(!current()||!btn.isConnected)return;
            if(!response?.ok)throw new Error('暂时无法核对上线状态');
            if(response.calendarStatus?.trusted===false){
              // 手动核查发现短表或失败时，全组同时退回上次记录，不再显示已确认上线。
              if(seasonChecks.get(key)===job)seasonChecks.delete(key);
              show();
              if(updateSchedule(book,book.upcoming,response.calendarStatus))showUpcoming();
            }else{
              if(['waiting','queued','existing'].includes(response.state)){
                available=response.state!=='waiting';
                release=response.releaseText||(available?'已上线':response.stale?release:'');
                item={...item,available,queued:available,releaseText:release,stale:response.stale===true,verifying:false};
                updateSchedule(book,book.upcoming.map(v=>v.season===season?item:v),response.calendarStatus);
                btn.scheduleKey=JSON.stringify([key,item]);
              }
              show(response.state);
            }
            if(response.state==='blocked'&&response.message)seasonFeedback(book,response.calendarStatus,name+' · '+response.message);
            if(response.message)deps.toast(response.message);
          }catch(error){
            if(current()&&btn.isConnected){
              const text=error.message||'检查失败，请稍后重试';
              show();seasonFeedback(book,null,name+' · '+text);deps.toast(text);
            }
          }finally{
            if(seasonChecks.get(key)===job)seasonChecks.delete(key);
          }
        }
        show(item.queued?'queued':'');
        bar.insertBefore(btn,cursor);
        cursor=btn.nextSibling;
        if(seasonChecks.has(key))check();
      }
      for(const btn of old)btn.remove();
      return {book,current,base,adult};
    }
    function details(s,tab='info',start,picking=null,restoring=false,keepPanel=false,target) {
      if (s.summary) return loadSeason(s,full=>details(full,tab,start,picking,restoring));
      if (!['info','check','files'].includes(tab)||tab==='files'&&accountMode()&&!may('files')||accountMode()&&!may('personal'))tab='info';
      const prev=view, same=prev?.season && seasonKey(prev.season)===seasonKey(s);
      const initial=Math.max(0,s.episodes.indexOf(next(s).ep));
      const offset=Number.isSafeInteger(start)?start:same?prev.start:initial;
      const index=Math.max(0,Math.min(s.episodes.length-1,offset));
      const from=Math.floor(index/pageSize)*pageSize;
      const book=books.find(b=>b.id===groupKey(s));
      const seasons=book?.seasons || [s];
      const hero=prev?.season===s && root.querySelector('.of-media');
      const localSeasons=el('div','of-local-seasons',
        ...seasons.map(v=>{
          const label=seasonName(v);
          const item=chip([label,shownTotal(v)&&small(shownTotal(v)+' 集'),needsAction(v)&&el('span','of-badge',icon('triangle-alert'))],()=>details(v,tab),s===v);
          item.setAttribute('aria-label',label);
          return item;
        }));
      const n=issues(s).length;
      const tabs=el('div','of-tabs',...[
        ['info','选集'],...(!accountMode()||may('personal')?[['check',n?['查缺补集',el('small','',n)]:'查缺补集']]:[]),
        ...(!accountMode()||may('files')?[['files','文件管理']]:[])
      ].map(([id,label])=>chip(label,()=>details(s,id),id===tab,'of-link')));
      const contents=tab==='check'?checkPane(s):tab==='files'?filesPane(s):episodesPane(s,from,picking);
      if(tab==='info'&&!picking&&(!accountMode()||may('personal'))){
        const notes=issueNotes(s,seasons);
        if(notes)contents.prepend(notes);
      }
      const nextView={kind:'detail',season:s,tab,start:from,picking,target};
      // 单项确认完成后更新底层详情，保留另一项的对照及弹窗返回手势。
      if(keepPanel)view=nextView;
      else enter(nextView,restoring);
      if (hero) {
        root.querySelector('.of-tabs').replaceWith(tabs);
        root.querySelector('.of-content').replaceChildren(contents);
      } else {
        root.replaceChildren(el('section','of-detail',breadcrumb('选集与管理'),media(s),el('div','of-choices',localSeasons),
          target?.upcoming&&el('p','of-note of-release-summary'),tabs,
          el('div','of-content',contents),pageFeedback));
        if(target)showUpcoming();
        else refreshUpcoming();
      }
      root.querySelector('.of-detail').dataset.tab=tab;
      releaseSummary();
      if(!same && prev?.kind!=='detail') window.scrollTo(0,0);
      else if(same && (from!==prev.start || tab!==prev.tab) &&
          tabs.getBoundingClientRect().top<(document.querySelector('.topbar')?.offsetHeight||0)) {
        tabs.scrollIntoView({block:'start'});
      }
      if(target){
        const node=target.upcoming?root.querySelector('.of-upcoming[data-season="'+target.upcoming+'"]'):
          root.querySelector('.of-episodes [data-number="'+target.number+'"]');
        if(!node)return message('记录已变化');
        node.classList.add('of-located');
        node.scrollIntoView({block:'center'});
        if(node.disabled){
          node.parentElement.tabIndex=-1;
          node.parentElement.focus({preventScroll:true});
        }else node.focus({preventScroll:true});
      }
    }
    function pager(from,length,go) {
      const page=from/pageSize+1, count=Math.ceil(length/pageSize);
      const prev=button([icon('chevron-left'),'上一页'],()=>go(from-pageSize));
      const next=button(['下一页',icon('chevron-right')],()=>go(from+pageSize));
      prev.disabled=page===1;next.disabled=page===count;
      const numbers=el('div','of-pages');
      const first=Math.max(1,Math.min(count-4,page-2));
      for(let i=first;i<=Math.min(count,first+4);i++){
        const b=button(String(i),()=>go((i-1)*pageSize),'of-link','第 '+i+' 页');
        if(i===page)b.setAttribute('aria-current','page');
        numbers.append(b);
      }
      const indicator=el('span','of-page-indicator',page+' / '+count);
      indicator.setAttribute('aria-live','polite');
      const nav=el('nav','of-pager',prev,numbers,indicator,next);
      nav.setAttribute('aria-label','选集翻页');
      return nav;
    }
    function episodesPane(s,start,picking) {
      const all=s.episodes, {ep:resumeEp,pos}=next(s);
      const labelNumber=ep=>picking?ep.number:watchNumber(s,ep);
      const limit=pageSize;
      const from=start ?? Math.floor(Math.max(0,all.indexOf(resumeEp))/limit)*limit;
      const redraw=(index,selected)=>details(s,'info',index,selected);
      const nav=actions(small('已看 '+all.filter(ep=>ep.seen).length+' 集'));
      if(picking&&fileHint(s))nav.append(small(fileHint(s)));
      const cleared=all.filter(ep=>online(s,ep));
      const chapters=cleared.filter(ep=>s.merged?.file&&Number.isFinite(ep.chapterAt));
      let chapterChoice;
      if (chapters.length&&!picking){
        const choice=select('已清理分集的播放方式',[['chapter','优先本地合集'],['online','在线播放']], 'chapter',()=>{});
        nav.append(choice);
        choice.addEventListener('change',()=>{
          for(const hint of cells.querySelectorAll('[data-chapter]'))hint.textContent=choice.value==='chapter'?'合集':'在线';
        });
        chapterChoice=choice;
      } else if (cleared.length) nav.append(small('在线 '+cleared.length+' 集'));
      if ((all.some(ready)||cleared.length) && writable(s)) {
        nav.append(link(picking?'退出选择':'选择分集',()=>redraw(from,picking?null:new Set())));
      }
      if (may('download')&&cleared.length && writable(s) && !s.active && !picking) {
        nav.append(link('补齐本季',()=>redownload(s,all.filter(ep=>online(s,ep)||repairable(ep)||ep.status==='canceled'))));
      }
      if (all.length>limit) {
        const pages=[];
        for (let i=0;i<all.length;i+=limit) pages.push([String(i),labelNumber(all[i])+'–'+labelNumber(all[Math.min(i+limit,all.length)-1])]);
        nav.append(select('跳转到集号',pages,String(from),v=>redraw(Number(v),picking)));
      }
      const pane=el('div','',el('div','of-row of-range',nav));
      const cells=el('div','of-episodes');
      for (const ep of all.slice(from,from+limit)) {
        const number=labelNumber(ep);
        const title=(number===ep.number?episodeName(ep):'第 '+number+' 集')+' · '+
          [statusText[ep.status],ep.seen?'已看':'',ep.quality].filter(Boolean).join(' · ');
        const playable=ready(ep)||online(s,ep);
        const cls=online(s,ep)?'of-online':playable?(ep.seen?'of-seen':''):problem(ep)?'of-gap':'of-unavailable';
        const chapter=chapterChoice&&Number.isFinite(ep.chapterAt);
        const flag=el('small','',chapter?'合集':'在线');
        if(chapter)flag.dataset.chapter='';
        const cell=button(online(s,ep)?[String(number),flag]:String(number),()=>{
          if(chapter&&chapterChoice.value==='chapter')return play(s,s.merged,ep.chapterAt);
          if (!playable) return details(s,'check');
          if (!picking) return play(s,ep,ep===resumeEp?pos:0);
          if (picking.has(ep.id)) picking.delete(ep.id); else picking.add(ep.id);
          redraw(from,picking);
        },'of-link '+cls,chapter?title+' · 合集定位或在线播放':online(s,ep)?title+' · 在线播放':title);
        cell.dataset.number=String(ep.number);
        if (picking) cell.setAttribute('aria-pressed',String(picking.has(ep.id)));
        else if (ep===resumeEp && pos) cell.setAttribute('aria-current','true');
        cells.append(cell);
      }
      pane.append(cells);
      if(all.length>limit)pane.append(pager(from,all.length,i=>redraw(i,picking)));
      if (picking) {
        const eps=all.filter(v=>picking.has(v.id));
        const selectWhere=fn=>redraw(from,new Set(all.filter(v=>ready(v)&&fn(v)).map(v=>v.id)));
        pane.append(el('div','of-row of-line',small('选中 '+eps.length+' 集 · '+bytes(total(eps,v=>v.bytes))),
          actions(link('本季全选',()=>selectWhere(()=>true)),canRemove()&&link('已看可清理',()=>selectWhere(v=>v.cleanable)),
            link('取消选择',()=>redraw(from,new Set())))));
        const local=eps.filter(ready), remote=eps.filter(ep=>online(s,ep));
        if (eps.length) pane.append(actions(
          ...(local.length && !remote.length ? [true,false].map(seen=>button(seen?'标记已看':'标记未看',
            ()=>perform(s,'info','seen',{ids:[...picking],seen}))) : []),
          may('download')&&!s.active&&remote.length&&button('下载所选 '+remote.length+' 集',()=>redownload(s,remote),'btn'),
          canRemove()&&writable(s)&&!s.keep&&!s.active&&local.length&&button('删除所选 '+local.length+' 集',
            ()=>preview([s],false,new Set(local.map(e=>e.id))),'btn ghost danger')));
      } else {
        if (!all.length) pane.append(note(s.merged?.file?'本季已合并成长视频':'暂无可用分集'));
      }
      return pane;
    }
    function redownload(s,eps) {
      budgetAsk(s,'redownload',eps,'重新下载',caption(s)+' · 第 '+ranges(eps)+' 集。只下载所列分集，已下载的视频会保留。',
        '确认下载 '+eps.length+' 集',()=>perform(s,'info','redownload',{ids:eps.map(ep=>ep.id)}),closePanel);
    }
    function canInspectSource(s) {
      return s?.source==='hongguo' && s.seriesId && writable(s) && may('files') && may('download') &&
        !s.active && !s.keep && !s.archiveProtection && !s.merged?.file && !s.orderPending && !s.orderWatch && s.episodes.some(ready);
    }
    function checkPane(s) {
      const pane=el('div','');
      if(fileHint(s))pane.append(small(fileHint(s)));
      const cleaned=s.episodes.filter(v=>v.status==='cleaned');
      const due=s.episodes.filter(repairable);
      const available=s.episodes.filter(v=>v.better&&ready(v));
      const canWrite=writable(s)&&!s.active;
      const batch=(title, action, eps, text)=>button(title,()=>budgetAsk(s,action,eps,title,
        caption(s)+'，第 '+ranges(eps)+' 集。'+text,'确认提交',
        ()=>perform(s,'check',action,{ids:eps.map(v=>v.id)}),()=>details(s,'check')));
      const source=sourceNotice(s);
      const date=v=>new Date(v).toLocaleString('zh-CN',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit',hour12:false});
      const when=[];
      if(s.subscribed||s.lastSuccessAt)when.push('最近成功 '+(s.lastSuccessAt?date(s.lastSuccessAt):'暂无记录'));
      if(s.nextCheckAt)when.push('下次订阅检查 '+date(s.nextCheckAt));
      if(s.calendarNextAt&&!s.calendarStatus)when.push('排期复查 '+calendarDate(s.calendarNextAt));
      if(when.length)pane.append(note(when.join(' · ')));
      if(s.calendarStatus)pane.append(el('p','of-note of-calendar-check',calendarText(s.calendarStatus)));
      if(source){
        const box=el('section','of-source-note',el('strong','',sourceTitle(s)+' · '+source.title),note(source.help));
        if(canWrite)box.append(small('点「快速检查」重新核对平台目录和本地文件，不会自动提交下载。'));
        pane.append(box);
      }
      if (canWrite) pane.append(actions(button('快速检查',()=>perform(s,'check','check')),
        button('深度校验',()=>ask('深度校验','逐集检查视频与音轨，可能长时间占用处理器和磁盘。','开始检查',
          ()=>perform(s,'check','check',{deep:true}),()=>details(s,'check'))),
        button('检查画质',()=>perform(s,'check','check',{quality:true}))));
      if (window.openAikanSourceCheck && canInspectSource(s))
        pane.append(line('片源更新','对比本季已下载的分集，再选择要替换的集数。',button('检查本季片源',()=>openSourceCheck(s))));
      if (s.recovered) pane.append(note('本季由媒体索引恢复，分集只读。'));
      else if (s.external) pane.append(note('外部导入文件仅提供本地查看。'));
      else if (s.sharedReadOnly) pane.append(note('本季有其他账号使用，仅可查看文件状态。'));
      else if (!data.canManage) pane.append(note('管理操作需要文件管理权限。'));
      else if (s.active) pane.append(line(s.downloadPaused?'下载已暂停':'本季有任务在处理',
        s.downloadPaused&&may('tasks')?'请到下载任务查看原因并继续。':'任务结束后可重新检查。',
        may('taskView')&&button('查看任务',()=>{closePanel();deps.openDownloads();})));
      if (canWrite && may('download') && due.length>1) pane.append(batch('补齐可下载的 '+due.length+' 集','repair',due,'仅处理可修复的分集。'));
      const abnormal=issues(s);
      if (!abnormal.length && !source) pane.append(note('当前索引中没有待修复分集。'));
      for (const ep of abnormal) {
        const action=ep.status==='unavailable'?small('等待片源'):
          canWrite&&may('download')?batch(ep.status==='damaged'?'重新下载':'补本集','repair',[ep],'提交到下载任务。'):null;
        pane.append(line(episodeName(ep),statusText[ep.status],action));
      }
      if (available.length) pane.append(line('可升级画质', '第 '+ranges(available)+' 集',
        canWrite&&may('download')&&batch('升级画质','upgrade',available,'下载更高画质，保留原视频需要额外空间。')));
      const comparisons=s.episodes.filter(v=>v.comparable&&ready(v));
      if (comparisons.length&&window.openAikanVersions&&may('files'))
        pane.append(line('同分辨率对比','第 '+ranges(comparisons)+' 集有其他版本',button('比较版本',()=>openVersions(s))));
      if (cleaned.length) pane.append(line('已删除 '+cleaned.length+' 集','第 '+ranges(cleaned)+' 集可尝试在线播放。自动补集会跳过，在选集页可选择单集下载。',
        canWrite&&may('download')&&button('重新下载 '+cleaned.length+' 集',()=>redownload(s,cleaned))));
      if(s.policy?.excluded>cleaned.length)pane.append(note('手动排除 '+s.policy.excluded+' 集，自动补集跳过。'));
      for (const status of ['canceled','active','paused','merged']) {
        const list=s.episodes.filter(v=>v.status===status);
        if (list.length) pane.append(line(statusText[status],'第 '+ranges(list)+' 集'));
      }
      return pane;
    }
    // 只在文件管理内核对。预览不请求写入，确认只回传此季和服务端版本。
    function orderReview(s) {
      const path='/api/downloads/order', key={source:s.source,id:s.seriesId};
      const preview=el('div','of-order-preview');
      const check=button('核对顺序',inspect);
      const status=small(s.orderPending?'分集顺序待核实，确认前保留原顺序。':'');
      status.setAttribute('role','status');
      const info=el('span','of-desc',el('strong','','分集顺序'),status);
      const block=el('section','of-order',el('div','of-row of-line',info,check),preview);
      const current=()=>block.isConnected && view?.tab==='files' && view.season===s;
      preview.setAttribute('aria-live','polite');
      function reset(text='') {
        check.disabled=false;
        preview.replaceChildren();
        status.textContent=text;
      }
      async function apply(revision) {
        if (!current()) return;
        if (lock) return message('上一项操作还在处理');
        const session=page;
        lock=true;
        preview.replaceChildren(note('正在调整本季分集…'));
        try {
          const result=await deps.postJson(path,{...key,revision},{timeoutMs:120000});
          if (!current()) return;
          if (!result?.ok) throw new Error('未能确认调整结果，请刷新后核对。');
          preview.replaceChildren(note('已提交调整，正在核对本季文件…'));
          await loadSeason(s,full=>{
            details(full,'files',view.start,null,true);
            message(result.recoveryPending?'顺序已更新，恢复记录仍待核对。':'已更新本季分集顺序。');
          });
          if (current()) reset('已提交调整，请刷新本地列表。');
        } catch (error) {
          if (current()) reset(error.message || '未能确认调整结果，请刷新后核对。');
        } finally {
          if (session===page) lock=false;
        }
      }
      async function inspect() {
        if (!current() || check.disabled) return;
        check.disabled=true;
        status.textContent='正在核对红果目录…';
        const uncertain='暂时无法核实集号，原顺序保持不变。';
        try {
          const result=await deps.getJson(path,key,{timeoutMs:30000});
          if (!current()) return;
          const {pending,changes,revision}=result;
          if (!Array.isArray(changes)) return reset(uncertain);
          if (!changes.length) {
            if(result.recoveryPending===true && typeof result.note==="string")return reset(result.note);
            if (pending!==false || !result.note) return reset(uncertain);
            return reset(result.note);
          }
          const moving=changes.filter(c=>c.oldFile!==c.newFile);
          if (pending!==true || typeof revision!=='string' || !revision || !moving.length ||
              !moving.every(c=>Number.isSafeInteger(c.from) && Number.isSafeInteger(c.to) && c.from>0 && c.to>0 &&
                typeof c.oldFile==='string' && c.oldFile && typeof c.newFile==='string' && c.newFile)) return reset(uncertain);
          const list=el('ol','of-order-files');
          for (const c of moving) {
            list.append(el('li','',el('div','',small('原第 '+c.from+' 集'),c.oldFile),
              el('div','',small('新第 '+c.to+' 集'),c.newFile)));
          }
          status.textContent='红果目录有变化，确认后调整以下 '+moving.length+' 个文件。';
          preview.replaceChildren(list,actions(button('取消',()=>reset('已取消，原顺序保持不变。')),
            button('确认调整分集顺序',()=>apply(revision),'btn')));
        } catch {
          if (current()) reset(uncertain);
        }
      }
      if (s.orderWatch||s.orderPending) queueMicrotask(inspect);
      return block;
    }
    function filesPane(s) {
      const area=el('div','of-filearea');
      const pane=el('section','of-filecolumn',el('h3','',icon('layers'),'本季文件'));
      if(fileHint(s))pane.append(small(fileHint(s)));
      const maintenance=el('section','of-filecolumn',el('h3','',icon('settings'),'播放与维护'));
      const protectedArchive=season=>['pending','frozen'].includes(season.archiveProtection);
      const guarded=protectedArchive(s);
      if (guarded) {
        const title=s.archiveProtection==='frozen'?'档案索引写入已暂停':'本季档案待核对';
        const notice=el('div','of-archive-protection',icon('triangle-alert'),
          el('div','',el('strong','',title),el('div','','原文件已保留，部分写入受限。请联系管理员核查，核查前请勿重建索引或改动文件。')));
        notice.setAttribute('role','status');
        area.append(notice);
      }
      area.append(pane);
      const files=s.episodes.filter(stored);
      const formats=[...new Set(files.map(ep=>[ep.width&&ep.height?ep.width+'×'+ep.height:ep.quality,ep.codec].filter(Boolean).join(' ')).filter(Boolean))];
      const back=()=>details(s,'files');
      pane.append(line('文件信息',formats.join('、')||bytes(s.bytes),button('查看目录',()=>{
        panel('文件信息',el('h3','',caption(s)),note(s.dir||'未记录目录'),
          s.merged?.file&&line('合并长视频',s.merged.codec||'',small(bytes(s.merged.bytes))),
          ...files.map(ep=>line(ep.diskName||episodeName(ep),[ep.quality, ep.codec, ep.width&&ep.height?ep.width+'×'+ep.height:''].filter(Boolean).join(' · '),small(bytes(ep.bytes)))),
          button('返回文件管理',back,'btn ghost of-full'));
      })));
      if (s.external && !s.recovered) { pane.append(note('外部媒体文件为只读。')); return area; }
      if (!guarded && s.source==='hongguo' && writable(s) && may('admin')) {
        if (!s.active) pane.append(orderReview(s));
        else if (s.orderPending) pane.append(line('分集顺序','任务结束后可核对，原顺序保持不变。'));
      }
      const blocked=s.active || guarded;
      const complete=s.finished && s.total>1 && s.episodes.filter(ready).length===s.total;
      const local=complete && s.archiveComplete;
      const canMerge=data.canManage && !blocked && !s.orderPending && !s.merged?.file && (!s.recovered || local);
      const status=s.merged?.file?'已有长视频 · '+bytes(s.merged.bytes):s.orderPending?'请先核对分集顺序':
        local?'本地档案完整，可离线合并':s.recovered?'档案、完结状态或分集不完整':
        '档案不完整，需联网核实完结状态和集号';
      const merge=()=>budgetAsk(s,'merge',files,'合并本季长视频',
        caption(s)+'，分集占用 '+bytes(total(files,e=>e.bytes))+'。'+
        (local?'按本地档案核对集号，无需联网。':'将尝试联网核实，无法确认完整性时不会合并。')+
        '合并前检查格式与空间，成功后保留分集。',
        '确认合并',()=>perform(s,'files','merge',{background:true}),back);
      pane.append(line('本地档案',archiveInfo(s),button('查看档案',()=>archiveView(s))));
      const source=sourceNotice(s);
      if(!s.recovered&&source)pane.append(line('来源状态',source.title,link('查看说明',()=>details(s,'check'))));
      if(s.sharedReadOnly){
        pane.append(note('本季有其他账号使用，仅可查看文件和档案。'));
        return area;
      }
      if (writable(s) && !blocked && !s.seasonFilesRemoved)
        pane.append(line('档案维护','补齐本季资料、海报和 NFO',button('补齐本季档案',()=>archiveAction('archive',s))));
      if(writable(s)&&!blocked&&s.archive&&window.AikanFieldEditor&&
        (!window.aikanFamily?.enabled()||window.aikanFamily.can('files')))
        pane.append(line('资料编辑','修改或锁定整剧、本季的资料与海报',button('编辑资料',()=>fieldEditor(s))));
      if (!guarded) pane.append(line('合并本季',status,
        canMerge && (complete?button('合并预览',merge):button('查看原因',()=>details(s,'check')))));
      if (s.recovered) { pane.append(note('从本地档案恢复。保留原文件，当前不提供清理、整理或订阅操作。')); return area; }
      if (!data.canManage) { pane.append(note('整理本地文件需要文件管理权限。')); return area; }
      area.append(maintenance);
      if(canRemove()&&s.originalsVerified&&!blocked&&!s.keep&&!concern(s)){
        maintenance.append(line('已合并原片',files.length+' 集 · 仅清理原片，保留长视频',
          button('预览清理',()=>preview([s],false,null,false,true))));
      }
      if (may('admin') && deps.organize && s.taskId && !blocked) {
        if(seasonCleared(s)&&!s.keep&&!s.subscribed&&!s.orderPending&&shelfBook(s)?.seasons.length>1){
          const target={...keyBody(s),taskId:s.taskId,groupId:s.groupId,season:s.season};
          pane.append(line('整理系列','本季视频已清理，仍与其他季关联',button('取消关联',()=>
            ask('取消本季关联',caption(s)+' · '+sourceTitle(s)+'。取消后将从本系列移出，保留原档案、观看记录和其他季。已清理的分集不会自动下载。',
              '确认取消关联',()=>submit('detach',target,showList),back))));
        }else if(!seasonCleared(s)){
          pane.append(line('整理系列','调整剧名或归属季度',button('整理',()=>{closePanel();deps.organize(s.taskId);})));
        }
      }
      if(!blocked)pane.append(line('文件完整性','检查视频及音轨',button('深度校验',()=>ask('深度校验',
        '逐集检查视频与音轨，可能长时间占用处理器和磁盘。','开始检查',()=>perform(s,'check','check',{deep:true}),back))));
      if(window.openAikanVersions&&files.length&&may('files')){
        const variants=files.filter(ep=>ready(ep)&&ep.comparable).length;
        pane.append(line('同集版本',variants?variants+' 集可对比同分辨率版本':
          s.retainedBytes?'已保留其他版本，可核对或切换':'查看候选与主版本',button('版本管理',()=>openVersions(s))));
      }
      if(!blocked&&window.openAikanEpisodeNfo&&files.length&&(!window.aikanFamily?.enabled()||window.aikanFamily.can('files')))
        pane.append(line('分集资料','只补已核实原片的缺失资料',button('分集 NFO',()=>episodeNfo(s))));
      const upgrades=files.filter(ep=>ready(ep)&&ep.better);
      if(!blocked&&files.length)pane.append(line('本地画质',upgrades.length?upgrades.length+' 集可升级':'检查来源的可用画质',
        upgrades.length?button('查看升级',()=>details(s,'check')):button('检查画质',()=>perform(s,'check','check',{quality:true}))));
      maintenance.append(line('本季保护',s.keep?'禁止清理或移除本季':'避免误删视频',button(s.keep?'解除保护':'开启保护',
        ()=>ask(s.keep?'解除本季保护':'开启本季保护',caption(s)+'。仅改变本季的清理保护。','确认',()=>perform(s,'files','protect',{keep:!s.keep}),back))),
        line('观看记录','已看 '+s.episodes.filter(ep=>ep.seen).length+' / '+s.episodes.length+' 集',
          files.some(ready)&&button('标记已看',()=>details(s,'info',0,new Set()))));
      maintenance.append(line('跳过片头片尾','片头 '+(s.skipStart||0)+' 秒 · 片尾 '+(s.skipEnd||0)+' 秒',
        button('设置',()=>preferences(s,true))));
      const clean=concern(s)?[]:s.episodes.filter(ep=>ep.cleanable&&ready(ep));
      if(!s.seasonFilesRemoved)maintenance.append(line('海报与 NFO',s.metadata?'已有媒体资料':'可尝试从来源补全资料',
        !blocked&&button(s.metadata?'刷新资料':'补全资料',()=>ask('补全媒体资料','从来源更新封面、简介和标签，不重新下载视频。','确认更新',
          ()=>perform(s,'files','metadata'),back))));
      maintenance.append(line('保留整部剧','受保护的季度不参与清理与批量删除。',button(s.keep?'取消整剧保护':'设为保留',
          ()=>{
            const targets=protectionTargets(s);
            ask(s.keep?'取消整剧保护':'保留整部剧','此操作仅应用于本系列当前可管理的 '+targets.length+' 季。','确认',
              ()=>perform(s,'files','protect',{keep:!s.keep,whole:true,targets}),back);
          })),
        ...(may('admin')?[line('本季设置',s.settings?'已单独设置':'沿用全局设置',button('修改',()=>preferences(s)))]:[]),
        ...(canRemove()?[line('清理已看',guarded?'档案核查完成前暂停清理':blocked?'本季有任务在处理':s.keep?'已保护':clean.length+' 集可清理 · '+bytes(total(clean,e=>e.bytes)),
          !blocked&&!s.keep&&clean.length&&button('预览清理',()=>preview([s],true)))]:[]));
      if(s.retainedBytes) pane.append(note('升级或修复前的原件仍占用 '+bytes(s.retainedBytes)+'，已计入视频空间。'));
      const seasons=data.items.filter(v=>groupKey(v)===groupKey(s)&&v.source===s.source);
      const whole=seasons.length>1&&seasons.some(available)&&!seasons.some(v=>protectedArchive(v)||v.sharedReadOnly);
      if (canRemove() && !guarded && (whole || seasonRemovable(s))) area.append(line('删除本地内容','整季删除包括本季视频和媒体资料。保留订阅，已删除的集不会自动补回。',
        actions(!s.keep&&!blocked&&files.some(ready)&&link('选择分集',()=>details(s,'info',0,new Set())),
          !s.keep&&!blocked&&seasonRemovable(s)&&button(available(s)?'删除本季':'删除本季资料',()=>deleteSeasons([s]),'of-link of-danger'),
          whole&&button('删除整部',()=>deleteSeasons(seasons),'of-link of-danger'))));
      return area;
    }
    function preferences(s,skip=false) {
      const options={...data.settings,...s?.settings};
      const form=el('form');
      const back=()=>s?details(s,'files'):storage();
      function field(key,title,help,value,type='number',min=0,max=3599) {
        const input=el('input'); input.name=key; input.type=type;
        if (type==='checkbox') input.checked=!!value;
        else { input.min=min; input.max=max; input.required=true; input.value=value; }
        form.append(el('label','of-line of-row',summary(title,help),input));
      }
      if (skip) {
        field('skipStart','片头秒数','设为 0 不跳过',s.skipStart||0);
        field('skipEnd','片尾秒数','设为 0 不跳过',s.skipEnd||0);
      } else {
        field('minFreeGB','预留空间（GB）','空间不足时限制下载',options.minFreeGB??2,'number',0,100000);
        if (!s) field('lowSpaceWarning','空间提醒','剩余容量低于预留空间时提醒',options.lowSpaceWarning!==false,'checkbox');
        field('autoUpgrade','自动升级画质','重下更高画质，保留原视频会占用额外空间',options.autoUpgrade,'checkbox');
        field('autoClean','自动清理已看','仅在所有人已看完时处理。启用回收的目录可从回收区恢复，其余需重新下载',options.autoClean,'checkbox');
        field('keepDays','保留天数','看完后至少保留此天数',options.keepDays??30,'number',1,3650);
      }
      const save=button('保存设置',null,'btn of-full');
      save.type='submit';
      form.append(save);
      if (s&&!skip&&s.settings) form.append(button('恢复全局设置',()=>perform(s,'files','settings',{inherit:true}),'of-link of-full'));
      form.onsubmit=e=>{
        e.preventDefault();
        const patch={};
        for (const control of form.querySelectorAll('input')) patch[control.name]=control.type==='checkbox'?control.checked:control.valueAsNumber;
        if (!skip&&(patch.autoClean||patch.autoUpgrade)&&!window.confirm('将按设置自动清理或升级符合条件的视频，可能删除或替换共享文件。确认保存？')) return;
        if (s) perform(s,'files',skip?'skip':'settings',patch);
        else submit('settings',patch,back);
      };
      panel(skip?'跳过片头片尾':s?'本季设置':'全局离线设置',s&&note(caption(s)),form,button('返回',back,'of-link of-full'));
    }
    function mergedCleanup(seasons){
      const selection=new Set();
      const proceed=button('选择要清理的季',()=>preview([...selection],false,null,false,true),'btn of-full');
      proceed.disabled=true;
      function update(){
        proceed.disabled=!selection.size;
        proceed.textContent=selection.size?'预览清理 '+bytes(total([...selection],s=>total(s.episodes,e=>e.bytes))):'选择要清理的季';
      }
      panel('已合并原片',note('只列出有完整合并记录且原片未变动的季。按季选择后核对范围，保留本地长视频、资料和订阅。'),
        ...seasons.map(s=>{
          const box=el('input');
          box.type='checkbox';box.onchange=()=>{if(box.checked)selection.add(s);else selection.delete(s);update();};
          return el('label','of-row of-line',box,summary(caption(s),s.episodes.length+' 集'),small(bytes(total(s.episodes,e=>e.bytes))));
        }),proceed);
    }
    function auditLibrary() {
      const state=el('div','of-note','正在读取核验记录…'),buttons=actions(),list=el('div','of-audit-list');
      state.setAttribute('role','status');
      panel('片库核验',note('逐季检查当前可见的本地档案、文件与来源目录。只记录差异与展示依据，不下载、不改名、不覆盖文件。关闭后继续。'),
        state,buttons,list);
      let timer,disposed=false,busy=false,scope=!hideAdult();
      currentPanel.dispose=()=>{disposed=true;clearTimeout(timer);};
      async function load(command){
        if(disposed||busy)return;
        clearTimeout(timer);
        busy=true;
        for(const button of buttons.children)button.disabled=true;
        try {
          const r=await deps.postJson('/api/offline/audit',{command,adult:scope},{timeoutMs:30000});
          if(disposed||scope===hideAdult())return;
          const running=r.status==='running',idle=r.status==='idle',paused=r.status==='paused';
          const labels={running:'正在核验',idle:'尚未核验',paused:'已暂停',done:'本轮结束'};
          if(!idle&&!running){
            // 已加载的详情可能仍是上轮展示口径。先换书架快照，点查看再独立读取该季。
            if(!await refresh(true,true))throw new Error('核验已保存，请刷新书架查看结果');
            if(disposed||scope===hideAdult())return;
          }
          const rows=r.items||[],verified=rows.filter(v=>v.status==='verified').length;
          state.textContent=idle?labels.idle:labels[r.status]+' · 已检查 '+r.done+' / '+r.total+' 季 · 已核实 '+verified+' 季';
          buttons.replaceChildren();
          if(running)buttons.append(button('暂停核验',()=>load('pause')));
          else {
            if(!idle)buttons.append(button(paused?'继续核验':'复查变更与暂缺',()=>load('resume'),'btn'));
            if(!paused)buttons.append(button(idle?'开始核验':'重新核验全部',()=>load('start'),idle?'btn':'btn ghost'));
          }
          const groups=new Map();
          for(const v of rows){
            const k=v.status==='verified'?(v.previous>v.verified?'集数已核实':'一致'):v.status;
            if(!groups.has(k))groups.set(k,[]);
            groups.get(k).push(v);
          }
          const open=new Set([...list.querySelectorAll('details[open]')].map(e=>e.dataset.kind));
          list.replaceChildren();
          for(const [k,label] of Object.entries({conflict:'需要核对',waiting:'等待来源',skipped:'本次跳过','集数已核实':'展示集数已校准','一致':'核对一致'})){
            const items=groups.get(k);
            if(!items)continue;
            const bucket=el('details','',el('summary','',label+' · '+items.length+' 季'));
            bucket.dataset.kind=k;
            bucket.open=open.has(k)||(!running&&['conflict','集数已核实'].includes(k));
            for(const v of items){
              const s=lookup(seasonKey(v));
              const title=[s?.seriesName||s?.title||'本地记录','第 '+v.season+' 季'].join(' · ');
              const diff=v.previous>v.verified&&v.status==='verified'?'原记录 '+v.previous+' 集，已核实 '+v.verified+' 集。':'';
              const at=v.checkedAt?new Date(v.checkedAt).toLocaleString('zh-CN'):'';
              bucket.append(line(title,diff+v.message+(at?' · '+at:''),s&&button('查看',()=>{
                closePanel();details(s,'check');
              })));
            }
            list.append(bucket);
          }
          if(running)timer=setTimeout(()=>load('status'),4000);
        } catch (err) {
          if(!disposed){
            state.textContent=err.message||'读取失败，稍后可查看核验进度';
            buttons.replaceChildren(button('重新读取',()=>load('status')));
          }
        } finally {busy=false;}
      }
      load('status');
    }
    function openSourceCheck(season){
      if(!canInspectSource(season))return;
      const session=page,adult=!hideAdult();
      window.openAikanSourceCheck({deps,panel,bytes,button,el,note,adult,season,closePanel,
        label:caption(season),current:()=>currentPanel,
        valid:()=>visible&&session===page&&adult===!hideAdult()&&dialog.open&&view?.season===season&&canInspectSource(season)});
    }
    function openVersions(season){
      const session=page,adult=!hideAdult();
      window.openAikanVersions({deps,panel,message,bytes,button,el,note,adult,season,current:()=>currentPanel,
        valid:()=>visible&&session===page&&adult===!hideAdult()&&dialog.open,
        onChange:text=>{closePanel();deps.toast(text);refresh(false,view?.kind==='storage');}});
    }
    function episodeNfo(season){
      const session=page,adult=!hideAdult();
      window.openAikanEpisodeNfo({deps,panel,message,button,el,note,adult,season,current:()=>currentPanel,
        valid:()=>visible&&session===page&&adult===!hideAdult()&&dialog.open});
    }
    function openRecycle(){
      const session=page,adult=!hideAdult();
      window.openAikanRecycle({deps,panel,message,bytes,button,el,note,adult,current:()=>currentPanel,
        valid:()=>visible&&session===page&&adult===!hideAdult()&&dialog.open,
        onChange:text=>{closePanel();deps.toast(text);refresh(false,view?.kind==='storage');}});
    }
    // 只把本次后台核实过的 ID 交给清理预览。候选不替换书架，也不能用于播放。
    const storageChecked=new WeakSet();
    function storageRemoval(book){
      if(!canRemove()||view?.kind!=='storage')return;
      const owner=deps.viewer?.(),adult=!hideAdult(),origin=view;
      const seasons=book.seasons.filter(s=>!s.seasonFilesRemoved||available(s));
      const reason=s=>s.sharedReadOnly?'其他账号也在使用':!writable(s)?'只读资料':
        s.keep?'已设为保留':s.active?'下载或处理中':s.archiveProtection?'档案待核对':
        s.orderPending||s.orderWatch?'分集顺序待核对':!seasonRemovable(s)?'没有可清理的本地文件':'';
      const options=el('div','of-removal-options'),list=el('div','of-removal-seasons');
      options.setAttribute('role','group');
      options.setAttribute('aria-label','清理范围');
      const status=el('span','of-removal-total');
      status.setAttribute('role','status');
      function choice(parent,title,detail,size,blocked){
        const input=el('input');
        input.type='checkbox';input.disabled=!!blocked;
        parent.append(el('label','of-removal-option',input,summary(title,detail),
          el('span','of-removal-size',bytes(size),blocked&&small(blocked))));
        return input;
      }
      const checks=seasons.map(s=>{
        const count=s.summary?s.ready:s.episodes.filter(ready).length;
        const detail=[sourceTitle(s),count+' 集',s.merged&&'含合并视频'].filter(Boolean).join(' · ');
        return choice(list,seasonName(s),detail,s.bytes,reason(s));
      });
      const blocked=checks.filter(input=>input.disabled).length;
      const all=seasons.length>1&&choice(options,'全系列','共 '+seasons.length+' 季',total(seasons,s=>s.bytes),
        blocked?'有 '+blocked+' 季不可清理':'');
      options.append(list);
      // 全系列只控制勾选。预览始终按列表顺序提交具体的季，不能按季号合并或推算范围。
      const selectedSeasons=()=>seasons.filter((_,i)=>checks[i].checked);
      const next=button('预览清理范围',()=>{
        const chosen=selectedSeasons();
        if(!chosen.length||!dialog.open||origin!==view||owner!==deps.viewer?.()||adult!==!hideAdult()||!canRemove()||
           chosen.some(s=>lookup(seasonKey(s))!==s||reason(s)))return message('清理范围已变化，请重新选择。');
        preview(chosen,false,null,true);
      },'btn');
      function update(){
        const chosen=selectedSeasons();
        if(all){
          all.checked=chosen.length===seasons.length;
          all.indeterminate=chosen.length>0&&!all.checked;
        }
        next.disabled=!chosen.length;
        status.replaceChildren('已选 '+chosen.length+' 季',small('视频 '+bytes(total(chosen,s=>s.bytes))));
      }
      options.onchange=event=>{
        if(event.target===all&&!all.disabled){
          for(const input of checks)input.checked=all.checked;
        }
        update();
      };
      update();
      panel('选择清理范围',el('h3','',book.title),
        note((all?'可多选。':'')+'仅清理所选季的本地视频和媒体资料，保留订阅及观看历史。'),
        options,el('div','of-removal-buttons',status,button('取消',closePanel,'btn ghost'),next));
    }
    function storageCandidates(response){
      if(!response?.storageCheck||!Array.isArray(response.items))throw new Error('未取得核对结果');
      const seasons=new Set(),items=[];
      for(const row of response.items){
        const key=seasonKey(row),s=lookup(key);
        if(!s||!writable(s)||s.keep||s.active||s.archiveProtection||s.orderWatch||concern(s))continue;
        if(row.groupId!==groupKey(s)||row.season!==s.season||row.updatedAt!==s.updatedAt)return null;
        if(seasons.has(key)||!Array.isArray(row.episodes)||!row.episodes.length||
          new Set(row.episodes.map(e=>e.id)).size!==row.episodes.length||
          row.episodes.some(e=>!e.id||!Number.isSafeInteger(e.number)||e.number<1||
            !Number.isSafeInteger(e.bytes)||e.bytes<1||typeof e.cleanable!=='boolean')){
          throw new Error('未取得有效的核对结果');
        }
        seasons.add(key);
        const item={...s,episodes:row.episodes,originalsVerified:row.originalsVerified===true};
        storageChecked.add(item);
        items.push(item);
      }
      return items;
    }
    function storage(report,restoring=false) {
      if(accountMode()&&!may('admin'))return showList();
      const used=total(data.items,s=>s.bytes);
      const sorted=[...books].sort((a,b)=>b.bytes-a.bytes);
      const occupied=el('div','of-meter');
      const palette=['#c13f30','#d9794d','#d3a36e','#c9b596','#aea191','#908376'];
      const segments=sorted.slice(0,5);
      if(sorted.length>5)segments.push({title:'其他剧目',bytes:total(sorted.slice(5),b=>b.bytes)});
      for (const [i,b] of segments.entries()){
        if(!b.bytes)continue;
        const segment=el('i');
        segment.style.flex=String(b.bytes);
        segment.style.backgroundColor=palette[i%palette.length];
        segment.title=b.title+' · '+bytes(b.bytes);
        occupied.append(segment);
      }
      const space=data.storage||{};
      const stat=(name,n)=>el('div','',small(name),el('span','of-storage-size',bytes(n)));
      const amount=el('span','of-storage-size'),merged=el('div'),previewAction=el('span');
      amount.setAttribute('role','status');
      const list=el('div','',el('div','of-row of-storage-stats',stat(hideAdult()?'可见视频占用':'视频占用',used),
          canRemove()&&el('div','of-clean-stat',small('已看可清理'),previewAction,amount)),
        occupied,el('p','of-note of-storage-note',data.shelf&&el('span','','占用按下载记录统计'),
          el('span','','硬盘可用 '+bytes(space.free)+' / '+bytes(space.total))));
      if (data.canManage) {
        list.append(actions(may('admin')&&button([icon('settings'),'全局设置'],()=>preferences()),
          may('admin')&&button('扫描本地目录',()=>submit('scan',{},r=>storage(r.report))),
          may('admin')&&button('片库核验',auditLibrary),
          window.openAikanVersions&&may('admin')&&button('重复检测',()=>openVersions()),
          window.openAikanRecycle&&button('回收区',openRecycle)),merged);
        if(may('admin'))list.append(el('div','of-library-tools',
          button([icon('layers'),'补齐本地档案'],()=>archiveAction('backfill')),
          button([icon('refresh-cw'),'重建媒体索引'],()=>archiveAction('rebuild'))));
        if (report?.count!=null) list.append(note('扫描 '+report.count+' 项 · 未识别 '+report.unrecognized+
          ' · 重复占用 '+bytes(report.duplicatesBytes)+' · 临时文件 '+bytes(report.tempBytes)));
      }
      list.append(note('清理前会再次核对。受保护、正在下载和未确认已看完的分集不会计入已看清理。'),
        el('h3','','按占用空间排序'));
      for (const b of sorted) {
        const s=b.recent;
        const usage=el('span','of-book-usage',el('span','',bytes(b.bytes)),el('span','',b.count+' 集可播'),
          b.seasons.some(v=>v.summary?v.merged:v.merged?.file)&&el('span','','已合并'));
        const item=button([poster(s,'of-thumb'),summary(b.title,usage)],()=>details(s,'files'),'of-link of-desc');
        const clean=canRemove()&&button('清理',()=>storageRemoval(b),'btn ghost of-storage-clean');
        const protect=writable(s)&&button(b.keep?'管理保护':'设为保留',()=>{
          if (b.keep) return details(b.seasons.find(v=>v.keep),'files');
          submit('protect',{...keyBody(s),keep:true,whole:true,targets:protectionTargets(s)},()=>storage());
        });
        list.append(el('div','of-row of-line of-storage-entry',item,(clean||protect)&&actions(clean,protect)));
      }
      const cleaned=s=>s.summary&&s.facts?.excluded!=null?s.facts.excluded:s.episodes.filter(ep=>ep.status==='cleaned').length;
      const removed=data.items.filter(s=>!available(s)||cleaned(s)>0);
      if (removed.length) list.append(el('h3','of-note','已清理与待处理'));
      for (const s of removed) list.append(line(caption(s),cleaned(s)+' 集已清理',
        button('查缺补集',()=>s.summary?loadSeason(s,full=>details(full,'check'),true):details(s,'check'))));
      const initial=view?.kind!=='storage';
      enter({kind:'storage'},restoring);
      root.replaceChildren(el('section','of-storage',breadcrumb('空间管理'),el('h1','lh-title','空间管理'),list,pageFeedback));
      if(initial)window.scrollTo(0,0);
      const origin=view,owner=deps.viewer?.(),adult=!hideAdult();
      const current=()=>visible&&view===origin&&owner===deps.viewer?.()&&adult===!hideAdult()&&canRemove();
      async function check(){
        if(!current())return;
        amount.textContent='核对中…';
        try{
          const useShelf=data.shelf;
          const response=useShelf&&await deps.getJson('/api/offline',{view:'storage',adult:adult?'1':'0'},{timeoutMs:120000});
          if(!current())return;
          const candidates=useShelf?storageCandidates(response):
            data.items.filter(s=>writable(s)&&!s.active&&!s.keep&&!concern(s));
          if(!candidates){
            amount.replaceChildren(button('刷新片库',()=>refresh(false,true),'of-link of-storage-retry','片库已变化，刷新片库'));
            return;
          }
          const verified=candidates.filter(s=>s.originalsVerified);
          const cleanable=candidates.filter(s=>s.episodes.some(e=>e.cleanable));
          const size=total(cleanable,s=>total(s.episodes,e=>e.cleanable?e.bytes:0));
          amount.textContent=bytes(size);
          if(size)previewAction.append(button('预览清理',()=>current()&&preview(cleanable,true),'of-link of-storage-preview'));
          if(verified.length)merged.replaceChildren(button([icon('layers'),'清理已合并原片 · '+verified.length+' 季'],
            ()=>current()&&mergedCleanup(verified),'btn ghost of-full'));
        }catch{
          if(current())amount.replaceChildren(button('重新核对',check,'of-link of-storage-retry','清理空间核对失败，重新核对'));
        }
      }
      check();
    }
    function removalError(error) {
      panel('无法核对清理范围',note(error.message||'未删除文件，请稍后再试。'),button('关闭',closePanel,'of-link of-full'));
    }
    // 整剧使用当前可见且同来源的季。逐季核验，禁止把摘要、隐藏季和其他来源交给清理接口。
    async function deleteSeasons(seasons) {
      if (lock) return message('上一项操作还在处理');
      panel('核对删除范围',note('正在核对视频、媒体资料和保护状态…'));
      const origin=currentPanel, plans=[];
      const current=()=>visible && dialog.open && currentPanel===origin;
      try {
        for(const s of seasons){
          const response=await deps.getJson('/api/offline',{view:'season',...keyBody(s)},{timeoutMs:30000});
          if(!current())return;
          const full=response.items?.[0];
          if(!response.canManage || response.shelf || response.items?.length!==1 || !full ||
              seasonKey(full)!==seasonKey(s) || groupKey(full)!==groupKey(s) || s.season!==full.season ||
              !writable(full) || (hideAdult()&&isAdult(full)))throw new Error('剧目或管理权限已变化，请刷新后重新核对。');
          if(full.keep||full.active)throw new Error(seasonName(full)+'已保护或正在处理。未删除任何视频。');
          if(seasonRemovable(full))plans.push(full);
        }
        if(!plans.length)throw new Error('没有可删除的本地文件。');
        preview(plans,false,null,true);
      }catch(error){if(current())removalError(error);}
    }
    function preview(seasons,watchedOnly,picking,whole=false,mergedOriginals=false) {
      if(!canRemove())return;
      const batch=whole && (view?.kind==='storage'||editing&&!view&&data.shelf);
      const viewer=deps.viewer?.(),adult=!hideAdult();
      const allowed=()=>canRemove()&&viewer===deps.viewer?.()&&adult===!hideAdult();
      const verifiedStorage=view?.kind==='storage'&&!whole&&(watchedOnly||mergedOriginals)&&seasons.every(s=>storageChecked.has(s));
      if (!batch && !verifiedStorage && seasons.some(s=>s.summary)) return message('请先核对本地文件');
      if (lock) return message('上一项操作还在处理');
      if(whole && seasons.some(s=>!writable(s)||s.keep||s.active))return message('有保护、只读或使用中的季，请重新核对范围');
      // 精简书架只带续播锚点，不能据此列出待删分集。混合了已打开的完整季时也统一按季核对。
      const plans=batch ? seasons.filter(seasonRemovable).map(s=>({
        s,count:s.summary?s.ready:s.episodes.filter(ready).length,movie:!!s.merged
      })) : seasons.filter(s=>writable(s)&&!s.keep&&!s.active).map(s=>({
        s,eps:s.episodes.filter(ep=>(verifiedStorage||ready(ep))&&(!watchedOnly||ep.cleanable)&&(!picking||picking.has(ep.id)))
      })).filter(v=>v.eps.length||whole&&seasonRemovable(v.s));
      if (!plans.length) return message('没有可清理的分集');
      const groups=plans.map(({s,eps,count,movie})=>batch?
        {...keyBody(s),groupId:groupKey(s),season:s.season,updatedAt:s.updatedAt,ready:count,merged:movie,includeMerged:true}:
        {...keyBody(s),ids:eps.map(v=>v.id),...(whole?{includeMerged:true}:mergedOriginals?{mergedOriginals:true}:{})});
      const merged=whole?plans.filter(v=>batch?v.movie:v.s.merged?.file).length:0;
      const count=total(plans,v=>batch?v.count:v.eps.length);
      panel('核对清理范围',note('正在核对分集及保护状态…'));
      submit('preview',{groups,watchedOnly,...(whole&&{removeSeasonFiles:true}),...(batch&&{wholeSeasons:true,adult})},result=>{
        const verified=result.seasons;
        const media=whole&&seasonRemoval(result);
        if (!allowed() || !result.token || (whole&&!media) || result.count!==count+merged || (result.mergedCount||0)!==merged ||
            batch && (!Array.isArray(verified)||verified.length!==plans.length||plans.some(({s,count,movie},i)=>{
              const row=verified[i];
              return !row||seasonKey(row)!==seasonKey(s)||row.merged!==movie||!Array.isArray(row.numbers)||
                row.numbers.length!==count||row.numbers.some(n=>!Number.isSafeInteger(n)||n<1);
            }))) {
          panel('清理范围已变化',note('未删除文件。请刷新列表，重新选择。'));
          return;
        }
        if(whole&&!result.count&&!media.count&&!media.folders){
          panel('没有可清理的文件',note(media.notice),button('关闭',closePanel,'of-link of-full'));return;
        }
        const scope=[count&&count+' 集',merged&&merged+' 个合并长视频',media?.count&&media.count+' 份资料'].filter(Boolean).join('、')||
          media.folders+' 个空目录';
        const origin=view;
        const storageSeries=whole&&view?.kind==='storage';
        panel(result.recycle?'确认移入回收区':'确认清理范围',
          storageSeries&&el('h3','',plans[0].s.seriesName||plans[0].s.title),
          el(storageSeries?'p':'h3','',scope+' · 共 '+bytes(result.bytes+(media?.bytes||0))),
          ...plans.map(({s,eps,movie},i)=>{
            const checked=batch?verified[i].numbers.map(number=>({number})):eps;
            return line(storageSeries?seasonName(s):caption(s),[checked.length?'第 '+ranges(checked)+' 集':'',
              whole&&(batch?movie:s.merged?.file)?'合并长视频':'',checked.length&&fileHint(s),
              whole&&!checked.length&&!(batch?movie:s.merged?.file)&&'本季视频已清理'].filter(Boolean).join('、'),small(sourceTitle(s)));
          }),
          whole&&note(media.notice),
          note(result.recycle?'将移入本卷回收区，保留 '+result.recycle.days+' 天。此操作影响所有账号，不释放空间。可在空间管理中恢复。移除的分集不会自动补回。':
            mergedOriginals?'将删除所选季的原始分集，保留本地合并长视频、资料和订阅。已核验章节可从合集定位，其余单集可在线播放，不会自动补回。操作影响所有账号，无法撤销。':
            whole?'删除影响所有账号，无法撤销。保留订阅和观看记录，已删除的集不会自动补回。删完全部本地视频后，本剧将移出本地观看。':
            '删除共享视频会影响所有账号，无法撤销。删完本剧全部视频后将移出本地观看。保留资料和订阅，已删除的集不会自动补回。已有合并长视频将保留。'),
          button('取消',closePanel,'of-link of-full'),
          button((result.recycle?'确认移入回收区 · ':'确认删除 ')+scope,()=>{
            if(!allowed())return panel('清理范围已变化',note('未删除文件。请刷新列表，重新选择。'));
            if(whole)panel('正在清理整季文件',note(scope+'。核对文件及创建恢复检查点可能需要几分钟，请勿重复提交。'));
            return submit('confirm',{token:result.token},()=>{
              selected.clear(); editing=false;
              const updated=origin?.season&&lookup(seasonKey(origin.season));
              if(origin?.kind==='storage')storage();
              else if(shelfBook(updated))details(updated,'info',origin.start);else showList();
            });
          },'btn ghost danger of-full'));
      },true);
    }

    // 关闭播放器后只同步当前页面需要的进度，避免每次退出都核对全库。
    function resumeList() {
      if (!visible) return;
      if (view?.kind==='detail') {
        const {season,tab,start,picking}=view;
        return loadSeason(season,full=>details(full,tab,start,picking,true));
      }
      return refresh(false,true);
    }
    function cancelSelection() {
      if (view?.picking) return details(view.season,view.tab,view.start);
      selected.clear(); editing=false; render();
    }
    function seasonsForPlayer(s){
      if(!visible||!s)return [];
      const b=shelfBook(s);
      return (b?.present||[]).map(v=>({text:seasonName(v),current:seasonKey(s)===seasonKey(v),choose:()=>{
        const season=lookup(seasonKey(v));
        if(visible&&season&&shelfBook(season))details(season);
      }}));
    }
    function clearRecommendations() {
      const node=toolbar.querySelector('[data-taste-recommendations]');
      if(!node)return;
      node.dataset.epoch=String(Number(node.dataset.epoch||0)+1);
      node.hidden=true;
      node.replaceChildren();
    }
    return {open, close, refresh, resumeList, resetReveal, clearRecommendations, refreshUpcoming, showList, restoreRoute, dialog, closePanel,seasonsForPlayer,
      selecting:()=>!!(view?.picking || editing),cancelSelection};
  };
  window.createOffline.seasonRemoval=seasonRemoval;
})();
