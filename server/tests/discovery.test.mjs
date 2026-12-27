import test from "node:test";
import {syncIcons} from "../../scripts/sync-ui-icons.mjs";
import vm from "node:vm";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { createCatalog } from "../catalog.mjs";

const item = n => ({ vod_id: n, vod_name: "样片" + n, vod_content: "简介" + n, vod_tag: "都市/喜剧" });
const classes = [
  { type_id: "hot", type_name: "热播" },
  { type_id: "new", type_name: "上新榜", group: "rank" },
  { type_id: "genre1", type_name: "都市", group: "genre" },
  { type_id: "special", type_name: "专题测例", group: "topic" }
];
function fixture(extra) {
  const calls = [];
  const sources = {
    get: id => ({ id, type: "js", builtin: true }),
    runtime: id => ({
      async call(method, params) {
        calls.push([id, method, params[0], params[1]]);
        if (method === "home") return { class: classes, list: [item(1), item(2)], ...extra };
        if (method === "category") return {
          page: params[1], pagecount: 2, list: [{ ...item(params[1] + 5), rank: 3 }]
        };
        throw Error("unexpected method");
      }
    })
  };
  return { catalog: createCatalog({ sources, provider: {} }), calls };
}

test("首页保留频道、题材、榜单和专题，续页转到该源指定频道", async () => {
  const { catalog, calls } = fixture({ home_tid: "hot", pagecount: 2, featured: [item(8), item(8), item(9)] });
  const home = await catalog.home("hema");
  assert.deepEqual(home.classes.map(c => c.group), [undefined, "rank", "genre", "topic"]);
  assert.deepEqual(home.featured.map(i => i.id), ["8", "9"]);
  assert.equal(home.featured[0].desc, "简介8");
  assert.equal(home.hasMore, true);
  const next = await catalog.home("hema", 2);
  assert.equal(next.items[0].id, "7");
  assert.equal(next.hasMore, false);
  assert.deepEqual(calls.at(-1), ["hema", "category", "hot", 2]);
});

test("推荐使用当前来源的官方推荐分类，翻页不串源，保留榜单名次", async () => {
  const { catalog, calls } = fixture({ recommend_tid: "new" });
  for (const n of [1, 2]) {
    const result = await catalog.recommend(n, "huangtao");
    assert.equal(result.source, "huangtao");
    assert.equal(result.tid, "new");
    assert.equal(result.items[0].rank, 3);
    assert.equal(result.items[0].source, "huangtao");
    assert.equal(result.hasMore, n === 1);
    assert.deepEqual(calls.at(-1), ["huangtao", "category", "new", n]);
  }
});

test("未声明有效分区时保留单页，不请求其他站点，不伪造榜单", async () => {
  const { catalog, calls } = fixture({ home_tid: "absent", recommend_tid: "absent", hasMore: true });
  const home = await catalog.home("xifan");
  assert.equal(home.hasMore, false);
  const rec = await catalog.recommend(1, "xifan");
  assert.deepEqual(rec.items.map(i => i.title), ["样片1", "样片2"]);
  assert.equal(rec.hasMore, false);
  assert.equal(calls.length, 1);
});

// 和 p2-frontend 一致，直接在最小 VM 环境中运行实际前端函数。
const app = readFileSync(new URL("../../web/app.js", import.meta.url), "utf8");
function block(start, end) {
  const a = app.indexOf(start);
  const b = app.indexOf(end, a);
  assert.ok(a >= 0 && b > a);
  return app.slice(a, b);
}

test("缺图海报对标题做转义，直连与图片代理失败后不再循环请求", () => {
  const img = {};
  const context = { authUrl: url => url, state: { posterCacheEnabled:false } };
  vm.runInNewContext(block("function titlePoster(", "function makeCover("), context);
  const { bindPoster } = context;
  bindPoster(img, "https://example.com/cover", "示例<&>");
  assert.equal(img.src, "https://example.com/cover");
  img.onerror();
  assert.match(img.src, /^\/api\/media\?u=/);
  img.onerror();
  assert.equal(img.onerror, null);
  assert.equal(img.title, "剧名海报");
  assert.match(decodeURIComponent(img.src), /示例&lt;&amp;&gt;/);
  bindPoster(img, "https://example.com/ok", "示例");
  assert.equal(img.title, "");
  assert.equal(img.src, "https://example.com/ok");
  context.state.posterCacheEnabled = true;
  bindPoster(img, "https://example.com/cached", "示例");
  assert.match(img.src, /^\/api\/media\?u=/);
  img.onerror();
  assert.equal(img.src, "https://example.com/cached");
  img.onerror();
  assert.equal(img.onerror, null);
  assert.equal(img.title, "剧名海报");
});

test("独立精选不从首页榜单删掉前六名，原生精选仍可去重", () => {
  const items = Array.from({ length: 12 }, (_, i) => ({ id: i + 1, title: "示例" + i }));
  let resets = 0;
  const context = { state: { mode: "home", items }, discovery: {stopTurn(){resets++;}}, renderHero() {}, renderHeroStrip() {} };
  vm.runInNewContext(block("function heroKey(", "function renderHeroStrip(") +
    block("function withoutHero(", "function setView("), context);
  context.renderHeroPool(items.slice(0, 6));
  assert.equal(context.withoutHero(items)[0].id, 1);
  context.renderHeroPool();
  assert.equal(context.withoutHero(items)[0].id, 7);
  assert.equal(resets, 2);
});

test("首页和详情共用完整句子摘要，展开后保留原文", () => {
  const context = {};
  vm.runInNewContext(block("function synopsisEnd(", "function renderSynopsis("), context);
  const first = "短剧剧情".repeat(19) + "。";
  const rest = "后续故事".repeat(30);
  for (const min of [32, 64]) {
    assert.equal(context.synopsisEnd(first + rest, min), first.length);
    assert.equal(context.synopsisEnd(first, min), first.length);
    assert.equal(context.synopsisEnd(rest, min), rest.length);
    assert.equal(context.synopsisEnd("", min), 0);
  }
});

test("导航和精选工具都有对应控件，图标能从本地资源解析", () => {
  const html = readFileSync(new URL("../../web/index.html", import.meta.url), "utf8");
  const sprite = readFileSync(new URL("../../web/icons/ui.svg", import.meta.url), "utf8");
  const ids = Array.from(html.matchAll(/\sid="([^"]+)"/g), m => m[1]);
  assert.equal(new Set(ids).size, ids.length);
  for (const [, id] of app.matchAll(/\$\('([\w-]+)'\)\.addEventListener/g)) {
    assert.ok(ids.includes(id), id);
  }
  assert.ok(syncIcons(html)===html, "请运行 node scripts/sync-ui-icons.mjs --write，同步图标及品牌标志");
  assert.doesNotMatch(html, /<use\b[^>]+href="(?!#ak-i-)/);
  const references = Array.from(html.matchAll(/<use href="#ak-i-([\w-]+)"/g));
  assert.ok(references.length>80);
  for (const [, name] of references) {
    assert.ok(ids.includes("ak-i-" + name), name);
    assert.ok(sprite.includes('id="' + name + '"'), name);
  }
  assert.doesNotMatch(html, /\p{Extended_Pictographic}/u);
});
