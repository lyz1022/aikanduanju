import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFileSync } from "node:fs";
import { createHuangjuRuntime } from "../sources/huangju.mjs";

function builtin(name, additions = {}) {
  const context = { URL, ...additions };
  vm.runInNewContext(readFileSync(new URL("../../sources/builtin/" + name + ".js", import.meta.url), "utf8"), context);
  return context;
}

test("河马保留跳号，冲突编号和重复章节 ID 在详情和播放时均不可选", async () => {
  const chapter = (chapterIndex, chapterId, isCharge = 0) => ({
    chapterId, chapterIndex, isCharge,
    chapterVideoVo: { mp4: "https://dzzt-video.cbread.cn/" + chapterId + ".mp4" }
  });
  const data = {
    bookInfoVo: { bookId: "2", bookName: "样本", totalChapterNum: "6" },
    chapterList: [chapter(1, 11), chapter(2, 12), chapter(2, 13), chapter(4, 14), chapter(5, 14, 1), chapter(7, 17)]
  };
  const { spider } = builtin("hema", { fetch: async () => new Response(
    '<script id="__NEXT_DATA__" type="application/json">' + JSON.stringify({ props: { pageProps: data } }) + "</script>") });
  const row = (await spider.detail("2")).list[0];
  assert.equal(row.vod_total, 6);
  assert.equal(row.vod_number_conflict, true);
  assert.equal(row.vod_play_url, "第1集$2:11#第7集$2:17");
  for (const id of [12, 13, 14]) await assert.rejects(spider.play("", "2:" + id), { code: "NOT_FOUND" });
  assert.equal((await spider.play("", "2:17")).url, "https://dzzt-video.cbread.cn/17.mp4");
});

test("剧果只剔除重号、重复 ID 与受限集，不中断其他分集", async () => {
  const ep = (id, epNo, locked = false) => ({ id, epNo, playable: true, locked });
  const book = { id: 12, slug: "test", title: "样本", totalEpisodes: 6,
    episodes: [ep(41, 1), ep(42, 2), ep(43, 2), ep(44, 4), ep(44, 5, true), ep(47, 7)] };
  const runtime = createHuangjuRuntime(async target => {
    assert.equal(new URL(target).pathname, "/dramas/test-12");
    return Response.json(book);
  });
  const row = (await runtime.call("detail", ["test-12"])).list[0];
  assert.equal(row.vod_number_conflict, true);
  assert.equal(row.vod_total, 6);
  assert.equal(row.vod_play_url, "第1集$test-12:41#第7集$test-12:47");
  for (const id of [42, 43, 44]) await assert.rejects(runtime.call("play", ["", "test-12:" + id]), /未开放/);
});

test("牛牛归档脚本的两种片单只认明确集号，拒绝错剧和空片单的虚构分集", async () => {
  const ctx = { URL };
  vm.runInNewContext(readFileSync(new URL("../../archive/sources/niuniu-1.1.1.js.txt", import.meta.url), "utf8"), ctx);
  let info = { id: 51, episodeList: [{ episode: 1, id: 10 }, { id: 11 }, { episode: "3", id: 13 },
    { episode: "4xx", id: 14 }] };
  ctx.requestJson = async address => ({ data: address.endsWith("movieDesc") ? { id: 51, totalEpisode: 3 } : info });
  ctx.csjDetail = async () => ({ data: { episode_right_list: [{ index: 1 }, {}, { index: 3 }] } });
  let row = (await ctx.spider.detail("51")).list[0];
  assert.equal(row.vod_number_conflict, true);
  assert.equal(row.vod_total, 3);
  assert.equal(row.vod_play_url, "第1集$51+10#第3集$51+13");
  info = { id: 51, thirdPlayId: 128 };
  row = (await ctx.spider.detail("51")).list[0];
  assert.equal(row.vod_number_conflict, true);
  assert.equal(row.vod_play_url, "第1集$1+free+128#第3集$3+free+128");
  info = { id: 51, episodeList: [] };
  assert.equal((await ctx.spider.detail("51")).list[0].vod_play_url, "");
  info = { id: 52, episodeList: [{ episode: 1, id: 1 }] };
  await assert.rejects(ctx.spider.detail("51"), { code: "INVALID_RESPONSE" });
});
