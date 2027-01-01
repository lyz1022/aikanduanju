import { archivedSources, isArchivedSource } from "./source-archive.mjs";
import { subscriptionActiveSQL,legacyEnabled,allowsDelivery,resolvePolicy,createDispatchGrants,subscriptionPreset,MODES } from './season-policy.mjs';
import { seasonStatus } from './season-status.mjs';
import { createHash,randomUUID } from "node:crypto";
import { fail } from "./errors.mjs";
import { detailFailure } from "./availability.mjs";
import { episodeNumber } from "./episode-gaps.mjs";
import { displayRatings } from "./display-ratings.mjs";
import { isMature } from "./recommend-pool.mjs";
import { createPremiereNotices } from './hongguo-premiere-notices.mjs';
import { createWishes } from './hongguo-wishes.mjs';
import { nextInterval, premiereEvent, premiereId, premiereLookup, updatePremiere, verifiedPremiere } from './hongguo-premiere.mjs';
import { isOfficialReservation, reservedSeason } from "./season-calendar.mjs";
import { confirmsReservationRelease } from "./reservation-release.mjs";
import { confirmsRelease } from "./release-changes.mjs";
import { createSeasonShiftReview, seasonShiftNotice } from "./season-shift-review.mjs";

// owner=0 属于站点，个人订阅随账号删除。订阅不拥有媒体文件或下载队列。
export const subscriptionSchema = `
CREATE TABLE IF NOT EXISTS subscriptions (
  owner INTEGER NOT NULL CHECK(owner >= 0),
  source TEXT NOT NULL,
  vod_id TEXT NOT NULL,
  revision TEXT NOT NULL,
  enabled INTEGER NOT NULL,
  options TEXT NOT NULL,
  state TEXT NOT NULL,
  next_check INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY(owner, source, vod_id)
);
CREATE INDEX IF NOT EXISTS idx_subscription_due ON subscriptions(enabled, next_check);
CREATE INDEX IF NOT EXISTS idx_subscription_series ON subscriptions(source, vod_id);
CREATE TRIGGER IF NOT EXISTS subscriptions_delete_user AFTER DELETE ON users BEGIN
  DELETE FROM subscriptions WHERE owner=OLD.id;
END;
`;

const defaults = {
  delivery:"auto", enabled: true, autoUpdate: true, fillMissing: true, retryFailed: true,
  includeSeasons: false, autoSeasons: false, mergeOnFinish: false, keepEpisodes: true,
  intervalHours: 6, quality: "auto",
};
const POLL = 10_000;
const HOUR = 3600_000;
const DELIST_CHECKS = 3;
const DELIST_HOURS = 24;
const RETRY_DELAYS = [60_000, 5 * 60_000, 15 * 60_000];

function optionsFor(source, input, previous) {
  const prefs = { ...defaults, quality: source === "hongguo" ? "best" : "auto", ...previous };
  if(input.template && input.template!=='custom'){
    const preset=subscriptionPreset(input.template);
    if(!preset)throw fail('BAD_INPUT','订阅模板无效');
    Object.assign(prefs,preset);
  }else if(input.template==='custom')delete prefs.template;
  for (const name of Object.keys(defaults)) {
    if (!Object.hasOwn(input, name)) continue;
    if (typeof input[name] !== typeof defaults[name]) throw fail("BAD_INPUT", "订阅选项格式错误");
    prefs[name] = input[name];
  }
  if(!Object.hasOwn(MODES,prefs.delivery))throw fail("BAD_INPUT","订阅模式无效");
  if (![1, 3, 6, 12, 24].includes(prefs.intervalHours)) throw fail("BAD_INPUT", "检查间隔无效");
  if (!["best","auto","1080p","720p","540p","480p","360p","compat"].includes(prefs.quality))
    throw fail("BAD_INPUT", "清晰度无效");
  if (source !== "hongguo" && (prefs.autoSeasons || prefs.includeSeasons || prefs.quality !== "auto"))
    throw fail("BAD_INPUT", "该来源暂不支持多季订阅或指定画质");
  return prefs;
}

function target(source, id) {
  if (isArchivedSource(source)) throw fail("PROTECTED","该来源已归档");
  if (typeof source !== "string" || !/^[\w.-]{1,64}$/.test(source) ||
      typeof id !== "string" || !id.trim() || id.trim() !== id || id.length > 256 || /[\x00-\x1f\x7f]/.test(id))
    throw fail("BAD_INPUT", "需要有效的来源和剧集编号");
}

function currentEpisodes(detail, source, id) {
  if (!detail || detail.source !== source || String(detail.id) !== id)
    throw fail("BAD_INPUT", "来源返回的剧目不匹配");
  const episodes = detail.episodes;
  const limit = Number(process.env.DOWNLOAD_MAX_EPISODES);
  if (!Array.isArray(episodes) || (limit > 0 && episodes.length > limit))
    throw fail("BAD_INPUT", "分集列表异常或超过下载上限");
  const ids = episodes.map(e => String(e?.id ?? ""));
  if (source === "hongguo" && ids.some(x => x.startsWith("v1_")))
    throw fail("EPISODE_CONFLICT", "网页预览不能作为正式分集目录");
  if (ids.some(x => !x.trim() || x.length > 2048) || new Set(ids).size !== ids.length)
    throw fail("BAD_INPUT", "分集编号缺失或重复，未提交下载");
  return ids;
}

// gapRanges 是目录校验后按集号递增的闭区间。只核对明确集号，不把片单下标当作集号。
function wasGap(ranges, episode) {
  if (!ranges?.length) return false;
  const number = episodeNumber(episode);
  if (!number) return false;
  let from = 0, to = ranges.length;
  while (from < to) {
    const mid = Math.floor((from + to) / 2);
    const [start, end] = ranges[mid];
    if (number < start) to = mid;
    else if (number > end) from = mid + 1;
    else return true;
  }
  return false;
}

function reason(e) {
  // 上游错误、FFmpeg 输出可能含有临时地址或口令，不写进订阅记录。
  if (e.code === "BUSY") return "该剧正在处理其他任务，稍后复查";
  if (e.code === "NOT_FOUND" || e.code === "INVALID_SOURCE") return "来源或剧目暂不可用";
  if (e.code === "TIMEOUT") return "访问来源超时";
  if (e.code === "BAD_INPUT") return "请检查分集编号、归档位置和剧目状态";
  if (e.code === "DOWNLOAD") return "下载或合并失败，请查看下载任务";
  return "未能完成检查，请稍后重试";
}

// 冲突或超时的官方季表不能建立基准。待上线季也参与校验，但不能提前入队。
export function seasonTable(detail, diagnostic) {
  // 原核验策略返回 null 的情形仍返回 null。原因仅用于界面说明，不参与放行。
  const reject = reason => {
    if (diagnostic) diagnostic.reason = reason;
    return null;
  };
  const rows = detail.seasons;
  if (detail.seasonLookupOk === false || !Array.isArray(rows)) return reject("季表查询未成功");
  if (rows.some(s => typeof s?.id !== "string" || !/^[1-9]\d{0,29}$/.test(s.id) ||
      !Number.isInteger(s.season) || s.season < 1 || s.season > 999) ||
      new Set(rows.map(s => s.id)).size !== rows.length ||
      new Set(rows.map(s => s.season)).size !== rows.length) return reject("季表有重复或无效的剧目编号、季号");
  const sorted = [...rows].sort((a,b) => a.season - b.season);
  const playable = sorted.filter(s => s.playable !== false);
  const current = playable.find(s => s.id === String(detail.id));
  if (!current && rows.length) return reject(rows.some(s => s.id === String(detail.id)) ?
    "季表把当前季标为不可播放" : "季表未列出当前剧目");
  return { playable, current, firstId: sorted[0]?.id };
}

// 明确的“暂无分季”只允许用户提前开启追季，不授权补其他季或按剧名认领续作。
function canWaitForSeasons(d) {
  return d.source==="hongguo" && d.builtin===true && d.seasonLookupOk===true &&
    d.noSeasonTable===true && Array.isArray(d.seasons) && d.seasons.length===0 &&
    d.episodes?.length>0 && !d.directoryPending && !d.provisional && !d.numberConflict && !d.countDisputed;
}

function beginSeasonWait(state,detail) {
  if(state.seasons?.length || !canWaitForSeasons(detail))return;
  state.seasons=[String(detail.id)];
  state.waitingSeasonTable=true;
  state.deferredFollow=true;
}

function verifiedRelease(d,table) {
  return d.builtin===true && d.seasonLookupOk===true && !d.noSeasonTable &&
    !d.directoryPending && !d.provisional && !d.numberConflict && !d.countDisputed &&
    table?.current && table.playable.every(s=>s.playable===true && !s.status &&
      Number.isSafeInteger(s.episodes) && s.episodes>0);
}

export function seasonMismatch(detail, table, expected, diagnostic) {
  if (!table) return diagnostic?.reason || "季表查询未成功";
  if (!table.current) return "未返回分季记录";
  if (table.current.season !== expected.season)
    return "预期第" + expected.season + "季，季表标为第" + table.current.season + "季";
  if (detail.seasons.length === 1 && table.current.id !== expected.parentId)
    return "季表只列出当前季，不能与原系列交叉核对";
  if (table.firstId !== expected.firstId) return "两张季表的首季编号不一致";
  const parent = table.playable.find(s => s.id === expected.parentId);
  if (!parent) return detail.seasons.some(s => s.id === expected.parentId) ?
    "季表把发起订阅的季标为不可播放" : "季表未列出发起订阅的季";
  if (expected.parentSeason != null && parent.season !== expected.parentSeason)
    return "两张季表中发起订阅的父季季号不一致";
  return "";
}

