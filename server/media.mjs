import { Readable } from "node:stream";
import { guestSession } from "./sources/huangju.mjs";
import { fail } from "./errors.mjs";
import { safeFetch } from "./net.mjs";
import { createUpstreamGuard, isRejectStatus, upstreamCooldown } from "./upstream-guard.mjs";

const UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

// 浏览器只连本站、服务端转发时，才有机会在上游连续 403/429/5xx 后主动停手。
// 按用途和 origin 分桶。播放分片与 HLS 清单共用保护，明确标记的海报单独计数。
const UPSTREAM = createUpstreamGuard({ name: "media" });

export function mediaGuardStats() {
  return UPSTREAM.stats();
}

function cleanUa(value) {
  return String(value || "").replace(/[\r\n]/g, "").trim().slice(0, 300);
}

function upstreamHeaders(referer, extra) {
  const headers = { "user-agent": UA, ...(extra || {}) };
  if (referer) {
    headers.referer = referer;
    try { headers.origin = new URL(referer).origin; } catch { /* referer 不是合法 URL 就不带 origin */ }
  }
  return headers;
}

// 浏览器习惯用开放式 Range（bytes=0-）要整段，但部分上游 CDN（如西饭的 dj.youlishipin.com）
// 对无上界的 Range 会直接挂起不响应，客户端等到超时变 502。这里统一归一化成有界块，
// 浏览器拿到 content-range 后会自然续发下一段，行为与整段响应一致。
const RANGE_CHUNK = 2 * 1024 * 1024;

function boundRange(value) {
  const m = /^bytes=(\d+)-(\d*)$/.exec(String(value || "").trim());
  if (!m || m[2]) return value;
  const start = Number(m[1]);
  if (!Number.isSafeInteger(start)) return value;
  return "bytes=" + start + "-" + (start + RANGE_CHUNK - 1);
}

// 图片代理失败时回内置占位图（200）而不是错误码：
// 海报上游 403经代理变成 502 后，浏览器里是整屏破图 + 控制台一片红；
// 回一张灰底占位图，用户看到的只是「这张海报没有」，页面其余部分照常。
const FALLBACK_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="240" height="320" viewBox="0 0 240 320">' +
  '<rect width="240" height="320" fill="#1b1b22"/>' +
  '<rect x="60" y="130" width="120" height="8" rx="4" fill="#33333d"/>' +
  '<rect x="80" y="152" width="80" height="8" rx="4" fill="#2a2a33"/>' +
  '<text x="120" y="196" font-family="sans-serif" font-size="16" fill="#4a4a57" text-anchor="middle">暂无海报</text>' +
  "</svg>";

const IMAGE_PATH = /\.(?:jpe?g|png|webp|gif|avif|bmp|ico)$/i;

// 只透传「确实是媒体」的 content-type。上游把错误页/登录页/JSON 当视频返回时，
// 原样透传 text/html 会让它在本站同源下被当页面执行（review S4），也把代理变成开放网页代理。
const MEDIA_TYPE =
  /^(?:video\/[a-z0-9.+-]+|audio\/[a-z0-9.+-]+|image\/(?:jpeg|png|webp|gif|avif|bmp|x-icon|vnd\.microsoft\.icon)|application\/(?:vnd\.apple\.mpegurl|x-mpegurl|octet-stream|mp4|dash\+xml)|text\/plain)$/i;
const ACTIVE_MEDIA_TYPE = /^(?:image\/svg\+xml|text\/html|application\/xhtml\+xml|text\/xml|application\/xml)/i;
const MEDIA_CSP = "default-src 'none'; script-src 'none'; object-src 'none'; base-uri 'none'; sandbox";

