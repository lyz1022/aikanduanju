// 设备标识由站内账号会话分配。访客和预加载的视频都不启动设备会话。
window.createPlayDevices=function({$,owner,login,api,postJson,putJson,merge,toast}) {
  const route='/api/me/play-sessions',devices=new WeakMap();
  const names={desktop:'电脑',phone:'手机',tablet:'平板电脑',tv:'电视',browser:'浏览器'};
  const allowed=w=>w&&w.owner&&w.owner!=='guest'&&w.owner===owner();
  const current=session=>session.owner===owner()&&session.login===login();
  const kind=()=>navigator.maxTouchPoints>0?(Math.min(screen.width,screen.height)>=600?'tablet':'phone'):'desktop';
  let generation=0;
  function sample(w,active) {
    if(!allowed(w))return;
    active=!!active&&!document.hidden;
    let s=devices.get(w);
    if(!s){
      if(!active)return;
      const {source,id,episodeId}=w.signal;
      if(!source||!id||!episodeId||episodeId.includes('://'))return;
      s={owner:w.owner,login:login(),seq:0,last:Date.now(),active:true,history:0};
      devices.set(w,s);
      // 关联到本次真实播放，网络延迟不能使同一集在每个 timeupdate 里反复开新会话。
      s.ready=postJson(route,{source,id,episodeId,device:kind()}).then(result=>
        result.session&&result.version?{session:result.session,version:result.version}:null,()=>null);
      return;
    }
    if(!current(s)||s.active===active&&(!active||Date.now()-s.last<20000))return;
    s.last=Date.now();s.active=active;
    send(s,play=>postJson(route+'/status',play));
  }
  function send(s,request){
    const seq=++s.seq,active=s.active;
    s.ready.then(proof=>{
      if(!current(s)||!proof)return;
      return request({...proof,seq,active});
    }).catch(()=>{ /* 片库读取与播放不等待设备同步 */ });
  }
  function save(w,item,local=false,immediate=false){
    const s=devices.get(w);
    if(!s)return false;
    if(!allowed(w)||!current(s))return true;
    if(!local&&!immediate&&s.active&&Date.now()-s.history<15000)return true;
    if(!local)s.history=Date.now();
    const data={...item,watchedMs:Math.floor(w.elapsed)};
    send(s,async play=>{
      const result=local?await postJson('/api/offline/progress',{...data,play}):
        await putJson('/api/me/history',{...data,play});
      if(!local&&result.ignored&&current(s)&&!s.stale){
        s.stale=true;
        await merge();
      }
    });
    return true;
  }
  function reset(){
    generation++;
    const box=$('playDevices');
    if(!box)return;
    box.hidden=true;
    $('deviceItems').replaceChildren();
    $('deviceInfo').textContent='';
  }
  async function show(){
    reset();
    const viewer=owner(),id=generation,token=login();
    if(!viewer||viewer==='guest')return;
    const valid=()=>id===generation&&viewer===owner()&&token===login();
    const host=$('deviceItems'),hint=$('deviceInfo');
    $('playDevices').hidden=false;
    hint.textContent='正在读取…';
    try{
      const res=await api(route);
      if(!valid())return;
      hint.textContent=res.items.length?'仅显示本账号播放过的设备。退出后，该设备需要重新登录。':'尚无播放设备';
      for(const row of res.items){
        const line=document.createElement('div'),label=document.createElement('span'),when=document.createElement('small');
        line.className='ak-device-row';
        label.textContent=(names[row.device]||names.browser)+(row.current?' · 本机':'');
        when.textContent=(row.active?'正在播放 · ':'上次活动 ')+new Date(row.at).toLocaleString('zh-CN',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'});
        label.append(when);line.append(label);
        if(!row.current){
          const btn=document.createElement('button');
          btn.type='button';btn.className='btn ghost';btn.textContent='退出设备';
          btn.onclick=async()=>{
            if(!valid()||!confirm('让这台'+(names[row.device]||names.browser)+'退出登录？原观看记录会保留。'))return;
            btn.disabled=true;
            try{
              await postJson(route+'/revoke',{id:row.id});
              if(valid())show();
            }catch(err){if(valid()){btn.disabled=false;toast(err.message);}}
          };
          line.append(btn);
        }
        host.append(line);
      }
    }catch(err){if(valid())hint.textContent=err.message||'无法读取播放设备';}
  }
  return {sample,save,show,reset};
};
