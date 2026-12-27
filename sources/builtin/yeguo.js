// 只读取野果官网公开 HTML 与 JSON-LD。搜索范围为首页推荐，播放交给官网。
const SITE = "https://yeguodj.com";
const TABS = [
  { type_id: "explore", type_name: "探索", path: "/explore/drama/" },
  { type_id: "latest", type_name: "最新", path: "/explore/drama/0-0-0-0-1/" },
  { type_id: "hot", type_name: "最热", path: "/explore/drama/0-0-0-0-2/" },
  { type_id: "rank", type_name: "排行榜", path: "/rank/drama/" },
  { type_id: "week", type_name: "周榜", path: "/rank/drama/week/" },
  { type_id: "month", type_name: "月榜", path: "/rank/drama/month/" }
];

function check(condition, message, code = "INVALID_RESPONSE") {
  if (!condition) throw Object.assign(new Error("野果：" + message), { code });
}

async function request(path) {
  const response = await fetch(SITE + path, { timeoutMs: 15000 });
  check(response.ok, "HTTP " + response.status, response.status === 404 ? "NOT_FOUND" : "UPSTREAM");
  if (response.url) check(new URL(response.url).origin === SITE, "官网地址发生变化");
  return response.text();
}

function text(value) {
  return value.replace(/<[^>]*>/g, "").replace(/&(amp|quot|apos|lt|gt|#39|nbsp);/g, (_, key) =>
    ({ amp: "&", quot: '"', apos: "'", lt: "<", gt: ">", "#39": "'", nbsp: " " })[key]
  ).replace(/\s+/g, " ").trim();
}

function card(id, name) {
  return {
    vod_id: id,
    vod_name: name,
    vod_remarks: "18+ · 官网查看",
    vod_official_url: SITE + "/drama/detail/" + id + "/"
  };
}

function cards(html) {
  const items = new Map();
  const links = /<a\b[^>]*\shref=["']\/drama\/detail\/([1-9]\d{0,15})\/["'][^>]*>([\s\S]*?)<\/a>/gi;
  for (const [, id, body] of html.matchAll(links)) {
    const title = /<h3\b[^>]*>([\s\S]*?)<\/h3>/i.exec(body);
    if (!title) continue;
    const name = text(title[1]);
    if (name && !items.has(id)) items.set(id, card(id, name));
  }
  check(items.size, "页面缺少公开短剧列表");
  return [...items.values()];
}

async function listing(tid, page) {
  const current = Number(page);
  const tab = TABS.find(item => item.type_id === tid);
  check(tab && Number.isSafeInteger(current) && current > 0,
    "无效分类或页码", "BAD_INPUT");
  const path = tab.path + (current > 1 ? "page/" + current + "/" : "");
  const html = await request(path);
  const canonical = /<link\b[^>]*\brel=["']canonical["'][^>]*\bhref=["']([^"']+)["']/i.exec(html);
  check(!canonical || canonical[1] === SITE + path, "官网返回的目录与请求页不符");
  const next = tab.path + "page/" + (current + 1) + "/";
  const hasMore = [...html.matchAll(/<a\b[^>]*\shref=["']([^"']+)["']/gi)].some(link => link[1] === next);
  return { page: current, pagecount: hasMore ? 0 : current, hasMore, list: cards(html) };
}

var spider = {
  id: "yeguo",
  name: "野果 AI 短剧（18+ · 官网查看）",
  version: "1.1.0",

  async home() {
    const { list } = await listing("explore", 1);
    return { class: TABS.map(({ type_id, type_name }) => ({ type_id, type_name })), list };
  },

  async category(tid, page = 1) {
    return listing(tid, page);
  },

  async search(keyword, quick, page = 1) {
    const word = String(keyword || "").trim().toLowerCase();
    const list = word && Number(page) === 1
      ? cards(await request("/")).filter(item => item.vod_name.toLowerCase().includes(word))
      : [];
    return { page: Number(page), pagecount: 1, hasMore: false, list };
  },

  async detail(id) {
    check(/^[1-9]\d{0,15}$/.test(id), "无效剧目编号", "BAD_INPUT");
    const path = "/drama/detail/" + id + "/";
    const html = await request(path);
    for (const [, json] of html.matchAll(/<script\b[^>]*\btype=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
      let graph;
      try { graph = JSON.parse(json)["@graph"]; } catch { continue; }
      if (!Array.isArray(graph)) continue;
      const series = graph.find(item => item?.["@type"] === "CreativeWorkSeries" && item.url === SITE + path);
      if (!series || typeof series.name !== "string" || !series.name.trim()) continue;
      const vod = { ...card(String(id), series.name.trim()), vod_play_url: "", vod_play_from: "" };
      const total = series.numberOfEpisodes;
      if (Number.isSafeInteger(total) && total > 0) {
        vod.vod_total = total;
        vod.vod_remarks = total + "集 · " + vod.vod_remarks;
      }
      return { list: [vod] };
    }
    check(false, "详情缺少匹配的公开剧目信息");
  },

  async play() {
    check(false, "请打开官网查看", "NOT_FOUND");
  }
};
