// 来源包与应用版本分开。已启用的包、历史包、管理选择和签名清单作为同一个原子快照落盘。
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { fail } from "../errors.mjs";
import { ProbeSamples, readProbe, sampleError } from "./probe-samples.mjs";
import { posterDefaults } from "./poster-rules.mjs";
import { fetchHub } from "./hub-fetch.mjs";
import { HUB_PUBLIC_KEY } from "./hub-public-key.mjs";
import {
  HUB_MANIFEST_URL, HUB_MAX_MANIFEST_BYTES, HUB_ADAPTER_IDS, HUB_RULE_IDS,
  compareHubVersions, hubCompatible, hubPackageUrl, verifyHubManifest, verifyHubPackage, composeHubScript
} from "./hub-package.mjs";
import { normalizePlatformRules, officialSites } from "./platform-rules.mjs";

const DAY = 24 * 3600_000, FAST = 30 * 60_000;
const MAX_STATE = 32 * 1024 * 1024;
const supported = new Set([...HUB_RULE_IDS, ...HUB_ADAPTER_IDS]);
const modes = ["manual", "notify", "auto", "pinned"];
const route = id => Object.hasOwn(officialSites, id);
const invalid = message => { throw fail("BAD_INPUT", message); };
const protectedSource = message => { throw fail("PROTECTED", message); };
const text = e => {
  if (String(e?.code).startsWith("HUB_")) return "来源包校验未通过，请检查签名、版本和内容";
  if (e?.code === "BAD_INPUT") return "配置与来源规则不兼容，请检查线路或恢复默认设置";
  if (e?.code === "POSTER_PROBE") return "海报取图或解码未通过，保留当前版本";
  if (e?.code === "HUBNETWORK") return "无法读取 GitHub 上的数据源，请稍后重试";
  if (e?.code === "HUBSTORE") return "本机保存失败，未切换版本";
  return "来源试运行未通过，请检查目录、播放地址和首片";
};

function load(file) {
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile() || st.nlink !== 1 || st.size > MAX_STATE) throw new Error();
    const state = JSON.parse(fs.readFileSync(file, "utf8"));
    if (state.schema !== 1 || !state.rows || Array.isArray(state.rows) || typeof state.rows !== "object") throw new Error();
    for (const [id,row] of Object.entries(state.rows)) {
      if (!/^[a-z][a-z0-9_-]{0,63}$/.test(id) || !row || typeof row !== "object" || Array.isArray(row) ||
          row.mode!==undefined && !modes.includes(row.mode) ||
          row.log!==undefined && !Array.isArray(row.log) ||
          row.versions!==undefined && !Array.isArray(row.versions) ||
          row.lastCheckAt!==undefined && !Number.isSafeInteger(row.lastCheckAt)) throw new Error();
    }
    return state;
  } catch (error) {
    if (error.code === "ENOENT") return {schema:1, rows:{}};
    // 不把损坏或未知格式的文件当作空白配置写回。
    return {schema:1, rows:{}, locked:true};
  }
}

function save(file, state) {
  const body = JSON.stringify(state);
  const temp = file + "." + randomUUID() + ".tmp";
  let fd, created = false;
  try {
    if (Buffer.byteLength(body) > MAX_STATE) throw new Error();
    fd = fs.openSync(temp, "wx", 0o600);
    created = true;
    fs.writeFileSync(fd, body);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(temp, file);
    created = false;
  } catch { throw fail("HUBSTORE", "保存来源状态失败"); }
  finally {
    if (fd !== undefined) fs.closeSync(fd);
    if (created) fs.unlinkSync(temp);
  }
}

