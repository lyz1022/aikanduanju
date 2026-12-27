// 只索引平台公开目录，不把搜索词、个人片单或本地文件路径写入共享候选。
import { platformScore } from "./recommend-engine.mjs";
import { withTimeout } from "./util.mjs";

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
    id && (mature.has(String(id).trim().toLowerCase()) || markedRow(sources?.get?.(id)))));
}
export function summary(i) {
  if (!i || typeof i.source!=="string" || !/^[\w.-]{1,70}$/.test(i.source) || !text(i.id,180)) return null;
  return {source:String(i.source),id:text(i.id),title:text(i.title),tags:tags(i.tags),
    ...(i.groupId && {groupId:text(i.groupId)}), ...(i.collectionId && {collectionId:text(i.collectionId)}),
    ...(i.adult===true && {adult:true})};
}
export function createPool({db,sources,catalog,now=Date.now}) {
  const pool=new Map();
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
      const entry={...parsed,stamp:row.stamp};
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
      pool.delete(k);drop?.run(k);revision++;
    }
  }
  prune();
  function ingest(data, label="") {
    if (stopped || !data) return;
    const stamp=now();
    const groups=[list(data.items),list(data.featured)];
    if (!groups.some(rows=>rows.length)) return;
    const rows=data.stale?[]:groups[0].slice(0,150).concat(groups[1].slice(0,Math.max(0,150-groups[0].length)));
    const staged=new Map();
    db?.exec("SAVEPOINT taste_ingest");
    try {
      // 公开目录的完整正向证据独立于候选的新鲜度和容量。
      // 流式遍历两个数组，不复制完整目录，也不索引个人请求中的候选。
      const markedLabel=isMature({tags:[label]},sources);
      for(const group of groups) for(const raw of group) {
        if (!raw || typeof raw!=="object") continue;
        const source=data.source||raw.source||"hongguo";
        if (sources?.get && !sources.get(source)) continue;
        if (!markedLabel && !isMature({...raw,source},sources)) continue;
        const item=summary({...raw,source});
        if(item) rememberMature(key(item));
      }
      for (const raw of rows) {
        if (!raw || typeof raw!=="object") continue;
        const source=data.source||raw.source||"hongguo";
        if (sources?.get && !sources.get(source)) continue;
        const item=summary({...raw,source});
        if (!item) continue;
        const k=key(item), prev=staged.get(k)||pool.get(k);
        if (!item.title && db) continue;
        const cover=text(raw.cover,1500);
        const row={...item, cover:/^(?:https?:\/\/|\/api\/cover\?)/i.test(cover)?cover:prev?.cover||"",
          tags:tags([...item.tags,label,...(prev?.tags||[])]),remarks:text(raw.remarks,96),desc:text(raw.desc,300)||prev?.desc||"",
          score:platformScore(raw.score),adult:hasMature(k) || !!prev?.adult,
          rank:raw.rank||0,stamp,visibilitySchema:1};
        if (prev?.visibilitySchema===1 && stamp-prev.stamp<60000 && prev.score===row.score && prev.cover===row.cover &&
            prev.adult===row.adult && prev.tags.join()===row.tags.join()) continue;
        insert?.run(k,JSON.stringify(row),stamp);
        staged.set(k,row);
      }
    } catch(error) {
      db?.exec("ROLLBACK TO taste_ingest"); throw error;
    } finally {db?.exec("RELEASE taste_ingest");}
    for(const [k,row] of staged){ pool.delete(k);pool.set(k,row);revision++; }
    prune();
  }
  function observe(data,label){
    try { ingest(data,label); } catch { console.warn('{"event":"taste_index_skipped"}'); }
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
  async function popular(){
    if (!warming) warming=Promise.allSettled([1,2].map(async p=>{
      const data=await withTimeout(catalog.recommend(p),8000,"推荐目录读取超时");
      return data;
    })).then(rows=>{for (const r of rows) if (r.status==="fulfilled") observe(r.value);})
      .finally(()=>{warming=null;});
    return warming;
  }
  // 低优先级单任务拉取。按平台交错取页，失败时跳过该轮剩余同源分类，不参与下载选线。
  let extended=false, nextRanks=0, nextGenres=0;
  const jobs=[], failed=new Set();
  const schedule=ms=>{
    if (!stopped && !running && db && !timer) { timer=setTimeout(tick,ms);timer.unref(); }
  };
  function activate(adult=false) {
    if (adult && !extended) {extended=true; nextRanks=nextGenres=0;}
    if (db && !timer && !jobs.length) schedule(12000);
  }
  async function tick() {
    timer=null;
    if (stopped || running) return;
    running=true;
    try {
      if (!jobs.length && now()>=nextRanks) {
        const genres=now()>=nextGenres;
        nextRanks=now()+6*HOUR;
        if (genres) nextGenres=now()+24*HOUR;
        failed.clear();
        jobs.push({run:popular});
        for (const src of sources.list().sources) {
          if (!src.builtin || src.type==="local" || (!extended && isMature({source:src.id},sources))) continue;
          const source=src.id;
          jobs.push({source,run:async()=>{
            const home=await catalog.home(source,1);
            if(stopped)return;
            observe(home);
            const groups=list(home.classes);
            const fast=groups.filter(t=>t.group==="rank"||/最新|热播|更新|人气|热门/.test(t.name));
            const slow=groups.filter(t=>!fast.includes(t)&&t.id!==home.homeTid);
            const rotate=slow.length?Math.floor(now()/(24*HOUR))*6%slow.length:0;
            const pages=[...fast.slice(0,4),...(genres?[...slow.slice(rotate),...slow.slice(0,rotate)].slice(0,8):[])];
            if (home.hasMore) jobs.push({source,run:async()=>observe(await catalog.home(source,2))});
            for (const tab of pages) jobs.push({source,run:async()=>{
              const r=await catalog.category(source,tab.id,1,{});
              observe(r,tab.group==="genre"?tab.name:"");
              if (r.hasMore && genres && pool.size<4000)
                jobs.push({source,run:async()=>observe(await catalog.category(source,tab.id,2,{}),tab.group==="genre"?tab.name:"")});
            }});
          }});
        }
      }
      const job=jobs.shift();
      if(job&&!failed.has(job.source)){
        try { await withTimeout(job.run(),14000,"推荐源超时"); }
        catch { if (job.source) failed.add(job.source); }
      }
    } catch { /* 单个平台刷新失败不阻塞线上访问。 */ }
    finally { running=false; schedule(jobs.length?3500:Math.max(1000,nextRanks-now())); }
  }
  return {observe,values,popular,activate,lookup:k=>withEvidence(pool.get(k)),get revision(){return revision;},
    hasMature,stop(){stopped=true;clearTimeout(timer);jobs.length=0;}};
}
