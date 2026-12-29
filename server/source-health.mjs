import {randomUUID} from "node:crypto";
import {DatabaseSync} from "node:sqlite";
import {acquire, createBreaker, reportOk, reportReject} from "./breaker.mjs";

// 只登记现有适配器支持的检查，不根据来源名称猜测能力。没有观测时四段都为未知。
const capabilities = {
  hongguo: { check:"header", autoRoute:false, poster:null },
  haokan: { check:"catalog", autoRoute:false, poster:null },
  hema: { check:"catalog", autoRoute:false, poster:null },
  huangguo: { check:"catalog", autoRoute:true, poster:"capture" },
  huangtao: { check:"catalog", autoRoute:true, poster:"capture" },
  huangju: { check:"catalog", autoRoute:false, poster:null },
  huolong: { check:"catalog", autoRoute:false, poster:null },
  qimao: { check:"catalog", autoRoute:false, poster:null },
  xifan: { check:"catalog", autoRoute:false, poster:null },
};
const phases = ["catalog", "poster", "stream", "disk"];
const routes = new Map([["official","官方高清"], ["web","官网兼容"], ["app","应用兼容"],
  ["primary","内置主站"], ["backup","已验证备用线路"]]);
const minute = () => Math.floor(Date.now() / 60000);
const diskErrors = new Set(["EACCES","EDQUOT","EIO","ENOSPC","EPERM","EROFS"]);
const timeouts = new Set(["TIMEOUT","ETIMEDOUT","ECONNABORTED","UND_ERR_CONNECT_TIMEOUT","UND_ERR_HEADERS_TIMEOUT"]);
const networkErrors = new Set([...timeouts,"ECONNREFUSED","ECONNRESET","ENOTFOUND","EAI_AGAIN","ROUTE_LOOKUP",
  "EPISODE_NETWORK","UPSTREAM","UPSTREAM_EMPTY","UPSTREAM_ERROR","HTTP_0","HTTP_403","HTTP_429",
  "RATE_LIMITED","CATALOG_UNAVAILABLE","INVALID_RESPONSE"]);
const unavailable = new Set(["UPSTREAM_COOLDOWN","RESTRICTED","NOT_FOUND","MISSING_EPISODE","BUSY","PROTECTED","BAD_INPUT"]);
function upstream(error) {
  return networkErrors.has(error?.code) || /^HTTP_5\d\d$/.test(error?.code);
}

// 仅保存固定故障码。第三方源的 message、URL、请求头、文件路径都不进入统计、日志和事件。
const reasons = new Map([
  ["space","空间不足"], ["write","写入失败"], ["timeout","请求超时"], ["limited","上游限流"],
  ["denied","上游拒绝"], ["poster","海报获取失败"], ["catalog","目录读取失败"], ["stream","取流校验失败"],
  ["poster_size","海报文件或尺寸过大"], ["poster_format","海报格式不兼容或内容损坏"],
  ["poster_missing","官网未提供对应海报"], ["poster_network","海报服务器连接失败"],
]);
const posterReasons = new Map([
  ["TOO_BIG","poster_size"], ["CODEC_UNSUPPORTED","poster_format"],
  ["NOT_FOUND","poster_missing"], ["SOURCE_LOAD","poster_network"],
]);
function reason(error, phase) {
  const code = error?.code;
  if (phase === "disk") return code === "ENOSPC" || code === "EDQUOT" ? "space" : "write";
  if (timeouts.has(code)) return "timeout";
  if (code === "HTTP_429" || code === "RATE_LIMITED") return "limited";
  if (code === "HTTP_403") return "denied";
  if (phase === "poster" && posterReasons.has(code)) return posterReasons.get(code);
  return phase;
}

function describe(stage, persisted) {
  let samples = persisted?.samples || 0, good = persisted?.good || 0;
  const end = minute();
  for (const [at, counts] of stage.minutes) {
    if (at <= end - 1440 || at > end) continue;
    samples += counts.total;
    good += counts.good;
  }
  return {
    status: samples ? stage.status : "unknown",
    samples,
    successRate: samples ? Math.round(1000 * good / samples) / 10 : null,
    lastSuccessAt: stage.lastSuccessAt || null,
    lastFailureAt: stage.lastFailureAt || null,
    lastFailure: reasons.get(stage.lastFailure) || null,
  };
}

