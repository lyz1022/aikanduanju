import { createHash, createPublicKey, verify } from "node:crypto";
import { Script } from "node:vm";
import { isArchivedSource } from "../source-archive.mjs";
import { normalizePlatformRules } from "./platform-rules.mjs";
import { validatePosterRules } from "./poster-rules.mjs";
import { validateMeta } from "./runtime.mjs";

export const HUB_BASE = "https://raw.githubusercontent.com/lyz1022/aikanduanju/main/source-hub/stable/";
export const HUB_MANIFEST_URL = HUB_BASE + "manifest.json";
export const HUB_MAX_MANIFEST_BYTES = 256 * 1024;
export const HUB_MAX_PACKAGE_BYTES = 3 * 1024 * 1024;
export const HUB_ADAPTER_IDS = Object.freeze(["haokan", "hema", "huangguo", "huangtao", "qimao", "xifan"]);
export const HUB_RULE_IDS = Object.freeze(["hongguo", "huangju", "huolong"]);
const ADULT = new Set(["huangguo", "huangju", "huangtao"]);
const RESERVED = new Set(["huangdou", "local", "archive", "external", "hub", "stable", "constructor", "prototype", "heitao", "jinguoduanju", "duanju-one", "yeguo", "xingya"]);
const META = ["id", "name", "kind", "version", "minAppVersion", "maxAppVersion", "adult", "changelog"];
const SHA = /^[0-9a-f]{64}$/;
const SEMVER = /^(?:0|[1-9]\d{0,8})(?:\.(?:0|[1-9]\d{0,8})){2}$/;
const plain = value => value !== null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype;
const validText = (value, length) => typeof value === "string" && value.length > 0 &&
  value.length <= length && value.trim() === value && !/[\x00-\x1f\x7f\u2028\u2029\u202a-\u202e\u2066-\u2069]/.test(value);
const validVersion = value => typeof value === "string" && SEMVER.test(value);
const digest = bytes => createHash("sha256").update(bytes).digest("hex");

function check(ok, code, message) {
  if (!ok) throw Object.assign(new Error(message), { code: "HUB_" + code });
}

function exact(value, fields) {
  check(plain(value) && Object.keys(value).length === fields.length && fields.every(key => Object.hasOwn(value, key)),
    "FORMAT", "源清单或源包的字段不匹配");
}

function bounded(raw, limit) {
  check(typeof raw === "string" || raw instanceof Uint8Array, "FORMAT", "源文件格式无效");
  const length = typeof raw === "string" ? Buffer.byteLength(raw) : raw.byteLength;
  check(length > 0 && length <= limit, "SIZE", "源文件为空或超过大小限制");
  return Buffer.from(raw);
}

// 仅接受发布工具生成的紧凑 UTF-8 JSON。重复字段、隐式字符替换、无穷数值均不能参与验签。
function parse(bytes) {
  try {
    const text = bytes.toString("utf8");
    const value = JSON.parse(text);
    if (Buffer.from(text).equals(bytes) && JSON.stringify(value) === text.trim()) return value;
  } catch {}
  check(false, "FORMAT", "源文件不是规范的 UTF-8 JSON");
}

export function compareHubVersions(a, b) {
  check(validVersion(a) && validVersion(b), "VERSION", "源版本号须为三段整数");
  const left = a.split(".").map(Number), right = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    if (left[i] !== right[i]) return left[i] < right[i] ? -1 : 1;
  }
  return 0;
}

export function hubCompatible(entry, appVersion) {
  return validVersion(appVersion) && validVersion(entry?.minAppVersion) && validVersion(entry?.maxAppVersion) &&
    compareHubVersions(entry.minAppVersion, appVersion) <= 0 && compareHubVersions(appVersion, entry.maxAppVersion) <= 0;
}

export function hubPackageUrl(entry) {
  check(typeof entry?.sha256 === "string" && SHA.test(entry.sha256), "DIGEST", "源包摘要无效");
  return HUB_BASE + "packages/" + entry.sha256 + ".json";
}

