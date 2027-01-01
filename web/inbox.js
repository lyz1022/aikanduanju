'use strict';
// 接收范围由服务端核实。当前视图只持有本次返回的可见消息，访客仅在本机保存事件编号与偏好。
window.createInbox=function createInbox({getJson,postJson,viewer,adult,admin=()=>false,go,toast,closeMenus,icon}){
  const $=id=>document.getElementById(id);
  const kinds={seasonCheck:'新季检查',premiere:'新剧预约',reservation:'新季预约',date:'日期变化',released:'正式上线',download:'下载完成',filled:'缺集补回',
    attention:'待处理',source:'来源状态',hub:'数据源更新',storage:'空间与备份',files:'文件变更'};
  const dialog=$('inboxDialog'),body=dialog.querySelector('.inbox-body'),feed=$('inboxFeed'),list=$('inboxList');
  const query=$('inboxQuery'),kind=$('inboxKind'),unread=$('inboxUnread'),all=$('inboxAll'),readAll=$('inboxReadAll');
  const important=$('inboxImportant'),tabs=[all,unread,important];
  const isImportant=m=>m.level==='error'||m.level==='warning';
  const prefs=$('inboxPrefs'),toggle=$('inboxPrefsToggle'),quiet=$('inboxQuiet'),from=$('inboxStart'),to=$('inboxEnd');
  const autoCleanup=$('inboxAutoCleanup'),retentionDays=$('inboxRetentionDays'),dayMs=86400000;
  const status=$('inboxStatus'),summary=$('inboxSummary'),guestKey='hg_inbox_guest_v1';
  const triggers=document.querySelectorAll('#btnInbox,[data-profile-action="btnInbox"]');
  let started=false,epoch=0,scope='',showAdult=false,busy=false,data=null,tab=all,shownEnd=0;
  function node(tag,cls,text){
    const el=document.createElement(tag);
    if(cls)el.className=cls;
    if(text)el.textContent=text;
    return el;
  }
  const pageSize=10;
  let page=1,pages=0;
  const pager=node('nav','inbox-pager'),pageCount=node('span','inbox-page-count');
  const previous=node('button'),next=node('button');
  pager.setAttribute('aria-label','消息翻页');
  pageCount.setAttribute('role','status');
  previous.append(icon('chevron-left'),'上一页');
  next.append('下一页',icon('chevron-right'));
  for(const button of [previous,next]){
    button.type='button';
    button.setAttribute('aria-controls',list.id);
  }
  pager.hidden=true;
  pager.append(previous,pageCount,next);
  body.after(pager);
  function showPage(number){
    if(!data||!current(epoch))return;
    page=number;
    render();
    body.scrollTop=0;
  }
  previous.onclick=()=>showPage(page-1);
  next.onclick=()=>showPage(page+1);
  const boxes=[];
  const canManage=()=>!!scope && scope!=='guest' && admin();
  function setupKinds(){
    kind.options.length=1;
    $('inboxKinds').replaceChildren();
    boxes.length=0;
    for(const [key,name] of Object.entries(kinds)){
      // 订阅成员也可能收到来源状态。版本更新仅发给有管理权限的账号。
      if(key==='hub'&&!canManage()||key==='seasonCheck'&&scope==='guest')continue;
      kind.add(new Option(name,key));
      const label=node('label','inbox-check'),box=node('input');
      box.type='checkbox';box.value=key;
      label.append(box,name);
      $('inboxKinds').append(label);
      boxes.push(box);
    }
  }
  function badge(level){
    for(const el of document.querySelectorAll('[data-inbox-dot]')){
      el.classList.toggle('hidden',!level);
      if(level)el.dataset.level=level;
      else delete el.dataset.level;
    }
    const label=!level?'消息':level==='info'?'消息，有未读':'消息，有重要消息未读';
    for(const el of triggers)el.setAttribute('aria-label',label);
  }
  function updateTabs(count,priorityCount){
    unread.textContent=count===undefined?'未读':'未读 '+count;
    important.textContent=priorityCount?'重要 '+priorityCount:'重要';
    important.setAttribute('aria-label',priorityCount?'重要消息，'+priorityCount+' 条未读':'重要消息');
    for(const button of tabs)button.setAttribute('aria-pressed',String(tab===button));
  }
  let checkTimer;
  const hasResult=m=>m.kind==='seasonCheck'&&!m.processed&&m.actionLabel==='处理更新'&&Number.isSafeInteger(m.expiresAt)&&Date.now()<m.expiresAt;
  function current(token){return token===epoch&&!document.hidden&&scope===viewer()&&showAdult===adult();}
  function clear(){
    clearTimeout(checkTimer);
    resetCleanup();
    epoch++;data=null;busy=false;shownEnd=0;
    dialog.removeAttribute('aria-busy');
    list.replaceChildren();
    page=1;pages=0;pager.hidden=true;pageCount.textContent='';
    $('inboxRequests').hidden=true;
    query.value=kind.value=status.textContent=summary.textContent=$('inboxEmpty').textContent='';
    tab=all;updateTabs();
    $('inboxTitle').textContent='消息';
    summary.hidden=prefs.hidden=$('inboxPrefsFooter').hidden=feed.hidden=toggle.hidden=$('inboxRetry').hidden=true;
    prefs.reset();setAutoCleanup(false);body.scrollTop=0;
  }
  function revoke(){
    clear();badge(false);
    for(const el of triggers)el.classList.add('hidden');
  }
  function dismiss(){
    if(!dialog.open)return;
    dialog.close();
    ($('btnMobileMenu').offsetWidth?$('btnMobileMenu'):$('btnMenuAccount')).focus({preventScroll:true});
  }
  function close(){dismiss();clear();}
  function reset(){
    dismiss();
    scope=viewer();showAdult=adult();
    revoke();
    setupKinds();
    return refresh();
  }
  function unavailable(){
    revoke();
    if(dialog.open){
      status.textContent='暂时无法读取消息，请稍后重试。';
      $('inboxRetry').hidden=false;
      $('inboxRetry').focus();
    }
  }

  function guestState(){return JSON.parse(localStorage.getItem(guestKey)||'{"read":[],"removed":[]}');}
  function applyGuest(result){
    const saved=guestState(),removed=new Set(saved.removed),read=new Set(saved.read);
    const prefs=saved.prefs||result.prefs,rule=prefs.autoCleanup,now=Date.now();
    // 访客没有服务端阅读回执。只在本浏览器刷新时，处理服务器明确标为普通的可见消息。
    if(rule?.enabled===true&&validDays(rule.days)&&(!saved.lastCleanupAt||now-saved.lastCleanupAt>=dayMs)){
      const cutoff=now-rule.days*dayMs;
      for(const m of result.items){
        if(read.has(m.id)&&m.level==='info'&&Number.isSafeInteger(m.at)&&m.at>0&&m.at<cutoff){
          read.delete(m.id);removed.add(m.id);
        }
      }
      localStorage.setItem(guestKey,JSON.stringify({...saved,read:[...read],removed:[...removed],lastCleanupAt:now}));
    }
    return {prefs,items:result.items.filter(m=>!removed.has(m.id)).map(m=>({...m,read:read.has(m.id)}))};
  }
  function saveGuest({action,id,ids,prefs}){
    const saved=guestState();
    if(action==='prefs'){
      const prior=saved.prefs?.autoCleanup;
      if(!prior?.enabled||!prefs.autoCleanup.enabled||prior.days!==prefs.autoCleanup.days)delete saved.lastCleanupAt;
      saved.prefs=prefs;
    }
    else if(action==='removeMany'){
      const removed=new Set([...saved.removed,...ids]);
      saved.removed=[...removed];
      saved.read=saved.read.filter(value=>!removed.has(value));
    }else if(action==='remove')saved.removed.push(id);
    else{
      // 不用全局水位。关闭分级时，即使被隐藏消息的编号更小，也不会变为已读。
      const ids=new Set(saved.read);
      if(action==='all')for(const m of data.items)ids.add(m.id);
      else ids.add(id);
      saved.read=Array.from(ids);
    }
    localStorage.setItem(guestKey,JSON.stringify(saved));
  }

  function clockText(date){return String(date.getHours()).padStart(2,'0')+':'+String(date.getMinutes()).padStart(2,'0');}
  // 使用本地自然日构造半开区间，跨日时不能用固定的 24 小时推算。
  function period({enabled,start,end}){
    if(!enabled)return {};
    const now=new Date(),clock=clockText(now);
    if(start<end?clock>=start&&clock<end:clock>=start||clock<end)return {active:true};
    const stop=new Date(now);
    stop.setHours(...end.split(':').map(Number),0,0);
    if(stop>now)stop.setDate(stop.getDate()-1);
    const begin=new Date(stop);
    if(start>end)begin.setDate(begin.getDate()-1);
    begin.setHours(...start.split(':').map(Number),0,0);
    return {begin:+begin,end:+stop};
  }
  async function reminders(result,token){
    const {active,begin,end}=period(result.prefs.quiet);
    const alerts=result.items.filter(m=>!m.read&&!result.prefs.muted.includes(m.kind));
    const requests=result.requests?.count>0&&!result.prefs.muted.includes('attention');
    let level=alerts.length||requests?'info':null;
    if(alerts.some(isImportant)||(requests&&result.requests.kind==='parent'))level='warning';
    if(alerts.some(m=>m.level==='error'))level='error';
    badge(active?null:level);
    if(!dialog.open)return;
    const count=end&&alerts.filter(m=>m.at>=begin&&m.at<end).length;
    if(!count||(!prefs.hidden&&shownEnd!==end)){summary.textContent='';summary.hidden=true;return;}
    const text='免打扰期间有 '+count+' 条未读消息';
    if(!summary.hidden&&shownEnd===end&&summary.textContent===text)return;
    const key='hg_inbox_summary_v1:'+scope;
    const show=()=>{
      if(!current(token)||!dialog.open)return;
      if(shownEnd!==end){
        summary.hidden=true;summary.textContent='';
        if(!prefs.hidden||Number(localStorage.getItem(key))>=end)return;
        localStorage.setItem(key,String(end));
        shownEnd=end;
      }
      summary.textContent=text;
      summary.hidden=false;
    };
    if(navigator.locks)await navigator.locks.request(key,show);
    else show();
  }

  function row(m){
    const item=node('li','inbox-row');
    item.dataset.id=m.id;
    item.dataset.level=isImportant(m)?m.level:'info';
    function button(action,label,symbol){
      const b=node('button','inbox-'+action);
      b.type='button';b.dataset.action=action;
      if(label){b.setAttribute('aria-label',label);b.title=label;b.append(icon(symbol));}
      item.append(b);
      return b;
    }
    const main=button('open'),meta=node('span','inbox-meta'),time=node('time');
    const stamp=new Date(m.at),year=stamp.getFullYear(),day=(stamp.getMonth()+1)+'月'+stamp.getDate()+'日';
    const date=year+'年'+day,clock=clockText(stamp),full=date+' '+clock;
    time.dateTime=stamp.toISOString();
    time.title=full;time.setAttribute('aria-label',full);
    time.append(node('span','inbox-long',full),node('span','inbox-short',year===new Date().getFullYear()?day+' '+clock:date));
    if(!m.read)button('read','标为已读','check');
    meta.append(m.read?node('span','','已读'):node('span','inbox-new','未读'),node('span','inbox-kind',m.category||kinds[m.kind]),time);
    main.append(meta,node('strong','',m.title),node('span','inbox-sub',m.subtitle));
    if(m.kind==='seasonCheck'){
      if(hasResult(m)){
        const action=node('span','inbox-action','处理更新');
        action.append(icon('chevron-right'));
        const end=new Date(m.expiresAt);
        const expires=node('time','inbox-until','有效至 '+(end.getMonth()+1)+'月'+end.getDate()+'日 '+clockText(end));
        expires.dateTime=end.toISOString();
        const link=node('span','inbox-result');
        link.append(action,expires);
        main.append(link);
        main.setAttribute('aria-haspopup','dialog');
      }else{
        if(!m.processed&&m.expiresAt&&Date.now()>=m.expiresAt)main.append(node('span','inbox-expired','处理入口已过期'));
        if(m.read)main.setAttribute('aria-disabled','true');
      }
    }
    button('remove','移除消息','trash-2');
    return item;
  }
  function selection(){
    const q=query.value.trim().toLowerCase(),filter=Boolean(q||kind.value);
    const items=data.items.filter(m=>(!kind.value||m.kind===kind.value)&&m.title.toLowerCase().includes(q));
    const fresh=items.filter(m=>!m.read);
    const rows=tab===unread?fresh:tab===important?items.filter(isImportant):items;
    return {rows,fresh,filter};
  }

  const cleanup=$('inboxCleanup'),form=$('inboxCleanupForm'),age=$('inboxCleanupAge'),date=$('inboxCleanupDate');
  const includeUnread=$('inboxCleanupUnread'),allKinds=$('inboxCleanupAll'),choices=$('inboxCleanupKinds');
  const preview=$('inboxCleanupPreview'),review=$('inboxCleanupReview'),confirmCleanup=$('inboxCleanupConfirm');
  const cancel=$('inboxCleanupCancel'),breakdown=$('inboxCleanupBreakdown');
  let batch=null;
  function resetCleanup(){
    batch=null;
    form.hidden=preview.hidden=confirmCleanup.hidden=true;
    body.hidden=review.hidden=$('inboxCleanupFilters').hidden=false;
    cancel.disabled=confirmCleanup.disabled=false;
    cancel.textContent='取消';
    form.reset();
    choices.replaceChildren();breakdown.replaceChildren();
    for(const key of ['Scope','Range','Count','Note','Warning'])$('inboxCleanup'+key).textContent='';
  }
  function leaveCleanup(message=''){
    resetCleanup();
    $('inboxTitle').textContent='消息';
    toggle.hidden=false;
    pager.hidden=pages<=1;
    status.textContent=message;
    if(message)body.scrollTop=0;
    (cleanup.disabled||message?tab:cleanup).focus({preventScroll:true});
  }

  // 以打开面板时的可见结果为上限。跨页筛选不纳入后来收到的同类消息。
  cleanup.onclick=()=>{
    if(!current(epoch)||busy||!data||batch)return;
    const {rows,filter}=selection();
    if(!rows.length)return;
    const now=new Date();
    batch={rows,at:+now,groups:[],request:null};
    const range=tab===important?'重要消息':tab===unread?'未读消息':'全部消息';
    $('inboxCleanupScope').textContent=range+(filter?' · 当前筛选':'')+' · 所有页共 '+rows.length+' 条';
    date.max=[now.getFullYear(),String(now.getMonth()+1).padStart(2,'0'),String(now.getDate()).padStart(2,'0')].join('-');
    const present=new Set(rows.map(r=>r.kind));
    for(const [key,label]of Object.entries(kinds)){
      if(!present.has(key))continue;
      const control=node('label','inbox-check'),input=node('input'),amount=node('span','inbox-cleanup-amount');
      input.type='checkbox';input.value=key;input.checked=true;
      control.append(input,label,amount);
      choices.append(control);
      batch.groups.push({key,label,input,amount});
    }
    body.hidden=pager.hidden=toggle.hidden=true;
    $('inboxTitle').textContent='批量清理';
    form.hidden=false;
    updateCleanup();
    form.firstElementChild.scrollTop=0;
    age.focus({preventScroll:true});
  };
  function updateCleanup(){
    if(!batch||batch.request)return;
    const custom=age.value==='custom';
    $('inboxCleanupDateRow').hidden=!custom;
    // 自定义日期包含所选当天。按本地次日零点截止，支持夏令时切换。
    const day=new Date(date.value+'T00:00:00');
    const end=custom?day.setDate(day.getDate()+1):age.value==='all'?Infinity:batch.at-Number(age.value)*dayMs;
    const invalid=custom&&(!date.value||!date.validity.valid||!Number.isFinite(end));
    const counts=new Map(),selected=new Set(batch.groups.filter(g=>g.input.checked).map(g=>g.key));
    allKinds.checked=selected.size===batch.groups.length;
    allKinds.indeterminate=selected.size>0&&!allKinds.checked;
    let skipped=0;
    batch.matches=batch.rows.filter(m=>{
      if(invalid||!Number.isSafeInteger(m.at)||m.at>=end)return false;
      if(!includeUnread.checked&&!m.read){
        if(selected.has(m.kind))skipped++;
        return false;
      }
      counts.set(m.kind,(counts.get(m.kind)||0)+1);
      return selected.has(m.kind);
    });
    for(const g of batch.groups)g.amount.textContent=String(counts.get(g.key)||0);
    const total=batch.matches.length,unseen=batch.matches.filter(m=>!m.read).length;
    const importantCount=batch.matches.filter(isImportant).length;
    const excess=scope!=='guest'&&total>50000;
    $('inboxCleanupCount').textContent='将清理 '+total+' 条';
    $('inboxCleanupNote').textContent=invalid?'请选择有效的截止日期':!selected.size?'请选择消息类型':
      excess?'数量超过 5 万条，请缩小范围':!total&&!skipped?'没有符合条件的消息':
      [skipped?'已排除 '+skipped+' 条未读':'未读 '+unseen+' 条','重要 '+importantCount+' 条'].join(' · ');
    review.disabled=!total||excess;
  }
  form.onchange=e=>{
    if(!batch||batch.request)return;
    if(e.target===allKinds)for(const {input}of batch.groups)input.checked=allKinds.checked;
    updateCleanup();
  };
  form.onsubmit=e=>e.preventDefault();
  review.onclick=()=>{
    if(!batch||busy||!current(epoch)||batch.request)return;
    updateCleanup();
    if(review.disabled)return;
    batch.request={ids:batch.matches.map(m=>m.id),includeUnread:includeUnread.checked};
    const period=age.value==='custom'?date.value+' 及以前':age.selectedOptions[0].textContent;
    $('inboxCleanupRange').textContent=period+' · '+(includeUnread.checked?'含未读消息':'仅已读消息');
    breakdown.replaceChildren();
    for(const g of batch.groups){
      if(!g.input.checked||g.amount.textContent==='0')continue;
      const line=node('li','',g.label);
      line.append(node('strong','',g.amount.textContent+' 条'));
      breakdown.append(line);
    }
    $('inboxCleanupWarning').textContent=(scope==='guest'?'仅清理本浏览器的访客消息。':'仅从当前账号的消息中心移除，无法撤销。')+
      '保留视频、下载任务和订阅。'+(batch.matches.some(hasResult)?'所选消息中的处理更新入口也会移除。':'');
    review.hidden=$('inboxCleanupFilters').hidden=true;
    preview.hidden=confirmCleanup.hidden=false;
    cancel.textContent='返回修改';
    form.firstElementChild.scrollTop=0;
    preview.querySelector('h3').focus({preventScroll:true});
  };
  function cancelCleanup(){
    if(!batch||busy)return;
    if(!batch.request)return leaveCleanup();
    batch.request=null;
    review.hidden=$('inboxCleanupFilters').hidden=false;
    preview.hidden=confirmCleanup.hidden=true;
    cancel.textContent='取消';
    updateCleanup();
    review.focus();
  }
  cancel.onclick=cancelCleanup;
  confirmCleanup.onclick=()=>{
    if(!current(epoch)||busy||!batch?.request)return;
    cancel.disabled=confirmCleanup.disabled=true;
    act('removeMany',batch.request);
  };

  function render(){
    if(!data)return;
    const banner=$('inboxRequests'),requests=data.requests;
    banner.hidden=!(requests?.count>0);
    if(!banner.hidden){
      const parent=requests.kind==='parent';
      banner.textContent=parent?requests.count+' 条儿童观看申请待审核　›':requests.count+' 条观看申请有结果　›';
      banner.onclick=()=>{
        if(!current(epoch))return;
        close();go({kind:parent?'accountRequests':'childRequests'});
      };
    }
    const {rows,fresh,filter}=selection();
    cleanup.disabled=!rows.length;
    // 仅重要栏优先显示未读、系统故障。同级沿用投递顺序，已读后仍能回来处理。
    if(tab===important)rows.sort((a,b)=>a.read-b.read||(b.level==='error')-(a.level==='error'));
    updateTabs(fresh.length,fresh.filter(isImportant).length);
    if(!fresh.length&&document.activeElement===readAll)tab.focus();
    readAll.hidden=filter||tab===important;readAll.disabled=!fresh.length||readAll.hidden;
    $('inboxClear').hidden=!filter;
    const empty=$('inboxEmpty');
    empty.hidden=rows.length>0||(!banner.hidden&&!filter&&tab!==important);
    empty.textContent=filter?'没有符合筛选条件的消息':tab===unread?'暂无未读消息':tab===important?'暂无重要消息':'暂无消息';
    // 先对全部可见消息筛选、统计和排序。翻页只改变展示范围，不改已读操作的范围。
    const focus=document.activeElement,prior=focus.closest('.inbox-row');
    const index=prior?Array.from(list.children).indexOf(prior):-1;
    pages=Math.ceil(rows.length/pageSize);
    const clamped=page>Math.max(1,pages);
    if(clamped){page=Math.max(1,pages);body.scrollTop=0;}
    const start=(page-1)*pageSize,visible=rows.slice(start,start+pageSize);
    list.replaceChildren(...visible.map(row));
    pager.hidden=!!batch||!prefs.hidden||pages<=1;
    previous.disabled=page===1;next.disabled=page>=pages;
    const count=pages>1?page+' / '+pages:'';
    if(pageCount.textContent!==count)pageCount.textContent=count;
    // 页面一直停留在消息列表时，也应准时收起已满 24 小时的入口。
    clearTimeout(checkTimer);
    const upcoming=visible.filter(hasResult).map(m=>m.expiresAt);
    if(upcoming.length)checkTimer=setTimeout(render,Math.max(1,Math.min(...upcoming)-Date.now()));
    if(index!==-1){
      const target=list.querySelector('[data-id="'+prior.dataset.id+'"]')||list.children[clamped?0:Math.min(index,visible.length-1)];
      (target?.querySelector('[data-action="'+focus.dataset.action+'"]')||target?.firstChild||unread).focus({preventScroll:true});
    }else if(pager.contains(focus)&&(pager.hidden||focus.disabled)){
      (pager.hidden?tab:page===1?next:previous).focus({preventScroll:true});
    }
  }
  function validDays(days){return Number.isInteger(days)&&days>=1&&days<=3650;}
  function setAutoCleanup(enabled){
    autoCleanup.setAttribute('aria-checked',String(enabled));
    autoCleanup.textContent=enabled?'已开启':'已关闭';
    $('inboxRetentionRow').hidden=retentionDays.disabled=!enabled;
    retentionDays.setCustomValidity('');
  }
  autoCleanup.onclick=()=>setAutoCleanup(retentionDays.disabled);
  retentionDays.oninput=()=>retentionDays.setCustomValidity(validDays(retentionDays.valueAsNumber)?'':'请输入 1 至 3650 之间的整数天数');
  function settings(on){
    status.textContent='';
    prefs.hidden=$('inboxPrefsFooter').hidden=!on;feed.hidden=toggle.hidden=on;
    pager.hidden=on||pages<=1;
    $('inboxTitle').textContent=on?'消息设置':'消息';
    body.scrollTop=0;
    if(on){
      const p=data.prefs;
      for(const box of boxes)box.checked=!p.muted.includes(box.value);
      quiet.checked=p.quiet.enabled;from.value=p.quiet.start;to.value=p.quiet.end;
      retentionDays.value=validDays(p.autoCleanup?.days)?p.autoCleanup.days:30;
      setAutoCleanup(p.autoCleanup?.enabled===true);
      $('inboxRetentionHelp').textContent=(scope==='guest'?'本浏览器每天刷新时清理。':'每天按接收时间清理。')+
        '重要消息和未读消息始终保留。';
      quiet.focus();
    }else toggle.focus();
  }

  async function refresh(message='',changedCheck){
    if(!started||document.hidden)return;
    if(scope!==viewer()||showAdult!==adult())return reset();
    if(!scope||busy)return;
    const token=++epoch;
    try{
      const result=await getJson('/api/inbox',{adult:showAdult?'1':'0'},{cache:'no-store',timeoutMs:8000});
      if(!current(token))return;
      if(result.scope!==scope||!Array.isArray(result.items)||!result.prefs)return unavailable();
      if(!canManage())result.items=result.items.filter(m=>m.kind!=='hub');
      const next=scope==='guest'?applyGuest(result):result;
      for(const el of triggers)el.classList.remove('hidden');
      if(dialog.open){
        const changed=!data||JSON.stringify(data.requests)!==JSON.stringify(next.requests)||JSON.stringify(data.items)!==JSON.stringify(next.items);
        if(!data){
          status.textContent=message;
          $('inboxRetry').hidden=true;
          feed.hidden=toggle.hidden=false;
        }
        data=next;
        if(changed){
          render();
          if(batch){
            const latest=new Map(next.items.map(m=>[m.id,m]));
            if(batch.rows.some(m=>{
              const row=latest.get(m.id);
              return !row||row.kind!==m.kind||row.at!==m.at||row.read!==m.read||row.level!==m.level;
            }))leaveCleanup('消息已变化，请重新选择清理范围');
          }
        }
        if(changedCheck){
          const item=next.items.find(m=>m.id===changedCheck.id&&m.kind==='seasonCheck');
          status.textContent=item?.processed?'已全部处理':Date.now()>=changedCheck.expiresAt||
            item?.expiresAt&&!item.actionLabel?'处理入口已过期':'检查结果已变化';
          body.scrollTop=0;
        }
      }
      await reminders(next,token);
    }catch{if(current(token))unavailable();}
  }
  function open(){
    closeMenus();
    if(!viewer())return;
    clear();
    if(!dialog.open)dialog.showModal();
    status.textContent='正在读取消息…';
    return refresh();
  }
  async function act(action,extra){
    if(!data||busy||!current(epoch))return;
    const check=action==='open'&&data.items.find(m=>m.id===extra.id&&m.kind==='seasonCheck');
    if(check&&!hasResult(check)){
      if(check.read)return;
      action='read';
    }
    const token=++epoch,body={scope,adult:showAdult,action,...extra};
    busy=true;status.textContent='';dialog.setAttribute('aria-busy','true');
    try{
      const result=scope==='guest'&&action!=='open'?{ok:true}:
        await postJson('/api/inbox/action',body,{timeoutMs:8000});
      if(!current(token))return;
      if(!result.ok||action==='removeMany'&&scope!=='guest'&&!result.changed&&result.removed!==body.ids.length)return unavailable();
      if(scope==='guest'&&!result.changed)saveGuest(body);
      if(action==='removeMany'){
        busy=false;dialog.removeAttribute('aria-busy');
        leaveCleanup(result.changed?'消息已变化，未清理，请重新选择':'已清理 '+body.ids.length+' 条消息');
        return refresh();
      }
      if(check&&action==='open'&&(result.changed||!hasResult(check)||result.target?.kind!=='seasonCheck'||
         result.target.expiresAt!==check.expiresAt||!result.target.job)){
        busy=false;dialog.removeAttribute('aria-busy');
        return refresh('',check);
      }
      if(result.changed||action==='open'&&!result.target){
        revoke();
        status.textContent='记录已变化';
        $('inboxBack').focus();
        return refresh(status.textContent);
      }
      if(action==='open'){
        close();refresh();
        return go(result.target);
      }else if(action==='prefs'){
        data.prefs=body.prefs;
        settings(false);
      }
      busy=false;dialog.removeAttribute('aria-busy');
      return refresh();
    }catch{if(current(token))unavailable();}
  }

  function back(){
    if(batch)return cancelCleanup();
    if(prefs.hidden)return close();
    settings(false);return refresh();
  }
  $('btnInbox').onclick=open;
  $('inboxBack').onclick=back;
  $('inboxRetry').onclick=()=>refresh();
  toggle.onclick=()=>settings(true);
  query.oninput=kind.onchange=()=>showPage(1);
  for(const button of tabs)button.onclick=()=>{tab=button;showPage(1);};
  $('inboxClear').onclick=()=>{query.value=kind.value='';showPage(1);query.focus();};
  readAll.onclick=()=>{
    const through=data.items.reduce((n,m)=>Math.max(n,m.id),0);
    if(through)act('all',{through});
  };
  list.onclick=e=>{
    const button=e.target.closest('button[data-action]');
    if(button)act(button.dataset.action,{id:Number(button.closest('li').dataset.id)});
  };
  prefs.onsubmit=e=>{
    e.preventDefault();
    if(quiet.checked&&from.value===to.value){
      status.textContent='开始和结束时间不能相同。';
      body.scrollTop=0;to.focus();return;
    }
    const days=retentionDays.valueAsNumber;
    if(!retentionDays.disabled&&!validDays(days))return retentionDays.reportValidity();
    act('prefs',{prefs:{muted:boxes.filter(b=>!b.checked).map(b=>b.value),
      quiet:{enabled:quiet.checked,start:from.value,end:to.value},
      autoCleanup:{enabled:!retentionDays.disabled,days:validDays(days)?days:data.prefs.autoCleanup?.days??30}}});
  };
  dialog.onkeydown=e=>{
    if(e.key==='Escape'){e.preventDefault();e.stopPropagation();back();}
  };
  dialog.oncancel=e=>{e.preventDefault();back();};
  dialog.onclick=e=>{
    if(e.target!==dialog)return;
    const r=dialog.getBoundingClientRect();
    if(e.clientX<r.left||e.clientX>r.right||e.clientY<r.top||e.clientY>r.bottom)back();
  };
  function start(){
    if(started)return;
    started=true;
    document.addEventListener('visibilitychange',()=>{revoke();if(!document.hidden)refresh();});
    window.addEventListener('pagehide',revoke);
    window.addEventListener('pageshow',e=>{if(e.persisted)refresh();});
    window.addEventListener('storage',e=>{
      if(e.key===null||e.key==='hg_user_token'||e.key==='hg_token'||e.key==='hg_adult_enabled_v1')reset();
      else if(scope==='guest'&&e.key===guestKey)refresh();
    });
    setInterval(refresh,45000);
    return reset();
  }
  return {start,open,close,reset,refresh,back};
};
