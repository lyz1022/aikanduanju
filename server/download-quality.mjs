import { setTimeout as delay } from "node:timers/promises";
import { downloadFailure, headerFailure, knownFailure } from "./download-failure.mjs";
import { fail } from "./errors.mjs";

const shortSide = v => Math.min(v.width, v.height);
const pixels = v => v.width * v.height;
const ceiling = quality => /^\d{3,4}p$/.test(quality) ? Number(quality.slice(0,-1)) : Infinity;
const declared = t => Math.max(t.height, Math.min(t.pixelWidth, t.pixelHeight) || 0);
const direct = v => v.codec !== "vvc";
const denied = err => ["PROTECTED","UNAUTHORIZED","RATE_LIMITED","CENC_UNSUPPORTED","OFFICIAL_ABORTED"].includes(err?.code) ||
  err?.name === "AbortError" || [401,403,429].includes(err?.response?.status) ||
  /\b(401|403|429)\b|冷却|限流/.test(err?.message);

// 只供下载使用。在线菜单仍用自己的单通道缓存和兼容档，不能被补查结果覆盖。
export function needsReview(tiers, quality, measured) {
  const requested = ceiling(quality);
  if (requested !== Infinity)
    return measured ? shortSide(measured) < requested :
      !tiers.some(t => t.height === requested && ["h264","hevc"].includes(t.codec));
  if (measured && shortSide(measured) < 1080) return true;
  return new Set(tiers.map(t => t.key)).size < 2 ||
    !tiers.some(t => Math.min(t.pixelWidth, t.pixelHeight) >= 1080 && t.size > 0 &&
      ["h264","hevc"].includes(t.codec) && t.fps > 0 && t.bitrate > 0);
}

// 一份原始清单只做一轮补查；并发下载复用结果，冷却、撤销或失效后不再开请求。
export function createListingReview({ interval = 900, budget = 6500 } = {}) {
  const reviews = new WeakMap();
  let next = 0;
  return function review(primary, routes, { active, complete, signal }) {
    if (reviews.has(primary)) return reviews.get(primary);
    const pending = (async () => {
      const extra = [];
      const duration = Number(primary.video_duration);
      if (!(duration > 0 && Number.isFinite(duration))) return extra;
      const timeout = AbortSignal.timeout(budget);
      const stop = signal ? AbortSignal.any([timeout, signal]) : timeout;
      for (const query of routes.slice(0, 2)) {
        try {
          if (!active() || stop.aborted) break;
          while (next > performance.now())
            await delay(Math.ceil(next - performance.now()), undefined, { signal: stop });
          if (!active() || stop.aborted) break;
          next = performance.now() + interval;
          const row = await query(stop);
          if (stop.aborted || !active()) break;
          if (!(Math.abs(Number(row?.video_duration) - duration) < 1)) continue;
          extra.push(row);
          if (complete(extra)) break;
        } catch (error) {
          if (stop.aborted || denied(error) || /空响应/.test(error?.message)) break;
        }
      }
      return extra;
    })();
    reviews.set(primary, pending);
    const forget = () => { if (reviews.get(primary) === pending) reviews.delete(primary); };
    pending.then(rows => { if (signal?.aborted || !rows.length) forget(); }, forget);
    return pending;
  };
}

// 同档不同编码不能直接比较码率。先比较真实画幅和帧率，画幅和帧率相同时
// 优先原样保存，再在同编码内比较纯视频轨码率。不同直存编码保持来源先后顺序。
export function bestVideo(entries) {
  const byCodec = new Map();
  const quality = (a,b) => shortSide(a) - shortSide(b) || pixels(a) - pixels(b) ||
    Math.round(a.fps) - Math.round(b.fps) || Number(direct(a)) - Number(direct(b));
  for (const entry of entries) {
    const v = entry.video, prior = byCodec.get(v.codec)?.video;
    if (!prior || (quality(v, prior) || v.bitrate - prior.bitrate) > 0) byCodec.set(v.codec, entry);
  }
  return [...byCodec.values()].reduce((a,b) => !a || quality(b.video, a.video) > 0 ? b : a, null);
}

export function matchesVariant(expected, video, size) {
  return !!expected && !!video && size === expected.size &&
    ["width", "height", "codec", "fps", "bitrate"].every(k => expected[k] === video[k]);
}

// 重新使用正常取流准备好的 MP4 头。候选活动期间地址只在内存里，绝不放进任务或返回接口。
export async function selectDownload({ list, inspect, canConvert, signal, check, quality = "auto", variant, current }) {
  const checked = new Set(), verified = [];
  const limit = ceiling(quality);
  let winner = null, unavailable = false, unverified = 0;
  const causes = new Set();
  async function read(t) {
    let cause = knownFailure("track");
    try {
      const row = await inspect(t);
      if (row?.video && Number.isSafeInteger(row.prepared?.total) && row.prepared.total > 0) return row;
      if (!row?.prepared) cause = knownFailure("header");
    } catch (error) {
      signal?.throwIfAborted();
      if (denied(error)) throw error;
      cause = downloadFailure(error);
    }
    // 备用源异常仍可尝试同档。不能因高档核验失败直接采用更低档。
    if (t.height > unverified) causes.clear();
    if (t.height >= unverified) causes.add(cause);
    unverified = Math.max(unverified, t.height);
    return null;
  }
  async function visit(candidates) {
    const order = candidates.filter(t => t.height <= limit)
      .sort((a,b) => declared(b) - declared(a));
    for (const t of order) {
      signal?.throwIfAborted();
      if (checked.has(t.url)) continue;
      if (checked.size >= 8) break;
      // 通常只读最高档一个文件头。同档都要比较；标称 1080 实为 720 时继续看 720。
      if (!variant && ((winner && declared(t) < shortSide(winner.video)) ||
          (current && declared(t) < shortSide(current)))) break;
      if (variant && declared(t) < shortSide(variant)) continue;
      check?.();
      checked.add(t.url);
      const row = await read(t);
      signal?.throwIfAborted();
      if (!row) continue;
      const { video, prepared, stream } = row;
      if (video.codec === "vvc" && !await canConvert(prepared.total)) {
        unavailable = true;
        continue;
      }
      if (variant && !matchesVariant(variant, video, prepared.total)) continue;
      const info = { key:t.key, height:shortSide(video), size:prepared.total,
        codec:video.codec, bitrate:video.bitrate, video };
      verified.push(info);
      if (current) continue;
      const candidate = { tier:t, video, stream, prepared };
      winner = winner ? bestVideo([winner,candidate]) : candidate;
    }
  }
  const primary = await list(false);
  await visit(primary);
  // 纸面档位齐全但分辨率虚高，或待确认的版本只来自补查通道。
  const best = winner?.video || bestVideo(verified)?.video;
  if (variant ? !winner : !best || unverified > shortSide(best) || needsReview(primary, quality, best))
    await visit(await list(true));
  signal?.throwIfAborted();
  check?.();
  if (variant && !winner) throw fail("PROTECTED", "候选视频已变化，请重新检查画质");
  if (!variant && unverified && !verified.some(v => v.height >= unverified))
    throw fail("DOWNLOAD", headerFailure(causes));
  if (!verified.length && !current) throw fail("DOWNLOAD", unavailable ?
    "当前环境无法转换此档视频，请检查转码条件" : "未取得可核实的下载画质，请稍后重试");
  return { winner, tiers:verified };
}
