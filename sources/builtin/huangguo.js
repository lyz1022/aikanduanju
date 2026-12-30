// 黄果官网公开目录与播放接口。分集只保存作品 ID 与集号，开始播放或下载时请求当次公开地址。
const meta = {
  id: "huangguo",
  name: "黄果 AI 短剧（18+）",
  version: "1.4.2",
  type: "video",
  features: ["search", "categories"]
};
// 直接加载单文件时的默认站点。正式服务由宿主验证公告线路后逐次指定站点。
const DEFAULT_SITE = "https://d99c8.fsiczmhnrk.cc";
const OFFICIAL = "https://huangguoai.com";
const CHANNELS = [
  { type_id: "ai-duanju", type_name: "AI 短剧" },
  { type_id: "ai-manju", type_name: "AI 漫剧" },
  { type_id: "original", type_name: "原创" },
  { type_id: "latest-duanju", type_name: "最新短剧" },
  { type_id: "latest-manju", type_name: "最新漫剧" }
];
// 官网的榜单、题材与专题路径和翻页规则各不相同，只开放已确认的入口。
function groupLinks(group, entries) {
  return Object.entries(entries).map(([slug, type_name]) => ({ type_id: group + ":" + slug, type_name, group }));
}
const RANKS = groupLinks("rank", { hot: "热播榜", recommend: "推荐榜", potential: "飙升榜" });
const GENRES = groupLinks("genre", {
  dushi: "都市", zhichang: "职场", xiandai: "现代", gufeng: "古风", wuxia: "武侠", xianxia: "仙侠",
  qihuan: "奇幻", chuanyue: "穿越", chongsheng: "重生", nixi: "逆袭", gaoxiao: "搞笑", xitong: "系统"
});
const TOPICS = groupLinks("topic", {
  "hot-aiduanju": "精品高分", "huangguoduanjuyuanchuang": "原创爆款", "gufen-wuxiachuanyue": "古风穿越",
  "xianxia-qihuanyaoxiai": "仙侠奇幻", "aimori-chongsheng": "末世重生"
});
const CATEGORIES = [...CHANNELS, ...RANKS, ...GENRES, ...TOPICS];

function failure(code, message) {
  return Object.assign(new Error("黄果短剧：" + message), { code });
}

