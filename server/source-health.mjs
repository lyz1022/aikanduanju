import {randomUUID} from "node:crypto";
import {DatabaseSync} from "node:sqlite";
import {acquire, createBreaker, reportOk, reportReject} from "./breaker.mjs";

// 只登记现有适配器支持的检查，不根据来源名称猜测能力。没有观测时四段都为未知。
const capabilities = {
  hongguo: { check:"header", autoRoute:false, poster:"direct" },
  haokan: { check:"catalog", autoRoute:false, poster:"direct" },
  hema: { check:"catalog", autoRoute:false, poster:"direct" },
  huangguo: { check:"catalog", autoRoute:true, poster:"capture" },
  huangtao: { check:"catalog", autoRoute:true, poster:"capture" },
  huangju: { check:"catalog", autoRoute:false, poster:"direct" },
  huolong: { check:"catalog", autoRoute:false, poster:"direct" },
  qimao: { check:"catalog", autoRoute:false, poster:"direct" },
  xifan: { check:"catalog", autoRoute:false, poster:"direct" },
};
const phases = ["catalog", "poster", "stream", "disk"];
const routes = new Map([["official","官方高清"], ["web","官网兼容"], ["app","应用兼容"],
  ["primary","内置主站"], ["backup","已验证备用线路"]]);
const minute = () => Math.floor(Date.now() / 60000);
const diskErrors = new Set(["EACCES","EDQUOT","EIO","ENOSPC","EPERM","EROFS"]);
const timeouts = new Set(["TIMEOUT","ETIMEDOUT","ECONNABORTED","UND_ERR_CONNECT_TIMEOUT","UND_ERR_HEADERS_TIMEOUT"]);
const routeReasons = new Map([
  ["ROUTE_DNS","DNS 解析失败"], ["ROUTE_CONNECT","网络连接失败"], ["ROUTE_TLS","TLS 连接失败"],
  ["ROUTE_CATALOG","目录读取失败"], ["ROUTE_PLAYBACK","播放接口失败"], ["ROUTE_MANIFEST","播放清单校验失败"],
  ["ROUTE_CDN","视频分片域名未通过核验"], ["ROUTE_SEGMENT","视频首片校验失败"],
]);
const networkReasons = new Map([
  ["ENOTFOUND","ROUTE_DNS"], ["EAI_AGAIN","ROUTE_DNS"],
  ["ECONNREFUSED","ROUTE_CONNECT"], ["ECONNRESET","ROUTE_CONNECT"],
  ["EHOSTUNREACH","ROUTE_CONNECT"], ["ENETUNREACH","ROUTE_CONNECT"],
  ["CERT_HAS_EXPIRED","ROUTE_TLS"], ["ERR_TLS_CERT_ALTNAME_INVALID","ROUTE_TLS"],
]);
const networkErrors = new Set([...timeouts,...routeReasons.keys(),...networkReasons.keys(),"ROUTE_LOOKUP",
  "EPISODE_NETWORK","UPSTREAM","UPSTREAM_EMPTY","UPSTREAM_ERROR","HTTP_0","HTTP_403","HTTP_429",
  "RATE_LIMITED","CATALOG_UNAVAILABLE","INVALID_RESPONSE"]);
const unavailable = new Set(["UPSTREAM_COOLDOWN","RESTRICTED","NOT_FOUND","MISSING_EPISODE","BUSY","PROTECTED","BAD_INPUT"]);
function upstream(error) {
  return networkErrors.has(error?.code) || /^HTTP_5\d\d$/.test(error?.code);
}

