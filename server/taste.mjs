import {subscriptionActiveSQL} from './season-policy.mjs';
import { fail } from "./errors.mjs";
import {displayRatings} from "./display-ratings.mjs";
import { genres, traitsFor } from "./recommend-engine.mjs";
import { key, list, text, tags, summary, isMature } from "./recommend-pool.mjs";

const day=86400000;
const readJson=raw=>{try{return JSON.parse(raw);}catch{return null;}};
const allowed=values=>[...new Set(list(values).filter(t=>genres.includes(t)))];
const num=(v,max)=>Math.min(max,Math.max(0,Number(v)||0));
const eventKey=e=>JSON.stringify([e.kind,e.source,e.id,e.episodeId||"",e.sessionId||""]);

// 每条分集每次播放覆盖之前的快照。只有播放器提交的真实时间计入观看时长。
function signal(raw, now) {
  const item=summary(raw);
  if (!item || !["watch","download","subscribe","seen"].includes(raw.kind)) return null;
  const base={...item,kind:raw.kind,at:num(raw.at,now)};
  if (raw.kind!=="watch") return base;
  const watchedMs=num(raw.watchedMs,day),dur=num(raw.dur,86400);
  if (watchedMs<=10000 || !text(raw.sessionId,100) || !text(raw.episodeId,1024)) return null;
  const coveredMs=num(raw.coveredMs,dur*1000);
  return {...base,watchedMs,dur,coveredMs,episodeId:text(raw.episodeId,1024),sessionId:text(raw.sessionId,100),
    totalEpisodes:num(raw.totalEpisodes,1e6),complete:dur>0&&coveredMs>=dur*900,auto:raw.auto===true};
}
const feedbackKinds=new Set(["less","dislike","block","watched","reduceGenre"]);
const feedbackKey=f=>f.action==="reduceGenre"?"genre:"+f.genre:"show:"+key(f);
function preferences(input) {
  const liked=allowed(input?.liked),disliked=allowed(input?.disliked).filter(t=>!liked.includes(t));
  const feedback=[];
  for (const f of list(input?.feedback).slice(0,300)) {
    const item=summary(f);
    if (!item || !feedbackKinds.has(f.action)) continue;
    if (f.action==="reduceGenre" && !genres.includes(f.genre)) continue;
    feedback.push({...item,action:f.action,at:Number(f.at)||0,...(f.action==="reduceGenre"&&{genre:f.genre})});
  }
  return {liked,disliked,feedback,resetAt:Number(input?.resetAt)||0};
}

