import { isArchivedSource } from "./source-archive.mjs";
import { fail } from "./errors.mjs";

// 同一季可有多条下载记录，但只维护一份清单。资料重试不占用视频队列。
const interval = 6 * 60 * 60 * 1000;
const offsets = [1, 10, 60].map(m => m * 60000);
const labels = {
  archive: "分季 JSON 档案", seriesPoster: "整剧海报", seasonPoster: "分季海报",
  tvshowNfo: "整剧 NFO", seasonNfo: "分季 NFO", fanart: "背景图",
};
const conflictMessage = "档案与应用记录不符，已保留原文件";
function startupConflict(t) {
  const s = t.mediaStatus, r = t.archiveRecord;
  return t.status === "done" && !s?.manual && ["pending","failed"].includes(s?.state) &&
    s.message === conflictMessage && Array.isArray(s.missing) && s.missing.length === 1 &&
    s.missing[0] === labels.archive && r?.path && /^[a-f0-9]{64}$/.test(r.digest) &&
    Number.isSafeInteger(r.bytes) && r.bytes > 0;
}
// 仅核实已下载完成、本任务未持有档案、只欠 JSON 的旧记录。仅在季锁中确认可转移的旧登记。
function startupRegistration(t) {
  const s=t.mediaStatus;
  return t.status==='done'&&!t.archiveRecord&&s?.state==='failed'&&!s.manual&&s.message===''&&
    s.missing?.length===1&&s.missing[0]===labels.archive;
}
const needsReview=t=>startupConflict(t)||startupRegistration(t);
const eligible = t => !isArchivedSource(t.source) && t.library && !t.mergeOnly && !t.recovered && t.source !== "archive" &&
  (t.merged?.status === "done" || t.episodes.some(e => e.status === "done" && !e.superseded && (e.file || e.inMerged)));

