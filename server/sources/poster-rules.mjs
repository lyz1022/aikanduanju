// 签名源包与镜像共用规则校验；没有独立海报段的旧版按内置规则工作。
import {captureDefaults,validateCaptureRules} from "./poster-capture-rules.mjs";
import {directDefaults,validateDirectRules,directPosterHeaders,directPosterUrl} from "./poster-direct-rules.mjs";
import {fail} from "../errors.mjs";

const capture = new Set(["huangguo","huangtao"]);
export const directIds = ["hongguo","huangju","huolong","haokan","hema","qimao","xifan"];
export function posterDefaults(id) {
  if (capture.has(id)) return captureDefaults(id);
  if (directIds.includes(id)) return directDefaults(id);
}
export function validatePosterRules(id,value) {
  if (capture.has(id)) return validateCaptureRules(id,value);
  if (directIds.includes(id)) return validateDirectRules(id,value);
  throw fail("BAD_INPUT","来源不支持海报规则");
}
export function withPoster(entry, raw, row) {
  if (row && entry?.builtin && entry.poster?.mode==="direct")
    row.cover=directPosterUrl(entry.id,entry.poster,raw,row.cover);
  return row;
}

// 浏览器旧卡片只有完整图片地址。只能使用能唯一对应的平台规则，不能从查询参数指定任意请求头。
export function imageRequest(sources, url, source) {
  if (typeof sources?.get!=="function" || !url || !URL.canParse(url)) return;
  let result;
  for (const id of source ? [source] : directIds) {
    if (!directIds.includes(id)) continue;
    const entry=sources.get(id);
    if (!entry?.builtin || entry.id!==id || entry.poster?.mode!=="direct") continue;
    const href=directPosterUrl(id,entry.poster,{},url);
    if (!href || href!==url && !href.startsWith("https://")) continue;
    const headers=directPosterHeaders(id,entry.poster,href);
    if (href===url && !Object.keys(headers).length) continue;
    if (result) return;
    result={href,headers};
  }
  return result;
}
