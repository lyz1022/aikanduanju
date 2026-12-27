// 短剧one 的公开 HTML。分集只保留稳定编号，播放与下载时重新核对官网免费标记。
const SITE = "https://duanju.one";
const SLUG = /^[A-Za-z0-9_-]{1,128}$/;
const TYPES = [
  { type_id: "all", type_name: "全部" },
  { type_id: "free", type_name: "免费" },
  { type_id: "completed", type_name: "已完结" }
];

function check(condition, message, code = "INVALID_RESPONSE") {
  if (!condition) throw Object.assign(new Error("短剧one：" + message), { code });
}

function checkVerification(response) {
  check(response.headers?.["cf-mitigated"] !== "challenge",
    "官网要求浏览器验证，暂时无法获取分集，请到官网查看", "NEED_PARSE");
}

async function documentAt(path) {
  const url = SITE + path;
  const response = await fetch(url, { timeoutMs: 10000, redirect: "manual" });
  checkVerification(response);
  check(response.ok, "官网返回 HTTP " + response.status, response.status === 404 ? "NOT_FOUND" : "SOURCE_LOAD");
  check(!response.url || response.url === url, "请求地址发生变化");
  const body = await response.text();
  // 播放许可可能标在播放器的父元素，沙箱的 HTML 选择器不支持按属性查找。
  if (path.includes("/ep/")) {
    const permissions = body.matchAll(/\bdata-player-can-watch\s*=\s*["']?([^"'\s>]+)/gi);
    for (const match of permissions) check(match[1] === "1", "该集未公开", "NOT_FOUND");
  }
  return html.parse(body);
}

function text(value) {
  return value.replace(/&(amp|quot|lt|gt|#39);/g,
    (_, id) => ({ amp: "&", quot: '"', lt: "<", gt: ">", "#39": "'" })[id])
    .replace(/\s+/g, " ").trim();
}

function localPath(link) {
  const value = link.attr("href");
  if (!value || /[?#\\]|\.\./.test(value)) return "";
  const path = value.startsWith(SITE + "/") ? value.slice(SITE.length) : value;
  return path.startsWith("/") ? path.replace(/\/$/, "") : "";
}

async function listPage(page = 1, query = "") {
  const n = Number(page);
  check(Number.isSafeInteger(n) && n >= 1 && n <= 1000, "页码无效", "BAD_INPUT");
  const params = [query, n > 1 ? "page=" + n : ""].filter(Boolean).join("&");
  const doc = await documentAt("/" + (params ? "?" + params : ""));
  const grid = doc.find(".drama-grid").first();
  check(grid.length, "官网目录结构异常");
  const cards = new Map();
  for (const link of Array.from(grid.find("a.drama-card"))) {
    const path = localPath(link);
    const id = /^\/drama\/([\w-]{1,128})$/.exec(path)?.[1];
    const title = text(link.find("h2").text() || link.find("img").attr("alt").replace(/封面$/, ""));
    if (!id || !title || cards.has(id)) continue;
    const total = Number(/(\d{1,6})\s*集/.exec(link.find(".episode-count").text())?.[1]) || 0;
    const badge = text(link.find(".badge").text());
    cards.set(id, {
      vod_id: id, vod_name: title, vod_total: total, vod_official_url: SITE + path,
      vod_remarks: ["18+", badge, total ? total + "集" : ""].filter(Boolean).join(" · ")
    });
  }
  const next = Array.from(doc.find(".pagination a")).some(a => a.attr("rel").split(/\s+/).includes("next"));
  return { list: [...cards.values()], page: n, pagecount: next ? 0 : n, hasMore: next && n < 1000 && cards.size > 0 };
}

// 普通选集与番外分开。遇到重复且互相矛盾的状态时，按未公开处理。
function chapters(doc, slug) {
  const entries = new Map();
  for (const section of Array.from(doc.find("section.series-episodes"))) {
    if (section.attr("class").split(/\s+/).includes("specials")) continue;
    for (const link of Array.from(section.find("a"))) {
      const match = /^\/drama\/([\w-]+)\/ep\/([1-9]\d{0,5})$/.exec(localPath(link));
      if (!match || match[1] !== slug) continue;
      const n = Number(match[2]);
      const free = text(link.find("small").text()) === "免费" &&
        !/paid|vip|preview|locked|trailer/i.test(link.attr("class"));
      entries.set(n, free && entries.get(n) !== false);
    }
  }
  return entries;
}

function publicVideo(doc) {
  const videos = Array.from(doc.find("video")).filter(v => v.attr("data-public-media-url"));
  check(videos.length === 1, "未提供明确的正片播放地址", "NOT_FOUND");
  const video = videos[0];
  const raw = video.attr("data-public-media-url").replace(/&amp;/g, "&");
  check(!/preview|trailer|sample/i.test(raw + " " + video.attr("class")) &&
    ["data-is-preview", "data-vip", "data-paid", "data-locked", "data-drm"]
      .every(k => ["", "0", "false"].includes(video.attr(k))) &&
    (URL.canParse(raw) || raw.startsWith("/player/public-media/")), "未提供公开正片", "NOT_FOUND");
  const url = new URL(raw, SITE);
  // 官网免费播放器先返回临时入口，实际 MP4 由站方跳转至 CDN。
  const publicEntry = url.origin === SITE && /^\/player\/public-media\/[1-9]\d{0,19}$/.test(url.pathname);
  check(url.protocol === "https:" && !url.port && !url.username && !url.password && !url.hash &&
    /^(?:[a-z0-9-]+\.)*duanju\.one$/.test(url.hostname) && (publicEntry || /\.(mp4|m3u8)$/i.test(url.pathname)),
    "不支持的媒体地址");
  return { url: url.href, publicEntry };
}

// 免费入口也可能返回 HTML 验证页。只接受本站 MP4 或一次跳转到明确的播放器 CDN。
async function resolvePublicEntry(url, referer) {
  const options = { timeoutMs: 10000, redirect: "manual",
    headers: { Referer: referer, Range: "bytes=0-31" } };
  let result = await fetch(url, options);
  checkVerification(result);
  if (result.status === 302) {
    const location = result.headers?.location;
    check(location && URL.canParse(location), "官网未给出可用的媒体地址", "SOURCE_LOAD");
    const target = new URL(location);
    check(target.origin === "https://cdn.duanju.one" && !target.username && !target.password &&
      !target.hash && /^\/player\/.+/.test(target.pathname) && !/preview|trailer|sample/i.test(target.pathname),
      "媒体跳转不符合官网播放器格式", "SOURCE_LOAD");
    url = target.href;
    result = await fetch(url, options);
    checkVerification(result);
  }
  check(result.ok && result.status === 206, "媒体未返回视频分段，HTTP " + result.status, "SOURCE_LOAD");
  const bytes = new Uint8Array(await result.arrayBuffer());
  check(/^bytes 0-31\/[1-9]\d*$/i.test(result.headers?.["content-range"] || "") &&
    bytes.length === 32 && bytes[4] === 102 && bytes[5] === 116 && bytes[6] === 121 && bytes[7] === 112,
    "媒体响应不含有效的 MP4 文件头", "SOURCE_LOAD");
  return url;
}

var spider = {
  id: "duanju-one",
  name: "短剧one（18+）",
  version: "1.2.0",

  async home() {
    return { class: TYPES, ...await listPage() };
  },

  async category(tid, page) {
    check(TYPES.some(type => type.type_id === tid), "分类无效", "BAD_INPUT");
    return listPage(page, tid === "all" ? "" : "filter=" + tid);
  },

  async search(keyword, quick, page) {
    const word = String(keyword ?? "").trim();
    if (!word) return { list: [], page: 1, pagecount: 0, hasMore: false };
    return listPage(page, "q=" + encodeURIComponent(word));
  },

  async detail(id) {
    check(typeof id === "string" && SLUG.test(id), "剧目编号无效", "BAD_INPUT");
    const path = "/drama/" + id;
    const doc = await documentAt(path);
    const title = text(doc.find(".series-watch-heading h1").first().text());
    const entries = chapters(doc, id);
    check(title && entries.size, "官网详情无匹配剧集");
    const links = [...entries.keys()].filter(n => entries.get(n)).sort((a, b) => a - b)
      .map(n => "第" + n + "集$" + id + ":" + n);
    return { list: [{
      vod_id: id, vod_name: title, vod_total: entries.size, vod_official_url: SITE + path,
      vod_remarks: "18+ · 共" + entries.size + "集 · 免费" + links.length + "集",
      vod_play_from: "短剧one（免费集）", vod_play_url: links.join("#")
    }] };
  },

  async play(flag, id) {
    const parts = /^([\w-]{1,128}):([1-9]\d{0,5})$/.exec(id);
    check(parts, "分集编号无效", "BAD_INPUT");
    const path = "/drama/" + parts[1] + "/ep/" + parts[2];
    const doc = await documentAt(path);
    check(chapters(doc, parts[1]).get(Number(parts[2])), "该集未明确标记为免费", "NOT_FOUND");
    const media = publicVideo(doc);
    const referer = SITE + path;
    const url = media.publicEntry ? await resolvePublicEntry(media.url, referer) : media.url;
    return { parse: 0, url, header: { Referer: referer } };
  }
};
