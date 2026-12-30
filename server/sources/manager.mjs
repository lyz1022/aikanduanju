import { archivedSources, isArchivedSource } from "../source-archive.mjs";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { SourceRuntime, parseMeta, validateMeta, readResponseLimited } from "./runtime.mjs";
import { fail } from "../errors.mjs";
import { OfficialRouteRuntime, officialSites } from "./official-routes.mjs";
import { createHuangdouRuntime } from "./huangdou.mjs";
import { safeFetch, PRIVATE_FETCH_ALLOWED } from "../net.mjs";
import { createHuolongRuntime } from "./huolong.mjs";
import { createHuangjuRuntime } from "./huangju.mjs";
import { createLinkedMedia } from "./linked-media.mjs";
import { SourceHub } from "./hub.mjs";
import { createSourceHealth } from "../source-health.mjs";

const BUILTIN_ID = "hongguo";
const MAX_SOURCE_BYTES = 2 * 1024 * 1024;
const DOWNLOAD_TIMEOUT = 15000;
const SELF_TEST_TIMEOUT = 30000;
const STATE_FILE = "sources-state.json";
const AUTO_UPDATE_CONCURRENCY = 2;
// 七猫、西饭 2.6.1 版只增加签名字段投影。旧更新副本依然需要逐字节匹配已审核的镜像脚本与本机登记。
const APPROVED_BUILTINS = new Map([
  ["qimao", "05351a3e217cdc34fb7bb32b6274495d7da4ff78ec03f03406d2a9366277aec9"],
  ["xifan", "ed4c3eb1c7a602cb267c900c8084275948fc44b247c5e8c19853a065e5d6392a"],
]);

function builtinUrl(id) {
  return "https://raw.githubusercontent.com/kid941005/hongguo-web/main/sources/builtin/" + id + ".js";
}

function updatePolicy(entry, saved) {
  const url = entry.builtin ? entry.approvedUrl : saved.url || entry.updateUrl;
  const updateable = entry.type === "js" && Boolean(url) && isHttps(url);
  const autoUpdate = updateable && (entry.builtin ? saved.builtinAuto === true : saved.autoUpdate !== false);
  return { url, updateable, autoUpdate };
}

function sha256(text) {
  return crypto.createHash("sha256").update(String(text), "utf8").digest("hex");
}

function versionParts(version) {
  const match = /^(\d{1,9})\.(\d{1,9})\.(\d{1,9})/.exec(String(version || ""));
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : [0, 0, 0];
}

export function compareVersions(a, b) {
  const left = versionParts(a);
  const right = versionParts(b);
  for (let index = 0; index < 3; index += 1) {
    if (left[index] !== right[index]) return left[index] < right[index] ? -1 : 1;
  }
  return 0;
}

function isHttps(url) {
  try {
    return new URL(String(url)).protocol === "https:";
  } catch {
    return false;
  }
}

function safeFileName(id) {
  return String(id).replace(/[^\w.\-]/g, "_");
}
function errorText(error) {
  return String((error && error.message) || error || "未知错误");
}

function isMissing(error) {
  return Boolean(error && error.code === "ENOENT");
}

function uniqueSiblingFile(file, tag) {
  const stamp = Date.now().toString(36) + "-" + crypto.randomBytes(6).toString("hex");
  return path.join(path.dirname(file), "." + path.basename(file) + "." + tag + "-" + stamp);
}

// 独占创建临时文件并落盘，避免覆盖已有文件或只在页缓存里留下半截内容。
function writeFileDurable(file, content, encoding) {
  const fd = fs.openSync(file, "wx", 0o600);
  let closed = false;
  try {
    fs.writeFileSync(fd, content, encoding);
    try { fs.fsyncSync(fd); }
    catch (error) {
      if (!["EINVAL", "ENOTSUP", "EPERM", "ENOSYS"].includes(error && error.code)) throw error;
    }
    fs.closeSync(fd);
    closed = true;
  } finally {
    if (!closed) { try { fs.closeSync(fd); } catch {} }
  }
}

// 优先原子覆盖（rename）；某些文件系统/Windows 在目标存在时 rename 失败，则先把旧文件挪开再换入，
// 第二步失败时把旧文件挪回原位，绝不先删除旧文件。
function replaceFileWithFallback(tempFile, targetFile, targetExists) {
  try {
    fs.renameSync(tempFile, targetFile);
    return { mode: "rename", displacedFile: "" };
  } catch (firstError) {
    if (!targetExists || !fs.existsSync(targetFile)) throw firstError;
    const displacedFile = uniqueSiblingFile(targetFile, "displaced");
    let movedOld = false;
    try {
      fs.renameSync(targetFile, displacedFile);
      movedOld = true;
      fs.renameSync(tempFile, targetFile);
      return { mode: "swap", displacedFile };
    } catch (error) {
      if (movedOld && !fs.existsSync(targetFile)) {
        try { fs.renameSync(displacedFile, targetFile); }
        catch (restoreError) {
          error.restoreError = restoreError;
          error.displacedFile = displacedFile;
        }
      } else if (movedOld) {
        error.displacedFile = displacedFile;
      }
      throw error;
    }
  }
}

