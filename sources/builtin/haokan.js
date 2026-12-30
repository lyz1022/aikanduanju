// 百度好看公开短剧。接口线索见 github.com/karlbilet/nshort-plugins/tree/main/haokan。
// 剧目与视频 ID 均为十进制字符串，不能转成 JS Number，也不能用临时 CDN 地址作集 ID。
const meta = {
  id: "haokan",
  name: "百度好看短剧",
  version: "1.0.0",
  description: "好看视频公开免费短剧，逐集核对可下载状态，优先最高画质",
  type: "video",
  features: ["search", "categories"]
};
const channels = [
  [1,"热播剧"],[2,"新剧"],[5,"漫剧"],[3,"男频"],[4,"女频"],
  [2013,"都市"],[2009,"玄幻"],[2014,"年代"],[2015,"科幻"],[2016,"军旅战争"],
  [2010,"历史架空"],[2017,"武侠武打"],[2012,"家庭伦理"],[2011,"古代言情"],
  [2008,"现代言情"],[2018,"青春校园"],[1004,"逆袭"],[2019,"鉴宝"],[2005,"异能"],
  [1007,"甜宠"],[1006,"虐恋"],[2007,"闪婚"],[2020,"种田"],[2004,"穿越重生"],[2006,"宫斗宅斗"]
];
const cards = new Map(), lists = new Map(), loading = new Map();
let hotAt = 0;
const valid = id => typeof id === "string" && /^[1-9]\d{0,19}$/.test(id);
const clean = s => String(s || "").replace(/<[^>]*>/g, "").trim();
const form = obj => Object.entries(obj).map(([k,v]) => encodeURIComponent(k)+"="+encodeURIComponent(v)).join("&");
function keep(map, key, value, max) {
  map.delete(key);
  map.set(key, value);
  if (map.size > max) map.delete(map.keys().next().value);
}
function init() { cards.clear(); lists.clear(); hotAt = 0; }
async function post(path, body, key) {
  const res = await fetch("https://sv.baidu.com"+path, {
    method:"POST", headers:{"Content-Type":"application/x-www-form-urlencoded; charset=utf-8"},
    body:form(body), timeoutMs:10000
  });
  if (!res.ok) throw Error("好看短剧请求失败 HTTP " + res.status);
  const json = JSON.parse(await res.text());
  const result = key ? json[key] : json;
  if (!result || Number(result.status) !== 0 || !result.data) throw Error("好看短剧未返回有效数据");
  return result.data;
}
function remember(row, genre) {
  if (!valid(row?.playlet_id) || String(row.playlet_type) !== "2" || !clean(row.playlet_title)) return;
  const old = cards.get(row.playlet_id);
  const tags = new Set((Array.isArray(row.tags) ? row.tags : []).map(x => clean(x?.name || x)).filter(Boolean));
  if (genre) tags.add(genre);
  for (const t of old?.tags || []) tags.add(t);
  keep(cards,row.playlet_id,{...row, tags:[...tags], at:Date.now()},1000);
  return card(row);
}
function card(row) {
  const old = cards.get(row.playlet_id);
  const count = Number(row.episodes_num);
  const state = old && Date.now()-old.at < 3600000 && Number(old.episodes_num) === count ? old.is_end : null;
  const done = state === 1 ? true : state === 0 ? false : null;
  return {
    vod_id:row.playlet_id, vod_name:clean(row.playlet_title),
    ...(typeof projectPoster==="function" ? projectPoster(row) : {}),
    vod_pic:row.playlet_poster || "",
    vod_content:clean(row.description), vod_total:count, vod_finished:done,
    vod_remarks:count+"集"+(done === true ? " · 已完结" : done === false ? " · 更新中" : ""),
    tags:old?.tags || [], heat:clean(row.hot_value || old?.hot_value)
  };
}
async function category(tid, pg) {
  const channel = channels.find(c => String(c[0]) === String(tid));
  if (!channel) throw Error("未知好看短剧分类");
  const page = Number(pg) || 1;
  const data = await post("/haokan/ui-feed/playletTagsFeed",{tag_id:tid,pn:page,rn:18});
  const rows = new Map();
  for (const row of data.list || []) {
    const item = remember(row, channel[0] >= 5 ? channel[1] : "");
    if (item) rows.set(item.vod_id,item);
  }
  if (String(tid) === "1" && page === 1) hotAt = Date.now();
  return {page,hasMore:rows.size > 0 && !!Number(data.has_more),list:[...rows.values()]};
}
async function home() {
  const page = await category("1",1);
  return {...page, home_tid:"1", recommend_tid:"2", featured:page.list.slice(0,6),
    class:channels.map(([id,name]) => ({type_id:String(id),type_name:name,...(id>5?{group:"genre"}:{})}))};
}
async function directory(id, seed) {
  if (!valid(id)) throw Error("好看短剧编号无效");
  if (!valid(seed)) {
    // 收藏或订阅在服务重启后只保留剧目 ID。用公开匿名目录重新定位首集。
    const key = "video/commonlist";
    const first = await post("/appui/api?cuid=00000000000000000000000000000000%7C0",
      {[key]:form({type:"playlet",from:"playlet_talos",id,rn:10,pn:1,direction:3})},key);
    seed = first.results?.[0]?.content?.vid;
  }
  if (!valid(seed)) throw Error("好看短剧暂未返回首集");
  const row = await post("/haokan/ui-video/playlet/rec/detail",{playlet_id:id,vid:seed});
  const vids = row.vid_list;
  if (row.playlet_id !== id || String(row.playlet_type) !== "2" || !clean(row.playlet_title) ||
      !Array.isArray(vids) || vids.length !== Number(row.episodes_num) || !vids.includes(seed) ||
      !vids.every(valid) || new Set(vids).size !== vids.length) throw Error("好看短剧目录受限或分集不完整");
  for (const other of row.playlet_list || []) remember(other);
  return {row,at:Date.now(),index:new Map(vids.map((v,i)=>[v,i]))};
}
async function lookup(id, seed, fresh=false) {
  const prev = lists.get(id);
  if (!fresh && prev && Date.now()-prev.at < 180000 && (!seed || prev.index.has(seed))) return prev;
  if (loading.has(id)) return loading.get(id);
  const pending = directory(id,seed || cards.get(id)?.progress_vid);
  loading.set(id,pending);
  try {
    const value = await pending;
    keep(lists,id,value,48);
    return value;
  } finally { loading.delete(id); }
}
async function detail(id) {
  // 重启后先用热播片单补充完结证据。冷门剧不在榜时仍可读取独立目录，不能推断完结。
  if (!cards.has(String(id)) && Date.now()-hotAt > 300000) {
    await category("1",1).catch(()=>{});
  }
  const {row} = await lookup(String(id),null,true);
  return {list:[{...card(row),vod_play_from:meta.name,
    vod_play_url:row.vid_list.map((v,i)=>"第"+(i+1)+"集$"+id+":"+v).join("#")}]};
}
async function related(vid,id) {
  const key = "video/relate";
  const d = await post("/appui/api",{[key]:form({method:"post",vid,tag:"playlet_talos",...(id ? {video_set_id:id}:{})})},key);
  return d.cur_video;
}
async function search(keyword,quick,pg) {
  const word = clean(keyword), page = Number(pg)||1;
  const found = new Map();
  const collect = item => {
    if (item && item.vod_name.includes(word)) found.set(item.vod_id,item);
  };
  if (page === 1) {
    if (!cards.size) await category("1",1).catch(()=>{});
    for (const row of cards.values()) collect(card(row));
  }
  // 综合搜索包含大量剪辑，只收录能核对所属剧目和分集目录的结果。
  const data = await post("/haokan/ui-search/v2/search?cmd=search",{search:form({
    method:"get",tag:"rc",rn:10,pn:page,title:word,force:0,needBjh:1,long_video:1,wordseg:1,outpn:0,innerpn:page-1
  })});
  const hits = (data.list||[]).filter(v=>valid(v.vid) && clean(v.title).includes(word)).slice(0,10);
  const seen = new Set(found.keys());
  for (let i=0; i<hits.length; i+=2) {
    await Promise.all(hits.slice(i,i+2).map(async ({vid})=>{
      const video = await related(vid);
      const id = video?.video_collection_id;
      if (video?.vid !== vid || !valid(id) || seen.has(id)) return;
      seen.add(id);
      const item = await lookup(id,vid).catch(()=>null);
      if (item?.index.has(vid)) collect(card(item.row));
    }));
  }
  return {page,hasMore:!!Number(data.has_more) && found.size>0,list:[...found.values()]};
}
function mediaUrl(value) {
  return typeof value === "string" && /^https?:\/\/vd\d+\.bdstatic\.com\/[^\s\\]+$/i.test(value)
    ? value.replace(/^http:/i,"https:") : "";
}
async function resolve(entry,vid) {
  const id = entry.row.playlet_id, position = entry.index.get(vid);
  if (position === undefined) return "";
  const info = await post("/haokan/ui-video/getPlayletInfo",{vid});
  if (info.is_free !== true || String(info.playLetType) !== "2" ||
      Number(info.playlet_video_num) !== entry.index.size) return "";
  const video = await related(vid,id);
  if (!video || video.vid !== vid || video.video_collection_id !== id ||
      Number(video.location_index) !== position || Number(video.video_collection_item_count_int) !== entry.index.size ||
      video.playlet_unlock !== true || !["0","2"].includes(String(video.playlet_type)) ||
      video.download_info?.video_unable_download !== 0) return "";
  const original = mediaUrl(video.download_info.download_url);
  if (!original) return "";
  const hd = (video.clarityUrl || []).filter(q=>mediaUrl(q.url) && Number(q.rank)>=2)
    .sort((a,b)=>Number(b.rank)-Number(a.rank))[0];
  return hd ? mediaUrl(hd.url) : original;
}
async function play(flag,key) {
  const [id,vid,extra] = String(key).split(":");
  if (!valid(id) || !valid(vid) || extra !== undefined) return {error:"MISSING_EPISODE"};
  const url = await resolve(await lookup(id,vid),vid);
  return url ? {parse:0,url} : {error:"MISSING_EPISODE"};
}
// 小批量校验，不阻塞打开详情、单集播放或下载。实际取流时仍重新核对。
async function availability(id,offset) {
  const entry = await lookup(id,null,offset===0);
  const vids = entry.row.vid_list;
  if (!Number.isSafeInteger(offset) || offset<0 || offset>=vids.length) throw Error("分集已变化，请重新检查");
  const results = [];
  for (let i=offset; i<Math.min(offset+8,vids.length); i+=2) {
    results.push(...await Promise.all(vids.slice(i,i+2).map(v=>resolve(entry,v).then(Boolean))));
  }
  return {total:vids.length,checked:offset+results.length,ids:vids.slice(offset,offset+results.length).map(v=>id+":"+v),
    unavailable:results.flatMap((ok,i)=>ok?[]:[offset+i+1])};
}
var spider = {meta,init,home,category,search,detail,play,availability};
