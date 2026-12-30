import test from "node:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer as createListener } from "node:net";
import assert from "node:assert/strict";
import path from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { mkdtemp, mkdir, readFile, writeFile, copyFile, rm } from "node:fs/promises";
import { createServer } from "../http.mjs";
import { createCatalog } from "../catalog.mjs";
import { SourceManager } from "../sources/manager.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const builtinDir = path.join(root, "sources/builtin");
const url = id => "https://raw.githubusercontent.com/kid941005/hongguo-web/main/sources/builtin/" + id + ".js";
const candidate = (id, version, home = 'return {list:[{vod_id:1,vod_name:"样本 "+meta.version}]}') => `
const meta = { id: "${id}", name: "示例", version: "${version}", updateUrl: "${url(id)}" };
var spider = { meta,
  home() { ${home} }, category() {}, detail() {}, play() {}, search() {}
};`;

async function setup(t) {
  const dataDir = await mkdtemp(path.join(tmpdir(), "hg-source-policy-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  function make(base = builtinDir) {
    const manager = new SourceManager({ builtinDir: base, dataDir, disabledSources: "" });
    t.after(() => manager.close());
    return manager;
  }
  return { make, manager: make(), dataDir };
}

test("仅七猫、西饭受信版本支持独立更新，默认手动，调度只选已开启的源", async t => {
  const { manager, dataDir, make } = await setup(t);
  assert.deepEqual(manager.list().sources.filter(s => s.updateable).map(s => s.id).sort(), ["qimao", "xifan"]);
  assert.equal(manager.list().schedulerEnabled, false);
  manager.startAutoUpdate({ initialDelayMs: 60000 });
  assert.equal(manager.list().schedulerEnabled, true);
  manager.stopAutoUpdate();
  assert.equal(manager.list().schedulerEnabled, false);
  assert.equal(manager.list().sources.some(s => s.autoUpdate), false);
  assert.deepEqual(await manager.checkAllUpdates(), []);
  for (const id of ["haokan", "hema", "huangguo", "huangtao"]) {
    assert.throws(() => manager.setAutoUpdate(id, true), { code: "PROTECTED" });
    await assert.rejects(manager.checkUpdate(id), { code: "PROTECTED" });
  }
  const seen = [];
  manager.fetchSource = async (request, options) => {
    assert.equal(options.pinned, true);
    seen.push(request);
    return { finalUrl: request, text: candidate(path.basename(request, ".js"), "1.1.0") };
  };
  manager.patchState("qimao", { url: "https://example.invalid/alternate.js", autoUpdate: true });
  const checks = await manager.checkAllUpdates({ force: true });
  assert.deepEqual(seen.sort(), [url("qimao"), url("xifan")]);
  assert.deepEqual(checks.map(c => c.status), ["not-modified", "not-modified"]);
  assert.equal(manager.get("qimao").file, path.join(builtinDir, "qimao.js"));
  manager.setAutoUpdate("xifan", true);
  assert.deepEqual((await manager.checkAllUpdates()).map(c => c.id), ["xifan"]);
  assert.equal(make().list().sources.find(s => s.id === "xifan").autoUpdate, true);
  const base = path.join(dataDir, "custom");
  await mkdir(base);
  await copyFile(path.join(builtinDir, "qimao.js"), path.join(base, "qimao.js"));
  await writeFile(path.join(base, "xifan.js"), candidate("xifan", "1.1.0"));
  const custom = make(base);
  assert.equal(custom.list().sources.find(s => s.id === "xifan").updateable, false);
  await assert.rejects(custom.checkUpdate("xifan"), { code: "PROTECTED" });
});

test("内置源更新自检、版本校验、重启复用、拒绝导入替换及损坏副本", async t => {
  const { manager, dataDir, make } = await setup(t);
  const original = manager.get("qimao").file;
  const expected = await readFile(original, "utf8");
  let text = candidate("qimao", "1.2.0");
  const fetchSource = async request => ({ finalUrl: request, text });
  manager.fetchSource = fetchSource;
  assert.equal((await manager.checkUpdate("qimao")).status, "updated");
  const copy = path.join(dataDir, "builtin-source-updates/qimao.js");
  assert.equal(manager.get("qimao").file, copy);
  assert.equal(await readFile(copy, "utf8"), text);
  assert.equal(make().get("qimao").version, "1.2.0");
  assert.equal(manager.list().sources.find(s => s.id === "qimao").autoUpdate, false);
  const catalog = createCatalog({ sources: manager, provider: {} });
  assert.equal((await catalog.home("qimao")).items[0].title, "样本 1.2.0");
  await assert.rejects(manager.install({ code: text }), { code: "PROTECTED" });
  assert.throws(() => manager.remove("qimao"), { code: "PROTECTED" });
  const good = text;
  manager.fetchSource = async () => ({ finalUrl: "https://example.invalid/code.js", text });
  await assert.rejects(manager.checkUpdate("qimao"), { code: "BAD_URL" });
  manager.fetchSource = fetchSource;
  for (text of [
    candidate("xifan", "1.3.0"),
    candidate("qimao", "1.3.0").replace(url("qimao"), "https://example.invalid/code.js"),
    candidate("qimao", ""),
    candidate("qimao", "1.3.0", "throw new Error('broken')"),
    candidate("qimao", "1.3.0", "return {}"),
  ]) {
    await assert.rejects(manager.checkUpdate("qimao"), { code: "INVALID_SOURCE" });
    assert.equal(await readFile(copy, "utf8"), good);
  }
  text = candidate("qimao", "1.1.8");
  assert.equal((await manager.checkUpdate("qimao")).status, "older");
  text = candidate("qimao", "1.2.0", "throw new Error('same version')");
  assert.equal((await manager.checkUpdate("qimao")).status, "not-modified");
  assert.equal(await readFile(copy, "utf8"), good);
  text = candidate("qimao", "1.3.0");
  const writeState = manager.writeState;
  manager.writeState = function (state) {
    if (state.qimao.lastVersion === "1.3.0") throw new Error("test failure");
    writeState.call(this, state);
  };
  await assert.rejects(manager.checkUpdate("qimao"), { code: "SOURCE_LOAD" });
  assert.equal(await readFile(copy, "utf8"), good);
  manager.writeState = writeState;
  assert.equal((await manager.checkUpdate("qimao")).status, "updated");
  assert.equal((await catalog.home("qimao")).items[0].title, "样本 1.3.0");
  await writeFile(copy, candidate("qimao", "9.9.9"));
  assert.equal(make().get("qimao").file, original);
  assert.equal(await readFile(original, "utf8"), expected);
});

test("已关闭自动更新的 HTTPS 导入源可手动更新，无地址源和 HTTP 源不参与", async t => {
  const { manager } = await setup(t);
  await manager.install({ code: candidate("sample", "1.0.0") });
  await manager.install({ code: candidate("plain", "1.0.0").replace("https:", "http:") });
  await manager.install({ code: candidate("local", "1.0.0").replace(url("local"), "") });
  manager.setAutoUpdate("sample", false);
  manager.fetchSource = async request => ({ finalUrl: request, text: candidate(path.basename(request, ".js"), "1.2.0") });
  assert.deepEqual(await manager.checkAllUpdates(), []);
  const results = await manager.checkAllUpdates({ force: true });
  assert.deepEqual(results.map(r => r.id).sort(), ["qimao","sample","xifan"]);
  assert.equal(manager.get("sample").version, "1.2.0");
  assert.equal(manager.list().sources.find(s => s.id === "sample").autoUpdate, false);
});

test("定制服务只接受口令授权的源更新，整站管理接口不可用", async t => {
  const { manager } = await setup(t);
  manager.fetchSource = async request => ({ finalUrl: request, text: candidate(path.basename(request, ".js"), "1.1.0") });
  for (const token of ["", "fixture"]) {
    const server = createServer({ provider: {}, catalog: {}, sources: manager, token, webDir: path.join(root, "web") });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    const base = "http://127.0.0.1:" + server.address().port;
    const post = (route, auth = token) => {
      const headers = { Authorization: "Bearer " + auth };
      const upload = route === "update/upload";
      if (!upload) headers["Content-Type"] = "application/json";
      return fetch(base + "/api/" + route, { method: "POST", headers, body: upload ? new FormData() : "{}" });
    };
    assert.equal((await (await fetch(base + "/health")).json()).update.available, false);
    const r = await post("sources/check-updates");
    assert.equal(r.status, token ? 200 : 403);
    if (token) {
      assert.equal((await r.json()).results.length, 2);
      assert.equal((await post("sources/check-updates", "invalid")).status, 401);
    }
    for (const route of ["check","apply","upload","settings","rollback","factory-reset"]) {
      const blocked = await post("update/" + route);
      assert.equal(blocked.status, token || route === "check" ? 503 : 403, route);
    }
  }
});

test("真实启动入口忽略旧 OTA 环境、运行层和待应用状态，不破坏用户数据", { timeout: 20000 }, async t => {
  const { dataDir } = await setup(t);
  const factory = path.join(dataDir, "fake-factory");
  const runtime = path.join(dataDir, "runtime");
  const pending = path.join(dataDir, "updates", "pending.json");
  await mkdir(factory);
  await mkdir(path.join(runtime, "server"), { recursive: true });
  await mkdir(path.dirname(pending));
  await writeFile(path.join(factory, "factory-meta.json"), "{}");
  const trap = 'throw new Error("old writable runtime must not run");';
  await writeFile(path.join(runtime, "server/index.mjs"), trap);
  await writeFile(pending, '{"version":"99.1.0"}');
  for (const entry of ["start.mjs", "index.mjs"]) {
    const listener = createListener();
    listener.listen(0, "127.0.0.1");
    await once(listener, "listening");
    const port = listener.address().port;
    await new Promise(resolve => listener.close(resolve));
    const child = spawn(process.execPath, [path.join(root, "server", entry)], {
      cwd: dataDir,
      env: {
        PATH: process.env.PATH, PORT: String(port), HOST: "127.0.0.1", DATA_DIR: dataDir,
        APP_VERSION: "1.2.3", PLAYBACK_MONITOR: "0", SOURCE_AUTO_UPDATE: "0",
        UPDATE_AUTO: "1", UPDATE_REPO: "test/project", UPDATE_FACTORY_DIR: factory, UPDATE_RUNTIME_DIR: runtime,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const exited = once(child, "exit");
    const ready = new Promise((resolve, reject) => {
      let output = "";
      const timer = setTimeout(() => reject(new Error("服务未能在时限内启动")), 7000);
      child.stdout.on("data", chunk => {
        output += chunk;
        if (output.includes('"event":"listening"')) {
          clearTimeout(timer);
          resolve();
        }
      });
      child.once("exit", () => { clearTimeout(timer); reject(new Error("启动异常退出")); });
    });
    try {
      await ready;
      const base = "http://127.0.0.1:" + port;
      const status = await (await fetch(base + "/health")).json();
      assert.equal(status.service, "aikanduanju");
      assert.equal(status.version, "1.2.3");
      assert.equal(status.update.available, false);
      assert.equal(status.accountsRequired,true);
      assert.equal((await fetch(base + "/api/sources")).status,401);
      const r=await fetch(base+"/api/auth/login",{method:"POST",headers:{"content-type":"application/json"},
        body:JSON.stringify({username:"admin",password:"adminadmin"})});
      assert.equal(r.status,200);
      const headers={"x-auth-token":(await r.json()).token};
      assert.equal((await (await fetch(base + "/api/sources",{headers})).json()).schedulerEnabled, false);
      assert.equal((await fetch(base + "/api/update",{headers})).status, 503);
      assert.equal(await readFile(path.join(runtime, "server/index.mjs"), "utf8"), trap);
      assert.equal(await readFile(pending, "utf8"), '{"version":"99.1.0"}');
    } finally {
      child.kill("SIGTERM");
      await exited;
    }
  }
});

test("爱看短剧的站点名、主屏幕名称与定制版构建模板一致", async () => {
  const html = await readFile(path.join(root, "web/index.html"), "utf8");
  assert.match(html, /<title>爱看短剧<\/title>/);
  assert.match(html, /id="brand".*爱看短剧<\/button>/);
  assert.match(html, /apple-mobile-web-app-title" content="爱看短剧"/);
  const manifest = JSON.parse(await readFile(path.join(root, "web/manifest.webmanifest"), "utf8"));
  assert.equal(manifest.name, "爱看短剧");
  assert.equal(manifest.short_name, "爱看短剧");
  for (const file of ["compose.yaml", "deploy/compose.host.yaml", "deploy/compose.zspace.yaml"]) {
    const compose = await readFile(path.join(root, file), "utf8");
    assert.match(compose, /^name: aikanduanju$/m);
    assert.match(compose, /^    container_name: aikanduanju$/m);
    const context = compose.match(/^    build:(?:\n      context:)? (\.+)$/m);
    assert.ok(context, file);
    assert.equal(path.resolve(root, path.dirname(file), context[1]), path.resolve(root), file);
    assert.doesNotMatch(compose, /hongguo-web:latest|\bUPDATE_REPO:/);
    assert.doesNotMatch(compose,/^\s*(?:TOKEN|ALERT_WEBHOOK_URL):|HG_TOKEN|\?at=/m);
    const pkg=JSON.parse(await readFile(path.join(root,"server/package.json"),"utf8"));
    assert.ok(compose.includes("image: aikanduanju:"+pkg.version+"-local"));
    if(compose.includes("APP_VERSION:"))assert.ok(compose.includes('APP_VERSION: "' + pkg.version + '"'));
  }
});
