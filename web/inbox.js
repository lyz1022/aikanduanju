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
  const status=$('inboxStatus'),summary=$('inboxSummary'),guestKey='hg_inbox_guest_v1';
  const triggers=document.querySelectorAll('#btnInbox,[data-profile-action="btnInbox"]');
  let started=false,epoch=0,scope='',showAdult=false,busy=false,data=null,tab=all,shownEnd=0;
  function node(tag,cls,text){
    const el=document.createElement(tag);
    if(cls)el.className=cls;
    if(text)el.textContent=text;
    return el;
  }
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
    epoch++;data=null;busy=false;shownEnd=0;
    dialog.removeAttribute('aria-busy');
    list.replaceChildren();
    $('inboxRequests').hidden=true;
    query.value=kind.value=status.textContent=summary.textContent=$('inboxEmpty').textContent='';
    tab=all;updateTabs();
    $('inboxTitle').textContent='消息';
    summary.hidden=prefs.hidden=feed.hidden=toggle.hidden=$('inboxRetry').hidden=true;
    prefs.reset();body.scrollTop=0;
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
    return {prefs:saved.prefs||result.prefs,items:result.items.filter(m=>!removed.has(m.id)).map(m=>({...m,read:read.has(m.id)}))};
  }
  function saveGuest({action,id,prefs}){
    const saved=guestState();
    if(action==='prefs')saved.prefs=prefs;
    else if(action==='remove')saved.removed.push(id);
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
    const q=query.value.trim().toLowerCase(),filter=Boolean(q||kind.value);
    const items=data.items.filter(m=>(!kind.value||m.kind===kind.value)&&m.title.toLowerCase().includes(q));
    const fresh=items.filter(m=>!m.read);
    const rows=tab===unread?fresh:tab===important?items.filter(isImportant):items;
    // 仅重要栏优先显示未读、系统故障。同级沿用投递顺序，已读后仍能回来处理。
    if(tab===important)rows.sort((a,b)=>a.read-b.read||(b.level==='error')-(a.level==='error'));
    updateTabs(fresh.length,fresh.filter(isImportant).length);
    if(!fresh.length&&document.activeElement===readAll)tab.focus();
    readAll.hidden=filter||tab===important;readAll.disabled=!fresh.length||readAll.hidden;
    $('inboxClear').hidden=!filter;
    const empty=$('inboxEmpty');
    empty.hidden=rows.length>0||(!banner.hidden&&!filter&&tab!==important);
    empty.textContent=filter?'没有符合筛选条件的消息':tab===unread?'暂无未读消息':tab===important?'暂无重要消息':'暂无消息';
    const prior=document.activeElement.closest('.inbox-row'),index=prior?Array.from(list.children).indexOf(prior):-1;
    const action=document.activeElement.dataset.action;
    list.replaceChildren(...rows.map(row));
    // 页面一直停留在消息列表时，也应准时收起已满 24 小时的入口。
    clearTimeout(checkTimer);
    const upcoming=rows.filter(hasResult).map(m=>m.expiresAt);
    if(upcoming.length)checkTimer=setTimeout(render,Math.max(1,Math.min(...upcoming)-Date.now()));
    if(index!==-1){
      const next=list.querySelector('[data-id="'+prior.dataset.id+'"]')||list.children[Math.min(index,rows.length-1)];
      (next?.querySelector('[data-action="'+action+'"]')||next?.firstChild||unread).focus({preventScroll:true});
    }
  }
  function settings(on){
    status.textContent='';
    prefs.hidden=!on;feed.hidden=toggle.hidden=on;
    $('inboxTitle').textContent=on?'消息设置':'消息';
    body.scrollTop=0;
    if(on){
      const p=data.prefs;
      for(const box of boxes)box.checked=!p.muted.includes(box.value);
      quiet.checked=p.quiet.enabled;from.value=p.quiet.start;to.value=p.quiet.end;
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
        if(changed)render();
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
      if(!result.ok)return unavailable();
      if(scope==='guest'&&!result.changed)saveGuest(body);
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
      }else if(action==='prefs')settings(false);
      busy=false;dialog.removeAttribute('aria-busy');
      return refresh();
    }catch{if(current(token))unavailable();}
  }

  function back(){
    if(prefs.hidden)return close();
    settings(false);return refresh();
  }
  $('btnInbox').onclick=open;
  $('inboxBack').onclick=back;
  $('inboxRetry').onclick=()=>refresh();
  toggle.onclick=()=>settings(true);
  query.oninput=kind.onchange=render;
  for(const button of tabs)button.onclick=()=>{tab=button;render();};
  $('inboxClear').onclick=()=>{query.value=kind.value='';render();query.focus();};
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
    act('prefs',{prefs:{muted:boxes.filter(b=>!b.checked).map(b=>b.value),
      quiet:{enabled:quiet.checked,start:from.value,end:to.value}}});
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