function settingsFor(id, raw = {}, override = {}) {
  if (HUB_RULE_IDS.includes(id) || route(id)) return normalizePlatformRules(id, raw, override);
  const {timeoutMs = 12000} = override;
  if (Object.keys(override).some(k => k !== "timeoutMs") ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs < 2000 || timeoutMs > 20000) invalid("超时须为 2–20 秒");
  return {timeoutMs};
}
function visibleSettings(rules) {
  const {primary="", publisher="", backups=[], trusted=[], publishers=[], timeoutMs, autoSwitch=true, autoReturn=true} = rules;
  return {primary,publisher,backups,trusted,publishers,timeoutMs,autoSwitch,autoReturn,localFirst:true};
}
function customSettings(id, base, settings) {
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) invalid("配置格式不正确");
  const fields = route(id) ? ["primary","publisher","backups","autoSwitch","autoReturn","timeoutMs"] : ["timeoutMs"];
  const values = {};
  for (const key of fields) {
    if (Object.hasOwn(settings,key) && JSON.stringify(settings[key]) !== JSON.stringify(base[key])) values[key] = settings[key];
  }
  if (settings.localFirst !== undefined && typeof settings.localFirst !== "boolean") invalid("本机优先选项不正确");
  return {override:values, localFirst:settings.localFirst !== false};
}

export class SourceHub {
  constructor(manager, {version, factory, publicKey = HUB_PUBLIC_KEY, fetch = fetchHub, now = Date.now,
    idle = () => true, writable = () => true, notify = () => {}, changed = () => {},
    probe = async spec => (await import("./hub-probe.mjs")).probeHubSource(spec)} = {}) {
    Object.assign(this,{manager,version,publicKey,fetch,now,idle,writable,notify,changed,probe});
    this.file = path.join(manager.dataDir,"source-hub.json");
    this.state = load(this.file);
    this.factory = new Map();
    this.quarantine = new Set();
    this.busy = false;
    this.checking = new Set();
    this.closed = false;
    if (factory) {
      const first = verifyHubManifest(factory.manifest,{publicKey});
      for (const entry of first.sources) {
        if (supported.has(entry.id)) this.factory.set(entry.id,verifyHubPackage(factory.packages[entry.id],entry));
      }
      this.initial = first;
    }
    this.manifest = this.initial;
    if (this.state.manifest) {
      try {
        const cached = verifyHubManifest(this.state.manifest,{publicKey});
        if (!this.initial || cached.sequence >= this.initial.sequence) {
          this.manifest = this.verifyNext(this.state.manifest);
        } else this.state.etag = "";
      } catch { this.state.locked = true; }
    }
    this.history = new Map();
    for (const [id,row] of Object.entries(this.state.rows)) {
      const versions = [];
      for (const record of Array.isArray(row?.versions) ? row.versions.slice(0,3) : []) {
        try {
          const signed = verifyHubManifest(record.manifest,{publicKey});
          const entry = signed.sources.find(s => s.id === id);
          if (!entry || record.digest !== entry.sha256 || !this.latest(id) || signed.sequence > this.manifest.sequence ||
              entry.adult !== this.latest(id).adult) throw new Error();
          versions.push({record,pkg:verifyHubPackage(record.raw,entry)});
        } catch {
          row.lastError = "本地源包未通过签名校验，已隔离";
          row.status = "failed";
        }
      }
      this.history.set(id, versions);
    }
  }

  verifyNext(raw) {
    return verifyHubManifest(raw, { publicKey:this.publicKey, sequence:this.manifest?.sequence || 0,
      previousHash:this.manifest?.hash, previousSources:this.manifest?.sources });
  }
  latest(id) { return this.manifest?.sources.find(s => s.id === id); }
  row(id) { return Object.hasOwn(this.state.rows,id) ? this.state.rows[id] : {}; }
  legacy(id) { return !this.row(id).official && this.base?.get(id)?.legacy; }
  mode(id) {
    return this.row(id).mode || (this.legacy(id) || this.manager.stateFor(id)?.builtinAuto === false ? "manual" : "auto");
  }
  active(id) {
    if (this.quarantine.has(id)) return this.factory.get(id);
    if (this.legacy(id)) return undefined;
    const digest = this.row(id).active;
    return this.history.get(id)?.find(h => h.record.digest === digest && hubCompatible(h.pkg,this.version))?.pkg ||
      this.factory.get(id);
  }
  owns(id) { return supported.has(id) || !!this.latest(id) && !this.conflict(id); }
  conflict(id) { return !!this.base?.has(id) && !supported.has(id); }
  disabled(id) { return !!this.row(id).disabled && id !== "hongguo"; }
  abnormal(id) { return !!(this.manager.health?.incidentOpen?.(id) || this.manager.health?.posterIncidentOpen?.(id)); }
  regressions(id,watch) {
    if (!watch || watch.until<=this.now()) return false;
    // 旧观察记录只覆盖目录/播放；升级前已异常的阶段不拿来判断新版本回归。
    if (!watch.baseline) return !!this.manager.health?.incidentOpen?.(id);
    const {source,poster}=watch.baseline;
    if (source && poster) return this.abnormal(id);
    return source && !!this.manager.health?.incidentOpen?.(id) ||
      poster && !!this.manager.health?.posterIncidentOpen?.(id);
  }
  due(id, now) {
    const row = this.row(id);
    if (this.disabled(id) || !["auto","notify"].includes(this.mode(id))) return 0;
    if (!row.lastCheckAt) return now ?? this.now();
    return row.lastCheckAt + (this.abnormal(id) ? FAST : DAY);
  }

