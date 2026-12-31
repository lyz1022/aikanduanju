// 只显示本人名下正在播放的电视。折叠偏好按网页账号保存，剧名和海报不落入本地存储。
window.createTVNow=function({$,api,owner,login,adult,isAdult,permitted,canView,icon,cover}){
  const root=$('tvNow'),button=$('tvNowToggle');
  if(!root||!button)return;
  const panel=$('tvNowPanel'),disc=$('tvNowArt'),name=$('tvNowName'),caption=$('tvNowCaption');
  const marquee=$('tvNowTrack'),count=$('tvNowCount');
  const reduced=matchMedia('(prefers-reduced-motion: reduce)');
  const pages=[...document.querySelectorAll('#settings, #player, .modal, dialog')];
  const html=document.documentElement;
  let pollTimer,switchTimer,ticket=0,controller,visible=false;
  let items=[],current='',last='',art='',key='',folded=false;
  let drag=null,ignoreClick=false,shadeFrame=0,layoutFrame=0;
  const clamp=(n,min,max)=>Math.min(max,Math.max(min,n));
  const positionKey=()=>key+':position';
  const storageKey=user=>'ak_tv_now_folded_v1:'+user;
  function readFolded(){
    try{return localStorage.getItem(key)==='1';}catch{return false;}
  }
  // 只记相对高度。横竖屏切换时由 CSS 避开顶栏、底部安全区和窗口边缘。
  function place(){
    let value;
    try{value=localStorage.getItem(positionKey());}catch{}
    const placed=!!value && Number.isFinite(Number(value));
    root.classList.toggle('ak-now-placed',placed);
    if(placed)root.style.setProperty('--tv-y',clamp(Number(value),0,100)+'%');
    else root.style.removeProperty('--tv-y');
  }
  // 默认位置按右侧实际可用高度安排。把可见按钮投影成不可覆盖的区间，
  // 从剩余空间里选最接近默认高度的一段。用户拖动后优先尊重个人位置。
  function arrange(){
    layoutFrame=0;
    if(!visible||drag||root.style.getPropertyValue('--tv-y'))return;
    root.style.removeProperty('--tv-auto');
    const box=root.getBoundingClientRect(),height=html.clientHeight;
    const half=box.height/2;
    const line=getComputedStyle(root).getPropertyValue('--dock-in-list') && $('listHead')?.getBoundingClientRect();
    const preferred=line?.height ? line.top+line.height/2 : box.top+half;
    const top=(document.querySelector('.topbar')?.getBoundingClientRect().bottom||0)+8;
    const floor=height-12;
    const controls=[];
    for(const el of document.querySelectorAll('button,a[href],select,input,summary,[role="button"],[role="tab"]')){
      if(root.contains(el)||el.disabled)continue;
      const r=el.getBoundingClientRect();
      if(!r.width||!r.height||r.bottom<top||r.top>floor||r.right<=box.left-4||r.left>=box.right)continue;
      const style=getComputedStyle(el);
      if(style.visibility!=='visible'||style.pointerEvents==='none'||style.opacity==='0')continue;
      controls.push([r.top-6,r.bottom+6]);
    }
    controls.sort((a,b)=>a[0]-b[0]);
    function freeSpot(ranges){
      let best=null,min=Infinity,cursor=top;
      for(const [start,end] of [...ranges,[floor,floor]]){
        if(start-cursor>=box.height){
          const y=clamp(preferred,cursor+half,start-half);
          if(Math.abs(y-preferred)<min){min=Math.abs(y-preferred);best=y;}
        }
        cursor=Math.max(end,cursor);
      }
      return best;
    }
    // 整张剧卡也可点击。窄屏空间不足时先保证独立操作按钮不被遮住。
    const y=freeSpot(controls)??freeSpot(controls.filter(([a,b])=>b-a<=92));
    if(y!==null)root.style.setProperty('--tv-auto',y+'px');
    shade();
  }
  function queueLayout(){
    if(visible&&!layoutFrame)layoutFrame=requestAnimationFrame(arrange);
    shade();
  }
  function rememberHeight(){
    const box=root.getBoundingClientRect();
    const percent=(box.top+box.height/2)*100/document.documentElement.clientHeight;
    if(Number.isFinite(percent)){
      root.classList.add('ak-now-placed');
      root.style.setProperty('--tv-y',percent+'%');
      try{localStorage.setItem(positionKey(),String(percent));}catch{}
    }
  }
  // 不读图片像素。海报上使用有轮廓的浅色字，空白处沿用网页深浅主题。
  function shade(){
    if(!visible||folded||shadeFrame)return;
    shadeFrame=requestAnimationFrame(()=>{
      shadeFrame=0;
      if(!visible||folded)return;
      const box=caption.getBoundingClientRect();
      const overArt=[.24,.76].some(fraction=>{
        const layers=document.elementsFromPoint(box.left+box.width*fraction,box.top+box.height/2);
        const below=layers.find(e=>!root.contains(e));
        return !!below?.closest('#homeHero,.poster,.cover,.of-cover,.hh-poster,img,video');
      });
      root.classList.toggle('ak-now-over-art',overArt);
    });
  }
  function settle(cancel=false){
    const point=drag;
    drag=null;
    if(!point)return;
    if(button.hasPointerCapture?.(point.id))button.releasePointerCapture(point.id);
    if(!point.moved)return;
    if(cancel)place();
    else rememberHeight();
    root.classList.remove('ak-now-dragging');
    root.style.removeProperty('--tv-x');
    shade();
  }
  function move(event){
    if(!drag||drag.id!==event.pointerId)return;
    const dx=event.clientX-drag.x,dy=event.clientY-drag.y;
    if(!drag.moved && Math.hypot(dx,dy)<6)return;
    drag.moved=ignoreClick=true;
    root.classList.add('ak-now-dragging');
    root.style.setProperty('--tv-x',clamp(drag.shift+dx,drag.left,0)+'px');
    root.style.setProperty('--tv-y',(drag.center+dy)+'px');
    shade();
  }
  button.addEventListener('pointerdown',e=>{
    if(!visible||drag||!e.isPrimary||e.button!==0)return;
    const box=root.getBoundingClientRect();
    const width=document.documentElement.clientWidth;
    ignoreClick=false;
    drag={x:e.clientX,y:e.clientY,center:box.top+box.height/2,left:box.width-width,shift:box.right-width,id:e.pointerId};
    if(button.setPointerCapture)button.setPointerCapture(e.pointerId);
  });
  window.addEventListener('pointermove',move,true);
  window.addEventListener('pointerup',e=>{
    if(drag?.id===e.pointerId){move(e);settle();}
  },true);
  window.addEventListener('pointercancel',e=>{
    if(drag?.id===e.pointerId)settle(true);
  },true);
  window.addEventListener('blur',()=>settle(true));
  button.addEventListener('keydown',e=>{
    ignoreClick=false;
    if(!['ArrowUp','ArrowDown','Home'].includes(e.key)||drag)return;
    e.preventDefault();e.stopPropagation();
    if(e.key==='Home'){
      try{localStorage.removeItem(positionKey());}catch{}
      root.classList.remove('ak-now-placed');
      root.style.removeProperty('--tv-y');
      arrange();
    }else{
      const box=root.getBoundingClientRect();
      root.style.setProperty('--tv-y',(box.top+box.height/2+(e.key==='ArrowUp'?-32:32))+'px');
      rememberHeight();
    }
    shade();
  });
  // WebKit 会在拖动越过海报时改为拖拽底图，只有已从浮窗按下时才需要拦截。
  window.addEventListener('dragstart',e=>{if(drag) e.preventDefault();},true);
  root.addEventListener('transitionend',e=>{
    if(e.target===button&&e.propertyName==='width')queueLayout();
    else shade();
  });
  window.addEventListener('scroll',shade,{passive:true});
  window.addEventListener('resize',()=>{settle(true);queueLayout();});
  function blocked(){
    return document.hidden||html.hasAttribute('data-account-check')||html.hasAttribute('data-tv-layout')||
      pages.some(el=>el.tagName==='DIALOG'?el.open:!el.hidden&&!el.classList.contains('hidden'));
  }
  function viewer(){
    const user=owner();
    return user&&user!=='guest'&&login()&&canView() ? user : '';
  }
  function span(text,cls){
    const el=document.createElement('span');
    el.className=cls;
    el.textContent=text;
    return el;
  }
  function reset(){
    clearTimeout(switchTimer);
    settle(true);
    root.hidden=true;
    visible=false;
    current=last=art='';
    items=[];
    disc.replaceChildren();
    marquee.replaceChildren();
    name.textContent=count.textContent='';
    button.removeAttribute('title');
    button.removeAttribute('aria-label');
  }
  function measure(){
    const line=marquee.firstElementChild;
    if(!line||root.hidden||folded)return;
    const width=line.scrollWidth;
    const scroll=!reduced.matches && width>caption.clientWidth+1;
    if(scroll&&marquee.childElementCount===1){
      const copy=line.cloneNode(true);
      copy.setAttribute('aria-hidden','true');
      marquee.append(copy);
    }else if(!scroll&&marquee.childElementCount>1)marquee.lastElementChild.remove();
    const seconds=Math.max(7,Math.min(32,(width+24)/32));
    marquee.style.setProperty('--tv-period',seconds+'s');
    marquee.classList.toggle('ak-now-scroll',scroll);
    return scroll ? seconds*1000 : 0;
  }
  function rotate(ms){
    clearTimeout(switchTimer);
    if(items.length<2||folded)return;
    switchTimer=setTimeout(()=>{
      if(!visible||blocked()||storageKey(viewer())!==key)return;
      const index=items.findIndex(r=>r.id===current);
      show(items[(index+1)%items.length]);
    },Math.max(10000,(ms||0)+1000));
  }
  function show(row){
    const ep=[row.season>0?'第 '+row.season+' 季':'',row.episode].filter(Boolean).join(' ');
    const text=[row.title,ep].filter(Boolean).join(' · ');
    const title=row.deviceName+'正在播放 '+text;
    button.setAttribute('aria-label',folded?'展开电视播放状态':title+'，点击收起');
    button.title=(folded?'点击展开':title+' · 点击收起')+'，拖动调整位置';
    count.hidden=items.length<2;
    count.textContent=items.length>1?(items.indexOf(row)+1)+'/'+items.length:'';
    const identity=JSON.stringify([row.id,row.deviceName,row.title,ep,row.cover,items.length]);
    if(identity===last)return;
    current=row.id;last=identity;
    name.textContent=row.deviceName;
    const line=span('','ak-now-line');
    line.append(span(row.title,'ak-now-title'));
    if(ep)line.append(span(' · '+ep,'ak-now-episode'));
    marquee.classList.remove('ak-now-scroll');
    marquee.replaceChildren(line);
    const picture=JSON.stringify([row.id,row.title,row.cover]);
    if(picture!==art){
      art=picture;
      if(row.cover&&/^\/api\/(?:offline\/poster\/|cover\?|media\?)/.test(row.cover)){
        const image=cover(row.cover,row.title,row.source);
        image.alt='';
        image.className='';
        disc.replaceChildren(image);
      }else disc.replaceChildren(icon('tv-play'));
    }
    rotate(measure());
    shade();
  }
  function fold(value){
    folded=value;
    root.classList.toggle('ak-now-folded',folded);
    button.setAttribute('aria-expanded',String(!folded));
    panel.setAttribute('aria-hidden',String(folded));
    if(visible){
      last='';
      show(items.find(r=>r.id===current)||items[0]);
    }
  }
  button.addEventListener('click',()=>{
    if(ignoreClick){ignoreClick=false;return;}
    if(!visible||storageKey(viewer())!==key)return;
    fold(!folded);
    queueLayout();
    try{localStorage.setItem(key,folded?'1':'0');}catch{}
  });
  function render(rows,user){
    items=rows.filter(r=>r?.id&&r.title&&r.deviceName&&permitted(r)&&(adult()||!isAdult(r)));
    if(!items.length){reset();return;}
    if(!visible||storageKey(user)!==key){
      key=storageKey(user);
      place();
      fold(readFolded());
    }
    root.hidden=false;
    const first=!visible;
    visible=true;
    if(first)arrange();
    show(items.find(r=>r.id===current)||items[0]);
  }
  async function poll(){
    const user=viewer(),token=login(),mature=adult();
    if(!user||blocked()){reset();return;}
    const epoch=++ticket;
    const request=controller=new AbortController();
    const timer=setTimeout(()=>request.abort(),5500);
    try{
      const data=await api('/api/me/play-sessions',{view:'tv',adult:mature?'1':'0'},
        {cache:'no-store',signal:request.signal});
      if(ticket!==epoch)return;
      if(viewer()!==user||login()!==token||adult()!==mature||blocked()){reset();return;}
      render(data.items||[],user);
    }catch{
      if(ticket===epoch)reset();
    }finally{
      clearTimeout(timer);
      if(epoch===ticket){
        controller=null;
        if(viewer()&&!blocked())pollTimer=setTimeout(poll,visible?5000:10000);
      }
    }
  }
  function stop(){
    ticket++;
    controller?.abort();
    controller=null;
    clearTimeout(pollTimer);
    reset();
  }
  function refresh(){
    stop();
    if(viewer()&&!blocked())pollTimer=setTimeout(poll,0);
  }
  let inactive=blocked();
  function checkPage(){
    const value=blocked();
    if(value!==inactive){inactive=value;refresh();}
  }
  const observer=new MutationObserver(checkPage);
  for(const el of pages)observer.observe(el,{attributes:true,attributeFilter:['hidden','open','class']});
  observer.observe(html,{attributes:true,attributeFilter:['data-tv-layout','data-account-check']});
  document.addEventListener('visibilitychange',refresh);
  window.addEventListener('pagehide',stop);
  window.addEventListener('pageshow',e=>{if(e.persisted)refresh();});
  window.addEventListener('storage',e=>{
    if(e.key===key)fold(readFolded());
    else if(e.key===positionKey()&&!drag){place();queueLayout();}
    else if(!e.key||['hg_adult_enabled_v1','hg_user_token','ak_family_revision'].includes(e.key))refresh();
  });
  if(window.ResizeObserver){
    new ResizeObserver(measure).observe(caption);
    const layout=new ResizeObserver(queueLayout);
    for(const el of document.querySelectorAll('.topbar,#main,#detail,#homeHero,#akActivity,#listHead,#offlinePage'))layout.observe(el);
  }
  else window.addEventListener('resize',measure);
  reduced.addEventListener?.('change',measure);
  refresh();
  return {refresh};
};