// 是不是图片请求：先看 Accept（<img> 会带 image/*），再看路径后缀（部分源用无后缀的图床地址）。
function wantsImage(req, url) {
  const accept = String(req.headers.accept || "");
  if (/image\//i.test(accept)) return true;
  try {
    return IMAGE_PATH.test(new URL(url).pathname);
  } catch {
    return false;
  }
}

function sendFallbackImage(res, reason) {
  const body = Buffer.from(FALLBACK_SVG);
  res.writeHead(200, {
    "content-type": "image/svg+xml; charset=utf-8",
    "content-security-policy": "default-src 'none'; script-src 'none'; object-src 'none'; sandbox",
    "content-length": body.length,
    // 短缓存：上游恢复后一分钟内就能换回真海报，不会一直占位。
    "cache-control": "public, max-age=60",
    "access-control-allow-origin": "*",
    "x-media-fallback": String(reason || "error").slice(0, 40),
  });
  res.end(body);
}

export function sendCachedPoster(res, { body, type }) {
  res.writeHead(200, {
    "content-type": type, "content-length": body.length, "x-poster-cache": "hit",
    "x-content-type-options": "nosniff", "referrer-policy": "no-referrer",
    "cache-control": "private, max-age=1800", "content-security-policy": MEDIA_CSP,
  });
  res.end(body);
}

// 旁路收集完整的原图，不拖住首字节。慢盘和超大响应仅跳过本次写缓存。
let collecting = 0;
function capturePoster(body, length, type, save) {
  const max = 8 * 1024 * 1024;
  if (collecting >= 4 || length > max) return;
  collecting++;
  let chunks = [], bytes = 0;
  body.on("data", chunk => {
    bytes += chunk.length;
    if (bytes > max) chunks = null;
    else chunks?.push(chunk);
  });
  body.once("end", () => {
    if (chunks && bytes && (!length || length === bytes)) void save(Buffer.concat(chunks, bytes), type);
  });
  body.once("close", () => { collecting--; });
}

// 透传 Range 的视频代理：浏览器只连本站，避免 CORS 与防盗链。
export async function proxyMedia(req, res, { url, referer, ua, sessionId, strictImage = false, savePoster = null, publicPoster = false, posterHeaders }) {
  const guest = guestSession(sessionId, url);
  const image = wantsImage(req, url);
  // 剧果访客会话只用于播放。同域图床报错不能阻断清单或分片。
  const poster = strictImage === true && !guest;
  const gate = UPSTREAM.acquire(url, poster ? "poster" : "proxy");
  if (gate.wait) throw upstreamCooldown(gate.wait, "媒体上游");
  // HEAD 必须也用 HEAD 打上游：否则上游返回的 body 没人消费，连接会一直挂到超时。
  const method = req.method === "HEAD" ? "HEAD" : "GET";
  const userAgent = cleanUa(ua);
  const headers = upstreamHeaders(referer, userAgent ? { "user-agent": userAgent } : null);
  if (poster && posterHeaders) Object.assign(headers,posterHeaders);
  if (req.headers.range) headers.range = boundRange(req.headers.range);

  let upstream;
  try {
    // safeFetch 对每次连接和每次重定向都做 DNS 校验，并把连接固定到已校验的地址。
    upstream = await safeFetch(url, {
      method,
      headers: guest ? { ...headers, cookie: guest.cookie } : headers,
      redirect: guest ? "manual" : "follow",
      timeoutMs: savePoster || publicPoster ? 6500 : 20000,
      ...(savePoster || publicPoster ? { allowPrivate: false } : {}),
      ...(poster && posterHeaders ? { strictGlobal:true } : {}),
      message: "不允许代理内网地址（如确需内网媒体服务器，设置 ALLOW_PRIVATE_MEDIA=1）",
    });
  } catch (error) {
    UPSTREAM.transient(gate);
    if (error && error.code === "BAD_URL") throw error;
    // 图片请求连不上上游时回占位图，别让整排海报因为一个图床挂掉而全红。
    if (image && !strictImage) return sendFallbackImage(res, "error");
    throw fail(error && error.code === "TIMEOUT" ? "TIMEOUT" : "UPSTREAM", "媒体上游请求失败");
  }

  // 播放请求可透传 416，其余 4xx/5xx 按代理失败处理。
  if (!upstream.ok && (poster || upstream.status !== 416)) {
    try { upstream.discard(); } catch {}
    if (isRejectStatus(upstream.status)) UPSTREAM.reject(gate, "媒体上游 HTTP " + upstream.status);
    else UPSTREAM.transient(gate);
    if (image && !strictImage) return sendFallbackImage(res, "http-" + upstream.status);
    throw fail("UPSTREAM", "媒体上游返回 HTTP " + upstream.status);
  }
  const upstreamType = String(upstream.headers.get("content-type") || "").split(";")[0].trim();
  const isMedia = MEDIA_TYPE.test(upstreamType);
  if (poster && !(isMedia && /^image\//i.test(upstreamType))) {
    upstream.discard();
    UPSTREAM.transient(gate);
    throw fail("UPSTREAM", "海报上游未返回受支持的图片");
  }
  UPSTREAM.success(gate);

  const out = {};
  for (const key of ["content-length", "accept-ranges", "content-range", "etag", "last-modified"]) {
    const value = upstream.headers.get(key);
    if (value) out[key] = value;
  }
  if (!out["accept-ranges"]) out["accept-ranges"] = "bytes";
  out["content-type"] = isMedia ? upstream.headers.get("content-type") : "application/octet-stream";
  out["cache-control"] = guest ? "private, no-store" : "public, max-age=1800";
  out["x-content-type-options"] = "nosniff";
  out["content-security-policy"] = MEDIA_CSP;
  if (ACTIVE_MEDIA_TYPE.test(upstreamType)) {
    // SVG/XML 是可执行文档，不能作为本站同源内容返回。
    out["content-type"] = "application/octet-stream";
    out["content-disposition"] = "attachment; filename=\"media.bin\"";
    delete out["access-control-allow-origin"];
  } else if (isMedia) out["access-control-allow-origin"] = "*";
  if (poster) {
    out["referrer-policy"] = "no-referrer";
    out["cache-control"] = "private, max-age=1800";
  }
  res.writeHead(upstream.status, out);
  if (req.method === "HEAD" || !upstream.body) return res.end();

  const body = Readable.fromWeb(upstream.body);
  if (poster && savePoster && upstream.status === 200 && !out["content-range"] &&
      !/\bno-store\b/i.test(upstream.headers.get("cache-control") || "")) {
    capturePoster(body, Number(out["content-length"]), upstreamType, savePoster);
  }
  // 上游只回了响应头却不再吐数据时，20 秒空闲就断开，别让连接与播放槽位永久挂住。
  let idleTimer = null;
  const armIdle = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => body.destroy(new Error("媒体上游读取超时")), 20000);
    if (idleTimer.unref) idleTimer.unref();
  };
  armIdle();
  body.on("data", armIdle);
  body.on("end", () => { if (idleTimer) clearTimeout(idleTimer); });
  body.on("error", () => { if (idleTimer) clearTimeout(idleTimer); res.destroy(); });
  res.on("close", () => { if (idleTimer) clearTimeout(idleTimer); body.destroy(); });
  body.pipe(res);
}

