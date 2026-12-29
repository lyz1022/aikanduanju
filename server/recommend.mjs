// 账号仅通过服务端已验证的会话定位。共享候选没有个人信息，访客上下文只在当次请求内使用。
import { createHash } from "node:crypto";
import { rankFeed, genres, platformScore, showKey } from "./recommend-engine.mjs";
import { createPool, isMature, key, list, summary, tags, text } from "./recommend-pool.mjs";
import { createTaste } from "./taste.mjs";
import { createDailyFeatured } from "./daily-featured.mjs";
import { withTimeout } from "./util.mjs";

const fingerprint=x=>createHash("sha256").update(JSON.stringify(x)).digest("hex");
function interleave(groups,limit,work) {
  const items=[],queues=groups.map(g=>g.items.slice());
  const used=new Set();
  while(items.length<limit && queues.some(q=>q.length)){
    // 两个可见范围独立排序。各自的排除集在排序前生效。
    const preferred=items.length%3===2?1:0;
    const item=queues[queues[preferred]?.length?preferred:queues.findIndex(q=>q.length)].shift();
    const id=work(item);
    if(used.has(id))continue;
    used.add(id);
    items.push(item);
  }
  return items;
}

export function createRecommend({catalog,users,sources,db,downloads,allowed,localScope,subscriptionUid,now=Date.now}) {
  const pool=createPool({catalog,db,sources,now});
  const taste=createTaste({db,users,downloads,sources,pool,allowed,localScope,subscriptionUid,now});
  const featured=createDailyFeatured({db,pool,taste,sources,now});
  const cache=new Map();
  function clear(uid){
    for(const k of cache.keys())if(k.startsWith(uid+":"))cache.delete(k);
  }
  function configure(user,body){
    const uid=user?.id;
    const view=taste.snapshot(uid);
    const patch=body.change ? taste.update(uid,body,view) : null;
    if (body.change && uid) clear(uid);
    if(body.change?.type==="event")return {ok:true};
    if(patch&&!uid)body={...body,guest:{...body.guest,prefs:{...body.guest?.prefs,[patch.scope]:patch.prefs}}};
    const ctx=taste.context(user,body,view);
    const {signals,preferences}=ctx.at(-1);
    const {profile}=rankFeed({signals,preferences,groupsByKey:view.groupsByKey,limit:0,now:now()});
    return {ok:true,profile,genres,adultEnabled:ctx.length===2,
      preferences:{...preferences,feedback:ctx.flatMap(c=>c.preferences.feedback).sort((a,b)=>b.at-a.at)},
      ...(!uid&&patch?{patch}:{})};
  }
  async function forYou({user=null,...body}={}) {
    const adult=body.adult===true;
    const local=body.mode==="local",home=body.mode==="home";
    const limit=home?24:local?100:36;
    const batch=Math.max(0,Math.floor(Number(body.batch)||0))%100000;
    const exclude=list(body.exclude).filter(k=>typeof k==="string"&&k.length<=270).slice(0,5000);
    if(!local)pool.activate(adult);
    let candidates;
    if(home||local){
      // 仅对当前页已获得的目录条目排序，不将客户端提交的数据写回共享候选库。
      candidates=list(body.candidates).slice(0,local?1000:250).flatMap(raw=>{
        const item=summary(raw);
        if(!item||!local&&item.source!==body.source)return [];
        const cover=text(raw.cover,1500);
        return [{...item,cover:/^(?:https?:\/\/|\/api\/cover\?)/i.test(cover)?cover:"",remarks:text(raw.remarks,96),rank:Math.max(0,Number(raw.rank)||0),score:platformScore(raw.score),desc:text(raw.desc,256),adult:isMature(raw,sources) || pool.hasMature(key(item)) || isMature(pool.lookup(key(item)),sources)}];
      });
    } else {
      candidates=pool.values(adult);
      if(!candidates.some(i=>adult||!i.adult) || (!batch && candidates.length<45)) {
        // 缓存足够时完全走本地；冷启动最多短等一轮，慢源自行在后台完成。
        const warm=pool.popular();
        if(!candidates.length||!candidates.some(i=>adult||!i.adult))
          await withTimeout(warm,3500,"等待候选超时").catch(()=>{});
        else await withTimeout(warm,350,"候选预热中").catch(()=>{});
        candidates=pool.values(adult);
      }
    }
    // 候选缓存只复用公开目录。每次按最新授权过滤后才允许查个人结果缓存。
    const view=taste.snapshot(user?.id);
    candidates=candidates.filter(view.permit).map(i=>!i.adult&&view.marked(key(i))?{...i,adult:true}:i);
    const scopes=taste.context(user,body,view),stamp=now();
    const signature=user?.id && !local && !home && user.id+":"+fingerprint([pool.revision,adult,batch,exclude,scopes,[...view.groupsByKey],candidates.map(i=>[key(i),isMature(i,sources)])]);
    const cached=signature&&cache.get(signature);
    if(cached && stamp-cached.at<120000)return {...cached.value,cached:true};
    // 两个可见范围的兴趣独立计算，仅对已核实的同一作品统一处理排除、换批和去重。
    const work=i=>showKey(!i.groupId&&!i.collectionId&&view.groupsByKey.has(key(i))?
      {...i,groupId:view.groupsByKey.get(key(i))}:i);
    const prior=new Set(exclude),excluded=new Set();
    for(const {preferences} of scopes)for(const entry of preferences.feedback){
      if(entry.action==="watched"||entry.action==="block"){
        prior.add(key(entry));
        excluded.add(work(entry));
      }
    }
    for(const item of candidates)if(prior.has(key(item)))excluded.add(work(item));
    const groups=scopes.map(({preferences,signals,seen},scope)=>{
      const available=candidates.filter(i=>Number(isMature(i,sources))===scope);
      return rankFeed({candidates:available,signals,preferences:{...preferences,feedback:[...preferences.feedback,...seen]},
        now:stamp,limit,batch,exclude,local,groupsByKey:view.groupsByKey,excludedWorks:excluded});
    });
    const items=interleave(groups,limit,work).map(({stamp, visibilitySchema, ...it})=>({...it,
      sourceName:text(sources?.get?.(it.source)?.name || (it.source==="hongguo"?"红果短剧":it.source))}));
    const basis={mode:groups.some(g=>g.profile.length)?"similar":"popular",total:items.length,
      exhausted:!items.length && !!exclude.length,
      seeds:groups.reduce((n,g)=>n+g.basis.seeds,0)};
    const value={items,basis,generatedAt:stamp,cached:false};
    if(signature) {
      cache.set(signature,{at:stamp,value});
      if(cache.size>70)cache.delete(cache.keys().next().value);
    }
    return value;
  }
  return {forYou,featured,configure,hasMatureKey:pool.hasMature,observe:pool.observe,start:pool.activate,stop:pool.stop};
}
