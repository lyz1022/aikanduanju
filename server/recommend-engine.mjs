// 纯计算，调用方先隔离账号、访客及内容可见范围。没有全局用户状态，输入只读。
const DAY = 86400000;
const key = it => String(it.source || "") + "|" + String(it.id ?? it.seriesId ?? "");
const list = v => Array.isArray(v) ? v : [];
const unit = n => Math.max(0, Math.min(1, Number(n) || 0));
// 推荐权重始终独立于平台评分。空、布尔值、数组等不能隐式转成星级。
export function platformScore(value) {
  if (typeof value!=="number" && !(typeof value==="string" && /^\d+(?:\.\d+)?$/.test(value.trim()))) return;
  const rating=Number(value);
  if (rating>=.1 && rating<=10) return rating;
}
const add = (map,k,n) => map.set(k,(map.get(k)||0) + n);
const merge = (map,k,n) => map.set(k,Math.max(map.get(k)||0,n));

// 只把有明确含义的标签映射到公共题材。长标题、简介中不搜索「爱」「男」等单字。
const names = [
  "玄幻|玄幻脑洞", "仙侠|修仙|修真|仙侠修炼|仙侠奇缘", "武侠|武林江湖",
  "古装|古代|古风|古装言情|古代言情", "现代|现代言情", "都市|都市脑洞|都市日常", "年代|民国",
  "末世|末日求生", "科幻|星际", "奇幻|奇幻脑洞", "历史|架空历史", "校园|青春校园",
  "悬疑|悬疑脑洞|悬疑推理", "探案|破案|刑侦", "冒险|探险", "推理", "战争|军事",
  "穿越|穿书|穿越时空", "重生|浴火重生", "复仇|报仇雪恨", "逆袭|废柴逆袭|草根逆袭",
  "系统|系统流|系统文", "签到|签到流", "无敌流|开局无敌|无敌文", "金手指", "异能|超能力",
  "游戏世界|游戏异界|游戏动漫", "反派|大反派", "大男主|男频|男生向", "大女主|女强|女性成长",
  "读心|读心术", "师徒|师尊|师门", "甜宠|甜宠恋爱|宠妻", "先婚后爱", "闪婚",
  "家庭|家庭伦理", "婚姻|婚恋", "爱情|恋爱|言情", "虐恋|虐恋情深", "青春", "萌宝|亲子",
  "搞笑|喜剧|轻喜剧|幽默", "热血|热血励志", "爽剧|爽文", "治愈", "烧脑", "轻松", "励志",
  "宫斗|宫廷斗争", "权谋", "豪门|豪门恩怨", "霸总|霸道总裁", "战神", "神医", "赘婿",
  "真人短剧|真人剧|真人", "漫剧|动漫短剧|动态漫", "2D 漫剧|2D动画|2D动漫",
  "3D 漫剧|3D动画|3D动漫|3D版", "AI 短剧|AI剧|AI漫剧", "已完结|完结", "连载中|更新中", "多季"
];
const norm = v => String(v || "").normalize("NFKC").replace(/\s/g,"").toUpperCase();
const canonical = new Map();
for (const group of names) {
  const variants = group.split("|");
  for (const v of variants) canonical.set(norm(v), variants[0]);
}
const selected = values => new Set(list(values).map(v=>canonical.get(norm(v))).filter(Boolean));
const terms = new RegExp([...canonical.keys()].sort((a,b)=>b.length-a.length).join("|"),"g");
const neutral = new Set(["已完结","连载中","多季"]);
export const genres = Object.freeze([...new Set(canonical.values())].filter(t=>!neutral.has(t)));
function extract(item) {
  const out = new Map();
  function scan(text, confidence) {
    const raw = norm(String(text || "").slice(0,500));
    for (const part of raw.match(terms) || []) {
      const tag = canonical.get(part);
      if (confidence < 1 && neutral.has(tag)) continue;
      merge(out,tag,confidence);
    }
  }
  for (const tag of (Array.isArray(item.tags) ? item.tags : [item.tags]).slice(0,24)) scan(tag,1);
  for (const trait of list(item.traits).slice(0,12)) scan(trait,1);
  scan(item.genre,1);
  scan(item.category,1);
  scan(item.title,.32);
  scan(item.desc,.25);
  if (item.finished === true) out.set("已完结",1);
  if (item.finished === false) out.set("连载中",1);
  if (Number(item.season)>1 || list(item.seasons).length>1) out.set("多季",1);
  return new Map([...out].sort((a,b)=>b[1]-a[1]).slice(0,12));
}
export function traitsFor(item) { return [...extract(item).keys()]; }

