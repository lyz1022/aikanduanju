// 复用本地观看的文件面板。版本主次只影响本地播放，用户必须逐项确认。
window.openAikanVersions=function({deps,panel,current,message,bytes,button,el,note,valid,adult,onChange,season}){
  const viewer=deps.viewer?.(),family=window.aikanFamily?.enabled();
  const scope=season?{source:season.source,seriesId:season.seriesId}:{scan:true};
  const actions={link:'关联版本',unlink:'撤销关联',ignore:'忽略',undo:'撤销忽略',primary:'切换主版本',fetch:'下载候选'};
  const kinds={link:'同一文件',copy:'相同副本',cross:'跨平台同名',conflict:'身份待核',episode:'同集版本',offer:'更高画质'};
  const advice={
    link:'只登记关联。播放仍使用原版本，不改文件名或顺序。',
    unlink:'仅撤销关联。保留当前主版本与所有文件。',
    primary:'切换将影响所有账号。本集进度与其他版本保留。系统无法仅凭分辨率判断画面是否放大，请核对所选版本。',
    fetch:'将新版本加入下载任务并核对音轨、画质与时长。保留原片，完成后需手动切换。',
    ignore:'该组会保留在检测结果中，可随时撤销。忽略后不再自动获取对应候选。',
    undo:'重新显示该组操作，按已授权的本季规则检查候选。'
  };
  const box=(...children)=>el('div','ak-versions',...children);
  const row=(...children)=>el('div','ak-ver-actions',...children);
  const title=season?'版本管理':'重复检测';
  let state,waiting=false,stamp;
  function page(label,content){
    panel(label,content);stamp=current();
    const first=content.querySelector('h3,button,input');
    if(first?.tagName==='H3')first.tabIndex=-1;
    first?.focus({preventScroll:true});
  }
  const visible=()=>valid()&&current()===stamp&&deps.viewer?.()===viewer;
  async function run(action,body,render,owner){
    if(waiting||!visible())return;
    const view=stamp;
    waiting=true;message('正在核对…');
    try{
      const result=await deps.postJson('/api/offline/version'+action,{...scope,...body,adult},{
        timeoutMs:900000,redirect:'error',referrerPolicy:'origin',
        ...(owner&&{headers:{'Content-Type':'application/json','X-Owner-Token':owner}})});
      if(view!==stamp||!visible())return;
      waiting=false;message('');render(result);
    }catch(error){
      if(view===stamp&&visible())message(error.message||'暂时无法核对，请稍后再试');
    }finally{waiting=false;}
  }
  const back=()=>button('返回列表',()=>draw(state),'of-link');
  function load(offset=0,notice=''){
    page(title,box(note(season?'正在读取本季版本…':'正在检查本地文件，核对同大小文件的内容。')));
    run('list',offset?{cursor:state.cursor,offset}:{},data=>draw(data,notice));
  }
  function policy(){
    const enable=!state.enabled;
    const input=!family&&el('input');
    if(input){input.type='password';input.autocomplete='off';input.placeholder='站点 Token';}
    function apply(){
      const token=input&&input.value.trim();
      if(input){
        input.value='';
        if(!token){input.focus();message('请核验站点所有者');return;}
      }
      run('policy',{enabled:enable,confirm:true},result=>load(0,result.message),token);
    }
    page('本季自动获取',box(el('h3','',(season.seriesName||season.title)+' · 第 '+season.season+' 季'),
      note(enable?'每天检查可用画质，符合条件时自动下载到本地，占用额外磁盘空间。已排除或待核对顺序的分集会跳过。':
        '停止本季新增的自动获取授权。现有文件和已核验的版本继续保留。'),
      note('只把新片作为候选，保留原片。切换主版本需另行确认。'),
      state.legacy&&note('原有自动升级开关仍已开启，请在离线设置中单独调整。'),
      input&&el('label','ak-ver-password','核验站点所有者',input),
      row(back(),button(enable?'授权本季自动获取':'确认停止自动获取',apply,'btn'))));
  }
  function videoSpec(video){
    const labels={vvc:'H.266',hevc:'H.265',h264:'H.264'};
    return [labels[video.codec]||video.codec?.toUpperCase(),video.fps>0&&Number(video.fps.toFixed(3))+' 帧/秒',
      video.bitrate>0&&Number((video.bitrate/1000).toFixed(2))+' kbps'].filter(Boolean).join(' · ');
  }
  function comparison(variant){
    return el('div','ak-ver-file',el('strong','','待比较片源'),
      note(variant.width+' × '+variant.height+' · '+videoSpec(variant)+' · '+bytes(variant.size)),
      variant.codec==='vvc'&&note('下载后会转为 H.264，文件大小和码率会变化。'));
  }
  function file(f,action,target){
    const m=f.media;
    const source=f.source==='external'?'未登记文件':deps.sourceLabel?.(f.source)||f.source;
    const name=[source,f.season?'第 '+f.season+' 季':'',f.number?'第 '+f.number+' 集':''].filter(Boolean).join(' · ');
    const names=new Map([['zho','中文'],['chi','中文'],['zh','中文'],['eng','英语'],['jpn','日语'],['kor','韩语']]);
    const audio=(m.tracks||[]).map(a=>(a.type==='audio'?a.codec.toUpperCase()+' '+a.channels+' 声道':'字幕')+
      (a.language&&a.language!=='und'?' '+(names.get(a.language)||a.language):'')).join(' · ');
    const spec=m.ok?[m.width+' × '+m.height,m.duration.toFixed(1)+' 秒',bytes(f.bytes)].join(' · '):'文件待核对';
    const label=target?'即将选用':f.primary?'当前主版本':'';
    return el('div','ak-ver-file',el('div','ak-ver-ident',el('strong','',name),
      label&&el('span','ak-ver-badge',label)),note(spec),m.ok&&m.codec&&note(videoSpec(m)),
      f.sourceVideo&&note('转码前片源 · '+videoSpec(f.sourceVideo)),m.ok&&note(audio||'未检测到音轨'),
      el('div','ak-ver-name',f.name),action&&row(action));
  }
  function prepare(g,action,target){
    run('preview',{action,target,ref:g.ref},r=>{
      function submit(){
        run('apply',{token:r.token},data=>{
          if(['primary','fetch'].includes(action))return onChange(data.message);
          load(0,data.message);
        });
      }
      page(actions[action],box(el('h3','',g.files[0].title),note(advice[action]),
        r.variant?comparison(r.variant):r.height&&note('候选档位 '+r.height+'p'),
        ...r.files.map(f=>file(f,null,f.key===target)),row(back(),button('确认'+actions[action],submit,'btn'))));
    });
  }
  function group(g){
    const label=g.ignored?'已忽略':g.linked?'已关联':g.variant?'同分辨率对比':kinds[g.kind];
    const choices=row();
    if(g.complete){
      if(g.ignored)choices.append(button('撤销忽略',()=>prepare(g,'undo')));
      else{
        if(g.kind==='offer'&&state.canDownload)choices.append(button('下载候选',()=>prepare(g,'fetch'),'btn'));
        if(g.eligible)choices.append(button(g.linked?'撤销关联':'确认关联',()=>prepare(g,g.linked?'unlink':'link')));
        if(!g.linked)choices.append(button('忽略',()=>prepare(g,'ignore'),'of-link'));
      }
    }
    const files=g.files.map(f=>file(f,g.linked&&!f.primary&&button('设为主版本',()=>prepare(g,'primary',f.key),'btn')));
    return el('section','ak-ver-group',el('div','ak-ver-ident',el('h3','',g.files[0].title),
      el('span','ak-ver-badge',label)),note(g.detail),g.variant?comparison(g.variant):g.target&&note('可获取 '+g.target+'p'),
      ...files,['link','copy'].includes(g.kind)&&note('可释放 '+bytes(g.releasable)),choices);
  }
  function draw(data,notice=''){
    state=data;
    const c=box();
    if(notice)c.append(el('p','ak-ver-badge',notice));
    if(!season)c.append(note('共 '+data.total+' 组 · 独立重复文件最多可释放 '+bytes(data.releasable)+
      (data.skipped?' · 跳过 '+data.skipped+' 项':'')));
    if(data.capable)c.append(el('div','ak-ver-ident',el('div','',el('strong','','画质候选'),
      note(data.enabled||data.legacy?'仅自动获取更高分辨率的候选，同分辨率版本需手动确认':'默认只建议，不自动下载')),
      (!family||window.aikanFamily?.can('admin'))&&button(data.enabled?'停止自动获取':'自动获取',policy)));
    if(!data.groups.length)c.append(note(season?'暂无其他版本。可在文件管理中检查本季画质。':'未检测到重复文件或同名候选。'));
    c.append(...data.groups.map(group));
    if(data.total>6)c.append(row(data.offset>0&&button('上一页',()=>load(data.offset-6)),
      note((data.offset+1)+'–'+(data.offset+data.groups.length)+' / '+data.total),
      data.offset+6<data.total&&button('下一页',()=>load(data.offset+6))));
    page(title,c);
  }
  load();
};

