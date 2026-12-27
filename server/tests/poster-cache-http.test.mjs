import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import http from "node:http";
import https from "node:https";
import { createServer } from "../http.mjs";
import { createPosterCache } from "../poster-cache.mjs";

const poster = await fs.readFile(new URL("../../web/posters/home.webp", import.meta.url));
async function listen(server) {
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  return "http://127.0.0.1:" + server.address().port;
}

test("在线海报跨服务重启复用，配置受保护，清空时丢弃未完成写入，原片和无效响应不入库", async t => {
  const root = await fs.mkdtemp(path.join(tmpdir(), "online-posters-"));
  const dir = path.join(root, "online-posters");
  const media = path.join(root, "video.mp4");
  await fs.writeFile(media, "untouched");
  let calls = 0, app, cache, base;
  const upstream = http.createServer((req, res) => {
    calls++;
    res.setHeader("Content-Type", "image/webp");
    if (req.url === "/private") res.setHeader("Cache-Control", "no-store");
    res.end(req.url === "/bad" ? "<html>failed</html>" : poster);
  });
  await listen(upstream);
  t.mock.method(https, "request", opts => {
    assert.equal(opts.hostname, "cdn.example.org");
    return http.request({ hostname:"127.0.0.1", port:upstream.address().port, path:opts.path });
  });
  const slow = Promise.withResolvers(), started = Promise.withResolvers();
  const start = async (token = "test") => {
    cache = createPosterCache({dir});
    await cache.status();
    app = createServer({provider:{}, webDir:process.cwd(), token, posterCache:cache,
      sources:{get:()=>({builtin:true})},
      catalog:{cover:async () => { started.resolve(); return slow.promise; }}
    });
    base = await listen(app);
  };
  const stop = async () => {
    await new Promise(resolve => app.close(resolve));
    await cache.close();
  };
  t.after(async () => {
    upstream.close();
    await stop();
    await fs.rm(root, {recursive:true, force:true});
  });
  const request = (url, input, authorized = true) => fetch(base + "/api/" + url, {
    headers:{origin:base, "content-type":"application/json", ...(authorized ? {authorization:"Bearer test"} : {})},
    ...(input ? {method:"POST", body:JSON.stringify(input)} : {}),
  });
  const get = async url => {
    const res = await request(url);
    assert.equal(res.status, 200);
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), poster);
    return res.headers.get("x-poster-cache");
  };
  await start();
  const settings = "poster-cache", mediaUrl = "media?u=https%3A%2F%2Fcdn.example.org%2F";
  assert.equal((await request(settings, null, false)).status, 401);
  assert.equal((await request(settings, {limitMB:1, maxAgeDays:3})).status, 400);
  assert.equal((await request(settings, {limitMB:64, maxAgeDays:3})).status, 200);
  const url = mediaUrl + "a.webp&poster=1";
  assert.equal(await get(url), null);
  assert.equal((await cache.status()).count, 1);
  await stop();
  await start();
  assert.equal((await (await request(settings)).json()).limitMB, 64);
  assert.equal(await get(url), "hit");
  assert.equal(calls, 1);
  assert.equal(await get(mediaUrl + "a.webp"), null);
  assert.equal(await get(mediaUrl + "private&poster=1"), null);
  await (await request(mediaUrl + "bad&poster=1")).text();
  assert.equal((await cache.status()).count, 1);
  const pending = request("cover?source=huangtao&id=64");
  await started.promise;
  assert.equal((await (await request(settings + "/clear", {})).json()).count, 0);
  slow.resolve({jpeg:poster});
  await (await pending).arrayBuffer();
  assert.equal((await cache.status()).count, 0);
  await get(url);
  assert.equal((await cache.status()).count, 1);
  assert.equal((await (await request(settings, {limitMB:0,maxAgeDays:3})).json()).count, 0);
  await get(url);
  assert.equal((await cache.status()).count, 0);
  assert.equal(await fs.readFile(media, "utf8"), "untouched");
  await stop();
  await start("");
  assert.equal((await request(settings + "/clear", {})).status, 403);
});
