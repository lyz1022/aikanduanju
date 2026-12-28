// 预览与确认均在原文件管理面板完成，站点口令只随本次开关请求发送。
window.openAikanEpisodeNfo=function({deps,panel,current,message,button,el,note,valid,adult,season}){
  const viewer=deps.viewer?.(),family=window.aikanFamily?.enabled();
  const scope={source:season.source,seriesId:season.seriesId,adult};
  const box=(...nodes)=>el('div','ak-ep-nfo',...nodes);
  const row=(...nodes)=>el('div','ak-ep-row',...nodes);
  let waiting=false,stamp;
  function page(title,node){
    panel(title,node);stamp=current();
    const first=node.querySelector('h3,button,input');
    if(first?.tagName==='H3')first.tabIndex=-1;
    first?.focus({preventScroll:true});
  }
  const visible=()=>valid()&&current()===stamp&&deps.viewer?.()===viewer;
  async function run(op,body,render,owner){
    if(waiting||!visible())return;
    const view=stamp;waiting=true;message('正在核对…');
    try{
      const result=await deps.postJson('/api/offline/episodenfo'+op,{...scope,...body},{
        timeoutMs:900000,redirect:'error',referrerPolicy:'origin',
        ...(owner&&{headers:{'Content-Type':'application/json','X-Owner-Token':owner}})});
      if(!visible()||view!==stamp)return;
      message('');waiting=false;render(result);
    }catch(error){
      if(visible()&&view===stamp)message(error.message||'资料暂时无法核对，请稍后重试');
    }finally{waiting=false;}
  }
  function policy(enable){
    const input=!family&&el('input');
    if(input){input.type='password';input.autocomplete='off';input.placeholder='站点 Token';}
    function save(){
      const token=input&&input.value.trim();
      if(input){
        input.value='';
        if(!token){input.focus();message('请核验站点所有者');return;}
      }
      run('policy',{enabled:enable,confirm:true},r=>open(r.message),token);
    }
    page('自动生成分集 NFO',box(el('h3','',enable?'开启全站分集 NFO 自动生成与补齐':'停止自动生成与巡检补齐'),
      note(enable?'新下载逐集生成，每 6 小时按季检查已有视频。只为目录、分集身份和原片都核实通过的缺失项补写，不覆盖已有文件。':
        '关闭后全站停止自动生成和巡检补齐。已有文件保持原样，仍可在文件管理中手动补齐。'),
      enable&&note('需同时开启媒体库原有的 NFO 设置。跳过已占用的名称、未核实集号、合并视频和替代版本。'),
      input&&el('label','','核验站点所有者',input),
      row(button('返回预览',()=>open(),'of-link'),button(enable?'确认开启':'确认关闭',save,'btn'))));
  }
  function draw(data,notice){
    const count=data.files.length;
    const node=box(notice&&el('strong','ak-ep-success',notice),
      el('h3','',data.title+' · 第 '+data.season+' 季'),
      row(el('strong','','待生成 '+count+' 份'),note('已占用 '+data.existing+' 个名称')),
      note('每集生成与原片同名的 NFO，沿用本地档案。只补缺失文件，保留已有内容。'));
    const skipped=[[data.uncertain,'集身份待核'],[data.alternate,'份替代版本'],[data.unavailable,'份无独立原片']]
      .filter(([n])=>n).map(([n,label])=>n+' '+label);
    if(skipped.length)node.append(note('本次跳过 '+skipped.join(' · ')));
    if(count){
      const names=el('div','ak-ep-list');
      for(const f of data.files)names.append(el('div','',f.name));
      node.append(el('details','',el('summary','','文件清单 · '+count+' 份'),names),
        el('details','',el('summary','','预览内容'),el('pre','',data.sample)),
        row(button('确认生成 '+count+' 份',()=>run('apply',{token:data.token},r=>open(r.message)),'btn')));
    }
    if(!family||window.aikanFamily?.can('admin'))node.append(
      el('div','ak-ep-row ak-ep-rule',el('div','',el('strong','','自动生成分集 NFO'),note('新下载逐集生成，每 6 小时检查已有视频')),
        button(data.enabled?'关闭自动生成':'开启自动生成',()=>policy(!data.enabled))));
    page('分集 NFO',node);
  }
  function open(notice=''){
    page('分集 NFO',box(note('正在核对本季分集与文件…')));
    run('preview',{},r=>draw(r,notice));
  }
  open();
};
