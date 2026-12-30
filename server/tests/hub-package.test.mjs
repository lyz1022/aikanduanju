import test from "node:test";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import { SourceRuntime, validateMeta } from "../sources/runtime.mjs";
import {
  HUB_ADAPTER_IDS, HUB_MANIFEST_URL, HUB_MAX_MANIFEST_BYTES, HUB_MAX_PACKAGE_BYTES, compareHubVersions,
  composeHubScript, hubCompatible, hubPackageUrl, hubPayloadBytes, verifyHubManifest, verifyHubPackage,
} from "../sources/hub-package.mjs";

const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const json = obj => JSON.stringify(obj) + "\n";
const hash = text => createHash("sha256").update(text).digest("hex");
function bundle(changes = {}, extra = {}) {
  const meta = {
    id: "hongguo", name: "红果短剧", version: "2.0.0", kind: "rules", adult: false,
    minAppVersion: "2.6.0", maxAppVersion: "2.99.99", changelog: "更新目录", ...changes,
  };
  const raw = json({ schema: 1, ...meta, rules: {}, ...extra });
  return { raw, entry: { ...meta, sha256: hash(raw), bytes: Buffer.byteLength(raw) } };
}

function signed(sources, sequence = 1, more = {}) {
  const payload = { schema: 1, sequence, publishedAt: 1800000000000, sources, ...more };
  const signature = sign(null, hubPayloadBytes(payload), privateKey).toString("base64");
  return json({ payload, signature });
}

test("源清单使用应用公钥验签，按精确摘要读取单源包并限制兼容范围", () => {
  const { raw, entry } = bundle();
  const envelope = signed([entry]);
  const verified = verifyHubManifest(Buffer.from(envelope), { publicKey: publicKey.export({type:"spki",format:"pem"}) });
  assert.equal(verified.hash, hash(envelope));
  assert.equal(verifyHubPackage(raw, verified.sources[0]).id, entry.id);
  assert.equal(hubPackageUrl(entry), HUB_MANIFEST_URL.replace("manifest.json", "packages/" + entry.sha256 + ".json"));
  assert.equal(compareHubVersions("2.10.0", "2.9.9"), 1);
  for (const v of ["2.6.0", "2.7.9", "2.99.99"]) assert.equal(hubCompatible(entry, v), true);
  for (const v of ["2.5.99", "3.0.0", "2.06.0", "", "2.6", undefined]) assert.equal(hubCompatible(entry, v), false);
  assert.throws(() => hubPackageUrl({ sha256: "../example" }), { code: "HUB_DIGEST" });
});

test("拒绝换钥、篡改、重复字段、注入地址和超限文件", () => {
  const { raw, entry } = bundle();
  const envelope = signed([entry]);
  const badKey = generateKeyPairSync("ed25519").publicKey;
  assert.throws(() => verifyHubManifest(envelope, {publicKey:badKey}), {code:"HUB_SIGNATURE"});
  assert.throws(() => verifyHubManifest(envelope.replace("更新", "撤回"), {publicKey}), {code:"HUB_SIGNATURE"});
  assert.throws(() => verifyHubManifest(envelope.replace('"schema":1', '"schema":2,"schema":1'), {publicKey}), {code:"HUB_FORMAT"});
  assert.throws(() => verifyHubManifest(signed([{ ...entry, url: "https://example.test" }]), {publicKey}), {code:"HUB_FORMAT"});
  assert.throws(() => verifyHubManifest(Buffer.alloc(HUB_MAX_MANIFEST_BYTES + 1), {publicKey}), {code:"HUB_SIZE"});
  assert.throws(() => verifyHubPackage(Buffer.alloc(HUB_MAX_PACKAGE_BYTES + 1), entry), {code:"HUB_SIZE"});
  assert.throws(() => verifyHubPackage(raw.replace("更新", "撤回"), entry), {code:"HUB_DIGEST"});
  assert.throws(() => verifyHubPackage(raw, { ...entry, version: "2.0.1" }), {code:"HUB_METADATA"});
});

