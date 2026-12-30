// 来源目录、已启用平台与手动导入的来源是三份不同的集合。
// 管理界面只向服务器提交动作和本地设置，不接收或执行远程脚本。
window.createSourceHub = function ({
  $, state, page, postJson, adult, status, refresh, sourceRow, tag, makeIcon,
  renderSourceHealth, checkSourceHealth, toggleLog, use
}) {
  const modal = $('manageModal'), list = $('srcList'), legacy = $('updateAllSources');
  const filters = node('div','hub-tabs'), bulk = node('div','hub-bulk'), prompt = node('div','hub-prompt hidden');
  filters.setAttribute('role','group');
  filters.setAttribute('aria-label','筛选数据源');
  list.before(filters);
  legacy.before(bulk);
  legacy.parentNode.before(prompt);
  const modes = {
    auto:['空闲自动','有新版本时，等待播放和下载空闲后自动更新。'],
    notify:['仅通知','发现更新后发送站内通知，由你决定何时更新。'],
    manual:['手动更新','由你手动检查和应用更新。'],
    pinned:['固定版本','保留当前版本。如需更新，请先更改更新方式。']
  };
  const labels = {
    check:'检查更新', apply:'应用更新', mode:'保存更新方式', install:'安装', enable:'启用', disable:'停用',
    rollback:'回退版本', reset:'恢复内置', defaults:'恢复默认设置', configure:'保存配置', test:'测试连接'
  };
  const activity = {
    ...labels, mode:'更改更新方式', updated:'更新成功', installed:'安装成功',
    reverted:'异常自动回退', failed:'更新失败', insufficient:'样本不足'
  };
  const tabs = [['all','全部'],['available','可更新'],['insufficient','待核验'],['abnormal','异常'],['disabled','已停用']];
  let filter = 'all', expanded = '', section = 'update', draft = null;
  const writable = () => globalThis.aikanFamily?.can('admin') !== false && (state.managementEnabled || state.tokenRequired);
  const disabled = s => !!s.disabled;
  const posterDown = s => s.health?.posterProbe?.incidentOpen;
  const insufficient = s => !disabled(s) && s.probe?.status==='insufficient';
  const abnormal = s => !disabled(s) && (s.abnormal || posterDown(s) ||
    s.status!=='insufficient' && (!!s.lastError || ['failed','incompatible'].includes(s.status)));
  const available = s => s.installed && !disabled(s) && s.updateAvailable && s.compatible !== false;
  const applicable = s => available(s) && s.mode !== 'pinned' && s.status !== 'checking';
  const when = ts => ts ? new Date(ts).toLocaleString('zh-CN', {
    month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit',hour12:false
  }) : '尚未检查';
  const ver = v => v ? 'v' + String(v).replace(/^v/,'') : '未知版本';
  function node(name,cls,text) {
    const el = document.createElement(name);
    if (cls) el.className = cls;
    if (text != null) el.textContent = text;
    return el;
  }
  function button(text,fn,cls='btn ghost mini') {
    const b=node('button',cls,text);
    b.type='button';
    b.onclick=fn;
    return b;
  }
  function command(action,s,text,extra,confirm) {
    const b=button(text || labels[action], () => {
      if (confirm) ask(b,confirm,labels[action],()=>run(action,s,extra));
      else run(action,s,extra);
    });
    b.disabled=!writable() || page.busy || s?.status==='checking';
    b.dataset.action=action;
    return b;
  }
  function clearPrompt() {
    prompt.onkeydown=null;
    prompt.replaceChildren();
    prompt.classList.add('hidden');
    filters.inert=list.inert=bulk.inert=false;
  }
  function ask(from,text,label,accept) {
    status('');
    const done=()=>{clearPrompt();if (from.isConnected) from.focus({preventScroll:true});};
    const cancel=button('取消',done,'btn ghost');
    prompt.onkeydown=e=>{
      if (e.key==='Escape') {e.preventDefault();e.stopPropagation();done();}
    };
    prompt.replaceChildren(node('p','',text),cancel,button('确认'+label,()=>{done();accept();},'btn'));
    filters.inert=list.inert=bulk.inert=true;
    prompt.classList.remove('hidden');
    cancel.focus();
  }
  function reset() {
    clearPrompt();
    filter='all'; expanded=''; section='update'; draft=null;
    modal.classList.remove('has-hub');
    filters.replaceChildren(); bulk.replaceChildren();
    legacy.classList.remove('hidden');
  }
  function summary(action,s,results) {
    const failed=results.filter(r=>['failed','incompatible','error'].includes(r.status));
    if (!s) {
      const count=value=>results.filter(r=>r.status===value).length;
      const tally=action==='check' ? '发现更新 '+count('available')+' 个' : '已更新 '+count('updated')+' 个';
      status('共处理 '+results.length+' 个来源，'+tally+
        (count('waiting')?'，等待空闲 '+count('waiting')+' 个':'')+(count('skipped')?'，跳过 '+count('skipped')+' 个':'')+
        (count('insufficient')?'，样本不足 '+count('insufficient')+' 个':'')+
        (failed.length?'，异常 '+failed.length+' 个':''),failed.length>0);
      return;
    }
    const result=results.find(r=>r.id===s.id) || results[0];
    const fallback={insufficient:'可验证样本不足，本次未更改配置或版本，请稍后重试',available:'有新版本可用',waiting:'等待空闲',updated:'已更新',incompatible:'与当前应用版本不兼容',
      saved:'已保存更新方式',configure:'已保存配置',defaults:'已恢复默认设置',installed:'已安装',enable:'已启用',disable:'已停用',
      rollback:'已回退并固定版本',reset:'已恢复内置版本并固定',failed:'操作失败',skipped:'操作已跳过，请核对版本和更新方式',
      idle:action==='check'?'未发现更新':'', 'not-modified':'已是最新版本'};
    status(s.name+' · '+(result?.message || fallback[result?.status] || labels[action]+'完成'),failed.length>0);
  }
  async function run(action,s,extra={}) {
    if (page.busy || !writable() || modal.classList.contains('hidden')) return;
    // 前端只传分级开关，批量操作实际纳入的来源由服务端重新核对。
    const body={action,adult:adult(),...extra};
    if (s) body.id=s.id;
    if (s && (s.adult && !body.adult || !page.hub.sources.includes(s))) return;
    const sender=document.activeElement, key=sender?.dataset.action, current=s?.id;
    const seq=++page.seq;
    page.busy=true;
    list.setAttribute('aria-busy','true');
    list.inert=filters.inert=bulk.inert=true;
    status('正在'+labels[action]+'…');
    let sync=false;
    try {
      const r=await postJson('/api/sources/hub',body,{timeoutMs:180000});
      if (page.seq!==seq || !writable()) return;
      if (!r.ok || !r.hub?.enabled) throw new Error('来源状态未返回，请重新打开查看');
      page.hub=r.hub;
      const results=r.results || [];
      const success=!results.some(item=>['failed','incompatible','error','skipped','waiting','insufficient'].includes(item.status));
      if (success && ['configure','defaults','reset','rollback','apply','disable','enable'].includes(action)) draft=null;
      summary(action,s,results);
      // 安装、启停后重新取授权范围。更新和回退也可能改变名称，平台菜单应读取切换后的实际清单。
      const membership=['install','disable','enable'].includes(action) && success;
      sync=membership || results.some(item=>['updated','rollback','reset'].includes(item.status));
      if (membership && globalThis.aikanFamily?.accounts()) await globalThis.aikanFamily.init(true);
    } catch (e) {
      status(labels[action]+'未确认。'+e.message,true);
    } finally {
      page.busy=false;
      if (seq===page.seq && writable()) {
        if (sync) await refresh();
        else if (!modal.classList.contains('hidden')) render();
        if (!modal.classList.contains('hidden') && document.activeElement===document.body) {
          const area=current ? [...list.children].find(row=>row.dataset.source===current) : bulk;
          const next=area && [...area.querySelectorAll('[data-action]')].find(b=>b.dataset.action===key && !b.disabled);
          (next || area?.querySelector('.hub-manage') || filters.querySelector('[aria-pressed=true]'))?.focus({preventScroll:true});
        }
      }
      list.removeAttribute('aria-busy');
      list.inert=filters.inert=bulk.inert=false;
    }
  }
  function render() {
    clearPrompt();
    modal.classList.add('has-hub');
    legacy.classList.add('hidden');
    legacy.disabled=true;
    const hub=page.hub, sources=hub.sources, ids=new Set(sources.map(s=>s.id));
    const custom=state.sources.filter(s=>!ids.has(s.id));
    const groups={all:[...sources,...custom],available:sources.filter(available),insufficient:sources.filter(insufficient),
      abnormal:[...sources,...custom].filter(abnormal),disabled:sources.filter(disabled)};
    const scroll=list.scrollTop;
    const scope=$('updateScope');
    scope.textContent=!writable()?'当前仅可查看来源状态。':hub.scheduler===false?
      '自动检查已关闭，仍可手动检查更新。':'每天检查一次，确认异常后每 '+hub.abnormalMinutes+' 分钟一次。';
    scope.append(node('span','hub-sync','GitHub · '+when(hub.lastCheckAt)));
    filters.replaceChildren();
    for (const [id,name] of tabs) {
      // 没有抽检报告的旧服务仍保留原来的四项筛选。
      if (id==='insufficient' && !groups[id].length && filter!==id) continue;
      const tab=button(name,()=>{
        if (id===filter) return;
        filter=id; expanded=''; draft=null; status(''); list.scrollTop=0;
        render(); filters.querySelector('[aria-pressed=true]').focus({preventScroll:true});
      },'hub-tab');
      tab.setAttribute('aria-pressed',String(id===filter));
      tab.dataset.filter=id;
      tab.append(node('span','',groups[id].length));
      filters.append(tab);
    }
    list.replaceChildren();
    for (const s of groups[filter]) {
      list.append(ids.has(s.id) ? rowFor(s) : sourceRow(s,state.source));
    }
    if (!list.children.length) list.append(node('p','hub-empty',{
      all:'暂无可管理的数据源',available:'暂时没有可用更新',insufficient:'当前没有待核验的来源',abnormal:'当前没有异常来源',disabled:'没有已停用的数据源'
    }[filter]));
    list.scrollTop=scroll;
    const check=command('check',null,'检查全部');
    check.title='检查所有已启用的 GitHub 来源';
    check.prepend(makeIcon('refresh-cw'));
    check.disabled ||= !sources.some(s=>s.installed && !s.disabled);
    const pending=sources.filter(applicable);
    const apply=command('apply',null,'全部更新'+(pending.length?' '+pending.length:''),{},
      '更新 '+pending.length+' 个来源，包括'+pending.map(s=>s.name).join('、')+'。播放或下载时将等待空闲。');
    apply.disabled ||= !pending.length;
    bulk.replaceChildren(check,apply);
  }
  function rowFor(s) {
    const row=node('div','srcrow hub-row'), info=node('div','srcinfo'), acts=node('div','srcacts');
    row.dataset.source=s.id;
    row.setAttribute('role','group');
    row.setAttribute('aria-label',s.name);
    const name=node('strong','srcname',s.name);
    name.title=s.id;
    info.append(name,node('span','srcid',s.id));
    const current=state.source===s.id && s.installed && !s.disabled;
    if (current) info.append(tag('使用中','on'));
    const sourceDown=s.abnormal && (!posterDown(s) || s.health.incidentOpen);
    const issue=s.compatible===false?'版本不兼容':s.status==='failed'?'更新失败':sourceDown?'来源异常':s.lastError && s.status!=='insufficient'?'检查异常':'';
    const note=s.disabled?'已停用':issue || (s.status==='waiting'?'等待空闲':s.status==='checking'?'检查中':!s.installed?'可安装':'');
    if (note) info.append(tag(note,!s.disabled && issue?'warn':'hub-note'));
    if (!s.disabled && posterDown(s)) info.append(tag('海报异常','warn'));
    if (insufficient(s)) info.append(tag('样本不足','hub-pending'));
    const meta=node('div','srctags');
    meta.append(tag(s.installed?ver(s.version):ver(s.availableVersion),'ver'));
    if (available(s)) meta.append(tag('→ '+ver(s.availableVersion),'hub-new'));
    if (s.installed) meta.append(tag(modes[s.mode][0],'hub-note'));
    if (s.custom) meta.append(tag(s.settings.localFirst?'本机配置':'默认配置','hub-note'));
    info.append(meta);
    let primary;
    if (s.disabled) primary=command('enable',s);
    else if (!s.installed) {
      primary=command('install',s,'安装',{},'安装已审核的来源「'+s.name+'」'+ver(s.availableVersion)+'？');
      primary.disabled ||= s.compatible===false;
    } else if (applicable(s)) primary=command('apply',s,'更新',{},'将「'+s.name+'」更新至 '+ver(s.availableVersion)+'？');
    else primary=command('check',s,'检查');
    primary.disabled ||= s.status==='waiting';
    primary.title=labels[primary.dataset.action];
    if (['apply','install','enable'].includes(primary.dataset.action)) primary.classList.add('src-use');
    const open=expanded===s.id;
    const manage=button(open?'收起':'管理',()=>{
      if (page.busy) return;
      section='update'; expanded=open?'':s.id; draft=null; status('');
      render();
      const next=[...list.children].find(el=>el.dataset.source===s.id);
      next.querySelector('.hub-manage').focus({preventScroll:true});
      if (!open) next.scrollIntoView({block:'nearest'});
    });
    manage.classList.add('hub-manage');
    manage.setAttribute('aria-expanded',String(open));
    manage.append(makeIcon(open?'chevron-up':'chevron-down'));
    acts.append(primary,manage);
    row.append(info,acts);
    if (s.installed && !s.disabled) renderSourceHealth(row,s.health);
    if (open) row.append(panel(s,row,current));
    return row;
  }
  function panel(s,row,current) {
    const box=node('section','hub-panel'), nav=node('div','hub-nav'), content=node('div','hub-content');
    box.setAttribute('aria-label',s.name+'管理');
    const routes=s.capabilities?.routes || s.capabilities?.timeout;
    const sections=[['update','更新设置'],...(s.installed && routes?[['routes','线路配置']]:[]),['versions','版本记录']];
    if (!sections.some(([id])=>section===id)) section='update';
    function select(id) {
      section=id;
      for (const el of nav.children) el.setAttribute('aria-pressed',String(el.dataset.section===id));
      content.replaceChildren();
      if (id==='routes') routeForm(content,s);
      else if (id==='versions') versions(content,s);
      else overview(content,s);
    }
    for (const [id,label] of sections) {
      const b=button(label,()=>select(id),'hub-tab');
      b.dataset.section=id;
      nav.append(b);
    }
    select(section);
    box.append(nav,content);
    if (s.installed && !s.disabled) {
      const actions=node('div','hub-actions hub-tools');
      if (!current) actions.append(button('切换到此源',()=>use(s.id)));
      const check=button('自检',e=>checkSourceHealth(row,s.id,check,e.shiftKey));
      check.title='检查目录，支持取流校验的来源可按住 Shift 点击检查首块';
      const log=button('运行日志',()=>toggleLog(row,s.id,log));
      log.dataset.logLabel='运行日志';
      actions.append(check,log);
      if (s.capabilities?.disable) {
        const off=command('disable',s,null,{},'停用「'+s.name+'」后将无法从平台菜单使用。确认停用？');
        off.classList.add('danger'); actions.append(off);
      }
      box.append(actions);
    }
    return box;
  }
  function probeReport(content,s) {
    const p=s.probe;
    if (s.disabled || !writable() || !['passed','insufficient','failed'].includes(p?.status)) return;
    const title=p.action==='test'?'线路试连':p.action==='configure'?'配置核验':
      p.action==='apply'?'源包更新预检':p.action==='install'?'源包安装预检':'最近验证';
    const outcome=p.status==='passed'?'通过':p.status==='insufficient'?'样本不足':'未通过';
    const box=node('section','hub-probe');
    box.dataset.status=p.status;
    const head=node('div','hub-probe-heading');
    head.append(node('strong','',title+' · '+outcome));
    if (p.at) head.append(node('time','',when(p.at)));
    box.append(head);
    // 只取服务端生成的说明和计数，不渲染样本、原始错误或具体请求。
    if (p.message) box.append(node('p','hub-probe-message',p.message));
    const counts=[];
    for (const [key,label] of [['samples','本次检查'],['skipped','跳过'],['reused','复核旧样本'],['poolSize','近 7 天已核实']]) {
      if (Number.isSafeInteger(p[key]) && p[key]>=0) counts.push(node('span','',label+' '+p[key]+' 部'));
    }
    if (counts.length) {
      const stats=node('div','hub-probe-stats');
      stats.append(...counts);
      box.append(stats);
    }
    content.append(box);
  }
  function overview(content,s) {
    const add=(text,cls='')=>content.append(node('p',cls,text));
    if (s.installed) {
      const label=node('label','hub-field','更新方式'), select=node('select','select');
      for (const [key,[text]] of Object.entries(modes)) select.add(new Option(text,key));
      select.value=s.mode;
      select.disabled=!writable() || s.disabled || page.busy;
      select.dataset.action='mode';
      select.onchange=()=>run('mode',s,{mode:select.value});
      label.append(select);
      content.append(label);
      add(modes[s.mode][1]);
      add('上次检查 '+when(s.lastCheckAt)+(page.hub.scheduler && s.nextCheckAt?' · 下次 '+when(s.nextCheckAt):''));
      if (s.lastError && s.status!=='insufficient' && s.lastError!==s.probe?.message) add(s.lastError,'hub-error');
    }
    probeReport(content,s);
    if (s.changelog) add('更新说明 · '+s.changelog,'hub-notes');
    if (s.compatible===false) add('此版本不兼容当前应用。'+(s.minAppVersion?'支持的应用版本为 '+ver(s.minAppVersion)+(s.maxAppVersion?' 至 '+ver(s.maxAppVersion):' 及以上'):''),'hub-error');
    if (s.installed && !s.disabled && applicable(s)) {
      const actions=node('div','hub-actions');
      actions.append(command('check',s)); content.append(actions);
    }
  }
  function versions(content,s) {
    if (s.availableVersion && (!s.installed || s.updateAvailable)) {
      content.append(node('strong','',ver(s.availableVersion)+' · '+(s.compatible===false?'不兼容':'最新版本')),
        node('p','hub-notes',s.changelog || '暂无更新说明'));
    }
    for (const v of s.versions || []) {
      const title=node('div','hub-field');
      title.append(node('strong','',ver(v.version)+(v.active?' · 当前':'')+(v.builtin?' · 内置':'')));
      if (!v.active && !s.disabled && s.installed) {
        title.append(v.builtin ? command('reset',s,null,{},'将「'+s.name+'」恢复为内置版本 '+ver(v.version)+'，清除本机配置并固定版本？') :
          command('rollback',s,'回退',{version:v.version},'将「'+s.name+'」回退并固定至 '+ver(v.version)+'？'));
      }
      content.append(title,node('p','hub-notes',v.changelog || '暂无更新说明'));
    }
    if (!content.childElementCount) content.append(node('p','','暂无版本记录'));
    if (s.log?.length) {
      const log=node('ol','hub-log');
      for (const item of s.log) {
        const line=node('li');
        line.append(node('time','',when(item.at)),node('span','',[activity[item.action] || '版本操作',
          item.version && ver(item.version),item.message].filter(Boolean).join(' · ')));
        log.append(line);
      }
      content.append(node('strong','hub-log-title','操作记录'),log);
    }
  }
  function routeForm(content,s) {
    const values=s.settings, hasRoutes=s.capabilities.routes;
    const form=node('fieldset','hub-route');
    form.disabled=!writable() || s.disabled || page.busy;
    const routeNames=values.trusted || [], publishers=values.publishers || [];
    // 草稿只含允许覆盖的字段。试连、切换页签和调整备线顺序不写入配置。
    if (!draft) {
      draft={localFirst:values.localFirst};
      if (s.capabilities.timeout) draft.timeoutMs=values.timeoutMs;
      if (hasRoutes) Object.assign(draft,{
        primary:values.primary,publisher:values.publisher,backups:[...values.backups],
        autoSwitch:values.autoSwitch,autoReturn:values.autoReturn
      });
    }
    const data=draft;
    function field(label,el) {
      const row=node('label','hub-field',label);
      row.append(el); form.append(row);
    }
    function toggle(label,key) {
      const input=node('input');
      input.type='checkbox'; input.name=key;
      input.checked=!!data[key];
      input.onchange=()=>{data[key]=input.checked;};
      field(label,input);
    }
    function select(items,value,label) {
      const el=node('select','select');
      for (const route of items) el.add(new Option(route.replace(/^https:\/\//,''),route));
      el.value=value;
      el.setAttribute('aria-label',label);
      return el;
    }
    if (hasRoutes) {
      const primary=select(routeNames,data.primary,'主站'), publisher=select(publishers,data.publisher,'发布页');
      field('主站',primary); field('发布页',publisher);
      const pool=node('div','hub-pool');
      const availableRoutes=()=>routeNames.filter(url=>url!==data.primary && !data.backups.includes(url));
      const add=button('添加备线',()=>{
        const next=availableRoutes()[0];
        if (!next || data.backups.length>=5) return;
        data.backups.push(next); draw(data.backups.length-1);
      });
      add.prepend(makeIcon('plus'));
      const heading=node('div','hub-field','备用线路 · 按顺序尝试');
      heading.append(add);
      form.append(heading,pool);
      primary.onchange=()=>{
        const old=data.primary;
        data.primary=primary.value;
        const index=data.backups.indexOf(data.primary);
        if (index>=0) data.backups[index]=old;
        else if (data.backups.length<5) data.backups.unshift(old);
        draw();
      };
      publisher.onchange=()=>{data.publisher=publisher.value;};
      function draw(focus) {
        add.disabled=data.backups.length>=5 || !availableRoutes().length;
        pool.replaceChildren();
        data.backups.forEach((url,i)=>{
          const row=node('div','hub-backup'), title='备用线路 '+(i+1);
          const choice=select([url,...availableRoutes()],url,title);
          choice.onchange=()=>{data.backups[i]=choice.value;draw(i);};
          row.append(node('span','',i+1),choice);
          function control(label,icon,fn,locked) {
            const move=button('',fn);
            move.title=label+title;
            move.setAttribute('aria-label',move.title);
            move.disabled=!!locked;
            move.append(makeIcon(icon)); row.append(move);
          }
          function swap(j) {
            data.backups[i]=data.backups[j]; data.backups[j]=url; draw(j);
          }
          control('上移','chevron-up',()=>swap(i-1),i===0);
          control('下移','chevron-down',()=>swap(i+1),i===data.backups.length-1);
          control('移除','x',()=>{data.backups.splice(i,1);draw(Math.min(i,data.backups.length-1));});
          pool.append(row);
        });
        if (focus!=null) (pool.children[focus]?.querySelector('select') || add).focus({preventScroll:true});
      }
      draw();
      toggle('自动换线','autoSwitch');
      toggle('主站恢复后自动回切','autoReturn');
    }
    if (s.capabilities.timeout) {
      const input=node('input','input');
      Object.assign(input,{type:'number',name:'timeoutMs',min:2000,max:20000,step:1,required:true,inputMode:'numeric',value:data.timeoutMs});
      input.oninput=()=>{data.timeoutMs=input.value;};
      field('超时（毫秒）',input);
    }
    toggle('优先使用本机配置','localFirst');
    form.append(node('p','','关闭后保留本机配置，按来源当前版本的默认设置运行。'));
    const actions=node('div','hub-actions');
    function submit(action) {
      const b=button(labels[action],()=>{
        const input=form.querySelector('[name=timeoutMs]');
        if (input && !input.reportValidity()) return;
        const settings={...data};
        if (input) settings.timeoutMs=input.valueAsNumber;
        run(action,s,{settings});
      });
      b.dataset.action=action;
      if (action==='configure') b.classList.add('src-use');
      return b;
    }
    if (s.custom) actions.append(command('defaults',s,null,{},'清除「'+s.name+'」本机配置，使用当前版本的默认值？'));
    actions.append(submit('test'),submit('configure'));
    form.append(actions);
    content.append(form);
    if (['test','configure'].includes(s.probe?.action)) probeReport(content,s);
  }
  return {render,reset};
};
