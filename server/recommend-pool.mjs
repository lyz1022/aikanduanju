// 只索引平台公开目录，不把搜索词、个人片单或本地文件路径写入共享候选。
import { platformScore } from "./recommend-engine.mjs";
import { withTimeout } from "./util.mjs";
import { randomUUID } from "node:crypto";
import { isArchivedSource } from "./source-archive.mjs";

const HOUR=3600000, AGE=7*24*HOUR, LIMIT=5000;
const marked = /(?:^|[^0-9])18\s*[+＋]|仅限成年|仅供成年|成人专属|成人短剧|成人内容|未满\s*18\s*岁/;
const mature = new Set(["huangguo","huangtao","huangdou","huangju","heitao","jinguoduanju","duanju-one","yeguo"]);
export const list = v => Array.isArray(v)?v:[];
export const key = i => i.source+"|"+i.id;
export const text = (v,max=180) => typeof v==="string"||typeof v==="number"?String(v).slice(0,max):"";
export function tags(v) {
  return [...new Set(list(v).map(t=>text(t,32).trim()).filter(Boolean))].slice(0,16);
}
export function isMature(item, sources) {
  const flag=v=>v===true || v===1 || v==="1" || v==="true";
  const mark=v=>marked.test(String(v??"").normalize("NFKC"));
  const tagMark=v=>(Array.isArray(v)?v:[v]).some(tag=>tag && typeof tag==="object"
    ? [tag.name,tag.label,tag.text,tag.title].some(mark) : mark(tag));
  const markedRow=r=>r && (flag(r.adult)||flag(r.isAdult)||
    [r.name,r.title,r.sourceName,r.type_name,r.seriesName,r.library?.seriesName,r.rating,r.remarks,r.desc,r.badge,
     r.tname,r.content,r.statusTags,r.classificationTags,r.category_list,r.vod_name,r.vod_class,r.vod_tag,r.vod_tags,r.vod_remarks,r.vod_content,r.description,r.tags,r.tag,r.bang].some(tagMark));
  return !!(markedRow(item) || markedRow(item?.video_data) || [item?.source,item?.archiveSource,item?.sourceId].some(id=>
    id && (mature.has(String(id).trim().toLowerCase()) || sources?.hub?.latest?.(id)?.adult || markedRow(sources?.get?.(id)))));
}
export function summary(i) {
  if (!i || typeof i.source!=="string" || !/^[\w.-]{1,70}$/.test(i.source) || !text(i.id,180)) return null;
  return {source:String(i.source),id:text(i.id),title:text(i.title),tags:tags(i.tags),
    ...(i.groupId && {groupId:text(i.groupId)}), ...(i.collectionId && {collectionId:text(i.collectionId)}),
    ...(i.adult===true && {adult:true})};
}