test("清单重放须字节一致。逐源禁止回退、换包、丢失和分级变化", () => {
  const { entry } = bundle();
  const envelope = signed([entry], 7);
  const current = verifyHubManifest(envelope, { publicKey });
  const check = (sources, sequence = 8) => verifyHubManifest(signed(sources, sequence),
    { publicKey, sequence: 7, previousHash: current.hash, previousSources: current.sources });
  assert.equal(check([entry], 7).sequence, 7);
  assert.equal(check([bundle({ version:"2.1.1" }).entry]).sequence, 8);
  assert.throws(() => check([entry], 6), {code:"HUB_ROLLBACK"});
  assert.throws(() => check([bundle({ version:"2.0.1" }).entry], 7), {code:"HUB_ROLLBACK"});
  assert.throws(() => check([bundle({ version:"1.9.0" }).entry]), {code:"HUB_ROLLBACK"});
  assert.throws(() => check([bundle({ changelog:"替换" }).entry]), {code:"HUB_ROLLBACK"});
  assert.throws(() => check([entry, entry]), {code:"HUB_IDENTITY"});
  assert.throws(() => check([{ ...entry, id:"huolong" }]), {code:"HUB_IDENTITY"});
  assert.throws(() => check([{ ...entry, id:"huangju" }]), {code:"HUB_RATING"});
  for (const id of ["huangdou", "niuniu", "../../local", "stable", "constructor"]) {
    assert.throws(() => check([{ ...entry, id }]), {code:"HUB_IDENTITY"});
  }
  assert.throws(() => check([{ ...entry, kind:"js" }]), {code:"HUB_KIND"});
});

test("声明式规则、独立 JS 和内置适配层不得相互冒充", () => {
  const invalidPackage = (meta, extra, code) => {
    const data = bundle(meta, extra);
    assert.throws(() => verifyHubPackage(data.raw, data.entry), {code});
  };
  invalidPackage({}, {code:"void 0"}, "HUB_FORMAT");
  invalidPackage({}, {rules:{ field:"unknown" }}, "HUB_RULES");
  invalidPackage({}, {rules:{ source:"huolong" }}, "HUB_RULES");
  const newMeta = {id:"sample",kind:"js",name:"演示"};
  const code = 'var spider = { id:"sample", name:"演示", version:"2.0.0", home(){}, category(){}, detail(){}, search(){}, play(){} };';
  const { raw, entry } = bundle(newMeta, {code});
  assert.equal(composeHubScript(verifyHubPackage(raw, entry)), code);
  invalidPackage(newMeta, {code:code.replace("sample","other")}, "HUB_SCRIPT");
  invalidPackage(newMeta, {code:code + "\nrequire('node:fs')"}, "HUB_SCRIPT");
  invalidPackage(newMeta, {code:code + "\nimport('node:fs')"}, "HUB_SCRIPT");
  invalidPackage(newMeta, {code:code + "\n{"}, "HUB_SCRIPT");
  invalidPackage(newMeta, {code, rules:{extra:true}}, "HUB_RULES");
  assert.throws(() => composeHubScript({ id:"hema", kind:"js", code:"void 0" }), {code:"HUB_BASE"});
});

test("六个适配层经真实受限 worker 加载，可独立更新方法且不发起网络请求", async () => {
  for (const id of HUB_ADAPTER_IDS) {
    const directory = new URL("../../source-hub/" + id + "/", import.meta.url);
    const meta = JSON.parse(readFileSync(new URL("source.json", directory), "utf8"));
    const base = readFileSync(new URL("../../sources/builtin/" + id + ".js", import.meta.url), "utf8");
    const adapter = readFileSync(new URL("adapter.js", directory), "utf8");
    const code = adapter + "\nspider.search = function(q) { const m = this.meta || this; return [m.id,m.version,q]; };";
    const script = composeHubScript({ ...meta, code }, base);
    const checked = validateMeta(script);
    assert.deepEqual(checked.problems, []);
    assert.deepEqual(checked.meta, { id, name:meta.name, version:meta.version, updateUrl:"" });
    const runtime = new SourceRuntime({ code:script, meta:checked.meta, file:id+".js" });
    runtime.handleFetch = () => assert.fail("离线测试禁止发起网络请求");
    try {
      assert.deepEqual(await runtime.call("search", ["离线测试"]), [id,meta.version,"离线测试"]);
    } finally {
      runtime.dispose();
    }
  }
});
