// 数据由正式应用读取并执行权限、分级、补缺和归档检查。本模块仅维护列表视图。
window.createAikanManagement=function(io) {
  'use strict';
  const $=id=>document.getElementById(id);
  const elem=(tag,cls,text)=>{
    const n=document.createElement(tag);
    n.className=cls;
    if(text!==undefined)n.textContent=text;
    return n;
  };
  function button(text,fn,cls='btn ghost mini'){
    const n=elem('button',cls,text);n.type='button';n.onclick=fn;return n;
  }
  const root=document.documentElement, state={}, openGroups=new Set();
  // 问题和等待筛选默认展开命中季。单独记住主动收起的分组，轮询不能重置用户选择。
  const foldedGroups=new Set(),openOthers=new Set(),openSeasons=new Set();
  let current=[],stickyObserver;
  // 只判断是否需要再显示季号。原标题和分组信息不会被改写或据此推断。
  function hasSeasonLabel(title,season){
    const compact=title.replace(/\s+/g,''),forms=[String(season)];
    if(Number.isInteger(season)&&season>0&&season<100){
      const digits='一二三四五六七八九',tens=Math.floor(season/10);
      forms.push((tens?(tens>1?digits[tens-1]:'')+'十':'')+(digits[season%10-1]||''));
    }
    return forms.some(n=>compact.startsWith('第'+n+'季')||compact.endsWith('第'+n+'季'));
  }
  function measureStickyHeaders(list){
    let height=0;
    for(const header of list.querySelectorAll('.am-season-heading')){
      const h=header.getBoundingClientRect().height;
      const children=header.nextElementSibling?.querySelectorAll('.am-subchild')||[];
      let season=0;
      for(const row of children)season=Math.max(season,row.getBoundingClientRect().height);
      // 只有摘要下方仍容得下整张季卡（包括滚动留白）才吸顶。
      const pinned=h>0&&season>0&&Math.ceil(h+season+8)<=list.clientHeight;
      header.classList.toggle('am-sticky-unpinned',!pinned);
      if(pinned)height=Math.max(height,h);
    }
    list.style.setProperty('--am-sticky-padding',height?Math.ceil(height+8)+'px':'0px');
  }
  function observeStickyHeaders(list){
    stickyObserver?.disconnect();
    measureStickyHeaders(list);
    if(typeof ResizeObserver==='function'){
      stickyObserver ||= new ResizeObserver(()=>measureStickyHeaders(list));
      stickyObserver.observe(list);
      for(const header of list.querySelectorAll('.am-season-heading')){
        stickyObserver.observe(header);
        for(const row of header.nextElementSibling.querySelectorAll('.am-subchild'))stickyObserver.observe(row);
      }
    }
  }
  function revealSeasonFocus(list,target){
    const header=target.closest('.am-season-content')?.previousElementSibling;
    if(!header?.classList.contains('am-season-heading'))return;
    // 原生 Tab / focus 的滚动有时只考虑视口，不考虑粘性元素；待它完成后再纠正遮挡。
    requestAnimationFrame(()=>{
      if(document.activeElement!==target||!header.isConnected||header.classList.contains('am-sticky-unpinned'))return;
      const h=header.getBoundingClientRect(),v=list.getBoundingClientRect(),r=target.getBoundingClientRect();
      if(h.bottom>v.top&&h.top<v.bottom&&r.bottom>v.top&&r.top<h.bottom+6)
        list.scrollTop-=h.bottom+6-r.top;
    });
  }
  function setup(type){
    const tasks=type==='tasks', host=$(tasks?'downloadsModal':'subscriptionsModal');
    const box=host.querySelector('.modal-box'), title=box.querySelector('h3');
    host.setAttribute('role','region');host.removeAttribute('aria-modal');
    host.classList.add('am-page');
    title.id ||= 'am-task-title';host.setAttribute('aria-labelledby',title.id);
    const head=elem('div','am-head'),tools=elem('div','am-tools');
    const info=elem('div','am-heading'),summary=elem('span','am-summary');
    info.append(title,summary);head.append(info,tools);
    const ctrl=(id,icon,label)=>{
      const b=$(id);b.replaceChildren(io.makeIcon(icon));b.title=label;
      b.setAttribute('aria-label',label);b.classList.add('am-icon');tools.append(b);
    };
    if(tasks) {
      const switcher=button('订阅管理',io.openSubscriptions);switcher.id='tasksSubscriptions';
      switcher.prepend(io.makeIcon('bell'));tools.append(switcher);
      ctrl('btnDlLibrary','settings','下载与媒体库');
    }else{
      const wishes=$('subsWishes');wishes.prepend(io.makeIcon('heart'));tools.append(wishes);
      const switcher=$('subsDownloads');switcher.prepend(io.makeIcon('download'));tools.append(switcher);
    }
    ctrl(tasks?'btnDlRefresh':'subsRefresh','refresh-cw','刷新');
    ctrl(tasks?'btnDlClose':'subsClose','x','关闭');
    box.querySelector('.modal-actions').remove();tools.classList.add('modal-actions');
    box.querySelector('.sub-header')?.remove();
    const filter=elem('form','am-bar'),tabs=elem('div','am-tabs'),find=elem('label','am-search');
    const input=elem('input','');input.type='search';input.placeholder=tasks?'搜索任务':'搜索订阅';
    filter.setAttribute('role','search');filter.setAttribute('aria-label',tasks?'检索下载记录':'检索订阅记录');
    filter.autocomplete='off';filter.onsubmit=e=>e.preventDefault();
    input.name=tasks?'taskSearch':'subscriptionSearch';input.inputMode=input.enterKeyHint='search';
    input.autocomplete='off';input.setAttribute('aria-label',input.placeholder);
    find.append(io.makeIcon('search'),input);
    const list=$(tasks?'dlList':'subsList');
    if(!tasks){
      list.addEventListener('focusin',e=>revealSeasonFocus(list,e.target));
      if(typeof ResizeObserver!=='function')window.addEventListener('resize',()=>measureStickyHeaders(list));
    }
    const mode=state[type]={list,tabs,find:input,tab:'全部',summary};
    const refresh=external=>{
      list.scrollTop=0;
      if(tasks){
        if(external){
          current=[];list.replaceChildren();summary.textContent='';
          const hint=$('dlDirHint');hint.label=hint.expand=hint.earlier=null;
          hint.textContent='正在读取下载任务…';
          io.refreshDownloads();
        }else io.renderDownloads(current);
      }else{
        const panel=io.getPanel();
        if(panel?.data&&!panel.busy)io.renderSubscriptions(panel);
      }
    };
    for(const label of tasks?['全部','进行中','待处理','已完成','已隐藏']:['全部','已启用','待上线','等待更新','需处理','已暂停']){
      if(tasks&&label==='已隐藏'&&globalThis.aikanFamily?.can('tasks')===false)continue;
      const t=button(label,()=>{
        if(mode.tab===label)return;
        const external=mode.tab==='已隐藏'||label==='已隐藏';
        if(!tasks){foldedGroups.clear();openOthers.clear();}
        mode.tab=label;mark(mode);refresh(external);
      },'am-tab');
      if(label==='待上线'){mode.premiereTab=t;t.classList.add('hidden');}
      t.dataset.filter=label;tabs.append(t);
    }
    input.oninput=()=>{mode.series=null;refresh(false);};
    filter.append(tabs,find);box.prepend(head,filter);mark(mode);
  }
  function mark(m){
    for(const tab of m.tabs.children)tab.setAttribute('aria-pressed',String(tab.dataset.filter===m.tab));
  }
  function clear(m){m.find.value='';m.series=null;m.tab='全部';mark(m);}
  function enter(type){
    const old=root.dataset.management;
    if(old&&old!==type)close();
    if(!state[type])setup(type);
    const m=state[type];
    if(type!==old){
      if(type==='tasks'&&m.tab==='已隐藏'){
        m.list.replaceChildren();current=[];
        const hint=$('dlDirHint');hint.label=hint.expand=hint.earlier=null;hint.textContent='';
      }
      clear(m);m.list.scrollTop=0;
      if(type==='subs'){openGroups.clear();foldedGroups.clear();openOthers.clear();openSeasons.clear();m.summary.textContent='';}
    }
    root.dataset.management=type;
    for(const nav of document.querySelectorAll('.topbar .navbtn'))nav.removeAttribute('aria-current');
    $(type==='tasks'?'navTasks':'navSubs')?.setAttribute('aria-current','page');
  }
  function leave(type){
    if(root.dataset.management!==type)return;
    if(type==='tasks')for(const entry of $('dlList').querySelectorAll('.dl-timeline'))entry.resetHistory();
    delete root.dataset.management;
    $(type==='tasks'?'navTasks':'navSubs')?.removeAttribute('aria-current');
    document.querySelector('.topbar .navbtn.active')?.setAttribute('aria-current','page');
  }
  function close(){
    if(root.dataset.management==='tasks')io.closeDownloads();
    else if(root.dataset.management==='subs')io.closeSubscriptions();
  }
  const norm=s=>String(s||'').normalize('NFKC').toLowerCase().replace(/[\s\p{P}]/gu,'');
  const matches=(x,m)=>!m.find.value.trim()||[x.title,io.sourceLabel(x.source),x.library?.seriesName]
    .some(text=>norm(text).includes(norm(m.find.value)));
  function tasks(items,statuses){
    const m=state.tasks,counts=[0,0];
    const result=items.filter(t=>{
      const s=statuses.get(t);
      if(s.inProgress)counts[0]++;
      if(s.attention)counts[1]++;
      return (m.series?key(t)===m.series:matches(t,m))&&(m.tab==='已隐藏'||m.tab==='全部'||m.tab==='进行中'&&s.inProgress||
        m.tab==='待处理'&&s.attention||m.tab==='已完成'&&(t.status==='done'||s.repaired)&&!s.attention&&!s.inProgress&&!s.autoRetry);
    });
    m.summary.textContent=m.tab==='已隐藏'?items.length+' 项已隐藏':counts[0]+' 项进行中　'+counts[1]+' 项待处理';
    return result;
  }
  function taskEmpty(em){
    state.tasks.summary.textContent='';
    if(state.tasks.tab==='已隐藏')em.textContent='暂无隐藏记录。已结束的任务可在更多操作中隐藏记录，随时恢复显示。';
  }
  function finishTasks(box,rows){
    const m=state.tasks;
    if(!rows.length){
      const em=elem('div','srcloading','没有符合条件的任务。');
      em.append(button('重置筛选',()=>{clear(m);io.refreshDownloads();}));
      box.append(em);
    }
    const search=!!m.find.value.trim();
    if(search||m.tab==='已隐藏'){
      const hint=$('dlDirHint');
      if(hint.earlier?.some(x=>!x.opened&&x.expanded==null))hint.expand.click();
    }
  }
  const outcome={done:'已完成',partial:'部分失败',failed:'下载失败',interrupted:'已中断',queued:'排队中',
    running:'下载中',merging:'合并中',paused:'已暂停',canceled:'已取消',mergeFailed:'合并失败'};
  const origins={download:'首次下载',supplement:'补集',merge:'合并长视频'};
  const historyDate=new Intl.DateTimeFormat('zh-CN',{year:'numeric',month:'2-digit',day:'2-digit',
    hour:'2-digit',minute:'2-digit',hourCycle:'h23'});
  const when=at=>at?historyDate.format(at):'时间未知';
  const overall=t=>'本季 '+t.progress.done+'/'+t.progress.total+' 集';
  // 一条历史任务只有一行。按已提交的顺序合并重试和校验，不能按设备时间反推最终结果。
  function showHistory(row,box,{events,result}){
    const t=row.view.task,list=elem('ol',''),groups=new Map(t.memberIds.map(id=>[id,[]]));
    const expanded=new Set([...box.querySelectorAll('details[open]')].map(d=>d.parentNode.dataset.taskId));
    const merge=new Map();
    for(const e of events){
      if(groups.has(e.taskId))groups.get(e.taskId).push(e);
      else if(e.kind==='result')merge.set(e.taskId,e);
    }
    for(const [id,items] of Array.from(groups).reverse()){
      const start=items.find(e=>Object.hasOwn(origins,e.kind)),last=items.findLast(e=>e.kind==='result');
      const active=t.id===id&&['queued','running','merging','paused'].includes(t.status);
      const failed=t.episodes.filter(e=>e.taskId===id&&e.status==='failed');
      const past=items.filter(e=>e.kind==='failure'),repaired=past.filter(e=>e.recoveredBy&&groups.has(e.recoveredBy));
      const info=items.findLast(e=>e.kind==='metadata');
      const needsMedia=t.mediaTaskId===id&&['failed','pending'].includes(t.mediaStatus?.state);
      const state=active?t.status:last?.state;
      const fixed=!active&&!failed.length&&past.length>0&&past.length===repaired.length&&
        !result.verificationPending&&!items.some(e=>e.kind==='omitted')&&['failed','partial'].includes(state);
      const label=needsMedia&&!active&&!failed.length?'资料待补':fixed?'已补回':outcome[state]||'状态未知';
      const rowItem=elem('li',''),record=elem('details','dl-record'),head=elem('summary','');
      rowItem.dataset.taskId=id;
      const stamp=elem('time','',when(start?.at));
      if(start?.at)stamp.dateTime=new Date(start.at).toISOString();
      const count=active?overall(t):failed.length?'失败 '+failed.length+' 集':
        last?'完成 '+last.count+' 集':'暂无集数';
      const status=elem('span','dl-history-state',label);
      status.classList.toggle('needs-help',!fixed&&(needsMedia||failed.length>0||state==='mergeFailed'));
      head.append(io.makeIcon('chevron-down'),elem('strong','',origins[start?.kind]||'下载任务'),stamp,
        status,elem('span',active?'dl-live-count':'',count));
      record.append(head);
      const notes=['任务 '+id,'结果时间 '+when(last?.at)];
      const retries=items.filter(e=>e.kind==='retry').length,resumes=items.filter(e=>e.kind==='resume').length;
      const verified=items.filter(e=>e.kind==='verified').reduce((n,e)=>n+e.count,0);
      const omitted=items.filter(e=>e.kind==='omitted').reduce((n,e)=>n+e.count,0);
      if(retries)notes.push('重试 '+retries+' 次');
      if(resumes)notes.push('继续下载 '+resumes+' 次');
      if(verified)notes.push('已校验 '+verified+' 集');
      if(omitted)notes.push('省略了 '+omitted+' 条较早记录');
      if(info)notes.push(info.state==='complete'?'资料已更新':info.state==='processing'?'正在整理资料':'资料待补');
      if(past.length)notes.push(past.length===1&&past[0].number?'第 '+past[0].number+' 集下载失败':'曾有 '+past.length+' 次分集失败');
      for(const other of new Set(repaired.map(e=>e.recoveredBy)))notes.push('由任务 '+other+' 补回');
      if(failed[0]?.error)notes.push(failed[0].error);
      if(last&&failed.length)notes.push('完成 '+last.count+' 集');
      record.append(elem('p','',notes.join(' · ')));
      record.open=expanded.has(id);
      rowItem.append(record);
      if(failed.length)rowItem.append(button('查看失败集',()=>io.showTaskEvent(row,failed[0])));
      else if(needsMedia)rowItem.append(button('查看资料',()=>io.showTaskEvent(row,{kind:'metadata'})));
      list.append(rowItem);
    }
    box.replaceChildren(list);
    if(result.verificationPending)box.append(elem('p','','本地文件待核实'));
    // 独立合并没有成片时，回执挂在原任务下，不冒充一条新的下载任务。
    for(const e of merge.values())box.append(elem('p','','合并长视频 · '+when(e.at)+' · '+(outcome[e.state]||'状态未知')));
  }
  function taskTimeline(row,t){
    const v=row.view;
    if(!Array.isArray(t.memberIds)||t.memberIds.length<2){
      v.timeline?.resetHistory();v.timeline?.remove();v.timeline=null;
      return;
    }
    if(!v.timeline){
      const panel=elem('details','dl-timeline'),title=elem('summary',''),body=elem('div','');
      title.append(elem('span',''),io.makeIcon('chevron-down'));
      body.setAttribute('aria-live','polite');
      panel.append(title,body);row.append(panel);
      let loading=false,shown,unavailable,epoch=0;
      const visible=()=>panel.open&&panel.isConnected&&root.dataset.management==='tasks';
      const refresh=async()=>{
        if(!visible()||loading)return;
        const key=v.timelineKey,serial=epoch,task=v.task,adult=io.confirmedAdultDisplay()?'1':'0';
        if(key===unavailable)return;
        if(key===shown){
          const progress=body.querySelector('.dl-live-count');
          if(progress&&progress.textContent!==overall(task))progress.textContent=overall(task);
          return;
        }
        loading=true;
        if(!shown)body.textContent='正在读取历史任务…';
        const current=()=>serial===epoch&&visible()&&v.timelineKey===key&&adult===(io.confirmedAdultDisplay()?'1':'0');
        try{
          const data=await io.api('/api/downloads/'+encodeURIComponent(task.id)+'/timeline',{adult},{timeoutMs:15000});
          if(current()){showHistory(row,body,data);shown=key;}
        }catch{
          if(current()){unavailable=key;shown=null;body.textContent='暂时无法读取历史任务，请重新展开。';}
        }finally{
          loading=false;
          if(visible()&&(serial!==epoch||v.timelineKey!==key))refresh();
        }
      };
      panel.resetHistory=()=>{epoch++;panel.open=false;body.replaceChildren();shown=null;};
      panel.ontoggle=()=>{if(panel.open){unavailable=null;io.recheckDownloadVisibility();refresh();}};
      v.timeline=panel;
      v.refreshTimeline=refresh;
    }
    const text='历史任务 · '+t.memberIds.length+' 条';
    const title=v.timeline.firstChild.firstChild;
    if(title.textContent!==text)title.textContent=text;
    // 只在历史或授权范围变化时重读。当前百分比跟随汇总轮询刷新。
    const scope=JSON.stringify([io.confirmedAdultDisplay(),t.memberIds]);
    if(v.timelineScope&&scope!==v.timelineScope)v.timeline.resetHistory();
    v.timelineScope=scope;
    v.timelineKey=JSON.stringify([scope,t.timelineRevision,t.status,t.supplemented,
      t.progress.excluded,t.progress.failed,t.verificationPending,t.mediaTaskId,t.mediaStatus?.state]);
    if(v.timeline.open)v.refreshTimeline();
  }
  function taskRow(row,t,status,width){
    const v=row.view;
    if(!v.indicator){
      v.indicator=elem('div','am-indicator');
      v.percent=elem('small','');
      v.indicator.append(v.badge,v.fill.parentNode,v.percent);
      row.insertBefore(v.indicator,v.actions);
    }
    v.indicator.dataset.running=String(!v.fill.parentNode.hidden);
    v.percent.hidden=v.fill.parentNode.hidden;
    v.percent.textContent=Math.floor(parseFloat(width))+'%';
    const source=io.sourceLabel(t.source);
    if(source)v.meta.append(document.createTextNode(' · '+source));
    taskTimeline(row,t);
  }
  function revealOriginal(id){
    if(!current.some(t=>t.id===id))return;
    clear(state.tasks);
    io.renderDownloads(current);io.showOriginalTask($('dlList'),id);
  }

  // 依据同源、同季 ID 查服务器确认的媒体库归属。不按剧名匹配或推测集号。
  const key=t=>JSON.stringify([t.source,String(t.seriesId||t.id)]);
  async function loadGroups(panel){
    const groups=new Map(),active=new Map(),paused=new Map(),posters=new Map();
    try{
      if(globalThis.aikanFamily?.can('taskView')===false){
        const shelf=await io.api('/api/offline',{view:'shelf',compact:'1',adult:io.confirmedAdultDisplay()?'1':'0'},{timeoutMs:12000});
        for(const s of shelf.items||[]){
          if(s.recovered||s.external||!s.source||!s.seriesId)continue;
          const k=key(s);
          if(s.groupId&&s.season)groups.set(k,{groupId:s.groupId,seriesName:s.seriesName,season:s.season});
          if(s.cover?.startsWith('/api/offline/poster/'))posters.set(k,s.cover);
        }
        return {groups,active,paused,posters};
      }
      const res=await io.api('/api/downloads',{view:'groups'},{timeoutMs:12000});
      for(const t of res.tasks||[]){
        const k=key(t),lib=t.library;
        const poster='/api/offline/poster/'+t.id;
        if(!posters.has(k)&&(t.localCover===poster ||
          (typeof t.localCover==='string'&&t.localCover.startsWith(poster)&&/^\?(?:v=\d+(?:&fallback=1)?|fallback=1)$/.test(t.localCover.slice(poster.length)))))posters.set(k,t.localCover);
        if(t.status==='paused'&&paused.get(k)?.pauseReason!=='space')paused.set(k,t);
        if(t.subscription&&!t.mergeOnly&&!t.replacement&&['queued','running','merging'].includes(t.status)){
          if(!active.has(k)||t.status!=='queued')active.set(k,t);
        }
        if(!lib?.groupId||!lib.season)continue;
        if(!groups.has(k))groups.set(k,lib);
        else if(groups.get(k)?.groupId!==lib.groupId||groups.get(k).season!==lib.season)groups.set(k,null);
      }
      return {groups,active,paused,posters};
    }catch{
      // 任务读取失败时仅沿用分季归属，不拿过期队列掩盖真实异常。
      return {groups:panel.queue?.groups||new Map(),posters:panel.queue?.posters||new Map(),active:new Map()};
    }
  }
  function queued(panel,item){
    return item.enabled&&panel.queue?.active.get(key(item));
  }
  // 新响应由服务端判断。旧响应只读原有状态字段，不从错误文案或集数差推断原因。
  function subTriage(item){
    if(item.triage)return item.triage;
    if(item.orderPending)return {kind:'action',reason:'order',label:'顺序待核对',target:'files'};
    if(item.pauseReason==='space')return {kind:'action',reason:'space',label:'空间不足',target:'downloads'};
    if(!item.enabled||['paused','downloadPaused'].includes(item.status))return {kind:'paused'};
    if(['downloading','checking'].includes(item.status))return {kind:'active'};
    if(item.retryMode==='short')return {kind:'wait',reason:'retry',label:'等待自动重试',target:'downloads'};
    if(item.status==='failed'||item.failed>0)return {kind:'action',reason:'failed',label:item.retryMode==='periodic'?'重试未成功':'下载异常',target:'downloads'};
    if(item.seasonPending||['conflict','restricted','partial','delisted','suspected','network','unavailable'].includes(item.availability))
      return {kind:'wait',target:'check'};
    return {kind:'ok'};
  }
  // 订阅的 failed 来自上次检查；排队重试时按当前任务计算，保留需人工处理的状态。
  function subscriptionView(panel,item){
    if(item.premiere)return {...item,triage:subTriage(item)};
    // 与下载记录使用同一海报接口。只替换展示对象，原封面保留作加载失败时的备选。
    const poster=panel.queue?.posters?.get(key(item));
    if(poster&&poster!==item.cover)item={...item,cover:poster,remoteCover:item.remoteCover||item.cover};
    const triage=subTriage(item);
    const urgent=triage.kind==='action'&&triage.reason!=='failed';
    const paused=item.enabled&&panel.queue?.paused?.get(key(item));
    if(paused){
      const space=(paused.pauseReason||item.pauseReason)==='space';
      const pause=space?{kind:'action',reason:'space',label:'空间不足',target:'downloads'}:
        {kind:'paused',label:'下载已暂停',target:'downloads'};
      return {...item,status:'downloadPaused',triage:urgent&&triage.reason!=='space'?triage:pause,
        message:item.message||'下载已暂停，请到下载任务查看原因并继续。'};
    }
    const task=queued(panel,item);
    if(!task)return {...item,triage};
    const failed=Math.max(0,(task.progress?.failed||0)-(task.progress?.recovered||0));
    const retry=item.failed>0;
    const label=task.status==='queued'?(retry?'重试排队中':'排队中'):
      task.status==='merging'?'合并中':retry?'重试中':'下载中';
    const message=urgent?item.message:triage.kind==='wait'||['restricted','partial','delisted','suspected','conflict','network','unavailable'].includes(item.availability)?
      '上次检查 · '+(item.message||io.subStatusText('waiting',item)):'';
    return {...item,status:'downloading',failed,message,queueState:task.status,
      triage:urgent?triage:{kind:'active',label}};
  }
  function special(item){return item.triage.kind==='action';}
  const waiting=item=>item.triage.kind==='wait';
  const focusedSeasons=m=>m.tab==='需处理'?special:m.tab==='等待更新'?waiting:null;
  const positive=n=>Number.isSafeInteger(n)&&n>0;
  // 只展示后端核实过的集号。不能把平台总数与本地数量之差当作具体缺集。
  function episodeList(numbers,count){
    if(!positive(count)||!Array.isArray(numbers)||numbers.length!==count||!numbers.every(positive))return '';
    const sorted=[...new Set(numbers)].sort((a,b)=>a-b);
    if(sorted.length!==count)return '';
    const parts=[];
    for(let i=0;i<sorted.length;i++){
      const first=sorted[i];
      while(sorted[i+1]===sorted[i]+1)i++;
      parts.push(first===sorted[i]?String(first):first+'–'+sorted[i]);
    }
    return '第 '+parts.join('、')+' 集';
  }
  // 片单上的数量冲突与已知的缺集不同。只解释本次核验，保留后端保护和下次巡检。
  function differentTotals(item){
    const f=item.facts;
    return item.triage.kind==='wait'&&item.triage.reason==='disputed'&&item.availability==='partial'&&
      !item.seasonPending&&f?.reason==='disputed'&&positive(f.verified)&&positive(f.listed)&&f.listed>f.verified;
  }
  function reasonLabel(item){
    const t=item.triage;
    if(differentTotals(item))return '平台集数标注不一';
    if(t.reason==='disputed'&&item.availability==='conflict')return '分集编号待核实';
    if(t.kind==='wait'&&item.seasonPending&&t.reason==='disputed')return '分季归属待核实';
    if(t.kind==='wait'&&['restricted','suspected','unavailable'].includes(item.availability)&&t.reason===item.availability)
      return io.subStatusText('waiting',item);
    return t.label||io.subStatusText(item.status,item);
  }
  function seasonLabel(item,season){
    const label=reasonLabel(item),f=item.facts||{};
    const prefix=positive(season)?'第 '+season+' 季 · ':'';
    if(item.triage.reason==='gap'&&positive(f.waiting)){
      const numbers=episodeList(f.waitingNumbers,f.waiting);
      return prefix+(numbers&&numbers.length<=14?numbers:f.waiting+' 集')+'等待片源';
    }
    return prefix+label;
  }
  function groupLabel(items,groups){
    if(items.length===1)return seasonLabel(items[0],groups.get(key(items[0]))?.season);
    const counts=new Map();
    for(const item of items){
      const label=reasonLabel(item);
      counts.set(label,(counts.get(label)||0)+1);
    }
    return [...counts].map(([label,n])=>n+' 季'+label).join('、');
  }
  function seasonNote(item){
    const f=item.facts||{},t=item.triage;
    if(f.reason==='gap'&&positive(f.waiting))
      return (episodeList(f.waitingNumbers,f.waiting)||f.waiting+' 集')+'暂未提供片源。';
    if(f.reason==='retained'&&positive(f.retained)){
      const which=episodeList(f.retainedNumbers,f.retained)||f.retained+' 集';
      return '平台目录暂未提供'+which+'，本地仍有可播放的文件。'+
        (t.kind==='ok'&&t.reason==='retained'?'本季已齐，仍按原计划检查更新。':'');
    }
    if(differentTotals(item)){
      const local=f.playable===f.verified&&f.missing===0&&f.damaged===0&&f.excluded===0&&f.waiting===0&&f.retained===0;
      return '平台片单已核实 '+f.verified+' 集，另一个总数字段标为 '+f.listed+' 集。'+
        (local?'本地可看 '+f.playable+' 集，未发现明确缺集。':'尚不能确定具体缺集。')+
        '为避免漏集，暂不自动合并。'+(item.enabled?'下次巡检会重新核对。':'');
    }
    if(f.reason==='disputed'&&positive(f.verified)&&positive(f.listed)&&f.verified!==f.listed)
      return '已核实 '+f.verified+' 集，平台标注 '+f.listed+' 集。数量不一致，尚不能确定具体缺集。';
    return '';
  }
  function subscriptions(panel){
    const m=state.subs,byGroup=new Map(),groups=panel.displayGroups=new Map(panel.queue?.groups);
    const hasPremieres=Array.isArray(panel.data.wishes)||panel.data.items.some(item=>item.premiere);
    m.premiereTab.classList.toggle('hidden',!hasPremieres);
    if(!hasPremieres&&m.tab==='待上线')clear(m);
    // syncPosterRows 只复用真实订阅行：移除展示用摘要，保留每季原有海报及身份。
    for(const block of m.list.querySelectorAll('.am-subgroup'))
      block.replaceWith(...block.querySelectorAll('.sub-row[data-row-key]'));
    // 尚无本地任务的子季按本账号保存的“候选父季”收纳，显示为待核；不据此授权下载。
    const visibleIds=new Set(panel.data.items.map(key));
    for(const s of panel.data.items){
      if(groups.has(key(s)) || s.source!=='hongguo' || !s.seasonParent || !s.seasonNumber)continue;
      const parentKey=key({source:s.source,id:s.seasonParent}),parent=groups.get(parentKey);
      if (visibleIds.has(parentKey)&&parent?.groupId) groups.set(key(s),{...parent,season:s.seasonNumber});
    }
    for(const source of panel.data.items){
      const item=subscriptionView(panel,source);
      if(item.premiere)groups.delete(key(item));
      const lib=groups.get(key(item));
      const id=lib?JSON.stringify(['group',item.source,lib.groupId]):key(item);
      if(!byGroup.has(id))byGroup.set(id,{id,items:[],lib});
      byGroup.get(id).items.push(item);
    }
    const needs=g=>g.items.some(special),focus=focusedSeasons(m);
    panel.view=[...byGroup.values()].filter(g=>{
      if(!g.items.some(t=>matches(t,m))&&!norm(g.lib?.seriesName).includes(norm(m.find.value)))return false;
      if(focus)return g.items.some(focus);
      if(m.tab==='待上线')return g.items.some(item=>item.premiere);
      const active=g.items.some(t=>t.enabled);
      return m.tab==='全部'||m.tab==='已启用'&&active||m.tab==='已暂停'&&!active;
    }).sort((a,b)=>Number(needs(b))-Number(needs(a)));
    for(const g of panel.view)g.items.sort((a,b)=>groups.get(key(a)).season-groups.get(key(b)).season);
    const items=panel.view.flatMap(g=>g.items);
    m.summary.textContent=panel.view.length+' 部短剧　'+(focus?items.filter(focus).length:items.length)+' 季';
    if(m.tab==='待上线')m.summary.textContent=items.length+' 部已预约';
    return {...panel.data,items};
  }
  function groupRows(panel,list){
    const data=panel.data,m=state.subs,focus=focusedSeasons(m);
    const scope=$('subsScope');
    scope.textContent=data.writable?'':io.subScope(data)+' · 仅可查看';
    if(!panel.view.length&&data.items.length){
      const empty=elem('div','sub-empty','没有符合条件的订阅。');
      empty.append(button('重置筛选',()=>{clear(m);io.renderSubscriptions(panel);}));
      list.replaceChildren(empty);observeStickyHeaders(list);return;
    }
    const rows=Array.from(list.children),groups=panel.displayGroups||new Map();
    const oldCovers=panel.summaryCovers||new Map(), summaryCovers=panel.summaryCovers=new Map();
    let index=0;
    for(const g of panel.view){
      const start=index,multi=g.items.length>1,expanded=focus?!foldedGroups.has(g.id):openGroups.has(g.id);
      const contentId='am-sub-content-'+encodeURIComponent(g.id);
      const change=button(expanded?'收起':multi?'分季管理':'详情',()=>{
        if(panel.busy)return;
        const y=change.getBoundingClientRect().top;
        if(focus){
          if(expanded)foldedGroups.add(g.id);else foldedGroups.delete(g.id);
        }else if(expanded)openGroups.delete(g.id);else openGroups.add(g.id);
        io.renderSubscriptions(panel);
        const next=Array.from(list.querySelectorAll('.am-toggle')).find(btn=>btn.dataset.group===g.id);
        if(next){
          list.scrollTop+=next.getBoundingClientRect().top-y;
          // 收起粘性摘要时恢复整行，而非只露出操作按钮。
          if(multi){
            const heading=next.closest('.sub-row'),top=list.getBoundingClientRect().top+list.clientTop;
            const gap=heading.getBoundingClientRect().top-top;
            if(expanded){
              if(gap<0)list.scrollTop+=gap;
            }else{
              const first=heading.nextElementSibling?.querySelector('.am-subchild')?.getBoundingClientRect();
              if(first)list.scrollTop+=Math.min(Math.max(0,first.top-top),Math.max(0,first.bottom-top-list.clientHeight+1));
            }
          }
          next.focus({preventScroll:true});
        }
      },'btn ghost mini am-toggle');
      change.dataset.group=g.id;change.dataset.subAction='expand';change.setAttribute('aria-expanded',String(expanded));
      change.setAttribute('aria-controls',contentId);change.append(io.makeIcon('chevron-down'));
      const item0=g.items[0],canGroup=multi || (!item0.premiere && item0.seasonSupported && (expanded || item0.autoSeasons || item0.includeSeasons));
      const anchor=g.items.find(s=>s.enabled&&s.autoSeasons)||g.items.find(s=>s.enabled)||item0;
      const scan=canGroup?button('检查全系列',()=>io.subAction(panel,anchor,'series'),'btn ghost mini am-series-check'):null;
      if(scan){
        scan.dataset.group=g.id;scan.dataset.subAction='series';scan.disabled=!data.writable || !anchor.enabled || !!data.seriesCheck?.running;
        scan.title='检查各季更新及可核实的新季';scan.setAttribute('aria-label','检查全系列');
        scan.replaceChildren(io.makeIcon('refresh-cw'),elem('span','','检查全系列'));
      }
      for(const item of g.items){
        const row=rows[index++],lib=groups.get(key(item));
        row.hidden=false;
        row.classList.remove('am-season-open');
        row.classList.toggle('am-subchild',multi);
        row.classList.toggle('am-expanded',expanded);
        const status=row.querySelector('.sub-status'),info=row.querySelector('.sub-info'),acts=row.querySelector('.sub-actions');
        if(!item.premiere&&(waiting(item)||special(item)||item.triage.reason==='retained'))
          status.textContent=seasonLabel(item,multi?null:lib?.season||item.seasonNumber);
        const seasonName=lib?'第 '+lib.season+' 季'+(item.seasonPending?'（待核实）':'')+' · ':'';
        if(seasonName)info.prepend(elem('span','am-season-prefix',seasonName));
        // 状态是和剧名、海报、右侧操作并列的独立网格项，不再随内部内容或按钮数量变列。
        row.insertBefore(status,acts);
        const details=elem('div','am-sub-details');
        const secondary=elem('div','sub-actions am-sub-secondary');
        const note=item.premiere?'':seasonNote(item);
        if(note)details.append(elem('div','sub-message am-season-note',note));
        for(const node of row.querySelectorAll('.sub-message,.sub-times')){
          if(note&&node.classList.contains('sub-message'))node.prepend('上次检查记录 · ');
          details.append(node);
        }
        // 编辑始终可直达。小屏只展开有意查看的季，轮询重绘时按来源和剧号保留选择。
        secondary.append(...Array.from(acts.children).slice(1));
        if(multi){
          const seasonKey=key(item);
          const name=row.querySelector('.sub-name'),fullTitle=name.textContent;
          const caption=elem('span','am-season-caption');
          const number=elem('span',hasSeasonLabel(fullTitle,lib.season)?'am-title-numbered':'','第 '+lib.season+' 季');
          caption.append(number,item.seasonPending?'（待核实）':'');
          name.title=fullTitle+(name.title?' · '+name.title:'');name.setAttribute('aria-label',fullTitle);
          name.replaceChildren(caption,elem('span','am-full-title',fullTitle));
          const child=button('',()=>{
            if(openSeasons.has(seasonKey))openSeasons.delete(seasonKey);else openSeasons.add(seasonKey);
            updateSeason();measureStickyHeaders(list);
            const r=row.getBoundingClientRect(),top=list.getBoundingClientRect().top+list.clientTop;
            const heading=row.closest('.am-subgroup').firstElementChild;
            const y=heading.classList.contains('am-sticky-unpinned')?top:top+heading.getBoundingClientRect().height;
            list.scrollTop+=Math.min(r.top-y,Math.max(0,r.bottom-top-list.clientHeight+1));
          },'btn ghost mini am-season-detail');
          function updateSeason(){
            const open=openSeasons.has(seasonKey);
            child.setAttribute('aria-expanded',String(open));child.textContent=open?'收起':'详情';
            row.classList.toggle('am-season-open',open);
          }
          details.id='am-season-'+encodeURIComponent(seasonKey);
          child.dataset.subAction='season-detail';child.setAttribute('aria-controls',details.id);
          updateSeason();acts.append(child);
        }else {
          if(item.premiere){
            const check=secondary.querySelector('[data-sub-action="check"]');
            check.classList.add('am-series-check');
            check.title='立即检查';check.setAttribute('aria-label','立即检查');
            check.replaceChildren(io.makeIcon('refresh-cw'),elem('span','','立即检查'));
            acts.append(check);
          }
          if(scan)acts.append(scan);
          acts.append(change);
        }
        acts.classList.add('am-sub-primary');
        if(expanded&&!item.premiere){
          const dest=(label,action,fn)=>{const b=button(label,fn);b.dataset.subAction=action;secondary.append(b);};
          const {reason,target}=item.triage;
          if(globalThis.aikanFamily?.can('taskView')!==false&&(target==='downloads'||reason==='retry'||item.status==='downloadPaused'))dest('查看下载任务','downloads',()=>{
            // 剧名只显示在检索框，实际定位使用来源和季 ID，手动编辑搜索时解除定位。
            io.openDownloads();state.tasks.find.value=item.title;state.tasks.series=key(item);io.renderDownloads(current);
          });
          if(target==='check'&&reason!=='retry'&&(special(item)||item.facts?.onDisk||item.done))dest('查缺补集','check-files',()=>{
            io.closeSubscriptions();io.openOffline({source:item.source,seriesId:item.id,tab:'check'});
          });
          if(reason==='order'&&globalThis.aikanFamily?.can('admin')===false){
            details.append(elem('p','sub-message','分集顺序有变化，请管理员在文件管理里核对。'));
          }else if(globalThis.aikanFamily?.can('files')!==false&&(target==='files'||special(item)&&(item.done||lib)))dest(reason==='order'?'去文件管理核对':'文件管理','files',()=>{
            io.closeSubscriptions();io.openOffline({source:item.source,seriesId:item.id,tab:'files'});
          });
        }
        details.append(secondary);details.hidden=!expanded;
        if(!multi)details.id=contentId;
        else{
          // 多季时每行都有相同的操作名，读屏焦点直接跳到按钮也要能分清具体一季。
          const title=row.querySelector('.sub-name');
          const hint=elem('span','',[lib.seriesName,title.querySelector('.am-season-caption').textContent].filter(Boolean).join('，'));
          hint.id=details.id+'-context';hint.hidden=true;
          details.append(hint);
          if(!hasSeasonLabel(title.getAttribute('aria-label'),lib.season)||item.seasonPending)
            title.setAttribute('aria-describedby',hint.id);
          for(const controls of [acts,secondary])for(const action of controls.querySelectorAll('button'))
            action.setAttribute('aria-describedby',hint.id);
        }
        row.append(details);
      }
      if(multi){
        // 折叠与展开使用同样的摘要头，第一季不再兼职摘要；真实各季始终在受控内容区域。
        const first=rows[start],posterSource=first.firstElementChild.posterSource;
        const coverKey=JSON.stringify([g.id,item0.id,posterSource,item0.title]);
        const cover=io.makeCover(posterSource,item0.title,item0.source,item0.id,null,item0.remoteCover,oldCovers.get(coverKey));
        summaryCovers.set(coverKey,cover);
        const section=elem('section','am-subgroup'+(expanded?' am-season-block':''));
        const summary=elem('article','sub-row am-series-summary'+(expanded?' am-season-heading':''));
        summary.dataset.subGroup=g.id;
        const info=elem('div','am-summary-info'),name=g.lib.seriesName||item0.title,title=button('',()=>change.click(),'sub-name');
        // WebKit 对 button 本身的两行截断不可靠；普通文本节点负责视觉截断，按钮保留完整名称。
        title.append(elem('span','am-summary-title',name));
        title.title=name;title.setAttribute('aria-label',name);title.dataset.subAction='group-title';
        info.append(title,elem('div','sub-info',io.sourceLabel(item0.source)+' · '+g.items.length+' 季 · '+g.items.reduce((sum,t)=>sum+(t.facts?.displayTotal||t.total||t.done||0),0)+' 集'));
        const shown=focus?g.items.filter(focus):g.items;
        const problem=shown.filter(special),pending=shown.filter(waiting);
        const retained=shown.filter(t=>t.triage.kind==='ok'&&t.triage.reason==='retained');
        const live=shown.find(t=>t.queueState==='running')||shown.find(t=>t.triage.kind==='active');
        const status=elem('span','sub-status'+(problem.length?' caution':live?' active':''),
          problem.length?groupLabel(problem,groups):live?live.triage.label||io.subStatusText(live.status,live):
          pending.length?groupLabel(pending,groups):retained.length?groupLabel(retained,groups):g.items.every(t=>!t.enabled)?'已暂停':
          g.items.every(t=>t.triage.kind==='paused')?'下载已暂停':'已订阅');
        const primary=elem('div','sub-actions am-sub-primary');
        if(scan)primary.append(scan);
        primary.append(change);summary.append(cover,info,status,primary);
        const content=elem('div','am-season-content');content.id=contentId;content.hidden=!expanded;
        first.before(section);section.append(summary,content);
        // 保留原有季序、首季海报和全系列检查锚点。仅调整展示顺序，轮询时复用真实季行。
        const others=[];
        for(let n=start;n<index;n++){
          if(focus&&!focus(g.items[n-start]))others.push(rows[n]);
          else content.append(rows[n]);
        }
        if(others.length){
          const rest=elem('div','am-other-rows');rest.id=contentId+'-others';rest.append(...others);
          const toggle=button('',()=>{
            if(openOthers.has(g.id))openOthers.delete(g.id);else openOthers.add(g.id);
            update();
          },'btn ghost mini am-others');
          function update(){
            rest.hidden=!openOthers.has(g.id);
            toggle.textContent=(rest.hidden?'另有 ':'收起其他 ')+others.length+' 季';
            toggle.setAttribute('aria-expanded',String(!rest.hidden));
          }
          toggle.dataset.group=g.id;toggle.dataset.subAction='others';toggle.setAttribute('aria-controls',rest.id);
          update();content.append(toggle,rest);
        }
      }
    }
    observeStickyHeaders(list);
  }
  return {enter,leave,close,taskView:()=>state.tasks.tab==='已隐藏'?'hidden':'tasks',
    remember:items=>{current=items;},recheckTasks:blocked=>{if(current.some(blocked))io.renderDownloads(current);},taskEmpty,tasks,finishTasks,taskRow,revealOriginal,loadGroups,queued,subTriage,subscriptions,groupRows};
};
