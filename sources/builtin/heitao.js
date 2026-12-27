// 黑桃免费专区。只读取公开网页的目录和剧集元数据，观看在官网完成。
const SITE = "https://heitaodj.com";
const ROOT = SITE + "/index.php/vod/";
const ID = /^[1-9]\d{0,15}$/;
const TABS = [{ type_id: "free", type_name: "免费专区" }];

function check(condition, message, code = "INVALID_RESPONSE") {
  if (!condition) throw Object.assign(new Error("黑桃：" + message), { code });
}

function official(id) {
  return ROOT + "detail/id/" + id + ".html";
}

async function read(url) {
  const response = await fetch(url, { timeoutMs: 12000 });
  check(response.ok, "官网返回 HTTP " + response.status, response.status === 404 ? "NOT_FOUND" : "UPSTREAM");
  if (response.url) check(response.url === url, "页面地址与请求不符");
  return response.text();
}

function card(id, title) {
  return {
    vod_id: id,
    vod_name: title,
    vod_remarks: "18+ · 免费专区 · 官网查看",
    vod_official_url: official(id)
  };
}

function free(item) {
  const badges = item.find(".pw-badge");
  return badges.length === 1 && item.find(".pw-badge-free").text() === "免费";
}

async function listing(page, keyword) {
  const n = Number(page);
  check(Number.isSafeInteger(n) && n > 0, "无效页码", "BAD_INPUT");
  const path = keyword
    ? "search/" + (n > 1 ? "page/" + n + "/" : "") + "wd/" + encodeURIComponent(keyword) + ".html"
    : "free" + (n > 1 ? "/page/" + n : "") + ".html";
  const doc = html.parse(await read(ROOT + path));
  const main = doc.find("#main-content").first();
  const list = main.find("ul.m-list").first();
  check(list.length, "目录结构异常");
  const items = new Map();
  for (const item of Array.from(list.find("li.m-item"))) {
    if (!free(item)) continue;
    const title = item.find("h3.title a").first();
    const match = /^\/index\.php\/vod\/detail\/id\/([1-9]\d{0,15})\.html$/.exec(title.attr("href"));
    const name = title.text().replace(/&(amp|quot|apos|lt|gt|#39);/g, (_, key) =>
      ({ amp: "&", quot: '"', apos: "'", lt: "<", gt: ">", "#39": "'" })[key]).trim();
    if (!match || !name) continue;
    items.set(match[1], card(match[1], name));
  }
  if (!keyword) check(items.size, "未找到明确标注免费的剧目");
  const hasMore = Array.from(main.find("a")).some(a => a.attr("rel") === "next");
  return { page: n, pagecount: hasMore ? 0 : n, hasMore, list: [...items.values()] };
}

function movieTitle(page, url) {
  for (const [, raw] of page.matchAll(/<script\b[^>]*\btype=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    let entries;
    try { entries = JSON.parse(raw); } catch { continue; }
    if (!Array.isArray(entries)) continue;
    const entry = entries.find(item => item?.["@type"] === "Movie" && item.url === url);
    if (typeof entry?.name === "string" && entry.name.trim()) return entry.name.trim();
  }
  check(false, "剧目详情与请求不符");
}

var spider = {
  id: "heitao",
  name: "黑桃短剧（18+ · 免费专区 · 官网查看）",
  version: "1.0.0",

  async home() {
    return { class: TABS, list: (await listing(1)).list };
  },

  async category(tid, page = 1) {
    check(tid === "free", "无效分类", "BAD_INPUT");
    return listing(page);
  },

  async search(keyword, quick, page = 1) {
    const word = String(keyword ?? "").trim();
    if (!word) return { page: 1, pagecount: 0, hasMore: false, list: [] };
    check(!/[\\/]/.test(word) && word !== "." && word !== "..", "无效搜索词", "BAD_INPUT");
    return listing(page, word);
  },

  async detail(id) {
    check(ID.test(id), "无效剧目编号", "BAD_INPUT");
    const url = official(id);
    const raw = await read(url);
    const doc = html.parse(raw);
    check(free(doc.find("h1.title").first()) && doc.find(".pw-tip-free").length === 1,
      "该剧当前未明确标注免费", "NOT_FOUND");
    const vod = card(String(id), movieTitle(raw, url));
    const match = /^共\s*([1-9]\d{0,5})\s*集$/.exec(doc.find(".ep-count").text());
    if (match) {
      vod.vod_total = Number(match[1]);
      vod.vod_remarks = vod.vod_total + "集 · " + vod.vod_remarks;
    }
    return { list: [{ ...vod, vod_play_url: "", vod_play_from: "" }] };
  },

  async play() {
    check(false, "请打开官网查看", "NOT_FOUND");
  }
};
