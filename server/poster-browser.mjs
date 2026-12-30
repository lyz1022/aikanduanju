// 官网公开目录只有加载完成后才能显示海报。通过全新的浏览器上下文渲染，
// 不读取用户浏览器、Cookie 或网站内部状态，只使用同一剧目链接内已经显示的图片。
import { officialSites, validRoute } from "./sources/official-routes.mjs";
import { captureDefaults, thumbnailHost, validateCaptureRules } from "./sources/poster-capture-rules.mjs";
import { existsSync } from "node:fs";
import { fail } from "./errors.mjs";
import { toJpeg } from "./library-metadata.mjs";
import { safeFetch } from "./net.mjs";
import { readResponseLimited } from "./sources/runtime.mjs";

export const posterSites = officialSites;

export function pageUrl(source, path, site) {
  const origin = validRoute(source, site) ? site : posterSites[source];
  if (typeof origin !== "string" || typeof path !== "string" || path.length > 1024 ||
      !/^\/(?:[a-z0-9-]+\/)*$/i.test(path) && !/^\/search\/video\/(?:[\w.-]|%[\da-f]{2})+\/(?:\d+\/)?$/i.test(path)) return "";
  if (!/^\/(?:$|(?:ai-duanju|ai-manju|original|updates|tag|topic|topics|rankings|ranks|search)\/)/.test(path)) return "";
  const url = new URL(path, origin);
  return url.origin === origin && url.pathname === path ? url.href : "";
}

// 仅允许公开目录实际加载的图床。新旧域名并存，仍限制为图片文件和图片请求。
const posterOrigins = new Set(["https://pic.hfdqcn.cn", "https://new2.hfdqcn.cn",
  "https://pic.xafakw.cn", "https://new2.xafakw.cn"]);
const staticFiles = new Map(), scriptEpochs = new Map();
export function invalidatePosterScripts(source) {
  if (source !== "huangguo" && source !== "huangtao") return;
  scriptEpochs.set(source, (scriptEpochs.get(source) || 0) + 1);
  for (const key of staticFiles.keys()) if (key.startsWith(source + ":")) staticFiles.delete(key);
}
const DEFAULT_LIMIT = 3 * 1024 * 1024;
const ORIGINAL_LIMIT = 8 * 1024 * 1024;
// 官网只对已核实的原图开放更大响应。限制同时读取的大图，避免挤占压缩图与脚本的请求位置。
const originalsWaiting = [];
let originals = 0;
let running = 0;
const waiting = [];
async function limitedFile(url, referer, signal, strictGlobal, original, accept) {
  if (original) {
    if (originals >= 2) await new Promise(resolve => originalsWaiting.push(resolve));
    originals++;
  }
  if (running >= 8) await new Promise(resolve => waiting.push(resolve));
  running++;
  try {
    if (signal.aborted) throw new Error("session closed");
    return await requestFile(url, referer, signal, strictGlobal, original, accept);
  } finally {
    running--;
    waiting.shift()?.();
    if (original) {
      originals--;
      originalsWaiting.shift()?.();
    }
  }
}
let instance, timer, users = 0;
async function start() {
  const { chromium } = await import("playwright-core");
  const executablePath = [process.env.COVER_BROWSER_PATH,
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/chromium-headless-shell", "/usr/bin/chromium", "/usr/bin/google-chrome"
  ].find(p => p && existsSync(p));
  return chromium.launch({ executablePath, chromiumSandbox: true, headless: true,
    args: ["--mute-audio", "--disable-background-networking", "--host-resolver-rules=MAP * ~NOTFOUND",
      "--proxy-server=http://127.0.0.1:1", "--proxy-bypass-list=<-loopback>"],
    // 渲染进程不继承应用口令、代理配置和主服务的 NODE_OPTIONS。
    env: { PATH: process.env.PATH, HOME: process.env.TMPDIR || "/tmp",
      TMPDIR: process.env.TMPDIR || "/tmp", LANG: "zh_CN.UTF-8" },
    timeout: 12000 });
}

