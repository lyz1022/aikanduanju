(() => {
  'use strict';
  const node=(type,cls,...items)=>{
    const n=document.createElement(type);
    if(cls)n.className=cls;
    n.append(...items);
    return n;
  };
  const btn=(title,action,cls='btn ghost')=>{
    const b=node('button',cls,title);
    b.type='button';
    b.addEventListener('click',action);
    return b;
  };
  const show=value=>Array.isArray(value)?value.join('、'):String(value||'');
  const picture=(url,alt)=>Object.assign(node('img'),{src:url,alt});
  const stamp=at=>new Date(at).toLocaleString('zh-CN',{year:'numeric',month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'});
  const dataOf=file=>new Promise((resolve,reject)=>{
    const r=new FileReader();
    if(file.size>2097152)return reject(new Error('请选择不超过 2 MiB 的图片'));
    r.onerror=()=>reject(new Error('无法读取所选图片'));
    r.onload=()=>resolve(String(r.result).split(',')[1]);
    r.readAsDataURL(file);
  });
  window.AikanFieldEditor=({root,active,read,apply,season,scroll})=>{
    let version=0,busy=false;
    async function load(scope){
      const serial=++version;
      const current=()=>active()&&version===serial;
      const area=node('div','af-area'),status=node('div','af-status','正在核对本地资料…');
      status.setAttribute('role','status');
      let dirty=false;
      const tabs=node('div','af-tabs');
      for(const [name,label] of [['season','第 '+season+' 季'],['series','整剧']]){
        const tab=btn(label,()=>{
          if(name===scope||busy)return;
          if(!dirty)return load(name);
          status.replaceChildren('当前编辑尚未保存。',btn('放弃修改并切换',()=>{if(!busy)load(name);}));
          status.scrollIntoView({block:'nearest'});
        });
        tab.setAttribute('aria-pressed',String(name===scope));tabs.append(tab);
      }
      root.replaceChildren(tabs,area,status);
      scroll();
      let model;
      try{model=await read({mode:'read',scope});}
      catch(e){if(current())status.textContent=e.message;return;}
      if(!current())return;
      const form=node('form','af-form'),controls=[];
      const lead=node('p','af-info',scope==='series'?
        '同步 '+model.seasons+' 季的整剧资料。各季简介和分集文件名保持不变。':'仅修改本季展示资料，保留原目录、文件名和平台编号。');
      const help=node('p','af-info','手动修改后默认锁定。解锁后可补空，替换已有资料仍需确认。');
      form.append(lead,help);
      for(const [name,row] of Object.entries(model.fields)){
        const lock=Object.assign(node('input'),{type:'checkbox',checked:row.locked,disabled:!!row.unavailable});
        lock.setAttribute('aria-label','锁定'+row.label);
        const file=name==='poster',input=node(name==='desc'?'textarea':'input','af-value');
        input.name=name;
        input.id='af-'+name;
        const label=node('label','af-label',row.label);
        label.htmlFor=input.id;
        const info=node('span','af-origin',row.source+(row.at?' · '+stamp(row.at):''));
        const top=node('div','af-line',node('div','af-caption',label,info),node('label','af-lock',lock,'锁定'));
        const section=node('section','af-entry',top);
        if(file){
          if(!row.unavailable){
            input.type='file';
            input.accept='image/jpeg,image/png,image/webp';
            section.append(node('div','af-picture',picture(model.poster,'当前海报'),
              node('div','af-file',input,node('span','af-origin','JPG、PNG 或 WebP，最大 2 MiB'))));
          }else{
            input.disabled=true;
            section.append(node('p','af-info','暂未核实海报及全部副本，请先补齐或核对档案。'));
          }
        }else{
          input.value=show(row.value);
          if(name==='title'){input.maxLength=180;input.required=true;}
          if(name==='desc'){input.rows=3;input.maxLength=12000;}
          if(name==='year'){input.inputMode='numeric';input.pattern='[1-9][0-9]{3}';input.placeholder='四位年份';}
          if(name==='score'){input.type='number';input.min=0;input.max=10;input.step='any';input.placeholder='0 至 10 分';}
          if(Array.isArray(row.value))input.placeholder='多项用顿号分隔';
          section.append(input);
        }
        let userLocked=false;
        lock.onchange=()=>{dirty=true;userLocked=true;};
        input.oninput=()=>{dirty=true;if(!userLocked)lock.checked=true;};
        controls.push({input,lock,row,file});
        form.append(section);
      }
      const start=btn('预览修改',()=>form.requestSubmit(),'btn');
      form.append(node('div','af-actions',start));
      area.replaceChildren(form);status.textContent='';
      const error=e=>{if(current()){status.textContent=e.message||'操作未完成';status.scrollIntoView({block:'nearest'});}};
      form.onsubmit=async ev=>{
        ev.preventDefault();
        if(busy||!current())return;
        busy=start.disabled=true;
        status.textContent='正在生成预览…';
        try{
          const fields={};
          for(const {input,lock,row,file} of controls){
            const name=input.name,changed=file?!!input.files?.length:show(row.value)!==input.value;
            if(!changed&&lock.checked===row.locked)continue;
            const change=fields[name]={locked:lock.checked};
            if(changed)change.value=file?await dataOf(input.files[0]):
              Array.isArray(row.value)?input.value.split(/[、,，\n]/).map(x=>x.trim()).filter(Boolean):
              name==='score'?Number(input.value):input.value;
          }
          if(!Object.keys(fields).length)throw new Error('请先修改资料或锁定状态');
          if(!current())return;
          const p=await read({mode:'preview',scope,version:model.version,fields});
          if(current())await compare(p);
        }catch(e){error(e);}
        finally{busy=start.disabled=false;}
      };
      async function compare(p){
        const preview=node('div','af-form',node('p','af-info',(scope==='series'?'整剧 · '+p.seasons+' 季':'第 '+season+' 季')+
          ' · '+p.changes.length+' 项修改，预览有效期 2 分钟'));
        const images=[];
        for(const c of p.changes){
          const box=node('section','af-entry',node('div','af-line',node('strong','',c.label),node('span','af-origin',
            (c.wasLocked?'已锁定':'未锁定')+' → '+(c.locked?'锁定':'解锁'))));
          if(c.updated){
            const poster=c.name==='poster';
            const cell=(title,value,url)=>{
              const el=node('div','af-cell',node('span','af-origin',title));
              if(poster){const img=picture(url,title+'海报');images.push(img);el.append(img);}
              else el.append(node('div','af-text',show(value)||'未填写'));
              return el;
            };
            box.append(node('div','af-compare',cell('当前',c.before,model.poster),cell('保存后',c.after,p.candidate)));
          }
          preview.append(box);
        }
        const back=btn('继续编辑',()=>{
          if(busy)return;
          area.replaceChildren(form);status.textContent='';scroll();controls[0]?.input.focus({preventScroll:true});
        });
        const save=btn('确认保存',async()=>{
          if(!current()||busy||save.disabled)return;
          busy=back.disabled=save.disabled=true;
          status.textContent='正在保存并核对档案…';
          try{await apply({scope,mode:'apply',token:p.token});}
          finally{
            busy=back.disabled=false;
            if(current())status.textContent='请核对保存结果，重新打开后可再次预览。';
          }
        },'btn');
        save.disabled=true;
        preview.append(node('div','af-actions',back,save));
        area.replaceChildren(preview);
        status.textContent='';scroll();
        try{await Promise.all(images.map(img=>img.decode()));}
        catch{throw new Error('无法显示新旧海报，请重新选择后再预览');}
        if(current()){save.disabled=false;back.focus({preventScroll:true});}
      }
    }
    load('season');
    return ()=>{version++;root.replaceChildren();};
  };
})();
