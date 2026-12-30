// 追剧提醒月历只展示已有记录。授权和日期来自当前账号，不用通知、检查或追剧时间推测上线日期。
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

  window.createFollowCalendar=function({$,api,owner,login,adult,isAdult,allowed,sourceLabel,makeCover,makeIcon,open,openLocal,remove}){
    const root=$('followList'),modal=$('followModal');
    const compact=matchMedia('(max-width:748px)');
    let view=null,version=0;
    const visible=item=>!!item?.source&&!!item.id&&allowed(item)&&(adult()||!isAdult(item));
    const active=v=>v===view&&v.user===owner()&&v.auth===login()&&v.adult===adult()&&
      !modal.classList.contains('hidden');
    compact.addEventListener('change',()=>{if(view&&active(view))view.fitTabs?.();});
    function reset(){
      version++;
      view=null;
      root.replaceChildren();
      root.removeAttribute('aria-busy');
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
        kind==='expected'&&item.yearUnspecified&&item.releaseText?item.releaseText:labels[kind]||'日期待定';
      const change=moved(item)&&(mark===item.releaseText?'原定'+item.previousText.slice(2):
        item.previousText+' → '+item.releaseText);
      const extra=all?[]:[added?'新增 '+added+' 集':'',item.stale||v.range==='review'?'待复核':'',
        item.queued?'已加入下载队列':'',change||undated&&item.releaseText!==mark&&item.releaseText];
      if(v.tab==='changes')info.append(moveLine(item));
      else if(mark){
        const line=node('span','fc-status',node('b','fc-'+kind,node('i','fc-dot'),mark));
        if(kind==='released'&&!undated&&item.dateBasis==='firstPlayable')
          line.append(node('span','','首次发现可播（北京时间）'),node('span','','非官方首播时间'));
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
    return {render,reset};
  };
})();
