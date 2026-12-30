// 两个平台经公开正片接口核实的清单域名。新分片地址只对该次清单有效。
import {safeFetch} from "../net.mjs";
import {readResponseLimited} from "./runtime.mjs";

import {normalizePlatformRules, platformDefaults} from "./platform-rules.mjs";

const manifests = new Map(["huangguo","huangtao"].flatMap(id=>
  platformDefaults(id).cdn.manifests.map(host=>[host,id])));
const https = u => u.protocol === "https:" && !u.username && !u.password && !u.port && !u.hash;
const tsFile = u => https(u) && /\.ts$/i.test(u.pathname);
const node = /^tp[1-9]\.([a-z][a-z0-9]{5,31}\.cn)$/;

export function transportCause(error, fallback) {
  if (["ROUTE_DNS","ROUTE_CONNECT","ROUTE_TLS"].includes(error?.routeCause)) return error.routeCause;
  const code = error?.code;
  if (code === "EAI_AGAIN" || code === "ENOTFOUND") return "ROUTE_DNS";
  if (/^(?:CERT_|ERR_TLS_|ERR_SSL_|UNABLE_TO_VERIFY)/.test(code)) return "ROUTE_TLS";
  if (["ECONNRESET","ECONNREFUSED","EHOSTUNREACH","ENETUNREACH","ETIMEDOUT"].includes(code))
    return "ROUTE_CONNECT";
  return fallback;
}

// 只在本平台的固定清单站上识别轮换域名。要求整份媒体清单的每个分片均属于
// 同一家节点，至少有两个不同路径。不得用一个 URL、签名变化或注释充当依据。
function confirmRotation(lines, base, family) {
  if (!lines.some(l => /^#EXT-X-TARGETDURATION:[1-9]\d*$/.test(l))) return false;
  const paths = new Set();
  let pending = false;
  for (const line of lines) {
    if (!line) continue;
    if (line.startsWith("#EXTINF:")) {
      if (pending || !duration(line)) return false;
      pending = true;
    } else if (!line.startsWith("#")) {
      if (!pending || !/^https:\/\//.test(line) || /[\\\s]/.test(line)) return false;
      const part = new URL(line, base);
      if (!tsFile(part) || node.exec(part.hostname)?.[1] !== family) return false;
      paths.add(part.pathname);
      pending = false;
    }
  }
  return !pending && paths.size >= 2;
}
function duration(line) {
  return /^#EXTINF:\d+(?:\.\d+)?(?:,|$)/.test(line) && Number.parseFloat(line.slice(8)) > 0;
}
function trustedSegment(part, url, lines, source, rules) {
  if (!tsFile(part)) return false;
  const known = manifests.get(url.hostname);
  if (known && source && source !== known) return false;
  const platform = rules ? (rules.cdn.manifests.includes(url.hostname) && source) : known;
  if (part.origin === url.origin || /^tp\d+\.hfdqcn\.cn$/.test(part.hostname)) return true;
  if (!platform) return false;
  if (platform === "huangtao" && /^tp[12]\.xafakw\.cn$/.test(part.hostname)) return true;
  const family = node.exec(part.hostname)?.[1];
  if (!family || family === "xafakw.cn") return false;
  const cdn = (rules || platformDefaults(platform)).cdn;
  return cdn.families.includes(family) || (cdn.detectRotation && confirmRotation(lines, url, family));
}

export async function verifyManifest(raw, site, signal, request = safeFetch, {source, rules, failed} = {}) {
  let cause = "ROUTE_MANIFEST";
  const reject = (code = cause) => { failed?.(code); return false; };
  try {
    if (rules) rules = normalizePlatformRules(source, rules);
    const timeoutMs = Math.min(4500, rules?.timeoutMs ?? 4500);
    const requestOptions = {timeoutMs, redirect:"manual", allowPrivate:false, strictGlobal:true};
    const url = new URL(raw);
    if (!https(url) || !(url.origin === site || /^[a-z0-9-]+\.bustvg\.cn$/.test(url.hostname)) ||
        !/\.m3u8$/i.test(url.pathname)) return reject();
    const response = await request(url.href, {...requestOptions, signal});
    if (response.status !== 200 || response.url !== url.href) {
      response.discard();
      return reject();
    }
    const bytes = await readResponseLimited(response, {signal, maxBytes:1024*1024, timeoutMs});
    const lines = bytes.toString("utf8").trim().split(/\r?\n/).map(l=>l.trim());
    const index = lines.findIndex(duration);
    if (lines[0] !== "#EXTM3U" || index < 0 || !lines[index+1] || lines[index+1].startsWith("#")) return reject();
    cause = "ROUTE_CDN";
    const part = new URL(lines[index+1], url);
    if (!trustedSegment(part,url,lines,source,rules)) return reject();
    cause = "ROUTE_SEGMENT";
    const sample = await request(part.href, {...requestOptions, signal, headers:{range:"bytes=0-1023"}});
    const size = /^bytes 0-1023\/(\d+)$/.exec(sample.headers.get("content-range") || "");
    if (sample.status !== 206 || sample.url !== part.href || !size || !Number.isSafeInteger(+size[1]) || +size[1]<1024) {
      sample.discard();
      return reject();
    }
    const chunk = await readResponseLimited(sample, {signal, maxBytes:1024, timeoutMs});
    // 部分真实首片并非明文 TS，不能依靠同步字节判断。拒绝文本错误响应。
    const mime = sample.headers.get("content-type") || "";
    if (chunk.length !== 1024 || /^(?:text\/|application\/(?:json|xml|problem\+json))/i.test(mime) ||
        /^\s*(?:<|\{\s*"|\[\s*\{|#EXTM3U)/.test(chunk.toString("utf8",0,96))) return reject();
    return true;
  } catch (error) {
    return reject(transportCause(error,cause));
  }
}
