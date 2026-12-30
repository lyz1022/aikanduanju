// 剧果公开目录与访客播放。会话只留在宿主内存里，既不下发到浏览器也不传给 JS 源。
import { randomUUID } from "node:crypto";
import { safeFetch } from "../net.mjs";
import { attachHuangjuProbeOrder } from "./probe-episode.mjs";
import { fail } from "../errors.mjs";
import { withTimeout } from "../util.mjs";
import { readResponseLimited } from "./runtime.mjs";

import { normalizePlatformRules, readPlatformField } from "./platform-rules.mjs";

const SITE = "https://huangju.net";
const BOOK = /^[A-Za-z0-9_-]{1,110}-[1-9]\d{0,15}$/;
const sessions = new Map();
const CHARTS = new Map([["completed", "推荐榜"], ["hot", "热播榜"], ["new", "新剧榜"]]);
const TOPIC = "ai-adult-short-drama";
// 官网两个分页入口均将大于 100 的页码钳制到 100，不能把末页反复展示。
const MAX_PAGE = 100;

// 只容忍短时连接和服务故障，拒绝访问、分页/内容异常等仍按原错误上报。
function transient(err) {
  return ["TIMEOUT", "ECONNRESET", "ETIMEDOUT", "ECONNREFUSED", "EAI_AGAIN", "ENOTFOUND",
    "ENETUNREACH", "EHOSTUNREACH"].includes(err.code) ||
    (err.code === "UPSTREAM" && [408, 500, 502, 503, 504].includes(err.httpStatus));
}

// 同一预算覆盖 DNS、连接、快速断连重试和读体。超时后停止传输，晚到结果不进入目录。
async function homeRead(run, timeoutMs, retry = true) {
  const controller = new AbortController();
  try {
    // 先挂总计时器，避免底层连接恰好到期时又启动一次没有剩余时间的重试。
    const pending = Promise.resolve().then(() => run({ timeoutMs, signal: controller.signal, retry }));
    return await withTimeout(pending, timeoutMs, "剧果目录请求超时");
  } catch (error) {
    controller.abort(error);
    if (!transient(error)) throw error;
    return { failure: error };
  }
}

function valid(condition, reason, code = "UPSTREAM") {
  if (!condition) throw fail(code, "剧果：" + reason);
}

function isMedia(url, media) {
  return url.origin === media && !url.username && !url.password && !url.hash;
}

// 只接受 API 颁发给本站整个域的短期安全 Cookie，不接收前端提供的 Cookie。
function startSession(headers, url, media, sessions) {
  let expires = Date.now() + 30 * 60 * 1000;
  const cookies = [];
  for (const raw of headers.getSetCookie()) {
    const [pair, ...attrs] = raw.split(";").map(value => value.trim());
    if (!attrs.some(s => /^domain=\.?huangju\.net$/i.test(s)) ||
        !attrs.some(s => /^secure$/i.test(s)) || !attrs.some(s => /^path=\/$/i.test(s)) ||
        !/^[\w-]+=[^\s;]+$/.test(pair)) continue;
    for (const attr of attrs) {
      if (/^expires=/i.test(attr)) {
        const until = Date.parse(attr.slice(8));
        if (Number.isFinite(until)) expires = Math.min(expires, until);
      }
      if (/^max-age=-?\d+$/i.test(attr)) expires = Math.min(expires, Date.now() + Number(attr.slice(8)) * 1000);
    }
    cookies.push(pair);
  }
  valid(cookies.length && expires > Date.now(), "访客会话不可用");
  for (const [key, session] of sessions) if (session.expires <= Date.now()) sessions.delete(key);
  while (sessions.size >= 128) sessions.delete(sessions.keys().next().value);
  const key = randomUUID();
  sessions.set(key, { cookie: cookies.join("; "), expires, media, urls: new Set([url]) });
  return key;
}

export function guestSession(key, target) {
  return lookupSession(sessions, key, target);
}

function lookupSession(sessions, key, target) {
  if (!key) return null;
  const session = sessions.get(key);
  if (session && session.expires <= Date.now()) sessions.delete(key);
  valid(session && session.expires > Date.now() && session.urls.has(target) && isMedia(new URL(target), session.media),
    "会话已过期或地址不属于该剧集，请重新播放", "PROTECTED");
  return {
    cookie: session.cookie,
    allowChild(abs) {
      valid(isMedia(new URL(abs), session.media), "播放列表含非本站媒体");
      valid(session.urls.size < 6000 || session.urls.has(abs), "分片数量超限");
      session.urls.add(abs);
    },
  };
}

