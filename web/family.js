window.createFamilyUI=function({$,inPlayerPip,api,post,token,setToken,reload,login,viewer,toast,adult}){
  const root=$('familyPanel'),panel=$('familyBody'),hint=$('familyHint'),note=$('familyStatus'),toggle=$('familyToggle');
  let info={enabled:false},generation=0,checking=false;
  const roles={guest:'只读访客',child:'儿童档案',member:'家庭成员',admin:'家庭管理员'};
  const enabled=()=>info.enabled===true,limited=()=>!!info.limited;
  const accounts=()=>document.documentElement.dataset.accountOnly==='true';
  const granted=action=>enabled()?info.actions?.includes(action)===true:!accounts();
  // 账号版的本地片库按用户授权显示。下载进度只读，调整队列等操作另行授权。
  function can(action){
    if(action==='taskView')return granted(accounts()?'download':'tasks');
    if(action==='offline')return !accounts()||limited()||granted('download');
    if(action==='removeFiles')return granted(accounts()?'admin':'files');
    if(accounts()&&['subscribe','tasks','files'].includes(action))return granted('download')&&granted(action);
    return granted(action);
  }
  const hasPlatform=id=>!accounts()||!!(enabled()&&Array.isArray(info.platforms)&&
    (id==='__all'?info.platforms.length:info.platforms.includes(id)));
  const manager=window.createAccountManager?.({$,api,post,viewer,adult,can,
    updated:revision=>{
      info={...info,revision};
      try{localStorage.setItem('ak_family_revision',String(Date.now()));}catch{}
    },
    enter:result=>{setToken(result.token);changed();}
  });
  const allowed=item=>(can('admin')||hasPlatform(item.source))&&(!limited()||
    info.visible?.some(([source,id])=>item.source===source&&String(item.id||item.seriesId)===id));
  const ui=(tag,text,cls)=>{
    const e=document.createElement(tag);
    if(text)e.textContent=text;
    if(cls)e.className=cls;
    return e;
  };
  function showRoles(){
    const c=document.documentElement.classList;
    c.toggle('ak-family',enabled());c.toggle('ak-limited',limited());
    for(const action of ['admin','personal','progress','files','subscribe','download','tasks','offline','taskView'])
      c.toggle('ak-no-'+action,!can(action));
    if(accounts()){
      root.hidden=true;
      const history=$('btnMenuHistory');
      if(history){
        history.title=can('taskView')?'历史、收藏与下载':'历史与收藏';
        history.setAttribute('aria-label',history.title);
      }
      const delivery=$('sub-delivery')?.previousElementSibling?.querySelector('.option-help');
      if(delivery)delivery.dataset.help='只提醒会在站内通知。停止自动下载仍保留订阅记录。修改本账号的订阅不会改变其他账号的设置。';
      const order=$('lib-autoRepairOrder')?.previousElementSibling?.querySelector('.option-help');
      if(order)order.dataset.help=order.dataset.help.replace('仅站点订阅','仅主管理员的订阅');
      manager?.show();
      return;
    }
    if(enabled()){
      hint.textContent=roles[info.role]+(limited()?' · 仅显示家长核准的本地作品':'');
      toggle.textContent=can('admin')?'管理':limited()?'家长登录':'刷新';
    }else{
      hint.textContent='关闭时沿用原有访问方式。开启后可分配观看、下载和整理权限。';
      toggle.textContent=token()?'设置':'先登录';
    }
    root.hidden=false;
  }
  async function init(on){
    if(on){
      const before=token();
      try{info=await post('/api/family/session',{});}
      catch(e){
        if(accounts()||e.code!=='UNAUTHORIZED')throw e;
        if(before!==token())return;
        setToken('');
        info=await post('/api/family/session',{});
      }
    }else info={enabled:false};
    showRoles();
  }
  function changed(){
    try{localStorage.setItem('ak_family_revision',Date.now().toString());}catch{}
    reload();
  }
  function reset(){
    if(accounts())manager?.reset();
    generation++;
    panel.replaceChildren();panel.hidden=true;
    note.textContent='';
    toggle.setAttribute('aria-expanded','false');
    showRoles();
  }
  const button=(label,fn,primary=false)=>{
    const e=ui('button',label,'btn'+(primary?'':' ghost'));
    e.type='button';e.onclick=fn;return e;
  };
  const select=(label,fields,value)=>{
    const e=ui('select',null,'select');e.setAttribute('aria-label',label);
    for(const [key,text] of fields)e.append(new Option(text,key));
    e.value=String(value);return e;
  };
  const field=(label,type='text')=>{
    const e=ui('input',null,'input');e.type=type;e.autocomplete=type==='password'?'new-password':'off';
    e.placeholder=label;e.setAttribute('aria-label',label);return e;
  };
  function group(label){
    const box=ui('details');box.append(ui('summary',label));panel.append(box);return box;
  }
  function render(data){
    const seq=generation,owner=viewer(),valid=()=>seq===generation&&owner&&viewer()===owner;
    const secret=field('站点所有者 Token','password');
    const persist=async (input,path='/api/family',requireOwner=false)=>{
      if(!valid()||panel.hasAttribute('inert'))return;
      const proof=secret.value;secret.value='';
      if(requireOwner&&!proof){secret.focus();note.textContent='请先填写站点所有者 Token';return;}
      panel.setAttribute('inert','');note.textContent='正在核对…';
      try{
        const response=await post(path,{...input,revision:data.revision},
          {headers:{'Content-Type':'application/json',...(requireOwner&&{'X-Owner-Token':proof})}});
        if(!valid())return;
        if(path==='/api/family/child'){setToken(response.token);changed();return;}
        if(['enable','disable'].includes(input.action)||input.uid===Number(owner.slice(1))){changed();return;}
        info={...info,...response};panel.replaceChildren();render(response);note.textContent='已保存';
      }catch(e){if(valid())note.textContent=e.message||'操作失败，原设置已保留';}
      finally{panel.removeAttribute('inert');}
    };
    if(!data.enabled){
      const row=ui('div',null,'family-row');
      row.append(secret,button('验证并启用',()=>persist({action:'enable'},undefined,true),true));
      panel.append(ui('p','当前账号将成为首位管理员。访客只能看家长核准的本地短剧。原账号、订阅和视频保留，个人订阅的自动下载按授权执行。','hint'),row);
      return;
    }
    if(data.role!=='admin')return;
    const people=group('账号与权限');people.open=true;
    const rolesBox=ui('div',null,'family-grid');
    const picker=select('家庭账号',data.members.map(m=>[m.id,m.username]),data.members[0].id);
    const role=select('家庭角色',Object.entries(roles),'guest');
    const options=ui('div',null,'family-grants');
    const permissions={download:'允许下载',tasks:'管理任务',files:'管理文件',share:'共享片单'};
    for(const [name,text] of Object.entries(permissions)){
      const label=ui('label'),input=ui('input');input.type='checkbox';input.value=name;
      label.append(input,text);options.append(label);
    }
    const active=()=>data.members.find(m=>m.id===Number(picker.value));
    const child=button('进入儿童档案',()=>{
      if(confirm('进入儿童档案后，本机家长登录将退出。恢复管理需要重新登录。'))
        persist({uid:active().id},'/api/family/child');
    });
    function display(){
      options.hidden=role.value!=='member';
      child.hidden=active().role!=='child';
    }
    function load(){
      const user=active();role.value=user.role;
      for(const input of options.querySelectorAll('input'))input.checked=user.grants.includes(input.value);
      display();
    }
    picker.onchange=load;role.onchange=display;load();
    rolesBox.append(picker,role,options,button('保存角色',()=>{
      const grants=role.value==='member'?[...options.querySelectorAll('input:checked')].map(c=>c.value):[];
      persist({action:'role',uid:active().id,role:role.value,grants},undefined,role.value==='admin');
    }),child);
    people.append(rolesBox);
    const create=group('添加家庭账号');
    const username=field('新账号'),pass=field('新密码','password');
    const initial=select('初始角色',[['member','家庭成员'],['child','儿童档案']],'member');
    const row=ui('div',null,'family-row');
    row.append(username,pass,initial,button('创建',()=>{
      const password=pass.value;pass.value='';
      persist({username:username.value,password,role:initial.value},'/api/family/register');
    }));
    create.append(row);
    const allow=group('儿童与访客的可看内容');
    const viewers=select('选择观看范围',[[0,'访客和所有儿童'],...data.members.filter(m=>m.role==='child').map(m=>[m.id,m.username])],0);
    const books=select('本地季',data.library.map((s,i)=>[i,s.title+' · 第 '+s.season+' 季']),0);
    const mark=button('',()=>persist({action:'approval',uid:Number(viewers.value),source:chosen().source,
      seriesId:chosen().seriesId,value:!approved()}));
    const chosen=()=>data.library[Number(books.value)];
    const approved=()=>data.approved.some(r=>r.uid===Number(viewers.value)&&r.source===chosen()?.source&&r.seriesId===chosen()?.seriesId);
    const sync=()=>{mark.disabled=!chosen();mark.textContent=approved()?'撤销核准':'核准观看';};
    viewers.onchange=books.onchange=sync;sync();
    const combo=ui('div',null,'family-grid');combo.append(viewers,books,mark);
    allow.append(ui('p','按本地分季核准，新增季需要另行选择。访客范围也适用于所有儿童。','hint'),combo);
    const admin=group('站点所有者验证');
    const actions=ui('div',null,'family-row');
    actions.append(secret,button('关闭家庭模式',()=>{
      if(confirm('关闭后将恢复原来的访问方式，访客也可能获得全站管理权限。确认关闭？'))
        persist({action:'disable'},undefined,true);
    }));
    admin.append(ui('p','授予管理员或关闭家庭模式需要重新输入站点 Token，只用于本次验证。','hint'),actions);
    role.addEventListener('change',()=>{if(role.value==='admin')admin.open=true;});
    const audit=group('最近管理操作');
    const names={role:'调整角色',approval:'调整可看内容',enable:'启用家庭模式',disable:'关闭家庭模式',child:'切换儿童档案',register:'创建成员'};
    for(const record of data.audit){
      const name=data.members.find(m=>m.id===record.actor)?.username||'原账号';
      audit.append(ui('div',new Date(record.ts).toLocaleString('zh-CN')+' · '+name+' · '+(names[record.op]||record.op),'hint'));
    }
  }
  toggle.onclick=async()=>{
    if(accounts())return manager?.toggle();
    if(!token()||limited())return login();
    if(!panel.hidden){reset();return;}
    const seq=++generation;
    try{
      const data=await api('/api/family');
      if(generation!==seq)return;
      if(data.enabled&&!data.members){note.textContent='已刷新权限';info=data;showRoles();return;}
      panel.hidden=false;toggle.setAttribute('aria-expanded','true');render(data);
    }catch(err){note.textContent=err.message||'家庭设置不可用';}
  };
  async function verify(){
    if(!enabled()||checking||(document.hidden&&!inPlayerPip?.()))return;
    checking=true;
    try{
      const next=await post('/api/family/session',{});
      if(next.revision!==info.revision||next.role!==info.role)reload();
      else info.timeLimited=!!next.timeLimited;
    }catch(e){if(['UNAUTHORIZED','NOT_FOUND'].includes(e.code))reload();}
    finally{checking=false;}
  }
  window.addEventListener('storage',e=>{if(e.key==='ak_family_revision')reload();});
  document.addEventListener('visibilitychange',verify);
  window.addEventListener('pageshow',e=>{if(e.persisted&&enabled())reload();});
  setInterval(verify,30000);
  return {init,enabled,can,limited,child:()=>accounts()&&info.role==='child',allowed,hasPlatform,accounts,reset,timeLimited:()=>!!info.timeLimited,refresh:showRoles};
};
