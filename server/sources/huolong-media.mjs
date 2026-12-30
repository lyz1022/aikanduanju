// 火龙仅使用官方分享页本身提供的公开完整视频。每集创建空白上下文，
// 不复用浏览器身份或外部口令，分段校验不携带 Cookie、Referer 或授权头。
import { existsSync } from "node:fs";
import { safeFetch } from "../net.mjs";
import { normalizePlatformRules } from "./platform-rules.mjs";
import { fail } from "../errors.mjs";
import { readResponseLimited } from "./runtime.mjs";

const origin = "https://m.manju.v.qq.com";
const share = "https://acc.kairos.qq.com/trpc.kairos.share.ShareService/GetShareInfo";
const playback = "https://vd6.l.qq.com/proxyhttp";
const restricted = () => fail("RESTRICTED", "火龙暂未提供完整的游客正片");
const unavailable = () => fail("UPSTREAM", "火龙正片暂时无法验证");

function mediaUrl(href, base) {
  if (typeof href !== "string" || !href || href.length > 8192 || /[\s\\]/.test(href)) throw restricted();
  if (!URL.canParse(href, base)) throw restricted();
  const u = new URL(href, base);
  if (u.protocol !== "https:" || u.port || u.username || u.password || u.hash ||
      !/\.(?:gtimg\.com|smtcdns\.com|tc\.qq\.com)$/.test(u.hostname)) throw restricted();
  return u.href;
}

// 仅重建简单的未加密 TS 点播清单，不透传未知指令或由清单嵌入的额外资源。
export function parseHuolongPlaylist(raw, base, duration) {
  if (typeof raw !== "string" || raw.length > 512000) throw restricted();
  const lines = raw.trim().split(/\r?\n/);
  if (lines.shift() !== "#EXTM3U" || lines.pop() !== "#EXT-X-ENDLIST" ||
      !Number.isFinite(duration) || duration <= 0) throw restricted();
  const segments = new Set(), body = [];
  let total = 0, max = 0;
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i] || /^#EXT-X-(?:(?:VERSION|TARGETDURATION|MEDIA-SEQUENCE):\d+|PLAYLIST-TYPE:VOD)$/.test(lines[i])) continue;
    const seconds = Number(/^#EXTINF:(\d+(?:\.\d+)?),/.exec(lines[i])?.[1]);
    if (!Number.isFinite(seconds) || seconds <= 0) throw restricted();
    const url = mediaUrl(lines[++i], base);
    if (!new URL(url).pathname.endsWith(".ts") || segments.has(url)) throw restricted();
    segments.add(url);
    total += seconds;
    max = Math.max(max, seconds);
    body.push("#EXTINF:" + seconds + ",", url);
  }
  if (!segments.size || Math.abs(total - duration) > 0.7) throw restricted();
  return { segments:[...segments], playlist:[
    "#EXTM3U", "#EXT-X-VERSION:3", "#EXT-X-TARGETDURATION:" + Math.ceil(max),
    "#EXT-X-MEDIA-SEQUENCE:0", "#EXT-X-PLAYLIST-TYPE:VOD", ...body, "#EXT-X-ENDLIST", ""
  ].join("\n") };
}

async function read(url, signal, maxBytes, timeoutMs, options = {}) {
  const res = await safeFetch(url, { ...options, redirect:"manual", signal,
    timeoutMs, allowPrivate:false, strictGlobal:true });
  const bytes = await readResponseLimited(res,{maxBytes,signal,timeoutMs});
  if (!res.ok) throw unavailable();
  return { body:bytes, headers:res.headers, status:res.status };
}

// MPEG-TS 的 PAT 指定节目映射表 PID，PMT 才能确认视频编码。
// 只接受首批包内完整的单节目表，跨包或无法确定时交给下游探测。
export function tsCodec(bytes) {
  let pmt = -1;
  for (let start = 0; start + 188 <= bytes.length; start += 188) {
    const p = bytes.subarray(start, start + 188);
    if (p[0] !== 0x47 || (p[1] & 0xc0) !== 0x40 || (p[3] & 0xd0) !== 0x10) continue;
    const pid = p.readUInt16BE(1) & 0x1fff;
    if (pid !== 0 && pid !== pmt) continue;
    const offset = (p[3] & 0x20) ? 5 + p[4] : 4;
    if (offset >= 188) continue;
    const at = offset + 1 + p[offset];
    if (at + 12 > 188 || !(p[at+5] & 1) || p[at+6] || p[at+7]) continue;
    const end = at + 3 + (p.readUInt16BE(at+1) & 0xfff) - 4; // 不含 CRC
    if (end < at + 12 || end + 4 > 188) continue;
    if (!pid && p[at] === 0) {
      if (end !== at + 12 || !p.readUInt16BE(at+8)) return "";
      pmt = p.readUInt16BE(at+10) & 0x1fff;
    } else if (pid === pmt && p[at] === 2) {
      let pos = at + 12 + (p.readUInt16BE(at+10) & 0xfff), codec = "";
      while (pos + 5 <= end) {
        if (p[pos] === 0x1b || p[pos] === 0x24) {
          if (codec) return "";
          codec = p[pos] === 0x1b ? "h264" : "hevc";
        }
        pos += 5 + (p.readUInt16BE(pos+3) & 0xfff);
      }
      return pos === end ? codec : "";
    }
  }
  return "";
}

