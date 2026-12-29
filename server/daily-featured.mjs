// 首页精选独立于「猜你喜欢」的曝光和观看记录。只在服务端已有的当前平台候选内选片。
import {createHash,randomUUID} from 'node:crypto';
import TitleSearch from '../web/title-search.js';
import {rankFeed,platformScore,traitsFor} from './recommend-engine.mjs';
import {key,isMature,list} from './recommend-pool.mjs';
import {isArchivedSource} from './source-archive.mjs';
import {fail} from './errors.mjs';

const DAY=86400000;
// 北京时间凌晨四点换日。用同一次服务端时钟生成日期和剩余时间，不依赖浏览器或容器时区。
const OFFSET=4*3600000;
const dayOf=stamp=>Math.floor((stamp+OFFSET)/DAY);
const slots=['hot','hot','new','new','personal','explore'];
const neutral=new Set(['已完结','连载中','多季']);
const overlaps=(set,keys)=>keys.some(k=>set.has(k));
function add(set,keys){for(const k of keys)set.add(k);}
function aliases(item,groups){
  const k=key(item),group=groups.get(k),out=['id:'+k];
  if(group)out.push('group:'+group);
  if(item.collectionId)out.push('collection:'+item.source+'|'+item.collectionId);
  // 仅用于同平台展示去重。去掉明确季号，绝不用于授权、归档或认领文件。
  const name=TitleSearch.compile(item.title).key;
  if(name)out.push('name:'+item.source+'|'+name);
  return out;
}
function portrait(scope,groupsByKey,now){
  const {preferences={},signals=[]}=scope;
  const {profile}=rankFeed({preferences,signals,groupsByKey,now,limit:0});
  const weights=new Map(profile.map(p=>[p.tag,p.weight/100]));
  const avoid=new Set(preferences.disliked);
  const hidden=new Set(),started=new Set(),seen=new Map();
  const active=e=>!preferences.resetAt||e.at>preferences.resetAt;
  for(const e of list(preferences.feedback).filter(active)){
    if(e.action==='reduceGenre')avoid.add(e.genre);
    if(['block','less','watched'].includes(e.action)||e.action==='dislike'&&now-e.at<30*DAY)
      add(hidden,aliases(e,groupsByKey));
  }
  for(const e of signals.filter(active)){
    if(e.kind==='watch'||e.kind==='history')started.add(key(e));
  }
  for(const e of list(scope.seen).filter(active))seen.set(key(e),e.at);
  return {weights,avoid,hidden,started,seen};
}
function valueFor(row,slot,topics){
  const {quality,hot,fresh,personal,novelty,avoided,topic,exposed}=row;
  const qualityBase=.28*quality+.26*novelty-.85*avoided-.21*exposed;
  const diversity=topic ? .19*(topics.get(topic)||0) : 0;
  const score=slot==='hot' ? 1.32*hot+.22*personal+.1*fresh :
    slot==='new' ? 1.36*fresh+.18*personal+.08*hot :
    slot==='personal' ? 1.42*personal+.12*(hot+fresh) :
    .64*novelty+.28*(1-personal)+.15*(1-hot)+.24*quality;
  return qualityBase+score-diversity;
}

