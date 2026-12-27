// 排期保留官网精度。服务端和页面共用日期校验，浏览器时区不参与排期筛选。
(function(root,factory){
  'use strict';
  if(typeof module==='object'&&module.exports)module.exports=factory();
  else root.SeasonCalendar=factory();
})(globalThis,function(){
  'use strict';
  const DAY=86400000;
  const chinaDay=now=>Math.floor((now+8*3600000)/DAY)*DAY;
  const iso=ms=>new Date(ms).toISOString().slice(0,10);
  const pattern=/^预计(?:(20\d{2})年)?(0?[1-9]|1[0-2])月(?:(0?[1-9]|[12]\d|3[01])日)?上线$/;
  function parseDate(text){
    const parts=typeof text==='string'&&pattern.exec(text);
    if(!parts)return null;
    const year=Number(parts[1]||0),month=Number(parts[2]),day=Number(parts[3]||0);
    if(day>new Date(Date.UTC(year||2000,month,0)).getUTCDate())return null;
    return {year,month,day};
  }
  // 无年份只在明确的查询窗口内匹配月日，不能滚到非闰年的 3 月或推算远期年份。
  function dayFor(stamp,today){
    if(!stamp?.day)return null;
    const {year,month,day}=stamp;
    if(year)return Date.UTC(year,month-1,day);
    const y=new Date(today).getUTCFullYear();
    for(const candidate of [y,y+1]){
      const ms=Date.UTC(candidate,month-1,day);
      if(ms>=today&&ms<=today+30*DAY&&new Date(ms).getUTCMonth()===month-1)return ms;
    }
    return null;
  }
  function agenda(books,now=Date.now()){
    const today=chinaDay(now),rows=[];
    for(const book of books){
      const seen=new Set();
      for(const item of book.upcoming){
        if(seen.has(item.season))continue;
        seen.add(item.season);
        const stamp=parseDate(item.releaseText);
        const ms=dayFor(stamp,today),date=ms===null?'':iso(ms);
        const delta=ms===null?null:(ms-today)/DAY;
        const past=delta!==null&&delta<0 || !!(stamp?.year&&!stamp.day&&Date.UTC(stamp.year,stamp.month,0)<today);
        const review=!!(item.stale||item.verifying||past||stamp?.day&&!date);
        rows.push({book,item,stamp,date,delta,past,review});
      }
    }
    return rows;
  }
  function matches(row,filter){
    const {stamp,item,delta,review}=row;
    switch(filter){
      case 'all':return true;
      case 'today':return delta===0;
      case 'week':return delta>0&&delta<=7;
      case 'month':return delta>0&&delta<=30;
      case 'monthOnly':return !!stamp&&!stamp.day;
      case 'unknown':return !stamp&&!item.available;
      case 'delayed':return !review&&item.change==='delayed';
      case 'review':return review;
      case 'live':return !review&&item.available&&!item.queued;
      default:return false;
    }
  }
  const filters=[['all','全部'],['today','今天'],['week','未来 7 天'],['month','未来 30 天'],
    ['monthOnly','仅月份'],['unknown','未公布'],['delayed','已延期'],['review','待复核'],['live','已上线']];
  const changeText={reserved:'新增预约',specified:'已补充日期',earlier:'已提前',delayed:'已延期',changed:'日期调整'};
  function status(row){
    const {item,past}=row;
    const state=item.queued?'已加入下载':item.verifying?'分集待复核':item.releaseText;
    const change=changeText[item.change];
    const note=item.stale?'上次记录':past?'日期已过，待确认':row.stamp?.day&&!row.date?'年份待确认':change;
    return [note,change&&item.previousText?item.previousText+' → '+state:state].filter(Boolean).join(' · ');
  }
  function group(row){
    if(row.item.available)return row.review?'待复核':'已上线';
    if(row.date)return row.date;
    if(!row.stamp)return '未公布';
    return row.stamp.day?'年份未公布':'仅月份';
  }
  function render(container,{books,query,state,open,el,icon,button,redraw}){
    const now=Date.now(),today=iso(chinaDay(now));
    const search=query.trim()?TitleSearch.compile(query):null;
    const active=container.contains(document.activeElement)?document.activeElement.focusKey:null;
    const controls=new Map();
    const control=(key,b)=>{
      b.focusKey=key;
      controls.set(key,b);
      return b;
    };
    const rows=agenda(books,now).filter(row=>{
      if(!matches(row,state.filter))return false;
      if(!search)return true;
      return TitleSearch.match(search,{title:row.book.title,season:row.item.season})?.kind==='main';
    });
    const days=new Map();
    for(const row of rows)if(row.date)days.set(row.date,(days.get(row.date)||0)+1);
    const visible=state.day?rows.filter(r=>r.date===state.day):rows;
    const count=el('span','of-muted',visible.length+' 季 · 北京时间');
    count.setAttribute('role','status');
    const head=el('header','of-row',el('h2','','新季日历'),count);
    const options=el('div','of-calendar-filters');
    options.setAttribute('role','group');
    options.setAttribute('aria-label','新季筛选');
    for(const [id,title] of filters){
      const b=control(id,button(title,()=>{
        state.filter=id;
        state.month=state.day='';
        redraw();
      },'of-link of-chip'));
      b.setAttribute('aria-pressed',String(state.filter===id));
      options.append(b);
    }
    const month=state.month||today.slice(0,7);
    const [year,m]=month.split('-').map(Number);
    const title=year+'年'+m+'月';
    const step=(dir,label)=>{
      const next=iso(Date.UTC(year,m-1+dir,1)).slice(0,7);
      const b=control(label,button(icon(dir<0?'chevron-left':'chevron-right'),()=>{
        state.month=next;state.day='';redraw();
      },'of-link of-icon',label));
      b.disabled=!next.startsWith('20');
      return b;
    };
    const monthGrid=el('div','of-month-grid');
    for(const weekday of '一二三四五六日')monthGrid.append(el('span','of-muted',weekday));
    const first=(new Date(Date.UTC(year,m-1,1)).getUTCDay()+6)%7;
    for(let i=0;i<first;i++)monthGrid.append(el('span'));
    const last=new Date(Date.UTC(year,m,0)).getUTCDate();
    for(let i=1;i<=last;i++){
      const date=month+'-'+String(i).padStart(2,'0'),n=days.get(date)||0;
      const b=control(date,button([String(i),n&&el('small','',n+' 季')],()=>{
        state.month=month;state.day=state.day===date?'':date;redraw();
      },'of-link',title+i+'日，'+n+' 季'));
      b.dataset.day=date;
      b.disabled=!n;
      if(date===today)b.setAttribute('aria-current','date');
      b.setAttribute('aria-pressed',String(state.day===date));
      monthGrid.append(b);
    }
    const months=el('aside','of-month',
      el('div','of-row',step(-1,'上个月'),el('h3','',title),step(1,'下个月')),monthGrid);
    const list=el('div','of-agenda');
    if(state.day){
      const clear=control('clear',button('全部日期',()=>{
        state.day='';redraw();
        container.querySelector('.of-calendar-filters [aria-pressed=true]').focus({preventScroll:true});
      },'of-link'));
      list.append(el('div','of-row',el('strong','',state.day),clear));
    }
    if(!visible.length)list.append(el('p','of-empty',query.trim()?'没有匹配的排期':'暂无符合条件的新季排期'));
    const groups=new Map();
    for(const row of visible){
      const key=group(row);
      if(!groups.has(key))groups.set(key,[]);
      groups.get(key).push(row);
    }
    const keys=[...days.keys()].filter(key=>groups.has(key)).sort();
    const order=['已上线',...keys.filter(k=>k>=today),'仅月份','年份未公布','未公布','待复核',...keys.filter(k=>k<today)];
    for(const key of order){
      if(!groups.has(key))continue;
      const day=days.has(key),isToday=key===today;
      const label=day?Number(key.slice(5,7))+'月'+Number(key.slice(8))+'日':key;
      const note=day&&(isToday?'今天':'周'+'日一二三四五六'[new Date(key+'T00:00:00Z').getUTCDay()]);
      const heading=el('h3','of-agenda-day',label,note&&el('span','of-muted',note));
      const section=el('section','of-agenda-group',heading);
      if(isToday)heading.setAttribute('aria-current','date');
      for(const row of groups.get(key)){
        const {book,item}=row;
        const handle=JSON.stringify([book.id,item.season]);
        const b=control(handle,button([
          el('span','of-agenda-title',el('strong','',book.title),el('span','','第 '+item.season+' 季')),
          el('span','of-muted',status(row)),icon('chevron-right')
        ],()=>{state.focus=handle;open(book,item);},'of-link of-agenda-row'));
        section.append(b);
      }
      list.append(section);
    }
    if(visible.some(row=>row.stamp?.day&&!row.stamp.year))
      list.append(el('p','of-note','未注明年份的排期仅按月日匹配今天和未来 30 天。'));
    container.replaceChildren(head,options,el('div','of-calendar-body',months,list));
    if(active)(controls.get(active)||controls.get(state.filter)).focus({preventScroll:true});
    return controls.get(state.focus);
  }
  return {parseDate,agenda,matches,render};
});
