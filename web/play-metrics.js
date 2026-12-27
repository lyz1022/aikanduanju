// 单次实际播放的计时。保留有限的分类与计时值，不接收标题、媒体地址、分集或账号标识。
(function(root){
  'use strict';
  const modes={local:'本地原画',transcode:'本地转码',direct:'在线直连',proxy:'本站代理',resolve:'获取片源'};
  const sourceLabels={hongguo:'红果短剧',haokan:'百度好看',hema:'河马剧场',huangguo:'黄果短剧',huangtao:'黄桃短剧',
    huangju:'剧果短剧',huolong:'腾讯火龙漫剧',qimao:'七猫短剧',xifan:'西饭短剧',external:'本地导入',other:'其他来源'};
  const errors={network:'网络',decode:'解码',timeout:'超时',format:'片源或格式不可用',source:'片源',other:'其他'};
  const own=(obj,key)=>Object.prototype.hasOwnProperty.call(obj,key);
  function measurePlayback({now=()=>performance.now(),hidden=()=>document.hidden,send}){
    let play,waiting,active=false,dragging=false,pending,failed,started,request;
    const emit=(event,context=play)=>{
      try{send({...context,...event});}catch{/* 诊断失败不干预播放器 */}
    };
    function reset(){
      active=false;
      waiting=undefined;
      if(request){
        try{request.v.cancelVideoFrameCallback?.(request.id);}catch{}
        request=null;
      }
    }
    function end(){
      reset();
      play=failed=pending=started=undefined;
      dragging=false;
    }
    function begin({source,adult=false,next=false,same=false}){
      reset();
      if(!same)failed=undefined;
      dragging=false;
      play={source:own(sourceLabels,source)?source:'other',adult:adult===true,route:'resolve'};
      pending=next?'next':'frame';
      started=hidden()?undefined:now();
    }
    function route(name,{warm=false,quality=false,paused=false}={}){
      if(!play||!own(modes,name))return;
      reset();
      // 切档不沿用上次计时，自动故障恢复从最初选集算起。
      if(quality&&(!failed||!pending)){
        pending='frame';
        started=paused||hidden()?undefined:now();
      }
      if(!warm&&pending==='warm')pending='next';
      if(warm&&pending==='next')pending='warm';
      play={...play,route:name};
    }
    function fail(reason){
      if(!play||failed||dragging||hidden())return;
      reset();
      failed=play;
      emit({kind:'failure',reason:own(errors,reason)?reason:'other'});
    }
    function first(){
      if(pending&&started!==undefined){
        const ms=Math.round(now()-started);
        if(ms>0)emit({kind:pending,ms});
      }
      pending=undefined;
      if(failed){
        emit({kind:'recovered'},failed);
        failed=undefined;
      }
      active=true;
    }
    const ready=v=>!v.paused&&!v.seeking&&!v.ended&&!v.error&&v.readyState>=2&&v.videoWidth>0;
    function media(v,event){
      if(!play||play.route==='resolve'||hidden()||dragging)return;
      if(event==='error'){
        if(v.error&&v.error.code!==1)fail(({2:'network',3:'decode',4:'format'})[v.error.code]||'other');
        return;
      }
      if(event==='pause'&&!v.paused)return;
      if(['pause','seeking','ended','emptied'].includes(event)){
        if(event==='pause'&&pending)started=undefined;
        reset();
        return;
      }
      if(event==='play'&&pending&&started===undefined)started=now();
      // stalled 只是取数停滞。只有正在播放的画面进入 waiting 才是重缓冲。
      if(event==='waiting'){
        if(active&&!v.paused&&!v.seeking&&!v.ended&&!v.error)waiting??=now();
        return;
      }
      if(event!=='playing'&&event!=='timeupdate')return;
      if(!ready(v))return;
      if(waiting!=null){
        if(event!=='playing')return;
        const ms=Math.round(now()-waiting);
        if(ms>0)emit({kind:'stall',ms});
        waiting=undefined;
      }
      if(active||request)return;
      if(!pending&&!failed){active=true;return;}
      // 只对当前视频注册一次回调。媒体已换集、暂停或取消时，迟到的回调一律失效。
      if(typeof v.requestVideoFrameCallback==='function'){
        const token={v};
        request=token;
        try{
          token.id=v.requestVideoFrameCallback(()=>{
            if(request!==token)return;
            request=null;
            if(ready(v)&&!hidden()&&!dragging)first();
          });
          return;
        }catch{request=null;}
      }
      // 没有逐帧回调时不凭 playing 猜测首帧耗时。画面有尺寸且时间实际推进才恢复卡顿采样。
      if(event==='timeupdate'&&v.currentTime>0){started=undefined;first();}
    }
    function visibility(){
      reset();
      started=undefined;
    }
    function drag(on){
      dragging=on;
      if(on){reset();started=undefined;}
    }
    return {begin,route,media,fail,end,drag,visibility};
  }

  function createPlayMetrics({$,api,postJson,headers,adult,canManage=()=>true}){
    const path='/api/play-metrics',panel=$('playDiagSettings'),body=$('playDiagBody'),button=$('playDiagOpen');
    if(!panel||!body||!button)return;
    const toggle=$('playDiagEnable'),status=$('playDiagStatus'),list=$('playDiagResults'),clear=$('playDiagClear');
    let epoch=0,enabled=false,revision=0;
    function update(info){
      if(!info||!Number.isSafeInteger(info.epoch)||info.epoch<epoch)return;
      if(epoch!==info.epoch)client.end();
      epoch=info.epoch;
      enabled=info.enabled===true;
      toggle.setAttribute('aria-checked',String(enabled));
      toggle.textContent=enabled?'已开启':'已关闭';
      $('playDiagState').textContent=enabled?'仅在本站汇总最近 30 天的匿名播放质量。':'已停止采集，已有数据仍会按期清理。';
      panel.hidden=!canManage();
    }
    function send(data){
      if(!enabled)return;
      // 仅发送根域来源。WebKit 的 no-referrer 会产生无效的空 Origin，不放宽服务端同源检查。
      fetch(path+'/sample',{method:'POST',headers:headers({'Content-Type':'application/json'}),
        body:JSON.stringify({...data,epoch}),mode:'same-origin',referrerPolicy:'origin',redirect:'error',keepalive:true})
        .then(r=>r.ok?r.json():null).then(info=>{if(info&&info.epoch!==epoch)update(info);}).catch(()=>{});
    }
    const client=measurePlayback({send});
    document.addEventListener('visibilitychange',client.visibility);
    window.addEventListener('pagehide',client.visibility);
    function el(tag,label,kind){
      const node=document.createElement(tag);
      if(label!=null)node.textContent=label;
      if(kind)node.className=kind;
      return node;
    }
    function row(card,name,value){
      const item=el('div',null,'play-diag-row');
      item.append(el('span',name),el('span',value));
      card.append(item);
    }
    function show(data){
      list.replaceChildren();
      for(const item of data.rows){
        if(!own(sourceLabels,item.source))continue;
        const card=el('div',null,'play-diag-card');
        card.append(el('h3',sourceLabels[item.source]+' · '+modes[item.route]));
        for(const [field,label] of [['frame','首帧'],['next','切集'],['warm','预加载命中']]){
          const stat=item[field];
          if(stat.count)row(card,label+' · '+stat.count+' 次','P50 '+stat.p50+' ms · P95 '+stat.p95+' ms');
        }
        if(item.frame.count||item.stall.count)row(card,'卡顿',item.stall.count+' 次 · '+(item.stall.totalMs/1000).toFixed(1)+' 秒');
        const issues=Object.entries(item.failures).map(([k,n])=>errors[k]+' '+n+' 次');
        if(issues.length)row(card,'失败',issues.join(' · '));
        if(item.recovered)row(card,'失败后恢复',item.recovered+' 次');
        list.append(card);
      }
      if(data.encodes.length){
        const card=el('div',null,'play-diag-card');
        card.append(el('h3','本地转码分片'));
        for(const item of data.encodes){
          const decoder=item.decoder==='vaapi'?'VAAPI 硬解':item.decoder==='qsv'?'QSV 硬解':'软件解码';
          const encoder=item.encoder==='h264_vaapi'?'VAAPI 硬编':item.encoder==='h264_qsv'?'QSV 硬编':'x264 软编';
          row(card,decoder+' · '+encoder+(item.fallback?'（回退）':''),item.count+' 段');
        }
        card.append(el('p','按本站实际生成的分片计数，包含提前生成的分片，不含缓存命中。','hint'));
        list.append(card);
      }
      if(!list.childElementCount)list.append(el('p','最近 30 天暂无可显示的诊断样本。','hint'));
      else list.append(el('p','首帧包含切集，切集包含预加载命中。分位值按耗时区间上限显示。无法测量首帧时留空。','hint'));
    }
    function close(){
      ++revision;
      body.hidden=true;
      list.replaceChildren();
      status.textContent='';
      button.setAttribute('aria-expanded','false');
      button.textContent='查看';
      panel.hidden=!epoch||!canManage();
    }
    async function load(change){
      const ticket=++revision,showAdult=adult();
      const current=()=>ticket===revision&&!body.hidden&&showAdult===adult()&&canManage();
      toggle.disabled=clear.disabled=$('playDiagRefresh').disabled=true;
      list.replaceChildren();
      status.textContent=change?'正在保存…':'正在读取…';
      try{
        if(change){
          const result=await postJson(path+'/settings',{...change,epoch},{timeoutMs:6000,referrerPolicy:'origin'});
          if(!current())return;
          update(result);
        }
        const data=await api(path,{adult:showAdult?'1':'0'},{timeoutMs:6000,cache:'no-store',referrerPolicy:'origin'});
        if(!current()||data.epoch<epoch)return;
        update(data);
        show(data);
        status.textContent=change?.clear?'播放诊断已清空':'';
      }catch{
        if(current())status.textContent='暂时无法确认诊断状态，请刷新重试。';
      }finally{
        if(current())toggle.disabled=clear.disabled=$('playDiagRefresh').disabled=false;
      }
    }
    button.addEventListener('click',()=>{
      if(!body.hidden||!canManage())return close();
      body.hidden=false;
      button.setAttribute('aria-expanded','true');
      button.textContent='收起';
      load();
    });
    toggle.addEventListener('click',()=>load({enabled:!enabled}));
    clear.addEventListener('click',()=>{
      if(window.confirm('清空本站所有设备的播放诊断统计？观看历史和视频会保留。'))load({clear:true});
    });
    $('playDiagRefresh').addEventListener('click',()=>load());
    return {...client,begin:ctx=>{if(enabled)client.begin(ctx);},update,close};
  }

  root.measurePlayback=measurePlayback;
  root.createPlayMetrics=createPlayMetrics;
})(globalThis);