export function createTaste({db,users,downloads,sources,pool,allowed:canRead,localScope,subscriptionUid,now=Date.now}) {
  db?.exec(`CREATE TABLE IF NOT EXISTS taste_events (
    uid INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    k TEXT NOT NULL, stamp INTEGER NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(uid,k));
    CREATE INDEX IF NOT EXISTS taste_recent ON taste_events(uid,stamp DESC);
    CREATE TABLE IF NOT EXISTS taste_settings (
    uid INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, scope INTEGER NOT NULL,
    payload TEXT NOT NULL, PRIMARY KEY(uid,scope));`);
  const save=db?.prepare(`INSERT INTO taste_events VALUES(?,?,?,?) ON CONFLICT(uid,k) DO UPDATE
    SET stamp=excluded.stamp,payload=excluded.payload WHERE excluded.stamp>=taste_events.stamp`);
  const rows=db?.prepare("SELECT payload FROM taste_events WHERE uid=? AND stamp>? ORDER BY stamp DESC LIMIT 1200");
  const prefs=db?.prepare("SELECT payload FROM taste_settings WHERE uid=? AND scope=?");
  const assign=db?.prepare("INSERT OR REPLACE INTO taste_settings VALUES(?,?,?)");
  const has=table=>db?.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
  const subs=has('subscriptions')&&db.prepare(`SELECT source,vod_id id,created_at at,json_extract(state,'$.title') title,json_extract(state,'$.adult') adult
    FROM subscriptions WHERE owner=? AND ${subscriptionActiveSQL}=1 AND json_valid(state)
    AND json_extract(state,'$.expectedSeason') IS NULL ORDER BY created_at DESC LIMIT 400`);
  const offline=has('offline_seen')&&db.prepare("SELECT k,at FROM offline_seen WHERE user_id=? AND seen=1 ORDER BY at DESC LIMIT 600");
  // 目录可能只返回稀疏条目。一个请求内始终使用同一套本地分级证据。
  function snapshot(uid=0){
    const all=downloads?.shelfTasks?.()||[];
    const marked=displayRatings(all,pool.hasMature,sources).has;
    const mature=i=>isMature(i,sources)||marked(key(i))||!!pool.lookup(key(i))?.adult;
    const permit=i=>!!(i?.source&&i.id)&&(!canRead||canRead(uid,
      i.adult!==true&&mature(i)?{...i,adult:true}:i)===true);
    const tasks=[],groupsByKey=new Map(),visible=localScope?.(uid);
    for(const t of all){
      if(visible&&!visible(t.source,t.seriesId))continue;
      const item={source:t.source,id:t.seriesId,title:t.title,adult:t.adult};
      if(!permit(item))continue;
      tasks.push(t);
      if(!t.library?.groupId||t.recovered)continue;
      const k=key(item),group=t.library.groupId;
      groupsByKey.set(k,groupsByKey.has(k)&&groupsByKey.get(k)!==group?null:group);
    }
    return {tasks,groupsByKey,marked,mature,permit};
  }
  const getPrefs=(uid,scope,guest)=>preferences(uid?readJson(prefs?.get(uid,scope)?.payload):guest?.[scope]);
  function update(uid,body,{mature,permit}) {
    const change=body.change||{}, time=now();
    const scope=body.adult===true?1:0;
    if (change.type==="event") {
      if (!uid||!save)throw fail("UNAUTHORIZED","请重新确认账号");
      const settings=[getPrefs(uid,0),getPrefs(uid,1)];
      for(const raw of list(change.events).slice(0,48)){
        const e=signal(raw,time);
        if (!permit(e) || e.at<=settings[Number(mature(e))].resetAt || time-e.at>180*day) continue;
        save.run(uid,eventKey(e),e.at,JSON.stringify(e));
      }
      db.prepare(`DELETE FROM taste_events WHERE uid=? AND (stamp<? OR rowid IN
        (SELECT rowid FROM taste_events WHERE uid=? ORDER BY stamp DESC LIMIT -1 OFFSET 1200))`).run(uid,time-180*day,uid);
      return;
    }
    const input=change.item||change;
    let prefsScope=scope;
    if(["feedback","undo"].includes(change.type)){
      if(!summary(input))throw fail("BAD_INPUT","缺少短剧信息");
      prefsScope=Number(mature(input));
      if(!permit(input)||prefsScope>scope)throw fail("BAD_INPUT","当前内容不可用");
      // 作品后来补上分级的旧反馈仍保存在原范围，只能在当前可见时明确撤销。
      if(change.type==="undo"&&scope&&input.originalScope===0)prefsScope=0;
    }
    const current=getPrefs(uid,prefsScope,body.guest?.prefs);
    // 不可见条目仍归原用户。访客仅回传原数组索引，避免响应携带已隐藏的标题。
    const hidden=f=>!permit(f)||(!scope&&mature(f));
    const prior=current.feedback,retained=[];
    current.feedback=[];
    for(const f of prior)(hidden(f)?retained:current.feedback).push(f);
    if(change.type==="reset") {
      Object.assign(current,preferences({resetAt:time}));
    } else if(change.type==="resetFeedback"){
      // 仅撤销当前可见范围内的推荐反馈。保留类型偏好和已经学习的行为。
      current.feedback=[];
    } else if(change.type==="genres") {
      current.liked=allowed(change.liked);
      current.disliked=allowed(change.disliked).filter(t=>!current.liked.includes(t));
    } else if(["feedback","undo"].includes(change.type)){
      const target=change.type==="undo"?input:{...input,action:change.action,genre:change.genre};
      const index=current.feedback.findIndex(f=>feedbackKey(f)===feedbackKey(target));
      if(change.type==="undo"){
        const original=current.feedback[index];
        if(!original || key(original)!==key(input) || (input.action&&input.action!==original.action) ||
           (input.at!==undefined&&input.at!==original.at) || (!scope&&mature(original)))
          throw fail("BAD_INPUT","反馈已变化，请重新查看");
        current.feedback.splice(index,1);
      } else {
        const {action,genre}=change;
        if(!feedbackKinds.has(action))throw fail("BAD_INPUT","无效的反馈");
        if(action==="reduceGenre" && !(genres.includes(genre)&&traitsFor(input).includes(genre)))
          throw fail("BAD_INPUT","请选择这部剧的题材");
        // 同一题材只降低一次，和同一作品的屏蔽或已看操作可独立撤销。
        if(index>=0)current.feedback.splice(index,1);
        if(current.feedback.length+retained.length>=300)throw fail("BAD_INPUT","推荐反馈已满，请先撤销不再需要的反馈");
        current.feedback.unshift({...summary(input),tags:tags([...list(input.tags),...list(input.traits)]),
          at:Math.max(time,current.resetAt+1),action,...(action==="reduceGenre"&&{genre}),...(prefsScope&&{adult:true})});
      }
    } else throw fail("BAD_INPUT","未知推荐操作");
    if(uid)assign.run(uid,prefsScope,JSON.stringify({...current,feedback:[...current.feedback,...retained]}));
    else if(retained.length){
      const previous=list(body.guest?.prefs?.[prefsScope]?.feedback).slice(0,300);
      const keepFeedback=previous.flatMap((f,i)=>summary(f)&&hidden(f)?[i]:[]);
      return {scope:prefsScope,prefs:current,keepFeedback};
    }
    return {scope:prefsScope,prefs:current};
  }
  function context(user,body,{tasks,mature,permit}) {
    const uid=user?.id, time=now();
    const guest=uid?null:body.guest;
    const history=uid?users.listHistory(uid,160):list(body.seeds).slice(0,100);
    const signals=[];
    for (const e of history) {
      const item=summary(e);
      if(permit(item)) signals.push({...item,kind:"history",at:num(e.at??time,time)});
    }
    // 账号只允许使用自己的资料。未登录者的播放、反馈和主动操作由本浏览器提供。
    const events=(uid?(rows?.all(uid,time-180*day)||[]).map(r=>readJson(r.payload)):
      list(guest?.events).slice(0,600).map(r=>signal(r,time))).filter(permit);
    const library=new Map();
    for(const t of tasks){
      if(!t.source||!t.seriesId) continue;
      const k=key({source:t.source,id:t.seriesId});
      if(!library.has(k))library.set(k,{title:t.title,tags:tags(t.tags),groupId:t.library?.groupId,adult:t.adult});
    }
    if(uid){
      for (const [kind,entries] of [["favorite",users.listFavorites?.(uid)],["follow",users.listFollows?.(uid)]])
        for(const e of list(entries))if(permit(e))signals.push({...summary(e),kind,at:e.at});
      for(const r of offline?.all(uid)||[]){
        const tuple=readJson(r.k);
        if(!Array.isArray(tuple)||tuple.length!==3)continue;
        const item={source:tuple[0],id:tuple[1],kind:"history",at:r.at};
        if(permit(item))signals.push(item);
      }
    }
    // 共享订阅无法证明某一浏览器主动订阅，仅在访客本机确有该剧行为时关联。
    // 账号制这里沿用订阅模块的归属映射，只有主管理员使用原站点的 owner=0。
    const owner=subscriptionUid?(uid?subscriptionUid(uid):null):uid||0;
    const subscriptions=owner==null?[]:(subs?.all(owner)||[]).filter(permit);
    const known=new Set([...signals,...events.filter(e=>e&&e.kind!=="seen")].map(key));
    const subscribed=new Set(subscriptions.map(key));
    for (const e of subscriptions) {
      if(uid||known.has(key(e))) signals.push({...e,kind:uid?"subscribe":"shared"});
    }
    const seen=[];
    for (const e of events) {
      if(!e)continue;
      if(e.kind==="seen"){ if(time-e.at<14*day)seen.push({...e,action:"seen"}); }
      else if(e.kind!=="subscribe"||subscribed.has(key(e))) signals.push(e);
    }
    for(const e of signals){
      const meta=pool.lookup(key(e)),local=library.get(key(e));
      e.tags=tags([...list(e.tags),...list(local?.tags),...list(meta?.tags)]);
      e.title ||= local?.title||meta?.title||"";
      e.groupId ||= local?.groupId||meta?.groupId;
      e.collectionId ||= meta?.collectionId;
      if(local?.adult||mature(e))e.adult=true;
    }
    const scopes=[],marked=[];
    for(const scope of (body.adult===true?[0,1]:[0])){
      const p=getPrefs(uid,scope,guest?.prefs);
      p.feedback=p.feedback.filter(permit);
      if(scope)p.feedback.push(...marked);
      else p.feedback=p.feedback.filter(f=>{
        if(!mature(f))return true;
        marked.push({...f,originalScope:0,adult:true});
        return false;
      });
      scopes.push({preferences:p,signals:signals.filter(e=>Number(!!e.adult)===scope),
        seen:seen.filter(e=>Number(mature(e))===scope)});
    }
    return scopes;
  }
  return {snapshot,context,update};
}
