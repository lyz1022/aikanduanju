// 只给随镜像发布的黄果和黄桃适配器使用。公布页只提供数据，不从远端加载代码或凭据。
import { setTimeout as delay } from "node:timers/promises";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { SourceRuntime } from "./runtime.mjs";
import { transportCause, verifyManifest } from "./route-cdn.mjs";
import { safeFetch } from "../net.mjs";
import { PROBE_INTERVAL_MS, ProbeRotation, retryDelay, unavailableSample } from "../stream-probes.mjs";
import { normalizePlatformRules, officialSites, platformDefaults, validRoute } from "./platform-rules.mjs";
export { officialSites, validRoute, verifyManifest };

const COOLDOWN = 3 * 60_000;
const networkFailure = new Set(["HTTP_0","TIMEOUT","ROUTE_LOOKUP","HTTP_500","HTTP_502","HTTP_503","HTTP_504"]);
const methods = new Set(["home", "category", "search", "detail", "play"]);

// 只保存站点来源，不保存签名地址、剧号、会话或授权。缓存只决定复检次序。
function readRoute(file, source) {
  if (!file) return;
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > 512 || stat.nlink !== 1) return;
    const saved = JSON.parse(fs.readFileSync(fd, "utf8"));
    if (saved?.source === source && saved.version === 1 && validRoute(source, saved.site) &&
        Number.isSafeInteger(saved.at) && saved.at > 0 && saved.at <= Date.now()) return saved;
  } catch { /* 冷启动或缓存不可用时继续用内置入口。 */ }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}

function saveRoute(file, source, site, switchedAt) {
  if (!file || !validRoute(source, site)) return;
  const prior = readRoute(file,source);
  if (prior?.site === site && (prior.switchedAt ?? null) === switchedAt) return;
  const temp = file+"."+randomUUID()+".tmp";
  fs.writeFileSync(temp, JSON.stringify({version:1,source,site,at:Date.now(),switchedAt}), {mode:0o600, flag:"wx", flush:true});
  try { fs.renameSync(temp,file); }
  catch(error) { fs.unlinkSync(temp); throw error; }
}

export class OfficialRouteRuntime extends SourceRuntime {
  constructor(options) {
    super(options);
    this.sourceHealth = options.sourceHealth;
    this.rules = normalizePlatformRules(this.meta.id, options.rules);
    this.site = this.rules.primary;
    this.routeFile = options.dataDir && this.site ? path.join(options.dataDir, "verified-route-"+this.meta.id+".json") : null;
    const prior = readRoute(this.routeFile,this.meta.id);
    // 旧缓存不能覆盖管理员指定的主站，也不能绕过禁用自动换线。
    const original = platformDefaults(this.meta.id);
    const originalRoutes = this.site === original.primary && this.rules.publisher === original.publisher &&
      this.rules.backups.length === original.backups.length && this.rules.backups.every((site,i)=>site === original.backups[i]);
    this.preferred = this.rules.autoSwitch && prior?.site !== this.site && (originalRoutes || this.rules.backups.includes(prior?.site))
      && this.site === original.primary ? prior?.site : null;
    this.lastSwitchAt = Number.isSafeInteger(prior?.switchedAt) && prior.switchedAt > 0 && prior.switchedAt <= prior.at
      ? prior.switchedAt : null;
    // 连续成功只能来自本次运行中的定时复检。重启不把缓存当成一次成功。
    this.primaryState = {primary:"unknown", primaryCheckedAt:null, primaryCause:"", primarySuccesses:0};
    this.primaryRotation = new ProbeRotation();
    this.nextCheck = 0;
    this.rotation = new ProbeRotation();
    this.failedChecks = 0;
    this.probeRequest = safeFetch;
    this.publicOnly = true;
    this.abort = new AbortController();
  }

  startChecks() {
    if (this.timer || this.disposed) return;
    this.schedule(2000);
  }

  schedule(delay) {
    clearTimeout(this.timer);
    const due = Date.now() + delay;
    this.sourceHealth?.scheduled(this.meta.id, due);
    this.timer = setTimeout(() => {
      if (this.disposed) return;
      const left = Math.max(due, this.nextCheck) - Date.now();
      if (left > 0) return this.schedule(left);
      void this.checkRoutes({scheduled:true});
    }, delay);
    this.timer.unref();
  }

