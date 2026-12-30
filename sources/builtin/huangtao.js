// 黄桃短剧（原黄豆）的公开网页。保持与黄豆本地索引不同的来源 ID。
const DEFAULT_SITE = "https://aihuangdou.com";
const CHANNELS = [
  { type_id: "ai-duanju", type_name: "AI 短剧" },
  { type_id: "ai-manju", type_name: "AI 漫剧" },
  { type_id: "updates", type_name: "最近更新" },
  { type_id: "recommended", type_name: "热门推荐" }
];
const RANKS = [
  { type_id: "rank:hot", type_name: "热播榜", group: "rank", path: "/rankings/" },
  { type_id: "rank:week", type_name: "精选榜", group: "rank", path: "/rankings/week/" },
  { type_id: "rank:rising", type_name: "潜力榜", group: "rank", path: "/rankings/rising/" }
];
const BLOCKED = /vip|locked|paid|paywall|preview|trailer|付费|会员|试[看播]|预告|解锁|需登录/i;

function check(ok, message, code = "INVALID_RESPONSE") {
  if (!ok) throw Object.assign(new Error("黄桃短剧：" + message), { code });
}

const meta = {
  id: "huangtao",
  name: "黄桃短剧（原黄豆 · 18+）",
  version: "1.3.2",
  type: "video",
  features: ["search", "categories"]
};

