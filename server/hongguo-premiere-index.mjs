import Calendar from "../web/season-calendar.js";
import TitleSearch from "../web/title-search.js";
import { normalizeCoverUrl } from "./card-meta.mjs";
import { isMature } from "./recommend-pool.mjs";
import { firstTitleKey, hasReminder, readReminder } from "./hongguo-reminder.mjs";
import { withTimeout } from "./util.mjs";

// 预约榜只补充关键词搜索，不能进入推荐池或后台换源。只使用官方的首播状态和展示日期。
function reservation(row) {
  const id=row?.seriesId;
  if (typeof id!=="string" || !/^[1-9]\d{9,29}$/.test(id) || row.id!==id ||
      row.rankType!=="subscribe" || row.reservationOnly!==true || row.isPaid!==false ||
      row.episodeCount!==0 || row.openEpisodeCount!==0 || !Array.isArray(row.episodeVids) ||
      row.episodeVids.length || typeof row.title!=="string" || !firstTitleKey(row.title)) return null;
  const releaseText=Calendar.parseDate(row.expectedPublishText)?row.expectedPublishText:"";
  const cover=typeof row.cover==="string"&&/^https:\/\//i.test(row.cover)?normalizeCoverUrl(row.cover):"";
  return {id,title:row.title.trim(),cover,...(isMature(row)&&{adult:true}),
    desc:typeof row.description==="string"?row.description.slice(0,4000):"",
    tags:Array.isArray(row.tags)?row.tags.filter(t=>typeof t==="string").slice(0,16):[],
    remarks:releaseText||"待上线",playable:false,premiere:{status:"upcoming",releaseText,origin:"rank"}};
}

// 搜索里的直接预约卡和预告关联作品都只是线索。只取字符串剧号，不能用已损失精度的数值，
// 也不能把预告自身的 vid 当作正片剧号。这里只在既有的搜索结果映射时执行，不发请求。
export function searchPremiereHints(cells) {
  const hints=[];
  function add(id,number,title,adult,previewId) {
    if (typeof id!=="string" || !/^[1-9]\d{9,29}$/.test(id) || !firstTitleKey(title))return;
    if (number!==undefined && number!==id && !(typeof number==="number" && number===Number(id)))return;
    hints.push({id,title,...(adult&&{adult:true}),...(previewId&&{previewId})});
  }
  for(const cell of cells) {
    for(const item of Array.isArray(cell?.subscribe_items)?cell.subscribe_items:[]) {
      if(item?.item_type===14 && item.title_left_icon?.text==="预告")
        add(item.item_id_str,item.item_id,item.name,isMature(cell)||isMature(item));
    }
    for(const video of Array.isArray(cell?.video_data)?cell.video_data:[]) {
      const nested=video?.video_detail?.video_detail_list;
      if(!Array.isArray(nested) || typeof video.vid!=="string" || !/^[1-9]\d{9,29}$/.test(video.vid) ||
         video.vid!==video.series_id || video.episode_cnt)continue;
      const previewId=/预告|敬请期待/u.test(video.title)?video.vid:null;
      for(const item of nested) {
        if(item?.content_type===1007 && item.status===0 && item.series_id_str!==video.vid)
          add(item.series_id_str,item.series_id,item.series_title,isMature(cell)||isMature(video)||isMature(item),previewId);
      }
    }
  }
  return hints;
}