  // 仅在启动和切换时合成运行时。原脚本仍由镜像提供，包不能替换宿主实现。
  build(id, pkg, row = this.row(id)) {
    const original = this.base.get(id);
    const base = original?.legacy && !row.official && !pkg ? {...original,...original.legacy} : original;
    if (this.conflict(id) || !pkg && !base || supported.has(id) && !base) protectedSource("来源标识冲突或缺少基础适配器");
    if (pkg && !hubCompatible(pkg,this.version)) protectedSource("请先升级爱看短剧");
    const rules = settingsFor(id, pkg?.rules, row.localFirst === false ? {} : row.override);
    const adult = pkg?.adult ?? /18[+＋]/.test(base.name);
    const name = pkg?.name || base.name;
    const entry = {...base, id, builtin:true, type:base?.type || "js", hasCategories:true, file:base?.file || "",
      version:pkg?.version || base.version, name:adult && !/18[+＋]/.test(name) ? name+"（18+）" : name,
      adult, rules, hub:true, updateUrl:""};
    if (supported.has(id) && compareHubVersions(this.version,"2.6.1") >= 0)
      entry.poster=pkg?.poster ?? posterDefaults(id);
    delete entry.legacy;
    const code = entry.type !== "js" ? "" : pkg ?
      composeHubScript(pkg,base ? fs.readFileSync(base.file,"utf8") : "") : fs.readFileSync(base.file,"utf8");
    if (code) Object.defineProperty(entry,"script",{value:code});
    return {id,entry,rules,code};
  }

  attach(registry) {
    this.base = new Map(registry);
    this.quarantine.clear();
    for (const id of new Set([...supported,...this.history.keys()])) {
      if (this.manager.disabledIds.has(id) || this.conflict(id)) continue;
      if (!this.base.has(id) && (!this.active(id) || supported.has(id))) continue;
      if (this.disabled(id)) { registry.delete(id); continue; }
      try {
        registry.set(id,this.build(id,this.active(id)).entry);
      } catch {
        this.quarantine.add(id);
        if (this.base.has(id)) registry.set(id,this.build(id,this.factory.get(id),{official:true}).entry);
        else registry.delete(id);
        this.row(id).lastError = "本机规则与来源版本冲突，已保留内置配置";
      }
    }
  }

