window.createTVProfiles=function({$,api,postJson,viewer,adult}){
  const names=["赤狐","白兔","小熊","猫咪","猫头鹰","小狗","企鹅","小鹿","大熊猫","雪豹","水獭","虎仔","浣熊","柠檬鸭","绵羊","狮子","考拉","刺猬","羊驼","松鼠","青龙","小凤凰","云鲸","星猫","锦鲤","红松狮","月貂","蜥蜴","小海豹","熊猫侠"];
  const root=$('tvAccountPanel'),toggle=$('tvAccountsToggle'),body=$('tvAccountsBody'),note=$('tvAccountsNote');
  const route='/api/me/tv-accounts';
  const creator=window.createAccountDialog('akCreateTVAccount','创建电视账号');
  const allowed=()=>/^u\d+$/.test(viewer())&&globalThis.aikanFamily?.can('personal')!==false;
  let generation=0;
  const ui=(tag,text,cls)=>{
    const el=document.createElement(tag);
    if(cls)el.className=cls;
    if(text)el.textContent=text;
    return el;
  };
  const button=(title,fn)=>{
    const b=ui('button',title,'btn ghost');b.type='button';b.onclick=fn;return b;
  };
  const image=i=>{
    const pic=ui('img');pic.src='/avatars/'+String(i).padStart(2,'0')+'.webp';
    pic.alt='';pic.width=pic.height=56;return pic;
  };
  const check=(node,title,checked)=>{
    const label=ui('label',null,'tv-check'),el=ui('input');
    el.type='checkbox';el.checked=!!checked;label.append(el,ui('span',title));node.append(label);return el;
  };
  function reset(show){
    if(creator.node.open)creator.node.close();
    generation++;
    root.hidden=!show||!allowed();
    body.replaceChildren();body.hidden=true;body.removeAttribute('inert');note.textContent='';
    toggle.setAttribute('aria-expanded','false');toggle.textContent='管理';
  }
  async function request(payload){
    if(!allowed()||body.hasAttribute('inert'))return;
    const seq=++generation,scope=viewer(),reveal=adult();
    const valid=()=>generation===seq&&scope===viewer()&&reveal===adult()&&allowed();
    const draft=payload?.action==='create'&&creator.current;
    if(draft)draft.pending(true);
    body.setAttribute('inert','');note.textContent=draft?'':payload?'正在保存…':'正在读取…';
    try{
      const data=await (payload?postJson(route,{...payload,adult:reveal,scope}):api(route,{adult:reveal?'1':'0'}));
      if(!valid())return;
      if(data.scope!==scope||!Array.isArray(data.items)||!Array.isArray(data.platforms))throw Error('账号状态已变化，请刷新列表');
      data.platforms=data.platforms.filter(p=>globalThis.aikanFamily?.hasPlatform?.(p.id)!==false);
      body.removeAttribute('inert');
      if(draft)creator.node.close();
      list(data,draft?payload.name.normalize('NFKC').trim():'');
      note.textContent=draft?'电视账号已创建':payload?'已保存':'';
    }catch(e){
      if(!valid())return;
      if(draft){
        const retryable=['BAD_INPUT','RATE_LIMITED'].includes(e.code);
        draft.failed(retryable?e.message:'未能确认结果，请刷新电视账号列表核对',retryable?draft.first:null,retryable?null:()=>request());
        return;
      }
      note.textContent=e.message||'读取失败，请稍后重试';
      if(!body.childElementCount)body.append(button('重试',()=>request()));
    }finally{
      if(generation===seq){
        if(draft)draft.pending(false);
        body.removeAttribute('inert');
        if(!valid())reset(false);
      }
    }
  }
  function list(data,active){
    body.replaceChildren();
    const create=button('创建电视账号',()=>edit(data,null,false,create));
    create.className='btn';create.id='akCreateTVAccountButton';
    create.setAttribute('aria-haspopup','dialog');
    create.setAttribute('aria-controls',creator.node.id);
    create.disabled=!data.platforms.length;
    const bar=ui('div',null,'tv-profile tv-list-head');
    bar.append(ui('strong',data.items.length+' 个电视账号'),create);body.append(bar);
    if(create.disabled)body.append(ui('p','当前没有可授权的平台。','hint'));
    let focus=create;
    const titles=new Map(data.platforms.map(p=>[p.id,p.name]));
    for(const row of data.items){
      const line=ui('div',null,'tv-profile'),info=ui('div',null,'tv-profile-info');
      const state=[row.enabled?(row.locked?'暂时锁定':''):'已停用',row.sync?'同步记录':'独立记录',
        row.platforms.map(id=>titles.get(id)).join('、')||'当前没有可见平台'].filter(Boolean);
      info.append(ui('strong',row.name),ui('p',state.join(' · '),'hint'));
      const actions=ui('div',null,'tv-actions');
      const run=(action,title)=>{if(window.confirm(title+'「'+row.name+'」？'))request({action,id:row.id,revision:row.revision});};
      const manage=button('编辑',()=>edit(data,row));
      if(active===row.name)focus=manage;
      actions.append(manage,button('重设密码',()=>edit(data,row,true)));
      if(row.enabled)actions.append(button('退出设备',()=>run('revoke','退出所有使用此账号的电视设备')),button('停用',()=>run('disable','停用并退出电视账号')));
      else actions.append(button('启用',()=>run('enable','重新启用电视账号')));
      line.append(image(row.avatar),info,actions);body.append(line);
    }
    if(active){focus.focus({preventScroll:true});focus.scrollIntoView({block:'nearest'});}
  }
  function edit(data,row,pinOnly=false,trigger){
    const form=ui('form'),heading=ui('div',null,'tv-profile'),pick=button('',null),info=ui('div',null,'tv-profile-info');
    let avatar=row?.avatar??names.findIndex((_,i)=>!data.items.some(v=>v.avatar===i));
    if(avatar<0)avatar=0;
    note.textContent='';
    if(row)body.replaceChildren(form);
    const field=(label,type,value,limit)=>{
      const wrap=ui('label',label,row?'tv-field':'ac-field'),input=ui('input',null,'input');
      input.type=type;input.required=true;input.maxLength=limit;input.autocomplete=type==='password'?'new-password':'off';
      input.value=value;wrap.append(input);info.append(wrap);return input;
    };
    const choices=ui('div',null,'tv-avatars');
    choices.hidden=true;choices.id='tvAvatarOptions';choices.setAttribute('role','radiogroup');choices.setAttribute('aria-label','电视头像');
    function show(on){choices.hidden=!on;pick.setAttribute('aria-expanded',String(on));}
    function choose(i){
      avatar=i;pick.replaceChildren(image(i),ui('span','换头像'));pick.setAttribute('aria-label','选择头像，当前为'+names[i]);
    }
    if(!pinOnly){
      choose(avatar);pick.className='tv-pick';pick.setAttribute('aria-controls',choices.id);show(false);
      pick.onclick=()=>show(choices.hidden);
      for(const [i,name] of names.entries()){
        const lab=ui('label'),radio=ui('input');radio.type='radio';radio.name='tv-avatar';radio.value=i;
        radio.checked=i===avatar;radio.setAttribute('aria-label',name);radio.onchange=()=>choose(i);
        lab.title=name;lab.append(radio,image(i));choices.append(lab);
      }
      heading.append(pick,info);
    }else{
      heading.append(image(row.avatar),info);info.append(ui('strong',row.name));
    }
    form.append(heading,choices);
    const nick=!pinOnly&&field('电视昵称','text',row?.name||'',18);
    const pin=(!row||pinOnly)&&field('六位数字密码','password','',6);
    if(pin){pin.inputMode='numeric';pin.pattern='[0-9]{6}';pin.minLength=6;}
    if(!row){
      nick.placeholder='例如 客厅';
      pin.placeholder='6 位数字';
      info.classList.add('ac-fields');
    }
    const grants=[];
    let sync;
    if(!pinOnly){
      form.append(ui('p','电视登录页会显示头像和昵称，请勿使用真名。','hint tv-public-note'));
      const box=ui('fieldset');box.append(ui('legend','可观看平台 · 本地和在线共用'));
      const platforms=row?box:ui('div',null,'ac-checks');
      if(!row)box.append(platforms);
      for(const item of data.platforms)grants.push([item.id,check(platforms,item.name,row?.platforms.includes(item.id))]);
      form.append(box);
      if(!row){
        const recording=ui('div',null,'tv-recording');
        sync=check(recording,'同步观看记录',false);
        const explanation=ui('p','默认独立保存观看记录。开启后，授权平台的观看进度会双向同步，电视也会显示当前账号的本地置顶。置顶只在网页管理。创建后不可更改同步方式。','hint');
        explanation.id='tvSyncHint';sync.setAttribute('aria-describedby',explanation.id);
        recording.append(explanation);form.append(recording);
      }else form.append(ui('p',row.sync?'与当前个人账号同步观看记录，显示该账号在网页设置的本地置顶':'独立观看记录，不显示创建者的本地置顶','hint'));
    }else form.append(ui('p','保存后所有使用此账号的电视都要重新登录。','hint'));
    const save=ui('button',row?'保存':'创建电视账号','btn');
    save.type='submit';
    form.onsubmit=e=>{
      e.preventDefault();
      if(save.disabled||save.type!=='submit'||!row&&!creator.node.open)return;
      if(data.scope!==viewer())return reset(false);
      const values=grants.filter(([,input])=>input.checked).map(([key])=>key);
      if(!row&&!nick.value.trim())return creator.current.failed('请输入电视昵称',nick);
      if(!row&&!values.length)return creator.current.failed('请至少选择一个平台',grants[0]?.[1]);
      if(pinOnly&&!window.confirm('为「'+row.name+'」重设密码并退出已登录的设备？'))return;
      const payload={action:pinOnly?'pin':row?'update':'create',...(row&&{id:row.id,revision:row.revision}),
        ...(!pinOnly&&{name:nick.value.trim(),avatar,platforms:values}),...(sync&&{sync:sync.checked}),...(pin&&{pin:pin.value})};
      if(pin)pin.value='';
      request(payload);
    };
    if(!row){
      const cancel=button('取消',()=>creator.node.close());
      creator.show({trigger,form,submit:save,cancel,first:nick});
      return;
    }
    const footer=ui('div',null,'tv-actions');
    footer.append(save,button('取消',()=>{list(data);note.textContent='';}));form.append(footer);
    (nick||pin).focus();
  }
  toggle.onclick=()=>{
    if(!body.hidden)return reset(true);
    if(!allowed())return;
    body.hidden=false;toggle.setAttribute('aria-expanded','true');toggle.textContent='收起';request();
  };
  return {reset};
};
