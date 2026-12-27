// 网页和电视共用原生创建弹窗。列表保留在原位，关闭时销毁草稿和密码。
window.createAccountDialog=function(id,title){
  const node=document.createElement('dialog');
  node.id=id;
  node.className='ac-create';
  node.setAttribute('aria-labelledby',id+'Title');
  let current;
  node.onkeydown=e=>e.stopPropagation();
  node.oncancel=e=>{if(current?.busy)e.preventDefault();};
  node.onclose=()=>{
    if(node.open)return;
    const trigger=current?.trigger;
    current=null;
    node.querySelector('form')?.reset();
    node.replaceChildren();
    if(trigger?.isConnected&&!trigger.closest('[hidden],[inert]'))trigger.focus({preventScroll:true});
  };
  document.body.append(node);
  function show({trigger,form,submit,cancel,first}){
    const header=document.createElement('header'),heading=document.createElement('h2'),close=document.createElement('button');
    heading.id=id+'Title';
    heading.textContent=title;
    heading.tabIndex=-1;
    close.className='ac-close';close.type='button';close.onclick=()=>node.close();
    close.setAttribute('aria-label','关闭'+title);
    const ns='http://www.w3.org/2000/svg',svg=document.createElementNS(ns,'svg'),use=document.createElementNS(ns,'use');
    svg.setAttribute('class','icon');svg.setAttribute('aria-hidden','true');
    use.setAttribute('href','#ak-i-x');svg.append(use);close.append(svg);
    header.append(heading,close);
    const content=document.createElement('div'),status=document.createElement('p'),foot=document.createElement('div');
    content.className='ac-content';status.className='ac-status';foot.className='ac-actions';
    status.setAttribute('role','alert');
    form.method='post';
    content.append(...form.children);
    foot.append(status,cancel,submit);
    form.append(header,content,foot);
    node.replaceChildren(form);
    const touch=matchMedia('(pointer:coarse)').matches;
    (touch?heading:first).autofocus=true;
    const label=submit.textContent;
    current={trigger,first,busy:false,pending(on){
      this.busy=on;
      form.setAttribute('aria-busy',String(on));
      close.disabled=cancel.disabled=submit.disabled=content.inert=on;
      if(on){status.textContent='';heading.focus({preventScroll:true});}
      if(submit.type==='submit')submit.textContent=on?'正在创建…':label;
    },failed(text,field,reload){
      status.textContent=text;
      if(field)queueMicrotask(()=>{
        if(node.open&&field.isConnected){field.focus({preventScroll:true});field.scrollIntoView({block:'nearest'});}
      });
      if(!reload)return;
      // 修订冲突或丢失响应时，先回看列表，防止在同一表单重复提交。
      submit.type='button';
      submit.textContent='刷新列表';
      submit.onclick=()=>{node.close();reload();};
    }};
    node.showModal();
    return current;
  }
  return {node,show,get current(){return current;}};
};