// 分组仅用于推荐，禁止将推荐分组用于归档、下载或补集。只有已确认的本地组可跨平台关联。
export function showKey(item) {
  if (item.groupId) return "group:" + item.groupId;
  if (item.collectionId) return "collection:" + JSON.stringify([item.source,String(item.collectionId)]);
  return "series:" + key(item);
}
function displayKey(item) {
  if (item.groupId || item.collectionId) return showKey(item);
  const m = String(item.title || "").trim().match(/^(.+?)[\s·_-]*[（(【\[]?(?:第\s*(?:[1-9]\d{0,2}|[一二三四五六七八九十百]+)\s*季|S\d{1,3})[）)】\]]?$/i);
  return m ? "season:" + JSON.stringify([item.source,m[1].trim()]) : showKey(item);
}

function together(tags, fn) {
  for (let i=0;i<tags.length;i++) {
    for (let j=0;j<i;j++) {
      const [a,x] = tags[i], [b,y] = tags[j];
      fn(a<b?a+"|"+b:b+"|"+a, Math.min(x,y));
    }
  }
}

// 一次播放可能有多个进度快照。同集取每次会话的最后状态，跨会话只保留能证实的覆盖率。
function evidence(events, now, recent) {
  const actions = new Map(), sessions = new Map();
  for (const e of events) {
    const days = Math.max(0,(now-e.at)/DAY);
    if (days > (recent ? 14 : 180)) continue;
    const decay = recent ? (days<=3 ? 1 : days<=7 ? .68 : .34) : Math.pow(.5,days/90);
    if (e.kind === "watch") {
      const k = JSON.stringify([key(e),e.episodeId,e.sessionId]);
      if (!(sessions.get(k)?.watchedMs >= e.watchedMs)) sessions.set(k,{...e,decay});
    } else if (!e.auto) merge(actions,e.kind,decay);
  }
  const episodes = new Map(), dates = new Set(), totals = new Map();
  let seconds = 0, recency = 0;
  for (const e of sessions.values()) {
    const confidence = e.decay * (e.auto ? .58 : 1);
    const ep = JSON.stringify([key(e),e.episodeId]);
    const fraction = e.dur > 0 ? unit(e.coveredMs / (1000*e.dur)) : 0;
    const prev = episodes.get(ep);
    if (!prev || fraction > prev.fraction || (fraction === prev.fraction && confidence > prev.confidence)) {
      episodes.set(ep,{fraction,confidence,known:e.dur>0});
    }
    seconds += e.watchedMs/1000 * confidence;
    recency = Math.max(recency,confidence);
    dates.add(Math.floor(e.at/DAY));
    if (e.totalEpisodes>0) merge(totals,key(e),e.totalEpisodes);
  }
  const measured = [...episodes.values()].filter(e => e.known);
  const full = measured.filter(e => e.fraction>=.9);
  const avg = fn => measured.reduce((n,e)=>n+fn(e),0) / Math.max(1,measured.length);
  const coverage = avg(e=>e.fraction*e.confidence);
  const finishes = avg(e=>e.fraction>=.9 ? e.confidence : 0);
  const total = [...totals.values()].reduce((n,v)=>n+v,0);
  const progress = total ? unit(full.length/total)*recency : finishes;
  const duration = .25 * unit(Math.log1p(seconds/60) / Math.log(121));
  const completion = .20 * (.55*coverage+.35*finishes+.10*progress);
  const repeat = .10 * recency * (.65*unit((episodes.size-1)/6)+.35*unit((dates.size-1)/3));
  const sub = .15 * Math.max(actions.get("subscribe")||0, actions.get("follow")||0);
  const favorite = .10 * (actions.get("favorite")||0);
  const intent = .04 * Math.max(actions.get("download")||0, .25*(actions.get("shared")||0));
  // 旧记录只表示看过，没有区间时绝不把播放位置当作实际观看时长。
  const legacy = sessions.size ? 0 : .045 * (actions.get("history")||0);
  const value = duration + completion + repeat + sub + favorite + legacy + intent;
  const kind=actions.get("subscribe")?"订阅":actions.get("follow")?"追剧":favorite?"收藏":
    episodes.size||legacy?"观看":actions.get("download")?"下载":"关联";
  return {value,kind};
}

