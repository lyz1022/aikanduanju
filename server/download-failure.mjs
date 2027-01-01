// 仅供显示。故障类别不决定重试、降档、换源或文件操作。旧索引没有业务码，
// 只能辨认明确的历史文案；不能将上游正文、文件路径、FFmpeg 原始输出拼入提示。
const reasons = new Map();
function reason(kind, label, hint) {
  const value = Object.freeze({kind, label, hint});
  reasons.set(kind, value);
  return value;
}

const track = reason('track', '视频轨校验未通过', '无法确认画质或时长。请检查片源，持续失败时反馈剧名和集号');
const header = reason('header', '视频信息读取失败', '请检查片源能否播放，稍后重试');
const timeout = reason('timeout', '取流超时', '请检查网络连接，稍后重试');
const network = reason('network', '网络连接失败', '请检查网络和域名解析，恢复后重试');
const source = reason('source', '片源暂不可用', '请检查该集能否在线播放，片源恢复后重试');
const limited = reason('limited', '来源限制请求频率', '请等待来源恢复，避免连续重试');
const access = reason('access', '来源拒绝访问', '请核对播放权限和片源状态');
const conversion = reason('transcode', '视频转码失败', '请检查转码设置和设备支持的格式后重试');
const mux = reason('mux', '视频封装失败', '请检查片源完整性和存储状态后重试');
const content = reason('content', '视频数据不完整', '请核对片源后重试');
const space = reason('space', '可用空间不足', '请检查媒体库和转码临时空间，释放空间后重试');
const permission = reason('permission', '文件写入受限', '请核对存储目录权限和挂载状态');
const storage = reason('storage', '存储读写失败', '请检查磁盘和挂载目录后重试');
const protection = reason('protected', '文件保护已拦截', '请在文件管理中核对原片状态和分集顺序');
const auth = reason('authorization', '下载授权或原片状态有变化', '请核对任务授权和原片信息');
const changed = reason('changed', '平台文件已再次变化', '请重新检查本季片源');
const same = reason('same', '平台视频和本地原片内容相同', '无需换片');
const quality = reason('quality', '分辨率没有提升', '已保留原片，请重新检查画质');
const audio = reason('audio', '音轨或字幕校验未通过', '已保留原片，请重新检查片源');
const duration = reason('duration', '新版分集时长不符', '已保留原片，请重新检查片源');
const validation = reason('validation', '新视频校验未通过', '请核对音轨和画质后重试');
const unknown = reason('unknown', '下载未完成', '请查看分集状态，确认后重试');
const message = failure => failure.label+'，'+failure.hint;
const saved = new Map([...reasons.values()].map(v => [message(v), v]));
export const knownFailure = kind => reasons.get(kind);