async function probeSegments(segments, signal, timeoutMs) {
  let next = 0, codec = "";
  async function worker() {
    while (next < segments.length) {
      const index = next++, length = index ? 188 : 8 * 188;
      const {body,headers,status} = await read(segments[index], signal, length, timeoutMs,
        {headers:{Range:"bytes=0-" + (length-1)}});
      const range = /^bytes 0-(\d+)\/(\d+)$/.exec(headers.get("content-range"));
      const size = Number(range?.[2]);
      if (status !== 206 || !Number.isSafeInteger(size) || size < 188 || size % 188 !== 0 ||
          Number(range[1]) !== body.length - 1 || body.length !== Math.min(length,size) ||
          body[0] !== 0x47 || (body[3] & 0xc0)) throw unavailable();
      if (!index) codec = tsCodec(body);
    }
  }
  await Promise.all([worker(),worker()]);
  return codec;
}

async function launch() {
  const {chromium} = await import("playwright-core");
  const executablePath = [process.env.COVER_BROWSER_PATH,
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/chromium-headless-shell", "/usr/bin/chromium", "/usr/bin/google-chrome"
  ].find(p=>p && existsSync(p));
  const tmp = process.env.TMPDIR || "/tmp";
  return chromium.launch({executablePath, chromiumSandbox:true, headless:true,
    args:["--mute-audio","--disable-background-networking","--host-resolver-rules=MAP * ~NOTFOUND",
      "--proxy-server=http://127.0.0.1:1","--proxy-bypass-list=<-loopback>"],
    env:{PATH:process.env.PATH,HOME:tmp,TMPDIR:tmp,LANG:"zh_CN.UTF-8"}, timeout:12000});
}

async function officialPage(browser, sample, signal, files, timeoutMs) {
  const {id,vid,title} = sample;
  const href = origin + "/z/kairos/share/index.html?cid=" + id + "&vid=" + vid;
  signal.throwIfAborted();
  const ctx = await browser.newContext({serviceWorkers:"block",acceptDownloads:false});
  const abort = () => ctx.close().catch(()=>{});
  signal.addEventListener("abort",abort,{once:true});
  try {
    const {promise,resolve,reject} = Promise.withResolvers();
    signal.throwIfAborted();
    let granted = false, media, count = 0;
    await ctx.routeWebSocket("**/*",ws=>ws.close());
    await ctx.route("**/*", async route=>{
      const deny = () => route.abort().catch(()=>{});
      const req = route.request();
      if (!URL.canParse(req.url())) return deny();
      const u = new URL(req.url());
      const path = u.origin + u.pathname;
      const shared = u.origin === "https://file.kairos.qpic.cn" &&
        /^\/tvideo\/z\/kairos\/share\/static\/(?:js|css)\/[\w.-]+\.(?:js|css)$/.test(u.pathname);
      const api = req.method()==="POST" && (path === share || path === playback);
      if (signal.aborted || u.port || u.username || u.password || u.hash || ++count > 60 ||
          !(api || (req.method()==="GET" && (shared || u.href===href)))) return deny();
      try {
        const headers = {"user-agent":req.headers()["user-agent"],"accept-encoding":"identity",referer:origin+"/"};
        if (api) {
          headers.origin = origin;
          headers["content-type"] = req.headers()["content-type"] || "application/json";
        }
        const body = req.postDataBuffer();
        if (body?.length>65536) return deny();
        let file = shared && files.get(u.href);
        if (!file || file.until < Date.now()) {
          file = await read(u.href,signal,3*1024*1024,timeoutMs,{headers,body,method:req.method()});
          if (shared) {
            file.until = Date.now()+600000;
            files.set(u.href,file);
            if (files.size>12) files.delete(files.keys().next().value);
          }
        }
        if (api) {
          const data = JSON.parse(file.body.toString("utf8"));
          if (path===share) {
            if (data.can_play===false) throw restricted();
            if (data.can_play!==true || data.cid_title!==title) throw unavailable();
            granted = true;
          } else if (data.vinfo) {
            media = typeof data.vinfo==="string" ? JSON.parse(data.vinfo) : data.vinfo;
          }
          if (granted && media) resolve(media);
        }
        await route.fulfill({body:file.body,contentType:file.headers.get("content-type")||"application/octet-stream",
          headers:{"access-control-allow-origin":origin,"access-control-allow-credentials":"true"}});
      } catch (e) {
        if (!signal.aborted) reject(e);
        await deny();
      }
    });
    const page = await ctx.newPage();
    ctx.on("page",other=>{if(other!==page)other.close().catch(()=>{});});
    signal.throwIfAborted();
    ctx.once("close",()=>reject(unavailable()));
    page.goto(href,{waitUntil:"domcontentloaded",timeout:14000}).catch(reject);
    return await promise;
  } finally {
    signal.removeEventListener("abort",abort);
    await abort();
  }
}

