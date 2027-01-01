import { isArchivedSource } from "./source-archive.mjs";
import {createChildRequests} from './child-requests.mjs';
import {createFollowCalendar} from './follow-calendar.mjs';
import {createFollowSeasonCheck} from './follow-season-check.mjs';
import {createViewing} from './viewing.mjs';
import {createAccountStorage} from './account-storage.mjs';
import {createWebScope} from './web-scope.mjs';
import {televisionRoutes} from './tv-http.mjs';
import http from "node:http";
import { isMature } from "./recommend-pool.mjs";
import {directPosterHostMatches} from "./sources/poster-direct-rules.mjs";
import { displayRatings } from "./display-ratings.mjs";
import { serveCompatibleSegment } from "./sources/huolong-compat.mjs";
import { gzip } from "node:zlib";
import { promisify } from "node:util";
import { createHash,timingSafeEqual } from "node:crypto";
import { fail, statusOf, publicMessage, headersOf } from "./errors.mjs";
import { createStaticHandler } from "./static.mjs";
import { createStreamHandler, QUALITIES } from "./stream.mjs";
import { localHlsAvailable } from "./local-hls.mjs";
import { serveTranscodePlaylist, serveTranscodeFile, hlsTranscodeStats } from "./hls-tc.mjs";
import { transcodeStats, transcodeEncoderConfigured, transcodeEncoderCached } from "./transcode.mjs";
import { proxyMedia, sendCachedPoster, proxyHls, mediaGuardStats } from "./media.mjs";
import { createLogThrottle, createAccessLogKey } from "./log-throttle.mjs";
import { createEpisodeCache } from "./episode-cache.mjs";
import { BlockList, isIP } from "node:net";
import { MAX_MANIFEST_BYTES, MAX_ARCHIVE_BYTES } from "./updater.mjs";

const MAX_BODY = 3 * 1024 * 1024;
const MAX_PAGE_PARAM = 500; // 分页参数上限（与 catalog 的 MAX_PAGE=20 翻页硬上限不是一回事）

const compressJson = promisify(gzip);

function sendJson(res, status, value, extraHeaders) {
  const headers = {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  };
  if (extraHeaders) Object.assign(headers, extraHeaders);
  res.writeHead(status, headers);
  res.end(headers["content-encoding"] === "gzip" ? value : JSON.stringify(value));
}

// 跨剧列表统一协商压缩；无变化的小响应直接返回，避免再启动压缩任务。
async function sendLibraryJson(ctx,data) {
  const {req}=ctx;
  req.registerPosters?.(data);
  const acceptsGzip=String(req.headers["accept-encoding"]||"").split(",").some(value=>{
    const match=/^gzip(?:\s*;\s*q=([0-9.]+))?$/i.exec(value.trim());
    return match && (match[1]===undefined || Number(match[1])>0);
  });
  if(acceptsGzip&&(data.items?.length||data.tasks?.length)){
    const body=await compressJson(JSON.stringify(data),{level:1});
    req.checkCurrent?.();
    return sendJson(ctx.res,200,body,{"content-encoding":"gzip",vary:"Accept-Encoding"});
  }
  req.checkCurrent?.();
  return sendJson(ctx.res,200,data,{vary:"Accept-Encoding"});
}

function requireJsonContentType(req) {
  // JSON API 拒绝 text/plain / form-urlencoded 这类浏览器可跨站直接发送的
  // simple request；对所有写接口统一生效（包括不读取请求体的 DELETE/动作接口）。
  const type = String(req.headers && req.headers["content-type"] || "").split(";")[0].trim().toLowerCase();
  if (type !== "application/json") throw fail("BAD_JSON", "Content-Type 必须为 application/json");
}

function requireMultipartContentType(req) {
  const type = String(req.headers && req.headers["content-type"] || "").split(";")[0].trim().toLowerCase();
  if (type !== "multipart/form-data") throw fail("BAD_INPUT", "Content-Type 必须为 multipart/form-data");
}

function readRawBody(req, limit = MAX_BODY) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let settled = false;
    const chunks = [];
    req.on("data", (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > limit) {
        // 不立刻 destroy：先把响应写回客户端，再放弃后续数据，否则客户端只会收到连接重置。
        settled = true;
        chunks.length = 0;
        reject(fail("TOO_BIG", "请求体过大"));
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });
    req.on("error", (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    });
  });
}

// JSON 写接口保持原有行为；multipart 上传是唯一需要原始二进制体的入口。
async function readBody(req, limit = MAX_BODY) {
  const body=await readRawBody(req,limit);
  req.checkFamily?.();
  const text=body.toString("utf8");
  if(req.inspectBody)req.inspectBody(parseJsonBody(text));
  return text;
}

function parseJsonBody(text) {
  let value;
  try {
    value = text ? JSON.parse(text) : {};
  } catch {
    throw fail("BAD_JSON", "请求体不是合法 JSON");
  }
  // 所有写接口的 body 都按对象读取（body.xxx）。JSON 的 null/数组/标量也能解析成功，
  // 放行后会在各处抛 TypeError 变成 500，这里统一按格式错误处理。
  if (!value || typeof value !== "object" || Array.isArray(value)) throw fail("BAD_JSON", "请求体必须是 JSON 对象");
  return value;
}

function pageOf(q) {
  const page = Number(q.get("page") || 1);
  if (!Number.isInteger(page) || page < 1 || page > MAX_PAGE_PARAM) throw fail("BAD_INPUT", "分页参数无效（1–" + MAX_PAGE_PARAM + "）");
  return page;
}

// 口令只保护「数据与页面外壳」，界面必需的静态资源要能匿名取到：
// 浏览器拿 index.html 之后，/style.css、/app.js 这些子请求不带 ?at=（表单提交只给文档加参数），
// 一旦一律 401，页面就是「无样式 + 卡在加载中」（issue #23）。
// 只按扩展名放行、且不碰 /api/：index.html 本身仍要口令，外人不带口令照样看不到外壳与数据。
const PUBLIC_ASSET_EXT = new Set([
  ".css", ".js", ".mjs", ".map", ".png", ".jpg", ".jpeg", ".webp", ".svg", ".ico", ".woff2", ".webmanifest",
]);

function isPublicAsset(pathname) {
  if (pathname.startsWith("/api/")) return false;
  const ext = /\.([a-z0-9]+)$/i.exec(pathname);
  return !!ext && PUBLIC_ASSET_EXT.has("." + ext[1].toLowerCase());
}

// 访问口令 cookie（issue #26/#29）：页面刷新/新标签页导航带不上 Authorization 头，
// 只存 localStorage 时服务端只看到「没口令」，每次刷新都会退回登录页。
// 前端拿到口令后同步写一份到 cookie；服务端只认它作为「页面文档」的凭据，
// /api/* 仍只收 Authorization 头或 ?at=，跨站表单不能借 cookie 顺带调用接口。
const ACCESS_COOKIE = "hg_access";
function cookieToken(req) {
  const raw = String(req.headers.cookie || "");
  for (const part of raw.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() !== ACCESS_COOKIE) continue;
    try { return decodeURIComponent(part.slice(eq + 1).trim()); } catch { return ""; }
  }
  return "";
}
function tokenEquals(value, token) {
  const expected = Buffer.from("Bearer " + token);
  const actual = Buffer.from(value);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}
function tokenMatches(req, token, url) {
  const candidates = [req.headers.authorization || ""];
  // 查询参数鉴权只为「浏览器媒体请求带不了自定义头」这条路径存在：
  // at 是前端自己的参数名，token 仅作老链接兼容（两者都不再被当作上游 token 转发）。
  const queryToken = url && (url.searchParams.get("at") || url.searchParams.get("token"));
  if (queryToken) candidates.push("Bearer " + queryToken);
  // 定长比较，避免按响应时间猜口令。
  return candidates.some((value) => tokenEquals(value, token));
}
function pageCookieMatches(req, token) {
  const value = cookieToken(req);
  return !!value && tokenEquals("Bearer " + value, token);
}

// 设了 TOKEN 时，未带口令的浏览器请求连页面本身都不给：否则陌生人能拿到界面外壳，
// 只是数据接口报 401。这里直接回一张极简登录页（不加载 app.js，不暴露任何影剧数据），
// 提交后以 ?at=<口令> 回到首页，前端读入口令并写进 localStorage。
function sendLoginPage(req, res, url) {
  const wrong = url && (url.searchParams.get("at") || url.searchParams.get("token"));
  const body =
    '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<title>爱看短剧 · 站点口令</title><style>' +
    'html,body{height:100%;margin:0}body{display:flex;align-items:center;justify-content:center;' +
    'background:#0f1115;color:#e8eaed;font:15px/1.6 system-ui,-apple-system,"Segoe UI",sans-serif}' +
    'main{box-sizing:border-box;width:min(92vw,380px);background:#1a1d23;border:1px solid #2c313a;border-radius:14px;padding:22px}' +
    'h1{margin:0 0 6px;font-size:17px}p{margin:0 0 16px;color:#9aa0a6;font-size:13px}' +
    'input{width:100%;box-sizing:border-box;padding:10px 12px;border-radius:9px;border:1px solid #3a4049;' +
    'background:#12151a;color:#e8eaed;font-size:15px}button{margin-top:12px;width:100%;padding:10px;border:0;' +
    'border-radius:9px;background:#ce342c;color:#fff;font-size:15px;cursor:pointer}' +
    '.err{color:#ff8a80;font-size:13px;margin:10px 0 0}</style></head><body><main>' +
    '<h1>爱看短剧</h1><p>本站需要访问口令。请输入站点 Token 后进入。</p>' +
    '<form method="get" action="/"><input name="at" type="password" autocomplete="current-password" ' +
    'autofocus placeholder="站点 Token" aria-label="访问口令"><button type="submit">进入</button></form>' +
    (wrong ? '<p class="err">口令不正确，请重试。</p>' : "") +
    // issue #29：多个标签页同时停在登录页时，其中一个登录成功后，其余页面在切回/收到
    // storage 事件时探一下文档还能不能拿到（口令 cookie 已随浏览器共享），能就自动重载，
    // 不再让用户逐个标签页重复输入口令。探不到就保持原样，不会循环刷新。
    '<script>(function(){' +
    'var busy=false;' +
    'function check(){if(busy||document.visibilityState==="hidden")return;busy=true;' +
    'fetch("/",{cache:"no-store",credentials:"same-origin"}).then(function(r){' +
    'if(r.ok){location.reload();return;}busy=false;' +
    '}).catch(function(){busy=false;});}' +
    'document.addEventListener("visibilitychange",function(){if(document.visibilityState==="visible")check();});' +
    'window.addEventListener("focus",check);' +
    'window.addEventListener("storage",check);' +
    '})();</script>' +
    '</main></body></html>';
  const buf = Buffer.from(body);
  res.writeHead(401, {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Length": buf.length,
    "Cache-Control": "no-store",
  });
  if (req.method === "HEAD") { res.end(); return undefined; }
  res.end(buf);
  return undefined;
}

// 源导入会把脚本送进子进程执行，等价于「谁能调谁就能跑代码」。管理写不能仅凭"
// 来自回环/私网”放行：来源 IP 可被同网主机、反向代理配置或 XFF 伪造；默认无 TOKEN
// 安装只提供浏览/播放等普通操作，管理写一律要求访问口令。这里列出必须受口令保护的范围，
// 防止以后新增管理接口忘加认证。POST /api/sources/active 仅切换当前源，不是管理写。
const ADMIN_WRITE = [/^\/api\/me\/follows\/season-shift$/, /^\/api\/admin\/transcode-settings$/, /^\/api\/recycle(?:\/|$)/, /^\/api\/backups(?:\/|$)/, /^\/api\/play-metrics\/settings$/, /^\/api\/poster-cache(?:\/|$)/, /^\/api\/offline(?:\/|$)/, /^\/api\/subscriptions(?:\/|$)/, /^\/api\/sources(?!\/active$)(?:\/|$)/, /^\/api\/cache\/clear$/, /^\/api\/alerts\/check$/, /^\/api\/prewarm$/, /^\/api\/update(?:\/(?:apply|upload|rollback|factory-reset|settings))?$/, /^\/api\/downloads(?:\/|$)/];

function isAdminWrite(pathname) {
  return ADMIN_WRITE.some((pattern) => pattern.test(pathname));
}

function badMethod(allowed) {
  const error = fail("BAD_METHOD", "Method not allowed");
  error.allow = Array.from(allowed).join(", ");
  return error;
}

// 认证接口的内存滑动窗口限流：默认每个 IP 每分钟 10 次，降低口令爆破风险。
const RATE_WINDOW = 60 * 1000;
const RATE_MAX = 10;
const RATE_BUCKETS_MAX = Math.max(1, Number.parseInt(process.env.RATE_BUCKETS_MAX || "10000", 10) || 10000);
const rateBuckets = new Map();
// 只有部署者显式设置 TRUST_PROXY=1 且 TRUSTED_PROXIES 列出实际代理地址/CIDR 时才解析
// X-Forwarded-For。没有隐式的「私网都可信」：客户端可直连的私网地址不是可信代理。
const TRUST_PROXY = /^(1|true|yes)$/i.test(String(process.env.TRUST_PROXY || ""));
export function rateLimitStats() { return { buckets: rateBuckets.size, limit: RATE_BUCKETS_MAX }; }
function normalizeAddr(value) {
  let s = String(value || "").trim();
  if (s.startsWith("[") && s.includes("]")) s = s.slice(1, s.indexOf("]"));
  if (/^::ffff:/i.test(s)) s = s.slice(7);
  return s;
}
function trustedProxyList(raw) {
  const list = new BlockList();
  for (const entry of String(raw || "").split(",").map((x) => x.trim()).filter(Boolean)) {
    try {
      const cut = entry.indexOf("/");
      const host = normalizeAddr(cut < 0 ? entry : entry.slice(0, cut));
      const family = isIP(host);
      if (!family) continue;
      const type = family === 6 ? "ipv6" : "ipv4";
      if (cut < 0) list.addAddress(host, type);
      else {
        const prefix = Number(entry.slice(cut + 1));
        const bits = family === 6 ? 128 : 32;
        if (!Number.isInteger(prefix) || prefix < 0 || prefix > bits) continue;
        list.addSubnet(host, prefix, type);
      }
    } catch { /* 非法条目忽略，不扩大信任范围 */ }
  }
  return list;
}
// 从右往左走代理链：只有前一跳确实是显式受信代理时才继续向左；遇到第一个非受信地址
// 即真实客户端。无效条目立即停止。绝不信客户端最左边那段 X-Forwarded-For。
export function resolveClientIp(remoteAddress, forwardedFor = "", options = {}) {
  const peer = normalizeAddr(remoteAddress);
  if (!peer) return "unknown";
  const trust = options.trustProxy === undefined ? TRUST_PROXY : Boolean(options.trustProxy);
  if (!trust) return peer;
  const trusted = trustedProxyList(options.trustedProxies === undefined ? process.env.TRUSTED_PROXIES : options.trustedProxies);
  const ptype = isIP(peer) === 6 ? "ipv6" : "ipv4";
  if (!isIP(peer) || !trusted.check(peer, ptype)) return peer;
  const chain = String(forwardedFor || "").split(",").map((x) => normalizeAddr(x)).filter(Boolean);
  let addr = peer;
  for (let i = chain.length - 1; i >= 0; i--) {
    const hop = chain[i];
    const family = isIP(hop);
    if (!family) break;
    const type = family === 6 ? "ipv6" : "ipv4";
    addr = hop;
    if (!trusted.check(hop, type)) break;
  }
  return addr;
}
function clientIp(req) {
  return resolveClientIp(req.socket && req.socket.remoteAddress, req.headers && req.headers["x-forwarded-for"]);
}
function rateLimit(req, buckets=rateBuckets) {
  const ip = clientIp(req);
  const now = Date.now();
  let bucket = buckets.get(ip);
  if (!bucket || now - bucket.start >= RATE_WINDOW) {
    if (!bucket && buckets.size >= RATE_BUCKETS_MAX) {
      for (const [key, value] of buckets) if (now - value.start >= RATE_WINDOW) buckets.delete(key);
      while (buckets.size >= RATE_BUCKETS_MAX) buckets.delete(buckets.keys().next().value);
    }
    bucket = { start: now, count: 0 };
    buckets.set(ip, bucket);
  }
  bucket.count += 1;
  if (bucket.count > RATE_MAX) {
    const error = fail("RATE_LIMITED", "尝试过于频繁，请稍后再试");
    error.retryAfter = Math.ceil((bucket.start + RATE_WINDOW - now) / 1000);
    throw error;
  }
}

