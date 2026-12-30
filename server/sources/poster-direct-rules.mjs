// 图片字段来自同一条平台记录。增量规则只允许字段路径、图片主机和预设请求头，不接受代码或完整地址模板。
import { fail } from "../errors.mjs";
import { isPrivateHost } from "../net.mjs";
import { normalizeCoverUrl } from "../card-meta.mjs";
import { readPlatformField } from "./platform-rules.mjs";

const platforms = {
  hongguo: {site:"hongguoduanju.com", families:["byteimg.com","fqnovelpic.com"], fields:["series_cover","img","cover"]},
  huolong: {site:"v.qq.com", families:["qpic.cn"], fields:["new_pic_vt","big_horizontal_pic_url","new_pic_hz"]},
  huangju: {site:"huangju.net", families:["huangju.net"], fields:["coverUrl","cover","coverWide","coverHUrl"]},
  haokan: {site:"sv.baidu.com", families:["bdstatic.com"], fields:["playlet_poster"]},
  hema: {site:"www.kuaikaw.cn", families:["zqkanshu.com"], fields:["coverWap"]},
  qimao: {site:"api-store.qmplaylet.com", families:["wtzw.com"], fields:["image_link"]},
  xifan: {site:"xifan-api-cn.youlishipin.com", families:["youlishipin.com","heytapimage.com"], fields:["coverImageUrl"]},
};

const defaults = Object.fromEntries(Object.entries(platforms).map(([id,source])=>[id,{
  mode:"direct", families:source.families, hosts:[], fields:[...source.fields,"vod_pic"], thumbnails:[],
  priority:"original", baseHost:"", pathPrefix:"", pathSuffix:"", replacements:[],
  referer:"none", accept:"default", agent:"default",
}]));

function check(ok) {
  if (!ok) throw fail("BAD_INPUT","不支持的直连海报规则");
}
function exact(value, keys) {
  check(value && typeof value === "object" && [Object.prototype,null].includes(Object.getPrototypeOf(value)) &&
    Object.keys(value).length === keys.length && keys.every(key=>Object.hasOwn(value,key)));
}
function list(values, max, valid) {
  check(Array.isArray(values) && values.length <= max && new Set(values).size === values.length &&
    Array.from(values).every(valid));
}
function field(value) {
  return typeof value === "string" && /^[a-zA-Z][a-zA-Z0-9_]{0,47}(?:\.[a-zA-Z][a-zA-Z0-9_]{0,47}){0,3}$/.test(value) &&
    !value.split(".").some(key=>Object.hasOwn(Object.prototype,key) || key === "prototype");
}
function hostname(value) {
  return typeof value === "string" && value.length <= 253 &&
    /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.){1,8}[a-z]{2,24}$/.test(value) && !isPrivateHost(value);
}
function inFamily(host, family) {
  if (family === "youlishipin.com" && (host === "xifan-api-cn.youlishipin.com" || host === "dj.youlishipin.com")) return false;
  if (family === "huangju.net") return /^video\d{0,2}\.huangju\.net$/.test(host);
  return host.endsWith("." + family);
}
function allowed(poster, host) {
  return hostname(host) && (poster.hosts.includes(host) || poster.families.some(family=>inFamily(host,family)));
}

// 只自动接受各站已识别的域名族。完全更换图床时需要签名包逐一指定新主机，不支持通配符。
function explicitHost(id, host) {
  if (!hostname(host) || !/\.(?:com|cn|net|cc|io|me|tv|co|org|xyz)$/.test(host) || host.split(".").length < 3)
    return false;
  return !Object.entries(platforms).some(([other,s])=>host === s.site || s.families.some(family=>
    host.endsWith("." + family) && (id !== other || !inFamily(host,family))));
}

