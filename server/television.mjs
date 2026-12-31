// 电视 API 只把受控的本站路径交给播放器。每张图、每个清单和分片都会重新核对账号及获准的平台。
import {randomUUID} from 'node:crypto';
import {fail} from './errors.mjs';
import {isMature} from './recommend-pool.mjs';
import {displayRatings} from './display-ratings.mjs';
import {episodeNumber} from './episode-gaps.mjs';
import {createTVAccounts,tvToken,fingerprint} from './tv-accounts.mjs';
import {tvProgress} from './tv-progress.mjs';
import {createTVNow} from './tv-now.mjs';
import {directoryProof,seriesTable,presentation,enrichSeries} from './tv-series.mjs';
import {createTVUpdates} from './tv-updates.mjs';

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

// 收藏沿用网页字段长度，避免数据库截断后命中另一部剧。只保存原图或本站稳定的海报入口。
const favoriteKey=(s,id)=>validId(s)&&s.length<=64&&s===s.trim()&&validId(id)&&id.length<=128&&id===id.trim();
function localPoster(task){
  const path='/api/offline/poster/'+task?.id;
  return disk.test(path)?path:'';
}
function favoriteCover(raw,source,id){
  if(typeof raw!=='string'||raw.length>4096)return '';
  if(raw.startsWith('/api/cover?')){
    const q=localUrl(raw).searchParams;
    const path='/api/cover?'+new URLSearchParams({source,id});
    return q.get('source')===source&&q.get('id')===id&&path.length<=500?path:'';
  }
  const url=raw.startsWith('/api/media?')?localUrl(raw).searchParams.get('u'):raw;
  if(!/^https?:\/\//i.test(url)||!URL.canParse(url))return '';
  const image=new URL(url);
  if(image.username||image.password||image.hash||image.href.length>500||image.pathname.startsWith('/api/tv/')||
    [...image.searchParams.keys()].some(k=>/^(?:token|at|access_token|authorization|password|api_key|pin)$/i.test(k)))return '';
  return image.href;
}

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

// 目录来自本平台的首页。只向电视公开显示名和选择用的标识，不转发脚本、参数或站外地址。
const groups=new Set(['channel','genre','topic','rank','setting','attraction','item']);
const hongguoRanks=new Set(['rank_hot','rank_human','rank_comic','rank_ai']);
const filterKeys=new Set(['background','topic','setting','gender','time','sort_type']);
function categoryGroup(source,entry){
  if(source==='hongguo'&&hongguoRanks.has(entry.id))return 'rank';
  if(source==='yeguo'&&['rank','week','month'].includes(entry.id))return 'rank';
  if(groups.has(entry.group))return entry.group;
  // 七猫的 tag_id 和西饭的 categoryId@名称没有分组字段。
  return source==='qimao'||source==='xifan'?'genre':'channel';
}
function displayText(value,limit){
  if(typeof value!=='string')return '';
  const clean=value.trim();
  if(/[<>\\/\u0000-\u0008\u000b\u000c\u000e-\u001f]|(?:https?|file|data|javascript):|%(?:2f|3a)|\b(?:bearer|token|authorization|password|secret|cookie|pin|api[ -]?key)\b/i.test(clean))return '';
  return clean.slice(0,limit);
}
function categoryId(source,value){
  if(typeof value!=='string'||value.length>128||!displayText(value,128))return false;
  return /^[\p{L}\p{N}][\p{L}\p{N}_.:-]*$/u.test(value)||
    source==='xifan'&&/^\d+@[\p{L}\p{N}·+＋&＆（）()@ -]+$/u.test(value);
}
function shortFilters(list,adult){
  const result=[];
  if(!Array.isArray(list))return result;
  for(const field of list){
    const key=field?.key,name=displayText(field?.name,32);
    if(!name||field.hidden||!filterKeys.has(key)||!Array.isArray(field.value)||result.some(g=>g.key===key))continue;
    if(!adult&&isMature(field))continue;
    const value=[];
    for(const item of field.value.slice(0,128)){
      const n=displayText(item?.n,40),v=item?.v;
      if(!n||item.hidden||typeof v!=='string'||!/^(?:(?:cate_)?\d{1,16})?$/.test(v)||value.some(opt=>opt.v===v))continue;
      if(!adult&&isMature({...item,name:n}))continue;
      value.push({n,v});
    }
    if(value.some(opt=>opt.v))result.push({key,name,value});
  }
  return result;
}
function categoryFilters(raw,fields){
  if(raw==null||raw==='')return {};
  if(raw.length>2000)bad();
  let input;
  try{input=JSON.parse(raw);}catch{bad();}
  if(!input||typeof input!=='object'||Array.isArray(input))bad();
  const result={};
  for(const [key,v] of Object.entries(input)){
    const field=fields.find(g=>g.key===key);
    if(!field||!field.value.some(option=>option.v===v))bad();
    if(v)result[key]=v;
  }
  return result;
}

export function createTelevision(deps){
  const {db,catalog,downloads,sources,family,offline,knownMature,users,now=Date.now}=deps;
  const accounts=createTVAccounts(deps);
  const presence=createTVNow({db,users,accounts,now,project:nowRecord});
  const progress=tvProgress({...deps,presence});
  // 独立成员随电视账号级联删除。同步成员只操作创建者的网页收藏，不导入或复制两边的记录。
  db.exec(`CREATE TABLE IF NOT EXISTS tv_favorites(
    account INTEGER NOT NULL REFERENCES tv_accounts(id) ON DELETE CASCADE,
    source TEXT NOT NULL,series TEXT NOT NULL,title TEXT NOT NULL,cover TEXT NOT NULL,
    stamp INTEGER NOT NULL,season INTEGER NOT NULL,total INTEGER NOT NULL,
    PRIMARY KEY(account,source,series)) WITHOUT ROWID`);
  const independent=db.prepare(`SELECT source,series AS id,title,cover,stamp AS at,season,total AS totalEpisodes
    FROM tv_favorites WHERE account=? ORDER BY stamp DESC,source,series`);
  const addIndependent=db.prepare(`INSERT INTO tv_favorites(account,source,series,title,cover,stamp,season,total)
    VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(account,source,series) DO NOTHING`);
  const removeIndependent=db.prepare('DELETE FROM tv_favorites WHERE account=? AND source=? AND series=?');
  const canFavorite=a=>!!(num(a.account)&&num(a.owner)&&users?.listFavorites&&users?.addFavorite&&
    users?.removeFavorite&&(!family||family.can?.(a.owner,'personal')));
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
  // 观看记录和置顶按同步设置选择个人档案。片库归属始终用创建者，不能拿独立电视的负数 ID 查归属。
  const localAccess=a=>!family?.accountsRequired||!!offline&&family.localAccess(a.owner);
  const localScope=a=>!family?.accountsRequired?()=>true:
    localAccess(a)?family.localScope(a.owner):()=>false;
  const updates=createTVUpdates({db,family,now,publicId,text,allowed,visible,localScope,card,accounts,
    enabled:!!users&&deps.updates!==false});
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
      platforms:list,local,sync:actor.account?actor.sync:!!actor.id,favorites:canFavorite(actor),
      ...(updates.supports(actor)&&canFavorite(actor)&&{updates:true}),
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
  function menu(s,home,adult){
    if(home.source&&home.source!==s)deny();
    const sections=new Map();
    for(const entry of Array.isArray(home.classes)?home.classes:[]){
      const id=entry?.id,name=displayText(entry?.name,60);
      if(!categoryId(s,id)||entry.source&&entry.source!==s)continue;
      const group=categoryGroup(s,entry),first=sections.get(id);
      // 同一标识对应两种含义或含受限项时，电视不能可靠地区分。
      if(!name||entry.hidden||!adult&&isMature(entry,sources)||
        sections.has(id)&&(first?.name!==name||first?.group!==group))sections.set(id,null);
      else sections.set(id,{id,name,group});
    }
    const classes=[...sections.values()].filter(Boolean).slice(0,512);
    const ids=new Set(classes.map(row=>row.id));
    // 红果只在「短剧」入口按完整条件查询。榜单和单选分类不接受任意附加参数。
    const filters={};
    if(s==='hongguo'&&ids.has('short')){
      const fields=shortFilters(home.filters?.short,adult);
      if(fields.length)filters.short=fields;
    }
    const homeTid=ids.has(home.homeTid)?home.homeTid:s==='hongguo'&&ids.has('short')?'short':'';
    const recommendTid=ids.has(home.recommendTid)?home.recommendTid:'';
    const supportsRecommend=typeof catalog.recommend==='function'&&(s==='hongguo'||!!recommendTid);
    return {classes,filters,supportsRecommend,...(homeTid&&{homeTid}),...(recommendTid&&{recommendTid})};
  }
  function widePoster(actor,s,id,item,adult){
    const photo=item.wide||item.fanart||item.coverWide||item.coverHUrl;
    if(typeof photo!=='string'||photo===item.cover||photo===item.poster||photo.length>4096)return '';
    const target=photo.startsWith('/api/media?')?localUrl(photo).searchParams.get('u'):photo;
    if(!/^https?:\/\//i.test(target)||!URL.canParse(target))return '';
    const image=new URL(target);
    if(image.password||image.username)return '';
    return ticket(actor,s,id,'/api/media?poster=1&u='+encodeURIComponent(image.href),'jpg',adult);
  }
  function card(actor,s,it,adult){
    const id=String(it?.id??'');
    if(!validId(id)||it.hidden||it.source&&it.source!==s||!visible(actor,s,id,it,adult)||!text(it.title))return;
    const image=it.cover||it.poster||'';
    const src=/^\/api\/(?:media|cover)\?/.test(image)?image:/^https?:\/\//i.test(image)?
      '/api/media?poster=1&u='+encodeURIComponent(image):'/api/cover?'+new URLSearchParams({source:s,id});
    const wide=widePoster(actor,s,id,it,adult);
    return {source:s,id,title:text(it.title),cover:ticket(actor,s,id,src,'jpg',adult),...(wide&&{wide}),
      season:num(it.season),totalEpisodes:num(it.totalEpisodes)||num(it.total),adult:mature(s,id,it)};
  }
  async function browse(actor,url){
    const q=url.searchParams,s=q.get('source'),page=Number(q.get('page')||1),adult=q.get('adult')==='1';
    const mode=url.pathname.split('/').at(-1);
    if(s==='__all'||!allowed(actor,s)||adult&&actor.account&&!actor.adult||!adult&&mature(s,''))deny();
    if(!num(page)||page>500||mode!=='category'&&(q.has('extend')||q.has('tid')))bad();
    let result,extra={},ranking=false;
    if(mode==='home'){
      result=await catalog.home(s,page);
      extra=menu(s,result,adult);
    }else if(mode==='search'){
      const term=(q.get('q')||'').trim();
      if(!term||term.length>80||q.getAll('extra').length>1||q.has('extra')&&!['0','1'].includes(q.get('extra')))bad();
      // 第四参仅供网页标注订阅和下载，电视的分级及平台授权由下方 card 逐条核实。
      result=await catalog.searchTitles(s,term,page,undefined,q.get('extra')==='1',false);
      if(result.continueExtra===true)extra={continueExtra:true};
    }else if(mode==='category'){
      const tid=q.get('tid');
      if(!categoryId(s,tid)||q.getAll('tid').length!==1||q.getAll('extend').length>1)bad();
      const published=menu(s,await catalog.home(s,1),adult);
      const category=published.classes.find(row=>row.id===tid);
      if(!category)bad();
      const fields=Object.hasOwn(published.filters,tid)?published.filters[tid]:[];
      const extend=categoryFilters(q.get('extend'),fields);
      result=await catalog.category(s,tid,page,extend);
      if(result.tid!=null&&result.tid!==tid)bad();
      extra={tid};
      ranking=category.group==='rank';
    }else if(mode==='recommend'){
      if(typeof catalog.recommend!=='function')bad();
      if(s!=='hongguo'){
        const published=menu(s,await catalog.home(s,1),adult);
        if(!published.supportsRecommend)bad();
        extra={tid:published.recommendTid};
      }
      result=await catalog.recommend(page,s);
      if(extra.tid&&result.tid!=null&&result.tid!==extra.tid)bad();
    }else bad();
    if(result.source&&result.source!==s)deny();
    if((mode==='category'||mode==='recommend')&&result.page!=null&&Number(result.page)!==page)bad();
    const seen=new Set(),items=[],cards=[];
    const grouping=(mode==='home'||mode==='recommend')&&!adult;
    const tasks=grouping&&actor.account?downloads?.shelfTasks?.()||[]:[];
    const ratings=grouping&&displayRatings(tasks,knownMature,sources);
    const permitted=(source,id,row)=>!row?.hidden&&!ratings.has(source+'|'+id)&&visible(actor,source,id,row,false);
    // 单榜、分类和推荐各自保持原始顺序，首页主推不能插到榜首。
    const featured=mode==='home'&&Array.isArray(result.featured)?result.featured:[];
    for(const v of [...featured,...(result.items||[])]){
      if(items.length>=100)break;
      const c=card(actor,s,v,adult);
      if(!c||seen.has(c.id))continue;
      seen.add(c.id);
      const desc=displayText(v.desc||v.description,360);
      if(desc)c.desc=desc;
      if(ranking||mode==='recommend'){
        const bang=displayText(v.bang,60),heat=displayText(v.heat,32);
        if(bang)c.bang=bang;
        if((ranking||bang)&&num(v.rank))c.rank=v.rank;
        if(heat)c.heat=heat;
        if(Number.isFinite(v.score)&&v.score>0&&v.score<=10)c.score=v.score;
      }
      const projected={...c,...displayLabels(v)};
      items.push(projected);
      if(grouping&&permitted(s,c.id,v))cards.push({card:projected,collection:v.collectionId,playable:v.playable,
        table:seriesTable({...v,id:c.id,source:s},permitted,text)});
    }
    if(cards.length){
      const scope=localScope(actor);
      const confirmed=tasks.filter(t=>t.source===s&&t.library?.confirmed===true&&t.library.groupId&&
        !t.hidden&&!t.removed&&permitted(s,t.seriesId,t)&&taskAllowed(actor,t,false,scope)&&t.episodes?.some(ready))
        .map(t=>({seriesId:t.seriesId,library:t.library,title:text(t.title)}));
      enrichSeries(s,cards,updates.tables(actor,s,permitted),confirmed);
    }
    return {items,hasMore:result.hasMore===true,...extra};
  }
  async function directory(actor,s,id,adult,refresh=false){
    verify(actor,s,id,null,adult);
    const k=shortKey(actor,s,id,adult);
    const cached=details.get(k);
    if(!refresh&&cached?.expires>now())return cached;
    const commit=actor.account&&!adult?updates.begin(s,id,actor):null;
    let item;
    try{item=await catalog.detail(s,id,{verifyIdentity:true});}
    finally{commit?.(item);}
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
      // 旧版选集可能使用列表顺序显示，实时状态不把它当作平台确认的集号。
      const confirmed=item.provisional||item.numberConflict||ep.provisional ? 0 : confirmedNumber(ep);
      pairs.set(eid,{...record,original,index,confirmed,flag:line.flag||''});episodes.push(record);
    }
    const seasons=(item.seasons||[]).filter(v=>validId(v.id)&&!v.hidden&&(!v.source||v.source===s)&&visible(actor,s,v.id,v,adult)).map(v=>({
      id:v.id,season:num(v.season),title:text(v.title),playable:!!(v.playable||v.episodes>0)}));
    const data={...c,desc:text(item.desc,2200),episodes,seasons,orderPending:!!(item.orderPending||item.provisional||item.numberConflict),
      orderChanged:!!item.orderChanged};
    const table=seriesTable(item,(source,id,row)=>visible(actor,source,id,row,adult),text);
    presentation(data,directoryProof(item,table,publicId,text),table);
    const value={data,pairs,poster:webCover(item.cover||item.poster,s,id),expires:now()+2*minute};
    remember(details,k,value,80);
    return value;
  }
  function taskAllowed(a,t,adult,scope=localScope(a)){
    return !!t&&live(t)&&scope(t.source,t.seriesId)&&visible(a,t.source,t.seriesId,t,adult)&&(adult||!isMature(t.libraryData,sources));
  }
  function favoriteState(a,target,all=false){
    if(!canFavorite(a))deny();
    const rows=a.sync?users.listFavorites(a.owner):independent.all(a.account);
    const tasks=downloads?.shelfTasks?.()||[],ratings=displayRatings(tasks,knownMature,sources);
    const scope=localScope(a),local=new Map(),admissions=new Map();
    const key=(source,id)=>JSON.stringify([source,id]);
    const wanted=new Set((target?[target]:rows).map(r=>key(r.source,r.id)));
    for(const t of tasks){
      const k=key(t.source,t.seriesId);
      if(!all&&(!wanted.has(k)||local.has(k)))continue;
      if(t.hidden||t.removed||!taskAllowed(a,t,false,scope)||!text(t.title))continue;
      if(!t.episodes?.some(ready)&&!(t.merged?.status==='done'&&t.merged.file&&t.merged.bytes>0))continue;
      if(!local.has(k))local.set(k,t);
      if(all&&downloads.contentTimes){
        const at=downloads.contentTimes(t)?.addedAt;
        const entry=admissions.get(k);
        if(!entry||at<entry.addedAt||!at)admissions.set(k,{
          source:t.source,id:t.seriesId,title:t.title,season:t.library?.season,addedAt:num(at)
        });
      }
    }
    const permitted=(s,id,row)=>favoriteKey(s,id)&&!row?.hidden&&!ratings.has(s+'|'+id)&&visible(a,s,id,row,false);
    return {rows,permitted,task:(s,id)=>local.get(key(s,id)),entries:()=>admissions.values()};
  }
  function favorites(a){
    const view=favoriteState(a),{rows,permitted,task}=view,items=[];
    for(const row of rows){
      const {source:s,id}=row;
      if(!permitted(s,id,row))continue;
      const t=task(s,id),cover=favoriteCover(row.cover,s,id)||favoriteCover(t?.cover,s,id);
      const item=card(a,s,{...row,cover,season:num(row.season)||t?.library?.season,
        totalEpisodes:num(row.totalEpisodes)||t?.totalEpisodes},false);
      if(!item)continue;
      if(!cover)item.cover=localPoster(t);
      items.push({...item,at:row.at});
    }
    updates.favorites(a,view,items);
    return {items};
  }
  async function setFavorite(actor,b,current){
    if(!canFavorite(actor))deny();
    if(!b||typeof b!=='object'||Array.isArray(b)||Object.keys(b).length!==3||
      !favoriteKey(b.source,b.id)||typeof b.favorite!=='boolean')bad();
    const {source:s,id,favorite}=b,result={ok:true,favorite};
    function state(a){
      if(a.account!==actor.account||a.owner!==actor.owner||a.sync!==actor.sync)deny();
      const view=favoriteState(a,b);
      const prior=view.rows.find(row=>row.source===s&&row.id===id);
      if(!view.permitted(s,id,prior)||prior&&!text(prior.title))deny();
      return {prior,local:view.task(s,id),permitted:view.permitted};
    }
    const {prior,local}=state(actor);
    if(!!prior===favorite)return result;
    if(!favorite){
      if(actor.sync)users.removeFavorite(actor.owner,s,id);
      else removeIndependent.run(actor.account,s,id);
      return result;
    }
    // 已获准的本地任务可独立提供素材。在线核验可能跨越撤权或网页收藏，写入前须重读。
    let row;
    if(local){
      row={source:s,id,title:local.title,cover:local.cover,season:local.library?.season,totalEpisodes:local.totalEpisodes};
    }else{
      row=await catalog.detail(s,id,{metadataOnly:true,verifyIdentity:true});
      const fresh=state(current());
      if(fresh.prior)return result;
      if(row?.source!==s||String(row.id)!==id||!fresh.permitted(s,id,row))deny();
    }
    const title=text(row.title),remarks=text(row.remarks);
    if(!title)deny();
    const cover=favoriteCover(row.cover||row.poster,s,id)||localPoster(local);
    if(actor.sync)users.addFavorite(actor.owner,{source:s,id,title,cover,remarks});
    else addIndependent.run(actor.account,s,id,title,cover,now(),num(row.season),num(row.totalEpisodes)||num(row.total));
    return result;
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
  function confirmedNumber(ep){
    const number=num(ep.number),named=episodeNumber(ep);
    return number&&named&&number!==named ? 0 : number||named||0;
  }
  // 浏览器沿用网页海报授权，不转发 TV 票据、原片地址和附带凭据的临时链接。
  function webCover(raw,source,id){
    const cover=favoriteCover(raw,source,id);
    if(!cover||cover.startsWith('/api/cover?'))return cover;
    const u=new URL(cover);
    if(!/\.(?:jpe?g|png|webp|avif|image)$/i.test(u.pathname)||
      [...u.searchParams].some(([k,v])=>/key|sign|token|auth|credential|cookie|secret|session/i.test(k)||
        /https?:|\/api\/|tv_[a-zA-Z0-9_-]{43}/i.test(v)))return '';
    return '/api/media?poster=1&u='+encodeURIComponent(cover);
  }
  function nowRecord(a,r,adult,view={}){
    const {source,id}=r;
    if(!visible(a,source,id,r,adult))return;
    const scope=view.scope??=localScope(a);
    const tasks=view.tasks??=downloads?.shelfTasks?.()||[];
    const ratings=view.ratings??=displayRatings(tasks,knownMature,sources);
    const matureNow=mature(source,id,r)||ratings.has(source+'|'+id);
    const title=displayText(r.title,180);
    if(!title||matureNow&&!adult)return;
    const matches=t=>t.source===source&&t.seriesId===id&&!t.hidden&&!t.removed&&taskAllowed(a,t,adult,scope);
    let cover=r.cover||'';
    if(r.local){
      const t=tasks.find(t=>t.id===r.taskId&&matches(t));
      if(!t)return;
      if(r.merged?t.merged?.status!=='done'||!t.merged.file||!t.merged.bytes:
        !t.episodes?.some(ep=>ready(ep)&&ep.epId&&publicId(String(ep.epId))===r.episodeId))return;
      cover=localPoster(t);
    }else if(scope(source,id)){
      const local=tasks.find(t=>matches(t)&&(!r.season||!t.library?.season||t.library.season===r.season)&&t.episodes?.some(ready));
      if(local)cover=localPoster(local)||cover;
    }
    return {source,adult:matureNow,title,season:num(r.season),cover,
      episode:r.merged?'合并播放':num(r.number)?'第 '+r.number+' 集':''};
  }
  function context(a,s,id,episodeId){
    verify(a,s,id,null,a.adult);
    if(!validId(episodeId))bad();
    const scope=localScope(a);
    for(const t of scope(s,id)?downloads?.shelfTasks?.()||[]:[]){
      if(t.source!==s||t.seriesId!==id||!taskAllowed(a,t,a.adult,scope))continue;
      const ep=t.episodes.find(e=>ready(e)&&e.epId&&publicId(String(e.epId))===episodeId);
      const meta={taskId:t.id,season:num(t.library?.season)||num(t.season)};
      if(ep)return {...meta,number:confirmedNumber(ep),original:ep.epId,title:t.title,name:text(ep.name)||'第 '+ep.number+' 集',
        index:ep.index,local:true,adult:mature(s,id,t)};
      if(episodeId==='merged'&&t.merged?.status==='done')return {...meta,title:t.title,index:0,name:'合并播放',local:true,merged:true};
    }
    const d=details.get(shortKey(a,s,id,a.adult))||details.get(shortKey(a,s,id,false));
    const episode=d?.pairs.get(episodeId);
    if(!episode?.available)gone();
    return {original:episode.original,title:d.data.title,index:episode.index,name:episode.name,adult:d.data.adult,
      season:num(d.data.season),number:episode.confirmed,cover:d.poster};
  }
  // 不返回档案、管理状态、服务器路径或含片源 URL 的原始分集 ID。
  function localRecord(t,shelf){
    const {source,seriesId,seriesName,title,season,total,ready,addedAt,downloadedAt,contentUpdatedAt,
      adult,groupId,orderPending,orderWatch,orderChanged}=t;
    const out={source,seriesId,seriesName:text(seriesName),title:text(title),season,total,ready,...displayLabels(t),
      addedAt,downloadedAt,contentUpdatedAt,adult,groupId,orderPending,orderWatch,orderChanged};
    for(const key of ['bytes','gaps'])if(Number.isSafeInteger(t[key])&&t[key]>=0)out[key]=t[key];
    if(Number.isSafeInteger(t.pinnedAt)&&t.pinnedAt>0)out.pinnedAt=t.pinnedAt;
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
  return {localAccess,localScope,localRecord,historyRecord,favorites,setFavorite,
    pulse:presence.pulse,forget:presence.forget,conceal:presence.conceal,nowPlaying:presence.nowPlaying,
    playDevices:presence.playDevices,renameDevice:presence.renameDevice,revokeDevice:presence.revokeDevice,
    updates:(a,q)=>updates.page(a,q,favoriteState(a,null,true)),observeDirectory:updates.begin,
    sample:data=>deps.playMetrics?.sample(data),accounts,auth,summary,asset,ticket,browse,play,directory,progress,context,task,taskAllowed,allowed,visible};
}
