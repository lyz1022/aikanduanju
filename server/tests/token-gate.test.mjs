import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../db.mjs";
import { createSiteAccess } from "../site-access.mjs";
import { createServer } from "../http.mjs";

const siteKey = "local-test-site-key";
const authorized = { authorization: "Bearer " + siteKey };
const series = { source: "demo", id: "42" };

// 仅监听本机。真实开关写临时 SQLite，下载、订阅、脚本和清理使用内存替身。
async function fixture(t, { token = siteKey } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "aikan-gate-"));
  let stop;
  t.after(async () => {
    if (stop) await stop();
    rmSync(dir, { recursive: true, force: true });
  });
  async function start() {
    if (stop) await stop();
    const db = openDb(dir);
    const calls = [];
    const record = (action, value) => {
      calls.push([action, value]);
      return { ok: true };
    };
    const server = createServer({
      token, siteAccess: createSiteAccess(db),
      webDir: fileURLToPath(new URL("../../web/", import.meta.url)),
      provider: {}, catalog: {},
      sources: {
        list: () => ({ sources: [{ id: "demo" }] }),
        install: body => { record("install", body.code); return { id: "demo" }; },
        checkAllUpdates: () => { record("updates", true); return []; },
        remove: id => record("source-remove", id),
        linkedMedia: { read: () => [] },
      },
      users: {
        auth: key => key === "personal-test" ? { id: 7 } : null,
        listFavorites: uid => [uid],
      },
      subscriptions: {
        list: uid => [uid], has: () => true,
        save: uid => record("subscribe", uid),
      },
      downloads: {
        create: body => record("download", body.id),
        remove: id => record("remove", id),
        servePoster: (req, res) => res.end("poster"),
        serveFile: (req, res) => res.end("video"),
      },
      offline: {
        action: (uid, action) => record(action, uid),
        serve: (req, res) => res.end("external"),
      },
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    stop = async () => {
      if (!server.listening) return;
      await new Promise(resolve => server.close(resolve));
      db.close();
    };
    const base = "http://127.0.0.1:" + server.address().port;
    const get = (path, headers) => fetch(base + path, { headers });
    const write = (path, body = {}, method = "POST", headers = {}) => fetch(base + path, {
      method, headers: { origin: base, "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
    async function health() {
      const status = await (await get("/health")).json();
      assert.ok(!JSON.stringify(status).includes(siteKey));
      return status;
    }
    const toggle = (enabled, headers) => write("/api/settings/token", { enabled }, "POST", headers);
    return { get, write, calls, health, toggle, restart: start };
  }
  return start();
}

test("配置站点口令后默认验证页面、接口和管理操作", async t => {
  const { get, write, calls, health } = await fixture(t);
  assert.equal((await health()).tokenRequired, true);
  assert.equal((await get("/")).status, 401);
  assert.equal((await get("/api/sources")).status, 401);
  assert.equal((await write("/api/downloads", series)).status, 401);
  assert.deepEqual(calls, []);
  assert.equal((await get("/api/sources", authorized)).status, 200);
});

test("显式关闭站点验证，保留原口令也能直接打开页面、播放和管理共享资料", async t => {
  const { get, write, calls, health, toggle } = await fixture(t);
  const result = await toggle(false, authorized);
  assert.equal(result.status, 200);
  assert.deepEqual(await result.json(), {
    tokenRequired: false, managementEnabled: true, tokenSwitchAvailable: true,
  });
  const status = await health();
  assert.equal(status.tokenRequired, false);
  assert.equal(status.managementEnabled, true);
  assert.match(await (await get("/")).text(), /id="offlinePage"/);
  assert.equal((await get("/api/sources", { authorization: "Bearer stale" })).status, 200);
  assert.equal(await (await get("/api/offline/poster/dl-abc-123abc")).text(), "poster");
  assert.equal(await (await get("/api/downloads/dl-abc-123abc/episodes/0")).text(), "video");
  assert.equal(await (await get("/api/offline/external/" + "a".repeat(32))).text(), "external");
  assert.equal((await get("/api/downloads/linked-media?source=demo&id=42")).status, 200);
  assert.deepEqual(await (await get("/api/subscriptions")).json(), {
    scope: "site", writable: true, items: [0], seriesCheck: null,
  });
  assert.equal((await write("/api/downloads", series)).status, 201);
  assert.equal((await write("/api/subscriptions", series)).status, 200);
  assert.equal((await write("/api/sources/import", { code: "test" })).status, 200);
  assert.equal((await write("/api/sources/check-updates")).status, 200);
  assert.equal((await write("/api/sources/demo", {}, "DELETE")).status, 200);
  assert.equal((await write("/api/offline/confirm", { token: "preview-only" })).status, 200);
  assert.equal((await write("/api/downloads/task1", {}, "DELETE")).status, 200);
  assert.deepEqual(calls, [
    ["download", "42"], ["subscribe", 0], ["install", "test"], ["updates", true],
    ["source-remove", "demo"], ["confirm", 0], ["remove", "task1"],
  ]);
});

test("关闭站点验证后，跨站写入和个人会话保护保持有效", async t => {
  const { get, write, calls, toggle } = await fixture(t);
  assert.equal((await toggle(false, authorized)).status, 200);
  const personal = { "x-auth-token": "personal-test" };
  const expired = { "x-auth-token": "expired" };
  assert.equal((await write("/api/downloads", series, "POST", { origin: "https://example.invalid" })).status, 403);
  assert.equal((await get("/api/me/favorites")).status, 401);
  assert.equal((await write("/api/subscriptions", series, "POST", expired)).status, 401);
  assert.equal((await write("/api/offline/confirm", {}, "POST", expired)).status, 401);
  assert.deepEqual(calls, []);
  assert.deepEqual(await (await get("/api/me/favorites", personal)).json(), { items: [7] });
  assert.equal((await write("/api/subscriptions", series, "POST", personal)).status, 200);
  assert.deepEqual(calls, [["subscribe", 7]]);
});

test("仅留空 TOKEN 不视为显式开放，保留旧版只读行为", async t => {
  const { get, write, calls, health } = await fixture(t, { token: "" });
  const status = await health();
  assert.equal(status.managementEnabled, false);
  assert.equal(status.tokenSwitchAvailable, false);
  assert.equal((await write("/api/settings/token", { enabled: false })).status, 403);
  assert.equal((await get("/api/metrics")).status, 403);
  assert.equal((await write("/api/downloads", series)).status, 403);
  assert.equal((await write("/api/sources/import", { code: "test" })).status, 403);
  assert.equal((await write("/api/offline/confirm")).status, 403);
  assert.equal((await (await get("/api/subscriptions")).json()).writable, false);
  assert.deepEqual(calls, []);
});

test("切换仅接受有效布尔值和同源 JSON，开启验证时须先通过原站点口令", async t => {
  const { get, toggle, health } = await fixture(t);
  assert.equal((await toggle(false)).status, 401);
  assert.equal((await toggle(false, { "x-auth-token": "personal-test" })).status, 401);
  assert.equal((await toggle(false, { ...authorized, origin: "https://example.invalid" })).status, 403);
  assert.equal((await toggle(false, { ...authorized, "content-type": "text/plain" })).status, 400);
  for (const value of [null, 0, "false", undefined]) {
    assert.equal((await toggle(value, authorized)).status, 400);
  }
  assert.equal((await health()).tokenRequired, true);
  assert.equal((await get("/")).status, 401);
  assert.equal((await toggle(false, authorized)).status, 200);
  assert.equal((await toggle(true, { origin: "https://example.invalid" })).status, 403);
  assert.equal((await health()).tokenRequired, false);
});

test("关闭验证后重启仍免口令，重新启用即刻恢复原 Token 并持久化", async t => {
  const first = await fixture(t);
  assert.equal((await first.toggle(false, authorized)).status, 200);
  const second = await first.restart();
  assert.equal((await second.health()).tokenRequired, false);
  assert.equal((await second.get("/")).status, 200);
  const result = await second.toggle(true);
  assert.equal(result.status, 200);
  assert.equal((await result.json()).tokenRequired, true);
  assert.equal((await second.get("/")).status, 401);
  assert.equal((await second.write("/api/downloads", series)).status, 401);
  assert.equal((await second.get("/api/sources", authorized)).status, 200);
  const third = await second.restart();
  assert.equal((await third.health()).tokenRequired, true);
  assert.equal((await third.get("/api/sources")).status, 401);
  assert.equal((await third.get("/api/sources", authorized)).status, 200);
});
