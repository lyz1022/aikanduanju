// 页面只消费正式应用已过滤的片单。跨源历史、播放身份和目录仍交给原有控制器。
window.createDiscovery = function (app) {
  'use strict';
  const {$, state, cur, makeIcon, tagList, histGet, sourceLabel} = app;
  const button = (text, fn, icon) => {
    const b = document.createElement('button');
    b.type = 'button';
    if (icon) b.append(makeIcon(icon));
    b.append(text);
    b.addEventListener('click', fn);
    return b;
  };
  const sourceIcons = {
    __all:'layers', hongguo:'clapperboard', huolong:'play', haokan:'monitor',
    qimao:'bookmark', xifan:'star', hema:'flame'
  };
  function choices() {
    const host = $('sourceChoices');
    host.replaceChildren();
    for (const option of $('sourceSelect').options) {
      const id = option.value;
      const b = button(id === '__all' ? '全部源' : option.text, () => {
        if (id === cur()) {
          app.closeMenus(); app.closeMobileMenu();
          if (state.mode === 'offline' || document.documentElement.dataset.management) app.loadHome();
          return;
        }
        $('sourceSelect').value = id;
        $('sourceSelect').dispatchEvent(new Event('change', {bubbles:true}));
      }, sourceIcons[id] || 'clapperboard');
      b.dataset.source = id;
      b.setAttribute('aria-pressed', String(id === cur()));
      host.append(b);
    }
  }
  const management = () => window.AikanManagement;
  $('navTasks').onclick = () => app.openDownloads();
  $('navSubs').onclick = () => app.openSubscriptions();
  $('akSettingsLinks').addEventListener('click', e => {
    const action=e.target.closest('[data-command]');
    if (action) $(action.dataset.command).click();
  });
  // 关闭管理视图再进行页面跳转，保留原有的站内返回栈。
  document.querySelector('.topbar').addEventListener('click', e => {
    if (e.target.closest('#brand,#btnHome,#btnRecommend,#btnForYou,#btnOffline,#btnSettings,#btnSearch')) management()?.close();
  },true);
  const input=$('q'), box=input.parentElement, popup=document.createElement('div');
  popup.id='searchSuggestions'; popup.className='ak-suggest'; popup.hidden=true;
  popup.setAttribute('role','group'); popup.setAttribute('aria-label','搜索建议');
  input.setAttribute('aria-controls',popup.id); box.append(popup);
  const top=box.closest('.tb-main'),cancel=$('searchCancel'),submitButton=$('btnSearch');
  const compact=window.matchMedia('(max-width:680px)');
  const smallScreen=()=>compact.matches&&!document.documentElement.hasAttribute('data-tv-layout');
  // 软键盘在部分浏览器只缩小 visualViewport。按实际可见窗口限制建议列表。
  function fitSuggestions(){
    const open=top.classList.contains('search-editing');
    // 本地观看有独立的提示词。常规搜索收起后按输入区实际净宽选择短提示。
    if(input.getAttribute('aria-label')==='搜索剧名'){
      const hint=!open&&smallScreen()&&input.clientWidth<64?'搜索':'搜索剧名';
      if(input.placeholder!==hint)input.placeholder=hint;
    }
    if(!open||!smallScreen())return;
    const viewport=window.visualViewport;
    const end=viewport?viewport.offsetTop+viewport.height:window.innerHeight;
    const space=Math.max(0,Math.floor(end-box.getBoundingClientRect().bottom-20));
    box.style.setProperty('--suggest-height',space+'px');
  }
  function editing(on){
    top.classList.toggle('search-editing',on);
    if(!on)box.style.removeProperty('--suggest-height');
    fitSuggestions();
  }
  fitSuggestions();
  window.visualViewport?.addEventListener('resize',fitSuggestions);
  window.visualViewport?.addEventListener('scroll',fitSuggestions);
  window.addEventListener('resize',fitSuggestions);
  for(const b of [cancel,submitButton])b.addEventListener('mousedown',e=>{
    if(e.button===0&&top.classList.contains('search-editing'))e.preventDefault();
  });
  cancel.addEventListener('click',()=>{
    if(state.mode!=='offline')input.value=state.mode==='search'?state.q||'':'';
    dismissSearch();
  });
  box.addEventListener('click',e=>{
    if(e.target.closest('#btnSearch')&&smallScreen()&&!input.value.trim()){
      e.stopPropagation();input.focus();
    }
  },true);
  const submit=()=>{dismiss();return (app.submitSearch||app.doSearch)();};
  const norm=s=>s.trim().normalize('NFKC').toLowerCase();
  const legacyId=it=>JSON.stringify([it.source||cur(),String(it.id)]);
  function scope(){
    if(window.aikanFamily?.limited())return null;
    const owner=app.searchOwner?.();
    return owner ? {key:'hg_search_history_v1:'+owner,mode:app.searchAdult()?'adult':'general'} : null;
  }
  function active(s) {const now=scope();return s?.key===now?.key && s?.mode===now?.mode;}
  // LAN 上的 HTTP 页面也需要同步的稳定指纹。64 位 FNV-1a 仅避免保存已删词的明文，不是加密。
  function titleKey(s,term){
    let hash=0xcbf29ce484222325n;
    for(const c of s.key+'\0'+norm(term))hash=BigInt.asUintN(64,(hash^BigInt(c.codePointAt(0)))*0x100000001b3n);
    return hash.toString(16).padStart(16,'0');
  }
  function read(s){
    let obj;
    try{obj=s && JSON.parse(localStorage.getItem(s.key));}catch(_){}
    const strings=k=>Array.isArray(obj?.[k])?obj[k].filter(x=>typeof x==='string'):[];
    const validKey=k=>typeof k==='string' && /^[a-f0-9]{16}$/.test(k);
    const data={general:strings('general'),adult:strings('adult'),hidden:strings('hidden'),
      hiddenTitles:strings('hiddenTitles').filter(validKey),
      hiddenRecords:Array.isArray(obj?.hiddenRecords)?obj.hiddenRecords.filter(r=>Array.isArray(r)&&r.length===2&&typeof r[0]==='string'&&validKey(r[1])):[]};
    // 兼容仅有旧 ID 屏蔽的存储：已知剧名时将 ID 与标题指纹关联。不可见的旧 ID 继续保留。
    if(s && data.hidden.length){
      const titles=new Map(app.visibleHistory().filter(it=>it.id&&it.title).map(it=>[legacyId(it),titleKey(s,it.title)]));
      const found=data.hidden.filter(id=>titles.has(id));
      if(found.length){
        data.hiddenRecords.push(...found.map(id=>[id,titles.get(id)]));
        data.hiddenTitles=[...new Set([...data.hiddenTitles,...found.map(id=>titles.get(id))])];
        data.hidden=data.hidden.filter(id=>!titles.has(id));
        save(s,data);
      }
    }
    return data;
  }
  function save(s,data){
    if(!s||!active(s))return false;
    try{localStorage.setItem(s.key,JSON.stringify(data));return true;}catch(_){return false;}
  }
  // 旧版本把可见观看记录当作搜索建议。屏蔽标题及原来源/作品 ID，但绝不改观看记录。
  const matchingIds=title=>new Set(app.visibleHistory().filter(it=>it.id && norm(it.title||'')===norm(title)).map(legacyId));
  function dismiss(){popup.hidden=true;popup.replaceChildren();}
  function dismissSearch(){
    editing(false);
    if(box.contains(document.activeElement))document.activeElement.blur();
    dismiss();
  }
  function commitSearch(title){
    if(smallScreen())dismissSearch();else dismiss();
    const s=scope();
    if(!s || !title || (s.mode==='general'&&app.isAdult({title})))return;
    const data=read(s), term=norm(title), key=titleKey(s,title), ids=matchingIds(title);
    if(title.length<=256)data[s.mode]=[title,...data[s.mode].filter(t=>norm(t)!==term)].slice(0,40);
    data.hiddenTitles=data.hiddenTitles.filter(k=>k!==key);
    data.hidden=data.hidden.filter(id=>!ids.has(id));
    // 即便原作品 ID 已经不在当前观看记录中，主动搜索该词也能解除与其关联的屏蔽。
    data.hiddenRecords=data.hiddenRecords.filter(([id,k])=>k!==key&&!ids.has(id));
    save(s,data);
  }
  function choose(title,icon,fn){
    const b=button('',fn,icon), label=document.createElement('span');
    label.className='ak-suggest-label';label.textContent=title;
    b.append(label);b.dataset.choice='';return b;
  }
  function distinguish(b,label,title){
    const badge=document.createElement('span');badge.className='ak-suggest-kind';badge.textContent=label;
    b.append(badge);b.setAttribute('aria-label',label+'：'+title);
  }
  function addHistory(title,s,action,duplicate=false,kind='query'){
    const row=document.createElement('div');row.className='ak-history-row';
    const main=choose(title,'history',()=>{if(active(s))action();else dismiss();});
    main.dataset.suggestionKind=kind==='query'?'history-query':'history-detail';
    if(duplicate)distinguish(main,'历史',title);
    const del=button('',()=>{
      if(!active(s))return dismiss();
      const data=read(s), term=norm(title), ids=matchingIds(title), key=titleKey(s,title);
      for(const mode of ['general','adult'])data[mode]=data[mode].filter(t=>norm(t)!==term);
      data.hiddenTitles=[...new Set([...data.hiddenTitles,key])];
      for(const id of ids)if(!data.hiddenRecords.some(r=>r[0]===id&&r[1]===key))data.hiddenRecords.push([id,key]);
      if(!save(s,data)){app.toast('未能保存本机搜索记录');return;}
      const buttons=[...popup.querySelectorAll('.ak-history-delete')];
      const i=buttons.indexOf(del), keyboard=document.activeElement===del;
      suggest();
      if(keyboard){const rest=popup.querySelectorAll('.ak-history-delete');
        (rest[Math.min(i,rest.length-1)]||input).focus();
        if(!popup.childElementCount)dismiss();
      }
    },'x');
    del.className='ak-history-delete';del.setAttribute('aria-label','删除搜索记录：'+title);
    row.append(main,del);popup.append(row);
  }
  function suggest(){
    dismiss();
    if (state.mode==='offline'||document.documentElement.dataset.management) return;
    if(app.isSeriesLink?.(input.value.trim())){
      if(app.canOpenShare()){
        popup.append(choose('核对红果剧目','search',submit));
        popup.hidden=false;
      }
      return;
    }
    const q=norm(input.value), s=scope(), data=read(s), seen=new Set(), terms=[];
    for(const title of s?data[s.mode]:[]){
      const key=norm(title);
      if(!key||seen.has(key)||!key.includes(q)||(!app.searchAdult()&&app.isAdult({title})))continue;
      seen.add(key);terms.push(title);
      if(terms.length===5)break;
    }
    const historyTerms=new Set(seen);
    // 输入时的即时片名匹配与历史词分别去重。即使两者同名，也要保留直接进入详情的操作。
    if(q)seen.clear();
    const items=q ? state.items||[] : s?app.visibleHistory():[];
    const hidden=new Set([...data.hidden,...data.hiddenRecords.map(r=>r[0])]), hiddenTitles=new Set(data.hiddenTitles);
    if(!q)for(const title of terms)addHistory(title,s,()=>{input.value=title;submit();});
    for(const it of items){
      if(seen.size>=5)break;
      const title=it.title||'',key=norm(title),src=it.source||cur();
      if(!title||!it.id||src==='__all'||seen.has(key)||!key.includes(q)||
        (!q&&(hidden.has(legacyId(it))||hiddenTitles.has(titleKey(s,title)))))continue;
      seen.add(key);
      const details=()=>{dismissSearch();app.openDetail(it.id,src);};
      if(q){
        const b=choose(title,'search',details);b.dataset.suggestionKind='detail';
        if(src==='hongguo'&&it.premiere?.status==='upcoming')distinguish(b,'待上线',title);
        else if(historyTerms.has(key))distinguish(b,'详情',title);
        popup.append(b);
      }else addHistory(title,s,details,false,'detail');
    }
    if(q){
      for(const title of terms)addHistory(title,s,()=>{input.value=title;submit();},seen.has(norm(title)));
      popup.append(choose('搜索「'+input.value.trim().slice(0,30)+'」','arrow-right',submit));
    }
    popup.hidden=!popup.childElementCount;
  }
  // WebKit 点击普通按钮时不把它设为焦点。若先让输入框失焦，focusout 会在 click 前拆掉整行。
  // 只取消主键按下的默认移焦，实际动作仍由 click 处理（触屏取消/滚动不会误提交）。
  popup.addEventListener('mousedown',e=>{if(e.button===0)e.preventDefault();});
  input.addEventListener('input',e=>{if(!e.isComposing)suggest();});
  input.addEventListener('compositionend',suggest);
  input.addEventListener('focus',()=>{editing(true);suggest();});
  box.addEventListener('focusout',e=>{if(!box.contains(e.relatedTarget)){editing(false);dismiss();}});
  box.addEventListener('keydown',e=>{
    if(e.isComposing||e.keyCode===229)return;
    if(popup.hidden){
      if(e.key==='Escape'&&smallScreen()){e.preventDefault();dismissSearch();}
      return;
    }
    if(e.key==='Escape'){e.preventDefault();input.focus();dismiss();return;}
    if(e.key==='ArrowDown'||e.key==='ArrowUp'){
      e.preventDefault();
      const options=[input,...popup.querySelectorAll('[data-choice]')];
      const i=options.indexOf(e.target.closest('.ak-history-row')?.querySelector('[data-choice]')||e.target);
      options[(i+(e.key==='ArrowDown'?1:-1)+options.length)%options.length].focus();
    }
  },true);
  document.addEventListener('pointerdown',e=>{if(!box.contains(e.target))dismiss();});
  window.addEventListener('storage',e=>{if(!popup.hidden && (!e.key||e.key===scope()?.key))suggest();});
  const main = $('homeHero');
  const refresh=$('hhRefresh');
  // 仅切换已过滤的当前片单。每次恢复可见或手动操作后都重新留出一整段阅读时间。
  const reduceMotion=matchMedia('(prefers-reduced-motion: reduce)');
  const interval=8000;
  let timer,daily,dayTimer,hovered=false,pressing=false,inView=!window.IntersectionObserver;
  function canAdvance(){
    return !hovered&&!pressing&&!document.hidden&&state.mode==='home'&&!daily?.busy&&
      !main.querySelector(':focus-visible')&&$('hhMore').getAttribute('aria-expanded')!=='true'&&
      !document.querySelector('html[data-tv-layout],html[data-management],#player:not(.hidden),.modal:not(.hidden),dialog[open],.tbmenu.open,.topbar.menu-open,.search-editing,#searchSuggestions:not([hidden])');
  }
  function canRotate(){
    return !reduceMotion.matches&&inView&&state.heroPool?.length>1&&!main.classList.contains('hidden')&&canAdvance();
  }
  function currentDaily(batch){
    return batch && daily===batch && batch.source===cur() && batch.owner===app.searchOwner() &&
      batch.adult===app.searchAdult() && !window.aikanFamily?.limited() && state.mode==='home';
  }
  function dailyVisible(){
    return currentDaily(daily) && (inView||!state.heroPool?.length) && canAdvance();
  }
  function setDaily(meta){
    // 以服务器距离下一次 04:00 的时长为准，设备时区或时钟偏差不影响换日。
    const remaining=meta?.nextAt-meta?.serverTime;
    const owner=app.searchOwner?.();
    daily=owner && typeof meta?.batch==='string' && meta.batch && !window.aikanFamily?.limited()
      ? {owner,source:cur(),adult:app.searchAdult(),batch:meta.batch,canShuffle:meta.canShuffle===true,
        due:Number.isFinite(remaining)&&remaining>0?Date.now()+remaining:0} : null;
    refresh?.classList.toggle('hidden',!daily?.canShuffle);
    refresh?.removeAttribute('aria-busy');
    schedule();
  }
  async function refreshDaily(manual){
    const prev=daily;
    if(!currentDaily(prev)||prev.busy||(manual?!prev.canShuffle:!dailyVisible()))return;
    const view=app.viewToken(),hero=state.heroItem;
    const current=()=>currentDaily(prev)&&view===app.viewToken()&&hero===state.heroItem;
    prev.busy=true;
    refresh?.setAttribute('aria-busy','true');
    schedule();
    try{
      const result=manual
        ? await app.tasteRequest('/api/for-you',{mode:'featured',source:prev.source,batch:prev.batch})
        : await app.firstHome();
      if(!current())return;
      const cards=manual?result?.items:result?.featured;
      if(!Array.isArray(cards)||!result.daily?.batch)throw new Error('未取得精选');
      if(result.daily.batch===prev.batch && app.sameFeatured(cards)){
        setDaily(result.daily);
        if(manual)app.toast('暂时没有更多精选');
      }else app.renderHeroPool(cards,result.daily,true);
    }catch{
      if(!current())return;
      if(manual)app.toast('精选更新失败，请稍后重试');
      if(prev.due<=Date.now())prev.due=Date.now()+5*60*1000;
    }finally{
      if(daily===prev){
        prev.busy=false;
        refresh?.removeAttribute('aria-busy');
        schedule();
      }
    }
  }
  refresh?.addEventListener('click',()=>refreshDaily(true));
  function schedule(){
    clearTimeout(timer);
    clearTimeout(dayTimer);
    if(daily?.due&&dailyVisible())dayTimer=setTimeout(()=>refreshDaily(false),Math.max(0,daily.due-Date.now()));
    if(canRotate())timer=setTimeout(()=>{if(canRotate())app.stepHero(1,true);},interval);
  }
  // 只让上一张海报翻出，避免翻动按钮和页码。保留已有图片节点，不重复请求旧封面。
  let pageTurn;
  function stopTurn(){
    if(!pageTurn)return;
    const {sheet,animations}=pageTurn;
    pageTurn=null;
    sheet.remove();
    for(const motion of animations)motion.cancel();
  }
  function turn(direction){
    stopTurn();
    const sheet=$('hhImg');
    if(!sheet?.animate||!sheet.complete||!sheet.naturalWidth||reduceMotion.matches||document.hidden||
        document.documentElement.hasAttribute('data-tv-layout')||main.classList.contains('hidden'))return;
    const right=direction>0;
    const incoming=new Image();
    incoming.alt='';incoming.referrerPolicy='no-referrer';
    sheet.posterWatch?.stop();
    sheet.posterGeneration=null;
    sheet.onerror=sheet.onload=null;
    sheet.removeAttribute('id');sheet.removeAttribute('title');
    sheet.className='hh-leaf';
    sheet.style.transformOrigin=right?'left center':'right center';
    incoming.id='hhImg';
    sheet.before(incoming);
    const easing='cubic-bezier(.24,.69,.24,1)';
    const fold=sheet.animate([
      {transform:'perspective(1600px) translateX(0) rotateY(0)',opacity:1},
      {transform:'perspective(1600px) translateX('+(-direction*42)+'%) rotateY('+(-direction*36)+'deg)',opacity:1,offset:.54},
      {transform:'perspective(1600px) translateX('+(-direction*103)+'%) rotateY('+(-direction*65)+'deg)',opacity:.82}
    ],{duration:440,easing});
    const animations=[fold,incoming.animate([{opacity:.68},{opacity:1}],{duration:410,easing})];
    const start=right?'inset(0 0 0 24%)':'inset(0 24% 0 0)';
    for(const text of main.querySelectorAll('.hh-title,.hh-data,.hh-synopsis')){
      animations.push(text.animate([{opacity:.08,clipPath:start},{opacity:1,clipPath:'inset(0)'}],
        {delay:60,duration:290,easing,fill:'backwards'}));
    }
    const current=pageTurn={sheet,animations};
    fold.onfinish=fold.oncancel=()=>{if(current===pageTurn)stopTurn();};
  }
  reduceMotion.addEventListener('change',()=>{if(reduceMotion.matches)stopTurn();schedule();});
  schedule();
  if(window.IntersectionObserver){
    const observer=new IntersectionObserver(([entry])=>{
      inView=entry.isIntersecting&&entry.intersectionRatio>=.35;
      schedule();
    },{threshold:.35});
    observer.observe(main);
  }
  document.addEventListener('visibilitychange',()=>{if(document.hidden)stopTurn();schedule();});
  main.addEventListener('pointerenter',e=>{if(e.pointerType==='mouse'){hovered=true;schedule();}});
  main.addEventListener('pointerleave',e=>{if(e.pointerType==='mouse'){hovered=false;schedule();}});
  main.addEventListener('pointerdown',()=>{pressing=true;schedule();});
  const release=()=>{if(pressing){pressing=false;schedule();}};
  window.addEventListener('pointerup',release,true);
  window.addEventListener('pointercancel',release,true);
  main.addEventListener('focusin',schedule);
  main.addEventListener('focusout',()=>queueMicrotask(schedule));
  const layers=new MutationObserver(schedule);
  for(const el of document.querySelectorAll('.modal,.tbmenu,.topbar,.tb-main,#player,#homeHero,#main,#content'))
    layers.observe(el,{attributeFilter:['class']});
  for(const el of document.querySelectorAll('dialog'))layers.observe(el,{attributeFilter:['open']});
  layers.observe(document.documentElement,{attributeFilter:['data-tv-layout','data-management']});
  layers.observe(popup,{attributeFilter:['hidden']});
  layers.observe($('hhMore'),{attributeFilter:['aria-expanded']});
  let touch;
  main.addEventListener('touchstart', e=>{
    touch = e.touches.length===1 && !e.target.closest('button') ? e.touches[0] : null;
  },{passive:true});
  main.addEventListener('touchcancel',()=>{touch=null;},{passive:true});
  main.addEventListener('touchend', e=>{
    if (!touch) return;
    const p=e.changedTouches[0],dx=p.clientX-touch.clientX,dy=p.clientY-touch.clientY;
    touch=null;
    if (Math.abs(dx)>Math.max(46,Math.abs(dy)*1.5)) $(dx>0?'hhPrev':'hhShuffle').click();
  },{passive:true});
  $('featuredPlay').onclick = () => {
    const it = state.heroItem;
    if (it) app.openDetail(it.id,it.source||cur(),true);
  };
  // 手机只展示一行摘要。只有一整句的简介也可能超宽，复用原有展开按钮。
  const summary=$('hhDesc'), more=$('hhMore');
  function measureSummary() {
    const clipped=more.classList.contains('hidden') &&
      (more.getAttribute('aria-expanded')==='true' || summary.scrollWidth>summary.parentElement.clientWidth+1);
    more.toggleAttribute('data-overflow',clipped);
  }
  if (window.ResizeObserver) new ResizeObserver(measureSummary).observe(summary.parentElement);
  else window.addEventListener('resize',measureSummary);
  function featured(it) {
    const source=it.source||cur(), entry=histGet(source,it.id);
    $('featuredPlay').querySelector('span').textContent = entry?.pos ?
      (entry.dur && entry.pos>=entry.dur-2?'重新播放':'继续观看') : '立即播放';
    if (source!=='hongguo' && !it.bang) $('hhKicker').textContent=sourceLabel(source)+' · 精选';
    main.classList.toggle('long-title',Array.from(it.title||'').length>16);
    schedule();
    requestAnimationFrame(measureSummary);
  }

  const host = $('homeShelves'), shuffle = $('akShuffle');
  const activity=window.AikanActivity?.create(app.activity);
  let observer, shelfEpoch=0;
  function clear() {
    activity?.clear();
    shelfEpoch++;
    observer?.disconnect();
    host.replaceChildren();
    if(host.parentElement!==$('content'))$('grid').after(host);
    shuffle.classList.add('hidden');
  }
  const heading = (text,label,click) => {
    const line=document.createElement('div'), h=document.createElement('h2');
    line.className='ak-heading';
    h.textContent=text;
    const link=button(label,click);
    link.className='ak-more';
    link.append(makeIcon('chevron-right'));
    line.append(h,link);
    return line;
  };
  function shelves() {
    clear();
    const grid=$('grid');
    if(state.mode==='home')activity?.load().catch(()=>{});
    if (!['home','foryou','recommend'].includes(state.mode) || !grid.childElementCount) return;
    const count=grid.childElementCount;
    shuffle.classList.toggle('hidden',count<2);
    if (state.mode!=='home') return;
    if (cur()==='hongguo' && /^(热播片单|热播榜|热播|热门|推荐|全部|短剧)$/.test($('lhTitle').textContent))
      $('lhTitle').textContent='热播剧场';
    const tabs = state.classes || [];
    if(count>6)grid.append(host);
    const group=['topic','genre','rank','channel'].find(g=>tabs.filter(x=>(x.group||'channel')===g&&x.id!==state.tid).length>=2);
    if (group) {
      const strip=document.createElement('div');
      strip.className='ak-topics';
      const picks=tabs.filter(x=>(x.group||'channel')===group&&x.id!==state.tid).slice(0,3);
      for (const tab of picks) {
        const b=button(tab.name,()=>app.loadCategory(tab.id));
        const img=document.createElement('img');
        img.alt='';
        // 仅用分类图或匹配该标签的本源剧集，无匹配时用题材默认图。
        const hit=state.items.find(v=>tagList(v.tags).includes(tab.name));
        img.referrerPolicy='no-referrer';
        img.loading='lazy';
        if (tab.cover||hit?.cover) app.bindPoster(img,tab.cover||hit?.cover,tab.name,null,[tab.name]);
        else img.src='/posters/'+['palace','city','immortal'][strip.childElementCount]+'.webp';
        b.prepend(img); b.append(makeIcon('chevron-right')); strip.append(b);
      }
      const labels={topic:'精选专题',genre:'题材精选',rank:'热门榜单',channel:'精选频道'};
      host.append(heading(labels[group],'推荐',app.loadRecommend),strip);
    }
    const source=cur(), epoch=shelfEpoch;
    const cards=Array.from(grid.querySelectorAll(':scope > .card'));
    if(cards.length<7) return;
    app.rankHome(state.items,source).then(items=>{
      if(epoch!==shelfEpoch || state.mode!=='home' || cur()!==source) return;
      const available=new Map(cards.map(card=>[card.dataset.id,card]));
      const cols=Math.max(1,getComputedStyle(grid).gridTemplateColumns.split(' ').length);
      const picks=items.filter(item=>available.has(String(item.id))).slice(0,cols);
      if(picks.length<2) return;
      const related=document.createElement('div');
      related.className='grid ak-recs';
      for(const item of picks){
        available.get(String(item.id)).remove();
        related.append(app.makeCard(item));
      }
      if(grid.classList.contains('compact')) related.classList.add('compact');
      host.append(heading('猜你喜欢','查看全部',app.loadForYou),related);
    }).catch(()=>{});
  }
  shuffle.onclick=()=>{
    if(state.mode==='foryou') return app.refreshForYou();
    const grid=$('grid'), cards=Array.from(grid.querySelectorAll(':scope > .card')), n=cards.length;
    if(n<2)return;
    const step=Math.min(Math.max(1,Math.floor(n/2)),getComputedStyle(grid).gridTemplateColumns.split(' ').length);
    for(let k=0;k<step;k++)grid.append(cards[k]);
  };
  return {clear,choices,turn,stopTurn,featured,setDaily,dailyState:()=>daily,shelves,commitSearch,dismissSearch,activity};
};
