// 火龙在腾讯视频的漫剧频道。此层只产出候选，不能用 is_free 替代逐集媒体核验。
// 公开接口线索 https://github.com/DVSoai/abc/blob/c4a72965202f65e9ca906c192a5c579f2cbe872c/src/Features/Catalog/HuolongCatalog.cs
import { randomUUID } from "node:crypto";
import { safeFetch } from "../net.mjs";
import { fail } from "../errors.mjs";
import { readResponseLimited } from "./runtime.mjs";
import { huolongTitleReason, huolongLimitReason } from "./huolong-media.mjs";

import { normalizePlatformRules, readPlatformField } from "./platform-rules.mjs";

const cid = id => typeof id === "string" && /^[a-zA-Z0-9]{15}$/.test(id);
const vid = id => typeof id === "string" && /^[a-zA-Z0-9]{11}$/.test(id);
const clean = text => typeof text === "string" ? text.replace(/<[^>]*>/g,"").trim() : "";
const arr = x => Array.isArray(x) ? x : [];

const filters = [
  ["hot","最热",""],["new","最新","sort=71"],
  ...["玄幻","都市","古代","爱情","悬疑","科幻","冒险","仙侠","惊悚","游戏","战争"]
    .map((name,i) => ["itype-"+(i+1),name,"itype="+(i+1),"genre"]),
  ...Object.entries({setting:{1:"系统",2:"末世",5:"异能",6:"种田",7:"任务流",8:"降维打击"},
    attraction:{2:"脑洞",3:"复仇",4:"搞笑",5:"求生",6:"权谋",7:"扮猪吃虎",8:"丧尸",9:"宫斗"},
    item:{1:"3D动画",2:"2D动画",3:"表情包动画"}})
    .flatMap(([key,options]) => Object.entries(options).map(([i,name])=>[key+"-"+i,name,key+"="+i,key]))
];

import {directPosterUrl} from "./poster-direct-rules.mjs";

