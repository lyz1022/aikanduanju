// 进入设置页不探测设备。明确点击检测或保存时，才允许服务端对合成短片做试转。
window.setupTranscodeSettings=function({$,api,postJson,allowed}){
  if(!allowed())return;
  const path='/api/admin/transcode-settings',dialog=$('transcodeDialog'),form=$('transcodeForm');
  const open=$('btnTranscodeSettings'),mode=$('transcodeMode'),hevc=$('transcodeHevc');
  const save=$('transcodeSave'),probe=$('transcodeProbe'),retry=$('transcodeRetry'),status=$('transcodeStatus');
  const encoders={auto:'自动选择',x264:'软件 x264',vaapi:'VAAPI',qsv:'QSV',pending:'待检测'};
  const decoders={vaapi:'VAAPI',qsv:'QSV',software:'软件',pending:'待检测'};
  const formats={h264_8:'H.264 8 位',hevc_8:'HEVC 8 位',hevc_10:'HEVC 10 位',vvc:'VVC'};
  const details=$('transcodeCapabilities'),preview=$('transcodePreview');
  let saved=null,hard=false,busy=false,version=0,pending=null;
  const canEdit=()=>saved?.hevcEnabled&&['auto','vaapi'].includes(mode.value);
  const requested=()=>canEdit()&&hard;
  // 当前任务策略、检测可用性与未保存的选择分别显示。检测本身不会切换设置。
  function routes(table,rows,enabled,testing=false){
    table.replaceChildren();
    table.hidden=!rows;
    if(!rows)return;
    const cell=(tr,label,scope,hardware)=>{
      const item=document.createElement(scope?'th':'td');
      if(scope)item.scope=scope;
      if(hardware)item.className='tc-hardware';
      item.textContent=label;
      tr.append(item);
    };
    const head=table.createTHead().insertRow(),body=table.createTBody();
    const columns=testing?['输入格式','QSV 解码','VAAPI 解码']:['输入格式','解码','H.264 编码'];
    for(const title of columns)cell(head,title,'col');
    for(const [key,label] of Object.entries(formats)){
      const data=rows[key],row=body.insertRow();
      cell(row,label,'row');
      if(!enabled&&key.startsWith('hevc')){
        cell(row,'未启用');cell(row,'—');continue;
      }
      if(testing){
        for(const kind of ['qsv','vaapi']){
          const test=data?.[kind],decodeOnly=test?.available===true&&test.transcode!==true;
          cell(row,decodeOnly?'仅解码':test?.available===true?'可用':test?.available===false?'不可用':'未检测',
            null,test?.available===true&&!decodeOnly);
        }
      }else{
        cell(row,decoders[data?.decoder]||'待检测',null,['qsv','vaapi'].includes(data?.decoder));
        cell(row,encoders[data?.encoder]||'待检测',null,['qsv','vaapi'].includes(data?.encoder));
      }
    }
  }
  function controls(){
    const ready=saved&&!busy;
    mode.disabled=probe.disabled=!ready;
    hevc.disabled=!ready||!canEdit();
    save.disabled=!ready||(mode.value===saved.mode&&requested()===(saved.hevcEnabled&&saved.hevc));
    retry.hidden=!save.hidden;
    retry.disabled=busy;
    form.setAttribute('aria-busy',String(busy));
    if(!saved)return;
    const inherit=mode.value==='inherit',deploy=saved.deployment;
    const adaptive=mode.value==='adaptive'||(inherit&&deploy.adaptive===true);
    const showPlan=adaptive&&saved.current.configured!=='adaptive';
    preview.hidden=!showPlan||!saved.capabilities?.formats;
    $('transcodeHevcChoice').hidden=adaptive;
    const decode=inherit?saved.hevcEnabled&&deploy.hevc:requested();
    hevc.setAttribute('aria-checked',String(decode));
    hevc.textContent=decode?'已开启':'已关闭';
    $('transcodeHelp').textContent={
      inherit:adaptive?'自动识别 Intel 和 AMD 显卡。按格式试转，未通过的项目使用软件处理。':'部署时指定的编码方式为 '+(encoders[deploy.encoder]||'未识别')+'。',
      adaptive:'根据格式和位深选择通过试转的硬件。无法确认位深时使用软件解码。'+
        (showPlan?(preview.hidden?'可先检测设备，保存时会再试转。':'下表为检测预览，保存后生效。'):''),
      auto:decode?'优先使用支持 HEVC 硬解的 VAAPI。':'依次尝试 QSV、VAAPI 和软件编码。',
      x264:'由 CPU 编码，适合未配置显卡的设备。',
      qsv:'使用 Intel QSV 编码。保存前会先试转。',
      vaapi:'使用 VAAPI 编码。保存前会先试转。'
    }[mode.value];
    $('transcodeHevcHint').textContent=!saved.hevcEnabled?'当前部署未启用 HEVC 转码。':adaptive?'':
      inherit?'解码跟随部署设置。选择自动编码或 VAAPI 后可单独调整。':
      !canEdit()?'HEVC 使用软件解码。需要硬解时可改选 VAAPI。':
      '开启后会验证 VAAPI 硬解能力，验证通过才保存。';
  }
  function render(data,keepDraft){
    const c=data.current,cap=data.capabilities;
    const adaptive=data.mode==='adaptive'||c.configured==='adaptive';
    $('transcodeBase').hidden=adaptive;
    routes($('transcodeActive'),adaptive&&(c.formats||{}),data.hevcEnabled);
    routes(preview,cap?.formats,data.hevcEnabled);
    routes($('transcodeTests'),cap?.formats,data.hevcEnabled,true);
    $('transcodeEncoder').textContent=encoders[c.active]||'未识别';
    $('transcodeDecoder').textContent=!data.hevcEnabled?'未启用':
      decoders[c.hevcDecoder]||'未识别';
    $('transcodeVvc').textContent=decoders[c.vvcDecoder]||'未识别';
    $('transcodeReason').textContent=c.reason||'';
    details.hidden=!cap;
    details.open=!!cap&&keepDraft;
    const list=$('transcodeResults'),issues=$('transcodeIssues'),device=cap?.device;
    list.replaceChildren();issues.replaceChildren();
    $('transcodeDevice').textContent=[device?.vendor,device?.model,device?.driver&&'驱动 '+device.driver].filter(Boolean).join(' · ');
    if(cap){
      $('transcodeChecked').textContent='设备检测 · '+new Date(cap.checkedAt).toLocaleString('zh-CN',{hour12:false});
      for(const [key,name] of [['qsv','QSV 编码'],['vaapi','VAAPI 编码'],['hevc','VAAPI HEVC 硬解']]){
        const item=cap[key],row=document.createElement('li'),state=document.createElement('span');
        state.textContent=item.available?'可用':'不可用';
        row.append(name,state);
        if(!item.available&&item.reason){
          const note=document.createElement('p');
          note.className='hint';note.textContent=item.reason;row.append(note);
        }
        list.append(row);
      }
      const failures=new Map();
      for(const [key,label] of Object.entries(formats)){
        if(!data.hevcEnabled&&key.startsWith('hevc'))continue;
        for(const kind of ['qsv','vaapi']){
          const check=cap.formats?.[key]?.[kind];
          if(!check?.reason||check.available!==false&&check.transcode!==false)continue;
          if(!failures.has(check.reason))failures.set(check.reason,[]);
          failures.get(check.reason).push(label+' '+encoders[kind]);
        }
      }
      for(const [reason,labels] of failures){
        const note=document.createElement('p');
        note.className='hint';note.textContent=labels.join('、')+' · '+reason;issues.append(note);
      }
    }
    if(!keepDraft){mode.value=data.mode;hard=data.hevc;}
    saved=data;
    $('transcodeFields').hidden=false;
  }
  function report(message,error=false){
    status.textContent=message;
    status.classList.toggle('tc-error',error);
    if(message)status.scrollIntoView({block:'nearest'});
  }
  async function request(action){
    if(!allowed()||busy||!dialog.open||$('settings').classList.contains('hidden'))return;
    const ticket=++version,current=()=>ticket===version&&dialog.open&&allowed();
    const reading=action==='read',testing=action==='probe';
    const options={cache:'no-store',redirect:'error',referrerPolicy:'origin',timeoutMs:reading?12000:75000};
    busy=true;controls();
    if(testing)probe.textContent='检测中…';
    report(reading?'正在读取设置…':testing?'':'正在验证并保存设置…');
    try{
      // 关闭弹窗不会撤销已提交的保存。重新打开时等上次提交结束，再读取真实设置。
      if(pending)await pending.catch(()=>{});
      if(!current())return;
      const task=reading?api(path,null,options):postJson(path,testing?{action}:{action,mode:mode.value,hevc:requested()},options);
      if(!reading)pending=task;
      const data=await task;
      if(!current())return;
      render(data,testing);
      if(testing){
        controls();
        (preview.hidden?details:$('transcodeHelp')).scrollIntoView({block:'start'});
      }
      report(action==='save'?'已保存，新转码任务将采用此设置。':'');
    }catch(e){
      if(!current())return;
      const uncertain=action==='save'&&(!e.status||e.status>=500);
      if(reading||uncertain){
        saved=null;save.hidden=true;$('transcodeFields').hidden=true;
      }
      report(uncertain?'尚未确认是否保存成功，请重新读取设置。':e.message||'请求失败，请稍后重试。',true);
    }finally{
      if(current()){pending=null;busy=false;probe.textContent='检测设备';controls();}
    }
  }
  $('transcodeSettings').hidden=false;
  open.onclick=()=>{
    if(dialog.open||!allowed())return;
    saved=null;busy=false;save.hidden=false;$('transcodeFields').hidden=true;
    dialog.showModal();
    request('read');
  };
  dialog.addEventListener('close',()=>{
    if(dialog.open)return;
    version++;
    if(allowed()&&!$('settings').classList.contains('hidden'))open.focus({preventScroll:true});
  });
  $('transcodeClose').onclick=$('transcodeCancel').onclick=()=>dialog.close();
  retry.onclick=()=>{save.hidden=false;request('read');};
  probe.onclick=()=>request('probe');
  mode.onchange=()=>{report('');controls();};
  hevc.onclick=()=>{hard=!hard;report('');controls();};
  form.onsubmit=e=>{e.preventDefault();if(!save.disabled)request('save');};
};