export function checkHuolongInfo(data,{id,vid,number,orderedVids}) {
  const v = data?.vl?.vi?.[0];
  if (!v || data.code!=="0.0") throw unavailable();
  // 部分正式片仅以 01、02 … 30 为题。仅当已核实的完整目录按同一顺序指向此视频，
  // 且整个标题精确等于以总集数位数补零的当前集号，才认可这种格式。禁止截取标题里的数字。
  const numbered = Array.isArray(orderedVids) && orderedVids.length >= 10 &&
    Number.isSafeInteger(number) && number > 0 && number <= orderedVids.length &&
    orderedVids[number-1] === vid && new Set(orderedVids).size === orderedVids.length &&
    orderedVids.every(v=>typeof v === "string" && /^[a-zA-Z0-9]{11}$/.test(v)) &&
    v.ti === String(number).padStart(String(orderedVids.length).length, "0");
  if (v.cid!==id || v.vid!==vid || (!numbered && !String(v.ti).endsWith("第"+number+"集")) ||
      data.em!==0 || Number(data.exem)!==0 || v.drm!==0 || String(v.enc)!=="0" || v.st!==2 ||
      !(Number(data.preview)>=Math.floor(Number(v.td)))) throw restricted();
  return {duration:Number(v.td), url:mediaUrl(v.ul?.ui?.[0]?.url), raw:v.ul?.m3u8};
}

export function createHuolongMedia({rules} = {}) {
  const timeoutMs = Math.min(6500, normalizePlatformRules("huolong", rules).timeoutMs);
  let instance, timer, closed = false;
  const active = new Set(), files = new Map(), waiting = [];
  // 后台核验和播放预载共用两个浏览器名额，短暂重叠时优先响应用户播放。
  const busy = () => fail("BUSY","火龙正在检查其他分集");
  function drain() {
    while (!closed && waiting.length && active.size < 2) {
      const index = waiting.findIndex(r => !r.probe);
      const [task] = waiting.splice(index < 0 ? 0 : index,1);
      clearTimeout(task.expiry);
      run(task.sample,task.probe).then(task.resolve,task.reject);
    }
  }
  async function resolve(sample,{probe=false}={}) {
    if (typeof sample?.id !== "string" || typeof sample.vid !== "string" ||
        !/^[a-zA-Z0-9]{15}$/.test(sample.id) || !/^[a-zA-Z0-9]{11}$/.test(sample.vid) ||
        !Number.isSafeInteger(sample.number) || sample.number<1 || !sample.title) throw restricted();
    if (closed || waiting.length >= 6) throw busy();
    if (active.size < 2) return run(sample,probe);
    const task = {...Promise.withResolvers(),sample,probe};
    task.expiry = setTimeout(()=>{
      waiting.splice(waiting.indexOf(task),1);
      task.reject(busy());
    },15000);
    waiting.push(task);
    return task.promise;
  }
  async function run(sample,probe) {
    const controller = new AbortController();
    active.add(controller);
    clearTimeout(timer);
    const timeout = setTimeout(()=>controller.abort(),35000);
    const signal = controller.signal;
    try {
      if (!instance) {
        const started = launch();
        instance = started;
        const reset = ()=>{if(instance===started)instance=null;};
        started.then(b=>b.once("disconnected",reset),reset);
      }
      const info = await officialPage(await instance,sample,signal,files,timeoutMs);
      const {url,raw,duration} = checkHuolongInfo(info,sample);
      const text = raw || (await read(url,signal,512000,timeoutMs)).body.toString("utf8");
      const {playlist,segments} = parseHuolongPlaylist(text,url,duration);
      const codec = await probeSegments(probe ? segments : segments.slice(0,1),signal,timeoutMs);
      return {playlist,duration,codec};
    } catch(e) {
      if (e.code==="RESTRICTED") throw e;
      throw unavailable();
    } finally {
      clearTimeout(timeout);
      controller.abort();
      active.delete(controller);
      drain();
      if (!closed && !active.size) timer = setTimeout(shutdown,45000).unref();
    }
  }
  function shutdown() {
    const current = instance;
    instance = null;
    return current?.then(b=>b.close()).catch(()=>{});
  }
  return {resolve,close() {
    closed = true;
    clearTimeout(timer);
    for (const task of waiting.splice(0)) {
      clearTimeout(task.expiry);
      task.reject(busy());
    }
    for (const c of active) c.abort();
    files.clear();
    return shutdown();
  }};
}
