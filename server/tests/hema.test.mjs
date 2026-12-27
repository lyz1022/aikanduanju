import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import { validateMeta } from "../sources/runtime.mjs";

const source = readFileSync(new URL("../../sources/builtin/hema.js", import.meta.url), "utf8");
const book = {
  bookId: "123", bookName: "测试", coverWap: "https://example.com/cover.jpg",
  bookTypeThree: [{ name: "都市" }], totalChapterNum: "8", statusDesc: "完本"
};
const video = "https://dzzt-video.cbread.cn/1.mp4";
const page = pageProps => new Response('<script id="__NEXT_DATA__" type="application/json">' +
  JSON.stringify({ props: { pageProps } }) + "</script>");

function create(fetch) {
  const ctx = { URL, fetch };
  vm.runInNewContext(source, ctx);
  return ctx.spider;
}

test("河马源通过元数据校验，分类编码及末页状态与官网一致", async () => {
  const { meta, problems } = validateMeta(source);
  assert.equal(meta.id, "hema");
  assert.deepEqual(problems, []);
  const paths = [];
  const spider = create(async url => {
    paths.push(url);
    return page({
      typeThreeList: [{ typeThreeIds: [0], name: "全部" }, { typeThreeIds: [5, 8], name: "都市" }],
      seoColumnVos: [{ id: 1, name: "短剧推荐", bookInfos: [book] },
        { id: 4, name: "短剧精选", bookInfos: [{ ...book, bookId: "321", introduction: "简介" }] }],
      bookList: [book], page: paths.length, pages: 2
    });
  });
  const home = await spider.home();
  assert.equal(home.class[0].group, "topic");
  assert.equal(home.class[2].type_id, "0");
  assert.equal(home.class[3].type_id, "5-8");
  assert.equal(home.class[3].group, "genre");
  assert.equal(home.recommend_tid, "column:1");
  assert.equal(home.home_tid, "column:1");
  assert.equal(home.list[0].vod_pic, book.coverWap);
  assert.equal(home.featured[0].vod_id, "321");
  assert.equal(home.featured[0].vod_content, "简介");
  assert.equal(home.list[0].vod_tag, "都市");
  const category = await spider.category("5-8", 2);
  assert.equal(category.list[0].vod_id, "123");
  assert.equal(category.hasMore, false);
  assert.equal((await spider.category("column:4")).list[0].vod_id, "321");
  assert.equal((await spider.category("column:4", 2)).list.length, 0);
  assert.deepEqual(paths, ["https://www.kuaikaw.cn/", "https://www.kuaikaw.cn/browse/5-8/2", "https://www.kuaikaw.cn/"]);
  await assert.rejects(spider.category("column:99"), { code: "NOT_FOUND" });
  await assert.rejects(spider.category("column:foo"), { code: "BAD_INPUT" });
});

test("河马搜索用接口的 isMore 判断翻页，失败时不返回伪空列表", async () => {
  const spider = create(async (url, options) => {
    assert.equal(url, "https://www.kuaikaw.cn/seo/video/6007");
    assert.equal(options.method, "POST");
    assert.deepEqual(JSON.parse(options.body), { sourceType: 1, keyword: "测试", index: 2 });
    return Response.json({ retCode: 0, data: { isMore: 1, bookList: [book] } });
  });
  const result = await spider.search("测试", false, 2);
  assert.equal(result.list[0].vod_name, "测试");
  assert.equal(result.hasMore, true);
  const failed = create(async () => Response.json({ retCode: 4 }));
  await assert.rejects(failed.search("测试"), { code: "UPSTREAM" });
});

test("河马仅展示有可信 MP4 的明确免费分集，播放时重新确认免费状态", async () => {
  const chapter = (n, isCharge, mp4 = video) => ({
    chapterIndex: n, chapterId: String(100 + n), isCharge, chapterVideoVo: { mp4 }
  });
  const chapters = [
    chapter(3, 0), chapter(2, "1"), chapter(1, "0"), chapter(4, null), chapter(5, undefined),
    chapter(6, "0", "http://dzzt-video.cbread.cn/test.mp4"),
    chapter(7, "0", "https://dzzt-video.cbread.cn.evil.example/test.mp4"),
    chapter(8, "0", "https://dzzt-video.cbread.cn/test.m3u8")
  ];
  const spider = create(async url => {
    assert.equal(url, "https://www.kuaikaw.cn/drama/123");
    return page({ bookInfoVo: book, chapterList: chapters });
  });
  const { list: [item] } = await spider.detail("123");
  assert.equal(item.vod_play_url, "第1集$123:101#第3集$123:103");
  assert.match(item.vod_remarks, /免费可播 2 集/);
  assert.equal((await spider.play("", "123:101")).url, video);
  chapters[2].isCharge = "1";
  for (const n of [101, 102, 104, 105, 106, 107, 108, 109]) {
    await assert.rejects(spider.play("", "123:" + n), { code: "NOT_FOUND" });
  }
});

test("河马拒绝错误输入、异常页面及错剧", async () => {
  const spider = create(async () => new Response("加载失败"));
  await assert.rejects(spider.play("", video), { code: "BAD_INPUT" });
  await assert.rejects(spider.detail("../drama"), { code: "BAD_INPUT" });
  await assert.rejects(spider.category("../", 1), { code: "BAD_INPUT" });
  await assert.rejects(spider.home(), { code: "INVALID_RESPONSE" });
  const other = create(async () => page({ bookInfoVo: book, chapterList: [] }));
  await assert.rejects(other.detail("99"), { code: "INVALID_RESPONSE" });
});