// 单次调用固定使用同一站点，探测备用线路不会改变在途请求。
function adapter(SITE, probing = false, rules = {}) {
  const timeoutMs = rules.timeoutMs || 10000;
  async function request(path, post = false) {
    const options = { timeoutMs, redirect: "manual" };
    if (post) Object.assign(options, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    if (probing) return fetch(SITE + path, { ...options, timeoutMs: Math.min(4500, timeoutMs) });
    try {
      const res = await fetch(SITE + path, options);
      if (post || ![502, 503, 504].includes(res.status)) return res;
    } catch (err) {
      if (post || !["HTTP_0", "TIMEOUT"].includes(err.code)) throw err;
    }
    // 只重新读取一次，绝不自动重发播放 POST。
    return fetch(SITE + path, options);
  }

  async function readPage(path) {
    const response = await request(path);
    if (!response.ok) throw failure("HTTP_" + response.status, "官网返回 HTTP " + response.status);
    if (response.url && new URL(response.url).origin !== SITE) throw failure("INVALID_RESPONSE", "官网地址发生变化");
    const doc = html.parse(await response.text());
    const canonical = Array.from(doc.find("link")).find(el => el.attr("rel") === "canonical");
    if (canonical && canonical.attr("href") !== SITE + path) {
      throw failure("INVALID_RESPONSE", "官网页面地址与请求不符");
    }
    return doc;
  }

  function titleOf(link) {
    // 宿主的 html.parse 不解码实体，只处理标题中常见的文本转义。
    return link.text().replace(/&(amp|lt|gt|quot|#39);/g,
      (_, key) => ({ amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'" })[key]).trim();
  }

  // data-src 和详情 cover 是站点专用二进制资源。仅接受同站 img 的普通图片地址。
  function coverOf(link) {
    const src = link.find("img").attr("src");
    if (!src || !URL.canParse(src, SITE)) return "";
    const url = new URL(src, SITE);
    if (url.origin !== SITE || url.username || url.password || /placeholder/i.test(url.pathname) ||
        !/\.(?:jpe?g|png|webp|avif)$/i.test(url.pathname)) return "";
    return url.href;
  }

  function cardInfo(card, board) {
    const cls = board ? ".hg-rank-item__" : ".hg-drama-card__";
    const link = card.find(cls + (board ? "cover" : "cover-link"));
    const match = /^\/video\/([1-9]\d{0,19})\/$/.exec(link.attr("href"));
    const name = titleOf(card.find(cls + "title"));
    if (!match || !name) return null;
    const score = /^(\d+(?:\.\d+)?)\s*分?$/.exec(card.find(cls + "score").text());
    const tags = Array.from(card.find(cls + "tags a")).map(titleOf).filter(Boolean);
    const item = {
      vod_official_url: OFFICIAL + match[0], vod_id: match[1], vod_name: name,
      vod_pic: coverOf(link), vod_tag: [...new Set(tags)], score: score ? Number(score[1]) : 0,
      ...episodes(card.find(cls + (board ? "ep" : "episode")).text())
    };
    if (board) {
      // 官网用 <i>TOP</i>01，沙箱会将子节点文字放在父节点文字后面。
      const pos = card.find(".hg-rank-num").text().replace(/^TOP\s*|\s*TOP$/i, "");
      if (/^\d+$/.test(pos) && Number(pos)) item.rank = Number(pos);
      item.bang = board;
      item.heat = titleOf(card.find(cls + "heat-value"));
      item.vod_content = titleOf(card.find(cls + "desc"));
    }
    return item;
  }

  // 公开视频信息与播放请求使用相同的站点和校验，不携带用户凭据。
  async function publicApi(path, post = false) {
    const res = await request(path, post);
    if (!res.ok) throw failure("HTTP_" + res.status, "官网返回 HTTP " + res.status);
    if (res.url && res.url !== SITE + path) throw failure("INVALID_RESPONSE", "接口地址发生变化");
    const json = await res.json();
    if (json?.status !== 1 || !json.data) throw failure("NOT_FOUND", "该内容未公开或暂不可用");
    return json.data;
  }

  function restricted(item) {
    return ["locked", "vip", "is_vip", "is_locked", "requires_login", "is_paid", "price", "preview_only", "is_preview", "drm"]
      .some(key => key in item && ![false, 0, "0"].includes(item[key]));
  }

  async function series(id) {
    if (!/^[1-9]\d{0,19}$/.test(id)) throw failure("BAD_INPUT", "无效剧目 ID");
    const data = await publicApi("/api/videos/" + id);
    if (String(data.id) !== id || typeof data.title !== "string" || !data.title.trim() || !Array.isArray(data.episodes))
      throw failure("INVALID_RESPONSE", "剧目数据不匹配");
    const numbers = new Set();
    if (!restricted(data)) {
      for (const ep of data.episodes) {
        if (ep?.status === 1 && Number.isSafeInteger(ep.ep_num) && ep.ep_num > 0 && ep.ep_num <= 999999 && !restricted(ep))
          numbers.add(ep.ep_num);
      }
    }
    return { data, numbers: [...numbers].sort((a, b) => a - b) };
  }

  function publicStream(play, id, n) {
    if (String(play.id) !== id || play.ep !== n || restricted(play) || play.manifest_method !== "GET")
      throw failure("NOT_FOUND", "该集未提供公开播放地址");
    // 只采用正片主线路。预览、付费和受限资源不进入下载队列。
    const raw = play.streams?.main;
    if (typeof raw !== "string" || !URL.canParse(raw)) throw failure("NOT_FOUND", "没有可用正片");
    const url = new URL(raw);
    if (url.protocol !== "https:" || url.port || url.username || url.password || url.hash ||
        !(url.origin === SITE || /^[a-z0-9-]+\.bustvg\.cn$/.test(url.hostname)) ||
        !/\.(m3u8|mp4)$/i.test(url.pathname)) throw failure("INVALID_RESPONSE", "不支持的媒体地址");
    return { parse: 0, url: url.href };
  }

  function episodes(label) {
    const match = label.match(/(更新至|全|共)\s*(\d{1,6})\s*集/);
    return {
      vod_remarks: "18+ · " + (match ? match[0].replace(/\s/g, "") : "官网查看"),
      vod_total: match ? Number(match[2]) : 0
    };
  }

  async function listing(path, page, panel, board) {
    const n = Number(page ?? 1);
    if (!Number.isSafeInteger(n) || n < 1) throw failure("BAD_INPUT", "无效页码");
    const search = panel === "search";
    if (board && n > 1) return { page: n, pagecount: 1, hasMore: false, list: [] };
    const suffix = (panel === "hot" ? "hot/" : panel === "genre" ? "page/" : "") + n + "/";
    const coverPage = path + (n === 1 ? "" : suffix);
    const doc = await readPage(coverPage);
    // 官网还包含热搜推荐和隐藏的其他频道，不能混入当前列表。
    let root, pager = doc;
    if (search) root = doc.find(".hg-search-results").first();
    else if (board) root = doc.find(".hg-rank-list").first();
    else if (panel === "genre" || panel === "topic") root = doc.find(".hg-card-grid").first();
    else {
      const inPanel = el => el.attr("data-channel-panel") === panel;
      root = Array.from(doc.find(".hg-card-grid")).find(inPanel);
      if (root && !root.find(".hg-drama-card").length) {
        root = Array.from(doc.find("template")).find(el => el.attr("data-panel-cards") === panel);
      }
      pager = Array.from(doc.find(".hg-channel-pager")).find(inPanel);
    }
    if (!root?.length) throw failure("INVALID_RESPONSE", "无法识别官网目录");
    const items = new Map();
    for (const card of Array.from(root.find(board ? ".hg-rank-item" : ".hg-drama-card"))) {
      const item = cardInfo(card, board);
      if (item && !items.has(item.vod_id)) items.set(item.vod_id, { ...item, vod_cover_page: coverPage });
    }
    if (!search && !items.size) throw failure("INVALID_RESPONSE", "官网未返回可识别的剧目");
    const pagecount = board ? 1 : Number(pager?.find(".hg-pager__jump").attr("data-pages")) || 0;
    return { page: n, pagecount, hasMore: items.size > 0 && n < pagecount, list: [...items.values()] };
  }

  function category(tid, page) {
    const entry = CATEGORIES.find(c => c.type_id === tid);
    if (!entry) throw failure("BAD_INPUT", "无效分类");
    const slug = tid.split(":")[1];
    if (entry.group === "rank") return listing("/ranks/" + slug + "/", page, "rank", entry.type_name);
    if (entry.group === "genre") return listing("/tag/" + slug + "/", page, "genre");
    if (entry.group === "topic") return listing("/topics/" + slug + "/", page, "topic");
    if (tid.startsWith("latest-")) return listing("/ai-" + tid.slice(7) + "/", page, "latest");
    return listing("/" + tid + "/", page, tid === "original" ? "drama" : "hot");
  }

  return {
    meta: meta,
    async home() {
      // 推荐榜独立于主目录，榜单不可用时不拿频道顺序冒充名次。
      const [page, recommended] = await Promise.all([
        category("ai-duanju", 1), category("rank:recommend", 1).catch(() => null)
      ]);
      return { ...page, class: CATEGORIES, home_tid: "ai-duanju", recommend_tid: "rank:recommend",
        featured: recommended ? recommended.list.slice(0, 6) : [] };
    },
    category,
    async search(keyword, quick, page) {
      const word = String(keyword ?? "").trim();
      if (!word) return { page: 1, pagecount: 0, hasMore: false, list: [] };
      if (/^\.{1,2}$/.test(word) || /[\/\\]/.test(word)) throw failure("BAD_INPUT", "无效搜索词");
      return listing("/search/video/" + encodeURIComponent(word) + "/", page, "search");
    },
    async detail(id) {
      const { data, numbers } = await series(String(id));
      const total = Number.isSafeInteger(data.episode_count) && data.episode_count > 0 ? data.episode_count : 0;
      return { list: [{
        vod_id: String(id), vod_name: data.title.trim(),
        vod_tag: Array.isArray(data.tags) ? data.tags.filter(tag => typeof tag === "string") : [],
        vod_content: typeof data.description === "string" ? data.description.trim() : "",
        score: Number(data.score) || 0,
        vod_total: total,
        vod_remarks: ["18+", total ? (data.is_finished === true ? "全" : "更新至") + total + "集" : "",
          numbers.length ? "公开分集 " + numbers.length + " 集" : "官网查看"].filter(Boolean).join(" · "),
        vod_official_url: OFFICIAL + "/video/" + id + "/",
        vod_play_from: "黄果 · 公开分集",
        vod_play_url: numbers.map(n => "第" + n + "集$" + id + ":" + n).join("#")
      }] };
    },
    async probeList() {
      const page = await category("ai-duanju", 1);
      return page.list.map(item => ({ id: item.vod_id, title: item.vod_name }));
    },
    async probe(selected) {
      const choices = selected ? [selected] : (await this.probeList()).slice(0, 3);
      for (const { id: book, title } of choices) {
        let requested = false;
        try {
          const { data, numbers } = await series(book);
          if (!numbers.length) continue;
          if (data.title.trim() !== title)
            throw failure("INVALID_RESPONSE", "目录与详情剧名不符");
          const n = numbers[0];
          requested = true;
          return publicStream(await publicApi("/api/videos/" + book + "/episodes/" + n + "/playback", true), book, n);
        } catch (err) {
          if (selected && requested) return { streamError: err.code || "UPSTREAM" };
          if (err.code !== "NOT_FOUND") throw err;
        }
      }
      throw failure("NOT_FOUND", "没有可验证的公开样本");
    },
    async play(flag, id) {
      const match = /^([1-9]\d{0,19}):([1-9]\d{0,5})$/.exec(id);
      if (!match) throw failure("BAD_INPUT", "无效分集 ID");
      const book = match[1], n = Number(match[2]);
      // 只在还没发出播放 POST 时允许宿主在新线路重试这次请求。
      const { numbers } = await series(book).catch(error => {
        if (["HTTP_0", "TIMEOUT", "HTTP_502", "HTTP_503", "HTTP_504"].includes(error.code))
          error.code = "ROUTE_LOOKUP";
        throw error;
      });
      if (!numbers.includes(n)) throw failure("NOT_FOUND", "当前分集未公开");
      return publicStream(await publicApi("/api/videos/" + book + "/episodes/" + n + "/playback", true), book, n);
    }
  };
}

var spider = adapter(DEFAULT_SITE);
spider.via = function (site, method, args, rules) {
  return adapter(site, method === "probe" || method === "probeList", rules)[method](...args);
};

spider.officialRoutes = async function (rules = {}) {
  const url = (rules.publisher || "https://hgai60.com") + "/";
  let res;
  try {
    res = await fetch(url, { redirect: "manual", timeoutMs: Math.min(6000, rules.timeoutMs || 6000) });
  } catch (err) {
    // 仅网络故障才使用已核实的官网候选，仍须经过宿主独立验线。
    if (!["TIMEOUT", "HTTP_0"].includes(err.code)) throw err;
    return rules.backups || ["https://0fc7.cauwveawp.cc", "https://6fca.urmzmurai.cc"];
  }
  if (!res.ok || res.url !== url) throw failure("UPSTREAM", "官方线路页不可用");
  const doc = html.parse(await res.text());
  const found = [];
  for (const card of Array.from(doc.find("article.route-card"))) {
    const origin = card.attr("data-url");
    const link = card.find("a.use-btn");
    if (link.length !== 1 || link.attr("href") !== origin ||
        origin !== "https://" + card.find(".url-text").text().trim() ||
        !/^线路\s*\d{1,2}$/.test(card.find(".route-no").text().trim())) continue;
    if (!found.includes(origin)) found.push(origin);
    if (found.length >= 5) break;
  }
  return found;
};
