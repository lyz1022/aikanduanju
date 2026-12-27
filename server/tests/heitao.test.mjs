import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import { validateMeta } from "../sources/runtime.mjs";
import { htmlShim } from "../sources/shims.js";

const source = readFileSync(new URL("../../sources/builtin/heitao.js", import.meta.url), "utf8");
const site = "https://heitaodj.com/index.php/vod/";
const free = '<span class="pw-badge pw-badge-free">免费</span>';
const vip = '<span class="pw-badge pw-badge-vip">会员</span>';
const tile = (id, badge) => '<li class="m-item">' + badge +
  '<h3 class="title"><a href="/index.php/vod/detail/id/' + id + '.html">甲 &amp; 乙</a></h3></li>';
const listing = items => '<main id="main-content"><ul class="m-list">' + items + '</ul>' +
  '<a rel="next" href="/index.php/vod/free/page/2.html">下一页</a></main>' + tile(5, free);
const detail = (badge, url) => '<h1 class="title">示例' + badge + '</h1>' +
  '<p class="pw-tip-free">免费</p><span class="ep-count">共 10 集</span>' +
  '<script type="application/ld+json">' + JSON.stringify([
    { "@type": "Movie", name: "示例", url }
  ]) + '</script>';

function create(fetch) {
  const ctx = { URL, fetch };
  vm.runInNewContext(htmlShim + source, ctx);
  return ctx.spider;
}

test("黑桃免费专区排除重复、会员、未标明、冲突标签及非主目录", async () => {
  const { meta, problems } = validateMeta(source);
  assert.deepEqual(problems, []);
  assert.equal(meta.id, "heitao");
  const urls = [];
  const spider = create(url => {
    urls.push(url);
    return new Response(listing(tile(1, free) + tile(1, free) + tile(2, vip) + tile(3, "") + tile(4, free + vip)));
  });
  const home = await spider.home();
  assert.equal(home.list.length, 1);
  assert.equal(home.list[0].vod_name, "甲 & 乙");
  assert.equal(home.list[0].vod_official_url, site + "detail/id/1.html");
  assert.equal((await spider.category(home.class[0].type_id, 2)).hasMore, true);
  assert.deepEqual(urls, [site + "free.html", site + "free/page/2.html"]);
});

test("黑桃搜索按官网分页编码关键词，允许没有免费结果", async () => {
  const urls = [];
  const spider = create(url => {
    urls.push(url);
    return new Response(listing(tile(2, vip)));
  });
  assert.equal((await spider.search("")).list.length, 0);
  assert.equal((await spider.search("A&B")).list.length, 0);
  await spider.search("AI", false, 2);
  assert.deepEqual(urls, [site + "search/wd/A%26B.html", site + "search/page/2/wd/AI.html"]);
});

test("黑桃仅接受归属正确且明确免费的详情，记录官网集数，不产生下载任务", async () => {
  const url = site + "detail/id/23.html";
  const spider = create(() => new Response(detail(free, url)));
  const [vod] = (await spider.detail("23")).list;
  assert.equal(vod.vod_official_url, url);
  assert.equal(vod.vod_total, 10);
  assert.equal(vod.vod_play_url, "");
  await assert.rejects(spider.play("", "23:1"), { code: "NOT_FOUND" });
  await assert.rejects(spider.detail("24"), { code: "INVALID_RESPONSE" });
  await assert.rejects(create(() => new Response(detail(vip, url))).detail("23"), { code: "NOT_FOUND" });
});

test("黑桃无效参数、异常页面和上游失败不返回伪目录", async () => {
  const offline = create(() => assert.fail("不应发请求"));
  await assert.rejects(offline.category("other"), { code: "BAD_INPUT" });
  await assert.rejects(offline.category("free", -1), { code: "BAD_INPUT" });
  await assert.rejects(offline.search("../"), { code: "BAD_INPUT" });
  await assert.rejects(offline.detail("../"), { code: "BAD_INPUT" });
  await assert.rejects(create(() => new Response("bad")).home(), { code: "INVALID_RESPONSE" });
  await assert.rejects(create(() => new Response("", { status: 503 })).home(), { code: "UPSTREAM" });
});
