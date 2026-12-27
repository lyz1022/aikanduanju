import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rename, rm, symlink, truncate, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHuangdouRuntime } from "../sources/huangdou.mjs";

const book = {
  source: "huangdou", sourceId: "009007199254740993", id: "other", title: "样例 A", desc: "简介",
  categoryName: "都市", tags: ["剧情", "都市"], totalEpisode: "12", vip: true,
  coverUrl: "https://example.invalid/untrusted", vod_official_url: "https://example.invalid",
  vod_play_url: "https://example.invalid/test.mp4"
};

async function setup(t) {
  const root = await mkdtemp(path.join(tmpdir(), "huangdou-test-"));
  const dir = path.join(root, "huangdou");
  const file = path.join(dir, "library.json");
  const runtime = createHuangdouRuntime(root);
  t.after(async () => { runtime.dispose(); await rm(root, { recursive: true, force: true }); });
  await mkdir(dir);
  const save = dramas => writeFile(file, JSON.stringify({ dramas }));
  return { root, dir, file, runtime, save };
}

test("黄豆只读取指定本地文件，缺少配置时给出路径提示", async t => {
  const { root, dir, runtime } = await setup(t);
  await writeFile(path.join(root, "library.json"), JSON.stringify({ dramas: [book] }));
  await writeFile(path.join(dir, "ui-state.json"), JSON.stringify({ dramas: [book] }));
  await assert.rejects(runtime.call("home"), { code: "NOT_FOUND", message: /huangdou/ });
  await assert.rejects(runtime.call("play", ["", "id"]), { code: "NOT_FOUND", message: /不含视频/ });
});

test("黄豆跨来源过滤、分类、分页、标题检索及长 ID", async t => {
  const { runtime, save } = await setup(t);
  const extra = Array.from({ length: 24 }, (_, n) => ({
    source: "huangdou", sourceId: String(n), name: "样例 B" + n, episodeCount: 5, intro: "介绍"
  }));
  await save([{ ...book, source: "huangguo" }, book, ...extra]);
  const [home, second] = await Promise.all([runtime.call("home"), runtime.call("category", ["all", 2])]);
  assert.equal(home.list.length, 24);
  assert.equal(home.hasMore, true);
  assert.equal(second.list.length, 1);
  assert.equal(second.hasMore, false);
  assert.equal(second.list[0].vod_total, 5);
  assert.equal(second.list[0].vod_content, "介绍");
  const tid = home.class.find(c => c.type_name === "都市").type_id;
  const category = await runtime.call("category", [tid, 1]);
  assert.equal(category.list.length, 1);
  const result = await runtime.call("search", ["样例 a", false, 1]);
  assert.equal(result.list.length, 1);
  assert.equal(result.list[0].vod_id, book.sourceId);
  assert.equal((await runtime.call("search", ["样例", false, 2])).list.length, 1);
  await assert.rejects(runtime.call("category", ["all", -1]), { code: "BAD_INPUT" });
  const detail = await runtime.call("detail", [book.sourceId]);
  const item = detail.list[0];
  assert.equal(item.vod_total, 12);
  assert.equal(item.vod_tag, "都市/剧情");
  assert.match(item.vod_remarks, /VIP/);
  assert.equal(item.vod_play_url, "");
  assert.doesNotMatch(JSON.stringify([home, detail]), /example\.invalid/);
  await assert.rejects(runtime.call("detail", [book.id]), { code: "NOT_FOUND" });
});

test("黄豆目录原子替换和修改后重读，移除、损坏或关闭后不再返回旧结果", async t => {
  const { file, save, runtime } = await setup(t);
  const total = async () => (await runtime.call("detail", [book.sourceId])).list[0].vod_total;
  await save([book]);
  assert.equal(await total(), 12);
  await writeFile(file + ".new", JSON.stringify({ dramas: [{ ...book, totalEpisode: "13" }] }));
  await rename(file + ".new", file);
  assert.equal(await total(), 13);
  await save([{ ...book, totalEpisode: "未知", episodeCount: "14" }]);
  assert.equal(await total(), 14);
  await writeFile(file, "{");
  await assert.rejects(total(), { code: "BAD_JSON" });
  await unlink(file);
  await assert.rejects(total(), { code: "NOT_FOUND" });
  await save([book]);
  assert.equal(await total(), 12);
  runtime.dispose();
  await assert.rejects(total(), { code: "SOURCE_LOAD" });
});

test("黄豆拒绝异常目录、重复 ID、数字精度丢失及超限文件", async t => {
  const { runtime, save, file } = await setup(t);
  for (const data of [{}, [book, book], [{ ...book, sourceId: 123 }]]) {
    await save(data);
    await assert.rejects(runtime.call("home"), { code: "BAD_JSON" });
  }
  await save([{ ...book, source: "hongguo" }]);
  await assert.rejects(runtime.call("home"), { code: "EMPTY" });
  await save(Array(100001).fill(null));
  await assert.rejects(runtime.call("home"), { code: "TOO_BIG" });
  await truncate(file, 32 * 1024 * 1024 + 1);
  await assert.rejects(runtime.call("home"), { code: "TOO_BIG" });
});

test("黄豆拒绝目录替代文件及目录和文件符号链接", async t => {
  const { runtime, root, dir, file } = await setup(t);
  await mkdir(file);
  await assert.rejects(runtime.call("home"), { code: "BAD_INPUT" });
  await rm(file, { recursive: true });
  const original = path.join(root, "library.json");
  await writeFile(original, JSON.stringify({ dramas: [book] }));
  await symlink(original, file);
  await assert.rejects(runtime.call("home"), { code: "BAD_INPUT" });
  await rm(dir, { recursive: true });
  await symlink(root, dir, "dir");
  await assert.rejects(runtime.call("home"), { code: "BAD_INPUT" });
});