// 仅保存固定故障码。第三方源的 message、URL、请求头、文件路径都不进入统计、日志和事件。
const sourceReasons = new Map([
  ...routeReasons, ["timeout","请求超时"], ["limited","上游限流"], ["denied","上游拒绝"],
  ["catalog","目录读取失败"], ["stream","取流校验失败"],
]);
export function sourceFailureText(code) {
  return sourceReasons.get(code) || "";
}
const reasons = new Map([
  ...sourceReasons, ["space","空间不足"], ["write","写入失败"], ["poster","海报获取失败"],
  ["poster_size","海报文件或尺寸过大"], ["poster_format","海报格式不兼容或内容损坏"],
  ["poster_missing","官网未提供对应海报"], ["poster_network","海报服务器连接失败"],
]);
const posterCodes = new Set(["timeout","limited","denied","poster","poster_size","poster_format","poster_missing","poster_network"]);
export function posterFailureText(code) {
  return posterCodes.has(code) ? reasons.get(code) : "";
}
const posterReasons = new Map([
  ["TOO_BIG","poster_size"], ["CODEC_UNSUPPORTED","poster_format"],
  ["NOT_FOUND","poster_missing"], ["SOURCE_LOAD","poster_network"],
]);
function reason(error, phase) {
  const code = error?.code;
  if (phase === "disk") return code === "ENOSPC" || code === "EDQUOT" ? "space" : "write";
  if ((phase === "stream" || phase === "catalog") && ["ROUTE_DNS","ROUTE_CONNECT","ROUTE_TLS"].includes(error?.routeCause))
    return error.routeCause;
  if (timeouts.has(code)) return "timeout";
  if (code === "HTTP_429" || code === "RATE_LIMITED") return "limited";
  if (code === "HTTP_403") return "denied";
  if (phase === "poster" && posterReasons.has(code)) return posterReasons.get(code);
  if (phase === "poster" && networkErrors.has(code)) return "poster_network";
  if (phase === "stream" || phase === "catalog") {
    if (routeReasons.has(code)) return code;
    if (networkReasons.has(code)) return networkReasons.get(code);
  }
  return phase;
}

