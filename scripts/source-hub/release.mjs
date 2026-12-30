// 本机离线签发。CI 只运行 verify，不读取、创建或上传签名私钥。
import fs from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { posterDefaults } from "../../server/sources/poster-rules.mjs";
import path from "node:path";
import { createHash, createPrivateKey, createPublicKey, randomUUID, sign } from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { HUB_PUBLIC_KEY } from "../../server/sources/hub-public-key.mjs";
import {
  HUB_ADAPTER_IDS, HUB_RULE_IDS, HUB_MAX_PACKAGE_BYTES, HUB_MAX_MANIFEST_BYTES, composeHubScript,
  compareHubVersions, hubPayloadBytes, validateHubSources, verifyHubManifest, verifyHubPackage,
} from "../../server/sources/hub-package.mjs";

const script = fileURLToPath(import.meta.url);
const repository = path.resolve(path.dirname(script), "../..");
const sha256 = data => createHash("sha256").update(data).digest("hex");
const json = obj => Buffer.from(JSON.stringify(obj) + "\n");
const byId = (a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
const regularIds = [...HUB_ADAPTER_IDS, ...HUB_RULE_IDS];

function assert(ok, why) {
  if (!ok) throw new Error(why);
}

function directory(folder, ensure = false) {
  if (ensure && !fs.existsSync(folder)) fs.mkdirSync(folder, { mode: 0o755 });
  assert(fs.lstatSync(folder).isDirectory(), "预期普通目录，拒绝符号链接");
  return folder;
}

function read(file, limit = HUB_MAX_PACKAGE_BYTES) {
  const stat = fs.lstatSync(file);
  assert(stat.isFile() && stat.size > 0 && stat.size <= limit, "拒绝链接、空文件或过大的发布文件");
  return fs.readFileSync(file);
}

function readText(file) {
  const data = read(file);
  const text = data.toString("utf8");
  assert(Buffer.from(text).equals(data) && !text.includes("\0"), "源文件应为 UTF-8 文本");
  return text.replace(/\r\n/g, "\n");
}

function readJson(file) {
  const text = readText(file);
  inspect(text);
  return JSON.parse(text);
}

// 这是提交前的防误传检查，发布者仍须人工核查每一项差异。
function inspect(text) {
  assert(!/-----BEGIN [^\n]*PRIVATE KEY-----|(?:gh[pousr]_|github_pat_)[\w-]{18,}|(?:\/Users\/|\/home\/|[a-z]:[\\/]Users[\\/])|https?:\/\/[^/\s@]+@/i.test(text) &&
    !/\b(?:secret|token|session|cookie|authorization|password|privateKey|device[_-]?id|access[_-]?key)["']?\s*[:=]\s*["'`][^"'`\r\n]+/i.test(text),
  "检测到可能的个人路径、凭据或设备标识，未签发");
}

function readSource(root, id) {
  const dir = directory(path.join(root, "source-hub", id));
  const meta = readJson(path.join(dir, "source.json"));
  assert(meta.id === id, "目录名称与源标识不一致");
  const hasRules = HUB_RULE_IDS.includes(id) || ["huangguo", "huangtao"].includes(id);
  const files = ["source.json"];
  const source = { schema: 1, ...meta, rules: {} };
  if (hasRules) {
    files.push("rules.json");
    source.rules = readJson(path.join(dir, "rules.json"));
  }
  if (regularIds.includes(id) && fs.readdirSync(dir).includes("poster.json")) {
    files.push("poster.json");
    const poster = readJson(path.join(dir, "poster.json"));
    // 旧清单保持逐字节稳定。只有和镜像内置值完全相同的模板才可与旧版并存。
    if (compareHubVersions(meta.minAppVersion,"2.6.1") >= 0) source.poster = poster;
    else assert(isDeepStrictEqual(poster,posterDefaults(id)), "修改海报规则请提高源版本及最低应用版本至 2.6.1 或以上");
  }
  if (meta.kind === "js") {
    const file = HUB_ADAPTER_IDS.includes(id) ? "adapter.js" : "source.js";
    files.push(file);
    source.code = readText(path.join(dir, file));
    inspect(source.code);
  }
  assert(fs.readdirSync(dir).sort().join("\0") === files.sort().join("\0"), "存在缺失或未声明的源文件");
  const raw = json(source);
  inspect(raw.toString("utf8"));
  const entry = { ...meta, sha256: sha256(raw), bytes: raw.length };
  const pkg = verifyHubPackage(raw, entry);
  if (HUB_ADAPTER_IDS.includes(id)) {
    composeHubScript(pkg, readText(path.join(root, "sources/builtin", id + ".js")));
  }
  return { entry, raw };
}

function currentManifest(root, publicKey) {
  const stable = path.join(root, "source-hub/stable");
  if (!fs.existsSync(stable)) return null;
  directory(stable);
  const filename = path.join(stable, "manifest.json");
  const current = fs.existsSync(filename) ? verifyHubManifest(read(filename, HUB_MAX_MANIFEST_BYTES), { publicKey }) : null;
  const packages = path.join(stable, "packages");
  const seen = new Set();
  for (const name of fs.readdirSync(stable)) {
    assert(name === "packages" || name === "manifest.json", "发布目录含非预期文件");
  }
  if (fs.existsSync(packages)) {
    for (const file of fs.readdirSync(directory(packages))) {
      const digest = file.slice(0, 64);
      assert(/^[a-f0-9]{64}\.json$/.test(file) && sha256(read(path.join(packages, file))) === digest,
        "发布目录包含摘要不匹配的源包");
      seen.add(digest);
    }
  }
  assert(current || !seen.size, "发现源包但缺少原清单，须先核对历史版本");
  for (const entry of current?.sources || []) {
    assert(seen.has(entry.sha256), "原清单引用的不可变源包缺失");
  }
  return current;
}

function previousOptions(previous) {
  return { sequence: previous?.sequence, previousHash: previous?.hash, previousSources: previous?.sources };
}

export function planHubRelease(root, publicKey, { source } = {}) {
  const hub = directory(path.join(root, "source-hub"));
  const current = currentManifest(root, publicKey);
  const candidates = [];
  for (const item of fs.readdirSync(hub, { withFileTypes: true })) {
    if (item.name === "stable") continue;
    if (["README.md", ".gitattributes"].includes(item.name) && item.isFile()) continue;
    assert(item.isDirectory() && /^[a-z][a-z0-9_-]{0,63}$/.test(item.name), "源管理根目录存在未声明的内容");
    try {
      candidates.push(readSource(root, item.name));
    } catch (error) {
      // JSON 解析错误有时会包含输入片段，不回显给日志。
      throw new Error(item.name + " 校验失败，" + (error instanceof SyntaxError ? "JSON 格式错误" : error.message));
    }
  }
  candidates.sort((a, b) => byId(a.entry, b.entry));
  const sources = candidates.map(item => item.entry);
  assert(regularIds.every(id => sources.some(entry => entry.id === id)), "初始九个内置平台必须完整保留");
  validateHubSources(sources, current?.sources);
  const changed = sources.filter(entry => !current?.sources.some(old => old.sha256 === entry.sha256));
  if (source !== undefined) {
    assert(sources.some(entry => entry.id === source) && changed.every(entry => entry.id === source),
      "单源发布要求目标已存在且其他源均无变化");
  }
  const sequence = (current?.sequence || 0) + 1;
  const key = publicKey?.type === "public" ? publicKey : createPublicKey(publicKey);
  assert(key.asymmetricKeyType === "ed25519", "必须指定 Ed25519 发布公钥");
  const fingerprint = sha256(key.export({ type: "spki", format: "der" }));
  const approval = sha256(json({ schema: 1, fingerprint, previous: current?.hash || null, sequence, sources }));
  return { approval, fingerprint, sequence, sources, candidates, changed, current };
}

function signingKey(root, filename) {
  assert(typeof filename === "string" && path.isAbsolute(filename), "私钥必须位于仓库外并使用绝对路径");
  const real = fs.realpathSync(filename);
  const repo = fs.realpathSync(root);
  assert(!real.startsWith(repo + path.sep) && fs.lstatSync(filename).isFile(), "禁止使用仓库内或链接形式的私钥");
  const fd = fs.openSync(filename, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const info = fs.fstatSync(fd);
    assert(info.isFile() && info.nlink === 1 && info.size < 8192 && info.uid === process.getuid() &&
      (info.mode & 0o777) === 0o600, "签名密钥应为本人持有、无其他链接、权限 0600 的普通文件");
    const pem = fs.readFileSync(fd);
    try {
      const key = createPrivateKey(pem);
      assert(key.asymmetricKeyType === "ed25519", "签名需要 Ed25519 私钥");
      return key;
    } finally { pem.fill(0); }
  } finally { fs.closeSync(fd); }
}

function writeAtomic(filename, data, immutable) {
  const temp = path.join(path.dirname(filename), "." + randomUUID() + ".tmp");
  const fd = fs.openSync(temp, "wx", 0o644);
  try {
    fs.writeFileSync(fd, data);
    fs.fsyncSync(fd);
    assert(read(temp).equals(data), "签发文件读回不一致");
    if (immutable) fs.linkSync(temp, filename);
    else fs.renameSync(temp, filename);
  } finally {
    fs.closeSync(fd);
    if (fs.existsSync(temp)) fs.unlinkSync(temp);
  }
}

export function signHubRelease(root, publicKey, { source, key, approve } = {}) {
  const plan = planHubRelease(root, publicKey, { source });
  assert(plan.changed.length > 0, "没有需要签发的变更");
  assert(plan.approval === approve, "审核摘要不符，请重新核查 plan");
  const payload = { schema: 1, sequence: plan.sequence, publishedAt: Date.now(), sources: plan.sources };
  const signature = sign(null, hubPayloadBytes(payload), signingKey(root, key)).toString("base64");
  const envelope = json({ payload, signature });
  const signed = verifyHubManifest(envelope, { publicKey, ...previousOptions(plan.current) });
  const stable = directory(path.join(root, "source-hub/stable"), true);
  const packages = directory(path.join(stable, "packages"), true);
  const output = path.join(stable, "manifest.json");
  const lock = path.join(stable, ".sign.lock");
  const fd = fs.openSync(lock, "wx", 0o600);
  try {
    const prior = fs.existsSync(output) ? sha256(read(output)) : undefined;
    assert(prior === plan.current?.hash, "签发期间原清单发生变化");
    for (const { entry, raw } of plan.candidates) {
      const file = path.join(packages, entry.sha256 + ".json");
      if (!fs.existsSync(file)) writeAtomic(file, raw, true);
      assert(read(file).equals(raw), "同摘要历史源包内容不一致");
    }
    writeAtomic(output, envelope, false);
    assert(read(output).equals(envelope), "签发后清单读回不一致");
  } finally {
    fs.closeSync(fd);
    fs.unlinkSync(lock);
  }
  return signed;
}

function gitBaseline(root, base) {
  assert(/^[0-9a-f]{40}$/.test(base), "基线必须是完整的提交号");
  if (/^0+$/.test(base)) return null;
  const git = (...args) => execFileSync("git", args, { cwd: root, maxBuffer: 1024 * 1024 });
  const manifest = "source-hub/stable/manifest.json";
  if (!git("ls-tree", base, "--", manifest).length) return null;
  const differences = git("diff", "--name-only", "--diff-filter=DMRT", base, "--", "source-hub/stable/packages/");
  assert(!differences.length, "历史源包不得覆盖、删除或改名");
  return git("show", base + ":" + manifest);
}

export function verifyHubRelease(root, publicKey, { base } = {}) {
  const plan = planHubRelease(root, publicKey);
  assert(plan.current && !plan.changed.length && plan.sources.length === plan.current.sources.length,
    "源码与已签发清单不一致，请完成离线审核和签发");
  if (base) {
    const old = gitBaseline(root, base);
    if (old) {
      const previous = verifyHubManifest(old, { publicKey });
      verifyHubManifest(read(path.join(root, "source-hub/stable/manifest.json")), { publicKey, ...previousOptions(previous) });
    }
  }
  return plan.current;
}

function cli() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { key: { type: "string" }, approve: { type: "string" }, source: { type: "string" }, base: { type: "string" } },
  });
  const [action] = positionals;
  assert(positionals.length === 1 && ["plan", "sign", "verify"].includes(action), "请选择 plan、sign 或 verify");
  if (action === "plan") {
    const plan = planHubRelease(repository, HUB_PUBLIC_KEY, values);
    for (const entry of plan.changed) {
      console.log(entry.id, entry.version, entry.bytes, entry.sha256, entry.changelog);
    }
    console.log("公钥指纹", plan.fingerprint);
    console.log("下一清单序号", plan.sequence, "变更数", plan.changed.length);
    console.log("审核摘要", plan.approval);
  } else {
    const execute = action === "sign" ? signHubRelease : verifyHubRelease;
    const result = execute(repository, HUB_PUBLIC_KEY, values);
    console.log("已验证清单", result.sequence, "平台数", result.sources.length, "清单摘要", result.hash);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === script) {
  try { cli(); } catch (error) {
    console.error(error.code || "HUB_RELEASE", error.code?.startsWith("E") ? "读取或写入发布文件失败" : error.message);
    process.exitCode = 1;
  }
}