function prepare(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS source_health_minutes (
      source TEXT, phase TEXT, minute INTEGER, total INTEGER, good INTEGER, PRIMARY KEY(source,phase,minute)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS source_health_state (
      source TEXT, phase TEXT, status TEXT, success_at INTEGER, failure_at INTEGER, reason TEXT,
      fails INTEGER, open_until INTEGER, cooldown INTEGER, incident TEXT, PRIMARY KEY(source,phase)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS source_health_events (
      seq INTEGER PRIMARY KEY, type TEXT, source TEXT, phase TEXT, incident TEXT, at INTEGER, UNIQUE(incident,type)
    );
  `);
  return {
    restore:db.prepare("SELECT * FROM source_health_state"),
    totals:db.prepare(`SELECT phase, SUM(total) samples, SUM(good) good FROM source_health_minutes
      WHERE source=? AND minute>? AND minute<=? GROUP BY phase`),
    minutes:db.prepare(`INSERT INTO source_health_minutes VALUES(?,?,?,?,?)
      ON CONFLICT(source,phase,minute) DO UPDATE SET total=total+excluded.total, good=good+excluded.good`),
    save:db.prepare("INSERT OR REPLACE INTO source_health_state VALUES(?,?,?,?,?,?,?,?,?,?)"),
    expire:db.prepare("DELETE FROM source_health_minutes WHERE minute<=?"),
    emit:db.prepare("INSERT INTO source_health_events(type,source,phase,incident,at) VALUES (?,?,?,?,?)"),
    events:db.prepare("SELECT * FROM source_health_events WHERE seq>? ORDER BY seq LIMIT 500"),
  };
}

export function createSourceHealth({db, threshold=3, enabled=process.env.SOURCE_HEALTH !== "0", log=console.warn}={}) {
  if (!enabled) return null;
  const sources = new Map(Object.keys(capabilities).map(source=>[source, {
    stages:Object.fromEntries(phases.map(phase=>[phase, {
      minutes:new Map(), version:0,
      breaker: ["catalog", "stream"].includes(phase)
        ? createBreaker(source + "." + phase, {failThreshold:threshold, logger() {}}) : null,
    }])),
  }]));
  const waiting = new Set(), listeners = new Set(), dirty = new Set();
  const ownDb = !db;
  let sql, closed = false, flushTimer, expired = -Infinity;
  try {
    db ??= new DatabaseSync(":memory:");
    sql = prepare(db);
    for (const row of sql.restore.all()) {
      const state = sources.get(row.source);
      if (!state || !phases.includes(row.phase)) continue;
      const stage = state.stages[row.phase];
      stage.status = ["ok","failed"].includes(row.status) ? row.status : "unknown";
      stage.lastSuccessAt = row.success_at;
      stage.lastFailureAt = row.failure_at;
      stage.lastFailure = reasons.has(row.reason) ? row.reason : "";
      if (stage.breaker) {
        Object.assign(stage.breaker, {fails:row.fails, openUntil:row.open_until, cooldown:row.cooldown});
        if (row.incident) state.incident = row.incident;
      }
    }
  } catch {
    if (ownDb) db?.close();
    log(JSON.stringify({event:"source_health_disabled", operation:"init"}));
    return null;
  }

  function notify(listeners, errorEvent, invoke) {
    const failed = ()=>log(JSON.stringify({event:errorEvent}));
    for (const listener of listeners) {
      try { Promise.resolve(invoke(listener)).catch(failed); } catch { failed(); }
    }
  }

  function disable(operation) {
    closed = true;
    log(JSON.stringify({event:"source_health_disabled", operation}));
    clearTimeout(flushTimer);
    for (const state of sources.values()) clearTimeout(state.timer);
    notify(waiting,"source_health_wake_failed",pump=>pump());
  }

  // 普通样本每分钟合并一次，事故状态变化和回执同步提交。查询把待写增量计入总数，
  // 不必在冷启动读取 24 小时明细，也不为每个分集改写一遍数据库。
  function flush(event) {
    clearTimeout(flushTimer);
    flushTimer = null;
    if (closed || !dirty.size) return;
    try {
      db.exec("SAVEPOINT health_batch");
      for (const source of dirty) {
        const state = sources.get(source);
        for (const phase of phases) {
          const stage = state.stages[phase], gate = stage.breaker;
          if (!stage.minutes.size) continue;
          for (const [at, counts] of stage.minutes) sql.minutes.run(source, phase, at, counts.total, counts.good);
          sql.save.run(source, phase, stage.status, stage.lastSuccessAt || 0, stage.lastFailureAt || 0,
            stage.lastFailure || "", gate?.fails || 0, gate?.openUntil || 0, gate?.cooldown || 0,
            gate?.openUntil ? state.incident : "");
          stage.minutes.clear();
        }
      }
      if (minute() >= expired + 60) {
        expired = minute();
        sql.expire.run(expired - 1440);
      }
      if (event) event.seq = sql.emit.run(event.type,event.source,event.phase,event.incident,event.at).lastInsertRowid;
      db.exec("RELEASE health_batch");
      dirty.clear();
    } catch {
      try { db.exec("ROLLBACK TO health_batch; RELEASE health_batch"); } catch {}
      disable("save");
      return;
    }
    if (event) notify(listeners,"source_health_delivery_failed",listener=>listener({...event}));
  }

  function wake(state) {
    clearTimeout(state.timer);
    state.timer = null;
    notify(waiting,"source_health_wake_failed",pump=>pump());
  }

  // 只在调度器遇到排队任务时约一次原队列复查。到时由尚有资格的第一个任务验证，
  // 无排队项不产生网络流量，也不把已暂停、取消、失败或完成的任务重新入队。
  function blocked(source, active) {
    const state = sources.get(source);
    const until = state?.stages.stream.breaker.openUntil;
    if (closed || !until) return false;
    const delay = until - Date.now();
    if (delay <= 0) return active > 0;
    if (!state.timer && waiting.size) {
      state.timer = setTimeout(()=>wake(state), delay);
      state.timer.unref?.();
    }
    return true;
  }

  function transition(source, phase, stage, ok) {
    const gate = stage.breaker;
    if (!gate) return;
    const state = sources.get(source);
    const previous = gate.openUntil, open = !!previous;
    if (ok) reportOk(gate);
    else {
      if (open && Date.now() >= gate.openUntil) acquire(gate);
      reportReject(gate, stage.lastFailure);
    }
    if (open === !!gate.openUntil) {
      if (previous !== gate.openUntil) flush();
      return;
    }
    stage.version++;
    let event;
    if (!ok && !state.incident) {
      state.incident = randomUUID();
      event = {type:"source.down", source, phase, incident:state.incident, at:Date.now()};
    } else if (ok && !Object.values(state.stages).some(s=>s.breaker?.openUntil)) {
      event = {type:"source.recovered", source, phase, incident:state.incident, at:Date.now()};
      state.incident = null;
    }
    flush(event);
    if (!closed && ok && phase === "stream") wake(state);
  }

  function snapshot(source) {
    const state = sources.get(source);
    if (closed || !state) return null;
    let totals;
    try {
      const at = minute();
      totals = new Map(sql.totals.all(source, at-1440, at).map(row=>[row.phase,row]));
    } catch {
      disable("read");
      return null;
    }
    return {
      capabilities:{...capabilities[source]},
      stages:Object.fromEntries(phases.map(k=>[k, describe(state.stages[k], totals.get(k))])),
      route:state.route || null, switchReason:state.switchReason || null,
      nextCheckAt:state.nextCheckAt || null, retryAt:state.stages.stream.breaker.openUntil || null,
    };
  }

  function sample(source, phase) {
    const stage = sources.get(source)?.stages[phase];
    if (closed || !stage || !phases.includes(phase)) return;
    const version = stage.version;
    let done = false;
    function finish(ok, error, route, switched) {
      if (closed || done) return;
      done = true;
      const at = minute();
      if (!stage.minutes.has(at)) {
        for (const key of stage.minutes.keys()) if (key <= at - 1440) stage.minutes.delete(key);
        stage.minutes.set(at, {total:0, good:0});
      }
      const counts = stage.minutes.get(at);
      counts.total++;
      if (ok) counts.good++;
      dirty.add(source);
      if (!flushTimer) {
        flushTimer = setTimeout(flush, 60_000);
        flushTimer.unref?.();
      }
      // 旧事故之前发出的请求也计入样本量，不能改变事故状态或替代恢复验证。
      if (stage.version !== version) return;
      stage.status = ok ? "ok" : "failed";
      if (ok) {
        stage.lastSuccessAt = Date.now();
        if (phase === "stream" && routes.has(route)) {
          const state = sources.get(source);
          const name = routes.get(route);
          if (capabilities[source].autoRoute && switched)
            state.switchReason = "原线路校验失败，" + (route === "primary" ? "主站" : "候选线路") + "验证通过";
          if (source === "hongguo") {
            if (route !== "official") state.switchReason = "官方高清暂不可用，兼容通道验证通过";
            else if (state.route && state.route !== name) state.switchReason = "官方高清恢复，首块验证通过";
          }
          state.route = name;
        }
      } else {
        stage.lastFailureAt = Date.now();
        stage.lastFailure = reason(error, phase);
      }
      transition(source,phase,stage,ok);
    }
    return {
      success:(route, switched=false)=>finish(true,null,route,switched),
      failure(error) {
        // 单部下架、用户输入无效等不属于来源故障。
        if (phase === "stream" && unavailable.has(error?.code)) return;
        if (phase !== "catalog" || upstream(error)) finish(false,error);
      },
    };
  }

  function episode(source) {
    const stream = sample(source, "stream"), disk = sample(source, "disk");
    if (!stream) return;
    let done = false;
    return {
      success() { if (!done) { done = true; stream.success(); disk.success(); } },
      failure(error, options={}) {
        if (done) return;
        done = true;
        if (options.disk || diskErrors.has(error?.code)) disk.failure(options.disk ? {code:"ENOSPC"} : error);
        else if (upstream(error)) stream.failure(error);
      },
    };
  }

  return {
    snapshot, sample, episode, blocked,
    scheduled(source, at) {
      const state = sources.get(source);
      if (state) state.nextCheckAt = Number.isSafeInteger(at) ? at : null;
    },
    onReady(pump) { waiting.add(pump); return ()=>waiting.delete(pump); },
    onEvent(listener) { listeners.add(listener); return ()=>listeners.delete(listener); },
    events(after=0) { return sql.events.all(after).map(row=>({...row})); },
    close() {
      flush();
      closed = true;
      waiting.clear();
      listeners.clear();
      if (ownDb && db) { db.close(); db = null; }
      for(const state of sources.values()) clearTimeout(state.timer);
    },
  };
}
