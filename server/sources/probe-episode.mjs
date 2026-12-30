// 仅在候选源预检中使用。证据取自同一次详情请求的原始响应，绝不写回正式片单或按播放列表位置推断集号。
import {Script} from "node:vm";
import {checkNumberedLine, episodeNumber, sourceOrder} from "../episode-gaps.mjs";
import {fail} from "../errors.mjs";
import {htmlShim} from "./shims.js";
import {validRoute} from "./platform-rules.mjs";

const evidence = Symbol("probeEpisodeOrder");
const digits = /^[1-9]\d{0,19}$/;
const positive = n=>Number.isSafeInteger(n) && n>0;
const integer = value=>typeof value==="number" || typeof value==="string" && /^\d+$/.test(value) ? Number(value) : 0;
const isId = value=>typeof value==="string" ? digits.test(value) : positive(value);
const hemaId = value=>typeof value==="string" ? /^\d{1,24}$/.test(value) : positive(value);
function reject(probeReason="episode") {
  throw Object.assign(fail("EPISODE_CONFLICT","没有可核验的首集"),{probeReason});
}
function deny(row) {
  const enabled = key=>Object.hasOwn(row,key) && ![false,"false",0,"0"].includes(row[key]);
  if (["is_preview","preview_only","is_trailer","vod_preview","isPreview","preview","trailer"].some(enabled)) return "preview";
  if (["vip","is_vip","locked","is_locked","requires_login","paid","is_paid","price","drm","isCharge","isPaid"].some(enabled) ||
      ["playable","is_free"].some(k=>Object.hasOwn(row,k) && ![true,"true",1,"1"].includes(row[k]))) return "permission";
}
function labelDenial(label) {
  if (/预告|试看|试播|预览|片花|花絮|预热|先导片|preview|trailer/i.test(label)) return "preview";
  if (/解锁|付费|需登录|会员专享|vip|locked|paywall/i.test(label)) return "permission";
}

function orderOf(source,id,rows) {
  const order = new Map(), numbers = new Set();
  for (const [key,n,reason] of rows) {
    if ((positive(n) && numbers.has(n)) || (key && order.has(key))) reject();
    if (n===1 && reason) reject(reason);
    if (key) order.set(key,n);
    if (positive(n)) numbers.add(n);
  }
  if (!numbers.has(1)) reject();
  return {source,id,order};
}

// 剧果的原生适配器已核对过播放许可、重复 ID 和集号，复用同一批记录。
export function attachHuangjuProbeOrder(item,id,episodes) {
  const rows=episodes.map(ep=>[id+":"+ep.id,ep.epNo]);
  if (rows.length) Object.defineProperty(item,evidence,{value:{source:"huangju",id,order:new Map(rows)}});
}

// 使用内置的只读 HTML 解析器。页面和用户输入通过数据参数传递，不能拼入执行代码。
const taoGrid = new Script(htmlShim + `
  const doc=html.parse(body),grid=doc.find("#nineEpisodeGrid");
  const canonical=Array.from(doc.find("link")).filter(el=>el.attr("rel")==="canonical");
  const status=doc.find(".detail-cover-status").first().text().trim();
  const single=!grid.length && status==="单片上线";
  const links=single ? doc.find(".detail-top a") : grid.find("a");
  const blocked=el=>Object.entries(el.attrs).some(([k,v])=>
    /^data-(?:is-)?(?:vip|paid|price|locked|preview|preview-only|drm|requires-login)$/.test(k) && v!=="0" && v!=="false");
  JSON.stringify({canonical:canonical.length===1&&canonical[0].attr("href"),status,single,valid:single || grid.length===1,
    total:single ? 1 : Number(grid.attr("data-total")),locked:!!grid.length && blocked(grid.first()),
    tags:grid.attr("class")+" "+grid.attr("title"),
    links:Array.from(links).map(el=>[el.attr("href"),el.find("b").text().trim(),blocked(el),
      el.attr("title"),el.attr("class")+" "+el.text()])});
`);
function taoRows(id,url,body) {
  const grid=JSON.parse(taoGrid.runInNewContext({body},{timeout:350,contextCodeGeneration:{strings:false,wasm:false}}));
  if (grid.canonical!==url) reject("identity");
  if (!grid.valid || !positive(grid.total) || grid.total>999999) reject();
  const reason=labelDenial(grid.status+" "+grid.tags);
  if (grid.locked || reason) reject(reason||"permission");
  const rows=[];
  for (const [href,label,blocked,title,extra] of grid.links) {
    if (grid.single && href!=="/video/"+id+"/") continue;
    const match=/^\/video\/([1-9]\d{0,19})\/(?:([1-9]\d{0,5})\/)?$/.exec(href);
    if (match?.[1]!==id) reject("identity");
    const n=Number(match[2]||1), shown=episodeNumber({name:title});
    if ((!grid.single && label!==String(n)) || (shown && shown!==n) || (n>grid.total && !shown)) reject();
    rows.push([id+":"+n,n,labelDenial(title+" "+extra) || (blocked && "permission")]);
  }
  return rows;
}