// 源管理：内置源 + data 目录中的用户源 + 更新状态。
// 内置更新副本与导入源分目录保存；导入不能冒用内置源标识。
export class SourceManager {
  constructor({ builtinDir, dataDir, db, hub, disabledSources = process.env.DISABLED_SOURCES || "" }) {
    this.disabledIds = new Set([...archivedSources, ...disabledSources.split(",").map(id => id.trim()).filter(Boolean)]);
    this.disabledIds.delete(BUILTIN_ID); // 保留默认来源，保证已停用的历史选择有可用入口。
    this.builtinDir = builtinDir;
    this.dataDir = dataDir;
    this.linkedMedia = createLinkedMedia(dataDir);
    this.userDir = path.join(dataDir, "sources");
    this.builtinUpdatesDir = path.join(dataDir, "builtin-source-updates");
    this.configPath = path.join(dataDir, "config.json");
    this.statePath = path.join(dataDir, STATE_FILE);
    this.registry = new Map();
    this.runtimes = new Map();
    this.state = null;
    this.updatingIds = new Set();
    this.updateBatches = new Map();
    this.autoUpdateTimers = [];
    fs.mkdirSync(this.userDir, { recursive: true });
    if (hub) this.hub = new SourceHub(this,hub);
    this.scan();
    const threshold = Number(process.env.PLAYBACK_ALERT_THRESHOLD);
    this.health = createSourceHealth({db, threshold:Number.isFinite(threshold) && threshold>=1 ? Math.floor(threshold) : 3});
  }

  readState() {
    if (this.state === null) {
      let parsed = {};
      try {
        parsed = JSON.parse(fs.readFileSync(this.statePath, "utf8"));
      } catch {
        parsed = {};
      }
      this.state = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    }
    return this.state;
  }

  writeState(state) {
    fs.mkdirSync(this.dataDir, { recursive: true });
    const temporary = uniqueSiblingFile(this.statePath, "tmp");
    let failure = null;
    try {
      writeFileDurable(temporary, JSON.stringify(state, null, 2));
      fs.renameSync(temporary, this.statePath);
    } catch (error) {
      failure = error;
    }
    if (failure) {
      let cleanupError = null;
      try { fs.unlinkSync(temporary); } catch (error) { if (!isMissing(error)) cleanupError = error; }
      if (cleanupError) failure.cleanupError = cleanupError;
      throw failure;
    }
    this.state = state;
  }

