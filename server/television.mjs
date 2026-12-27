// 电视 API 只把受控的本站路径交给播放器。每张图、每个清单和分片都会重新核对账号及获准的平台。
import {randomUUID} from 'node:crypto';
import {fail} from './errors.mjs';
import {isMature} from './recommend-pool.mjs';
import {episodeNumber} from './episode-gaps.mjs';
import {createTVAccounts,tvToken,fingerprint} from './tv-accounts.mjs';
import {tvProgress} from './tv-progress.mjs';

const bad=()=>{throw fail('BAD_INPUT','请重新选择平台或剧集');};
const deny=()=>{throw fail('PROTECTED','电视账号没有该平台或操作的权限');};
const gone=()=>{throw fail('NOT_FOUND','分集暂不可用，请刷新目录');};
const text=(v,n=180)=>typeof v==='string'?v.replace(/https?:\/\/\S+|(?:bearer\s+|(?:token|authorization|api_key)\s*[:=]\s*)\S+/ig,'').trim().slice(0,n):'';
const validId=v=>typeof v==='string'&&v&&v.length<=180&&!/[\u0000-\u001f]|:\/\//.test(v);
const nameOf=e=>text(e.name)||'';
const publicId=id=>!id.startsWith('tvref-')&&/^[\w.:-]{1,160}$/.test(id)?id:'tvref-'+fingerprint(id);
const publicMedia=/^\/api\/(?:stream\/[\w-]+|media(?:\.\w+)?|hls(?:\.m3u8)?|tc\/[^/]+\/[^/]+\/[^/]+|huolong\/[a-f0-9-]+\/(?:index\.m3u8|\d+\.ts)|cover)$/;
const disk=/^\/api\/(?:offline\/poster\/(dl-[a-z0-9]+-[a-f0-9]{6})|downloads\/(dl-[a-z0-9]+-[a-f0-9]{6})\/(?:episodes\/\d+|file)(?:\/(?:preview\.jpg|hls\/(?:info|\d+\/[\w.-]+)))?)$/;
const isPlaylist=u=>u.pathname==='/api/hls'||u.pathname.endsWith('.m3u8');
const localUrl=file=>{const u=new URL(file,'http://aikan.local');if(u.origin!=='http://aikan.local')deny();return u;};
const live=t=>!t.recovered&&!t.archiveSource&&t.source!=='archive'&&t.source!=='external';
const num=n=>Number.isSafeInteger(n)&&n>0?n:0;
const ready=e=>e.status==='done'&&e.file&&e.bytes>0&&!e.superseded&&!e.inMerged;

// 只投影当前作品的短标签。地址、路径和凭据整项丢弃，避免截断后变成错误分类。
function displayLabels(row){
  const tags=new Set();
  for(const value of Array.isArray(row.tags)?row.tags.slice(0,64):[]){
    if(typeof value!=='string'||value.length>32)continue;
    const tag=value.trim();
    if(!/^[\p{L}\p{N}][\p{L}\p{N} ·+＋&＆（）()-]*$/u.test(tag)||
      /\b(?:bearer|token|authorization|password|secret|cookie|pin|api[ -]?key)\b/i.test(tag))continue;
    tags.add(tag);
    if(tags.size===16)break;
  }
  const kind=[row.kind,row.type].find(v=>v==='短剧'||v==='漫剧');
  return {...(tags.size&&{tags:[...tags]}),...(kind&&{kind})};
}