// 管理界面只保存本次展开的副本，写入绑定当前管理员、可见范围和服务端修订号。
window.createAccountManager=function({$,api,post,viewer,adult,can,updated,enter}){
  const root=$('familyPanel'),panel=$('familyBody'),note=$('familyStatus'),toggle=$('familyToggle');
  const roles={guest:'旧受限档案',child:'儿童',member:'成员',admin:'管理员'};
  const permissions={download:'下载与本地观看',subscribe:'个人订阅',tasks:'管理下载任务',files:'文件管理',share:'分享片单'};
  const dependents=['subscribe','tasks','files'];
  let epoch=0,scope='',reveal=false;
  const valid=seq=>seq===epoch&&can('admin')&&/^u\d+$/.test(scope)&&scope===viewer()&&reveal===adult();
  function ui(tag,text,cls){
    const node=document.createElement(tag);
    if(cls)node.className=cls;
    if(text)node.textContent=text;
    return node;
  }
  function button(text,action,primary=false){
    const b=ui('button',text,'btn'+(primary?'':' ghost'));
    b.type=action?'button':'submit';
    if(action)b.onclick=action;
    return b;
  }
  function field(label,control){
    const el=ui('label',null,'ac-field');
    control.setAttribute('aria-label',label);
    el.append(ui('span',label),control);
    return el;
  }
  function input(type){
    const el=ui('input',null,'input');
    el.type=type;el.required=true;
    el.autocomplete=type==='password'?'new-password':'off';
    el.minLength=type==='password'?6:3;
    el.maxLength=type==='password'?64:20;
    el.placeholder=type==='password'?'6–64 位':'3–20 位中文、字母、数字或下划线';
    if(type==='text')el.pattern='[A-Za-z0-9_\\u4e00-\\u9fa5]{3,20}';
    return el;
  }
  function checks(title,options,selected=[]){
    const box=ui('fieldset'),grid=ui('div',null,'ac-checks');
    box.append(ui('legend',title),grid);
    for(const [value,name] of options){
      const label=ui('label'),el=ui('input');
      el.type='checkbox';el.checked=selected.includes(value);el.value=value;
      label.append(el,ui('span',name));grid.append(label);
    }
    return box;
  }
  const checked=box=>[...box.querySelectorAll('input:checked:not(:disabled)')].map(c=>c.value);
  const visible=data=>data.platforms.filter(p=>reveal||!p.adult);
  const creator=window.createAccountDialog('akCreateAccount','创建账号'),dialog=creator.node;
  function reset(){
    if(dialog.open)dialog.close();
    epoch++;scope='';note.textContent='';panel.hidden=true;panel.replaceChildren();
    panel.removeAttribute('inert');panel.removeAttribute('aria-busy');
    toggle.setAttribute('aria-expanded','false');toggle.textContent='管理';
  }
  function show(){
    root.dataset.accountPanel='';
    $('familyHeading').textContent='账号管理';
    $('familyHint').textContent='管理成员、可看平台和儿童观看范围';
    root.hidden=!can('admin');
    if(root.hidden||!valid(epoch))reset();
  }
  function view(...nodes){
    note.textContent='';
    panel.replaceChildren(...nodes);
  }
  function focus(el){
    if(!el)return;
    el.focus({preventScroll:true});
    el.scrollIntoView({block:'nearest'});
  }
  function reload(){
    reset();
    return open();
  }
  async function request(path,payload,accept){
    const seq=epoch;
    if(!valid(seq)||panel.hasAttribute('inert'))return;
    const creating=payload?.action==='create'&&creator.current;
    if(creating)creating.pending(true);
    else note.textContent=payload?'正在保存…':'正在读取…';
    panel.setAttribute('aria-busy','true');panel.setAttribute('inert','');
    let data;
    try{
      data=await (payload?post(path,payload):api(path,{adult:reveal?'1':'0'}));
    }catch(e){
      if(!valid(seq))return;
      const message={USER_EXISTS:'账号名已被占用',PROTECTED:'权限或资料有变动，请重新核对',
        CONFLICT:'成员空间有变动，请刷新后重新核对',BUSY:'有播放、下载或整理任务正在进行，请空闲时再试',
        BAD_INPUT:'请核对账号信息或刷新列表后重试',RATE_LIMITED:'操作较频繁，请稍后重试'};
      const storage=path.startsWith('/api/accounts/storage/');
      const storageErrors={
        BUSY:'请确认播放和下载已空闲、档案无待核事项，刷新后重新核对。',
        PROTECTED:'请检查成员权限和视频保护状态。清理独占视频须先开启同卷回收区并确认容量充足。',
        BAD_INPUT:'成员下载内容或清理凭据已变化，刷新后请重新核对。'
      };
      const text=(storage&&storageErrors[e.code])||message[e.code]||'未能确认结果，请刷新列表后核对';
      if(creating){
        creating.failed(text,creating.fields[e.code],creating.fields[e.code]?null:reload);
        return;
      }
      // 未能确认审核结果时保留可读的原申请，刷新取得当前修订号后才能再次处理。
      if(path==='/api/accounts/requests'){
        for(const el of panel.querySelectorAll('.ac-child-request :is(select,button)'))el.disabled=true;
      }
      note.textContent=text;
      if(!panel.querySelector('.ac-retry')){
        const retry=button('刷新列表',reload);retry.classList.add('ac-retry');panel.append(retry);
      }
      return;
    }finally{
      if(epoch===seq){
        panel.removeAttribute('aria-busy');panel.removeAttribute('inert');
        if(creating)creating.pending(false);
        if(!valid(seq))reset();
      }
    }
    if(!valid(seq))return;
    if(payload&&Number.isSafeInteger(data.revision))updated(data.revision);
    accept(data);
  }
  function open(){
    if(!panel.hidden)return reset();
    scope=viewer();reveal=adult();
    if(!valid(++epoch))return reset();
    panel.hidden=false;toggle.setAttribute('aria-expanded','true');toggle.textContent='收起';
    return request('/api/accounts',null,data=>list(data));
  }
  function save(data,payload){
    const {action}=payload;
    return request('/api/accounts',{...payload,adult:reveal,revision:data.revision},result=>{
      if(action==='create')dialog.close();
      view();
      request('/api/accounts',null,current=>{
        list(current,result.uid);
        note.textContent=({create:'账号已创建',update:'授权已保存',disable:'账号已停用',enable:'账号已启用',reset:'密码已重设'})[action];
      });
    });
  }
  const size=n=>{
    const i=Math.min(4,Math.floor(Math.log2(Math.max(1,n))/10));
    return (n/1024**i).toFixed(i>1?2:0)+' '+['B','KiB','MiB','GiB','TiB'][i];
  };
  const validSpace=s=>s&&[s.bytes,s.sharedBytes].every(n=>Number.isSafeInteger(n)&&n>=0)&&s.sharedBytes<=s.bytes;
  function clearMember(data,row){
    // 只显示脱敏汇总。预览凭据仅传回本次确认，不缓存、不重试写入。
    if(!valid(epoch)||scope!=='u'+data.primaryId||row.id===data.primaryId)return;
    const uid=row.id;
    request('/api/accounts/storage/preview',{uid},plan=>{
      if(plan?.uid!==uid||!validSpace(plan)||!Number.isSafeInteger(plan.freeBytes)||plan.freeBytes<0||plan.freeBytes!==plan.bytes-plan.sharedBytes||
          !Number.isSafeInteger(plan.count)||plan.count<0||typeof plan.token!=='string'||!plan.token){
        note.textContent='空间信息有变动，请刷新后再试';return;
      }
      if(!plan.count){note.textContent='没有可清理的下载内容';return;}
      const text='清空「'+row.username+'」的下载内容？\n\n'+
        '已用 '+size(plan.bytes)+'，与其他账号共用的 '+size(plan.sharedBytes)+' 将保留。\n'+
        (plan.freeBytes?'独占视频 '+size(plan.freeBytes)+' 将移入同卷回收区，需先开启回收区，不会立即释放空间。':'只移除该成员的引用，不会释放磁盘空间。')+'\n\n'+
        '将关闭该成员的自动补集、追新集、失败重试和追新季。订阅和观看记录保留，不影响其他账号的视频。';
      if(!confirm(text)){note.textContent='';return;}
      request('/api/accounts/storage/clear',{uid,token:plan.token,confirm:true},result=>{
        if(!result.ok||result.released!==0||['uid','count','bytes','freeBytes','sharedBytes'].some(k=>result[k]!==plan[k])){
          note.textContent='未能确认清理结果，请刷新列表核对';return;
        }
        request('/api/accounts',null,latest=>{
          list(latest,uid);note.textContent='已清空该成员的下载内容';
        });
      });
    });
  }
  function list(data,active){
    const bar=ui('div',null,'ac-bar'),create=button('创建账号',()=>edit(data,null,create),true);
    create.id='akCreateAccountButton';
    create.setAttribute('aria-haspopup','dialog');
    create.setAttribute('aria-controls',dialog.id);
    bar.append(ui('strong',data.members.length+' 个账号'),create);
    view(bar);
    let current;
    const names=new Set(visible(data).map(p=>p.id));
    const ordered=[...data.members].sort((a,b)=>Number(b.id===data.primaryId)-Number(a.id===data.primaryId)||
      Number(b.enabled)-Number(a.enabled)||a.id-b.id);
    for(const row of ordered){
      const block=ui('div',null,'ac-row'),info=ui('div'),admin=row.role==='admin'||row.id===data.primaryId;
      const summary=[row.id===data.primaryId?'主管理员':roles[row.role]];
      if(!row.enabled)summary.push('已停用');
      if(!admin)summary.push(row.platforms.filter(id=>names.has(id)).length+' 个可见平台');
      if(row.passwordSuggested)summary.push('建议修改密码');
      info.append(ui('strong',row.username),ui('p',summary.join(' · '),'hint'));
      block.append(info);panel.append(block);
      if(scope==='u'+data.primaryId&&!admin&&['member','child'].includes(row.role)&&globalThis.aikanViewing){
        const watch=button('观看统计',()=>{
          if(valid(epoch)&&watch.isConnected)globalThis.aikanViewing.member(row,watch);
        });
        watch.classList.add('ac-viewing');
        watch.setAttribute('aria-label','查看 '+row.username+' 的观看统计与限额');
        watch.setAttribute('aria-haspopup','dialog');
        watch.setAttribute('aria-controls','akViewingDialog');
        block.append(watch);
      }
      if(scope==='u'+data.primaryId&&!admin&&validSpace(row.storage)){
        const usage=row.storage;
        info.append(ui('p','已用 '+size(usage.bytes)+(usage.sharedBytes?' · 其中共用 '+size(usage.sharedBytes):''),'hint ac-usage'));
        const clear=button('清空下载',()=>clearMember(data,row));
        clear.setAttribute('aria-label','清空 '+row.username+' 的下载内容');
        clear.classList.add('ac-clear');
        clear.disabled=usage.bytes===0;
        block.append(clear);
      }
      if(admin)continue;
      const manage=button('编辑',()=>edit(data,row));
      manage.setAttribute('aria-label','编辑 '+row.username);
      if(row.id===active)current=manage;
      block.append(manage);
      if(row.role==='child'&&row.enabled){
        const actions=ui('div',null,'ac-actions ac-child-actions');
        const pending=scope==='u'+data.primaryId&&Array.isArray(data.childRequests)?
          data.childRequests.filter(t=>t.uid===row.id):[];
        if(pending.length){
          info.querySelector('strong').after(ui('span',pending.length+' 条待审','ac-pending'));
          const review=button('查看申请',()=>request('/api/family',null,family=>reviewChild(data,row,family,pending)));
          review.classList.add('ac-review');actions.append(review);
        }
        childActions(data,row,actions);
        block.append(actions);
      }
    }
    if(active)focus(current||create);
  }
  function title(text,back){
    const bar=ui('div',null,'ac-bar');
    bar.append(ui('strong',text),button('返回列表',back));
    return bar;
  }
  function childActions(data,row,tools){
    if(row.enabled)tools.append(button('进入儿童档案',()=>{
      if(confirm('进入「'+row.username+'」的儿童档案？当前管理员将退出，返回管理需重新登录。'))
        request('/api/family/child',{uid:row.id,revision:data.revision},enter);
    }));
    tools.append(button('核准短剧',()=>request('/api/family',null,family=>approve(data,row,family))));
  }
  function edit(data,row,trigger){
    const back=()=>row?list(data,row.id):dialog.close(),form=ui('form'),name=input('text'),pass=input('password');
    const fixed=row&&['member','child'].includes(row.role),accounts=ui('div',null,'ac-fields');
    const role=fixed?null:ui('select',null,'select');
    if(role){
      if(row)role.append(new Option('选择新角色',''));
      role.required=true;
      role.append(new Option('成员','member'),new Option('儿童','child'));
    }
    const accountType=()=>fixed?row.role:role.value;
    if(!row)accounts.append(field('账号名',name),field('初始密码',pass));
    const kind=fixed?ui('p',null,'ac-kind'):field('角色',role);
    if(fixed){
      kind.tabIndex=-1;
      kind.append(ui('span','账号类型'),ui('strong',roles[row.role]));
    }
    const hint=ui('p',null,'hint');
    const grants=checks('额外权限',Object.entries(permissions),row?.grants);
    const download=grants.querySelector('[value=download]');
    const needsDownload=dependents.map(key=>grants.querySelector('[value='+key+']'));
    const clearRelated=()=>{for(const el of needsDownload)el.checked=false;};
    // 旧账号可能只登记订阅。打开表单时不扩大授权，仅在主动勾选后联动。
    if(!download.checked)clearRelated();
    grants.onchange=({target})=>{
      if(target===download&&!download.checked)clearRelated();
      else if(target.checked&&needsDownload.includes(target))download.checked=true;
    };
    const choices=visible(data),sources=checks('可看平台',choices.map(p=>[p.id,p.name]),row?.platforms);
    const submit=button(row?'保存授权':'创建账号',null,true),cancel=button('取消',back);
    if(row){
      accounts.append(kind);
      form.append(accounts,hint);
    }else{
      const description=ui('div',null,'ac-role');
      description.append(kind,hint);
      form.append(accounts,description);
    }
    grants.append(ui('p','勾选订阅、任务或文件管理会同时开启下载。取消下载时，这三项也会取消。','hint'));
    form.append(sources,grants);
    const display=()=>{
      const type=accountType(),child=type==='child';
      hint.textContent=child?'只可观看已核准的本地季，新增季需单独核准。':type?
        '成员可观看、保存个人记录、创建片单和电视账号。'+(row?'自动下载需要同时授权个人订阅和下载。':''):
        '旧受限档案需先选择新角色。';
      grants.hidden=type!=='member';
      sources.hidden=submit.disabled=!type;
      for(const el of sources.querySelectorAll('input')){
        el.disabled=child&&choices.find(p=>p.id===el.value).adult===true;
        el.parentElement.hidden=el.disabled;
      }
    };
    if(role)role.onchange=display;
    display();
    form.onsubmit=e=>{
      e.preventDefault();
      const type=accountType();
      if(!type||submit.disabled||submit.type!=='submit'||!row&&!dialog.open)return;
      if(row){
        const warning=!download.checked&&row.grants.some(k=>dependents.includes(k))?'未开启下载，订阅、任务和文件管理权限将一起关闭。':'';
        if(!confirm('保存「'+row.username+'」的授权并退出其已登录设备？'+warning))return;
      }
      const payload={role:type,grants:grants.hidden?[]:checked(grants),platforms:checked(sources),
        ...(row?{action:'update',uid:row.id}:{action:'create',username:name.value.trim(),password:pass.value})};
      pass.value='';save(data,payload);
    };
    if(!row){
      name.title=name.placeholder;
      name.placeholder='3–20 位中文、字母、数字或 _';
      note.textContent='';
      const draft=creator.show({trigger,form,submit,cancel,first:name});
      draft.fields={USER_EXISTS:name,BAD_INPUT:pass,RATE_LIMITED:pass};
      return;
    }
    const foot=ui('div',null,'ac-actions');
    foot.append(submit,cancel);form.append(foot);
    view(title(row.username,back),form);
    const tools=ui('div',null,'ac-actions ac-tools');
    if(row.role==='child')childActions(data,row,tools);
    tools.append(button('重设密码',()=>resetPassword(data,row)),button(row.enabled?'停用账号':'启用账号',()=>{
      if(row.enabled&&!confirm('停用「'+row.username+'」并退出其已登录设备？账号资料会保留。'))return;
      save(data,{action:row.enabled?'disable':'enable',uid:row.id});
    }));
    panel.append(tools);
    focus(role||kind);
  }
  function resetPassword(data,row){
    const form=ui('form'),pass=input('password'),bar=ui('div',null,'ac-actions');
    bar.append(button('确认重设',null,true),button('取消',()=>edit(data,row)));
    form.append(field('新密码',pass),bar);
    form.onsubmit=e=>{
      e.preventDefault();
      if(!confirm('重设「'+row.username+'」的密码并退出其已登录设备？'))return;
      const password=pass.value;pass.value='';save(data,{action:'reset',uid:row.id,password});
    };
    view(title('重设密码 · '+row.username,()=>list(data,row.id)),form);
    focus(pass);
  }
  function childLibrary(data,row,family){
    const sources=new Map(visible(data).filter(p=>!p.adult&&row.platforms.includes(p.id)).map(p=>[p.id,p.name]));
    return {sources,items:family.library.filter(t=>!t.adult&&sources.has(t.source))};
  }
  function reviewChild(data,row,family,pending){
    const seq=epoch;
    if(!valid(seq)||scope!=='u'+data.primaryId||!row.enabled||row.role!=='child')return;
    if(family.revision!==data.revision)return reload();
    const {sources,items}=childLibrary(data,row,family);
    const heading=title(row.username+' · 观看申请',()=>list(data,row.id));
    view(heading,ui('p','从孩子可看的平台中选择对应的本地季。批准后仅开放这一季。','hint'));
    for(const item of pending){
      const card=ui('section',null,'ac-child-request'),head=ui('div',null,'ac-request-title');
      const label='《'+item.title+'》第 '+item.season+' 季';
      head.append(ui('strong',label));
      if(Number.isSafeInteger(item.at)&&item.at>0)head.append(ui('time',new Date(item.at).toLocaleString('zh-CN',
        {timeZone:'Asia/Shanghai',year:'numeric',month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'})));
      const candidates=items.filter(t=>t.season===item.season&&t.groupId&&t.seriesId);
      const choice=ui('select',null,'select'),target=ui('p',null,'hint ac-target');
      const caption=t=>sources.get(t.source)+' · 《'+t.title+'》第 '+t.season+' 季';
      choice.append(new Option(candidates.length?'请选择对应的本地季':'暂无可核准的同季内容',''));
      candidates.forEach((t,i)=>choice.append(new Option(caption(t),String(i))));
      choice.disabled=!candidates.length;
      const decide=action=>{
        if(!valid(seq)||!card.isConnected||panel.hasAttribute('inert')||item.uid!==row.id)return;
        const payload={id:item.id,uid:row.id,revision:data.revision,action};
        const approve=action==='approve',t=candidates[choice.value];
        if(approve&&!t)return;
        const text='「'+row.username+'」申请观看'+label+'。\n\n'+
          (approve?'确认批准观看以下本地季？\n'+caption(t):'确认拒绝这条申请？');
        if(!confirm(text))return;
        if(approve)Object.assign(payload,{source:t.source,seriesId:t.seriesId,groupId:t.groupId});
        request('/api/accounts/requests',payload,()=>{
          view();
          request('/api/accounts',null,current=>{
            list(current,row.id);note.textContent=approve?'已批准观看申请':'已拒绝观看申请';
          });
        });
      };
      const controls=ui('div',null,'ac-actions'),yes=button('批准',()=>decide('approve'),true);
      controls.append(button('拒绝',()=>decide('reject')),yes);
      choice.onchange=()=>{
        const t=candidates[choice.value];
        yes.disabled=!t;
        target.textContent=t?caption(t):'';
      };
      choice.onchange();
      card.append(head,field('核准的本地分季',choice),controls,target);
      panel.append(card);
    }
    focus(heading.lastChild);
  }
  function approve(data,row,family,previous=''){
    if(family.revision!==data.revision){note.textContent='账号资料有变动，正在重新读取';return reload();}
    const {sources,items}=childLibrary(data,row,family);
    const back=()=>list(data,row.id);
    const choice=ui('select',null,'select'),hint=ui('p',null,'hint');
    for(const [i,t] of items.entries()){
      const opt=new Option(t.title+' · 第 '+t.season+' 季 · '+sources.get(t.source),String(i));
      if(t.source+'|'+t.seriesId===previous)opt.selected=true;
      choice.append(opt);
    }
    const book=()=>items[choice.selectedIndex];
    const approved=uid=>family.approved.some(t=>t.uid===uid&&t.source===book()?.source&&t.seriesId===book()?.seriesId);
    const submit=button('',()=>{
      const t=book();
      if(!t)return;
      request('/api/family',{action:'approval',uid:row.id,source:t.source,seriesId:t.seriesId,
        value:!approved(row.id),revision:family.revision},r=>{
        approve({...data,revision:r.revision},row,r,t.source+'|'+t.seriesId);
        note.textContent='核准范围已更新';
      });
    },true);
    const controls=ui('div',null,'ac-actions');
    controls.append(submit,button('返回编辑',()=>edit(data,row)));
    const sync=()=>{
      const none=!book();
      choice.disabled=none;
      submit.textContent=approved(row.id)?'撤销核准':'核准观看';
      submit.disabled=none;
      hint.textContent=none?'没有可核准的本地季，请检查平台授权。':'观看范围按本地季核准，新季需另行选择。';
    };
    choice.onchange=sync;sync();
    view(title(row.username+' · 核准短剧',back),field('本地分季',choice),hint,controls);
    focus(choice.disabled?controls.lastChild:choice);
  }
  return {show,reset,toggle:open};
};