export function downloadFailure(error) {
  const text = (typeof error==='string' ? error : String(error?.message || '')).slice(0,300);
  const code = error?.code;
  const status = error?.response?.status ?? Number(/^HTTP_([45]\d\d)$/.exec(code)?.[1]);
  if (saved.has(text)) return saved.get(text);
  if (['ENOSPC','EDQUOT'].includes(code) || /^(?:ENOSPC\b|EDQUOT\b|可用空间不足|媒体库空间不足|转码临时空间不足)|no space left on device|disk quota exceeded/i.test(text)) return space;
  if (['EACCES','EPERM','EROFS'].includes(code) || /^(?:EACCES|EPERM|EROFS)\b|permission denied|read-only file system/i.test(text)) return permission;
  if (['EIO','ESTALE','ENODEV'].includes(code) || /^(?:EIO\b|ESTALE\b|ENODEV\b|分集写入|下载文件长度不匹配)|input\/output error/i.test(text)) return storage;
  if (/^(?:未能核实分集视频轨|分集视频轨在选档后发生变化|未取得可核实的下载画质|火龙正片轨道)/.test(text)) return track;
  if (/^(?:平台文件已再次变化|候选(?:视频|画质)已变化|分集内容已变化)/.test(text)) return changed;
  if (/^平台视频和本地原片内容相同/.test(text)) return same;
  if (/^(?:新视频分辨率没有提升|新版分集的分辨率不足)/.test(text)) return quality;
  if (/^(?:音轨或字幕发生变化|新版分集的音轨)/.test(text)) return audio;
  if (/^新版分集与本次平台时长不符/.test(text)) return duration;
  if (/^新视频校验未通过/.test(text)) return validation;
  if (/^(?:已有同名文件|原分集|原片|文件或目录已变化|请先.*核对分集顺序|分集被改动)/.test(text)) return protection;
  if (code==='UNAUTHORIZED' || /授权已|授权变|撤销授权|版本下载授权/.test(text)) return auth;
  if (code==='PROTECTED'||code==='EEXIST') return protection;
  if (code==='RATE_LIMITED'||code==='UPSTREAM_COOLDOWN'||status===429||/限流|冷却|HTTP 429\b/.test(text)) return limited;
  if (code==='RESTRICTED'||[401,403].includes(status)||/HTTP (401|403)\b/.test(text)) return access;
  if ([code,error?.cause?.code].some(c=>['ETIMEDOUT','ECONNABORTED','TIMEOUT','UND_ERR_CONNECT_TIMEOUT','UND_ERR_HEADERS_TIMEOUT'].includes(c)) ||
      error?.name==='TimeoutError'||/^(?:ETIMEDOUT\b|ECONNABORTED\b|TIMEOUT\b|(?:取流|分块读取|请求|连接|解析播放地址)超时)|\b(?:ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT)\b|connection timed out/i.test(text)) return timeout;
  if (['ROUTE_DNS','ROUTE_CONNECT','ROUTE_TLS','EPISODE_NETWORK','HTTP_0'].includes(code) ||
      [code,error?.cause?.code].some(c=>['ECONNRESET','ENOTFOUND','ECONNREFUSED','EAI_AGAIN','ENETUNREACH','EHOSTUNREACH'].includes(c)) ||
      /^(?:网络请求失败|fetch failed)|\b(?:getaddrinfo|socket hang up|ECONNRESET|ENOTFOUND|ECONNREFUSED|ENETUNREACH|EAI_AGAIN)\b|connection reset by peer/i.test(text)) return network;
  if (error?.transcoding||error?.encoderFailure||/^(?:转码|缺少原始视频帧率|当前环境无法转换|视频暂时无法转换|未找到 ffmpeg|无法启动 ffmpeg|ffmpeg 启动失败)|opening encoder/i.test(text)) return conversion;
  if (/^ffmpeg 处理失败/i.test(text)) return mux;
  if (/^(?:首块不是 MP4|分块长度不一致|VVC 视频分块|媒体分块|下载内容不是 MP4|无法确认分集长度)/.test(text)) return content;
  if (['UPSTREAM','UPSTREAM_ERROR','UPSTREAM_EMPTY','NO_URL','NOT_FOUND','EMPTY','MISSING_EPISODE',
       'ROUTE_CATALOG','ROUTE_PLAYBACK','ROUTE_CDN','ROUTE_MANIFEST','ROUTE_SEGMENT'].includes(code)||status>=400||
      /^(?:源没有返回播放地址|上游没有返回分集长度|高清源未返回|高清源暂不可用|内容源暂不可用|内容源异常|该源返回的地址|下载结果为空|没有可用|HTTP [45]\d\d|无法续传媒体分块)/.test(text)) return source;
  return unknown;
}

export function failureFields(error) {
  const failure = downloadFailure(error);
  return {failure, error:message(failure)};
}

// 选档时同一最高档可能有多个地址。仅在原因一致时具体归类。
export function headerFailure(causes) {
  return message(causes.size===1 && !causes.has(unknown) ? [...causes][0] : header);
}