// 先限定本批可用范围，再比较每个位置的推荐分。候选不足时依次放宽曝光历史，
// 不放宽分级、平台授权、明确的负反馈或同一批次的系列去重。
export function pickFeatured({candidates,scopes,now,seed,groupsByKey=new Map(),downloaded=new Set(),
    completed=new Set(),shown=new Map(),fixed=[],previous=[]}){
  const day=dayOf(now),views=scopes.map(scope=>portrait(scope,groupsByKey,now));
  const rows=[],byId=new Map(),recent=new Map(),prior=new Set();
  for(const item of candidates){
    const view=views[Number(!!item.adult)],k=key(item),names=aliases(item,groupsByKey);
    if(!view||!item.title?.trim()||item.playable===false||byId.has(item.id))continue;
    if(shown.has(item.id))for(const name of names)recent.set(name,Math.max(recent.get(name)??-Infinity,shown.get(item.id)));
    if(previous.includes(item.id))add(prior,names);
    if(overlaps(view.hidden,names)||completed.has(k))continue;
    const tags=traitsFor(item).filter(tag=>!neutral.has(tag));
    const affinities=tags.map(t=>view.weights.get(t)||0).sort((a,b)=>b-a);
    const age=item.publishedAt&&item.publishedAt<=now?(now-item.publishedAt)/DAY:Infinity;
    const rank=n=>n>0?1/Math.sqrt(n):0;
    const row={item,names,topic:tags[0],quality:(platformScore(item.score)||0)/10,
      hot:rank(item.hotRank)+.28*(item.heatGrowth||0),
      fresh:Math.max(rank(item.newRank),age<=30?Math.pow(.5,age/9):0),
      personal:Math.min(1,(affinities[0]||0)+.24*(affinities[1]||0)),
      avoided:Number(tags.some(t=>view.avoid.has(t))),seenAt:view.seen.get(k),
      familiar:downloaded.has(k)||view.started.has(k),
      novelty:createHash('sha256').update(seed+'\0'+k).digest().readUInt32BE()/4294967296};
    byId.set(item.id,row);rows.push(row);
  }
  const taken=new Set(),topics=new Map(),selected=[];
  function choose(row){
    add(taken,row.names);
    if(row.topic)topics.set(row.topic,(topics.get(row.topic)||0)+1);
    selected.push(row.item);
  }
  // 当日位置固定，但每次都从本次仍合规的候选取回卡片，绝不回放历史标题或旧地址。
  for(const id of fixed){
    const row=byId.get(id);
    if(row&&!overlaps(taken,row.names)&&selected.length<slots.length)choose(row);
  }
  for(const row of rows){
    const age=day-Math.max(...row.names.map(n=>recent.get(n)??-Infinity));
    row.exposed=Math.max(age<=7?(8-age)/5:0,row.seenAt&&now-row.seenAt<=7*DAY ? .6 : 0);
    // 当前一批最后复用。上三天出现过的系列只有在库存不足时才会重新排入。
    // 不足三整天的候选量时，优先重新使用最早展示的剧，而非反复选中榜首。
    row.tier=overlaps(prior,row.names)?(previous.includes(row.item.id)?10:11):
      (age<=3?(4-age)*2:0)+Number(row.familiar);
  }
  while(selected.length<slots.length){
    const slot=slots[selected.length];
    let next,best;
    for(const row of rows){
      if(overlaps(taken,row.names)||next&&row.tier>next.tier)continue;
      const score=valueFor(row,slot,topics);
      if(!next||row.tier<next.tier||score>best){next=row;best=score;}
    }
    if(!next)break;
    choose(next);
  }
  const spare=rows.find(r=>!overlaps(taken,r.names))?.item.id;
  return {items:selected,canShuffle:!!spare,spare};
}

// 仅从有效的逐集观看证据确认已看完。最后一次进度或看完一集不足以代表整季。
function viewingEvidence(view,scopes,source,completedRows,offlineRows){
  const downloaded=new Set(),completed=new Set(),finished=new Map(),totals=new Map();
  const seen=(k,episode)=>{
    if(!episode)return;
    if(!finished.has(k))finished.set(k,new Set());
    finished.get(k).add(String(episode));
  };
  const total=(k,n)=>{if(Number.isSafeInteger(n)&&n>0)totals.set(k,Math.max(totals.get(k)||0,n));};
  const local=[];
  for(const t of view.tasks){
    if(t.source!==source||!t.seriesId)continue;
    const k=key({source,id:t.seriesId});
    if(t.merged?.status==='done'&&t.merged.file||
       t.episodes?.some(ep=>ep.status==='done'&&ep.file&&ep.bytes>0&&!ep.superseded))downloaded.add(k);
    total(k,t.totalEpisodes);
    if(t.archiveList?.complete&&t.archiveList.total>0&&t.archiveList.rows?.length===t.archiveList.total){
      total(k,t.archiveList.total);
      local.push([k,t.archiveList]);
    }
  }
  for(const {signals,preferences} of scopes)for(const e of signals){
    if(e.kind!=='watch'||e.source!==source||e.at<=preferences.resetAt)continue;
    total(key(e),e.totalEpisodes);
    if(e.complete)seen(key(e),e.episodeId);
  }
  for(const [k,n] of totals)if(finished.get(k)?.size===n)completed.add(k);
  if(local.length){
    for(const row of completedRows()||[])seen(key({source,id:row.series}),row.episode);
    for(const row of offlineRows()||[]){
      let tuple;
      try{tuple=JSON.parse(row.k);}catch{continue;}
      if(Array.isArray(tuple)&&tuple.length===3&&tuple[0]===source)seen(key({source,id:tuple[1]}),tuple[2]);
    }
    for(const [k,archive]of local)if(archive.total===totals.get(k)&&archive.rows.every(ep=>finished.get(k)?.has(String(ep.id))))completed.add(k);
  }
  return {completed,downloaded,totals};
}