import {directPosterUrl} from "./poster-direct-rules.mjs";

function card(row, rules, poster) {
  valid(typeof row?.slug === "string" && row.slug.length > 0, "作品编号异常");
  const id = row.slug + "-" + row.id;
  valid(BOOK.test(id) && typeof row.title === "string" && row.title.trim() && Number.isSafeInteger(row.id), "作品字段异常");
  const total = Number.isSafeInteger(row.totalEpisodes) && row.totalEpisodes > 0 ? row.totalEpisodes : 0;
  const cover = [readPlatformField(row, rules.fields.cover), row.cover, row.coverWide, row.coverHUrl]
    .find(value => value && URL.canParse(value) && isMedia(new URL(value), rules.media)) || "";
  const tags = Array.isArray(row.tags) ? row.tags.map(tag => typeof tag === "string" ? tag : tag?.name) : [];
  // 部分榜单的 summary 只是重复剧名，不能当成剧情简介。
  const description = [readPlatformField(row, rules.fields.description), row.summary].find(text =>
    typeof text === "string" && text.trim() && text.trim() !== row.title.trim());
  return {
    vod_id: id, vod_name: String(row.title), vod_pic: poster ? directPosterUrl("huangju",poster,rules.fields.cover==="coverUrl" ? row : {...row,coverUrl:readPlatformField(row,rules.fields.cover) || row.coverUrl},cover) : cover,
    fanart: [row.coverWide, row.coverHUrl].find(v => v && v !== cover && URL.canParse(v) && isMedia(new URL(v), rules.media)) || "",
    vod_tag: [...new Set([row.category?.name, ...tags].filter(Boolean))].join("/"),
    vod_content: description || "",
    vod_year: row.year || "", vod_area: row.region || "",
    score: typeof row.score === "number" && row.score > 0 ? row.score : 0,
    heat: Number.isSafeInteger(row.playCount) && row.playCount > 0 ? String(row.playCount) : "",
    vod_remarks: total ? "18+ · 共" + total + "集" : "18+",
    ...(row.status === "completed" || row.status === "ongoing" ? { vod_finished: row.status === "completed" } : {}),
    vod_total: total, vod_official_url: SITE + "/drama/" + id + "/ep-1",
  };
}

function topicCards(html, rules, poster) {
  const canonical = /<link\b[^>]*rel="canonical"[^>]*href="([^"]+)"/i.exec(html);
  valid(canonical?.[1] === SITE + "/topic/" + TOPIC, "专题地址不匹配");
  const items = new Map();
  for (const [, slug, id, body] of html.matchAll(/<a\b[^>]*\shref="\/drama\/([\w-]{1,110})-([1-9]\d{0,15})\/ep-1"[^>]*>([\s\S]*?)<\/a>/gi)) {
    const name = /<h3\b[^>]*>([^<]+)<\/h3>/i.exec(body)?.[1]?.trim();
    if (!name || items.has(id)) continue;
    const src = /<img\b[^>]*\ssrc="([^"]+)"/i.exec(body)?.[1] || "";
    const total = /(?:^|\D)([1-9]\d{0,5})\s*集/.exec(body.replace(/<[^>]+>/g, " "))?.[1];
    const title = name.replace(/&(amp|quot|#x27|lt|gt);/g, (_, key) =>
      ({ amp: "&", quot: '"', "#x27": "'", lt: "<", gt: ">" })[key]);
    items.set(id, card({ slug, id: Number(id), title, coverUrl: src.replace(/&amp;/g, "&"), totalEpisodes: Number(total) }, rules, poster));
  }
  valid(items.size > 0, "官网未提供可识别的专题内容");
  return [...items.values()];
}

