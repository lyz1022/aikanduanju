// 画面偏好保存在当前浏览器。控制栏、字幕提示和切集轨道始终使用原播放区域。
window.createPictureView = function (stage, context, syncMenu, playerSpace) {
  'use strict';
  const modes = ['contain','cover','fill','16-9','9-16','4-3','native'];
  const aspect = {'16-9':16/9, '9-16':9/16, '4-3':4/3};
  const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));
  const axis = n => Number.isFinite(n) ? clamp(n,-1,1) : 0;
  const fresh = mode => ({mode, zoom:1, dx:0, dy:0});
  const sameShape = (a,b) => Math.abs(Math.log(a/b)) < 0.05 && (a>=1)===(b>=1);
  const video = () => document.getElementById('video');
  let pref = fresh('contain'), current, db, storageKey, geometry, pinch, observer;
  let custom = false, defaultMode = 'contain', hideTimer;
  const hud = document.createElement('span');
  hud.className = 'p-zoom-hud hidden';
  stage.appendChild(hud);

  function load(key) {
    if (storageKey === key) return;
    storageKey = key;
    let saved;
    try { saved = JSON.parse(localStorage.getItem(key)); } catch {}
    db = {defaults:{}, shows:[]};
    if (saved && typeof saved.defaults === 'object' && saved.defaults && Array.isArray(saved.shows)) {
      db.defaults = saved.defaults;
      db.shows = saved.shows.filter(s => s && Array.isArray(s.ids) && modes.includes(s.mode) &&
        Number.isFinite(s.zoom) && s.zoom >= 1 && s.zoom <= 3 && s.ratio > 0).slice(0,150);
    }
  }
  function save() {
    try { localStorage.setItem(storageKey, JSON.stringify(db)); } catch {}
  }
  function matches(s) {
    return s.dir === current.dir && s.source === current.source &&
      sameShape(s.ratio,current.ratio) && s.ids.some(id => current.ids.has(id));
  }
  function remember() {
    if (!current) return;
    const ids = new Set(current.ids);
    db.shows = db.shows.filter(s => {
      if (!matches(s)) return true;
      s.ids.forEach(id => ids.add(id));
      return false;
    });
    if (custom) db.shows.unshift({...pref, dir:current.dir, source:current.source,
      ratio:current.ratio, ids:Array.from(ids)});
    db.shows.length = Math.min(150, db.shows.length);
    save();
  }
  function enter(v) {
    const {detail:d,source,user} = context();
    if (!d || !v.videoWidth || !v.videoHeight) return;
    const view = playerSpace();
    const dir = view.width > view.height ? 'landscape' : 'portrait';
    const ratio = v.videoWidth / v.videoHeight;
    load('hg_picture_v1' + (user ? ':u'+user.id : ''));
    if (current && current.detail === d && current.dir === dir && current.key === storageKey &&
        sameShape(current.ratio,ratio)) return;
    pinch = null;
    // 在线、离线共享来源和作品 ID。仅用平台季表、合集 ID 和本地分组关联其他季。
    const ids = new Set(['id:'+d.id]);
    if (d.collectionId) ids.add('series:'+d.collectionId);
    if (d.offline?.groupId) ids.add('group:'+d.offline.groupId);
    if (Array.isArray(d.seasons) && d.seasons.some(s => String(s.id) === String(d.id))) {
      for (const s of d.seasons) if (s.id) ids.add('id:'+s.id);
    }
    current = {detail:d, source:d.source || source, dir, ratio, ids, key:storageKey};
    defaultMode = modes.includes(db.defaults[dir]) ? db.defaults[dir] : 'contain';
    const saved = db.shows.find(matches);
    custom = !!saved;
    pref = saved ? {mode:saved.mode, zoom:saved.zoom, dx:axis(saved.dx), dy:axis(saved.dy)} : fresh(defaultMode);
    syncMenu();
  }

  // 位移按可裁剪范围的比例保存。在旋转、画质变化或选集侧栏展开时重算边界。
  function layout(w,h,p) {
    const sw = stage.clientWidth, sh = stage.clientHeight;
    const ratio = aspect[p.mode] || w/h;
    let width = sw, height = sh;
    if (p.mode === 'native') { width = w; height = h; }
    else if (p.mode !== 'fill') {
      width = (p.mode === 'cover' ? Math.max : Math.min)(sw,sh*ratio);
      height = width/ratio;
    }
    width *= p.zoom;
    height *= p.zoom;
    const mx = Math.max(0,(width-sw)/2), my = Math.max(0,(height-sh)/2);
    const x = p.dx*mx, y = p.dy*my;
    return {sw,sh,width,height,mx,my,x,y,left:(sw-width)/2+x,top:(sh-height)/2+y};
  }
  function render() {
    const v = video();
    if (!stage.clientWidth || !stage.clientHeight || !v.videoWidth || !v.videoHeight) return;
    enter(v);
    if (!current) return;
    geometry = layout(v.videoWidth,v.videoHeight,pref);
    const g = geometry;
    // transform 专供上下滑切集。按窗口裁剪超出部分，随手指移动时不会露出邻集外的画面。
    if (pref.mode === 'contain' && pref.zoom === 1) {
      for (const key of ['left','top','width','height','object-fit','clip-path']) v.style.removeProperty(key);
    } else {
      const crop = [-g.top,g.left+g.width-g.sw,g.top+g.height-g.sh,-g.left]
        .map(n => Math.max(0,n)+'px').join(' ');
      Object.assign(v.style, {left:g.left+'px',top:g.top+'px',width:g.width+'px',height:g.height+'px',
        objectFit:'fill',clipPath:'inset('+crop+')'});
    }
  }

  function preview(frame, still, frozen) {
    if ((!current && !frozen) || !stage.clientWidth || !stage.clientHeight) return frame;
    const w = frame._sourceWidth || frame.width, h = frame._sourceHeight || frame.height;
    const p = frozen || (sameShape(w/h,current.ratio) ? pref : fresh('contain'));
    // 本地预览只有缩略图。原始尺寸模式沿用当前同画幅的播放尺寸，避免误用缩略图像素。
    const v = video();
    const sameLocal = p.mode === 'native' && !frame._sourceWidth && v.videoWidth > 0 && v.videoHeight > 0;
    const g = sameLocal ? layout(v.videoWidth,v.videoHeight,p) : layout(w,h,p);
    const canvas = document.createElement('canvas');
    const scale = Math.min(devicePixelRatio || 1, 1440/Math.max(g.sw,g.sh));
    canvas.width = Math.round(g.sw*scale);
    canvas.height = Math.round(g.sh*scale);
    const ctx = canvas.getContext('2d');
    if (!ctx) return frame;
    ctx.scale(canvas.width/g.sw,canvas.height/g.sh);
    // 横片预览的上下留白用同一帧作暗色背景，短滑也可辨认相邻集。
    if (!still && (g.height < g.sh-1 || g.width < g.sw-1)) {
      const bg = layout(w,h,fresh('cover'));
      ctx.save();
      ctx.filter = 'blur(12px)';
      // 虚化区域略超出画布，避免预览边缘像素被透明背景稀释。
      const bleed = 36/scale;
      ctx.drawImage(frame,bg.left-bleed,bg.top-bleed,bg.width+2*bleed,bg.height+2*bleed);
      ctx.restore();
      ctx.fillStyle = 'rgba(0,0,0,.20)';
      ctx.fillRect(0,0,g.sw,g.sh);
    }
    ctx.drawImage(frame,g.left,g.top,g.width,g.height);
    return canvas;
  }

  function update(next) {
    if (!current) return;
    pref = next;
    custom = true;
    remember();
    render();
    syncMenu();
  }
  function zoomHint() {
    hud.textContent = Math.round(pref.zoom*100)+'%';
    hud.classList.remove('hidden');
    clearTimeout(hideTimer);
    hideTimer = setTimeout(() => hud.classList.add('hidden'),750);
  }
  function pair(points) {
    const [a,b] = points;
    const r = playerSpace().rect(stage);
    return {x:(a.x+b.x)/2-r.left-r.width/2, y:(a.y+b.y)/2-r.top-r.height/2,
      span:Math.hypot(a.x-b.x,a.y-b.y)};
  }
  function start(points) {
    render();
    if (!geometry || !current) return;
    const center = pair(points);
    pinch = {center, x:geometry.x, y:geometry.y, zoom:pref.zoom, moved:false};
  }
  function move(points) {
    if (!pinch) return;
    const pos = pair(points), a = pinch.center, v = video();
    if (!v.videoWidth || !v.videoHeight || !stage.clientWidth || !stage.clientHeight) return;
    if (!pinch.moved && Math.max(Math.abs(pos.span-a.span), Math.hypot(a.x-pos.x,a.y-pos.y)) < 3) return;
    pinch.moved = true;
    pref.zoom = clamp(pinch.zoom*pos.span/Math.max(1,a.span),1,3);
    const g = layout(v.videoWidth,v.videoHeight,pref);
    const factor = pref.zoom/pinch.zoom;
    pref.dx = g.mx ? axis((pos.x-(a.x-pinch.x)*factor)/g.mx) : 0;
    pref.dy = g.my ? axis((pos.y-(a.y-pinch.y)*factor)/g.my) : 0;
    if (pref.zoom === 1 && pinch.zoom > 1) pref.dx = pref.dy = 0;
    render();
    zoomHint();
  }
  function finish() {
    const changed = pinch?.moved;
    pinch = null;
    if (changed) update(pref);
  }
  function close() {
    finish();
    hud.classList.add('hidden');
    clearTimeout(hideTimer);
    current = geometry = null;
    pref = fresh('contain');
    custom = false;
  }

  if (window.ResizeObserver) {
    observer = new ResizeObserver(render);
    observer.observe(stage);
  }
  window.addEventListener('resize', render);
  return {
    render, preview, start, move, finish, close,
    freezePreview(frame) {
      const saved = current && {...pref};
      return () => preview(frame,true,saved);
    },
    get:() => ({mode:pref.mode, zoom:pref.zoom, x:geometry?.x || 0, y:geometry?.y || 0,
      moved:!!(geometry?.x || geometry?.y), custom, defaultMode}),
    choose(mode) { if (modes.includes(mode)) update(fresh(mode)); },
    scaleBy(factor) {
      if (!Number.isFinite(factor) || factor <= 0) return;
      const zoom = clamp(pref.zoom*factor,1,3);
      update(zoom === 1 ? fresh(pref.mode) : {...pref,zoom});
    },
    reset() { update(fresh(pref.mode)); },
    setDefault() {
      if (!current) return;
      defaultMode = db.defaults[current.dir] = pref.mode;
      save();
      syncMenu();
    },
    inherit() {
      if (!current) return;
      custom = false;
      pref = fresh(defaultMode);
      remember();
      render();
      syncMenu();
    }
  };
};