// 只返回固定文案，网络异常的原文可能带签名地址。
export function posterError(error) {
  const code = typeof error === "string" ? error : error?.code;
  if (code === "TOO_BIG") return fail(code, "海报文件或尺寸过大");
  if (code === "CODEC_UNSUPPORTED") return fail(code, "海报格式不兼容或内容损坏");
  if (code === "NOT_FOUND") return fail(code, "官网暂未提供对应海报");
  if (code === "BUSY") return fail(code, "封面加载繁忙");
  if (error?.name === "TimeoutError" || ["TIMEOUT","ETIMEDOUT","ECONNABORTED","UND_ERR_CONNECT_TIMEOUT","UND_ERR_HEADERS_TIMEOUT"].includes(code))
    return fail("TIMEOUT", "海报加载超时，请稍后重试");
  return fail("SOURCE_LOAD", "海报服务器连接失败，请稍后重试");
}

async function requestFile(url, referer, signal, strictGlobal = false, original = false, accept) {
  for (let n = 0; ; n++) {
    try {
      const res = await safeFetch(url, { redirect: "manual", allowPrivate: false, signal, strictGlobal,
        timeoutMs: 3800, headers: { ...(referer && {referer}), ...(accept && {accept}), "accept-encoding": "identity" } });
      if (!res.ok) {
        if (strictGlobal && res.body) await res.body.cancel().catch(()=>{});
        else res.discard();
        throw posterError([404,410].includes(res.status) ? "NOT_FOUND" : "SOURCE_LOAD");
      }
      const contentType = res.headers.get("content-type") || "application/octet-stream";
      // 已知非图片响应直接取消流，不下载其正文。
      if (strictGlobal && !dynamicPosterContentType(res.headers.get("content-type"))) {
        if (res.body) await res.body.cancel().catch(()=>{});
        throw posterError("CODEC_UNSUPPORTED");
      }
      const maxBytes = strictGlobal && original ? ORIGINAL_LIMIT : DEFAULT_LIMIT;
      const body = await readResponseLimited(res, { signal, maxBytes, timeoutMs: 3800 });
      return { body, contentType };
    } catch (e) {
      if (n || signal.aborted || !["ECONNRESET", "ETIMEDOUT", "TIMEOUT"].includes(e.code)) throw e;
    }
  }
}

