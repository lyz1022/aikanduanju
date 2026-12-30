import { fail } from "./errors.mjs";
import { invalidatePosterScripts, pageUrl, posterError, posterSearchPath as searchPath, readPosters } from "./poster-browser.mjs";

const supported = new Set(["huangguo", "huangtao"]);
const validId = id => /^[1-9]\d{0,19}$/.test(id);
const MAX_BYTES = 32 * 1024 * 1024;
const channel = (source,path) => source === "huangguo" && /^\/ai-(?:duanju|manju)\/(?:\d+\/)?$/.test(path);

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
  const channelPages = new Map(), revisions = new Map();
  // 换包时只丢弃页面索引和在途的旧版结果。已成功解码的海报仍可复用。
  function invalidate(source, keepIndex = false) {
    if (!supported.has(source)) return;
    invalidatePosterScripts(source);
    revisions.set(source,(revisions.get(source) || 0) + 1);
    const prefix = source + ":";
    if (!keepIndex) for (const key of index.keys()) if (key.startsWith(prefix)) index.delete(key);
    for (const key of channelPages.keys()) if (key.startsWith(prefix)) channelPages.delete(key);
    for (const [key,task] of loading) {
      if (!key.startsWith(prefix)) continue;
      loading.delete(key);
      task.reject(posterError("BUSY"));
    }
  }
  const schedulePage = limiter(2, 6), scheduleLookup = limiter(2, 16);
  let bytes = 0;

  function attach(entry, item, raw) {
    if (!entry.builtin || !supported.has(entry.id) || !item || !validId(item.id)) return item;
    const key = entry.id + ":" + item.id;
    const previous = index.get(key);
    const path = raw?.vod_cover_page;
    const page = pageUrl(entry.id, path) ? path : previous?.page || "";
    index.delete(key);
    const title = item.title || previous?.title;
    const verified = String(raw?.vod_id) === item.id && raw?.vod_name === title;
    index.set(key, { page, title, lookup: channel(entry.id,page) && verified });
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

  function fromPage(source, path, id, lookup=false, expectedTitle) {
    const revision = revisions.get(source);
    const poster = sources.get(source)?.poster;
    const site = sources.runtime?.(source)?.site;
    const target = expectedTitle ? id : undefined;
    const pageKey = source + ":" + (revision || 0) + ":" + (site || "") + ":" + path + (target || "");
    const key = source + ":" + id;
    if (loading.has(key)) return loading.get(key).promise;
    const recent = channelPages.get(pageKey);
    if (lookup && recent?.until > Date.now() && !recent.ids.has(id)) return;
    if (loading.size >= 128) throw fail("BUSY", "封面请求过多");
    const {promise,resolve,reject} = Promise.withResolvers();
    const done = promise.finally(() => {
      if (loading.get(key)?.promise === done) loading.delete(key);
    });
    loading.set(key, { promise:done, resolve, reject, pageKey });
    if (!pages.has(pageKey)) {
      // 同页共享浏览器，但失败只通知本页中同剧号的等待者，页面结束后不缓存失败。
      const failures = new Map(), ids = new Set();
      const receive = (found,jpeg) => {
        if (revision !== revisions.get(source) || (target && target !== found)) return;
        ids.add(found);
        save(source + ":" + found,jpeg);
      };
      const problem = (id,code) => {
        if (revision !== revisions.get(source)) return;
        ids.add(id);
        const error = posterError(code);
        failures.set(id,error);
        const pending = loading.get(source + ":" + id);
        if (pending?.pageKey === pageKey) pending.reject(error);
      };
      const job = schedulePage(() => {
        if (revision === revisions.get(source)) return render(source,path,receive,site,problem,target,expectedTitle,poster);
      })
        .then(() => {
          // 最新与热门共用目录。短期只记本次实际出现的剧号，避免每个隐藏项重复抓整页。
          if (revision === revisions.get(source) && channel(source,path) && ids.size) {
            channelPages.set(pageKey,{ids,until:Date.now()+60000});
            if (channelPages.size > 32) channelPages.delete(channelPages.keys().next().value);
          }
        })
        .catch(error => {
          const safe = posterError(error);
          console.warn(JSON.stringify({ event: "cover_render_failed", source, code: safe.code }));
          return safe;
        }).finally(() => pages.delete(pageKey));
      pages.set(pageKey, {job,failures});
    }
    const {job,failures} = pages.get(pageKey);
    if (failures.has(id)) reject(failures.get(id));
    else job.then(error => error ? reject(error) : resolve(cache.get(key)?.jpeg));
    return done;
  }

  async function get(source, id, options={}) {
    if (!supported.has(source) || !validId(id)) throw fail("BAD_INPUT", "封面参数无效");
    if (!sources.get(source)?.builtin) throw fail("NOT_FOUND", "来源未启用");
    const key = source + ":" + id;
    const cached = cache.get(key);
    if (!options.fresh && cached && cached.until > Date.now()) return {jpeg:cached.jpeg};
    const revision = revisions.get(source);
    const sample = (options.fresh || !loading.has(key)) && sources.health?.sample(source,"poster");
    try {
      const result = await read(source, id, key, options, revision);
      if (revision !== revisions.get(source)) throw posterError("BUSY");
      if (sample) sample.success();
      return result;
    } catch (error) {
      if (sample && revision === revisions.get(source) && error?.code !== "BUSY") sample.failure(error);
      throw error;
    }
  }

  async function read(source, id, key, {fresh=false, title:verifiedTitle}, revision) {
    // 手动核对只接受本次官方页面中同一剧号的图片。即使 render 失败也不回读旧页缓存。
    if (fresh) {
      const path = searchPath(verifiedTitle);
      if (!pageUrl(source,path)) throw fail("NOT_FOUND","无法核对剧名");
      let jpeg, failure;
      await schedulePage(() => render(source,path,(found,data) => {
        if (found===id && Buffer.isBuffer(data) && data.length && data.length<=800000) jpeg=data;
      }, sources.runtime?.(source)?.site, (found,code) => {
        if (found===id) failure=posterError(code);
      },id,undefined,sources.get(source)?.poster,undefined,true)).catch(error=>{ throw posterError(error); });
      if (!jpeg) throw failure || posterError("NOT_FOUND");
      return {jpeg};
    }
    discard(key);
    // 进程重启后，旧收藏可能在目录之前被打开。只使用同源、同剧号的详情恢复索引。
    if (!index.has(key)) {
      const result = await scheduleLookup(() => sources.runtime(source).call("detail", [id], 18000));
      if (revision !== revisions.get(source)) throw posterError("BUSY");
      const row = result?.list?.[0];
      if (String(row?.vod_id) === id && typeof row.vod_name === "string") {
        attach(sources.get(source), { id, title: row.vod_name }, row);
      }
    }
    const metadata = index.get(key);
    const title = metadata?.title;
    // 直接进入详情时没有列表上下文，使用同站公开搜索页，仍严格按剧号匹配。
    const path = metadata?.page || searchPath(title);
    if (!pageUrl(source, path)) throw fail("NOT_FOUND", "尚未取得剧目信息");
    let jpeg = await fromPage(source,path,id,metadata?.lookup);
    // 只有内置分类中的同名同 ID 在实际展示区缺席时才查一次。明确失败由上一步抛出。
    if (revision !== revisions.get(source)) throw posterError("BUSY");
    if (!jpeg && metadata?.lookup) {
      const search = searchPath(title);
      if (pageUrl(source,search)) jpeg = await fromPage(source,search,id,false,title);
    }
    if (!jpeg) throw posterError("NOT_FOUND");
    return { jpeg };
  }
  function clear() {
    for (const source of supported) invalidate(source,true);
    cache.clear();
    bytes = 0;
  }
  return { attach, get, clear, invalidate };
}
