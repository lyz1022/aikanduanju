// 只用于主动取流抽检。下载任务和日常浏览仍走各自的重试策略。
export const PROBE_INTERVAL_MS = 60 * 60_000;
const retrySteps = [1, 5, 15, 30];
export function retryDelay(failures) {
  return failures > retrySteps.length ? PROBE_INTERVAL_MS : retrySteps[failures - 1] * 60_000;
}

const excluded = new Set(["NOT_FOUND", "MISSING_EPISODE", "EPISODE_CONFLICT", "EPISODE_PERMISSION",
  "RESTRICTED", "HTTP_404", "HTTP_410", "BAD_INPUT", "BUSY", "PROTECTED", "UPSTREAM_COOLDOWN"]);
export function unavailableSample(error) {
  return excluded.has(error?.code);
}

// 用剧号轮换，目录即使重新排序也不会总选同一部。只保留近期剧号，不保存播放地址。
export class ProbeRotation {
  recent = [];

  candidates(items) {
    const unique = new Map();
    for (const item of items) {
      const id = String(item?.id ?? "").trim();
      if (id && !unique.has(id)) unique.set(id, item);
    }
    // 先选没测过的剧，再选最早测过的剧。额外留三个候选跳过未公开或下架的剧。
    return [...unique].sort(([a], [b]) => this.recent.indexOf(a) - this.recent.indexOf(b))
      .slice(0, 6).map(([, item]) => item);
  }

  mark(id) {
    const key = String(id).trim();
    this.recent = this.recent.filter(v => v !== key);
    this.recent.push(key);
    if (this.recent.length > 64) this.recent.shift();
  }
}

// 红果的定时抽检和手动深检共用同一个首块判据。只在确实需要换样时才取下一部的详情。
export async function probeHongguo({home, detail, stream, rotation, cached, recovering, active}) {
  async function* candidates() {
    if (cached && !recovering) yield cached;
    if (!active()) return;
    let page;
    try { page = await home(); }
    catch { return; } // 目录异常已有独立记录。
    if (!Array.isArray(page?.items)) return;
    for (const item of rotation.candidates(page.items.filter(v => v?.playable !== false))) {
      if (!active()) return;
      const id = String(item.id).trim();
      if (id === cached?.id && !recovering) continue;
      rotation.mark(id);
      let data;
      try { data = await detail(id); }
      catch { continue; }
      const episode = data?.episodes?.[0] || data?.lines?.[0]?.episodes?.[0];
      const vid = String(episode?.id ?? "").trim();
      if (!vid || episode.playable === false || data.playable === false ||
          (data.id != null && String(data.id) !== id)) continue;
      yield {id, vid, title:data.title || item.title || "", at:Date.now()};
    }
  }

  const limit = recovering ? 1 : 3, tried = new Set();
  let failures = 0, error;
  for await (const probe of candidates()) {
    if (!active()) break;
    if (tried.has(probe.vid)) continue;
    tried.add(probe.vid);
    try {
      const media = await stream(probe.vid);
      if (!active()) break;
      const end = media.total > 0 ? Math.min(15, media.total - 1) : 15;
      const chunk = await media.chunk(0, end);
      if (chunk.length >= 8 && Buffer.from(chunk).subarray(4, 8).toString("ascii") === "ftyp")
        return {ok:true, probe, channel:media.channel, bytes:chunk.length, total:media.total};
      error = undefined;
    } catch (err) {
      if (unavailableSample(err)) {
        if (tried.size === limit) break;
        continue;
      }
      error = err;
    }
    failures++;
    if (tried.size === limit) break;
  }
  return {ok:false, failures:failures === limit ? failures : 0, error};
}