export function createSubscriptions({ onPremiere, followLog, mayObserve=()=>true, mayQueue=()=>true, db, catalog, downloads, canDownload = true, now = Date.now, knownMature, sources }) {
  const ratings=()=>displayRatings(downloads?.shelfTasks?.(),knownMature,sources);
  // 只有明确取消才产生排除。与原订阅增删在同一条 SQLite 语句内提交，跨父季、重启仍生效。
  // 旧账号删除触发器也会删除订阅，不能据此为已经注销的账号写入排除记录。
  db.exec(`CREATE TABLE IF NOT EXISTS hongguo_season_exclusions (
    owner INTEGER NOT NULL, vod_id TEXT NOT NULL, PRIMARY KEY(owner,vod_id)
  );
  CREATE TRIGGER IF NOT EXISTS exclude_canceled_hongguo AFTER DELETE ON subscriptions
    WHEN OLD.source='hongguo' AND (OLD.owner=0 OR EXISTS(SELECT 1 FROM users WHERE id=OLD.owner)) BEGIN
      INSERT OR IGNORE INTO hongguo_season_exclusions VALUES (OLD.owner,OLD.vod_id);
    END;
  CREATE TRIGGER IF NOT EXISTS restore_hongguo_subscription AFTER INSERT ON subscriptions
    WHEN NEW.source='hongguo' BEGIN
      DELETE FROM hongguo_season_exclusions WHERE owner=NEW.owner AND vod_id=NEW.vod_id;
    END;
  CREATE TRIGGER IF NOT EXISTS forget_hongguo_exclusions AFTER DELETE ON users BEGIN
    DELETE FROM hongguo_season_exclusions WHERE owner=OLD.id;
  END;`);
  const canceledSeason = db.prepare("SELECT 1 FROM hongguo_season_exclusions WHERE owner=? AND vod_id=?");
  const columns=`owner,source,vod_id,revision,${subscriptionActiveSQL} AS enabled,options,state,next_check,created_at`;
  const read = db.prepare(`SELECT ${columns} FROM subscriptions WHERE owner=? AND source=? AND vod_id=?`);
  const byOwner = db.prepare(`SELECT ${columns} FROM subscriptions WHERE owner=? ORDER BY created_at DESC, rowid DESC`);
  const insert = db.prepare(`INSERT INTO subscriptions
      (owner, source, vod_id, revision, enabled, options, state, next_check, created_at)
      VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(owner, source, vod_id) DO NOTHING`);
  const update = db.prepare(`UPDATE subscriptions SET revision=?, enabled=?, options=?, state=?, next_check=?
      WHERE owner=? AND source=? AND vod_id=?`);
  const persist = db.prepare(`UPDATE subscriptions SET state=?, next_check=?
      WHERE owner=? AND source=? AND vod_id=? AND revision=?`);
  const erase = db.prepare("DELETE FROM subscriptions WHERE owner=? AND source=? AND vod_id=?");
  const user = db.prepare("SELECT id FROM users WHERE id=?");
  const due = db.prepare(`SELECT owner, source, vod_id, revision FROM subscriptions
      WHERE source NOT IN (${archivedSources.map(()=>'?').join(',')}) AND next_check<=?
        AND ${subscriptionActiveSQL}=1 AND coalesce(json_extract(state, '$.newSeason'), 0)=?
      ORDER BY next_check, rowid LIMIT 16`);
  const defer = db.prepare(`UPDATE subscriptions SET next_check=?
      WHERE owner=? AND source=? AND vod_id=? AND revision=? AND next_check<=?`);
  const wake = db.prepare(`UPDATE subscriptions SET next_check=? WHERE ${subscriptionActiveSQL}=1 AND source=? AND vod_id=?`);
  const watching = db.prepare(`SELECT ${columns} FROM subscriptions WHERE source='hongguo' AND vod_id=? AND ${subscriptionActiveSQL}=1
      AND json_extract(options,'$.autoSeasons')=1 AND next_check>?`);
  const alreadyHandled = db.prepare(`SELECT 1 FROM subscriptions s, json_each(s.state, '$.handledSeasons') h
      WHERE s.owner=? AND s.source='hongguo' AND h.value=? LIMIT 1`);
  const releases = new Map();
  const following=db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='follows'").get()
    ? db.prepare("SELECT 1 FROM follows WHERE user_id=? AND source=? AND vod_id=?") : null;
  const siblings = db.prepare("SELECT owner,options FROM subscriptions WHERE source=? AND vod_id=?");
  const checks = new Map(), locks = new Map(), cache = new Map(), merging = new Set();
  let timer, stopped = false;
  const scanning = new Set();
  const notices=createPremiereNotices({db,now,send:onPremiere,allowed:mayObserve});
  const lookup=premiereLookup(catalog,now);
  const wishList=createWishes({db,now,authorize,allowed:mayObserve,stopped:()=>stopped,
    catalog,lookup,ratings,commit:notices.commit});
  const hasPremiere=(uid,id)=>premiereId(id)&&mayObserve(uid,'hongguo')&&
    (!!JSON.parse(read.get(uid,'hongguo',id)?.state||'{}').premiere||wishList.hasCandidate(uid,id));
  downloads?.setMigrationGuard?.((source,id)=>locks.has(source+"|"+id)||merging.has(source+"|"+id));
  const migrationBlocked=(source,id)=>downloads?.migrationBlocked?.(source,id)===true;
  function requireNoMigration(source,id){if(migrationBlocked(source,id))throw fail("PROTECTED","档案迁移恢复待核，已保留原订阅状态");}

  function authorize(uid) {
    if (!canDownload) throw fail("PROTECTED", "订阅需要配置站点口令");
    if (!Number.isSafeInteger(uid) || uid < 0 || (uid > 0 && !user.get(uid)))
      throw fail("UNAUTHORIZED", "请先登录");
  }
  function requireObservation(uid,source,automatic=false) {
    if(mayObserve(uid,source))return true;
    if(automatic)return false;
    throw fail("PROTECTED","账号或平台订阅授权已变化，请刷新");
  }
  // 撤权后只延后到期任务，不推进新集、新季、失败重试或缺集基准，也不覆盖并发编辑。
  function deferObservation(row) {
    const {owner,source,vod_id,revision}=row;
    cache.delete(revision);
    if(read.get(owner,source,vod_id)?.revision!==revision)return;
    dispatch.revoke(JSON.stringify([source,vod_id]),owner);
    const at=now();
    defer.run(at+prefsOf(row).intervalHours*HOUR,owner,source,vod_id,revision,at);
  }
  function has(uid, source, id) {
    return !!read.get(uid, source, id);
  }
  function seasonExcluded(uid, id) {
    if(clearing?.uid===uid)return true;
    // 旧版没有独立排除记录，仍尊重同账号其他父季保存的已处理清单。
    return !!canceledSeason.get(uid, id) || (!has(uid, "hongguo", id) && !!alreadyHandled.get(uid, id));
  }
  // 只记录已提交的配置版本。初次保存等待来源时，另一个窗口可能已经建立又取消。
  const dispatch=createDispatchGrants();
  // 清理成员下载时，阻止本人的追更及其他账号在已核对的季上新增派发授权。
  let clearing=null;
  const blockedByClear=(uid,s,id)=>clearing&&(clearing.uid===uid||clearing.keys.has(JSON.stringify([s,id])));
  const shifts=createSeasonShiftReview({db,read,followLog,catalog,downloads,now,ratings,seasonTable,
    mayObserve,stopped:()=>stopped,cache,
    protectedId:id=>migrationBlocked('hongguo',id)||downloads.hasPendingOrder?.('hongguo',id)||
      downloads.isPaused?.('hongguo',id)||libraryPolicy('hongguo',id)?.excluded,
    busy:(uid,id)=>blockedByClear(uid,'hongguo',id)||locks.has('hongguo|'+id)||merging.has('hongguo|'+id)});
  function writable(uid,s,id){
    if(s==='hongguo'&&shifts.active(uid,id))throw fail('BUSY','正在核对本系列季号，请稍后重试');
    if(blockedByClear(uid,s,id))throw fail('BUSY','正在清理成员下载，请稍后重试');
  }
  const pendingSaves=new Map();
  const saveKey=(uid,source,id)=>JSON.stringify([uid,source,id]);
  function changed(uid,source,id){
    const key=saveKey(uid,source,id);
    for(const ticket of pendingSaves.get(key)||[])ticket.stale=true;
    for(const [token,preview] of previews)if(preview.keys.has(key))previews.delete(token);
  }
  const prefsOf=r=>r?{...defaults,...JSON.parse(r.options),enabled:!!r.enabled}:null;
  let libraryPolicy=()=>({});
  function parentPermission(uid,source,state){
    const parentId=(state.newSeason||state.grant)&&!state.childManaged?state.expectedSeason?.parentId:null;
    if(!parentId)return true;
    const parent=read.get(uid,source,parentId),p=prefsOf(parent);
    if(!allowsDelivery(p)||migrationBlocked(source,parentId)||downloads.hasPendingOrder?.(source,parentId))return false;
    const parentState=JSON.parse(parent.state);
    if(parentState.orderRecoveryPending)return false;
    if(state.grant && (!state.grantKey||parentState.grants?.[state.grant]!==state.grantKey))return false;
    if(state.grant==='auto'&&!p.autoSeasons||state.grant==='include'&&!p.includeSeasons)return false;
    // 订阅状态由异步巡检记录。恢复后用实际队列确认，保留真实暂停、授权令牌和改名保护。
    if(downloads.isPaused?.(source,parentId)||
       parentState.status==='downloadPaused'&&!downloads.isSeasonActive?.(source,parentId))return 'paused';
    return true;
  }
  function parentAuthorized(uid,source,state){
    return parentPermission(uid,source,state)===true;
  }
  // 仅跨进程继续原清单。旧队列没有派发者时必须能唯一对应到原订阅和已核实的分集。
  downloads?.setSubscriptionResume?.((source,id,grant,pending)=>{
    const rows=grant?null:siblings.all(source,id);
    if(!grant&&rows.length!==1)return null;
    const uid=grant?grant.owner:rows[0].owner;
    const initial=read.get(uid,source,id);
    if(!canDownload||stopped||!initial||grant&&grant.revision!==initial.revision)return null;
    const initialState=JSON.parse(initial.state);
    const tracked=new Set(initialState.tracked||[]);
    if(!allowsDelivery(prefsOf(initial))||!mayObserve(uid,source)||!mayQueue(uid,source)||
        migrationBlocked(source,id)||downloads.hasPendingOrder?.(source,id)||initialState.orderRecoveryPending||
        !parentAuthorized(uid,source,initialState)||pending.some(ep=>!tracked.has(ep)))return null;
    let previous=initial.state,permitted={state:initialState,ids:tracked};
    return ep=>{
      if(stopped||!tracked.has(ep)||!mayObserve(uid,source)||!mayQueue(uid,source)||
          migrationBlocked(source,id)||downloads.hasPendingOrder?.(source,id))return false;
      const latest=read.get(uid,source,id);
      if(latest?.revision!==initial.revision||!allowsDelivery(prefsOf(latest)))return false;
      if(latest.state!==previous){
        const state=JSON.parse(latest.state);
        permitted={state,ids:new Set(state.tracked||[])};
        previous=latest.state;
      }
      return permitted.ids.has(ep)&&!permitted.state.orderRecoveryPending&&parentAuthorized(uid,source,permitted.state);
    };
  });
  function policy(uid,source,id,prefs,state){
    if(!prefs){
      const row=read.get(uid,source,id);
      prefs=prefsOf(row);state=row&&JSON.parse(row.state);
    }
    const sibling=uid&&read.get(0,source,id);
    const shared=sibling&&parentAuthorized(0,source,JSON.parse(sibling.state))?prefsOf(sibling):null;
    const parentBlocked=!mayObserve(uid,source)||!mayQueue(uid,source)||state&&!parentAuthorized(uid,source,state);
    const blocked=migrationBlocked(source,id)?'档案待核实':downloads?.hasPendingOrder?.(source,id)?'分集顺序待核对':
      downloads?.isPaused?.(source,id)?'下载已暂停':'';
    // 编辑时以候选规则代替本人旧行。共享目录还要服从其他独立订阅的原片保护。
    const keep=!!(prefs&&prefs.keepEpisodes!==false)||siblings.all(source,id).some(r=>r.owner!==uid&&JSON.parse(r.options).keepEpisodes!==false);
    const legacy=source==='hongguo'&&!prefs&&following?.get(uid,source,id)&&!seasonExcluded(uid,id);
    const library=legacy&&downloads?.getSettings?.()?.library;
    return resolvePolicy({personal:uid>0,source,prefs,shared,blocked,keep,parentBlocked,
      legacy:!!(legacy&&library?.detectSeasons&&library.autoDownloadSeasons),...libraryPolicy(source,id)});
  }
  // 仅解释这个子季的有效规则。共享和个人分别核实，绝不把显示结果当作派发授权。
  function releasePolicy(uid,parentIds,id){
    const source='hongguo';
    const eligible=owner=>{
      if(!mayObserve(owner,source)||!mayQueue(owner,source)||seasonExcluded(owner,id)||migrationBlocked(source,id)||downloads.hasPendingOrder?.(source,id)||
         downloads.isPaused?.(source,id)||libraryPolicy(source,id)?.excluded)return false;
      if(has(owner,source,id)){
        const a=policy(owner,source,id).actions;
        return a.autoUpdate||a.fillMissing;
      }
      return parentIds.some(parent=>{
        const p=policy(owner,source,parent);
        return p.actions.autoSeasons||p.origins.autoSeasons==='legacy';
      });
    };
    const shared=!!uid&&eligible(0);
    return {auto:shared||eligible(uid),shared};
  }
  const previews=new Map();
  const expired=()=>{throw fail("BUSY","预览已过期或范围已变化，请重新确认");};
  async function previewDetail(source,id,prefs){
    return catalog.detail(source,id,{metadataOnly:true,freshSeason:source==='hongguo',verifyIdentity:true,subscriptionMerge:prefs.mergeOnFinish});
  }
  function planned(uid,body,prefs,old,detail){
    const {source,id}=body;
    const ids=currentEpisodes(detail,source,id);
    if(body.template==='new'&&!prefs.fillMissing&&(detail.directoryPending||detail.provisional||
        detail.numberConflict||detail.countDisputed||detail.totalEpisodes>ids.length&&!detail.gapRanges?.length))
      throw fail('BAD_INPUT','目录尚未核实，暂不能确定仅追新增的起点');
    const table=source==='hongguo'?seasonTable(detail):null;
    const waitingSeasonTable=prefs.autoSeasons&&!prefs.includeSeasons&&canWaitForSeasons(detail);
    if((prefs.autoSeasons||prefs.includeSeasons)&&!waitingSeasonTable&&
        (!table?.current||detail.directoryPending||detail.provisional||detail.numberConflict))
      throw fail('BAD_INPUT','未取得可信分季目录，请选择单季订阅');
    const include=prefs.includeSeasons&&!prefsOf(old)?.includeSeasons;
    if(include&&!confirmedRows(table,body.confirmedSeasons))throw fail('BAD_INPUT','请先确认本次需要补齐的季');
    const scope=include?body.confirmedSeasons.map(({id,season,episodes,adult})=>({id,season,episodes,adult:!!adult})):[];
    const p=policy(uid,source,id,prefs);
    const digest=createHash('sha256').update(JSON.stringify([uid,source,id,old?.revision,prefs,p,scope,
      ids.map((id,i)=>[id,episodeNumber(detail.episodes[i])]),detail.gapRanges,detail.totalEpisodes,
      detail.gapLabel,detail.declaredEpisodes,detail.provisional,detail.countDisputed,detail.numberConflict,
      detail.directoryPending,detail.seasonLookupOk,waitingSeasonTable,detail.subscriptionComplete,detail.finished,detail.seasons?.map(s=>[s.id,s.season,s.episodes,s.playable,!!s.adult,s.status]),
      scope.map(s=>[read.get(uid,source,s.id)?.revision,seasonExcluded(uid,s.id)])])).digest('hex');
    return {digest,policy:p,episodes:ids.length,seasons:scope.length+1,...(waitingSeasonTable&&{waitingSeasonTable}),
      additional:scope.every(s=>s.episodes>0)?scope.reduce((n,s)=>n+s.episodes,0):null};
  }
  // 从首次请求目录到用户提交，全程观察本季和明确选中的子季，防止先添加再取消后旧确认复活。
  async function guarded(uid,body,run){
    authorize(uid);
    writable(uid,body?.source,body?.id);
    target(body?.source,body?.id);
    requireObservation(uid,body.source);
    const keys=new Set([saveKey(uid,body.source,body.id)]),ticket={stale:false};
    if(Array.isArray(body.confirmedSeasons))for(const row of body.confirmedSeasons){
      target(body.source,row?.id);
      keys.add(saveKey(uid,body.source,row.id));
    }
    for(const k of keys){
      if(!pendingSaves.has(k))pendingSaves.set(k,new Set());
      pendingSaves.get(k).add(ticket);
    }
    try{
      return await run(uid,body,()=>{
        authorize(uid);
        requireObservation(uid,body.source);
        if(ticket.stale)throw fail("BUSY","订阅已在其他窗口更改，请重新确认");
      },keys);
    }finally{
      for(const k of keys){
        const pending=pendingSaves.get(k);
        pending.delete(ticket);
        if(!pending.size)pendingSaves.delete(k);
      }
    }
  }
  const preview=(uid,body)=>guarded(uid,body,previewCurrent);
  async function previewCurrent(uid,body,currentSave,keys){
    authorize(uid);
    const {source,id}=body||{};
    target(source,id);
    const old=read.get(uid,source,id);
    const prefs=optionsFor(source,body,prefsOf(old));
    if(!body.template||body.template==='custom')return {policy:policy(uid,source,id,prefs),prefs};
    const initial=await previewDetail(source,id,prefs);
    currentSave();
    if(read.get(uid,source,id)?.revision!==old?.revision)expired();
    const {digest,...plan}=planned(uid,body,prefs,old,initial);
    if(downloads?.storageBudget){
      const active=allowsDelivery(prefs);
      try{
        plan.budget=await downloads.storageBudget({source,id,operation:'subscription',quality:prefs.quality,
          ids:active&&prefs.fillMissing?initial.episodes.map(ep=>String(ep.id)):[],
          merge:active&&prefs.mergeOnFinish,additional:active?plan.additional:0});
      }catch{plan.budget=null;}
      currentSave();
      if(read.get(uid,source,id)?.revision!==old?.revision)expired();
    }
    const previewId=randomUUID();
    for(const [key,p] of previews)if(p.until<=now()||previews.size>=128)previews.delete(key);
    previews.set(previewId,{keys,digest,owner:uid,source,id,until:now()+10*60_000});
    return {...plan,prefs,previewId};
  }
  function expose(row) {
    if (!row) throw fail("NOT_FOUND", "订阅不存在");
    const { source, vod_id: id, revision } = row;
    const s = JSON.parse(row.state);
    const paused = !row.enabled;
    const checking = !paused && checks.has(revision);
    const prefs = { ...defaults, ...JSON.parse(row.options) };
    const waitingSeasonTable = prefs.autoSeasons && s.waitingSeasonTable===true;
    const item={
      source, id, title: s.title || id, cover: s.cover || "", ...prefs, ...(s.adult && {adult:true}),
      availability: s.availability || (s.gapLabel ? "partial" : "unknown"),
      ...((s.orderRecoveryPending || s.autoOrderAudit?.result==="recoveryPending" || downloads?.hasPendingOrder?.(source,id)) ? { orderPending:true } : {}),
      delistChecks: s.delistChecks || 0,
      ...(s.premiere&&{premiere:s.premiere}),
      ...(s.premieredAt&&{premieredAt:s.premieredAt}),
      ...(s.premieredAt&&s.premiereSchedule&&{premiereSchedule:s.premiereSchedule}),
      effectiveIntervalHours: s.premiere?nextInterval(s.premiere,now())/HOUR:s.availability === "delisted" ? DELIST_HOURS : prefs.intervalHours,
      total: s.total || 0, done: s.done || 0, failed: s.failed || 0, finished: s.finished === true,
      status: paused ? "paused" : checking ? "checking" : s.status || "waiting",
      ...(waitingSeasonTable && {waitingSeasonTable}),
      message: paused ? "已暂停" : checking ? "正在检查" : [s.message || "等待首次检查",
        s.seasonNotice || (waitingSeasonTable && "等待红果官方关联分季"), s.gapLabel,
        s.autoOrderAudit?.failed ? "自动校正曾停止，需人工确认" : ""].filter(Boolean).join(" · "),
      ...(s.autoOrderAudit ? {autoOrderResult:s.autoOrderAudit.result,autoOrderAt:s.autoOrderAudit.at,autoOrderChanged:s.autoOrderAudit.changed||0} : {}),
      lastSuccessAt: s.observation?.checkedAt||0,
      ...(s.retryMode&&{retryMode:s.retryMode}),
      ...(s.status==='downloadPaused'&&{pauseReason:s.pauseReason||'manual'}),
      lastCheckAt: s.lastCheckAt || 0, nextCheckAt: paused ? 0 : row.next_check,
      ...(source==="hongguo" && s.expectedSeason ? { seasonParent:s.expectedSeason.parentId,
        seasonNumber:s.expectedSeason.season, seasonPending:!!s.newSeason } : {}),
      seasonSupported: source === "hongguo",
    };
    item.policy=policy(row.owner,source,id,{...prefs,enabled:!!row.enabled},s);
    item.policy.nextCheckAt=item.nextCheckAt;
    item.triage=seasonStatus(item);
    return item;
  }
  function list(uid) {
    authorize(uid);
    const {rated}=ratings();
    return byOwner.all(uid).filter(row=>!isArchivedSource(row.source)).map(row=>rated(expose(row)));
  }
  function remove(uid, source, id) {
    authorize(uid);
    requireObservation(uid,source);
    target(source, id);requireNoMigration(source,id);
    writable(uid,source,id);
    const row = read.get(uid, source, id);
    if (row) cache.delete(row.revision);
    erase.run(uid, source, id);
    changed(uid,source,id);
    return { ok: true };
  }
  function add(uid, source, id, prefs, state, nextCheck=now()) {
    writable(uid,source,id);
    requireNoMigration(source,id);
    if(prefs.autoSeasons)state.grants={auto:randomUUID()};
    const result=insert.run(uid, source, id, randomUUID(), legacyEnabled(prefs,state), JSON.stringify(prefs),
      JSON.stringify(state), nextCheck, now());
    if(result.changes)changed(uid,source,id);
    return result;
  }
  // 仅接受用户看到并确认的具体剧号、季号和集数，完整季表仍用于归属、基准与反查。
  function confirmedRows(table, rows) {
    if(!table?.current || !Array.isArray(rows) || !rows.length || rows.length>=table.playable.length)return null;
    const available=new Map(table.playable.map(s=>[s.id,s]));
    const {rated}=ratings(), selected=new Set();
    for (const row of rows) {
      const season=available.get(row?.id);
      if(!season || row.id===table.current.id || selected.has(row.id) || row.season!==season.season ||
          !Number.isSafeInteger(row.episodes) || row.episodes<0 || row.episodes!==(season.episodes||0) ||
          (rated(season,"hongguo").adult===true && row.adult!==true))return null;
      selected.add(row.id);
    }
    return selected;
  }
  const save=(uid,body)=>guarded(uid,body,saveCurrent);
  async function saveCurrent(uid,body,currentSave) {
    authorize(uid);
    const {source, id} = body || {};
    target(source, id);requireNoMigration(source,id);
    const previous = read.get(uid, source, id);
    const oldPrefs = previous && JSON.parse(previous.options);
    const prefs = optionsFor(source, body, oldPrefs);
    const before=previous&&JSON.parse(previous.state);
    if(body.premiere===true||before?.premiere){
      if(source!=='hongguo'||!premiereId(id)||previous&&!before.premiere||
         prefs.includeSeasons||body.confirmedSeasons||body.previewId||prefs.delivery==='manual'||
         body.template&&body.template!=='custom')
        throw fail('BAD_INPUT','请在红果首播预约中选择自动下载或仅提醒');
      if(prefs.delivery==='auto'&&!mayQueue(uid,source))throw fail('PROTECTED','当前账号没有下载权限');
      if(!previous){
        const d=await lookup(id);
        currentSave();
        requireNoMigration(source,id);
        if(stopped||has(uid,source,id))throw fail('BUSY','订阅状态已变化，请刷新');
        if(!verifiedPremiere(d,id))throw fail('BAD_INPUT','尚未核实首播预约，若已上线请重新打开详情');
        wishList.confirm(uid,body.wishKey,d);
        const at=now(),releaseText=d.premiere.releaseText||'';
        const state={title:d.title,cover:d.cover||'',...(isMature(d)&&{adult:true}),known:[],
          lastCheckAt:at,status:'waiting',message:releaseText||'等待红果公布首播日期',
          premiere:{status:'upcoming',releaseText},premiereKey:randomUUID()};
        const event=premiereEvent(uid,id,state,'reserved',at);
        const added=notices.commit(event,()=>{
          const saved=add(uid,source,id,prefs,state,at+nextInterval(state.premiere,at));
          if(saved.changes)wishList.consume(uid,body.wishKey);
          return saved;
        });
        if(!added.changes)expired();
        return expose(read.get(uid,source,id));
      }
      if(body.wishKey!==undefined)throw fail('BAD_INPUT','已预约，不能重复匹配心愿');
      if(!prefs.autoSeasons)delete before.grants;
      else before.grants??={auto:randomUUID()};
      cache.delete(previous.revision);
      update.run(randomUUID(),legacyEnabled(prefs,before),JSON.stringify(prefs),JSON.stringify(before),
        now(),uid,source,id);
      changed(uid,source,id);
      return check(uid,source,id);
    }
    if(body.wishKey!==undefined&&(source!=='hongguo'||previous))
      throw fail('BAD_INPUT','请在新剧详情确认心愿');
    let confirmed, initial;
    if(body.previewId||body.template&&body.template!=='custom'){
      const approval=previews.get(body.previewId);
      if(!approval||approval.owner!==uid||approval.source!==source||approval.id!==id||approval.until<=now())expired();
      previews.delete(body.previewId);
      initial=await previewDetail(source,id,prefs);
      currentSave();requireNoMigration(source,id);
      if(approval.until<=now()||planned(uid,body,prefs,previous,initial).digest!==approval.digest)expired();
    }
    if (Object.hasOwn(body,"confirmedSeasons")) {
      if (source!=="hongguo" || !prefs.includeSeasons || oldPrefs?.includeSeasons)
        throw fail("BAD_INPUT","仅在开启补其他季时提交确认清单");
      initial??=await previewDetail(source,id,prefs);
      currentEpisodes(initial,source,id);
      authorize(uid);
      requireNoMigration(source,id);
      currentSave();
      const current=read.get(uid,source,id);
      if(current?.revision!==previous?.revision || current?.state!==previous?.state)
        throw fail("BUSY","订阅已变化，请刷新后重新确认");
      if (!confirmedRows(seasonTable(initial),body.confirmedSeasons))
        throw fail("BAD_INPUT","季表或可见范围已变化，请重新核对其他季");
      confirmed=body.confirmedSeasons.map(({id,season,episodes,adult})=>({id,season,episodes,...(adult===true&&{adult:true})}));
    }
    const enabling=prefs.autoSeasons&&!oldPrefs?.autoSeasons;
    if(enabling && previous && !initial){
      initial=await previewDetail(source,id,prefs);
      currentSave();requireNoMigration(source,id);
      currentEpisodes(initial,source,id);
    }
    function applyBaseline(state,detail){
      // 将明确空表和开关同一次写入。正式季表首次出现时，只有当前剧号属于已见基准。
      if(!prefs.autoSeasons||enabling){
        delete state.waitingSeasonTable;
        delete state.deferredFollow;
        if(enabling){
          delete state.seasons;
          const table=seasonTable(detail);
          if(table?.current)state.seasons=table.playable.map(s=>s.id);
          else if(!prefs.includeSeasons)beginSeasonWait(state,detail);
        }
      }
      if(body.template==='new'&&!prefs.fillMissing){
        // 只把确认之后且实际获准派发的分集纳入重试，保留此前见过又暂时消失的身份。
        state.known=[...new Set([...(state.known||[]),...currentEpisodes(initial,source,id)])];
        state.baselineGaps=initial.gapRanges||[];
        state.grantedNew=[];
        state.attempts=[];
      }else if(prefs.fillMissing||body.template&&body.template!=='custom')delete state.grantedNew;
      return state;
    }
    if (previous) {
      cache.delete(previous.revision);
      const state = applyBaseline(JSON.parse(previous.state),initial);
      if(state.grants){
        if(!prefs.autoSeasons)delete state.grants.auto;
        if(!prefs.includeSeasons)delete state.grants.include;
      }
      if (!prefs.includeSeasons) {
        delete state.included;
        delete state.seasonNotice;
        delete state.confirmedSeasons;
      }
      if(confirmed)state.confirmedSeasons=confirmed;
      currentSave();
      // 单独编辑过的新季改按本季规则，不再享有首次自动补整季的隐含授权。
      if(state.newSeason||state.grant){
        state.childManaged=true;
        if(!prefs.fillMissing)state.newSeason=false;
      }
      update.run(randomUUID(), legacyEnabled(prefs,state), JSON.stringify(prefs), JSON.stringify(state), now(), uid, source, id);
      changed(uid,source,id);
    } else {
      // 只从服务端详情建立初始快照，不允许客户端注入剧名、视频地址、进度等。
      let d;
      try { d = initial || await catalog.detail(source, id, { subscriptionMerge: prefs.mergeOnFinish, ...(enabling&&{freshSeason:true}) }); }
      catch (error) {
        const signal = detailFailure(error);
        if (signal === "conflict") throw fail("EPISODE_CONFLICT", "分集编号冲突，暂时无法确认可下载的分集");
        if (signal === "restricted") throw fail("EPISODE_PERMISSION", "来源拒绝访问，无法取得分集");
        if (signal === "network") throw fail("EPISODE_NETWORK", "网络异常，无法取得分集");
        throw fail(error.code === "NOT_FOUND" ? "NOT_FOUND" : "UPSTREAM", reason(error));
      }
      if(d.premiere)throw fail('BAD_INPUT','新剧尚未上线，请使用首播预约');
      currentEpisodes(d, source, id);
      wishList.confirm(uid,body.wishKey,d);
      authorize(uid);
      currentSave();
      if (has(uid, source, id)) throw fail("BUSY", "该剧已订阅，请刷新列表");
      add(uid, source, id, prefs, applyBaseline({ title: d.title, cover: d.cover, ...(isMature(d)&&{adult:true}), ...(confirmed&&{confirmedSeasons:confirmed}) },d));
      wishList.consume(uid,body.wishKey);
      return check(uid, source, id, d);
    }
    return check(uid, source, id,initial);
  }

  // 特别篇可能先发布。只有同一订阅实见过的官方预约或本地复核过的预约，才能证明较小的季号是新上线。
  function confirmedReservation(row, table, target, release) {
    if (!table?.current || !target || target.id===row.vod_id || target.playable!==true || target.status ||
        !Number.isSafeInteger(target.episodes) || target.episodes<=0) return false;
    if (release) return typeof release.isCurrent==="function" && release.isCurrent()===true &&
      reservedSeason({...target,reservation:release.reservation}) && release.reservation.firstId===table.firstId;
    // 用户确认换位时，原位恰好已有核实的正片。它也可能比当前季的季号低。
    const confirmed=followLog?.snapshot?.(row);
    if(confirmed?.firstId===table.firstId&&confirmed.season===table.current.season&&confirmed.next.some(r=>
      r.reassigned&&r.available&&r.id===target.id&&r.season===target.season&&r.checkedEpisodes===target.episodes))return true;
    return followLog?.reserved?.({kind:"subscription",owner:row.owner,source:row.source,
      id:row.vod_id,started:row.created_at,revision:row.revision,firstId:table.firstId,
      parentSeason:table.current.season,target:target.id,season:target.season})===true;
  }

  function reviewChanges(row,detail,release){
    return followLog?.review?.({kind:"subscription",owner:row.owner,source:row.source,id:row.vod_id,
      started:row.created_at,rev:row.revision,rows:detail.seasons},
      id=>catalog.detail("hongguo",id,{metadataOnly:true,freshSeason:true}),release,
      new Set(JSON.parse(row.state).seasons));
  }

  function previousProtected(uid,previousId,id){
    const source="hongguo";
    return has(uid,source,previousId)||seasonExcluded(uid,previousId)||
      downloads.shelfTasks?.().some(t=>t.source===source&&t.seriesId===previousId||
        t.archiveSource===source&&t.archiveSeriesId===previousId)||
      [previousId,id].some(key=>libraryPolicy(source,key)?.excluded||migrationBlocked(source,key)||
        downloads.hasPendingOrder?.(source,key)||downloads.isPaused?.(source,key));
  }

  // 手动刷新只记录日历，不改订阅行、周期、派发基准或授权。分组只认同账号核实的红果首季。
  const calendarSource='hongguo';
  const seasonId=id=>typeof id==='string'&&/^[1-9]\d{9,29}$/.test(id);
  const published=r=>r?.playable===true&&!r.status&&Number.isSafeInteger(r.episodes)&&r.episodes>0;
  const blocked=message=>({state:'blocked',message,items:[]});
  function calendarAnchors(uid,{adult=false,permit=()=>true}={}){
    authorize(uid);
    if(!mayObserve(uid,calendarSource)||!followLog?.snapshot)return [];
    const groups=new Map(),{rated}=ratings();
    for(const row of byOwner.all(uid)){
      const {source,vod_id:id}=row;
      if(source!==calendarSource||!row.enabled||!seasonId(id)||!permit(source,id))continue;
      const state=JSON.parse(row.state);
      if(state.premiere||!adult&&rated({...state,source,id}).adult)continue;
      const snapshot=followLog.snapshot(row);
      const key=snapshot?.firstId||state.expectedSeason?.firstId||id;
      // 优先已见过预约或上线事件、开启追季的发起季，避免用刚入库的子季覆盖该季自己的上线记录。
      const score=(snapshot?8:0)+(snapshot?.next.some(r=>r.detected||r.reserved)?4:0)+
        (prefsOf(row).autoSeasons?2:0)+(state.newSeason?0:1);
      if(!groups.has(key)||score>groups.get(key).score)groups.set(key,{id,score});
    }
    return [...groups.values()].map(g=>g.id);
  }

  function calendarCurrent(uid,id,item,adult=false){
    if(stopped||!seasonId(id)||!mayObserve(uid,calendarSource))return false;
    const row=read.get(uid,calendarSource,id);
    if(!row?.enabled)return false;
    if(!item)return true;
    // 只读本地排期。消息中的旧选择必须仍是该系列唯一的新季，重新处理也要遵守清理和退订保护。
    const snap=followLog.snapshot(row);
    const child=snap?.next.find(r=>r.id===item.targetId&&r.season===item.season);
    if(!child?.detected||!child.available||child.stale||child.checkedEpisodes!==item.episodes||
       !adult&&child.adult||!calendarStatus(uid,id,item.targetId,child.previousId).downloadable)return false;
    const playable=[{id,season:snap.season},...snap.next.filter(r=>r.available)];
    return followLog.latestRelease(uid,{firstId:snap.firstId,playable})?.id===item.targetId;
  }

  function calendarStatus(uid,parentId,id,previousId){
    const source=calendarSource;
    const child=read.get(uid,source,id),state=child&&JSON.parse(child.state);
    const local=!!(state?.done>0);
    const queued=state?.status==='downloading';
    let reason='';
    if(local)reason='已有本地记录';
    else if(queued)reason='已加入下载';
    else if(!mayQueue(uid,source))reason='没有下载权限';
    else if((child&&!child.enabled)||state?.status==='downloadPaused')reason='本季已暂停';
    else if(seasonExcluded(uid,id)||libraryPolicy(source,id)?.excluded)reason='本季已取消或已清理';
    else if(previousId&&previousProtected(uid,previousId,id))reason='原预约存在历史记录或保护';
    else if([id,parentId].some(k=>migrationBlocked(source,k)||downloads.hasPendingOrder?.(source,k)||
        downloads.isPaused?.(source,k)))reason='档案或下载任务待处理';
    return {local,queued,downloadable:!reason,reason};
  }

  // 单个系列只读取一张发起季表。多选确认时按同样的规则反查目标，不使用浏览器提供的目录。
  async function inspectCalendar(uid,id,{adult=false,checkCurrent=()=>{}}={},selection){
    authorize(uid);
    const source=calendarSource;
    checkCurrent();
    if(stopped||!mayObserve(uid,source)||!seasonId(id)||!followLog?.snapshot)return blocked('订阅权限或来源已变化');
    if(shifts.active(uid,id))return blocked('正在处理本系列的季号调整');
    const row=read.get(uid,source,id);
    if(!row?.enabled)return blocked('订阅已暂停或取消');
    const state=JSON.parse(row.state),before=followLog.snapshot(row);
    const {rated}=ratings(),hidden=entry=>!adult&&rated(entry,source)?.adult;
    if(state.premiere||hidden({...state,source,id}))return blocked('本季暂不支持检查');
    const current=()=>{
      checkCurrent();
      const latest=read.get(uid,source,id);
      return !stopped&&!shifts.active(uid,id)&&mayObserve(uid,source)&&!!latest?.enabled&&latest.revision===row.revision&&
        latest.created_at===row.created_at&&followLog.snapshot(latest)?.stamp===before?.stamp;
    };
    const failed=message=>({state:'failed',message,items:[]});
    const changed=()=>blocked('订阅或排期已发生变化，请重新检查');
    let result;
    try{result=await catalog.loadSeasonCalendar(id,{fresh:true,local:true});}
    catch{return failed('红果季表暂时无法读取');}
    if(!current())return changed();
    if(result?.cached||result?.reason||!Array.isArray(result?.rows))
      return result?.reason==='invalid'?blocked('红果季表不完整'):failed('暂未取得最新红果季表');
    const {rows}=result;
    if(!rows.length&&!before&&!selection)return {state:'skipped',message:'暂无官方分季',items:[]};
    const table=seasonTable({id,seasons:rows});
    if(!published(table?.current)||hidden(table.current)||rows.some(r=>!seasonId(r.id)||
        r.source!=null&&r.source!==source||!published(r)&&!(r.playable===false&&r.episodes===0)))
      return blocked('官方分季表不完整或与原系列不一致');
    const review=shifts.detect(row,before,table,adult);
    if(review&&!selection)return {...blocked('平台季号发生变化，请核对后再调整'),review};
    if(state.expectedSeason&&seasonMismatch({id,seasons:rows},table,state.expectedSeason)||
        before&&(before.firstId!==table.firstId||before.season!==table.current.season||before.next.some(r=>
          rows.some(s=>s.id===r.id&&s.season!==r.season)||
          r.available&&!table.playable.some(s=>s.id===r.id&&s.season===r.season))))
      return blocked('官方分季表不完整或与原系列不一致');
    const sample={kind:'subscription',source,owner:uid,id,rev:row.revision,started:row.created_at,rows};
    const load=key=>catalog.detail(source,key,{metadataOnly:true,freshSeason:true});
    const changes=selection?new Map():await followLog.review(sample,load);
    if(!current())return changed();
    const known=new Set(state.seasons),items=[],confirmed=new Map();
    const baseline=(before?.next||[]).reduce((n,r)=>r.available?Math.max(n,r.season):n,table.current.season);
    // 旧单季的“明确无分季表”也是有效基准。查表失败或普通首次访问不具备这个标记。
    const firstTable=!before&&state.waitingSeasonTable===true&&state.deferredFollow===true&&
      state.observation?.verified>0&&known.size===1&&known.has(id)&&
      table.firstId===id&&table.current.season===1;
    const at=now(),discovered=new Set(),direct=new Set(),details=new Map();
    const detailFor=async key=>{
      if(!details.has(key))details.set(key,changes.get(key)?.detail || await load(key));
      return details.get(key);
    };
    for(const target of table.playable){
      if(target.id===id)continue;
      const prior=before?.next.find(r=>r.season===target.season),change=changes.get(target.id);
      if(change?.reason)return change.failed?failed(change.reason):blocked(change.reason);
      // 任意季号的明确预约都可转正。没有约过的旧季、首次基线或用户主动略过的季不列为新季。
      const booked=prior?.reserved&&!prior.available&&(prior.id===target.id||change?.detail);
      const newSeason=!prior&&target.season>baseline&&!known.has(target.id);
      if((before||firstTable)&&(booked||newSeason))discovered.add(target.id);
      // 特别篇先出、正季没有预约卡。只采信同系列上次完整目录之后该剧号的首次可见时间。
      const absentAt=prior?.id===target.id?prior.absentAt:!prior&&!known.has(target.id)&&before?.seasonsAt;
      if(!booked && target.season<baseline && Number.isSafeInteger(absentAt) && absentAt>=row.created_at &&
          absentAt<at && !hidden(target)){
        let d;
        try{d=await detailFor(target.id);}catch{return failed('本季上线日期暂时无法核实');}
        if(!current())return changed();
        if(Number.isSafeInteger(d?.seasonPublishedAt) && d.seasonPublishedAt>absentAt && d.seasonPublishedAt<=at){
          discovered.add(target.id);
          direct.add(target.id);
        }
      }
      if(selection&&prior&&prior.id!==target.id)return changed();
    }
    // 同批出现多季时从同剧号官网详情比较时间，不以季号或接口返回顺序打破平局。
    const officialTimes=new Map();
    for(const key of discovered){
      const target=table.playable.find(s=>s.id===key);
      if(hidden(target))continue;
      let d;
      try{d=await detailFor(key);}catch(error){
        return error?.code==='EPISODE_CONFLICT'?blocked('分集编号待核实'):failed('新季目录暂时无法读取，请稍后重试');
      }
      if(!current())return changed();
      if(Number.isSafeInteger(d?.seasonPublishedAt)&&d.seasonPublishedAt>0&&d.seasonPublishedAt<=at)
        officialTimes.set(key,d.seasonPublishedAt);
    }
    // 先确定整部剧的最新一季，最后才过滤权限、已下载和排队状态。绝不能递补到前一季。
    const latest=followLog.latestRelease(uid,table,discovered,at,officialTimes);
    if(selection&&(discovered.size||latest?.id!==selection.targetId))return changed();
    for(const target of table.playable){
      const {id:targetId,season}=target;
      if(targetId===id||(!discovered.has(targetId)&&latest?.id!==targetId))continue;
      const prior=before?.next.find(r=>r.season===season),change=changes.get(targetId);
      if(hidden(target)||!adult&&(prior?.adult||change?.adult))continue;
      const previousId=change?.previousId||prior?.previousId;
      const status=calendarStatus(uid,id,targetId,previousId);
      const offered=latest?.id===targetId&&status.downloadable;
      if(!discovered.has(targetId)&&(!offered||!prior?.detected||prior.id!==targetId))continue;
      if(selection&&(selection.season!==season||prior.checkedEpisodes!==target.episodes))return changed();
      let detail;
      try{detail=await detailFor(targetId);}
      catch(error){return error?.code==='EPISODE_CONFLICT'?blocked('分集编号待核实'):failed('新季目录暂时无法读取，请稍后重试');}
      if(!current())return changed();
      if(hidden(detail)||detail?.seasons?.some(s=>s.id===targetId&&hidden(s)))continue;
      const proof={reservation:{id:previousId,season,firstId:table.firstId},rows,
        parentId:id,parentSeason:table.current.season,target,detail};
      const verified=previousId?confirmsReservationRelease(proof):confirmsRelease(detail,rows,target);
      if(!verified||!detail.seasonLookupOk||detail.noSeasonTable||
          detail.seasons.some(s=>s.source!=null&&s.source!==source))return blocked('新季目录或分季归属尚未核实');
      const mature=!!(prior?.adult||change?.adult||rated(target,source).adult||rated(detail,source)?.adult||
        detail?.seasons?.some(s=>s.id===targetId&&rated(s,source)?.adult));
      if(prior?.publishedAt&&detail.seasonPublishedAt&&prior.publishedAt!==detail.seasonPublishedAt)return changed();
      confirmed.set(targetId,{publishedAt:officialTimes.get(targetId),episodes:target.episodes,adult:mature,direct:direct.has(targetId)});
      if(!offered)continue;
      if(selection){
        for(const key of [id,targetId,previousId])if(key&&await downloads.orderRecoveryPending?.(source,key))
          return blocked('分集文件改名尚待核实');
        const review=()=>current()&&calendarStatus(uid,id,targetId,previousId).downloadable&&
          followLog.latestRelease(uid,table)?.id===targetId;
        return review()?{state:'ready',detail:mature?{...detail,adult:true}:detail,review}:changed();
      }
      items.push({source,id,targetId,season,date:latest.date,title:target.title||detail.title||state.title,
        episodes:target.episodes,adult:mature,...status});
    }
    if(selection||!current())return changed();
    if(!followLog.observe({...sample,changes,confirmed,discovered}))return failed('日历暂未保存，请稍后重试');
    if(latest?.conflict)return blocked('多季同时发现或归属不符，暂不能核实最新一季');
    if(items.length){
      const item=items[0],saved=followLog.snapshot(row);
      const entry=saved?.next.find(r=>r.id===item.targetId&&r.season===item.season);
      const final=followLog.latestRelease(uid,table);
      if(!entry?.detected||entry.checkedEpisodes!==item.episodes||final?.id!==item.targetId)return changed();
      item.date=final.date;
      if(!calendarStatus(uid,id,item.targetId,entry.previousId).downloadable)items.length=0;
    }
    return {state:'ok',message:'已核对官方分季表',items};
  }
  const refreshCalendar=(uid,id,options)=>inspectCalendar(uid,id,options);
  const calendarDownload=(uid,selection,options)=>inspectCalendar(uid,selection?.id,options,selection);

  function observeSeasons(row, detail, prefs, state, table, seriesIntent, reviews) {
    const { owner: uid, vod_id: id, revision } = row;
    if(!mayQueue(uid,row.source)||!allowsDelivery(prefs))return;
    if(table?.current&&shifts.detect(row,followLog?.snapshot?.(row),table,true)){
      state.seasonNotice=seasonShiftNotice;
      return;
    }
    const release = seriesIntent?.release;
    const include = !release && prefs.includeSeasons && !state.included;
    // 初查未成功时保持无基准，直到取得明确空表或真实季表。已有基准不能被空响应清空。
    if(prefs.autoSeasons && !prefs.includeSeasons && !release)beginSeasonWait(state,detail);
    if (!table?.current) {
      if (include) state.seasonNotice = "暂未核实季表，下次检查再补其他季";
      else if (state.deferredFollow) {
        if (canWaitForSeasons(detail)) delete state.seasonNotice;
        else state.seasonNotice="官方分季关系暂未核实，下次检查时重试";
      }
      return;
    }
    if (state.deferredFollow && !verifiedRelease(detail,table)) {
      state.seasonNotice="分季或上线信息待核实，暂缓追季";
      return;
    }
    if (!release) delete state.seasonNotice;
    const scoped=include && state.confirmedSeasons;
    const selected=scoped && confirmedRows(table,scoped);
    if(scoped && !selected){
      state.seasonNotice="季表已变化，未补其他季，请重新核对";
      return;
    }
    const { playable, current, firstId } = table;
    const known = new Set(state.seasons);
    const baseline = known.size > 0;
    const handled = new Set(state.handledSeasons);
    const pending = [],late = new Set();
    known.add(id);
    const priorMax = seriesIntent?.discover ? playable.reduce((n,s)=>known.has(s.id) || seriesIntent.originalIds?.has(s.id) || has(uid,"hongguo",s.id) ? Math.max(n,s.season) : n,current?.season||0) : 0;
    for (const s of playable) {
      if (release && s.id !== release.seriesId) continue;
      const change=reviews?.get(s.id);
      if(change||release?.reservation?.previousId){
        // 换号候选在反查前不能写进已见清单，否则下次正常巡检会漏追。旧号的取消和删除同样有效。
        if(!change?.detail||detail.seasonLookupOk!==true||!detail.builtin||
            detail.countDisputed||detail.provisional||detail.directoryPending||detail.numberConflict){
          state.seasonNotice=change?.reason||"预约剧号已变更，分季信息待核实";
          reviews?.delete(s.id);
          continue;
        }
        if(known.has(change.previousId)||handled.has(change.previousId)||previousProtected(uid,change.previousId,s.id)){
          state.seasonNotice="原预约或新季存在历史记录或保护，暂缓追季";
          reviews.delete(s.id);
          continue;
        }
      }
      // 追季启用后只处理首次上线的季。单次整剧检查仍遵守原来的确认范围。
      const unseen=baseline&&!known.has(s.id);
      const newer=s.season>current.season&&(prefs.autoSeasons||seriesIntent?.discover&&s.season>priorMax);
      const booked=unseen&&!newer&&prefs.autoSeasons&&!detail.countDisputed&&!detail.provisional&&
        !detail.directoryPending&&!detail.numberConflict&&(!!change?.detail||confirmedReservation(row,table,s,release));
      if(booked)late.add(s.id);
      const fresh=unseen&&(newer||booked);
      // “见过”与“已纳入订阅”分开。旧版基准里的季可以补，已取消的子季不会反复加入。
      // 批次开始时存在但途中被取消的订阅（含本批刚创建后被取消）不能被本批重新建立。
      const canceledInBatch = seriesIntent?.originalIds?.has(s.id) && !has(uid,"hongguo",s.id);
      if (canceledInBatch) { seriesIntent.retired.add(s.id); handled.add(s.id); }
      if (seriesIntent?.retired?.has(s.id) && (include || fresh)) handled.add(s.id);
      if (s.id !== id && !handled.has(s.id) && !seriesIntent?.retired?.has(s.id) &&
          (selected ? selected.has(s.id) : include || fresh)) {
        if (!seasonExcluded(uid, s.id)) pending.push(s);
        handled.add(s.id);
      }
      known.add(s.id);
    }
    const changes = { seasons: [...known] };
    if (state.deferredFollow) {
      changes.waitingSeasonTable=undefined;
      const upcoming=detail.seasons.filter(s=>isOfficialReservation(s) && !known.has(s.id) &&
        !handled.has(s.id) && !has(uid,"hongguo",s.id) && !seasonExcluded(uid,s.id)).sort((a,b)=>a.season-b.season)[0];
      changes.seasonNotice=state.seasonNotice||(upcoming?"第 "+upcoming.season+" 季"+upcoming.status+"，上线后自动追季":undefined);
    }
    if (include) {
      changes.included = true;
      if(scoped)changes.confirmedSeasons=undefined;
    }
    if (handled.size) changes.handledSeasons = [...handled];
    if (!pending.length) {
      Object.assign(state, changes);
      return;
    }
    // 记录基准和创建子订阅同一事务提交，后续网络请求不占用事务。
    const insertedIds=[];
    const grant=include?'include':prefs.autoSeasons?'auto':'once';
    const grantKey=state.grants?.[grant]||randomUUID();
    changes.grants={...state.grants,[grant]:grantKey};
    db.exec("BEGIN");
    try {
      for (const s of pending) {
        const change=reviews?.get(s.id);
        // 已订阅（含暂停）的季由唯一键保留原设置。子季首次检查反查季表后才下载。
        // 由发起订阅的季持续发现新季。子季继承本季下载规则，不再逐级建立其他订阅。
        const inserted=add(uid, "hongguo", s.id, { ...prefs, includeSeasons: false, autoSeasons: false }, {
          title: s.title || detail.title, cover: s.cover, newSeason: true,
          ...(state.deferredFollow && {verifyRelease:true}),
          grant,grantKey,...((release||late.has(s.id))&&{fromCalendar:true}),...(selected&&{confirmedCount:s.episodes||0}),message: "等待核实分季信息",
          ...(change&&{previousSeasonId:change.previousId}),
          ...((change?.adult||isMature(s))&&{adult:true}),
          expectedSeason: { parentId: id, parentSeason: current.season, firstId, season: s.season },
        });
        if(inserted.changes) insertedIds.push(s.id);
      }
      persist.run(JSON.stringify({ ...state, ...changes }), release ? row.next_check : now(), uid, "hongguo", id, revision);
      db.exec("COMMIT");
      if(seriesIntent){
        seriesIntent.added=(seriesIntent.added||0)+insertedIds.length;
        seriesIntent.newIds=(seriesIntent.newIds||[]).concat(insertedIds);
        for(const childId of insertedIds)seriesIntent.originalIds?.add(childId);
      }
      Object.assign(state, changes);
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  // 排期只通知现有订阅。每个账号对同一新季最多额外复核一次，到原检查时间即失效。
  // 失败、暂停、处理中、尚无季表基准的订阅仍按原计划处理，既不消耗也不重置重试次数。
  function canObserve(row, seriesId) {
    if (!row?.enabled || !mayObserve(row.owner,row.source) || !mayQueue(row.owner,row.source) || !allowsDelivery(prefsOf(row)) || stopped || !canDownload || row.next_check <= now() ||
        JSON.parse(row.options).autoSeasons !== true || has(row.owner,"hongguo",seriesId) ||
        batches.get(row.owner)?.result.running || merging.has("hongguo|"+row.vod_id)) return false;
    const state=JSON.parse(row.state);
    if (!["complete","merged","waiting"].includes(state.status) ||
        !["available","restored","partial"].includes(state.availability) ||
        state.failed || state.mergeFailure || state.newSeason || state.orderRecoveryPending ||
        state.autoOrderAudit?.failed || state.autoOrderAudit?.handoff ||
        !Array.isArray(state.seasons) || !state.seasons.includes(row.vod_id) ||
        state.seasons.includes(seriesId) || seasonExcluded(row.owner,seriesId)) return false;
    return ![row.vod_id,seriesId].some(id=>migrationBlocked("hongguo",id) || downloads.hasPendingOrder?.("hongguo",id));
  }
  function notifyRelease({parentIds,seriesId,season,isCurrent,reservation}={}) {
    if(isCurrent&&isCurrent()!==true)return 0;
    const valid=id=>typeof id==="string" && /^[1-9]\d{0,29}$/.test(id);
    if (stopped || !canDownload || !valid(seriesId) || !Number.isInteger(season) || season<1 || season>999 ||
        (season===1&&!reservedSeason({id:seriesId,season,reservation})) ||
        !Array.isArray(parentIds) || parentIds.length>999 || parentIds.some(id=>id===seriesId || !valid(id))) return 0;
    let added=0;
    for (const id of new Set(parentIds)) for (const row of watching.all(id,now())) {
      const key=row.owner+"|"+seriesId;
      if (releases.has(key) || checks.has(row.revision) || !canObserve(row,seriesId)) continue;
      const {owner,source,vod_id,revision,next_check}=row;
      releases.set(key,{owner,source,vod_id,revision,expires:next_check,release:{seriesId,season,isCurrent,reservation}});
      added++;
    }
    return added;
  }

  // 共用订阅锁、官方季表、子季事务和反查流程。仅刷新本次目标，不提前追集、合并或校正父季。
  async function inspectRelease(row, intent) {
    const {owner,source,vod_id:id,revision}=row;
    const {seriesId,season,isCurrent}=intent.release;
    function current() {
      if (stopped||isCurrent&&isCurrent()!==true) return false;
      const fresh=read.get(owner,source,id);
      return fresh?.revision===revision && fresh.next_check===row.next_check && fresh.state===row.state &&
        canObserve(fresh,seriesId);
    }
    if (!current()) return;
    const d=await catalog.detail(source,id,{metadataOnly:true,freshSeason:true});
    const table=seasonTable(d);
    const target=table?.playable.find(s=>s.id===seriesId);
    const state=JSON.parse(row.state);
    if (!table?.current || target?.season!==season ||
        (season<=table.current.season && !confirmedReservation(row,table,target,intent.release)) ||
        target.playable!==true || target.status || !Number.isSafeInteger(target.episodes) || target.episodes<=0 ||
        (state.expectedSeason && (!state.expectedSeason.parentSeason || seasonMismatch(d,table,state.expectedSeason))) ||
        d.directoryPending || d.provisional || d.numberConflict || !currentEpisodes(d,source,id).length || !current()) return;
    const reviews=await reviewChanges(row,d,intent.release);
    if(!current())return;
    const files=await downloads.inspectSeries(source,id,d);
    if (files.active || files.paused || files.orderPending || await downloads.orderRecoveryPending?.(source,id) || !current()) return;
    observeSeasons(row,d,JSON.parse(row.options),state,table,intent,reviews);
  }

  async function inspect(row, initial, automatic, seriesIntent) {
    if (seriesIntent?.release) return inspectRelease(row,seriesIntent);
    const { owner: uid, source, vod_id: id, revision } = row;
    const prefs = JSON.parse(row.options);
    const state = JSON.parse(row.state);
    const previousCheck = state.lastCheckAt;
    const dispatchKey=JSON.stringify([source,id]);
    const revoke=()=>{if(shouldRun())dispatch.revoke(dispatchKey,uid);};
    const parentAllows=()=>parentAuthorized(uid,source,state);
    const shouldRun = () => !stopped && mayObserve(uid,source) && (!seriesIntent?.valid || seriesIntent.valid()) && read.get(uid, source, id)?.revision === revision;
    const siblingsSafe=()=>siblings.all(source,id).every(r=>{
      const options=JSON.parse(r.options);
      return !options.mergeOnFinish && !options.autoSeasons;
    });
    const allowed=()=>mayQueue(uid,source)&&allowsDelivery(prefs)&&parentAllows()&&shouldRun();
    const autoOrderAllowed=()=>allowed() && siblingsSafe();
    const period = prefs.intervalHours * HOUR;
    let calendarSample,notice;
    function record(status, message, delay = period, retryMode) {
      if (stopped || !mayObserve(uid,source)) return;
      state.status = status;
      if(retryMode)state.retryMode=retryMode;else delete state.retryMode;
      if(status!=='downloadPaused')delete state.pauseReason;
      state.message = message;
      if (status !== "downloading") cache.delete(revision);
      const written=notices.commit(notice,()=>persist.run(JSON.stringify(state), now()+delay,uid,source,id,revision));
      notice=null;
      if(written.changes&&calendarSample){followLog.observe(calendarSample);calendarSample=null;}
    }
    function inspectPremiere(d,failure){
      const at=now();
      const result=updatePremiere(state,id,d,d&&seasonTable(d),at,failure);
      if(d&&isMature(d))state.adult=true;
      if(result.action)notice=premiereEvent(uid,id,state,result.action,at,
        result.action==='released'?{releaseText:result.releaseText}:{});
      if(state.premiere){
        record('waiting',result.message,nextInterval(state.premiere,at));
        return false;
      }
      // 必须先提交首播转换，再沿用原版补集、重试、顺序保护和跨账号去重。
      if(!shouldRun())return false;
      state.total=d.episodes.length;
      if(allowed()){
        state.premiereClaim=true;
        // 停服期间首季和续季可能一起上线。首季是唯一已确认的起点，子季仍按原规则反查。
        if(prefs.autoSeasons&&!d.noSeasonTable)state.seasons=[id];
      }
      record('waiting','已核实首播目录',POLL);
      return shouldRun();
    }
    // 可用性独立于任务状态。仅详情接口能判断来源状态，下载、磁盘和合并异常不能作为下架证据。
    function absent(signal, verifiedCount = 0) {
      if(['conflict','empty','restricted','gone'].includes(signal))revoke();
      const time = state.lastCheckAt = now();
      // 能取得目录但集号冲突，不能继续沿用旧的下架判断和 24 小时周期。
      const confirmed = state.availability === "delisted" && signal !== "conflict";
      const hadEpisodes = !!state.known?.length || !!state.done;
      if (signal === "gone" && hadEpisodes) {
        // 同一轮手动刷新、重复保存、热缓存结果都不能加速累计。
        if (!state.delistChecks || time - state.lastEvidenceAt >= HOUR) {
          state.delistChecks = Math.min(DELIST_CHECKS, (state.delistChecks || 0) + 1);
          state.lastEvidenceAt = time;
        }
      } else if (!confirmed) {
        delete state.delistChecks;
        delete state.lastEvidenceAt;
      }
      if (confirmed || state.delistChecks >= DELIST_CHECKS) {
        state.availability = "delisted";
        record("waiting", "本地文件保留，每天复查一次，可手动检查是否恢复", DELIST_HOURS * HOUR);
      } else if (hadEpisodes && (signal === "gone" || signal === "missing")) {
        state.availability = "suspected";
        record("waiting", signal === "gone" ?
          "来源报告剧目不可用，已核对 " + state.delistChecks + "/" + DELIST_CHECKS + " 次，保留本地文件" :
          "暂时找不到剧目，尚未确认下架，按原间隔复查");
      } else if (signal === "conflict" || signal === "restricted") {
        state.availability = signal;
        const conflict = verifiedCount ? "仅核实 " + verifiedCount + " 集，完整顺序待确认，暂停下载并按原间隔复查" :
          "暂无可核实的集号，暂停下载，按原间隔复查";
        record("waiting", signal === "conflict" ? conflict :
          "来源拒绝访问，保留本地文件并按原间隔复查");
      } else {
        state.availability = signal === "network" ? "network" : "unavailable";
        record("waiting", signal === "network" ? "访问来源失败，按原间隔重试" :
          "暂未取得有效片单，按原间隔复查");
      }
    }
    if (!shouldRun()) return;
    if(!parentAllows()){
      record("waiting","发起季已暂停或取消授权，可单独编辑本季订阅");
      return;
    }
    try {
      // 下载中的复查只看本地文件。缓存寿命不超过正常的检查间隔。
      const warm = automatic && cache.get(revision);
      let d,recheck;
      try {
        const fresh=!!(state.newSeason&&state.expectedSeason&&source==='hongguo');
        if(fresh&&(state.fromCalendar||state.verifyRelease||state.previousSeasonId)){
          // 建立子订阅并非下载凭据，派发前直接核对最新的父表和子表。
          const expected=state.expectedSeason;
          const parent=await catalog.detail(source,expected.parentId,{metadataOnly:true,freshSeason:true});
          const table=seasonTable(parent);
          if(!shouldRun())return;
          if(!parentAllows()||table?.current?.season!==expected.parentSeason||table.firstId!==expected.firstId||
              (state.previousSeasonId&&(parent.source!==source||parent.id!==expected.parentId||
                !parent.builtin||parent.seasonLookupOk!==true))||
              (state.verifyRelease && (String(parent.id)!==expected.parentId || parent.source!==source || !verifiedRelease(parent,table)))||
              !table.playable.some(s=>s.id===id&&s.season===expected.season&&s.playable===true&&!s.status&&s.episodes>0)||
              parent.directoryPending||parent.provisional||parent.numberConflict||parent.countDisputed){
            revoke();record("waiting","最新父季表未确认上线，暂缓下载");return;
          }
          if(state.previousSeasonId)recheck={
            reservation:{id:state.previousSeasonId,season:expected.season,firstId:expected.firstId},
            parentId:expected.parentId,parentSeason:expected.parentSeason,rows:parent.seasons,
            target:table.playable.find(s=>s.id===id)};
        }
        d = state.premiere ? await lookup(id,automatic) : initial || (!fresh&&warm && warm.until > now() ? warm.detail : await catalog.detail(source, id, {
          subscriptionMerge:prefs.mergeOnFinish,metadataOnly:automatic||!!seriesIntent,...((fresh||state.deferredFollow)&&{freshSeason:true})
        }));
      } catch (error) {
        if (error?.code === "BUSY") throw error;
        if (shouldRun()){
          if(state.premiere)inspectPremiere(null,detailFailure(error)||'missing');
          else absent(detailFailure(error));
        }
        return;
      }
      if (!shouldRun()) return;
      if(recheck&&(!confirmsReservationRelease({...recheck,detail:d})||previousProtected(uid,state.previousSeasonId,id))){
        revoke();record("waiting","预约剧号变更，归属、目录或历史保护待核实，暂缓下载");return;
      }
      let ids;
      if(state.premiere){
        if(!d)return inspectPremiere(null,'missing');
        if(!d.premiere&&d.source===source&&d.id===id){
          try{ids=currentEpisodes(d,source,id);}
          catch{return inspectPremiere(null,'conflict');}
        }
        if(!inspectPremiere(d))return;
      }
      ids??=currentEpisodes(d,source,id);
      if (isMature(d))state.adult=true;
      if (!ids.length) {
        if (d.numberConflict || d.directoryPending) return absent("conflict");
        // 仅追新集的订阅首次遇到空片单时仍建立空基准，后续首次上线的分集属于新增。
        state.known ??= [];
        absent("empty");
        return;
      }
      let deferredSeasonTable;
      if (d !== warm?.detail) {
        state.lastCheckAt = now();
        if (source === "hongguo") {
          const diagnostic = {};
          const table = seasonTable(d, diagnostic);
          const expected = state.expectedSeason;
          let mismatch = expected && seasonMismatch(d, table, expected, diagnostic);
          if(!mismatch && state.newSeason && state.verifyRelease && !verifiedRelease(d,table))
            mismatch="新季的分集或上线信息待核实";
          // 旧候选没有父季号。不能用子表自己的说法给自己作证，首次核对时重新查询原父表。
          if (expected && !mismatch && expected.parentSeason == null) {
            let rows;
            try { rows = await catalog.loadSeasons(expected.parentId, { local:true, fresh:true }); }
            catch { /* 保留原候选与订阅基准，等下次复查。 */ }
            if (!shouldRun()) return;
            const parent = seasonTable({ id:expected.parentId, seasons:rows });
            if (!parent?.current || parent.firstId !== expected.firstId ||
                !parent.playable.some(s => s.id === id && s.season === expected.season)) {
              mismatch = "尚未从父季表核实本季归属";
            } else {
              const proof = { ...expected, parentSeason:parent.current.season };
              mismatch = seasonMismatch(d, table, proof, diagnostic);
              if (!mismatch) state.expectedSeason = proof;
            }
          }
          if(!mismatch&&state.newSeason&&state.fromCalendar&&expected?.season<expected?.parentSeason&&
            (table.current.playable!==true||table.current.status||!(table.current.episodes>0)||
             d.countDisputed||d.numberConflict||d.provisional||d.directoryPending))
            mismatch="预约季的分集或归属待核实";
          if(!mismatch&&state.newSeason&&!state.childManaged&&state.confirmedCount!=null){
            const n=state.confirmedCount;
            if(!n||table.current.episodes!==n||ids.length>n||d.totalEpisodes>n)
              mismatch="分季集数与上次确认不符，请单独编辑本季确认";
          }
          if (mismatch) {
            revoke();
            record("waiting", mismatch + "，暂缓下载", Math.min(period, 5 * 60_000));
            return;
          }
          if (seriesIntent?.discover && table?.current) seriesIntent.table = table;
          deferredSeasonTable={table};
        }
      }
      // 目录未能交叉核实时，保留上一轮的集号、完成数、缺口和重试基准。
      // 不更新下载器的改名判断，待下个订阅周期用新目录复核。
      if (d.directoryPending) {
        state.total ??= ids.length;
        return absent("conflict", ids.length);
      }
      // 已见过的片单变短时保留原先的完整性基准，禁止据残缺目录触发自动合并。
      const available = new Set(ids);
      let baseline = state.known, retiredPreviews;
      // 旧版可能把官网临时预览当成正式 ID。只有正式目录完整且没有真实 ID 丢失时才区分。
      // 有本地文件、活动任务或手动取消记录时仍保留原保护，不按位置推测两类 ID 的对应关系。
      const preview = ep => /^v1_[A-Za-z0-9_-]{20,40}$/.test(ep);
      const hasPreviews = source === "hongguo" && baseline?.some(preview);
      if (hasPreviews && d.builtin && d.finished && d.subscriptionComplete &&
          !d.numberConflict && !d.countDisputed && !d.provisional && !d.gapLabel && !d.gapRanges?.length &&
          d.totalEpisodes === ids.length && d.episodes.every((e,i) => /^[1-9]\d{9,29}$/.test(ids[i]) && episodeNumber(e) === i+1) &&
          baseline.every(ep => available.has(ep) || preview(ep))) {
        const temporary = baseline.filter(preview);
        const prior = await downloads.inspectSeries(source, id, {source, id, episodes:temporary.map(id => ({id}))});
        if (!shouldRun()) return;
        if (!prior.active && !prior.done.some(preview) && !prior.canceled.some(preview)) {
          retiredPreviews = temporary;
          baseline = baseline.filter(ep => !preview(ep));
          if (!baseline.length) baseline = undefined; // 只有预览时，首次正式片单仍遵循“只追新”规则。
        }
      }
      const dropped = (baseline || []).filter(ep => !available.has(ep));
      // 旧版本可能从错误的分集标题推高了补集上限。仅当官方完整核验且旧 ID
      // 一个未少时才放弃这个额外上限，仍使用原范围识别本轮新核实的旧集。
      const corrected = state.conflictThrough > ids.length && source === "hongguo" &&
        d.numberRepaired && d.finished && d.subscriptionComplete &&
        !d.numberConflict && !d.countDisputed && !d.provisional && !d.gapLabel && !d.gapRanges?.length &&
        !dropped.length && d.totalEpisodes === ids.length && d.episodes.every((e,i) => episodeNumber(e) === i + 1);
      const conflictFloor = corrected ? 0 : state.conflictThrough || 0;
      const partial = !!d.numberConflict || !!d.countDisputed || !!d.gapLabel || !!d.gapRanges?.length ||
        d.totalEpisodes > ids.length || conflictFloor > ids.length || dropped.length > 0;
      const restored = ["suspected", "delisted"].includes(state.availability) ||
        (d === warm?.detail && state.availability === "restored");
      delete state.delistChecks;
      delete state.lastEvidenceAt;
      Object.assign(state, {
        title: d.title || state.title, cover: d.cover || state.cover, gapLabel: d.gapLabel || "",
        gapRanges: d.gapRanges?.length ? d.gapRanges : undefined,
        finished: d.finished === true || (partial && state.finished === true),
        total: Math.max(ids.length, Number(d.totalEpisodes) || 0, conflictFloor, dropped.length ? state.total || 0 : 0),
        availability: d.provisional ? "partial" : d.numberConflict ? "conflict" : partial ? "partial" : restored ? "restored" : "available",
      });
      if(d!==warm?.detail && !d.provisional && !d.numberConflict){
        if(followLog&&!d.countDisputed&&!d.directoryPending&&d.source===source&&String(d.id)===id)
          calendarSample={kind:'subscription',owner:uid,source,id,rev:revision,started:row.created_at,
            prev:Math.max(state.observation?.verified||0,state.known?.length||0),verified:ids.length,
            rows:d.seasonLookupOk===false?undefined:d.seasons};
        state.observation={checkedAt:state.lastCheckAt,verified:ids.length,
          listed:Number(d.declaredEpisodes)||Number(d.totalEpisodes)||0};
      }
      // 额外反查在读取本地文件状态前完成。网络等待结束后仍须重验本次订阅和队列权限。
      const reviews=deferredSeasonTable?.table?.current&&!d.numberConflict&&!d.provisional&&await reviewChanges(row,d);
      if(!shouldRun())return;
      if(!mayQueue(uid,source)||!allowsDelivery(prefs)){
        // 仅更新观测基准，不触发下载器的顺序写入、合并、重试和其他季订阅。
        if(calendarSample)calendarSample.changes=reviews;
        state.known=[...new Set([...(state.known||[]),...ids])];
        if(deferredSeasonTable?.table?.current)state.seasons=deferredSeasonTable.table.playable.map(s=>s.id);
        record("waiting",prefs.delivery==='notify'?'只发送站内提醒，不自动下载':'已停止本订阅的自动下载');
        return;
      }
      if(!parentAllows())return record("waiting","发起季授权已变化，暂缓下载");
      const files = await downloads.inspectSeries(source, id, d);
      if (!shouldRun()) return;
      // 仅原生恢复清单仍在/无法排除时阻止后续会写入文件的工作；普通检查仍可继续。
      // 其他失败只阻止自动改号，人工预览/确认保持原入口。
      state.orderRecoveryPending=!!(await downloads.orderRecoveryPending?.(source,id));
      if (state.orderRecoveryPending) {
        revoke();
        if (state.autoOrderAudit?.failed)state.autoOrderAudit.result="recoveryPending";
        record("waiting","自动校正尚有恢复清单，请人工核对");
        return;
      }
      if (!shouldRun()) return;
      if (files.orderPending || d.provisional) {
        revoke();
        // 仅站点订阅的周期巡检允许自动改号；成功后退出本轮，不接续下载/合并。
        if (files.orderPending && automatic && !warm && uid===0 && !partial &&
            !files.active && !files.merged && files.done.length>0 && files.done.length<=ids.length &&
            !files.failed.length && !files.canceled.length && downloads.tryAutoRepairOrder &&
            Array.isArray(state.known) && !dropped.length && !state.autoOrderAudit?.failed &&
            siblingsSafe()) {
          try {
            const result=await downloads.tryAutoRepairOrder(source,id,d,{
              shouldRun:autoOrderAllowed,expectedDone:files.done,
              beforeApply(signature,{partial,done,roster,localIds}) {
                if (!autoOrderAllowed() || state.autoOrderAudit?.signature===signature) return false;
                state.autoOrderAudit={signature,at:now(),failed:true,result:"attempted",
                  ...(partial&&{partial:true,handoff:true,done,roster,localIds})};
                record("waiting","自动核对已记录，未完成时请人工核对");
                return true;
              }
            });
            if (result.ok && shouldRun()) {
              state.autoOrderAudit={...state.autoOrderAudit,failed:false,result:"complete",changed:result.changed};
              state.done=result.done;
              record("waiting","已自动校正 "+result.changed+" 个分集，按原间隔复查");
              return;
            }
            if (result.archivePending) {
              state.autoOrderAudit={...state.autoOrderAudit,result:"archivePending",changed:result.changed};
              state.done=result.done;
              record("waiting","分集已校正，分季档案尚待核验");
              return;
            }
            if (result.recoveryPending) {
              state.autoOrderAudit={...state.autoOrderAudit,result:"recoveryPending"};
              record("waiting","自动校正尚有恢复清单，请人工核对");
              return;
            }
          } catch {
            if (state.autoOrderAudit?.failed) {
              state.autoOrderAudit={...state.autoOrderAudit,result:"stopped"};
              record("waiting","自动校正停止，请到文件管理核对");
            }
            else record("waiting","自动校正条件未满足，请到文件管理核对");
            return;
          }
        }
        // 保留原 ID 快照和重试状态，待用户处理或目录核实后重新对比。
        record("waiting", files.orderPending ? "请在本地观看的文件管理中核对后继续" :
          "当前可手动下载，暂不自动补集和合并");
        return;
      }
      if (hasPreviews && !retiredPreviews && !files.active) {
        record("waiting", "旧预览记录与正式分集尚待核对，保留原文件及取消记录");
        return;
      }
      // 部分本地校正的文件已改号但档案落盘尚未确认时，先恢复档案检查点。
      // 否则 orderPending 变 false 后，不能直接进入自动补集。
      let partialHandoff=false;
      if (state.autoOrderAudit?.partial && state.autoOrderAudit.handoff) {
        const audit=state.autoOrderAudit;
        let confirmed=false;
        try {
          if (!partial&&!files.active&&!files.merged&&!files.failed.length&&!files.canceled.length)
            confirmed=!!(await downloads.verifyPartialOrderArchive?.(source,id,d,{
              shouldRun:autoOrderAllowed,expectedDone:files.done,roster:audit.roster,originalIds:audit.localIds
            }));
        } catch { /* 档案/锁/保存无法核实，继续等待 */ }
        if (!shouldRun()) return;
        if (!confirmed || audit.failed) {
          if (confirmed) {
            state.autoOrderAudit={...audit,failed:false,result:"complete"};
            state.done=files.done.length;
          }
          record("waiting",confirmed?"已核验校正后的分季档案，按原间隔复查":"分集已校正，来源或分季档案尚待核验");
          return;
        }
        partialHandoff=true;
      }
      if(!parentAllows())return record("waiting","发起季授权已变化，暂缓下载");
      if(deferredSeasonTable&&!files.paused&&!d.numberConflict&&!d.directoryPending){
        if(!shouldRun()||!allowed())return;
        if(calendarSample)calendarSample.changes=reviews;
        observeSeasons(row,d,prefs,state,deferredSeasonTable.table,seriesIntent,reviews);
      }
      const seen = new Set(baseline);
      const done = new Set(files.done);
      const canceled = new Set(files.canceled);
      const grantedNew=state.grantedNew&&new Set(state.grantedNew);
      if(grantedNew){
        for(const ep of done)grantedNew.delete(ep);
        for(const ep of canceled)grantedNew.delete(ep);
        state.grantedNew=[...grantedNew];
      }
      const failed = new Set(files.failed.filter(ep => available.has(ep) && !done.has(ep) && !canceled.has(ep) &&
        (!grantedNew||grantedNew.has(ep))));
      let stored = 0;
      if (dropped.length) {
        // 上游缺失但磁盘仍有的分集计入已下载，不能混入本轮的下载、重试或合并参数。
        const previous = await downloads.inspectSeries(source, id, { source, id, episodes: dropped.map(id => ({ id })) });
        if (!shouldRun()) return;
        stored = previous.done.filter(ep => !available.has(ep)).length;
      }
      state.done = done.size + stored;
      state.total = Math.max(state.total, state.done);
      state.failed = failed.size;
      function progress(message) {
        if (cache.size >= 32) cache.delete(cache.keys().next().value);
        cache.set(revision, { detail: d, until: state.lastCheckAt + period });
        record("downloading", message, POLL);
      }
      if (files.paused) {
        state.pauseReason=files.pauseReason==='space'?'space':'manual';
        record("downloadPaused",files.pauseReason==="space" ?
          "空间不足，下载已暂停。空间充足后自动继续。" : "下载已暂停，请到下载任务继续或取消。");
        return;
      }
      const authorized=()=>allowed()&&!migrationBlocked(source,id)&&!downloads.hasPendingOrder?.(source,id);
      // known 是见过的目录；tracked 才是要维护的分集。关闭追更后到来的新集
      // 不进入补集范围，除非用户手动下载了它，或恢复自动追更并开启补集。
      const tracked = new Set(state.tracked);
      // 首次订阅时已公布但集号待核实的集属于补集范围。只认后续核实的明确集号，
      // 不以列表下标补位，也不把关闭追更后才上线的分集纳入。
      if (source === "hongguo" && d.numberConflict && (!state.known || state.newSeason) &&
          Number.isSafeInteger(d.totalEpisodes) && d.totalEpisodes > ids.length)
        state.conflictThrough = d.totalEpisodes;
      // 订阅时已经明确的缺口属于补集。仅追更时不把补回的旧集当作刚上线的新集。
      if ((!state.known || state.newSeason) && d.gapRanges?.length) state.baselineGaps = d.gapRanges;
      const filled = new Set();
      for (const [i,ep] of ids.entries()) {
        const recovered = state.conflictThrough &&
          (episodeNumber(d.episodes[i]) ?? Infinity) <= state.conflictThrough;
        if (!seen.has(ep) && (recovered || wasGap(state.baselineGaps, d.episodes[i]))) filled.add(ep);
        if (!baseline || state.newSeason || prefs.autoUpdate || done.has(ep) || filled.has(ep)) tracked.add(ep);
      }
      const fresh = ids.filter(ep => !done.has(ep) && !failed.has(ep) && !canceled.has(ep) &&
        (state.newSeason || (prefs.fillMissing && tracked.has(ep)) ||
          (prefs.autoUpdate && (grantedNew?.has(ep) || baseline && !seen.has(ep) && !filled.has(ep)))));
      if (files.active || downloads.hasReservedSeason&&dispatch.has(dispatchKey) || merging.has(source + "|" + id)) {
        // 与首次派发使用相同的候选规则，重查时保留同版本已派发但仍符合最新目录的分集。
        if(dispatch.has(dispatchKey)){
          const prior=dispatch.prior(dispatchKey,uid);
          const approved=new Set(fresh);
          for(const ep of prior)if(available.has(ep)&&!done.has(ep)&&!canceled.has(ep))approved.add(ep);
          dispatch.join(dispatchKey,uid,[...approved],authorized);
        }
        progress("正在下载或合并本季");
        return;
      }
      // 失败重试独立于补集。前三次短重试后，只有本季空闲且仍缺失时才启动下一轮等待。
      const attempts = new Map(state.attempts);
      for (const ep of done) attempts.delete(ep);
      for (const ep of canceled) attempts.delete(ep);
      const retry = [];
      let nextRetry = Infinity, periodic = false;
      for (const ep of failed) {
        if (!prefs.retryFailed) continue;
        const attempt = attempts.get(ep) || { count: 0 };
        const slow = attempt.count >= RETRY_DELAYS.length;
        if (slow) {
          // 旧版已到上限的订阅沿用上次检查时间。保留起点，修改间隔不重新计时。
          attempt.since ??= state.status === "failed" && previousCheck != null ? previousCheck : now();
          attempt.due = attempt.since + period;
        } else {
          attempt.due ??= now() + RETRY_DELAYS[attempt.count];
        }
        attempts.set(ep, attempt);
        if (now() >= attempt.due) retry.push(ep);
        else if (attempt.due < nextRetry) {
          nextRetry = attempt.due;
          periodic = slow;
        }
      }
      const selected = fresh.concat(retry);
      if (selected.length) {
        const grant=dispatch.register(dispatchKey,uid,selected,authorized);
        try{
          await downloads.create({
            source,id,mode:"selection",episodeIds:selected,quality:prefs.quality,merge:false,
            subscription:true,subscriptionDetail:d,shouldRun:()=>selected.every(grant.stillAuthorized),...grant,
            subscriptionGrant:{owner:uid,revision},
            parentPaused:()=>shouldRun()&&parentPermission(uid,source,state)==='paused',
          });
        }catch(error){
          grant.onAuthorizationEnd();
          // 手动重试可能在本轮查盘后抢先入队或落盘。仅复核原重试范围，不重派、不消耗次数。
          if(!retry.length||fresh.length||partialHandoff||!["BUSY","BAD_INPUT"].includes(error?.code)||
              !authorized()||await downloads.orderRecoveryPending?.(source,id))throw error;
          const current=await downloads.inspectSeries(source,id,d);
          if(!authorized()||current.orderPending||current.paused||current.merged)throw error;
          if(current.active&&error.code==="BUSY"){
            state.done=current.done.length+stored;
            state.failed=current.failed.length;
            return progress("正在下载或合并本季");
          }
          const verified=new Set(current.done),skipped=new Set(current.canceled);
          const settled=ep=>verified.has(ep)||skipped.has(ep);
          if(current.active||current.failed.length||!retry.every(settled))throw error;
          state.done=verified.size+stored;
          state.failed=0;
          state.attempts=[...attempts].filter(([ep])=>!settled(ep));
          if(grantedNew)state.grantedNew=[...grantedNew].filter(ep=>!settled(ep));
          if(skipped.size)return record("waiting","已跳过手动取消的分集");
          if(!partial&&!dropped.length&&!d.numberConflict&&d.subscriptionComplete&&state.finished&&state.total===ids.length&&
              ids.every(ep=>verified.has(ep))&&(!prefs.mergeOnFinish||ids.length<2))
            return record("complete","本季已完结，分集已齐全");
          return record("waiting","重试分集已补齐，稍后复查本季",POLL);
        }
        if (!shouldRun()) return;
        if(grantedNew)state.grantedNew=[...new Set([...grantedNew,...fresh])];
        if(seriesIntent)seriesIntent.queued=true;
        if(state.premieredAt&&!state.premiereQueuedAt){
          state.premiereQueuedAt=now();
          notice=premiereEvent(uid,id,state,'queued',state.premiereQueuedAt);
        }
        // 只有成功入队才消耗一次机会。再次失败后按检查间隔重试，不重开短重试。
        for (const ep of retry) attempts.set(ep, { count: Math.min(attempts.get(ep).count + 1, RETRY_DELAYS.length) });
      }
      // 已成功入队或明确跳过才推进基准。短暂消失后重新出现的旧集不当作新集。
      if (partialHandoff) {
        // 没有获准的新分集时不创建任务，但仍须在锁中完成档案检查点的安全释放。
        if (!selected.length) {
          let released=false;
          try {released=!!(await downloads.verifyPartialOrderArchive?.(source,id,d,{
            shouldRun:autoOrderAllowed,expectedDone:files.done,roster:state.autoOrderAudit.roster,
            originalIds:state.autoOrderAudit.localIds,release:true
          }));} catch {}
          if (!shouldRun()) return;
          if (!released) {record("waiting","分季档案交接尚待核验");return;}
        }
        delete state.autoOrderAudit.handoff;
      }
      if (!partial) { delete state.conflictThrough; delete state.baselineGaps; }
      if (retiredPreviews) state.legacyPreviewIds = [...new Set([...(state.legacyPreviewIds || []), ...retiredPreviews])];
      state.known = [...new Set([...seen, ...ids])];
      state.tracked = [...tracked];
      state.attempts = [...attempts];
      state.newSeason = false;
      if (!prefs.mergeOnFinish || files.merged) delete state.mergeFailure;
      if (selected.length) {
        progress("已加入下载队列，共 " + selected.length + " 集");
      } else if (failed.size) {
        const suffix = !prefs.retryFailed ? "，自动重试已关闭" :
          periodic ? "，每 " + prefs.intervalHours + " 小时巡检重试" : "，稍后自动重试";
        record("failed", failed.size + " 集下载失败" + suffix, Math.min(period, nextRetry - now()),
          !prefs.retryFailed?'off':periodic?'periodic':'short');
      } else if (done.size < ids.length) {
        record("waiting", canceled.size ? "已跳过手动取消的分集" : "等待新增分集");
      } else if (dropped.length) {
        record("waiting", "来源暂未列出 " + dropped.length + " 集，其中 " + stored + " 集仍在本地，继续定时检查");
      } else if (d.numberConflict) {
        record("waiting", "已下载所有已核实分集，按原间隔复查其余集号");
      } else if (files.merged) {
        record("merged", "本季已合并为长视频");
      } else if (partial || !d.subscriptionComplete || !state.finished || ids.length !== state.total) {
        record("waiting", done.size < state.total ? "已下载所有可用分集，等待来源开放其余分集" :
          prefs.mergeOnFinish ? "已下载所有可用分集，等待确认完结" : "已下载所有可用分集");
      } else if (!prefs.mergeOnFinish || ids.length < 2) {
        record("complete", "本季已完结，分集已齐全");
      } else {
        const previous = state.mergeFailure;
        if (previous?.canceled) {
          record("waiting", "已取消合并，重新开启完结合并后再试");
          return;
        }
        if (previous && (!prefs.retryFailed || previous.count > RETRY_DELAYS.length || previous.due > now())) {
          const delay = prefs.retryFailed && previous.due ? Math.min(period, previous.due - now()) : period;
          record("failed", !prefs.retryFailed ? "合并失败，自动重试已关闭" :
            previous.due ? "合并失败，分集已保留，稍后重试" : "合并失败，已达重试上限", delay, prefs.retryFailed&&previous.due>now()?"short":"off");
          return;
        }
        // 共享目录内，任何订阅要求保留原始分集时都不自动清理。
        const shouldKeep = () => stopped || !allowed() || libraryPolicy(source,id).protectedSeason ||
          siblings.all(source, id).some(r => JSON.parse(r.options).keepEpisodes!==false);
        // 合并可能排在长下载之后。先返回待处理状态，FFmpeg 结束后按原订阅版本回写；
        // 同一季其他检查只能看进度，不会抢占任务或覆盖这个回调。
        const key = source + "|" + id;
        record("downloading", "正在合并本季长视频", POLL);
        cache.delete(revision);
        merging.add(key);
        const run = async () => {
          try {
            await downloads.mergeSeries(source, id, d, { keepEpisodes: shouldKeep(), shouldRun:allowed, shouldKeep });
            if (!shouldRun()) return;
            delete state.mergeFailure;
            record("merged", "本季已合并为长视频");
          } catch (error) {
            if (!shouldRun()) return;
            if (error.code === "BUSY") {
              progress("等待本季其他任务结束");
              return;
            }
            if(error.space){
              record("waiting","可用空间不足，已推迟合并并保留分集，将按订阅间隔复查",period);
              return;
            }
            const count = (previous?.count || 0) + 1;
            const delay = RETRY_DELAYS[count - 1];
            const canceled = !!error.canceled;
            const retrying = !canceled && delay && prefs.retryFailed;
            const message = canceled ? "已取消合并，重新开启完结合并后再试" :
              (retrying ? "合并失败，分集已保留，稍后重试" : "合并失败，请检查分集是否完整、格式是否一致");
            state.mergeFailure = { count, canceled, due: delay ? now() + delay : 0 };
            record(canceled ? "waiting" : "failed", message, retrying ? delay : period, retrying?"short":undefined);
          } finally {
            merging.delete(key);
          }
        };
        run().catch(() => console.warn(JSON.stringify({ event: "subscription_merge_status_failed" })));
      }
    } catch (error) {
      if (shouldRun()) {
        if (error.code === "EPISODE_CONFLICT") return absent("conflict");
        state.lastCheckAt = now();
        record("failed", reason(error), error.code === "BUSY" ? POLL : period, error.code==="BUSY"?"short":undefined);
      }
    }
  }

  // 同一订阅合并重复请求。不同账号的同一作品串行核对同一媒体库。
  async function check(uid, source, id, initial = null, automatic = false, seriesIntent = null) {
    authorize(uid);
    target(source, id);requireNoMigration(source,id);
    if(automatic&&(blockedByClear(uid,source,id)||source==='hongguo'&&shifts.active(uid,id)))return;
    writable(uid,source,id);
    const row = read.get(uid, source, id);
    if(!requireObservation(uid,source,automatic)){
      if(row?.enabled&&!stopped)deferObservation(row);
      return;
    }
    if (!row?.enabled || stopped) return expose(row);
    const key = source + "|" + id;
    const { revision } = row;
    if (merging.has(key)) {
      // 长时间排队的合并不占用每次扫描的名额，其他账号也不会重复发起。
      const state = { ...JSON.parse(row.state), status: "downloading", message: "正在合并本季长视频" };
      persist.run(JSON.stringify(state), now() + POLL, uid, source, id, revision);
      return expose(read.get(uid, source, id));
    }
    const active=checks.get(revision);
    if (active && (seriesIntent || active.releaseOnly)) {
      // 新季专项核验不能替代恰好同时到来的手动追更。专项失败也不能吞掉本次请求。
      if (active.releaseOnly) await active.job.catch(()=>{});
      else await active.job;
      if (stopped || read.get(uid,source,id)?.revision!==revision) return expose(read.get(uid,source,id));
      return check(uid, source, id, initial, automatic, seriesIntent);
    }
    if (!checks.has(revision)) {
      const previous = locks.get(key) || Promise.resolve();
      const job = previous.catch(() => {}).then(() => inspect(row, initial, automatic, seriesIntent)).finally(() => {
        checks.delete(revision);
        if (locks.get(key) === job) locks.delete(key);
        if(!stopped&&!mayObserve(uid,source))deferObservation(row);
      });
      checks.set(revision, {job, releaseOnly:!!seriesIntent?.release});
      locks.set(key, job);
    }
    await checks.get(revision).job;
    if(!requireObservation(uid,source,automatic))return;
    return expose(read.get(uid, source, id));
  }

  // 每个账号同时只运行一个系列检查；已结束的摘要短时保留，关闭网页不会中断任务。
  const batches = new Map();
  function seriesStatus(uid,{hideAdult=false,permit}={}) {
    authorize(uid);
    const job = batches.get(uid);
    if (!job || (job.end && now()-job.end > HOUR) || permit&&!permit(job.source)) return null;
    if (hideAdult) {
      // 摘要统计覆盖整批。混合批次不按推算重分配数量，运行时仅保留互斥提示。
      const {rated}=ratings();
      for(const [id,row] of job.members) {
        if(rated(expose(read.get(uid,job.source,id)||row)).adult)
          return job.result.running ? {running:true,hidden:true} : null;
      }
    }
    return {...job.result,issues:[...job.result.issues]};
  }
  async function checkSeries(uid, source, id) {
    authorize(uid);
    target(source,id);
    requireObservation(uid,source);
    const original = read.get(uid,source,id);
    if (!original) throw fail("NOT_FOUND","订阅不存在");
    // 下载历史的隐藏开关不改变已确认的归属。只在内部计算成员，仍按本账号的订阅交集检查。
    const tasks = (await downloads.downloadGroups(null, { includeHidden:true })).tasks;
    authorize(uid);
    requireObservation(uid,source);
    writable(uid,source,id);
    if (stopped || read.get(uid,source,id)?.revision!==original.revision) throw fail("BUSY","订阅已变化，请刷新");
    const groupMap = new Map();
    for (const task of tasks) {
      if (task.source!==source || !task.library?.groupId || !task.library.season) continue;
      const k=String(task.seriesId), lib=task.library, prev=groupMap.get(k);
      if (!groupMap.has(k)) groupMap.set(k,lib);
      else if (prev?.groupId!==lib.groupId || prev?.season!==lib.season) groupMap.set(k,null);
    }
    const ownerRows=byOwner.all(uid).filter(r=>r.source===source);
    const group=groupMap.get(id)?.groupId;
    const members=new Map(ownerRows.filter(r=>r.vod_id===id || (group && groupMap.get(r.vod_id)?.groupId===group)).map(r=>[r.vod_id,r]));
    // 由本账号订阅发现流程生成的父子关系，仅用于查找已订阅成员；绝不作为新季入队凭据。
    if(source==="hongguo"){
      const byId = new Map(ownerRows.map(r=>[r.vod_id,r]));
      const rootOf = r=>JSON.parse(r.state).expectedSeason?.parentId;
      for (const r of [...members.values()]) {
        const parent=byId.get(rootOf(r)); if(parent) members.set(parent.vod_id,parent);
      }
      // 入口若是尚无下载任务的候选季，沿已保存的父季找到原本的本地已分组成员。
      const knownGroups=new Set([...members.keys()].map(k=>groupMap.get(k)?.groupId).filter(Boolean));
      for (const r of ownerRows) if(knownGroups.has(groupMap.get(r.vod_id)?.groupId))members.set(r.vod_id,r);
      for (const r of ownerRows) if(members.has(rootOf(r)))members.set(r.vod_id,r);
    }
    const previous=batches.get(uid);
    if (previous?.result.running) {
      if(previous.source===source && [...members.keys()].some(k=>previous.members.has(k)))return seriesStatus(uid);
      throw fail("BUSY","另一个系列正在检查，请稍后再试");
    }
    if(source!=="hongguo" && members.size===1) throw fail("BAD_INPUT","此来源暂无可核验的分季关联");
    const sorted=[...members.values()].sort((a,b)=>{
      const rank=r=>!r.enabled?4:JSON.parse(r.options).autoSeasons?0:JSON.parse(r.state).expectedSeason?2:1;
      return rank(a)-rank(b)||(groupMap.get(a.vod_id)?.season||999)-(groupMap.get(b.vod_id)?.season||999);
    });
    const anchor=sorted.find(r=>r.enabled);
    if(!anchor)throw fail("BAD_INPUT","各季均已暂停，未发起检查");
    const result={running:true,total:members.size,checked:0,added:0,paused:0,attention:0,waiting:0,issues:[],queued:0,discovery:source==="hongguo"?"pending":"unsupported"};
    for(const [owner,job] of batches)if(job.end && now()-job.end>HOUR)batches.delete(owner);
    const job={source,members,result,end:0}; batches.set(uid,job);
    const valid=()=>!stopped && mayObserve(uid,source) && read.get(uid,source,id)?.revision===original.revision;
    const retired = new Set(), originalIds=new Set(ownerRows.map(row=>row.vod_id));
    for (const row of members.values()) for(const seen of JSON.parse(row.state).handledSeasons||[]){
      if(!read.get(uid,source,seen))retired.add(seen);
    }
    const run=async()=>{
      const levels=new Map([...groupMap].map(([k,v])=>[k,v?.season]));
      const limit=Math.max(999,members.size);
      const overflow=new Set();
      function append(id,season){
        const row=read.get(uid,source,id);
        if(!row || members.has(id)) return;
        if(members.size>=limit){overflow.add(id);return;}
        levels.set(id,season||JSON.parse(row.state).expectedSeason?.season);
        members.set(id,row);result.total=members.size;
      }
      const note=(row,msg,waiting=false)=>{
        if(waiting)result.waiting++;else result.attention++;
        result.issues.push({season:levels.get(row.vod_id)||JSON.parse(row.state).expectedSeason?.season||0,
          id:row.vod_id,reason:msg,waiting});
      };
      const inspectOne=async(row,intent)=>{
        if(!valid()){result.paused++;return;}
        Object.assign(intent,{valid,retired,originalIds});
        const current=read.get(uid,source,row.vod_id);
        if(!current || current.revision!==row.revision || !current.enabled){result.paused++;return;}
        try {
          const item=await check(uid,source,row.vod_id,null,false,intent);
          if (!valid() || read.get(uid,source,row.vod_id)?.revision!==row.revision || item.status==="paused") {result.paused++;return;}
          result.checked++;
          if(item.triage.kind==='action')note(row,item.message);
          else if(item.triage.kind==='wait')note(row,item.message,true);
        } catch {note(row,"本季未能完成检查，请刷新后复查");}
        finally {
          result.added+=intent.added||0;
          for(const childId of intent.newIds||[])append(childId);
          if(intent.queued)result.queued++;
        }
      };
      const intent={discover:source==="hongguo"};
      await inspectOne(anchor,intent);
      if(intent.discover) {
        result.discovery=intent.table?"verified":"unverified";
        // 根季观察产生的新订阅、或此前无下载记录的子季，仍需以自己的详情反查后才能下载。
        for (const s of intent.table?.playable||[]) {
          levels.set(s.id,s.season);
          append(s.id,s.season);
        }
      }
      result.total=members.size;
      const finished=new Set([anchor.vod_id]);
      while(!stopped){
        const next=[...members].filter(([k])=>!finished.has(k)).sort(([a],[b])=>(levels.get(a)||999)-(levels.get(b)||999))[0];
        if(!next)break;
        const [k,row]=next;finished.add(k);await inspectOne(row,{});
      }
      if(overflow.size){result.attention+=overflow.size;result.issues.push({season:0,id,reason:"超过本次检查上限，剩余已新增季保留常规巡检"});}
    };
    run().catch(()=>{result.attention++;}).finally(()=>{result.running=false;job.end=now();});
    return seriesStatus(uid);
  }

  async function scanGroup(newSeason) {
    if (scanning.has(newSeason) || stopped || !canDownload) return;
    scanning.add(newSeason);
    try {
      const jobs = due.all(...archivedSources, now(), newSeason);
      if (!newSeason) {
        // 普通任务优先，每轮只借一个空位。已尝试的通知保留到常规巡检，避免重复唤醒。
        let added=false;
        for (const [key,hint] of releases) {
          if (hint.expires<=now()) { releases.delete(key); continue; }
          if (hint.sent || added || jobs.length>=16) continue;
          hint.sent=true;
          jobs.push(hint);
          added=true;
        }
      }
      const worker = async () => {
        while (jobs.length && !stopped) {
          const r = jobs.shift();
          if (read.get(r.owner, r.source, r.vod_id)?.revision !== r.revision||migrationBlocked(r.source,r.vod_id)) continue;
          if (r.release && checks.has(r.revision)) continue;
          try { await check(r.owner, r.source, r.vod_id, null, true, r.release ? {release:r.release} : null); }
          catch (error) {
            if (error.code !== "NOT_FOUND") console.warn(JSON.stringify({ event: "subscription_check_failed" }));
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(newSeason ? 1 : 3, jobs.length) }, worker));
    } finally { scanning.delete(newSeason); }
  }
  // 新增子季按插入顺序逐一检查，下载并发仍由下载器控制。普通订阅独立调度。
  async function scan() {
    if(stopped||!canDownload)return;
    notices.flush();
    await Promise.all([scanGroup(0),scanGroup(1),wishList.scan()]);
  }
  // 手动重试原任务后重新观察本季，不清空已消耗的自动重试次数，也不恢复暂停的订阅。
  function retryStarted(source, id) {
    if (canDownload && !stopped && source && !isArchivedSource(source) && id&&!migrationBlocked(source,id)) wake.run(now(), source, id);
  }
  function start() {
    if (timer || stopped || !canDownload) return;
    timer = setInterval(() => {
      scan().catch(() => console.warn(JSON.stringify({ event: "subscription_scan_failed" })));
    }, 5000);
    timer.unref();
  }
  function stop() {
    stopped = true;
    shifts.clear();
    clearInterval(timer);
    cache.clear();
    dispatch.stop();
    releases.clear();
  }
  async function withMemberClear(uid,groups,fn){
    authorize(uid);
    const keys=new Set(groups.map(g=>JSON.stringify([g.source,g.seriesId])));
    const rows=byOwner.all(uid);
    const involved=(owner,s,id)=>owner===uid||keys.has(JSON.stringify([s,id]));
    if(!uid||stopped||clearing||batches.get(uid)?.result.running||
       [...pendingSaves.keys()].some(k=>involved(...JSON.parse(k)))||
       rows.some(row=>checks.has(row.revision))||
       groups.some(g=>locks.has(g.source+'|'+g.seriesId)||merging.has(g.source+'|'+g.seriesId)))
      throw fail('BUSY','订阅正在变动，请稍后重试');
    // 若旧库状态无法解析，在动任何文件前终止。不要把异常旧行改成默认配置。
    try{
      for(const row of rows)for(const field of [row.options,row.state]){
        const value=JSON.parse(field);
        if(!value||typeof value!=='object'||Array.isArray(value))throw new Error();
      }
    }catch{throw fail('PROTECTED','原有订阅资料待核实，未清理视频');}
    const hold=clearing={uid,keys};
    try{
      // 仅在文件回收核验后，由调用方在移除片单引用的同一次 SQLite 事务中调用。
      return await fn(()=>{
        if(stopped||clearing!==hold)throw fail('BUSY','清理已中止');
        for(const row of byOwner.all(uid)){
          const {source,vod_id:id,revision}=row;
          const prefs=prefsOf(row),state=JSON.parse(row.state);
          Object.assign(prefs,{template:'custom',delivery:prefs.delivery==='manual'?'manual':'notify',
            autoUpdate:false,fillMissing:false,retryFailed:false,autoSeasons:false,includeSeasons:false});
          delete state.grants;delete state.confirmedSeasons;delete state.grantedNew;
          if(state.grant||state.newSeason){state.childManaged=true;state.newSeason=false;}
          update.run(randomUUID(),legacyEnabled(prefs,state),JSON.stringify(prefs),JSON.stringify(state),
            row.next_check,uid,source,id);
          dispatch.revoke(JSON.stringify([source,id]),uid);
          releases.delete(uid+'|'+id);cache.delete(revision);changed(uid,source,id);
        }
        // 原追剧不删除。未订阅的老追剧也不能绕过本次操作重新派发，显式订阅可解除排除。
        if(following)db.prepare(`INSERT OR IGNORE INTO hongguo_season_exclusions(owner,vod_id)
          SELECT f.user_id,f.vod_id FROM follows f WHERE f.user_id=? AND f.source='hongguo' AND NOT EXISTS
          (SELECT 1 FROM subscriptions s WHERE s.owner=f.user_id AND s.source=f.source AND s.vod_id=f.vod_id)`).run(uid);
      });
    }finally{clearing=null;}
  }
  const busy=()=>!!(shifts.busy()||wishList.busy()||checks.size||locks.size||merging.size||scanning.size||clearing||
    [...batches.values()].some(batch=>batch.result.running));
  return { seasonShiftCurrent:shifts.current,reviewSeasonShift:shifts.review,
    startSeasonShift:shifts.start,seasonShiftStatus:shifts.status,
    calendarCurrent,calendarAnchors,refreshCalendar,calendarDownload,busy,withMemberClear,list,hasPremiere,wishes:wishList.list,wish:wishList.change, save, preview, policy, releasePolicy, dispatch,setLibraryPolicy:fn=>{libraryPolicy=fn;}, check, checkSeries, seriesStatus, remove, has, seasonExcluded, start, stop, scan, retryStarted, notifyRelease };
}
