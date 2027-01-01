// 月历只展示已有记录。仅用户点选检查时复核订阅的新季，不以检查时间推测上线日期。
(() => {
  'use strict';
  const DAY=86400000;
  const iso=ms=>new Date(ms).toISOString().slice(0,10);
  const today=()=>iso(Date.now()+8*3600000);
  const pad=n=>String(n).padStart(2,'0');
  const labels={released:'已上线',detected:'发现更新',expected:'预计上线'};
  const moves={earlier:'提前',delayed:'延后',changed:'日期调整'};
  const filters=[['week','未来 7 天'],['month','未来 30 天'],['monthOnly','仅月份'],
    ['unknown','未公布'],['delayed','已延期'],['review','待复核']];
  const count=n=>Number.isSafeInteger(n)&&n>0?n:0;
  const key=(s,id=s.id)=>JSON.stringify([s.source,String(id)]);
  function dayOf(item){
    if(!Object.hasOwn(labels,item.kind))return '';
    let date=item.date;
    if(!date&&item.kind==='expected'){
      const stamp=window.SeasonCalendar?.parseDate(item.releaseText);
      if(stamp?.year&&stamp.day)date=iso(Date.UTC(stamp.year,stamp.month-1,stamp.day));
    }
    if(!/^20\d{2}-\d{2}-\d{2}$/.test(date))return '';
    const ms=Date.parse(date+'T00:00:00Z');
    return Number.isFinite(ms)&&iso(ms)===date?date:'';
  }

  function node(tag,cls,...children){
    const el=document.createElement(tag);
    el.className=cls;
    for(const child of children)if(child)el.append(child);
    return el;
  }
  function button(cls,label,action,...children){
    const el=node('button',cls,...children);
    el.type='button';el.setAttribute('aria-label',label);el.onclick=action;
    return el;
  }
  const dayLabel=date=>Number(date.slice(5,7))+'月'+Number(date.slice(-2))+'日';
  const moved=item=>item.kind==='expected'&&!item.stale&&Object.hasOwn(moves,item.change)&&
    typeof item.previousText==='string'&&typeof item.releaseText==='string'&&
    item.previousText&&item.releaseText&&item.previousText!==item.releaseText;
  function moveLine(item){
    const days=Math.abs(item.shiftDays);
    const label=moves[item.change]+(Number.isSafeInteger(days)&&days?' '+days+' 天':'');
    const date=text=>text.replace(/^预计|上线$/g,'');
    const delta=node('b','fc-'+item.change,node('i','fc-dot'),label);
    const dates=node('span','fc-dates',node('span','',date(item.previousText)),' → ',node('span','',date(item.releaseText)));
    dates.title=item.previousText+' → '+item.releaseText;
    return node('span','fc-status fc-move',delta,dates,item.queued?'已加入下载队列':'');
  }
  function collect(follows,seasons,items,visible){
    const catalog=new Map(),days=new Map(),unscheduled=[],seen=new Map(),targets=new Set();
    for(const it of follows)if(visible(it))catalog.set(key(it),{...it,follow:it,followed:true});
    const releases=new Map(seasons.filter(visible).map(season=>[key(season),season]));
    function add(it){
      if(!visible(it)||it.targetId&&!visible({...it,id:it.targetId}))return;
      const current=catalog.get(key(it));
      const row={...current,...it,local:it.local===true,followed:!!(it.followed||current?.followed),
        subscribed:!!(it.subscribed||current?.subscribed)};
      const summary=current||{source:it.source,id:it.id,title:it.title,cover:it.cover,remoteCover:it.remoteCover,tags:it.tags,
        adult:it.adult,epCount:it.epCount,season:it.localSchedule?it.localSeason:it.season};
      summary.subscribed=row.subscribed;summary.followed=row.followed;
      if(it.premiereStatus&&it.kind==='undated'){
        targets.add(key(it));
        summary.premiereStatus=it.premiereStatus;
        summary.title=it.title||summary.title;
        summary.cover=it.cover||summary.cover;
      }
      if(row.local&&!row.targetId){
        if(it.cover?.startsWith('/api/offline/poster/')){
          row.remoteCover=it.remoteCover||current?.remoteCover||current?.cover;
          summary.cover=it.cover;
          summary.remoteCover=row.remoteCover;
        }
        summary.local=true;
        summary.localEntry??=it;
      }
      catalog.set(key(it),summary);
      // 每部追剧和订阅都有一行清单，不能据此给所有剧都添加一条「待定」提醒。
      if(it.kind==='undated'){
        summary.season=it.season;
        summary.epCount=it.epCount||summary.epCount;
        return;
      }
      // 新季的计数不能沿用正在追的上一季。仍保留已有的入队标识。
      if(it.targetId||it.kind==='expected'||it.season&&it.season!==summary.season)row.epCount=it.epCount;
      if(it.targetId&&releases.get(key(it,it.targetId))?.queued)row.queued=true;
      const date=dayOf(it);
      const id=key(it,it.targetId||it.id);
      const signature=JSON.stringify([id,it.season,it.kind,date,it.releaseText,it.epCount,it.added]);
      if(seen.has(signature)){
        if(row.local)Object.assign(seen.get(signature),row);
        return;
      }
      seen.set(signature,row);
      if(it.targetId||it.kind==='released'||it.kind==='detected')targets.add(id);
      if(!date){unscheduled.push(row);return;}
      if(!days.has(date))days.set(date,[]);
      days.get(date).push(row);
    }
    for(const item of items)add(item);
    // 老的新季提醒只有发现记录，不能把加入日期或发信时间挪到月历上。
    for(const item of seasons){
      const from=key(item,item.fromId);
      if(!visible(item)||!catalog.get(from)?.follow||targets.has(key(item)))continue;
      add({...item,id:item.fromId,targetId:item.id,kind:'detected',followed:true,date:''});
    }
    // 改期来自原有已授权、去重的预约，跨月展示，不能往月历多放一条旧日期。
    const changes=[...days.keys()].sort().flatMap(date=>days.get(date)).concat(unscheduled).filter(moved);
    return {catalog:[...catalog.values()],days,unscheduled,changes};
  }

  const fileKinds={video:'视频',nfo:'NFO 资料',poster:'海报',archive:'本季档案',other:'其他文件'};
  const fileActions={move:'移动或改名',regenerate:'重新生成',keep:'保留'};
  const text=value=>typeof value==='string'&&!!value.trim();
  function validPreview(plan,item){
    const dir=plan?.directory;
    return plan?.ok&&plan.state==='preview'&&text(plan.token)&&count(plan.expiresAt)&&
      plan.from===item.from&&plan.to===item.to&&plan.episodes===item.episodes&&plan.title===item.title&&
      text(dir?.before)&&text(dir.after)&&text(plan.message)&&Array.isArray(plan.files)&&
      (plan.files.length||dir.before===dir.after)&&plan.files.every(f=>
        Object.hasOwn(fileKinds,f?.kind)&&Object.hasOwn(fileActions,f.action)&&
        [f.before,f.after].every(name=>name==null||typeof name==='string')&&
        (f.action==='move'?text(f.before)&&text(f.after):text(f.before)||text(f.after)));
  }

  // 文件名和相对目录只以纯文本展示。大量分集按类型折叠，搜索同时匹配原名和新名。
  function shiftFiles(files,makeIcon){
    const list=node('div','fc-shift-files');
    const total=node('span','fc-shift-total');
    total.setAttribute('role','status');
    const tools=node('div','fc-shift-tools',node('h4','','文件清单',total));
    const search=node('input','');
    search.type='search';search.placeholder='搜索文件名或集号';
    search.setAttribute('aria-label',search.placeholder);
    if(files.length>10)tools.append(node('label','fc-shift-search',makeIcon('search'),search));
    function fileRow(f){
      const before=f.before||(f.action==='keep'?f.after:'原来没有此文件');
      const after=f.after||(f.action==='keep'?f.before:'按新季号生成');
      const line=node('div','fc-shift-file',node('small','',fileActions[f.action]),node('bdi','',before));
      if(before!==after)line.append(makeIcon('arrow-right'),node('bdi','',after));
      else line.classList.add('fc-shift-same');
      return line;
    }
    function draw(){
      const q=search.value.trim().toLowerCase();
      const found=q?files.filter(f=>[f.before,f.after].some(n=>n?.toLowerCase().includes(q))):files;
      total.textContent=q?'匹配 '+found.length+' / '+files.length+' 项':'共 '+files.length+' 项';
      list.replaceChildren();
      if(!found.length)list.append(node('p','fc-shift-empty','没有匹配的文件'));
      for(const [kind,label] of Object.entries(fileKinds)){
        const rows=found.filter(f=>f.kind===kind);
        if(!rows.length)continue;
        const actions=[...new Set(rows.map(f=>fileActions[f.action]))].join('、');
        const summary=node('summary','',makeIcon('chevron-right'),node('strong','',label),
          node('span','',rows.length+' 项'),node('small','',actions));
        const group=node('details','',summary);
        group.open=!!q||files.length<=10;
        group.append(...rows.map(fileRow));
        list.append(group);
      }
    }
    search.oninput=draw;
    draw();
    return node('section','fc-shift-manifest',tools,list);
  }

  function shiftPreview(plan,makeIcon){
    const location=(label,season,path)=>node('div','',node('span','',label),node('strong','','第 '+season+' 季'),path&&node('bdi','',path));
    const intro=node('div','fc-shift-title',node('h4','',plan.title),node('span','',plan.episodes+' 集'));
    const route=node('div','fc-shift-route',location('调整前',plan.from,plan.files.length&&plan.directory.before),makeIcon('arrow-right'),
      location('调整后',plan.to,plan.files.length&&plan.directory.after));
    const message=node('p','fc-shift-impact',makeIcon('layers'),plan.message);
    return [intro,route,message,plan.files.length?shiftFiles(plan.files,makeIcon):
      node('p','fc-shift-empty',makeIcon('hard-drive'),node('span','','目录和文件名保持不变'),node('bdi','',plan.directory.after))];
  }

  window.createFollowCalendar=function({$,api,postJson,owner,login,adult,isAdult,allowed,canCheck,refresh,reminders,noticeChanged,toast,sourceLabel,makeCover,makeIcon,open,openLocal,remove}){
    const root=$('followList'),modal=$('followModal');
    const compact=matchMedia('(max-width:748px)');
    const dialog=$('followCheckDialog');
    let view=null,version=0,scan=null,running=null;
    const visible=item=>!!item?.source&&!!item.id&&allowed(item)&&(adult()||!isAdult(item));
    const active=v=>v===view&&v.user===owner()&&v.auth===login()&&v.adult===adult()&&
      !modal.classList.contains('hidden');
    compact.addEventListener('change',()=>{if(view&&active(view))view.fitTabs?.();});
    function reset(){
      endScan();
      if(running&&!sameUser(running)){clearTimeout(running.timer);running=null;}
      version++;
      view=null;
      root.replaceChildren();
      root.removeAttribute('aria-busy');
    }
    // 任务在服务端继续。页面只保留本人正进行的检查，可关闭、重开或从消息只读进入历史结果。
    const sameUser=r=>r.user===owner()&&r.auth===login()&&r.adult===adult()&&canCheck();
    function endScan(){
      if(!scan)return;
      const s=scan;
      scan=null;
      clearTimeout(s.expiry);
      s.stopWatch?.();
      s.clearShift?.();
      if(dialog.open)dialog.close();
      s.panel.remove();s.actions.remove();
      $('btnFollowCheck').disabled=false;
      if(!s.fromInbox&&!modal.classList.contains('hidden'))$('btnFollowCheck').focus({preventScroll:true});
    }
    $('btnFollowCheckClose').onclick=endScan;
    dialog.oncancel=e=>{e.preventDefault();endScan();};
    dialog.onkeydown=e=>{
      if(e.key==='Escape'){e.preventDefault();e.stopPropagation();endScan();}
    };
    dialog.onclick=e=>{
      if(e.target!==dialog)return;
      const rect=dialog.getBoundingClientRect();
      if(e.clientX<rect.left||e.clientX>rect.right||e.clientY<rect.top||e.clientY>rect.bottom)endScan();
    };
    dialog.onclose=()=>{if(!dialog.open)endScan();};

    async function observe(run){
      function current(){
        if(sameUser(run))return running===run||scan?.run===run;
        if(scan?.run===run)endScan();
        if(running===run)running=null;
        return false;
      }
      if(!current())return;
      try{
        const path='/api/me/follows/season-check';
        const first=!run.job;
        const data=run.job?await api(path,{job:run.job,adult:run.adult?'1':'0'},{cache:'no-store',timeoutMs:15000}):
          await postJson(path,{adult:run.adult,...(run.recheck&&{recheck:run.recheck})},{timeoutMs:15000});
        if(!current())return;
        const processed=data?.done===true&&data.processed===true;
        if(!data?.ok||!data.job||run.job&&data.job!==run.job||!processed&&!Array.isArray(data.items)||
           run.resultOnly&&!processed&&(!data.done||data.expiresAt!==run.expiresAt))throw Error('无法读取新季检查进度');
        if(data.pending&&!processed){
          if(!first||!data.done||!count(data.expiresAt))throw Error('无法读取待处理的新季');
          if(running===run)running=null;
          if(scan?.run===run)scan.pending(data);
          return;
        }
        // 待处理提示、消息入口和续看进度均不应重新触发独立提醒。
        if(first&&!processed)reminders();
        run.job=data.job;
        if(!data.done)run.progress={checked:data.checked,total:data.total};
        if(scan?.run===run)scan.show(data);
        if(data.done){
          if(running===run){
            running=null;
            if(!modal.classList.contains('hidden'))refresh();
            noticeChanged();
            if(data.noticeFailed&&scan?.run!==run)toast('检查完成，消息保存失败');
          }
        }else{
          run.timer=setTimeout(()=>observe(run),scan?.run===run?1500:4000);
        }
      }catch(e){
        if(running===run)running=null;
        if(scan?.run===run&&sameUser(run))scan.error(e);
      }
    }
    function checkSeasons(target){
      if(scan)return true;
      if(!canCheck()||!login()||!owner()||owner()==='guest')return false;
      const fromInbox=!!target;
      if(fromInbox?typeof target.job!=='string'||!target.job||!count(target.expiresAt)||target.expiresAt<=Date.now():
          modal.classList.contains('hidden'))return false;
      const resume=!fromInbox&&running&&sameUser(running);
      const run=resume?running:{user:owner(),auth:login(),adult:adult(),resultOnly:fromInbox,job:target?.job,expiresAt:target?.expiresAt};
      if(!fromInbox)running=run;
      const s=scan={run,fromInbox};
      const current=()=>scan===s&&dialog.open&&sameUser(run)&&!s.expired;
      const panel=s.panel=node('section','fc-scan');
      const actions=s.actions=node('div','fc-scan-actions');
      const title=$('followCheckTitle');
      title.textContent=fromInbox?'处理更新':'检查新季';
      const back=button('btn ghost',fromInbox?'关闭处理页':'后台检查',endScan,fromInbox?'关闭':'后台检查');
      const summary=node('strong','fc-scan-progress',fromInbox?'正在读取检查结果…':'正在检查红果订阅…');
      summary.setAttribute('role','status');
      const percent=node('span','fc-scan-percent');
      const bar=node('progress','');
      bar.setAttribute('aria-label','红果订阅检查进度');
      const heading=node('h4','');
      const select=node('input','');select.type='checkbox';
      const all=node('label','fc-scan-all',select,'全选可下载');
      const head=node('div','fc-scan-head',heading,all);
      const results=node('div','fc-scan-list');
      const reviews=node('section','fc-shift-list');
      const groups=node('div','fc-scan-groups',reviews,head,results);
      const receipt=node('p','fc-shift-receipt');
      receipt.setAttribute('role','status');
      const note=node('p','fc-scan-note',fromInbox?'':'已启用的红果订阅按系列合并，首播预约单独检查。关闭后继续检查，结果发到消息中心。');
      const next=button('btn','下载所选',review);
      const submit=button('btn','确认下载',download,'确认下载');
      const cancel=button('btn ghost','返回选择',()=>{confirming=false;sync();next.focus();},'返回选择');
      const repeat=button('btn ghost','重新检查',()=>respond(true),'重新检查');
      const handle=button('btn','现在处理',()=>respond(false),'现在处理');
      actions.append(back,cancel,submit,next,repeat,handle);
      panel.append(node('div','fc-scan-count',summary,percent),bar,note,receipt,groups);
      $('btnFollowCheck').disabled=true;
      dialog.append(panel,actions);
      dialog.showModal();
      title.focus({preventScroll:true});
      let rows=[],changes=[],done=false,confirming=false,sending=false,pending=null,watchVersion=0;
      const selected=()=>rows.filter(r=>r.ready&&r.box.checked);
      function sync(){
        const total=rows.filter(r=>r.ready).length,chosen=selected();
        const count=chosen.length,reviewing=confirming||sending;
        const episodes=chosen.reduce((n,r)=>n+r.item.episodes,0);
        heading.textContent=reviewing?(confirming?'确认下载 ':'本次选择 ')+count+' 季 · '+episodes+' 集':
          '待下载的新季'+(done||total?' · '+total+' 季':'');
        head.hidden=!done||!rows.length;
        reviews.hidden=!done||!changes.length||reviewing;
        back.hidden=confirming||!!pending;
        repeat.hidden=handle.hidden=!pending;
        select.checked=count>0&&count===total;select.indeterminate=count>0&&count<total;
        all.hidden=!done||!total||reviewing;
        next.hidden=!done||!total||reviewing;next.disabled=!count;
        next.textContent=count?'下载所选（'+count+'）':'下载所选';
        next.setAttribute('aria-label',next.textContent);
        submit.hidden=cancel.hidden=!confirming;
        for(const row of rows){
          row.box.disabled=!done||!row.ready||reviewing;
          row.line.hidden=reviewing&&!row.box.checked;
        }
      }
      select.onchange=()=>{
        if(!current()||!done||confirming||sending)return;
        for(const r of rows)r.box.checked=r.ready&&select.checked;
        sync();
      };
      function row(item){
        const box=node('input','');box.type='checkbox';box.onchange=sync;
        const name=item.title+' · 第 '+item.season+' 季';
        box.setAttribute('aria-label',name);
        const status=node('span','fc-scan-state');
        const message=node('small','fc-scan-msg');
        const meta='第 '+item.season+' 季 · '+item.episodes+' 集';
        const data=node('div','fc-scan-data',node('strong','',item.title),node('span','',meta),message);
        const line=node('label','fc-scan-row',box,data,status);
        const entry={item,box,line,ready:true};
        entry.show=(state,text)=>{
          const label={blocked:'待核实',waiting:'待上线',
            existing:'已有记录',error:'提交失败',sending:'提交中…',added:'已加入下载'}[state];
          line.dataset.state=state;
          status.textContent=label;
          message.textContent=text&&text!==label&&state!=='added'?text:'';
        };
        return entry;
      }
      function deadline(){
        const end=new Date(run.expiresAt);
        return (changes.length?'检查结果':'')+'有效至 '+(end.getMonth()+1)+'月'+end.getDate()+'日 '+
          pad(end.getHours())+':'+pad(end.getMinutes());
      }
      function expire(){
        if(!current())return;
        const busy=changes.some(it=>it.processing);
        s.expired=true;
        s.stopWatch();
        s.clearShift();
        rows=[];changes=[];pending=null;done=confirming=sending=false;returnButton();
        results.replaceChildren();reviews.replaceChildren();sync();
        bar.hidden=true;percent.textContent='';
        summary.textContent='检查结果已过期';
        note.textContent=busy?'检查结果保留 24 小时，已提交的季号调整不受影响。':'检查结果保留 24 小时，请回到追剧提醒重新检查。';
      }
      function valid(){
        if(scan===s&&!sameUser(run))endScan();
        if(!current())return false;
        if(run.expiresAt&&Date.now()>=run.expiresAt){expire();return false;}
        return true;
      }
      function returnButton(){
        if(fromInbox)return;
        back.textContent='返回日历';
        back.setAttribute('aria-label','返回追剧日历');
      }
      const available=data=>data.items.filter(it=>it?.state==='ready'&&it.source==='hongguo'&&
        allowed(it)&&(run.adult||!isAdult(it)));
      const toReview=data=>{
        if(data.reviews!==undefined&&!Array.isArray(data.reviews))throw Error('无法读取季号复核结果');
        return (data.reviews||[]).filter(it=>it&&(!it.source||it.source==='hongguo')&&
          allowed({...it,source:'hongguo'})&&(run.adult||!isAdult(it)));
      };
      const processingMessage='已在后台调整季号，完成后会发送站内消息。可以关闭处理页。';
      s.pending=data=>{
        run.expiresAt=data.expiresAt;
        if(!valid())return;
        pending=data.job;
        title.textContent='上次检查';
        summary.textContent='存在待处理内容，是否现在处理？';
        const n=available(data).length,list=toReview(data),busy=list.filter(it=>it.processing).length,m=list.length-busy;
        note.textContent='上次检查还有 '+[n&&n+' 季可下载',m&&m+' 项季号变更待复核',
          busy&&busy+' 项季号正在后台调整'].filter(Boolean).join('，')+'。';
        bar.hidden=true;
        s.expiry=setTimeout(expire,Math.max(1,run.expiresAt-Date.now()));
        sync();handle.focus({preventScroll:true});
      };
      function respond(recheck){
        if(!pending||!valid())return;
        clearTimeout(s.expiry);
        run.resultOnly=!recheck;
        if(recheck){
          run.recheck=pending;
          run.expiresAt=undefined;
          running=run;
        }else run.job=pending;
        pending=null;
        sync();
        bar.hidden=false;
        title.textContent=recheck?'检查新季':'处理更新';
        summary.textContent=recheck?'正在检查红果订阅…':'正在读取检查结果…';
        note.textContent=recheck?'关闭后会继续检查，结果发到消息中心。':'';
        if(!recheck)returnButton();
        title.focus({preventScroll:true});
        observe(run);
      }
      s.show=(data,polling=false)=>{
        // 从消息点开到读取结果之间，订阅或另一台设备可能已经处理了最后一季。
        if(data.done===true&&data.processed===true){
          if(!current())return;
          rows=[];changes=[];results.replaceChildren();reviews.replaceChildren();sync();
          title.textContent='检查结果';
          panel.classList.add('fc-scan-processed');
          summary.replaceChildren(makeIcon('circle-check'),'已全部处理');
          note.textContent=percent.textContent='';
          bar.hidden=true;
          returnButton();
          clearTimeout(s.expiry);
          if(running!==run&&!receipt.textContent)noticeChanged();
          return;
        }
        if(!valid())return;
        done=data.done===true;
        bar.hidden=false;
        summary.textContent=(done?'已检查 ':'正在检查 ')+data.checked+' / '+data.total+' 部';
        bar.max=data.total||1;bar.value=done?bar.max:data.checked;
        percent.textContent=Math.floor(100*bar.value/bar.max)+'%';
        if(!done)return;
        returnButton();
        run.expiresAt=data.expiresAt;
        if(!valid())return;
        // 结果由服务端按在订、可见、可下载的最新季确定。未完成时不提前展示部分项目。
        const items=available(data),pendingChanges=toReview(data);
        const hasResults=items.length||pendingChanges.length;
        if(hasResults&&!count(run.expiresAt))throw Error('无法核实结果有效期，请重新检查');
        if(items.some(it=>!it.key||!count(it.season)||!count(it.episodes)))throw Error('新季资料不完整，请重新检查');
        if(pendingChanges.some(it=>!text(it.key)||!text(it.title)||!count(it.from)||!count(it.to)||
          it.from===it.to||!count(it.episodes)))throw Error('季号变更资料不完整，请重新检查');
        if(new Set([...items,...pendingChanges].map(it=>it.key)).size!==items.length+pendingChanges.length)
          throw Error('检查结果有重复，请重新检查');
        showChanges(pendingChanges);
        // 进度轮询不清空其他新季的勾选，服务端已移除或身份变化的项目不沿用选择。
        const nextRows=items.map(item=>polling&&rows.find(r=>r.item.key===item.key&&r.item.title===item.title&&
          r.item.season===item.season&&r.item.episodes===item.episodes)||row(item));
        if(nextRows.length!==rows.length||nextRows.some((r,i)=>r!==rows[i]))results.replaceChildren(...nextRows.map(r=>r.line));
        rows=nextRows;
        title.textContent=hasResults?'处理更新':'检查完成';
        const failed=data.failed-changes.length,busy=changes.some(it=>it.processing);
        if(busy)receipt.textContent=processingMessage;
        note.textContent=failed>0?failed+' 部暂未核实，可稍后重新检查。':
          busy?'':changes.some(it=>it.error)?'季号调整未完成，请查看原因。':
          changes.length?'红果调整了季号。确认前，本地文件保持原样。':
          rows.length?'请选择要下载的新季。':!data.total?'暂无可检查的红果订阅。':
            run.resultOnly?'本次更新已处理或不再可下载。':'暂无更新';
        if(hasResults)note.append(node('span','fc-scan-until',deadline()));
        if(data.noticeFailed)note.append(' 消息保存失败。');
        clearTimeout(s.expiry);
        if(hasResults)s.expiry=setTimeout(expire,Math.max(1,run.expiresAt-Date.now()));
        sync();
      };
      // 只在处理页可见时读取原任务。关页、过期或切换账号后，即使旧响应迟到也不能回写。
      s.stopWatch=()=>{clearTimeout(s.watch);watchVersion++;};
      function watch(delay=2000){
        s.stopWatch();
        if(!changes.some(it=>it.processing))return;
        const version=watchVersion;
        s.watch=setTimeout(async()=>{
          if(!valid()||version!==watchVersion)return;
          if(confirming||sending||s.shift)return watch();
          try{
            const data=await api('/api/me/follows/season-check',{job:run.job,adult:run.adult?'1':'0'},
              {cache:'no-store',timeoutMs:15000});
            if(!valid()||version!==watchVersion)return;
            if(confirming||sending||s.shift)return watch();
            if(!data?.ok||!data.done||data.job!==run.job||
              !data.processed&&(data.expiresAt!==run.expiresAt||!Array.isArray(data.items)))
              throw Error('检查结果已变化，请重新打开');
            const next=toReview(data);
            if(changes.some(r=>r.processing&&!next.some(t=>t.key===r.key&&t.processing))){
              receipt.textContent=next.some(r=>r.error)?'':'后台调整已结束，可在消息中心查看结果。';
              noticeChanged();
              if(!modal.classList.contains('hidden'))refresh();
            }
            s.show(data,true);
          }catch(e){
            if(!valid()||version!==watchVersion)return;
            if(!(e.status>=500||['NETWORK','OFFLINE','TIMEOUT'].includes(e.code))){
              rows=[];changes=[];results.replaceChildren();reviews.replaceChildren();
              receipt.textContent='';
              return s.error(e);
            }
            receipt.textContent='暂时无法获取进度，稍后会自动重试。';
            watch(5000);
          }
        },delay);
      }
      function showChanges(items){
        changes=items;
        if(!items.length){reviews.replaceChildren();s.stopWatch();return;}
        const busy=items.filter(it=>it.processing).length;
        const label=busy?'季号变更 · '+busy+' 项调整中'+(busy<items.length?'，'+(items.length-busy)+' 项待复核':''):
          '季号变更待复核 · '+items.length+' 项';
        reviews.replaceChildren(node('h4','',makeIcon(busy?'refresh-cw':'triangle-alert'),label),...items.map(shiftRow));
        watch();
      }
      s.error=e=>{
        if(!valid())return;
        done=false;sync();returnButton();
        bar.hidden=true;percent.textContent='';
        summary.textContent=run.job?'暂时无法读取检查结果':'检查中断';
        note.textContent=e.message||'无法检查更新，请稍后重试。';
        if(!fromInbox&&!run.job)note.append(button('fc-scan-retry','重新检查',()=>{endScan();checkSeasons();},'重新检查'));
      };
      const mayAdjust=item=>item.canApply===true&&globalThis.aikanFamily?.can('admin')!==false&&
        globalThis.aikanFamily?.can('files')!==false;
      function shiftRow(item,index){
        const name=node('strong','',item.title);
        const change=node('span','fc-shift-change','第 '+item.from+' 季',makeIcon('arrow-right'),
          node('b','','第 '+item.to+' 季'),'· '+item.episodes+' 集');
        const info=node('div','',name,change);
        info.id='fc-shift-'+index;
        const line=node('div','fc-shift-row',info);
        if(item.processing){
          const busy=button('btn ghost','后台调整中',null,'后台调整中');
          busy.disabled=true;line.append(busy);
          if(item.progressText)line.append(node('small','fc-shift-progress',item.progressText));
        }else if(!mayAdjust(item))line.append(node('small','','请联系有文件整理权限的管理员处理。'));
        else{
          const trigger=button('btn ghost','预览调整',()=>preview(item,trigger),'预览调整');
          trigger.setAttribute('aria-describedby',info.id);
          line.append(trigger);
        }
        if(!item.processing&&item.error)line.append(node('small','fc-shift-error',item.error));
        return line;
      }
      s.clearShift=()=>{
        if(!s.shift)return;
        clearTimeout(s.shift.timer);
        s.shift.page.remove();
        s.shift=null;
        dialog.classList.remove('fc-shift-open');
        panel.hidden=actions.hidden=false;
        title.textContent='处理更新';
      };
      // 两次操作都绑定当前账号、任务和待核项。令牌只留在这次预览，绝不回传页面上的文件路径。
      async function preview(item,trigger){
        if(!valid()||!done||sending||confirming||s.shift||!changes.includes(item)||item.processing)return;
        if(!mayAdjust(item))return showChanges(changes);
        s.stopWatch();
        const path='/api/me/follows/season-shift';
        const body={job:run.job,key:item.key,adult:run.adult};
        const status=node('p','fc-shift-loading','正在核对本季目录和文件…');
        status.setAttribute('role','status');
        const content=node('div','fc-shift-content',status);
        const until=node('span','fc-shift-until');
        const no=button('btn ghost','取消',leave,'取消');
        const yes=button('btn','确认调整',apply,'确认调整');
        yes.hidden=true;
        const page=node('section','fc-shift-page',content,node('div','fc-scan-actions',until,no,yes));
        const shift=s.shift={page};
        const live=()=>s.shift===shift&&valid();
        let applying=false,plan;
        function leave(){
          if(!live()||applying)return;
          s.clearShift();
          trigger.focus({preventScroll:true});
          watch();
        }
        function blocked(message){
          if(!live())return;
          applying=false;plan=null;
          clearTimeout(shift.timer);
          title.textContent='季号调整';
          status.textContent=message;
          content.replaceChildren(node('h4','',item.title),status);
          until.textContent='';
          yes.hidden=true;no.disabled=false;
          no.textContent='返回处理页';
          no.setAttribute('aria-label',no.textContent);no.focus({preventScroll:true});
        }
        const timedOut=()=>blocked('预览已过期，请返回处理页重新预览。');
        function background(){
          if(!live())return;
          s.clearShift();
          showChanges(changes.map(it=>it===item?{...it,processing:true,canApply:false,error:''}:it));
          note.replaceChildren(node('span','fc-scan-until',deadline()));
          receipt.textContent=processingMessage;
          title.focus({preventScroll:true});
          noticeChanged();
        }
        async function apply(){
          if(!live()||applying||!plan)return;
          if(Date.now()>=plan.expiresAt)return timedOut();
          if(!mayAdjust(item))return blocked('整理权限已变化，请联系管理员。');
          applying=true;yes.disabled=no.disabled=true;
          clearTimeout(shift.timer);
          yes.textContent='正在提交…';
          until.textContent='正在提交季号调整请求。';
          let result;
          try{
            result=await postJson(path,{...body,token:plan.token},{timeoutMs:120000});
          }catch(e){
            return blocked(e.status?e.message:'暂未收到调整结果，请重新查看检查结果。');
          }
          if(result?.ok&&result.state==='processing')return background();
          if(!result?.ok||result.state!=='applied')return blocked(result?.message||'调整未完成，请返回处理页重新核对。');
          if(sameUser(run)){
            noticeChanged();
            if(!modal.classList.contains('hidden'))refresh();
          }
          if(!live())return;
          s.clearShift();
          receipt.textContent=result.message||'《'+item.title+'》已调整为第 '+item.to+' 季。';
          done=false;rows=[];changes=[];sync();
          results.replaceChildren();reviews.replaceChildren();
          summary.textContent='正在刷新检查结果…';
          bar.hidden=true;percent.textContent=note.textContent='';
          title.focus({preventScroll:true});
          run.resultOnly=true;
          await observe(run);
        }
        panel.hidden=actions.hidden=true;
        dialog.classList.add('fc-shift-open');
        title.textContent='季号调整预览';
        dialog.append(page);
        title.focus({preventScroll:true});
        try{
          const data=await postJson(path,body,{timeoutMs:60000});
          if(!live())return;
          if(data?.ok&&data.state==='processing')return background();
          if(!mayAdjust(item))return blocked('整理权限已变化，请联系管理员。');
          if(data?.state==='blocked')return blocked(data.message||'暂时无法调整，请返回处理页重新核对。');
          if(!validPreview(data,item))return blocked('预览资料不完整或已变化，请重新检查更新。');
          const end=new Date(Math.min(run.expiresAt,data.expiresAt));
          if(Date.now()>=end)return timedOut();
          content.replaceChildren(...shiftPreview(data,makeIcon));
          until.textContent='预览有效至 '+pad(end.getHours())+':'+pad(end.getMinutes());
          shift.timer=setTimeout(timedOut,Math.max(1,end-Date.now()));
          plan=data;
          yes.hidden=false;
        }catch(e){blocked(e.message||'暂时无法生成预览，请稍后重试。');}
      }
      function review(){
        if(!valid()||!done||sending||confirming||s.shift||!selected().length)return;
        confirming=true;sync();results.scrollTop=0;cancel.focus();
      }
      async function download(){
        if(!valid()||!confirming||sending||s.shift)return;
        const batch=selected();
        if(!batch.length)return;
        sending=true;confirming=false;sync();
        percent.textContent='';bar.max=batch.length;bar.value=0;
        note.textContent='关闭后，将停止提交剩余的季。';
        let completed=0;
        for(const r of batch){
          if(!valid())return;
          summary.textContent='正在提交 '+(bar.value+1)+' / '+batch.length+' 季';
          r.show('sending');
          try{
            const result=await postJson('/api/me/follows/season-download',{job:run.job,key:r.item.key,adult:run.adult},{timeoutMs:60000});
            if(!valid()){
              if(result?.ok&&sameUser(run))noticeChanged();
              return;
            }
            if(!result?.ok||!['queued','existing','blocked','waiting'].includes(result.state))throw Error('未收到有效的下载结果');
            r.ready=!['queued','existing'].includes(result.state);
            if(!r.ready)completed++;
            r.show(result.state==='queued'?'added':result.state,result.message);
          }catch(e){
            if(!valid())return;
            r.show('error',e.message||'暂时无法提交，请稍后再试。');
          }
          r.box.checked=false;
          bar.value++;
        }
        sending=false;sync();
        if(completed)noticeChanged();
        if(!changes.length&&rows.every(r=>!r.ready)){
          title.textContent='已全部处理';
          clearTimeout(s.expiry);
          head.hidden=true;
        }
        summary.textContent='已处理 '+batch.length+' 季';
        note.textContent=completed<batch.length?(batch.length-completed)+' 季尚未加入，可查看原因后重新勾选。':'';
        if(changes.length)note.append(node('span','fc-scan-until',deadline()));
        if(!modal.classList.contains('hidden'))refresh();
      }
      sync();
      if(!resume)observe(run);
      else if(run.progress)s.show(run.progress);
      return true;
    }
    let descriptionIndex=0;
    function entry(v,item,all){
      const target=item.targetId||item.id;
      const title=item.title||String(item.id);
      const row=node('div','fc-entry');
      const info=node('span','fc-info',node('strong','',title));
      const n=count(item.epCount),added=count(item.added);
      const kind=Object.hasOwn(labels,item.kind)?item.kind:'undated';
      const undated=!dayOf(item);
      const mark=all?'':kind==='expected'&&undated?'日期待定':
        kind==='expected'&&item.releaseText&&(item.yearUnspecified||moved(item))?item.releaseText:labels[kind]||'日期待定';
      const extra=all?[]:[added?'新增 '+added+' 集':'',item.stale||v.range==='review'?'待复核':'',
        item.queued?'已加入下载队列':'',undated&&item.releaseText!==mark&&item.releaseText];
      if(v.tab==='changes')info.append(moveLine(item));
      else if(mark){
        const scheduled=kind==='released'&&text(item.scheduledText);
        const dot=node('i','fc-dot');
        const badge=node('b','fc-'+kind,!scheduled&&dot,mark);
        const line=node('span','fc-status',scheduled?
          node('span','fc-scheduled',dot,item.scheduledText+' · ',badge):badge);
        if(extra.some(Boolean))line.append(extra.filter(Boolean).join(' · '));
        info.append(line);
      }
      const premiere=item.premiereStatus;
      const label={upcoming:'已预约',paused:'预约已暂停',review:'预约待核实',canceled:'已取消上线'}[premiere];
      const context=[sourceLabel(item.source),premiere?'新剧首播':count(item.season)?'第 '+item.season+' 季':'',
        n&&!label?'已收录 '+n+' 集':'',label||(item.subscribed?'已订阅':item.followed?'追剧':'')].filter(Boolean);
      const meta=node('span','fc-meta',...context.map(part=>node('span','',part)));
      // 预约指向的季还未发布。可打开本地详情只说明同系列在库，不代表本季能播放。
      const localLabel=!all&&(item.otherSeason||item.localSchedule)
        ?item.otherSeason==='other'?'其他季可看':'前季可看':'本地观看';
      if(item.local===true)meta.append(node('span','fc-local',makeIcon('monitor'),localLabel));
      info.append(meta);
      const cover=makeCover(item.cover,title,item.source,target,item.tags,item.remoteCover);
      cover.alt='';
      const link=button('fc-open',(item.local?localLabel:label?'查看预约':item.targetId?'查看新季':'打开')+'《'+title+'》',()=>{
        if(!active(v)||!visible(item)||!visible({...item,id:target}))return;
        if(item.local===true)return openLocal(all?item.localEntry:{...item,id:target});
        open(target,item.source);
      },cover,info,makeIcon('chevron-right'));
      info.id='fc-info-'+(++descriptionIndex);
      link.setAttribute('aria-describedby',info.id);
      row.append(link);
      if(all&&item.follow){
        const cancel=button('fc-remove','取消追更《'+title+'》',async()=>{
          if(!active(v)||!visible(item.follow))return;
          cancel.disabled=true;
          try{await remove(item.follow);}finally{cancel.disabled=false;}
        },'取消追更');
        row.append(cancel);
      }
      return row;
    }
    function draw(v,focus){
      if(!active(v))return;
      const {days,catalog,unscheduled,changes}=v.data;
      const month=v.month,[year,m]=month.split('-').map(Number),now=today();
      const dates=[...days.keys()].filter(k=>k.startsWith(month+'-')).sort();
      const monthly=dates.reduce((sum,k)=>sum+days.get(k).length,0);
      const buttons=new Map();
      const control=(id,cls,label,fn,...content)=>{
        const b=button(cls,label,()=>{
          if(!active(v))return;
          fn();draw(v,id);
        },...content);
        buttons.set(id,b);
        return b;
      };
      const choose=date=>{
        if(date)v.month=date.slice(0,7);
        v.day=date;v.tab='month';v.range='';
      };
      const step=dir=>{
        const next=iso(Date.UTC(year,m-1+dir,1)).slice(0,7);
        const b=control(dir,'fc-step',dir<0?'上个月':'下个月',()=>{v.month=next;choose('');},
          makeIcon(dir<0?'chevron-left':'chevron-right'));
        b.disabled=!next.startsWith('20');return b;
      };
      const title=year+'年'+m+'月';
      const nav=node('div','fc-nav',node('strong','',title),
        step(-1),control('today','fc-today','今天',()=>{v.month=now.slice(0,7);choose(now);},'今天'),step(1));
      const grid=node('div','fc-grid');
      grid.setAttribute('role','group');grid.setAttribute('aria-label',title+'，北京时间');
      for(const d of '一二三四五六日')grid.append(node('span','fc-weekday',d));
      const first=(new Date(Date.UTC(year,m-1,1)).getUTCDay()+6)%7;
      for(let i=0;i<first;i++)grid.append(node('span',''));
      for(let i=1;i<=new Date(Date.UTC(year,m,0)).getUTCDate();i++){
        const day=month+'-'+pad(i),rows=days.get(day)||[];
        const marks=node('span','fc-dots');
        const notes=[];
        for(const [kind,label]of Object.entries(labels)){
          const n=rows.filter(s=>s.kind===kind).length;
          if(n){marks.append(node('i','fc-dot fc-'+kind));notes.push(label+' '+n+' 条');}
        }
        if(rows.length)marks.append(node('small','fc-count',rows.length+'项'));
        else if(day===now)marks.append(node('small','fc-count','今天'));
        const date=control(day,'fc-day'+(rows.length?' fc-has':''),title+i+'日，'+(notes.join('，')||'无记录'),
          ()=>choose(v.day===day?'':day),node('span','fc-num',String(i)),marks);
        date.dataset.day=day;
        date.setAttribute('aria-pressed',String(v.day===day));
        if(day===now)date.setAttribute('aria-current','date');
        grid.append(date);
      }
      const legend=node('div','fc-legend');
      for(const [kind,label]of Object.entries(labels)){
        const total=dates.reduce((n,d)=>n+days.get(d).filter(item=>item.kind===kind).length,0);
        legend.append(node('span','',node('i','fc-dot fc-'+kind),label,node('b','',String(total))));
      }
      const left=node('section','fc-month',nav,grid,legend);
      const navs=node('div','fc-tabs');
      navs.setAttribute('role','group');navs.setAttribute('aria-label','提醒范围');
      for(const [tab,label,n]of [['month',v.day?'当天更新':'本月更新',v.day?days.get(v.day)?.length||0:monthly],
        ['unknown','日期待定',unscheduled.length],['changes','日期变动',changes.length],['all','全部',catalog.length]]){
        const b=control(tab,'fc-tab',label+' '+n,()=>{v.tab=tab;v.day='';v.range='';},label,node('small','',String(n)));
        b.setAttribute('aria-pressed',String(v.tab===tab));
        navs.append(b);
      }
      const select=node('select','fc-select');
      select.setAttribute('aria-label','筛选排期');
      select.add(new Option('按月查看',''));
      for(const [value,name]of filters)select.add(new Option(name,value));
      select.onchange=()=>{
        if(!active(v))return;
        choose('');
        if(select.value==='all')v.tab='all';
        else if(select.value){v.tab='range';v.range=select.value;}
        draw(v,'range');
      };
      buttons.set('range',select);
      const filter=node('label','fc-filter',makeIcon('sliders-horizontal'),select);
      navs.append(filter);
      const list=node('div','fc-list');
      // 窄屏把清单收进原有筛选菜单。旋转时只移交入口和焦点，保留同一份已授权清单。
      const allTab=buttons.get('all'),option=new Option('追剧清单','all');
      const heading=v.tab==='all'&&node('h4','fc-date fc-range','追剧清单 · '+catalog.length+' 项',
        control('clear','fc-clear','清除筛选',()=>choose(''),'清除筛选'));
      v.fitTabs=()=>{
        const narrow=compact.matches,showList=narrow&&v.tab==='all';
        const focused=document.activeElement;
        if(narrow){
          allTab.remove();select.add(option);
          if(heading)list.prepend(heading);
          if(focused===allTab)(showList?select:buttons.get(v.tab)).focus({preventScroll:true});
        }else{
          option.remove();navs.insertBefore(allTab,filter);
          if(heading){
            heading.remove();
            if(focused===select||heading.contains(focused))allTab.focus({preventScroll:true});
          }
        }
        select.value=showList?'all':v.range||'';
        filter.classList.toggle('fc-active',!!v.range||showList);
      };
      v.fitTabs();
      if(v.error)list.append(node('p','fc-notice','更新日历暂时无法读取，请稍后再试。'));
      // 页面只筛选本次请求已授权的排期。以服务端已定位的日期为准，月级预约不补日号。
      let visibleDays=days,waiting=[];
      if(v.tab==='range'){
        visibleDays=new Map();
        const start=Date.parse(now);
        const keep=(item,date)=>{
          if(v.range==='review'&&item.stale)return true;
          if(item.kind!=='expected')return false;
          const stamp=window.SeasonCalendar.parseDate(item.releaseText);
          const delta=date?(Date.parse(date)-start)/DAY:null;
          if(date&&v.range==='unknown')return false;
          const olderMonth=stamp?.year&&!stamp.day&&Date.UTC(stamp.year,stamp.month,0)<start;
          const review=item.stale||delta<0||olderMonth||stamp?.day&&!date;
          return window.SeasonCalendar.matches({item,stamp,delta,review},v.range);
        };
        for(const [day,items] of days){
          const rows=items.filter(item=>keep(item,day));
          if(rows.length)visibleDays.set(day,rows);
        }
        waiting=unscheduled.filter(item=>keep(item,''));
        const n=[...visibleDays.values()].reduce((sum,items)=>sum+items.length,waiting.length);
        const name=filters.find(([value])=>value===v.range)[1];
        const heading=node('h4','fc-date fc-range',name+' · '+n+' 项',
          control('clear','fc-clear','清除筛选',()=>choose(''),'清除筛选'));
        heading.setAttribute('aria-live','polite');
        list.append(heading);
        if(!n)list.append(node('p','fc-empty','没有符合条件的排期'));
      }
      if(v.tab==='month'||v.tab==='range'){
        const shown=v.range?[...visibleDays.keys()].sort():v.day?[v.day]:dates;
        if(shown.some(day=>visibleDays.get(day)?.some(row=>row.kind==='expected'&&row.yearUnspecified)))
          list.append(node('p','fc-precision','未标年份的月日仅匹配未来 30 天'));
        for(const date of shown){
          const entries=visibleDays.get(date)||[];
          const offset=(Date.parse(date)-Date.parse(now))/DAY;
          const week='周'+'日一二三四五六'[new Date(date).getUTCDay()];
          const label=offset===0?'今天 · '+week:offset===1?'明天 · '+week:week;
          const calendarDay=(v.range?date.slice(0,4)+'年':'')+dayLabel(date);
          const time=node('time','',calendarDay);time.dateTime=date;
          const h=node('h4','fc-date',time,node('span','',label));
          if(offset===0)h.classList.add('fc-now');
          if(v.day)h.append(control('clear','fc-clear','查看本月',()=>choose(''),makeIcon('chevron-left'),'查看本月'));
          else h.append(control('show'+date,'fc-clear','只看'+calendarDay,()=>choose(date),
            entries.length+' 项',makeIcon('chevron-right')));
          list.append(h);
          for(const item of entries)list.append(entry(v,item,false));
          if(!entries.length)list.append(node('p','fc-empty','这天没有更新记录'));
        }
        for(const item of waiting)list.append(entry(v,item,false));
        if(!v.range&&!dates.length&&!v.day)list.append(node('p','fc-empty','这个月还没有更新记录'));
      }else{
        const all=v.tab==='all',items=all?catalog:v.tab==='changes'?changes:unscheduled;
        if(!items.length&&!v.error)list.append(node('p','fc-empty',all?'还没有追剧或订阅':
          v.tab==='changes'?'暂无预计上线日期变动':'没有日期待定的提醒'));
        for(const item of items)list.append(entry(v,item,all));
      }
      root.replaceChildren(left,node('section','fc-agenda',navs,list));
      if((focus==='range'||focus==='changes'||focus==='unknown'||focus==='all')&&getComputedStyle(root).display==='block'){
        // 手机日历和清单共用滚动区。深滚后切换筛选，让新列表首行对齐固定栏。
        const top=list.getBoundingClientRect().top-navs.getBoundingClientRect().bottom;
        if(top<0)root.scrollTop+=top;
      }
      const focused=buttons.get(focus==='clear'?'month':focus?.startsWith?.('show')?'clear':focus);
      if(focused)focused.focus({preventScroll:true});
      if(focus==='month'||focus==='clear')root.scrollTop=0;
      if(v.day&&left.scrollHeight>left.clientHeight){
        const overflow=buttons.get(v.day).getBoundingClientRect().bottom-left.getBoundingClientRect().bottom;
        if(overflow>0)left.scrollTop+=overflow+2;
      }
      if((v.day||focus==='range'||focus==='changes')&&focused&&getComputedStyle(root).display==='block'){
        const visibleHeight=root.getBoundingClientRect().bottom-list.getBoundingClientRect().top;
        if(visibleHeight<100)root.scrollTop+=Math.min(list.offsetHeight,148)-visibleHeight;
      }
    }
    async function render(follows=[],seasons=[]){
      if(view&&!active(view))reset();
      if(!owner()||owner()==='guest'||!login()||modal.classList.contains('hidden'))return;
      const v=view||={user:owner(),auth:login(),adult:adult(),month:today().slice(0,7),day:'',tab:''};
      if(v.loading&&v.follows===follows&&v.seasons===seasons)return;
      const seq=++version;
      v.loading=true;v.follows=follows;v.seasons=seasons;
      root.setAttribute('aria-busy','true');
      if(!v.data)root.replaceChildren(node('p','fc-empty','正在读取更新日历…'));
      let result;
      try{result=await api('/api/me/follows/calendar',{adult:v.adult?'1':'0'},{timeoutMs:8000});}
      catch{result=null;}
      if(seq!==version||!active(v))return;
      v.error=!Array.isArray(result?.items);
      v.data=collect(follows,seasons,v.error?[]:result.items,visible);
      if(!v.tab)v.tab=[...v.data.days.keys()].some(day=>day.startsWith(v.month))?'month':
        v.data.unscheduled.length?'unknown':compact.matches&&v.data.changes.length?'changes':'all';
      v.loading=false;
      root.removeAttribute('aria-busy');
      draw(v);
    }
    return {render,reset,checkSeasons,endScan};
  };
})();
