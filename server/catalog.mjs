import { isMature } from "./recommend-pool.mjs";
import TitleSearch from "../web/title-search.js";
import { firstTitleKey } from "./hongguo-reminder.mjs";
import { checkNumberedLine, episodeNumber, markGaps, verifyNumbers } from "./episode-gaps.mjs";
import { verifyArchivedOrder } from "./episode-numbers.mjs";
import { suggestSeries } from "./library.mjs";
import {withPoster, imageRequest} from "./sources/poster-rules.mjs";
import { createCovers } from "./covers.mjs";
import { createHash } from "node:crypto";
import { fail } from "./errors.mjs";
import { ProbeRotation, probeHongguo } from "./stream-probes.mjs";
import { detailFailure } from "./availability.mjs";
import { transcodeAvailable, hevcTranscodeEnabled } from "./transcode.mjs";
import { withTimeout, titleKey, titleScore } from "./util.mjs";

// 统一目录层：把「内置红果解密源」与「糖葫芦 / CatPawOpen 风格 JS 源」归一成同一套接口。
// 约定：所有对外方法都返回 { source, items|lines|episodes, ... }，字段缺失一律给空值而不是 undefined。

const TIMEOUT_HOME = 40000;
// 首页 stale-while-revalidate：新鲜期内直出；过期先回上次成功的结果、后台刷新。
// 上游偶发 502/超时不应该让首页整页报错，也不该让每个访客都等一次上游。
const HOME_FRESH_MS = 90 * 1000;
const HOME_STALE_MS = 6 * 60 * 60 * 1000;
const HOME_CACHE_MAX = 16;
const TIMEOUT_SEARCH = 60000;
const TIMEOUT_AGGREGATE = 12000; // 聚合搜索单源上限：慢源不拖住整体
const RECOMMEND_PER_PAGE = 24;
// 翻页硬上限：任何列表翻到第 MAX_PAGE 页一律视为「没有下一页」。
// 「本页有数据/本页条数 >= 24 就算还有下一页」这类恒真启发式是无限滚动的根源，统一在这里兜住。
const MAX_PAGE = 20;
// 源根本没按关键词检索时（红果官网无命中会返回推荐池、七猫/西饭会忽略关键词）给前端的统一提示。
const SEARCH_FALLBACK_REASON = "该源未按关键词检索，以下为源返回的热门内容";
// 翻页记忆：同一「源 + 列表 + 关键词」记住各页 id，用来判断本页是否真的在推进。
const PAGE_MEMORY_MAX = 64;
const PAGE_MEMORY_PAGES = 8;
// 跨源降级：主源取不到流时按剧名去其它源找同一部剧。
const FALLBACK_TIMEOUT = 12000;
const FALLBACK_MAX = 3;
const FALLBACK_MIN_SCORE = 0.62;

function pick(...values) {
  for (const value of values) if (value !== undefined && value !== null && value !== "") return value;
  return "";
}

// 标签兼容数组与「a/b/c」「a,b,c」字符串，统一成字符串数组。
function normTags(value) {
  const list = Array.isArray(value) ? value : typeof value === "string" ? value.split(/[\/,，|]/) : [];
  return (Array.isArray(list) ? list : [])
    .map((tag) => String(tag || "").trim())
    .filter(Boolean);
}

// 只允许内置适配器提供匹配当前作品的站外详情页，不信任源返回的任意链接。
function officialDetails(entry, id, vod, available) {
  if (!entry.builtin) return {};
  const total = vod?.vod_total;
  const totalEpisodes = Number.isSafeInteger(total) && total > 0 && total >= available ? total : null;
  if (entry.type === "local" && entry.id === "huangdou") return { localIndex: true, totalEpisodes };
  const slug = entry.id === "duanju-one" || entry.id === "huangju";
  if (!(slug ? /^[A-Za-z0-9_-]{1,128}$/ : /^\d{1,24}$/).test(id)) return {};
  const pages = {
    "duanju-one": "https://duanju.one/drama/" + id,
    huangju: "https://huangju.net/drama/" + id + "/ep-1",
    heitao: "https://heitaodj.com/index.php/vod/detail/id/" + id + ".html",
    jinguoduanju: "https://jinguoduanju.app/play/" + id,
    hema: "https://www.kuaikaw.cn/drama/" + id,
    huangguo: "https://huangguoai.com/video/" + id + "/",
    huangtao: "https://aihuangdou.com/drama/" + id + "/",
    yeguo: "https://yeguodj.com/drama/detail/" + id + "/",
  };
  const url = pages[entry.id];
  if (typeof url !== "string" || vod?.vod_official_url !== url) return {};
  return { officialUrl: url, totalEpisodes };
}

const LINKABLE = new Set(["huangdou", "yeguo", "heitao", "jinguoduanju", "duanju-one"]);

// 任务中只记录带有版本指纹的分集 ID，避免片单修改后误取同集号的新媒体。
function linkedId(id, ep) {
  return "linked:" + id + ":" + ep.number + ":" + createHash("sha256").update(ep.url).digest("hex").slice(0, 20);
}

// 只接收明确的合集标识和季号，源内作品 id 本身不表示多季关系。
function libraryFields(vod) {
  const season = Number(vod.vod_season ?? vod.season);
  const collection = String(pick(vod.vod_collection_id, vod.collectionId));
  return {
    actors: normTags(pick(vod.vod_actor, vod.actors, vod.actor)),
    directors: normTags(pick(vod.vod_director, vod.directors, vod.director)),
    year: String(pick(vod.vod_year, vod.year)),
    score: Number(pick(vod.vod_score, vod.score)) || 0,
    fanart: String(pick(vod.vod_pic_slide, vod.fanart, vod.coverWide, vod.coverHUrl)),
    ...(Number.isSafeInteger(season) && season > 0 && season < 1000 ? { season } : {}),
    ...(/^[a-zA-Z0-9_.-]{1,100}$/.test(collection) ? { collectionId: collection } : {}),
  };
}

function normVod(vod) {
  if (!vod || typeof vod !== "object") return null;
  const id = String(pick(vod.vod_id, vod.id, vod.vid));
  if (!id) return null; // 没有 id 的条目点进去必然 400，直接丢弃
  const score = Number(pick(vod.score, 0)) || 0;
  const season=Number(vod.vod_season??vod.season);
  const collection=String(pick(vod.vod_collection_id,vod.collectionId));
  const total=Number(vod.vod_total??vod.totalEpisodes);
  return {
    id,
    ...(Number.isSafeInteger(season)&&season>0&&season<1000&&/^[\w.-]{1,100}$/.test(collection)&&{
      season,collectionId:collection}),
    ...(Number.isSafeInteger(total)&&total>0&&{totalEpisodes:total}),
    ...(typeof vod.playable==='boolean'&&{playable:vod.playable}),
    ...(Number.isSafeInteger(vod.publishedAt)&&vod.publishedAt>0&&{publishedAt:vod.publishedAt}),
    ...(isMature(vod) && {adult:true}),
    title: String(pick(vod.vod_name, vod.title, vod.name)),
    cover: String(pick(vod.vod_pic, vod.cover, vod.img, vod.pic)),
    remarks: String(pick(vod.vod_remarks, vod.badge, vod.remarks, vod.note)),
    tags: normTags(pick(vod.tags, vod.vod_tag, vod.vod_tags, vod.tag)),
    year: String(pick(vod.vod_year, vod.year)),
    area: String(pick(vod.vod_area, vod.area)),
    desc: String(pick(vod.vod_content, vod.description, vod.desc)),
    // 推荐页专用：真实评分/热度/榜名，其它源缺省为 0/空
    score,
    heat: String(pick(vod.heat)),
    bang: String(pick(vod.bang)),
    rank: Number(pick(vod.rank, 0)) || 0,
  };
}

function toItems(list) {
  return (Array.isArray(list) ? list : []).map(normVod).filter(Boolean);
}

// 兼容源返回数组或 { list: [] } 两种写法（README 两种都允许）。
function listOf(result) {
  if (Array.isArray(result)) return result;
  return result && Array.isArray(result.list) ? result.list : [];
}

