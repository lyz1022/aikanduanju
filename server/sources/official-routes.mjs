// 只给随镜像发布的黄果和黄桃适配器使用。公布页只提供数据，不从远端加载代码或凭据。
import { setTimeout as delay } from "node:timers/promises";
import { SourceRuntime, readResponseLimited } from "./runtime.mjs";
import { safeFetch } from "../net.mjs";

export const officialSites = Object.freeze({
  huangguo: "https://d99c8.fsiczmhnrk.cc",
  huangtao: "https://aihuangdou.com",
});
const INTERVAL = 30 * 60_000;
const COOLDOWN = 3 * 60_000;
const networkFailure = new Set(["HTTP_0","TIMEOUT","ROUTE_LOOKUP","HTTP_500","HTTP_502","HTTP_503","HTTP_504"]);
const methods = new Set(["home", "category", "search", "detail", "play"]);

// 公告目前只使用这两种 HTTPS 主机。拒绝端口、路径、转义字符和任意子域深度。
export function validRoute(source, site) {
  if (source === "huangtao") {
    return site === officialSites.huangtao || (typeof site === "string" &&
      /^https:\/\/[a-z0-9]{3,12}\.[a-z0-9]{6,32}\.cc$/.test(site));
  }
  if (source !== "huangguo") return false;
  return typeof site === "string" &&
    /^https:\/\/(?:[a-z0-9]{3,32}\.[a-z0-9]{5,40}\.cc|[a-z0-9]{5,40}\.cloudfront\.net)$/.test(site);
}

