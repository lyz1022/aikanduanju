import { fail } from "./errors.mjs";
import { pageUrl, readPosters } from "./poster-browser.mjs";

const supported = new Set(["huangguo", "huangtao"]);
const validId = id => /^[1-9]\d{0,19}$/.test(id);
const MAX_BYTES = 32 * 1024 * 1024;

function limiter(max, backlog) {
  const waiting = [];
  let active = 0;
  return async task => {
    if (waiting.length >= backlog) throw fail("BUSY", "封面加载繁忙");
    if (active >= max) await new Promise(resolve => waiting.push(resolve));
    active++;
    try { return await task(); }
    finally { active--; waiting.shift()?.(); }
  };
}

// 每个目录实例单独索引。页面路径只由内置源上报，客户端只能提交来源及剧号。
export function createCovers(sources, render = readPosters) {
  const index = new Map(), cache = new Map(), pages = new Map(), loading = new Map();
  const schedulePage = limiter(2, 6), scheduleLookup = limiter(2, 16);
  let bytes = 0;

  function attach(entry, item, raw) {
    if (!entry.builtin || !supported.has(entry.id) || !item || !validId(item.id)) return item;
    const key = entry.id + ":" + item.id;
    const previous = index.get(key);
    const path = raw?.vod_cover_page;
    const page = pageUrl(entry.id, path) ? path : previous?.page || "";
    index.delete(key);
    index.set(key, { page, title: item.title || previous?.title });
    if (index.size > 4096) index.delete(index.keys().next().value);
    if (!item.cover) item.cover = "/api/cover?source=" + entry.id + "&id=" + item.id;
    return item;
  }

  function discard(key) {
    const entry = cache.get(key);
    if (entry) bytes -= entry.jpeg.length;
    cache.delete(key);
  }
  function save(key, jpeg) {
    if (!validId(key.split(":")[1]) || !Buffer.isBuffer(jpeg) || !jpeg.length || jpeg.length > 800000) return;
    discard(key);
    bytes += jpeg.length;
    cache.set(key, { jpeg, until: Date.now() + 6 * 3600000 });
    while (bytes > MAX_BYTES || cache.size > 512) discard(cache.keys().next().value);
    loading.get(key)?.resolve(jpeg);
  }

  function fromPage(source, path, id) {
    const site = sources.runtime?.(source)?.site;
    const pageKey = (site || source) + ":" + path;
    const key = source + ":" + id;
    if (loading.has(key)) return loading.get(key).promise;
    if (loading.size >= 128) throw fail("BUSY", "封面请求过多");
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    loading.set(key, { promise, resolve });
    if (!pages.has(pageKey)) {
      const job = schedulePage(() => render(source, path, (id, jpeg) => save(source + ":" + id, jpeg), site))
        .catch(error => {
          // 不记录可能带有剧名、临时图片地址或查询参数的报错原文。
          console.warn(JSON.stringify({ event: "cover_render_failed", source, type: error?.name || "Error" }));
        }).finally(() => pages.delete(pageKey));
      pages.set(pageKey, job);
    }
    pages.get(pageKey).then(() => resolve(cache.get(key)?.jpeg));
    return promise.finally(() => loading.delete(key));
  }

  async function get(source, id, options={}) {
    if (!supported.has(source) || !validId(id)) throw fail("BAD_INPUT", "封面参数无效");
    if (!sources.get(source)?.builtin) throw fail("NOT_FOUND", "来源未启用");
    const key = source + ":" + id;
    const cached = cache.get(key);
    if (!options.fresh && cached && cached.until > Date.now()) return {jpeg:cached.jpeg};
    const sample = (options.fresh || !loading.has(key)) && sources.health?.sample(source,"poster");
    try {
      const result = await read(source, id, key, options);
      if (sample) sample.success();
      return result;
    } catch (error) {
      if (sample && error?.code !== "BUSY") sample.failure(error);
      throw error;
    }
  }

  async function read(source, id, key, {fresh=false, title:verifiedTitle}) {
    // 手动核对只接受本次官方页面中同一剧号的图片。即使 render 失败也不回读旧页缓存。
    if (fresh) {
      const path = verifiedTitle && "/search/video/" + encodeURIComponent(verifiedTitle)
        .replace(/[!'()*]/g, c => "%" + c.charCodeAt(0).toString(16)) + "/";
      if (!pageUrl(source,path)) throw fail("NOT_FOUND","无法核对剧名");
      let jpeg;
      await schedulePage(() => render(source,path,(found,data) => {
        if (found===id && Buffer.isBuffer(data) && data.length && data.length<=800000) jpeg=data;
      }, sources.runtime?.(source)?.site));
      if (!jpeg) throw fail("NOT_FOUND","官网暂未展示该剧封面");
      return {jpeg};
    }
    discard(key);
    // 进程重启后，旧收藏可能在目录之前被打开。只使用同源、同剧号的详情恢复索引。
    if (!index.has(key)) {
      const result = await scheduleLookup(() => sources.runtime(source).call("detail", [id], 18000));
      const row = result?.list?.[0];
      if (String(row?.vod_id) === id && typeof row.vod_name === "string") {
        attach(sources.get(source), { id, title: row.vod_name }, row);
      }
    }
    const metadata = index.get(key);
    const title = metadata?.title;
    // 直接进入详情时没有列表上下文，使用同站公开搜索页，仍严格按剧号匹配。
    const path = metadata?.page || (title && "/search/video/" + encodeURIComponent(title)
      .replace(/[!'()*]/g, c => "%" + c.charCodeAt(0).toString(16)) + "/");
    if (!pageUrl(source, path)) throw fail("NOT_FOUND", "尚未取得剧目信息");
    const jpeg = await fromPage(source, path, id);
    if (!jpeg) throw fail("NOT_FOUND", "官网暂未展示该剧封面");
    return { jpeg };
  }
  function clear() { cache.clear(); bytes = 0; }
  return { attach, get, clear };
}