export function validateDirectRules(id, poster) {
  check(Object.hasOwn(platforms,id));
  exact(poster,Object.keys(defaults[id]));
  check(poster.mode === "direct");
  list(poster.families,6,family=>platforms[id].families.includes(family));
  list(poster.hosts,16,host=>explicitHost(id,host));
  check(poster.families.length || poster.hosts.length);
  list(poster.fields,8,field);
  list(poster.thumbnails,8,field);
  check(poster.fields.length && ["original","thumbnail"].includes(poster.priority));
  check(poster.baseHost === "" || allowed(poster,poster.baseHost));
  check(typeof poster.pathPrefix === "string" && /^(?:\/[a-zA-Z0-9_-]{1,40}){0,4}$/.test(poster.pathPrefix));
  check(["",".jpg",".jpeg",".webp",".png",".avif"].includes(poster.pathSuffix));
  check(poster.baseHost || (!poster.pathPrefix && !poster.pathSuffix));
  const old = new Set();
  list(poster.replacements,8,change=>{
    exact(change,["from","to"]);
    check(allowed(poster,change.from) && allowed(poster,change.to) && !old.has(change.from));
    old.add(change.from);
    return true;
  });
  check(!poster.replacements.some(change=>old.has(change.to)));
  check(["site","image","none"].includes(poster.referer));
  check(["default","image","modern"].includes(poster.accept));
  check(["default","mobile"].includes(poster.agent));
  return poster;
}

export function directDefaults(id) {
  check(Object.hasOwn(platforms,id));
  return structuredClone(defaults[id]);
}

function imageUrl(raw) {
  if (typeof raw !== "string" || raw.length > 8192 || !/^https?:\/\/[a-z0-9.-]+\//i.test(raw) ||
    /[\s\x00-\x1f\x7f\\#]/.test(raw) || !URL.canParse(raw)) return;
  const u = new URL(raw);
  if (hostname(u.hostname) && !u.port && !u.username && !u.password && u.pathname !== "/") return u;
}

export function directPosterHostMatches(id, poster, raw) {
  if (!Object.hasOwn(platforms,id)) return false;
  const u = imageUrl(raw);
  return !!u && u.protocol === "https:" && allowed(poster ?? defaults[id],u.hostname);
}

function mapImage(id, poster, value, fallback) {
  if (typeof value !== "string" || !value || value.length > 8192) return "";
  // 相对字段只能拼到指定图片主机。禁止 URL、转义路径、参数、空段和父目录。
  if (!fallback && poster.baseHost && /^\/?(?:[a-zA-Z0-9_-]+\/){0,12}[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)*$/.test(value)) {
    value = "https://" + poster.baseHost + poster.pathPrefix + "/" + value.replace(/^\//,"") + poster.pathSuffix;
  }
  // 与红果官方页面原有的清理逻辑一致，避免重复转义破坏签名参数。
  if (id === "hongguo" && !fallback) value = value.replace(/\\\//g,"/").replace(/\\u0026/g,"&").replace(/&amp;/g,"&");
  let url = imageUrl(value);
  if (!url) return "";
  // 已由旧版适配器规范化的外部图片保留原样，不授予其新的请求头或替换规则。
  if (url.protocol !== "https:" || !allowed(poster,url.hostname)) return fallback ? value : "";
  if (id === "hongguo" && /\.heic$/i.test(url.pathname)) {
    value = normalizeCoverUrl(value);
    url = imageUrl(value);
    if (!url || !allowed(poster,url.hostname)) return "";
  }
  const replacement = poster.replacements.find(change=>change.from === url.hostname);
  if (!replacement || url.search) return value; // 绝不把原站带签名的查询参数复制给另一域名。
  url.hostname = replacement.to;
  url.protocol = "https:";
  return url.href;
}

export function directPosterUrl(id, poster, raw, existing) {
  if (!Object.hasOwn(platforms,id)) return existing || "";
  const rules = poster ?? defaults[id];
  const fields = rules.priority === "thumbnail" ? [rules.thumbnails,rules.fields] : [rules.fields,rules.thumbnails];
  for (const group of fields) {
    for (const path of group) {
      const projected = raw?.posterFields;
      const value = projected && Object.hasOwn(projected,path) ? projected[path] : readPlatformField(raw,path);
      const mapped = mapImage(id,rules,value,false);
      if (mapped) return mapped;
    }
  }
  return mapImage(id,rules,existing,true);
}

export function directPosterHeaders(id, poster, raw) {
  if (!directPosterHostMatches(id,poster,raw)) return {};
  const rules = poster ?? defaults[id], headers = {};
  if (rules.referer !== "none") {
    const origin = rules.referer === "site" ? "https://" + platforms[id].site : new URL(raw).origin;
    headers.referer = origin + "/";
    headers.origin = origin;
  }
  if (rules.accept === "modern") headers.accept = "image/avif,image/webp,image/*;q=0.9";
  if (rules.accept === "image") headers.accept = "image/*";
  if (rules.agent === "mobile") headers["user-agent"] =
    "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36";
  return headers;
}
