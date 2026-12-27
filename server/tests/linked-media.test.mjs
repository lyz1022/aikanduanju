import assert from "node:assert/strict";
import test from "node:test";
import { link, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, truncate, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createLinkedMedia } from "../sources/linked-media.mjs";

const ep = (number, url = "https://media.example.com/" + number + ".mp4") => ({ number, url });
const badInput = { code: "BAD_INPUT" };

async function setup(t) {
  const root = await mkdtemp(path.join(tmpdir(), "linked-media-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = path.join(root, "linked-media");
  return { root, dir, ...createLinkedMedia(root) };
}

test("授权片单按来源和区分大小写的剧目 ID 隔离，排序去重、重载和解除", async t => {
  const { root, dir, read, save } = await setup(t);
  const a = ep(2), b = ep(15, "https://cdn.example.com/movie.M3U8");
  assert.deepEqual(await read("heitao", "Ab"), []);
  assert.deepEqual(await save("heitao", "Ab", []), []);
  assert.deepEqual(await readdir(root), []);
  assert.deepEqual(await save("heitao", "Ab", [b, a, a]), [a, b]);
  assert.deepEqual(await read("heitao", "ab"), []);
  assert.deepEqual(await read("yeguo", "Ab"), []);
  assert.deepEqual(await createLinkedMedia(root).read("heitao", "Ab"), [a, b]);
  const files = await readdir(dir);
  assert.equal(files.length, 1);
  if (process.platform !== "win32") assert.equal((await stat(path.join(dir, files[0]))).mode & 0o777, 0o600);
  assert.deepEqual(await save("heitao", "Ab", []), []);
  assert.deepEqual(await read("heitao", "Ab"), []);
  assert.deepEqual(await readdir(dir), []);
  for (const source of ["yeguo", "huangdou", "jinguoduanju", "duanju-one"]) {
    await save(source, "a-_01", [a]);
    assert.deepEqual(await read(source, "a-_01"), [a]);
  }
});

test("拒绝非法剧目编号、非正整数、冲突集号和过长片单，拒绝操作不破坏已有片单", async t => {
  const { read, save } = await setup(t);
  const rows = Array.from({ length: 1201 }, (_, i) => ep(i + 1));
  await save("heitao", "57", rows);
  for (const key of ["..", "a/b", ".", "x".repeat(129), "1%2F2", 12, null, "", ["a"]]) {
    await assert.rejects(read("heitao", key), badInput);
    await assert.rejects(save("heitao", key, rows), badInput);
  }
  for (const source of ["other", "../yeguo", "hongguo", "constructor"]) {
    await assert.rejects(save(source, "57", [ep(1)]), badInput);
  }
  for (const number of [0, -2, 0.1, "1", false, null, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])
    await assert.rejects(save("heitao", "57", [ep(number)]), badInput);
  await assert.rejects(save("heitao", "57", {}), badInput);
  await assert.rejects(save("heitao", "57", [ep(1), ep(1, ep(2).url)]), badInput);
  await assert.rejects(save("heitao", "57", rows.map(r => ep(r.number, "https://example.org/" + "a".repeat(2000) + ".mp4"))), { code: "TOO_BIG" });
  assert.deepEqual(await read("heitao", "57"), rows);
});

test("链接仅接受公网 HTTPS 普通 MP4/M3U8，保存不做网络请求", async t => {
  const { save } = await setup(t);
  for (const host of ["localhost", "box", "nas.local", "nas.internal", "192.168.1.2", "127.1", "2130706433",
    "0x7f000001", "[::1]", "[::ffff:127.0.0.1]", "[fe80::1]", "127.0.0.1.", "user@mail.example.com",
    "@cdn.example.com", "media.example.com:443", "media.example.com:8443", "bad..example.com"]) {
    await assert.rejects(save("yeguo", "12", [ep(1, "https://" + host + "/a.mp4")]), { code: "BAD_URL" });
  }
  for (const url of ["file:///file.mp4", "http://example.com/a.mp4", "https://example.com/a.ts",
    "https://example.com/a.mp4#", "https://example.com/a.mp4?", "https://example.com/a.mp4?foo=.mp4",
    "https://example.com/a\n.mp4", "https://example.com/" + "x".repeat(4096) + ".mp4", "not a url", 2]) {
    await assert.rejects(save("heitao", "12", [ep(1, url)]), { code: "BAD_URL" });
  }
});

test("目录、文件符号链接和硬链接均不能读、覆盖或解除", async t => {
  const { read, save, dir, root } = await setup(t);
  const outside = path.join(root, "elsewhere");
  await mkdir(outside);
  await symlink(outside, dir, "dir");
  const verify = async () => {
    await assert.rejects(read("heitao", "57"));
    await assert.rejects(save("heitao", "57", [ep(2)]));
    await assert.rejects(save("heitao", "57", []));
  };
  await verify();
  assert.deepEqual(await readdir(outside), []);
  await unlink(dir);
  await save("heitao", "57", [ep(1)]);
  const file = path.join(dir, (await readdir(dir))[0]);
  const target = path.join(outside, "file");
  await writeFile(target, "untouched");
  await unlink(file);
  await symlink(target, file);
  await verify();
  await unlink(file);
  await link(target, file);
  await verify();
  assert.equal(await readFile(target, "utf8"), "untouched");
});

test("本地片单每次读取均检查大小、归属、内容及地址", async t => {
  const { read, save, dir } = await setup(t);
  await save("heitao", "57", [ep(1)]);
  const file = path.join(dir, (await readdir(dir))[0]);
  await writeFile(file, "{");
  await assert.rejects(read("heitao", "57"), { code: "BAD_JSON" });
  await writeFile(file, JSON.stringify({ source: "yeguo", id: "57", episodes: [] }));
  await assert.rejects(read("heitao", "57"), { code: "BAD_JSON" });
  await writeFile(file, JSON.stringify({ source: "heitao", id: "57", episodes: [ep(1, "https://localhost/x.mp4")] }));
  await assert.rejects(read("heitao", "57"), { code: "BAD_URL" });
  await truncate(file, 2 * 1024 * 1024 + 1);
  await assert.rejects(read("heitao", "57"), { code: "TOO_BIG" });
});

test("并发替换后只保留完整片单，不留下临时文件", async t => {
  const { read, save, dir } = await setup(t);
  await Promise.all(Array.from({ length: 8 }, (_, i) => save("heitao", "57", [ep(i + 1)])));
  const [item] = await read("heitao", "57");
  assert.deepEqual(item, ep(item.number));
  assert.equal((await readdir(dir)).length, 1);
});
