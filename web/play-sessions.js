// 设备标识由站内账号会话分配。访客和预加载的视频都不启动设备会话。
window.createPlayDevices=function({$,inPlayerPip,owner,login,adult=()=>false,api,postJson,putJson,merge,toast}) {
  const route='/api/me/play-sessions',devices=new WeakMap();
  const names={desktop:'电脑',phone:'手机',tablet:'平板电脑',tv:'电视',browser:'浏览器'};
  const allowed=w=>w&&w.owner&&w.owner!=='guest'&&w.owner===owner();
  const current=session=>session.owner===owner()&&session.login===login();
  const kind=()=>navigator.maxTouchPoints>0?(Math.min(screen.width,screen.height)>=600?'tablet':'phone'):'desktop';
  let generation=0;
  function sample(w,active) {
    if(!allowed(w))return;
    active=!!active&&(!document.hidden||!!inPlayerPip?.());
    let s=devices.get(w);
    if(!s){
      if(!active)return;
      const {source,id,episodeId}=w.signal;
      if(!source||!id||!episodeId||episodeId.includes('://'))return;
      s={owner:w.owner,login:login(),seq:0,last:Date.now(),active:true,history:0};
      devices.set(w,s);
      // 关联到本次真实播放，网络延迟不能使同一集在每个 timeupdate 里反复开新会话。
      s.ready=postJson(route,{source,id,episodeId,device:kind()}).then(result=>
        result.session&&result.version?{session:result.session,version:result.version}:null,()=>null);
      return;
    }
    if(!current(s)||s.active===active&&(!active||Date.now()-s.last<20000))return;
    s.last=Date.now();s.active=active;
    send(s,play=>postJson(route+'/status',play));
  }
  function send(s,request){
    const seq=++s.seq,active=s.active;
    s.ready.then(proof=>{
      if(!current(s)||!proof)return;
      return request({...proof,seq,active});
    }).catch(()=>{ /* 片库读取与播放不等待设备同步 */ });
  }
  function save(w,item,local=false,immediate=false){
    const s=devices.get(w);
    if(!s)return false;
    if(!allowed(w)||!current(s))return true;
    if(!local&&!immediate&&s.active&&Date.now()-s.history<15000)return true;
    if(!local)s.history=Date.now();
    const data={...item,watchedMs:Math.floor(w.elapsed)};
    send(s,async play=>{
      const result=local?await postJson('/api/offline/progress',{...data,play}):
        await putJson('/api/me/history',{...data,play});
      if(!local&&result.ignored&&current(s)&&!s.stale){
        s.stale=true;
        await merge();
      }
    });
    return true;
  }
  const box=$('playDevices'),toggle=$('devicesToggle'),panel=$('devicesBody'),refresh=$('devicesRefresh');
  const host=$('deviceItems'),hint=$('deviceInfo');
  let viewer=null,busy=false,editing=null;

  function expanded(value){
    toggle.setAttribute('aria-expanded',String(value));
    toggle.textContent=value?'收起':'展开';
    panel.hidden=!value;
  }
  function collapse(){
    generation++;
    if(!box)return;
    editing=null;
    busy=false;
    refresh.disabled=false;
    expanded(false);
    host.replaceChildren();
    host.removeAttribute('aria-busy');
    hint.textContent='';
  }
  function reset(){
    viewer=null;
    collapse();
    if(box)box.hidden=true;
  }
  function show(){
    reset();
    const name=owner(),token=login();
    if(!box||!name||name==='guest'||!token)return;
    viewer={owner:name,login:token,adult:!!adult()};
    box.hidden=false;
  }
  function valid(epoch){
    return generation===epoch&&viewer&&current(viewer)&&viewer.adult===!!adult()&&!panel.hidden;
  }
  function pending(value){
    busy=value;
    host.setAttribute('aria-busy',String(value));
    refresh.disabled=value||!!editing;
    for(const control of host.querySelectorAll('button,input'))
      control.disabled=value||!!editing&&!editing.contains(control);
  }
  function node(tag,cls,text){
    const el=document.createElement(tag);
    if(cls)el.className=cls;
    if(text)el.textContent=text;
    return el;
  }
  function button(label,cls){
    const el=node('button','btn ghost '+cls,label);
    el.type='button';
    return el;
  }
  function edit(row,line,trigger,title,epoch){
    if(!valid(epoch)||busy||editing)return;
    const form=editing=node('form','ak-device-edit');
    const input=node('input','input'),help=node('small','', '最多 24 个字，留空保存可恢复自动名称。');
    const label=node('label','','设备备注');
    input.id='deviceAlias';
    label.htmlFor=input.id;
    input.autocomplete='off';
    input.spellcheck=false;
    input.value=title.textContent;
    help.id='deviceAliasHelp';
    help.setAttribute('role','status');
    input.setAttribute('aria-describedby',help.id);
    const actions=node('div','ak-device-edit-actions');
    const save=button('保存','ak-device-save'),cancel=button('取消','ak-device-cancel');
    save.classList.remove('ghost');
    save.type='submit';
    actions.append(cancel,save);
    form.append(label,input,actions,help);
    line.append(form);
    pending(false);
    input.focus();input.select();
    function close(){
      form.remove();
      editing=null;
      pending(false);
      trigger.focus();
    }
    function error(message){
      help.textContent=message;
      help.classList.add('ak-device-error');
      input.setAttribute('aria-invalid','true');
      input.focus();
    }
    cancel.onclick=close;
    form.onkeydown=e=>{
      if(e.key==='Escape'&&!e.isComposing){
        e.preventDefault();e.stopPropagation();
        if(!busy)close();
      }
    };
    form.onsubmit=async e=>{
      e.preventDefault();
      if(!valid(epoch)||busy||form!==editing)return;
      const name=input.value.trim().normalize('NFC');
      if([...name].length>24)return error('设备备注最多 24 个字');
      pending(true);
      try{
        const result=await postJson(route+'/rename',{id:row.id,name});
        if(!valid(epoch))return;
        close();
        if(result?.name)title.textContent=result.name;
        else await load();
        if(valid(epoch))toast(name?'设备备注已更新':'已恢复自动名称');
      }catch(err){
        if(valid(epoch)){
          pending(false);
          error(err.message||'备注保存失败，请重试');
        }
      }
    };
  }
  function device(row,epoch,index){
    const line=node('div','ak-device-row'),details=node('div','ak-device-details');
    const kind=names[row.device]||names.browser;
    const header=node('div','ak-device-heading'),title=node('strong','',row.name||kind);
    title.dir='auto';
    title.id='deviceTitle'+index;
    header.append(title);
    if(row.current)header.append(node('span','ak-device-current','本机'));
    const meta=node('div','ak-device-meta');
    const state=node('span','ak-device-state',row.active?'正在播放':row.current?'在线':'未在播放');
    if(row.current||row.active)state.classList.add('active');
    meta.append(node('span','',kind),state);
    const stamp=new Date(row.at);
    if(row.at&&Number.isFinite(stamp.getTime())){
      const when=node('time','', '上次活动 '+stamp.toLocaleString('zh-CN',
        {month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit',hour12:false}));
      when.dateTime=stamp.toISOString();
      meta.append(when);
    }
    details.append(header,meta);
    const actions=node('div','ak-device-actions'),rename=button('改备注','ak-device-rename');
    rename.setAttribute('aria-describedby',title.id);
    rename.onclick=()=>edit(row,line,rename,title,epoch);
    actions.append(rename);
    if(!row.current){
      const exit=button('退出设备','ak-device-revoke');
      exit.setAttribute('aria-describedby',title.id);
      exit.onclick=async()=>{
        if(!valid(epoch)||busy||editing||
           !confirm('确认让「'+title.textContent+'」退出登录？该设备需重新登录，已有观看记录会保留。'))return;
        if(!valid(epoch))return;
        pending(true);
        try{
          await postJson(route+'/revoke',{id:row.id});
          if(!valid(epoch))return;
          line.remove();
          pending(false);
          describe();
          refresh.focus();
          toast('设备已退出登录');
        }catch(err){if(valid(epoch)){pending(false);toast(err.message||'无法退出设备，请重试');}}
      };
      actions.append(exit);
    }
    line.setAttribute('role','listitem');
    line.append(details,actions);
    return line;
  }
  function describe(){
    const total=host.childElementCount;
    hint.textContent=total?'共 '+total+' 台设备':'暂无播放设备';
  }
  async function load(){
    const epoch=generation;
    if(!valid(epoch)||busy||editing)return;
    const focused=document.activeElement===refresh;
    pending(true);
    hint.textContent='正在读取设备…';
    try{
      const res=await api(route,{adult:viewer.adult?'1':'0'});
      if(!valid(epoch))return;
      host.replaceChildren(...res.items.map((row,i)=>device(row,epoch,i)));
      describe();
    }catch(err){
      if(valid(epoch))hint.textContent=err.message||'无法读取播放设备，请刷新重试';
    }finally{
      if(valid(epoch)){
        pending(false);
        if(focused&&document.activeElement===document.body)refresh.focus();
      }
    }
  }
  toggle?.addEventListener('click',()=>{
    if(!viewer||!current(viewer)||viewer.adult!==!!adult())return reset();
    if(!panel.hidden)return collapse();
    expanded(true);
    load();
  });
  refresh?.addEventListener('click',load);
  return {sample,save,show,reset};
};
