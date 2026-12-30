import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { generateKeyPairSync } from "node:crypto";
import { fileURLToPath } from "node:url";
import { planHubRelease, signHubRelease, verifyHubRelease } from "../../scripts/source-hub/release.mjs";
import { HUB_ADAPTER_IDS, HUB_RULE_IDS, verifyHubPackage } from "../sources/hub-package.mjs";

const project = fileURLToPath(new URL("../../", import.meta.url));
function fixture(t) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "hub-release-"));
  t.after(() => fs.rmSync(temp, { recursive:true, force:true }));
  const root = path.join(temp, "project");
  const hub = path.join(root, "source-hub");
  const key = path.join(temp, "temporary-test-key");
  const {publicKey, privateKey} = generateKeyPairSync("ed25519");
  fs.writeFileSync(key, privateKey.export({type:"pkcs8",format:"pem"}), { mode:0o600, flag:"wx" });
  fs.mkdirSync(path.join(root,"sources/builtin"), {recursive:true});
  for (const id of [...HUB_RULE_IDS,...HUB_ADAPTER_IDS]) {
    fs.cpSync(path.join(project,"source-hub",id),path.join(hub,id),{recursive:true});
    if (HUB_ADAPTER_IDS.includes(id)) {
      fs.copyFileSync(path.join(project, "sources/builtin", id+".js"), path.join(root,"sources/builtin",id+".js"));
    }
  }
  const plan = options => planHubRelease(root, publicKey, options);
  const publish = (options = {}) => signHubRelease(root, publicKey, { key, approve:plan().approval, ...options });
  const verify = () => verifyHubRelease(root, publicKey);
  const edit = (id, updates) => {
    const metadata = path.join(hub, id, "source.json");
    const item = JSON.parse(fs.readFileSync(metadata));
    fs.writeFileSync(metadata, JSON.stringify({ ...item, ...updates },null,2));
  };
  return {root,hub,key,plan,publish,verify,edit};
}

test("离线审核、签发、只读复核、单源升级与历史包保留", t => {
  const {hub,plan,publish,verify,edit} = fixture(t);
  assert.equal(plan().changed.length, 9);
  assert.throws(verify, /源码与已签发清单不一致/);
  assert.throws(() => publish({approve:"未审核"}), /审核摘要不符/);
  const first = publish();
  assert.equal(first.sequence, 1);
  assert.deepEqual(first, verify());
  assert.throws(() => publish(), /没有需要签发/);
  assert.equal(plan().changed.length, 0);
  const packages = path.join(hub,"stable/packages");
  for (const entry of first.sources) {
    const pkg = verifyHubPackage(fs.readFileSync(path.join(packages,entry.sha256+".json")), entry);
    assert.equal(pkg.version, entry.version);
    if (entry.kind === "js") assert.equal(pkg.code, fs.readFileSync(path.join(hub,entry.id,"adapter.js"), "utf8"));
  }
  edit("hongguo", { changelog:"调整分类字段" });
  assert.throws(plan, {code:"HUB_ROLLBACK"});
  const original = first.sources.find(item => item.id === "hongguo");
  const [major, minor, patch] = original.version.split(".").map(Number);
  edit("hongguo", { version:[major, minor, patch + 1].join(".") });
  assert.deepEqual(plan({source:"hongguo"}).changed.map(item => item.id), ["hongguo"]);
  assert.throws(() => plan({source:"huangtao"}), /单源发布/);
  const approval = plan().approval;
  edit("hongguo", { changelog:"调整详情字段" });
  assert.throws(() => publish({approve:approval}), /审核摘要不符/);
  const second = publish({source:"hongguo"});
  assert.equal(second.sequence, 2);
  assert.deepEqual(second, verify());
  assert.equal(fs.readdirSync(packages).length, 10);
  assert.equal(second.sources.filter(item => first.sources.some(old => old.sha256 === item.sha256)).length, 8);
  fs.writeFileSync(path.join(packages,original.sha256+".json"), "{}");
  assert.throws(verify, /摘要不匹配/);
});

test("签发拒绝密钥不匹配、权限错误和仓库内文件，未核实时不发布清单", t => {
  const {root,hub,key,publish} = fixture(t);
  const copy = path.join(root, "test-key.pem");
  fs.copyFileSync(key, copy);
  assert.throws(() => publish({key:copy}), /禁止使用仓库内/);
  fs.chmodSync(key, 0o644);
  assert.throws(() => publish(), /权限 0600/);
  fs.chmodSync(key, 0o600);
  fs.writeFileSync(key, generateKeyPairSync("ed25519").privateKey.export({type:"pkcs8",format:"pem"}));
  assert.throws(() => publish(), {code:"HUB_SIGNATURE"});
  assert.equal(fs.existsSync(path.join(hub, "stable/manifest.json")), false);
});

test("发布检查拒绝个人路径、凭据、目录链接和未知适配文件", t => {
  const {hub,plan,edit} = fixture(t);
  edit("haokan", {changelog:"/home/demo/private"});
  assert.throws(plan, /个人路径/);
  edit("haokan", {changelog:"更新"});
  const script = path.join(hub, "qimao/adapter.js");
  fs.appendFileSync(script, '\nconst token = "not-a-real-credential";');
  assert.throws(plan, /凭据/);
  fs.writeFileSync(script, "void spider;");
  const unwanted = path.join(hub, "qimao/private.txt");
  fs.writeFileSync(unwanted, "unused");
  assert.throws(plan, /未声明/);
  fs.unlinkSync(unwanted);
  fs.symlinkSync(path.join(hub, "hongguo"), path.join(hub, "unexpected"));
  assert.throws(plan, /未声明/);
});

test("独立发行海报规则必须升级最低应用版本、签名及源版本，不允许挟带请求头",t=>{
  const {hub,publish,edit,verify,plan}=fixture(t);
  edit("huangtao",{minAppVersion:"2.6.0",version:"2.0.0"});
  const first=publish();
  const file=path.join(hub,"huangtao","poster.json");
  const poster=JSON.parse(fs.readFileSync(file));
  poster.priority="original";
  fs.writeFileSync(file,JSON.stringify(poster));
  assert.throws(plan,/最低应用版本/);
  edit("huangtao",{minAppVersion:"2.6.1",version:"2.0.1"});
  fs.writeFileSync(file,JSON.stringify({...poster,headers:{Authorization:"test"}}));
  assert.throws(plan);
  fs.writeFileSync(file,JSON.stringify(poster));
  const second=publish({source:"huangtao"});
  assert.deepEqual(second,verify());
  assert.equal(first.sources.filter(old=>second.sources.find(row=>row.sha256===old.sha256)).length,8);
  const pkg=second.sources.find(s=>s.id==="huangtao");
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(hub,"stable/packages",pkg.sha256+".json"))).poster,poster);
});