function adapter(SITE, probing = false, rules = {}) {
  const timeoutMs = rules.timeoutMs || 10000;
  async function request(path, post = false) {
    const options = { timeoutMs: post ? timeoutMs : Math.min(6000, timeoutMs), redirect: "manual" };
    if (post) Object.assign(options, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    // 目录页偶有连接中断。只在网络层失败时重试一次，不重复提交播放请求。
    if (probing) options.timeoutMs = Math.min(4500, timeoutMs);
    let res;
    try { res = await fetch(SITE + path, options); }
    catch (err) {
      if (probing || post || !["HTTP_0", "TIMEOUT"].includes(err.code)) throw err;
      res = await fetch(SITE + path, options);
    }
    check(res.ok, "官网返回 HTTP " + res.status, "HTTP_" + res.status);
    check(!res.url || res.url === SITE + path, "官网地址发生变化");
    if (post) return res.json();
    const doc = html.parse(await res.text());
    const canonical = Array.from(doc.find("link")).find(el => el.attr("rel") === "canonical");
    // 三个榜单使用相同的规范网址，当前榜单以导航中的选中项为准。
    const rank = RANKS.some(r => r.path === path);
    check(canonical?.attr("href") === SITE + (rank ? "/rankings/" : path), "官网页面与请求不符");
    if (rank) {
      const active = doc.find(".rank-tabs .active");
      check(active.length === 1 && active.attr("href") === path, "官网榜单与请求不符");
    }
    return doc;
  }

  function title(el) {
    return el.text().replace(/&(amp|lt|gt|quot|#39);/g,
      (_, key) => ({ amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'" })[key]).trim();
  }

  function rating(el) {
    const value = Number.parseFloat(title(el));
    return value > 0 && value <= 10 ? value : 0;
  }

  // 官网的占位图及 data-src 二进制文件无法直接显示。只接收标准 img.src 海报。
  function poster(root) {
    const src = root.find("img.poster-img").first().attr("src").replace(/&amp;/g, "&");
    if (!URL.canParse(src)) return "";
    const url = new URL(src);
    return (url.origin === SITE || url.origin === "https://pic.hfdqcn.cn") &&
      !url.username && !url.password && !url.hash && /\.(?:png|jpe?g|webp|avif)$/i.test(url.pathname) ? url.href : "";
  }

  function cards(root, coverPage) {
    const items = new Map();
    for (const card of Array.from(root.find(".drama-card"))) {
      const link = card.find(".poster-link").first();
      const match = /^\/drama\/([1-9]\d{0,19})\/$/.exec(link.attr("href"));
      const name = title(card.find("h3").first());
      if (!match || !name || (link.attr("data-track-item-id") && link.attr("data-track-item-id") !== match[1])) continue;
      const badge = title(card.find(".eps-flag"));
      if (BLOCKED.test(badge)) continue;
      const total = Number(/\b(\d{1,6})\s*集/.exec(badge)?.[1]) || 0;
      items.set(match[1], { vod_id: match[1], vod_name: name, vod_total: total,
        vod_cover_page: coverPage, vod_pic: poster(card), vod_content: title(card.find(".card-desc").first()),
        score: rating(card.find(".card-score").first()),
        vod_official_url: SITE + match[0], vod_remarks: badge ? "18+ · " + badge : "18+" });
    }
    return [...items.values()];
  }

  async function listing(path, page = 1, search = false) {
    const n = Number(page);
    check(Number.isSafeInteger(n) && n > 0, "无效页码", "BAD_INPUT");
    const coverPage = path + (n === 1 ? "" : n + "/");
    const doc = await request(coverPage);
    const root = search ? Array.from(doc.find(".result-list")).find(el => /\bis-video\b/.test(el.attr("class")))
      : doc.find(".drama-grid").first();
    check(root?.length, "未找到剧集目录");
    const pager = doc.find(".page-jump").first();
    const pagecount = pager.length ? Number(pager.attr("data-pages")) : n;
    check(!pager.length || (Number(pager.attr("data-page")) === n && Number.isSafeInteger(pagecount) &&
      pagecount >= n), "官网页码与请求不符");
    const list = cards(root, coverPage);
    check(search || list.length, "官网未返回可识别的剧目");
    return { page: n, pagecount, hasMore: n < pagecount, list };
  }

  async function recommendations() {
    const doc = await request("/");
    const list = cards(doc.find(".hot-recommendations").first(), "/");
    check(list.length, "官网缺少热门推荐");
    return list;
  }

  async function sections(group) {
    const topic = group === "topic";
    const doc = await request(topic ? "/topics/" : "/tags/");
    const links = doc.find(topic ? ".topics-grid .topic-card" : ".tag-hotline-items a");
    const pattern = topic ? /^\/topic\/([a-z0-9-]{1,80})\/$/ : /^\/tag\/([a-z0-9-]{1,80})\/$/;
    const entries = new Map();
    for (const link of Array.from(links)) {
      const slug = pattern.exec(link.attr("href"))?.[1];
      const name = title(topic ? link.find("h2").first() : link);
      if (slug && name && name.length <= 48) entries.set(slug, { type_id: group + ":" + slug, type_name: name, group });
    }
    return [...entries.values()];
  }

  async function ranking(board) {
    const doc = await request(board.path);
    const items = new Map();
    // 官网前三名与完整榜单用不同的排版，名次只读取对应的名次标签。
    for (const kind of ["lead", "runner", "row"]) {
      const prefix = ".rank-" + kind;
      for (const card of Array.from(doc.find(prefix))) {
        const match = /^\/drama\/([1-9]\d{0,19})\/$/.exec(card.find(prefix + "-art").first().attr("href"));
        const name = title(card.find(kind === "row" ? "h3" : "h2").first());
        const rank = Number(title(card.find(kind === "row" ? ".rank-no" : prefix + "-watermark").first()));
        if (!match || !name || !Number.isSafeInteger(rank) || rank < 1 || items.has(match[1])) continue;
        items.set(match[1], { vod_id: match[1], vod_name: name, rank, bang: board.type_name,
          vod_cover_page: board.path, vod_pic: poster(card), vod_content: title(card.find(prefix + "-desc").first()),
          vod_official_url: SITE + match[0], vod_remarks: "18+ · " + board.type_name + " 第 " + rank + " 名" });
      }
    }
    check(items.size, "官网榜单为空或已改版");
    return [...items.values()].sort((a, b) => a.rank - b.rank);
  }

  function restricted(obj) {
    return ["vip", "is_vip", "paid", "is_paid", "price", "locked", "is_locked", "requires_login",
      "preview_only", "is_preview", "drm"].some(k => k in obj && ![false, 0, "0", "false"].includes(obj[k]));
  }

  function unavailable(el) {
    return BLOCKED.test(el.attr("class") + " " + el.attr("title")) ||
      Object.entries(el.attrs).some(([k, v]) => /^data-(?:is-)?(?:vip|paid|price|locked|preview|preview-only|drm|requires-login)$/.test(k)
        && !["0", "false"].includes(v));
  }

  async function series(id) {
    check(/^[1-9]\d{0,19}$/.test(id), "无效剧目 ID", "BAD_INPUT");
    const doc = await request("/drama/" + id + "/");
    const name = title(doc.find(".detail-top h1").first());
    const status = title(doc.find(".detail-cover-status").first());
    check(name, "官网缺少剧名");
    const grid = doc.find("#nineEpisodeGrid");
    const single = !grid.length && status === "单片上线";
    const total = single ? 1 : Number(grid.attr("data-total"));
    check((single || grid.length === 1) && Number.isSafeInteger(total) && total > 0 && total <= 999999,
      "官网未给出有效分集数");
    const numbers = new Set();
    let conflict = false;
    if (single) {
      const link = Array.from(doc.find(".detail-top a")).find(el => el.attr("href") === "/video/" + id + "/");
      if (link && !unavailable(link) && !BLOCKED.test(link.text())) numbers.add(1);
    } else if (!BLOCKED.test(status) && !unavailable(grid.first())) {
      const seen = new Set();
      for (const link of Array.from(grid.find("a"))) {
        const m = /^\/video\/([1-9]\d{0,19})\/(?:([1-9]\d{0,5})\/)?$/.exec(link.attr("href"));
        if (!m || m[1] !== id) { conflict = true; continue; }
        const n = Number(m[2] || 1);
        const duplicate = seen.has(n);
        seen.add(n);
        // data-total 是条目数，有缺口时可以小于最大集号。超出数量必须另有标题佐证。
        const label = /^第\s*([1-9]\d{0,5})\s*集$/.exec(String(link.attr("title") || "").trim());
        if (duplicate || link.find("b").text().trim() !== String(n) ||
            (label && Number(label[1]) !== n) || (n > total && !label)) {
          numbers.delete(n);
          conflict = true;
          continue;
        }
        if (!unavailable(link) && !BLOCKED.test(link.text())) numbers.add(n);
      }
      check(!conflict || numbers.size, "剧目或集号不匹配", "EPISODE_CONFLICT");
    }
    const top = doc.find(".detail-top").first();
    const tags = Array.from(top.find(".detail-tags a"))
      .filter(el => /^\/tag\/[a-z0-9-]+\/$/.test(el.attr("href"))).map(title).filter(Boolean);
    const info = { vod_pic: poster(top), vod_content: title(top.find(".detail-intro p").first()),
      vod_tag: [...new Set(tags)], score: rating(top.find(".detail-stats em").first()) };
    return { name, status, total, conflict, numbers: [...numbers].sort((a, b) => a - b), info };
  }

  async function publicStream(book, n) {
    const reply = await request("/api/videos/" + book + "/episodes/" + n + "/playback", true);
    const d = reply?.data;
    check(reply?.status === 1 && d && typeof d === "object" && String(d.id) === book && d.n === n &&
      d.mode === 1 && d.manifest_method === "GET" && d.cdn?.m3u8Enabled === true && !restricted(d),
      "该集未提供公开正片", "NOT_FOUND");
    // 官网有时会把正片地址同时写在 preview 字段。仅认可 main 与 src 一致的正片，不从 preview 取址。
    const raw = d.streams?.main;
    check(typeof raw === "string" && raw === d.src && URL.canParse(raw), "没有可用正片", "NOT_FOUND");
    const url = new URL(raw);
    check(url.protocol === "https:" && !url.port && !url.username && !url.password && !url.hash &&
      /^[a-z0-9-]+\.bustvg\.cn$/.test(url.hostname) && /\.m3u8$/i.test(url.pathname) &&
      !/preview|trailer|sample/i.test(url.pathname), "不支持的媒体地址");
    return { parse: 0, url: url.href };
  }

  return {
    ...meta,
    async home() {
      // 频道列表是首页主体；其余区域独立加载，失败时仅隐藏未取得的内容。
      const [main, optional] = await Promise.all([
        listing("/ai-duanju/"),
        Promise.allSettled([recommendations(), sections("genre"), sections("topic")])
      ]);
      const [featured, genres, topics] = optional.map(r => r.status === "fulfilled" ? r.value : []);
      const ranks = RANKS.map(({ type_id, type_name, group }) => ({ type_id, type_name, group }));
      return { ...main, class: [...CHANNELS, ...ranks, ...genres, ...topics],
        home_tid: "ai-duanju", recommend_tid: "recommended", featured: featured.slice(0, 6) };
    },
    async category(tid, page = 1) {
      const n = Number(page);
      check(Number.isSafeInteger(n) && n > 0, "无效页码", "BAD_INPUT");
      const board = RANKS.find(c => c.type_id === tid);
      if (board || tid === "recommended") {
        const list = n !== 1 ? [] : board ? await ranking(board) : await recommendations();
        return { page: n, pagecount: 1, hasMore: false, list };
      }
      const section = /^(topic|genre):([a-z0-9-]{1,80})$/.exec(tid);
      if (section) return listing((section[1] === "topic" ? "/topic/" : "/tag/") + section[2] + "/", n);
      check(CHANNELS.some(c => c.type_id === tid), "无效分类", "BAD_INPUT");
      return listing("/" + tid + "/", n);
    },
    async search(keyword, quick, page) {
      const word = String(keyword ?? "").trim();
      if (!word) return { page: 1, pagecount: 0, hasMore: false, list: [] };
      check(!/^\.{1,2}$/.test(word) && !/[\/\\]/.test(word), "无效搜索词", "BAD_INPUT");
      return listing("/search/video/" + encodeURIComponent(word) + "/", page, true);
    },
    async detail(id) {
      const { name, total, status, numbers, info, conflict } = await series(String(id));
      const label = numbers.length && numbers[numbers.length - 1] > total ?
        "已列至第 " + numbers[numbers.length - 1] + " 集" : status;
      return { list: [{
        ...info, vod_id: String(id), vod_name: name, vod_total: total, vod_number_conflict: conflict, vod_official_url: SITE + "/drama/" + id + "/",
        vod_remarks: ["18+", label, "可选 " + numbers.length + " 集"].filter(Boolean).join(" · "),
        vod_play_from: "黄桃 · 公开分集",
        vod_play_url: numbers.map(n => "第" + n + "集$" + id + ":" + n).join("#")
      }] };
    },
    async probeList() {
      const page = await listing("/ai-duanju/");
      return page.list.map(item => ({ id: item.vod_id, title: item.vod_name }));
    },
    async probe(selected) {
      const choices = selected ? [selected] : (await this.probeList()).slice(0, 3);
      for (const { id: book, title } of choices) {
        let requested = false;
        try {
          const { name, numbers } = await series(book);
          if (!numbers.length) continue;
          check(name === title, "目录与详情剧名不符");
          requested = true;
          return await publicStream(book, numbers[0]);
        } catch (error) {
          if (selected && requested) return { streamError: error.code || "UPSTREAM" };
          if (error.code !== "NOT_FOUND") throw error;
        }
      }
      throw Object.assign(new Error("黄桃短剧：无可验证的公开样本"), { code: "NOT_FOUND" });
    },
    async play(flag, id) {
      const match = /^([1-9]\d{0,19}):([1-9]\d{0,5})$/.exec(id);
      check(match, "无效分集", "BAD_INPUT");
      const book = match[1], n = Number(match[2]);
      const { numbers } = await series(book).catch(error => {
        // 只在尚未发出播放请求时允许换线后重试，不重复提交 POST。
        if (["HTTP_0", "TIMEOUT", "HTTP_502", "HTTP_503", "HTTP_504"].includes(error.code))
          error.code = "ROUTE_LOOKUP";
        throw error;
      });
      check(numbers.includes(n), "该集未公开", "NOT_FOUND");
      return publicStream(book, n);
    }
  };
}

var spider = adapter(DEFAULT_SITE);
spider.via = function (site, method, args, rules) {
  return adapter(site, method === "probe" || method === "probeList", rules)[method](...args);
};

// 主站和永久发布页分开请求。即使主站 DNS 或固定映射失效，也能从另一个域名取得候选。
async function publishedText(url, limit, rules) {
  const res = await fetch(url, { redirect: "manual", timeoutMs: Math.min(4000, rules.timeoutMs || 4000) });
  check(res.ok, "线路公告请求失败", "HTTP_" + res.status);
  check(res.url === url, "线路公告地址不匹配");
  const text = await res.text();
  check(text.length <= limit, "线路公告过大");
  return text;
}

async function mainRoutes(rules) {
  const url = (rules.primary || DEFAULT_SITE) + "/go-home/";
  const doc = html.parse(await publishedText(url, 256 * 1024, rules));
  const canonical = Array.from(doc.find("link")).find(tag => tag.attr("rel") === "canonical");
  check(canonical?.attr("href") === url, "线路公告与主站不符");
  const found = new Set();
  for (const row of Array.from(doc.find(".homeway-lines .homeway-line"))) {
    const host = row.attr("data-direct-prefix-host");
    const link = row.find("a.homeway-addr-link");
    const enter = row.find(".homeway-line-actions a");
    if (!/^[a-z0-9]{3,12}\.[a-z0-9]{6,32}\.cc$/.test(host) ||
        host.slice(host.indexOf(".") + 1) !== row.attr("data-direct-prefix-card") ||
        !/^(?:最新|备用)地址\s*\d{1,2}$/.test(row.find(".homeway-line-head b").text().trim()) ||
        link.length !== 1 || enter.length !== 1 || link.find("code").text().trim() !== host ||
        link.attr("href") !== "https://" + host || enter.attr("href") !== link.attr("href")) continue;
    found.add(link.attr("href"));
  }
  return [...found];
}

// 独立页把域名存放在两个字符串数组中。只接受逐项可核实的静态字面量，不运行远程脚本。
function literals(text, declaration, format) {
  const matches = [...text.matchAll(declaration)];
  if (matches.length !== 1) return [];
  const body = matches[0][1].replace(/\/\/[^\r\n]*/g, "").trim().replace(/,$/, "");
  const values = body.split(",").map(item => item.trim());
  if (values.length > 64 || !values.every(item => format.test(item))) return [];
  return values.map(item => item.slice(1, -1));
}

async function independentRoutes(rules) {
  const origin = (rules.publisher || "https://huangtaodj.pages.dev") + "/";
  const page = await publishedText(origin, 32 * 1024, rules);
  check(/<title>黄桃短剧\|最新地址/.test(page), "独立发布页名称不符");
  const script = /<script\b[^>]*\bsrc=["'](publish\.js(?:\?\d{1,16})?)["']/i.exec(page);
  if (!script) return [];
  const data = await publishedText(origin + script[1], 64 * 1024, rules);
  const prefixes = literals(data, /^var\s+subdomains\s*=\s*\[([^\]]+)\]\s*;/gm, /^(['"])[a-z]{3,5}\1$/);
  const domains = literals(data, /^var\s+urls\s*=\s*\[([^\]]+)\]\s*;/gm, /^(['"])[a-z0-9]{6,32}\.cc\1$/);
  if (!prefixes.length) return [];
  return domains.map(domain => "https://" + prefixes[0] + "." + domain);
}

// 2026-12-23 从主站“回家的路”和独立发布页核实，仅作为两处同时断网时的待测候选。
// 不替换主站，不固定 IP。外层仍逐站核对目录、剧目、正片播放清单及实际分片。
const verifiedCandidates = [
  "https://80b43f.ddlyhntpnlk.cc", "https://thu.sezbfidww.cc", "https://thu.fqbsvqpl.cc"
];
spider.officialRoutes = async function (rules = {}) {
  const results = await Promise.allSettled([mainRoutes(rules), independentRoutes(rules)]);
  if (results.every(r => r.status === "rejected" &&
      ["HTTP_0", "TIMEOUT", "HTTP_500", "HTTP_502", "HTTP_503", "HTTP_504"].includes(r.reason?.code)))
    return rules.backups || verifiedCandidates.slice();
  return [...new Set(results.flatMap(r => r.status === "fulfilled" ? r.value : []))].slice(0, 5);
};
