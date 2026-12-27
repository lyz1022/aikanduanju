// 用户主动启用的网页电视模式。只接管方向、确定、返回与媒体键，继续使用原站的页面和播放器。
(() => {
  'use strict';
  const $=id=>document.getElementById(id);
  const html=document.documentElement, toggle=$('tvLayoutToggle'), pref='aikan.tv.layout.v1';
  const candidates='button,a[href],summary,input:not([type=hidden]),textarea,select,[role=button][tabindex="0"],[role=switch][tabindex="0"]';
  const control='input:not([type=checkbox]):not([type=radio]):not([type=range]),textarea,[contenteditable="true"]';
  const hidden='[hidden],.hidden,[aria-hidden="true"],[inert]';
  const remembered=new Map(),slots=new Map(),nav=new Map(),identities=new WeakMap(),arrows=['ArrowLeft','ArrowRight','ArrowUp','ArrowDown'];
  let enabled=false,api,scope,observer,tick=0,seek=null,waiting,shouldRestore=false,choice,typing=false;
  const visible=n=>{
    if(!n?.isConnected||n.disabled||n.matches('[aria-disabled=true],.disabled')||n.closest(hidden))return false;
    if(n.checkVisibility&&!n.checkVisibility({opacityProperty:true,visibilityProperty:true}))return false;
    if(!n.getClientRects().length)return false;
    const style=getComputedStyle(n);
    return style.visibility==='visible'&&style.opacity!=='0';
  };
  function layer(){
    const dialog=[...document.querySelectorAll('dialog[open]')].at(-1);
    if(dialog)return {key:dialog.id||'dialog',root:dialog};
    const modal=[...document.querySelectorAll('.modal:not(.hidden),#gate:not(.hidden)')].filter(visible).at(-1);
    if(modal)return {key:modal.id||'modal',root:modal};
    const player=$('player');
    if(player&&!player.classList.contains('hidden')){
      for(const id of ['qualityMenu','rateMenu','pEpisodePanel','playerError']){
        const n=$(id);
        if(n&&visible(n))return {key:id,root:n,player:true};
      }
      const idle=player.querySelector('.player-inner').classList.contains('ui-idle');
      return {key:idle?'idle':'player',root:player,player:true};
    }
    const menu=document.querySelector('.tbmenu.open .menupanel');
    if(menu&&visible(menu))return {key:menu.parentElement.id,root:menu,menu:true};
    const key=api.mode();
    return {key,root:document,page:true};
  }
  function eligible(n,group){
    if(!n||!group.root.contains(n)||!n.matches(candidates)||!visible(n))return false;
    if(group.page&&!(n.closest('.topbar,#main,#detail,#settings')))return false;
    if(group.key==='player'&&(!n.closest('.p-bar,.p-top')||n.id==='pVolume'))return false;
    return !n.closest('.ak-picker-options[hidden]');
  }
  function items(g){
    if(g.key==='idle')return [];
    return [...g.root.querySelectorAll(candidates)].filter(v=>eligible(v,g));
  }
  const region=n=>n.closest('#grid,.of-grid,#homeShelves,.ak-activity-row,#dEps,.of-episodes,#pEpList,.p-bar,.menupanel,.topbar,.of-local-seasons,.of-tabs,#dSeasons');
  function identity(n){
    if(!n)return '';
    if(n.id)return '#'+n.id;
    if(identities.has(n))return identities.get(n);
    const c=n.closest('.card,.of-grid article');
    if(c)return JSON.stringify([c.dataset.source,c.dataset.id,identities.get(c),n.classList.contains('of-cover')]);
    return JSON.stringify([n.tagName,n.className,n.getAttribute('aria-label'),n.dataset.number,n.textContent.slice(0,128)]);
  }
  function remember(n,g=scope){
    if(!g||!n||!eligible(n,g))return;
    const row={n,id:identity(n),top:window.scrollY};
    remembered.set(g.key,row);
    if(n.closest('.topbar'))nav.set(g.key,n);
    else if(g.page)slots.set(g.key,row);
  }
  function recall(saved,g){
    if(!saved)return;
    if(eligible(saved.n,g)&&identity(saved.n)===saved.id)return saved.n;
    return items(g).find(n=>identity(n)===saved.id);
  }
  function visibleArea(n,g){
    const target=n.closest('.of-grid article')||n;
    target.scrollIntoView({behavior:'instant',block:'nearest',inline:'nearest'});
    if(!g.page||n.closest('.topbar'))return;
    const edge=innerHeight*.05+8;
    const bar=document.querySelector('.topbar')?.getBoundingClientRect().bottom||0;
    const rect=target.getBoundingClientRect();
    const min=Math.max(edge,bar+10),max=innerHeight-edge;
    const delta=rect.bottom>max?rect.bottom-max:rect.top<min?rect.top-min:0;
    if(delta)window.scrollBy(0,delta);
  }
  function focus(n,g=scope){
    if(!eligible(n,g))return false;
    if(document.activeElement!==n)n.focus({preventScroll:true});
    if(n!==document.activeElement)return false;
    visibleArea(n,g);
    remember(n,g);
    return true;
  }
  function entry(g,contents=false){
    const find=sel=>[...g.root.querySelectorAll(sel)].find(n=>eligible(n,g));
    const first=(...selectors)=>selectors.map(find).find(Boolean);
    if(g.menu)return find('button');
    if(g.key==='akTVPicker')return first('[aria-pressed=true]','button');
    if(g.key==='qualityMenu')return first('.qitem.active','[data-picture][aria-current=true]','.qitem','[data-picture]','button');
    if(g.key==='rateMenu')return first('[aria-checked=true],.active','button');
    if(g.key==='player')return $('btnPlayToggle');
    if(g.key==='pEpisodePanel')return first('.p-epbtn.current','.p-epbtn','button');
    if(g.key==='playerError')return first('#btnPlayerRetry','button');
    if(!g.page)return find('[autofocus]')||items(g)[0];
    if(g.key==='settings')return $('tvLayoutToggle');
    if(g.key==='detail')return first('#dStart','#dResume button','#dSeasons button','.ep-play','#btnBack');
    if(g.key==='offlineDetail')return first('.of-local-seasons .active','.of-local-seasons button','.of-episodes button','.of-media button','#offlinePage .back');
    if(contents){
      if(g.key==='offline')return first('.of-grid .of-name','#offlinePage .of-filters select','#offlinePage button');
      return first('#akActivity .ak-activity-card','#featuredPlay','#grid .card','#homeShelves .card','#chips button');
    }
    return first('.navbtn.active','#btnHome','#brand','#q');
  }
  function reconcile(){
    if(!enabled)return;
    const g=layer(),from=scope;
    const changed=from?.key!==g.key||from?.root!==g.root;
    scope=g;
    const active=document.activeElement;
    if(g.key==='idle'){
      typing=false;
      if(active!==$('pStage'))$('pStage').focus({preventScroll:true});
      return;
    }
    if(waiting){
      if(waiting.key!==g.key||performance.now()>waiting.until)waiting=null;
      else {
        const target=recall(waiting.row,g);
        if(target){
          const saved=waiting.row;
          waiting=null;
          window.scrollTo(0,saved.top);
          if(focus(target,g))return;
        }
      }
    }
    if(!changed&&!shouldRestore&&eligible(active,g))return;
    typing=false;
    const saved=remembered.get(g.key);
    const restore=shouldRestore||from?.player&&(!g.player||g.key==='player'&&from.key!=='idle')||from?.menu||
      (!from?.page&&!g.player&&!!from)||g.page&&['detail','offlineDetail','settings'].includes(from?.key);
    shouldRestore=false;
    if(restore&&saved){
      const anchor=recall(saved,g);
      if(!anchor&&g.page&&!waiting)waiting={key:g.key,row:saved,until:performance.now()+3500};
      if(anchor){
        if(g.page&&Number.isFinite(saved.top))window.scrollTo(0,saved.top);
        if(focus(anchor,g))return;
      }
    }
    if(!changed&&saved&&focus(recall(saved,g),g))return;
    if(!changed&&eligible(active,g))return;
    if(focus(entry(g),g))return;
    focus(items(g)[0],g);
  }
  function schedule(){
    if(!enabled||tick)return;
    tick=requestAnimationFrame(()=>{tick=0;reconcile();});
  }
  function move(key,g){
    if(!eligible(document.activeElement,g))reconcile();
    const current=document.activeElement;
    if(!eligible(current,g))return;
    const down=key==='ArrowDown',up=key==='ArrowUp',vertical=up||down,sign=down||key==='ArrowRight'?1:-1;
    const top=!!current.closest('.topbar');
    if(g.page&&top&&down){
      if(focus(recall(slots.get(g.key),g),g)||focus(entry(g,true),g))return;
    }
    if(g.player&&g.key==='player'){
      if(up)return focus($('btnClosePlayer'),g);
      if(down&&current.id==='btnClosePlayer')return focus($('btnPlayToggle'),g);
    }
    const from=current.getBoundingClientRect(),local=region(current);
    let best=Infinity,to;
    const axis=vertical?'y':'x',cross=vertical?'x':'y',size=vertical?'height':'width',breadth=vertical?'width':'height';
    for(const candidate of items(g)){
      if(candidate===current)continue;
      const main=!!candidate.closest('.topbar');
      if(top!==main&&(!vertical||main&&!up||top&&!down))continue;
      if(!vertical&&local&&local.matches('#pEpList,.of-episodes,#dEps,.ak-activity-row,.of-grid,#grid,.p-bar')&&region(candidate)!==local)continue;
      const r=candidate.getBoundingClientRect();
      const distance=sign*(r[axis]+r[size]/2-from[axis]-from[size]/2);
      if(distance<Math.min(from[size],r[size])*.5)continue;
      const offset=Math.abs(r[cross]+r[breadth]/2-from[cross]-from[breadth]/2);
      const gap=Math.max(0,offset-(r[breadth]+from[breadth])/2);
      if(!vertical&&gap>1)continue;
      const forward=Math.max(0,distance-(r[size]+from[size])/2);
      const score=forward+distance*.15+offset*.43+gap*2+(main!==top?32:0);
      if(score<best){best=score;to=candidate;}
    }
    const lastNav=nav.get(g.key);
    if(to?.closest('.topbar')&&up&&!top&&eligible(lastNav,g))to=lastNav;
    if(!to&&up&&g.page&&!top)to=lastNav||entry(g);
    if(to)focus(to,g);
  }
  // 原有 select 仍负责季、分组和页码切换。电视只提供可见的遥控器选择层。
  function picker(select){
    if(choice||!select.options.length)return;
    const dialog=$('akTVPicker'),title=$('akTVPickerTitle'),list=$('akTVPickerOptions');
    const source=layer().key;
    choice={select,source};
    title.textContent=select.getAttribute('aria-label')||select.title||'请选择';
    const pick=(index)=>{
      if(!choice||select.disabled||!select.isConnected||select.options[index]?.disabled)return;
      choice=null;dialog.close();
      const local=!!select.closest('.of-range');
      select.selectedIndex=index;
      select.dispatchEvent(new Event('change',{bubbles:true}));
      scope=layer();
      const selector=source==='pEpisodePanel'&&select.classList.contains('ak-ranges')?'#pEpList .p-epbtn:not([hidden])':
        select.id==='ak-detail-range'?'#dEps .ep-play':local?'.of-episodes button':'';
      if(selector){
        const first=[...document.querySelectorAll(selector)].find(n=>eligible(n,scope));
        if(focus(first,scope))return;
      }
      schedule();
    };
    const options=[...select.options].map((opt,i)=>{
      const b=document.createElement('button');
      b.type='button';b.textContent=opt.label;b.disabled=opt.disabled;
      b.setAttribute('aria-pressed',String(i===select.selectedIndex));
      b.onclick=()=>pick(i);
      return b;
    });
    list.replaceChildren(...options);
    dialog.showModal();reconcile();
  }
  function closePicker(){
    const target=choice?.select;
    choice=null;
    if($('akTVPicker').open)$('akTVPicker').close();
    if(enabled&&target){
      scope=layer();
      if(!focus(target,scope))schedule();
    }
  }
  function finishSeek(commit){
    if(!seek)return;
    const {video,target,id,src}=seek;
    seek=null;
    $('pSeekHint').classList.add('hidden');
    globalThis.aikanPlayMetrics?.drag(false);
    if(commit&&video===$('video')&&src===video.currentSrc&&id===api.episode()&&layer().key==='idle'){
      video.currentTime=target;
    }
  }
  function preview(key){
    const video=$('video'),id=api.episode();
    if(!video||!Number.isFinite(video.duration))return;
    if(seek&&(id!==seek.id||video.currentSrc!==seek.src||video!==seek.video))finishSeek(false);
    if(!seek){
      const ranges=video.seekable,from=video.currentTime;
      let range;
      for(let n=0;n<ranges.length;n++){
        const min=ranges.start(n),max=Math.min(video.duration,ranges.end(n))-.2;
        if(from>=min&&from<=max+.2&&max>min){range={min,max};break;}
      }
      if(!range)return;
      globalThis.aikanPlayMetrics?.drag(true);
      seek={video,id,src:video.currentSrc,target:from,from,...range};
    }
    const direction=key==='ArrowLeft'?-1:1;
    seek.key=key;
    seek.target=Math.max(seek.min,Math.min(seek.max,seek.target+direction*10));
    const hint=$('pSeekHint');
    hint.textContent=api.duration(seek.target)+' / '+api.duration(video.duration);
    hint.style.setProperty('--position',(seek.target/video.duration*100)+'%');
    hint.classList.remove('hidden');
  }
  function back(g){
    if(choice){closePicker();return;}
    if(typing){typing=false;return;}
    if(g.menu){api.closeMenus();shouldRestore=true;schedule();return;}
    if(g.key==='player'){
      const box=g.root.querySelector('.player-inner');
      box.classList.remove('ui-sticky');box.classList.add('ui-idle');reconcile();return;
    }
    shouldRestore=true;
    if(api.back())return;
    if(g.key==='idle')$('btnClosePlayer').click();
    else if(g.key==='qualityMenu')api.closeQuality();
    else if(g.key==='rateMenu')api.closeRate();
    else if(g.key==='pEpisodePanel')$('btnEpClose').click();
    else if(g.key==='detail')$('btnBack').click();
    else if(g.key==='settings')$('btnSettingsBack').click();
    else if(g.key==='offlineDetail')g.root.querySelector('#offlinePage .back')?.click();
    else if(g.page)focus(entry(g),g);
    schedule();
  }
  const remoteKey=e=>e.key&&e.key!=='Unidentified'?e.key:
    ({4:'GoBack',19:'ArrowUp',20:'ArrowDown',21:'ArrowLeft',22:'ArrowRight',23:'Enter',37:'ArrowLeft',38:'ArrowUp',39:'ArrowRight',40:'ArrowDown',85:'MediaPlayPause'})[e.keyCode];
  function down(e){
    if(!enabled||e.defaultPrevented||e.isComposing||e.ctrlKey||e.altKey||e.metaKey)return;
    waiting=null;
    const key=remoteKey(e),g=layer();
    const backKey=['Escape','BrowserBack','GoBack','Backspace'].includes(key)||e.keyCode===461||e.keyCode===10009;
    const enter=key==='Enter'||key==='Accept'||key==='Select'||e.keyCode===23;
    const media=key==='MediaPlayPause'||key==='MediaPlay'||key==='MediaPause';
    if(!backKey&&!enter&&!arrows.includes(key)&&!(g.player&&media))return;
    if(e.target.matches?.(control)){
      if(typing&&key==='Backspace')return;
      if(enter&&!typing){typing=true;return;}
      if(typing&&(key==='ArrowLeft'||key==='ArrowRight'||enter)){
        if(enter)typing=false;
        return;
      }
      if(arrows.includes(key))typing=false;
    }
    e.preventDefault();e.stopImmediatePropagation();
    if((enter||backKey)&&e.repeat)return;
    if(seek&&(!g.player||g.key!=='idle'||(key!=='ArrowLeft'&&key!=='ArrowRight')))finishSeek(false);
    if(g.player&&media){
      if(!e.repeat&&(key==='MediaPlayPause'||$('video').paused===(key==='MediaPlay')))api.play();
      return;
    }
    if(backKey){back(g);return;}
    if(g.key==='idle'){
      if(enter)api.play();
      else if(key==='ArrowLeft'||key==='ArrowRight')preview(key);
      else{api.wake();scope=layer();focus($('btnPlayToggle'));}return;
    }
    if(g.key==='player')api.wake();
    if(scope?.key!==g.key)reconcile();
    if(!enter){move(key,g);return;}
    const target=document.activeElement;
    if(!eligible(target,g))return reconcile();
    remember(target,g);
    if(target.tagName==='SELECT')return picker(target);
    target.click();schedule();
  }
  const up=e=>{if(seek&&remoteKey(e)===seek.key){e.preventDefault();e.stopImmediatePropagation();finishSeek(true);}};
  const cancel=()=>{typing=false;finishSeek(false);};
  const changed=e=>{if(enabled&&e.target.matches?.(candidates)&&scope&&scope.key===layer().key)remember(e.target);};
  const pop=()=>{if(enabled){shouldRestore=true;schedule();}};
  function set(on,save=false){
    if(save)try{localStorage.setItem(pref,on?'1':'0');}catch{}
    toggle.setAttribute('aria-checked',String(on));
    toggle.textContent=on?'已开启':'已关闭';
    if(on===enabled)return;
    enabled=on;
    html.toggleAttribute('data-tv-layout',on);
    const listen=on?'addEventListener':'removeEventListener';
    for(const [name,handler] of [['keydown',down],['keyup',up],['popstate',pop],['blur',cancel],['focusin',changed],['resize',schedule]])
      window[listen](name,handler,true);
    document[listen]('visibilitychange',cancel);
    if(!on){
      observer?.disconnect();cancelAnimationFrame(tick);tick=0;
      closePicker();cancel();remembered.clear();slots.clear();nav.clear();scope=waiting=null;shouldRestore=false;
      $('pStage').removeAttribute('tabindex');
      return;
    }
    $('pStage').tabIndex=-1;
    observer=new MutationObserver(records=>{
      if(records.some(r=>r.type==='attributes'||[...r.addedNodes,...r.removedNodes].some(n=>n.nodeType===1)))schedule();
    });
    observer.observe(document.body,{childList:true,subtree:true,attributes:true,attributeFilter:['hidden','open','class','aria-hidden','disabled','inert']});
    schedule();
  }
  window.AikanTV={
    enabled:()=>enabled,
    identify:(node,...parts)=>{if(enabled)identities.set(node,JSON.stringify(parts));},
    attach(hooks){
      api=hooks;
      toggle.addEventListener('click',()=>set(!enabled,true));
      $('akTVPicker').addEventListener('cancel',e=>{e.preventDefault();closePicker();});
      $('akTVPicker').addEventListener('close',()=>{if(choice)closePicker();$('akTVPickerOptions').replaceChildren();});
      let on=false;
      try{on=localStorage.getItem(pref)==='1';}catch{}
      set(on);
    }
  };
})();