export function createHuangjuRuntime(request = safeFetch, {rules:input, poster, isolated = false, signal} = {}) {
  const rules = normalizePlatformRules("huangju", input);
  const {api:API, paths, fields, timeoutMs} = rules;
  // 候选自检不占用、淘汰正式会话。热更新前已签发的短期会话仅对原媒体域有效。
  const store = isolated ? new Map() : sessions;
  async function read(url, home) {
    const catalog = url.startsWith(SITE + "/") || url.startsWith(API + paths.series + "?") || url === API + paths.categories;
    signal?.throwIfAborted();
    const options = { redirect: "manual", allowPrivate: false, strictGlobal:true,
      timeoutMs: Math.min(timeoutMs, home?.timeoutMs ?? (catalog ? 6000 : timeoutMs)),
      signal: signal && home ? AbortSignal.any([signal,home.signal]) : signal ?? home?.signal };
    let res;
    try { res = await request(url, options); }
    catch (err) {
      if (!catalog || options.signal?.aborted || home?.retry === false ||
          !["TIMEOUT", "ECONNRESET", "ETIMEDOUT"].includes(err.code)) throw err;
      res = await request(url, options);
    }
    if (!res.ok || options.signal?.aborted) {
      if (res.discard) res.discard();
      else res.body?.cancel().catch(() => {});
      options.signal?.throwIfAborted();
      throw Object.assign(fail("UPSTREAM", "剧果官网返回 HTTP " + res.status), { httpStatus: res.status });
    }
    const raw = await readResponseLimited(res, { maxBytes: 4 * 1024 * 1024, signal: options.signal, timeoutMs: options.timeoutMs });
    return { text: raw.toString("utf8"), headers: res.headers };
  }

  async function api(path, origin = API, home) {
    const { text, headers } = await read(origin + path, home);
    let data;
    try { data = JSON.parse(text); }
    catch { throw fail("UPSTREAM", "剧果返回格式异常"); }
    return { data, headers };
  }

  async function listing(tid, page, keyword, home) {
    const n = Number(page);
    valid(Number.isSafeInteger(n) && n >= 1 && n <= MAX_PAGE, "页码无效", "BAD_INPUT");
    if (tid === "topic:" + TOPIC && !keyword) {
      const list = n === 1 ? topicCards((await read(SITE + "/topic/" + TOPIC)).text, rules, poster) : [];
      return { page: n, pagecount: 1, hasMore: false, list };
    }
    // 官网剧场为推荐、热播、新剧榜返回含海报和简介的完整卡片，分类和搜索走另一分页协议。
    const chart = !keyword && CHARTS.has(tid);
    const size = chart ? 30 : 24;
    let response;
    if (chart) {
      response = await api(paths.charts + "?sort=" + tid + "&page=" + n, SITE, home);
    } else {
      const params = new URLSearchParams({ page: String(n), pageSize: String(size) });
      if (keyword) params.set("q", keyword);
      else {
        valid(/^category:[\w-]{1,128}$/.test(tid), "分类无效", "BAD_INPUT");
        params.set("category", tid.slice(9));
      }
      response = await api(paths.series + "?" + params);
    }
    const { data } = response;
    const items = readPlatformField(data, fields.items);
    valid(data?.page === n && data.pageSize === size && Number.isSafeInteger(data.total) &&
      data.total >= 0 && Array.isArray(items) && items.length <= size, "分页数据无效");
    // 组合 slug 可以包含连字符，不能让负数编号被解释成以连字符结尾的另一个剧名。
    if (home) valid(items.length > 0 && items.length <= data.total &&
      items.every(row => Number.isSafeInteger(row?.id) && row.id > 0), "首页榜单数据无效");
    const pages = Math.min(MAX_PAGE, Math.ceil(data.total / size));
    const list = items.map((row, i) => chart
      ? { ...card(row, rules, poster), bang: CHARTS.get(tid), rank: (n - 1) * size + i + 1 }
      : card(row, rules, poster));
    return { list, page: n, pagecount: pages, hasMore: n < pages && list.length > 0 };
  }

  async function series(id) {
    valid(BOOK.test(id), "剧目编号无效", "BAD_INPUT");
    const { data } = await api(paths.series + "/" + id);
    const item = card(data, rules, poster);
    const rows = readPlatformField(data, fields.episodes);
    valid(item.vod_id === id && Array.isArray(rows), "详情不匹配");
    // 在过滤访问权限前统计，重复编号与重复 ID 的所有候选都不用于播放。
    const numbers = new Map(), ids = new Map();
    for (const ep of rows) {
      if (!ep) continue;
      numbers.set(ep.epNo, (numbers.get(ep.epNo) || 0) + 1);
      ids.set(ep.id, (ids.get(ep.id) || 0) + 1);
    }
    const episodes = rows.filter(ep => {
      if (ep?.playable !== true || ep.locked || ep.vip || ep.preview) return false;
      if (Number.isSafeInteger(ep.epNo) && ep.epNo > 0 && Number.isSafeInteger(ep.id) && ep.id > 0 &&
          numbers.get(ep.epNo) === 1 && ids.get(ep.id) === 1) return true;
      item.vod_number_conflict = true;
      return false;
    }).sort((a, b) => a.epNo - b.epNo);
    return { item, episodes, dramaId: data.id };
  }

  const methods = {
    async home() {
      const chart = async (tid, options) => ({ tid, result: await listing(tid, 1, undefined, options) });
      const [recommended, genres] = await Promise.all([
        homeRead(options => chart("completed", options), 5200),
        homeRead(options => api(paths.categories, API, options), 5200),
      ]);
      const data = genres.failure ? [] : genres.data;
      valid(Array.isArray(data), "分类异常");
      // 备用榜共用一段时间。热播榜成功就不再请求新剧榜，全部超时则交回原错误供上层保护旧记录。
      let current = recommended;
      if (recommended.failure) {
        current = await homeRead(async options => {
          try { return await chart("hot", options); }
          catch (err) {
            if (options.signal.aborted || !transient(err)) throw err;
            return chart("new", options);
          }
        }, 4800, false);
        if (current.failure) throw recommended.failure;
      }
      const { tid, result } = current;
      const note = [recommended.failure && "推荐榜暂不可用，本次显示" + CHARTS.get(tid),
        genres.failure && "题材分类暂不可用"].filter(Boolean).join("。");
      const classes = [...CHARTS].map(([type_id, type_name]) => ({ type_id, type_name, group: "rank" }));
      classes.push({ type_id: "topic:" + TOPIC, type_name: "AI 成人短剧", group: "topic" });
      for (const c of data) {
        if (c?.name && c.dramaCount !== 0 && typeof c.slug === "string" && /^[\w-]{1,128}$/.test(c.slug)) {
          classes.push({ type_id: "category:" + c.slug, type_name: c.name, group: "genre" });
        }
      }
      return { ...result, class: classes, featured: result.list.slice(0, 6),
        home_tid: tid, recommend_tid: tid, ...(note && { note }) };
    },
    category(tid, page = 1) { return listing(tid, page); },
    search(word, quick, page = 1) {
      const q = String(word || "").trim();
      return q ? listing("", page, q) : { page, list: [], hasMore: false };
    },
    async detail(id) {
      const { item, episodes } = await series(id);
      if (isolated) attachHuangjuProbeOrder(item,id,episodes);
      item.vod_play_from = "剧果公开分集";
      item.vod_play_url = episodes.map(ep => "第" + ep.epNo + "集$" + id + ":" + ep.id).join("#");
      return { list: [item] };
    },
    async play(flag, episodeId) {
      const parts = String(episodeId).split(":");
      valid(parts.length === 2 && /^[1-9]\d{0,15}$/.test(parts[1]), "分集编号无效", "BAD_INPUT");
      const { episodes, dramaId } = await series(parts[0]);
      const ep = episodes.find(item => String(item.id) === parts[1]);
      valid(ep, "该集暂未开放", "NOT_FOUND");
      const { data, headers } = await api(paths.play + "/" + ep.id);
      valid(data?.episodeId === ep.id && data.dramaId === dramaId && data.epNo === ep.epNo &&
        !data.preview && !data.locked && !data.vip && URL.canParse(data.url), "分集不可用", "NOT_FOUND");
      const url = new URL(data.url);
      valid(isMedia(url, rules.media) && /\.(m3u8|mp4)$/i.test(url.pathname), "不支持的媒体地址");
      return { url: url.href, sessionId: startSession(headers, url.href, rules.media, store), header: { Referer: SITE + "/" } };
    }
  };
  return {
    logs: [], dispose() { if (isolated) store.clear(); },
    ...(isolated && {guestSession:(key,target)=>lookupSession(store,key,target)}),
    async call(method, args = []) {
      valid(Object.hasOwn(methods, method), "方法无效", "BAD_METHOD");
      return methods[method](...args);
    }
  };
}