// HLS 清单重写：把分片与子清单全部改成本站代理地址。
// 重写出来的本站地址要带上两类凭据，浏览器媒体请求都带不了自定义头：
//   token(st) —— 源自己在上游地址里声明的 token，原样转发给上游；
//   auth(at)  —— 本站访问口令，只出现在本站地址上，用于后续分片请求的鉴权。
//
// 判定子清单不能只看 URL 里有没有 "m3u8"：EXT-X-KEY 的 URI 是密钥、EXT-X-MAP 的 URI 是 init 段，
// 即使地址里带 m3u8 字样也必须当媒体代理。这里按标签语义分三类：
//   manifest —— EXT-X-STREAM-INF 的下一行，一定是子清单
//   media    —— 密钥 / init 段 / fMP4 part / preload hint，一定是二进制
//   auto     —— 其它（EXT-X-MEDIA、I-FRAME-STREAM-INF 等），按路径后缀判断
const MEDIA_URI_TAGS = /^#EXT-X-(?:KEY|SESSION-KEY|MAP|PART|PRELOAD-HINT):/i;

function classifyManifest(abs, hint) {
  if (hint === "manifest") return true;
  if (hint === "media") return false;
  try {
    return /\.m3u8?$/i.test(new URL(abs).pathname);
  } catch {
    return false;
  }
}