  ids() {
    return [...new Set([...this.base.keys()].filter(id => supported.has(id))
      .concat(this.manifest?.sources.map(s=>s.id) || []))]
      .filter(id=>!this.manager.disabledIds.has(id) && !this.conflict(id) && (!supported.has(id)||this.base.has(id)));
  }
  describe(id) {
    const row = this.row(id), current = this.active(id), factory = this.factory.get(id), latest = this.latest(id);
    const base = this.base.get(id);
    const version = current?.version || this.legacy(id)?.version || base?.version || "";
    const installed = !!(current || base);
    const compatible = !latest || hubCompatible(latest,this.version);
    const updateAvailable = !!latest && (!version || compareHubVersions(latest.version,version) > 0);
    const rules = settingsFor(id,current?.rules);
    const defaults = visibleSettings(rules);
    const settings = {...defaults,...row.override,localFirst:row.localFirst !== false};
    const versions = this.legacy(id) ? [{version,active:true,builtin:false,changelog:"保留的旧版更新副本"}] : [];
    for (const item of [...(this.history.get(id)||[]).map(h=>h.pkg),factory||base]) {
      if (!item || versions.some(v=>v.version===item.version)) continue;
      versions.push({version:item.version,active:item.version===version,builtin:item===(factory||base),changelog:item.changelog||"内置版本"});
    }
    const lastError = this.state.locked ? "本机来源状态异常，已停止更新" : row.lastError || "";
    const probe=readProbe(row,this.now());
    const status = this.checking.has(id) ? "checking" : lastError ? "failed" :
      !compatible ? "incompatible" : row.pending ? "waiting" : probe?.status==="insufficient" ? "insufficient" :
      updateAvailable ? "available" : (row.status==="insufficient" ? "idle" : row.status || "idle");
    return {id,name:current?.name||base?.name||latest.name,adult:latest?.adult??/18[+＋]/.test(base?.name),
      version,installed,disabled:this.disabled(id),availableVersion:latest?.version||"",updateAvailable,
      compatible,changelog:latest?.changelog||"",mode:this.mode(id),status,lastError,probe,
      lastCheckAt:row.lastCheckAt||0,nextCheckAt:installed ? this.due(id) : 0,abnormal:this.abnormal(id),
      versions,settings,defaults,custom:Object.keys(row.override||{}).length>0 || row.localFirst===false,
      capabilities:{routes:route(id),timeout:true,disable:id!=="hongguo"},health:this.manager.health?.snapshot(id)||null,
      log:row.log||[], minAppVersion:latest?.minAppVersion,maxAppVersion:latest?.maxAppVersion};
  }
  view() {
    return {enabled:true,scheduler:!!this.timer,intervalHours:24,abnormalMinutes:30,lastCheckAt:this.state.lastCheckAt||0,
      sources:this.ids().map(id=>this.describe(id))};
  }

  commit(next) {
    if (this.state.locked || this.closed || !this.writable()) protectedSource("正在维护或来源配置异常，稍后再试");
    save(this.file,next);
    this.state = next;
  }
  patch(id,patch,action,version) {
    const row = {...this.row(id),...patch};
    if (action) row.log = [{at:this.now(),action,version:version||this.manager.get(id)?.version||"",message:patch.lastError||""},
      ...(row.log||[])].slice(0,20);
    this.commit({...this.state, rows:{...this.state.rows,[id]:row}});
  }
  announce(id,reason,probeReason) {
    const row = this.row(id), latest = this.latest(id);
    const version = ["available","failed","insufficient"].includes(reason) ? latest?.version : this.manager.get(id)?.version || latest?.version;
    try {
      this.notify({source:id,reason,...(probeReason && {probeReason}),version:version||"",at:this.now(),adult:latest?.adult??/18[+＋]/.test(this.base.get(id)?.name),
        name:latest?.name||this.base.get(id)?.name,sequence:row.lastCheckAt});
    } catch { console.warn(JSON.stringify({event:"source_notice_failed",id})); }
  }
  async check(ids,automatic=false) {
    const at = this.now();
    let digest, raw, etag;
    try {
      const response = await this.fetch(HUB_MANIFEST_URL,HUB_MAX_MANIFEST_BYTES,this.state.etag);
      raw = response.unchanged ? this.state.manifest : response.raw.toString("utf8");
      etag = (response.unchanged ? this.state.etag : response.etag) || "";
      digest = this.verifyNext(raw);
    } catch (e) {
      const lastError = text(e);
      const rows = {...this.state.rows};
      for (const id of ids) rows[id] = {...this.row(id),lastCheckAt:at,lastError,status:"failed"};
      this.commit({...this.state,rows,lastCheckAt:at,lastError});
      return ids.map(id=>({id,status:"failed",message:lastError}));
    }
    const rows = {...this.state.rows};
    const notices = [];
    for (const id of ids) {
      const row = this.row(id), latest = digest.sources.find(s=>s.id===id);
      const update = latest && compareHubVersions(latest.version, this.describe(id).version)>0;
      const status = latest && !hubCompatible(latest,this.version) ? "incompatible" : update ? "available" : "idle";
      const pending = status!=="available" ? false :
        automatic && this.mode(id)==="auto" && !row.pending ? "auto" : row.pending;
      const notice = update && row.notified !== latest.sha256 && this.mode(id)==="notify";
      const replaced=this.latest(id)?.sha256!==latest?.sha256 && ["apply","install"].includes(row.probe?.action);
      rows[id] = {...row,lastCheckAt:at,lastError:"",status,pending,...(notice?{notified:latest.sha256}:{}),
        ...(replaced && {probe:null,probeNotice:null})};
      if (notice) notices.push(id);
    }
    this.commit({...this.state,rows,lastCheckAt:at,manifest:raw,etag,lastError:""});
    this.manifest = digest;
    for (const id of notices) this.announce(id,"available");
    return ids.map(id=>({id,status:this.row(id).status}));
  }

