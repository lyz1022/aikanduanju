import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import { validateMeta } from "../sources/runtime.mjs";

const code = readFileSync(new URL("../../sources/builtin/yeguo.js", import.meta.url), "utf8");
const site = "https://yeguodj.com";
const link = site + "/drama/detail/57/";
const list = '<a href="/drama/detail/57/"><h3 class="line-clamp-1">示例 &amp; Test</h3></a>' +
  '<a href="/drama/detail/57/"><h3>重复</h3></a><a href="/tag/abc/"><h3>无关链接</h3></a>';
const series = { "@type": "CreativeWorkSeries", name: "示例", url: link, numberOfEpisodes: 12 };
const detail = item => '<script type="application/ld+json">' +
  JSON.stringify({ "@graph": [{ "@type": "BreadcrumbList" }, item] }) + "</script>";

function create(response) {
  const ctx = { URL, fetch: async url => response(url) };
  vm.runInNewContext(code, ctx);
  return ctx.spider;
}

test("野果源仅显示官网目录，按下一页链接翻页", async () => {
  const { meta, problems } = validateMeta(code);
  assert.equal(meta.id, "yeguo");
  assert.deepEqual(problems, []);
  const urls = [];
  const spider = create(url => {
    urls.push(url);
    return new Response(list + '<a href="/rank/drama/page/2/">下一页</a>');
  });
  const home = await spider.home();
  assert.equal(home.list.length, 1);
  assert.equal(home.list[0].vod_name, "示例 & Test");
  assert.equal(home.list[0].vod_official_url, link);
  assert.equal((await spider.category("rank", 1)).hasMore, true);
  assert.equal((await spider.category("rank", 2)).hasMore, false);
  assert.deepEqual(urls, [site + "/explore/drama/", site + "/rank/drama/", site + "/rank/drama/page/2/"]);
});

test("野果最新、最热、周榜和月榜按官方路径翻页，拒绝错页", async () => {
  for (const [tid, prefix] of [
    ["latest", "/explore/drama/0-0-0-0-1/"], ["hot", "/explore/drama/0-0-0-0-2/"],
    ["week", "/rank/drama/week/"], ["month", "/rank/drama/month/"]
  ]) {
    const page = site + prefix + "page/2/";
    const spider = create(url => {
      assert.equal(url, page);
      return new Response('<link rel="canonical" href="' + page + '">' +
        list + '<a href="' + prefix + 'page/3/">下一页</a>');
    });
    assert.equal((await spider.category(tid, 2)).hasMore, true);
  }
  const wrong = create(() => new Response('<link rel="canonical" href="' + site + '/rank/drama/">' + list));
  await assert.rejects(wrong.category("week", 2), { code: "INVALID_RESPONSE" });
});

test("野果搜索只匹配首页推荐剧名，空搜索不发请求", async () => {
  const spider = create(url => {
    assert.equal(url, site + "/");
    return new Response(list);
  });
  assert.equal((await spider.search("test")).list.length, 1);
  assert.equal((await spider.search("未命中")).list.length, 0);
  const offline = create(() => assert.fail("不应联网"));
  assert.equal((await offline.search("")).list.length, 0);
  assert.equal((await offline.search("test", false, 2)).list.length, 0);
});

test("野果详情校验作品归属，只从公开结构化数据读取集数，无播放路径", async () => {
  const spider = create(url => {
    assert.equal(url, link);
    return new Response(detail(series));
  });
  const [vod] = (await spider.detail("57")).list;
  assert.equal(vod.vod_official_url, link);
  assert.equal(vod.vod_total, 12);
  assert.equal(vod.vod_play_url, "");
  await assert.rejects(spider.play("", "57"), { code: "NOT_FOUND" });
  const missing = create(() => new Response(detail({ ...series, numberOfEpisodes: null })));
  assert.equal((await missing.detail("57")).list[0].vod_total, undefined);
  await assert.rejects(missing.detail("58"), { code: "INVALID_RESPONSE" });
});

test("野果拒绝无效参数、上游错误和异常页面", async () => {
  const offline = create(() => assert.fail("无效参数不应联网"));
  await assert.rejects(offline.detail("../"), { code: "BAD_INPUT" });
  await assert.rejects(offline.category("../"), { code: "BAD_INPUT" });
  await assert.rejects(offline.category("rank", 0), { code: "BAD_INPUT" });
  await assert.rejects(create(() => new Response("empty")).home(), { code: "INVALID_RESPONSE" });
  await assert.rejects(create(() => new Response("", { status: 503 })).home(), { code: "UPSTREAM" });
});
