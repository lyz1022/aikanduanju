import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { SourceRuntime, validateMeta } from "../sources/runtime.mjs";

const site = "https://jinguoduanju.app";
const file = new URL("../../sources/builtin/jinguoduanju.js", import.meta.url);
const code = readFileSync(file, "utf8");
const example = { id: 305, title: "测试", filmType: "FREE", episodeCount: 12 };

function fixture(t, replies) {
  const { meta, problems } = validateMeta(code);
  assert.deepEqual(problems, []);
  assert.equal(meta.id, "jinguoduanju");
  const rt = new SourceRuntime({ code, meta, file: file.pathname });
  t.after(() => rt.dispose());
  const calls = [];
  rt.handleFetch = ({ id, payload }) => {
    const url = new URL(payload.url);
    assert.equal(url.origin, site);
    assert.equal(payload.method, "GET");
    assert.match(url.pathname, /^\/api\/v1\/dramas(?:\/\d+)?$/);
    calls.push(url.pathname + url.search);
    const result = { status: 200, ok: true, url: payload.url, ...replies.shift() };
    rt.worker.send({ type: "fetch-result", id, ok: true, result });
  };
  return { calls, rt };
}

test("禁果 · 目录去重及分页复用快照，热门分类与搜索结果分离", async (t) => {
  const items = Array.from({ length: 97 }, (_, i) => ({ ...example, id: i + 1 }));
  const { rt, calls } = fixture(t, [
    { text: JSON.stringify([...items, items[0], { ...example, id: "../1" }]) },
    { text: JSON.stringify([example]) }, { text: "[]" }
  ]);
  const home = await rt.call("home");
  assert.equal(home.list.length, 96);
  const tail = await rt.call("category", ["latest", 2]);
  assert.equal(tail.list[0].vod_id, "97");
  assert.equal(tail.hasMore, false);
  assert.equal(tail.pagecount, 2);
  assert.equal((await rt.call("category", ["heat", 1])).list.length, 1);
  assert.equal((await rt.call("search", ["测试&", false, 1])).list.length, 0);
  assert.deepEqual(calls, ["/api/v1/dramas?sort=latest", "/api/v1/dramas?sort=heat", "/api/v1/dramas?sort=latest&q=%E6%B5%8B%E8%AF%95%26"]);
});

test("禁果 · 每次查询详情都查新，公开集数独立于播放权限", async (t) => {
  const replies = ["FREE", "VIP", "COIN"].map((filmType, i) => ({
    text: JSON.stringify({ drama: { ...example, filmType, episodeCount: 12 + i },
      episodes: [{ id: 1, number: 1, locked: false, preview: "https://example.com/preview.mp4" }] })
  }));
  const { rt, calls } = fixture(t, replies);
  for (const count of [12, 13, 14]) {
    const item = (await rt.call("detail", ["305"])).list[0];
    assert.equal(item.vod_total, count);
    assert.equal(item.vod_official_url, site + "/play/305");
    assert.equal(item.vod_play_url, "");
  }
  await assert.rejects(rt.call("play", ["", "305:1"]), { code: "NOT_FOUND" });
  assert.equal(calls.length, 3);
});

test("禁果 · 拒绝输入越界、重定向、剧目错配和鉴权要求", async (t) => {
  const { rt, calls } = fixture(t, [
    { url: "https://example.com/" },
    { text: JSON.stringify({ drama: example, episodes: [] }) },
    { ok: false, status: 401 }
  ]);
  await assert.rejects(rt.call("detail", ["../305"]), /无效/);
  await assert.rejects(rt.call("category", ["latest", -1]), /无效/);
  await assert.rejects(rt.call("category", ["other", 1]), /无效/);
  await assert.rejects(rt.call("search", ["A".repeat(257)]), /过长/);
  assert.equal(calls.length, 0);
  await assert.rejects(rt.call("home"), /地址/);
  await assert.rejects(rt.call("detail", ["456"]), /不匹配/);
  await assert.rejects(rt.call("home"), /401/);
  assert.equal(calls.length, 3);
});
