// 只在剧目详情请求失败时使用。不要把 CDN、单集、设备或 API 路由的 404 当作作品下架。
// 原始异常可能含访问凭证，只把固定分类带回订阅检查。
const gone = /^(?:(?:DETAIL|DIRECTORY)_REJECTED:\s*)?(?:该|此|本)?(?:短剧|剧目|剧集|作品|剧集内容|专辑|内容)(?:已下架|已经下架|已被下架|已删除|已被删除|不存在)[。！!]?$/;
const network = new Set(["TIMEOUT","ETIMEDOUT","ECONNRESET","ECONNREFUSED","ENOTFOUND","EAI_AGAIN",
  "ENETUNREACH","ERR_NETWORK","UND_ERR_CONNECT_TIMEOUT","ERR_SOCKET_CONNECTION_TIMEOUT","ECONNABORTED"]);
const restricted = /^(?:(?:DETAIL|DIRECTORY)_REJECTED:\s*)?(?:(?:HTTP |Request failed with status code )(?:401|403)|无权限|权限不足|访问受限|(?:请先|需要)登录)[。！!]?$/i;

export function detailFailure(err) {
  if (!err) return "unavailable";
  if (["gone", "missing", "network", "restricted", "conflict", "unavailable"].includes(err.detailFailure)) return err.detailFailure;
  const text = String(err.message || "").trim();
  if (err.code === "EPISODE_CONFLICT" || text === "DIRECTORY_NUMBER_CONFLICT") return "conflict";
  if (["EPISODE_PERMISSION", "PROTECTED", "UNAUTHORIZED", "FORBIDDEN"].includes(err.code) ||
      [401,403].includes(err.response?.status) || restricted.test(text)) return "restricted";
  if (err.code === "EPISODE_NETWORK" || network.has(err.code) || /^(?:network error|fetch failed|timeout of \d+ms exceeded|网络请求超时)$/i.test(text))
    return "network";
  if (err.code === "SERIES_DELISTED" || err.code === "SERIES_NOT_FOUND" || gone.test(text)) return "gone";
  if ((err.code === "NOT_FOUND" && text !== "源不存在") || [404,410].includes(err.response?.status) ||
      /^(?:HTTP |Request failed with status code )(?:404|410)$/i.test(text)) return "missing";
  return "unavailable";
}