// ---------------- 关键词相关性 ----------------
// 归一化：小写 + 去掉空白与常见标点（与 titleKey 同一套噪声字符）。
const KW_NOISE = /[\s\u3000·・:：!！?？,，.。、\-—_~～|/\\()（）\[\]【】{}<>《》"'“”‘’#*+]/g;
const KW_CJK = /[\u4e00-\u9fff]/;

export function normKeyword(value) {
  return String(value == null ? "" : value).toLowerCase().replace(KW_NOISE, "");
}

// 片段阈值：中文按字取 ceil(字数/2)（至少 2 字），英文/数字只认完整包含。
// 为什么不是「任一 2 字 bigram」：q=「zzqxjw没有这部剧」时 bigram「没有」会把
// 「没有道侣就会死」「冰美式没有回头客」判成命中，等于没过滤（推荐池里这类标题很多）。
function keywordNeed(keyword) {
  const cjk = normKeyword(keyword).replace(/[a-z0-9]/g, "").length;
  return Math.max(2, Math.ceil(cjk / 2));
}

// 相关性判定：命中 = 标题（归一化后）包含完整关键词，或关键词里足够长的连续片段出现在标题里。
function matchKeyword(text, keyword) {
  const hay = normKeyword(text);
  const kw = normKeyword(keyword);
  if (!hay || !kw) return false;
  if (hay.includes(kw)) return true; // 完整命中（英文/数字也是整段命中）
  if (!KW_CJK.test(kw)) return false; // 纯英文/数字：只认完整包含，不做片段匹配
  const need = keywordNeed(kw);
  if (need >= kw.length) return false;
  for (let i = 0; i + need <= kw.length; i += 1) {
    if (hay.includes(kw.slice(i, i + need))) return true;
  }
  return false;
}

// 匹配面：标题为主，另外看 remarks/tags（红果的 tags 里常写着「总裁」，标题却不写）。
function matchText(item) {
  const tags = Array.isArray(item.tags) ? item.tags.join(" ") : String(item.tags || "");
  return [item.title, item.remarks, tags].filter(Boolean).join(" ");
}

// 统一后置过滤：所有源（内置红果 + JS 源）的 search 结果都要过这里。
export function matchItems(items, keyword) {
  const list = Array.isArray(items) ? items : [];
  const kw = String(keyword == null ? "" : keyword).trim();
  if (!kw) return list.slice();
  return list.filter((item) => item && matchKeyword(matchText(item), kw));
}

// vod_play_url: 线路用 $$$ 分隔，集用 # 分隔，每集「集名$集ID」
export function splitPlayUrl(vodPlayUrl, vodPlayFrom) {
  const urlStr = String(vodPlayUrl || "");
  if (!urlStr) return [];
  const froms = String(vodPlayFrom || "").split("$$$");

  return urlStr
    .split("$$$")
    .map((line, lineIndex) => {
      const episodes = line
        .split("#")
        .map((chunk, epIndex) => {
          const text = String(chunk || "").trim();
          if (!text) return null;
          const cut = text.indexOf("$");
          const name = cut === -1 ? "" : text.slice(0, cut).trim();
          const id = cut === -1 ? text : text.slice(cut + 1).trim();
          if (!id) return null;
          return { id, name: name || "第 " + (epIndex + 1) + " 集" };
        })
        .filter(Boolean);
      const flag = froms[lineIndex] || "flag";
      return { flag, name: froms[lineIndex] || "线路 " + (lineIndex + 1), episodes };
    })
    .filter((line) => line.episodes.length);
}

function headerValue(headers, name) {
  const target = String(name).toLowerCase();
  for (const key of Object.keys(headers || {})) {
    if (key.toLowerCase() === target) return String(headers[key] == null ? "" : headers[key]).trim();
  }
  return "";
}

// 翻页记忆：按「源 + 列表 + 关键词」记住各页 id 与该列表见过的最大页大小。
// 源没给 pagecount 时，「本页是否满页 + 是否出现上一页没有的 id」只能靠它判断。
const pageMemory = new Map();
function rememberPage(key, page, items) {
  const ids = new Set(items.map((item) => String(item.id)));
  let slot = pageMemory.get(key);
  if (!slot) slot = { pages: new Map(), size: 0 };
  pageMemory.delete(key); // 重新插入队尾：Map 迭代顺序≈最近使用，淘汰时先丢最久没用的
  slot.pages.set(page, ids);
  if (items.length > slot.size) slot.size = items.length;
  while (slot.pages.size > PAGE_MEMORY_PAGES) slot.pages.delete(slot.pages.keys().next().value);
  pageMemory.set(key, slot);
  while (pageMemory.size > PAGE_MEMORY_MAX) pageMemory.delete(pageMemory.keys().next().value);
  return { prevIds: slot.pages.get(page - 1) || null, size: slot.size };
}

// 统一翻页判定（内置源与 JS 源共用一套规则，禁止「本页条数 >= 24/20 就算还有下一页」的恒真启发式）：
//   1) 空页一律结束（保留原有判定，避免不规范源一直返回 hasMore=true 造成无限滚动）；
//   2) page >= MAX_PAGE 一律结束（硬上限）；
//   3) 源明确声明 hasMore=false：直接结束，不再猜；
//   4) 源给了真实 pagecount：page < pagecount 才算有下一页；
//   5) 总页数未知时，必须出现上一页没有的 id。只有变长分页且明确有后页时才免除满页要求；
//   6) 都判断不了就当作结束。
function nextPage(items, current, pageCount, memory, explicitHasMore, variableSize = false) {
  if (!items.length) return false;
  const page = Number(current) || 1;
  if (page >= MAX_PAGE) return false;
  if (explicitHasMore === false) return false;
  const count = Number(pageCount) || 0;
  if (count > 0) return page < count;
  if (!memory) return false;
  if (items.length < memory.size && !(variableSize && explicitHasMore === true)) return false;
  if (!memory.prevIds || !memory.prevIds.size) return true;
  for (const item of items) if (!memory.prevIds.has(String(item.id))) return true;
  return false;
}

export function classifyUrl(url) {
  const value = String(url || "");
  if (/\.m3u8(\?|#|$)/i.test(value) || /\/m3u8/i.test(value) || /format=m3u8/i.test(value)) return "hls";
  if (/\.(mp4|m4v|mov)(\?|#|$)/i.test(value)) return "mp4";
  if (/\.(flv)(\?|#|$)/i.test(value)) return "flv";
  return "mp4";
}

// 内置红果搜索：官网 JSON 搜索接口（/api/search/result）为主通道，
// 只有它真的不可用时才退化为「首页推荐池本地检索」（结果不全，会带 fallback 标记给前端提示）。
function createBuiltinSearch(provider) {
  const POOL_PAGES = 8;
  const BATCH = 4;
  const CACHE_MS = 30 * 60 * 1000;
  const PER_PAGE = 24;
  const WEB_TIMEOUT = 15000;
  let cache = { time: 0, items: [] };
  let refreshing = null;

  function refresh() {
    // 同一时刻只跑一份刷新，避免多条搜索同时触发重复抓取。
    if (refreshing) return refreshing;
    refreshing = (async () => {
      const items = [];
      const seen = new Set();
      for (let start = 1; start <= POOL_PAGES; start += BATCH) {
        const pages = [];
        for (let page = start; page < start + BATCH && page <= POOL_PAGES; page++) pages.push(page);
        const batches = await Promise.all(
          pages.map((page) => provider.home(page).then((r) => toItems(r.items)).catch(() => [])),
        );
        for (const batch of batches) {
          for (const item of batch) {
            if (!seen.has(item.id)) {
              seen.add(item.id);
              items.push(item);
            }
          }
        }
      }
      if (items.length) cache = { time: Date.now(), items };
      return cache;
    })().finally(() => { refreshing = null; });
    return refreshing;
  }

  // 官网 JSON 搜索：命中即返回，失败才退化到推荐池，最后才抛错。
  async function builtinSearch(keyword, page) {
    let webError = null;
    try {
      const result = await withTimeout(
        provider.search(String(keyword), page),
        WEB_TIMEOUT,
        "内置源检索超时",
      );
      const items = toItems(result.items);
      return {
        source: "hongguo",
        items,
        page: Number(result.page) || page,
        // 官网有真实总页数。App 的游标分页每页长度不固定，需要保留平台的后页标志。
        pageCount: Number(result.pageCount) || 0,
        hasMore: result.channel === "app" ? result.hasMore : undefined,
        total: Number(result.total) || 0,
        channel: result.channel || "web",
      };
    } catch (error) {
      webError = error;
    }

    // 官网搜索不可用：退回推荐池本地过滤（stale-while-revalidate，避免每次都卡住）。
    if (!cache.items.length) await refresh();
    else if (Date.now() - cache.time > CACHE_MS) refresh().catch(() => {});
    if (!cache.items.length) {
      throw fail(
        "UPSTREAM_ERROR",
        "红果搜索暂不可用：" + String((webError && webError.message) || "上游无响应"),
      );
    }
    const kw = String(keyword).toLowerCase();
    const hits = cache.items.filter((item) =>
      String(item.title).toLowerCase().includes(kw) ||
      String(item.desc).toLowerCase().includes(kw) ||
      String(item.remarks).toLowerCase().includes(kw),
    );
    const start = (page - 1) * PER_PAGE;
    return {
      source: "hongguo",
      items: hits.slice(start, start + PER_PAGE),
      page,
      pageCount: Math.ceil(hits.length / PER_PAGE),
      poolSize: cache.items.length,
      fallback: true,
      channel: "pool",
      error: String((webError && webError.message) || ""),
    };
  }
  builtinSearch.warmup = () => refresh().catch(() => {});
  return builtinSearch;
}

export function createCatalog({ provider, sources, observeDirectory }) {
  const covers = createCovers(sources);
  const manualProbes = new ProbeRotation();
  // 七猫的已审核脚本只在片单中转出官方完结标志，详情中只有总数。
  // 仅在同一作品 ID、总数一致时采用片单证据，绝不用相似的剧名推断。
  const completedCards = new Map();
  function sourceItems(entry, rows) {
    const items = (Array.isArray(rows) ? rows : []).map(raw => covers.attach(entry, withPoster(entry,raw,normVod(raw)), raw)).filter(Boolean);
    if (entry.id === "qimao" && entry.builtin) {
      for (const item of items) {
        completedCards.delete(item.id);
        const match = /^(\d+)集 · 已完结$/.exec(item.remarks);
        if (match) completedCards.set(item.id, { count: Number(match[1]), at: Date.now() });
      }
      while (completedCards.size > 1500) completedCards.delete(completedCards.keys().next().value);
    }
    return items;
  }
  let builtinSearch = createBuiltinSearch(provider);
  // 推荐池最后一次成功的结果：上游整批失败时用它兜底。
  let recommendGood = null;

  function entryOf(sourceId) {
    const entry = sources.get(sourceId);
    if (!entry) throw fail("NOT_FOUND", "源不存在");
    return entry;
  }

  // 缓存键：不同源、不同页各自一份，避免切源时串味。
  const homeCache = new Map(); // key -> { at, payload }
  const homePending = new Map(); // key -> Promise（防重入：并发只打一次上游）
  // 切换源版本后不读取旧首页，包括刚返回的旧版本并发请求。
  const homeKey = (entry, pageNo) => entry.id + ":" + (entry.version || "") + ":" + pageNo;

  // 在缓存和并发合并之下计数。静态栏目、空列表或没有可验证分集的元数据不作为恢复证据。
  async function observeCatalog(entry, read) {
    const sample = entry.builtin && sources.health?.sample(entry.id, "catalog");
    try {
      const data = await read();
      const cachedList = (entry.id === "huolong" && data?.verification) ||
        (entry.id === "hongguo" && (data?.fallback || data?.channel==="pool"));
      if (sample && !cachedList && (data?.items?.length || data?.episodes?.length)) sample.success();
      return data;
    } catch (error) {
      if (sample) sample.failure(error);
      throw error;
    }
  }

  function fetchHome(entry, pageNo) {
    return observeCatalog(entry, ()=>readHome(entry, pageNo));
  }

  async function readHome(entry, pageNo) {
    if (entry.type === "builtin") {
      const data = await withTimeout(provider.home(pageNo), 30000, "首页加载超时");
      const items = toItems(data.items);
      const classes = Array.isArray(data.classes)
        ? data.classes
          .filter((c) => c && c.id !== undefined)
          .map((c) => ({ id: String(c.id), name: String(c.name || c.id) }))
        : [];
      return {
        source: entry.id,
        kind: "builtin",
        classes,
        items,
        page: pageNo,
        // 首页看官网 loaderData 里的真实 totalPages；拿不到才按「满页 + 新 id」判。
        hasMore: nextPage(items, pageNo, data.pageCount, rememberPage("home:" + entry.id, pageNo, items)),
        filters: data.filters || {},
      };
    }
    const runtime = sources.runtime(entry.id);
    const result = await runtime.call("home", [{}, false], TIMEOUT_HOME);
    const classes = Array.isArray(result && result.class)
      ? result.class
        .filter((c) => c && (c.type_id !== undefined || c.id !== undefined))
        .map((c) => ({
          id: String(pick(c.type_id, c.id)), name: String(pick(c.type_name, c.name)),
          ...(["genre", "rank", "topic","setting","attraction","item"].includes(c.group) ? { group: c.group } : {}),
        }))
      : [];
    const tab = tid => classes.find(c => c.id && c.id === String(tid ?? ""))?.id;
    const homeTid = tab(result?.home_tid);
    const recommendTid = tab(result?.recommend_tid);
    const featured = [...new Map(sourceItems(entry, result?.featured).map(item => [item.id, item])).values()].slice(0, 6);
    let items = sourceItems(entry, listOf(result));
    // 多数 JS 源的 home 只给分类、把列表放在 category 里（官方 hongguo.js 也是如此）。
    // 这里兜底取第一个分类的第一页，避免切到这类源时首页一片空白。
    if (!items.length && classes.length && entry.id !== "huolong") {
      try {
        const first = await runtime.call("category", [classes[0].id, 1, {}, {}], TIMEOUT_HOME);
        items = sourceItems(entry, listOf(first));
      } catch (err) {
        items = []; // 兜底失败只影响首页推荐位，分类照常可用
      }
    }
    return {
      source: entry.id,
      kind: "js",
      classes,
      items,
      page: pageNo,
      // 仅在来源明确指定首页对应的频道及分页信息时才续页。
      ...(entry.id==="huolong" ? {verification:result.verification} : {}),
      ...(entry.type === "native" && entry.id === "huangju" && result.note ? { note: result.note } : {}),
      ...(homeTid ? { homeTid } : {}),
      ...(recommendTid ? { recommendTid } : {}),
      ...(featured.length ? { featured } : {}),
      hasMore: Boolean(homeTid && (result.hasMore === true || Number(result.pagecount) > 1) &&
        nextPage(items, pageNo, result.pagecount, rememberPage("category:" + entry.id + ":" + homeTid, pageNo, items), result.hasMore)),
      filters: (result && !Array.isArray(result) && result.filters) || {},
    };
  }

  // 刷新并落缓存；同一 key 并发只跑一份。
  function refreshHome(entry, pageNo) {
    const key = homeKey(entry, pageNo);
    const running = homePending.get(key);
    if (running) return running;
    const task = fetchHome(entry, pageNo)
      .then((payload) => {
        if (homePending.get(key) !== task) return payload;
        // 重新插入到队尾，让 Map 的迭代顺序≈最近使用顺序，淘汰时先丢最久没刷新的。
        homeCache.delete(key);
        homeCache.set(key, { at: Date.now(), payload });
        while (homeCache.size > HOME_CACHE_MAX) homeCache.delete(homeCache.keys().next().value);
        return payload;
      })
      .finally(() => {
        if (homePending.get(key) === task) homePending.delete(key);
      });
    homePending.set(key, task);
    return task;
  }

  async function home(sourceId, page = 1, options = {}) {
    const entry = entryOf(sourceId);
    const pageNo = Number(page) || 1;
    if (pageNo > 1 && entry.type !== "builtin" && entry.type !== "local") {
      const first = await home(entry.id, 1, options);
      if (first.homeTid) {
        const next = await category(entry.id, first.homeTid, pageNo, {});
        return { ...next, kind: first.kind, classes: first.classes, homeTid: first.homeTid };
      }
    }
    // 本地索引按文件变化自行缓存，不能用网络源的旧首页掩盖文件替换或移除。
    if (entry.type === "local" || entry.id === "huolong") return { ...(await fetchHome(entry, pageNo)), stale: false, age: 0 };
    const key = homeKey(entry, pageNo);
    const cached = options && options.force ? null : homeCache.get(key);
    const age = cached ? Date.now() - cached.at : Infinity;
    if (cached && age < HOME_FRESH_MS) return { ...cached.payload, stale: false, age };
    if (cached && age < HOME_STALE_MS) {
      // 过期但还能用：先回上次成功的结果，后台刷新；刷新失败也不影响这次返回。
      refreshHome(entry, pageNo).catch(() => {});
      return { ...cached.payload, stale: true, age };
    }
    try {
      return { ...(await refreshHome(entry, pageNo)), stale: false, age: 0 };
    } catch (error) {
      // 冷缓存 + 刷新失败才真的报错；有历史结果就退回旧首页（可能已很旧）。
      if (cached) return {
        ...cached.payload, stale: true, age,
      };
      throw error;
    }
  }

  async function category(sourceId, tid, page, extend) {
    const entry = entryOf(sourceId);
    return observeCatalog(entry, ()=>readCategory(entry, tid, page, extend));
  }

  async function readCategory(entry, tid, page, extend) {
    const pageNo = Number(page) || 1;
    if (entry.type === "builtin") {
      if (typeof provider.category === "function") {
        const data = await withTimeout(
          provider.category(String(tid), pageNo, extend || {}),
          40000,
          "分类加载超时"
        );
        const items = toItems(data.items);
        return {
          source: entry.id,
          tid,
          items,
          page: pageNo,
          hasMore: nextPage(
            items,
            pageNo,
            data.pageCount,
            rememberPage("category:" + entry.id + ":" + tid, pageNo, items),
          ),
        };
      }
      const data = await withTimeout(provider.home(pageNo), 30000, "分类加载超时");
      const items = toItems(data.items);
      return {
        source: entry.id,
        tid,
        items,
        page: pageNo,
        hasMore: nextPage(
          items,
          pageNo,
          data.pageCount,
          rememberPage("category:" + entry.id + ":home", pageNo, items),
        ),
        classes: [],
      };
    }
    const result = await sources.runtime(entry.id).call("category", [String(tid), pageNo, {}, extend || {}], TIMEOUT_HOME);
    const items = sourceItems(entry, listOf(result));
    const current = Number(result && result.page) || pageNo;
    const pageCount = Number(result && result.pagecount) || 0;
    const sourceHasMore = result && typeof result.hasMore === "boolean" ? result.hasMore : undefined;
    return {
      source: entry.id,
      tid,
      items,
      ...(entry.id==="huolong" ? {verification:result.verification} : {}),
      page: current,
      hasMore: nextPage(
        items,
        current,
        pageCount,
        rememberPage("category:" + entry.id + ":" + tid, current, items),
        sourceHasMore,
      ),
    };
  }

  // 后台换源、片单核对保留原有检索语义。页面搜索独立筛选。
  // 搜索三态（内置源与 JS 源统一，前端不用再自己判断）：
  //   a) 过滤后非空：返回过滤结果，hasMore 按源的真实分页判断；
  //   b) 过滤后为空但源有返回：说明这个源根本没按关键词检索（红果无命中会回推荐池、七猫/西饭忽略关键词），
  //      原样返回但打 fallback 标记 + 可读提示，并且 hasMore=false（不许再宣称还有下一页）；
  //   c) 源也没返回：空列表、hasMore=false。
  function finalizeSearch(payload, keyword, pageNo, key) {
    const raw = Array.isArray(payload.items) ? payload.items : [];
    const current = Number(payload.page) || pageNo;
    const hasMore = nextSearchPage(payload, current, raw, key);
    const base = {
      source: payload.source,
      page: current,
      total: Number(payload.total) || 0,
      channel: payload.channel || "",
    };
    if (payload.poolSize) base.poolSize = payload.poolSize;
    if (!raw.length) return { ...base, items: [], hasMore: false, fallback: false };

    const matched = matchItems(raw, keyword);
    if (matched.length) {
      const result = { ...base, items: matched, hasMore, fallback: false };
      if (matched.length < raw.length) {
        result.filtered = true;
        result.matched = matched.length;
        result.note = "已按关键词过滤：「" + keyword + "」命中 " + matched.length + "/" + raw.length + " 条。";
      }
      if (payload.fallback)
        result.note = (result.note ? result.note + " " : "") + "官网搜索接口暂不可用，已改用推荐池检索。";
      return result;
    }
    if (current > 1) {
      // 翻到后面才发现整页都跟关键词无关：直接收尾，别再塞一页热门剧。
      return { ...base, items: [], hasMore: false, fallback: false, note: "该页没有与「" + keyword + "」匹配的内容。" };
    }
    return {
      ...base,
      items: raw,
      hasMore: false,
      total: raw.length,
      fallback: true,
      fallbackReason: SEARCH_FALLBACK_REASON,
      note: "没有找到与「" + keyword + "」相关的内容，以下是该源返回的热门内容，可换个关键词再试。",
    };
  }

  function nextSearchPage(payload, current, raw, key) {
    // 按过滤前的原始页判定。红果 App 可能首屏 6 条、次页 18 条，回翻时不能用次页长度截断首页。
    return nextPage(raw, current, payload.pageCount, rememberPage(key, current, raw),
      payload.hasMore, payload.channel === "app");
  }

  async function searchPage(entry, kw, pageNo) {
    return observeCatalog(entry, ()=>readSearchPage(entry, kw, pageNo));
  }

  async function readSearchPage(entry, kw, pageNo) {
    if (entry.type === "builtin")
      return withTimeout(builtinSearch(kw, pageNo), 30000, "内置源检索超时");
    const result = await sources.runtime(entry.id).call("search", [kw, false, pageNo], TIMEOUT_SEARCH);
    return {
      source: entry.id,
      items: sourceItems(entry, listOf(result)),
      page: Number(result?.page) || pageNo,
      pageCount: Number(result?.pagecount) || 0,
      hasMore: typeof result?.hasMore === "boolean" ? result.hasMore : undefined,
      verification: result?.verification,
    };
  }

  async function search(sourceId, keyword, page) {
    const entry = entryOf(sourceId);
    const pageNo = Number(page) || 1;
    const kw = String(keyword ?? "");
    const payload = await searchPage(entry, kw, pageNo);
    const found = finalizeSearch(payload, kw, pageNo, "search:" + entry.id + ":" + normKeyword(kw));
    if (entry.id === "huolong") {
      found.verification = payload.verification;
      found.note = "只显示已逐集核验免费、免登录下载的作品。新片核验需要一些时间。";
    }
    if (entry.id === "yeguo" && entry.builtin) found.note = "野果仅检索官网首页推荐剧目。";
    return found;
  }

  // 页面使用未经过后台宽松过滤的候选。只向当前源查询，不将用户状态写进任何缓存。
  async function searchTitles(sourceId, keyword, page = 1, flags, continueExtra = false, includePremieres = true) {
    const entry = entryOf(sourceId), query = TitleSearch.compile(keyword);
    const result = {source:entry.id, page, items:[], hasMore:false, total:0, fallback:false};
    if (!query.key) return result;
    const rows = new Map();
    const bodyQuery = {...query, season:0};
    let seed;
    function consider(item) {
      if (!item?.id || rows.has(item.id)) return;
      const match = TitleSearch.match(query, item);
      if (match) rows.set(item.id, {...item, match});
      if (!seed && query.season && entry.type === "builtin" &&
          TitleSearch.match(bodyQuery, item)?.kind === "main") seed = item;
    }
    // 一个主查询，必要时首页补查一次。补查和官方季表都必须再次满足原搜索词。
    const primary = query.season ? query.key : keyword;
    const extra = query.season ? keyword : query.variants.find(term => term !== primary);
    const canExpand = extra && extra !== primary && extra.length <= 80;
    // 翻页只接受布尔标记，候选查询始终由原词推导。
    let term = page > 1 && continueExtra && canExpand ? extra : primary;
    // 只有网页首屏搜索和心愿查找附带预约，独立于正式目录的游标、推荐池及后台自动换源。
    const upcoming = includePremieres && page===1 && query.season<=1 && entry.id==="hongguo" &&
      entry.type==="builtin" && entry.builtin && typeof provider.premiereListings==="function"
      ? withTimeout(provider.premiereListings(keyword),4200,"查询红果预约超时").catch(()=>({items:[],partial:true})) : null;
    let payload, searchError;
    try { payload=await searchPage(entry,term,page); }
    catch(error) {
      if(!upcoming)throw error;
      searchError=error;
      payload={items:[],page,hasMore:false};
    }
    const collect = data => {
      for (const item of data.items) {
        // App 返回的 tname 实际来自 video_desc，不能作结构化标签。
        consider(data.channel === "app" ? {...item, tags:[]} : item);
      }
    };
    collect(payload);
    const hasTitle = () => [...rows.values()].some(row => row.match.kind === "main");
    if (!searchError && page === 1 && !hasTitle() && canExpand) {
      const more = await withTimeout(searchPage(entry, extra, 1), 4200, "补充检索超时").catch(() => null);
      if (more) {
        collect(more);
        if (hasTitle()) { term = extra; payload = more; }
      } else result.partial = true;
    }
    // 对无季号的第一季或不在首屏的季度，只采用平台正式季表中的可播作品。
    if (seed && !hasTitle() && page === 1) {
      const seasons = await loadSeasons(seed.id);
      for (const row of seasons) {
        if (row.season === query.season && row.playable) consider({...row, tags:[]});
      }
    }
    const raw = payload.items, current = Number(payload.page) || page;
    const key = "title:" + entry.id + ":" + term;
    const more = nextSearchPage(payload, current, raw, key);
    if (upcoming) {
      const board=await upcoming;
      if(board.partial)result.partial=true;
      const released=item=>item.playable===true || item.totalEpisodes>0 || /[1-9]\d*\s*集/u.test(item.remarks);
      for (const row of board.items) {
        if (row.playable!==false || row.premiere?.status!=="upcoming")continue;
        const current=rows.get(row.id);
        // 有正式集数的同号结果优先。仅有剧名的同号卡，须经目录与分享页共同核实才能补上待播状态。
        if(current && (released(current) || row.premiere.origin!=="reminder" ||
          firstTitleKey(current.title)!==firstTitleKey(row.title)))continue;
        const item={...normVod(row),premiere:{...row.premiere},season:1};
        if(current?.adult)item.adult=true;
        const match=TitleSearch.match(query,item);
        if(match?.kind!=="main")continue;
        // 精确同名时首播排在已播版本前面，仍分开显示各自的剧号和订阅状态。
        if(firstTitleKey(item.title)===query.key)match.score=1001;
        rows.set(item.id,{...item,match});
        // 只有指向这条已核实预约且没有正片集数的预告才合并，不按剧名删除其他结果。
        if(payload.channel==="app")for(const preview of row.previews||[]) {
          const old=rows.get(preview);
          if(old && !released(old) && /预告|敬请期待/u.test(old.title))rows.delete(preview);
        }
      }
      if(searchError && !rows.size)throw searchError;
      if(searchError)result.note="红果常规搜索暂不可用，仅显示匹配的预约剧目";
    }
    result.items = [...rows.values()].map(item => ({...item,...flags?.(entry.id, item.id)})).sort(TitleSearch.compare);
    result.total = result.items.filter(i => i.match.kind === "main").length;
    // 明确有后页时允许越过被过滤的空页。没有分页证据时不循环拉取推荐池。
    const explicit = payload.pageCount > current || payload.hasMore === true;
    result.hasMore = more && page < MAX_PAGE && (explicit || result.items.length > 0);
    result.continueExtra = term !== primary;
    result.explicitPages = explicit;
    result.channel = payload.channel || "";
    if (payload.fallback) result.note = result.items.some(item=>item.premiere)
      ? "平台搜索暂不可用，仅检索已缓存的推荐片单和预约剧目" : "平台搜索暂不可用，仅检索已缓存的推荐片单";
    if (entry.id === "huolong") {
      result.verification = payload.verification;
      result.note = "仅显示已逐集核验免费、免登录下载的作品";
    }
    if (entry.id === "yeguo" && entry.builtin) result.note = "仅检索官网首页片单";
    return result;
  }

  // 季表查询：多季剧在上游是多个独立作品 id，靠官方季表通道聚合成季列表。
  // 任何失败都只记日志并返回空数组——季选择器是增强项，绝不能拖垮详情主流程。
  async function loadSeasons(id, { local = false, fresh = false } = {}) {
    if (local) {
      const entry = entryOf("hongguo");
      if (entry.id !== "hongguo" || entry.type !== "builtin" || !entry.builtin) return null;
      return (await seasonResult(id, fresh)).rows;
    }
    return (await seasonResult(id)).rows || [];
  }

  function normalizeSeason(id,row) {
    return {
      id: String(row.vod_id || row.id || ""),
      title: String(row.vod_name || row.title || ""),
      season: Number(row.season) || 0,
      episodes: Number(row.vod_episodes) || 0,
      remarks: row.vod_remarks || "",
      cover: row.vod_pic || "",
      playable: row.playable !== false,
      status: row.status || "",
      ...(isMature(row) && {adult:true}),
      current: String(row.vod_id || row.id || "") === String(id),
    };
  }

  // 排期不能将拒绝、缺少字段、过滤后的空数组当作「没有后续季」。
  // 普通详情和选择器仍沿用原有数组约定，避免影响无视频季表的作品。
  async function loadSeasonCalendar(id,{fresh=false}={}) {
    const entry=entryOf("hongguo");
    if (entry.id!=="hongguo" || entry.type!=="builtin" || !entry.builtin || typeof provider.seriesSeasons!=="function")
      return {reason:"unavailable"};
    const result=await withTimeout(provider.seriesSeasons(id,{fresh,evidence:true}),4000,"季表查询超时");
    const rows=Array.isArray(result)?result:result?.value;
    if (result?.rejected) return {reason:"rejected",cached:!!result.cached};
    if (!Array.isArray(rows) || (!rows.length && result?.noSeasonTable!==true) ||
        rows.some(row=>!row || typeof row!=="object" || typeof row.playable!=="boolean" ||
          !Number.isSafeInteger(row.vod_episodes) || row.vod_episodes<0))
      return {reason:"invalid"};
    return {rows:rows.map(row=>normalizeSeason(id,row)),cached:result?.cached===true};
  }

  async function seasonResult(id, fresh = false) {
    if (typeof provider.seriesSeasons !== "function") return { rows:null };
    try {
      const result = await withTimeout(provider.seriesSeasons(id, { fresh, evidence:true }), 4000, "季表查询超时");
      const raw = Array.isArray(result) ? result : result?.value;
      if (!Array.isArray(raw) || result?.rejected) return { rows:null };
      const rows = raw
        .map(row=>normalizeSeason(id,row))
        .filter((row) => row.id && row.season > 0);
      // 只有官方明确未提供视频季表才可预先追季。不能把拒绝、坏行或普通空数组当作凭据。
      const valid=rows.length===raw.length && (Array.isArray(result) ||
        ((!result.noSeasonTable || !raw.length) && raw.every(row=>typeof row.playable==="boolean" &&
          Number.isSafeInteger(row.vod_episodes) && row.vod_episodes>=0)));
      return { rows, valid, noSeasonTable:!raw.length && result.noSeasonTable===true };
    } catch (error) {
      if (error?.message === "SERIES_REJECTED") return { rows:null };
      console.warn(
        JSON.stringify({
          event: "detail_seasons_failed",
          id: String(id),
          message: String((error && error.message) || error).slice(0, 200),
        })
      );
      return { rows:null };
    }
  }

  // 完结判定：红果 badge（「全69集」/「更新至N集」）与 JS 源 remarks 同一套文案习惯。
  // 返回 null 表示无法判断——前端仍允许逐集下载，只是不把按钮叫「下载全集」。
  function finishedOf(...texts) {
    const text = texts.filter(Boolean).join(" ");
    if (!text) return null;
    if (/更新至|更新到|连载|未完结|未完|每周/.test(text)) return false;
    if (/全\s*\d+\s*集|全集|完结|已完/.test(text)) return true;
    return null;
  }

  // 自动合并需要完结证据、完整集数和连续集号。原本给详情页展示的提示不能代替这些条件。
  function completion(status, count, episodes, explicit) {
    const text = String(status || "");
    const stated = Number(/全\s*(\d+)\s*集/.exec(text)?.[1]);
    const total = Number(count) || stated;
    const complete = explicit !== false && !/更新至|连载|更新中|未完|待更|更新到/.test(text) &&
      (explicit === true || stated > 0 || /完结|完本|已完/.test(text));
    const contiguous = episodes.every((ep, index) =>
      Number(/^第\s*(\d+)\s*集$/.exec(ep.name)?.[1]) === index + 1);
    return {
      ...(Number.isSafeInteger(total) && total > 0 ? { totalEpisodes: total } : {}),
      ...(complete ? { finished: true } : explicit === false ? { finished: false } : {}),
      subscriptionComplete: Boolean(complete && (!stated || stated === total) &&
        total === episodes.length && total > 0 && contiguous && new Set(episodes.map(ep => ep.id)).size === total),
    };
  }

  // 旧档案迁移是内部证据接口，不通过常规detail或任何客户端提供的目录证明。
  async function legacyMigrationDetail(source,id) {
    if(source!=="hongguo"||typeof id!=="string"||!/^[1-9]\d{9,29}$/.test(id)||
        typeof provider.legacyMigrationEvidence!=="function")return null;
    const entry=sources.get(source);
    if(entry?.id!==source||entry.type!=="builtin"||entry.builtin!==true)return null;
    try{
      const p=await withTimeout(provider.legacyMigrationEvidence(id),15000,"来源片单核验超时");
      const now=Date.now(),at=p?.checkedAt,d=p?.directory,seasons=p?.seasons;
      const stable=v=>typeof v==="string"&&/^[1-9]\d{9,29}$/.test(v);
      const count=v=>Number.isSafeInteger(v)&&v>0&&v<=20000;
      if(!Number.isSafeInteger(at)||at<=0||at>now||now-at>30000||d?.bookId!==id||
          !count(d.count)||!Array.isArray(d.entries)||!d.entries.length||d.entries.length>d.count||
          !Array.isArray(seasons)||!seasons.length||seasons.length>200||
          seasons.some(s=>!stable(s?.id)||!Number.isSafeInteger(s.season)||s.season<1||s.season>200||
            typeof s.playable!=="boolean"||!Number.isSafeInteger(s.episodes)||s.episodes<0||s.episodes>20000||
            (s.playable&&!s.episodes))||
          new Set(seasons.map(s=>s.id)).size!==seasons.length||
          new Set(seasons.map(s=>s.season)).size!==seasons.length)return null;
      const current=seasons.find(s=>s.id===id);
      if(!current||!current.playable||current.episodes!==d.count)return null;
      if(d.entries.some(e=>!stable(e?.id)||!count(e.number)||e.number>d.count)||
          new Set(d.entries.map(e=>e.id)).size!==d.entries.length||
          new Set(d.entries.map(e=>e.number)).size!==d.entries.length)return null;
      // 原始显式集号排序，绝不把下标作为新集号，也不创建不存在的ID。
      const episodes=Array.from(d.entries,e=>({id:e.id,number:e.number,name:"第 "+e.number+" 集"}))
        .sort((a,b)=>a.number-b.number);
      const gapRanges=[];let next=1;
      for(const e of episodes){if(e.number>next)gapRanges.push([next,e.number-1]);next=e.number+1;}
      if(next<=d.count)gapRanges.push([next,d.count]);
      const completion=[];
      for(const raw of [d.completionText,current.completionText]){
        if(raw===undefined||raw==="")continue;
        if(typeof raw!=="string"||raw.length>512)return null;
        const text=raw.trim();
        const full=/^全\s*([1-9]\d*)\s*集(?:\s*[·・]\s*已完结)?$/.exec(text);
        if(full){if(Number(full[1])!==d.count)return null;completion.push(true);}
        else if(/^(?:已完结|完结|完本|已完)$/.test(text))completion.push(true);
        else if(/更新至|更新到|连载|未完|待更|更新中|待上线/.test(text))completion.push(false);
      }
      if(completion.includes(true)&&completion.includes(false))return null;
      // 来源完结与目录齐全是两个独立事实：明确官方结束状态可以保真，
      // 已明确缺号的目录仍绝不能作为完整播放/订阅或档案证据。
      // 缺少明确完结文案不是来源确认仍在更新；迁移事务据此保留旧状态，绝不推断全集。
      const completionEvidence=completion.includes(true)?"confirmed-ended":completion.includes(false)?"confirmed-ongoing":"unknown";
      const finished=completionEvidence==="confirmed-ended", subscriptionComplete=finished&&!gapRanges.length;
      const gapLabel=gapRanges.length?"第 "+gapRanges.slice(0,6).map(([a,b])=>a===b?a:a+"–"+b).join("、")+
        " 集"+(gapRanges.length>6?"等":"")+"目录暂未提供":"";
      const title=typeof current.title==="string"&&!/https?:\/\/|[\u0000-\u001f\u007f]/i.test(current.title)
        ?current.title.slice(0,200):"";
      return {source,id,title,episodes,totalEpisodes:d.count,numberStart:1,finished,
        subscriptionComplete,gapRanges,gapLabel,seasonLookupOk:true,
        seasons:Array.from(seasons,s=>({id:s.id,season:s.season,episodes:s.episodes,playable:s.playable,current:s.id===id}))
          .sort((a,b)=>a.season-b.season),
        legacyMigrationProof:{kind:"hongguo-official-metadata-v1",checkedAt:at,sourceId:id,season:current.season,
          directoryTotal:d.count,seasonTotal:current.episodes,completionEvidence}};
    }catch{return null;}
  }

  async function detail(sourceId, id, options) {
    const entry = entryOf(sourceId);
    // 只接收现有背景检查明确核实来源身份的结果。不因查询电视更新而重新访问来源。
    const commit=options?.metadataOnly&&(options.freshSeason||Object.hasOwn(options,'subscriptionMerge'))
      ?observeDirectory?.(entry.id,String(id)):null;
    let item,confirmed=false;
    const read=()=>readDetail(entry,id,options,()=>{confirmed=true;});
    try{
      item = entry.id === "huolong" && entry.type === "native" ? await read() : await observeCatalog(entry,read);
      item.library = suggestSeries(item);
      return item;
    }finally{commit?.(confirmed?item:null);}
  }

  async function readDetail(entry, id, { subscriptionMerge = false, metadataOnly = false, verifyIdentity = false, freshSeason = false, premiereLookup = false } = {},confirm) {
    if (freshSeason && (entry.id !== "hongguo" || entry.type !== "builtin" || !entry.builtin))
      throw fail("NOT_FOUND", "红果分季来源不可用");
    if (entry.type === "builtin") {
      // 内置源的 id 是纯数字分集/剧 id；不校验就把它拼进上游请求，
      // 上游对 "__nope__" 这类值回 500，最终变成 502 + axios 英文（review D1/S3）。
      if (!/^\d{1,30}$/.test(String(id))) throw fail("BAD_INPUT", "剧集 id 无效");
      // 季表与详情并行拉取（季表走独立签名接口，串行会让详情多等 200–400ms）；
      // 详情和季选择器共用一次查询。详情提供程序仍接收原来的数组或 null。
      const evidence = seasonResult(String(id), freshSeason);
      const seasonsTask = evidence.then(result=>result.rows);
      let data;
      try {
        data = await withTimeout(provider.detail(String(id), { seasonsTask, freshSeason,
          ...(entry.id==="hongguo" && entry.builtin && premiereLookup===true && {premiereLookup:true}) }), 30000, "详情加载超时");
      } catch (error) {
        // 上游对无效 id 会抛 axios 的英文 "Request failed with status code 404"，
        // 原样冒泡会变成 502 + 英文；这里统一成 404 NOT_FOUND，和 /api/play 的判定一致。
        const message = String((error && error.message) || "");
        if (/404|不存在|无效|下架|not found/i.test(message)) {
          const unavailable = fail("NOT_FOUND", "剧集不存在或已下架");
          unavailable.detailFailure = detailFailure(error);
          throw unavailable;
        }
        throw error;
      }
      if ((freshSeason || verifyIdentity) && String(data.id) !== String(id)) throw fail("BAD_INPUT", "来源返回的剧号不匹配");
      if (data.premiere) {
        const {rows,valid,noSeasonTable}=await evidence;
        if (entry.id!=="hongguo" || !entry.builtin || data.id!==String(id) ||
            data.premiere.status!=="upcoming" || data.playable!==false ||
            !Array.isArray(data.episodes) || data.episodes.length || valid===false ||
            rows?.length && (rows.length!==1 || !rows[0].current || rows[0].season!==1 ||
              rows[0].playable || rows[0].episodes!==0)) throw fail("EPISODE_CONFLICT");
        // 预约可无正式季表，不将其记为成功的分集核验，也不预热播放。
        return {source:entry.id,id:data.id,title:data.title,cover:data.cover,desc:data.description||"",
          remarks:data.badge||"待上线",tags:normTags(data.tags),...(isMature(data)&&{adult:true}),
          premiere:data.premiere,playable:false,lines:[],episodes:[],seasons:rows||[],
          seasonLookupOk:rows!==null,...(noSeasonTable&&{noSeasonTable:true}),builtin:true,finished:false};
      }
      if(String(data.id)===String(id))confirm?.();
      const episodes = (data.episodes || []).map((ep, index) => ({
        id: String(ep.id),
        name: ep.title || "第 " + (index + 1) + " 集",
      }));
      const { rows:seasonRows, valid, noSeasonTable } = await evidence;
      const advertised = seasonRows?.find(row => row.current)?.episodes;
      const verified = completion(data.completionBadge ?? data.badge, data.completionTotal, episodes);
      // 官方季表和详情都须核对，不能将暂时未开放的分集当作已经下载齐全。
      if (Number.isSafeInteger(advertised) && advertised > 0) {
        if (verified.totalEpisodes !== advertised) verified.subscriptionComplete = false;
        verified.totalEpisodes = Math.max(advertised, verified.totalEpisodes || 0);
      }
      if (data.directoryTotal > (verified.totalEpisodes || 0)) {
        verified.totalEpisodes = data.directoryTotal;
        verified.subscriptionComplete = false;
      }
      if (data.numberRepaired) verified.numberRepaired = true;
      if (data.directoryPending) verified.directoryPending = true;
      if (data.numberConflict) {
        verified.numberConflict = true;
        verified.finished = false;
        verified.subscriptionComplete = false;
      }
      // 仅使用已核验且递增的官方集号。以区间表示空位，不按上游声称的总数分配数组。
      // 有些季沿用整剧编号。仅在季表、完结文案、详情集数和连续原始集号均一致时认定。
      const first = data.episodes?.[0]?.number;
      const offset = !data.numberConflict && Number.isSafeInteger(first) && first > 1 &&
        advertised === episodes.length && data.completionTotal === advertised &&
        Number(/全\s*(\d+)\s*集/.exec(data.completionBadge || "")?.[1]) === advertised &&
        data.episodes.every((e,i) => e.number === first + i && Number(/^第\s*(\d+)\s*集$/.exec(episodes[i].name)?.[1]) === e.number) &&
        episodes.every(e => e.id && e.id !== "undefined") && new Set(episodes.map(e=>e.id)).size === episodes.length;
      if (offset) {
        verified.numberStart = first;
        verified.subscriptionComplete = verified.finished === true;
      }
      if (verified.totalEpisodes) verified.declaredEpisodes = verified.totalEpisodes;
      if (data.provisional) {
        verified.provisional = true;
        verified.totalEpisodes = episodes.length;
      }
      if (data.countDisputed) {
        // 总数差异不能证明缺的是最后一集。按独立序号显示，继续定时复查，禁止整季合并。
        verified.finished = verified.subscriptionComplete = false;
        verified.countDisputed = true;
        verified.gapLabel = "已核实 " + episodes.length + " 集，目录另标 " + data.directoryTotal + " 集，暂不合并";
      }
      markGaps(verified, (data.episodes || []).map(ep => ep.number), data.countDisputed || data.provisional ? 0 : verified.totalEpisodes, offset ? first : 1);
      // 仅为观看界面追加季内编号。选集和播放线路共用这个列表，原名、ID 与起号不变。
      if (entry.id === "hongguo" && offset && data.seasonRelative === true &&
          !data.directoryPending && !data.provisional && !data.countDisputed &&
          verified.totalEpisodes === episodes.length && !verified.gapRanges) {
        verified.seasonRelative = true;
        episodes.forEach((ep,i) => { ep.displayNumber = data.episodes[i].number - first + 1; });
      }
      // 用户看详情页时顺手预热第一集的官方清晰度（不阻塞详情返回）：
      // 点播放时 /api/play 直接命中缓存，起播少等 1–2 秒，也不会因超时误判「没有高清档」。
      if (!metadataOnly && episodes.length && typeof provider.quality === "function") {
        Promise.resolve(provider.quality(episodes[0].id)).catch(() => {});
      }
      return {
        source: entry.id,
        id: String(id),
        title: data.title,
        cover: data.cover,
        ...(isMature(data) && {adult:true}),
        ...(metadataOnly && entry.id==="hongguo" && Number.isSafeInteger(data.seasonPublishedAt) &&
          data.seasonPublishedAt>0 && data.seasonPublishedAt<=Date.now() && {seasonPublishedAt:data.seasonPublishedAt}),
        desc: data.description || "",
        remarks: verified.provisional ? episodes.length + " 集" : verified.countDisputed ? "已核实 " + episodes.length + " 集" : verified.gapLabel ? "共 " + verified.totalEpisodes + " 集 · 可用 " + episodes.length + " 集" : data.badge || "",
        tags: normTags(data.tags),
        ...libraryFields(data),
        lines: episodes.length ? [{ flag: "hg", name: "红果（服务端解密）", episodes }] : [],
        episodes,
        seasons: seasonRows || [],
        seasonLookupOk: seasonRows !== null && valid !== false,
        ...(noSeasonTable && entry.id==="hongguo" && entry.builtin && String(data.id)===String(id) && {noSeasonTable:true}),
        builtin: true,
        finished: finishedOf(data.badge),
        ...verified,
      };
    }

    const result = await sources.runtime(entry.id).call("detail", [String(id)], TIMEOUT_HOME);
    const vod = Array.isArray(result)
      ? result[0]
      : result && Array.isArray(result.list)
        ? result.list[0]
        : null;
    const norm = normVod(
      vod && typeof vod === "object" ? { ...vod, vod_id: pick(vod.vod_id, vod.id, vod.vid, id) } : null,
    );
    if (!norm) throw fail("EMPTY", "详情为空");
    if (verifyIdentity && String(pick(vod.vod_id,vod.id,vod.vid)) !== String(id))
      throw fail("BAD_INPUT","来源返回的剧号不匹配");
    if(String(pick(vod.vod_id,vod.id,vod.vid))===String(id))confirm?.();
    covers.attach(entry, withPoster(entry,vod,norm), vod);
    let lines = splitPlayUrl(vod.vod_play_url, vod.vod_play_from);
    const checked = checkNumberedLine(entry, String(id), vod, lines);
    const info = officialDetails(entry, String(id), vod, lines[0]?.episodes.length || 0);
    const canLinkMedia = !!(entry.builtin && LINKABLE.has(entry.id) && sources.linkedMedia && (info.officialUrl || info.localIndex));
    const linked = canLinkMedia ? await sources.linkedMedia.read(entry.id, String(id)) : [];
    if (linked.length) {
      lines = [{ flag: "linked", name: "授权片单", episodes: linked.map(ep => ({
        id: linkedId(id, ep), name: "第" + ep.number + "集"
      })) }];
    }
    const episodes = lines[0]?.episodes || [];
    const qimao = entry.id === "qimao" && entry.builtin && norm.id === String(id);
    if (qimao && subscriptionMerge && norm.title &&
        !(Date.now() - completedCards.get(norm.id)?.at < 6 * 3600_000)) {
      // 重启后片单缓存为空。查不到可核对的片单时仅继续分集下载。
      await withTimeout(search(entry.id, norm.title, 1), 8000, "片单核对超时").catch(() => {});
    }
    const card = qimao && completedCards.get(norm.id);
    const count = Number(vod.vod_total) || Number(/^(?:共)?(\d+)集(?: · |$)/.exec(norm.remarks)?.[1]);
    const confirmed = card && card.count === count && Date.now() - card.at < 6 * 3600_000;
    // 西饭和七猫在缺乏总集数时也会生成「全 N 集」占位，不能单凭它自动合并。
    // 七猫的其余备注属于题材标签，不能把「完结」类标签当作官方状态。
    const status = entry.builtin && entry.id === "qimao" ? "" :
      entry.id === "xifan" ? norm.remarks.replace(/^全\d+集/, "") : norm.remarks;
    const verified = verifyNumbers(completion(status, count, episodes, confirmed ? true : vod.vod_finished),
      checked, episodes, count);
    return {
      source: entry.id,
      id: String(id),
      title: norm.title,
      cover: norm.cover,
      ...(norm.adult && {adult:true}),
      desc: norm.desc,
      remarks: norm.remarks,
      tags: norm.tags,
      ...libraryFields(vod),
      lines,
      episodes,
      ...info, canLinkMedia, linkedMedia: linked.length > 0,
      builtin: false,
      finished: entry.id==="huolong" ? vod.vod_finished : finishedOf(norm.remarks, norm.title, norm.desc),
      ...verified,
    };
  }

  async function play(sourceId, { flag, id, direct = false, download = false }) {
    const entry = entryOf(sourceId);
    if (!id) throw fail("BAD_INPUT", "缺少剧集 id");
    if (entry.type === "builtin") {
      if (!/^(?:\d{1,30}|v1_[A-Za-z0-9_-]{20,40})$/.test(String(id))) throw fail("BAD_INPUT", "剧集 id 无效");
      // 官方接口能取到真实多档（360P–1080P，全部 HEVC + CENC），服务端解密后按 Range 转发。
      // 菜单要如实反映可用档位：查不到档位时只列 360P 兼容档，不伪造点不开的高清项。
      // 档位信息只用于渲染菜单：它失败（超时/上游抖动/熔断）不能连累取流地址，否则本来能播的剧也 502。
      let info = null;
      try {
        info = await provider.quality(String(id));
      } catch (error) {
        console.warn(
          JSON.stringify({
            event: "play_quality_failed",
            id: String(id),
            message: String((error && error.message) || error),
          })
        );
      }
      // 分集不存在时官方接口回「model 返回错误码 101000」（实测假 id/把剧 id 当集 id 都是它）。
      // 以前只 warn 就当能播，于是假 id 也返回 200 + 可播地址。这里只把「明确的缺失/无效」映射成 404；
      // 超时、限流、风控、HTTP 5xx 等上游故障不匹配，仍按原样降级成兼容档（不能掩盖成 404）。
      const qualityError = String((info && info.error) || "");
      if (qualityError && /不存在|无效|404|下架|not found|101000/i.test(qualityError)) {
        throw fail("NOT_FOUND", "剧集不存在或已下架");
      }
      const all = info && Array.isArray(info.tiers) && info.tiers.length ? info.tiers : null;
      // 1080P 是 HEVC（设备/浏览器支持时可硬解）；360P–720P 是 H.266/VVC，浏览器一定解不了。
      // 只有服务端装了 7.1+ 的 ffmpeg 时，VVC 档才以「服务端转码成 H.264 HLS 分片」的形式提供（可播放、可拖动）。
      const canTranscode = transcodeAvailable();
      // 1080P 档是 HEVC：浏览器多半解不了，但 ffmpeg 能转成 H.264 1080P（HONGGUO_HEVC_TRANSCODE=0 可关）。
      const canHevcTranscode = canTranscode && hevcTranscodeEnabled();
      const vvcCount = all ? all.filter((tier) => tier.codec === "vvc").length : 0;
      const hevcCount = all ? all.filter((tier) => tier.codec === "hevc").length : 0;
      const tiers = all ? all.filter((tier) => tier.codec !== "vvc" || canTranscode) : null;
      // 「自动」实际上等价于最高档：把它的 codec 标成最高档编码，前端才能按本机解码能力
      // 正确置灰/回落（否则无 HEVC 的浏览器会默认起播必然黑屏的 1080P HEVC 流）。
      const topTier = tiers && tiers.length ? tiers[0] : null;
      // VVC 档位走服务端 HLS 转码（/api/tc 清单）：清单能在播放中持续追加分片，
      // 播放器因此拿得到真实总时长、进度条可拖动（旧的管道 fMP4 两样都做不到）。
      const hlsUrl = (key) => "/api/tc/" + id + "/" + encodeURIComponent(key) + "/index.m3u8";
      // 最高档需要服务端转码的情况：VVC（只能转码）或 HEVC（转成 H.264 才能到处播）。
      const needsTranscode = (tier) =>
        Boolean(tier && ((tier.codec === "vvc" && canTranscode) || (tier.codec === "hevc" && canHevcTranscode)));
      const topTranscoded = needsTranscode(topTier);
      const options = [
        {
          key: "auto",
          label: "自动（最高）",
          height: topTier ? topTier.height : 0,
          codec: topTier ? topTier.codec : "",
          transcode: topTranscoded,
          hls: topTranscoded,
          // 最高档需要转码（VVC / HEVC）时，「自动」也必须走转码清单：直连一定黑屏。
          url: topTranscoded ? hlsUrl(topTier.key) : "/api/stream/" + id + "?q=auto",
        },
        ...(tiers || []).map((tier) => {
          const transcoded = needsTranscode(tier);
          return {
            key: tier.key,
            label: tier.label,
            height: tier.height,
            codec: tier.codec,
            transcode: transcoded,
            hls: transcoded,
            url: transcoded ? hlsUrl(tier.key) : "/api/stream/" + id + "?q=" + encodeURIComponent(tier.key),
          };
        }),
        { key: "compat", label: "360P 兼容", height: 360, codec: "h264", transcode: false, hls: false, url: "/api/stream/" + id + "?q=compat" },
      ];
      const noteParts = [];
      if (canHevcTranscode && hevcCount)
        noteParts.push("1080P 原片是 HEVC 编码，已由服务端转码成 H.264 的 HLS 分片流（多数浏览器可直接播放）。");
      else if (tiers && hevcCount)
        noteParts.push("1080P 为 HEVC 编码：设备支持 HEVC 时可硬解，不支持时会自动回落到本机可播的最高档。");
      if (canTranscode && vvcCount)
        noteParts.push("360P–720P 是 H.266/VVC，浏览器无法解码，已由服务端转码成 H.264 的 HLS 分片流（可播放、可拖动进度；首段约 1–3 秒就绪）。");
      else if (vvcCount)
        noteParts.push("官方 360P–720P 档位是 H.266/VVC 编码，浏览器无法解码，且服务端未启用转码（安装 ffmpeg 7.1+ 后可用），未列入菜单。");
      return {
        type: "native",
        // 与菜单里的「自动」保持一致：最高档是 VVC 时给的是转码清单地址。
        url: options[0].url,
        contentType: topTranscoded ? "application/vnd.apple.mpegurl" : "video/mp4",
        quality: {
          options,
          note: noteParts.length ? noteParts.join(" ") : "未取到高清档（官方接口暂不可用），当前仅提供 360P 兼容线路。",
        },
      };
    }

    if (entry.id==="huolong" && entry.type==="native")
      return sources.runtime(entry.id).call("play",[flag,id,download]);
    let out;
    if (entry.builtin && LINKABLE.has(entry.id) && String(id).startsWith("linked:")) {
      const parts = String(id).split(":");
      const linked = await sources.linkedMedia.read(entry.id, parts[1]);
      const ep = linked.find(item => linkedId(parts[1], item) === id);
      if (!ep) throw fail("NOT_FOUND", "授权片单已变化，请刷新详情");
      out = { url: ep.url };
      direct = false;
    } else {
      out = await sources.runtime(entry.id).call("play", [String(flag || "flag"), String(id), []], TIMEOUT_SEARCH);
    }
    let url = "";
    let headers = {};
    if (typeof out === "string") {
      url = out;
    } else if (out && typeof out === "object") {
      if (out.parse && Number(out.parse) !== 0)
        throw fail("NEED_PARSE", "该源需要 webview 嗅探解析（parse=1），网页版无法直接播放");
      const rawUrl = pick(out.url, out.playUrl, out.play_url);
      url = rawUrl == null ? "" : String(rawUrl).trim();
      const rawHeaders = out.header || out.headers;
      headers = rawHeaders && typeof rawHeaders === "object" && !Array.isArray(rawHeaders) ? rawHeaders : {};
    }
    if (!url) {
      // 源用 error 字段说明原因（内置源约定的 MISSING_EPISODE 等）。区分两件事：
      //   - 上游网络/限流故障 -> 502（UPSTREAM_ERROR），不能伪装成 404；
      //   - 其余（没有这一集/分集不存在）-> 404 NOT_FOUND，不能 200 返回空地址。
      const sourceError = String((out && !Array.isArray(out) && (out.error || out.err || out.msg)) || "");
      if (/UPSTREAM_FAILED|UPSTREAM|TIMEOUT|ECONN|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|socket|TLS|HTTP\s*\d{3}|限流|风控|网络/i.test(sourceError)) {
        throw fail("UPSTREAM_ERROR", "该源上游暂时不可用：" + (sourceError || "无响应"));
      }
      throw fail("NOT_FOUND", "该源没有这一集（分集可能不存在）");
    }
    if (/^[0-9a-f]{32}$/i.test(url)) throw fail("ENCRYPTED", "该源返回加密标识而非播放地址，网页版暂不支持");
    // 很多源返回协议相对地址（//cdn/x.m3u8），浏览器能识别但服务端 new URL 会失败。
    if (url.startsWith("//")) url = "https:" + url;

    const type = classifyUrl(url);
    const referer = headerValue(headers, "referer");
    // 部分源只接受自己的 UA（如 okhttp），把 UA 也带到代理参数里。
    const userAgent = headerValue(headers, "user-agent").replace(/[\r\n]/g, "").slice(0, 300);
    const encoded = encodeURIComponent(url);
    const proxyBase = type === "hls" ? "/api/hls?u=" : "/api/media?u=";
    const session = entry.type === "native" && entry.id === "huangju" ? out.sessionId : "";
    const proxyUrl =
      proxyBase + encoded +
      (session ? "&hj=" + encodeURIComponent(session) : "") +
      (referer ? "&r=" + encodeURIComponent(referer) : "") +
      (userAgent ? "&ua=" + encodeURIComponent(userAgent) : "");
    // 默认只回本站代理地址：源侧 headers（可能含源自己的 Authorization/Cookie）与上游直链
    // 都不该出现在 API 响应里，代理需要的信息已经编码进 url 的 r/ua 参数。
    // 用户显式选择「直连优先」时（direct=1）才额外回上游直链与代理兜底地址：
    // 前端先试直连，失败/跨域被拦时再自动切回 proxyUrl，NAS 上行只在那时产生。
    // 短剧 one 的免费集要求官网分集 Referer，浏览器直连无法保留。
    const needsReferer = entry.builtin && entry.id === "duanju-one" && referer;
    if (!session && !needsReferer && direct && (type === "hls" || type === "mp4")) {
      return { type, url, proxyUrl, direct: true };
    }
    return { type, url: proxyUrl };
  }

  // 播放降级：主源取不到流时，用剧名到其它源找同一部剧，返回可直接跳转的候选（含对应集序号）。
  // 只做检索与详情校验，不预先取流——换源是否可播由前端实际播放时判定。
  async function playFallback(sourceId, { id, index, episodeId, episodeName, adult=true, knownMature, eligible=()=>true } = {}) {
    const entry = entryOf(sourceId);
    const targetId = String(id || "").trim();
    if (!targetId) throw fail("BAD_INPUT", "缺少剧 id");
    const epIndex = Math.max(0, Math.floor(Number(index) || 0));
    const base = await withTimeout(detail(entry.id, targetId), 30000, "详情加载超时");
    const wanted = episodeId ? base.episodes.find(e => e.id === episodeId) :
      episodeName ? base.episodes.find(e => e.name === episodeName) : base.episodes[epIndex];
    if (!wanted || base.provisional) return { source: entry.id, id: targetId, title: base.title, epIndex, candidates: [] };
    const number = episodeNumber(wanted);
    const title = String(base.title || "").trim();
    if (!title) throw fail("EMPTY", "无法确定剧名，不能自动换源");
    const others = sources.list().sources.filter((item) => item.id !== entry.id && eligible(item.id));
    const found = await Promise.all(
      others.map(async (item) => {
        try {
          const result = await withTimeout(search(item.id, title, 1), FALLBACK_TIMEOUT, "换源检索超时");
          let best = null;
          for (const candidate of result.items || []) {
            const score = titleScore(candidate.title, title);
            const marked=isMature({...candidate,source:item.id},sources) || !!knownMature?.(item.id+"|"+candidate.id);
            if(marked && !adult)continue;
            if (!best || score > best.score) best = { id: candidate.id, title: candidate.title, score, marked };
          }
          if (!best || best.score < FALLBACK_MIN_SCORE) return null;
          const data = await withTimeout(detail(item.id, best.id), FALLBACK_TIMEOUT, "换源详情超时");
          const marked=best.marked || isMature(data,sources) || !!knownMature?.(item.id+"|"+best.id);
          if(marked && !adult)return null;
          const episodes = (data.lines && data.lines[0] && data.lines[0].episodes) || data.episodes || [];
          if (!episodes.length || data.provisional) return null;
          // 稀疏片单的位置会因补集改变，换源只能选同一集，不能夹到最后一集。
          const target = episodes.findIndex(ep => number ? episodeNumber(ep) === number : ep.name === wanted.name);
          if (target < 0) return null;
          return {
            source: item.id,
            name: item.name || item.id,
            id: best.id,
            ...(marked && {adult:true}),
            title: data.title || best.title || title,
            episodeCount: episodes.length,
            targetIndex: target,
            episodeId: /^[\w.:-]{1,160}$/.test(episodes[target].id) ? episodes[target].id : "",
            episodeName: String((episodes[target] && episodes[target].name) || ""),
            score: Math.round(best.score * 1000) / 1000,
          };
        } catch {
          return null; // 单个源失败只少一个候选，不影响整体降级
        }
      }),
    );
    const candidates = found
      .filter(Boolean)
      .sort((a, b) => b.score - a.score || b.episodeCount - a.episodeCount)
      .slice(0, FALLBACK_MAX);
    return { source: entry.id, id: targetId, title, epIndex, candidates };
  }

  // 聚合接口与网页逐源请求共用同一个匹配器。
  async function searchAll(keyword, page = 1, flags, eligible=()=>true) {
    const pageNo = Number(page) || 1;
    const groups = await Promise.all(
      sources.list().sources.filter(s=>eligible(s.id)).map(async (source) => {
        const started = Date.now();
        const kw = String(keyword == null ? "" : keyword);
        try {
          const result = await withTimeout(searchTitles(source.id, kw, pageNo, flags), TIMEOUT_AGGREGATE, "聚合检索超时");
          return {
            source: source.id,
            name: source.name,
            ms: Date.now() - started,
            items: (result.items || []).map((item) => ({ ...item, source: source.id, sourceName: source.name })),
            hasMore: Boolean(result.hasMore),
            fallback: Boolean(result.fallback),
            fallbackReason: result.fallbackReason || "",
            note: result.note || "",
            poolSize: result.poolSize || 0,
          };
        } catch (error) {
          if (source.type === "local" && error.code === "NOT_FOUND") {
            return { source: source.id, name: source.name, ms: Date.now() - started,
              items: [], hasMore: false, note: "未配置黄豆本地索引" };
          }
          return {
            source: source.id,
            name: source.name,
            ms: Date.now() - started,
            items: [],
            hasMore: false,
            error: String((error && error.message) || error).replace(/https?:\/\/\S+/g, "上游地址"),
          };
        }
      }),
    );

    const items = groups.flatMap((group, sourceOrder) =>
      group.items.map(item => ({...item, sourceOrder}))).sort(TitleSearch.compare);

    return {
      aggregate: true,
      q: keyword,
      page: pageNo,
      items,
      // 聚合整体还有下一页 = 至少一组还有，且没到翻页硬上限。
      hasMore: pageNo < MAX_PAGE && groups.some((group) => group.hasMore),
      groups: groups.map((group) => ({
        source: group.source,
        name: group.name,
        count: group.items.filter(i => i.match.kind === "main").length,
        ms: group.ms,
        hasMore: group.hasMore,
        fallback: group.fallback,
        fallbackReason: group.fallbackReason || "",
        note: group.note || "",
        poolSize: group.poolSize,
        error: group.error,
      })),
    };
  }

  // 运维：清空目录层缓存（首页 SWR 各页 + 推荐页上次成功结果）。
  // homePending 里的在途请求不清：清掉反而会让同一次刷新跑两份，它自己结束就会出队。
  function clearCache(changedSource) {
    if (changedSource) {
      // 版本不变、仅切换本机线路时，旧请求可以结束，但不能重新写入新线路的缓存。
      for (const key of homePending.keys()) if (key.startsWith(changedSource+":")) homePending.delete(key);
      if (changedSource==="hongguo") builtinSearch = createBuiltinSearch(provider);
    }
    const homes = homeCache.size;
    homeCache.clear();
    completedCards.clear();
    if (changedSource) covers.invalidate(changedSource);
    else covers.clear();
    const recommend = recommendGood ? 1 : 0;
    recommendGood = null;
    return { homes, recommend };
  }

  // 启动预热：把内置红果推荐池先抓进缓存，避免用户第一次搜索等 5–10 秒。
  function warmup() {
    return builtinSearch.warmup ? builtinSearch.warmup() : Promise.resolve();
  }

  // 源健康检查：默认只校验首页/详情可达（快）；deep=1 时额外真实取流校验首块是否为 ftyp。
  async function health(sourceId, options = {}) {
    const entry = entryOf(sourceId);
    const deep = Boolean(options && options.deep);
    const started = Date.now();
    let lastError = "";
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        // 健康检查要探真实上游：force 绕过首页缓存，否则缓存命中会把故障源判成正常。
        const homeData = await withTimeout(home(entry.id, 1, { force: true }), 15000, "健康检查超时");
        let playback = null;
        if (deep && entry.type === "builtin" && homeData.items.length) {
          const sample = sources.health?.sample(entry.id, "stream");
          let active = true;
          try {
            const result = await withTimeout(probeHongguo({
              rotation:manualProbes, recovering:sources.health?.streamOpen?.(entry.id), active:() => active,
              home:() => homeData, detail:id => provider.detail(id),
              stream:vid => provider.stream(vid, {track:false}),
            }), 15000, "深度自检超时");
            if (result.ok) {
              sample?.success(result.channel);
              playback = {ok:true, bytes:result.bytes, total:result.total, head:"ftyp"};
            } else {
              if (result.failures) sample?.failure(result.error, result.failures);
              playback = {ok:false, error:!result.failures ? "可核验样本不足" :
                result.error?.code === "TIMEOUT" ? "请求超时" : "取流校验失败"};
            }
          } catch (error) {
            playback = {ok:false, error:error?.code === "TIMEOUT" ? "请求超时" : "取流校验失败"};
          } finally {
            active = false;
          }
        }
        return {
          source: entry.id,
          name: entry.name,
          ok: true,
          ms: Date.now() - started,
          items: homeData.items.length,
          playback,
          degraded: Boolean(playback && !playback.ok),
        };
      } catch (error) {
        lastError = String((error && error.message) || error);
        // 首页本身是网络瞬断时重试一次；语义错误不重试。
        if (attempt === 0 && /ENOTFOUND|EAI_AGAIN|ECONN|socket|TLS|disconnected|timeout|超时/i.test(lastError)) {
          await new Promise((resolve) => setTimeout(resolve, 400));
          continue;
        }
        break;
      }
    }
    return {
      source: entry.id,
      name: entry.name,
      ok: false,
      ms: Date.now() - started,
      items: 0,
      error: /timeout|超时/i.test(lastError) ? "目录检查超时" : "目录检查失败",
    };
  }

  // 有独立推荐频道时保持原站顺序，避免混入红果榜单和评分。
  async function recommend(page = 1, sourceId) {
    const pageNo = Number(page) || 1;
    if (sourceId && sourceId !== "hongguo" && sourceId !== "__all") {
      const first = await home(sourceId, 1);
      const tid = first.recommendTid;
      const list = tid ? (tid === first.homeTid && pageNo === 1 ? first : await category(sourceId, tid, pageNo, {}))
        : pageNo === 1 ? first : await home(sourceId, pageNo);
      return {
        source: sourceId, recommend: true, tid: tid || "", classes: first.classes,
        ...(sourceId === "huangju" && list.note ? { note: list.note } : {}),
        page: pageNo, items: list.items.map(item => ({ ...item, source: sourceId })), hasMore: list.hasMore,
      };
    }
    let pool = null;
    let stale = false;
    try {
      pool = await withTimeout(provider.recommendPool(), 45000, "推荐加载超时");
      recommendGood = { at: Date.now(), pool };
    } catch (error) {
      // 四条榜整批失败（上游风控/网络）时回落上次成功的结果，推荐页不至于整页报错。
      if (!recommendGood) throw error;
      pool = recommendGood.pool;
      stale = true;
    }
    const start = (pageNo - 1) * RECOMMEND_PER_PAGE;
    const slice = pool.slice(start, start + RECOMMEND_PER_PAGE);
    return {
      source: "hongguo",
      sourceName: "红果推荐",
      recommend: true,
      page: pageNo,
      items: slice.map((row) => {
        const item = normVod(row);
        if (!item) return null;
        return {
          ...item,
          source: "hongguo",
          sourceName: row.bang || "红果热播榜",
          score: row.score,
          heat: row.heat,
          bang: row.bang,
          rank: row.rank,
        };
      }).filter(Boolean),
      // 池子按真实长度判定，并同样受 MAX_PAGE 硬上限约束（空页/末页都为 false）。
      hasMore: pageNo < MAX_PAGE && start + slice.length < pool.length,
      total: pool.length,
      stale,
    };
  }

  function confirmSeasonOrder(id, entries) {
    const entry = entryOf("hongguo");
    if (entry.id !== "hongguo" || entry.type !== "builtin" || !entry.builtin) return false;
    return verifyArchivedOrder(id, entries);
  }

  return { home, category, search, searchTitles, searchAll, recommend, detail, confirmSeasonOrder, legacyMigrationDetail, loadSeasons, loadSeasonCalendar, cover: covers.get, invalidatePosters:covers.invalidate, imageRequest:(url,id)=>imageRequest(sources,url,id), clearPosterCache: covers.clear, play, playFallback, health, warmup, clearCache };
}