function portrait(groups, now, recent) {
  const weights = new Map(), pairs = new Map(), reasons = new Map();
  for (const group of groups.values()) {
    const {value,kind} = evidence(group.events,now,recent);
    if (!value) continue;
    const tags = [...group.tags].filter(([tag])=>!neutral.has(tag));
    // 题材额外占 20%，同一部剧无论多少季在该题材只投一次票。
    const vote = value + .20 * unit(value/.25);
    for (const [tag,confidence] of tags) {
      const points = vote*confidence;
      add(weights,tag,points);
      if (!(reasons.get(tag)?.points>=points)) reasons.set(tag,{points,kind});
    }
    together(tags, (pair,strength)=>add(pairs,pair,value*strength));
  }
  for (const map of [weights,pairs]) {
    let peak = .60;
    for (const n of map.values()) peak = Math.max(n,peak);
    for (const [tag,n] of map) map.set(tag,n/peak);
  }
  return {weights,pairs,reasons};
}

function shuffle(key, batch) {
  let h = batch | 0;
  for (let i=0;i<key.length;i++) h = Math.imul(h ^ key.charCodeAt(i),16777619);
  h = Math.imul(h ^ (h>>>16),0x85ebca6b);
  return ((h ^ (h>>>13))>>>0) / 4294967296;
}

