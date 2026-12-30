// 远端包和本地覆盖分开校验。规则只提供数据，不接受代码、正则、请求头、凭据或任意 URL。
import { fail } from "../errors.mjs";

export const officialSites = Object.freeze({
  huangguo: "https://d99c8.fsiczmhnrk.cc",
  huangtao: "https://aihuangdou.com",
});

export function validRoute(source, site) {
  if (typeof site !== "string") return false;
  if (source === "huangtao") return site === officialSites.huangtao ||
    /^https:\/\/[a-z0-9]{3,12}\.[a-z0-9]{6,32}\.cc$/.test(site);
  return source === "huangguo" &&
    /^https:\/\/(?:[a-z0-9]{3,32}\.[a-z0-9]{5,40}\.cc|[a-z0-9]{5,40}\.cloudfront\.net)$/.test(site);
}

function routes(source, publisher, backups, manifest) {
  const primary = officialSites[source];
  return {
    source, primary, backups, publisher, trusted:[primary,...backups], publishers:[publisher],
    timeoutMs:10000, autoSwitch:true, autoReturn:true,
    cdn:{ manifests:[manifest], families:["bnghgs.cn","efzstic.cn"], detectRotation:true }
  };
}

function freeze(value) {
  if (value && typeof value === "object") {
    for (const item of Object.values(value)) freeze(item);
    Object.freeze(value);
  }
  return value;
}

const defaults = freeze({
  huangguo: routes("huangguo", "https://hgai60.com",
    ["https://0fc7.cauwveawp.cc", "https://6fca.urmzmurai.cc"], "yd-lphu-hls.bustvg.cn"),
  huangtao: routes("huangtao", "https://huangtaodj.pages.dev",
    ["https://80b43f.ddlyhntpnlk.cc", "https://thu.sezbfidww.cc", "https://thu.fqbsvqpl.cc"], "yd-ymwq-hls.bustvg.cn"),
  huangju: {
    source:"huangju", timeoutMs:10000, api:"https://api.huangju.net", media:"https://video.huangju.net",
    paths:{ charts:"/api/theater-list", categories:"/categories", series:"/dramas", play:"/play" },
    fields:{items:"items", episodes:"episodes", cover:"coverUrl", description:"description"}
  },
  huolong: {
    source:"huolong", timeoutMs:9000, api:"https://pbaccess.video.qq.com",
    paths:{
      catalog:"/trpc.multi_vector_layout.mvl_controller.MVLPageHTTPService/getMVLPage",
      detail:"/trpc.universal_backend_service.union_extra_data.UnionExtraData/FillUnionInfo",
      search:"/trpc.videosearch.mobile_search.MultiTerminalSearch/MbSearch"
    },
    fields:{groups:"modules.normal.cards", cards:"children_list.poster_card.cards", details:"cover_infos"},
    clientVersion:"8.2.95", searchVersion:"26022601"
  },
  hongguo: {
    source:"hongguo", timeoutMs:20000, site:"https://hongguoduanju.com",
    paths:{category:"/category", detail:"/detail", search:"/search", premiere:"/rank/subscribe-drama"},
    fields:{category:"category_page", items:"recommendList", detail:"detail_page", search:"search_page", results:"searchList"}
  }
});

function check(condition, field) {
  if (!condition) throw fail("BAD_INPUT", "不支持的数据源规则字段 " + field);
}

export function platformDefaults(id) {
  check(Object.hasOwn(defaults,id), "source");
  return defaults[id];
}

function record(obj, shape, name) {
  check(obj && typeof obj === "object" && [null,Object.prototype].includes(Object.getPrototypeOf(obj)), name);
  for (const key of Object.keys(obj)) check(Object.hasOwn(shape,key), name + "." + key);
}

function list(value, max, min, test, key) {
  check(Array.isArray(value) && value.length <= max && value.length >= min &&
    new Set(value).size === value.length && Array.from(value).every(v=>typeof v === "string" && test(v)), key);
}

function validateRoutes(r) {
  const own = defaults[r.source], other = defaults[r.source === "huangguo" ? "huangtao" : "huangguo"];
  const samePublisher = r.source === "huangguo" ? /^https:\/\/[a-z0-9-]{1,32}\.huangguoai\.com$/ :
    /^https:\/\/[a-z0-9-]{1,32}\.aihuangdou\.com$/;
  list(r.trusted, 12, 1, url=>validRoute(r.source,url) && !other.trusted.includes(url), "trusted");
  list(r.publishers, 4, 1, url=>url === own.publisher || samePublisher.test(url), "publishers");
  check(r.trusted.includes(r.primary), "primary");
  list(r.backups, 5, 0, url=>r.trusted.includes(url) && url !== r.primary, "backups");
  check(r.publishers.includes(r.publisher), "publisher");
  check(typeof r.autoSwitch === "boolean" && typeof r.autoReturn === "boolean", "autoSwitch/autoReturn");
  // 不允许把另一个平台的已知清单站、受限节点或独立公布页当作本平台的媒体源。
  list(r.cdn.manifests, 8, 1, host=>/^[a-z0-9][a-z0-9-]{0,61}[a-z0-9]\.bustvg\.cn$/.test(host) &&
    !other.cdn.manifests.includes(host), "cdn.manifests");
  list(r.cdn.families, 12, 0, host=>/^[a-z][a-z0-9]{5,31}\.cn$/.test(host) &&
    !["xafakw.cn", "bustvg.cn", "hfdqcn.cn"].includes(host), "cdn.families");
  check(typeof r.cdn.detectRotation === "boolean", "cdn.detectRotation");
}