function officialRows(source,id,site,url,body) {
  if (source==="huangguo" || source==="huangtao") {
    const path=source==="huangguo" ? "/api/videos/"+id : "/drama/"+id+"/";
    if (!validRoute(source,site) || url!==site+path) reject("identity");
    if (source==="huangtao") return taoRows(id,url,body);
    const reply=JSON.parse(body), data=reply?.data;
    if (reply.status!==1 || !isId(data?.id) || String(data.id)!==id) reject("identity");
    const reason=deny(data);
    if (reason) reject(reason);
    return data.episodes.map(ep=>[id+":"+ep.ep_num,ep.ep_num,deny(ep) || (ep.status!==1 && "permission")]);
  }
  if (source==="hema") {
    if (url!=="https://www.kuaikaw.cn/drama/"+id) reject("identity");
    const raw=/<script\b[^>]*\bid=["']__NEXT_DATA__["'][^>]*>([^<]+)<\/script>/i.exec(body);
    const data=JSON.parse(raw[1]).props.pageProps;
    if (!hemaId(data.bookInfoVo?.bookId) || String(data.bookInfoVo.bookId)!==id) reject("identity");
    return data.chapterList.map(ep=>[hemaId(ep.chapterId) ? id+":"+ep.chapterId : "",integer(ep.chapterIndex),
      deny(ep) || (![0,"0"].includes(ep.isCharge) && "permission")]);
  }
  if (source==="haokan") {
    const reply=JSON.parse(body), data=reply.data;
    if (String(reply.status)!=="0" || data.playlet_id!==id) reject("identity");
    if (String(data.playlet_type)!=="2") reject("permission");
    const vids=data.vid_list;
    // 好看只接受官网按序发布的完整 vid_list。播放接口还须另验 location_index 和免费授权。
    if (!Array.isArray(vids) || vids.length!==integer(data.episodes_num) ||
        !vids.every(v=>typeof v==="string" && digits.test(v))) reject();
    return vids.map((vid,i)=>[id+":"+vid,i+1]);
  }
  const cat=source==="qimao", parsed=new URL(url), args=parsed.searchParams;
  const book=args.getAll(cat ? "playlet_id" : "duanjuId"), [sid,platform=""]=id.split("#");
  if (book.length!==1 || book[0]!==sid || id.split("#").length>2 ||
      !cat && (args.getAll("source").length>1 || (args.get("source")||"")!==platform)) reject("identity");
  const reply=JSON.parse(body), data=cat ? reply.data : reply.result;
  const own=cat ? data.playlet_id : data.duanjuId;
  if (cat ? reply.errors : reply.ret!==undefined && ![0,"0"].includes(reply.ret)) reject("permission");
  if (own!=null && (typeof own!=="string" && !positive(own) || String(own)!==sid)) reject("identity");
  return (cat ? data.play_list : data.episodeList).map(ep=>{
    const link=cat ? ep.video_url : ep.playUrl;
    if (typeof link==="string" && URL.canParse(link)) {
      const explicit=new URL(link).searchParams.getAll(cat ? "playlet_id" : "duanjuId");
      if (explicit.length && (explicit.length!==1 || explicit[0]!==sid)) reject("identity");
    }
    return [typeof link==="string" && link.trim(),integer(cat ? ep.sort : ep.index),deny(ep)];
  });
}

// 只给候选运行时安装。每个 detail 有自己的一份观察结果，不能从 JS 返回对象构造相同的 Symbol。
const endpoints={
  hema:/^https:\/\/www\.kuaikaw\.cn\/drama\//,
  haokan:/^https:\/\/sv\.baidu\.com\/haokan\/ui-video\/playlet\/rec\/detail$/,
  qimao:/^https:\/\/api-read\.qmplaylet\.com\/player\/api\/v1\/playlet\/info\?/,
  xifan:/^https:\/\/xifan-api-cn\.youlishipin\.com\/xifan\/drama\/getDuanjuInfo\?/,
  huangguo:/^https:\/\/[^/]+\/api\/videos\/\d+$/,
  huangtao:/^https:\/\/[^/]+\/drama\/\d+\/$/,
};
export function observeProbeOrder(source,method,args) {
  if (!Object.hasOwn(endpoints,source)) return;
  const routed=method==="via";
  if ((routed ? args[1] : method)!=="detail") return;
  const id=String(routed ? args[2]?.[0] : args[0]),site=routed ? args[0] : "";
  let evidenceRow;
  return {
    observe(url,body) {
      if (!endpoints[source].test(url)) return;
      try {
        if (evidenceRow) reject("identity");
        evidenceRow=orderOf(source,id,officialRows(source,id,site,url,body));
      } catch (e) { evidenceRow={reason:e.probeReason||"episode"}; }
    },
    attach(vod) {
      if (evidenceRow) Object.defineProperty(vod,evidence,{value:evidenceRow});
    }
  };
}

function rawLabels(item,episodes) {
  if (!Object.hasOwn(item,"vod_play_url")) return episodes.map(ep=>ep.name||"");
  if (typeof item.vod_play_url!=="string") reject();
  if (item.vod_play_url.includes("$$$")) reject();
  const entries=item.vod_play_url.split("#");
  if (entries.length!==episodes.length) reject();
  return entries.map((chunk,i)=>{
    const text=chunk.trim(), cut=text.indexOf("$");
    if (text.slice(cut+1).trim()!==episodes[i]?.id) reject();
    // splitPlayUrl 为无集名条目补了显示名；该显示名不能成为预检依据。
    return cut===-1 ? "" : text.slice(0,cut).trim();
  });
}

export function selectProbeEpisode(entry,id,item,lines) {
  if (!id || !item || String(item.vod_id??"")!==id) reject("identity");
  const proof=item[evidence], source=entry.id;
  if (proof?.reason) reject(proof.reason);
  if (proof && (proof.id!==id || proof.source!==source)) reject("identity");
  const restricted=deny(item) || labelDenial(item.vod_remarks || "");
  if (restricted) reject(restricted);
  if (item.vod_number_conflict || lines?.length!==1 || !Array.isArray(lines[0]?.episodes) || !lines[0].episodes.length) reject();
  const {flag,episodes}=lines[0], names=rawLabels(item,episodes);
  const order=proof?.order || (["qimao","xifan"].includes(source) && item[sourceOrder]);
  const ids=new Set(), numbers=new Set(), checked=[];
  const routed=source==="huangtao"||source==="huangguo";
  let first;
  for (const [i,ep] of episodes.entries()) {
    if (typeof ep?.id!=="string" || !ep.id || ids.has(ep.id)) reject();
    ids.add(ep.id);
    const name=names[i], explicit=episodeNumber({name});
    if (routed || (["hema","haokan","huangju"].includes(source) && ep.id.includes(":"))) {
      const parts=ep.id.split(":");
      if (parts[0]!==id) reject("identity");
      if (parts.length!==2 || !(source==="hema" ? hemaId(parts[1]) : digits.test(parts[1]))) reject();
    }
    const n=order ? order.get(ep.id) : explicit;
    const reason=labelDenial(name) || deny(ep);
    if (reason && (!positive(n) || n===1)) reject(reason);
    if (!positive(n) || numbers.has(n) || explicit && explicit!==n ||
        routed && (n>999999 || ep.id!==id+":"+n)) reject();
    if (!explicit) {
      // 只有宿主采集的官方序号能补充非标准标题。标题出现另一明确集号则停，不抹去冲突。
      const label=name.normalize("NFKC");
      const chinese=/第\s*([零〇一二三四五六七八九十百千万壹贰叁肆伍陆柒捌玖拾]+)\s*[集章话回]/.exec(label);
      if (chinese && (n===1)!==["一","壹"].includes(chinese[1])) reject();
      for (const match of label.matchAll(/(?:第\s*([0-9]+)\s*[集章话回]|\bEP(?:ISODE)?\s*([0-9]+)|^\s*([0-9]+)\s*$)/gi))
        if (Number(match[1]??match[2]??match[3])!==n) reject();
    }
    numbers.add(n);
    checked.push({id:ep.id,name:"第"+n+"集"});
    if (n===1) first=ep;
  }
  if (!first) reject();
  if (checkNumberedLine(entry,id,item,[{flag,episodes:checked}])?.conflict) reject();
  return {flag,episode:first};
}
