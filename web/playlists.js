'use strict';
// 访客片单只保存在本浏览器。账号片单和共享条目以当前请求的授权结果为准。
window.createPlaylists=function({viewer,adult,getJson,postJson,icon,cover,isAdult,sourceLabel,toast,go,changed}){
  const path='/api/me/playlists',guestKey='hg_playlists_v24:guest',signal='hg_playlists_v24:changed';
  const $=id=>document.getElementById(id);
  const dialog=$('playlistDialog'),heading=$('plHeading'),hint=$('plHint'),status=$('plStatus');
  const form=$('plForm'),name=$('plName'),controls=$('plControls'),panel=$('plItems');
  const el=(tag,cls,text)=>{
    const node=document.createElement(tag);
    if(cls)node.className=cls;
    if(text)node.textContent=text;
    return node;
  };
  const button=(label,action,iconName,compact=false)=>{
    const b=el('button');
    b.type='button';
    if(iconName)b.append(icon(iconName));
    if(compact)b.setAttribute('aria-label',label);else b.append(label);
    b.onclick=()=>{if(!busy)action();};
    return b;
  };
  const same=(a,b)=>a.source===b.source&&a.id===b.id;
  const key=({source,id})=>JSON.stringify([source,id]);
  const ref=({source,id})=>({source,id:String(id)});
  const payload=item=>({...ref(item),title:item.title||item.id,cover:item.cover||'',adult:!!isAdult(item)});
  const stale=()=>{throw new Error('片单已变化，请重新打开');};
  let version=0,actor,data,listId,picker,editing,sorting=false,busy=false,guestVersion;
  const active=t=>dialog.open&&version===t&&actor?.scope===viewer()&&actor?.adult===adult();
  const selected=()=>data?.lists.find(list=>list.id===listId);
  function clear(){
    panel.replaceChildren();controls.replaceChildren();hint.hidden=true;
    hint.textContent=status.textContent=name.value='';form.hidden=true;heading.textContent='我的片单';
  }
  function close(){
    if(!actor&&!dialog.open)return;
    version++;actor=data=listId=picker=editing=guestVersion=null;busy=sorting=false;
    if(dialog.open)dialog.close();
    clear();changed();
  }
  function back(){
    if(editing){editing=null;form.hidden=true;render();return;}
    if(listId){listId=null;sorting=false;render();return;}
    close();
  }
  function guestStored(){
    const raw=localStorage.getItem(guestKey)||'';
    const lists=raw?JSON.parse(raw):[{id:'later',name:'稍后再看',items:[]}];
    if(!Array.isArray(lists)||lists[0]?.id!=='later'||!lists.every(l=>Array.isArray(l.items)))stale();
    return {raw,lists};
  }
  async function guestRead(t){
    const {raw,lists}=guestStored();
    const keys=Array.from(new Map(lists.flatMap(l=>l.items).map(it=>[key(it),ref(it)])).values());
    const byKey=new Map();
    for(let i=0;i<keys.length;i+=1000){
      if(!active(t))return;
      const result=await postJson('/api/playlists/guest',{...actor,keys:keys.slice(i,i+1000)});
      if(result.scope!=='guest')stale();
      for(const item of result.items)byKey.set(key(item),item);
    }
    if(!active(t))return;
    guestVersion=raw;
    return {scope:'guest',editable:true,lists:lists.filter(l=>actor.adult||!isAdult({name:l.name})).map(list=>({
      ...list,items:list.items.filter(i=>byKey.has(key(i))&&(actor.adult||!isAdult(i))).map(item=>({...item,...byKey.get(key(item))}))
    }))};
  }
  function guestWrite(change){
    const {raw,lists}=guestStored();
    if(raw!==guestVersion)stale();
    const {action,item,direction}=change;
    let list=lists.find(r=>r.id===change.listId);
    if(action==='create'){
      const id=Array.from(crypto.getRandomValues(new Uint32Array(4)),n=>n.toString(16)).join('-');
      list={id,name:change.name,items:[]};
      lists.push(list);
    }else if(!list)stale();
    if(action==='rename')list.name=change.name;
    if(action==='delete'){
      if(list.items.length||list.id==='later')stale();
      lists.splice(lists.indexOf(list),1);
    }
    if(action==='add'||action==='create'&&item){
      if(!list.items.some(r=>same(r,item)))list.items.push(item);
    }
    if(action==='remove'||action==='move'){
      const index=list.items.findIndex(r=>same(r,item));
      if(index<0)stale();
      if(action==='remove')list.items.splice(index,1);
      else{
        // 只调换当前显示的两项，不用筛选后的副本覆盖完整本机片单。
        const shown=selected().items,swap=shown[shown.findIndex(r=>same(r,item))+direction];
        const dest=swap?list.items.findIndex(r=>same(r,swap)):-1;
        if(dest<0)stale();
        [list.items[index],list.items[dest]]=[list.items[dest],list.items[index]];
      }
    }
    localStorage.setItem(guestKey,JSON.stringify(lists));
    return list.id;
  }
  const read=t=>actor.scope==='guest'?guestRead(t):getJson(path,{adult:actor.adult?'1':'0'});
  function error(t,e){
    if(!active(t))return;
    busy=false;clear();data=undefined;editing=null;listId=null;
    status.textContent=e.message||'暂时无法打开片单';
    controls.append(button('重新读取',()=>refresh(),'refresh-cw'));
    changed();
  }
  async function refresh(){
    if(!dialog.open)return;
    if(viewer()!==actor?.scope||actor?.adult!==adult())return close();
    const t=++version;
    busy=true;clear();status.textContent='正在读取片单…';
    try{
      const next=await read(t);
      if(!active(t))return;
      if(next?.scope!==actor.scope)stale();
      data=next;
      if(!selected()){listId=null;sorting=false;}
      busy=false;render();
    }catch(e){error(t,e);}
  }
  async function mutate(change,message){
    if(!active(version)||busy)return;
    const t=++version;
    busy=true;
    try{
      let next;
      if(actor.scope==='guest'){
        const created=guestWrite(change);
        next=await guestRead(t);
        if(active(t)&&change.action==='create')next.created=created;
      }else{
        next=await postJson(path,{...actor,...change});
        if(active(t))try{localStorage.setItem(signal,String(Date.now()));}catch{}
      }
      if(!active(t))return;
      if(next?.scope!==actor.scope)stale();
      data=next;busy=false;editing=null;
      if(change.action==='delete'){listId=null;sorting=false;}
      if(change.action==='create'&&!picker)listId=next.created;
      if(!selected()){listId=null;sorting=false;}
      render(message);
      if(change.action==='move'){
        const index=selected().items.findIndex(row=>same(row,change.item));
        const line=panel.children[index];
        const move=line?.querySelector(change.direction===1?'.pl-down':'.pl-up');
        (move?.disabled?line?.querySelector('.pl-go'):move)?.focus();
      }
    }catch(e){error(t,e);}
  }
  async function visit(item){
    if(!active(version)||busy)return;
    const t=++version;
    busy=true;
    try{
      let target;
      if(actor.scope==='guest'){
        const next=await guestRead(t);
        if(!active(t))return;
        target=next.lists.find(r=>r.id===listId)?.items.find(it=>same(it,item));
      }else{
        const result=await postJson(path,{...actor,action:'open',listId,item:ref(item)});
        if(!active(t))return;
        if(result.scope!==actor.scope)stale();
        target=result.target;
      }
      if(!target||!same(target,item))stale();
      busy=false;
      if(target.kind==='unavailable'){status.textContent='片源暂不可用，已保留在片单中';return;}
      close();go(target);
    }catch(e){error(t,e);}
  }
  function editName(rename=false){
    editing=rename?'rename':'create';
    render();name.value=rename?selected().name:'';name.focus();name.select();
  }
  form.onsubmit=e=>{
    e.preventDefault();
    const value=name.value.trim();
    if(!value||!editing||!actor.adult&&isAdult({name:value})){
      status.textContent='请换一个片单名称';name.focus();return;
    }
    mutate({action:editing,name:value,listId,...(picker&&{item:picker})},
      editing==='rename'?'已重命名':picker?'已新建并加入片单':'已新建片单');
  };
  function category(list){
    const picked=picker&&list.items.some(item=>same(item,picker));
    const row=button('',()=>{
      if(picker)return mutate({action:'add',listId:list.id,item:picker},'已加入「'+list.name+'」');
      listId=list.id;render();
    },list.id==='later'?'history':list.foreign?'layers':'bookmark');
    row.className='pl-list';
    row.disabled=!!picked;
    const title=el('span','pl-name',list.name),meta=el('small','',list.items.length+' 部');
    if(list.foreign)meta.append(' · 家庭共享 · 只读');else if(list.shared)meta.append(' · 已共享');
    title.append(meta);row.append(title,icon(picked?'check':picker?'plus':'chevron-right'));
    if(picked)row.setAttribute('aria-label',list.name+' · 已加入');
    panel.append(row);
  }
  function itemLine(item,index,list){
    const row=el('div','pl-row'),open=button('',()=>visit(item));open.className='pl-go';
    const type=item.kind==='local'?'本地可看':item.kind==='unavailable'?'暂不可用':'在线';
    const title=el('span','pl-name',item.title);
    title.append(el('small','',[sourceLabel(item.source),type].filter(Boolean).join(' · ')));
    open.append(cover(item.cover,item.title,item.source,item.id,item.tags,item.remoteCover),title);
    row.append(open);
    if(sorting&&!list.readOnly){
      const buttons=el('div','pl-actions');
      for(const [label,symbol,direction] of [['上移','chevron-up',-1],['下移','chevron-down',1]]){
        const move=button(label+'「'+item.title+'」',()=>mutate({action:'move',listId,item:ref(item),direction},
          '已调整顺序'),symbol,true);
        move.className=direction<0?'pl-up':'pl-down';
        move.disabled=direction===-1?!index:index===list.items.length-1;
        buttons.append(move);
      }
      const remove=button('移出片单「'+item.title+'」',()=>{
        if(confirm('将「'+item.title+'」移出片单？收藏、订阅和视频都会保留。'))
          mutate({action:'remove',listId,item:ref(item)},'已移出片单');
      },'trash-2',true);
      remove.className='pl-remove';buttons.append(remove);row.append(buttons);
    }else open.append(icon('chevron-right'));
    panel.append(row);
  }
  function render(message=''){
    const previous=panel.closest('.pl-scroll').scrollTop;
    clear();status.textContent=message;form.hidden=!editing;
    const list=selected(),guest=actor.scope==='guest';
    heading.textContent=list?.name||(picker?'加入片单':guest?'本机片单':'我的片单');
    if(picker)hint.textContent='「'+picker.title+'」';
    else if(guest)hint.textContent='仅保存在本浏览器，登录后将查看账号片单。';
    else if(list?.foreign)hint.textContent='家庭共享 · 只读';
    else if(list?.shared)hint.textContent='家庭成员可以查看，只有你能编辑。';
    hint.hidden=!hint.textContent;
    if(!editing){
      if(!list&&data.editable)controls.append(button('新建片单',()=>editName(),'plus'));
      if(picker)controls.append(button(guest?'本机片单':'我的片单',()=>{picker=null;render();},'bookmark'));
      if(list&&!list.readOnly){
        if(list.items.length)controls.append(button(sorting?'完成':'管理',()=>{sorting=!sorting;render();},sorting?'check':'arrow-up-down'));
        if(list.id!=='later'){
          controls.append(button('重命名',()=>editName(true)));
          if(data.canShare)controls.append(button(list.shared?'取消共享':'共享给家庭',()=>{
            if(confirm(list.shared?'取消共享后，家庭成员将无法查看此片单。':'确认将这份片单只读共享给家庭成员？之后加入的短剧也会共享。'))
              mutate({action:'share',listId,shared:!list.shared},list.shared?'共享已取消':'已共享给家庭');
          }));
          if(!list.items.length)controls.append(button('删除空片单',()=>{
            if(confirm('确认删除空片单「'+list.name+'」？'))mutate({action:'delete',listId},'已删除空片单');
          }));
        }
      }
      if(list){
        list.items.forEach((item,i)=>itemLine(item,i,list));
        if(!list.items.length)panel.append(el('p','pl-empty','还没有短剧，在详情或收藏中点「加片单」。'));
      }else{
        data.lists.filter(l=>!picker||!l.readOnly).forEach(category);
        if(!panel.childElementCount)panel.append(el('p','pl-empty','当前账号没有可编辑的片单。'));
      }
    }
    changed();
    panel.closest('.pl-scroll').scrollTop=message?previous:0;
    if(!editing)$('plBack').focus({preventScroll:true});
  }
  function open(item){
    const scope=viewer();
    if(!scope)return toast('正在确认登录状态，请稍后再试');
    if(item&&!adult()&&isAdult(item))return toast('当前内容不可用');
    close();actor={scope,adult:adult()};
    picker=item?payload(item):null;
    dialog.showModal();refresh();
  }
  $('plCancel').onclick=back;$('plBack').onclick=back;$('plClose').onclick=close;
  dialog.oncancel=e=>{e.preventDefault();back();};
  dialog.onkeydown=e=>{if(e.key==='Escape')e.stopPropagation();};
  dialog.onclick=e=>{
    if(e.target!==dialog)return;
    const r=dialog.getBoundingClientRect();
    if(e.clientX<r.left||e.clientX>r.right||e.clientY<r.top||e.clientY>r.bottom)close();
  };
  // 未关闭时收到其他标签页的授权变化，立即清空旧显示再读。后台不保留共享内容。
  window.addEventListener('storage',e=>{
    if(!dialog.open)return;
    if(!active(version)){
      // 主页面已在重新核对账号。此处只擦除显示；关闭 dialog 会触发返回栈并中断刷新。
      version++;busy=true;clear();data=picker=editing=listId=null;
      status.textContent='正在确认登录状态…';
      return;
    }
    if((actor.scope==='guest'?guestKey:signal)===e.key)refresh();
  });
  document.addEventListener('visibilitychange',()=>{
    if(!dialog.open)return;
    if(document.hidden){version++;clear();data=null;busy=true;editing=null;}
    else refresh();
  });
  window.addEventListener('pagehide',close);
  window.addEventListener('online',()=>{if(dialog.open)refresh();});
  return {open,close,selected,back};
};