// 动态候选绑定原始页面中的具体剧号与 URL，不受运行时脚本影响，不落盘。
const MAX_POSTER_ROWS = 96;
const MAX_POSTER_HOSTS = 4;
const IMAGE_PATH = /^\/(?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+\.(?:jpg|jpeg|webp|avif|png)$/i;

export function extractPosterCandidates({html, source, target, expectedTitle, poster}) {
  // 在独立无网络的 about:blank 中用 inert template 解析；从不执行页面代码，模板内容不挂载。
  const template = document.createElement("template");
  template.innerHTML = html;
  const rows = [];
  const tao = source === "huangtao";
  const attribute = poster?.attribute || "data-src";
  const selector = poster ? poster.links.map(name=>"a."+name).join(",") : tao ? "a.poster-link,a.rank-lead-art,a.rank-runner-art,a.rank-row-art" :
    "a.hg-drama-card__cover-link,a.hg-rank-item__cover";
  const pattern = tao ? /^\/drama\/([1-9]\d{0,19})\/$/ : /^\/video\/([1-9]\d{0,19})\/$/;
  for (const link of template.content.querySelectorAll(selector)) {
    const id = link.getAttribute("href")?.match(pattern)?.[1];
    if (tao && link.dataset.trackItemId && link.dataset.trackItemId !== id) continue;
    if (!id || link.closest("template,noscript,script,style")) continue;
    if (expectedTitle && target === id) {
      if (!link.closest("." + (poster?.results || "hg-search-results"))) continue;
      const titles = link.closest("." + (poster?.card || "hg-drama-card"))?.querySelectorAll("." + (poster?.title || "hg-drama-card__title"));
      if (titles?.length !== 1 || titles[0].textContent.trim() !== expectedTitle) return [];
    }
    const images = link.querySelectorAll("img[" + attribute + "]");
    if (images.length !== 1) continue;
    const raw = images[0].getAttribute(attribute);
    if (!raw) continue;
    rows.push([id, raw]);
    if (rows.length > 96) break;
  }
  return rows;
}

function parsePosterConfig(text) {
  if (typeof text !== "string" || text.length > 8192) return null;
  try {
    const json = /^\s*define\((\{[\s\S]*\})\);\s*$/.exec(text);
    if (!json) return null;
    const w = JSON.parse(json[1])?.webp;
    if (w?.enabled !== true || typeof w.base !== "string" ||
        !Array.isArray(w.hosts) || w.hosts.length > 16 ||
        w.hosts.some(h => typeof h !== "string" || h.length > 253)) return null;
    return { base:w.base, hosts:new Set(w.hosts) };
  } catch { return null; }
}

export function discoverPosterURLs(source, doc, rows, configText, candidates, rules) {
  const urls = new Set();
  // 两站的备用域名形状相同，不能将另一站的已知主站当作本平台目录。
  if (!validRoute(source,doc?.origin) || Object.entries(posterSites).some(([id,site])=>site===doc.origin && id!==source) ||
      pageUrl(source,doc.pathname,doc.origin) !== doc.href ||
      !Array.isArray(rows) || rows.length > MAX_POSTER_ROWS) return urls;
  const poster = rules === undefined ? captureDefaults(source) : validateCaptureRules(source, rules);
  const config = parsePosterConfig(configText), byId = new Map(), ambiguous = new Set(), hosts = new Map();
  for (const [id,raw] of rows) {
    if (!/^[1-9]\d{0,19}$/.test(id) || typeof raw !== "string" || raw.length > 1024) continue;
    const match = /^https:\/\/([a-z0-9.-]+)(\/[A-Za-z0-9_./-]+)(?:\?([a-zA-Z0-9_-]+)=[A-Za-z0-9._~-]{1,160})?$/.exec(raw);
    if (!match || !thumbnailHost(poster,match[1]) || (match[3] && match[3] !== poster.signature) ||
        !IMAGE_PATH.test(match[2]) ||
        match[2].split("/").some(p=>p==="." || p==="..")) continue;
    if (!URL.canParse(raw)) continue;
    const u = new URL(raw);
    if (u.href !== raw) continue;
    if (byId.has(id) && byId.get(id).href !== u.href) ambiguous.add(id);
    byId.set(id,u);
  }
  for (const [id,u] of byId) {
    if (ambiguous.has(id)) continue;
    if (!hosts.has(u.hostname)) hosts.set(u.hostname,[]);
    hosts.get(u.hostname).push([id,u]);
  }
  if (hosts.size > MAX_POSTER_HOSTS) return urls;
  for (const [host,images] of hosts) {
    // 单条搜索结果需同站配置交叉核实；多条独立 ID 可在配置不可用时回退原图。
    const base = "https://" + thumbnailHost(poster,host);
    const corroborated = config?.base === base && config.hosts.has(host);
    if (new Set(images.map(([,u]) => u.href)).size < 2 && !corroborated) continue;
    for (const [id,u] of images) {
      // 压缩图仅使用同站配置证实的成对域名与原始图片路径，不转带原图签名。
      const variants = [u.href];
      if (corroborated) variants.push(base + poster.thumbnailPath + u.pathname + poster.thumbnailSuffix);
      for (const href of variants) urls.add(href);
      candidates?.set(id, variants);
    }
  }
  return urls;
}

// 图床原图可为加密八位流，真实 HEAD 已证实 binary/octet-stream。
// 不以 MIME 代替解码验收：拒绝明显非图片响应，且始终仅缓存浏览器成功解码后的 JPEG。
function dynamicPosterContentType(value) {
  const t=String(value||"").split(";",1)[0].trim().toLowerCase();
  return /^(?:(?:application|binary)\/octet-stream|image\/(?:jpe?g|png|webp|avif))$/.test(t);
}
export function validDynamicPosterResponse(file, derived, original = false) {
  const body = file?.body, type = String(file?.contentType || "").split(";",1)[0].trim().toLowerCase();
  const maxBytes = original && !derived ? ORIGINAL_LIMIT : DEFAULT_LIMIT;
  if (!Buffer.isBuffer(body) || !body.length || body.length > maxBytes) return false;
  const octet = type === "application/octet-stream" || type === "binary/octet-stream";
  if (!dynamicPosterContentType(type)) return false;
  // 随机密文首字节可能碰巧是 '<' 或 '['；只拒绝可识别的明文错误页或 JSON，
  // 避免把未知合法加密格式武断地当作错误。
  const prefix = body.subarray(0,96).toString("utf8").replace(/^\uFEFF/,"").trimStart();
  if (/^<(?:!doctype\s+(?:html|svg)|html|head|body|script|svg|\?xml)\b/i.test(prefix) ||
      /^[{[]/.test(prefix) && /^[\x09\x0a\x0d\x20-\x7e]+$/.test(prefix)) return false;
  if (body.toString("ascii",4,8) === "ftyp" && !/^(?:avif|avis)$/.test(body.toString("ascii",8,12)) || body.toString("ascii",0,4) === "OggS" ||
      body.toString("ascii",0,4) === "RIFF" && body.toString("ascii",8,12) === "WAVE") return false;
  // 平台的 .webp 后缀也用于 PNG 和 JPEG。栅格类型仍须官网浏览器真实解码。
  if (derived && octet) return body.length >= 12 &&
    body.toString("ascii",0,4) === "RIFF" && body.toString("ascii",8,12) === "WEBP";
  return true;
}

// 浏览器不能自行联网。仅允许本次目录、同站静态资源和指定图床，通过现有公网地址校验。
export function allowedFile(url, type, doc, discovered) {
  if (url.username || url.password || url.hash || url.protocol !== "https:") return false;
  if (type === "document") return url.href === doc.href;
  if (url.origin === doc.origin) return (url.pathname.startsWith("/static/") || url.pathname === "/cdn-config.js") &&
    ["script", "stylesheet", "image", "fetch"].includes(type);
  return (discovered ? discovered.has(url.href) : posterOrigins.has(url.origin)) &&
    /\.(?:jpg|jpeg|webp|avif|png)$/i.test(url.pathname) &&
    ["image", "fetch", "xhr"].includes(type);
}

export async function render(browser, source, href, emit, request = limitedFile, problem = () => {}, target, expectedTitle,
    rules, externalSignal, fresh = false) {
  const poster = rules === undefined ? captureDefaults(source) : validateCaptureRules(source,rules);
  const doc = new URL(href);
  const scriptPrefix = source + ":" + (scriptEpochs.get(source) || 0) + ":";
  if (pageUrl(source,doc.pathname,doc.origin) !== href) throw posterError("NOT_FOUND");
  externalSignal?.throwIfAborted();
  const context = await browser.newContext({ serviceWorkers:"block", acceptDownloads:false,
    viewport:{width:1250, height:7200}, javaScriptEnabled:true });
  const controller = new AbortController();
  const { signal } = controller;
  const abort = () => { controller.abort(); context.close().catch(() => {}); };
  externalSignal?.addEventListener("abort",abort,{once:true});
  const limit = setTimeout(abort, 37000);
  try {
    externalSignal?.throwIfAborted();
    let count = 0;
    await context.routeWebSocket("**/*", ws => ws.close());
    let discovered = new Set(), documentFile, configFile;
    const candidates = new Map(), failures = new Map();
    const discover = source === "huangguo" || source === "huangtao";
    if (discover) {
      // 同一份字节先做静态发现，再交给渲染页。解析上下文本身无网络。
      documentFile = await request(doc.href, doc.origin + "/", signal);
      if (!/^text\/html(?:;|$)/i.test(documentFile.contentType)) throw posterError("CODEC_UNSUPPORTED");
      const parser = await context.newPage();
      let rows;
      try {
        await parser.route("**/*", route => route.abort());
        rows = await parser.evaluate(extractPosterCandidates, {source,target,expectedTitle,poster,html:documentFile.body.toString("utf8")});
      } finally { await parser.close(); }
      if (expectedTitle && rows.filter(([id])=>id===target).length !== 1) return;
      if (rows.length && rows.length <= MAX_POSTER_ROWS) {
        try {
          const file = await request(doc.origin + "/cdn-config.js", doc.origin + "/", signal);
          // 保留相同配置字节供渲染，不记录或持久化配置里的其他字段。
          if (file.body.length <= 8192) configFile = file;
        } catch {}
        discovered = discoverPosterURLs(source,doc,rows,configFile?.body.toString("utf8"),candidates,poster);
      }
      if (!candidates.size || (target && !candidates.has(target))) return;
    }
    const delivered = new Set(), pairs = new Map(), prefetched = new Map();
    for (const [id,[original,small]] of candidates) {
      if (!small || (target && id !== target)) continue;
      // 两条原图签名对应同一缩略图时，不代其中任何一方预取。
      pairs.set(small,pairs.has(small) && pairs.get(small) !== original ? null : original);
    }
    const accept = poster.accept === "modern" ? "image/avif,image/webp,image/jpeg,image/png" :
      poster.accept === "image" ? "image/*" : undefined;
    const getImage = async (url,original) => {
      const referer = poster.referer === "none" ? "" :
        (poster.referer === "image" ? new URL(url).origin : doc.origin) + "/";
      const file = await request(url, referer, signal, true, original, accept);
      if (!validDynamicPosterResponse(file,!original,original)) {
        throw posterError(file?.body?.length > (original ? ORIGINAL_LIMIT : DEFAULT_LIMIT) ? "TOO_BIG" : "CODEC_UNSUPPORTED");
      }
      return file;
    };
    await context.route("**/*", async route => {
      const req = route.request(), u = new URL(req.url());
      const deny = () => route.abort().catch(() => {});
      if (signal.aborted || req.method() !== "GET" || !allowedFile(u, req.resourceType(), doc, discovered)) return deny();
      const dynamic = discovered.has(u.href);
      // 独立补档只取这一季，普通目录仍复用同页所有已展示的海报。
      if (target && dynamic && !candidates.get(target)?.includes(u.href)) return deny();
      if (++count > 160) return deny();
      const raw = pairs.get(u.href), scriptKey = scriptPrefix + u.href;
      try {
        if (u.href === doc.href && documentFile) return await route.fulfill({ ...documentFile, headers: { "access-control-allow-origin": doc.origin } });
        if (discover && u.href === doc.origin + "/cdn-config.js") {
          if (!configFile) return deny();
          return await route.fulfill({ ...configFile, headers: { "access-control-allow-origin": doc.origin } });
        }
        if (dynamic) {
          // 站点脚本负责原图解码。原图可读时才让它走自己的原图分支，不能将密文冒充缩略图。
          if (raw && poster.priority === "original" && !failures.has(raw)) {
            try {
              const file = await getImage(raw,true);
              prefetched.set(raw,file);
              while (prefetched.size > 2) prefetched.delete(prefetched.keys().next().value);
              failures.set(u.href,"NOT_FOUND");
              return deny();
            } catch (error) { failures.set(raw, posterError(error).code); }
          }
          const file = prefetched.get(u.href) || await getImage(u.href,!pairs.has(u.href));
          prefetched.delete(u.href);
          failures.delete(u.href);
          delivered.add(u.href);
          return await route.fulfill({ ...file, headers: { "access-control-allow-origin": doc.origin } });
        }
        const shared = !fresh && ["script","stylesheet"].includes(req.resourceType());
        let pending = shared && staticFiles.get(scriptKey);
        if (!pending || pending.until < Date.now()) {
          pending = { until: Date.now() + 600000, file: request(u.href, doc.origin + "/", signal) };
          if (shared) {
            staticFiles.set(scriptKey, pending);
            while (staticFiles.size > 96) staticFiles.delete(staticFiles.keys().next().value);
          }
        }
        const file = await pending.file;
        await route.fulfill({ ...file, headers: { "access-control-allow-origin": doc.origin } });
      } catch (error) {
        if (dynamic) failures.set(u.href, posterError(error).code);
        if (!fresh) staticFiles.delete(scriptKey);
        await deny();
      }
    });
    const page = await context.newPage();
    context.on("page", other => { if (other !== page) other.close().catch(() => {}); });
    await page.goto(href, { waitUntil: "domcontentloaded", timeout: 20000 });
    const seen = new Set();
    const end = Date.now() + 23000;
    while (!signal.aborted && Date.now() < end) {
      const result = await page.evaluate(({done,target,source,expectedTitle,poster,urls}) => {
        const images = [], ids = new Set(), invalid = [];
        for (const img of document.images) {
          const link = img.closest('a[href^="/video/"], a[href^="/drama/"]');
          const match = link?.getAttribute("href")?.match(/^\/(drama|video)\/([1-9]\d{0,19})\/$/);
          if (!match || match[1] !== (source === "huangtao" ? "drama" : "video")) continue;
          const id = match[2];
          if ((target && target !== id) || !urls[id] || !img.clientWidth || !img.clientHeight || done.includes(id)) continue;
          if (!poster.links.some(name=>link.classList.contains(name))) continue;
          if (source === "huangtao" && link.dataset.trackItemId && link.dataset.trackItemId !== id) continue;
          if (expectedTitle && (!link.closest("." + poster.results) ||
              link.closest("." + poster.card)?.querySelector("." + poster.title)?.textContent.trim() !== expectedTitle)) continue;
          ids.add(id);
          if (!img.complete) continue;
          if (!img.currentSrc.startsWith("blob:" + location.origin + "/")) {
            if (!urls[id].includes(img.currentSrc)) continue;
            // 直出图片需匿名跨域模式才可进入画布，响应仅允许当前页面的来源。
            if (img.crossOrigin !== "anonymous") { img.crossOrigin = "anonymous"; continue; }
          }
          if (img.naturalWidth < 110 || img.naturalHeight < 140) {
            invalid.push([id,"CODEC_UNSUPPORTED"]);
            continue;
          }
          if (img.naturalWidth * img.naturalHeight > 24000000) {
            invalid.push([id,"TOO_BIG"]);
            continue;
          }
          const canvas = document.createElement("canvas");
          const ratio = Math.min(1, 480 / img.naturalWidth, 850 / img.naturalHeight);
          canvas.width = Math.round(img.naturalWidth * ratio);
          canvas.height = Math.round(img.naturalHeight * ratio);
          canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);
          images.push([id, canvas.toDataURL("image/jpeg", .88)]);
          if (images.length >= 8) break;
        }
        return { images, ids:[...ids], invalid };
      }, {done:[...seen],target,source,expectedTitle,poster,urls:Object.fromEntries(candidates)});
      for (const [id, data] of result.images) {
        if (!candidates.get(id)?.some(url=>delivered.has(url))) {
          seen.add(id);
          problem(id,"CODEC_UNSUPPORTED");
          continue;
        }
        if (!/^\d{1,20}$/.test(id) || !data.startsWith("data:image/jpeg;base64,") || data.length > 1024 * 1024) continue;
        const jpeg = Buffer.from(data.slice(23), "base64");
        if (jpeg[0] !== 255 || jpeg[1] !== 216 || jpeg[2] !== 255) continue;
        seen.add(id);
        emit(id, jpeg);
      }
      if (result.images.length) continue; // 每轮最多输出 8 张，先处理其余图片。
      const invalid = new Map(result.invalid);
      for (const id of result.ids) {
        // 压缩图失败时官网脚本会自动取原图。只有所有候选都明确失败后才提前结束本剧。
        const variants = candidates.get(id);
        const exhausted = variants?.every(url => failures.has(url));
        const code = invalid.get(id) || (exhausted && failures.get(variants[0]));
        if (code) {
          seen.add(id);
          problem(id,code);
        }
      }
      if (result.ids.every(id => seen.has(id))) break;
      if (Date.now() + 240 >= end) {
        for (const id of result.ids) if (!seen.has(id)) problem(id,"TIMEOUT");
        break;
      }
      await new Promise(resolve => setTimeout(resolve, 240));
    }
  } catch (error) {
    throw signal.aborted ? posterError("TIMEOUT") : error;
  } finally {
    clearTimeout(limit);
    externalSignal?.removeEventListener("abort",abort);
    controller.abort();
    await context.close().catch(() => {});
  }
}

export async function readPosters(source, path, emit, site, problem, target, expectedTitle, poster, signal, fresh) {
  signal?.throwIfAborted();
  const href = pageUrl(source, path, site);
  if (!href) throw new Error("invalid poster page");
  clearTimeout(timer);
  users++;
  try {
    if (!instance) instance = start().then(browser => {
      const launched = instance;
      browser.once("disconnected", () => { if (instance === launched) instance = null; });
      return browser;
    }, error => { instance = null; throw error; });
    await render(await instance, source, href, emit, limitedFile, problem, target, expectedTitle, poster, signal, fresh);
  } finally {
    if (!--users) timer = setTimeout(() => {
      const current = instance;
      instance = null;
      current?.then(b => b.close()).catch(() => {});
    }, 45000).unref();
  }
}

export function posterSearchPath(title) {
  if (typeof title !== "string" || !title.trim() || title.length > 256 || !title.isWellFormed() ||
      /^[.]{1,2}$/.test(title) || /[\\/\x00-\x1f\x7f]/.test(title)) return "";
  return "/search/video/" + encodeURIComponent(title)
    .replace(/[!'()*]/g, c => "%" + c.charCodeAt(0).toString(16)) + "/";
}

// 与页面取图共用同一渲染和解码逻辑，但不借用旧页面、脚本、海报或用户浏览器缓存。
// 每次只允许所选剧号的候选图片联网。分类页本身未展示该剧时按同名同 ID 核对一次。
export async function probeCapturePoster({source,site,poster,id,title,path,signal}) {
  if ((source !== "huangguo" && source !== "huangtao") ||
      !(typeof id === "string" || Number.isSafeInteger(id)) || !/^[1-9]\d{0,19}$/.test(id) ||
      (site && !validRoute(source,site))) throw posterError("NOT_FOUND");
  const target = String(id);
  const search = posterSearchPath(title);
  const address = pageUrl(source,path,site) ? path : search;
  if (!pageUrl(source,address,site)) throw posterError("NOT_FOUND");
  let jpeg, failure;
  const check = async (location, expectedTitle) => {
    try {
      await readPosters(source,location,(found,data) => {
        if (found === target && Buffer.isBuffer(data) && data.length && data.length <= 800000) jpeg = data;
      },site,(found,code) => {
        if (found === target) failure = posterError(code);
      },target,expectedTitle,poster,signal,true);
    } catch (error) {
      throw signal?.aborted ? posterError("TIMEOUT") : posterError(error);
    }
    if (signal?.aborted) throw posterError("TIMEOUT");
    if (failure) throw failure;
  };
  await check(address);
  if (!jpeg && source === "huangguo" && /^\/ai-(?:duanju|manju)\/(?:\d+\/)?$/.test(address) && search)
    await check(search,title);
  if (!jpeg) throw posterError("NOT_FOUND");
  // 候选站的页面脚本不在信任边界内。预检和巡检再用独立解码器校验实际返回的 JPEG。
  try { await toJpeg(jpeg,process.env.FFMPEG_PATH || "ffmpeg",false); }
  catch { throw posterError("CODEC_UNSUPPORTED"); }
  if (signal?.aborted) throw posterError("TIMEOUT");
  return jpeg;
}