export async function verifyManifest(raw, site, signal, request = safeFetch) {
  const url = new URL(raw);
  if (url.protocol !== "https:" || url.username || url.password || url.port || url.hash ||
      !(url.origin === site || /^[a-z0-9-]+\.bustvg\.cn$/.test(url.hostname)) ||
      !/\.m3u8$/i.test(url.pathname)) return false;
  const response = await request(url.href, {
    signal, timeoutMs: 4500, redirect: "manual", allowPrivate: false,
  });
  if (response.status !== 200 || response.url !== url.href) {
    response.discard();
    return false;
  }
  const bytes = await readResponseLimited(response, { signal, maxBytes: 1024 * 1024, timeoutMs: 4500 });
  const lines = bytes.toString("utf8").trim().split(/\r?\n/).map(l => l.trim());
  if (lines[0] !== "#EXTM3U") return false;
  const index = lines.findIndex(line => /^#EXTINF:/.test(line) && Number.parseFloat(line.slice(8)) > 0);
  if (index < 0 || !lines[index + 1] || lines[index + 1].startsWith("#")) return false;
  const part = new URL(lines[index + 1], url);
  // 两个官方清单共用轮换分片节点。仅认可清单主机与分片主机的特定组合。
  const rotatedSegment = (url.hostname === "yd-lphu-hls.bustvg.cn" || url.hostname === "yd-ymwq-hls.bustvg.cn") &&
    /^tp[1-9]\.bnghgs\.cn$/.test(part.hostname);
  const taoSegment = url.hostname === "yd-ymwq-hls.bustvg.cn" &&
    (part.hostname === "tp1.xafakw.cn" || part.hostname === "tp2.xafakw.cn");
  if (part.protocol !== "https:" || part.port || part.username || part.password || part.hash ||
      !(part.origin === url.origin || rotatedSegment || taoSegment || /^tp\d+\.hfdqcn\.cn$/.test(part.hostname)) ||
      !/\.ts$/i.test(part.pathname)) return false;
  // 只读取首片开头，避免仅凭 200 的错误页面或不可达的媒体主机切换线路。
  const sample = await request(part.href, {
    signal, timeoutMs: 4500, redirect: "manual", allowPrivate: false,
    headers: { range: "bytes=0-1023" },
  });
  if (sample.status !== 206 || sample.url !== part.href ||
      !/^bytes 0-1023\/\d+$/.test(sample.headers.get("content-range") || "")) {
    sample.discard();
    return false;
  }
  const chunk = await readResponseLimited(sample, { signal, maxBytes: 1024, timeoutMs: 4500 });
  return chunk.length === 1024 && !/^\s*</.test(chunk.toString("utf8", 0, 32));
}

export class OfficialRouteRuntime extends SourceRuntime {
  constructor(options) {
    super(options);
    this.sourceHealth = options.sourceHealth;
    this.site = officialSites[this.meta.id];
    this.nextCheck = 0;
    this.publicOnly = true;
    this.abort = new AbortController();
  }

  startChecks() {
    if (this.timer || this.disposed) return;
    this.schedule(2000);
  }

  schedule(delay) {
    clearTimeout(this.timer);
    this.sourceHealth?.scheduled(this.meta.id, Date.now() + delay);
    this.timer = setTimeout(() => { void this.checkRoutes(); }, delay);
    this.timer.unref();
  }

  async probe(site, retry) {
    try {
      const response = await super.call("via", [site, "probe", []], 14_000);
      const valid = await verifyManifest(response?.url, site, this.abort.signal);
      if (!valid) this.pushLog("[线路] 播放清单或首片校验未通过");
      return valid;
    } catch (error) {
      if (networkFailure.has(error.code)) retry?.add(site);
      return false;
    }
  }

  async waitForLookups() {
    await delay(12_000, undefined, { signal: this.abort.signal });
  }

  async inspect() {
    const current = this.site;
    // 先独立核实，单个剧目异常、下架、权限限制都不应直接触发切换。
    if (await this.probe(current)) {
      this.pushLog("[线路] 当前线路验证通过 " + current);
      return true;
    }
    if (this.disposed) return false;
    const primary = officialSites[this.meta.id];
    // 当前备用域名也可能过期。先回测内置主站，主站仍不可用再查发布页。
    if (current !== primary && await this.probe(primary)) {
      if (this.disposed) return false;
      this.site = primary;
      this.pushLog("[线路] 主站验证通过，自动切换 " + current + " → " + primary);
      return true;
    }
    const listed = await super.call("officialRoutes", [], 10_000);
    if (!Array.isArray(listed)) return false;
    const candidates = [...new Set(listed.slice(0, 5))].filter(candidate =>
      candidate !== current && candidate !== primary && validRoute(this.meta.id, candidate));
    const retry = new Set();
    const check = async (sites, transient) => {
      for (const candidate of sites) {
        if (this.disposed) return false;
        if (!await this.probe(candidate, transient)) {
          this.pushLog("[线路] 验证未通过 " + candidate);
          continue;
        }
        if (this.disposed) return false;
        this.site = candidate;
        this.pushLog("[线路] 验证通过，自动切换 " + current + " → " + candidate);
        return true;
      }
      return false;
    };
    if (await check(candidates, retry)) return true;
    // 请求超时后系统解析仍可能占着工作线程。等积压释放后只复测一次受影响的
    // 黄桃候选，不再解析主站和公告。复用在途检查，前台仍按原超时预算退出。
    if (this.meta.id === "huangtao" && retry.size && !this.disposed) {
      this.pushLog("[线路] 黄桃候选网络超时，12 秒后复测");
      await this.waitForLookups();
      return check(retry);
    }
    return false;
  }

  checkRoutes() {
    if (this.checking) return this.checking;
    if (this.disposed) return Promise.resolve(false);
    if (Date.now() < this.nextCheck) {
      if (this.timer) this.schedule(this.nextCheck - Date.now() + 1000);
      return Promise.resolve(false);
    }
    const previous = this.site, sample = this.sourceHealth?.sample(this.meta.id, "stream");
    this.checking = this.inspect().catch(() => false).then(ok => {
      this.failed = !ok;
      if (!this.disposed) {
        if (ok) sample?.success(this.site === officialSites[this.meta.id] ? "primary" : "backup", previous !== this.site);
        else sample?.failure();
      }
      if (!ok && !this.disposed) this.pushLog("[线路] 暂无通过验证的新线路，保留当前地址");
      return ok;
    }).finally(() => {
      this.nextCheck = Date.now() + COOLDOWN;
      this.checking = null;
      if (this.timer && !this.disposed) this.schedule(this.failed ? COOLDOWN + 1000 : INTERVAL);
    });
    return this.checking;
  }

  async call(method, args = [], timeoutMs = 40000) {
    if (!methods.has(method)) return super.call(method, args, timeoutMs);
    const start = Date.now(), previous = this.site;
    const invoke = (origin, limit) => super.call("via", [origin, method, args], limit);
    try {
      return await invoke(previous, timeoutMs);
    } catch (err) {
      if (!networkFailure.has(err.code) && err.code !== "INVALID_RESPONSE" &&
          !(method === "home" && ["HTTP_403","HTTP_404"].includes(err.code))) throw err;
      // 并发失败共用一次探测。即使本次调用预算用完，后台仍可为后续请求选线。
      if (this.site === previous) {
        const checking = this.checkRoutes();
        if (method === "play" && err.code !== "ROUTE_LOOKUP") throw err;
        const budget = Math.min(18_000, timeoutMs - (Date.now() - start) - 2500);
        if (budget <= 0) throw err;
        let timer;
        try { await Promise.race([checking, new Promise(resolve => { timer = setTimeout(resolve, budget); })]); }
        finally { clearTimeout(timer); }
      }
      const left = timeoutMs - (Date.now() - start);
      if (previous === this.site || left < 1000 || (method === "play" && err.code !== "ROUTE_LOOKUP")) throw err;
      return invoke(this.site, left);
    }
  }

  dispose() {
    clearTimeout(this.timer);
    this.sourceHealth?.scheduled(this.meta.id, null);
    this.abort.abort();
    super.dispose();
  }
}