  async probe(site, retry, round = { failures: new Set() }) {
    let items;
    const report = {catalog:"unknown", cause:"ROUTE_SAMPLE"};
    (round.sites ??= new Map()).set(site, report);
    try {
      const list = await super.call("via", [site, "probeList", [], this.rules], 6000);
      if (!list?.length) {
        report.cause = "ROUTE_CATALOG";
        report.catalog = "failed";
        return false;
      }
      report.catalog = "ok";
      // 同一轮恢复复检只取一部。候选首页换了顺序时，仍按原剧号和剧名核实详情。
      if (round.primaryOnly) items = this.primaryRotation.candidates(list).slice(0, 1);
      else items = round.recoverySample ? [round.recoverySample] : this.rotation.candidates(list);
    } catch (error) {
      report.catalog = "failed";
      report.cause = transportCause(error, "ROUTE_CATALOG");
      if (networkFailure.has(error.code)) retry?.add(site);
      return false;
    }
    const limit = round.recovering || round.hintOnly || round.failures.size >= 3 ? 1 : 3 - round.failures.size;
    let attempts = 0;
    for (const item of items) {
      if (this.disposed || attempts >= limit) break;
      (round.primaryOnly ? this.primaryRotation : this.rotation).mark(item.id);
      let response;
      try {
        response = await super.call("via", [site, "probe", [item], this.rules], 10_000);
      } catch (error) {
        if (!attempts && networkFailure.has(error.code)) retry?.add(site);
        if (!attempts && !unavailableSample(error)) report.cause = transportCause(error,"ROUTE_CATALOG");
        continue;
      }
      if (this.disposed) break;
      if (response?.streamError && unavailableSample({code:response.streamError})) continue;
      attempts++;
      retry?.delete(site);
      if (round.recovering) round.recoverySample = item;
      let cause = transportCause(response, response?.streamError ? "ROUTE_PLAYBACK" : "ROUTE_MANIFEST");
      if (!response?.streamError && await verifyManifest(response?.url, site, this.abort.signal, this.probeRequest,
          {source:this.meta.id, rules:this.rules, failed:code=>{ cause = code; }})) {
        report.cause = "";
        return true;
      }
      if (this.disposed) return false;
      report.cause = cause;
      round.streamCause = cause;
      round.failures.add(item.id);
      this.pushLog("[线路] 取流校验未通过 "+cause);
    }
    return false;
  }

  async waitForLookups() {
    await delay(12_000, undefined, { signal: this.abort.signal });
  }

