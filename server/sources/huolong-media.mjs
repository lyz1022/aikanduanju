// 火龙仅使用官方分享页本身提供的公开完整视频。每集创建空白上下文，
// 不复用浏览器身份或外部口令，分段校验不携带 Cookie、Referer 或授权头。
import { existsSync } from "node:fs";
import { safeFetch } from "../net.mjs";
import { normalizePlatformRules } from "./platform-rules.mjs";
import { fail } from "../errors.mjs";
import { probeReason } from "./probe-reasons.mjs";
import { readResponseLimited } from "./runtime.mjs";

const origin = "https://m.manju.v.qq.com";
const share = "https://acc.kairos.qq.com/trpc.kairos.share.ShareService/GetShareInfo";
const playback = "https://vd6.l.qq.com/proxyhttp";
const restricted = reason => Object.assign(fail("RESTRICTED", "火龙暂未提供完整的游客正片"),{probeReason:reason});
const unavailable = reason => Object.assign(fail("UPSTREAM", "火龙正片暂时无法验证"),{probeReason:reason});

function mediaUrl(href, base) {
  if (typeof href !== "string" || !href || href.length > 8192 || /[\s\\]/.test(href)) throw restricted("playlist");
  if (!URL.canParse(href, base)) throw restricted("playlist");
  const u = new URL(href, base);
  if (u.protocol !== "https:" || u.port || u.username || u.password || u.hash ||
      !/\.(?:gtimg\.com|smtcdns\.com|tc\.qq\.com)$/.test(u.hostname)) throw restricted("playlist");
  return u.href;
}

// 仅重建简单的未加密 TS 点播清单，不透传未知指令或由清单嵌入的额外资源。
export function parseHuolongPlaylist(raw, base, duration) {
  if (typeof raw !== "string" || raw.length > 512000) throw restricted("playlist");
  const lines = raw.trim().split(/\r?\n/);
  if (lines.shift() !== "#EXTM3U" || lines.pop() !== "#EXT-X-ENDLIST" ||
      !Number.isFinite(duration) || duration <= 0) throw restricted("playlist");
  if (lines.some(line=>/^#EXT-X-(?:SESSION-)?KEY:/.test(line))) throw restricted("encrypted");
  const segments = new Set(), body = [];
  let total = 0, max = 0;
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i] || /^#EXT-X-(?:(?:VERSION|TARGETDURATION|MEDIA-SEQUENCE):\d+|PLAYLIST-TYPE:VOD)$/.test(lines[i])) continue;
    const seconds = Number(/^#EXTINF:(\d+(?:\.\d+)?),/.exec(lines[i])?.[1]);
    if (!Number.isFinite(seconds) || seconds <= 0) throw restricted("playlist");
    const url = mediaUrl(lines[++i], base);
    if (!new URL(url).pathname.endsWith(".ts") || segments.has(url)) throw restricted("playlist");
    segments.add(url);
    total += seconds;
    max = Math.max(max, seconds);
    body.push("#EXTINF:" + seconds + ",", url);
  }
  if (!segments.size || Math.abs(total - duration) > 0.7) throw restricted("playlist");
  return { segments:[...segments], playlist:[
    "#EXTM3U", "#EXT-X-VERSION:3", "#EXT-X-TARGETDURATION:" + Math.ceil(max),
    "#EXT-X-MEDIA-SEQUENCE:0", "#EXT-X-PLAYLIST-TYPE:VOD", ...body, "#EXT-X-ENDLIST", ""
  ].join("\n") };
}

async function read(url, signal, maxBytes, timeoutMs, options = {}) {
  const res = await safeFetch(url, { ...options, redirect:"manual", signal,
    timeoutMs, allowPrivate:false, strictGlobal:true });
  if (!res.ok) {
    res.discard?.();
    throw unavailable(probeReason({httpStatus:res.status}, options.headers?.Range ? "segment" : options.method ? "stream" : "playlist"));
  }
  const bytes = await readResponseLimited(res,{maxBytes,signal,timeoutMs});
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
          body[0] !== 0x47) throw unavailable("segment");
      if (body[3] & 0xc0) throw unavailable("encrypted");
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
  const {id,vid} = sample;
  const href = origin + "/z/kairos/share/index.html?cid=" + id + "&vid=" + vid;
  signal.throwIfAborted();
  const ctx = await browser.newContext({serviceWorkers:"block",acceptDownloads:false});
  const abort = () => ctx.close().catch(()=>{});
  signal.addEventListener("abort",abort,{once:true});
  try {
    const {promise,resolve,reject} = Promise.withResolvers();
    signal.throwIfAborted();
    let granted, media, count = 0;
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
          if (!data || typeof data!=="object" || Array.isArray(data)) throw unavailable("format");
          if (path===share) {
            checkShare(data,sample);
            granted = {can_play:data.can_play,cid_title:data.cid_title,cid:data.cid,vid:data.vid};
          } else if (data.vinfo) {
            media = typeof data.vinfo==="string" ? JSON.parse(data.vinfo) : data.vinfo;
          }
          if (granted && media) resolve({media,granted});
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
    ctx.once("close",()=>reject(unavailable(signal.aborted ? "timeout" : "network")));
    page.goto(href,{waitUntil:"domcontentloaded",timeout:14000}).catch(reject);
    return await promise;
  } finally {
    signal.removeEventListener("abort",abort);
    await abort();
  }
}

