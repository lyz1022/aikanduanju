// 只在用户打开时读取，关闭即释放。时间与剩余额度由服务端统一结算。
window.createViewing=function({$,api,postJson,viewer,adult,sourceLabel}){
  const panel=$('akViewingPanel'),trigger=$('akViewingOpen'),dialog=$('akViewingDialog');
  if(!panel||!trigger||!dialog)return;
  const form=$('akViewForm'),heading=$('akViewTitle'),content=$('akViewContent');
  const close=$('akViewClose'),cancel=$('akViewCancel'),save=$('akViewSave');
  const status=$('akViewStatus'),footer=$('akViewActions');
  const allowed=()=>window.aikanFamily?.accounts?.()&&window.aikanFamily.can('progress')&&/^u\d+$/.test(viewer());
  const mayManage=()=>allowed()&&window.aikanFamily.can('admin');
  const n=(tag,cls,text)=>{
    const el=document.createElement(tag);
    if(cls)el.className=cls;
    if(text!=null)el.textContent=text;
    return el;
  };
  const hint=text=>n('p','hint',text);
  function button(text,fn,cls){
    const b=n('button',cls,text);
    b.type='button';b.onclick=fn;return b;
  }
  const amount=ms=>{
    if(!ms)return '0 分钟';
    if(ms<60000)return '不足 1 分钟';
    const mins=Math.floor(ms/60000),hours=Math.floor(mins/60);
    return !hours?mins+' 分钟':hours+' 小时'+(mins%60?' '+mins%60+' 分':'');
  };
  const pair=v=>String(v).padStart(2,'0');
  const clock=m=>pair(Math.floor(m/60))+':'+pair(m%60);
  const minute=s=>/^([01]\d|2[0-3]):[0-5]\d$/.test(s)?Number(s.slice(0,2))*60+Number(s.slice(3)):NaN;
  const windowText=(start,end)=>start===null?'全天':clock(start)+' – '+(start>end?'次日 ':'')+clock(end);
  const whole=x=>Number.isSafeInteger(x)&&x>=0;
  const dayLabel=s=>Number(s.slice(5,7))+'月'+Number(s.slice(8))+'日';
  function usable(data,month){
    const p=data?.policy;
    return p&&whole(p.revision)&&whole(p.minutes)&&p.minutes<=1440&&
      (p.start===null&&p.end===null||[p.start,p.end].every(m=>whole(m)&&m<1440)&&p.start!==p.end)&&
      whole(data.todayMs)&&whole(data.totalMs)&&(p.minutes?whole(data.remainingMs):data.remainingMs===null)&&
      [data.today,data.firstDate].every(v=>/^20\d{2}-(0[1-9]|1[012])-\d{2}$/.test(v))&&data.firstDate<=data.today&&
      typeof data.allowed==='boolean'&&Array.isArray(data.days)&&(month?data.days.length>=1&&data.days.length<=31&&
        data.days.every(d=>d?.date?.startsWith(month+'-')):data.days.length===30)&&
      data.days.every((row,i,a)=>row&&whole(row.ms)&&/^\d{4}-\d\d-\d\d$/.test(row.date)&&(!i||a[i-1].date<row.date));
  }
  // 数字与单位分开排列，累计超过一千小时也不会把单位挤到下一行。
  function metric(label,ms){
    const value=n('div','vw-stat'),line=n('strong');
    function add(count,unit){line.append(n('b','',count),n('small','',unit));}
    const minutes=Math.floor(ms/60000);
    if(ms===null)line.append(n('b','vw-free','不限'));
    else if(ms>0&&ms<60000)add(ms<1000?'<1':Math.floor(ms/1000),'秒');
    else if(minutes>=60){
      add(Math.floor(minutes/60),'时');
      if(minutes%60)add(minutes%60,'分');
    }else add(minutes,'分');
    if(minutes>=6000)line.className='vw-large';
    value.append(n('span','',label),line);
    return value;
  }
  function stats(data){
    const area=n('div','vw-stats'),p=data.policy;
    area.append(metric('今日已看',data.todayMs),metric('今日剩余',data.remainingMs),metric('累计观看',data.totalMs));
    const limits=n('div','vw-info');
    limits.append(n('span','',p.minutes?'每日 '+amount(p.minutes*60000):'每日不限时'),
      n('span','',windowText(p.start,p.end)+'（北京时间）'));
    content.append(area,limits);
    if(!data.allowed)content.append(n('p','vw-blocked',data.reason==='daily'?'今日已达限额，次日零点重置。':'当前不在可观看时段。'));
  }
  function bar(ms,max){
    const el=n('span','vw-track'),fill=n('i');
    el.setAttribute('aria-hidden','true');
    fill.style.width=(max?Math.min(100,100*ms/max):0)+'%';
    el.append(fill);return el;
  }
  function breakdown(name,rows,empty){
    const area=n('section','vw-distribution'),list=n('ol');
    area.append(n('h3','',name));
    if(!rows.length){area.append(hint(empty));return area;}
    const maximum=Math.max(...rows.map(r=>r.ms));
    for(const row of rows){
      const li=n('li');li.append(n('span','',row.name),bar(row.ms,maximum),n('span','',row.value??duration(row.ms)));
      list.append(li);
    }
    area.append(list);return area;
  }
  const plot=(values,label,caption,index,choose,edges,days)=>{
    const chart=n('div','vw-chart'),graph=n('div','vw-plot'),bars=n('div','vw-bars'),axis=n('div','vw-axis');
    const max=Math.max(1,...values);
    bars.setAttribute('aria-hidden','true');
    for(const value of values){
      const bar=n('span');
      bar.style.height=value?'max(3px,'+Math.round(value*100/max)+'%)':'0';
      bars.append(bar);
    }
    const slider=n('input'),tip=n('span','vw-tip');
    slider.type='range';slider.min=0;slider.max=values.length-1;slider.step=1;slider.value=index;
    slider.setAttribute('aria-label',label);
    function select(){
      const i=slider.valueAsNumber;
      [...bars.children].forEach((el,j)=>el.classList.toggle('vw-selected',j===i));
      tip.textContent=caption(i)+' · '+duration(values[i]);
      slider.setAttribute('aria-valuetext',tip.textContent);
    }
    slider.oninput=select;select();
    if(choose)slider.onchange=()=>choose(slider.valueAsNumber);
    graph.append(bars,slider);graph.style.setProperty('--days',values.length);
    if(!edges){
      axis.className='vw-hour-axis';
      for(const hour of [0,6,12,18,24])axis.append(n('span','',hour+' 时'));
      chart.append(graph,axis,tip);
    }else{
      axis.append(n('span','',edges[0]),tip,n('span','',edges[1]));
      chart.append(graph,axis);
    }
    if(days&&days.length<=7){
      const labels=n('div','vw-dates');
      labels.setAttribute('aria-hidden','true');
      for(const d of days)labels.append(n('span','',Number(d.date.slice(5,7))+'/'+Number(d.date.slice(8))));
      chart.insertBefore(labels,axis);
      chart.classList.add('vw-week');
    }
    return chart;
  };
  function group(label){
    const box=n('div','vw-ranges');
    box.setAttribute('role','group');box.setAttribute('aria-label',label);return box;
  }
  // 无小时数据时只展示当日实际用量，不从总时长推测观看时段。
  function trend(data,onDay,month){
    const box=n('section','vw-trend'),top=n('div','vw-trend-head'),ranges=group('统计周期');
    const summary=n('p','vw-summary'),chart=n('div');
    let selected=data.days.at(-1).date;
    top.append(n('h3','','观看趋势'));
    if(!month)top.append(ranges);
    box.append(top,summary,chart);
    function draw(length,notify=true){
      for(const btn of ranges.children)btn.setAttribute('aria-pressed',String(+btn.value===length));
      chart.replaceChildren();
      const days=data.days.slice(-length),index=days.findIndex(row=>row.date===selected);
      if(index<0)selected=days.at(-1).date;
      if(days.length===1){
        const cap=data.policy.minutes||1440;
        summary.textContent=dayLabel(days[0].date)+'已看 '+duration(days[0].ms)+' · '+
          (data.policy.minutes?'每日限额 '+amount(cap*60000):'全天不限时');
        const line=n('div','vw-meter'),fill=n('span');
        fill.style.width=Math.min(100,days[0].ms/(cap*600))+'%';
        line.append(fill);line.setAttribute('aria-hidden','true');chart.append(line);
        if(notify)onDay?.(selected);return;
      }
      const total=days.reduce((sum,d)=>sum+d.ms,0);
      summary.textContent='共 '+duration(total)+'  ·  日均 '+duration(total/days.length)+'  ·  看了 '+days.filter(d=>d.ms>0).length+' 天';
      chart.append(plot(days.map(d=>d.ms),'逐日查看观看时长',i=>dayLabel(days[i].date),
        index<0?days.length-1:index,i=>{
          selected=days[i].date;onDay?.(selected);
        },[dayLabel(days[0].date),month?dayLabel(days.at(-1).date):'今天'],days));
      if(notify&&index<0)onDay?.(selected);
    }
    if(!month)for(const period of [1,7,30]){
      const b=button(period===1?'今天':'近 '+period+' 日',()=>draw(period));
      b.value=period;ranges.append(b);
    }
    draw(month?data.days.length:7,false);
    return {box,select(date){
      selected=date;
      const count=month?data.days.length:Number(ranges.querySelector('[aria-pressed=true]').value);
      draw(data.days.slice(-count).some(d=>d.date===date)?count:30,false);
    }};
  }
  function detailTime(ms){
    const seconds=Math.floor(ms/1000);
    return clock(Math.floor(seconds/60))+':'+pair(seconds%60);
  }
  function duration(ms){
    if(!ms)return '0 秒';
    return ms<1000?'不足 1 秒':ms<60000?Math.floor(ms/1000)+' 秒':amount(ms);
  }
  function item(text,ms){
    const row=n('li','vw-entry');
    row.append(n('span','',text),n('span','',duration(ms)));return row;
  }
  function page(rows,what,empty,paint){
    if(!rows.length)return n('p','vw-empty',empty);
    const box=n('div','vw-list'),list=n('ol'),size=5;
    const count=Math.ceil(rows.length/size),controls=n('div','vw-pages'),label=n('span','hint');
    let index=0;
    const prev=button('上一页',()=>show(index-1)),next=button('下一页',()=>show(index+1));
    prev.setAttribute('aria-label',what+'上一页');next.setAttribute('aria-label',what+'下一页');
    label.setAttribute('role','status');controls.append(prev,label,next);
    function show(num){
      const focused=controls.contains(document.activeElement);
      index=num;list.replaceChildren(...rows.slice(index*size,(index+1)*size).map(paint));
      label.textContent=(index+1)+' / '+count;
      prev.disabled=!index;next.disabled=index===count-1;
      if(focused){
        if(document.activeElement===document.body||document.activeElement.disabled)(index?prev:next).focus({preventScroll:true});
        list.scrollIntoView({block:'nearest'});
      }
    }
    show(0);box.append(list);
    if(count>1)box.append(controls);
    return box;
  }
  const periodLabel=row=>detailTime(row.start)+' – '+detailTime(row.end);
  const dayAmount=day=>dayLabel(day.date)+' · '+duration(day.ms);
  function history(t,initial){
    const views=group('统计视图'),period=n('div','vw-month'),controls=n('div','vw-tools'),body=n('div','vw-body');
    const detail=!t.uid||t.child&&initial.childDetail===true;
    const titlesAllowed=detail&&window.aikanFamily.can('personal');
    const ownProfile=()=>!t.uid&&titlesAllowed&&window.aikanFamily.can('personal')&&!window.aikanFamily.child?.();
    let profile;
    let mode='day',data=initial,date=initial.date,month='',dayData,seq=0,byHour='';
    const monthOf=value=>Number(value.slice(0,4))*12+Number(value.slice(5,7))-1;
    const monthId=v=>Math.floor(v/12)+'-'+pair(v%12+1);
    const latest=monthOf(initial.today),earliest=monthOf(initial.firstDate);
    const select=n('select','select');
    select.setAttribute('aria-label','统计月份');
    select.add(new Option('近 30 日',''));
    for(let m=latest;m>=earliest;m--)select.add(new Option(Math.floor(m/12)+'年'+(m%12+1)+'月',monthId(m)));
    const prev=button('',()=>changeMonth(monthId(monthOf(month||initial.today)-1)));
    const next=button('',()=>changeMonth(monthId(monthOf(month||initial.today)+1)));
    for(const [control,text] of [[prev,'上一月'],[next,'下一月']]){
      control.setAttribute('aria-label',text);control.title=text;
    }
    function arrows(){
      select.value=month;
      prev.disabled=monthOf(month||initial.today)<=earliest;
      next.disabled=!month||monthOf(month)>=latest;
    }
    async function read(args){
      const options={cache:'no-store',timeoutMs:15000};
      if(t.uid)return api('/api/accounts/viewing',{uid:t.uid,...args},options);
      return api('/api/me/viewing',{adult:t.showAdult?'1':'0',...args},options);
    }
    async function changeMonth(value){
      if(!current(t)||value&&(monthOf(value)<earliest||monthOf(value)>latest))return;
      const ticket=++seq;
      body.replaceChildren(hint('正在读取观看统计…'));
      views.inert=true;prev.disabled=next.disabled=select.disabled=true;
      try{
        const result=await read(value?{month:value}:{});
        if(!current(t)||!body.isConnected||ticket!==seq)return;
        if(!usable(result,value)||detail&&!result.days.some(d=>d.date===result.date))throw Error();
        data=result;month=value;date=data.date;dayData=null;byHour='';
        show();
      }catch{
        if(!current(t)||ticket!==seq)return;
        body.replaceChildren(hint('暂时无法读取这个月份。'),button('重试',()=>changeMonth(value),'btn ghost'));
      }finally{
        if(current(t)){select.disabled=views.inert=false;arrows();}
      }
    }
    select.onchange=()=>changeMonth(select.value);
    period.append(prev,select,next);arrows();
    const tabs=[['day','按天'],['title','按剧'],['hour','按时段']];
    if(ownProfile())tabs.push(['profile','偏好']);
    if(detail)for(const [key,text] of tabs){
      if(key==='title'&&!titlesAllowed)continue;
      const b=button(text,()=>{if(mode!==key){mode=key;show();}});
      b.value=key;views.append(b);
    }
    controls.append(detail?views:n('strong','vw-member',t.name),period);
    t.scroll=n('div','vw-scroll');
    t.scroll.append(body);
    content.append(controls,t.scroll);
    function rows(result){
      if(!titlesAllowed||!Array.isArray(result.titles))return [];
      return result.titles.filter(row=>row&&typeof row.title==='string'&&row.title.trim()&&whole(row.ms)&&row.ms>0&&
        (t.showAdult||!row.adult)&&window.aikanFamily.hasPlatform(row.source)).sort((a,b)=>b.ms-a.ms);
    }
    function showPeriods(result,area){
      const periods=result.periods?.filter(p=>whole(p.start)&&whole(p.end)&&p.end>p.start&&p.end<=86400000&&whole(p.ms))||[];
      area.append(n('h3','','观看时段'),page(periods,'观看时段','当天暂无观看记录。',row=>item(periodLabel(row),row.ms)));
      if(periods.length)area.append(hint('间隔不超过 1 分钟的播放合为一段，只计实际观看时间。'));
    }
    function dateField(all){
      const list=n('select','select');
      list.setAttribute('aria-label','选择观看日期');
      if(all)list.add(new Option(month?'整月汇总':'近 30 日汇总',''));
      for(const day of data.days.slice().reverse())list.add(new Option(dayAmount(day),day.date));
      list.value=all?byHour:date;return list;
    }
    async function readDay(selected,target,showResult){
      const ticket=++seq;
      if(!selected)return showResult(data);
      date=selected;
      if(dayData?.date===date)return showResult(dayData);
      target.replaceChildren(hint('正在读取当日记录…'));
      try{
        const result=await read({...(month&&{month}),date});
        if(!current(t)||ticket!==seq)return;
        if(result?.date!==selected||!Array.isArray(result.periods))throw Error();
        dayData=result;showResult(dayData);
      }catch{
        if(!current(t)||ticket!==seq)return;
        target.replaceChildren(hint('暂时无法读取当日记录。'),button('重试',()=>readDay(selected,target,showResult),'btn ghost'));
      }
    }
    function days(){
      const result=n('div','vw-breakdown'),header=n('div','vw-trend-head'),select=dateField(false);
      const chart=trend(data,d=>{select.value=d;pick(d);},month);
      chart.select(date);
      function paint(day){
        result.replaceChildren();
        if(titlesAllowed){
          const watched=rows(day),titles=n('section','vw-watched');
          const title=n('h3','','当日剧目');
          if(watched.length)title.append(n('small','',watched.length+' 部'));
          titles.append(title,page(watched,'当日剧目','当天暂无可展示的剧目。',row=>{
            const entry=item(row.title,row.ms);
            entry.append(bar(row.ms,watched[0].ms));return entry;
          }));
          result.append(titles);
        }
        const times=n('section','vw-periods');
        showPeriods(day,times);result.append(times);
      }
      function pick(d){byHour=d;readDay(d,result,paint);}
      select.onchange=()=>{chart.select(select.value);pick(select.value);};
      header.append(n('h3','','每日明细'),select);body.append(chart.box,header,result);
      readDay(date,result,paint);
    }
    function shows(){
      const input=n('input','input'),result=n('div'),header=n('div','vw-trend-head');
      input.type='search';input.placeholder='搜索看过的剧名';input.autocomplete='off';
      input.name='viewingSearch';input.inputMode=input.enterKeyHint='search';
      input.setAttribute('aria-label',input.placeholder);
      const titles=rows(data);
      header.append(n('h3','','常看剧'),input);body.append(header,result);
      const normalize=s=>s.normalize('NFKC').trim().toLocaleLowerCase();
      function list(){
        const term=normalize(input.value);
        const filtered=titles.filter(row=>normalize(row.title).includes(term));
        result.className='vw-titles';
        result.replaceChildren(page(filtered,'常看剧',term?'没有匹配的剧目。':'这段时间暂无可展示的剧目。',row=>{
          const li=n('li'),detail=n('details'),summary=n('summary');
          const title=n('span','',row.title),line=sourceLabel?.(row.source);
          const watched=(row.days||[]).filter(day=>day.ms>0&&data.days.some(d=>d.date===day.date)).reverse();
          title.append(n('small','',[line,watched.length?watched.length+' 天':''].filter(Boolean).join(' · ')));
          summary.append(title,n('span','',duration(row.ms)),bar(row.ms,titles[0].ms));
          const times=page(watched,'观看日期','暂无逐日记录。',day=>{
            const label=button(dayLabel(day.date),()=>{
              date=byHour=day.date;mode='day';show();views.firstChild.focus({preventScroll:true});
            });
            const entry=item('',day.ms);
            entry.firstChild.replaceChildren(label);return entry;
          });
          detail.append(summary,times);li.append(detail);return li;
        }));
      }
      input.oninput=list;list();
    }
    function hours(){
      const result=n('div'),header=n('div','vw-trend-head'),select=dateField(true);
      header.append(n('h3','','24 小时分布'),select);body.append(header,result);
      function draw(source){
        const values=source.hours;
        if(!Array.isArray(values)||values.length!==24||!values.every(whole)){
          result.replaceChildren(hint('暂时没有小时统计。'));return;
        }
        const peak=values.indexOf(Math.max(...values));
        const sum=values.reduce((a,b)=>a+b,0);
        const label=i=>pair(i)+':00 – '+pair(i+1)+':00';
        result.replaceChildren(n('p','vw-summary','共 '+duration(sum)+(sum?' · 最常看 '+label(peak):'')),
          plot(values,'逐小时查看观看时长',label,peak));
        const grid=n('div','vw-breakdown');
        const parts=['凌晨','上午','下午','晚上'].map((name,i)=>({
          name:name+'  '+pair(i*6)+'–'+pair((i+1)*6)+' 时',
          ms:values.slice(i*6,i*6+6).reduce((a,b)=>a+b,0)
        }));
        grid.append(breakdown('分时统计',parts));
        if(byHour){
          const times=n('section','vw-periods');
          showPeriods(source,times);grid.append(times);
        }else grid.append(hint('按北京时间汇总各小时的观看时长。选择日期可查看当天的具体时段。'));
        result.append(grid);
      }
      select.onchange=()=>{byHour=select.value;readDay(byHour,result,draw);};
      readDay(byHour,result,draw);
    }
    // 只读本人当前分级的推荐结果。平台排行来自所选时段内可见剧目，不能拿它推算总观看额度。
    async function preferences(){
      if(!current(t)||!ownProfile())return;
      const ticket=seq,grid=n('div','vw-breakdown vw-profile'),genres=n('div','vw-genres');
      const sources=new Map(),titles=rows(data);
      for(const row of titles)sources.set(row.source,(sources.get(row.source)||0)+row.ms);
      const platforms=Array.from(sources,([key,ms])=>({name:sourceLabel?.(key)||key,ms})).sort((a,b)=>b.ms-a.ms);
      const history=n('section');
      history.append(breakdown('常看平台',platforms,'本期还没有可展示的剧目。'),
        hint('按所选时间内的可见剧目统计，同步关闭的电视记录不参与。'));
      genres.append(hint('正在读取题材偏好…'));grid.append(history,genres);
      body.replaceChildren(grid);
      const visible=()=>current(t)&&ticket===seq&&genres.isConnected&&ownProfile();
      try{
        const result=profile||await postJson('/api/taste',{owner:t.owner,adult:t.showAdult},{timeoutMs:10000});
        if(!visible())return;
        if(!result?.ok||result.adultEnabled!==t.showAdult||!Array.isArray(result.profile)||!result.preferences)throw Error();
        const tags=result.profile.filter(r=>typeof r?.tag==='string'&&r.tag.trim()&&Number.isFinite(r.weight)&&r.weight>0)
          .slice(0,6).map(r=>({name:r.tag,ms:r.weight,value:String(Math.round(r.weight))}));
        profile=result;
        genres.replaceChildren(breakdown(t.showAdult?'18+ 题材偏好':'题材偏好',tags,'观看、收藏或订阅后，这里会显示常看的题材。'),
          hint('当前推荐的兴趣分，综合观看、收藏和订阅计算，不随月份变化。'));
        for(const [key,label] of [['liked','喜欢'],['disliked','少推荐']]){
          const items=result.preferences[key];
          if(!Array.isArray(items)||!items.length)continue;
          const line=n('div','vw-tags');
          line.append(n('strong','',label));
          for(const text of items)if(typeof text==='string'&&text)line.append(n('span','',text));
          genres.append(line);
        }
        genres.append(hint('可在「设置 → 推荐偏好」中调整。'));
      }catch{
        if(visible())genres.replaceChildren(hint('暂时无法读取题材偏好。'),button('重试',preferences,'btn ghost'));
      }
    }
    function show(){
      seq++;body.replaceChildren();t.scroll.scrollTop=0;
      if(!detail){body.append(trend(data,null,month).box);return;}
      for(const btn of views.children)btn.setAttribute('aria-pressed',String(btn.value===mode));
      if(mode==='day')days();else if(mode==='title')shows();else if(mode==='hour')hours();else preferences();
    }
    show();
  }
  let active;
  function current(t){
    return active===t&&dialog.open&&allowed()&&viewer()===t.owner&&adult()===t.showAdult&&
      (!t.uid||mayManage()&&t.trigger.isConnected);
  }
  function busy(on){
    close.disabled=cancel.disabled=content.inert=on;
    form.setAttribute('aria-busy',String(on));
    if(on){save.disabled=true;heading.focus({preventScroll:true});}
    save.textContent=on?'保存中…':'保存设置';
  }
  function editor(t,p){
    const controls=n('section','vw-policy');
    controls.append(n('h3','','观看限制'));
    function setting(label,name,enabled){
      const group=n('div','vw-control'),switcher=n('label','vw-toggle');
      const check=n('input');check.type='checkbox';check.checked=enabled;check.name=name;
      check.setAttribute('role','switch');
      const fields=n('div','vw-fields');fields.id='akView-'+name;
      check.setAttribute('aria-controls',fields.id);
      switcher.append(n('span','',label),check);
      group.append(switcher,fields);controls.append(group);
      return {check,fields};
    }
    function field(setting,type,label,value){
      const wrap=n('label','vw-field'),input=n('input','input');
      input.type=type;input.value=value;input.required=true;
      wrap.append(n('span','',label),input);setting.fields.append(wrap);return input;
    }
    const daily=setting('限制每日时长','daily',!!p.minutes);
    const minutes=field(daily,'number','分钟',p.minutes||60);
    minutes.inputMode='numeric';minutes.min=1;minutes.max=1440;minutes.step=1;
    daily.fields.append(hint('每天零点重置'));
    const hours=setting('限定观看时段','window',p.start!==null);
    const start=field(hours,'time','开始',clock(p.start??480)),end=field(hours,'time','结束',clock(p.end??1260));
    const range=hint('');hours.fields.append(range);
    function values(){
      return {uid:t.uid,revision:p.revision,minutes:daily.check.checked?minutes.valueAsNumber:0,
        start:hours.check.checked?minute(start.value):null,end:hours.check.checked?minute(end.value):null};
    }
    function sync(){
      if(!current(t)||t.busy)return;
      cancel.textContent='取消';
      for(const group of [daily,hours]){
        group.fields.hidden=!group.check.checked;
        for(const input of group.fields.querySelectorAll('input'))input.disabled=group.fields.hidden;
      }
      const next=values();
      const invalidMinutes=daily.check.checked&&(!whole(next.minutes)||!next.minutes||next.minutes>1440);
      const invalidTime=hours.check.checked&&(!whole(next.start)||!whole(next.end)||next.start===next.end);
      minutes.setAttribute('aria-invalid',String(invalidMinutes));
      for(const f of [start,end])f.setAttribute('aria-invalid',String(invalidTime));
      range.textContent=invalidTime?'':'北京时间 · '+windowText(next.start,next.end);
      status.textContent=invalidMinutes?'请填 1 至 1440 的整数':invalidTime?'请设置不同的起止时间，全天可看请关闭时段限制':'';
      save.disabled=invalidMinutes||invalidTime||['minutes','start','end'].every(key=>p[key]===next[key]);
    }
    t.values=values;
    controls.oninput=controls.onchange=sync;
    t.scroll.append(controls);footer.hidden=false;sync();
  }
  function render(t,data){
    if(!usable(data))throw Error();
    content.replaceChildren();status.textContent='';
    if(t.child&&data.childDetail)content.append(n('strong','vw-member',t.name+' · 儿童观看明细'));
    stats(data);history(t,data);
    if(t.uid)editor(t,data.policy);
    t.scroll.append(hint(t.child||window.aikanFamily?.child?.()?'儿童观看明细仅供主管理员核对。短看不超过 10 秒仅计入用量。':'网页与本账号名下的电视共用额度。多台设备同时观看，重叠时间只计一次。'));
    content.scrollTop=0;
  }
  async function load(t,change){
    if(!current(t)||t.busy)return;
    const route=t.uid?'/api/accounts/viewing':'/api/me/viewing';
    const options={cache:'no-store',timeoutMs:15000};
    t.busy=true;t.values=null;
    if(change){busy(true);status.textContent='';}
    else{
      footer.hidden=true;
      const reading=hint('正在读取观看统计…');reading.setAttribute('role','status');
      content.replaceChildren(reading);
    }
    try{
      const data=await(change?postJson(route,change,options):api(route,t.uid?{uid:t.uid}:{adult:t.showAdult?'1':'0'},options));
      if(!current(t))return;
      t.busy=false;busy(false);render(t,data);
      if(change){
        if(['minutes','start','end'].some(k=>data.policy[k]!==change[k]))throw Error();
        status.textContent='已保存';
        cancel.textContent='关闭';
      }
    }catch{
      if(!current(t))return;
      t.busy=false;busy(false);t.values=null;footer.hidden=true;
      const explanation=hint(change?'未能确认保存结果，请重新读取当前设置。':'无法读取观看统计，请检查连接和账号权限。');
      explanation.setAttribute('role','alert');
      const retry=button('重新读取',()=>load(t),'btn ghost');
      content.replaceChildren(explanation,retry);
      retry.focus({preventScroll:true});
    }
  }
  function open(trigger,row){
    if(dialog.open||panel.hidden||!allowed()||row&&!mayManage())return;
    const t=active={trigger,uid:row?.id,child:row?.role==='child',name:row?.username,owner:viewer(),showAdult:adult()};
    heading.textContent=t.uid?'观看统计与限额':'观看统计';
    cancel.textContent='取消';footer.hidden=true;content.replaceChildren();
    dialog.showModal();load(t);
  }
  function reset(show){
    panel.hidden=!show||!allowed();
    if(dialog.open&&(panel.hidden||!current(active)))dialog.close();
  }
  trigger.onclick=()=>open(trigger);
  dialog.onkeydown=e=>e.stopPropagation();
  dialog.oncancel=e=>{if(form.getAttribute('aria-busy')==='true')e.preventDefault();};
  close.onclick=cancel.onclick=()=>dialog.close();
  dialog.onclose=()=>{
    if(dialog.open)return;
    const from=active?.trigger;
    active=null;busy(false);status.textContent='';content.replaceChildren();
    if(from?.isConnected&&!from.closest('[hidden],[inert]'))from.focus({preventScroll:true});
  };
  form.onsubmit=e=>{
    e.preventDefault();
    if(active?.values&&!active.busy&&!save.disabled&&current(active))load(active,active.values());
  };
  return {reset,member:(row,trigger)=>{
    if(row&&Number.isSafeInteger(row.id)&&row.id>0&&'u'+row.id!==viewer()&&['member','child'].includes(row.role))open(trigger,row);
  }};
};
