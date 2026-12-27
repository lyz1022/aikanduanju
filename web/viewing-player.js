// 播放时长由 sampleWatch 按实际推进计算。这里仅报告累计值，独立于观看历史和设备列表。
'use strict';
window.createViewingPlayer=function({$,postJson,owner,login,stop,limited,sampleNow}){
  const route='/api/me/viewing/pulse',interval=5000,retired=new WeakSet();
  const messages={daily:'今日观看时间已用完',window:'当前不在允许观看的时段',
    network:'无法核实观看限制，请检查网络后重试'};
  let current=null;
  const valid=s=>current===s&&s.watch.owner===owner()&&s.login===login();
  const live=s=>valid(s)&&s.active&&!s.stopping;
  const amount=w=>Number.isFinite(w.elapsed)?Math.max(0,Math.floor(w.elapsed)):0;
  const duration=ms=>ms===null||Number.isSafeInteger(ms)&&ms>=0;
  function clearLimit(s){
    clearTimeout(s.deadline);
    s.deadline=null;
  }
  function playing(s){
    if(!live(s))return false;
    const v=$('video');
    if(v&&(v.paused||v.ended||v.seeking||v.readyState<2||v.playbackRate<=0)){
      sample(s.watch,false);
      return false;
    }
    return true;
  }
  function halt(s,reason){
    if(!playing(s))return;
    s.stopping=true;
    // 关闭播放器时仍让原采样逻辑补上最后一段，防止重复停止或给下一集补报。
    try{stop(messages[reason]);}finally{end(s.watch);}
  }
  function apply(s,state,sent){
    if(state?.allowed===false&&['window','daily'].includes(state.reason))return halt(s,state.reason);
    if(state?.allowed!==true||typeof state.limited!=='boolean'||
        !duration(state.untilMs)||!duration(state.remainingMs)){
      if(s.restricted||limited())halt(s,'network');
      return;
    }
    clearLimit(s);
    s.restricted=state.limited;
    // 跨午夜时服务端可能返回剩余额度但不下发截止时间。下一自然日由服务端重新判断。
    if(state.untilMs===null)return;
    const reason=state.remainingMs===state.untilMs?'daily':'window';
    const delay=state.untilMs-(performance.now()-sent);
    if(delay<=0)return halt(s,reason);
    const deadline=s.deadline=setTimeout(()=>{
      if(s.deadline===deadline)halt(s,reason);
    },delay);
  }
  async function send(s,active){
    clearTimeout(s.timer);
    if(!active)clearLimit(s);
    s.active=active;
    const seq=++s.seq,sent=performance.now();
    s.elapsed=Math.max(s.elapsed,amount(s.watch));
    let waiting=true;
    const latest=()=>live(s)&&s.seq===seq;
    // 隐藏页面仍可能在播放。心跳不累加时间，也不能在下一次答复前延长现有额度。
    if(active)s.timer=setTimeout(()=>{
      if(!latest()||!playing(s))return;
      if(waiting&&(s.restricted||limited()))return halt(s,'network');
      // timeupdate 可能滞后，尤其在后台。采样期间可能暂停或切集，回来后再次核对。
      sampleNow?.(s.watch);
      if(latest()&&playing(s))send(s,true);
    },interval);
    let result;
    try{
      result=await postJson(route,{...s.signal,seq,active,elapsedMs:s.elapsed},
        {timeoutMs:4000,keepalive:!active});
    }catch{
      if(latest()&&(s.restricted||limited()))halt(s,'network');
      return;
    }finally{waiting=false;}
    if(latest())apply(s,result,sent);
  }
  function sample(w,active){
    if(!w||retired.has(w)||!w.owner||w.owner==='guest'||w.owner!==owner()||!login())return;
    if(current?.watch!==w){
      if(!active)return;
      reset();
      const {sessionId:session,source,id,title,adult}=w.signal;
      current={watch:w,login:login(),seq:0,elapsed:0,active:false,restricted:!!limited(),
        signal:{session,source,id,title:title||'',adult:!!adult}};
    }
    const s=current;
    if(valid(s)&&s.active!==!!active&&(!s.stopping||!active))send(s,!!active);
  }
  function end(w){
    const s=current;
    if(!s||s.watch!==w)return;
    if(valid(s)&&(s.active||amount(w)>s.elapsed))send(s,false);
    clearTimeout(s.timer);
    clearLimit(s);
    retired.add(w);
    current=null;
  }
  function reset(){if(current)end(current.watch);}
  return {sample,end,reset};
};
