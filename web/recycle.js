// 借用本地观看已有的操作面板和返回栈，不额外存储口令。
window.openAikanRecycle=function({deps,panel,message,current,bytes,button,el,note,valid,adult,onChange}){
  const path='/api/recycle';
  const viewer=deps.viewer?.(),active=()=>valid()&&deps.viewer?.()===viewer;
  const date=t=>new Date(t).toLocaleDateString('zh-CN',{year:'numeric',month:'numeric',day:'numeric'});
  const family=window.aikanFamily?.enabled();
  const admin=!family||window.aikanFamily?.can('admin');
  const tabs=()=>el('div','ak-rc-actions');
  const box=()=>el('div','ak-recycle');
  const back=()=>button('返回回收区',()=>open(),'of-link');
  let waiting=false,stamp;
  function page(label,container){
    panel(label,container);stamp=current();
    const first=container.querySelector('h3,button,input');
    if(first?.tagName==='H3')first.tabIndex=-1;
    first?.focus({preventScroll:true});
  }
  function validPage(){return current()===stamp&&active();}
  async function request(fn,show){
    if(!validPage()||waiting)return;
    const screen=stamp;
    waiting=true;message('正在核对…');
    try{
      const data=await fn();
      if(!validPage()||screen!==stamp)return;
      message('');waiting=false;
      show(data);
    }catch(err){
      if(validPage()&&screen===stamp)message(err.message||'未能核对，请稍后重试');
    }finally{waiting=false;}
  }
  const send=(action,body,token)=>deps.postJson(path+'/'+action,{...body,adult},{
    timeoutMs:900000,redirect:'error',referrerPolicy:'origin',
    ...(token&&{headers:{'Content-Type':'application/json','X-Owner-Token':token}})});
  function open(text=''){
    const c=box();c.append(note('正在读取回收区…'));page('回收区',c);
    request(()=>deps.getJson(path,{adult:adult?'1':'0'},{cache:'no-store'}),data=>draw(data,text));
  }
  function owner(field){
    if(family)return;
    const input=el('input');
    input.type='password';input.autocomplete='off';input.placeholder='站点 Token';
    field.append(el('label','ak-rc-password','核验站点所有者',input),note('仅本次使用，不保存口令。'));
    return input;
  }
  function read(input){
    if(!input)return '';
    const value=input.value.trim();input.value='';
    if(!value){input.focus();message('请输入站点 Token');return null;}
    return value;
  }
  function draw(data,status){
    const c=box();
    for(const v of data.volumes){
      const part=el('section','ak-rc-volume');
      const head=el('div','ak-rc-head',el('h3','',v.name+(v.current?' · 当前目录':'')));
      if(admin&&!v.unavailable)head.append(button(v.revision?'回收设置':'启用回收',()=>settings(v),'of-link'));
      part.append(head);
      if(v.unavailable)part.append(note('挂载或目录待核对，暂不可操作。'));
      else if(!v.revision)part.append(note('尚未启用。当前目录的移除操作仍按原方式直接删除。'));
      else{
        const label=v.pending?'有记录待核对':!v.enabled?'已暂停接收':v.automatic?'到期自动清理':'到期保留';
        part.append(el('p','ak-rc-line',label+' · '+v.days+' 天 · 上限 '+v.limitGiB+' GiB'),
          note('当前可见 '+bytes(v.bytes)+'　硬盘可用 '+bytes(v.free)));
      }
      c.append(part);
    }
    if(status)c.append(el('p','ak-rc-success',status));
    c.append(note('移入同一块硬盘不增加可用空间。恢复只放回原文件，不恢复已取消的订阅。'));
    const items=data.items;
    if(!items.length)c.append(note('暂无可见的回收记录。'));
    for(const r of items){
      const line=el('section','ak-rc-record',el('h3','',r.title+' · 第 '+r.season+' 季'),
        note(r.count+' 个文件 · '+bytes(r.bytes)+' · '+date(r.created)+' 移入'),
        note(r.state==='stored'?date(r.expires)+(r.expired?' 已到期':' 到期'):r.reason||'操作中断，请先核对文件'));
      const buttons=tabs();
      if(r.state==='stored'){
        buttons.append(button('恢复',()=>preview([r.id],'restore')));
        if(admin)buttons.append(button('永久释放',()=>preview([r.id],'purge'),'of-link of-danger'));
      }else buttons.append(button('复核中断记录',()=>preview([r.id],'review')));
      line.append(buttons);c.append(line);
    }
    const ready=items.filter(r=>r.state==='stored');
    if(ready.length>1){
      const footer=tabs(),all=ready.map(r=>r.id);
      footer.append(button('恢复可见记录',()=>preview(all,'restore')));
      if(admin)footer.append(button('清空可见记录',()=>preview(all,'purge'),'of-link of-danger'));
      c.append(footer);
    }
    page('回收区',c);
  }
  function settings(v){
    const c=box();
    c.append(el('h3','',v.name),note('按本目录所在卷保护原视频。容量不足时暂停接收，不会直接删除文件。'));
    const field=(name,type,value,min,max)=>{
      const input=el('input');
      input.type=type;
      if(type==='checkbox')input.checked=value;
      else{input.min=min;input.max=max;input.value=value;}
      c.append(el('label','ak-rc-field',name,input));
      return input;
    };
    const enabled=field('允许移入回收区','checkbox',!v.revision||v.enabled);
    const days=field('保留天数','number',v.days,1,365);
    const limit=field('容量上限（GiB）','number',v.limitGiB,1,10240);
    const automatic=field('到期自动永久释放','checkbox',v.automatic);
    c.append(note('保留天数只用于新移入的文件。暂停后保留已有内容，同时暂停移除。启用后合并长视频也会保留原片。'));
    const hint=note('开启后将按小时检查，包括已到期的记录和隐藏内容。永久释放无法撤销。');
    const control=()=>{
      if(!enabled.checked)automatic.checked=false;
      automatic.disabled=!enabled.checked;hint.hidden=!automatic.checked;
    };
    automatic.onchange=enabled.onchange=control;control();
    c.append(hint);
    const credential=owner(c),actions=tabs();
    actions.append(back(),button('保存回收设置',()=>{
      if(waiting)return;
      if(!enabled.checked&&!v.revision)return message('请先启用回收区');
      if(!days.value||!limit.value||!days.reportValidity()||!limit.reportValidity())return;
      if(automatic.checked&&!confirm('允许自动永久释放这个回收区所有已到期视频，包括隐藏内容？文件无法恢复。'))return;
      const token=read(credential);
      if(token===null)return;
      request(()=>send('settings',{volume:v.id,revision:v.revision,enabled:enabled.checked,days:Number(days.value),
        limitGiB:Number(limit.value),automatic:automatic.checked,authorizeExpiry:automatic.checked},token),
        ()=>open('回收设置已保存'));
    },'btn'));
    c.append(actions);page('回收设置',c);
  }
  function preview(ids,kind){
    const purge=kind==='purge';
    const proceed=token=>request(()=>send('preview',{ids,kind},token),res=>{
      if(!res.token||res.items.length!==ids.length||res.kind!==kind)return message('回收记录已变化，请重新选择');
      const c=box(),actions=tabs();
      const title=purge?'永久释放':kind==='review'?'复核中断记录':'恢复视频';
      c.append(el('h3','',res.count+' 个文件 · '+bytes(res.bytes)),
        note(purge?'永久移除后无法撤销。原排除仍有效，实际可用空间以硬盘读数为准。':
          kind==='review'?'只按原回执复核。已原样放回的文件将恢复登记，核实为同一原件的多余回收链接将移除。':
          '放回原目录，撤回本批次对应的排除。已有同名文件时立即停止，不覆盖。'));
      for(const row of res.items){
        const details=el('details','ak-rc-record',el('summary','',row.title+' · 第 '+row.season+' 季 · '+row.count+' 个文件'));
        details.ontoggle=()=>{
          if(details.open&&details.children.length===1)for(const name of row.names)details.append(note(name));
        };
        c.append(details);
      }
      actions.append(back(),button('确认'+title,()=>{
        if(waiting)return;
        request(()=>send('apply',{token:res.token,permanent:purge},token),result=>{
          let text=result.message;
          if(purge&&result.freeChange!=null)text+=' · 本次硬盘可用空间净变化 '+(result.freeChange<0?'−':'+')+bytes(Math.abs(result.freeChange));
          onChange(text);
        });
      },purge?'btn ghost danger':'btn'));
      c.append(actions);page(title,c);
    });
    if(!purge||family)return proceed('');
    const c=box(),input=owner(c),actions=tabs();
    actions.append(back(),button('核对永久释放范围',()=>{if(waiting)return;const token=read(input);if(token)proceed(token);},'btn'));
    c.append(actions);page('核验站点所有者',c);
  }
  open();
};
