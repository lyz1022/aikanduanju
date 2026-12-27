import axios from "axios";
import { fail } from "./errors.mjs";

const valid = n => Number.isSafeInteger(n) && n > 0;

async function readOrder(id) {
  const response = await axios.get("https://fanqienovel.com/api/reader/directory/detail", {
    params: { bookId: id }, timeout: 5000, proxy: false, maxRedirects: 0,
    maxContentLength: 8 * 1024 * 1024, responseType: "json",
  });
  return response.data?.code === 0 ? response.data.data : null;
}

// 只用公开目录核实集号。绝不从该目录补入新 ID，也不把数组下标作为缺失的集号。
function officialOrder(data, entries) {
  const total = entries.length;
  const ids = data?.allItemIds;
  const groups = data?.chapterListWithVolume;
  if (!Array.isArray(ids) || ids.length !== total || !Array.isArray(groups) ||
      !groups.every(Array.isArray)) return null;
  const chapters = groups.flat();
  if (chapters.length !== total) return null;
  const confirmed = [];
  for (const [i, row] of chapters.entries()) {
    const { id } = entries[i];
    if (!["string", "number"].includes(typeof row?.realChapterOrder)) return null;
    const order = Number(row.realChapterOrder);
    if (ids[i] !== id || row?.itemId !== id || !valid(order) || order !== i + 1 ||
        String(row.realChapterOrder) !== String(order)) return null;
    confirmed.push({ id, number: order });
  }
  return confirmed;
}

// 旧片库已有整季原号。只读独立章节表，不调用完整详情或预取播放地址。
export async function verifyArchivedOrder(id, entries, lookup = readOrder) {
  const first = entries[0]?.number;
  if (!/^[1-9]\d{9,29}$/.test(id) || !valid(first) || first < 2 ||
      !entries.every((e,i) => typeof e.id === "string" && /^[1-9]\d{9,29}$/.test(e.id) && e.number === first + i) ||
      new Set(entries.map(e => e.id)).size !== entries.length) return false;
  const data = await lookup(id);
  if (!officialOrder(data, entries)) return false;
  return data.chapterListWithVolume.flat().every((row,i) =>
    Number(/^第\s*(\d+)\s*集$/.exec(row.title)?.[1]) === entries[i].number);
}

// 无分季表时，必须从官网原始剧目（非卡片回填）和章节统计分别证明总数。
// 这一步只核实数量，不能替代分集 ID、独立序号或真实缺口的校验。
export function standaloneTotal(id, directory, page, seasons, confirmedEmpty) {
  if (confirmedEmpty !== true || !Array.isArray(seasons) || seasons.length ||
      !page || page.series_id !== id || directory.bookId !== id || directory.hasMore) return 0;
  const n = directory.rowCount, info = page.series_episode_info;
  if (!valid(n) || typeof page.episode_right_text !== "string" ||
      /^全\s*([1-9]\d*)\s*集$/.exec(page.episode_right_text.trim())?.[1] !== String(n)) return 0;
  return [page.episode_cnt, info?.episode_cnt, info?.episode_total_cnt,
    directory.chapterCount, directory.finalCount, directory.serialCount]
    .every(value => value === n || value === String(n)) ? n : 0;
}