export function mediaMaintenance({tasks, keyFor, locked, inspect, repair, rebind, save, log, now = Date.now}) {
  let timer, startupWake, running;
  // 启动加载时只索引已登记的明确冲突。普通历史不逐季访问磁盘。
  const startup = new Map();
  const set = (owners, status) => {
    for (const t of owners) if (eligible(t)) t.mediaStatus = status;
  };
  function restore(t) {
    if (!eligible(t)) return;
    // 旧记录首次维护也给足六小时，不在升级启动阶段集中改写媒体库。
    t.mediaCheckAt ??= now() + interval;
    if (rebind && needsReview(t)) startup.set(keyFor(t),t);
    if (t.mediaStatus?.state === "processing") {
      t.mediaStatus = {...t.mediaStatus, state:"pending", nextRetryAt:now(), message:"上次整理中断"};
    }
  }
  function begin(owners) {
    set(owners, {state:"processing", attempts:0, missing:[], nextRetryAt:0, message:""});
  }
  async function check(owners) {
    try { return await inspect(owners); }
    catch { return {missing:["archive"], archive:"error"}; }
  }
  function finishWithResult(owners,attempts,since,{missing,archive}) {
    const at = now();
    const state = !missing.length ? "complete" : attempts >= offsets.length ? "failed" : "pending";
    const firstFailureAt = missing.length ? since || at : 0;
    const message = archive === "conflict" ? conflictMessage :
      archive === "error" ? "无法核验媒体目录或档案" :
      archive === "stale" ? "分季档案已存在，资料与当前记录有差异" : "";
    // 实际补档会改变处理日期，定时巡检发现资料齐全时保留原日期。
    for (const t of owners) {
      const before = t.mediaStatus?.state;
      if (eligible(t) && (before === "processing" ||
          (state === "complete" && (before === "pending" || before === "failed")))) t.mediaProcessedAt = at;
    }
    set(owners, {state, attempts, firstFailureAt, checkedAt:at,
      missing:missing.map(k => labels[k] || k), message,
      nextRetryAt:state === "pending" ? firstFailureAt + offsets[attempts] : 0});
  }
  async function finish(owners,attempts=0,since=0,result){
    finishWithResult(owners,attempts,since,result||await check(owners));
  }
  function due(t) {
    if (!eligible(t)) return false;
    const s = t.mediaStatus;
    if (!s) return t.mediaCheckAt <= now();
    if (s.state === "pending") return s.nextRetryAt <= now();
    if (s.state === "failed") return s.firstFailureAt + interval <= now();
    return s.state !== "processing" && s.checkedAt + interval <= now();
  }
  async function tryRebind(t,owners,commit) {
    const restored = await rebind(owners);
    if (!restored) return false;
    const previous = owners.map(t=>[t,t.mediaStatus,t.mediaProcessedAt]);
    let rolledBack = false;
    const rollback = () => {
      if (rolledBack) return;
      rolledBack = true;
      restored.rollback();
      for (const [owner,status,processedAt] of previous) {
        owner.mediaStatus=status;
        owner.mediaProcessedAt=processedAt;
      }
    };
    try {
      // apply、状态更新、开始严格提交之间必须没有 await；持久层先同步回滚再拒绝 Promise。
      if (!restored.apply()) return true;
      finishWithResult(owners,0,0,restored.result);
      await commit(rollback);
    } catch (error) { rollback(); throw error; }
    log(JSON.stringify({event:"media_archive_identity_rebound",taskId:t.id}));
    return true;
  }
  async function scan(priorityOnly) {
    for (const [key,t] of startup) {
      if (tasks.get(t.id)!==t || !eligible(t) || !needsReview(t) || (!priorityOnly && due(t))) {
        startup.delete(key);
        continue; // 到期的普通巡检在下面照常处理。
      }
      try {
        await locked(t.source,t.seriesId,async ({tasks:owners,save:commit}) => {
          startup.delete(key);
          if (!owners.includes(t) || !eligible(t) || !needsReview(t) || owners.some(o=>!["done","failed"].includes(o.status))) return;
          if(startupRegistration(t)&&!owners.some(o=>o.status==='failed'&&o.archiveRecord&&o.archiveList&&!eligible(o)))return;
          // 终态失败历史必须由严格认领逐集证明已补齐；不修改原失败状态。
          // 非到期的快速核验只能尝试严格认领；即使失败也不重新计时、不补档。
          await tryRebind(t,owners,commit);
        },{skipClean:true});
      } catch (err) {
        // 未取得锁则保留到下一轮；真正不匹配或非忙错误留给原定巡检。
        if (err.code!=="BUSY") {
          startup.delete(key);
          log(JSON.stringify({event:"media_check_deferred",taskId:t.id}));
        }
      }
    }
    if (priorityOnly) return;
    const groups = new Map();
    for (const t of tasks.values()) if (due(t)) groups.set(keyFor(t),t);
    let changed = false;
    for (const t of groups.values()) {
      try {
        await locked(t.source,t.seriesId,async ({tasks:owners,save:commit,skipCleanup}) => {
          if (!owners.includes(t) || !due(t)) return;
          const prev = t.mediaStatus;
          const retry = prev?.state === "pending" && !prev.manual;
          const attempts = retry ? prev.attempts + 1 : 0;
          const result = await check(owners);
          if(rebind&&result.archive==='conflict'&&result.missing.length===1&&result.missing[0]==='archive'){
            skipCleanup?.();
            if (await tryRebind(t,owners,commit)) return;
          }
          if (result.missing.length && !["conflict","error"].includes(result.archive)) {
            begin(owners);
            try { await repair(owners,result); }
            catch { log(JSON.stringify({event:"media_repair_deferred", taskId:t.id})); }
            await finish(owners, attempts, retry && prev.firstFailureAt);
            // 新清单的文件身份要先保存，防止服务中途重启后误判为手工修改。
            await save();
            changed = false;
          } else {
            await finish(owners, attempts, retry && prev.firstFailureAt, result);
            changed = true;
          }
        });
      } catch (err) {
        // 播放、下载或整理占用时留到下一轮，不消耗重试次数。
        if (err.code !== "BUSY") log(JSON.stringify({event:"media_check_deferred", taskId:t.id}));
      }
    }
    if (changed) await save();
  }
  function tick(priorityOnly = false) {
    if (!running) running = scan(priorityOnly).finally(() => { running = null; });
    return running;
  }
  const wake = (priorityOnly = false) => tick(priorityOnly).catch(() => log(JSON.stringify({event:"media_maintenance_error"})));
  return {
    restore, begin, finish, tick,
    async retry(t) {
      await locked(t.source,t.seriesId,async ({tasks:owners,save}) => {
        if (!owners.includes(t) || !eligible(t) || !["pending","failed"].includes(t.mediaStatus?.state) || t.mediaStatus.manual)
          throw fail("BAD_INPUT","本季当前无需重试资料");
        set(owners,{...t.mediaStatus, state:"pending", manual:true, attempts:0, nextRetryAt:now()});
        await save();
      });
      setImmediate(wake);
      return {ok:true};
    },
    start() {
      if (timer) return;
      timer = setInterval(wake,15000).unref();
      if (startup.size) startupWake = setImmediate(() => wake(true));
    },
    busy:()=>!!running,
    stop() { clearImmediate(startupWake); clearInterval(timer); timer = null; },
  };
}
