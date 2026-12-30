// 仅允许源包声明页面中既有卡片的结构与成对的图床。没有任意选择器、脚本、URL 模板或请求头。
import { fail } from "../errors.mjs";

function check(ok) {
  if (!ok) throw fail("BAD_INPUT", "不支持的图床或海报解析规则");
}
function exact(value, names) {
  check(value && typeof value === "object" && [Object.prototype,null].includes(Object.getPrototypeOf(value)) &&
    Object.keys(value).length === names.length && names.every(k => Object.hasOwn(value,k)));
}
function list(values, limit, test) {
  check(Array.isArray(values) && values.length > 0 && values.length <= limit &&
    new Set(values).size === values.length && Array.from(values).every(test));
}
const label = value => typeof value === "string" && /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(value);
const className = value => typeof value === "string" && /^[A-Za-z_][A-Za-z0-9_-]{0,62}$/.test(value);
const defaults = {
  mode:"capture",
  families:[{original:"pic", thumbnail:"new2", suffix:"cn", rotate:true, hosts:["hfdqcn","xafakw"]}],
  links:["hg-drama-card__cover-link","hg-rank-item__cover"], attribute:"data-src",
  results:"hg-search-results", card:"hg-drama-card", title:"hg-drama-card__title",
  signature:"auth_key", thumbnailPath:"", thumbnailSuffix:".webp",
  priority:"thumbnail", referer:"site", accept:"default",
};

export function validateCaptureRules(id, poster) {
  check(id === "huangguo" || id === "huangtao");
  exact(poster, Object.keys(defaults));
  check(poster.mode === "capture");
  const used = new Set();
  list(poster.families, 4, family => {
    exact(family, ["original","thumbnail","suffix","rotate","hosts"]);
    check(["cn","com","net","org","cc","co","io","me","tv","xyz","com.cn","net.cn"].includes(family.suffix));
    for (const prefix of [family.original,family.thumbnail]) {
      check(label(prefix));
      const key = prefix + "." + family.suffix;
      check(!used.has(key));
      used.add(key);
    }
    check(typeof family.rotate === "boolean");
    list(family.hosts, 12, label);
    return true;
  });
  list(poster.links, 12, className);
  check([poster.results,poster.card,poster.title].every(className));
  check(typeof poster.attribute === "string" && /^(?:data-[a-z][a-z0-9-]{0,36}|src)$/.test(poster.attribute));
  check(typeof poster.signature === "string" && /^[a-zA-Z][a-zA-Z0-9_-]{0,31}$/.test(poster.signature));
  check(typeof poster.thumbnailPath === "string" && /^(?:\/[a-zA-Z0-9_-]{1,32}){0,3}$/.test(poster.thumbnailPath));
  check(["",".webp",".jpg",".jpeg",".png",".avif"].includes(poster.thumbnailSuffix));
  check(["thumbnail","original"].includes(poster.priority));
  check(["site","image","none"].includes(poster.referer));
  check(["default","image","modern"].includes(poster.accept));
  return poster;
}

export function captureDefaults(id) {
  const poster = structuredClone(defaults);
  if (id === "huangtao") poster.links = ["poster-link","rank-lead-art","rank-runner-art","rank-row-art"];
  return validateCaptureRules(id,poster);
}

// 轮换只允许中间一段改变。实际授权还要求页面中的精确图片地址和同页交叉证据。
export function thumbnailHost(poster, host) {
  const [prefix, name, ...suffix] = host.split(".");
  if (!label(name)) return "";
  for (const family of poster.families) {
    if (prefix === family.original && suffix.join(".") === family.suffix &&
        (family.rotate || family.hosts.includes(name))) return family.thumbnail + "." + name + "." + family.suffix;
  }
  return "";
}
