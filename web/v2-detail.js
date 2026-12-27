// 仅组织详情和播放抽屉的显示。所有按钮、可播片单及缺集占位都由原有逻辑生成。
(() => {
  'use strict';
  const $ = id => document.getElementById(id);
  const detailPageSize = 50;
  const playerPageSize = 200;
  const button = (name,action) => {
    const b=document.createElement('button');
    b.type='button';
    b.textContent=name;
    b.addEventListener('click',action);
    return b;
  };
  function dropDown(label) {
    const el=document.createElement('select');
    el.setAttribute('aria-label',label);
    return el;
  }
  function limits(el) {
    const text=el.querySelector('.ep-play')?.textContent || el.firstChild?.textContent || '';
    const parts=/^第\s*(\d+)(?:[–-](\d+))?\s*集$/.exec(text.trim());
    return parts && [parts[1],parts[2]||parts[1]];
  }
  function pages(list, pageSize) {
    // 分页按已有显示项拆分，区间占位仍是一个元素，不扩展不存在的集号。
    const rows=Array.from(list.children);
    const range=dropDown('分集范围');
    range.className='ak-ranges';
    const total=Math.ceil(rows.length/pageSize);
    for(let i=0;i<total;i++){
      const start=i*pageSize, end=Math.min(rows.length,start+pageSize)-1;
      const first=limits(rows[start]),last=limits(rows[end]);
      const label=first && last && Number(first[0])<=Number(last[1])
        ? first[0]+'–'+last[1]+' 集' : '第 '+(i+1)+' 页';
      range.add(new Option(label,String(i)));
    }
    function current() {
      return Math.max(0,Math.floor(rows.findIndex(x=>x.classList.contains('current'))/pageSize));
    }
    function show(page) {
      range.selectedIndex=page;
      rows.forEach((row,i)=>{row.hidden=Math.floor(i/pageSize)!==page});
    }
    return {range,total,current,show};
  }
  let locateDetail;
  function facts(d,makeIcon){
    const score=Number(d.score);
    if(!Number.isFinite(score)||score<=0||score>10)return;
    const span=document.createElement('span');
    span.id='ak-detail-score';
    span.append(makeIcon('star'),score.toFixed(1));
    $('dSource').before(span);
  }
  function resetDetail(){
    $('ak-detail-score')?.remove();
    locateDetail=null;
    $('ak-detail-range')?.remove();
    $('ak-detail-pages')?.remove();
    $('dStart').removeAttribute('data-line');
  }
  function detail(list) {
    locateDetail=null;
    $('ak-detail-range')?.remove();
    $('ak-detail-pages')?.remove();
    const active=$('dSeasons').querySelector('.active');
    if(active)$('dSeasons').scrollLeft=active.offsetLeft-16;
    if(list.children.length<=detailPageSize)return;
    const {range,total,current,show}=pages(list,detailPageSize);
    range.id='ak-detail-range';
    const head=$('detail').querySelector('.detail-section-head');
    head.appendChild(range);
    const foot=document.createElement('div');
    foot.id='ak-detail-pages';
    foot.className='ak-pages';
    const prev=button('上一页',()=>move(range.selectedIndex-1,true));
    const next=button('下一页',()=>move(range.selectedIndex+1,true));
    const pos=document.createElement('span');
    pos.setAttribute('aria-live','polite');
    foot.append(prev,pos,next);
    list.after(foot);
    function move(page,focus=false){
      show(page);
      prev.disabled=!page;
      next.disabled=page===total-1;
      pos.textContent=(page+1)+' / '+total;
      if(focus){
        head.scrollIntoView({block:'start'});
        range.focus({preventScroll:true});
      }
    }
    range.onchange=()=>move(range.selectedIndex);
    locateDetail=()=>{if(range.selectedIndex!==current())move(current())};
    move(current());
  }
  function player(list,seasons,center,go){
    $('ak-player-pages')?.remove();
    const multi=seasons?.length>1;
    if(!multi && list.children.length<=playerPageSize)return;
    const tools=document.createElement('div');
    tools.id='ak-player-pages';
    // Keep the desktop controls; mobile choices live inside the existing drawer.
    const sync=[];
    function addPicker(select,label){
      const trigger=button('',()=>open(!panel.hidden));
      trigger.className='ak-picker-trigger';
      trigger.setAttribute('aria-expanded','false');
      const panel=document.createElement('div');
      panel.id='ak-picker-'+select.className.replace('ak-ranges','range')+(select.className?'':'season');
      panel.className='ak-picker-options';
      panel.hidden=true;
      panel.setAttribute('role','group');
      panel.setAttribute('aria-label',label);
      trigger.setAttribute('aria-controls',panel.id);
      const choices=Array.from(select.options,(opt,i)=>{
        const b=button(opt.text,()=>{
          open(true);
          if(select.selectedIndex===i)return;
          select.selectedIndex=i;
          select.dispatchEvent(new Event('change'));
          refresh();
        });
        b.disabled=opt.disabled;
        panel.append(b);
        return b;
      });
      function refresh(){
        const name=select.selectedOptions[0]?.text||label;
        trigger.textContent=name;
        trigger.setAttribute('aria-label',label+'：'+name);
        choices.forEach((b,i)=>b.setAttribute('aria-pressed',String(i===select.selectedIndex)));
      }
      function open(close){
        for(const sibling of tools.querySelectorAll('.ak-picker-options'))sibling.hidden=true;
        for(const b of tools.querySelectorAll('.ak-picker-trigger'))b.setAttribute('aria-expanded','false');
        if(!close){panel.hidden=false;trigger.setAttribute('aria-expanded','true');choices[select.selectedIndex]?.focus({preventScroll:true});}
        else trigger.focus({preventScroll:true});
      }
      tools.addEventListener('keydown',e=>{
        if(e.key==='Escape'&&!panel.hidden){e.preventDefault();e.stopPropagation();open(true);}
      });
      tools.append(select,trigger,panel);
      select.addEventListener('change',refresh);
      sync.push(refresh);
      refresh();
    }
    if(multi){
      const select=dropDown('切换到其他季的选集页');
      select.title='切换到其他季的选集页';
      seasons.forEach((s,i)=>{
        const opt=new Option(s.text||'未命名季',String(i),false,!!s.current);
        opt.disabled=!s.current&&!s.choose;
        select.add(opt);
      });
      select.onchange=()=>go(seasons[select.selectedIndex]);
      addPicker(select,'切季');
    }
    const {range,total,current,show}=pages(list,playerPageSize);
    const locate=()=>{show(current());sync.forEach(fn=>fn());center()};
    if(total>1){
      range.onchange=()=>{show(range.selectedIndex);list.scrollTop=0};
      addPicker(range,'分组');
    }
    tools.append(button('当前集',locate));
    list.before(tools);
    show(current());
    sync.forEach(fn=>fn());
  }
  function resumeButton(){
    if($('dResume').classList.contains('hidden'))return null;
    const go=$('dResume').querySelector('[data-resume-line]');
    return go && go.dataset.resumeLine===$('dStart').dataset.line ? go : null;
  }
  function start(line,first,setIcon){
    const b=$('dStart');
    b.dataset.line=String(line);
    if(!first)return;
    const go=resumeButton();
    if(go){
      go.title=go.textContent.trim();
      setIcon(b,'play',(go.dataset.finished==='yes'?'重播':'续看')+go.dataset.resumeEpisode);
    }
    else setIcon(b,'play','播放'+(Number.isSafeInteger(first.displayNumber)&&first.displayNumber>0?'第 '+first.displayNumber+' 集':first.name||'第 1 集'));
  }
  window.AikanEpisodes={facts,resetDetail,detail,player,locateDetail:()=>locateDetail?.(),start,resumeButton};
})();
