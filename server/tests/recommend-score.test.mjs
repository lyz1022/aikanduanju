import test from "node:test";
import assert from "node:assert/strict";
import { createRecommend } from "../recommend.mjs";

test("猜你喜欢的排序权重不作为剧集评分，无有效平台评分时不返回星标", async () => {
  const catalog = {
    recommend: async page => ({items:page === 1 ? [
      {id:"a",score:8.9}, {id:"b"}, {id:"c",score:120}, {id:"d",score:0}, {id:"e",score:9.9}
    ] : []}),
  };
  const rec = createRecommend({catalog});
  const {items} = await rec.forYou();
  assert.deepEqual(items.map(i=>i.id), ["a","b","c","d","e"]);
  assert.deepEqual(items.map(i=>i.score), [8.9,undefined,undefined,undefined,9.9]);
  rec.stop();
});

test("跨源公开目录的同 ID 评分分别保留，不通过其他用户观看记录建立候选", async () => {
  const a = {source:"hongguo",id:"1",title:"少年"},
    b = {source:"hongguo",id:"2",title:"少年飞行"};
  const catalog = {
    recommend: async page => ({items:page===1?[{...b,score:"9.3"}]:[]}),
  };
  const users = {listHistory:()=>[a],allHistory:()=>{throw Error("不得读取其他账号观看记录")}};
  const rec = createRecommend({catalog, users});
  // 2.1 的跨源候选来自公开目录，不来自其他账号的历史。
  rec.observe({source:"other",items:[{...b,source:"other",score:7.6}]});
  rec.observe({source:"hongguo",items:[{...b,score:"9.3"}]});
  const {items} = await rec.forYou({user:{id:1}});
  assert.equal(items.find(i=>i.source==="hongguo")?.score, 9.3);
  assert.equal(items.find(i=>i.source==="other")?.score, 7.6);
  rec.stop();
});
