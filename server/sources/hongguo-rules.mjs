// 红果规则仅适配公开网页。App 目录、分季、登录态、签名与播放授权始终交给原有实现。
import { ProbeSamples, sampleError } from "./probe-samples.mjs";
import { fail } from "../errors.mjs";
import { safeFetch } from "../net.mjs";
import { readResponseLimited } from "./runtime.mjs";
import { platformDefaults, readPlatformField } from "./platform-rules.mjs";

const defaults = platformDefaults("hongguo");
const webPlay = defaults.site + "/api/video/protected/fallback-play-info";
const webSearch = defaults.site + "/api/search/result";
const invalid = () => fail("UPSTREAM", "红果公开目录或取流未核实");

// 给独立的官方网页解析器提供最小网络能力。禁止应用凭据、改向、域名插值和内网解析。
export function hongguoTransport(rules, {request = safeFetch, signal} = {}) {
  const {paths, site, timeoutMs} = rules;
  async function read(raw, headers, body) {
    signal?.throwIfAborted();
    const url = new URL(raw);
    const publicPage = url.origin === site && (Object.values(paths).includes(url.pathname) ||
      url.pathname.startsWith(paths.search + "/"));
    const search = url.origin + url.pathname === webSearch;
    if (url.username || url.password || url.hash || url.port || (body ? raw !== webPlay : !publicPage && !search))
      throw invalid();
    const options = {method:body ? "POST" : "GET", headers, body, signal,
      timeoutMs, redirect:"manual", allowPrivate:false, strictGlobal:true};
    let target = url, res = await request(url.href, options);
    // 默认分类现以 301 切至同站真人剧栏目。只承认这一个规范地址，保留其余筛选和页码。
    if (!body && res.status === 301 && res.url === url.href && url.pathname === defaults.paths.category &&
        url.searchParams.getAll("tab").join() === "1" && url.searchParams.getAll("sort_type").join() === "1") {
      res.discard?.();
      target = new URL("/category/real-drama", site);
      for (const [key,value] of url.searchParams) {
        if (key !== "tab" && key !== "sort_type") target.searchParams.append(key,value);
      }
      const location = res.headers.get("location");
      if (!location || new URL(location,url).href !== target.href) throw invalid();
      signal?.throwIfAborted();
      res = await request(target.href, options);
    }
    if (res.status !== 200 || res.url !== target.href) {
      res.discard?.();
      if (res.url === target.href && (res.status!==444 || search)) throw Object.assign(invalid(), {httpStatus:res.status});
      throw invalid();
    }
    const data = await readResponseLimited(res, {maxBytes:8 * 1024 * 1024, signal, timeoutMs});
    return {status:200, data:data.toString("utf8")};
  }
  const http = (url, {headers})=>read(url, headers);
  http.post = (url, body, {headers})=>read(url, headers, JSON.stringify(body));
  return http;
}

export function hongguoPages(rules, client) {
  const {site, paths, fields} = rules;
  const original = site === defaults.site;
  return {
    clear() { client.pageCache?.clear(); },
    websiteSearch(keyword,page) { return client.websiteSearch(keyword,page); },
    async category(query, page) {
      const params = new URLSearchParams(query);
      if (page > 1) params.set("page", String(page));
      const data = original && paths.category === defaults.paths.category ?
        await client.categoryPage(query, page) : await client.routerData(site + paths.category + "?" + params);
      const pageData = readPlatformField(data?.loaderData, fields.category) ||
        (fields.category === "category_page" && data?.loaderData?.["category_$"]);
      return { rows:readPlatformField(pageData, fields.items),
        nestedRows:readPlatformField(pageData?.categoryData, fields.items), pagination:pageData?.pagination };
    },
    async detail(id) {
      const data = await client.routerData(site + paths.detail + "?series_id=" + id);
      const detail = readPlatformField(data?.loaderData, fields.detail);
      const series = detail?.seriesDetail?.video_data || detail?.seriesDetail;
      // 保留剧号不符的独立错误，不能把它和临时网络失败混为一谈。
      if (series && series.series_id !== id) throw Object.assign(fail("BAD_INPUT","来源返回的剧号不匹配"),{probeReason:"identity"});
      return detail;
    },
    async search(keyword, page) {
      const data = await client.routerData(site + paths.search + "/" + encodeURIComponent(keyword) + "?page=" + page);
      const row = (fields.search === "search_page" && data?.loaderData?.["search_(keyword)/page"]) ||
        readPlatformField(data?.loaderData, fields.search);
      return readPlatformField(row, fields.results);
    },
    premiere(page) {
      return client.routerData(site + paths.premiere + (page === 1 ? "" : "?page=" + page));
    }
  };
}

export async function probeHongguoPages(pages, client, rules, signal, samples=new ProbeSamples("hongguo"), validate) {
  const {rows} = await pages.category("tab=1&sort_type=1", 1);
  if (!Array.isArray(rows)) throw invalid();
  const candidates=rows.map(row=>row?.video_data ?? row).map(series=>({id:series?.series_id,series}));
  return samples.verify(candidates,async ({id,series})=>{
    if (!/^[1-9]\d{9,29}$/.test(id)) throw sampleError("identity");
    const page = await pages.detail(id);
    const item = page?.seriesDetail;
    const data = item?.video_data ?? item;
    if (page?.isSuccess !== true || !data || data.series_id !== id ||
        !data.series_name?.trim() || data.series_name !== series.series_name) throw sampleError("identity");
    const vids = item.vid_list ?? data.vid_list;
    const accessible = item.accessible_episode_cnt ?? data.accessible_episode_cnt;
    if ([series,item,data].some(v=>v.preview || v.reservationOnly)) throw sampleError("preview");
    if ([series,item,data].some(v=>v.is_paid || v.isPaid) ||
        (accessible != null && !/^[1-9]\d*$/.test(String(accessible)))) throw sampleError("permission");
    if (!Array.isArray(vids) || !/^v1_[a-zA-Z0-9_-]{20,40}$/.test(vids[0]) ||
        new Set(vids).size!==vids.length) throw sampleError("episode");
    samples.phase="search";
    const searchChanged = rules.paths.search !== defaults.paths.search ||
      rules.fields.search !== defaults.fields.search || rules.fields.results !== defaults.fields.results;
    let search = "verified";
    if (searchChanged) {
      const results = await pages.search(data.series_name,1);
      if (!Array.isArray(results) || !results.some(r=>(r?.video_data ?? r)?.series_id === id)) throw invalid();
    } else {
      try {
        const result = await pages.websiteSearch(data.series_name, 1);
        if (!Array.isArray(result?.list)) throw invalid();
      } catch (error) {
        // 网页搜索有独立的 App 通道。只容许未改动的搜索在官网明确拒绝时标为未核实。
        if (error.httpStatus !== 444) throw error;
        search = "unverified";
      }
    }
    signal?.throwIfAborted();
    samples.phase="stream";
    const stream = await client.webPlayStream(vids[0]);
    const url = new URL(stream.url);
    if (url.protocol !== "https:" || url.password || url.username || url.port || url.hash) throw invalid();
    const candidate={catalog:true, detail:true, stream:true, search, posterRow:series, url:url.href, headers:{"User-Agent":stream.ua, Referer:stream.referer}};
    await validate?.(candidate);
    return candidate;
  },signal);
}
