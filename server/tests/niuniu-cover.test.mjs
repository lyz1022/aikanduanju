import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import { validateMeta } from "../sources/runtime.mjs";

const code = readFileSync(new URL("../../archive/sources/niuniu-1.1.1.js.txt", import.meta.url), "utf8");
const poster = "https://p3-csj-sign.byteimg.com/";
const link = id => poster + id + ".jpeg";

function fixture({ lookup, image } = {}) {
  const ctx = { URL };
  const calls = [];
  vm.runInNewContext(code, ctx);
  ctx.requestJson = async (address, options) => {
    const id = Number(JSON.parse(options.body).id);
    const endpoint = new URL(address).pathname.split("/").pop();
    calls.push({ endpoint, id });
    if (endpoint === "movieDetails") return { data: lookup ? lookup(id) : { id, thirdPlayId: id + 100 } };
    if (endpoint === "movieDesc") return { data: { id, name: "示例", cover: "" } };
    const records = Array.from({ length: 24 }, (_, i) => ({ id: i + 1, cover: "", name: "示例" + i }));
    return { data: { records, total: 24 } };
  };
  ctx.csjDetail = async third => {
    calls.push({ endpoint: "poster", id: third });
    const item = image ? image(third) : { cover_image: link(third) };
    return { data: { list: [item] } };
  };
  return { src: ctx.spider, calls };
}

test("牛牛归档脚本 · 保留首屏上限，按需加载第 7 部以后，分类、搜索与详情共享同一地址", async () => {
  assert.deepEqual(validateMeta(code).problems, []);
  const { src, calls } = fixture();
  const initial = await src.category("示例", 1);
  assert.equal(initial.list.filter(row => row.vod_pic).length, 6);
  assert.equal(calls.filter(c => c.endpoint === "poster").length, 6);
  const start = calls.length;
  const urls = await Promise.all([src.cover("17"), src.cover("17")]);
  assert.deepEqual(urls, [link(117), link(117)]);
  assert.equal(calls.length - start, 2);
  assert.equal((await src.detail("17")).list[0].vod_pic, urls[0]);
  assert.equal((await src.category("示例", 1)).list[16].vod_pic, urls[0]);
  assert.equal((await src.search("示例", false, 1)).list[16].vod_pic, urls[0]);
  assert.equal((await src.detail("22")).list[0].vod_pic, link(122));
  assert.equal((await src.search("示例", false, 1)).list[21].vod_pic, link(122));
  assert.equal(await src.cover("22"), link(122));
  assert.equal(calls.filter(c => c.endpoint === "poster" && c.id === 122).length, 1);
});

test("牛牛归档脚本 · 拒绝无效剧号、错配详情或无效的第三方编号", async () => {
  const { src, calls } = fixture({ lookup: id => id === 1 ? { id: 2, thirdPlayId: 101 } : { id, thirdPlayId: "x&" } });
  for (const id of ["", "-1", "0", "../17", "9999999999999999999999"]) assert.equal(await src.cover(id), "");
  assert.equal(calls.length, 0);
  assert.equal(await src.cover("1"), "");
  assert.equal(await src.cover("2"), "");
  assert.equal(calls.filter(c => c.endpoint === "poster").length, 0);
});

test("牛牛归档脚本 · 仅选取有效 HTTPS 图片，支持备用地址，临时失败不污染缓存", async () => {
  const bad = ["https://p3-csj-sign.byteimg.com.example.org/a.jpg", "http://p3-csj-sign.byteimg.com/a.jpg",
    "https://user@p3-csj-sign.byteimg.com/a.jpg", "https://localhost/a.jpg", link(7) + "?x-expires=1234"];
  let first = true;
  const { src } = fixture({ image: id => {
    if (first) { first = false; throw new Error("临时失败"); }
    if (id === 107) return { cover_image_v2s: [{ main_url: bad[4], backup_url: link(id) }] };
    return { cover_image: bad[id - 101] };
  } });
  assert.equal(await src.cover(7), "");
  assert.equal(await src.cover(7), link(107));
  for (let i = 1; i <= bad.length; i++) assert.equal(await src.cover(i), "");
});
