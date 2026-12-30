// 河马剧场公开网页。分集 ID 保留作品与章节编号，播放时重新确认该集仍免费开放。
const HOST = "https://www.kuaikaw.cn";
const BOOK_ID = /^\d{1,24}$/;
const COLUMN_ID = /^column:([1-9]\d{0,8})$/;
const CATEGORY_ID = /^\d+(?:-\d+)*$/;

function check(condition, message, code = "INVALID_RESPONSE") {
  if (!condition) throw Object.assign(new Error("河马剧场：" + message), { code });
}

async function request(path, body) {
  const headers = { pname: "www.kuaikaw.cn", Referer: HOST + "/browse" };
  const options = { headers, timeoutMs: 10000 };
  if (body) {
    headers["Content-Type"] = "application/json";
    options.method = "POST";
    options.body = JSON.stringify(body);
  }
  const response = await fetch(HOST + path, options);
  check(response.ok, "HTTP " + response.status, response.status === 404 ? "NOT_FOUND" : "UPSTREAM");
  if (body) return response.json();
  const html = await response.text();
  const script = /<script\b[^>]*\bid=["']__NEXT_DATA__["'][^>]*>([^<]+)<\/script>/i.exec(html);
  check(script, "页面缺少剧集数据");
  let props;
  try { props = JSON.parse(script[1])?.props?.pageProps; } catch {}
  check(props, "页面数据格式异常");
  return props;
}

function card(book) {
  check(BOOK_ID.test(book?.bookId) && book.bookName, "剧集信息异常");
  const total = Number(book.totalChapterNum);
  const tags = (book.bookTypeThree || []).map(item => item.name).filter(Boolean);
  const cover = URL.canParse(book.coverWap) ? new URL(book.coverWap) : null;
  return {
    vod_id: String(book.bookId),
    vod_name: book.bookName,
    ...(typeof projectPoster==="function" ? projectPoster(book) : {}),
    vod_pic: cover?.protocol === "https:" && !cover.username && !cover.password ? cover.href : "",
    vod_content: book.introduction || "",
    vod_tag: tags.join("/"),
    vod_total: Number.isSafeInteger(total) && total > 0 ? total : 0,
    vod_remarks: [total > 0 ? total + "集" : "", book.statusDesc].filter(Boolean).join(" · "),
    heat: book.followCount || ""
  };
}

function cards(data) {
  check(Array.isArray(data.bookList), "剧目列表异常");
  return data.bookList.map(card);
}

// 首页栏目是官网固定选片，没有下一页。分类库 /browse 则独立按题材翻页。
function columns(data) {
  check(Array.isArray(data.seoColumnVos), "未返回首页栏目");
  return data.seoColumnVos.filter(c => Number.isSafeInteger(c?.id) && c.id > 0 &&
    typeof c.name === "string" && c.name.trim() && Array.isArray(c.bookInfos) && c.bookInfos.length);
}

function pageNumber(value) {
  const page = Number(value);
  check(Number.isSafeInteger(page) && page > 0, "页码无效", "BAD_INPUT");
  return page;
}

function publicVideo(chapter) {
  if (chapter?.isCharge !== "0" && chapter?.isCharge !== 0) return "";
  const video = chapter.chapterVideoVo;
  for (const link of [video?.mp4720p, video?.mp4]) {
    if (!link || !URL.canParse(link)) continue;
    const url = new URL(link);
    if (url.origin === "https://dzzt-video.cbread.cn" && !url.username && !url.password &&
        /\.mp4$/i.test(url.pathname)) return url.href;
  }
  return "";
}

async function drama(bookId) {
  check(BOOK_ID.test(bookId), "剧目编号无效", "BAD_INPUT");
  const data = await request("/drama/" + bookId);
  check(String(data.bookInfoVo?.bookId) === String(bookId) && Array.isArray(data.chapterList), "详情数据不匹配");
  // 同一章节 ID 或同一集号出现两次时，不能用 find() 任取首条。
  // 受限行也参与冲突核对，但永远不能成为公开分集。
  const numbers = new Map(), ids = new Map();
  for (const ep of data.chapterList) {
    const n = Number(ep?.chapterIndex), id = String(ep?.chapterId);
    numbers.set(n, (numbers.get(n) || 0) + 1);
    ids.set(id, (ids.get(id) || 0) + 1);
  }
  let conflict = false;
  const chapterList = data.chapterList.filter(ep => {
    if (!publicVideo(ep)) return false;
    const n = Number(ep.chapterIndex), id = String(ep.chapterId);
    const validId = BOOK_ID.test(id) &&
      (typeof ep.chapterId === "string" || Number.isSafeInteger(ep.chapterId));
    const validNumber = (typeof ep.chapterIndex === "string" || typeof ep.chapterIndex === "number") &&
      /^[0-9]+$/.test(ep.chapterIndex) && Number.isSafeInteger(n) && n > 0;
    if (validId && validNumber && numbers.get(n) === 1 && ids.get(id) === 1) return true;
    conflict = true;
    return false;
  });
  return { bookInfoVo: data.bookInfoVo, chapterList, conflict };
}

var spider = {
  id: "hema",
  name: "河马剧场",
  version: "1.1.1",

  async home() {
    const data = await request("/");
    const sections = columns(data);
    const recommended = sections.find(c => c.name === "短剧推荐");
    const selected = sections.find(c => c.name === "短剧精选");
    check(recommended && Array.isArray(data.typeThreeList), "未返回推荐或分类");
    const classes = sections.map(c => ({
      type_id: "column:" + c.id, type_name: c.name, group: "topic"
    }));
    classes.push({ type_id: "0", type_name: "全部", group: "genre" });
    for (const row of data.typeThreeList) {
      const id = Array.isArray(row?.typeThreeIds) ? row.typeThreeIds.join("-") : "";
      if (row?.name && id !== "0" && CATEGORY_ID.test(id) && id.length <= 128) {
        classes.push({ type_id: id, type_name: row.name, group: "genre" });
      }
    }
    return { class: classes, list: recommended.bookInfos.map(card),
      recommend_tid: "column:" + recommended.id, home_tid: "column:" + recommended.id,
      featured: (selected || recommended).bookInfos.slice(0, 6).map(card), hasMore: false };
  },

  async category(tid, page = 1) {
    const current = pageNumber(page);
    const match = COLUMN_ID.exec(tid);
    if (match) {
      if (current > 1) return { page: current, pagecount: 1, hasMore: false, list: [] };
      const column = columns(await request("/")).find(c => String(c.id) === match[1]);
      check(column, "栏目不存在", "NOT_FOUND");
      return { page: 1, pagecount: 1, hasMore: false, list: column.bookInfos.map(card) };
    }
    check(CATEGORY_ID.test(tid) && String(tid).length <= 128, "分类无效", "BAD_INPUT");
    const base = tid === "0" && current === 1 ? "/browse" : "/browse/" + tid;
    const data = await request(current === 1 ? base : base + "/" + current);
    if (data.typeThreeId != null) check(String(data.typeThreeId || "0") === String(tid), "分类响应不匹配");
    const count = Number(data.pages);
    check(Number(data.page) === current && Number.isInteger(count) && count >= 0, "分页数据异常");
    return { page: current, pagecount: count, hasMore: current < count, list: cards(data) };
  },

  async search(keyword, quick, page = 1) {
    const word = String(keyword || "").trim();
    const current = pageNumber(page);
    if (!word) return { page: current, pagecount: 0, hasMore: false, list: [] };
    const { retCode, data } = await request("/seo/video/6007", { sourceType: 1, keyword: word, index: current });
    check(retCode === 0 && data, "搜索请求失败", "UPSTREAM");
    return { page: current, pagecount: 0, hasMore: Number(data.isMore) === 1, list: cards(data) };
  },

  async detail(id) {
    const { bookInfoVo, chapterList, conflict } = await drama(id);
    const links = chapterList
      .sort((a, b) => a.chapterIndex - b.chapterIndex)
      .map(ep => "第" + Number(ep.chapterIndex) + "集$" + id + ":" + ep.chapterId);
    const item = card(bookInfoVo);
    item.vod_remarks = ["免费可播 " + links.length + " 集", item.vod_remarks].filter(Boolean).join(" · ");
    item.vod_official_url = HOST + "/drama/" + id;
    if (conflict) item.vod_number_conflict = true;
    item.vod_total = Number(bookInfoVo.totalChapterNum);
    item.vod_play_from = "河马剧场";
    item.vod_play_url = links.join("#");
    return { list: [item] };
  },

  async play(flag, id) {
    const parts = /^(\d{1,24}):(\d{1,24})$/.exec(id);
    check(parts, "分集编号无效", "BAD_INPUT");
    const { chapterList } = await drama(parts[1]);
    const url = publicVideo(chapterList.find(ep => String(ep?.chapterId) === parts[2]));
    check(url, "该集未提供公开播放地址", "NOT_FOUND");
    return { parse: 0, url };
  }
};