  async inspect(round) {
    const current = this.site, primary = this.rules.primary;
    const preferred = this.preferred;
    const retry = new Set();
    if (preferred) {
      // 缓存只作一次优先尝试，旧站失效不能用掉当前站的三部样本。
      const hint = {...round, failures:new Set(), hintOnly:true};
      if (await this.probe(preferred, retry, hint)) {
        if (this.disposed) return false;
        this.site = preferred;
        this.pushLog("[线路] 上次可用站点已重新验证");
        return true;
      }
      if (this.disposed) return false;
      if (round.recovering) round.recoverySample = hint.recoverySample;
    }
    if (await this.probe(current, null, round)) {
      this.pushLog("[线路] 当前线路验证通过");
      return true;
    }
    if (this.disposed || !this.rules.autoSwitch) return false;
    if (current !== primary && await this.probe(primary, null, round)) {
      if (this.disposed) return false;
      this.site = primary;
      this.pushLog("[线路] 自动切换至已验证的主站");
      return true;
    }
    if (this.disposed) return false;
    let listed;
    try { listed = await super.call("officialRoutes", [this.rules], 10_000); }
    catch (error) {
      if (this.meta.id !== "huangtao" || !retry.size || !networkFailure.has(error.code)) throw error;
      listed = [];
    }
    if (!Array.isArray(listed)) listed = [];
    // 对已发布的线路遵从本地备站次序及移除选择。新公告中的陌生站点仍逐站核验。
    const published = listed.slice(0,5);
    const {backups, trusted} = this.rules;
    const ordered = [...backups.filter(site=>published.includes(site)), ...published.filter(site=>!trusted.includes(site))];
    const candidates = [...new Set(ordered)].filter(candidate =>
      candidate !== current && candidate !== primary && candidate !== preferred && validRoute(this.meta.id, candidate));
    const check = async (sites, transient) => {
      for (const candidate of sites) {
        if (this.disposed) return false;
        if (!await this.probe(candidate, transient, round)) {
          this.pushLog("[线路] 候选验证未通过 " + (round.sites.get(candidate)?.cause || "ROUTE_CATALOG"));
          continue;
        }
        if (this.disposed) return false;
        this.site = candidate;
        this.pushLog("[线路] 验证通过，自动切换至备用站");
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

  // 定时复检主站只取一个样本，使用独立的轮换、失败样本与报告。
  // 不动当前请求的站点、取流统计、来源告警或排队状态。
  async recheckPrimary(main, round) {
    const sites = new Map();
    let ok = false, cause;
    try {
      ok = await this.probe(main, null, {sites, failures:new Set(), primaryOnly:true});
      cause = sites.get(main)?.cause;
    } catch (error) {
      cause = transportCause(error, "ROUTE_CATALOG");
    }
    if (this.disposed) return;
    const successes = ok ? this.primaryState.primarySuccesses + 1 : 0;
    this.primaryState = {primary:ok ? "ok" : "failed", primaryCheckedAt:Date.now(),
      primaryCause:ok ? "" : cause || "ROUTE_CATALOG", primarySuccesses:successes};
    if (successes >= 2) {
      this.site = main;
      round.returned = "confirmed";
      this.pushLog("[线路] 主站连续两轮验证通过，已切回主站");
    }
  }

  async selectRoute(round, scheduled) {
    const main = this.rules.primary;
    const ok = await this.inspect(round).catch(() => false);
    if (this.disposed) return false;
    const result = round.sites.get(main);
    if (result || (ok && this.site === main)) {
      // 本轮选线已经查过主站。备用故障时只需主站通过一次，无需再等一小时。
      const healthy = ok && this.site === main;
      this.primaryState = {primary:healthy ? "ok" : "failed", primaryCheckedAt:Date.now(),
        primaryCause:healthy ? "" : result?.cause || "ROUTE_CATALOG", primarySuccesses:healthy ? 1 : 0};
      if (healthy && round.from !== main) round.returned = "emergency";
    } else if (ok && scheduled && this.rules.autoReturn && this.site !== main && Date.now() >= this.primaryNextCheckAt()) {
      // 先让前台使用已经核实的备用站，不必等待可能超时的主站。
      this.preferred = null;
      round.ready?.();
      await this.recheckPrimary(main, round);
    }
    return ok;
  }

  primaryNextCheckAt() {
    const at = this.primaryState.primaryCheckedAt;
    return at === null ? 0 : at + PROBE_INTERVAL_MS;
  }

  checkRoutes({scheduled=false} = {}) {
    if (this.checking) return this.checking;
    if (this.disposed) return Promise.resolve(false);
    if (Date.now() < this.nextCheck) return Promise.resolve(false);
    const previous = this.site, id = this.meta.id;
    const sample = this.sourceHealth?.sample(id, "stream");
    const catalog = this.sourceHealth?.sample(id, "catalog");
    const round = {from:this.preferred || previous, sites:new Map(), failures:new Set(),
      recovering:this.sourceHealth?.streamOpen?.(id) ?? this.recovering};
    if (this.preferred) this.selection = new Promise(resolve=>{round.ready = resolve;});
    this.checking = this.selectRoute(round, scheduled).then(ok => {
      this.failedChecks = ok ? 0 : this.failedChecks + 1;
      this.recovering = !ok && (round.recovering || round.failures.size >= 3);
      if (!this.disposed) {
        const current = round.sites.get(previous);
        const others = [...round.sites.keys()].filter(site=>site!==previous);
        const changed = ok && this.site !== round.from;
        if (changed) this.lastSwitchAt = Date.now();
        // 重启复用上次站点时，候选核验通过，但没有发生新的切换。
        const selected = changed || this.site !== previous;
        const route = this.site === this.rules.primary ? "primary" : "backup";
        const last = round.sites.get(others.at(-1));
        this.sourceHealth?.routeCheck?.(id, {
          active:route, ...this.primaryState, returned:round.returned || null, lastSwitchAt:this.lastSwitchAt,
          primaryNextCheckAt:route === "primary" || !this.rules.autoReturn ? null
            : ok ? this.primaryNextCheckAt() || null : Date.now() + retryDelay(this.failedChecks),
          current:ok ? "ok" : current?.catalog || "unknown",
          candidate:selected ? "ok" : last ? "failed" : "unknown",
          cause:current?.cause || "",
          candidateCause:selected ? "" : last?.cause || "",
        });
        if (ok) {
          try { saveRoute(this.routeFile,id,this.site,this.lastSwitchAt); }
          catch { this.pushLog("[线路] 无法保存最近验证的站点"); }
          sample?.success(route, changed);
        } else if (round.failures.size >= 3) sample?.failure({code:round.streamCause},3);
        else if (round.recovering && round.failures.size) sample?.failure({code:round.streamCause});
        // 候选站即使列出了目录，也不代表前台当前站点可以访问。
        if (ok || current?.catalog === "ok") catalog?.success();
        else if (current?.catalog === "failed") catalog?.failure({code:current.cause});
        // 在途请求可能刚刚触发了新告警。保留旧请求不能清除新告警的保护，
        // 另起一轮复查，不能等到常规的一小时之后。
        if (ok && this.sourceHealth?.incidentOpen?.(id)) this.failedChecks = 1;
      }
      if (!ok && !this.disposed) this.pushLog("[线路] 暂无通过验证的新线路，保留当前地址");
      return ok;
    }).finally(() => {
      round.ready?.();
      this.selection = null;
      this.preferred = null;
      let delay = this.failedChecks ? retryDelay(this.failedChecks) : PROBE_INTERVAL_MS;
      // 前台额外验线不能不断推迟已排定的主站复检。
      const due = this.primaryNextCheckAt();
      if (!this.failedChecks && this.rules.autoReturn && this.site !== this.rules.primary && due) {
        delay = Math.min(delay, Math.max(1, due - Date.now()));
      }
      // 定时复检最多间隔一小时，用户访问失败仍能在原有冷却期后触发换线。
      this.nextCheck = Date.now() + Math.min(COOLDOWN, delay);
      this.checking = null;
      if (this.timer && !this.disposed) this.schedule(delay);
    });
    return this.checking;
  }

  async call(method, args = [], timeoutMs = 40000) {
    if (method === "officialRoutes") return super.call(method, [this.rules], timeoutMs);
    if (!methods.has(method)) return super.call(method, args, timeoutMs);
    const start = Date.now();
    if (this.preferred) {
      let timer;
      try {
        const pending = this.checkRoutes({scheduled:!!this.timer});
        await Promise.race([this.selection || pending,new Promise(resolve=>{
          timer=setTimeout(resolve,Math.min(8000,Math.floor(timeoutMs/2)));
        })]);
      } finally { clearTimeout(timer); }
      timeoutMs = Math.max(1,timeoutMs - (Date.now()-start));
    }
    const previous = this.site, invoked = Date.now();
    const invoke = (origin, limit) => super.call("via", [origin, method, args, this.rules], limit);
    try {
      return await invoke(previous, timeoutMs);
    } catch (err) {
      if (!networkFailure.has(err.code) && err.code !== "INVALID_RESPONSE" &&
          !(method === "home" && ["HTTP_403","HTTP_404"].includes(err.code))) throw err;
      // 并发失败共用一次探测。即使本次调用预算用完，后台仍可为后续请求选线。
      if (this.site === previous) {
        const checking = this.checkRoutes();
        if (method === "play" && err.code !== "ROUTE_LOOKUP") throw err;
        const budget = Math.min(18_000, timeoutMs - (Date.now() - invoked) - 2500);
        if (budget <= 0) throw err;
        let timer;
        try { await Promise.race([checking, new Promise(resolve => { timer = setTimeout(resolve, budget); })]); }
        finally { clearTimeout(timer); }
      }
      const left = timeoutMs - (Date.now() - invoked);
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