// 只有明确的榜单、排序和频道才提供位置依据。浏览分类、核验入库顺序都不代表热度。
const recentTab=/^(最新(?:短剧|漫剧|上线|上架)?|新剧榜?|最近更新|上新|新上线)$/;
const hotTab=/^(最热|热播(?:剧|榜)?|热门(?:推荐)?|推荐榜|人气榜|精选榜|短剧精选|短剧推荐)$/;
const positive=n=>Number.isSafeInteger(n)&&n>0?n:undefined;
function channel(data,context,source,featured){
  if(source==="huolong")return; // 火龙分类尾部还补入其它可用剧，只用实时核验榜。
  const home=context.kind==="home"||(!data.recommend&&!data.tid&&Array.isArray(data.classes));
  const tid=String(context.tid||data.tid||data.homeTid||"");
  if(source==="huangju"&&tid==="new")return "new";
  if(featured)return "hot";
  if(source==="hongguo"){
    if(tid==="short"&&Number(context.sortType)===2)return "new";
    if(home||data.recommend||/^rank_(?:hot|human|comic|ai)$/.test(tid)||
      tid==="short"&&(!context.sortType||Number(context.sortType)===1))return "hot";
  }
  if(source==="haokan"&&tid==="2")return "new";
  if(source==="huangguo"&&/^latest-(?:duanju|manju)$/.test(tid))return "new";
  if(source==="huangtao"&&tid==="updates")return "new";
  if(source==="haokan"&&tid==="1")return "hot";
  if(source==="huangju"&&["completed","hot"].includes(tid))return "hot";
  if(source==="hema"&&home)return "hot";
  if(["huangguo","huangtao"].includes(source)&&
      ["recommended","rank:hot","rank:recommend","rank:week"].includes(tid))return "hot";
  const name=context.name||list(data.classes).find(c=>c.id===tid)?.name;
  return recentTab.test(name)?"new":hotTab.test(name)?"hot":undefined;
}
function heatValue(raw){
  const parts=/^(\d+(?:\.\d+)?)\s*([万亿]?)\s*(?:热度)?$/.exec(text(raw,48).trim());
  if(parts)return positive(Math.round(Number(parts[1])*({"万":1e4,"亿":1e8}[parts[2]]||1)));
}
function signal(prev,raw,version,stamp,kind,position){
  const next={...prev,version,firstSeenAt:prev?.firstSeenAt??stamp};
  // 日期只认显式的秒或毫秒时间戳，不能把入池时刻、上传年份或剧号充当首播日。
  const published=String(raw.publishedAt??"");
  const time=/^\d{10}$/.test(published)?Number(published)*1000:/^\d{13}$/.test(published)?Number(published):0;
  if(time>0&&time<=stamp)next.publishedAt=time;
  if(typeof raw.playable==="boolean")next.playable=raw.playable;
  if(positive(raw.season))next.season=raw.season;
  if(positive(raw.totalEpisodes))next.totalEpisodes=raw.totalEpisodes;
  if(raw.year)next.year=text(raw.year,16);
  // 目录层把稀疏页缺省分值与名次规范为 0。仅精选保留先前的有效证据，
  // 其它接口仍使用当次平台值。显式撤销或非法值不继续展示旧评分。
  if(positive(raw.rank))next.rank=raw.rank;
  if(raw.score!==undefined&&raw.score!==0)next.score=platformScore(raw.score);
  const rank=positive(raw.rank)||position;
  if(kind&&rank&&(rank!==next[kind+"Rank"]||stamp-next[kind+"At"]>=60000)){
    next[kind+"Rank"]=rank;
    next[kind+"At"]=stamp;
  }
  // 同一作品的有效热度样本至少隔一小时，日内正增长按比例计，重复读取不当成增长。
  const heat=heatValue(raw.heat);
  if(heat&&(!next.heat||stamp-next.heatAt>=HOUR)){
    if(next.heat&&stamp-next.heatAt<=24*HOUR)next.heatGrowth=Math.min(1,Math.max(0,heat/next.heat-1));
    else delete next.heatGrowth;
    next.heat=heat;next.heatAt=stamp;
  }
  return next;
}

function channels(source,home,genres,time){
  const groups=list(home.classes);
  const fast=groups.filter(t=>t.group==="rank"||/最新|热播|更新|人气|热门/.test(t.name));
  // 复用原有的拉取位置。红果热榜已从推荐池取得，好看首页就是热播，
  // 火龙启动首页时已发现最新榜。替换重复请求，不增加后台并行度。
  const swap={hongguo:["rank_hot","short"],haokan:["1","2"],huolong:["new","hot"]}[source];
  if(swap){
    const pos=fast.findIndex(t=>t.id===swap[0]),tab=groups.find(t=>t.id===swap[1]);
    if(pos>=0&&tab&&!fast.includes(tab))fast.splice(pos,1,tab);
  }
  const pages=fast.slice(0,4);
  if(!genres)return pages;
  const slow=groups.filter(t=>!fast.includes(t)&&t.id!==home.homeTid&&t.id!==swap?.[0]);
  const rotate=slow.length?Math.floor(time/(24*HOUR))*6%slow.length:0;
  return pages.concat([...slow.slice(rotate),...slow.slice(0,rotate)].slice(0,8));
}