export async function resolveEpisodeNumbers(id, directory, totals = [], lookup = readOrder, single = 0) {
  const { entries, bookId, rowCount, count } = directory;
  const counts = [count, ...totals].filter(valid);
  const total = Math.max(0, ...counts);
  const frequencies = new Map();
  for (const { number } of entries) frequencies.set(number, (frequencies.get(number) || 0) + 1);
  if (!entries.length || (bookId && bookId !== id) || new Set(entries.map(e => e.id)).size !== entries.length)
    throw fail("EPISODE_CONFLICT");
  const completeIds = rowCount === entries.length && !directory.hasMore;
  const full = completeIds && total === rowCount && counts.every(n => n === total);
  const sequential = entries.every((e,i) => e.number === i + 1);
  if (completeIds && sequential && counts.every(n => n === rowCount))
    return { ids: entries.slice(), count: total };

  // 有异常就尝试复核；能否替换编号另行判断。不能拿其他剧目、损坏的 ID 或截断的目录改号。
  const owned = completeIds && bookId === id && /^[1-9]\d{9,29}$/.test(id) &&
    entries.every(e => typeof e.id === "string" && /^[1-9]\d{9,29}$/.test(e.id));
  let verified;
  if (owned) {
    let data;
    try { data = await lookup(id); } catch { /* 下次巡检重试。 */ }
    verified = officialOrder(data, entries);
  }

  const offset = full && entries[0].number > 1 &&
    entries.every((e, i) => valid(e.number) && e.number === entries[0].number + i);
  const trusted = entries.filter(({ number }) =>
    valid(number) && frequencies.get(number) === 1 && (!total || number <= total || offset));
  const sorted = trusted.slice().sort((a,b) => a.number - b.number);
  // 总数范围内已有明确空位（例如 1…147、149…300）时，辅助目录即便从头压紧编号也不能覆盖。
  // 已完整核对的跨季连续编号同样保留。只有独立季表和网页都支持时才推翻原有的部分集号。
  const knownGap = total > rowCount && !sequential && trusted.length === rowCount &&
    (total === count || total === totals[0]);
  if (completeIds && (knownGap || offset)) {
    // 独立目录逐一确认本季章号时只标记显示依据，原始集号仍供下载和归档使用。
    return { ids:sorted, count:total, ...(offset && verified && {seasonRelative:true}) };
  }

  const seasonAndWeb = totals[0] === rowCount && totals[1] === rowCount && totals[2] === rowCount &&
    totals.filter(valid).every(n => n === rowCount);
  const singleAndWeb = !totals[0] && single === rowCount && totals[1] === rowCount && totals[2] === rowCount;
  // 目录偏大且标题全部越界时，无法排除最后仍有未发布集，继续保留原合并保护。
  const countDisputed = count > rowCount && totals[0] === rowCount &&
    totals.filter(valid).every(n => n === rowCount) &&
    entries.every(e => valid(e.number) && e.number > count);
  const conflicting = entries.some(({number},i) => valid(number) && number <= rowCount && number !== i+1);
  if (verified) {
    if (countDisputed) return { ids:verified, count, numberRepaired:true, countDisputed:true };
    if (seasonAndWeb || singleAndWeb || (full && count === total && !conflicting)) {
      return { ids:verified, count:rowCount, numberRepaired:true };
    }
  }
  // 目录不足时保持原有缺集保护。若连季表、网页与目录也冲突，不能照抄偏移后恰好落在范围内的标题。
  if (completeIds && trusted.length === rowCount && (!total ||
      (sequential && total > rowCount && counts.every(n => n === total))))
    return { ids:sorted, count:total };
  const pending = !completeIds || counts.some(n => n !== rowCount) || ((seasonAndWeb || singleAndWeb) && conflicting);
  const safe = pending ? trusted.filter(e => entries[e.number-1] === e) : sorted;
  if (!safe.length) throw fail("EPISODE_CONFLICT");
  return { ids:safe, count:total, numberConflict:true, ...(pending ? {directoryPending:true} : {}) };
}

// 仅当完全没有可信集号时，向用户提供原始列表。分集 ID 仍须属于本剧且完整、有效、唯一。
// 明确缺集、部分可核实、跨季连续编号和已核实的季表都由原路径处理。
export async function playableDirectory(id, directory, totals, lookup, single = 0) {
  try { return await resolveEpisodeNumbers(id, directory, totals, lookup, single); }
  catch (error) {
    const {bookId, entries, rowCount, count} = directory;
    if (error.code !== "EPISODE_CONFLICT" || bookId !== id || directory.hasMore ||
        !/^[1-9]\d{9,29}$/.test(id) || !entries.length || entries.length !== rowCount ||
        entries.some(e => typeof e.id !== "string" || !/^[1-9]\d{9,29}$/.test(e.id)) ||
        new Set(entries.map(e => e.id)).size !== entries.length) throw error;
    return {
      ids: entries.map((e,i) => ({id:e.id, number:i+1})),
      count: Math.max(rowCount, ...[count, ...totals].filter(valid)),
      numberConflict:true, provisional:true,
    };
  }
}
