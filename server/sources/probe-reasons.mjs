// 候选源只报告固定原因。上游异常、响应文本、请求参数和剧名不进入操作记录及站内消息。
const phases = new Set(["catalog","detail","search","stream","playlist","segment","poster"]);
const reasons = new Map([
  ["catalog",["目录未通过核验","请检查目录接口和列表字段"]],
  ["detail",["详情未通过核验","请检查详情接口和分集列表"]],
  ["search",["搜索结果未核实","请核对搜索接口和结果字段"]],
  ["stream",["未取得可验证的播放地址","请检查播放接口和线路"]],
  ["playlist",["播放清单未通过核验","请检查清单地址和格式"]],
  ["segment",["视频首片未通过核验","请检查分片地址和线路"]],
  ["poster",["海报未通过核验","请检查图床和取图规则"]],
  ["permission",["平台限制访问","请稍后用公开内容重试"]],
  ["preview",["仅提供预告或试看","请在正片上线后重试"]],
  ["identity",["剧目身份不一致","请核对目录和详情的剧号与名称"]],
  ["episode",["分集身份或编号未核实","请核对分集列表和顺序"]],
  ["encrypted",["媒体加密方式不受支持","请检查来源提供的播放格式"]],
  ["format",["返回格式不受支持","请核对接口与解析规则"]],
  ["network",["网络连接异常","请检查网络和来源线路后重试"]],
  ["timeout",["请求超时","请检查线路和超时设置后重试"]],
  ["limited",["请求频率受限","请稍后重试"]],
  ["poster_denied",["图床拒绝访问","请核对图床和取图请求设置"]],
  ["poster_format",["海报格式或解码异常","请核对取图地址和图片格式"]],
  ["poster_size",["海报文件或尺寸超限","请检查缩略图设置"]],
  ["poster_missing",["未取得对应海报","请检查海报字段和取图规则"]],
  ["samples",["可用样本不足","请稍后重试"]],
  ["protected",["请求未通过安全校验","请核对来源配置和受信任地址"]],
  ["unknown",["原因待核实","请稍后重试"]]
]);
const codes = new Map();
for (const [reason, values] of [
  ["permission",["RESTRICTED","EPISODE_PERMISSION","UNAUTHORIZED","HTTP_401","HTTP_403"]],
  ["preview",["PREVIEW","PREVIEW_ONLY"]],
  ["identity",["IDENTITY","IDENTITY_MISMATCH"]],
  ["episode",["EPISODE_CONFLICT","MISSING_EPISODE"]],
  ["encrypted",["ENCRYPTED","CENC_UNSUPPORTED"]],
  ["format",["BAD_JSON","CODEC_UNSUPPORTED","INVALID_RESPONSE"]],
  ["timeout",["TIMEOUT","ETIMEDOUT","ECONNABORTED","UND_ERR_CONNECT_TIMEOUT","UND_ERR_HEADERS_TIMEOUT",
    "UND_ERR_BODY_TIMEOUT","HTTP_408","HTTP_504"]],
  ["limited",["UPSTREAM_COOLDOWN","RATE_LIMITED","HTTP_429","BUSY"]],
  ["network",["ROUTE_DNS","ROUTE_CONNECT","ROUTE_TLS","EAI_AGAIN","ENOTFOUND","ECONNREFUSED","ECONNRESET",
    "EHOSTUNREACH","ENETUNREACH","ERR_TLS_CERT_ALTNAME_INVALID","CERT_HAS_EXPIRED","EPISODE_NETWORK","HTTP_0"]],
  ["catalog",["ROUTE_CATALOG","CATALOG_UNAVAILABLE"]],
  ["stream",["ROUTE_PLAYBACK","NO_URL","NEED_PARSE"]],
  ["playlist",["ROUTE_MANIFEST"]],
  ["segment",["ROUTE_SEGMENT","ROUTE_CDN"]],
  ["poster",["POSTER_PROBE"]],
  ["samples",["ROUTE_SAMPLE"]],
  ["protected",["PROTECTED","BAD_URL"]]
]) for (const code of values) codes.set(code,reason);

export function probeReason(error, phase) {
  const explicit=error?.probeReason, code=error?.code;
  if (reasons.has(explicit)) return explicit;
  if (phase==="poster") {
    if (["HTTP_401","HTTP_403"].includes(code) || [401,403].includes(error?.httpStatus)) return "poster_denied";
    if (code==="CODEC_UNSUPPORTED") return "poster_format";
    if (code==="NOT_FOUND" || code==="HTTP_404" || error?.httpStatus===404) return "poster_missing";
    if (code==="TOO_BIG") return "poster_size";
  }
  if (error?.name==="TimeoutError") return "timeout";
  const status=Number.isInteger(error?.httpStatus) ? "HTTP_"+error.httpStatus : "";
  for (const key of [code,status,error?.routeCause,error?.cause?.code]) {
    if (codes.has(key)) return codes.get(key);
    if (typeof key==="string" && /^HTTP_5\d\d$/.test(key)) return "network";
  }
  return phases.has(phase) ? phase : "unknown";
}

export function isProbeReason(reason) {
  return reasons.has(reason);
}

export function probeText(reason) {
  return (reasons.get(reason) || reasons.get("unknown"))[0];
}

export function probeMessage(report) {
  const {status,reason,skipped,reused}=report || {};
  if (status==="passed") {
    const notes=["样本验证通过"];
    if (Number.isSafeInteger(reused) && reused>0) notes.push("已复核历史样本");
    if (Number.isSafeInteger(skipped) && skipped>0) notes.push("已跳过不适用的样本");
    if (reason==="search") notes.push(probeText(reason));
    return notes.join("，")+"。";
  }
  const [cause,advice]=reasons.get(reason) || reasons.get("unknown");
  if (status==="insufficient") {
    const detail=reasons.has(reason) && !["samples","unknown"].includes(reason) ? "（"+cause+"）" : "";
    const outcome=report.action==="install" ? "暂未安装" : report.action==="configure" ? "配置未保存" :
      report.action==="test" ? "本次试连待核实" : "当前版本不变";
    return "可验证样本不足"+detail+"，"+outcome+"。请稍后重试。";
  }
  return "验证未通过 · "+cause+"。"+advice+"。";
}
