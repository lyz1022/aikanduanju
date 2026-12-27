import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createPosterCache } from "../poster-cache.mjs";

const image = await fs.readFile(new URL("../../web/posters/home.webp", import.meta.url));
const type = "image/webp", DAY = 86400000, MiB = 1024 * 1024;
async function setup(t) {
  const root = await fs.mkdtemp(path.join(tmpdir(),"poster-test-"));
  const dir = path.join(root,"cache");
  let time = Date.now();
  const opened = [];
  t.after(async () => {
    for (const cache of opened) await cache.close();
    await fs.rm(root, { recursive:true, force:true });
  });
  return { dir, root, advance:ms => { time += ms; }, open() {
    const store = createPosterCache({ dir, now:() => time });
    opened.push(store);
    return store;
  }};
}

test("在线海报跨重启复用，读取不延期，配置与过期清理独立于剧库", async t => {
  const { open, advance, dir } = await setup(t);
  const cache = open();
  const key = "https://cdn.example/poster?token=example";
  assert.deepEqual(await cache.status(), { limitMB:512, maxAgeDays:30, count:0, usedBytes:0 });
  const config = { limitMB:128, maxAgeDays:3 };
  await cache.configure(config);
  assert.equal(await cache.put(key, image, type), true);
  advance(DAY);
  assert.deepEqual(await cache.get(key), { type, body:image });
  assert.equal(await cache.get("different"), null);
  await cache.close();
  assert.equal((await fs.readdir(dir)).some(name=>name.includes("example")), false);
  const next = open();
  assert.deepEqual(await next.status(), { ...config, count:1, usedBytes:image.length });
  assert.deepEqual(await next.get(key), { type, body:image });
  await next.close();
  advance(2*DAY);
  const expired = open();
  assert.equal(await expired.get(key), null);
  assert.deepEqual(await fs.readdir(dir), ["poster-settings.json"]);
});

test("缓存按最后读取排序，缩小容量立即清理，满额写入也不超限", async t => {
  const { open, advance } = await setup(t);
  // 在真实 WebP 的 RIFF 尾部附上填充块，构造 8 MiB 边界样本。
  const big = Buffer.alloc(8 * MiB);
  image.copy(big);
  big.writeUInt32LE(big.length-8,4);
  big.write("JUNK",image.length);
  big.writeUInt32LE(big.length-image.length-8,image.length+4);
  let cache = open();
  for (let i = 0; i < 9; i++) {
    assert.equal(await cache.put(String(i), big, type),true);
    advance(5000);
  }
  assert.ok(await cache.get("0"));
  await cache.close();
  cache = open();
  const stats = await cache.configure({limitMB:64, maxAgeDays:30});
  assert.ok(stats.usedBytes <= 64*MiB && stats.count > 0);
  assert.ok(await cache.get("0"));
  assert.equal(await cache.get("1"), null);
  for (let i = 9; i < 12; i++) {
    advance(5000);
    assert.equal(await cache.put(String(i), big, type),true);
    assert.ok((await cache.status()).usedBytes <= 64*MiB);
  }
});

test("缓存设置只接受有效整数，关闭清空后重启不再存图", async t => {
  const { open } = await setup(t);
  const cache = open();
  for (const [limitMB,maxAgeDays] of [[63,1],[4097,5],["64",1],[-1,3],[512,0],[512,91],[512,1.2]]) {
    await assert.rejects(cache.configure({limitMB,maxAgeDays}), {code:"BAD_INPUT"});
  }
  assert.equal((await cache.status()).limitMB,512);
  await Promise.all(Array.from({length:10},()=>cache.put("abc", image, type)));
  assert.equal((await cache.status()).count,1);
  const config = { limitMB:0, maxAgeDays:90 };
  assert.deepEqual(await cache.configure(config), { ...config, count:0, usedBytes:0 });
  await cache.close();
  const off = open();
  assert.equal(await off.put("abc",image,type),false);
  assert.deepEqual(await off.status(), { ...config, count:0, usedBytes:0 });
});

test("缓存不写入错误页、错标类型、截断数据和超大文件，读取发现损坏后删除", async t => {
  const { open, dir } = await setup(t);
  const cache = open();
  for (const [body,mime] of [[Buffer.alloc(80)," ; "], [Buffer.from("<html>"),"image/jpeg"],
    [image,"image/svg+xml"],[image.subarray(0,75),type],[Buffer.alloc(8*MiB+1),type]]) {
    assert.equal(await cache.put("invalid",body,mime),false);
  }
  await cache.put("abc",image,type);
  const file = path.join(dir,(await fs.readdir(dir))[0]);
  const corrupt = Buffer.from(image);
  corrupt[180] ^= 1;
  await fs.writeFile(file, corrupt);
  assert.equal(await cache.get("abc"),null);
  assert.deepEqual(await fs.readdir(dir),[]);
});

test("清理只触及缓存独有文件，不跟随软链接或改写硬链接，不接管替换的目录", async t => {
  const { open, dir, root } = await setup(t);
  const outside = path.join(root,"manual.jpg");
  await fs.writeFile(outside,image);
  const cache = open();
  await cache.put("abc",image,type);
  const file = path.join(dir,(await fs.readdir(dir))[0]);
  await fs.unlink(file);
  await fs.symlink(outside,file);
  assert.equal(await cache.get("abc"), null);
  assert.equal(await cache.put("abc",image,type),false);
  await fs.unlink(file);
  await fs.link(outside,file);
  await fs.writeFile(path.join(dir,"poster.jpg"),"manual");
  await cache.put("xyz",image,type);
  const count = (await cache.clear()).count;
  assert.equal(count,0);
  assert.equal((await fs.lstat(file)).nlink,2);
  assert.equal(await fs.readFile(path.join(dir,"poster.jpg"),"utf8"),"manual");
  await fs.rename(dir,dir+".old");
  await fs.symlink(root,dir);
  assert.equal(await cache.put("abc",image,type),false);
  assert.equal(await open().put("abc",image,type),false);
  assert.deepEqual(await fs.readFile(outside),image);
});

test("JPEG 与 PNG 真实图片可缓存且重读类型不变", async t => {
  const { open } = await setup(t);
  const cache = open();
  for (const [codec,mime] of [["mjpeg","image/jpeg"],["png","image/png"]]) {
    const img = execFileSync("ffmpeg",["-v","error","-i","pipe:0","-frames:v","1","-c:v",codec,
      "-f","image2pipe","pipe:1"],{input:image});
    assert.equal(await cache.put(codec,img,mime),true);
    assert.deepEqual(await cache.get(codec), {type:mime,body:img});
  }
});
