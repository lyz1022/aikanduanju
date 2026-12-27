import { fail } from "./errors.mjs";

// 仅处理内置且有明确集号的目录，外部脚本和整剧验收来源保持自己的契约。
const numbered = new Set(["huangtao", "huangguo", "hema", "huangju", "qimao", "xifan"]);

// 七猫、西饭保留可独立更新的上游脚本。仅核对本次详情调用收到的原始编号，
// 防止旧脚本将未编号的条目按下标补号。符号字段不会进入接口响应或日志。
export const sourceOrder = Symbol("sourceOrder");
export function readSourceOrder(source, url, body) {
  const qimao = source === "qimao";
  const endpoint = qimao ? "https://api-read.qmplaylet.com/player/api/v1/playlet/info" :
    "https://xifan-api-cn.youlishipin.com/xifan/drama/getDuanjuInfo";
  if ((!qimao && source !== "xifan") || !url?.startsWith(endpoint + "?")) return;
  let data;
  try { data = JSON.parse(body); } catch { return; }
  const list = qimao ? data?.data?.play_list : data?.result?.episodeList;
  if (!Array.isArray(list)) return;
  const order = new Map();
  for (const row of list) {
    const address = qimao ? row?.video_url : row?.playUrl;
    if (typeof address !== "string" || !address.trim()) continue;
    const key = address.trim();
    const raw = qimao ? row?.sort : row?.index;
    const n = typeof raw === "number" || (typeof raw === "string" && /^\d+$/.test(raw)) ? Number(raw) : 0;
    order.set(key, !order.has(key) && Number.isSafeInteger(n) && n > 0 ? n : null);
  }
  return order;
}

export function episodeNumber(ep) {
  const n = Number(/^第\s*([1-9]\d*)\s*集$/.exec(ep?.name || "")?.[1]);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

// 只按可验证的集号形成区间，绝不按上游总数分配数组。
export function markGaps(state, numbers, end = 0, start = 1) {
  const gaps = [];
  let previous = start - 1;
  for (const n of numbers) {
    if (!Number.isSafeInteger(n) || n <= previous) return;
    if (n > previous + 1) gaps.push([previous + 1, n - 1]);
    previous = n;
  }
  if (!numbers.length) return;
  state.maxEpisode = previous;
  if (Number.isSafeInteger(end) && end > previous) gaps.push([previous + 1, end]);
  if (!gaps.length) return;
  state.totalEpisodes = Math.max(state.totalEpisodes || 0, previous);
  state.subscriptionComplete = false;
  state.gapRanges = gaps;
  state.gapLabel = "第 " + gaps.slice(0, 6).map(([a,b]) => a === b ? a : a + "–" + b).join("、") +
    " 集" + (gaps.length > 6 ? "等" : "") + "暂未提供";
}

export function checkNumberedLine(entry, id, vod, lines) {
  if (!entry.builtin || !numbered.has(entry.id)) return null;
  if (lines.length && String(vod.vod_id ?? vod.id ?? id) !== id) throw fail("EPISODE_CONFLICT");
  if (lines.length !== 1) {
    if (!lines.length && vod.vod_number_conflict) throw fail("EPISODE_CONFLICT");
    return null;
  }
  const order = vod[sourceOrder];
  const original = lines[0].episodes;
  const candidates = order ? original.filter(ep => order.get(ep.id) === episodeNumber(ep)) : original;
  const counts = new Map(), ids = new Map();
  for (const ep of candidates) {
    const n = episodeNumber(ep);
    counts.set(n, (counts.get(n) || 0) + 1);
    ids.set(ep.id, (ids.get(ep.id) || 0) + 1);
  }
  // 两个分集声称同一标识或同一编号时，不任意选择其中一条。
  const episodes = candidates.filter(ep => {
    const n = episodeNumber(ep);
    return n && counts.get(n) === 1 && ids.get(ep.id) === 1;
  }).sort((a,b) => episodeNumber(a) - episodeNumber(b));
  if (!episodes.length) { lines.length = 0; return { conflict: true }; }
  lines[0].episodes = episodes;
  return { conflict: !!vod.vod_number_conflict || episodes.length !== original.length };
}

export function verifyNumbers(state, checked, episodes, count) {
  if (!checked) return state;
  if (Number.isSafeInteger(count) && count > 0) state.declaredEpisodes = count;
  // 仅标出已公开集之间的缺口。免费集之后尚未开放的内容不推断成可补分集。
  markGaps(state, episodes.map(episodeNumber));
  if (checked.conflict) {
    state.numberConflict = true;
    state.subscriptionComplete = false;
  }
  if (state.numberConflict || state.gapRanges) state.finished = false;
  return state;
}