// 只由本季「查缺补集」手动进入，独立于画质候选、自动获取和已有关联的主版本管理。
window.openAikanSourceCheck=function({deps,panel,current,bytes,button,el,note,valid,adult,season,label,closePanel}){
  const viewer=deps.viewer?.(),scope={source:season.source,seriesId:season.seriesId,adult};
  const box=(...children)=>el('div','ak-versions ak-source-check',...children);
  const row=(...children)=>el('div','ak-ver-actions',...children);
  let stamp;
  const visible=()=>valid()&&current()===stamp&&deps.viewer?.()===viewer;
  function page(name,content){
    panel(name,content);stamp=current();
    const heading=content.querySelector('h3');
    heading.tabIndex=-1;
    heading.focus({preventScroll:true});
  }
  const episode=item=>'第 '+item.number+' 集';
  const caption=()=>el('h3','',label);
  // 检查由服务端按整季执行。关闭只停止查询，主动取消才会中止这次检查。
  function checkSource(refresh=false){
    let job,timer,pending=false,disposed=false;
    const status=note(refresh?'正在重新核对分集时长和文件大小…':'正在读取本季检查进度…');
    status.setAttribute('role','status');
    const progress=el('progress','ak-ver-progress');
    progress.setAttribute('aria-label','片源检查进度');
    const cancel=button('取消检查',()=>poll('cancel'));
    cancel.disabled=true;
    const controls=row(cancel);
    page('检查本季片源',box(caption(),status,progress,note('关闭后仍会继续检查。再次点击「检查本季片源」可查看进度。'),controls));
    const dialog=controls.closest('dialog');
    const dispose=event=>{
      if(event?.type==='close'&&dialog.open)return;
      if(event?.persisted)return;
      dialog.removeEventListener('close',dispose);
      window.removeEventListener('pagehide',dispose);
      disposed=true;
      clearTimeout(timer);
      document.removeEventListener('visibilitychange',resume);
    };
    stamp.dispose=dispose;
    dialog.addEventListener('close',dispose);
    window.addEventListener('pagehide',dispose);
    function resume(){
      clearTimeout(timer);
      if(!document.hidden&&!pending)poll(job?'status':'check');
    }
    async function poll(action){
      if(pending||disposed||!visible()||document.hidden)return;
      clearTimeout(timer);
      pending=true;
      cancel.disabled=true;
      try{
        const data=await deps.postJson('/api/offline/version'+action,
          {...scope,...(job?{job}:refresh?{refresh:true}:{resume:true})},
          {timeoutMs:30000,redirect:'error',referrerPolicy:'origin'});
        if(disposed||!visible())return;
        if(data.error)throw Error(data.error);
        if(action==='cancel')return page('检查本季片源',box(caption(),note('已取消检查，本地文件未改动。'),row(button('完成',closePanel))));
        if(job&&data.job!==job)throw Error('本次检查已失效，请重新检查。');
        if(data.done)return results(data);
        if(!data.job)throw Error('未能确认本次检查，请重新检查。');
        job=data.job;
        const checked=data.checked||0;
        status.textContent='已核对 '+checked+(data.total?' / '+data.total:'')+' 集';
        if(data.total>0){progress.max=data.total;progress.value=checked;}
        cancel.disabled=false;
        if(!document.hidden)timer=setTimeout(()=>poll('status'),1800);
      }catch(error){
        if(disposed||!visible())return;
        page('检查本季片源',box(caption(),note(error.message||'暂时无法获取结果，请稍后再试。'),
          row(button('重新检查',()=>checkSource(true)))));
      }finally{pending=false;}
    }
    document.addEventListener('visibilitychange',resume);
    resume();
  }
  function durationText(seconds){
    const ticks=Math.round(seconds*100);
    const two=n=>String(n).padStart(2,'0');
    return Math.floor(ticks/6000)+':'+two(Math.floor(ticks/100)%60)+'.'+two(ticks%100);
  }
  function comparison(item){
    const cell=value=>el('span','',value);
    function values(name,m){
      const duration=Number.isFinite(m?.duration)&&m.duration>0?durationText(m.duration):'—';
      const size=Number.isFinite(m?.bytes)&&m.bytes>0?bytes(m.bytes):'—';
      return [cell(name),cell(duration),cell(size)];
    }
    return el('div','ak-ver-spec',cell(''),cell('时长'),cell('文件大小'),
      ...values('本地',item.local),...values('线上',item.remote));
  }
  function results(data){
    const items=data.items||[],selection=new Set(),limit=20;
    let submitting=false,readOnly=data.readOnly||'';
    const deadline=Number.isFinite(data.confirmRemainingMs)?Date.now()+data.confirmRemainingMs:Infinity;
    const choose=item=>!readOnly&&['changed','uncertain'].includes(item.state)&&typeof item.ref==='string'&&!!item.ref;
    const completed=Number.isFinite(data.completedAt)?new Date(data.completedAt):null;
    const two=n=>String(n).padStart(2,'0');
    const finished=completed?(completed.getMonth()+1)+'月'+completed.getDate()+'日 '+
      two(completed.getHours())+':'+two(completed.getMinutes())+' 检查完成':'检查完成';
    const header=()=>el('div','ak-ver-ident',note(finished),button('重新检查',()=>checkSource(true),'of-link'));
    const summary=data.checked?['已查 '+data.checked+' 集',(data.unchanged||0)+' 集未见明显变化',
      items.length&&items.length+' 集待核对'].filter(Boolean).join(' · '):'暂无可对比的本地分集。';
    const rule=()=>data.checked&&note('时长差 ≥ 1 秒，或同档大小比本地增减 ≥ 50%');
    function show(offset=0){
      if(!items.length)return page('检查本季片源',box(caption(),header(),note(summary),rule(),row(button('完成',closePanel))));
      if(!readOnly&&Date.now()>=deadline){
        readOnly='确认已过期。请重新检查后再选择替换。';
        selection.clear();
      }
      const submit=button('确认替换',replace,'btn');
      const count=el('span','ak-ver-selected');count.setAttribute('role','status');
      const caution=el('p','of-note');
      function update(){
        const chosen=items.filter(item=>selection.has(item.ref));
        count.textContent=chosen.length?'已选第 '+chosen.map(i=>i.number).join('、')+' 集':'尚未选择分集';
        submit.textContent=chosen.length?'确认替换 '+chosen.length+' 集':'确认替换';
        submit.disabled=!chosen.length;
        caution.textContent=(chosen.some(i=>i.state==='uncertain')?'大小变化不一定代表内容有变。':'')+
          '校验成功后只保留新版，失败时原片不变。';
      }
      const list=el('div','ak-ver-changes');
      for(const item of items.slice(offset,offset+limit)){
        const pick=choose(item);
        const tag=item.state==='changed'?'时长变化':item.state==='uncertain'?'大小变化 · 待确认':'暂不可用';
        const input=pick&&el('input');
        if(pick){
          input.type='checkbox';input.checked=selection.has(item.ref);
          input.setAttribute('aria-label','选择'+episode(item));
          input.onchange=()=>{
            if(input.checked)selection.add(item.ref);else selection.delete(item.ref);
            update();
          };
        }
        const head=el('div','ak-ver-ident',el('strong','',episode(item)),el('span',pick?'ak-ver-badge':'of-muted',tag));
        list.append(el(pick?'label':'section','ak-ver-change',input,el('div','',head,
          !pick&&item.message&&note(item.message),(item.local||item.remote)&&comparison(item))));
      }
      const pages=items.length>limit&&row(offset>0&&button('上一页',()=>show(offset-limit)),
        note((offset+1)+'–'+Math.min(items.length,offset+limit)+' / '+items.length),
        offset+limit<items.length&&button('下一页',()=>show(offset+limit)));
      update();
      const selectable=items.some(choose);
      const controls=selectable?el('div','ak-ver-submit',caution,el('div','ak-ver-ident',count,submit)):row(button('完成',closePanel));
      page('检查本季片源',box(caption(),header(),note(summary),readOnly&&note(readOnly),rule(),list,pages,controls));
      if(selectable&&Number.isFinite(deadline)){
        const updateExpiry=()=>{if(!submitting&&visible()&&Date.now()>=deadline)show(offset);};
        const timer=setTimeout(updateExpiry,Math.max(0,deadline-Date.now())+10);
        document.addEventListener('visibilitychange',updateExpiry);
        stamp.dispose=()=>{clearTimeout(timer);document.removeEventListener('visibilitychange',updateExpiry);};
      }
    }
    async function replace(){
      if(submitting||!visible()||!selection.size)return;
      if(Date.now()>=deadline)return show();
      const refs=items.filter(item=>choose(item)&&selection.has(item.ref)).map(item=>item.ref);
      if(!refs.length||refs.length!==selection.size)return;
      submitting=true;
      page('正在提交替换',box(caption(),note('正在核对所选 '+refs.length+' 集…')));
      const tasks=()=>{closePanel();deps.openDownloads();};
      const showResult=(title,text)=>page(title,box(caption(),note(text),
        row(button('完成',closePanel,'of-link'),button('查看下载任务',tasks,'btn'))));
      try{
        const result=await deps.postJson('/api/offline/versionfetch',{...scope,refs,confirm:true},
          {timeoutMs:900000,redirect:'error',referrerPolicy:'origin'});
        if(!visible())return;
        if(!result.ok)throw Error(result.message||'未能提交替换。');
        showResult('已提交替换','已提交所选 '+refs.length+' 集，可在「下载任务」查看进度。');
      }catch(error){
        if(visible())showResult('请核对下载任务',error.code==='TIMEOUT'||error.code==='NETWORK'?
          '暂时无法确认提交结果，请先查看下载任务，避免重复提交。':error.message||'未能提交替换。');
      }
    }
    show();
  }
  checkSource();
};
