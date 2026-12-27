// 先确认站点策略，再启动应用。校验前不打开片库、不读取历史、不初始化旧的访客入口。
window.aikanSignIn=(()=>{
  const html=document.documentElement,key='hg_user_token';
  html.dataset.accountCheck='';
  let active=false,session='',profile,health,gate,resolveBoot,started=false,closing=false,checking=false,reviewing=false;
  const el=id=>document.getElementById(id);
  const get=()=>{try{return localStorage.getItem(key)||'';}catch{return '';}};
  const current=()=>active&&!closing&&!!session&&session===get();
  const valid=data=>Number.isSafeInteger(data?.user?.id)&&data.user.id>0&&!!data.user.username;
  const make=(tag,cls,text)=>{
    const node=document.createElement(tag);
    if(cls)node.className=cls;
    if(text)node.textContent=text;
    return node;
  };
  function button(label,action,primary=false){
    const b=make('button',primary?'as-primary':'as-action',label);
    b.type=action?'button':'submit';
    if(action)b.onclick=action;
    return b;
  }
  function field(form,id,title,complete){
    const label=make('label','as-label',title);
    const row=make('div','as-field');
    const input=make('input');
    label.htmlFor=id; input.id=id;input.name=id;input.autocomplete=complete;
    input.required=true;input.spellcheck=false;input.autocapitalize='off';
    input.type=complete==='username'?'text':'password';
    input.maxLength=complete==='username'?20:64;
    row.append(input);
    if(input.type==='password'){
      const reveal=button('',()=>{
        input.type=input.type==='password'?'text':'password';
        describe();
      });
      reveal.className='as-reveal';
      function describe(){
        const hide=input.type==='text';
        reveal.setAttribute('aria-label',(hide?'隐藏':'显示')+title);
        reveal.replaceChildren();
        const ns='http://www.w3.org/2000/svg',icon=document.createElementNS(ns,'svg'),use=document.createElementNS(ns,'use');
        icon.setAttribute('class','icon');icon.setAttribute('aria-hidden','true');
        use.setAttribute('href','#ak-i-'+(hide?'eye-off':'eye'));
        icon.append(use);reveal.append(icon);
      }
      describe();
      row.append(reveal);
      input.hide=()=>{input.type='password';describe();};
    }
    form.append(label,row);
    return input;
  }
  async function send(path,body,token){
    const headers={Accept:'application/json'};
    if(token)headers['X-Auth-Token']=token;
    if(body)headers['Content-Type']='application/json';
    const controller=new AbortController();
    const timer=setTimeout(()=>controller.abort(),12000);
    try{
      const response=await fetch(path,{method:body?'POST':'GET',credentials:path==='/health'?'omit':'same-origin',headers,
        cache:'no-store',redirect:'error',referrerPolicy:'no-referrer',signal:controller.signal,
        ...(body&&{body:JSON.stringify(body)})});
      const value=await response.json().catch(()=>null);
      if(!response.ok)throw Object.assign(Error(),{status:response.status,code:value?.code});
      if(!value||typeof value!=='object')throw Error();
      return value;
    }finally{clearTimeout(timer);}
  }
  function message(err,password=false){
    if(err.code==='STORAGE')return '请允许浏览器保存本站的登录状态后再试。';
    if(err.status===429)return '尝试次数过多，请稍后再试。';
    if(err.status===401||err.status===403||err.status===400)
      return password?'未能修改密码，请核对当前密码和新密码。':'无法登录，请核对账号和密码，或联系管理员。';
    return '暂时无法连接服务，请检查网络后再试。';
  }
  function credentials(data){
    if(!valid(data)||typeof data.token!=='string'||!data.token)throw Error();
    try{localStorage.setItem(key,data.token);}catch{}
    if(get()!==data.token)throw Object.assign(Error(),{code:'STORAGE'});
    session=data.token;
    profile={user:data.user,primary:data.primary===true};
  }
  function lock(){
    html.dataset.accountCheck='';
    document.querySelectorAll('video').forEach(v=>v.pause());
    document.querySelectorAll('dialog[open]').forEach(d=>d.close());
  }
  function resetRoute(){
    try{history.replaceState(null,'',location.pathname);sessionStorage.removeItem('hg_display_return');}catch{}
  }
  function reload(){
    if(closing)return;
    closing=true;
    lock();resetRoute();location.reload();
  }
  function discard(token){
    if(token&&get()===token)try{localStorage.removeItem(key);}catch{}
  }
  function expired(token){
    if(!active||closing||token!==session)return;
    discard(token);
    try{sessionStorage.setItem('ak_signin_expired','1');}catch{}
    reload();
  }
  async function logout(){
    if(closing)return;
    const token=session||get();
    closing=true;lock();
    discard(token);
    screen('正在退出登录');
    try{if(token)await send('/api/auth/logout',{},token);}catch{}
    resetRoute();location.reload();
  }
  function screen(title,hint){
    if(!gate){
      gate=make('main','as-gate');gate.id='akSignIn';
      gate.setAttribute('aria-labelledby','akSignInTitle');
      document.body.append(gate);
    }
    const box=make('div','as-box'),brand=make('div','as-brand'),img=make('img');
    img.src='/icons/aikan.svg';img.width=38;img.height=38;img.alt='';
    brand.append(img,make('span','','爱看短剧'));
    const h=make('h1','',title);h.id='akSignInTitle';h.tabIndex=-1;
    box.append(brand,h);
    if(hint)box.append(make('p','as-hint',hint));
    gate.replaceChildren(box);h.focus({preventScroll:true});return box;
  }
  // 核验窗口只探测公开状态。单次请求结束后才开始下一轮，切回页面时立即检查。
  function waitForUpgrade(){
    reviewing=true;
    const box=screen('正在升级爱看短剧','核验完成后会自动进入，请稍候。');
    return new Promise(resolve=>{
      const retry=button('重新连接',probe,true);
      box.append(retry);
      let timer;
      function schedule(){
        if(!document.hidden)timer=setTimeout(probe,5000);
      }
      async function probe(){
        clearTimeout(timer);
        if(document.hidden||closing||retry.disabled)return;
        retry.disabled=true;
        let next;
        try{next=await send('/health');}catch{} // 重启中的短时断连不影响原登录状态。
        if(next?.ok===true&&next.service==='aikanduanju'&&next.releaseReview!==true){
          document.removeEventListener('visibilitychange',probe);
          reviewing=false;
          resolve(next);
          return;
        }
        retry.disabled=false;
        schedule();
      }
      document.addEventListener('visibilitychange',probe);
      schedule();
    });
  }
  async function failed(){
    if(closing||reviewing)return;
    lock();
    // 在读取状态与建立家庭会话之间启动升级时，由新页面重新初始化，绝不重发密码。
    if(active&&!started&&current()){
      let info;
      try{info=await send('/health');}catch{}
      if(closing)return;
      if(info?.releaseReview===true){
        await waitForUpgrade();
        if(!closing)location.reload();
        return;
      }
    }
    const box=screen('暂时无法进入','请检查网络和账号权限后重试。');
    box.append(button('重新连接',()=>location.reload(),true));
    if(session||get())box.append(button('退出登录',logout));
  }
  function busy(form,on){
    form.setAttribute('aria-busy',String(on));
    form.querySelectorAll('button,input').forEach(b=>b.disabled=on);
  }
  function feedback(form){
    const tip=make('p','as-message');tip.setAttribute('role','alert');form.append(tip);return tip;
  }
  function enter(){
    if(!current())return reload();
    screen('正在打开片库');
    resolveBoot();
  }
  function changePassword(){
    if(!current())return;
    const pending=!started,token=session;
    const dialog=make('dialog','as-dialog');
    dialog.id='akPasswordDialog';
    dialog.setAttribute('aria-labelledby','akPasswordTitle');
    const form=make('form','as-form');
    form.method='post';
    const title=make('h2','','修改密码');title.id='akPasswordTitle';
    const info=make('p','as-hint','当前账号 · '+profile.user.username);
    const username=make('input');
    username.type='text';username.value=profile.user.username;username.name='username';username.hidden=true;
    username.autocomplete='username';
    form.append(title,info,username);
    const old=field(form,'akCurrent','当前密码','current-password');
    const next=field(form,'akNew','新密码','new-password');
    next.placeholder='6 至 64 位';
    const confirm=field(form,'akRepeat','确认新密码','new-password');
    const tip=feedback(form);
    const accept=button('保存新密码',null,true);
    form.append(accept,button('取消',()=>dialog.close()));
    form.onsubmit=async event=>{
      event.preventDefault();
      if(form.matches('[aria-busy=true]')||!current()||session!==token)return;
      if(next.value.length<6||next.value.length>64){tip.textContent='新密码应为 6 至 64 位。';next.focus();return;}
      if(next.value!==confirm.value){tip.textContent='两次输入的新密码不一致。';confirm.focus();return;}
      if(old.value===next.value){tip.textContent='请设置与当前密码不同的新密码。';next.focus();return;}
      busy(form,true);tip.textContent='';accept.textContent='正在保存…';
      try{
        const data=await send('/api/auth/password',{currentPassword:old.value,newPassword:next.value},token);
        if(!current()||session!==token)return;
        if(!valid(data)||data.user.id!==profile.user.id)throw Error();
        credentials(data);
        dialog.remove();
        if(pending)enter();else reload();
      }catch(err){
        if(err.status===401)return expired(token);
        tip.textContent=message(err,true);
        busy(form,false);accept.textContent='保存新密码';old.value='';old.hide();old.focus();
      }
    };
    dialog.onkeydown=e=>e.stopPropagation();
    dialog.oncancel=e=>{if(form.matches('[aria-busy=true]'))e.preventDefault();};
    dialog.onclose=()=>{form.reset();dialog.remove();if(pending&&!closing)enter();};
    dialog.append(form);document.body.append(dialog);dialog.showModal();old.focus();
  }
  function suggest(){
    const box=screen('建议修改密码','你正在使用初始密码。建议设置一个只有你知道的密码，也可以稍后在个人设置中修改。');
    box.append(button('现在修改',changePassword,true),button('稍后再说',enter));
  }
  function login(){
    let expiredHint=false;
    try{expiredHint=sessionStorage.getItem('ak_signin_expired')==='1';sessionStorage.removeItem('ak_signin_expired');}catch{}
    const box=screen('登录',expiredHint?'登录已过期，请重新登录。':'使用管理员分配的个人账号登录。');
    const form=make('form','as-form');
    form.id='akSignInForm';form.method='post';
    const name=field(form,'akUsername','账号','username');
    const pass=field(form,'akPassword','密码','current-password');
    const tip=feedback(form),submit=button('登录',null,true);
    submit.id='akSignInSubmit';
    form.append(submit);box.append(form);
    form.onsubmit=async event=>{
      event.preventDefault();
      if(form.matches('[aria-busy=true]')||closing)return;
      const username=name.value.trim();
      if(!username){tip.textContent='请输入账号。';name.focus();return;}
      busy(form,true);tip.textContent='';submit.textContent='正在登录…';
      try{
        const data=await send('/api/auth/login',{username,password:pass.value});
        if(closing)return;
        if(get())return reload();
        credentials(data);
        form.reset();
        if(data.passwordSuggested)suggest();else enter();
      }catch(err){
        busy(form,false);submit.textContent='登录';tip.textContent=message(err);
        pass.value='';pass.hide();pass.focus();
      }
    };
  }
  async function verify(){
    if(!current()||checking||reviewing)return;
    const token=session;
    checking=true;
    try{
      const info=await send('/api/auth/me',null,token);
      if(!valid(info)||info.user.id!==profile.user.id)expired(token);
    }catch(err){if(err.status===401)expired(token);}
    finally{checking=false;}
  }
  function watch(){
    window.addEventListener('storage',event=>{
      if((event.key===null||event.key===key)&&get()!==session)reload();
    });
    window.addEventListener('pagehide',event=>{if(event.persisted)html.dataset.accountCheck='';});
    window.addEventListener('pageshow',event=>{if(event.persisted)reload();});
    document.addEventListener('visibilitychange',()=>{
      if(document.hidden)return;
      if(get()!==session)return reload();
      verify();
    });
  }
  async function start(){
    const wait=new Promise(done=>{resolveBoot=done;});
    try{
      health=await send('/health');
      active=health.accountsRequired===true;
      if(!active&&health.releaseReview!==true){delete html.dataset.accountCheck;return;}
      html.dataset.accountOnly='true';
      for(const id of ['authModal','gateModal','registerModal','siteAccess']) {
        const legacy=el(id);
        if(!legacy)continue;
        legacy.inert=true;
        legacy.querySelectorAll('input,button').forEach(control=>control.disabled=true);
      }
      const url=new URL(location.href);
      for(const k of ['token','at'])url.searchParams.delete(k);
      if(url.href!==location.href)history.replaceState(history.state,'',url.pathname+url.search+url.hash);
      try{document.cookie='hg_access=; Path=/; Max-Age=0; SameSite=Lax';}catch{}
      if(health.releaseReview===true){
        const next=await waitForUpgrade();
        if(!active||next.accountsRequired!==true||next.version!==health.version){location.reload();return wait;}
        health=next;
      }
      session=get();
      watch();
      if(session){
        const token=session;
        try{
          const data=await send('/api/auth/me',null,token);
          if(closing)return wait;
          if(!valid(data))throw Error();
          profile={user:data.user,primary:data.primary===true};
          enter();
        }catch(error){
          if(error.status!==401)throw error;
          discard(token);session='';resetRoute();login();
        }
      }else login();
    }catch{failed();}
    return wait;
  }
  function ready(){
    if(!active)return;
    if(!current()||!profile)return reload();
    started=true;
    gate?.remove();gate=null;
    el('akChangePassword').onclick=changePassword;
    el('akSignedName').textContent=profile.user.username;
    el('akPasswordSettings').hidden=false;
    el('btnLogout').lastChild.textContent='退出登录';
    el('btnSettings').title='个人设置';
    const hint=el('histModal')?.querySelector('.hint');
    if(hint)hint.textContent='观看进度会同步到当前账号。选择一部短剧继续播放。';
    const label=el('libAutoOrderAuth')?.querySelector('label');
    if(label)label.textContent='开启自动校正需验证当前管理员密码';
    if(el('libAutoOrderToken'))el('libAutoOrderToken').placeholder='输入当前账号密码';
    delete html.dataset.accountCheck;
  }
  return {start,ready,expired,failed,logout,changePassword,current,verify,
    get active(){return active;},get profile(){return profile;},get health(){return health;}};
})();