  // 失败现场写入 dataDir/source-diagnostics（不在 sources/*.js 扫描范围）。诊断本身写失败也要显式返回，避免吞掉。
  writeDiagnostic(operation, details) {
    try {
      const dir = path.join(this.dataDir, "source-diagnostics");
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, "source-" + String(operation).replace(/[^\w.\-]/g, "_") + "-" + Date.now() + "-" + crypto.randomBytes(6).toString("hex") + ".json");
      fs.writeFileSync(file, JSON.stringify({ at: new Date().toISOString(), operation, ...details }, null, 2));
      return { file, error: null };
    } catch (error) {
      return { file: "", error: errorText(error) };
    }
  }

  diagNote(diag) {
    if (diag && diag.file) return "；诊断: " + diag.file;
    return "；诊断写入失败: " + ((diag && diag.error) || "未知错误");
  }

  cleanupFiles(files) {
    const errors = [];
    for (const file of files) {
      if (!file) continue;
      try { fs.unlinkSync(file); }
      catch (error) { if (!isMissing(error)) errors.push({ file, error }); }
    }
    return errors;
  }

  stateFor(id) {
    const state = this.readState();
    return state[id] || null;
  }

  patchState(id, patch) {
    const state = { ...this.readState() };
    state[id] = { ...(state[id] || {}), ...patch };
    this.writeState(state);
    return state[id];
  }

  deleteState(id) {
    const state = { ...this.readState() };
    if (Object.prototype.hasOwnProperty.call(state, id)) {
      delete state[id];
      this.writeState(state);
    }
  }

  readActive() {
    try {
      const config = JSON.parse(fs.readFileSync(this.configPath, "utf8"));
      return typeof config.activeId === "string" ? config.activeId : BUILTIN_ID;
    } catch {
      return BUILTIN_ID;
    }
  }

  writeActive(id) {
    fs.mkdirSync(this.dataDir, { recursive: true });
    let config = {};
    try { config = JSON.parse(fs.readFileSync(this.configPath, "utf8")); } catch {}
    config.activeId = id;
    fs.writeFileSync(this.configPath, JSON.stringify(config, null, 2));
  }

  applyBuiltinCopy(entry, original) {
    const { id } = entry;
    if (!APPROVED_BUILTINS.has(id) || entry.updateUrl !== builtinUrl(id) ||
        sha256(original.replace(/\r\n/g, "\n")) !== APPROVED_BUILTINS.get(id)) return;
    entry.approvedUrl = builtinUrl(id);
    const saved = this.stateFor(id);
    if (!saved?.builtinHash) return;
    const file = path.join(this.builtinUpdatesDir, id + ".js");
    try {
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.size > MAX_SOURCE_BYTES) return;
      const code = fs.readFileSync(file, "utf8");
      const { meta, problems } = validateMeta(code);
      if (problems.length || meta.id !== id || meta.updateUrl !== entry.approvedUrl ||
          compareVersions(meta.version, entry.version) <= 0 || sha256(code) !== saved.builtinHash) return;
      entry.file = file;
      entry.version = meta.version;
      entry.builtinHash = saved.builtinHash;
    } catch (error) {
      if (!isMissing(error)) console.warn(JSON.stringify({ event: "source_copy_unavailable", id }));
    }
  }

  scan() {
    const registry = new Map();
    registry.set(BUILTIN_ID, {
      id: BUILTIN_ID,
      name: "红果短剧",
      version: "1.0.0",
      type: "builtin",
      builtin: true,
      file: "",
      hasCategories: true,
      updateUrl: "",
    });

    const readDirectory = (directory, builtin) => {
      let names = [];
      try { names = fs.readdirSync(directory); } catch { return; }
      for (const name of names) {
        if (!name.endsWith(".js")) continue;
        const file = path.join(directory, name);
        let code = "";
        try { code = fs.readFileSync(file, "utf8"); } catch { continue; }
        const meta = parseMeta(code);
        if (!meta.id || isArchivedSource(meta.id) || !/^[\w.\-]{1,64}$/.test(meta.id)) continue;
        const entry = {
          id: meta.id,
          name: meta.name || meta.id,
          version: meta.version || "",
          type: "js",
          builtin,
          file,
          hasCategories: true,
          updateUrl: meta.updateUrl || "",
        };
        // 内置源优先：同 id 的用户文件会被忽略（install 也不允许覆盖内置），
        // 否则 registry 会保留 type="builtin" 却指向用户文件，形成永远走不到的死分支。
        if (registry.has(meta.id)) continue;
        if (builtin) {
          this.applyBuiltinCopy(entry, code);
          if (this.hub) {
            delete entry.approvedUrl;
            entry.updateUrl = "";
            if (entry.builtinHash) {
              entry.legacy = {file:entry.file,version:entry.version,builtinHash:entry.builtinHash};
              entry.file = file;
              entry.version = meta.version;
              delete entry.builtinHash;
            }
          }
        }
        registry.set(meta.id, entry);
      }
    };

    readDirectory(this.builtinDir, true);
    // 本地索引只能通过固定的内置运行时读取，不向网络 JS 源开放文件接口。
    registry.set("huangdou", {
      id: "huangdou", name: "黄豆短剧（本地剧库）", type: "local", version: "1.0.0",
      builtin: true, hasCategories: true, updateUrl: "", file: "",
    });
    registry.set("huangju", {
      id: "huangju", name: "剧果（18+）", type: "native", version: "1.0.0",
      builtin: true, hasCategories: true, updateUrl: "", file: "",
    });
    registry.set("huolong", {
      id:"huolong",name:"腾讯火龙漫剧",type:"native",version:"1.0.0",
      builtin:true,hasCategories:true,updateUrl:"",file:"",
    });
    readDirectory(this.userDir, false);
    // 同时排除镜像自带源、本地索引和同名的用户脚本。原文件与用户数据保留。
    for (const id of this.disabledIds) registry.delete(id);
    this.hub?.attach(registry);

    for (const id of Array.from(this.runtimes.keys())) {
      if (!registry.has(id)) this.disposeRuntime(id);
    }
    this.registry = registry;
    // readActive() 会读文件，别为同一个值读两次。
    const storedActive = this.readActive();
    this.activeId = registry.has(storedActive) ? storedActive : BUILTIN_ID;
  }

  reloadHub(id) {
    this.disposeRuntime(id);
    this.scan();
    if (this.checkRoutes && this.get(id)?.builtin && (id==="huolong" || Object.hasOwn(officialSites,id)))
      this.runtime(id)?.startChecks?.();
  }

  get(id) {
    return this.registry.get(id || this.activeId) || null;
  }

  runtime(id) {
    const entry = this.get(id);
    if (entry?.type === "native" && entry.id === "huolong") {
      if (!this.runtimes.has(entry.id)) this.runtimes.set(entry.id,createHuolongRuntime(this.dataDir,{sourceHealth:this.health,rules:entry.rules,poster:entry.poster}));
      return this.runtimes.get(entry.id);
    }
    if (entry?.type === "native" && entry.id === "huangju") {
      if (!this.runtimes.has(entry.id)) this.runtimes.set(entry.id, createHuangjuRuntime(undefined,{rules:entry.rules,poster:entry.poster}));
      return this.runtimes.get(entry.id);
    }
    if (entry?.type === "local" && entry.id === "huangdou") {
      if (!this.runtimes.has(entry.id)) this.runtimes.set(entry.id, createHuangdouRuntime(this.dataDir));
      return this.runtimes.get(entry.id);
    }
    if (!entry || entry.type !== "js") return null;
    // 缓存键一律用 entry.id：get(id) 在 id 为空时会回落到 activeId，
    // 用原始 id 当键会缓存成 undefined 槽位，切源后既不命中也不释放（review S15）。
    const key = entry.id;
    let runtime = this.runtimes.get(key);
    if (!runtime || runtime.file !== entry.file) {
      if (runtime) this.disposeRuntime(key);
      const code = entry.script ?? fs.readFileSync(entry.file, "utf8");
      if (entry.builtinHash && sha256(code) !== entry.builtinHash) throw fail("SOURCE_LOAD", "内置源更新副本校验失败");
      const Runtime = Object.hasOwn(officialSites, key) && entry.builtin && !entry.builtinHash ? OfficialRouteRuntime : SourceRuntime;
      runtime = new Runtime({ code, meta: entry, file: entry.file, sourceHealth: this.health, dataDir: this.dataDir, rules:entry.rules });
      if (entry.hub) runtime.publicOnly = true;
      if (this.checkRoutes) runtime.startChecks?.();
      this.runtimes.set(key, runtime);
    }
    return runtime;
  }

  startRouteChecks() {
    this.checkRoutes = true;
    if (this.get("huolong")?.builtin) this.runtime("huolong").startChecks();
    for (const id of Object.keys(officialSites)) {
      if (this.get(id)?.builtin) this.runtime(id)?.startChecks?.();
    }
  }

  disposeRuntime(id) {
    const runtime = this.runtimes.get(id);
    if (!runtime) return;
    this.runtimes.delete(id);
    try { runtime.dispose(); } catch {}
  }

  close() {
    if (this.hub) this.hub.closed = true;
    this.stopAutoUpdate();
    for (const id of Array.from(this.runtimes.keys())) this.disposeRuntime(id);
    this.health?.close();
  }

  list({health=false}={}) {
    const state = this.readState();
    const sources = [];
    for (const source of this.registry.values()) {
      const saved = state[source.id] || {};
      const { updateable, autoUpdate } = updatePolicy(source, saved);
      sources.push({
        id: source.id,
        name: source.name,
        version: source.version,
        ...(source.poster && {posterEpoch:this.posterEpoch?.get(source.id)||0}),
        type: source.type,
        builtin: Boolean(source.builtin),
        hasCategories: Boolean(source.hasCategories),
        active: source.id === this.activeId,
        updateable,
        autoUpdate,
        lastCheckAt: Number(saved.lastCheckAt || 0),
        lastError: health && saved.lastError ? "更新失败" : saved.lastError || "",
        ...(health && source.builtin && this.health && {health:this.health.snapshot(source.id)}),
      });
    }
    // 同组保留源的原有顺序，当前启用状态与展示顺序相互独立。
    const adult = source => /18[+＋]/.test(source.name);
    sources.sort((a, b) => Number(adult(a)) - Number(adult(b)));
    const following = ["haokan","huolong"].map(id=>sources.find(s=>s.id===id && s.builtin)).filter(Boolean);
    for (const s of following) sources.splice(sources.indexOf(s),1);
    const anchor = sources.findIndex(s=>s.id==="xifan");
    const firstAdult = sources.findIndex(adult);
    sources.splice(anchor>=0 ? anchor+1 : firstAdult<0 ? sources.length : firstAdult,0,...following);
    return { active: this.activeId, sources, schedulerEnabled: this.autoUpdateTimers?.length > 0,
      ...(health && this.hub && {hub:this.hub.view()}) };
  }

  async fetchSource(url, { etag = "", pinned = false } = {}) {
    const target = String(url);
    const headers = { "user-agent": "hongguo-web-source-updater" };
    if (etag) headers["if-none-match"] = etag;
    let response;
    try {
      response = await safeFetch(target, {
        redirect: pinned ? "manual" : "follow",
        headers,
        timeoutMs: DOWNLOAD_TIMEOUT,
        allowPrivate: !pinned && PRIVATE_FETCH_ALLOWED,
        message: "不允许下载内网地址的源（如确需内网，设置 ALLOW_PRIVATE_FETCH=1）",
      });
    } catch (error) {
      if (error && error.code === "BAD_URL") throw error;
      throw fail("DOWNLOAD", "下载源失败：网络错误或超时");
    }
    if (response.status === 304) {
      return { notModified: true, etag, finalUrl: response.url || target };
    }
    if (!response.ok) {
      // 非 2xx 不读取正文，直接取消流关闭连接。
      try {
        if (response.body && typeof response.body.cancel === "function") await response.body.cancel();
        else if (typeof response.discard === "function") response.discard();
      } catch {}
      throw fail("DOWNLOAD", "下载源失败: HTTP " + response.status);
    }
    // 不信任 Content-Length：正文（含 gzip/br/deflate 解压之后）流式累计，超过 2 MB 立即销毁连接并中止。
    let body;
    try {
      body = await readResponseLimited(response, {
        maxBytes: MAX_SOURCE_BYTES,
        timeoutMs: DOWNLOAD_TIMEOUT,
        label: "源文件",
      });
    } catch (error) {
      if (error && error.code === "TOO_BIG") throw fail("TOO_BIG", "源文件不能超过 2 MB");
      if (error && error.code === "UPSTREAM") throw fail("UPSTREAM", "下载源失败：" + errorText(error));
      throw fail("DOWNLOAD", "下载源失败：网络错误或超时");
    }
    const text = body.toString("utf8");
    return {
      notModified: false,
      text,
      etag: response.headers.get("etag") || "",
      lastModified: response.headers.get("last-modified") || "",
      finalUrl: response.url || target,
    };
  }

  async download(url) {
    const fetched = await this.fetchSource(url);
    return fetched.text;
  }

  writeSource(id, code) {
    fs.mkdirSync(this.userDir, { recursive: true });
    const file = path.join(this.userDir, safeFileName(id) + ".js");
    const temporary = uniqueSiblingFile(file, "tmp");
    let failure = null;
    try {
      writeFileDurable(temporary, code);
      replaceFileWithFallback(temporary, file, fs.existsSync(file));
    } catch (error) {
      failure = error;
    }
    if (failure) {
      let cleanupError = null;
      try { fs.unlinkSync(temporary); } catch (error) { if (!isMissing(error)) cleanupError = error; }
      let message = "写入源文件失败: " + errorText(failure);
      if (cleanupError) message += "；临时文件清理失败: " + errorText(cleanupError) + "（" + temporary + "）";
      const wrapped = fail("SOURCE_LOAD", message);
      wrapped.cleanupError = cleanupError || undefined;
      throw wrapped;
    }
    return file;
  }

  async selfTest(code, meta, file) {
    const runtime = new SourceRuntime({ code, meta, file });
    try {
      const result = await runtime.call("home", [{}, false], SELF_TEST_TIMEOUT);
      if (meta.builtin && !(Array.isArray(result?.class) && result.class.length) &&
          !(Array.isArray(result?.list) && result.list.length)) {
        throw fail("INVALID_SOURCE", "新版内置源未返回栏目或剧集");
      }
    } finally {
      runtime.dispose();
    }
  }

  // 统一的源落盘流程：临时文件 + 自检 + 旧源备份 + 原子换入 + 状态更新/回滚。
  // 自检失败时旧文件与旧运行时完全不动；任何阶段失败都显式清理临时文件、保留诊断并在恢复失败时保留备份。
  async stageAndCommitSource({ id, source, meta, targetFile, previous, hadPrevious, operation, updateState }) {
    fs.mkdirSync(path.dirname(targetFile), { recursive: true });
    const tempFile = uniqueSiblingFile(targetFile, "tmp");
    try {
      writeFileDurable(tempFile, source);
    } catch (error) {
      let cleanupError = null;
      try { fs.unlinkSync(tempFile); } catch (e) { if (!isMissing(e)) cleanupError = e; }
      const diag = this.writeDiagnostic(operation, {
        stage: "stage", id, targetFile, tempFile, error: errorText(error),
        cleanupError: cleanupError ? errorText(cleanupError) : null,
      });
      let message = "源安装失败：写入临时文件失败: " + errorText(error);
      if (cleanupError) message += "；临时文件清理失败: " + errorText(cleanupError) + "（临时文件保留在 " + tempFile + "）";
      message += this.diagNote(diag);
      const failure = fail("SOURCE_LOAD", message);
      failure.stage = "stage"; failure.diagnosticFile = diag.file;
      if (cleanupError) failure.tempFile = tempFile;
      throw failure;
    }

    // 自检作用于候选临时文件对应的候选运行时；旧源文件、旧运行时和 registry 均未被触碰。
    try {
      await this.selfTest(source, meta, tempFile);
    } catch (error) {
      let cleanupError = null;
      try { fs.unlinkSync(tempFile); } catch (e) { if (!isMissing(e)) cleanupError = e; }
      const diag = this.writeDiagnostic(operation, {
        stage: "self-test", id, targetFile, tempFile, error: errorText(error),
        cleanupError: cleanupError ? errorText(cleanupError) : null,
      });
      let message = "源初始化失败: " + errorText(error);
      if (cleanupError) message += "；临时文件清理失败: " + errorText(cleanupError) + "（临时文件保留在 " + tempFile + "）";
      message += this.diagNote(diag);
      const failure = fail("INVALID_SOURCE", message);
      failure.stage = "self-test"; failure.diagnosticFile = diag.file;
      if (cleanupError) failure.tempFile = tempFile;
      throw failure;
    }

    let backupFile = "";
    if (hadPrevious) {
      backupFile = uniqueSiblingFile(targetFile, "backup");
      try {
        writeFileDurable(backupFile, previous);
      } catch (error) {
        let cleanupError = null;
        try { fs.unlinkSync(tempFile); } catch (e) { if (!isMissing(e)) cleanupError = e; }
        let backupCleanup = null;
        try { if (fs.existsSync(backupFile)) fs.unlinkSync(backupFile); } catch (e) { backupCleanup = e; }
        const diag = this.writeDiagnostic(operation, {
          stage: "backup", id, targetFile, tempFile, backupFile, error: errorText(error),
          cleanupError: cleanupError ? errorText(cleanupError) : null,
          backupCleanupError: backupCleanup ? errorText(backupCleanup) : null,
        });
        let message = "源安装失败：备份旧源失败: " + errorText(error);
        if (cleanupError) message += "；临时文件清理失败: " + errorText(cleanupError) + "（临时文件保留在 " + tempFile + "）";
        if (backupCleanup) message += "；不完整备份清理失败: " + errorText(backupCleanup) + "（" + backupFile + "）";
        message += this.diagNote(diag);
        const failure = fail("SOURCE_LOAD", message);
        failure.stage = "backup"; failure.diagnosticFile = diag.file;
        if (cleanupError) failure.tempFile = tempFile;
        if (backupCleanup) failure.backupFile = backupFile;
        throw failure;
      }
    }

    let commit = null;
    let replaceError = null;
    try {
      commit = replaceFileWithFallback(tempFile, targetFile, fs.existsSync(targetFile));
    } catch (error) {
      replaceError = error;
    }
    if (replaceError) {
      let cleanupError = null;
      try { fs.unlinkSync(tempFile); } catch (e) { if (!isMissing(e)) cleanupError = e; }
      const displacedFile = replaceError.displacedFile || "";
      const restoreError = replaceError.restoreError || null;
      const diag = this.writeDiagnostic(operation, {
        stage: "commit", id, targetFile, tempFile, backupFile: backupFile || null,
        displacedFile: displacedFile || null, error: errorText(replaceError),
        restoreError: restoreError ? errorText(restoreError) : null,
        cleanupError: cleanupError ? errorText(cleanupError) : null,
      });
      let message = "源安装失败：替换源文件失败: " + errorText(replaceError);
      if (restoreError) message += "；旧文件回位失败: " + errorText(restoreError) + (displacedFile ? "（旧文件保留在 " + displacedFile + "）" : "");
      if (cleanupError) message += "；临时文件清理失败: " + errorText(cleanupError) + "（" + tempFile + "）";
      if (backupFile) message += "；旧源备份保留在 " + backupFile;
      message += this.diagNote(diag);
      const failure = fail("SOURCE_LOAD", message);
      failure.stage = "commit"; failure.diagnosticFile = diag.file;
      if (backupFile) failure.backupFile = backupFile;
      if (displacedFile) failure.displacedFile = displacedFile;
      if (restoreError) failure.restoreError = restoreError;
      throw failure;
    }

    let stateError = null;
    try { await updateState(); } catch (error) { stateError = error; }
    if (stateError) {
      let rollbackError = null;
      let rollbackDisplaced = "";
      let rollbackCleanupError = null;
      let restoreTemp = "";
      if (hadPrevious) {
        restoreTemp = uniqueSiblingFile(targetFile, "restore");
        try {
          writeFileDurable(restoreTemp, previous);
          const rollback = replaceFileWithFallback(restoreTemp, targetFile, true);
          rollbackDisplaced = rollback.displacedFile || "";
          restoreTemp = "";
        } catch (error) {
          rollbackError = error;
          if (error && error.displacedFile) rollbackDisplaced = error.displacedFile;
          if (restoreTemp && fs.existsSync(restoreTemp)) {
            try { fs.unlinkSync(restoreTemp); } catch (e) { if (!isMissing(e)) rollbackCleanupError = e; }
          }
        }
      } else {
        try { fs.unlinkSync(targetFile); } catch (error) { if (!isMissing(error)) rollbackError = error; }
      }

      if (rollbackError) {
        // 恢复失败：保留旧源备份、被挪开的文件与失败的新文件，全部写入诊断以便人工恢复。
        const diag = this.writeDiagnostic(operation, {
          stage: "rollback", id, targetFile, backupFile: backupFile || null,
          displacedFiles: [commit.displacedFile, rollbackDisplaced].filter(Boolean),
          error: errorText(stateError), rollbackError: errorText(rollbackError),
          cleanupError: rollbackCleanupError ? errorText(rollbackCleanupError) : null,
          detail: hadPrevious ? "状态更新失败后恢复旧源失败；旧源内容保留在 backupFile" : "状态更新失败后删除新源失败；新源文件仍在 targetFile",
        });
        let message = "源安装失败：保存状态失败(" + errorText(stateError) + ")，且" + (hadPrevious ? "恢复旧源" : "回滚删除新源") + "失败: " + errorText(rollbackError);
        if (rollbackCleanupError) message += "；恢复临时文件清理失败: " + errorText(rollbackCleanupError);
        if (backupFile) message += "；旧源备份保留在 " + backupFile;
        message += this.diagNote(diag);
        const failure = fail("SOURCE_LOAD", message);
        failure.stage = "rollback"; failure.diagnosticFile = diag.file;
        if (backupFile) failure.backupFile = backupFile;
        failure.rollbackError = rollbackError; failure.stateError = stateError;
        throw failure;
      }

      const artifacts = [backupFile, commit.displacedFile, rollbackDisplaced].filter(Boolean);
      const cleanupErrors = this.cleanupFiles(artifacts);
      const diag = this.writeDiagnostic(operation, {
        stage: "state", id, targetFile, backupFile: backupFile || null,
        error: errorText(stateError), rollback: "ok",
        cleanupErrors: cleanupErrors.map((item) => ({ file: item.file, error: errorText(item.error) })),
      });
      let message = "源安装失败：保存状态失败: " + errorText(stateError) + (hadPrevious ? "（已恢复旧源）" : "（已删除新写入的源文件）");
      if (cleanupErrors.length) {
        message += "；残留文件清理失败: " + cleanupErrors.map((item) => errorText(item.error) + " (" + item.file + ")").join("; ");
      }
      message += this.diagNote(diag);
      const failure = fail("SOURCE_LOAD", message);
      failure.stage = "state"; failure.diagnosticFile = diag.file;
      failure.stateError = stateError;
      throw failure;
    }

    const artifacts = [backupFile, commit.displacedFile].filter(Boolean);
    const cleanupErrors = this.cleanupFiles(artifacts);
    if (cleanupErrors.length) {
      const diag = this.writeDiagnostic(operation + "-cleanup", {
        id, targetFile,
        cleanupErrors: cleanupErrors.map((item) => ({ file: item.file, error: errorText(item.error) })),
      });
      console.error(JSON.stringify({
        event: "source_cleanup_failed", id, targetFile,
        files: cleanupErrors.map((item) => ({ file: item.file, error: errorText(item.error) })),
        diagnostic: diag.file || null, diagnosticError: diag.error || null,
      }));
    }
    this.disposeRuntime(id);
    this.scan();
    return this.get(id);
  }

  async install({ code, url }) {
    const source = code || (url ? await this.download(url) : "");
    if (!source) throw fail("BAD_INPUT", "请提供源代码或下载地址");
    if (Buffer.byteLength(source, "utf8") > MAX_SOURCE_BYTES) throw fail("TOO_BIG", "源文件不能超过 2 MB");
    const { meta, problems } = validateMeta(source);
    if (problems.length) throw fail("INVALID_SOURCE", problems.join("；"));
    if (this.disabledIds.has(meta.id)) throw fail("PROTECTED", "当前部署已停用该来源");
    if (this.hub?.owns(meta.id)) throw fail("PROTECTED","签名来源不能通过导入覆盖");
    const existing = this.get(meta.id);
    if (existing && existing.builtin) throw fail("PROTECTED", "内置源不能覆盖，请换一个 id");
    // 读取旧源码用于备份；读失败（非 ENOENT）时拒绝安装，绝不在无法备份时覆盖旧源。
    let previous = null;
    let targetFile = path.join(this.userDir, safeFileName(meta.id) + ".js");
    if (existing && !existing.builtin) {
      targetFile = existing.file;
      try { previous = fs.readFileSync(existing.file, "utf8"); }
      catch (error) {
        if (!isMissing(error)) {
          const diag = this.writeDiagnostic("install", {
            stage: "read-previous", id: meta.id, file: existing.file, error: errorText(error),
          });
          const failure = fail("SOURCE_LOAD", "读取旧源失败，未执行安装: " + errorText(error) + this.diagNote(diag));
          failure.stage = "read-previous"; failure.diagnosticFile = diag.file;
          throw failure;
        }
      }
    }
    const updateUrl = String(url || meta.updateUrl || "").trim();
    const entry = await this.stageAndCommitSource({
      id: meta.id, source, meta, targetFile, previous, hadPrevious: previous !== null, operation: "install",
      updateState: () => {
        if (updateUrl) {
          const secure = isHttps(updateUrl);
          this.patchState(meta.id, {
            url: updateUrl,
            autoUpdate: secure,
            contentHash: sha256(source),
            lastCheckAt: Date.now(),
            lastVersion: meta.version || "",
            lastError: secure ? "" : "自动更新需要 HTTPS 源地址",
          });
        } else {
          this.deleteState(meta.id);
        }
      },
    });
    return entry || this.get(meta.id);
  }

  async checkUpdate(id, { force = false } = {}) {
    const entry = this.get(id);
    if (!entry || entry.type !== "js") throw fail("NOT_JS", "不是 JS 源: " + id);
    if (entry.builtin && !entry.approvedUrl) throw fail("PROTECTED", "此内置源受保护: " + id);
    const saved = this.stateFor(id) || {};
    const updateUrl = String(updatePolicy(entry, saved).url || "").trim();
    if (!updateUrl) throw fail("BAD_INPUT", "该源没有配置上游地址");
    if (!isHttps(updateUrl)) throw fail("BAD_URL", "自动更新仅支持 HTTPS 源地址");
    if (this.updatingIds.has(id)) return { id, status: "busy" };

    this.updatingIds.add(id);
    try {
      const fetched = await this.fetchSource(updateUrl, {
        etag: force || (entry.builtin && !entry.builtinHash) ? "" : saved.etag || "",
        pinned: entry.builtin,
      });
      if (entry.builtin && fetched.finalUrl !== updateUrl) throw fail("BAD_URL", "内置源更新地址发生变化");
      const checkedAt = Date.now();
      if (fetched.notModified) {
        this.patchState(id, { lastCheckAt: checkedAt, lastError: "" });
        return { id, status: "not-modified", version: entry.version };
      }

      const { meta, problems } = validateMeta(fetched.text);
      if (problems.length) throw fail("INVALID_SOURCE", "上游源不可用: " + problems.join("；"));
      if (meta.id !== entry.id) throw fail("INVALID_SOURCE", "上游源 id 不一致: " + meta.id);
      const localVersion = String(entry.version || "");
      const nextVersion = String(meta.version || "");
      if (entry.builtin && (!nextVersion || meta.updateUrl !== updateUrl)) {
        throw fail("INVALID_SOURCE", "内置源版本或更新地址不符合要求");
      }
      if (entry.builtin && compareVersions(nextVersion, localVersion) === 0) {
        this.patchState(id, { lastCheckAt: checkedAt, lastError: "" });
        return { id, status: "not-modified", version: localVersion };
      }
      if (localVersion && nextVersion && compareVersions(nextVersion, localVersion) < 0) {
        this.patchState(id, { lastCheckAt: checkedAt, lastError: "" });
        return { id, status: "older", version: localVersion, upstreamVersion: nextVersion };
      }

      const nextHash = sha256(fetched.text);
      const localHash = entry.builtin ? entry.builtinHash : saved.contentHash || sha256(fs.readFileSync(entry.file, "utf8"));
      if (localHash === nextHash) {
        this.patchState(id, {
          lastCheckAt: checkedAt,
          lastError: "",
          contentHash: nextHash,
          etag: fetched.etag || saved.etag || "",
        });
        return { id, status: "not-modified", version: entry.version };
      }

      const targetFile = entry.builtin ? path.join(this.builtinUpdatesDir, id + ".js") : entry.file;
      let previous = null;
      try { previous = fs.readFileSync(targetFile, "utf8"); }
      catch (error) {
        if (!isMissing(error)) {
          const diag = this.writeDiagnostic("update", { stage: "read-previous", id: entry.id, file: targetFile, error: errorText(error) });
          const failure = fail("SOURCE_LOAD", "读取旧源失败，未应用更新: " + errorText(error) + this.diagNote(diag));
          failure.stage = "read-previous"; failure.diagnosticFile = diag.file;
          throw failure;
        }
      }
      const targetMeta = { id: entry.id, name: meta.name || entry.name, version: nextVersion, builtin: entry.builtin };
      await this.stageAndCommitSource({
        id: entry.id, source: fetched.text, meta: targetMeta, targetFile,
        previous, hadPrevious: previous !== null, operation: "update",
        updateState: () => {
          this.patchState(entry.id, {
            ...(entry.builtin ? { builtinHash: nextHash } : { url: updateUrl }),
            etag: fetched.etag || "",
            lastModified: fetched.lastModified || "",
            contentHash: nextHash,
            lastCheckAt: checkedAt,
            lastVersion: nextVersion,
            lastError: "",
          });
        },
      });
      return { id: entry.id, status: "updated", from: localVersion, to: nextVersion, name: targetMeta.name };
    } catch (error) {
      try {
        this.patchState(id, { lastCheckAt: Date.now(), lastError: String((error && error.message) || error) });
      } catch (stateError) {
        // 记录 lastError 失败不能覆盖原始更新错误，但必须留诊断并显式告警。
        const diag = this.writeDiagnostic("update-state", { id, error: errorText(stateError) });
        console.error(JSON.stringify({ event: "source_update_state_failed", id, message: errorText(stateError), diagnostic: diag.file || null, diagnosticError: diag.error || null }));
      }
      throw error;
    } finally {
      this.updatingIds.delete(id);
    }
  }

  async checkAllUpdates({ force = false } = {}) {
    if (this.updateBatches.has(force)) return this.updateBatches.get(force);
    const state = this.readState();
    const ids = [];
    for (const entry of this.registry.values()) {
      const policy = updatePolicy(entry, state[entry.id] || {});
      if (!policy.updateable || (!force && !policy.autoUpdate)) continue;
      ids.push(entry.id);
    }

    const results = [];
    let cursor = 0;
    const worker = async () => {
      while (cursor < ids.length) {
        const id = ids[cursor];
        cursor += 1;
        try {
          results.push(await this.checkUpdate(id, { force }));
        } catch (error) {
          results.push({ id, status: "failed", error: String((error && error.message) || error) });
        }
      }
    };
    const batch = Promise.all(
      Array.from({ length: Math.min(AUTO_UPDATE_CONCURRENCY, ids.length) }, worker),
    ).then(() => results).finally(() => this.updateBatches.delete(force));
    this.updateBatches.set(force, batch);
    return batch;
  }

  startAutoUpdate({ intervalMs = 24 * 60 * 60 * 1000, initialDelayMs = 15000 } = {}) {
    if (this.autoUpdateTimers.length) return;
    this.hub?.start(initialDelayMs);
    const run = () => {
      this.checkAllUpdates().catch((error) => {
        console.error(JSON.stringify({ event: "source_auto_update_failed", message: String((error && error.message) || error) }));
      });
    };
    const first = setTimeout(run, Math.max(0, initialDelayMs));
    const timer = setInterval(run, Math.max(60 * 1000, intervalMs));
    first.unref?.();
    timer.unref?.();
    this.autoUpdateTimers = [first, timer];
  }

  stopAutoUpdate() {
    this.hub?.stop();
    for (const timer of this.autoUpdateTimers) {
      clearTimeout(timer);
      clearInterval(timer);
    }
    this.autoUpdateTimers = [];
  }

  setAutoUpdate(id, enabled) {
    const entry = this.get(id);
    if (!entry || entry.type !== "js") throw fail("NOT_JS", "不是 JS 源: " + id);
    if (entry.builtin && !entry.approvedUrl) throw fail("PROTECTED", "此内置源受保护: " + id);
    const saved = this.stateFor(id) || {};
    const updateUrl = String(updatePolicy(entry, saved).url || "").trim();
    if (!updateUrl) throw fail("BAD_INPUT", "该源没有配置上游地址");
    if (enabled && !isHttps(updateUrl)) throw fail("BAD_URL", "自动更新仅支持 HTTPS 源地址");
    this.patchState(id, entry.builtin ? { builtinAuto: Boolean(enabled) } : { url: updateUrl, autoUpdate: Boolean(enabled) });
    return this.list();
  }

  setActive(id) {
    if (!this.registry.has(id)) throw fail("NOT_FOUND", "源不存在");
    this.writeActive(id);
    this.activeId = id;
    return this.list();
  }

  remove(id) {
    const entry = this.get(id);
    if (!entry) throw fail("NOT_FOUND", "源不存在");
    if (entry.builtin) throw fail("PROTECTED", "内置源不能删除");
    try {
      fs.unlinkSync(entry.file);
    } catch (error) {
      if (!isMissing(error)) {
        const diag = this.writeDiagnostic("remove", { stage: "unlink", id: entry.id, file: entry.file, error: errorText(error) });
        const failure = fail("SOURCE_LOAD", "删除源失败: " + errorText(error) + "；源文件与运行时仍保留" + this.diagNote(diag));
        failure.stage = "unlink"; failure.diagnosticFile = diag.file; failure.file = entry.file;
        throw failure;
      }
    }
    this.disposeRuntime(entry.id);
    let stateError = null;
    try { this.deleteState(entry.id); } catch (error) { stateError = error; }
    if (stateError) {
      const diag = this.writeDiagnostic("remove", { stage: "state", id: entry.id, file: entry.file, error: errorText(stateError) });
      this.scan();
      const failure = fail("SOURCE_LOAD", "源文件已删除，但清理更新状态失败: " + errorText(stateError) + this.diagNote(diag));
      failure.stage = "state"; failure.diagnosticFile = diag.file;
      throw failure;
    }
    if (this.activeId === entry.id) {
      try { this.writeActive(BUILTIN_ID); }
      catch (error) {
        const diag = this.writeDiagnostic("remove", { stage: "active", id: entry.id, file: entry.file, error: errorText(error) });
        this.scan();
        const failure = fail("SOURCE_LOAD", "源文件已删除，但切换回内置源失败: " + errorText(error) + this.diagNote(diag));
        failure.stage = "active"; failure.diagnosticFile = diag.file;
        throw failure;
      }
    }
    this.scan();
    return this.list();
  }

  logs(id) {
    if (isArchivedSource(id)) return [];
    const runtime = this.runtimes.get(id);
    const lines = runtime ? runtime.logs.slice(-80) : [];
    const saved = this.stateFor(id);
    if (saved && saved.lastError) lines.unshift("[更新] " + saved.lastError);
    return lines;
  }
}
