import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createRecommend } from "../recommend.mjs";

test("2.1 的账号偏好、访客和公开候选独立，且不读取其他账号历史", async () => {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE users(id INTEGER PRIMARY KEY); INSERT INTO users VALUES(1),(2)");
  const now = Date.now();
  const items = [
    { source: "demo", id: "1", title: "示例甲", tags: ["仙侠"], score: 9 },
    { source: "demo", id: "2", title: "示例乙", tags: ["都市"], score: 8 },
  ];
  const users = {
    listHistory: () => [], listFavorites: () => [], listFollows: () => [],
    allHistory: () => { throw Error("推荐不应读取其他用户的历史"); },
  };
  const rec = createRecommend({ catalog: { recommend: async () => ({ source: "demo", items }) }, users, db, now: () => now });
  try {
    rec.observe({ source: "demo", items });
    const a = rec.configure({ id: 1 }, { change: { type: "genres", liked: ["仙侠"], disliked: [] } });
    const b = rec.configure({ id: 2 }, { change: { type: "genres", liked: ["都市"], disliked: [] } });
    assert.deepEqual(a.preferences.liked, ["仙侠"]);
    assert.deepEqual(b.preferences.liked, ["都市"]);
    assert.deepEqual(rec.configure({ id: 1 }, {}).preferences.liked, ["仙侠"]);
    assert.deepEqual(rec.configure(null, {}).preferences.liked, []);
    assert.equal((await rec.forYou({ user: { id: 1 } })).items[0].id, "1");
    assert.equal((await rec.forYou({ user: { id: 2 } })).items[0].id, "2");
  } finally { rec.stop(); db.close(); }
});