  // 发布前后都复核空闲状态。版本先持久化，再替换这一个源的运行时，过程不跨异步边界。
  switch(id,patch,versions,action) {
    if (!this.idle() || this.closed) throw fail("BUSY","播放、下载或备份正在进行");
    const previous = this.state, before = this.history.get(id);
    const digest = Object.hasOwn(patch,"active") ? patch.active : this.row(id).active;
    const version = versions.find(v=>v.record.digest===digest)?.pkg.version ||
      (!patch.official && this.legacy(id)?.version) || this.factory.get(id)?.version || this.base.get(id)?.version;
    const stale=["rollback","reverted","reset","defaults"].includes(action);
    this.patch(id,{pending:false,lastError:"",status:"updated",probeNotice:null,...(stale && {probe:null}),
      ...patch,versions:versions.map(v=>v.record)},action,version);
    this.history.set(id,versions);
    try {
      this.manager.reloadHub(id);
      if (!this.disabled(id) && (this.quarantine.has(id) || !this.manager.get(id)?.hub || this.manager.get(id)?.version !== version)) throw new Error("激活后来源不匹配");
      this.changed(id,this.manager.get(id)?.rules);
    } catch (error) {
      this.commit(previous);
      this.history.set(id,before||[]);
      this.manager.reloadHub(id);
      this.changed(id,this.manager.get(id)?.rules);
      throw error;
    }
    if (["rollback","reverted","updated","installed"].includes(action)) this.announce(id,action);
    return {id,status:action};
  }
  async verify(id,pkg,row,action) {
    const spec = this.build(id,pkg,row);
    const previous = this.manager.get(id)?.rules;
    const samples = new ProbeSamples(id,row,this.now());
    const verified = id==="huolong" ? this.manager.runtimes?.get(id)?.verifiedSamples?.() : undefined;
    let report;
    try {
      report = await this.probe({...spec,previous,samples,verified});
      if (!report?.catalog || !report.detail || !report.stream)
        throw sampleError(!report?.catalog ? "catalog" : !report.detail ? "detail" : "stream");
      if (spec.entry.poster && report.poster!==true) throw sampleError("poster");
      if (report.search==="unverified" && (previous?.site!==spec.rules.site ||
          previous?.paths?.search!==spec.rules.paths?.search || previous?.fields?.search!==spec.rules.fields?.search ||
          previous?.fields?.results!==spec.rules.fields?.results)) throw sampleError("search");
    } catch (err) {
      const snapshot=samples.snapshot(action,this.now(),err);
      this.patch(id,snapshot);
      // 外部错误只保留白名单原因，不把剧名、地址或上游消息带回页面。
      const probe=readProbe(snapshot,snapshot.probe.at);
      throw Object.assign(fail("SOURCE_LOAD",probe.message),{probe});
    }
    this.patch(id,samples.snapshot(action,this.now(),null,report.search));
    return report.search==="unverified" ? "目录、详情与首片可用，网页搜索暂未核实" : "";
  }
  async apply(id,install=false,automatic=false,defer=false) {
    const view = this.describe(id);
    if (view.disabled || view.mode === "pinned" || install === view.installed || !view.updateAvailable)
      return {id,status:"skipped"};
    if (!view.compatible) return {id,status:"incompatible"};
    const wait = () => {
      this.patch(id,{pending:install?"install":automatic?"auto":"apply",pendingDigest:this.latest(id).sha256,lastError:""});
      if (!automatic) this.resumeManual();
      return {id,status:"waiting",message:"等待播放和下载空闲"};
    };
    if (defer || !this.idle()) return wait();
    const latest = this.latest(id);
    const response = await this.fetch(hubPackageUrl(latest),latest.bytes);
    const pkg = verifyHubPackage(response.raw,latest);
    const record = {manifest:this.state.manifest,raw:response.raw.toString("utf8"),digest:latest.sha256};
    const note = await this.verify(id,pkg,this.row(id),install?"install":"apply");
    if (!this.idle()) return wait();
    const prior = this.row(id).active || "factory";
    const history = (this.history.get(id)||[]).filter(v=>v.pkg.version!==pkg.version);
    const versions = [{record,pkg},...history.filter(v=>v.record.digest===prior),
      ...history.filter(v=>v.record.digest!==prior)].slice(0,3);
    // 没有健康基线时只记录新版本，不把升级前就存在的故障算作版本回归。
    const baseline={source:!this.manager.health?.incidentOpen?.(id),poster:!this.manager.health?.posterIncidentOpen?.(id)};
    const watch = !install && (baseline.source || baseline.poster) ? {prior,until:this.now()+DAY,baseline} : null;
    const result = this.switch(id,{active:latest.sha256,watch,official:true},versions,install?"installed":"updated");
    return note ? {...result,message:"已更新。"+note} : result;
  }
  async local(action,id,body) {
    const row=this.row(id), current=this.active(id), history=this.history.get(id)||[];
    if (action==="mode") {
      if (!modes.includes(body.mode)) invalid("未知的更新策略");
      this.patch(id,{mode:body.mode,pending:false},action);
      return {id,status:"saved"};
    }
    if (action==="disable" || action==="enable") {
      if (id==="hongguo") protectedSource("须保留默认首页");
      return this.switch(id,{disabled:action==="disable",watch:null},history,action);
    }
    if (["reset","rollback","reverted"].includes(action)) {
      const factory = this.factory.get(id)?.version || this.base.get(id)?.version;
      const useBase = action==="reset" || body.version===factory && factory;
      const target = !useBase && history.find(h=>h.pkg.version===body.version);
      if (!target && (!useBase || !factory)) invalid("未找到可回退的版本");
      const pkg = target ? target.pkg : this.factory.get(id);
      const patch = {mode:"pinned",official:true,active:target ? target.record.digest : null,watch:null};
      if (action==="reset") Object.assign(patch,{override:{},localFirst:true});
      this.build(id,pkg,{...row,...patch});
      return this.switch(id,patch,history,action);
    }
    const rules = settingsFor(id,current?.rules);
    const patch = action==="defaults" ? {override:{},localFirst:true} : customSettings(id,visibleSettings(rules),body.settings);
    settingsFor(id,current?.rules,patch.override);
    const note = action==="defaults" ? "" : await this.verify(id,current,{...row,...patch},action);
    if (action==="test") return {id,status:"passed",message:note||(this.manager.get(id)?.poster ? "目录、详情、海报和首片均可读取" : "目录、详情和首片均可读取")};
    return this.switch(id,{...patch,watch:null},history,action);
  }
  async run(action,id,body,automatic,defer=false) {
    this.checking.add(id);
    try {
      if (action==="apply" || action==="install") return await this.apply(id,action==="install",automatic,defer);
      return await this.local(action,id,body);
    } catch (err) {
      if (["BAD_INPUT","PROTECTED","BUSY","HUBSTORE"].includes(err?.code) && !automatic) throw err;
      const message = err.probe?.message || text(err);
      const status = err.probe?.status==="insufficient" ? "insufficient" : "failed";
      if (action!=="test" && action!=="configure" && this.writable() && !this.closed) {
        const notice=JSON.stringify([this.latest(id)?.sha256,status,status==="failed"?message:""]);
        const alert=this.row(id).probeNotice!==notice;
        this.patch(id,{pending:false,lastError:status==="failed"?message:"",status,probeNotice:notice},status,this.latest(id)?.version);
        if (alert) this.announce(id,status,err.probe?.reason);
      }
      return {id,status,message};
    } finally { this.checking.delete(id); }
  }
  async execute(body={}) {
    const {id,action} = body;
    const batch = ["check","apply"].includes(action);
    if (!batch && !["install","enable","disable","reset","rollback","configure","test","defaults","mode"].includes(action))
      invalid("未知操作");
    if (this.busy || this.closed) throw fail("BUSY","来源更新正在进行");
    if (this.state.locked || !this.writable()) protectedSource("正在维护或来源配置异常，稍后再试");
    const all = this.ids();
    if (id !== undefined && !all.includes(id) || !batch && !id) invalid("未知来源");
    if (id && !this.describe(id).installed && action!=="install") invalid("请先安装来源");
    const ids=id?[id]:all.filter(k=>{const v=this.describe(k);return v.installed&&!v.disabled&&(!v.adult||body.adult===true);});
    this.busy = true;
    try {
      let results = [];
      if (action==="check" || action==="apply" && !this.state.manifest) results=await this.check(ids);
      if (action!=="check" && !results.some(r=>r.status==="failed")) {
        results=[];
        // 批量试运行逐个进行。超过本次请求的时间预算后，剩余源按已确认的摘要排队。
        const deadline = this.now()+45000;
        for (const key of ids) results.push(await this.run(action,key,body,false,!id && this.now()>=deadline));
      }
      return {ok:true,results,hub:this.view()};
    } finally { this.busy = false; }
  }
  // 即便关闭了定时查新，已由管理员明确点选的待更新版本仍能在空闲时完成。
  resumeManual() {
    if (this.closed || this.manualTimer || this.timer ||
        !Object.values(this.state.rows).some(r=>["install","apply"].includes(r.pending))) return;
    this.manualTimer=setTimeout(async()=>{
      this.manualTimer=null;
      try { await this.tick(true); }
      catch { console.warn(JSON.stringify({event:"source_manual_retry_failed"})); }
      finally { this.resumeManual(); }
    },60000);
    this.manualTimer.unref?.();
  }
  async tick(onlyManual=false) {
    if (this.busy || this.closed || this.state.locked || !this.writable()) return;
    this.busy = true;
    try {
      const ids = this.ids().filter(id=>!this.disabled(id) && (this.base.has(id)||this.active(id)));
      // 首次检查以本轮开始时刻为准，避免两次读时钟跨毫秒漏掉刚启用的源。
      const now = this.now();
      const due = ids.filter(id=>{
        const at = this.due(id,now);
        return at > 0 && at <= now;
      });
      if (!onlyManual && due.length) await this.check(due,true);
      if (this.closed || !this.idle() || !this.writable()) return;
      for (const id of this.ids()) {
        if (!this.idle() || this.closed || !this.writable()) break;
        if (this.disabled(id)) continue;
        const row = this.row(id);
        if (onlyManual && !["apply","install"].includes(row.pending)) continue;
        if (!onlyManual && this.regressions(id,row.watch)) {
          const version = row.watch.prior === "factory" ? this.factory.get(id)?.version || this.base.get(id)?.version :
            this.history.get(id)?.find(h=>h.record.digest===row.watch.prior)?.pkg.version;
          if (version) await this.run("reverted",id,{version},true);
          continue;
        }
        if (!row.pending) continue;
        const latest=this.latest(id);
        if (row.pending!=="auto" && row.pendingDigest!==latest?.sha256 ||
            row.pending==="auto" && this.mode(id)!=="auto" || !latest || !hubCompatible(latest,this.version)) {
          this.patch(id,{pending:false});
          continue;
        }
        await this.run(row.pending==="install"?"install":"apply",id,{},row.pending==="auto");
      }
    } finally { this.busy = false; }
  }
  start(delay) {
    if (this.timer) return;
    const run=()=>this.tick().catch(()=>console.warn(JSON.stringify({event:"source_hub_check_failed"})));
    this.initialTimer=setTimeout(run,delay);
    this.timer=setInterval(run,60_000);
    this.initialTimer.unref?.();
    this.timer.unref?.();
  }
  stop() {
    clearTimeout(this.initialTimer);
    clearTimeout(this.manualTimer);
    this.manualTimer=null;
    clearInterval(this.timer);
    this.timer=null;
  }
}