// 只识别明确的内容限制。分集标题也不得以“第 N 集”结尾掩盖试看、花絮或付费提示。
export function huolongTitleReason(value) {
  if (typeof value !== "string" || !value.trim() || value.length > 512 ||
      /[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/.test(value)) return "format";
  const title = value.normalize("NFKC").replace(/\s/g,"");
  if (/预告|預告|先导片|先導片|花絮|片花|宣传片|彩蛋|番外|预览|试看|試看|试播|試播|精彩片段|trailer|preview|teaser/i.test(title)) return "preview";
  if (/收费|收費|付费|付費|购买解锁|会员专享|会员专属|vip/i.test(title)) return "permission";
  return "";
}

export function huolongLimitReason(data) {
  const enabled = value => value === true || value === 1 || value === "1";
  if (enabled(data?.is_preview) || enabled(data?.is_trailer) || enabled(data?.is_trial)) return "preview";
  if (data?.can_play === false || data?.is_free === false || enabled(data?.is_paid) ||
      enabled(data?.need_pay) || enabled(data?.is_locked) || enabled(data?.is_vip) ||
      (data?.pay_status != null && ![0,"0"].includes(data.pay_status))) return "permission";
  return "";
}

function checkShare(granted,{id,title,vid}) {
  const restriction = huolongLimitReason(granted);
  if (restriction) throw restricted(restriction);
  if (granted?.can_play !== true) throw unavailable("permission");
  if (granted.cid_title !== title || (granted.cid != null && granted.cid !== id)) throw unavailable("identity");
  if (granted.vid != null && granted.vid !== vid) throw unavailable("episode");
}

function validOrder({number,vid,orderedVids}) {
  return Number.isSafeInteger(number) && number > 0 && Array.isArray(orderedVids) &&
    number <= orderedVids.length && orderedVids[number-1] === vid &&
    new Set(orderedVids).size === orderedVids.length &&
    Array.from(orderedVids).every(v=>typeof v === "string" && /^[a-zA-Z0-9]{11}$/.test(v));
}

function matchesEpisode(ti,{title,number,orderedVids},granted) {
  // 旧片单的纯数字必须严格等于补零后的位次，不能靠提取任意数字或去空白推断。
  const padded = String(number).padStart(String(orderedVids?.length || 0).length, "0");
  if (/^[0-9]+$/.test(ti)) return orderedVids?.length >= 10 && ti === padded;

  // 官方分集别名可能与正名不同。标准尾缀仍支持别名，但题名前已有冲突的季集标识时拒绝。
  const marker = "第"+number+"集";
  const prefix = title && [title,"《"+title+"》"].find(name=>ti.startsWith(name));
  const rest = prefix ? ti.slice(prefix.length).replace(/^[ ·:：—_-]+/u,"") : ti;
  if (ti.endsWith(marker)) {
    const before = rest.slice(0,-marker.length).normalize("NFKC").replace(/\s/g,"");
    return !/[0-9]|[零〇一二两三四五六七八九十百千万]+[季集话話期部]|第[上下前后末终最]+[季集话話]/u.test(before);
  }

  // 新格式要求完整目录、游客分享页核准的剧名和播放响应中的剧号、视频 ID 同时匹配。
  // 只接受有明确集号的整段标题；标题只有剧名时还要求独立分享页逐项回显两个 ID。
  if (!granted || !orderedVids || !prefix || !title.trim()) return false;
  if (ti === prefix) return granted.cid != null && granted.vid != null &&
    !/\p{N}|^[零〇一二两三四五六七八九十百千万]+$|第[零〇一二两三四五六七八九十百千万]+[集话話期]/u.test(title.normalize("NFKC"));
  const m = /^第([0-9]+)(?:集|话|話)(?:[ ·:：—_-]+([\p{Script=Han}，。！？、]+))?$/u.exec(rest);
  if (!m || (m[1] !== String(number) && m[1] !== padded)) return false;
  return !m[2] || !/[第季集话話期部]/.test(m[2]);
}

export function checkHuolongInfo(data,sample,granted) {
  const {id,vid,title,number,orderedVids} = sample;
  const v = data?.vl?.vi?.[0];
  const restriction = huolongLimitReason(data) || huolongLimitReason(v);
  if (!v || data.code!=="0.0") throw unavailable(restriction || "format");
  if (granted !== undefined) checkShare(granted,sample);
  if (restriction) throw restricted(restriction);
  if (data.em!==0 || ![0,"0"].includes(data.exem) || v.st!==2) throw restricted("permission");
  if (v.drm!==0 || ![0,"0"].includes(v.enc)) throw restricted("encrypted");
  if (v.cid!==id || typeof id!=="string" || !/^[a-zA-Z0-9]{15}$/.test(id)) throw restricted("identity");
  if (v.vid!==vid || typeof vid!=="string" || !/^[a-zA-Z0-9]{11}$/.test(vid) ||
      !Number.isSafeInteger(number) || number<1 || (orderedVids!==undefined && !validOrder(sample)))
    throw restricted("episode");
  const reason = huolongTitleReason(v.ti) || (title !== undefined && huolongTitleReason(title));
  if (reason) throw restricted(reason);
  const evidence = Array.isArray(data.vl.vi) && data.vl.vi.length===1 ? granted : null;
  if (!matchesEpisode(v.ti,sample,evidence)) throw restricted("episode");
  const seconds = value => typeof value === "number" ? value :
    typeof value === "string" && /^\d+(?:\.\d+)?$/.test(value) ? Number(value) : NaN;
  const duration = seconds(v.td), preview = seconds(data.preview);
  if (!Number.isFinite(duration) || duration<=0) throw restricted("format");
  if (!Number.isFinite(preview) || preview<=0 || preview<Math.floor(duration)) throw restricted("preview");
  return {duration, url:mediaUrl(v.ul?.ui?.[0]?.url), raw:v.ul?.m3u8};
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
        typeof sample.title !== "string" || !sample.title.trim()) throw restricted("identity");
    const titleReason = huolongTitleReason(sample.title);
    if (titleReason) throw restricted(titleReason);
    if (!Number.isSafeInteger(sample.number) || sample.number<1 ||
        (sample.orderedVids !== undefined && !validOrder(sample))) throw restricted("episode");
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
      const {media,granted} = await officialPage(await instance,sample,signal,files,timeoutMs);
      const {url,raw,duration} = checkHuolongInfo(media,sample,granted);
      const text = raw || (await read(url,signal,512000,timeoutMs)).body.toString("utf8");
      const {playlist,segments} = parseHuolongPlaylist(text,url,duration);
      const codec = await probeSegments(probe ? segments : segments.slice(0,1),signal,timeoutMs);
      return {playlist,duration,codec};
    } catch(e) {
      if (e.code==="RESTRICTED") throw restricted(probeReason(e));
      if (signal.aborted) throw unavailable("timeout");
      if (e instanceof SyntaxError || e.code==="TOO_BIG") throw unavailable("format");
      const reason = probeReason(e);
      throw unavailable(reason==="unknown" ? "network" : reason);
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
