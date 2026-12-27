// 偏好数据由当前登录身份和可见范围提供。这里只维护当前界面的草稿与请求代次。
window.createRecommendUI = function createRecommendUI({load, save, toast, changed}) {
  const $ = id => document.getElementById(id);
  const toggle = $('recToggle'), panel = $('recBody'), content = $('recContent'), error = $('recError');
  const scope = $('recScope'), defaultScope = scope.textContent;
  const tabs = Array.from(panel.querySelectorAll('.rec-tabs button'));
  const labels = {watched:'已看过',reduceGenre:'少推荐该题材',less:'减少此类推荐',dislike:'不感兴趣',block:'不再推荐此剧'};
  const feedbackLabel = r => r.action==='reduceGenre' ? '少推荐 · '+r.genre : labels[r.action];
  const node = (tag, cls, text) => {
    const el = document.createElement(tag);
    if (cls) el.className = cls;
    if (text) el.textContent = text;
    return el;
  };
  function button(label, fn, cls='rec-plain') {
    const b = node('button', cls, label);
    b.type = 'button';
    b.onclick = fn;
    return b;
  }
  function icon(name) {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns,'svg'), use = document.createElementNS(ns,'use');
    svg.setAttribute('class','icon');
    svg.setAttribute('aria-hidden','true');
    use.setAttribute('href',(document.getElementById('ak-icons') ? '#ak-i-' : '/icons/ui.svg#') + name);
    svg.append(use);
    return svg;
  }

  const bindings = new WeakMap();
  const dialog = node('dialog','rec-sheet');
  dialog.id = 'recommendDialog';
  dialog.setAttribute('aria-labelledby','recSubject');
  document.body.append(dialog);
  let epoch = 0, identity = 0, page = 0, data, draft, pending = false, hold, session = 0;
  const records = value => (value?.preferences?.feedback || []).filter(r=>Object.hasOwn(labels,r.action))
    .sort((a,b)=>b.at-a.at);

  function closeDialog() {
    session++;
    if (dialog.open) dialog.close();
    dialog.replaceChildren();
  }
  // 长按弹出时，松手产生的兼容 click 可能直接落到新浮层，不能触发反馈或关闭。
  let armed = false;
  dialog.addEventListener('pointerdown',()=>{ armed=true; },true);
  dialog.addEventListener('click',e=>{
    if (e.detail && !armed) { e.preventDefault();e.stopImmediatePropagation(); }
  },true);
  dialog.onkeydown = e => {
    if (e.key==='Escape') { e.preventDefault(); e.stopPropagation(); closeDialog(); }
  };
  dialog.oncancel = e => { e.preventDefault(); closeDialog(); };
  dialog.onclick = e => {
    if (e.target !== dialog) return;
    const r = dialog.getBoundingClientRect();
    if (e.clientX<r.left || e.clientX>r.right || e.clientY<r.top || e.clientY>r.bottom) closeDialog();
  };

  function expand(value) {
    panel.hidden = !value;
    toggle.setAttribute('aria-expanded',String(value));
    toggle.textContent = value ? '收起' : '管理';
  }
  function settings() {
    epoch++;
    clearTimeout(hold);
    closeDialog();
    dialog.removeAttribute('aria-busy');
    scope.textContent = defaultScope;
    data = draft = null;
    pending = false;
    page = 0;
    expand(false);
    panel.removeAttribute('aria-busy');
    tabs.forEach(b => { b.disabled = false; });
    error.textContent = '';
    content.replaceChildren();
  }

  async function submit(change, message, issue = error) {
    if (pending) return;
    const token = epoch;
    pending = true;
    issue.textContent = '';
    const area = dialog.open ? dialog : panel;
    area.setAttribute('aria-busy','true');
    const targets = Array.from(area.querySelectorAll('button:not(:disabled)')).filter(b=>!b.hasAttribute('autofocus'));
    targets.forEach(b=>b.disabled=true);
    try {
      const result = await save(change);
      if (epoch !== token) return;
      data = result;
      if (change.type === 'reset' || change.type === 'genres') draft = null;
      closeDialog();
      if (!panel.hidden) render();
      toast(message);
      changed(change);
    } catch (err) {
      if (epoch===token) {
        if (issue.isConnected) issue.textContent = err.message || '操作失败，请重试';
        else toast('操作失败，请重试');
      }
    } finally {
      if (epoch===token) {
        pending = false;
        targets.forEach(b=>b.disabled=false);
        area.removeAttribute('aria-busy');
      }
    }
  }

  function profile() {
    const rows = data.profile || [];
    if (!rows.length) content.append(node('p','hint','多看几部喜欢的剧，常看的题材会出现在这里。也可以先选偏好题材。'));
    else {
      content.append(node('p','hint','根据观看、收藏和订阅等行为估算。分值越高，推荐时越优先。'));
      for (const {tag,weight} of rows.slice(0,8)) {
        const line = node('div','rec-profile'), bar = node('progress');
        bar.max = 100;
        bar.value = Math.min(100,Math.max(0,Math.round(weight)));
        bar.setAttribute('aria-label',tag+' 兴趣强度');
        line.append(node('span','',tag),bar,node('small','',String(bar.value)));
        content.append(line);
      }
    }
    const reset = button('重置推荐偏好',()=>{
      const subject = data.adultEnabled ? '重置 18+ 推荐偏好？普通内容的偏好保持不变。' : '重置当前推荐偏好？';
      if (window.confirm(subject+'将清空对应的题材选择和反馈，之后重新学习。观看历史、收藏、订阅和下载内容都会保留。'))
        submit({type:'reset'},'已重置推荐偏好');
    },'rec-plain rec-reset');
    content.append(reset);
  }

  function genres() {
    const prefs = data.preferences;
    if (!draft) draft = {liked:new Set(prefs.liked),disliked:new Set(prefs.disliked),mode:'liked'};
    const list = node('div','rec-grid'), edit = node('div','rec-edit');
    const like = button('多推荐',()=>pick('liked'),'rec-tag');
    const avoid = button('少推荐',()=>pick('disliked'),'rec-tag');
    const commit = button('保存',()=>submit({
      type:'genres',liked:[...draft.liked],disliked:[...draft.disliked]
    },'偏好题材已保存'),'btn');
    edit.append(like,avoid,commit);
    content.append(node('p','hint','先选多推荐或少推荐，再点题材。再次点击同一选择可取消。'),edit,list);
    const buttons = new Map();
    const all = new Set([...(data.genres || []),...draft.liked,...draft.disliked]);
    for (const tag of all) {
      const b = button(tag,()=>{
        const set = draft[draft.mode], active = set.has(tag);
        draft.liked.delete(tag);
        draft.disliked.delete(tag);
        if (!active) set.add(tag);
        pick(draft.mode);
      },'rec-tag');
      buttons.set(tag,b);
      list.append(b);
    }
    function pick(mode) {
      draft.mode = mode;
      like.setAttribute('aria-pressed',String(mode==='liked'));
      avoid.setAttribute('aria-pressed',String(mode==='disliked'));
      for (const [tag,b] of buttons) {
        const plus = draft.liked.has(tag), minus = draft.disliked.has(tag);
        b.textContent = tag;
        if (plus || minus) b.prepend(icon(plus?'plus':'minus'));
        b.classList.toggle('rec-picked',plus || minus);
        b.setAttribute('aria-label',tag+(plus?'，多推荐':minus?'，少推荐':''));
        b.setAttribute('aria-pressed',String(draft[mode].has(tag)));
      }
      commit.disabled = ['liked','disliked'].every(key=>{
        const saved = prefs[key] || [];
        return saved.length===draft[key].size && saved.every(tag=>draft[key].has(tag));
      });
    }
    pick(draft.mode);
  }

  function undo(record, issue) {
    return submit({type:'undo',source:record.source,id:record.id,item:record},'已撤销推荐反馈',issue);
  }
  function feedback() {
    const rows = records(data);
    content.append(node('p','hint',rows.length?'按反馈时间排列，撤销后可重新参与推荐。':'暂无反馈。长按或右键点击推荐海报，可以查看原因或调整推荐。'));
    if (!rows.length) return;
    const list = node('div','rec-feedback');
    for (const record of rows) {
      const line = node('div','rec-line'), title = node('div','',record.title || '未命名短剧');
      title.append(node('small','',feedbackLabel(record)));
      const revert = button('撤销',()=>undo(record));
      revert.setAttribute('aria-label','撤销对《'+record.title+'》的反馈，'+feedbackLabel(record));
      line.append(title,revert);
      list.append(line);
    }
    content.append(list);
    if (rows.some(r=>data.adultEnabled ? r.adult&&r.originalScope!==0 : !r.adult)) {
      const reset = button('重置推荐反馈',()=>{
        const subject = data.adultEnabled ? '重置 18+ 内容的反馈？普通内容的反馈保持不变。' : '重置当前推荐反馈？';
        if (window.confirm(subject+'已看过、屏蔽及少推荐等反馈会撤销，题材选择与观看记录保留。'))
          submit({type:'resetFeedback'},'已重置推荐反馈');
      },'rec-plain rec-reset');
      content.append(reset);
    }
  }

  function render() {
    error.textContent = '';
    scope.textContent = !panel.hidden && data?.adultEnabled
      ? page===2 ? '可撤销普通内容和 18+ 内容的反馈' : '当前只调整 18+ 内容，普通偏好保持不变'
      : defaultScope;
    content.replaceChildren();
    tabs.forEach((b,i)=>b.setAttribute('aria-pressed',String(page===i)));
    if (data) [profile,genres,feedback][page]();
  }
  async function read() {
    const version = ++epoch;
    render();
    content.append(node('p','hint','正在读取推荐偏好…'));
    try {
      const result = await load();
      if (version!==epoch) return;
      data = result;
      render();
    } catch (_) {
      if (version===epoch) content.replaceChildren(node('p','hint','暂时无法读取推荐偏好。'),button('重试',read));
    }
  }
  toggle.onclick = () => {
    expand(panel.hidden);
    if (panel.hidden) scope.textContent = defaultScope;
    else if (!data) read();
    else render();
  };
  tabs.forEach((b,i)=>b.onclick=()=>{ if (data) { page=i; render(); } });

  function show(item) {
    if (pending || dialog.open) return;
    const current = ++session;
    const header = node('header'), title = node('h2','',item.title || '未命名短剧');
    title.id='recSubject';
    const cancel = button('',closeDialog,'rec-close');
    cancel.append(icon('x'));
    cancel.autofocus = true;
    cancel.setAttribute('aria-label','关闭');
    header.append(title,cancel);
    const why = node('details','rec-why');
    why.open = true;
    why.append(node('summary','','为什么推荐这部剧'),node('p','',item.explanation || item.reason || '来自当前片单的推荐。'));
    const scores=[];
    if (item.affinity>0 && item.affinity<=100) scores.push('题材匹配 '+item.affinity+'/100');
    if (item.score>0 && item.score<=10) scores.push('平台评分 '+Number(item.score).toFixed(1)+'/10');
    if (scores.length) why.append(node('small','rec-scores',scores.join('　')));
    const issue = node('p','rec-error');
    issue.setAttribute('role','alert');
    dialog.replaceChildren(header,why);
    const action = (name,label,fn) => {
      const b = button(label,fn,'rec-option');
      b.prepend(icon(name));
      dialog.append(b);
      return b;
    };
    const submitFeedback = (key,genre) => submit({type:'feedback',action:key,item,genre},
      key==='watched'?'已从推荐中移除，观看记录保持不变':'已记录反馈，可在推荐偏好中撤销',issue);
    const option = (key,name,hint) => {
      const b = action(name,labels[key],()=>submitFeedback(key));
      if (hint) {
        b.append(node('small','',hint));
        b.setAttribute('aria-label',labels[key]);
        b.setAttribute('aria-description',hint);
      }
    };
    option('watched','circle-check','不写入观看记录');
    option('dislike','circle-x','隐藏 30 天');
    option('block','eye-off');
    option('less','sliders-horizontal','同时隐藏本剧');
    const topics = (item.traits || []).filter(t=>!['已完结','连载中','多季'].includes(t));
    if (topics.length) {
      const group = node('details','rec-lower'), summary = node('summary','',labels.reduceGenre);
      summary.prepend(icon('minus'));
      summary.append(icon('chevron-down'));
      const choices=node('div','rec-choices');
      for (const tag of topics) {
        const tagButton=button(tag,()=>submitFeedback('reduceGenre',tag),'rec-tag');
        tagButton.setAttribute('aria-label','少推荐'+tag);
        choices.append(tagButton);
      }
      group.append(summary,node('p','','少推荐所选题材，保留这部剧。'),choices);
      dialog.append(group);
    }
    dialog.append(issue);
    armed=false;
    dialog.showModal();
    dialog.scrollTop = 0;
    // 仅在打开反馈层时读取最近一条可撤销记录，避免浏览列表时逐张请求。
    Promise.resolve().then(load).then(result=>{
      if (session!==current || pending || !dialog.open) return;
      const last = records(result)[0];
      if (last) action('rotate-ccw','撤销上次反馈 · '+feedbackLabel(last)+' · '+last.title,
        ()=>undo(last,issue)).classList.add('rec-undo');
    }).catch(()=>{});
  }

  function bind(card,item) {
    let state = bindings.get(card);
    if (state) {
      state.identity = identity;
      state.item = item;
      card.classList.toggle('rec-bound',!!item);
      if (!item) card.removeAttribute('aria-keyshortcuts');
      else card.setAttribute('aria-keyshortcuts','Shift+F10');
      return;
    }
    if (!item) return;
    state = {item,identity};
    bindings.set(card,state);
    card.classList.add('rec-bound');
    card.setAttribute('aria-keyshortcuts','Shift+F10');
    let start, blockedUntil = 0;
    const active = () => state.item && state.identity === identity;
    function menu() {
      if (!active() || !card.isConnected) return;
      if (start) blockedUntil = performance.now()+700;
      clearTimeout(hold);
      show(state.item);
    }
    card.addEventListener('contextmenu', e=>{
      if (!active()) return;
      e.preventDefault(); menu();
    });
    card.addEventListener('keydown', e=>{
      if (active() && (e.key==='ContextMenu' || (e.key==='F10' && e.shiftKey))) {
        e.preventDefault();menu();
      }
    });
    card.addEventListener('pointerdown', e=>{
      clearTimeout(hold);
      if (!active() || !e.isPrimary || e.button!==0 || e.pointerType==='mouse') return;
      start = {x:e.clientX,y:e.clientY,id:e.pointerId};
      hold = setTimeout(menu,500);
    });
    card.addEventListener('pointermove', e=>{
      if (start && start.id===e.pointerId && Math.hypot(start.x-e.clientX,start.y-e.clientY)>10) clearTimeout(hold);
    });
    const cancel = () => { start=null;clearTimeout(hold); };
    for (const event of ['pointercancel','pointerup','pointerleave']) card.addEventListener(event,cancel);
    card.addEventListener('click', e=>{
      if (performance.now()<blockedUntil) {e.preventDefault();e.stopImmediatePropagation();}
    },true);
  }
  return { dialog, bind, settings, close:()=>{ identity++;settings(); }, closeDialog, isOpen:()=>dialog.open };
};