export function createPremiereIndex(readPage,{searchHints,readDirectory}={}) {
  let cache=new Map(),expires=0,pending,partial=false;
  const checks=new Map();
  async function page(n) {
    const data=await readPage(n);
    const content=data?.loaderData?.["rank_subscribe-drama/page"]?.content;
    if (content?.isSuccess!==true || content.pagination?.pageNum!==n ||
        !Number.isSafeInteger(content.pagination.totalPages) || content.pagination.totalPages<n ||
        !Array.isArray(content.rankList)) throw new Error("红果预约榜数据与请求页不符");
    return content;
  }
  async function refresh() {
    const first=await page(1);
    // 当前榜单 5 页。分页只用已验证的页码，不跟随上游返回的 nextUrl。
    const total=Math.min(first.pagination.totalPages,5),pages=[first];
    for(let n=2;n<=total;n+=2) {
      const batch=await Promise.allSettled(n<total?[page(n),page(n+1)]:[page(n)]);
      for(const part of batch)if(part.status==="fulfilled")pages.push(part.value);
    }
    const found=new Map(),seen=new Set();
    for(const part of pages)for(const row of part.rankList) {
      // 翻页期间发生换榜时，同一 ID 出现两份不同状态不能取其一。
      if(seen.has(row?.seriesId)){found.delete(row.seriesId);continue;}
      if(typeof row?.seriesId==="string")seen.add(row.seriesId);
      const item=reservation(row);
      if(item)found.set(item.id,item);
    }
    return {found,complete:pages.length===first.pagination.totalPages};
  }
  async function board() {
    if(Date.now()>=expires) {
      pending??=refresh().catch(()=>({found:new Map(),complete:false})).then(({found,complete})=>{
        cache=found;
        partial=!complete;
        expires=Date.now()+(complete?180000:30000);
      }).finally(()=>{pending=null;});
      await pending;
    }
    return {items:[...cache.values()],partial};
  }
  // 只缓存公开剧号的核验结果，不按搜索词、账号或本地片单存储。详情打开时另查正式目录。
  function verify(id,deadline) {
    const old=checks.get(id);
    if(old && old.until>Date.now())return old.job;
    const job=(async()=>{
      const entry=await readDirectory(id);
      if(entry?.bookId!==id || entry.rowCount!==0 || !firstTitleKey(entry.reservationTitle))return null;
      if(Date.now()>=deadline)throw new Error("红果预约核对超时");
      const item=await readReminder(id);
      if(item?.id!==id || item.premiere?.status!=="upcoming" || item.playable!==false ||
          firstTitleKey(item.title)!==firstTitleKey(entry.reservationTitle))return null;
      return item;
    })();
    const record={job,until:Date.now()+180000};
    job.catch(()=>{record.until=Date.now()+30000;});
    checks.set(id,record);
    while(checks.size>100)checks.delete(checks.keys().next().value);
    return job;
  }
  async function related(keyword) {
    const deadline=Date.now()+3800,query=TitleSearch.compile(keyword),rows=new Map();
    for(const hint of await searchHints(keyword)) {
      const match=TitleSearch.match(query,{title:hint.title,season:1});
      if(match?.kind!=="main")continue;
      const old=rows.get(hint.id);
      if(old) {
        if(firstTitleKey(old.title)!==firstTitleKey(hint.title))old.conflict=true;
        if(hint.adult)old.adult=true;
        if(hint.previewId)old.previews.add(hint.previewId);
        continue;
      }
      if(firstTitleKey(hint.title)===query.key)match.score=1001;
      rows.set(hint.id,{...hint,match,previews:new Set(hint.previewId?[hint.previewId]:[])});
    }
    const hits=[...rows.values()].filter(r=>!r.conflict).sort(TitleSearch.compare);
    const picked=hits.slice(0,3);
    if(Date.now()>=deadline)return {items:[],partial:true};
    const result=await Promise.allSettled(picked.map(row=>verify(row.id,deadline)));
    const items=[];
    for(const [i,row] of picked.entries()){
      const item=result[i].value;
      if(item && firstTitleKey(item.title)===firstTitleKey(row.title))items.push({
        ...item,remarks:item.premiere.releaseText||"待上线",previews:[...row.previews],...(row.adult&&{adult:true})});
    }
    return {items,partial:hits.length>picked.length || result.some(r=>r.status==="rejected")};
  }
  async function list(keyword) {
    if(!keyword||!searchHints)return board();
    const bounded=job=>withTimeout(job,3800,"查询红果预约超时").catch(()=>({items:[],partial:true}));
    const [rank,more]=await Promise.all([bounded(board()),bounded(related(keyword))]);
    const items=new Map(rank.items.map(r=>[r.id,r]));
    for(const row of more.items)items.set(row.id,row);
    return {items:[...items.values()],partial:rank.partial||more.partial};
  }
  // 分集目录已给出同号的预约状态后才读第二份凭据。只接受同号同名，避免把同名的旧版/预告当正片。
  async function find(id,title,{lookup=false,fresh=false}={}) {
    const key=firstTitleKey(title);
    if(!key)return null;
    const shared=hasReminder(id);
    if(!lookup&&!shared&&!cache.has(id))return null;
    // 手动粘贴的分享和重启后的预约不能被无关的榜单翻页阻塞。
    const preferShare=shared || !cache.has(id);
    let item;
    if(preferShare)item=await readReminder(id,{fresh});
    if(!item) {
      await withTimeout(board(),3500,"查询红果预约超时");
      item=cache.get(id);
    }
    if(!item && !preferShare && lookup)item=await readReminder(id,{fresh});
    if(!item || item.id!==id || item.premiere?.status!=="upcoming" || item.playable!==false ||
        firstTitleKey(item.title)!==key)return null;
    return {id,title:item.title,cover:item.cover,description:item.desc,tags:item.tags,
      ...(isMature(item)&&{adult:true}),badge:item.premiere.releaseText||"待上线",episodes:[],playable:false,
      premiere:{...item.premiere}};
  }
  return {list,find,clear(){checks.clear();cache.clear();expires=0;}};
}
