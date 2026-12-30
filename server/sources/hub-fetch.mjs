// 仅用于签名清单和按摘要命名的源包。网络层只取字节，签名、版本与防降级校验仍由 SourceHub 执行。
import https from "node:https";
import { isIPv4 } from "node:net";
import { Readable } from "node:stream";
import { fail } from "../errors.mjs";
import { isGlobalUnicastAddress, safeFetch } from "../net.mjs";
import { readResponseLimited } from "./runtime.mjs";
import { HUB_BASE, HUB_MANIFEST_URL, HUB_MAX_MANIFEST_BYTES, HUB_MAX_PACKAGE_BYTES } from "./hub-package.mjs";

const API_HOST = "api.github.com";
const API_BASE = "https://api.github.com/repos/lyz1022/aikanduanju/contents/source-hub/stable/";
const DNS_URL = "https://dns.alidns.com/resolve?name=api.github.com&type=A";
const policy = {allowPrivate:false, strictGlobal:true, redirect:"manual"};
const validTag = s => typeof s === "string" && /^(?:W\/)?"[\x21\x23-\x7e]{0,512}"$/.test(s);
const retryable = e => ["TIMEOUT","ETIMEDOUT","EAI_AGAIN","ECONNRESET","ECONNREFUSED",
  "ENOTFOUND","ENETUNREACH","EHOSTUNREACH"].includes(e.code) || [500,502,503,504].includes(e.status);
const dnsFailure = e => e.code === "EAI_AGAIN" ||
  (e.routeCause === "ROUTE_DNS" && ["TIMEOUT","ETIMEDOUT"].includes(e.code));
const failed = () => fail("HUBNETWORK", "更新站请求失败");

async function githubAddress(signal) {
  const res = await safeFetch(DNS_URL, {...policy, signal, timeoutMs:9000});
  if (res.url !== DNS_URL || res.status !== 200) {
    res.discard();
    throw failed();
  }
  const body = await readResponseLimited(res, {signal, maxBytes:32768, timeoutMs:9000});
  const data = JSON.parse(body.toString("utf8"));
  const matches = row => row?.type === 1 && [API_HOST, API_HOST+"."].includes(row.name);
  // 公共解析接口的 Question 可能是单个对象。只接受与请求完全相符的一项。
  const questions = Array.isArray(data.Question) ? data.Question : [data.Question];
  if (data.Status !== 0 || data.TC || questions.length !== 1 ||
      !matches(questions[0]) || !Array.isArray(data.Answer) || !data.Answer.length ||
      !data.Answer.every(row => matches(row) && isIPv4(row.data) && isGlobalUnicastAddress(row.data))) throw failed();
  return data.Answer[0].data;
}

// 只替换本次 API 连接的 lookup，不向其它请求传播结果。Host、SNI 和证书校验都使用原始主机名。
async function pinnedApi(url, headers, signal) {
  const address = await githubAddress(signal);
  signal.throwIfAborted();
  const target = new URL(url);
  if (target.origin !== "https://api.github.com" || target.username || target.password) throw failed();
  const res = await new Promise((resolve,reject) => {
    const req = https.request({
      protocol:"https:", hostname:API_HOST, path:target.pathname + target.search,
      method:"GET", headers, agent:false, servername:API_HOST, rejectUnauthorized:true, family:4,
      signal:AbortSignal.any([signal,AbortSignal.timeout(12500)]),
      lookup(host, opts, done) {
        if (host !== API_HOST) return done(failed());
        if (opts.all) done(null,[{address,family:4}]);
        else done(null,address,4);
      }
    });
    req.once("response",resolve);
    req.once("error",reject);
    req.end();
  });
  return {url,status:res.statusCode,headers:new Headers(res.headers),body:Readable.toWeb(res),discard:()=>res.destroy()};
}

export async function fetchHub(url, limit, etag = "") {
  const relative = typeof url === "string" && url.startsWith(HUB_BASE) ? url.slice(HUB_BASE.length) : "";
  const manifest = url === HUB_MANIFEST_URL;
  if ((!manifest && !/^packages\/[a-f0-9]{64}\.json$/.test(relative)) || !Number.isSafeInteger(limit) ||
      limit <= 0 || limit > (manifest ? HUB_MAX_MANIFEST_BYTES : HUB_MAX_PACKAGE_BYTES)) throw failed();
  const signal = AbortSignal.timeout(32000);
  async function read(via) {
    const api = via !== "raw";
    const href = api ? API_BASE + relative + "?ref=main" : url;
    const headers = {"user-agent":"aikanduanju-source-hub", accept:api ? "application/vnd.github.raw+json" : "application/json"};
    // 旧版只存 raw 的 ETag。API 返回值单独标注，两个入口不会共用条件请求。
    const tag = api ? (typeof etag === "string" && etag.startsWith("api:") ? etag.slice(4) : "") : etag;
    if (manifest && validTag(tag)) headers["if-none-match"] = tag;
    const res = via === "apiDoH" ? await pinnedApi(href, headers, signal) :
      await safeFetch(href, {...policy, headers, signal, timeoutMs:4000});
    if (res.url !== href || res.status !== 200) {
      res.discard();
      if (res.url !== href) throw failed();
      if (res.status === 304 && headers["if-none-match"]) return {unchanged:true,via};
      throw Object.assign(failed(),{status:res.status});
    }
    const raw = await readResponseLimited(res, {maxBytes:limit,signal});
    const next = res.headers.get("etag");
    return {raw,via,etag:manifest && validTag(next) ? (api ? "api:" : "") + next : ""};
  }
  try {
    try { return await read("raw"); }
    catch (e) { if (signal.aborted || !retryable(e)) throw e; }
    try { return await read("api"); }
    catch (e) { if (signal.aborted || !dnsFailure(e)) throw e; }
    return await read("apiDoH");
  } catch { throw failed(); }
}
