// 禁果公开目录。免费分类也不等于开放媒体，播放留在官网，不注册设备、不请求播放令牌。
const SITE = "https://jinguoduanju.app";
const TABS = [
  { type_id: "latest", type_name: "最新" },
  { type_id: "heat", type_name: "热门" }
];
const ID = /^[1-9]\d{0,19}$/;
// 官网一次返回整份目录。短期复用有限数量的快照，翻页不重新下载相同目录。
const snapshots = new Map();
const PAGE_SIZE = 96;

function check(condition, message, code = "INVALID_RESPONSE") {
  if (!condition) throw Object.assign(new Error("禁果短剧：" + message), { code });
}

async function read(path) {
  const url = SITE + "/api/v1/dramas" + path;
  const response = await fetch(url, { timeoutMs: 10000 });
  check(response.ok, "官网返回 HTTP " + response.status, response.status === 404 ? "NOT_FOUND" : "UPSTREAM");
  check(!response.url || response.url === url, "官网接口地址发生变化");
  return response.json();
}

function card(drama) {
  const total = drama.episodeCount;
  const id = String(drama.id);
  return {
    vod_id: id,
    vod_name: drama.title.trim(),
    vod_total: Number.isSafeInteger(total) && total > 0 ? total : 0,
    vod_remarks: ["18+", Number.isSafeInteger(total) && total > 0 ? total + "集" : "", "官网观看"].filter(Boolean).join(" · "),
    vod_official_url: SITE + "/play/" + id
  };
}

function valid(drama) {
  return ID.test(drama?.id) && typeof drama.title === "string" && drama.title.trim();
}

async function listing(sort, word, page) {
  const current = Number(page);
  check(Number.isSafeInteger(current) && current > 0 && current <= 100000, "无效页码", "BAD_INPUT");
  check(TABS.some(tab => tab.type_id === sort), "无效分类", "BAD_INPUT");
  const query = "?sort=" + sort + (word ? "&q=" + encodeURIComponent(word) : "");
  let result = snapshots.get(query);
  if (!result || Date.now() - result.at >= 90000) {
    const data = await read(query);
    check(Array.isArray(data), "目录格式异常");
    const rows = new Map();
    for (const drama of data) {
      if (valid(drama)) rows.set(String(drama.id), card(drama));
    }
    check(rows.size || !data.length, "未识别到有效剧目");
    result = { items: [...rows.values()], at: Date.now() };
    snapshots.set(query, result);
    while (snapshots.size > 4) snapshots.delete(snapshots.keys().next().value);
  }
  const pagecount = Math.ceil(result.items.length / PAGE_SIZE);
  return {
    page: current, pagecount, hasMore: current < pagecount,
    list: result.items.slice((current - 1) * PAGE_SIZE, current * PAGE_SIZE)
  };
}

var spider = {
  id: "jinguoduanju",
  name: "禁果短剧（18+ 官网观看）",
  version: "1.0.0",
  async home() {
    const page = await listing("latest", "", 1);
    return { class: TABS, list: page.list };
  },
  category(tid, page = 1) {
    return listing(tid, "", page);
  },
  async search(keyword, quick, page = 1) {
    const word = String(keyword ?? "").trim();
    if (!word) return { page: 1, pagecount: 0, hasMore: false, list: [] };
    check(new TextEncoder().encode(word).length <= 256, "搜索词过长", "BAD_INPUT");
    return listing("latest", word, page);
  },
  async detail(id) {
    check(ID.test(id), "无效剧目 ID", "BAD_INPUT");
    const data = await read("/" + id);
    check(valid(data?.drama) && String(data.drama.id) === String(id) && Array.isArray(data.episodes), "剧目详情不匹配");
    return { list: [{ ...card(data.drama), vod_play_from: "", vod_play_url: "" }] };
  },
  async play() {
    throw Object.assign(new Error("禁果短剧：请前往官网观看"), { code: "NOT_FOUND" });
  }
};