// 路径只允许变更公开接口的资源名及 API 版本。请求方法、查询参数与参数编码由本地程序决定。
const paths = {
  huangju: {
    charts:/^\/api\/(?:v[1-9]\d?\/)?theater-(?:list|chart)$/,
    categories:/^\/(?:api\/)?(?:v[1-9]\d?\/)?(?:categories|genres)$/,
    series:/^\/(?:api\/)?(?:v[1-9]\d?\/)?(?:dramas|series)$/,
    play:/^\/(?:api\/)?(?:v[1-9]\d?\/)?(?:play|playback)$/
  },
  huolong: {
    catalog:/^\/trpc\.multi_vector_layout\.mvl_controller\.MVLPageHTTPService\/getMVLPage(?:V[1-9]\d?)?$/,
    detail:/^\/trpc\.universal_backend_service\.union_extra_data\.UnionExtraData\/FillUnionInfo(?:V[1-9]\d?)?$/,
    search:/^\/trpc\.videosearch\.mobile_search\.MultiTerminalSearch\/MbSearch(?:V[1-9]\d?)?$/
  },
  hongguo: {
    category:/^\/(?:v[1-9]\d?\/)?(?:category|categories)$/,
    detail:/^\/(?:v[1-9]\d?\/)?(?:detail|series-detail)$/,
    search:/^\/(?:v[1-9]\d?\/)?search$/,
    premiere:/^\/rank\/(?:subscribe-drama|premiere)$/
  }
};

function validateNative(r) {
  if (r.source === "huangju") {
    check(typeof r.api === "string" && /^https:\/\/api\d{0,2}\.huangju\.net$/.test(r.api), "api");
    check(typeof r.media === "string" && /^https:\/\/video\d{0,2}\.huangju\.net$/.test(r.media), "media");
  } else if (r.source === "huolong") {
    check(typeof r.api === "string" && /^https:\/\/pbaccess\d{0,2}\.video\.qq\.com$/.test(r.api), "api");
    check(typeof r.clientVersion === "string" && /^\d{1,2}\.\d{1,2}\.\d{1,4}$/.test(r.clientVersion), "clientVersion");
    check(typeof r.searchVersion === "string" && /^\d{8}$/.test(r.searchVersion), "searchVersion");
  } else {
    check(["https://hongguoduanju.com","https://www.hongguoduanju.com"].includes(r.site), "site");
  }
  for (const [key, regex] of Object.entries(paths[r.source])) {
    check(typeof r.paths[key] === "string" && regex.test(r.paths[key]), "paths." + key);
  }
  for (const [key, field] of Object.entries(r.fields)) {
    check(typeof field === "string" && /^[a-zA-Z][a-zA-Z0-9_]{0,47}(?:\.[a-zA-Z][a-zA-Z0-9_]{0,47}){0,3}$/.test(field) &&
      !field.split(".").some(k=>Object.hasOwn(Object.prototype,k) || k === "prototype"), "fields." + key);
  }
}

// 字段别名仅用于目录容器和展示资料，禁止经原型链取值。ID、集号、付费状态等继续逐项核验。
export function readPlatformField(value, path) {
  for (const key of path.split(".")) {
    if (value === null || typeof value !== "object" || !Object.hasOwn(value,key)) return;
    value = value[key];
  }
  return value;
}

export function normalizePlatformRules(id, raw = {}, overrides = {}) {
  const base = platformDefaults(id);
  record(raw, base, "rules");
  const routed = Object.hasOwn(officialSites,id);
  record(overrides, routed ? {primary:1, backups:1, publisher:1, timeoutMs:1, autoSwitch:1, autoReturn:1} :
    {timeoutMs:1}, "overrides");
  const r = {...base, ...raw};
  check(r.source === id, "source");
  for (const key of routed ? ["cdn"] : ["fields", "paths"]) {
    record(r[key], base[key], key);
    r[key] = {...base[key],...r[key]};
  }
  const checkTimeout = ms => check(Number.isSafeInteger(ms) && ms >= 2000 && ms <= 20000, "timeoutMs");
  checkTimeout(r.timeoutMs);
  if (routed) {
    validateRoutes(r);
    if (Object.hasOwn(overrides, "primary") && overrides.primary !== r.primary && !Object.hasOwn(overrides,"backups"))
      r.backups = [r.primary,...r.backups].filter(site=>site !== overrides.primary).slice(0,5);
    Object.assign(r, overrides);
    validateRoutes(r);
  } else {
    validateNative(r);
    Object.assign(r, overrides);
  }
  checkTimeout(r.timeoutMs);
  // 单次激活只持有独立不可变快照，后续变更不影响在途请求或回滚版本。
  return freeze(structuredClone(r));
}
