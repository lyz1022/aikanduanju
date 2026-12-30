// 管理者令牌只在面板存活期间保存在内存，页面切换、退出和权限变更均重新验证。
(function(root){
  'use strict';
  const date=at=>new Date(at).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai',hour12:false});
  // 在线阶段仅校验主管理员并切换服务。任何恢复写入都要在独立维护页重新预览。
  function createEntry({$,postJson,allowed,viewer,adult}){
    const dialog=$('backupEnterDialog');
    if(!dialog)return;
    const password=$('backupEnterPassword'),code=$('backupRecoveryCode'),agree=$('backupCodeSaved'),
      submit=$('backupEnterConfirm'),cancel=$('backupEnterCancel'),dismiss=$('backupEnterClose'),
      note=$('backupEnterStatus'),copy=$('backupCopyCode'),storageKey='ak_maintenance_code';
    let session,expiry;
    const current=s=>session===s&&dialog.open&&allowed()&&viewer()===s.viewer&&adult()===s.adult;
    function reset(){
      session=null;
      clearTimeout(expiry);
      password.value=code.value=note.textContent='';
      password.disabled=true;
      agree.checked=false;
    }
    function close(){
      if(dialog.open)dialog.close();
      reset();
    }
    function cancelEnter(){
      if(!session?.submitting)close();
    }
    function render(s){
      const waiting=s.step==='waiting',enter=s.step==='enter';
      $('backupEnterAuth').hidden=password.disabled=s.step!=='password';
      $('backupEnterKey').hidden=!enter;
      submit.textContent=waiting?'重新检查':enter?'确认进入':'验证密码';
      cancel.textContent=waiting?'关闭':'取消';
      submit.disabled=s.busy||enter&&!agree.checked;
      cancel.disabled=dismiss.disabled=s.submitting;
      password.readOnly=agree.disabled=copy.disabled=s.busy;
    }
    async function waitForRestart(s){
      note.textContent='正在等待恢复服务启动，请保留本页和恢复码…';
      for(let i=0;i<30&&current(s);i++){
        const ctl=new AbortController(),timer=setTimeout(()=>ctl.abort(),3000);
        try{
          const response=await fetch('/health',{cache:'no-store',credentials:'omit',redirect:'error',signal:ctl.signal});
          const state=response.ok&&await response.json();
          if(current(s)&&state.ok&&state.maintenance===true){
            location.replace('/maintenance');
            return;
          }
        }catch{}finally{clearTimeout(timer);}
        await new Promise(done=>setTimeout(done,2000));
      }
      if(!current(s))return;
      note.textContent='尚未确认服务状态。请保留恢复码，重新检查连接。检查不会再次提交进入请求。';
      s.submitting=s.busy=false;
      render(s);
    }
    function expired(s){
      clearTimeout(expiry);
      code.value='';
      agree.checked=false;
      s.step='password';
      note.textContent='进入期限已过，请重新验证密码。';
      render(s);
    }
    $('backupEnterForm').onsubmit=async e=>{
      e.preventDefault();
      const s=session;
      if(!s||!current(s)||s.busy||submit.disabled)return;
      const step=s.step;
      if(step==='enter'){
        if(!agree.checked||!code.value)return;
        if(Date.now()>=s.expires)return expired(s);
        try{
          sessionStorage.setItem(storageKey,code.value);
          if(sessionStorage.getItem(storageKey)!==code.value)throw Error();
        }catch{note.textContent='此浏览器无法暂存恢复码，尚未提交。请允许当前标签使用会话存储。';return;}
        clearTimeout(expiry);
      }
      s.busy=true;s.submitting=step!=='password';
      render(s);
      if(step==='waiting')return waitForRestart(s);
      const prepare=step==='password';
      const op=prepare?'prepare':'enter';
      const payload=prepare?{id:s.id,adult:s.adult,password:password.value}:
        {id:s.id,code:code.value,confirm:true};
      password.value='';
      note.textContent=prepare?'正在核对身份与日备…':'正在切换服务…';
      const options={cache:'no-store',referrerPolicy:'origin',redirect:'error',timeoutMs:120000};
      try{
        const data=await postJson('/api/backups/maintenance/'+op,payload,options);
        if(!current(s))return;
        if(prepare){
          if(typeof data.code!=='string'||!data.code||!Number.isSafeInteger(data.expires))throw Error();
          s.step='enter';s.expires=data.expires;code.value=data.code;note.textContent='';
          $('backupCodeExpiry').textContent='请在 '+date(data.expires)+'（北京时间）之前确认进入。';
          expiry=setTimeout(()=>{if(current(s))expired(s);},Math.max(0,s.expires-Date.now()));
        }
      }catch(err){
        if(!current(s))return;
        const refused=err.code==='BUSY'||err.status>=400&&err.status<500;
        if(prepare||refused){
          if(!prepare){
            try{sessionStorage.removeItem(storageKey);}catch{}
            s.step='password';agree.checked=false;code.value='';
          }
          note.textContent=refused?err.message:'未能确认身份和日备，请稍后重试。';
        }
        // 连接中断时服务可能已经切换，只轮询健康状态，不重复发起停服。
      }
      if(!current(s))return;
      if(!prepare&&s.step==='enter'){
        s.step='waiting';code.value='';render(s);
        return waitForRestart(s);
      }
      s.busy=s.submitting=false;
      render(s);
      (s.step==='enter'?copy:password).focus();
    };
    agree.onchange=()=>{if(session)render(session);};
    copy.onclick=async()=>{
      const s=session;
      if(!s||!current(s)||!code.value)return;
      code.select();code.setSelectionRange(0,code.value.length);
      let copied=false;
      try{
        if(navigator.clipboard){await navigator.clipboard.writeText(code.value);copied=true;}
        else copied=document.execCommand('copy');
      }catch{}
      if(current(s)&&s.step==='enter')note.textContent=copied?'已复制，请另存到安全位置。':'请长按恢复码或使用键盘复制。';
    };
    dismiss.onclick=cancel.onclick=cancelEnter;
    dialog.oncancel=e=>{if(session?.submitting)e.preventDefault();};
    dialog.onclose=()=>{if(!dialog.open)reset();};
    return {close,cancelEnter,open(point){
      if(dialog.open||!allowed())return;
      reset();
      session={id:point.id,viewer:viewer(),adult:adult(),step:'password',busy:false,submitting:false};
      $('backupEnterPoint').textContent=date(point.at)+' 的日备';
      render(session);dialog.showModal();
    }};
  }
  root.createBackupPanel=function({$,api,postJson,adult,viewer,available}){
    const section=$('backupSettings');
    if(!section)return;
    const body=$('backupBody'),toggle=$('backupOpen'),gate=$('backupAuth'),form=$('backupRules'),
      status=$('backupStatus'),list=$('backupList'),controls=$('backupControls');
    const family=()=>root.aikanFamily?.enabled()===true;
    const allowed=()=>available()&&(!family()||root.aikanFamily?.can('admin')===true);
    let proof='',generation=0,timer,reading=false,maintenanceAvailable=false;
    const canEnter=()=>maintenanceAvailable&&allowed()&&!body.hidden&&family()&&
      root.aikanSignIn?.current()&&root.aikanSignIn.profile?.primary===true;
    const entry=createEntry({$,postJson,viewer,adult,allowed:canEnter});
    function el(tag,text,cls){
      const node=document.createElement(tag);
      if(text!=null)node.textContent=text;
      if(cls)node.className=cls;
      return node;
    }
    function button(label,fn){
      const b=el('button',label,'btn ghost');
      b.type='button';b.addEventListener('click',fn);
      return b;
    }
    function busy(flag){
      reading=flag;
      for(const b of section.querySelectorAll('button:not(#backupOpen),input,select'))b.disabled=flag;
      $('backupProof').disabled=flag||gate.hidden;
    }
    function close(){
      entry?.close();
      maintenanceAvailable=false;
      ++generation;
      proof='';clearTimeout(timer);
      $('backupProof').value='';
      toggle.setAttribute('aria-expanded','false');
      toggle.textContent='管理';
      body.hidden=controls.hidden=gate.hidden=true;
      status.textContent='';
      list.replaceChildren();
      $('backupGuide').open=false;
      form.reset();
      busy(false);
      section.hidden=!allowed();
    }
    async function send(op,payload,done){
      if(reading||body.hidden||!allowed())return;
      clearTimeout(timer);
      const before=viewer(),serial=++generation,adultOn=adult();
      const current=()=>serial===generation&&before===viewer()&&adultOn===adult()&&allowed()&&!body.hidden;
      const headers={'Content-Type':'application/json'};
      if(!family())headers['X-Owner-Token']=proof;
      const options={headers,cache:'no-store',referrerPolicy:'origin',redirect:'error',timeoutMs:20000};
      status.textContent='正在核对备份状态…';
      busy(true);
      try{
        const data=await (op?postJson('/api/backups/'+op,payload,options):api('/api/backups',{},options));
        if(!current())return;
        status.textContent='';
        done(data);
      }catch(err){
        if(!current())return;
        if([401,403].includes(err.status)&&(!op||family())){
          close();
          if(!section.hidden&&!family()){
            expand();
            status.textContent='无法验证管理权限，请重新输入站点 Token。';
          }
          return;
        }
        status.textContent='暂时无法确认备份状态，请检查设置后刷新。';
      }finally{
        if(current())busy(false);
      }
    }
    function render(data){
      maintenanceAvailable=data.configured&&data.maintenanceAvailable===true&&data.policy?.enabled===true&&!data.error&&!data.busy;
      gate.hidden=true;
      controls.hidden=!data.configured;
      if(!data.configured){
        status.textContent='尚未挂载独立日备目录。请先完成部署配置。';
        return;
      }
      const p=data.policy;
      $('backupEnabled').checked=p.enabled;
      $('backupAt').value=p.at;
      $('backupLimit').value=p.limitMiB;
      $('backupKeep').value=p.keep;
      const failure=data.alert&&(
        data.spaceCause==='disk'?'上次日备时备份盘可用空间不足，请检查备份目录所在磁盘。':
        data.spaceCause==='limit'?'上次日备超过备份容量上限，请检查下方的容量设置。':
        data.spaceCause==='quota'?'上次日备时备份目录的存储配额已用尽，请检查系统配额。':'');
      status.textContent=data.error?'无法核实备份目录或恢复点，请检查挂载并保留原文件。':
        data.busy?'正在生成并验证恢复点…':failure?failure:data.overdue&&!data.points.length?'暂无通过核验的恢复点。':
        data.overdue?'最近 24 小时没有可用恢复点，请核实目录、容量和任务。':
        data.alert?'日备未通过核验，请检查容量和文件状态。':'近 24 小时已有可用恢复点。';
      list.replaceChildren();
      if(data.busy){timer=setTimeout(read,2200);return;}
      for(const point of data.points){
        const row=el('li'),group=el('div');
        group.append(el('strong',date(point.at)+' · '+(point.kind==='daily'?'日备':'变更前检查点')),
          el('p',point.version+' · '+point.files+' 份文件 · '+(point.bytes/1048576).toFixed(1)+' MiB'+
            (point.pending?' · 有待核事务':'')+(point.missing?' · 缺 '+point.missing+' 份':''),'hint'));
        row.append(group);
        if(point.kind==='daily'&&entry&&canEnter()&&!point.pending&&!point.missing){
          const enter=button('恢复',()=>entry.open(point));
          enter.setAttribute('aria-label','恢复 '+date(point.at)+' 的日备');
          enter.setAttribute('aria-haspopup','dialog');
          enter.setAttribute('aria-controls','backupEnterDialog');
          row.append(enter);
        }
        list.append(row);
      }
    }
    const read=()=>send('',null,render);
    function expand(){
      if(!allowed())return;
      section.hidden=false;body.hidden=false;
      toggle.setAttribute('aria-expanded','true');
      toggle.textContent='收起';
      if(family())read();
      else{gate.hidden=false;$('backupProof').disabled=false;$('backupProof').focus();}
    }
    gate.addEventListener('submit',e=>{
      e.preventDefault();
      proof=$('backupProof').value.trim();
      $('backupProof').value='';
      if(proof)read();
    });
    form.addEventListener('submit',e=>{
      e.preventDefault();
      send('settings',{enabled:$('backupEnabled').checked,at:$('backupAt').value,
        limitMiB:Number($('backupLimit').value),keep:Number($('backupKeep').value)},render);
    });
    toggle.addEventListener('click',()=>body.hidden?expand():close());
    $('backupRefresh').addEventListener('click',read);
    $('backupRun').addEventListener('click',()=>{
      if(!window.confirm('立即生成日备？核验通过后按保留天数轮换日备，检查点和部署冷备保持不变。'))return;
      send('run',{},()=>{
        // 当天的新日备会替换旧恢复点。读回新列表前不能提交旧的恢复点。
        list.replaceChildren();
        status.textContent='已开始备份。';timer=setTimeout(read,600);
      });
    });
    window.addEventListener('pagehide',close);
    return {close,expand,cancelEnter:()=>entry?.cancelEnter()};
  };
})(globalThis);
