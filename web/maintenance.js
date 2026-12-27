// 独立停服页面。不读取网页账号、Cookie 或偏好。恢复码只随同源维护请求发送。
(function(){
  'use strict';
  const $=id=>document.getElementById(id),key='ak_maintenance_code',dialog=$('confirmDialog');
  const date=at=>new Date(at).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai',hour12:false});
  const progress={status:'正在核对恢复状态…',preview:'正在核对恢复点和所选内容，片库较大时可能需要几分钟…',apply:'正在创建检查点并恢复，请保留本页…',
    rollback:'正在回退到写入前的检查点…',review:'正在核对视频、资料与数据库…',release:'正在确认放行…',exit:'正在返回正常服务…'};
  let code='',state,plan,review,action,busy=false,restarting=false,expiry,clock;
  const output=(message,error=false)=>{
    $('status').classList.toggle('error',error);
    $('status').textContent=message;
    if(message)$('status').scrollIntoView({block:'nearest'});
  };
  function remember(value){
    code=value;
    try{if(value)sessionStorage.setItem(key,value);else sessionStorage.removeItem(key);}catch{}
  }
  function lock(value){
    busy=value;
    $('auth').setAttribute('aria-busy',String(value));
    $('workspace').setAttribute('aria-busy',String(value));
    for(const item of document.querySelectorAll('button,select,input'))item.disabled=value;
    $('preview').disabled=value||!selection();
  }
  function clearPlan(){
    clearTimeout(expiry);
    plan=null;
    $('plan').hidden=$('apply').hidden=true;
    $('preview').textContent='核对并预览';
    $('planTitle').textContent=$('planItems').textContent='';
    $('available').hidden=true;
    $('available').open=false;
    $('itemCounts').replaceChildren();
    $('reasons').replaceChildren();
  }
  function clear(){
    state=review=action=null;
    clearPlan();
    for(const radio of $('scope').querySelectorAll('input'))radio.checked=false;
    $('season').replaceChildren();
    $('customItems').replaceChildren();
    $('scopeHint').textContent=$('selected').textContent=$('explain').textContent='';
    $('receipt').replaceChildren();
    $('verified').textContent=$('point').textContent=$('pointId').textContent=$('code').value='';
    $('workspace').hidden=$('auth').hidden=$('reconnect').hidden=true;
    if(dialog.open)dialog.close();
    $('confirmText').textContent='';
  }
  function authenticate(message=''){
    clear();remember('');
    $('auth').hidden=false;
    output(message,!!message);
    $('code').focus();
  }
  function lost(message){
    clear();
    $('verifyAgain').hidden=restarting;
    $('reconnect').hidden=false;
    output(message+' 请保留恢复码和现有文件。重新检查只读取服务状态。',true);
  }
  async function request(op,payload){
    const credential=code;
    for(;;){
      const {status,data}=await send(op,payload);
      if(status!==202)return data;
      if(op!=='status'||!data.waiting){
        if(typeof data.job!=='string'||!data.job||op==='progress'&&payload.job!==data.job)throw Error();
        op='progress';payload={job:data.job};
      }
      await new Promise(done=>setTimeout(done,900));
      if(!credential||code!==credential)throw Error();
    }
  }
  async function send(op,payload){
    const response=await fetch('/api/maintenance/'+op,{
      method:'POST',mode:'same-origin',cache:'no-store',credentials:'omit',redirect:'error',
      referrerPolicy:'origin',headers:{'Content-Type':'application/json','X-Recovery-Code':code,Prefer:'respond-async'},
      body:JSON.stringify(payload)
    });
    const data=await response.json();
    if(!response.ok){
      const message=typeof data.error==='string'&&!data.error.includes(code)?data.error:'服务暂时无法处理本次请求。';
      throw Object.assign(Error(message),{status:response.status});
    }
    return {status:response.status,data};
  }
  function rows(list,items){
    list.replaceChildren();
    for(const [label,value] of items){
      const row=document.createElement('div'),name=document.createElement('dt'),number=document.createElement('dd');
      name.textContent=label;number.textContent=String(value);row.append(name,number);list.append(row);
    }
  }
  const scope=()=>$('scope').querySelector('input:checked')?.value;
  function selection(){
    if(!state||state.frozen)return;
    if(scope()==='library')return {};
    if(scope()==='season'&&$('season').value)return {taskId:$('season').value};
    if(scope()==='custom'){
      const items=[...$('customItems').querySelectorAll('[data-item]:checked')].map(n=>n.dataset.item);
      if(items.length)return {scope:'custom',items};
    }
  }
  function matches(data){
    const current=selection();
    if(!current||data.id!==state.point||data.taskId!==current.taskId||data.scope!==scope())return false;
    if(data.scope!=='custom')return true;
    return Array.isArray(data.items)&&data.items.length===current.items.length&&
      current.items.every(id=>data.items.includes(id));
  }
  function label(){
    const s=state.frozen?state:selection();
    if(!s)return '';
    if(s.scope==='custom')return '自选内容 · '+s.items.length+' 项';
    if(s.taskId||s.scope==='season')return state.choices.find(c=>c.id===s.taskId)?.label;
    return '整库';
  }
  function option(id,name,key,hint){
    const row=document.createElement('label'),input=document.createElement('input'),text=document.createElement('span');
    input.type='checkbox';input.dataset[key]=id;
    text.textContent=name;
    if(hint){
      const note=document.createElement('small');
      note.textContent=hint;text.append(note);
    }
    row.append(input,text);
    return {row,input};
  }
  function categories(groups){
    const ids=new Set();
    for(const group of groups){
      if(!group.items.length)continue;
      const box=document.createElement('div'),total=document.createElement('span');
      box.className='item-group';
      total.className='total';
      const head=option(group.id,group.label,'group');
      head.row.append(total);box.append(head.row);
      const children=group.items.map(item=>{
        if(!item.id||ids.has(item.id))throw Error();
        ids.add(item.id);
        const child=option(item.id,item.label,'item',item.hint);
        box.append(child.row);
        return child.input;
      });
      function update(){
        const n=children.filter(c=>c.checked).length;
        head.input.checked=n===children.length;
        head.input.indeterminate=n>0&&n<children.length;
        total.textContent=n+' / '+children.length;
      }
      update();
      box.onchange=event=>{
        if(event.target===head.input)for(const child of children)child.checked=head.input.checked;
        update();select();
      };
      $('customItems').append(box);
    }
  }
  const selectedItems=items=>state.categories.flatMap(g=>g.items).filter(i=>items.includes(i.id));
  const names=items=>selectedItems(items).map(i=>i.label).join('、');
  function select(){
    clearPlan();
    const mode=scope(),chosen=selection();
    $('season').hidden=mode!=='season';
    $('customItems').hidden=mode!=='custom';
    $('preview').disabled=busy||!chosen;
    $('scopeHint').textContent={
      custom:'可选整类或单项。恢复会覆盖所有账号的已选数据，未选项目保持不变。',
      season:'仅恢复所选季的档案和索引。保留订阅与观看进度。',
      library:'整库会将订阅、观看进度等回到日备时的状态。保留当前观看用时、统计和儿童申请。'
    }[mode]||'请选择需要恢复的范围。核对时不会写入文件。';
    $('selected').textContent=mode==='custom'?'已选 '+(chosen?.items.length||0)+' 项':
      chosen?'仅核对，确认后才会写入。':'';
    output('');
  }
  function render(data){
    if(!data.point||!Array.isArray(data.choices)||typeof data.frozen!=='boolean')throw Error();
    clear();state=data;
    $('point').textContent=data.at?date(data.at):'已选日备';
    $('pointId').textContent='恢复点 '+data.point.slice(6,18);
    $('ready').hidden=data.frozen;
    $('frozen').hidden=!data.frozen;
    if(!data.frozen){
      const placeholder=new Option('请选择要恢复的分季','');placeholder.disabled=true;
      $('season').append(placeholder);
      for(const c of data.choices)$('season').append(new Option(c.label,c.id));
      $('scope').querySelector('[value="custom"]').parentElement.hidden=!data.categories?.some(g=>g.items.length);
      $('scope').querySelector('[value="season"]').parentElement.hidden=!data.choices.length;
      $('season').selectedIndex=0;select();
    }else{
      const phase={
        prepared:['恢复中断','请先回退到写入前的检查点，再核验文件。'],
        'rolling-back':['回退中断','请继续回退并核验，完成前不能放行。'],
        applied:['已恢复，待核验','核验无误后可以放行。如果需要撤销本次恢复，请先回退到检查点。'],
        reverted:['已回退，待核验','请核验检查点和现有资料，再确认放行。']
      }[data.phase];
      if(!data.id||!data.checkpoint||!phase||!['season','library','custom'].includes(data.scope)||!label())throw Error();
      $('phase').textContent=phase[0];$('explain').textContent=label()+' · '+phase[1];
      if(data.scope==='custom'&&data.categories&&selectedItems(data.items).length===data.items.length)
        $('explain').textContent='已选 '+names(data.items)+'。'+phase[1];
      rows($('receipt'),[['恢复回执',data.id],['写入前检查点',data.checkpoint]]);
      $('rollback').hidden=data.phase==='reverted';
      $('rollback').textContent=data.phase==='rolling-back'?'继续回退':'回退到检查点';
      $('review').hidden=!['applied','reverted'].includes(data.phase);
      $('release').hidden=true;
    }
    $('workspace').hidden=false;
    output('');
  }
  function expired(){
    if(action==='apply'&&dialog.open)dialog.close();
    plan=null;$('apply').hidden=true;
    $('decision').textContent='预览已过期，请重新核对差异。';
  }
  function preview(data){
    if(!matches(data)||
        ![data.missing,data.changed,data.extra].every(n=>Number.isSafeInteger(n)&&n>=0))throw Error();
    clearPlan();
    $('planTitle').textContent=label()+' · 文件差异';
    if(data.scope==='custom'){
      $('planItems').textContent=names(data.items);
      if(data.counts?.length){
        const counts=selectedItems(data.items).map(item=>{
          const row=data.counts.find(r=>r.id===item.id);
          if(Number.isSafeInteger(row?.count)&&row.count>=0)return {...row,label:item.label};
        }).filter(Boolean);
        const comparable=row=>Number.isSafeInteger(row.current)&&row.current>=0;
        const compare=counts.some(comparable);
        $('countsTitle').textContent=compare?'记录和附件数量':'备份内的记录和附件数量';
        $('countHint').hidden=!compare;
        rows($('itemCounts'),counts.map(row=>[row.label,comparable(row)?
          '当前 '+row.current+' → 备份 '+row.count:row.count]));
        $('available').hidden=!counts.length;
        $('available').open=counts.length>0&&counts.length<=6;
      }
    }
    rows($('counts'),[['缺失',data.missing],['内容不同',data.changed],['额外',data.extra]]);
    $('evidence').textContent='视频 '+data.videoCount+'\u00a0个 · 异常 '+data.mediaMismatch+'\u00a0个 · 日备缺件 '+data.incomplete+'\u00a0份';
    if(data.blocked!==false){
      $('decision').textContent='当前范围无法恢复。可改选其他范围，或返回正常服务后核对。';
      for(const reason of data.reasons){
        const item=document.createElement('li');item.textContent=reason;$('reasons').append(item);
      }
    }else if(data.missing+data.changed===0){
      $('decision').textContent='没有需要补齐或替换的文件，无需恢复。';
    }else{
      if(!data.revision||!Number.isSafeInteger(data.expires))throw Error();
      plan=data;
      $('decision').textContent='写入前将自动创建检查点。请于 '+date(data.expires)+' 前确认。';
      $('apply').hidden=false;expiry=setTimeout(expired,Math.max(0,data.expires-Date.now()));
    }
    $('preview').textContent='重新核对';
    $('plan').hidden=false;
    output('');
    $('planTitle').focus({preventScroll:true});
    $('plan').scrollIntoView({block:'start'});
  }
  function verified(data){
    if(data.id!==state.id||data.phase!==state.phase||!data.verification||data.frozen!==true)throw Error();
    review=data;
    $('verified').textContent='核验通过。已核对 '+data.videoCount+' 个视频路径、恢复文件和数据库记录。';
    $('review').hidden=true;$('release').hidden=false;
    output('');
    $('release').focus();
  }
  function confirm(op){
    if(busy||dialog.open||!state)return;
    if(op==='apply'&&(!plan||!matches(plan)))return;
    const change=plan&&(plan.scope==='custom'?
      '将用这份日备覆盖所有账号的已选数据，保留未选项目、密码、权限、限时和用量。\n\n已选 '+names(plan.items)+'。\n\n':
      $('scopeHint').textContent+'\n\n')+'将补齐 '+plan.missing+' 份文件，替换 '+plan.changed+' 份文件。';
    const copy={
      apply:['确认恢复'+(state.frozen?'':' · '+label()),change+'写入前会另建检查点。保留原片，核验放行前继续停服。','确认恢复'],
      rollback:['确认回退','将撤销本次恢复，回到写入前的检查点。回退后仍需核验并放行。','确认回退'],
      release:['确认放行','核验已通过。放行后将重新启动网页、播放和后台调度，本次恢复流程结束。','确认放行'],
      exit:['返回正常服务','将关闭恢复模式并重新启动服务，不执行恢复操作。','确认返回']
    }[op];
    if(!copy)return;
    action=op;
    $('confirmTitle').textContent=copy[0];$('confirmText').textContent=copy[1];$('confirm').textContent=copy[2];
    dialog.showModal();
    $('cancel').focus();
  }
  async function check(){
    if(busy)return;
    lock(true);
    output(restarting?'正在等待正常服务启动…':'正在重新检查连接…');
    try{
      for(let i=0;i<(restarting?45:1);i++){
        const ctl=new AbortController(),timer=setTimeout(()=>ctl.abort(),3000);
        try{
          const response=await fetch('/health',{cache:'no-store',credentials:'omit',redirect:'error',signal:ctl.signal});
          const data=response.ok&&await response.json();
          if(data.ok===true&&data.maintenance!==true){
            remember('');location.replace('/');return;
          }
          if(data.maintenance===true&&!restarting){
            lock(false);
            return code?run('status'):authenticate();
          }
        }catch{}finally{clearTimeout(timer);}
        if(restarting)await new Promise(done=>setTimeout(done,2000));
      }
      lost('暂时无法确认服务是否已启动。');
      lock(false);
    }catch{lost('无法确认连接。');lock(false);}
  }
  async function run(op,payload={}){
    if(busy||!code||restarting)return;
    lock(true);
    $('elapsed').textContent='已用时 0 秒';
    $('elapsed').hidden=false;
    output(progress[op]);
    $('elapsed').scrollIntoView({block:'nearest'});
    const started=Date.now();
    clock=setInterval(()=>{
      const seconds=Math.floor((Date.now()-started)/1000);
      $('elapsed').textContent='已用时 '+(seconds>=60?Math.floor(seconds/60)+' 分 ':'')+seconds%60+' 秒';
    },1000);
    try{
      const data=await request(op,payload);
      if(op==='exit'||op==='release'){
        if(data.restarting!==true)throw Error();
        restarting=true;remember('');clear();lock(false);
        $('intro').textContent='已确认退出恢复模式。';
        return check();
      }
      if(op==='preview')preview(data);
      else if(op==='review')verified(data);
      else render(data);
      if(op==='status')remember(code);
    }catch(e){
      if(e.status===401)authenticate('恢复码无效，请核对后重新输入。');
      else lost(e.status?e.message:'尚未确认操作结果，请先核对服务状态，避免重复操作。');
    }finally{
      clearInterval(clock);$('elapsed').hidden=true;
      if(!restarting)lock(false);
    }
  }
  $('auth').onsubmit=e=>{e.preventDefault();if(!busy){
    code=$('code').value.trim();$('code').value='';
    if(code&&/^[!-~]+$/.test(code))run('status');else authenticate('请检查恢复码。');
  }};
  $('scope').onchange=()=>{
    $('season').selectedIndex=0;
    $('customItems').replaceChildren();
    if(scope()==='custom')categories(state.categories);
    select();
  };
  $('season').onchange=select;
  $('preview').onclick=()=>{
    const chosen=selection();
    if(!busy&&chosen){clearPlan();run('preview',chosen);}
  };
  $('review').onclick=()=>run('review',{id:state.id});
  $('refresh').onclick=()=>run('status');
  $('verifyAgain').onclick=()=>authenticate();
  $('check').onclick=check;
  for(const op of ['apply','release','exit','rollback'])$(op).onclick=()=>{if(!$(op).hidden)confirm(op);};
  $('cancel').onclick=()=>dialog.close();
  dialog.onclose=()=>{if(!dialog.open)action=null;};
  $('confirm').onclick=()=>{
    if(!dialog.open||busy)return;
    const op=action;
    dialog.close();action=null;
    if(op==='apply'&&plan&&matches(plan)){
      if(Date.now()>=plan.expires)return expired();
      const {revision,expires}=plan;
      clearPlan();
      run(op,{...selection(),revision,expires,confirm:true});
    }else if(op==='exit'&&!state.frozen)run(op,{confirm:true});
    else if(op==='release'&&state.frozen&&review)run(op,{id:state.id,verification:review.verification,confirm:true});
    else if(op==='rollback'&&state.frozen)run(op,{id:state.id,confirm:true});
  };
  window.addEventListener('pagehide',()=>{clearInterval(clock);clear();code='';});
  window.addEventListener('pageshow',e=>{if(e.persisted)location.reload();});
  if(!['/','/maintenance'].includes(location.pathname)){location.replace('/');return;}
  try{code=sessionStorage.getItem(key)||'';}catch{}
  if(code)run('status');else authenticate();
})();
