// 首页不请求各平台详情。点击后再使用原播放入口复核本季目录及具体分集。
window.AikanActivity=(()=>{
  const key=s=>JSON.stringify([s.source,String(s.seriesId||s.id)]);
  const number=ep=>Number.isSafeInteger(ep?.number)&&ep.number>0?ep.number:
    Number(/^第\s*([1-9]\d*)\s*集$/.exec(ep?.name||'')?.[1])||0;
  const done=h=>h.dur>0&&h.pos>=h.dur-2;
  const unique=a=>a.length===1?a[0]:null;
  function resolve(h,episodes,blocked=false){
    const changed={message:'目录已变化，请重新选择分集'};
    if(!h||!h.episodeId||!Array.isArray(episodes))return changed;
    const ep=unique(episodes.filter(v=>v.id===h.episodeId));
    if(!ep)return changed;
    if(!done(h))return {ep,position:h.pos};
    const n=number(ep);
    if(!n||blocked||h.provisional||!unique(episodes.filter(v=>number(v)===n)))return changed;
    const next=unique(episodes.filter(v=>number(v)===n+1));
    if(!next){
      if(episodes.some(v=>number(v)>n+1))return {gap:n+1,message:'第 '+(n+1)+' 集暂不可用，请查看本季分集'};
      return {message:'本季没有可核实的下一集'};
    }
    if(!next.id||!unique(episodes.filter(v=>v.id===next.id)))return changed;
    return {ep:next,position:0};
  }
  // 最近更新只在点击后使用本季完整文件清单，绝不按摘要下标、标题或数量差推断下一集。
  function updated(s,history){
    const changed={message:'目录已变化，请重新选择分集'};
    if(s.summary||!Array.isArray(s.episodes))return changed;
    if(s.orderPending||s.orderWatch||s.orderChanged||s.provisional||s.numberConflict)
      return {message:'分集顺序待核对，请在文件管理确认后选择分集',tab:'files'};
    const episodes=s.episodes;
    let h=null;
    for(const row of history){
      if(key(row)===key(s)&&row.pos>0&&row.at>(h?.at||0))h=row;
    }
    for(const ep of episodes){
      if(ep.pos>0&&ep.at>(h?.at||0))h={episodeId:ep.id,pos:ep.pos,dur:ep.dur,at:ep.at};
    }
    if(h){
      const previous=unique(episodes.filter(ep=>ep.id===h.episodeId));
      if(!previous||previous.provisional||!Number.isSafeInteger(previous.number)||previous.number<1)return changed;
    }
    const result=h?resolve(h,episodes):{ep:unique(episodes.filter(ep=>ep.number===1)),position:0};
    const ep=result.ep;
    if(!ep)return result.message?result:{message:'首集暂时无法核实，请手动选择分集'};
    const n=number(ep);
    if(!ep.id||!n||ep.number!==n||ep.provisional||!unique(episodes.filter(v=>v.id===ep.id))||
       !unique(episodes.filter(v=>number(v)===n)))return changed;
    if(ep.status!=='ready'||!ep.file)return {message:'第 '+n+' 集本地文件暂不可用，请查看本季分集'};
    return {ep,position:result.position||((ep.pos>0&&!done(ep))?ep.pos:0)};
  }
  function rows(history,shelf,follows,hidden,feedback=[]){
    const byId=new Map(shelf.map(s=>[key(s),s]));
    const followed=new Set(follows.filter(s=>!hidden(s)).map(key));
    const out={resume:[],recent:[],seasons:[],downloads:[]};
    const visible=shelf.filter(s=>!hidden(s)&&(s.ready>0||s.merged));
    const group=s=>s.groupId||key(s);
    // 按平台剧号及已登记的分组识别屏蔽作品。保留主动续看，不按同名匹配。
    const blocked=new Set();
    for(const item of feedback||[]){
      if(item?.action!=='block')continue;
      const season=byId.get(key(item));
      if(season)blocked.add(group(season));
      else if(item.groupId)blocked.add(item.groupId);
    }
    const tracked=new Set(visible.filter(s=>s.subscribed||followed.has(key(s))).map(group));
    const last=new Map(),present=new Map();
    for(const s of visible){
      const id=group(s);
      if(!present.has(id))present.set(id,new Set());
      present.get(id).add(s.season);
      const prev=last.get(id);
      if(!prev||s.season>prev.season)last.set(id,s);
    }
    for(const h of history){
      const s=byId.get(key(h));
      if(hidden(h)||s&&hidden(s)||!h.at||!(h.pos>0)||(!h.sessionVersion&&(h.watchedMs??h.pos*1000)<=10000))continue;
      const local=s&&(s.ready>0||s.merged);
      out.resume.push({...h,history:h,groupId:s?.groupId,cover:local?s.cover||h.cover:h.cover,
        remoteCover:local?s.remoteCover||h.remoteCover||h.cover:h.remoteCover,
        local:!!local,seriesId:h.id,season:s?.season});
    }
    for(const s of visible){
      if(!feedback||blocked.has(group(s)))continue;
      const at=s.contentUpdatedAt;
      if(at)out.recent.push({...s,at});
      if(s.downloadedAt)out.downloads.push({...s,at:s.downloadedAt});
      if(!tracked.has(group(s))||last.get(group(s))!==s)continue;
      // 最高季仅作跳转入口。预约由服务端核实，特别篇可能早于季号较小的正季发布。
      const known=present.get(group(s));
      const next=(s.upcoming||[]).filter(v=>!hidden(v)&&!v.stale&&!v.verifying&&!v.queued&&
        Number.isSafeInteger(v.season)&&v.season>0&&!known.has(v.season))
        .sort((a,b)=>a.season-b.season)[0];
      if(next)out.seasons.push({...s,at:next.available?Number.MAX_SAFE_INTEGER:at||0,upcoming:next.season,
        date:next.available?'已上线':next.releaseText||'待上线'});
      else if(s.season>1&&s.addedAt)out.seasons.push({...s,at:s.addedAt});
    }
    for(const name of Object.keys(out)){
      const seen=new Set();
      out[name]=out[name].sort((a,b)=>b.at-a.at).filter(s=>{
        if(seen.has(group(s)))return false;
        seen.add(group(s));return true;
      }).slice(0,name==='resume'?3:6);
    }
    return out;
  }
  function create({$,state,owner,adult,hidden,history,cover,icon,local,feedback,sync,openOffline,online,format,ago}){
    const root=$('akActivity');
    let generation=0,selected='recent';
    function clear(){
      generation++;root.hidden=true;root.replaceChildren();
    }
    async function load(){
      const epoch=++generation,who=owner(),display=adult();
      const valid=()=>epoch===generation&&state.mode==='home'&&who===owner()&&display===adult();
      if(!who||!valid())return;
      const choices=feedback?feedback().catch(()=>null):Promise.resolve([]);
      if(state.user)await sync();
      if(!valid())return;
      const [shelf,prefs]=await Promise.all([local(false).catch(()=>({})),choices]);
      if(!valid())return;
      const data=rows(history(),shelf.items||[],state.follows||[],s=>!display&&hidden(s),Array.isArray(prefs)?prefs:null);
      root.replaceChildren();
      const draw=(row,mode)=>{
        row.replaceChildren();
        for(const item of data[mode]){
          const b=document.createElement('button');
          b.type='button';b.className='ak-activity-card';
          window.AikanTV?.identify(b,mode,item.source,item.seriesId);
          const h=item.history;
          const img=cover(item.cover,item.title,item.source,item.seriesId,item.tags,item.remoteCover);
          const label=document.createElement('span'),t=document.createElement('strong'),note=document.createElement('small');
          t.textContent=item.title||item.seriesName;
          const season=item.season?'第 '+item.season+' 季 · ':'';
          note.textContent=h?[h.epName,done(h)?'已看完本集':format(h.pos)+' / '+format(h.dur)].filter(Boolean).join(' · '):
            item.date?'第 '+item.upcoming+' 季 · '+item.date:season+ago(item.at);
          label.append(t,note);
          if(h&&h.dur){
            const track=document.createElement('span');
            track.className='ak-watch-track';
            track.style.setProperty('--at',Math.min(100,100*h.pos/h.dur)+'%');
            label.append(track);
          }
          b.append(img,label,icon(h?'play':'chevron-right'));
          b.onclick=()=>{
            if(!valid())return;
            if(h&&!item.local)return online(h);
            openOffline({source:item.source,seriesId:item.seriesId,...(h&&{resume:h}),
              ...(!h&&{activity:{mode,groupId:item.groupId,season:item.season,owner:who}}),
              ...(item.date&&{upcoming:item.upcoming})});
          };
          row.append(b);
        }
      };
      function line(name){
        const header=document.createElement('div'),title=document.createElement('h2'),row=document.createElement('div');
        header.className='ak-activity-head';title.textContent=name;
        header.append(title);row.className='ak-activity-row';root.append(header,row);
        return {header,row};
      }
      if(data.resume.length)draw(line('接着看').row,'resume');
      const modes=Object.entries({recent:'最近更新',seasons:'新一季',downloads:'最近下载'}).filter(([k])=>data[k].length);
      if(modes.length){
        if(!data[selected].length)selected=modes[0][0];
        const {header,row}=line('追剧动态');
        const group=document.createElement('div');
        group.setAttribute('role','group');group.setAttribute('aria-label','筛选追剧动态');
        const select=name=>{
          selected=name;
          for(const b of group.children)b.setAttribute('aria-pressed',String(b.dataset.key===name));
          draw(row,name);
        };
        if(modes.length>1){
          for(const [name,label] of modes){
            const b=document.createElement('button');
            b.type='button';b.dataset.key=name;b.textContent=label;b.onclick=()=>select(name);group.append(b);
          }
          header.append(group);
        }else header.firstChild.textContent=modes[0][1];
        select(selected);
      }
      root.hidden=!root.childElementCount;
    }
    return {clear,load};
  }
  return {resolve,rows,updated,create};
})();
