// 只接收已验签并拼装好的候选。自检不借用在线缓存、账号、订阅或健康记录。
import {mkdtemp, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {fail} from "../errors.mjs";
import {safeFetch, isPrivateHost} from "../net.mjs";
import {withTimeout} from "../util.mjs";
import {probeMp4Head} from "../mp4.mjs";
import {checkNumberedLine} from "../episode-gaps.mjs";
import {splitPlayUrl, classifyUrl} from "../catalog.mjs";
import {readResponseLimited, SourceRuntime, validateMeta} from "./runtime.mjs";
import {OfficialRouteRuntime, verifyManifest} from "./official-routes.mjs";
import {createHuangjuRuntime} from "./huangju.mjs";
import {createHuolongCatalog} from "./huolong-catalog.mjs";
import {createHuolongMedia} from "./huolong-media.mjs";
import {normalizePlatformRules, officialSites} from "./platform-rules.mjs";

const invalid = () => fail("UPSTREAM", "候选源未通过目录、详情或媒体首块核验");
function check(value) { if (!value) throw invalid(); }

function publicUrl(raw, base) {
  check(typeof raw === "string" && raw.length && raw.length <= 8192 && !/[\s\\]/.test(raw));
  const url = new URL(raw, base);
  check(url.protocol === "https:" && !url.port && !url.username && !url.password && !url.hash &&
    !isPrivateHost(url.hostname));
  return url;
}

// 只接受播放器支持的请求头。访客会话只由剧果原有会话管理器按具体媒体地址授权。
function mediaHeaders(media) {
  const headers = {};
  for (const [key, value] of Object.entries(media.headers ?? media.header ?? {})) {
    const name = key.toLowerCase();
    if (!["user-agent", "referer"].includes(name)) continue;
    check(typeof value === "string" && value.length <= 512 && !/[\x00-\x1f\x7f]/.test(value));
    if (name === "referer") publicUrl(value);
    headers[name] = value;
  }
  return headers;
}

// 西饭的公开分集由固定入口转到同剧下载域。只认原目录同一地址、唯一剧号和分集号、单跳同剧路径。
function xifanDownload(url, location, sample) {
  check(sample.source === "xifan" && sample.episode === url.href && location &&
    url.origin === "https://dj.youlishipin.com" && /^\/duanju\/[a-zA-Z0-9]{8}$/.test(url.pathname));
  const book = sample.id.split("#")[0];
  check(/^[a-zA-Z0-9_-]{1,64}$/.test(book) && url.searchParams.getAll("duanjuId").join() === book &&
    /^[a-zA-Z0-9_-]{1,64}$/.test(url.searchParams.getAll("episodeId").join()));
  const dest = publicUrl(location);
  const parts = dest.pathname.split("/");
  check(dest.origin === "https://xifan.heytapdownload.com" && parts.length === 6 && parts[1] === "duanju" &&
    /^[a-zA-Z0-9_-]{1,64}$/.test(parts[2]) && parts[3] === book && parts[4] === "video" &&
    /^[a-zA-Z0-9_-]{1,128}\.mp4$/.test(parts[5]));
  return dest;
}

// 七猫公开清单会声明加密。仅检查传输，不读取密钥或尝试解码。单一片段不能代替完整的同域清单。
function qimaoSegments(url, lines, sample) {
  check(sample.source === "qimao" && sample.episode === url.href && url.origin === "https://cdn-vod-playlet.wtzw.com" &&
    lines.at(-1) === "#EXT-X-ENDLIST" && lines.some(l=>/^#EXT-X-TARGETDURATION:[1-9]\d*$/.test(l)));
  const seen = new Set();
  let pending = false;
  for (const line of lines) {
    if (line.startsWith("#EXTINF:")) {
      check(!pending && /^#EXTINF:\d+(?:\.\d+)?,/.test(line) && Number.parseFloat(line.slice(8)) > 0);
      pending = true;
    } else if (line && !line.startsWith("#")) {
      const part = publicUrl(line,url);
      check(pending && part.origin === url.origin && /\.ts$/i.test(part.pathname) && !seen.has(part.pathname));
      seen.add(part.pathname);
      pending = false;
    }
  }
  check(!pending && seen.size >= 2);
}

async function verifySample(media, {request, signal, timeoutMs}, guest, sample = {}) {
  const url = publicUrl(media.url);
  const headers = mediaHeaders(media);
  if (guest) headers.cookie = guest.cookie;
  const opts = {timeoutMs, signal, redirect:"manual", allowPrivate:false, strictGlobal:true};
  async function get(target, range) {
    signal.throwIfAborted();
    const options = {...opts, headers:range ? {...headers, range:"bytes=0-1023"} : headers};
    let res = await request(target.href, options);
    if (range && res.status === 302 && res.url === target.href && !guest && sample.source === "xifan") {
      res.discard?.();
      target = xifanDownload(target, res.headers.get("location"), sample);
      signal.throwIfAborted();
      res = await request(target.href, options);
    }
    const size = range && /^bytes 0-1023\/(\d+)$/.exec(res.headers.get("content-range") || "");
    if (res.url !== target.href || res.status !== (range ? 206 : 200) ||
        (range && (!Number.isSafeInteger(Number(size?.[1])) || Number(size[1]) < 1024)) ||
        /^(?:text\/html|application\/(?:json|xml|problem\+json))/i.test(res.headers.get("content-type") || "")) {
      res.discard?.();
      throw invalid();
    }
    if (range && encrypted && !/^video\/mp2t(?:;|$)/i.test(res.headers.get("content-type") || "")) {
      res.discard?.();
      throw invalid();
    }
    return readResponseLimited(res,{maxBytes:range ? 1024 : 1024*1024, signal, timeoutMs});
  }
  let target = url, encrypted = false;
  const hls = classifyUrl(url.href) === "hls";
  if (hls) {
    const lines = (await get(url,false)).toString("utf8").trim().split(/\r?\n/).map(s=>s.trim());
    const index = lines.findIndex(l=>/^#EXTINF:\d+(?:\.\d+)?,/.test(l) && Number.parseFloat(l.slice(8)) > 0);
    check(lines[0] === "#EXTM3U" && index > 0 && !lines.some(l=>l.startsWith("#EXT-X-STREAM-INF:")));
    encrypted = lines.some(l=>l.startsWith("#EXT-X-KEY:"));
    if (encrypted) qimaoSegments(url,lines,sample);
    target = publicUrl(lines[index+1], url);
    check(target.origin === url.origin && /\.(?:ts|m4s)$/i.test(target.pathname));
    guest?.allowChild(target.href);
  }
  const data = await get(target,true);
  check(data.length === 1024);
  if (encrypted) {
    check(!/^\s*(?:<html|<!doctype|\{\s*"|\[\s*\{|#EXTM3U)/i.test(data.toString("utf8",0,96)));
  } else if (hls && /\.ts$/i.test(target.pathname)) {
    for (let i = 0; i < 5; i++) check(data[188*i] === 0x47);
  } else {
    const box = probeMp4Head(data);
    check(box.ok && (box.box === "ftyp" || (hls && ["styp","moof"].includes(box.box))));
  }
}

async function sampleRuntime(rt, entry, context) {
  const {signal, timeoutMs, request} = context;
  const call = (method,args) => {
    signal.throwIfAborted();
    return rt.call(method,args,Math.min(30000,timeoutMs * 3));
  };
  const home = await call("home", [{},false]);
  let rows = home?.list;
  // 七猫、西饭的首页仅返回分类，实际首屏由该分类的第一页组成。
  if (!rows?.length && home?.class?.length) {
    const first = home.home_tid ?? home.class[0].type_id;
    check(first != null);
    rows = (await call("category", [String(first),1,false,{}]))?.list;
  }
  check(Array.isArray(rows) && rows.length);
  const seen = new Set();
  for (const row of rows) {
    signal.throwIfAborted();
    if (seen.size >= 3) break;
    const id = String(row?.vod_id ?? "");
    const title = row?.vod_name;
    if (!id || typeof title !== "string" || !title.trim() || seen.has(id)) continue;
    seen.add(id);
    try {
      const detail = await call("detail", [id]);
      const item = detail?.list?.[0];
      check(String(item?.vod_id) === id && item.vod_name?.trim() === title.trim());
      const lines = splitPlayUrl(item.vod_play_url,item.vod_play_from);
      check(!checkNumberedLine(entry,id,item,lines)?.conflict && lines[0]?.episodes?.length);
      const ep = lines[0].episodes[0];
      const result = await call("play", [lines[0].flag, ep.id, []]);
      const media = typeof result === "string" ? {url:result} : result;
      check(media?.url && [undefined,0,"0"].includes(media.parse) && !media.error);
      if (rt instanceof OfficialRouteRuntime) {
        check(await verifyManifest(media.url,rt.site,signal,request,{source:entry.id,rules:rt.rules}));
      } else {
        const guest = rt.guestSession?.(media.sessionId,media.url);
        if (entry.id === "huangju") check(guest);
        await verifySample(media,context,guest,{source:entry.id,id,episode:ep.id});
      }
      // 搜索索引可能滞后或不收录本剧，允许明确的空页，但不能接收错误响应。
      const search = await call("search", [title,false,1]);
      check(Array.isArray(search?.list) && !search.list.some(r=>String(r?.vod_id)===id && r.vod_name?.trim()!==title.trim()));
      return;
    } catch { signal.throwIfAborted(); }
  }
  throw invalid();
}

// 火龙正式片单仍须通过原有逐集检查。候选验证不发布片单，仅比对完整目录并用官方播放器实读首集首片。
async function sampleHuolong(rules, {request,signal}, media) {
  const catalog = createHuolongCatalog(request,{rules,signal});
  const {items} = await catalog.list("new",1);
  for (const row of items.slice(0,3)) {
    signal.throwIfAborted();
    try {
      const item = await catalog.get(row.id);
      check(item && item.title === row.title && item.vids.length === row.vids.length &&
        item.vids.every((vid,i)=>vid === row.vids[i]));
      const results = await catalog.search(item.title,1);
      check(Array.isArray(results.items));
      const first = await media.resolve({id:item.id,title:item.title,vid:item.vids[0],number:1,orderedVids:item.vids});
      check(first?.playlist?.startsWith("#EXTM3U\n") && first.duration > 0);
      return;
    } catch { signal.throwIfAborted(); }
  }
  throw invalid();
}

export async function probeHubSource({id,entry,rules = entry?.rules,code}, {request = safeFetch, createMedia = createHuolongMedia} = {}) {
  check(entry?.builtin === true && entry.id === id);
  const controller = new AbortController();
  const timeoutMs = rules?.timeoutMs ?? 12000;
  check(Number.isSafeInteger(timeoutMs) && timeoutMs >= 2000 && timeoutMs <= 20000);
  const context = {request,signal:controller.signal,timeoutMs};
  const routed = Object.hasOwn(officialSites,id);
  let rt, media, dir, search;
  async function run() {
    if (id === "hongguo") {
      check(entry.type === "builtin" && !code);
      const {probeHongguoRules} = await import("../provider.mjs");
      const first = await probeHongguoRules(rules,context);
      search = first.search;
      return verifySample(first,context);
    }
    if (id === "huolong") {
      check(entry.type === "native" && !code);
      const config = normalizePlatformRules(id,rules);
      media = createMedia({rules:config});
      return sampleHuolong(config,context,media);
    }
    if (id === "huangju") {
      check(entry.type === "native" && !code);
      rt = createHuangjuRuntime(request,{rules, isolated:true, signal:controller.signal});
    } else {
      check(entry.type === "js" && typeof code === "string");
      const {meta,problems} = validateMeta(code);
      check(!problems.length && meta.id === id && meta.version === entry.version);
      const options = {meta:{...meta,hub:true,rules:rules || {timeoutMs}},code,rules,file:entry.file || id + ".js"};
      if (routed) {
        rt = new OfficialRouteRuntime({...options,dataDir:dir});
        rt.probeRequest = request;
        check(await rt.checkRoutes());
      } else {
        rt = new SourceRuntime(options);
        rt.publicOnly = true;
      }
    }
    return sampleRuntime(rt,entry,context);
  }
  try {
    if (routed) dir = await mkdtemp(join(tmpdir(),"aikan-hub-probe-"));
    await withTimeout(run(), 90_000, "候选源核验超时");
    return {catalog:true,detail:true,stream:true,...(search === "unverified" && {search})};
  } catch (error) {
    if (error.code === "TIMEOUT") throw fail("TIMEOUT", "候选源核验超时");
    throw invalid();
  } finally {
    controller.abort();
    rt?.dispose();
    await media?.close();
    if (dir) await rm(dir,{recursive:true,force:true});
  }
}