export function createDailyFeatured({db,pool,taste,sources,now=Date.now}){
  // 每账号、平台、显示范围只有一行。只存最近 7 天和当日的剧号，不存画像、海报、剧名或播放地址。
  db?.exec('CREATE TABLE IF NOT EXISTS daily_featured(uid INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,'+
    'source TEXT NOT NULL,scope INTEGER NOT NULL,day INTEGER NOT NULL,batch TEXT NOT NULL,selection TEXT NOT NULL,shown TEXT NOT NULL,'+
    'PRIMARY KEY(uid,source,scope)) WITHOUT ROWID');
  const read=db?.prepare('SELECT * FROM daily_featured WHERE uid=? AND source=? AND scope=?');
  const write=db?.prepare('INSERT OR REPLACE INTO daily_featured VALUES(?,?,?,?,?,?,?)');
  const has=table=>db?.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table);
  const done=has('history_completed')&&db.prepare('SELECT series,episode FROM history_completed WHERE user_id=? AND source=?');
  const offline=has('offline_seen')&&db.prepare('SELECT k FROM offline_seen WHERE user_id=? AND seen=1');
  // 只记一个可供换批的候选 ID。当日重复进首页复核这七条就足够。
  // 任何一部失效、被屏蔽或不再允许访问，都回到完整的当前平台候选中重新选择。
  const reserves=new Map();
  return function featured({user,source,adult=false,batch}){
    if(!user?.id)throw fail('UNAUTHORIZED','请先登录');
    if(typeof source!=='string'||!/^[\w.-]{1,70}$/.test(source)||isArchivedSource(source)||sources?.get&&!sources.get(source))
      throw fail('BAD_INPUT','精选平台不可用');
    const stamp=now(),day=dayOf(stamp),scope=Number(adult===true);
    pool.activate(!!scope);
    const who=[user.id,source,scope],saved=read?.get(...who);
    const current=saved?.day===day?JSON.parse(saved.selection):[];
    const shown=new Map((saved?JSON.parse(saved.shown):[]).filter(([,d])=>d<=day&&day-d<=7));
    const view=taste.snapshot(user.id);
    const scopes=taste.context(user,{adult:!!scope},view);
    const evidence=viewingEvidence(view,scopes,source,()=>done?.all(user.id,source),()=>offline?.all(user.id));
    // 同步读写之间不等待上游。两个标签页提交同一个旧批号，只有第一个可以推进。
    const advance=!!batch&&batch===saved?.batch&&saved.day===day;
    const args={scopes,now:stamp,groupsByKey:view.groupsByKey,shown,...evidence,
      seed:JSON.stringify([...who,day,advance?batch:''])};
    function select(ids){
      const candidates=pool.featured(source,!!scope,ids).filter(it=>it.source===source&&view.permit(it))
        .map(it=>!it.adult&&view.marked(key(it))?{...it,adult:true}:it)
        .filter(it=>scope||!isMature(it,sources));
      for(const it of candidates){
        // 片单新增了集数，不能把之前看完的部分视作整季完播。
        if(it.totalEpisodes>evidence.totals.get(key(it)))evidence.completed.delete(key(it));
      }
      const next=pickFeatured({...args,candidates,fixed:advance?[]:current,previous:advance?current:[]});
      return advance&&!next.canShuffle?pickFeatured({...args,candidates,fixed:current}):next;
    }
    const reserve=!advance&&current.length===slots.length&&reserves.get(saved.batch);
    const reuse=reserve&&select([...current,reserve]);
    const result=reuse?.canShuffle&&reuse.items.every((it,i)=>it.id===current[i])?reuse:select();
    const {items,canShuffle}=result,selection=JSON.stringify(items.map(it=>it.id));
    let token=saved?.batch;
    if(saved?.day!==day||saved.selection!==selection){
      token=randomUUID();
      if(saved)reserves.delete(saved.batch);
      for(const it of items){shown.delete(it.id);shown.set(it.id,day);}
      // 空片单也保留批号，火龙核验轮询不会误判为反复换批。没有选中剧目就没有曝光。
      write?.run(...who,day,token,selection,JSON.stringify([...shown].slice(-5000)));
    }
    if(canShuffle){
      reserves.set(token,result.spare);
      if(reserves.size>256)reserves.delete(reserves.keys().next().value);
    }
    const daily={date:new Date(day*DAY).toISOString().slice(0,10),serverTime:stamp,
      nextAt:(day+1)*DAY-OFFSET,batch:token,canShuffle};
    return {daily,items:items.map(({id,title,tags,cover,remarks,score,desc,year,season,collectionId,totalEpisodes,adult})=>
      ({source,id,title,tags,cover,remarks,desc,...(score&&{score}),...(adult&&{adult}),
        ...(year&&{year}),...(season&&{season}),...(collectionId&&{collectionId}),...(totalEpisodes&&{totalEpisodes})}))};
  };
}
