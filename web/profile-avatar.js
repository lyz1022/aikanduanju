// 网页头像由当前用户本人选择。仅复用电视账号的图片，不共用账户资料或授权。
window.createProfileAvatar=function({$,api,putJson,viewer,icon,toast}){
  const names=["赤狐","白兔","小熊","猫咪","猫头鹰","小狗","企鹅","小鹿","大熊猫","雪豹","水獭","虎仔","浣熊","柠檬鸭","绵羊","狮子","考拉","刺猬","羊驼","松鼠","青龙","小凤凰","云鲸","星猫","锦鲤","红松狮","月貂","蜥蜴","小海豹","熊猫侠"];
  const route='/api/me/prefs';
  const dialog=$('profileAvatarDialog'),form=$('profileAvatarForm'),grid=$('apGrid');
  if(!dialog||!form||!grid)return;
  const menu=$('btnAccount'),hint=$('apHint'),save=$('apSave'),close=$('apClose');
  const buttons=[$('apSettingsImage'),$('apSettingsEdit'),$('mpAvatarEdit')];
  const src=n=>'/avatars/'+String(n).padStart(2,'0')+'.webp';
  const valid=n=>Number.isInteger(n)&&n>=0&&n<names.length;
  let owner='',generation=0,current=null,reading=null,opener=null,busy=false,touched=false;
  const allowed=()=>!!owner&&viewer()===owner&&window.aikanFamily?.can('personal')===true;
  const fresh=id=>generation===id&&allowed();
  const radios=[];
  function thumb(){
    const img=document.createElement('img');
    img.className='ap-thumb';img.alt='';
    return img;
  }
  function select(n){
    radios[n].checked=true;
    hint.textContent=names[n];
  }
  function paint(n){
    current=valid(n)?n:0;
    for(const img of document.querySelectorAll('img.ap-thumb')){
      if(img.getAttribute('src')!==src(current))img.src=src(current);
    }
    if(dialog.open&&!touched&&!busy)select(current);
  }
  function setBusy(value){
    busy=value;
    form.setAttribute('aria-busy',String(value));
    close.disabled=save.disabled=value;
    for(const input of radios)input.disabled=value;
  }
  function account(user){
    const key=user&&viewer()==='u'+user.id?'u'+user.id:'';
    if(owner!==key){
      generation++;
      reading=current=opener=null;
      if(dialog.open)dialog.close();
      setBusy(false);
      owner=key;
      for(const img of document.querySelectorAll('img.ap-thumb'))img.removeAttribute('src');
    }
    menu.classList.toggle('ap-profile',!!owner);
    for(const button of buttons)button.hidden=!owner;
    const slots=[$('btnMenuAccount'),$('btnMobileMenu'),document.querySelector('#mpAccount .mp-avatar')];
    if(!owner){
      menu.removeAttribute('aria-haspopup');
      for(const el of slots)el?.querySelector('.ap-thumb')?.remove();
      return;
    }
    for(const el of slots)if(el&&!el.querySelector('.ap-thumb'))el.append(thumb());
    const text=document.createElement('span'),name=document.createElement('b'),edit=document.createElement('small');
    name.textContent=user.username;edit.textContent='更换头像';
    text.append(name,edit);
    menu.replaceChildren(thumb(),text,icon('chevron-right'));
    menu.title='更换头像';
    menu.setAttribute('aria-haspopup','dialog');
    paint(current);
  }
  // 与读取播放倍速共用一次请求。账号改变或保存成功前发出的旧请求都不能覆盖新选择。
  function preferences(){
    if(!allowed())return;
    if(!reading){
      const id=generation;
      const task=api(route).then(res=>{
        if(fresh(id)&&!busy)paint(res.prefs?.avatar);
        return res;
      }).finally(()=>{if(reading===task)reading=null;});
      reading=task;
    }
    return reading;
  }
  function refresh(){
    if(!busy)preferences()?.catch(()=>{});
  }
  function build(){
    names.forEach((name,i)=>{
      const choice=document.createElement('label'),input=document.createElement('input'),picture=document.createElement('img');
      input.type='radio';input.name='avatar';input.value=String(i);
      input.setAttribute('aria-label',name);
      picture.src=src(i);picture.alt='';picture.draggable=false;
      choice.title=name;
      choice.append(input,picture,icon('check'));
      grid.append(choice);radios.push(input);
    });
  }
  function open(trigger){
    if(!allowed()||dialog.open)return;
    if(!radios.length)build();
    opener=trigger;
    touched=false;
    select(current);
    dialog.showModal();
    radios[current].focus();
  }
  for(const button of buttons)button.addEventListener('click',()=>open(button));
  grid.addEventListener('change',e=>{
    touched=true;select(Number(e.target.value));
    e.target.focus({preventScroll:true});
  });
  grid.addEventListener('keydown',e=>{
    if(busy||!['ArrowUp','ArrowDown'].includes(e.key))return;
    e.preventDefault();
    const columns=getComputedStyle(grid).gridTemplateColumns.split(' ').length;
    const n=(Number(e.target.value)+(e.key==='ArrowUp'?-columns:columns)+radios.length)%radios.length;
    radios[n].click();radios[n].focus();
  });
  form.addEventListener('submit',async e=>{
    e.preventDefault();
    if(!allowed()||busy)return;
    const avatar=Number(form.elements.avatar.value);
    if(!valid(avatar))return;
    const id=++generation;
    reading=null;
    setBusy(true);
    hint.textContent='正在保存…';
    try{
      const res=await putJson(route,{avatar});
      if(!fresh(id))return;
      if(res.prefs?.avatar!==avatar)throw new Error();
      paint(avatar);
      dialog.close();
      toast('头像已更新');
    }catch{
      if(fresh(id))hint.textContent='保存失败，请重试';
    }finally{
      if(generation===id)setBusy(false);
    }
  });
  close.onclick=()=>dialog.close();
  dialog.addEventListener('cancel',e=>{if(busy)e.preventDefault();});
  dialog.addEventListener('click',e=>{if(!busy&&e.target===dialog)dialog.close();});
  dialog.addEventListener('close',()=>{
    if(!dialog.open){opener?.focus({preventScroll:true});opener=null;}
  });
  document.addEventListener('visibilitychange',()=>{
    if(document.visibilityState==='visible')refresh();
  });
  return {account,allowed,open,preferences,refresh};
};
