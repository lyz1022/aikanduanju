import { PROBE_INTERVAL_MS, ProbeRotation, retryDelay, probeHongguo } from "./stream-probes.mjs";

// 播放通道监控：定时用「真实取流 + 首块 ftyp 校验」做深探针，状态翻转时告警。
// 与 provider 的熔断器互补：熔断器按请求失败自愈（只在有人看的时候生效），
// 监控负责「没人访问时也能发现通道失效」，并区分「主通道挂了但回落通道还在」（degraded）。

const ALERT_KEEP = 50;
const WEBHOOK_TIMEOUT = 8000;
const PROBE_TTL = 30 * 60 * 1000;

export function createMonitor({
  provider,
  catalog,
  sourceHealth,
  intervalMs = PROBE_INTERVAL_MS,
  threshold = 3,
  webhookUrl = "",
  version = "",
  log = console,
  fetchImpl = globalThis.fetch,
} = {}) {
  const state = {
    status: "unknown", // unknown | ok | degraded | down
    channel: "", // official（高清多档） | web（官网明文 360P） | app（App 明文通道）
    reason: "",
    fails: 0,
    checks: 0,
    okChecks: 0,
    lastCheckAt: 0,
    lastOkAt: 0,
    lastError: "",
    lastMs: 0,
    probe: null,
    alerts: [],
    webhook: { configured: Boolean(webhookUrl), lastOkAt: 0, lastError: "" },
  };
  const rotation = new ProbeRotation();
  let enabled = false, timer = null, running = null;
  let generation = 0, retryRounds = 0;

  function snapshot() {
    return {
      enabled: true,
      status: state.status,
      channel: state.channel,
      reason: state.reason,
      fails: state.fails,
      threshold,
      checks: state.checks,
      okChecks: state.okChecks,
      intervalMs,
      lastCheckAt: state.lastCheckAt,
      lastOkAt: state.lastOkAt,
      lastError: state.lastError,
      lastMs: state.lastMs,
      probe: state.probe ? { vid: state.probe.vid, title: state.probe.title, at: state.probe.at } : null,
      webhook: { ...state.webhook },
      alerts: state.alerts.slice(0, 10),
    };
  }

  async function notify(alert) {
    if (!webhookUrl || typeof fetchImpl !== "function") return;
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), WEBHOOK_TIMEOUT) : null;
    if (timer && timer.unref) timer.unref();
    const payload = {
      event: "playback_alert",
      level: alert.level,
      status: alert.status,
      channel: alert.channel,
      message: alert.message,
      at: new Date(alert.at).toISOString(),
      version,
      text: "[hongguo-web " + (version || "?") + "] " + alert.message,
    };
    try {
      const res = await fetchImpl(webhookUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
        signal: controller ? controller.signal : undefined,
      });
      if (!res || !res.ok) throw new Error("webhook HTTP " + (res && res.status));
      state.webhook.lastOkAt = Date.now();
      state.webhook.lastError = "";
    } catch (error) {
      state.webhook.lastError = String((error && error.message) || error).slice(0, 200);
      log.error(JSON.stringify({ event: "alert_webhook_failed", message: state.webhook.lastError }));
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  function pushAlert(level, message) {
    const alert = { at: Date.now(), level, status: state.status, channel: state.channel, message };
    state.alerts.unshift(alert);
    if (state.alerts.length > ALERT_KEEP) state.alerts.length = ALERT_KEEP;
    log.error(JSON.stringify({ event: "playback_alert", level, status: alert.status, channel: alert.channel, message }));
    Promise.resolve()
      .then(() => notify(alert))
      .catch(() => {});
    return alert;
  }

  // 只在状态真正翻转时告警，避免每轮探针都刷屏。
  function setStatus(next, reason) {
    const prev = state.status;
    state.reason = reason || "";
    if (prev === next) return;
    state.status = next;
    if (next === "down") pushAlert("error", "红果播放通道不可用：" + (reason || "取流失败"));
    else if (next === "degraded") pushAlert("warn", "红果官网播放通道异常，已回落到备用通道（" + (reason || "web 通道不可用") + "）");
    else if (next === "ok" && (prev === "down" || prev === "degraded")) pushAlert("recover", "红果播放通道已恢复（" + (state.channel || "web") + "）");
  }

  async function run(token) {
    const started = Date.now();
    const sample = sourceHealth?.sample("hongguo", "stream");
    const recovering = sourceHealth?.streamOpen?.("hongguo") ?? (state.status === "down");
    state.checks += 1;
    state.lastCheckAt = started;
    const result = await probeHongguo({
      rotation, recovering, active:() => token === generation,
      cached:state.probe && started - state.probe.at < PROBE_TTL ? state.probe : null,
      home:() => catalog.home("hongguo", 1),
      detail:id => catalog.detail("hongguo", id, {metadataOnly:true}),
      stream:vid => provider.stream(vid, {fresh:true, track:true}),
    });
    if (token !== generation) return snapshot();
    state.lastMs = Date.now() - started;
    if (result.ok) {
      retryRounds = 0;
      state.probe = result.probe;
      state.lastOkAt = Date.now();
      state.lastError = "";
      state.fails = 0;
      state.okChecks += 1;
      // 官方通道回落到兼容通道仍算可用。
      state.channel = result.channel || "web";
      sample?.success(result.channel);
      const degraded = state.channel !== "official";
      setStatus(
        degraded ? "degraded" : "ok",
        degraded ? "官方高清通道不可用，已回落到 360P 兼容通道" : ""
      );
      return snapshot();
    }
    retryRounds++;
    state.probe = null;
    if (result.failures) {
      sample?.failure(result.error, result.failures);
      state.fails += result.failures;
      state.lastError = recovering ? "取流复检未通过" : "三部不同短剧均未通过取流验证";
      if (recovering || state.fails >= threshold) setStatus("down", state.lastError);
    } else {
      state.lastError = "可核验样本不足，稍后复检";
    }
    return snapshot();
  }

  function schedule(delay) {
    sourceHealth?.scheduled("hongguo", Date.now() + delay);
    timer = setTimeout(() => { checkNow().catch(() => {}); }, delay);
    timer.unref?.();
  }

  // 手动和定时检测共享同一轮。只有本轮结束后才排下一次，停止后旧结果不得重新挂定时器。
  function checkNow() {
    if (running) return running;
    const token = generation;
    clearTimeout(timer);
    running = run(token).finally(() => {
      if (token !== generation) return;
      running = null;
      if (enabled) schedule(retryRounds ? retryDelay(retryRounds) : intervalMs);
    });
    return running;
  }

  function start({ initialDelayMs = 20000 } = {}) {
    if (enabled) return snapshot();
    enabled = true;
    if (!running) schedule(initialDelayMs > 0 ? Math.min(initialDelayMs, intervalMs) : intervalMs);
    return snapshot();
  }

  function stop() {
    generation++;
    enabled = false;
    clearTimeout(timer);
    timer = running = null;
    sourceHealth?.scheduled("hongguo", null);
  }

  return { start, stop, checkNow, snapshot };
}