function validateEntry(entry) {
  exact(entry, [...META, "sha256", "bytes"]);
  const { id, name, adult, kind, version, minAppVersion, maxAppVersion, changelog, bytes } = entry;
  check(typeof id === "string" && /^[a-z][a-z0-9_-]{0,63}$/.test(id) && !isArchivedSource(id) && !RESERVED.has(id),
    "IDENTITY", "不允许的源标识");
  check(kind === (HUB_RULE_IDS.includes(id) ? "rules" : "js"), "KIND", "源类型与内置运行层不匹配");
  check(validText(name, 96) && !/['"\\<>]/.test(name) && validText(changelog, 800),
    "METADATA", "源名称或更新说明不符合要求");
  check(typeof adult === "boolean" && (adult || !/18\s*[+＋]/.test(name)) &&
    (!(HUB_RULE_IDS.includes(id) || HUB_ADAPTER_IDS.includes(id)) || adult === ADULT.has(id)),
    "RATING", "不允许更改内置源分级");
  check(validVersion(version) && compareHubVersions(minAppVersion, maxAppVersion) <= 0, "VERSION", "源版本或适配范围无效");
  check(Number.isSafeInteger(bytes) && bytes > 0 && bytes <= HUB_MAX_PACKAGE_BYTES, "SIZE", "源包大小无效");
  hubPackageUrl(entry);
}

export function hubPayloadBytes(payload) {
  return Buffer.from("lyz1022/aikanduanju source-hub/stable v1\0" + JSON.stringify(payload));
}

// 发布工具也使用同一规则进行签发前预检。更新单个平台时仍需保留其余平台的原有条目。
export function validateHubSources(sources, previousSources = []) {
  check(Array.isArray(sources) && sources.length > 0 && sources.length <= 128 && Array.isArray(previousSources),
    "FORMAT", "源清单数量无效");
  const index = new Map();
  for (const entry of sources) {
    validateEntry(entry);
    check(!index.has(entry.id), "IDENTITY", "源标识重复");
    index.set(entry.id, entry);
  }
  for (const old of previousSources) {
    const entry = index.get(old.id);
    check(entry && entry.kind === old.kind && entry.adult === old.adult,
      "IDENTITY", "已发布的源缺失或类型、分级发生改变");
    const order = compareHubVersions(entry.version, old.version);
    check(order > 0 || (order === 0 && entry.sha256 === old.sha256 && entry.bytes === old.bytes &&
      META.every(field => entry[field] === old[field])), "ROLLBACK", "禁止降级或改写同版本的源包");
  }
}

export function verifyHubManifest(raw, { publicKey, sequence = 0, previousHash = "", previousSources = [] } = {}) {
  const bytes = bounded(raw, HUB_MAX_MANIFEST_BYTES);
  const envelope = parse(bytes);
  exact(envelope, ["payload", "signature"]);
  const { payload, signature } = envelope;
  exact(payload, ["schema", "sequence", "publishedAt", "sources"]);
  let verified = false;
  try {
    const key = publicKey?.type === "public" ? publicKey : createPublicKey(publicKey);
    const sig = Buffer.from(signature, "base64");
    verified = key.type === "public" && key.asymmetricKeyType === "ed25519" &&
      sig.length === 64 && sig.toString("base64") === signature && verify(null, hubPayloadBytes(payload), key, sig);
  } catch {}
  check(verified, "SIGNATURE", "源清单签名验证失败");
  check(payload.schema === 1 && Number.isSafeInteger(payload.sequence) && payload.sequence > 0 &&
    Number.isSafeInteger(payload.publishedAt) && payload.publishedAt > 0 && payload.publishedAt <= 8640000000000000,
    "FORMAT", "源清单版本或发布时间无效");
  const hash = digest(bytes);
  check(Number.isSafeInteger(sequence) && sequence >= 0 &&
    (payload.sequence > sequence || (payload.sequence === sequence && hash === previousHash)),
    "ROLLBACK", "拒绝旧清单或同序号的不同清单");
  validateHubSources(payload.sources, previousSources);
  return { ...payload, hash };
}

function checkScript(code, pkg) {
  const { meta, problems } = validateMeta(code);
  check(!problems.length && !meta.updateUrl && meta.id === pkg.id && meta.version === pkg.version && meta.name === pkg.name,
    "SCRIPT", "源脚本元信息或核心方法不符合签名清单");
}

function lintScript(code) {
  check(typeof code === "string" && code.trim() && Buffer.byteLength(code) <= 2 * 1024 * 1024 &&
    !/\b(?:import|require)\s*\(|\bupdateUrl\s*:|\b(?:require|process|globalThis)\s*\./.test(code),
    "SCRIPT", "源脚本不支持外部模块、宿主环境或其他更新地址");
  try {
    new Script(code); // 只编译，不在主进程运行源脚本。
  } catch {
    check(false, "SCRIPT", "源脚本语法无效");
  }
}

export function verifyHubPackage(raw, entry) {
  validateEntry(entry);
  const bytes = bounded(raw, HUB_MAX_PACKAGE_BYTES);
  check(bytes.length === entry.bytes && digest(bytes) === entry.sha256, "DIGEST", "源包大小或摘要与签名清单不符");
  const pkg = parse(bytes);
  const hasPoster = plain(pkg) && Object.hasOwn(pkg, "poster");
  exact(pkg, ["schema", ...META, "rules", ...(hasPoster ? ["poster"] : []), ...(entry.kind === "js" ? ["code"] : [])]);
  check(pkg.schema === 1 && META.every(key => pkg[key] === entry[key]), "METADATA", "源包身份与签名清单不符");
  if (hasPoster) {
    check(compareHubVersions(entry.minAppVersion,"2.6.1") >= 0,"VERSION","海报规则须标明最低适配版本 2.6.1");
    try { validatePosterRules(entry.id,pkg.poster); }
    catch { check(false,"RULES","海报规则与平台或支持范围不符"); }
  }
  const hasRules = HUB_RULE_IDS.includes(entry.id) || ["huangguo", "huangtao"].includes(entry.id);
  check(plain(pkg.rules) && (hasRules || Object.keys(pkg.rules).length === 0), "RULES", "此源不支持这些规则");
  if (hasRules) {
    try { normalizePlatformRules(entry.id, pkg.rules); }
    catch { check(false, "RULES", "源规则与本机支持的格式不符"); }
  }
  if (entry.kind === "js") {
    lintScript(pkg.code);
    if (!HUB_ADAPTER_IDS.includes(pkg.id)) checkScript(pkg.code, pkg);
  }
  return pkg;
}

// 旧平台的连接实现留在容器中，远端代码只在原有受限 worker 里接收 spider 接口。
// 返回值只在内存中加载，不写入公开包、客户端响应或日志。
export function composeHubScript(pkg, builtinCode = "") {
  check(pkg.kind === "js", "KIND", "规则包不能作为脚本加载");
  if (!HUB_ADAPTER_IDS.includes(pkg.id)) {
    lintScript(pkg.code);
    checkScript(pkg.code, pkg);
    return pkg.code;
  }
  check(typeof builtinCode === "string" && validateMeta(builtinCode).meta.id === pkg.id,
    "BASE", "缺少与适配层匹配的内置源");
  const base = builtinCode.replace(/^\s*updateUrl\s*:\s*["'][^"'\r\n]*["'],?[ \t]*$/gm, "");
  const meta = "{id:" + JSON.stringify(pkg.id) + ",name:" + JSON.stringify(pkg.name) + ",version:" + JSON.stringify(pkg.version) + "}";
  const code = [
    "var spider = (function () {",
    "const identity = Object.freeze(" + meta + ");",
    // 只投影本次签名声明的图片字段。原始记录和上游请求参数均不离开隔离进程。
    "const projectPoster = (raw) => {",
    "  const paths = "+JSON.stringify(pkg.poster?.mode==="direct" ? [...pkg.poster.fields,...pkg.poster.thumbnails] : [])+";",
    "  const fields={};",
    "  for(const path of paths){",
    "    let value=raw;",
    "    for(const key of path.split('.')) value=value&&typeof value==='object'&&Object.hasOwn(value,key)?value[key]:undefined;",
    "    if(typeof value==='string' && value && value.length<=8192) fields[path]=value;",
    "  }",
    "  return Object.keys(fields).length ? {posterFields:fields} : {};",
    "};",
    "const target = (function () {", base, "\nreturn spider;\n})();",
    "(function (spider) { 'use strict';", pkg.code, "\n})(target);",
    "Object.assign(target.meta || target, identity);",
    "for (const key of ['home','category','detail','search','play']) {",
    "  if (typeof target[key] !== 'function') throw new Error('缺少核心源方法');",
    "}",
    "return target;",
    "})();",
  ];
  // 原有 parseMeta 按首次出现的字段读取版本，签名元信息要排在旧代码前面。
  const result = code.join("\n");
  lintScript(result);
  checkScript(result, pkg);
  return result;
}
