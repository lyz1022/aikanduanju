// 官网公开目录只有加载完成后才能显示海报。通过全新的浏览器上下文渲染，
// 不读取用户浏览器、Cookie 或网站内部状态，只使用同一剧目链接内已经显示的图片。
import { officialSites, validRoute } from "./sources/official-routes.mjs";
import { existsSync } from "node:fs";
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
const staticFiles = new Map();
let running = 0;
const waiting = [];
async function limitedFile(...args) {
  if (running >= 8) await new Promise(resolve => waiting.push(resolve));
  running++;
  try {
    if (args[2].aborted) throw new Error("session closed");
    return await requestFile(...args);
  } finally {
    running--;
    waiting.shift()?.();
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

async function requestFile(url, referer, signal, strictGlobal = false) {
  for (let n = 0; ; n++) {
    try {
      const res = await safeFetch(url, { redirect: "manual", allowPrivate: false, signal, strictGlobal,
        timeoutMs: 3800, headers: { referer, "accept-encoding": "identity" } });
      if (!res.ok) {
        if (strictGlobal && res.body) await res.body.cancel().catch(()=>{});
        else res.discard();
        throw new Error("poster resource unavailable");
      }
      const contentType = res.headers.get("content-type") || "application/octet-stream";
      // 已知非图片响应直接取消流，不下载其正文。
      if (strictGlobal && !dynamicPosterContentType(res.headers.get("content-type"))) {
        if (res.body) await res.body.cancel().catch(()=>{});
        throw new Error("invalid dynamic poster type");
      }
      const body = await readResponseLimited(res, { signal, maxBytes: 3 * 1024 * 1024, timeoutMs: 3800 });
      return { body, contentType };
    } catch (e) {
      if (n || signal.aborted || !["ECONNRESET", "ETIMEDOUT", "TIMEOUT"].includes(e.code)) throw e;
    }
  }
}

// 动态候选绑定原始页面中的具体剧号与 URL，不受运行时脚本影响，不落盘。
const MAX_POSTER_ROWS = 96;
const MAX_POSTER_HOSTS = 4;
const PIC_HOST = /^pic\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.cn$/;
const CDN_HOST = /^new2\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.cn$/;
const IMAGE_PATH = /^\/(?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+\.(?:jpg|jpeg|webp|avif|png)$/i;

export function extractPosterCandidates({html, source}) {
  // 在独立无网络的 about:blank 中用 inert template 解析；从不执行页面代码，模板内容不挂载。
  const template = document.createElement("template");
  template.innerHTML = html;
  const rows = [];
  const tao = source === "huangtao";
  const selector = tao ? "a.poster-link,a.rank-lead-art,a.rank-runner-art,a.rank-row-art" :
    "a.hg-drama-card__cover-link,a.hg-rank-item__cover";
  const pattern = tao ? /^\/drama\/([1-9]\d{0,19})\/$/ : /^\/video\/([1-9]\d{0,19})\/$/;
  for (const link of template.content.querySelectorAll(selector)) {
    const id = link.getAttribute("href")?.match(pattern)?.[1];
    if (tao && link.dataset.trackItemId && link.dataset.trackItemId !== id) continue;
    if (!id || link.closest("template,noscript,script,style")) continue;
    const images = link.querySelectorAll("img[data-src]");
    if (images.length !== 1) continue;
    const raw = images[0].getAttribute("data-src");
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
        !/^https:\/\/new2\.[a-z0-9-]+\.cn$/.test(w.base) ||
        !CDN_HOST.test(new URL(w.base).hostname) || !Array.isArray(w.hosts) || w.hosts.length > 16 ||
        w.hosts.some(h => typeof h !== "string" || h.length > 253)) return null;
    return { base:w.base, hosts:new Set(w.hosts) };
  } catch { return null; }
}

export function discoverPosterURLs(source, doc, rows, configText) {
  const urls = new Set();
  // 两站的备用域名形状相同，不能将另一站的已知主站当作本平台目录。
  if (!validRoute(source,doc?.origin) || Object.entries(posterSites).some(([id,site])=>site===doc.origin && id!==source) ||
      pageUrl(source,doc.pathname,doc.origin) !== doc.href ||
      !Array.isArray(rows) || rows.length > MAX_POSTER_ROWS) return urls;
  const config = parsePosterConfig(configText), byId = new Map(), ambiguous = new Set(), hosts = new Map();
  for (const [id,raw] of rows) {
    if (!/^[1-9]\d{0,19}$/.test(id) || typeof raw !== "string" || raw.length > 1024) continue;
    const match = /^https:\/\/(pic\.[a-z0-9-]+\.cn)(\/[A-Za-z0-9_./-]+)(?:\?auth_key=[A-Za-z0-9._~-]{1,160})?$/.exec(raw);
    if (!match || !PIC_HOST.test(match[1]) || !IMAGE_PATH.test(match[2]) ||
        match[2].split("/").some(p=>p==="." || p==="..")) continue;
    const u = new URL(raw);
    if (u.href !== raw) continue;
    if (byId.has(id) && byId.get(id).href !== u.href) ambiguous.add(id);
    byId.set(id,u);
  }
  for (const [id,u] of byId) {
    if (ambiguous.has(id)) continue;
    if (!hosts.has(u.hostname)) hosts.set(u.hostname,[]);
    hosts.get(u.hostname).push(u);
  }
  if (hosts.size > MAX_POSTER_HOSTS) return urls;
  for (const [host,images] of hosts) {
    // 单条搜索结果需同站配置交叉核实；多条独立 ID 可在配置不可用时回退原图。
    const base = "https://new2." + host.slice(4);
    const corroborated = config?.base === base && config.hosts.has(host);
    if (new Set(images.map(u => u.href)).size < 2 && !corroborated) continue;
    for (const u of images) {
      urls.add(u.href);
      // 官网确定规则：base + 原 pathname + .webp；不带签名、query、fragment。
      if (corroborated) urls.add(base + u.pathname + ".webp");
    }
  }
  return urls;
}

// 图床原图可为加密八位流，真实 HEAD 已证实 binary/octet-stream。
// 不以 MIME 代替解码验收：拒绝明显非图片响应，且始终仅缓存浏览器成功解码后的 JPEG。
function dynamicPosterContentType(value) {
  const t=String(value||"").split(";",1)[0].trim().toLowerCase();
  return /^(?:(?:application|binary)\/octet-stream|image\/(?:jpeg|png|webp|avif))$/.test(t);
}
export function validDynamicPosterResponse(file, derived) {
  const body = file?.body, type = String(file?.contentType || "").split(";",1)[0].trim().toLowerCase();
  if (!Buffer.isBuffer(body) || !body.length || body.length > 3 * 1024 * 1024) return false;
  const octet = type === "application/octet-stream" || type === "binary/octet-stream";
  if (!dynamicPosterContentType(type)) return false;
  // 随机密文首字节可能碰巧是 '<' 或 '['；只拒绝可识别的明文错误页或 JSON，
  // 避免把未知合法加密格式武断地当作错误。
  const prefix = body.subarray(0,96).toString("utf8").replace(/^\uFEFF/,"").trimStart();
  if (/^<(?:!doctype\s+html|html|head|body|script|\?xml)\b/i.test(prefix) ||
      /^[{[]/.test(prefix) && /^[\x09\x0a\x0d\x20-\x7e]+$/.test(prefix)) return false;
  if (body.toString("ascii",4,8) === "ftyp" && !/^(?:avif|avis)$/.test(body.toString("ascii",8,12)) || body.toString("ascii",0,4) === "OggS" ||
      body.toString("ascii",0,4) === "RIFF" && body.toString("ascii",8,12) === "WAVE") return false;
  if (derived) return type === "image/webp" || octet &&
    body.length >= 12 && body.toString("ascii",0,4) === "RIFF" && body.toString("ascii",8,12) === "WEBP";
  return true;
}

// 浏览器不能自行联网。仅允许本次目录、同站静态资源和指定图床，通过现有公网地址校验。
export function allowedFile(url, type, doc, discovered = new Set()) {
  if (url.username || url.password || url.hash || url.protocol !== "https:") return false;
  if (type === "document") return url.href === doc.href;
  if (url.origin === doc.origin) return (url.pathname.startsWith("/static/") || url.pathname === "/cdn-config.js") &&
    ["script", "stylesheet", "image", "fetch"].includes(type);
  return (posterOrigins.has(url.origin) || discovered.has(url.href)) &&
    /\.(?:jpg|jpeg|webp|avif|png)$/i.test(url.pathname) &&
    ["image", "fetch", "xhr"].includes(type);
}

export async function render(browser, source, href, emit, request = limitedFile) {
  const doc = new URL(href);
  const context = await browser.newContext({ serviceWorkers:"block", acceptDownloads:false,
    viewport:{width:1250, height:7200}, javaScriptEnabled:true });
  const controller = new AbortController();
  const { signal } = controller;
  const limit = setTimeout(() => { controller.abort(); context.close().catch(() => {}); }, 37000);
  try {
    let count = 0;
    await context.routeWebSocket("**/*", ws => ws.close());
    let discovered = new Set(), documentFile, configFile;
    const discover = source === "huangguo" || source === "huangtao";
    if (discover) {
      // 同一份字节先做静态发现，再交给渲染页。解析上下文本身无网络。
      documentFile = await request(doc.href, doc.origin + "/", signal);
      if (!/^text\/html(?:;|$)/i.test(documentFile.contentType)) throw new Error("invalid poster document");
      const parser = await context.newPage();
      let rows;
      try {
        await parser.route("**/*", route => route.abort());
        rows = await parser.evaluate(extractPosterCandidates, {source, html:documentFile.body.toString("utf8")});
      } finally { await parser.close(); }
      if (rows.length && rows.length <= MAX_POSTER_ROWS) {
        try {
          const file = await request(doc.origin + "/cdn-config.js", doc.origin + "/", signal);
          // 保留相同配置字节供渲染，不记录或持久化配置里的其他字段。
          if (file.body.length <= 8192) configFile = file;
        } catch {}
        discovered = discoverPosterURLs(source,doc,rows,configFile?.body.toString("utf8"));
      }
    }
    await context.route("**/*", async route => {
      const req = route.request(), u = new URL(req.url());
      const deny = () => route.abort().catch(() => {});
      if (signal.aborted || req.method() !== "GET" || !allowedFile(u, req.resourceType(), doc, discovered) || ++count > 160) return deny();
      try {
        if (u.href === doc.href && documentFile) return await route.fulfill({ ...documentFile, headers: { "access-control-allow-origin": doc.origin } });
        if (discover && u.href === doc.origin + "/cdn-config.js") {
          if (!configFile) return deny();
          return await route.fulfill({ ...configFile, headers: { "access-control-allow-origin": doc.origin } });
        }
        const dynamic = discovered.has(u.href) && !posterOrigins.has(u.origin);
        const derived = dynamic && CDN_HOST.test(u.hostname);
        const shared = ["script","stylesheet"].includes(req.resourceType());
        let pending = shared && staticFiles.get(u.href);
        if (!pending || pending.until < Date.now()) {
          pending = { until: Date.now() + 600000, file: request(u.href, doc.origin + "/", signal, dynamic) };
          if (shared) {
            staticFiles.set(u.href, pending);
            while (staticFiles.size > 96) staticFiles.delete(staticFiles.keys().next().value);
          }
        }
        const file = await pending.file;
        if (dynamic && !validDynamicPosterResponse(file,derived)) return deny();
        await route.fulfill({ ...file, headers: { "access-control-allow-origin": doc.origin } });
      } catch { staticFiles.delete(u.href); await deny(); }
    });
    const page = await context.newPage();
    context.on("page", other => { if (other !== page) other.close().catch(() => {}); });
    await page.goto(href, { waitUntil: "domcontentloaded", timeout: 20000 });
    const seen = new Set();
    const end = Date.now() + 23000;
    while (!signal.aborted && Date.now() < end) {
      const result = await page.evaluate(done => {
        const images = [], ids = new Set();
        for (const img of document.images) {
          const link = img.closest('a[href^="/video/"], a[href^="/drama/"]');
          const id = link?.getAttribute("href")?.match(/^\/(?:drama|video)\/([1-9]\d{0,19})\/$/)?.[1];
          if (!id || !img.clientWidth || !img.clientHeight || done.includes(id)) continue;
          ids.add(id);
          if (!img.complete || img.naturalWidth < 110 || img.naturalHeight < 140 ||
              !img.currentSrc.startsWith("blob:" + location.origin + "/")) continue;
          const canvas = document.createElement("canvas");
          const ratio = Math.min(1, 480 / img.naturalWidth, 850 / img.naturalHeight);
          canvas.width = Math.round(img.naturalWidth * ratio);
          canvas.height = Math.round(img.naturalHeight * ratio);
          canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);
          images.push([id, canvas.toDataURL("image/jpeg", .88)]);
          if (images.length >= 8) break;
        }
        return { images, left: ids.size };
      }, [...seen]);
      for (const [id, data] of result.images) {
        if (!/^\d{1,20}$/.test(id) || !data.startsWith("data:image/jpeg;base64,") || data.length > 1024 * 1024) continue;
        const jpeg = Buffer.from(data.slice(23), "base64");
        if (jpeg[0] !== 255 || jpeg[1] !== 216 || jpeg[2] !== 255) continue;
        seen.add(id);
        emit(id, jpeg);
      }
      if (!result.left) break;
      if (!result.images.length) await new Promise(resolve => setTimeout(resolve, 240));
    }
  } finally {
    clearTimeout(limit);
    controller.abort();
    await context.close().catch(() => {});
  }
}

export async function readPosters(source, path, emit, site) {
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
    await render(await instance, source, href, emit);
  } finally {
    if (!--users) timer = setTimeout(() => {
      const current = instance;
      instance = null;
      current?.then(b => b.close()).catch(() => {});
    }, 45000).unref();
  }
}