export function createTelevision(deps){
  const {catalog,downloads,sources,family,offline,knownMature,users,now=Date.now}=deps;
  const accounts=createTVAccounts(deps),progress=tvProgress(deps);
  const assets=new Map(),details=new Map();
  const auth=token=>{
    if(tvToken(token))return accounts.authenticate(token);
    const user=token?users.auth(token):null;
    if(token&&!user)throw fail('UNAUTHORIZED','请重新登录');
    return {id:user?.id||0,owner:user?.id||0,username:user?.username,login:fingerprint(token||'guest'),scope:user?.id||0,token};
  };
  function allowed(actor,source){
    if(!source||!sources.get(source)||actor.platforms&&!actor.platforms.includes(source))return false;
    return !family?.limited(actor.owner)&&(!family?.platform||family.platform(actor.owner,source));
  }
  // 电视是否同步进度只影响历史；片库始终属于创建者，不能拿电视的负数档案 ID 查归属。
  const localAccess=a=>!family?.accountsRequired||!!offline&&family.localAccess(a.owner);
  const localScope=a=>!family?.accountsRequired?()=>true:
    localAccess(a)?family.localScope(a.owner):()=>false;
  function mature(source,id,item={}){
    return isMature({...item,source},sources)||!!knownMature?.(source+'|'+id);
  }
  function visible(actor,source,id,item,adult){
    return allowed(actor,source)&&(adult||!mature(source,id,item));
  }
  function verify(actor,source,id,item,adult=false){
    if(!visible(actor,source,id,item,adult))deny();
    if(!validId(id))bad();
  }
  function summary(actor,adult=false){
    const limited=family?.limited(actor.owner);
    const platforms=accounts.platformList().filter(s=>allowed(actor,s.id));
    const list=platforms.filter(s=>adult||!s.adult);
    const local=!!offline&&localAccess(actor);
    return {user:actor.id?{id:actor.id,username:actor.username}:null,permissions:{
      platforms:list,local,sync:actor.account?actor.sync:!!actor.id,
      localSources:!local?[]:limited?[...new Set((downloads?.shelfTasks?.()||[]).filter(t=>family.allowed(actor.owner,t)).map(t=>t.source))]:
        [...list.map(s=>s.id),...(actor.account||family?.accountsRequired&&!family.can(actor.owner,'admin')?[]:['archive','external'])],adult:!limited&&(!actor.account||platforms.some(s=>s.adult))}};
  }
  const shortKey=(a,s,id,adult)=>JSON.stringify([a.login,a.revision,s,id,adult]);
  function remember(store,k,value,limit){
    if(store.has(k))store.delete(k);
    while(store.size>=limit)store.delete(store.keys().next().value);
    store.set(k,value);
  }
  function ticket(actor,source,id,path,ext,adult){
    const u=localUrl(path);
    if(!publicMedia.test(u.pathname))deny();
    for(const name of ['token','at'])u.searchParams.delete(name);
    const suffix=ext||(isPlaylist(u)?'m3u8':u.pathname.split('.').at(-1)==='ts'?'ts':'mp4');
    const label=randomUUID()+'.'+suffix;
    remember(assets,label,{url:u.pathname+u.search,source,id,login:actor.login,revision:actor.revision,adult,until:now()+2*3600000},24000);
    return '/api/tv/asset/'+label;
  }
  function asset(actor,label){
    const a=assets.get(label);
    if(!a||a.login!==actor.login||a.until<now()||a.revision!==actor.revision)deny();
    verify(actor,a.source,a.id,null,a.adult);
    const url=localUrl(a.url);
    function rewrite(raw){
      const child=new URL(raw,url);
      if(child.origin!==url.origin||!publicMedia.test(child.pathname))deny();
      return ticket(actor,a.source,a.id,child.pathname+child.search,undefined,a.adult);
    }
    return {url,playlist:isPlaylist(url),rewrite,adult:a.adult,source:a.source,id:a.id};
  }
  function card(actor,s,it,adult){
    const id=String(it?.id??'');
    if(!validId(id)||it.source&&it.source!==s||!visible(actor,s,id,it,adult)||!text(it.title))return;
    const image=it.cover||it.poster||'';
    const src=/^\/api\/(?:media|cover)\?/.test(image)?image:/^https?:\/\//i.test(image)?
      '/api/media?poster=1&u='+encodeURIComponent(image):'/api/cover?'+new URLSearchParams({source:s,id});
    return {source:s,id,title:text(it.title),cover:ticket(actor,s,id,src,'jpg',adult),
      season:num(it.season),totalEpisodes:num(it.totalEpisodes)||num(it.total),adult:mature(s,id,it)};
  }
  async function browse(actor,url){
    const q=url.searchParams,s=q.get('source'),page=Number(q.get('page')||1),adult=q.get('adult')==='1';
    if(!allowed(actor,s)||!adult&&mature(s,''))deny();
    if(!num(page)||page>500)bad();
    const term=url.pathname.endsWith('/search')?(q.get('q')||'').trim():null;
    if(term!==null&&(!term||term.length>80))bad();
    const result=term===null?await catalog.home(s,page):await catalog.searchTitles(s,term,page,{adult});
    const seen=new Set(),items=[];
    for(const v of [...(Array.isArray(result.featured)?result.featured:[]),...(result.items||[])]){
      if(items.length>=100)break;
      const c=card(actor,s,v,adult);
      if(c&&!seen.has(c.id)){seen.add(c.id);items.push({...c,...displayLabels(v)});}
    }
    return {items,hasMore:result.hasMore===true};
  }
  async function directory(actor,s,id,adult,refresh=false){
    verify(actor,s,id,null,adult);
    const k=shortKey(actor,s,id,adult);
    const cached=details.get(k);
    if(!refresh&&cached?.expires>now())return cached;
    const item=await catalog.detail(s,id,{verifyIdentity:true});
    const c=card(actor,s,item,adult);
    if(!c||c.id!==id)deny();
    const line=item.lines?.find(l=>l.episodes?.length)||item;
    const raw=line.episodes||[];
    const pairs=new Map(),episodes=[],taken=new Set();
    for(const [index,ep] of raw.entries()){
      const original=String(ep.id??'');
      if(!original||original.length>4096)continue;
      const eid=publicId(original);
      if(pairs.has(eid))gone();
      const number=num(ep.number)||episodeNumber(ep)||(item.provisional||!item.gapLabel&&!item.numberConflict?index+1:0);
      const record={id:eid,number,name:nameOf(ep)||('第 '+number+' 集'),available:!!number&&ep.available!==false&&ep.playable!==false};
      if(number&&taken.has(number))gone();
      if(number)taken.add(number);
      pairs.set(eid,{...record,original,index,flag:line.flag||''});episodes.push(record);
    }
    const seasons=(item.seasons||[]).filter(v=>validId(v.id)&&visible(actor,s,v.id,v,adult)).map(v=>({
      id:v.id,season:num(v.season),title:text(v.title),playable:!!(v.playable||v.episodes>0)}));
    const data={...c,desc:text(item.desc,2200),episodes,seasons,orderPending:!!(item.orderPending||item.provisional||item.numberConflict),
      orderChanged:!!item.orderChanged};
    const value={data,pairs,expires:now()+2*minute};
    remember(details,k,value,80);
    return value;
  }
  function taskAllowed(a,t,adult,scope=localScope(a)){
    return !!t&&live(t)&&scope(t.source,t.seriesId)&&visible(a,t.source,t.seriesId,t,adult)&&(adult||!isMature(t.libraryData,sources));
  }
  function task(a,path){
    const m=disk.exec(path);if(!m)deny();
    const t=downloads.shelfTasks().find(t=>t.id===(m[1]||m[2]));
    if(!taskAllowed(a,t,a.adult))deny();
    return t;
  }
  async function play(actor,b){
    const {source:s,id,episodeId}=b,adult=b.adult===true;
    verify(actor,s,id,null,adult);
    if(!validId(episodeId))bad();
    // 无权访问本地副本时只查询在线目录，不能根据其他人的下载结果暴露是否命中或文件地址。
    const local=downloads&&localScope(actor)(s,id)&&await downloads.localEpisodes(s,id).catch(()=>null);
    const hit=local?.items?.find(ep=>publicId(ep.id)===episodeId);
    if(hit){
      if(actor.account||family?.accountsRequired){
        const t=task({...actor,adult},localUrl(hit.file).pathname);
        if(t.source!==s||t.seriesId!==id)deny();
      }
      return {url:hit.file,type:'mp4',local:true,width:hit.width,height:hit.height};
    }
    const {pairs}=await directory(actor,s,id,adult);
    const ep=pairs.get(episodeId);if(!ep?.available)gone();
    const stream=await catalog.play(s,{flag:ep.flag,id:ep.original,direct:false});
    if(!stream?.url)gone();
    const hls=stream.type==='hls'||isPlaylist(localUrl(stream.url));
    return {type:hls?'hls':'mp4',url:ticket(actor,s,id,stream.url,hls?'m3u8':'mp4',adult),local:false,
      options:(stream.quality?.options||[]).filter(o=>o.url).map(o=>({url:ticket(actor,s,id,o.url,undefined,adult),
        key:text(String(o.key),60),label:text(o.label,50),hls:!!o.hls}))};
  }
  function context(a,s,id,episodeId){
    verify(a,s,id,null,a.adult);
    if(!validId(episodeId))bad();
    const scope=localScope(a);
    for(const t of scope(s,id)?downloads.shelfTasks():[]){
      if(t.source!==s||t.seriesId!==id||!taskAllowed(a,t,a.adult,scope))continue;
      const ep=t.episodes.find(e=>ready(e)&&e.epId&&publicId(String(e.epId))===episodeId);
      if(ep)return {original:ep.epId,title:t.title,name:text(ep.name)||'第 '+ep.number+' 集',index:ep.index,local:true,adult:mature(s,id,t)};
      if(episodeId==='merged'&&t.merged?.status==='done')return {title:t.title,index:0,name:'合并播放',local:true};
    }
    const d=details.get(shortKey(a,s,id,a.adult))||details.get(shortKey(a,s,id,false));
    const episode=d?.pairs.get(episodeId);
    if(!episode?.available)gone();
    return {original:episode.original,title:d.data.title,index:episode.index,name:episode.name,adult:d.data.adult};
  }
  // 不返回档案、管理状态、服务器路径或含片源 URL 的原始分集 ID。
  function localRecord(t,shelf){
    const {source,seriesId,seriesName,title,season,total,ready,addedAt,downloadedAt,contentUpdatedAt,
      adult,groupId,orderPending,orderWatch,orderChanged}=t;
    const out={source,seriesId,seriesName:text(seriesName),title:text(title),season,total,ready,...displayLabels(t),
      addedAt,downloadedAt,contentUpdatedAt,adult,groupId,orderPending,orderWatch,orderChanged};
    for(const key of ['bytes','gaps'])if(Number.isSafeInteger(t[key])&&t[key]>=0)out[key]=t[key];
    if(t.triage?.kind==='wait')out.triage={kind:'wait'};
    if(['gap','disputed'].includes(t.facts?.reason))out.facts={reason:t.facts.reason};
    if(t.cover?.startsWith('/api/offline/poster/'))out.cover=t.cover;
    function record(e){
      const {id,pos,dur,at,number,status,width,height,seen,file}=e;
      return {id:id?publicId(String(id)):'',pos,dur,at,number,status,width,height,seen,
        ...(file&&disk.test(file)&&{file})};
    }
    if(t.merged?.file&&disk.test(t.merged.file))out.merged=record(t.merged);
    if(t.resume?.id)out.resume=record(t.resume);
    if(!shelf)out.desc=text(t.desc,2200);
    out.episodes=(t.episodes||[]).map(e=>Array.isArray(e)?[publicId(String(e[0])),e[1],'']:record(e));
    return out;
  }
  function historyRecord({source,id,episodeId,epIdx,pos,dur,at,title,adult}){
    return {source,id,episodeId:episodeId&&/^[\w.:-]{1,160}$/.test(episodeId)?episodeId:'',epIdx,pos,dur,at,title:text(title),adult};
  }
  const minute=60000;
  return {localAccess,localScope,localRecord,historyRecord,sample:data=>deps.playMetrics?.sample(data),accounts,auth,summary,asset,ticket,browse,play,directory,progress,context,task,taskAllowed,allowed,visible};
}