// force=1 会对「全部追剧」立刻打上游（4 路并发），没有冷却就是一个按钮打挂上游；
// 单次检查的条目也必须有上限，否则追剧几百部时一次请求要跑几分钟。
const FORCE_COOLDOWN_MS = 60 * 1000;
const FOLLOW_DUE_MAX = 20;

export function createServer({ followLog, transcodeSettings, maintenance, releaseReview, access, television, backups, restore, family, playlists, playMetrics, playSessions, inbox, provider, sources, catalog, users = null, monitor = null, recommend = null, webDir, token = "", siteAccess = null, version = "0.0.0", maxStreams = 6, updater = null, downloads = null, seasons = null, subscriptions = null, offline = null, posterCache = null }) {
  // 站点验证、部署者是否提供管理能力、个人会话是三个独立状态。
  if(access&&(!family?.accountsRequired||!users||!token))throw new Error('账号服务未完成初始化');
  const storage=access&&family?.library&&createAccountStorage({library:family.library,access,offline,downloads,subscriptions});
  followLog??=family?.library?createFollowCalendar({db:family.library.db}):undefined;
  const web=access&&createWebScope({access,family,sources,television});
  const childRequests=access&&family?.library&&createChildRequests({db:family.library.db,access,family});
  const viewing=access&&family?.library&&createViewing({db:family.library.db,access,
    mature:(source,id)=>isMature({source,id},sources)||!!recommend?.hasMatureKey?.(source+'|'+id)});
  const playbackPath=(url,method)=>{
    const p=url.pathname;
    if(method==='POST')return p==='/api/me/play-sessions'||p==='/api/prewarm';
    if(method!=='GET'&&method!=='HEAD')return false;
    if(p.endsWith('/preview.jpg'))return false;
    return /^\/api\/(?:play(?:\/fallback)?$|stream\/|tc\/|huolong\/|hls(?:\.|$)|downloads\/dl-[^/]+\/(?:episodes|file)|offline\/external\/)/.test(p)||
      /^\/api\/media(?:\.|$)/.test(p)&&url.searchParams.get('poster')!=='1';
  };
  const filterRows=(req,rows)=>rows.filter(t=>!isArchivedSource(t.source)&&(!req.permit||req.permit(t.source)));
  const requiresToken = () => !access && Boolean(token) && siteAccess?.enabled !== false;
  function localVariant(ctx,height,file) {
    if (!localHlsAvailable()) throw fail("CODEC_UNSUPPORTED","当前环境无法转换本地视频画质");
    const at=requiresToken() && (ctx.q.get("at") || ctx.q.get("token"));
    return {height:Number(height)||0,file:file||"info",recordEncode:playMetrics?.beginEncode(),authSuffix:at?"?at="+encodeURIComponent(at):""};
  }
  const accessStatus = () => ({
    tokenRequired: requiresToken(),
    managementEnabled: Boolean(token),
    tokenSwitchAvailable: Boolean(!access&&token&&siteAccess),
    ...(access&&{accountsRequired:true}),
  });
  function requireTranscodeOwner(ctx, write=false){
    if(!transcodeSettings||!access?.primary(requireUser(ctx).id))
      throw fail('PROTECTED','仅主管理员可管理硬件加速');
    if(write&&downloads?.migrationStatus?.().frozen)
      throw fail('PROTECTED','档案迁移索引待核，已暂停管理写入');
  }
  let writing=0,lastPlayback=0,playing=0;
  function requireMaintenanceOwner(ctx){
    requireBackupOwner(ctx);
    if(!maintenance||!access?.primary(requireUser(ctx).id))throw fail('PROTECTED','仅主管理员可进入恢复模式');
    const req=ctx.req,origin=req.headers.origin,site=req.headers['sec-fetch-site'];
    if(!origin||new URL(origin).origin!==origin||!/^https?:\/\//.test(origin)||site&&site!=='same-origin')
      throw fail('PROTECTED','请在本站操作');
    if(writing!==1||playing||serveStream.active?.()||lastPlayback>Date.now()-90000)
      throw fail('BUSY','请等待播放及其他操作结束');
    maintenance.available();
    return requireUser(ctx);
  }
  function requireBackupOwner(ctx){
    if(!token||!backups||!restore)throw fail('PROTECTED','未启用日备管理');
    if(family?.enabled()){
      if(family.can(requireUser(ctx).id,'admin'))return;
    }else if(tokenEquals('Bearer '+String(ctx.req.headers['x-owner-token']||''),token))return;
    rateLimit(ctx.req);
    throw fail('PROTECTED','请验证站点所有者身份');
  }
  const forceCheckedAt = new Map();
  const serveStatic = createStaticHandler(webDir);
  const episodeCache = createEpisodeCache({ provider });
  const serveStream = createStreamHandler({ provider, limit: maxStreams, cache: episodeCache });
  // 访问日志按「方法+路径+状态」节流：播放一集会产生几十条 Range 请求，
  // 全部原样打出来只会淹没真正的错误；窗口内的重复请求汇总成一条带 suppressed 的记录。
  const accessLog = createLogThrottle({ intervalMs: 30 * 1000, logger: (line) => console.log(line) });

  function currentUser(ctx) {
    const t = ctx.req.headers["x-auth-token"];
    return users && t ? (access?access.auth(t):users.auth(t)) : null;
  }
  function requireUser(ctx) {
    const user = currentUser(ctx);
    if (!user) throw fail("UNAUTHORIZED", "请先登录");
    return user;
  }
  async function tasteRequest(ctx, settings) {
    if (!recommend) throw fail("NOT_FOUND", "推荐服务未启用");
    const body=parseJsonBody(await readBody(ctx.req));
    const user=ctx.req.headers["x-auth-token"] ? requireUser(ctx) : null;
    if (body.owner && body.owner !== (user ? "u"+user.id : "guest"))
      throw fail("UNAUTHORIZED","登录状态已变化，请刷新");
    ctx.res.setHeader("Cache-Control","private, no-store");
    if(!settings&&body.mode==="featured"){
      if(!user||body.owner!=="u"+user.id)throw fail("UNAUTHORIZED","请重新确认登录状态");
      if(typeof body.source!=="string"||!body.source||typeof body.batch!=="string"||
         !/^[a-f0-9-]{36}$/.test(body.batch))throw fail("BAD_INPUT","请刷新首页后再换一批");
      ctx.req.checkCurrent?.();
      // 换批不接收客户端的候选、分级标记、历史或图片地址。
      const result=recommend.featured({user,source:body.source,batch:body.batch,adult:body.adult===true});
      return ctx.json(200,ratings().project(result));
    }
    // 严禁从请求体接受账号身份，账号也不接收任何访客历史。
    const data={...body,user};
    if (user) {delete data.seeds;delete data.guest;}
    return ctx.json(200, settings ? recommend.configure(user,data) : ratings().project(await recommend.forYou(data)));
  }
  const ratings = (tasks=downloads?.shelfTasks?.())=>displayRatings(tasks,k=>recommend?.hasMatureKey?.(k),sources);
  const downloadScope=(q,req)=>({allow:q.get("adult")==="1",
    ...((req.permit||req.localPermit)&&{permit:t=>(!req.permit||req.permit(t.source))&&(!req.localPermit||req.localPermit(t.source,t.seriesId))}),
    marked:t=>isMature(t,sources)||isMature(t.libraryData,sources),known:k=>recommend?.hasMatureKey?.(k)});
  const taskRows=(req,rows)=>!req.localPermit?rows:rows.filter(t=>req.localPermit(t.source,t.seriesId)).map(t=>
    req.localShared(t.source,t.seriesId)?{...t,sharedReadOnly:true}:t);
  const indexed = (data,context)=>ratings().project(recommend?.observe?.(data,"",context) || data);
  // 只缓存行摘要。不同账号与显示范围不复用，丢失基准时按一次完整查询处理。
  const rowVersions=new Map();
  function taskChanges(uid,adult,since,result){
    const {revision,tasks}=result;
    if(!revision)return result;
    const key=v=>JSON.stringify([uid,adult,v]);
    const old=since&&rowVersions.get(key(since));
    const rows=new Map();
    for(const row of tasks)rows.set(row.id,createHash('sha256').update(JSON.stringify(row)).digest('hex'));
    rowVersions.set(key(revision),rows);
    while(rowVersions.size>16)rowVersions.delete(rowVersions.keys().next().value);
    if(!old)return result;
    return {base:since,revision,order:[...rows.keys()],tasks:tasks.filter(t=>old.get(t.id)!==rows.get(t.id))};
  }
  async function withLocalFacts(ctx,rows,owner) {
    if(!offline?.seasonSummaries||!rows?.length||!token)return rows;
    const uid=owner??(ctx.req.headers["x-auth-token"]?requireUser(ctx).id:0);
    const regular=rows.filter(row=>!row.premiere);
    if(!regular.length)return rows;
    const result=await offline.seasonSummaries(uid,regular,ctx.q.get("adult")==="1",ratings().has);
    if(regular.length===rows.length)return result;
    let next=0;
    return rows.map(row=>row.premiere?row:result[next++]);
  }
  function checkDelivery(uid,body){
    if(family?.enabled()&&!(access&&uid===0)&&!family.can(uid,'download')&&!['notify','manual'].includes(body?.delivery))
      throw fail('PROTECTED','管理员未授予下载权限，可选择只提醒');
  }
  function fileAuthority(ctx,user){
    const household=family?.enabled()||false;
    const valid=admin=>{
      if(!token||household!==!!family?.enabled()||requiresToken()&&!tokenMatches(ctx.req,token,ctx.url))return false;
      if(user&&currentUser(ctx)?.id!==user.id)return false;
      if(household)return !!user&&family.can(user.id,admin?'admin':'files');
      return !admin||tokenEquals('Bearer '+(ctx.req.headers['x-owner-token']||''),token);
    };
    valid.permit=ctx.req.permit;
    // 预览后的订阅与同集复用会改变共享归属，确认及落盘不能使用请求开始时的快照。
    if(access){
      valid.localPermit=(source,id)=>!!user&&family.library.owns(user.id,source,id);
      valid.localExclusive=(source,id)=>!!user&&family.library.exclusive(user.id,source,id);
    }
    valid.download=()=>valid(false)&&(!household||family.can(user.id,'download'));
    return valid;
  }
  async function recycleAction(ctx,op,data){
    const user=ctx.req.headers['x-auth-token']?requireUser(ctx):null;
    const valid=fileAuthority(ctx,user);
    if(!valid(false)||!offline?.recycle)throw fail('PROTECTED','需要文件管理权限');
    if(!data||typeof data!=='object'||Array.isArray(data))throw fail('BAD_INPUT','请核对回收范围');
    if(!family?.enabled()&&ctx.req.headers['x-owner-token']&&!valid(true))rateLimit(ctx.req);
    const actor={uid:user?.id||0,adult:data.adult===true,admin:valid(true),valid,permit:ctx.req.permit,
      accounts:!!access,library:family?.library,primary:!!access?.primary(user?.id),localPermit:ctx.req.localPermit};
    return ctx.json(200,await offline.recycle(op,data,actor));
  }
  function subscriptionOwner(ctx) {
    if (!subscriptions) throw fail("NOT_FOUND", "订阅服务未启用");
    // 过期个人会话不得静默变成共享订阅操作。
    const uid=ctx.req.headers["x-auth-token"] ? requireUser(ctx).id : 0;
    return access?.primary(uid)?0:uid;
  }
  function decode(v) {
    try { return decodeURIComponent(v); } catch { return v; }
  }

  // 让清空或关闭之前已在途的慢图不能重新写回。独立于视频、分集和媒体库缓存。
  let posterGeneration = 0;
  function posterStore() {
    if (!posterCache) throw fail("NOT_FOUND", "未启用在线海报缓存服务");
    return posterCache;
  }
  function cacheWriter(key) {
    const generation = posterGeneration;
    return (body, type) => {
      if (generation === posterGeneration) return posterCache.put(key, body, type);
    };
  }
  // 与在线列表共用完整 URL 缓存键，包括签名及裁剪规格。只转发图片，不转发用户请求头。
  const posterRetries=new Map();
  function retryFailedPoster(query,target) {
    const id=query?.get("ps"), epoch=sources?.posterEpoch?.get(id);
    if (!epoch || query.get("pe")!==String(epoch)) return false;
    const rules=sources.get(id)?.poster;
    if (rules?.mode!=="direct" || !directPosterHostMatches(id,rules,target)) return false;
    let seen=posterRetries.get(id);
    if (!seen) posterRetries.set(id,seen=new Set());
    if (seen.size>=256 || seen.has(target)) return false;
    seen.add(target);
    return true;
  }
  async function publicImage(req,res,target,taskPoster=false,source,query){
    const image=catalog?.imageRequest?.(target,source);
    const options={url:image?.href||target,strictImage:true,publicPoster:taskPoster,posterHeaders:image?.headers};
    if(posterCache?.limitMB&&!req.headers.range&&req.method==='GET'){
      const key='image:'+options.url;
      options.savePoster=cacheWriter(key);
      const hit=!retryFailedPoster(query,options.url) && await posterCache.get(key);
      if(hit)return sendCachedPoster(res,hit);
    }
    return proxyMedia(req,res,options);
  }
  function imageAddress(value){
    if(typeof value!=='string'||!/^https?:\/\//i.test(value)||value.length>8192||/[\s\\]/.test(value))return '';
    try{
      const url=new URL(value);
      return url.username||url.password||url.hash?'':value;
    }catch{return '';}
  }
  // 仅为地址已失效的红果同一剧号重取资料。请求合并且短时复用，不预热播放或触发下载。
  const freshCovers=new Map();
  function freshCover(id){
    const prior=freshCovers.get(id);
    if(prior&&prior.until>Date.now())return prior.job;
    const job=Promise.resolve().then(async()=>{
      const detail=await catalog.detail('hongguo',id,{metadataOnly:true,verifyIdentity:true});
      return detail.source==='hongguo'&&detail.id===id?imageAddress(detail.cover):'';
    }).catch(()=>'');
    freshCovers.set(id,{job,until:Date.now()+60000});
    if(freshCovers.size>128)freshCovers.delete(freshCovers.keys().next().value);
    return job;
  }
  async function taskPoster(ctx){
    const {req,res,q,params:[id]}=ctx;
    if(!downloads||!token)throw fail('PROTECTED','需要站点口令');
    try{return await downloads.servePoster(req,res,id);}
    catch(error){
      // 普通本地读取、儿童档案和电视资源保持原行为。权限、目录或校验错误不允许降级。
      if(error.code!=='NOT_FOUND'||res.headersSent||q.get('fallback')!=='1'||ctx.tvAsset||
         !downloads.posterOrigin||family?.enabled()&&family.limited(family.inspect(ctx).uid))throw error;
      const task=downloads.posterOrigin(id);
      if(!task||isArchivedSource(task.source))throw error;
      const {source,seriesId}=task;
      const url=imageAddress(task.cover);
      if(url){
        try{return await publicImage(req,res,url,true,source);}
        catch(e){
          if(res.headersSent||res.destroyed||e.code!=='UPSTREAM')throw e;
        }
      }
      if(source!=='hongguo'||!/^\d{1,30}$/.test(seriesId)||!sources.get?.(source)?.builtin)throw error;
      const next=await freshCover(seriesId);
      if(!next||next===url||res.destroyed)throw error;
      req.checkFamily?.();
      return publicImage(req,res,next,true);
    }
  }
  // 路由表：[方法, 路径正则, 处理函数]。处理函数返回即响应完成；抛错交给统一错误层。
  const followChecks=createFollowSeasonCheck({subscriptions,downloads,family,ratings,inbox,access,maintenance,releaseReview});
  function checkActor(ctx,adult){
    if(!token || !access || !family?.library)throw fail("PROTECTED","请使用有订阅权限的账号");
    const uid=requireUser(ctx).id,owner=subscriptionOwner(ctx);
    if(typeof adult!=="boolean")throw fail("BAD_INPUT","请选择检查范围");
    const checkCurrent=()=>{
      ctx.req.checkCurrent?.();
      if(currentUser(ctx)?.id!==uid || subscriptionOwner(ctx)!==owner)throw fail("UNAUTHORIZED","登录状态已变化");
      if(maintenance?.closing || releaseReview?.held)throw fail("BUSY","站点维护中，请稍后检查");
    };
    return {uid,owner,adult,checkCurrent};
  }
  const routes = [
    ["GET", /^\/health$/, ({ json }) =>
      json(200, {
        service: "aikanduanju",
        posterCacheEnabled: !!posterCache?.limitMB,
        ...(token&&playMetrics&&{playMetrics:playMetrics.config()}),
        ok: true,
        version,
        ...(family?.enabled()?{familyEnabled:true}:{active:sources.activeId,sources:sources.list().sources.length}),
        accounts: Boolean(users),
        localHls: !!downloads && localHlsAvailable(),
        // 转码编码器：x264（软编）或 qsv/vaapi（硬编）；detail 里带配置值与回退原因，便于排查。
        // /health 必须快速返回：只用已探测到的结果；首次转码时才会真正试编并缓存，
        // 未探测时 detail.pending=true，active 暂报配置值，避免把 ffmpeg 试编放进健康检查造成超时。
        transcodeEncoder: (transcodeEncoderCached() || {}).active || transcodeEncoderConfigured(),
        transcodeEncoderDetail: transcodeEncoderCached() || {
          configured: transcodeEncoderConfigured(), active: "pending", hardware: false, device: "",
          reason: "尚未进行转码检测（首次转码时自动确认）", pending: true,
        },
        // 只暴露「要不要口令」，不暴露口令本身；前端据此在启动时决定是否弹口令框。
        ...accessStatus(),
        ...(releaseReview?.held&&{releaseReview:true}),
        archiveMigration: downloads?.migrationStatus?.() || {pending:0,frozen:false},
        // 轻量热更新（OTA）：前端据此在顶栏/设置页显示「有新版本」。
        // 未配置更新源时 update.configured=false，前端不显示任何更新入口。
        update: updater ? updater.updateInfo() : { available: false, version: "" },
      })],

    ["GET", /^\/api\/me\/viewing$/,ctx=>{
      if(!viewing)throw fail('NOT_FOUND','观看统计未启用');
      const q=ctx.q;
      return ctx.json(200,viewing.report(requireUser(ctx).id,{adult:q.get('adult')==='1',
        date:q.get('date')??undefined,month:q.get('month')??undefined}));
    }],
    ["POST", /^\/api\/me\/viewing\/pulse$/,async ctx=>{
      if(!viewing)throw fail('NOT_FOUND','观看统计未启用');
      const body=parseJsonBody(await readBody(ctx.req,8192)),user=requireUser(ctx);
      if(!body||!family.platform(user.id,body.source)||family.limited(user.id)&&!family.allowed(user.id,body))
        throw fail('PROTECTED','当前剧目不可见');
      if(family.profile(user.id).role==='child'){
        const item=downloads.shelfTasks().find(t=>t.source===body.source&&t.seriesId===body.id&&t.library&&!t.recovered);
        if(!item)throw fail('PROTECTED','当前剧目不可见');
        // 儿童端不能通过上报更换管理员看到的片名或分级。
        body.title=item.title;body.adult=false;
      }
      return ctx.json(200,viewing.pulse({uid:user.id,login:user.token},body));
    }],
    ["GET", /^\/api\/accounts\/viewing$/,ctx=>{
      if(!viewing)throw fail('NOT_FOUND','观看统计未启用');
      return ctx.json(200,viewing.report(requireUser(ctx).id,{uid:Number(ctx.q.get('uid')),month:ctx.q.get('month')??undefined,date:ctx.q.get('date')??undefined}));
    }],
    ["POST", /^\/api\/accounts\/viewing$/,async ctx=>{
      if(!viewing)throw fail('NOT_FOUND','观看统计未启用');
      const body=parseJsonBody(await readBody(ctx.req,2048)),user=requireUser(ctx);
      const result=viewing.configure(user.id,body);
      family.audit(user.id,'viewing-policy',body.uid);
      return ctx.json(200,result);
    }],
    ["GET", /^\/api\/me\/requests$/,ctx=>{
      if(!childRequests)throw fail('PROTECTED','申请暂不可用');
      return ctx.json(200,childRequests.list(requireUser(ctx).id));
    }],
    ["POST", /^\/api\/me\/requests$/,async ctx=>{
      if(!childRequests)throw fail('PROTECTED','申请暂不可用');
      const body=parseJsonBody(await readBody(ctx.req,4096));
      return ctx.json(200,childRequests.list(requireUser(ctx).id,body));
    }],
    ["POST", /^\/api\/accounts\/requests$/,async ctx=>{
      if(!childRequests)throw fail('PROTECTED','审批暂不可用');
      const body=parseJsonBody(await readBody(ctx.req,2048));
      return ctx.json(200,childRequests.review(requireUser(ctx),body));
    }],
    ["GET", /^\/api\/accounts$/,ctx=>{
      if(!access||!family.can(requireUser(ctx).id,'admin'))throw fail('PROTECTED','仅管理员可管理账号');
      return ctx.json(200,{revision:access.revision(),primaryId:access.primaryId(),childRequests:childRequests?.waiting(requireUser(ctx).id),members:storage&&access.primary(requireUser(ctx).id)?storage.members(access.members()):access.members(),platforms:access.platforms()});
    }],
    ["POST", /^\/api\/accounts\/storage\/(preview|clear)$/,async ctx=>{
      const user=requireUser(ctx);
      if(!storage||!access.primary(user.id))throw fail('PROTECTED','仅主管理员可管理成员空间');
      const body=parseJsonBody(await readBody(ctx.req,2048));
      const result=await storage[ctx.params[0]](user,body);
      if(ctx.params[0]==='clear')family.audit(user.id,'account-storage-clear',body.uid);
      return ctx.json(200,result);
    }],
    ["POST", /^\/api\/accounts$/,async ctx=>{
      if(!access||!family.can(requireUser(ctx).id,'admin'))throw fail('PROTECTED','仅管理员可管理账号');
      const body=parseJsonBody(await readBody(ctx.req,16384));
      return ctx.json(200,access.change(requireUser(ctx),body));
    }],
    ["GET", /^\/api\/family$/,ctx=>{
      if(!family)throw fail('NOT_FOUND','家庭模式未启用');
      const uid=ctx.req.headers['x-auth-token']?requireUser(ctx).id:0;
      return ctx.json(200,family.adminInfo(uid));
    }],
    ["POST", /^\/api\/family\/session$/,async ctx=>{
      if(!family?.enabled())throw fail('NOT_FOUND','家庭模式未启用');
      await readBody(ctx.req,128);
      const user=ctx.req.headers['x-auth-token']?requireUser(ctx):null;
      const info=family.bind(ctx,user);
      if(user&&viewing)info.timeLimited=viewing.status(user.id).limited;
      return ctx.json(200,info);
    }],
    ["POST", /^\/api\/family\/register$/,async ctx=>{
      if(!family?.enabled())throw fail('PROTECTED','请先启用家庭模式');
      const body=parseJsonBody(await readBody(ctx.req,8192));
      return ctx.json(200,family.register(requireUser(ctx),body));
    }],
    ["POST", /^\/api\/family\/child$/,async ctx=>{
      if(!family?.enabled())throw fail('PROTECTED','请先启用家庭模式');
      const body=parseJsonBody(await readBody(ctx.req,512));
      const user=requireUser(ctx),result=family.enter(user,body.uid);
      family.bind(ctx,users.auth(result.token));
      return ctx.json(200,result);
    }],
    ["POST", /^\/api\/family$/,async ctx=>{
      if(!family||!token)throw fail('PROTECTED','请先配置站点 Token');
      const data=parseJsonBody(await readBody(ctx.req,8192));
      const u=requireUser(ctx);
      if(!family.enabled()||data?.action==='disable'||data?.role==='admin')rateLimit(ctx.req);
      const verified=tokenEquals('Bearer '+(ctx.req.headers['x-owner-token']||''),token);
      return ctx.json(200,family.change(u,data,verified));
    }],

    ["POST", /^\/api\/settings\/token$/, async ({ req, url, json }) => {
      if (!token || !siteAccess) throw fail("PROTECTED", "请先配置站点 Token");
      const { enabled } = parseJsonBody(await readBody(req));
      if (typeof enabled !== "boolean") throw fail("BAD_INPUT", "请选择开启或关闭");
      // 在请求体读取期间其他浏览器可能刚刚开启验证，不能沿用过期的免验证状态。
      if (requiresToken() && !tokenMatches(req, token, url)) throw fail("TOKEN_REQUIRED", "请先验证站点口令");
      siteAccess.setEnabled(enabled);
      return json(200, accessStatus());
    }],

    ["GET", /^\/api\/admin\/transcode-settings$/, ctx=>{
      requireTranscodeOwner(ctx);
      return ctx.json(200,transcodeSettings.status());
    }],
    ["POST", /^\/api\/admin\/transcode-settings$/, async ctx=>{
      const body=parseJsonBody(await readBody(ctx.req,512));
      const authorize=()=>requireTranscodeOwner(ctx,true);
      authorize();
      const result=await transcodeSettings.change(body,authorize);
      if(body.action==='save')family.audit(requireUser(ctx).id,'transcode-settings');
      return ctx.json(200,result);
    }],

    ["GET", /^\/api\/backups$/, async ctx=>{
      requireBackupOwner(ctx);
      const status=await backups.status();
      requireBackupOwner(ctx);
      const available=maintenance&&status.configured&&access?.primary(requireUser(ctx).id);
      return sendLibraryJson(ctx,available?{...status,maintenanceAvailable:true}:status);
    }],
    ["POST", /^\/api\/backups\/maintenance\/(prepare|enter)$/, async ctx=>{
      const data=parseJsonBody(await readBody(ctx.req,2048));
      const user=requireMaintenanceOwner(ctx),session=ctx.req.headers['x-auth-token'];
      const prepare=ctx.params[0]==='prepare';
      const fields=prepare&&data?.taskId!==undefined?'adult,id,password,taskId':prepare?'adult,id,password':'code,confirm,id';
      if(!data||typeof data.id!=='string'||Object.keys(data).sort().join(',')!==fields||
         (data.taskId!==undefined&&(typeof data.taskId!=='string'||!data.taskId)))
        throw fail('BAD_INPUT','请重新选择恢复点');
      if(!prepare){
        const result=maintenance.enter({...data,session});
        try{return ctx.json(200,result);}finally{maintenance.restart();}
      }
      if(typeof data.adult!=='boolean'||typeof data.password!=='string'||!access.verify(user,data.password))
        throw fail('PROTECTED','请输入正确的主管理员密码');
      const shown=new Map(),scope=family.localScope(user.id);
      const handoff=await restore.prepare(data.id,{adult:data.adult,taskId:data.taskId,permit:({id,source,seriesId})=>{
        if(!scope(source,seriesId))return false;
        shown.set(id,[source,seriesId]);
        return true;
      }});
      const fresh=requireMaintenanceOwner(ctx);
      if(fresh.id!==user.id||handoff.id!==data.id||handoff.pending||handoff.incomplete||ctx.res.destroyed)
        throw fail('PROTECTED','恢复点尚有待核项目，不能进入恢复模式');
      const {choices}=handoff;
      const permit=()=>{
        const current=family.localScope(user.id);
        return choices.every(({id})=>shown.has(id)&&current(...shown.get(id)));
      };
      if(!permit())throw fail('PROTECTED','片库归属发生变化，请重新选择恢复点');
      return sendLibraryJson(ctx,maintenance.prepare({point:data.id,pointDigest:handoff.digest,choices,session,permit}));
    }],
    ["POST", /^\/api\/backups\/(settings|run|preview)$/, async ctx=>{
      const data=parseJsonBody(await readBody(ctx.req,2048));
      requireBackupOwner(ctx);
      const op=ctx.params[0];
      if(op==='run'){
        backups.run().catch(()=>{});
        return ctx.json(202,{started:true});
      }
      if(op==='settings'){
        const next=await backups.configure(data);
        requireBackupOwner(ctx);
        return sendLibraryJson(ctx,next);
      }
      const uid=access&&requireUser(ctx).id;
      const visible=access&&family.localScope(uid),shown=new Map();
      const permit=access&&(({id,source,seriesId})=>{
        if(!visible(source,seriesId))return false;
        shown.set(id,[source,seriesId]);
        return true;
      });
      const {revision,expires,...summary}=await restore.preview(data.id,{taskId:data.taskId,adult:data.adult===true,permit});
      requireBackupOwner(ctx);
      if(access){
        // 核验附件可能耗时。片单可在不退出登录的情况下被移出，发送前重取当前授权。
        const current=family.localScope(uid);
        if(summary.choices.some(({id})=>!shown.has(id)||!current(...shown.get(id))))
          throw fail('PROTECTED','片库归属已变化，请重新预览');
      }
      return sendLibraryJson(ctx,summary);
    }],

    ["GET", /^\/api\/play-metrics$/, ctx=>{
      if(!token||!playMetrics)throw fail("PROTECTED","未启用播放诊断");
      if(ctx.req.headers["x-auth-token"])requireUser(ctx);
      return sendLibraryJson(ctx,playMetrics.report({adult:ctx.q.get("adult")==="1"}));
    }],
    ["POST", /^\/api\/play-metrics\/(settings|sample)$/, async ctx=>{
      if(!token||!playMetrics)throw fail("PROTECTED","未启用播放诊断");
      const data=parseJsonBody(await readBody(ctx.req,1024));
      if(requiresToken()&&!tokenMatches(ctx.req,token,ctx.url))throw fail("TOKEN_REQUIRED","请先验证站点口令");
      if(ctx.req.headers["x-auth-token"])requireUser(ctx);
      return ctx.json(200,ctx.params[0]==="sample"?playMetrics.sample(data):playMetrics.change(data));
    }],

    ["GET", /^\/api\/metrics$/, ({ json }) =>
      json(200, {
        uptime: Math.round(process.uptime()),
        rss: process.memoryUsage().rss,
        ...(typeof provider.metrics === "function" ? provider.metrics() : {}),
        ...(typeof serveStream.dedupe === "function" ? { dedupe: serveStream.dedupe() } : {}),
        transcode: transcodeStats(),
        hlsTranscode: hlsTranscodeStats(),
        upstream: mediaGuardStats(),
        episodeCache: episodeCache.stats(),
        accessLog: accessLog.stats(),
        playback: monitor ? monitor.snapshot() : null,
      })],

    ["GET", /^\/api\/poster-cache$/, async ({ json }) =>
      json(200, { ok: true, ...await posterStore().status() })],
    ["POST", /^\/api\/poster-cache$/, async ({ req, json }) => {
      const result = await posterStore().configure(parseJsonBody(await readBody(req)));
      if (!result.limitMB) { posterGeneration++; freshCovers.clear(); catalog.clearPosterCache?.(); }
      return json(200, { ok: true, ...result });
    }],
    ["POST", /^\/api\/poster-cache\/clear$/, async ({ json }) => {
      posterGeneration++;
      freshCovers.clear();
      catalog.clearPosterCache?.();
      return json(200, { ok: true, ...await posterStore().clear() });
    }],

    // ---- 运维：一键清缓存 ----
    // 上游风控/签名变化时的第一步动作：清掉首页 SWR、推荐池、vendor 四层缓存与播放模型缓存。
    // 鉴权沿用全局 TOKEN（dispatch 里对 /api/ 已统一校验），未设 TOKEN 的部署即本机自用。
    ["POST", /^\/api\/cache\/clear$/, async ({ json }) => {
      const cleared = {
        catalog: typeof catalog.clearCache === "function" ? catalog.clearCache() : null,
        provider: typeof provider.clearCache === "function" ? provider.clearCache() : null,
        episode: await episodeCache.clear(),
      };
      console.log(JSON.stringify({ event: "cache_clear", cleared }));
      return json(200, { ok: true, cleared });
    }],

    // ---- 预热下一集：只对内置红果生效，前端在播放器起播后静默调用 ----
    ["POST", /^\/api\/prewarm$/, async ({ req, json }) => {
      const body = parseJsonBody(await readBody(req));
      const entry = sources.get(String(body.source || ""));
      if (!entry || entry.type !== "builtin") throw fail("BAD_INPUT", "只支持内置源预热");
      const id = String(body.id || "");
      if (!/^(?:\d{1,30}|v1_[A-Za-z0-9_-]{20,40})$/.test(id)) throw fail("BAD_INPUT", "剧集 id 无效");
      const quality = String(body.quality || "auto").toLowerCase();
      if (!QUALITIES.has(quality)) throw fail("BAD_INPUT", "清晰度参数无效");
      const task = episodeCache.prewarm(id, quality, { reason: "prefetch" });
      // 202：已接受；队列满时 queued=false，前端无需重试（真正播放时仍会正常走上游）。
      return json(202, { ok: true, queued: Boolean(task), busy: !task });
    }],

    // ---- 播放通道监控告警 ----
    ["GET", /^\/api\/alerts$/, ({ json }) =>
      json(200, monitor ? monitor.snapshot() : { enabled: false, status: "disabled", alerts: [] })],
    ["POST", /^\/api\/alerts\/check$/, async ({ json }) => {
      if (!monitor) throw fail("NOT_FOUND", "播放监控未启用");
      return json(200, await monitor.checkNow());
    }],

    // ---- 账号（注册 / 登录 / 会话） ----
    ["POST", /^\/api\/auth\/register$/, async (ctx) => {
      if (!users) throw fail("NOT_FOUND", "账号系统未启用");
      rateLimit(ctx.req);
      const body = parseJsonBody(await readBody(ctx.req));
      return ctx.json(200, users.register(body.username, body.password));
    }],
    ["POST", /^\/api\/auth\/login$/, async (ctx) => {
      if (!users) throw fail("NOT_FOUND", "账号系统未启用");
      rateLimit(ctx.req);
      const body = parseJsonBody(await readBody(ctx.req));
      if(!access)return ctx.json(200,users.login(body.username,body.password));
      const result=access.login(body.username,body.password);
      family.bind(ctx,access.auth(result.token));
      return ctx.json(200,{...result,primary:access.primary(result.user.id)});
    }],
    ["POST", /^\/api\/auth\/password$/,async ctx=>{
      if(!access)throw fail('NOT_FOUND','账号管理未启用');
      rateLimit(ctx.req);
      const body=parseJsonBody(await readBody(ctx.req,2048));
      const result=access.password(requireUser(ctx),body);
      family.bind(ctx,access.auth(result.token));
      return ctx.json(200,{...result,primary:access.primary(result.user.id)});
    }],
    ["POST", /^\/api\/auth\/logout$/, (ctx) => {
      if (!users) return ctx.json(200, { ok: true });
      if(family?.enabled())family.bind(ctx,null);
      return ctx.json(200, users.logout(String(ctx.req.headers["x-auth-token"] || "")));
    }],
    ["GET", /^\/api\/auth\/me$/, (ctx) => {
      const u = requireUser(ctx);
      return ctx.json(200,{user:{id:u.id,username:u.username},
        ...(access&&{primary:access.primary(u.id),passwordSuggested:u.passwordSuggested,mustChangePassword:false})});
    }],
    // 删除的是当前登录账号本人（不接用户 id，避免越权删别人）；要再验一次密码并限流。
    ["DELETE", /^\/api\/auth\/me$/, async (ctx) => {
      const u = requireUser(ctx);
      rateLimit(ctx.req);
      const body = parseJsonBody(await readBody(ctx.req));
      users.deleteAccount(u.id, body["pass" + "word"]);
      return ctx.json(200, { ok: true });
    }],

    ["GET", /^\/api\/me\/play-sessions$/,ctx=>{
      if(!playSessions)throw fail('NOT_FOUND','设备服务未启用');
      const user=requireUser(ctx),adult=ctx.q.get('adult')==='1';
      // 浮窗只读当前账号名下的电视，不轮询历史记录或触发设备列表清理。
      if(ctx.q.get('view')==='tv')return ctx.json(200,television?.nowPlaying?.(user,adult)??{items:[]});
      const {items}=playSessions.list(user);
      items.push(...(television?.playDevices?.(user,adult)??[]));
      items.sort((a,b)=>Number(b.current)-Number(a.current)||Number(b.active)-Number(a.active)||b.at-a.at);
      return ctx.json(200,{items});
    }],
    ["POST", /^\/api\/me\/play-sessions(?:\/(status|revoke|rename))?$/,async ctx=>{
      if(!playSessions)throw fail('NOT_FOUND','设备服务未启用');
      const input=parseJsonBody(await readBody(ctx.req,16384)),user=requireUser(ctx);
      const op=ctx.params[0]||'open';
      if(op==='open'&&family?.limited(user.id)&&!family.episode(user.id,input))throw fail('PROTECTED','该分集不可见');
      if(op==='rename'||op==='revoke'){
        ctx.req.checkFamily?.();
        const {id,name}=input??{};
        const tv=typeof id==='string'&&id.startsWith('tv:');
        if(tv&&!television)throw fail('NOT_FOUND','该电视设备不存在');
        if(op==='rename')return ctx.json(200,tv?television.renameDevice(user,id,name):playSessions.rename(user,id,name));
        return ctx.json(200,tv?television.revokeDevice(user,id):playSessions.revoke(user,id));
      }
      return ctx.json(200,op==='open'?playSessions.open(user,input,ctx.req.headers['user-agent']):playSessions.status(user,input));
    }],

    // ---- 我的数据：观看历史（跨设备同步） ----
    ["GET", /^\/api\/me\/history$/, (ctx) => {
      const u = requireUser(ctx);
      const limit = Math.min(200, Math.max(1, Math.floor(Number(ctx.q.get("limit") || 100) || 100)));
      const items=filterRows(ctx.req,users.listHistory(u.id,limit));
      const visible=family?.limited(u.id)?items.filter(row=>family.allowed(u.id,row)).map(row=>({...row,cover:''})):items;
      return ctx.json(200,ratings().project({items:playSessions?playSessions.project(u.id,visible):visible}));
    }],
    ["PUT", /^\/api\/me\/history$/, async (ctx) => {
      const u = requireUser(ctx);
      const body = parseJsonBody(await readBody(ctx.req));
      if(family?.limited(u.id)&&!family.episode(u.id,body))throw fail('PROTECTED','该分集不可见');
      const write=item=>users.putHistory(u.id,item);
      return ctx.json(200,playSessions?playSessions.history(u,body,write):write(body));
    }],
    ["DELETE", /^\/api\/me\/history$/, (ctx) => {
      const u = requireUser(ctx);
      playSessions?.clear(u.id);
      return ctx.json(200, users.clearHistory(u.id));
    }],
    ["DELETE", /^\/api\/me\/history\/([^/]*)\/([^/]+)$/, (ctx) => {
      const u = requireUser(ctx);
      playSessions?.clear(u.id,decode(ctx.params[0]),decode(ctx.params[1]));
      return ctx.json(200, users.deleteHistory(u.id, decode(ctx.params[0]), decode(ctx.params[1])));
    }],

    // ---- 我的数据：收藏 ----
    ["GET", /^\/api\/me\/playlists$/,ctx=>{
      if(!playlists)throw fail("NOT_FOUND","片单未启用");
      return sendLibraryJson(ctx,playlists.list(requireUser(ctx).id,ctx.q.get('adult')==='1'));
    }],
    ["POST", /^\/api\/me\/playlists$/,async ctx=>{
      if(!playlists)throw fail("NOT_FOUND","片单未启用");
      const body=parseJsonBody(await readBody(ctx.req,16384));
      return sendLibraryJson(ctx,playlists.action(requireUser(ctx).id,body));
    }],
    ["POST", /^\/api\/playlists\/guest$/,async ctx=>{
      if(!playlists)throw fail("NOT_FOUND","片单未启用");
      const body=parseJsonBody(await readBody(ctx.req,1024*1024));
      if(ctx.req.headers["x-auth-token"])throw fail('UNAUTHORIZED','请重新打开片单');
      return sendLibraryJson(ctx,playlists.guest(body));
    }],

    ["GET", /^\/api\/me\/favorites$/, (ctx) => {
      const uid=requireUser(ctx).id;
      return ctx.json(200, ratings().project({items:filterRows(ctx.req,users.listFavorites(uid))}));
    }],
    ["POST", /^\/api\/me\/favorites$/, async (ctx) => {
      const u = requireUser(ctx);
      const body = parseJsonBody(await readBody(ctx.req));
      return ctx.json(200, users.addFavorite(u.id, body));
    }],
    ["DELETE", /^\/api\/me\/favorites\/([^/]*)\/([^/]+)$/, (ctx) => {
      const u = requireUser(ctx);
      return ctx.json(200, users.removeFavorite(u.id, decode(ctx.params[0]), decode(ctx.params[1])));
    }],

    // ---- 我的数据：追剧提醒 ----
    ["GET", /^\/api\/me\/follows$/, (ctx) => {
      const uid = requireUser(ctx).id;
      return ctx.json(200, ratings().project({ items: filterRows(ctx.req,users.listFollows(uid)), seasons:filterRows(ctx.req,seasons?.list(uid)||[]) }));
    }],
    ["GET", /^\/api\/me\/follows\/calendar$/,async ctx=>{
      const {id:uid}=requireUser(ctx),adult=ctx.q.get('adult')==='1';
      if(!followLog||!family?.can(uid,'personal'))throw fail('PROTECTED','请使用自己的账号查看追剧日历');
      const {has,rated}=ratings(),subscriptionUid=access?.primary(uid)?0:uid;
      const sub=family.can(uid,'subscribe')&&subscriptions?await subscriptions.list(subscriptionUid):[];
      const local=family.localAccess(uid)&&offline?.calendar?await offline.calendar({adult,uid,permit:family.localScope(uid),withTargets:true},has):null;
      ctx.req.checkCurrent?.();
      const permit=family.localScope(uid),index=new Map(),owned=new Set();
      // 即便已上线的季不再出现在本地排期里，也要排除旧订阅缓存的预告。只采信本账号可见的原剧号。
      if(local)for(const task of downloads.shelfTasks()){
        if(!permit(task.source,task.seriesId)||!task.library?.groupId||task.recovered||
           !(task.merged?.status==='done'&&task.merged.file&&task.merged.bytes>0||
             task.episodes.some(e=>e.status==='done'&&e.file&&e.bytes>0&&!e.superseded&&!e.inMerged)))continue;
        if(!adult&&rated(task).adult)continue;
        owned.add(JSON.stringify([task.source,task.seriesId]));
        if(task.source!=='hongguo')continue;
        const k=task.library.groupId;
        if(!index.has(k)||index.get(k).library.season<task.library.season)index.set(k,task);
      }
      const books=[];
      for(const book of local?.items||[]){
        const task=index.get(book.groupId);
        if(!task||!book.upcoming?.length)continue;
        books.push({...book,seriesId:task.seriesId,localSeason:task.library.season,title:task.library.seriesName||task.title,
          cover:'/api/offline/poster/'+task.id+'?v='+(task.posterVersion||task.updatedAt)});
      }
      return ctx.json(200,followLog.list({uid,adult,subscriptionUid,subscriptions:sub,local:books,owned,
        follows:users.listFollows(uid),permit:s=>family.platform(uid,s),rated}));
    }],
    ["POST", /^\/api\/me\/follows$/, async (ctx) => {
      const u = requireUser(ctx);
      const body = parseJsonBody(await readBody(ctx.req));
      return ctx.json(200, users.addFollow(u.id, body));
    }],
    ["DELETE", /^\/api\/me\/follows\/([^/]*)\/([^/]+)$/, (ctx) => {
      const u = requireUser(ctx);
      return ctx.json(200, users.removeFollow(u.id, decode(ctx.params[0]), decode(ctx.params[1])));
    }],
    // 独立提醒和订阅排期分开查询。显式检查绝不等价于检查并下载所有订阅。
    ["POST", /^\/api\/me\/follows\/season-check$/, async ctx=>{
      const body=parseJsonBody(await readBody(ctx.req));
      if(!body || Object.keys(body).some(k=>k!=="adult"&&k!=="recheck") ||
         body.recheck!==undefined && typeof body.recheck!=="string")throw fail("BAD_INPUT","检查参数无效");
      return ctx.json(200,followChecks.start(checkActor(ctx,body.adult),body.recheck));
    }],
    ["GET", /^\/api\/me\/follows\/season-check$/,ctx=>{
      const adult=ctx.q.get("adult");
      if(!["0","1"].includes(adult))throw fail("BAD_INPUT","请选择检查范围");
      return ctx.json(200,followChecks.poll(checkActor(ctx,adult==="1"),ctx.q.get("job")));
    }],
    ["POST", /^\/api\/me\/follows\/season-download$/,async ctx=>{
      const body=parseJsonBody(await readBody(ctx.req));
      if(!body || Object.keys(body).some(k=>!["job","key","adult"].includes(k)))throw fail("BAD_INPUT","请从本次检查中选择新季");
      return ctx.json(200,await followChecks.download(checkActor(ctx,body.adult),body.job,body.key));
    }],
    ["POST", /^\/api\/me\/follows\/season-shift$/,async ctx=>{
      const body=parseJsonBody(await readBody(ctx.req));
      if(!body||typeof body!=="object"||Array.isArray(body)||
         Object.keys(body).some(k=>!["job","key","adult","token"].includes(k))||
         typeof body.job!=="string"||typeof body.key!=="string")
        throw fail("BAD_INPUT","请从本次检查中选择待复核的季号");
      return ctx.json(200,await followChecks.shift(checkActor(ctx,body.adult),body.job,body.key,body.token));
    }],
    // 检查追更：默认 10 分钟节流，?force=1 强制立即检查
    ["GET", /^\/api\/me\/follows\/updates$/, async (ctx) => {
      const u = requireUser(ctx);
      const force = ctx.q.get("force") === "1";
      // 手动刷新日历不调用独立追剧派发，常规定时检查仍按原设置工作。
      const calendarOnly = ctx.q.get("calendarOnly")==="1";
      const now = Date.now();
      if (force) {
        const last = forceCheckedAt.get(u.id) || 0;
        if (now - last < FORCE_COOLDOWN_MS) {
          const error = fail("RATE_LIMITED", "追更检查过于频繁，请稍后再试");
          error.retryAfter = Math.ceil((FORCE_COOLDOWN_MS - (now - last)) / 1000);
          throw error;
        }
        forceCheckedAt.set(u.id, now);
      }
      const follows = filterRows(ctx.req,users.listFollows(u.id));
      // 到期检查按「最久没查过的先查」，超出上限的留到下一轮，避免单请求超时。
      const due = follows
        .filter((fo) => force || !fo.lastChecked || now - fo.lastChecked >= 10 * 60 * 1000)
        .sort((a, b) => (a.lastChecked || 0) - (b.lastChecked || 0))
        .slice(0, FOLLOW_DUE_MAX);
      const updates = [];
      let cursor = 0;
      // 最多 4 路并发，避免追剧多时逐个串行拖到超时。
      const worker = async () => {
        while (cursor < due.length) {
          const fo = due[cursor++];
          let count = 0,calendarRows,verified=false;
          try {
            const d = await catalog.detail(fo.source || undefined, fo.id);
            verified=d.source===fo.source&&String(d.id)===fo.id&&!d.directoryPending&&!d.provisional&&!d.numberConflict&&!d.countDisputed;
            if(verified&&d.seasonLookupOk!==false)calendarRows=d.seasons;
            if (isMature(d,sources))fo.adult=true;
            if (!calendarOnly && seasons && fo.source === "hongguo") await seasons.observe(u.id, fo.id, d.seasons);
            // 公开分集可能只占一部分。追更以站点标注的集数为准，缺失时不猜测。
            count = (d.officialUrl || d.localIndex) ? (d.totalEpisodes || 0)
              : (d.episodes || []).length || ((d.lines && d.lines[0] && d.lines[0].episodes) || []).length;
          } catch {
            count = 0;
          }
          if (count > 0) {
            if (fo.epCount > 0 && count > fo.epCount) {
              updates.push({ source: fo.source, id: fo.id, title: fo.title, cover: fo.cover, epCount: count, prevCount: fo.epCount, added: count - fo.epCount,
                ...(fo.adult && {adult:true}) });
            }
            users.touchFollow(u.id, fo.source, fo.id, count,fo.adult);
            if(verified)followLog?.observe({kind:'follow',owner:u.id,source:fo.source,id:fo.id,started:fo.at,
              prev:fo.epCount,verified:count,rows:calendarRows});
          } else if (fo.adult) {
            // 缺少集数时仍保留分级。touchFollow 使用 MAX，原集数不变。
            users.touchFollow(u.id,fo.source,fo.id,0,true);
          } else {
            // 上游失败或详情为空也记一次检查时间，否则这个条目每次请求都会重打同一个上游。
            users.markFollowChecked(u.id, fo.source, fo.id);
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(4, due.length) }, () => worker()));
      return ctx.json(200, ratings().project({ updates, follows: filterRows(ctx.req,users.listFollows(u.id)), seasons:filterRows(ctx.req,seasons?.list(u.id)||[]) }));
    }],

    // ---- 我的数据：偏好设置（播放倍速，跨设备同步） ----
    ["GET", /^\/api\/me\/prefs$/, (ctx) => ctx.json(200, { prefs: users.getPrefs(requireUser(ctx).id) })],
    ["PUT", /^\/api\/me\/prefs$/, async (ctx) => {
      const u = requireUser(ctx);
      const body = parseJsonBody(await readBody(ctx.req));
      return ctx.json(200, { ok: true, prefs: users.setPrefs(u.id, body) });
    }],

    ["GET", /^\/api\/inbox$/, ctx=>{
      if(!inbox)throw fail('NOT_FOUND','消息服务未启用');
      const uid=ctx.req.headers['x-auth-token']?requireUser(ctx).id:0;
      const result=inbox.list(uid,ctx.q.get('adult')==='1');
      const requests=uid&&childRequests?.summary(uid);
      return sendLibraryJson(ctx,requests?{...result,requests}:result);
    }],
    ["POST", /^\/api\/inbox\/action$/, async ctx=>{
      if(!inbox)throw fail('NOT_FOUND','消息服务未启用');
      // 仅批量移除允许携带跨页的完整编号清单，其他动作沿用 16 KiB 限额。
      const text=await readBody(ctx.req,1024*1024),body=parseJsonBody(text);
      if(body.action!=='removeMany'&&Buffer.byteLength(text)>16384)throw fail('TOO_BIG','请求体过大');
      const uid=ctx.req.headers['x-auth-token']?requireUser(ctx).id:0;
      return ctx.json(200,inbox.action(uid,body));
    }],
    ["POST", /^\/api\/for-you$/, ctx=>tasteRequest(ctx,false)],
    ["POST", /^\/api\/taste$/, ctx=>tasteRequest(ctx,true)],

    // ---- 源管理 ----
    ["GET", /^\/api\/sources$/, ({ req,json,q })=>json(200,web?web.sourceList(req,q.get("health")==="1"):sources.list({health:q.get("health")==="1"}))],
    ["POST", /^\/api\/sources\/hub$/, async ({json,req}) => {
      if (!sources.hub) throw fail("NOT_FOUND","此版本未启用签名来源");
      const body = parseJsonBody(await readBody(req));
      if (!body || typeof body !== "object" || Array.isArray(body)) throw fail("BAD_INPUT","请指定来源操作");
      req.checkFamily?.();
      return json(200,await sources.hub.execute(body));
    }],
    ["POST", /^\/api\/sources\/import$/, async ({ json, req }) => {
      const body = parseJsonBody(await readBody(req));
      const entry = await sources.install({ code: body.code, url: body.url });
      return json(200, {
        ok: true,
        source: { id: entry.id, name: entry.name, version: entry.version },
        sources: sources.list(),
      });
    }],
    ["POST", /^\/api\/sources\/active$/, async ({ json, req }) => {
      const body = parseJsonBody(await readBody(req));
      // 成员切源是个人操作，不更改站点默认值。
      if(req.permit){
        const list=web.sourceList(req,false);
        return json(200,{ok:true,...list,active:body.id,sources:list.sources.map(s=>({...s,active:s.id===body.id}))});
      }
      return json(200, { ok: true, ...sources.setActive(String(body.id || "")) });
    }],
    ["POST", /^\/api\/sources\/check-updates$/, async ({ json, req }) => {
      const body = parseJsonBody(await readBody(req));
      const results = await sources.checkAllUpdates({ force: body.force !== false });
      return json(200, { ok: true, results, sources: sources.list() });
    }],
    ["POST", /^\/api\/sources\/([\w.\-]+)\/check-update$/, async ({ json, params }) => {
      const result = await sources.checkUpdate(params[0], { force: true });
      return json(200, { ok: true, result, sources: sources.list() });
    }],
    ["POST", /^\/api\/sources\/([\w.\-]+)\/auto-update$/, async ({ json, params, req }) => {
      const body = parseJsonBody(await readBody(req));
      return json(200, { ok: true, ...sources.setAutoUpdate(params[0], Boolean(body.enabled)) });
    }],
    ["GET", /^\/api\/sources\/([\w.\-]+)\/log$/, ({ json, params }) =>
      json(200, { id: params[0], log: sources.logs(params[0]) })],
    ["GET", /^\/api\/sources\/([\w.\-]+)\/health$/, async ({ json, params, q }) => {
      const result = await catalog.health(params[0], { deep: q.get("deep") === "1" });
      const health = sources.health && sources.get(params[0])?.builtin && sources.health.snapshot(params[0]);
      return json(200, health ? {...result,health} : result);
    }],
    ["DELETE", /^\/api\/sources\/([\w.\-]+)$/, ({ json, params }) =>
      json(200, { ok: true, ...sources.remove(params[0]) })],

    // 口令、来源及剧号与其他目录接口使用相同校验。封面失败不得返回成功的占位图。
    ["GET", /^\/api\/cover$/, async ({ req, res, q, tvAsset }) => {
      const source = q.get("source"), id = q.get("id");
      // 只缓存内置来源核实的分集封面，键不依赖会失效的站点或签名链接。
      const key = posterCache?.limitMB && /^(huangtao|huangguo)$/.test(source) &&
        /^[1-9]\d{0,19}$/.test(id) && sources.get(source)?.builtin ? "cover:" + source + ":" + id : "";
      const write = key && cacheWriter(key);
      const hit = key && await posterCache.get(key);
      const { href, jpeg } = hit ? {} : await catalog.cover(source, id);
      const headers = { "cache-control": "private, max-age=1800", "referrer-policy": "no-referrer",
        "x-content-type-options": "nosniff" };
      if (hit) return sendCachedPoster(res, hit);
      if (href) {
        if (write && req.method === "GET" && !req.headers.range) {
          try { return await proxyMedia(req, res, { url: href, strictImage: true, savePoster: write }); }
          catch (err) { if (res.headersSent) throw err; }
        }
        if(tvAsset)return proxyMedia(req,res,{url:href,strictImage:true});
        res.writeHead(302, { ...headers, location: href });
        return res.end();
      }
      res.writeHead(200, { ...headers, "content-type": "image/jpeg", "content-length": jpeg.length });
      if (write && req.method === "GET") void write(jpeg, "image/jpeg");
      res.end(jpeg);
    }],
    // ---- 目录 ----
    ["GET", /^\/api\/home$/, async ctx => {
      const {json,q,req,res}=ctx,source=q.get("source")||undefined,page=pageOf(q);
      const entry=sources?.get?.(source);
      const home=await catalog.home(source,page);
      req.checkCurrent?.();
      const data=indexed(home,{kind:"home",entry});
      if(page!==1||q.get("daily")!=="1"||!recommend?.featured||!req.headers["x-auth-token"]||
         entry?.type==="local"||req.method!=="GET")return json(200,data);
      const user=requireUser(ctx),adult=q.get("adult")==="1";
      if(source&&source!==data.source||entry&&sources.get(data.source)!==entry)
        throw fail("BAD_INPUT","平台已变更，请重新打开首页");
      res.setHeader("Cache-Control","private, no-store");
      const {items,daily}=recommend.featured({user,source:data.source,adult});
      return json(200,{...data,featured:items,daily});
    }],
    ["GET", /^\/api\/recommend$/, async ({json,q})=>{
      const source=q.get("source")||undefined,entry=sources?.get?.(source||"hongguo");
      return json(200,indexed(await catalog.recommend(pageOf(q),source),{kind:"recommend",entry}));
    }],
    ["GET", /^\/api\/category$/, async ({ json, q }) => {
      const tid = (q.get("tid") || "").trim();
      if (!tid) throw fail("BAD_INPUT", "缺少分类参数");
      let extend = {};
      const rawExtend = q.get("extend");
      if (rawExtend) {
        if (rawExtend.length > 2000) throw fail("BAD_INPUT", "分类筛选参数过长");
        extend = parseJsonBody(rawExtend);
      }
      const source=q.get("source")||undefined,entry=sources?.get?.(source);
      return json(200,indexed(await catalog.category(source,tid,pageOf(q),extend),
        {kind:"category",entry,tid,sortType:extend?.sort_type}));
    }],
    ["GET", /^\/api\/search$/, async ctx => {
      const {json, q} = ctx;
      const keyword = (q.get("q") || "").trim();
      if (!keyword || keyword.length > 80) throw fail("BAD_INPUT", "请输入 1–80 字的关键词");
      const page = pageOf(q);
      const source = q.get("source") || "";
      // 同本地观看列表，只读轻量下载记录。进入详情或播放时仍由原路径复查文件。
      const uid = ctx.req.headers["x-auth-token"] ? currentUser(ctx)?.id : 0;
      const local = new Set();
      const complete = ep => ep?.status === "done" && ep.file && ep.bytes > 0;
      const tasks=downloads?.shelfTasks?.() || [];
      const own=access?family.localScope(uid):null;
      for (const t of tasks) {
        if (own&&!own(t.source,t.seriesId))continue;
        if (source && source !== "__all" && q.get("all") !== "1" && t.source !== source) continue;
        if (complete(t.merged) || t.episodes.some(e => !e.superseded && !e.inMerged && complete(e)))
          local.add(t.source + "|" + t.seriesId);
      }
      const flags = (sid, id) => ({
        downloaded: local.has(sid + "|" + id),
        subscribed: !!(token && uid != null && (!access||family.can(uid,'subscribe')) && subscriptions?.has(access?.primary(uid)?0:uid, sid, id)),
      });
      const result=source === "__all" || q.get("all") === "1" ? await catalog.searchAll(keyword,page,flags,ctx.req.permit)
        : await catalog.searchTitles(source || undefined, keyword, page, flags, q.get("extra") === "1");
      return json(200,ratings(tasks).project(result));
    }],
    // 播放降级：当前源播放失败时，按剧名到其它源找同一部剧
    ["GET", /^\/api\/play\/fallback$/, async ({ json, q, req }) => {
      const id = (q.get("id") || "").trim();
      if (!id) throw fail("BAD_INPUT", "缺少剧 id");
      const index = Number(q.get("index") || 0);
      return json(200, await catalog.playFallback(q.get("source") || undefined, {
        id,
        adult:q.get("adult")==="1",knownMature:ratings().has,eligible:req.permit,
        index: Number.isFinite(index) ? index : 0,
        episodeId: q.get("episodeId"), episodeName: q.get("episodeName"),
      }));
    }],
    ["GET", /^\/api\/haokan\/availability$/, async ({ json, q }) => {
      const id = q.get("id") || "";
      const offset = Number(q.get("offset") || 0);
      if (!/^[1-9]\d{0,19}$/.test(id) || !Number.isSafeInteger(offset) || offset < 0 || offset % 8)
        throw fail("BAD_INPUT", "检查分集参数无效");
      if (!sources.get("haokan")?.builtin) throw fail("NOT_FOUND", "好看短剧未启用");
      return json(200, await sources.runtime("haokan").call("availability", [id, offset], 40000));
    }],
    ["GET", /^\/api\/detail$/, async ctx => {
      const {json,q}=ctx;
      const id = (q.get("id") || "").trim();
      if (!id) throw fail("BAD_INPUT", "缺少 id");
      const source=q.get("source")||undefined;
      const uid=ctx.req.headers["x-auth-token"]?currentUser(ctx)?.id:0;
      const pending=source==='hongguo' && uid!=null && (!access||family.can(uid,'subscribe')) &&
        subscriptions?.hasPremiere?.(access?.primary(uid)?0:uid,id);
      const detail=await catalog.detail(source,id,pending?{premiereLookup:true}:undefined);
      const view=ratings().project(detail);
      if(downloads?.orderStatus?.(detail))view.orderPending=true;
      if(offline?.orderChanged?.(detail.source,detail.id))view.orderChanged=true;
      const related=Array.isArray(view.seasons)?view.seasons:[];
      const [row,...seasons]=await withLocalFacts(ctx,[view,...related.map(s=>({source:view.source,id:s.id}))]);
      return json(200,related.length?{...row,seasons:related.map((s,i)=>seasons[i].facts&&s.playable!==false?{...s,facts:seasons[i].facts}:s)}:row);
    }],
    ["GET", /^\/api\/play$/, async ({ json, q, req }) => {
      const id = (q.get("id") || "").trim();
      if (!id) throw fail("BAD_INPUT", "缺少剧集 id");
      const stream=await catalog.play(q.get("source") || undefined, {
        flag: q.get("flag") || "",
        id,
        // 直连优先：仅第三方 JS 源生效（内置红果必须服务端解密/转码），返回上游直链 + 代理兜底地址。
        direct: !req.permit&&q.get("direct")==="1",
      });
      return json(200,web?web.play(req,q.get("source"),id,stream):stream);
    }],

    // ---- 下载（保存到 NAS：剧集落盘 / 合并长视频 / 直接播放已下载文件）----
    ["GET", /^\/api\/subscriptions$/, async ctx => {
      const uid = subscriptionOwner(ctx);
      const rows=token?filterRows(ctx.req,await subscriptions.list(uid)):[];
      return sendLibraryJson(ctx, {
        scope: uid ? "personal" : "site", writable: !!token,
        items: await withLocalFacts(ctx,rows,uid),
        ...(token && subscriptions.wishes && (!ctx.req.permit||ctx.req.permit('hongguo')) &&
          sources.get('hongguo')?.builtin && {wishes:subscriptions.wishes(uid,{hideAdult:ctx.q.get('adult')!=='1'})}),
        seriesCheck: token ? subscriptions.seriesStatus?.(uid,{hideAdult:ctx.q.get("adult")==="0",permit:ctx.req.permit}) || null : null,
      });
    }],
    ["POST", /^\/api\/subscriptions\/wishes$/, async ctx => {
      const uid=subscriptionOwner(ctx);
      const body=parseJsonBody(await readBody(ctx.req));
      if(!token||!subscriptions.wish||!sources.get('hongguo')?.builtin||body?.source!=='hongguo')
        throw fail('PROTECTED','仅支持已启用的红果来源');
      return sendLibraryJson(ctx,await subscriptions.wish(uid,body,{hideAdult:ctx.q.get('adult')!=='1'}));
    }],
    ["POST", /^\/api\/subscriptions\/preview$/, async ctx => {
      const uid=subscriptionOwner(ctx);
      const body=parseJsonBody(await readBody(ctx.req));
      checkDelivery(uid,body);
      return ctx.json(200,await subscriptions.preview(uid,body));
    }],
    ["POST", /^\/api\/subscriptions$/, async ctx => {
      const uid = subscriptionOwner(ctx);
      const body = parseJsonBody(await readBody(ctx.req));
      if (!body || typeof body.source !== "string" || !body.source || typeof body.id !== "string" || !body.id)
        throw fail("BAD_INPUT", "请选择明确的数据源和剧集");
      checkDelivery(uid,body);
      if (!subscriptions.has(uid, body.source, body.id) && !sources.get(body.source))
        throw fail("NOT_FOUND", "来源未启用");
      const item=await subscriptions.save(uid, body);
      if(access&&item?.id===body.id&&!item.premiere&&(!item.premieredAt||item.delivery==='auto'))family.claimLocal(requireUser(ctx).id,body.source,body.id);
      return ctx.json(200,{item});
    }],
    ["POST", /^\/api\/subscriptions\/check$/, async ctx => {
      const uid = subscriptionOwner(ctx);
      const body = parseJsonBody(await readBody(ctx.req));
      return ctx.json(200, { item: await subscriptions.check(uid, body?.source, body?.id) });
    }],
    ["POST", /^\/api\/subscriptions\/check-series$/, async ctx => {
      const uid = subscriptionOwner(ctx);
      const body = parseJsonBody(await readBody(ctx.req));
      return ctx.json(202, { seriesCheck: await subscriptions.checkSeries(uid,body?.source,body?.id) });
    }],
    ["DELETE", /^\/api\/subscriptions$/, async ctx => {
      return ctx.json(200, await subscriptions.remove(subscriptionOwner(ctx), ctx.q.get("source"), ctx.q.get("id")));
    }],

    ["GET", /^\/api\/offline\/poster\/(dl-[a-z0-9]+-[a-f0-9]{6})$/, taskPoster],
    ["GET", /^\/api\/offline$/, async ctx => {
      if (!offline) throw fail("NOT_FOUND", "离线媒体库未启用");
      const {req,q}=ctx;
      const uid=req.headers["x-auth-token"] ? requireUser(ctx).id : 0;
      const view=q.get("view");
      if(view==="storage"&&family?.enabled()&&(!uid||family.limited(uid)||!family.can(uid,access?'admin':'files')))
        throw fail("PROTECTED","需要空间管理权限");
      const data=await offline.list(uid,
        {view,source:q.get("source"),seriesId:q.get("seriesId"),adult:q.get("adult")==="1",compact:q.get("compact")==="1",
          ...(view==="storage"&&req.localPermit&&{permit:(s,id)=>req.localPermit(s,id)&&!req.localShared(s,id)})},
        ratings().has);
      const result=family?family.readOnly(uid,data):data;
      if(view==="storage"){
        if(!data.storageCheck||!result.canManage)throw fail("PROTECTED","无法核对清理范围");
        return sendLibraryJson(ctx,{storageCheck:true,items:result.items.filter(item=>!item.sharedReadOnly)});
      }
      return sendLibraryJson(ctx,result);
    }],
    // 查询定位只用分集身份，无播放进度、无持久化，也不把这些 ID 放在浏览器网址里。
    ["POST", /^\/api\/offline\/shelf$/, async ctx=>{
      if(!offline)throw fail("NOT_FOUND","离线媒体库未启用");
      const uid=ctx.req.headers["x-auth-token"]?requireUser(ctx).id:0;
      const body=parseJsonBody(await readBody(ctx.req));
      const data=await offline.list(uid,{view:'shelf',compact:true,anchors:body?.anchors,adult:body?.adult===true},ratings().has);
      return sendLibraryJson(ctx,family?family.readOnly(uid,data):data);
    }],
    ["POST", /^\/api\/offline\/pin$/, async ctx=>{
      if(!offline)throw fail('NOT_FOUND','离线媒体库未启用');
      const {id:uid}=requireUser(ctx);
      const body=parseJsonBody(await readBody(ctx.req,8192));
      const permit=(source,seriesId)=>{
        ctx.req.checkCurrent?.();
        if(requireUser(ctx).id!==uid)return false;
        if(!family)return true;
        if(family.limited(uid))return family.allowed(uid,{source,seriesId});
        return family.localScope(uid)(source,seriesId)&&family.platform(uid,source);
      };
      return ctx.json(200,await offline.pin(uid,body,ratings().has,permit));
    }],
    ["GET", /^\/api\/offline\/calendar$/, async ctx => {
      if (!offline) throw fail("NOT_FOUND", "离线媒体库未启用");
      const uid=ctx.req.headers["x-auth-token"]?requireUser(ctx).id:0;
      return ctx.json(200,await offline.calendar({uid,permit:ctx.req.localPermit,adult:ctx.q.get("adult")==="1"},k=>recommend?.hasMatureKey?.(k)));
    }],
    ["GET", /^\/api\/offline\/upcoming$/, async ctx => {
      if (!offline) throw fail("NOT_FOUND", "离线媒体库未启用");
      const uid=ctx.req.headers["x-auth-token"]?requireUser(ctx).id:0;
      const {q}=ctx;
      return ctx.json(200,await offline.upcoming({uid,source:q.get("source"),seriesId:q.get("seriesId"),
        adult:q.get("adult")==="1"}, k=>recommend?.hasMatureKey?.(k)));
    }],
    ["GET", /^\/api\/recycle$/,ctx=>recycleAction(ctx,'list',{adult:ctx.q.get("adult")==="1"})],
    ["POST", /^\/api\/recycle\/(preview|apply|settings)$/,async ctx=>
      recycleAction(ctx,ctx.params[0],parseJsonBody(await readBody(ctx.req,65536)))],
    ["GET", /^\/api\/offline\/job$/, ctx => {
      if (!offline) throw fail("NOT_FOUND", "离线媒体库未启用");
      return ctx.json(200, offline.job(ctx.req.headers["x-auth-token"] ? requireUser(ctx).id : 0, ctx.q.get("id")));
    }],
    ["POST", /^\/api\/offline\/([a-z]+)$/, async ctx => {
      if (!offline) throw fail("NOT_FOUND", "离线媒体库未启用");
      const body=parseJsonBody(await readBody(ctx.req));
      const user=ctx.req.headers["x-auth-token"]?requireUser(ctx):null;
      if(access&&ctx.params[0]==='unlist')return ctx.json(200,family.library.unlist(user.id,body.source,body.seriesId||body.id));
      if(family?.limited(user?.id||0)&&!family.episode(user?.id||0,body))
        throw fail('PROTECTED','该分集不可见');
      if(ctx.params[0]==='versionpolicy'&&!family?.enabled()&&ctx.req.headers['x-owner-token']&&!fileAuthority(ctx,user)(true))
        rateLimit(ctx.req);
      if(ctx.params[0]==='episodenfopolicy'&&!family?.enabled()&&ctx.req.headers['x-owner-token']&&!fileAuthority(ctx,user)(true))
        rateLimit(ctx.req);
      const guard=user&&playSessions?write=>playSessions.local(user,body,write):null;
      return ctx.json(200, await offline.action(user?.id||0,ctx.params[0],body,
        ['audit','episodenforetry'].includes(ctx.params[0])?ratings().has:k=>recommend?.hasMatureKey?.(k),guard,fileAuthority(ctx,user)));
    }],
    ["GET", /^\/api\/offline\/external\/([a-f0-9]{32})\/preview\.jpg$/, async ctx => {
      if (!offline || !token) throw fail("PROTECTED", "需要站点口令");
      return offline.serve(ctx.req,ctx.res,ctx.params[0],{file:"preview.jpg"});
    }],
    ["GET", /^\/api\/offline\/external\/([a-f0-9]{32})\/hls\/(?:info|(720|480|360)\/(index\.m3u8|\d{1,8}\.ts))$/, async ctx => {
      if (!offline || !token) throw fail("PROTECTED", "需要站点口令");
      const [ref,height,file]=ctx.params;
      return offline.serve(ctx.req,ctx.res,ref,localVariant(ctx,height,file));
    }],
    ["GET", /^\/api\/offline\/external\/([a-f0-9]{32})$/, ctx => {
      if (!offline || !token) throw fail("PROTECTED", "需要站点口令");
      return offline.serve(ctx.req, ctx.res, ctx.params[0]);
    }],
    ["POST", /^\/api\/downloads\/([A-Za-z0-9_-]{4,40})\/(pause|resume|hide|unhide)$/, async ({params, json}) => {
      if (!downloads) throw fail("NOT_FOUND", "下载功能未启用");
      const task=await downloads[params[1]](params[0]);
      if (task?.source && task.seriesId && task.replacement!=="revision" && ["pause","resume"].includes(params[1]))
        subscriptions?.retryStarted?.(task.source, task.seriesId);
      return json(200, task || {ok:true});
    }],

    ["GET", /^\/api\/downloads\/archive-migration\/status$/, async ({req,json})=>{
      if(!token||!access&&!tokenEquals(String(req.headers.authorization||""),token))throw fail("PROTECTED","迁移需要管理员权限");
      if(!downloads?.migrationStatus)throw fail("NOT_FOUND","档案迁移未启用");
      return json(200,downloads.migrationStatus());
    }],
    ["GET", /^\/api\/downloads\/archive-migration\/diagnose$/, async ({req,json,q})=>{
      if(!token||!access&&!tokenEquals(String(req.headers.authorization||""),token))throw fail("PROTECTED","迁移需要管理员权限");
      if(!downloads?.diagnoseLegacyMigration)throw fail("NOT_FOUND","档案迁移诊断未启用");
      const keys=[...q.keys()],source=q.get("source"),id=q.get("id");
      if(keys.length!==2||!keys.includes("source")||!keys.includes("id")||source!=="hongguo"||!(/^[1-9]\d{9,29}$/.test(id||"")))
        throw fail("BAD_INPUT","仅允许明确红果来源和剧目编号");
      return json(200,await downloads.diagnoseLegacyMigration(source,id));
    }],
    ["POST", /^\/api\/downloads\/archive-migration\/recover-unpublished$/, async ({req,json})=>{
      if(!token||!access&&!tokenEquals(String(req.headers.authorization||""),token))throw fail("PROTECTED","迁移需要管理员权限");
      if(!downloads?.recoverUnpublishedMigration)throw fail("NOT_FOUND","档案迁移恢复未启用");
      const body=parseJsonBody(await readBody(req)),keys=["source","id","revision"];
      if(!body||typeof body!=="object"||Array.isArray(body)||Object.keys(body).length!==keys.length||keys.some(k=>!Object.hasOwn(body,k))||
          body.source!=="hongguo"||typeof body.id!=="string"||!(/^[1-9]\d{9,29}$/.test(body.id))||
          typeof body.revision!=="string"||!(/^[a-f0-9]{64}$/.test(body.revision)))
        throw fail("BAD_INPUT","仅允许明确红果剧目及最新恢复诊断编号");
      return json(200,await downloads.recoverUnpublishedMigration(body.source,body.id,body.revision));
    }],
    ["POST", /^\/api\/downloads\/archive-migration\/v2\/(preview|apply)$/, async ({req,json,params})=>{
      if(!token||!access&&!tokenEquals(String(req.headers.authorization||""),token))throw fail("PROTECTED","迁移需要管理员权限");
      const body=parseJsonBody(await readBody(req)),apply=params[0]==="apply";
      const hash=s=>typeof s==="string"&&/^[a-f0-9]{64}$/.test(s);
      const keys=apply?["source","id","revision"]:["source","id",...(body?.proof?["proof"]:[])];
      if(!body||typeof body!=="object"||Object.keys(body).length!==keys.length||keys.some(k=>!Object.hasOwn(body,k))||
        body.source!=="hongguo"||typeof body.id!=="string"||!/^[1-9]\d{9,29}$/.test(body.id)||
        (apply&&!hash(body.revision))||(body.proof&&(!hash(body.proof.owner)||!hash(body.proof.marker)||Object.keys(body.proof).length!==2)))
        throw fail("BAD_INPUT","仅允许核对指定红果单季");
      return json(200,apply?await downloads.applyArchiveV2(body.source,body.id,body.revision):
        await downloads.previewArchiveV2(body.source,body.id,body.proof));
    }],
    ["POST", /^\/api\/downloads\/archive-migration\/(preview|apply|cancel)$/, async ({req,json,params})=>{
      if(!token||!access&&!tokenEquals(String(req.headers.authorization||""),token))throw fail("PROTECTED","迁移需要管理员权限");
      if(!downloads?.previewLegacyMigration||!downloads.applyLegacyMigration)throw fail("NOT_FOUND","档案迁移未启用");
      const body=parseJsonBody(await readBody(req)),confirm=params[0]!=="preview";
      const keys=confirm?["source","id","revision"]:["source","id"];
      if(!body||typeof body!=="object"||Array.isArray(body)||Object.keys(body).length!==keys.length||
          keys.some(k=>!Object.hasOwn(body,k))||typeof body.source!=="string"||typeof body.id!=="string"||
          (confirm&&(typeof body.revision!=="string"||!(/^[a-f0-9]{64}$/.test(body.revision)))))
        throw fail("BAD_INPUT","仅允许明确来源、剧目及已核对的迁移预览编号");
      const result=params[0]==="apply"?await downloads.applyLegacyMigration(body.source,body.id,body.revision):
        params[0]==="cancel"?downloads.cancelLegacyMigration(body.source,body.id,body.revision):
          await downloads.previewLegacyMigration(body.source,body.id);
      return json(200,result);
    }],
    ["GET", /^\/api\/downloads$/, async ctx => {
      if (!downloads) throw fail("NOT_FOUND", "下载功能未启用");
      const view=ctx.q.get("view");
      const aggregate=view==="tasks"&&ctx.q.get("aggregate")==="1";
      // 显式分级的客户端读本地已有证据；不更新索引，不访问平台。
      const scope=aggregate||ctx.req.permit||ctx.req.localPermit||ctx.q.has("adult") ? downloadScope(ctx.q,ctx.req) : null;
      if((view==="tasks" || view==="hidden") && downloads.downloadSummary){
        const uid=ctx.req.headers["x-auth-token"]?requireUser(ctx).id:0;
        const result=await downloads.downloadSummary(ctx.q.get("since"),view==="hidden",scope,offline?.factsRevision?.(uid),aggregate);
        if(!result.tasks)return sendLibraryJson(ctx,result);
        const data={...result,tasks:taskRows(ctx.req,await withLocalFacts(ctx,result.tasks,uid))};
        if(aggregate&&ctx.q.get('patch')==='1')
          return sendLibraryJson(ctx,taskChanges(uid,scope.allow,ctx.q.get('since'),data));
        return sendLibraryJson(ctx,data);
      }
      if(view==="groups" && downloads.downloadGroups){
        const data=await downloads.downloadGroups(scope);
        return sendLibraryJson(ctx,{...data,tasks:taskRows(ctx.req,data.tasks)});
      }
      const result=await (downloads.verifiedTasks?downloads.verifiedTasks():downloads.list());
      const tasks=taskRows(ctx.req,filterRows(ctx.req,result.tasks));
      return ctx.json(200,ctx.req.permit?{tasks}:{...result,tasks});
    }],
    ["GET", /^\/api\/downloads\/([A-Za-z0-9_-]{4,40})\/timeline$/, async ctx=>{
      if(!downloads?.taskTimeline)throw fail("NOT_FOUND","下载时间线未启用");
      if(ctx.req.headers["x-auth-token"])requireUser(ctx);
      return sendLibraryJson(ctx,await downloads.taskTimeline(ctx.params[0],downloadScope(ctx.q,ctx.req)));
    }],
    ["POST", /^\/api\/downloads\/storage-budget$/, async ({req,json})=>{
      if(!downloads?.storageBudget)throw fail("NOT_FOUND","空间估算未启用");
      return json(200,await downloads.storageBudget(parseJsonBody(await readBody(req))));
    }],
    ["POST", /^\/api\/downloads$/, async ctx => {
      const {req,json}=ctx;
      if (!downloads) throw fail("NOT_FOUND", "下载功能未启用");
      const body = parseJsonBody(await readBody(req));
      const create=()=>downloads.create({ ...body, subscription: false, shouldRun: undefined, stillAuthorized: undefined, onAuthorizationEnd: undefined, subscriptionDetail: undefined });
      return json(201,access?await family.library.add(requireUser(ctx).id,String(body.source||'').trim(),String(body.id||body.seriesId||'').trim(),create):await create());
    }],
    ["GET", /^\/api\/downloads\/order$/, async ({q,json}) => {
      if (!downloads || !token) throw fail("PROTECTED","需要管理权限");
      return json(200, await downloads.reviewOrder(q.get("source"), q.get("id")));
    }],
    ["POST", /^\/api\/downloads\/order$/, async ({req,json}) => {
      if (!downloads || !token) throw fail("PROTECTED","需要管理权限");
      const {source,id,revision} = parseJsonBody(await readBody(req)) || {};
      if (typeof revision !== "string" || !/^[a-f0-9]{64}$/.test(revision))
        throw fail("BAD_INPUT","请重新预览并确认分集调整");
      const guard=()=>{
        req.checkCurrent?.();
        if(access&&!family.library.exclusive(req.localUid,source,id))throw fail('PROTECTED','多人共用或未加入个人片库，无法调整文件');
      };
      guard();
      return json(200, await downloads.reviewOrder(source,id,revision,guard));
    }],
    ["GET", /^\/api\/downloads\/local$/, async ({req,q,json}) => {
      if (!downloads) throw fail("NOT_FOUND", "下载功能未启用");
      if(req.localPermit&&!req.localPermit(q.get('source'),q.get('id')))return json(200,{source:q.get('source'),id:q.get('id'),items:[],active:false});
      return json(200, await downloads.localEpisodes(q.get("source"), q.get("id")));
    }],
    // 站点口令保护的片单，不能通过第三方 JS 接口读写。
    ["GET", /^\/api\/downloads\/linked-media$/, async ({ q, json }) => {
      if (!token || !sources.linkedMedia) throw fail("PROTECTED", "请先设置站点口令");
      if (sources.disabledIds?.has(q.get("source"))) throw fail("NOT_FOUND", "来源已停用");
      return json(200, { episodes: await sources.linkedMedia.read(q.get("source"), q.get("id")) });
    }],
    ["POST", /^\/api\/downloads\/linked-media$/, async ({ req, json }) => {
      if (!token || !sources.linkedMedia) throw fail("PROTECTED", "请先设置站点口令");
      const { source, id, episodes } = parseJsonBody(await readBody(req));
      if (sources.disabledIds?.has(source)) throw fail("NOT_FOUND", "来源已停用");
      const saved = await sources.linkedMedia.save(source, id, episodes);
      return json(200, { ok: true, count: saved.length });
    }],
    // 保存目录设置必须排在 /:id 之前，否则 "settings" 会被当成任务 id。
    ["GET", /^\/api\/downloads\/storage-status$/, async ctx=>{
      if(!access?.primary(requireUser(ctx).id))throw fail("PROTECTED","仅主管理员可查看存储空间");
      if(!downloads?.storageStatus)throw fail("NOT_FOUND","未启用存储空间检查");
      const report=await downloads.storageStatus();
      if(!access.primary(requireUser(ctx).id))throw fail("PROTECTED","请重新登录");
      return ctx.json(200,report);
    }],
    ["GET", /^\/api\/downloads\/settings$/, async ({ json }) => {
      if (!downloads) throw fail("NOT_FOUND", "下载功能未启用");
      return json(200, downloads.getSettings());
    }],
    ["POST", /^\/api\/downloads\/settings$/, async ({ req, json }) => {
      if (!downloads) throw fail("NOT_FOUND", "下载功能未启用");
      const body=parseJsonBody(await readBody(req));
      // 个人会话、Cookie、查询参数或同网 IP 都不是授权后台自动改名的管理口令。
      const enabling=body?.library?.autoRepairOrder===true&&!downloads.getSettings().library.autoRepairOrder;
      const autoOrderAuthorized=access?enabling&&access.verify(access.auth(req.headers['x-auth-token']),body.adminPassword)
        :!!token&&tokenEquals(String(req.headers.authorization||""),token);
      if(access)delete body.adminPassword;
      if (body?.library?.autoRepairOrder===true && !downloads.getSettings().library.autoRepairOrder &&
          !autoOrderAuthorized){
        rateLimit(req);
        if(access)throw fail('PROTECTED','请输入正确的当前管理员密码');
      }
      return json(200, await downloads.setSettings(body,{autoOrderAuthorized}));
    }],
    ["POST", /^\/api\/downloads\/([A-Za-z0-9_-]{4,40})\/organize$/, async ({ req, json, params }) => {
      if (!downloads) throw fail("NOT_FOUND", "下载功能未启用");
      return json(200, await downloads.organize(params[0], parseJsonBody(await readBody(req))));
    }],
    ["POST", /^\/api\/downloads\/([A-Za-z0-9_-]{4,40})\/metadata-retry$/, async ({ json, params }) => {
      if (!downloads) throw fail("NOT_FOUND", "下载功能未启用");
      return json(200, await downloads.retryMetadata(params[0]));
    }],
    ["POST", /^\/api\/downloads\/([A-Za-z0-9_-]{4,40})\/metadata$/, async ({ json, params }) => {
      if (!downloads) throw fail("NOT_FOUND", "下载功能未启用");
      return json(200, await downloads.refreshMetadata(params[0]));
    }],
    // 与原画共用同一套任务、稳定分集号和文件身份校验，不接受客户端传入文件路径。
    ["GET", /^\/api\/downloads\/([A-Za-z0-9_-]{4,40})\/(?:episodes\/(\d+)|file)\/preview\.jpg$/, async ctx => {
      if (!downloads) throw fail("NOT_FOUND", "下载功能未启用");
      const [id,index]=ctx.params;
      return downloads.serveFile(ctx.req,ctx.res,id,index??"merged",{file:"preview.jpg"});
    }],
    ["GET", /^\/api\/downloads\/([A-Za-z0-9_-]{4,40})\/(?:episodes\/(\d+)|file)\/hls\/(?:info|(720|480|360)\/(index\.m3u8|\d{1,8}\.ts))$/, async ctx => {
      if (!downloads) throw fail("NOT_FOUND", "下载功能未启用");
      const [id,index,height,file]=ctx.params;
      return downloads.serveFile(ctx.req,ctx.res,id,index??"merged",localVariant(ctx,height,file));
    }],
    // 文件路由必须排在 /:id 之前（否则 "file"/"episodes" 会被当成任务 id）。
    ["GET", /^\/api\/downloads\/([A-Za-z0-9_-]{4,40})\/episodes\/(\d+)$/, async ({ req, res, params }) => {
      if (!downloads) throw fail("NOT_FOUND", "下载功能未启用");
      return downloads.serveFile(req, res, params[0], params[1]);
    }],
    ["GET", /^\/api\/downloads\/([A-Za-z0-9_-]{4,40})\/file$/, async ({ req, res, params }) => {
      if (!downloads) throw fail("NOT_FOUND", "下载功能未启用");
      return downloads.serveFile(req, res, params[0], "merged");
    }],
    ["GET", /^\/api\/downloads\/([A-Za-z0-9_-]{4,40})$/, async ctx => {
      const {req,q,json,params}=ctx;
      if (!downloads) throw fail("NOT_FOUND", "下载功能未启用");
      if(q.get('view')==='episodenfo'){
        if(!offline?.episodeNfoStatus)throw fail('NOT_FOUND','离线媒体库未启用');
        const user=req.headers['x-auth-token']?requireUser(ctx):null;
        const scope={...downloadScope(q,req),known:ratings().has};
        return sendLibraryJson(ctx,await offline.episodeNfoStatus(params[0],scope,fileAuthority(ctx,user)));
      }
      return json(200, await (downloads.verifiedTasks ? downloads.verifiedTasks(params[0]) : downloads.get(params[0])));
    }],
    ["POST", /^\/api\/downloads\/([A-Za-z0-9_-]{4,40})\/move$/, async ({ req, json, params }) => {
      if (!downloads) throw fail("NOT_FOUND", "下载功能未启用");
      const body = parseJsonBody(await readBody(req));
      const target=body.targetId&&(downloads.taskScope?.(body.targetId)??downloads.shelfTasks().find(t=>t.id===body.targetId));
      if(body.targetId&&(req.permit&&!req.permit(target?.source)||req.localPermit&&!req.localPermit(target?.source,target?.seriesId)))
        throw fail('PROTECTED','目标任务不可操作');
      return json(200, await downloads.move(params[0], { direction: body?.direction, targetId: body?.targetId }));
    }],
    ["POST", /^\/api\/downloads\/([A-Za-z0-9_-]{4,40})\/cancel$/, async ({ json, params }) => {
      if (!downloads) throw fail("NOT_FOUND", "下载功能未启用");
      const task=await downloads.cancel(params[0]);
      if (task?.source && task.seriesId && task.replacement!=="revision")subscriptions?.retryStarted?.(task.source, task.seriesId);
      return json(200,task);
    }],
    ["POST", /^\/api\/downloads\/([A-Za-z0-9_-]{4,40})\/retry$/, async ({ req, json, params }) => {
      if (!downloads) throw fail("NOT_FOUND", "下载功能未启用");
      const task = await downloads.retry(params[0], parseJsonBody(await readBody(req)));
      if (task.subscription) subscriptions?.retryStarted?.(task.source, task.seriesId);
      return json(200, task);
    }],
    ["DELETE", /^\/api\/downloads\/([A-Za-z0-9_-]{4,40})$/, async ({ json, params }) => {
      if (!downloads) throw fail("NOT_FOUND", "下载功能未启用");
      return json(200, await downloads.remove(params[0]));
    }],

    // ---- 媒体 ----
    ["GET", /^\/api\/media(?:\.(?:ts|m4s|mp4|aac|mp3|vtt))?$/, async ({ req, res, q }) => {
      const target = q.get("u");
      if (!target) throw fail("BAD_INPUT", "缺少 u");
      const options = { url: target, strictImage: q.get("poster") === "1", sessionId: q.get("hj"), referer: q.get("r") || "", ua: q.get("ua") || "" };
      // 仅公开、无会话、无自定义头的完整海报。保留查询串，避免裁剪规格或签名不同的图串用。
      if (options.strictImage && !options.sessionId && !options.referer && !options.ua)
        return publicImage(req,res,target,false,undefined,q);
      await proxyMedia(req, res, options);
    }],
    ["GET", /^\/api\/huolong\/([a-f0-9-]{36})\/(\d{1,7})\.ts$/, async ({ req, res, params }) => {
      const runtime = sources.get("huolong")?.type === "native" && sources.runtime("huolong");
      if (!runtime) throw fail("NOT_FOUND","火龙未启用");
      return serveCompatibleSegment(req,res,runtime.segment(params[0],Number(params[1])));
    }],
    ["GET", /^\/api\/huolong\/([a-f0-9-]{36})\/index\.m3u8$/, async ({ req, res, q, params }) => {
      const runtime = sources.get("huolong")?.type === "native" && sources.runtime("huolong");
      if (!runtime) throw fail("NOT_FOUND","火龙未启用");
      const text = runtime.playlist(params[0],requiresToken()||req.workerMedia ? q.get("at") || q.get("token") : "");
      res.writeHead(200,{"content-type":"application/vnd.apple.mpegurl; charset=utf-8","cache-control":"no-store"});
      res.end(text);
    }],
    ["GET", /^\/api\/hls(?:\.m3u8)?$/, async ({ req, res, q }) => {
      const target = q.get("u");
      if (!target) throw fail("BAD_INPUT", "缺少 u");
      // st 是「源自己在上游地址里声明的 token」，会原样带给上游 CDN；
      // at 是本站访问口令，只出现在重写后的本站地址上（上游地址整体作为 u 参数编码，
      // 口令不会进入上游请求），用于让 hls.js 后续的分片/子清单请求也能通过鉴权。
      await proxyHls(req, res, {
        url: target, sessionId: q.get("hj"),
        referer: q.get("r") || "",
        token: q.get("st") || "",
        auth: requiresToken()||req.workerMedia ? q.get("at") || q.get("token") || "" : "",
        ua: q.get("ua") || "",
      });
    }],

    // ---- 内置红果：服务端解密流 ----
    ["GET", /^\/api\/stream\/(\d{1,30}|v1_[A-Za-z0-9_-]{20,40})$/, async ({ req, res, params, q }) => {
      return serveStream(req, res, params[0], q.get("q") || "auto", q.get("vvc") === "1");
    }],

    // ---- 内置红果：VVC 档位的服务端 HLS 转码（可拖动进度）----
    // 清单里写的是绝对路径分片地址；带访问口令的部署要把 at 一路带到分片请求上，
    // 否则 hls.js 请求分片时没有口令，全部 401。
    ["GET", /^\/api\/tc\/(\d{1,30})\/([^/]+)\/index\.m3u8$/, async ({ req, res, params, url }) => {
      const at = (requiresToken()||req.workerMedia) && url.searchParams.get("at");
      await serveTranscodePlaylist({
        provider,
        epId: params[0],
        quality: decode(params[1]),
        req,
        res,
        logger: (entry) => console.log(JSON.stringify(entry)),
        authSuffix: at ? "?at=" + encodeURIComponent(at) : "",
        cache: episodeCache,
      });
    }],
    ["GET", /^\/api\/tc\/(\d{1,30})\/([^/]+)\/([^/]+)$/, async ({ req, res, params }) => {
      await serveTranscodeFile({
        epId: params[0],
        quality: decode(params[1]),
        file: decode(params[2]),
        req,
        res,
        logger: (entry) => console.log(JSON.stringify(entry)),
      });
    }],
    // ---- 轻量热更新（OTA）----
    // 只有配置了 UPDATE_REPO / UPDATE_MANIFEST_URL 才有意义；未配置时除 status 外一律 503。
    ["GET", /^\/api\/update$/, ({ json }) => {
      if (!updater) throw fail("UPDATE_NOT_CONFIGURED", "当前版本不支持在线更新");
      return json(200, updater.status());
    }],
    ["POST", /^\/api\/update\/check$/, async ({ json }) => {
      if (!updater) throw fail("UPDATE_NOT_CONFIGURED", "当前版本不支持在线更新");
      return json(200, await updater.check({ force: true }));
    }],
    ["POST", /^\/api\/update\/apply$/, ({ json }) => {
      if (!updater) throw fail("UPDATE_NOT_CONFIGURED", "当前版本不支持在线更新");
      return json(202, updater.startApply());
    }],
    ["POST", /^\/api\/update\/upload$/, async ({ req, json }) => {
      if (!updater || typeof updater.startUploadedApply !== "function") throw fail("UPDATE_NOT_CONFIGURED", "当前版本不支持上传更新包");
      const raw = await readRawBody(req, MAX_MANIFEST_BYTES + MAX_ARCHIVE_BYTES + 1024 * 1024);
      let form;
      try { form = await new Response(raw, { headers: { "content-type": String(req.headers["content-type"] || "") } }).formData(); }
      catch { throw fail("BAD_INPUT", "上传内容不是有效的 multipart/form-data"); }
      const manifestPart = form.get("manifest");
      const archivePart = form.get("archive");
      const isFile = (part) => part && typeof part !== "string" && typeof part.arrayBuffer === "function" && Number.isFinite(part.size);
      if (!isFile(manifestPart) || !isFile(archivePart)) throw fail("BAD_INPUT", "请同时上传更新清单文件与补丁包文件");
      if (manifestPart.size === 0) throw fail("BAD_INPUT", "更新清单不能为空");
      if (manifestPart.size > MAX_MANIFEST_BYTES) throw fail("TOO_BIG", "更新清单超过大小上限");
      if (archivePart.size === 0) throw fail("BAD_INPUT", "补丁包不能为空");
      if (archivePart.size > MAX_ARCHIVE_BYTES) throw fail("TOO_BIG", "补丁包超过大小上限");
      let manifest;
      try { manifest = JSON.parse(Buffer.from(await manifestPart.arrayBuffer()).toString("utf8").replace(/^\uFEFF/, "")); }
      catch { throw fail("UPDATE_BAD_MANIFEST", "更新清单不是合法 JSON"); }
      if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) throw fail("UPDATE_BAD_MANIFEST", "更新清单必须是 JSON 对象");
      // 只接受原始 tar.gz；清单签名/哈希与归档内容仍由 updater.startUploadedApply 校验。
      const archive = Buffer.from(await archivePart.arrayBuffer());
      return json(202, updater.startUploadedApply({ manifest, archive }));
    }],
    ["POST", /^\/api\/update\/settings$/, async ({ req, json }) => {
      if (!updater) throw fail("UPDATE_NOT_CONFIGURED", "当前版本不支持在线更新");
      return json(200, { ok: true, settings: updater.updateSettings(parseJsonBody(await readBody(req))) });
    }],
    ["POST", /^\/api\/update\/rollback$/, async ({ json }) => {
      if (!updater) throw fail("UPDATE_NOT_CONFIGURED", "当前版本不支持在线更新");
      return json(200, await updater.rollback());
    }],
    ["POST", /^\/api\/update\/factory-reset$/, async ({ req, json }) => {
      if (!updater) throw fail("UPDATE_NOT_CONFIGURED", "当前版本不支持在线更新");
      const body = parseJsonBody(await readBody(req));
      return json(200, await updater.restoreFactory(body.confirm));
    }],
  ];

  // 访问日志 key：已知 API 用路由表派生的稳定模板（如 /api/tc/:param1/:param2/:param3），
  // 未知 /api/* 与静态错误分别聚合，避免随机 pathname 无限造 key；原始 path 仍在日志 entry 中。
  // 只允许已签发的资源到达媒体处理器，不能用电视凭据访问原管理接口。
  const tvAttempts=new Map();
  const tv=television&&televisionRoutes({tv:television,users,offline,viewing,rate:req=>rateLimit(req,tvAttempts),library:sendLibraryJson,
    read:async req=>parseJsonBody(await readBody(req,131072)),
    route(ctx,url){
      for(const [method,pattern,handler] of routes){
        if(method!=='GET')continue;
        const match=pattern.exec(url.pathname);
        if(match)return handler({...ctx,tvAsset:true,url,q:url.searchParams,params:match.slice(1)});
      }
      throw fail('NOT_FOUND','电视资源已失效');
    }});
  const accessLogKey = createAccessLogKey(routes);

  async function dispatch(req, res) {
    const url = new URL(req.url || "/", "http://localhost");
    const json=(status,value)=>{
      if(status<400){req.checkCurrent?.();req.registerPosters?.(value);}
      return sendJson(res,status,value);
    };
    const ctx = { req, res, url, q: url.searchParams, json, params: [] };

    if(releaseReview?.held&&!releaseReview.allows(req.method,url.pathname))throw fail("BUSY","版本正在核验，请稍后重试");

    // 写接口做同源校验：浏览器对跨站 POST/PUT/DELETE 会带 Origin（旧客户端至少带 Referer
    // 或 Sec-Fetch-Site）。关闭站点口令后仍执行同源和请求类型校验。
    if (url.pathname.startsWith("/api/") && !["GET", "HEAD", "OPTIONS"].includes(req.method)) {
      if (url.pathname === "/api/update/upload") requireMultipartContentType(req);
      else requireJsonContentType(req);
      const host = String(req.headers.host || "");
      const origin = String(req.headers.origin || "");
      let originHost = "";
      if (origin) {
        try { originHost = new URL(origin).host; } catch { throw fail("BAD_INPUT", "Origin 无效"); }
        if (!host || originHost !== host) throw fail("PROTECTED", "跨站写请求已被拒绝");
      }
      const site = String(req.headers["sec-fetch-site"] || "").toLowerCase();
      if (site === "cross-site") throw fail("PROTECTED", "跨站写请求已被拒绝");
      const referer = String(req.headers.referer || "");
      if (!origin && referer) {
        try { if (new URL(referer).host !== host) throw fail("PROTECTED", "跨站写请求已被拒绝"); } catch (e) { if (e && e.code) throw e; }
      }
    }

    // 口令保护整站：数据接口与页面外壳都要口令，只有 /health（容器健康检查）和界面必需的
    // 静态资源（isPublicAsset：css/js/图标/字体/webmanifest）放行。
    // 未带口令的 GET 给一张登录页，而不是让陌生人拿到界面外壳再一路 401。
    // TOKEN_REQUIRED 是独立业务码：前端据此弹「访问口令」输入框（PWA 无地址栏，只能靠界面填）。
    // 页面文档导航额外接受前端同步的 cookie（见 ACCESS_COOKIE）；API 一律不认 cookie。
    const isPageRequest = !url.pathname.startsWith("/api/") && (req.method === "GET" || req.method === "HEAD");
    const tvOnly=tv&&url.pathname.startsWith('/api/')&&tv.special(req);
    if(tv&&(tvOnly||tv.publicEntry(url.pathname,req.method)))return tv.handle(ctx);
    const authed = tokenMatches(req, token, url) || (isPageRequest && pageCookieMatches(req, token));
    if (requiresToken() && url.pathname !== "/health" && !isPublicAsset(url.pathname) && !authed) {
      // 已经出示口令但不对：按 IP 限流，避免登录页被拿来暴力猜口令；没出示过的正常放行去拿登录页。
      if (url.searchParams.get("at") || url.searchParams.get("token") || req.headers.authorization || cookieToken(req)) rateLimit(req);
      if (url.pathname.startsWith("/api/") || !["GET", "HEAD"].includes(req.method)) {
        throw fail("TOKEN_REQUIRED", "服务访问口令不正确");
      }
      return sendLoginPage(req, res, url);
    }

    if(tv&&(url.pathname.startsWith('/api/tv/')||url.pathname==='/api/me/tv-accounts')){
      if(access){
        if(url.pathname.startsWith('/api/tv/asset/'))ctx.mediaLogin=family.mediaLogin(req);
        if(!access.auth(req.headers['x-auth-token']||ctx.mediaLogin))throw fail('UNAUTHORIZED','请先登录');
      }
      return tv.handle(ctx);
    }
    // 来源 IP 不是身份凭据。未设置访问口令时，管理写与 /api/metrics 一律拒绝；
    // 即使请求来自回环/私网、来自受信代理或伪造 X-Forwarded-For 也不能放行。
    if (!token && url.pathname.startsWith("/api/")) {
      const isWrite = !["GET", "HEAD"].includes(req.method) && isAdminWrite(url.pathname);
      const isSensitiveRead = url.pathname === "/api/metrics" ||
        (url.pathname==="/api/sources"&&url.searchParams.get("health")==="1") ||
        /^\/api\/sources\/[\w.-]+\/health$/.test(url.pathname) ||
        /^\/api\/downloads\/[A-Za-z0-9_-]+\/timeline$/.test(url.pathname);
      if (isWrite || isSensitiveRead) {
        throw fail("PROTECTED", "管理操作需要访问口令：请设置 TOKEN 环境变量后重试");
      }
    }

    // 下载器仅能从回环地址带本次进程随机凭据读取上游媒体，不能读取站点、账号或本地文件。
    const worker=!!access&&authed&&['127.0.0.1','::1','::ffff:127.0.0.1'].includes(req.socket.remoteAddress)&&
      ['GET','HEAD'].includes(req.method)&&/^\/api\/(?:media(?:\.|$)|hls(?:\.|$)|stream\/|huolong\/|tc\/)/.test(url.pathname);
    if(worker)req.workerMedia=true;
    if(family&&!worker&&url.pathname.startsWith('/api/')){
      web?.prepare(ctx);
      const inspect=()=>family.enabled()?family.inspect(ctx):null;
      if(family.library)await family.library.ready;
      const actor=inspect();
      if(viewing&&actor?.uid&&playbackPath(url,req.method))viewing.enforce(actor.uid);
      req.checkFamily=()=>{inspect();};
      if(web&&actor?.uid&&req.headers['x-auth-token'])web.bind(ctx,actor.uid);
      if(actor){
        // 全部图片、播放清单和分片均先检查本次票据。角色切换后不能从浏览器缓存重取。
        const writeHead=res.writeHead;
        res.writeHead=function(status,...args){
          const headers=args.at(-1);
          if(headers&&typeof headers==='object'){
            for(const k of Object.keys(headers))if(k.toLowerCase()==='cache-control')delete headers[k];
          }
          this.setHeader('Cache-Control','private, no-store');
          return writeHead.call(this,status,...args);
        };
        if(actor.data)return json(200,actor.data);
        if(actor.uid&&!['GET','HEAD'].includes(req.method)&&/^\/api\/(?:settings|backups|downloads|sources|offline)\b/.test(url.pathname)&&
          !['/api/offline/progress','/api/offline/shelf','/api/offline/postercheck'].includes(url.pathname)){
          const op=url.pathname.split('/').slice(2,4).filter(v=>/^[a-z-]+$/.test(v)).join('/');
          res.once('finish',()=>{if(res.statusCode<400)family.audit(actor.uid,op);});
        }
      }
    }
    if(downloads?.migrationStatus?.().frozen && !["GET","HEAD","OPTIONS"].includes(req.method) &&
        isAdminWrite(url.pathname))throw fail("PROTECTED","档案迁移索引待核，已暂停管理写入");
    let pathMatched = false;
    const allowed = new Set();
    for (const [method, pattern, handler] of routes) {
      const match = pattern.exec(url.pathname);
      if (!match) continue;
      pathMatched = true;
      if (method === "GET") {
        allowed.add("GET");
        allowed.add("HEAD");
      } else {
        allowed.add(method);
      }
      // HEAD 视作 GET（Node 会自动丢弃响应体）
      if (method !== req.method && !(method === "GET" && req.method === "HEAD")) continue;
      ctx.params = match.slice(1);
      if(maintenance&&!worker&&playbackPath(url,req.method)){
        // 海报和预览不能延长等待期。长连接未断开时保持占用，只为成功的播放读取保留缓冲期。
        playing++;
        res.once('close',()=>{
          playing--;
          if(res.headersSent&&res.statusCode<300)lastPlayback=Date.now();
        });
      }
      return handler(ctx);
    }
    if (pathMatched) throw badMethod(allowed);
    if (url.pathname.startsWith("/api/")) throw fail("NOT_FOUND", "接口不存在");
    if (!["GET", "HEAD"].includes(req.method)) throw badMethod(["GET", "HEAD"]);
    // 浏览器即使页面已声明 data: 图标仍会固定请求 /favicon.ico，这里用 PWA 图标兜底，避免每次刷新多一条 404。
    if (url.pathname === "/favicon.ico") return serveStatic(req, res, "/icons/icon-192.png");
    return serveStatic(req, res, url.pathname);
  }

  // 供 OTA 安全闸门判断「现在能不能自动重启」：有活跃解密流就不动。
  const server = http.createServer((req, res) => {
    const startedAt = Date.now();
    // 访问日志：只记 API 与失败的静态请求。一个页面几十个静态资源，全记会把日志刷爆，
    // 而 4xx/5xx 的静态请求（缺文件、路径拼错）恰恰是最需要看到的。
    res.on("finish", () => {
      let pathname = req.url || "/";
      try { pathname = new URL(pathname, "http://localhost").pathname; } catch { /* 非法 URL 原样记 */ }
      const isApi = pathname.startsWith("/api/");
      if (!isApi && res.statusCode < 400) return;
      if(pathname.startsWith('/api/tv/asset/'))pathname='/api/tv/asset/:ref';
      accessLog(accessLogKey(req.method, pathname, res.statusCode), {
        event: "access",
        method: req.method,
        path: pathname,
        status: res.statusCode,
        ms: Date.now() - startedAt,
      });
    });
    // 统一安全响应头（静态页、媒体、流也覆盖）。
    res.setHeader("x-content-type-options", "nosniff");
    res.setHeader("referrer-policy", "no-referrer");
    res.setHeader("x-frame-options", "DENY");
    if(maintenance?.closing)return sendJson(res,503,{error:'已进入恢复模式'});
    const write=maintenance&&!['GET','HEAD','OPTIONS'].includes(req.method);
    if(write)writing++;
    dispatch(req, res).finally(()=>{if(write)writing--;}).catch((error) => {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      if (!error || !error.code) {
        let failedPath = req.url || "/";
        try { failedPath = new URL(failedPath, "http://localhost").pathname; } catch { /* 非法 URL 原样记 */ }
        console.error(JSON.stringify({ event: "request_failed", path: failedPath, message: String((error && error.message) || error) }));
      }
      const code = (error && error.code) || "UPSTREAM_ERROR";
      sendJson(
        res,
        statusOf(code),
        { error: publicMessage(error), code },
        headersOf(code, error)
      );
    });
  });
  // 供 OTA 安全闸门判断「现在能不能自动重启」：有活跃解密流就不动。
  if (typeof serveStream.active === "function") server.activeStreams = serveStream.active;
  // 供 OTA 安全闸门统计「有没有下载任务在跑」。
  if (downloads) server.downloads = downloads;
  server.postersChanged = id => {
    posterGeneration++;
    posterRetries.delete(id);
    if (id==="hongguo") freshCovers.clear();
    sources.posterEpoch ??= new Map();
    sources.posterEpoch.set(id,Date.now());
  };
  server.followCheckBusy=followChecks.busy;
  server.stopFollowCheck=followChecks.close;
  server.once("close",followChecks.close);
  return server;
}