function candidate(id,row,poster) {
  if (!row || row.is_free !== true || row.pay_status !== "0" || row.positive_trailer !== "1" ||
      row.type_name !== "动漫" || (row.cover_id && row.cover_id !== id) || row.pay_for_knowledge_id?.length ||
      row.vip_ids?.length || row.pay_status_exchange) return null;
  const title = clean(row.title), vids = arr(row.video_ids);
  if (huolongTitleReason(title) || huolongLimitReason(row) || !vids.length ||
      String(vids.length) !== row.episode_all || String(vids.length) !== row.video_num ||
      vids.some(x => !vid(x)) || new Set(vids).size !== vids.length) return null;
  const tags = [...arr(row.tag), ...arr(row.topic_info?.poi_info).flatMap(p=>arr(p?.poi_name))];
  const cover = [row.new_pic_vt,row.big_horizontal_pic_url,row.new_pic_hz]
    .find(x=>typeof x==="string" && /^https:\/\/[a-z0-9.-]+\.qpic\.cn\//i.test(x)) || "";
  // episode_all 也可能是连载中已上线的集数，不能凭其相等触发自动合并。
  return {id,title,cover:poster ? directPosterUrl("huolong",poster,row,cover) : cover,desc:clean(row.description)||clean(row.second_title),
    tags:[...new Set(tags.map(clean).filter(Boolean))],vids,
    finished:typeof row.is_finished === "boolean" ? row.is_finished : null};
}

function searchIds(data) {
  const result = new Set();
  function visit(node, depth = 0) {
    if (!node || result.size >= 30 || depth > 16) return;
    const doc=node.doc;
    if (Number(doc?.dataType)===2 && cid(doc.id)) result.add(doc.id);
    for (const key of ["areaBoxList","itemList","nestedDocs","nestedBoxes","richDocs"]) {
      for (const child of arr(node[key])) visit(child, depth+1);
    }
  }
  visit(data);
  return [...result];
}

export function createHuolongCatalog(request = safeFetch, {rules, poster, signal} = {}) {
  const {api, paths, fields, timeoutMs, clientVersion, searchVersion} = normalizePlatformRules("huolong", rules);
  const CATALOG = api + paths.catalog + "?vversion_platform=2&video_appid=3000010";
  const DETAIL = api + paths.detail + "?video_appid=3000010&vversion_platform=2&vversion_name=" + clientVersion;
  const SEARCH = api + paths.search + "?vversion_platform=2";
  const classes = filters.map(([type_id,type_name,,group])=>({type_id,type_name,...(group?{group}:{})}));
  const cursors = new Map(), known = new Map();
  async function post(url,args) {
    signal?.throwIfAborted();
    const res=await request(url,{
      method:"POST", redirect:"manual", allowPrivate:false, strictGlobal:true, timeoutMs, signal,
      headers:{"Content-Type":"application/json; charset=utf-8",Origin:"https://v.qq.com",Referer:"https://v.qq.com/"},
      body:JSON.stringify(args)
    });
    if (!res.ok) {
      res.discard?.();
      throw Object.assign(fail("UPSTREAM","腾讯火龙目录 HTTP "+res.status),{httpStatus:res.status});
    }
    const raw=await readResponseLimited(res,{maxBytes:4*1024*1024,timeoutMs,signal});
    let doc;
    try { doc=JSON.parse(raw.toString("utf8")); }
    catch { throw fail("UPSTREAM","腾讯火龙目录格式异常"); }
    if (!doc?.data || Number(doc.ret)!==0 || Number(doc.data.errcode ?? 0)!==0)
      throw fail("UPSTREAM","腾讯火龙目录暂不可用");
    return doc.data;
  }
  async function details(ids) {
    const items=[];
    for (let i=0;i<ids.length;i+=12) {
      const batch=ids.slice(i,i+12);
      const rows=readPlatformField(await post(DETAIL,{cids:batch,appid:"10001"}),fields.details);
      if (!rows || typeof rows!=="object") throw fail("UPSTREAM","腾讯火龙详情格式异常");
      for (const id of batch) {
        const item=candidate(id,rows[id],poster);
        known.delete(id);
        if (!item) continue;
        known.set(id,item.title);
        if (known.size>1500) known.delete(known.keys().next().value);
        items.push(item);
      }
    }
    return items;
  }
  async function get(id) {
    return cid(id) ? (await details([id]))[0] || null : null;
  }
  async function list(tid="hot",page=1) {
    const opt=filters.find(c=>c[0]===tid);
    if (!opt || !Number.isSafeInteger(page) || page<1 || page>20)
      throw fail("BAD_INPUT","腾讯火龙分类或页码无效");
    let chain=cursors.get(tid);
    if (!chain || page===1 || Date.now()-chain.at>300000) {
      chain={at:Date.now(),pages:new Map()};
      cursors.set(tid,chain);
    }
    for (let n=1;n<=page;n++) {
      if (chain.pages.has(n)) continue;
      const context=chain.pages.get(n-1)?.next;
      if (n>1 && !context) return {items:[],hasMore:false};
      const data=await post(CATALOG,{page_params:{page_id:"channel_list",page_type:"operation",
        channel_id:"120178",filter_params:opt[2]},...(context?{page_context:context}:{})});
      const groups=readPlatformField(data,fields.groups);
      if (!Array.isArray(groups)) throw fail("UPSTREAM","腾讯火龙频道格式异常");
      const ids=new Set();
      for (const group of groups) {
        for (const p of arr(readPlatformField(group,fields.cards))) {
          const id=p?.params?.cid;
          if (cid(id)) ids.add(id);
        }
      }
      const next=data.page_context;
      const more=ids.size>0 && n<20 && data.has_next_page===true && next && Object.keys(next).length &&
        JSON.stringify(context)!==JSON.stringify(next);
      chain.pages.set(n,{ids:[...ids],next:more?next:null});
    }
    const selected=chain.pages.get(page);
    const previous=new Set();
    for (let n=1;n<page;n++) for (const id of chain.pages.get(n).ids) previous.add(id);
    const ids=selected.ids.filter(id=>!previous.has(id));
    return {items:await details(ids),hasMore:!!selected.next && ids.length>0};
  }
  async function search(keyword,page=1) {
    const query=clean(keyword);
    if (!query || query.length>80 || !Number.isSafeInteger(page) || page<1 || page>10)
      return {items:[],hasMore:false};
    const data=await post(SEARCH,{query,pagenum:page-1,pagesize:30,pageIndex:0,queryFrom:page===1?0:3,
      filterValue:"",version:searchVersion,clientType:2,uuid:randomUUID().replaceAll("-",""),retry:0,
      featureList:["DEFAULT_FEFEATURE","PC_SHORT_VIDEOS_WATERFALL","PC_WANT_EPISODE_V2","PC_WANT_EPISODE","RECOMMEND_AI_QUERY"]});
    const ids=searchIds(data), match=t=>t.toLowerCase().includes(query.toLowerCase());
    // 综合搜索常漏掉最新上架的剧，也会返回与关键词无关的普通长视频。
    if (page===1 && !cursors.has("new") && ![...known.values()].some(match)) {
      // 搜索可能发生在首次浏览前。最新片单只用于补录漏搜项，失败不影响官方搜索。
      await list("new",1).catch(()=>{});
    }
    const prior=page===1?[...known].filter(([,t])=>match(t)).map(([id])=>id).slice(0,30):[];
    const items=await details([...new Set([...prior,...ids])]);
    const matches=items.filter(x=>match(x.title));
    return {items:matches,hasMore:matches.length>0 && page<10 && ids.length===30};
  }
  return {classes,list,get,search};
}