export function createPool({db,sources,catalog,now=Date.now}) {
  const pool=new Map(),facts=new Map(),scripts=new WeakMap();
  function version(entry){
    // 自装脚本可用同一个版本号重新安装，旧实例的缓存不能被新实例认领。
    if(entry?.type==="js"&&!entry.builtin&&!scripts.has(entry))scripts.set(entry,randomUUID());
    return JSON.stringify([entry?.type,entry?.version,entry?.builtin,entry?.builtinHash,scripts.get(entry)]);
  }
  let revision=0, timer, stopped=false, running=false, warming;
  db?.exec("CREATE TABLE IF NOT EXISTS taste_catalog(k TEXT PRIMARY KEY, entry TEXT NOT NULL, stamp INTEGER NOT NULL)");
  // 单独保存明确正向标记，仅有作品键，不保存标题、用户或媒体。候选淘汰不删除它。
  db?.exec("CREATE TABLE IF NOT EXISTS taste_mature_keys(k TEXT PRIMARY KEY) WITHOUT ROWID");
  const remember=db?.prepare("INSERT OR IGNORE INTO taste_mature_keys(k) VALUES(?)");
  const find=db?.prepare("SELECT 1 FROM taste_mature_keys WHERE k=?");
  const memory=db?null:new Set();
  const hasMature=k=>db?!!find.get(k):memory.has(k);
  const rememberMature=k=>db?remember.run(k):memory.add(k);
  const insert=db?.prepare("INSERT OR REPLACE INTO taste_catalog VALUES(?,?,?)");
  const drop=db?.prepare("DELETE FROM taste_catalog WHERE k=?");
  db?.exec("SAVEPOINT taste_mature_migrate");
  try {
    for (const row of db?.prepare("SELECT * FROM taste_catalog ORDER BY stamp").all()||[]) {
      let parsed;
      try { parsed=JSON.parse(row.entry); }
      catch { drop.run(row.k); continue; }
      const {daily,...fields}=parsed||{};
      if(daily)facts.set(row.k,daily);
      const entry={...fields,stamp:row.stamp};
      // 数据库写错误不能把有效行误判成 JSON 损坏。
      if (isMature(entry,sources)) rememberMature(row.k);
      if (hasMature(row.k)) entry.adult=true;
      pool.set(row.k,entry);
    }
  } catch(error) {
    db?.exec("ROLLBACK TO taste_mature_migrate");
    throw error;
  } finally {db?.exec("RELEASE taste_mature_migrate");}
  function prune(){
    const cutoff=now()-AGE;
    for (const [k,row] of pool) {
      if (pool.size<=LIMIT && row.stamp>cutoff) break;
      pool.delete(k);facts.delete(k);drop?.run(k);revision++;
    }
  }
  prune();
  function ingest(data,label="",context={}) {
    if (stopped || !data) return;
    if(context.entry&&sources?.get?.(data.source)!==context.entry)return;
    const stamp=now();
    const groups=[list(data.items),list(data.featured)];
    if (!groups.some(rows=>rows.length)) return;
    const rows=data.stale?[]:groups.flatMap((items,group)=>items.slice(0,group?Math.max(0,150-groups[0].length):150)
      .map((raw,i)=>({raw,group,position:(data.page||1)===1?i+1:undefined})));
    const firstTag=["qimao","xifan"].includes(data.source)&&!data.tid?data.classes?.[0]?.name:"";
    const tag=label||firstTag||"";
    const staged=new Map();
    db?.exec("SAVEPOINT taste_ingest");
    try {
      // 公开目录的完整正向证据独立于候选的新鲜度和容量。
      // 流式遍历两个数组，不复制完整目录，也不索引个人请求中的候选。
      const markedLabel=isMature({tags:[tag,context.name]},sources);
      for(const group of groups) for(const raw of group) {
        if (!raw || typeof raw!=="object") continue;
        const source=data.source||raw.source||"hongguo";
        if (sources?.get && !sources.get(source)) continue;
        if (!markedLabel && !isMature({...raw,source},sources)) continue;
        const item=summary({...raw,source});
        if(item) rememberMature(key(item));
      }
      for (const {raw,group,position} of rows) {
        if (!raw || typeof raw!=="object") continue;
        const source=data.source||raw.source||"hongguo";
        const entry=sources?.get?.(source);
        if (raw.source&&raw.source!==source||sources?.get&&!entry||isArchivedSource(source)) continue;
        const item=summary({...raw,source});
        if (!item) continue;
        const k=key(item), v=version(entry);
        const old=staged.get(k)?.daily||facts.get(k);
        const same=old?.version===v;
        const prev=same?(staged.get(k)?.row||pool.get(k)):undefined;
        const kind=channel(data,context,source,group);
        // 红果综合推荐按评分混排多条榜单，该响应的下标不能当作真实热榜名次。
        const mixed=source==="hongguo"&&data.recommend;
        const daily=signal(same?old:null,raw,v,stamp,kind,mixed?undefined:position);
        if (!item.title && db) continue;
        const cover=text(raw.cover,1500);
        const row={...item, cover:/^(?:https?:\/\/|\/api\/cover\?)/i.test(cover)?cover:prev?.cover||"",
          ...(prev?.collectionId&&!item.collectionId&&{collectionId:prev.collectionId}),
          ...(prev?.groupId&&!item.groupId&&{groupId:prev.groupId}),
          tags:tags([...item.tags,tag,...(prev?.tags||[])]),remarks:text(raw.remarks,96)||prev?.remarks||"",desc:text(raw.desc,300)||prev?.desc||"",
          score:platformScore(raw.score),adult:hasMature(k) || !!prev?.adult,
          rank:raw.rank||0,stamp,visibilitySchema:1};
        if (prev?.visibilitySchema===1 && stamp-prev.stamp<60000 && prev.score===row.score && prev.cover===row.cover &&
            prev.adult===row.adult && prev.tags.join()===row.tags.join()&&prev.title===row.title&&prev.remarks===row.remarks&&
            prev.rank===row.rank&&prev.collectionId===row.collectionId&&prev.groupId===row.groupId&&prev.desc===row.desc&&
            JSON.stringify(old)===JSON.stringify(daily)) continue;
        insert?.run(k,JSON.stringify({...row,daily}),stamp);
        staged.set(k,{row,daily});
      }
    } catch(error) {
      db?.exec("ROLLBACK TO taste_ingest"); throw error;
    } finally {db?.exec("RELEASE taste_ingest");}
    for(const [k,{row,daily}] of staged){ pool.delete(k);pool.set(k,row);facts.set(k,daily);revision++; }
    prune();
  }
  function observe(data,label,context){
    try { ingest(data,label,context); } catch { console.warn('{"event":"taste_index_skipped"}'); }
    if (!data) return data;
    const decorate=raw=>{
      if(!raw || typeof raw!=="object") return raw;
      const source=data.source||raw.source||"hongguo";
      const item=summary({...raw,source});
      return isMature({...raw,source},sources) || (item && hasMature(key(item))) ? {...raw,adult:true}:raw;
    };
    // 不写回目录缓存；当前响应只补正标记。
    return {...data,...(Array.isArray(data.items)&&{items:data.items.map(decorate)}),
      ...(Array.isArray(data.featured)&&{featured:data.featured.map(decorate)})};
  }
  // 旧索引可能已丢失唯一标记；关闭时仅用重新观察的记录，旧行不删除。
  const withEvidence=i=>i && !i.adult && hasMature(key(i)) ? {...i,adult:true}:i;
  const values=(adult=false)=>[...pool.values()].filter(i=>(adult || i.visibilitySchema===1) && i.stamp>now()-AGE && (!sources?.get||sources.get(i.source))).map(withEvidence);
  // 每次展示都复核注册实例、分级与火龙的逐集有效性。内部信号不进入普通推荐和偏好接口。
  function featured(source,adult=false,ids){
    const entry=sources?.get?.(source);
    if(!source||isArchivedSource(source)||entry?.type==="local"||sources?.get&&!entry)return [];
    if(!adult&&isMature({source},sources))return [];
    const v=version(entry),time=now(),rows=[];
    const fire=source==="huolong"?sources?.runtime?.(source):null;
    const ranks=fire?.featuredRanks?.();
    const fresh=at=>time>=at&&time-at<24*HOUR;
    const candidates=ids?ids.map(id=>pool.get(key({source,id}))):pool.values();
    for(const row of candidates){
      if(!row||row.source!==source||!row.title||row.stamp>time||time-row.stamp>=AGE||row.visibilitySchema!==1)continue;
      const k=key(row);
      const f=facts.get(k);
      if(f?.version!==v||f.playable===false||source==="huolong"&&!fire?.isVerified?.(row.id))continue;
      const card=withEvidence(row);
      if(!adult&&isMature(card,sources))continue;
      const hotRank=fire?ranks?.hot?.get(row.id):fresh(f.hotAt)&&f.hotRank;
      const newRank=fire?ranks?.new?.get(row.id):fresh(f.newAt)&&f.newRank;
      rows.push({...card,rank:f.rank||0,score:f.score,firstSeenAt:f.firstSeenAt,...(f.year&&{year:f.year}),
        ...(f.publishedAt&&{publishedAt:f.publishedAt}),
        ...(f.season&&{season:f.season}),...(f.totalEpisodes&&{totalEpisodes:f.totalEpisodes}),
        ...(hotRank&&{hotRank}),...(newRank&&{newRank}),
        ...(fresh(f.heatAt)&&f.heatGrowth!==undefined&&{heatGrowth:f.heatGrowth})});
    }
    return rows;
  }
  async function popular(){
    if (!warming) warming=Promise.allSettled([1,2].map(async p=>{
      const data=await withTimeout(catalog.recommend(p),8000,"推荐目录读取超时");
      return data;
    })).then(rows=>{for (const r of rows) if (r.status==="fulfilled") observe(r.value);})
      .finally(()=>{warming=null;});
    return warming;
  }
  // 低优先级单任务拉取。按平台交错取页，失败时跳过该轮剩余同源分类，不参与下载选线。
  let extended=false, addMature=false, nextRanks=0, nextGenres=0;
  const jobs=[], failed=new Set();
  const schedule=ms=>{
    if (!stopped && !running && db && !timer) { timer=setTimeout(tick,ms);timer.unref(); }
  };
  function activate(adult=false) {
    if (adult && !extended) {
      extended=true;
      if(nextRanks>now()){
        addMature=true;
        if(timer&&!jobs.length){clearTimeout(timer);timer=null;}
        schedule(3500);
      }
    }
    if (db && !timer && !jobs.length) schedule(12000);
  }
  async function tick() {
    timer=null;
    if (stopped || running) return;
    running=true;
    try {
      if (addMature || !jobs.length && now()>=nextRanks) {
        const extra=addMature, genres=extra||now()>=nextGenres;
        addMature=false;
        if(!extra){
          nextRanks=now()+6*HOUR;
          if (genres) nextGenres=now()+24*HOUR;
          failed.clear();
          jobs.push({run:popular});
        }
        const added=[];
        for (const src of sources.list().sources) {
          const restricted=isMature({source:src.id},sources);
          if (!src.builtin || src.type==="local" || isArchivedSource(src.id)) continue;
          if (restricted&&!extended || extra&&!restricted) continue;
          const source=src.id;
          const entry=sources.get?.(source);
          const current=()=>!stopped&&sources.get?.(source)===entry;
          added.push({source,run:async()=>{
            if(!current())return;
            const home=await catalog.home(source,1);
            if(!current())return;
            observe(home,"",{entry,kind:"home"});
            if (home.hasMore) jobs.push({source,run:async()=>{
              if(current())observe(await catalog.home(source,2),"",{entry,kind:"home"});
            }});
            for (const tab of channels(source,home,genres,now())){
              const extend=source==="hongguo"&&tab.id==="short"?{sort_type:"2"}:{};
              const label=tab.group==="genre"||source==="xifan"||source==="qimao"?tab.name:"";
              const context={entry,kind:"category",tid:tab.id,name:tab.name,sortType:extend.sort_type};
              const read=async page=>{
                if(!current())return;
                const r=await catalog.category(source,tab.id,page,extend);
                if(!current())return;
                observe(r,label,context);
                if (page===1&&r.hasMore&&genres&&pool.size<4000)
                  jobs.push({source,run:()=>read(2)});
              };
              jobs.push({source,run:()=>read(1)});
            }
          }});
        }
        if(extra)jobs.unshift(...added);
        else jobs.push(...added);
      }
      const job=jobs.shift();
      if(job&&!failed.has(job.source)){
        try { await withTimeout(job.run(),14000,"推荐源超时"); }
        catch { if (job.source) failed.add(job.source); }
      }
    } catch { /* 单个平台刷新失败不阻塞线上访问。 */ }
    finally { running=false; schedule(addMature||jobs.length?3500:Math.max(1000,nextRanks-now())); }
  }
  return {observe,values,featured,popular,activate,lookup:k=>withEvidence(pool.get(k)),get revision(){return revision;},
    hasMature,stop(){stopped=true;clearTimeout(timer);jobs.length=0;}};
}