// FFmpeg 从路径判断 HLS 分片格式，不会从查询参数 u 中读取扩展名。
// 只保留已知媒体扩展名，仍由同一代理校验目标与请求权限。
export function hlsProxyPath(abs, hint) {
  if (classifyManifest(abs, hint)) return "/api/hls.m3u8";
  const ext = /\.(ts|m4s|mp4|aac|mp3|vtt)$/i.exec(new URL(abs).pathname);
  return "/api/media" + (ext ? ext[0].toLowerCase() : "");
}

export async function proxyHls(req, res, { url, referer, token, ua, auth = "", sessionId }) {
  const guest = guestSession(sessionId, url);
  const userAgent = cleanUa(ua);
  const gate = UPSTREAM.acquire(url, "proxy");
  if (gate.wait) throw upstreamCooldown(gate.wait, "媒体上游");
  let upstream;
  try {
    upstream = await safeFetch(url, {
      headers: upstreamHeaders(referer, guest ? { cookie: guest.cookie } : userAgent ? { "user-agent": userAgent } : null),
      redirect: guest ? "manual" : "follow",
      timeoutMs: 15000,
      message: "不允许代理内网地址（如确需内网媒体服务器，设置 ALLOW_PRIVATE_MEDIA=1）",
    });
  } catch (error) {
    UPSTREAM.transient(gate);
    if (error && error.code === "BAD_URL") throw error;
    throw fail(error && error.code === "TIMEOUT" ? "TIMEOUT" : "UPSTREAM", "清单拉取失败");
  }
  if (!upstream.ok) {
    upstream.discard();
    if (isRejectStatus(upstream.status)) UPSTREAM.reject(gate, "清单上游 HTTP " + upstream.status);
    else UPSTREAM.transient(gate);
    throw fail("UPSTREAM", "清单拉取失败: HTTP " + upstream.status);
  }

  const base = upstream.url || url;
  let text;
  try {
    text = await upstream.text();
  } catch (error) {
    UPSTREAM.transient(gate);
    throw fail("UPSTREAM", "清单读取失败");
  }
  // 上游把错误页（HTML/JSON）当清单返回时直接报错，别重写后喂给播放器。
  if (!/^\uFEFF?\s*#EXTM3U/.test(text)) {
    UPSTREAM.reject(gate, "上游返回的不是 HLS 清单");
    throw fail("UPSTREAM", "上游返回的不是 HLS 清单");
  }
  UPSTREAM.success(gate);

  // auth 是本站的访问口令（at），只写回本站代理地址，不会进入上游 target（u 是编码后的整条上游地址）。
  const suffix =
    (guest ? "&hj=" + encodeURIComponent(sessionId) : "") +
    (referer ? "&r=" + encodeURIComponent(referer) : "") +
    (token ? "&st=" + encodeURIComponent(token) : "") +
    (auth ? "&at=" + encodeURIComponent(auth) : "") +
    (userAgent ? "&ua=" + encodeURIComponent(userAgent) : "");
  const rewrite = (raw, hint) => {
    let abs;
    try {
      abs = new URL(raw, base).toString();
    } catch {
      return raw;
    }
    if (guest) guest.allowChild(abs);
    return hlsProxyPath(abs, hint) + "?u=" + encodeURIComponent(abs) + suffix;
  };

  let expectVariant = false;
  const rewritten = text
    .split(/\r\n|\n|\r/)
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return line;
      if (trimmed.startsWith("#")) {
        // 变体清单的 URI 在 EXT-X-STREAM-INF 的下一行，这里只做标记。
        expectVariant = /^#EXT-X-STREAM-INF:/i.test(trimmed);
        const hint = MEDIA_URI_TAGS.test(trimmed) ? "media" : "auto";
        if (trimmed.indexOf('URI="') === -1) return line;
        return line.replace(/URI="([^"]*)"/g, (_m, u) => 'URI="' + rewrite(u, hint) + '"');
      }
      const hint = expectVariant ? "manifest" : "auto";
      expectVariant = false;
      return rewrite(trimmed, hint);
    })
    .join("\n");

  res.writeHead(200, {
    "content-type": "application/vnd.apple.mpegurl; charset=utf-8",
    "cache-control": "no-store",
    "access-control-allow-origin": "*",
  });
  res.end(rewritten);
}