// 36 个位置交错分配给长期偏好、近期兴趣、相似组合、新热和探索；某一池为空时回到综合排序。
const pattern = "plpsplpnplpsplpepn" + "plpsplpnpsplpspepn";
export function rankFeed({candidates=[],signals=[],preferences={},seen=[],now=Date.now(),limit=36,batch=0,exclude=[],local=false,groupsByKey,excludedWorks}={}) {
  const prefs = preferences || {}, reset = Number(prefs.resetAt)||0;
  const fresh = e => e && (!reset || e.at>reset);
  const actions = [...list(prefs.feedback),...list(seen)].filter(fresh);
  const events = list(signals).filter(e=>fresh(e) &&
    (e.kind !== "watch" || Number.isFinite(e.watchedMs) && e.watchedMs>10000));
  const info = new Map();
  for (const item of [...list(candidates),...events,...actions]) {
    if (!item) continue;
    const k = key(item), old = info.get(k);
    if (!old) info.set(k,item);
    else if ((item.groupId && !old.groupId) || (item.collectionId && !old.collectionId))
      info.set(k,{...old, groupId:old.groupId||item.groupId,collectionId:old.collectionId||item.collectionId});
  }
  // 本地分季仅以核实的组关联。身份映射仅参与计算，不把本地组名写入公开卡片。
  if(groupsByKey)for(const [k,item] of info){
    const groupId=groupsByKey.get(k);
    if(groupId&&!item.groupId&&!item.collectionId)info.set(k,{...item,groupId});
  }
  const identity = it => showKey(info.get(key(it)) || it);
  const groups = new Map(), watched = new Set(), hidden = new Set(), exposures = new Map(), recentSeen = new Set();
  for (const e of events) {
    const id = identity(e);
    if (e.kind === "watch" || e.kind === "history") watched.add(id);
    if ((e.auto && e.kind!=="watch") || (e.at && now-e.at>180*DAY)) continue;
    if (!groups.has(id)) groups.set(id,{events:[],tags:new Map()});
    const group = groups.get(id);
    group.events.push({...e,at:Number(e.at)||now});
    for (const item of new Set([info.get(key(e)),e])) {
      if (!item) continue;
      for (const [tag,confidence] of extract(item)) merge(group.tags,tag,confidence);
    }
  }
  const long = portrait(groups,now,false), recent = portrait(groups,now,true);
  const manual = selected(prefs.liked);
  const avoid = new Map([...selected(prefs.disliked)].map(t=>[t,1]));
  const stamp = e => e.at>0 ? Math.max(0,now-e.at)/DAY : 0;
  for (const e of actions) {
    const id = identity(e);
    if (e.action==="block" || e.action==="watched" || (e.action==="dislike" && stamp(e)<30)) hidden.add(id);
    if (e.action==="reduceGenre" && genres.includes(e.genre)) avoid.set(e.genre,1);
    if (e.action==="seen" && stamp(e)<14) {
      add(exposures,id,Math.pow(.5,stamp(e)/3));
      if (stamp(e)<3) recentSeen.add(id);
    }
    if (e.action==="less") {
      hidden.add(id);
      const tags = traitsFor({...info.get(key(e)), ...e});
      for (const t of tags) if (!neutral.has(t)) add(avoid,t,.60);
    }
  }
  const interests = new Map();
  const mixed = (a,b,t) => .60*(a.get(t)||0) + .40*(b.get(t)||0);
  for (const tag of new Set([...manual,...long.weights.keys(),...recent.weights.keys()])) {
    const value = (manual.has(tag) ? 1.15 : mixed(long.weights,recent.weights,tag)) - (avoid.get(tag)||0);
    if (value>0) interests.set(tag,value);
  }
  const profile = [...interests].sort((a,b)=>b[1]-a[1]).map(([tag,w])=>({tag,weight:Math.max(1,Math.round(unit(w)*100))}));
  const rows = [], used = new Set(), previous = new Set();
  for (const k of exclude || []) if (info.has(k)) previous.add(displayKey(info.get(k)));
  for (const item of list(candidates)) {
    if (!item || !(item.id ?? item.seriesId)) continue;
    const k = key(item), id = identity(item);
    if (used.has(k) || watched.has(id) || hidden.has(id) || excludedWorks?.has(id)) continue;
    used.add(k);
    const features = extract(item), tags = [...features].filter(([tag])=>!neutral.has(tag));
    let best=0, tag="", latest=0, negative=0, combo=0;
    for (const [t,w] of tags) {
      const value=(interests.get(t)||0)*w;
      if (value>best) { best=value; tag=t; }
      latest=Math.max(latest,(recent.weights.get(t)||0)*w);
      negative=Math.max(negative,unit(avoid.get(t))*w);
    }
    together(tags,(pair,w)=>{combo=Math.max(combo,mixed(long.pairs,recent.pairs,pair)*w);});
    const quality=(platformScore(item.score)||0)/10;
    const popular = .50/(1+rows.length/Math.max(1,candidates.length)) +
      .30*quality + .20*(item.rank>0?1/Math.sqrt(item.rank):0);
    const stale = unit((exposures.get(id)||0)/3);
    const novelty = batch ? shuffle(k,batch) : 0;
    const similar=Math.max(combo,best*.45);
    const common=.13*popular + .11*novelty - .9*negative - .48*stale;
    const value=.65*best+.24*combo+common;
    const display = displayKey(info.get(k));
    if (previous.has(display)) continue;
    const tier = recentSeen.has(id) ? 1 : 0;
    const primary = tag || tags[0]?.[0];
    rows.push({item,display,tier,stale,tag,primary,traits:[...features.keys()],best,latest,combo,
      p:value,l:.64*latest+.18*best+common,s:.65*similar+.23*best+common,
      n:common+.44*popular+.1*best,e:common+.30*(1-unit(best))+.15*novelty});
  }
  const items = [], chosen = new Set(), counts = {personal:0,recent:0,similar:0,popular:0,explore:0};
  const sources = new Map(), topics = new Map();
  let lastTopic = "", lastSource = "";
  const max = Math.min(100,Math.max(0,Math.floor(limit)));
  const cold = !profile.length && !avoid.size;
  while (items.length < max) {
    const i = items.length;
    const slot = cold ? "p" : pattern[i%pattern.length];
    let top, high=-Infinity;
    for (const row of rows) {
      if (chosen.has(row.display)) continue;
      const source=row.item.source, topic=row.primary;
      const fit = slot==="l" ? row.latest : slot==="s" ? row.combo : slot==="e" ? !row.best : true;
      let score = fit ? row[slot] : row.p;
      // 无历史时沿用平台已经排好的候选顺序，首次换批才引入扰动。
      if (cold && !batch) score=-.48*row.stale;
      // 优先新作品，其次近期曝光过的内容。明确看过、已屏蔽及这次换批中出现过的作品不回填。
      if (top && row.tier>top.tier) continue;
      if (!cold || batch) {
        if (topic) score-=.08*Math.sqrt(topics.get(topic)||0) + (lastTopic===topic ? .14:0);
        if (!local && source) score-=.06*Math.sqrt(sources.get(source)||0)+(lastSource===source ? .035:0);
        if (fit && slot!=="p" && slot!=="n") score+=.42;
      }
      if (!top || row.tier<top.tier || score>high) { high=score; top=row; }
    }
    if (!top) break;
    chosen.add(top.display);
    lastTopic=top.primary;
    lastSource=top.item.source;
    add(sources,lastSource,1);
    add(topics,lastTopic,1);
    const t=top.tag, manualTag=manual.has(t);
    const kind=(recent.reasons.get(t)||long.reasons.get(t))?.kind;
    let label="popular", reason=local?"本地未看":"热门", explanation=local?"已下载到本地，尚无有效观看记录。":"从可用平台的精选目录中挑选。";
    if (slot==="e" && !top.best) {
      label="explore";reason="换个口味";explanation="试试平时较少观看的题材。";
    } else if (t && slot!=="n") {
      label=slot==="l" && top.latest ? "recent" : slot==="s" && top.combo ? "similar" : "personal";
      if (manualTag) {
        reason="偏好 · "+t;
        explanation="符合你在偏好中选择的「"+t+"」。";
      } else if (!kind || kind==="关联") {
        reason="题材相近 · "+t;
        explanation="与本机有记录的作品同属「"+t+"」题材。";
      } else {
        reason="根据"+kind+"推荐";
        const basis=kind==="追剧"?"你的追剧记录":"你"+kind+"过的作品";
        explanation="与"+basis+"有相同的「"+t+"」题材。";
      }
      if (top.combo) explanation+="还有相符的题材组合。";
    }
    counts[label]++;
    const out={...top.item,reason,explanation,traits:top.traits};
    const rating=platformScore(out.score);
    if (rating) out.score=rating;
    else delete out.score;
    // 同兴趣画像使用 0–100 强度，不把热度、平台分或随机排序掺入题材匹配。
    if (top.best>0) out.affinity=Math.max(1,Math.round(unit(top.best)*100));
    else delete out.affinity;
    items.push(out);
  }
  return {items,profile,basis:{mode:profile.length?"similar":"popular",seeds:groups.size,total:items.length,counts}};
}