// 单次验线结果与阶段成功率分开。候选站有目录不能作为当前站恢复的依据。
function describeRoute(report) {
  const status = value => ["ok","failed"].includes(value) ? value : "unknown";
  const cause = code => code === "ROUTE_SAMPLE" ? "可核验样本不足" : routeReasons.get(code) || null;
  const stamp = value => validStamp(value) ? value : null;
  return {
    active:report.active, current:status(report.current), candidate:status(report.candidate),
    cause:cause(report.cause), candidateCause:cause(report.candidateCause), checkedAt:Date.now(),
    ...(report.primary !== undefined && {
      primary:status(report.primary), primaryCause:cause(report.primaryCause),
      primaryCheckedAt:stamp(report.primaryCheckedAt), primaryNextCheckAt:stamp(report.primaryNextCheckAt),
      primarySuccesses:[1,2].includes(report.primarySuccesses) ? report.primarySuccesses : 0,
      lastSwitchAt:stamp(report.lastSwitchAt),
    }),
  };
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
    CREATE TABLE IF NOT EXISTS source_poster_probe (
      source TEXT PRIMARY KEY, status TEXT, checked_at INTEGER, next_at INTEGER,
      samples INTEGER, reason TEXT, incident TEXT
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS source_health_events (
      seq INTEGER PRIMARY KEY, type TEXT, source TEXT, phase TEXT, incident TEXT, at INTEGER, UNIQUE(incident,type)
    );
  `);
  return {
    restore:db.prepare("SELECT * FROM source_health_state"),
    posters:db.prepare("SELECT * FROM source_poster_probe"),
    savePoster:db.prepare("INSERT OR REPLACE INTO source_poster_probe VALUES(?,?,?,?,?,?,?)"),
    totals:db.prepare(`SELECT phase, SUM(total) samples, SUM(good) good FROM source_health_minutes
      WHERE source=? AND minute>? AND minute<=? GROUP BY phase`),
    minutes:db.prepare(`INSERT INTO source_health_minutes VALUES(?,?,?,?,?)
      ON CONFLICT(source,phase,minute) DO UPDATE SET total=total+excluded.total, good=good+excluded.good`),
    save:db.prepare("INSERT OR REPLACE INTO source_health_state VALUES(?,?,?,?,?,?,?,?,?,?)"),
    expire:db.prepare("DELETE FROM source_health_minutes WHERE minute<=?"),
    emit:db.prepare("INSERT INTO source_health_events(type,source,phase,incident,at) VALUES (?,?,?,?,?)"),
    returned:db.prepare(`INSERT INTO source_health_events(type,source,phase,incident,at)
      VALUES ('source.primary',?,'stream',?,?) ON CONFLICT(incident,type) DO NOTHING`),
    events:db.prepare("SELECT * FROM source_health_events WHERE seq>? ORDER BY seq LIMIT 500"),
  };
}

const validStamp = value=>Number.isSafeInteger(value) && value>0 && value<=8.64e15;
const validCount = value=>Number.isInteger(value) && value>=0 && value<=3;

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
    for (const row of sql.posters.all()) {
      const state = sources.get(row.source);
      if (!state || !["ok","failed","insufficient"].includes(row.status) || !validStamp(row.checked_at)) continue;
      state.poster = {
        status:row.status, checkedAt:row.checked_at,
        nextAt:validStamp(row.next_at) && row.next_at>row.checked_at ? row.next_at : null,
        samples:validCount(row.samples) ? row.samples : 0,
        reason:posterFailureText(row.reason) ? row.reason : "",
        incident:/^[a-f0-9-]{36}$/.test(row.incident) ? row.incident : "",
      };
    }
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

  function expireMinutes() {
    const now=minute();
    if (now >= expired + 60) {
      sql.expire.run(now - 1440);
      expired=now;
    }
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
          for (const [at, counts] of stage.minutes) {
            if (at > minute()-1440) sql.minutes.run(source, phase, at, counts.total, counts.good);
          }
          sql.save.run(source, phase, stage.status, stage.lastSuccessAt || 0, stage.lastFailureAt || 0,
            stage.lastFailure || "", gate?.fails || 0, gate?.openUntil || 0, gate?.cooldown || 0,
            gate?.openUntil ? state.incident : "");
          stage.minutes.clear();
        }
      }
      expireMinutes();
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

  // 回切可能发生在来源一直可用时。单独登记，既不操作事故状态，也不增加取流统计。
  function primaryReturn(source, at) {
    const incident = "primary:"+source+":"+at;
    try {
      const row = sql.returned.run(source, incident, at);
      if (!row.changes) return;
      const event = {type:"source.primary", source, phase:"stream", incident, at, seq:row.lastInsertRowid};
      notify(listeners,"source_health_delivery_failed",listener=>listener({...event}));
    } catch {
      log(JSON.stringify({event:"source_primary_record_failed"}));
    }
  }

  // 抽检器已按剧号去重，首个成功即停。普通浏览请求只记样本，不能开启或关闭抽检告警。
  // 排期、已确认事故和投递回执在同一事务提交，写入失败也不能影响取流熔断器。
  function reportPosterProbe(source,{ok,error,at=Date.now(),nextAt,samples}={}) {
    const state=sources.get(source), previous=state?.poster;
    if (closed || !state || !validStamp(at) || at<=(previous?.checkedAt || 0) || !validCount(samples) ||
        ![true,false,null].includes(ok) || ok===false && samples!==3 || ok===true && !samples) return false;
    const status=ok===null ? "insufficient" : ok ? "ok" : "failed";
    const current=previous?.incident || "";
    const incident=ok===false ? current || randomUUID() : ok ? "" : current;
    const event=current===incident ? null : {
      type:incident ? "poster.down" : "poster.recovered", source, phase:"poster", at, incident:incident || current
    };
    const successes=Number(ok===true);
    const failure=samples>successes ? reason(error,"poster") : "";
    const record={status,checkedAt:at,nextAt:validStamp(nextAt) && nextAt>at ? nextAt : null,samples,
      reason:ok===false ? failure : ok===null && current ? previous.reason : "", incident};
    const stage=state.stages.poster;
    const observed={status:ok ? "ok" : "failed",lastSuccessAt:ok ? at : stage.lastSuccessAt,
      lastFailureAt:failure ? at : stage.lastFailureAt,lastFailure:failure || stage.lastFailure};
    try {
      db.exec("SAVEPOINT poster_probe");
      sql.savePoster.run(source,status,at,record.nextAt,samples,record.reason,incident);
      if (samples) {
        sql.minutes.run(source,"poster",Math.floor(at/60000),samples,successes);
        sql.save.run(source,"poster",observed.status,observed.lastSuccessAt || 0,observed.lastFailureAt || 0,
          observed.lastFailure || "",0,0,0,"");
      }
      if (event) event.seq=sql.emit.run(event.type,source,"poster",event.incident,at).lastInsertRowid;
      expireMinutes();
      db.exec("RELEASE poster_probe");
    } catch {
      try { db.exec("ROLLBACK TO poster_probe; RELEASE poster_probe"); } catch {}
      log(JSON.stringify({event:"source_poster_record_failed"}));
      return false;
    }
    state.poster=record;
    if (samples) Object.assign(stage,observed,{version:stage.version+1});
    if (event) notify(listeners,"source_health_delivery_failed",listener=>listener({...event}));
    return true;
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

  function transition(source, phase, stage, ok, count) {
    const gate = stage.breaker;
    if (!gate) return;
    const state = sources.get(source);
    const previous = gate.openUntil, open = !!previous;
    if (ok) reportOk(gate);
    else {
      if (open && Date.now() >= gate.openUntil) acquire(gate);
      // 三部剧的证据在整轮核实后一次提交，期间不提前触发告警或暂停队列。
      for (let i = 0; i < count; i++) reportReject(gate, stage.lastFailure);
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
      incidentOpen:!!state.incident,
      posterProbe:state.poster ? {
        status:state.poster.status,incidentOpen:!!state.poster.incident,samples:state.poster.samples,
        checkedAt:state.poster.checkedAt,nextAt:state.poster.nextAt,lastFailure:posterFailureText(state.poster.reason)||null,
      } : null,
      stages:Object.fromEntries(phases.map(k=>[k, describe(state.stages[k], totals.get(k))])),
      route:state.route || null, switchReason:state.switchReason || null,
      ...(capabilities[source].autoRoute && {routeCheck:state.routeCheck ? {...state.routeCheck} : null}),
      nextCheckAt:state.nextCheckAt || null, retryAt:state.stages.stream.breaker.openUntil || null,
    };
  }

  function sample(source, phase) {
    const stage = sources.get(source)?.stages[phase];
    if (closed || !stage || !phases.includes(phase)) return;
    const version = stage.version;
    let done = false;
    function finish(ok, error, route, switched, count=1) {
      if (closed || done) return;
      done = true;
      const at = minute();
      if (!stage.minutes.has(at)) {
        for (const key of stage.minutes.keys()) if (key <= at - 1440) stage.minutes.delete(key);
        stage.minutes.set(at, {total:0, good:0});
      }
      const counts = stage.minutes.get(at);
      counts.total+=count;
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
          // 启动时也会优先复核上次成功的站点，此时主站可能尚未尝试。
          if (capabilities[source].autoRoute && switched)
            state.switchReason = route === "primary" ? state.primaryReason || "主站验证通过" : "备用线路验证通过";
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
      transition(source,phase,stage,ok,count);
    }
    return {
      success:(route, switched=false)=>finish(true,null,route,switched),
      failure(error, count=1) {
        // 单部下架、用户输入无效等不属于来源故障。
        if (error?.code === "ROUTE_SAMPLE" || (phase === "stream" && unavailable.has(error?.code))) return;
        if (phase !== "catalog" || upstream(error)) finish(false,error,null,false,phase==="stream" && count===3 ? 3 : 1);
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
    snapshot, sample, episode, blocked, reportPosterProbe,
    posterIncidentOpen(source) { return !closed && !!sources.get(source)?.poster?.incident; },
    posterNextAt(source) { return closed ? null : sources.get(source)?.poster?.nextAt ?? null; },
    routeCheck(source, report) {
      const state = sources.get(source);
      if (closed || !state || !capabilities[source].autoRoute || !["primary","backup"].includes(report?.active)) return;
      state.routeCheck = describeRoute(report);
      const {active,current,primary,primarySuccesses,lastSwitchAt} = state.routeCheck;
      state.primaryReason = null;
      if (active === "primary" && current === "ok" && primary === "ok" && lastSwitchAt) {
        if (report.returned === "confirmed" && primarySuccesses===2) state.primaryReason = "主站连续两轮验证通过";
        if (report.returned === "emergency" && primarySuccesses===1) state.primaryReason = "备用线路不可用，主站验证通过";
        if (state.primaryReason) primaryReturn(source,lastSwitchAt);
      }
    },
    incidentOpen(source) { return !closed && !!sources.get(source)?.incident; },
    streamOpen(source) { return !closed && !!sources.get(source)?.stages.stream.breaker.openUntil; },
    scheduled(source, at) {
      const state = sources.get(source);
      if (state) state.nextCheckAt = Number.isSafeInteger(at) ? at : null;
    },
    onReady(pump) { waiting.add(pump); return ()=>waiting.delete(pump); },
    onEvent(listener) { listeners.add(listener); return ()=>listeners.delete(listener); },
    events(after=0, {withReason=false}={}) {
      return sql.events.all(after).map(row=>{
        // 补投时只附加仍属原事故的原因。已解除的旧记录不套用新一轮故障。
        const state = sources.get(row.source);
        if (withReason && row.type === "poster.down" && row.incident && row.incident === state?.poster?.incident &&
            posterFailureText(state.poster.reason))
          return {...row, reason:state.poster.reason};
        const stage = state?.stages[row.phase];
        if (withReason && row.type === "source.down" && row.incident && row.incident === state?.incident &&
            stage?.breaker?.openUntil && sourceFailureText(stage.lastFailure))
          return {...row, reason:stage.lastFailure};
        return {...row};
      });
    },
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
