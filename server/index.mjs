import { isArchivedSource } from "./source-archive.mjs";
import {createFollowCalendar} from './follow-calendar.mjs';
import {releaseHold} from './release-hold.mjs';
import {createTelevision} from './television.mjs';
import {createFamily} from './permissions.mjs';
import {createPlaySessions} from './play-sessions.mjs';
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { provider, setHongguoRules } from "./provider.mjs";
import { SourceManager } from "./sources/manager.mjs";
import { createPosterCache } from "./poster-cache.mjs";
import { createCatalog } from "./catalog.mjs";
import {createPlaylists} from './playlists.mjs';
import { createServer } from "./http.mjs";
import { createBackups } from './backup.mjs';
import { createRestore } from './restore-preview.mjs';
import { createMaintenance } from './maintenance.mjs';
import { acquireLibraryLock } from './restore-lock.mjs';
import { createPlayMetrics } from "./play-metrics.mjs";
import { createMonitor } from "./monitor.mjs";
import { createRecommend } from "./recommend.mjs";
import { createAccountAccess } from './account-access.mjs';
import { randomBytes } from 'node:crypto';
import { importSharedProgress } from './shared-progress.mjs';
import { openDb } from "./db.mjs";
import { UserStore } from "./users.mjs";
import { transcodeEncoderInfo } from "./transcode.mjs";
import { createTranscodeSettings } from "./transcode-settings.mjs";
import { shutdownLocalHls } from "./local-hls.mjs";
import { shutdownHlsTranscode } from "./hls-tc.mjs";
import { shutdownAllSdkPlayback } from "./sdk-playback.mjs";
import { createSubscriptions } from "./subscriptions.mjs";
import { createSeasonMonitor } from "./season-monitor.mjs";
import { createOffline } from "./offline.mjs";
import {createNoticeCenter} from "./notice-center.mjs";
import {createDownloadNotices} from "./download-notices.mjs";
import { createDownloads } from "./downloads.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// 直接启动及容器启动均以当前安装版本为准，不读取可写数据目录中的应用代码。
const pkg = JSON.parse(fs.readFileSync(new URL("./package.json", import.meta.url), "utf8"));
const version = process.env.APP_VERSION && process.env.APP_VERSION !== "dev"
  ? String(process.env.APP_VERSION)
  : String(pkg.version || "0.0.0");

const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || "0.0.0.0";
const DATA_DIR = process.env.DATA_DIR || path.join(ROOT, "data");

const BUILTIN_DIR = process.env.SOURCES_DIR || path.join(ROOT, "sources", "builtin");
// 仅供本进程的下载器回连媒体接口。每次启动更换，旧站点口令不再是任何网页的凭据。
const mediaSecret = randomBytes(32).toString('hex');
const MAX_STREAMS = Number(process.env.MAX_STREAMS || 6);
const SOURCE_AUTO_UPDATE = process.env.SOURCE_AUTO_UPDATE !== "0";
const updateIntervalHours = Number(process.env.SOURCE_UPDATE_INTERVAL_HOURS);
const SOURCE_UPDATE_INTERVAL_HOURS = Number.isFinite(updateIntervalHours) && updateIntervalHours > 0 ? updateIntervalHours : 24;
const updateStartDelaySeconds = Number(process.env.SOURCE_UPDATE_START_DELAY_SECONDS);
const SOURCE_UPDATE_START_DELAY_SECONDS = Number.isFinite(updateStartDelaySeconds) && updateStartDelaySeconds >= 0 ? updateStartDelaySeconds : 15;

// 播放通道监控：定时抽检和状态变化站内通知，默认每小时一轮。
const PLAYBACK_MONITOR = process.env.PLAYBACK_MONITOR !== "0";
const monitorMinutes = Number(process.env.PLAYBACK_MONITOR_INTERVAL_MINUTES);
const PLAYBACK_MONITOR_INTERVAL_MINUTES = Number.isFinite(monitorMinutes) && monitorMinutes >= 1 ? monitorMinutes : 60;
const alertThreshold = Number(process.env.PLAYBACK_ALERT_THRESHOLD);
const PLAYBACK_ALERT_THRESHOLD = Number.isFinite(alertThreshold) && alertThreshold >= 1 ? Math.floor(alertThreshold) : 3;
const ALERT_WEBHOOK_URL = ""; // 2.4 只写入站内通知。

if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) {
  console.error("PORT 无效: " + process.env.PORT);
  process.exit(1);
}

const releaseLock=acquireLibraryLock(DATA_DIR);
process.on('exit',releaseLock);
const db = openDb(DATA_DIR);
const factory = JSON.parse(fs.readFileSync(new URL("./sources/hub-factory.json",import.meta.url),"utf8"));
const sources = new SourceManager({ builtinDir: BUILTIN_DIR, dataDir: DATA_DIR, db, hub:{version:pkg.version,factory} });
import {createPosterMonitor} from "./poster-probes.mjs";
setHongguoRules(sources.get("hongguo").rules,sources.get("hongguo").poster);
const posterCache = createPosterCache({ dir: path.join(DATA_DIR, "online-posters") });
let television;
const catalog = createCatalog({ provider, sources,observeDirectory:(s,id)=>television?.observeDirectory(s,id) });
// 下载落盘目录就在数据卷里（compose 把 NAS 目录挂到 /app/data），因此「保存到 NAS」无需额外配置。

let downloadNotices,noticeCenter;
const downloads = createDownloads({
  onEvent:event=>downloadNotices?.onEvent(event),
  migrationMode: "v2",
  sourceHealth:sources.health,
  posterCache,
  catalog,
  provider,
  dataDir: DATA_DIR,
  deferQueueStart: true,
  backupDir:process.env.AIKAN_BACKUP_DIR,
  onSpaceResume:(source,id)=>subscriptions.retryStarted(source,id),
  mayResumeSpace:()=>!closing&&!releaseReview.held&&!backups?.busy(),
  restoreQueue: true,
  ffmpeg: process.env.FFMPEG_PATH || "ffmpeg",
  selfBase: "http://127.0.0.1:" + PORT,
  token: () => mediaSecret,
  concurrency: Number(process.env.DOWNLOAD_CONCURRENCY) === 1 ? 1 : 2,
});
const monitor = PLAYBACK_MONITOR
  ? createMonitor({
    sourceHealth:sources.health,
    provider,
    catalog,
    intervalMs: PLAYBACK_MONITOR_INTERVAL_MINUTES * 60 * 1000,
    threshold: PLAYBACK_ALERT_THRESHOLD,
    webhookUrl: ALERT_WEBHOOK_URL,
    version,
  })
  : null;
const users = new UserStore(db);
const access=createAccountAccess({db,users,sources});
importSharedProgress(db,access.primaryId());
const family=createFamily({db,users,sources,downloads,access,knownMature:k=>recommend.hasMatureKey(k)});
// 共享规则由站点持有，不随某台设备的匿名访问权限改变。
const mayObserve=(uid,source)=>!isArchivedSource(source)&&(uid===0||family.can(uid,'subscribe')&&family.platform(uid,source));
const mayQueue=(uid,source)=>mayObserve(uid,source)&&(uid===0||family.can(uid,'download'));
const subscriptionUid=uid=>access.primary(uid)?0:uid;
const followLog=createFollowCalendar({db});
const subscriptions = createSubscriptions({ onPremiere:event=>noticeCenter?.premiere(event), followLog, mayQueue, mayObserve, db, catalog, downloads, canDownload: true,
  sources, knownMature:key=>recommend.hasMatureKey(key) });
let backups;
const checkpoint=async()=>backups?backups.checkpoint():{skipped:true};
const offline = createOffline({ checkpoint, db, downloads, catalog, provider, canManage: true, dataDir: DATA_DIR,
  mayRevise:(uid,source,id)=>family.can(uid,'files')&&family.can(uid,'download')&&
    family.platform(uid,source)&&family.library.exclusive(uid,source,id),
  primaryId:access.primaryId(),tvPlatform:(uid,source)=>family.can(uid,'tv')&&family.platform(uid,source),
  onCalendarChange:event=>noticeCenter?.calendar(event),
  notifyRelease: subscriptions.notifyRelease, releasePolicy:(uid,...args)=>subscriptions.releasePolicy(subscriptionUid(uid),...args),
  policy:(uid,...args)=>subscriptions.policy(subscriptionUid(uid),...args), knownMature: key => recommend.hasMatureKey(key) });
subscriptions.setLibraryPolicy(offline.seasonProtection);
const seasons = createSeasonMonitor({ followLog,
  dispatch:subscriptions.dispatch,
  db, catalog, downloads, canDownload: true,
  subscribed: (uid, source, id) => !mayQueue(uid,source) || subscriptions.has(subscriptionUid(uid), source, id) ||
    (source === "hongguo" && subscriptions.seasonExcluded(subscriptionUid(uid),id)),
});
const recommend = createRecommend({ localScope:family.localScope,allowed:family.allowed, subscriptionUid, catalog, users, sources, db, downloads });
const knownMature=k=>recommend.hasMatureKey(k);
const backgroundWritable=()=>!closing&&!releaseReview.held&&!maintenance?.closing&&!backups?.busy()&&!downloads.migrationStatus().frozen;
noticeCenter=createNoticeCenter({db,access,localScope:family.localScope,downloads,sources,subscriptions,knownMature,
  can:family.can,allowed:family.allowed,canCleanup:backgroundWritable});
downloadNotices=createDownloadNotices({db,downloads,offline,subscriptions,sources,knownMature,inbox:noticeCenter.inbox});
const playMetrics=createPlayMetrics({db,sources});
const backupOptions={db,dataDir:DATA_DIR,backupDir:process.env.AIKAN_BACKUP_DIR,version,sources,knownMature};
const releaseReview=releaseHold(process.env.AIKAN_BACKUP_DIR,version);
backups=createBackups({...backupOptions,inbox:noticeCenter.inbox,
  snapshot:downloads.backupWindow,isPending:()=>!!downloads.migrationStatus().pending,
  releaseHeld:()=>releaseReview.held});
const restore=backups?createRestore({...backupOptions,api:backups}):null;
const playSessions=createPlaySessions(db);
television=createTelevision({db,users,family,sources,catalog,downloads,knownMature,offline,playSessions,playMetrics,
  updates:process.env.TV_UPDATES!=='0'});
const transcodeSettings = createTranscodeSettings({ db });
const playing = db.prepare("SELECT 1 FROM play_devices WHERE active=1 AND last>? LIMIT 1");
const maintenance=backups&&createMaintenance({dataDir:DATA_DIR,version,
  idle:()=>!sources.hub.busy&&!closing&&!releaseReview.held&&!backups.busy()&&!subscriptions.busy()&&!seasons.busy()&&
    !offline.busy()&&downloads.maintenanceIdle()&&!server.activeStreams?.()&&!server.followCheckBusy(),
  restart:()=>shutdown('maintenance')});
const server = createServer({ followLog, transcodeSettings, maintenance,
  releaseReview,
  television,
  backups,restore,
  family,
  playlists:createPlaylists({localScope:family.localScope,familyEnabled:family.enabled,can:family.can,allowed:family.allowed,db,downloads,sources,knownMature,localEnabled:()=>true}),
  playMetrics,
  inbox:noticeCenter,playSessions,
  provider,
  sources,
  catalog,
  users,
  monitor,
  recommend,
  webDir: path.join(ROOT, "web"),
  token: mediaSecret, access,
  version,
  maxStreams: Number.isInteger(MAX_STREAMS) && MAX_STREAMS > 0 ? MAX_STREAMS : 6,
  downloads,
  seasons,
  subscriptions, offline, posterCache,
});

// 更新检查只读签名清单。激活前后均须复核当前会话、转码、存储和任务队列。
sources.hub.writable=backgroundWritable;
sources.hub.idle=()=>sources.hub.writable()&&!subscriptions.busy()&&!seasons.busy()&&!offline.busy()&&
  downloads.maintenanceIdle()&&!server.activeStreams?.()&&!server.followCheckBusy()&&!playing.get(Date.now()-60000)&&
  ![...sources.runtimes.values()].some(rt=>rt.pendingCalls?.size);
const posterMonitor=createPosterMonitor({sources,provider,writable:sources.hub.writable,
  recovered:id=>{ catalog.invalidatePosters(id); server.postersChanged(id); }});
sources.hub.changed=(id,rules)=>{
  if(id==="hongguo")setHongguoRules(rules,sources.get(id)?.poster);
  catalog.clearCache(id);
  posterMonitor.invalidate(id);
  server.postersChanged(id);
};
sources.hub.notify=event=>noticeCenter.inbox.record({...event,kind:"hub",origin:"source-hub",
  sequence:event.at,change:event.version,version:event.reason+"-"+event.version+"-"+event.at});

server.on("error", (error) => {
  const hint = error.code === "EADDRINUSE" ? "（端口被占用，换个 PORT 或先停掉占用进程）" : "";
  console.error(JSON.stringify({ event: "listen_failed", code: error.code || "", message: String(error.message || error) + hint }));
  process.exit(1);
});

await Promise.all([offline.cleanupsReady, downloads.ready.catch(() => {}), posterCache.status().catch(() => {
  console.warn(JSON.stringify({ event: "poster_cache_unavailable" }));
})]);
if(!downloads.migrationStatus?.().frozen){
  try{await downloadNotices.start();noticeCenter.start();}
  catch{console.warn(JSON.stringify({event:"notice_initialization_pending"}));}
}
// 在监听前预热显式开启的硬件路径。/health 只读缓存，不在请求内执行样片试转。
await transcodeSettings.start();
if (process.env.TRANSCODE_HEVC_HWACCEL === "vaapi") transcodeEncoderInfo();
server.listen(PORT, HOST, () => {
  console.log(
    JSON.stringify({ event: "listening", url: "http://" + HOST + ":" + PORT, version, active: sources.activeId, sources: sources.list().sources.length }),
  );
  if(downloads.migrationStatus?.().frozen){
    console.error(JSON.stringify({event:"archive_migration_state_frozen"}));
    return;
  }
  backups?.start();
  releaseReview.start(beginJobs);
});

function beginJobs(){
  if(closing||downloads.migrationStatus?.().frozen)return;
  recommend.start();
  // 后台预热搜索池（不阻塞启动，失败只记日志）。
  setTimeout(() => {
    Promise.resolve(catalog.warmup && catalog.warmup()).catch(() => {});
  }, 1500).unref();
  if (SOURCE_AUTO_UPDATE) {
    sources.startAutoUpdate({
      intervalMs: SOURCE_UPDATE_INTERVAL_HOURS * 60 * 60 * 1000,
      initialDelayMs: SOURCE_UPDATE_START_DELAY_SECONDS * 1000,
    });
  }
  sources.hub.resumeManual();
  // 首轮探针等预热跑完再开始，避免和推荐池抓取抢上游配额。
  // JS 源下载需要回连本站的媒体代理，等端口开始监听再派发。
  sources.startRouteChecks();
  if (PLAYBACK_MONITOR) posterMonitor.start();
  downloads.startQueue();
  offline.start();
  seasons.start();
  subscriptions.start(); downloads.media.start();
  if (monitor) monitor.start({ initialDelayMs: 20000 });
}

process.on("unhandledRejection", (reason) => {
  console.error(JSON.stringify({ event: "unhandled_rejection", message: String((reason && reason.message) || reason) }));
});

// 兜底：定时器/缓存清理等异步路径抛出的未捕获异常不应让进程静默退出；
// 记录后走受控关闭流程，避免在状态不确定时继续服务（Docker 会自动拉起）。
process.on("uncaughtException", (error) => {
  console.error(JSON.stringify({
    event: "uncaught_exception",
    message: String((error && error.message) || error),
    stack: String((error && error.stack) || "").slice(0, 2000),
  }));
  try { shutdown("uncaught_exception"); } catch { process.exit(1); }
});

let closing = false;
function shutdown(signal) {
  if (closing) return;
  closing = true;
  console.log(JSON.stringify({ event: "shutdown", signal }));
  releaseReview.stop();
  recommend.stop();
  noticeCenter.stop();
  playMetrics?.stop();
  downloadNotices.stop();
  const finishingNfo=offline.stop();
  downloads.media.stop();
  subscriptions.stop();
  server.stopFollowCheck();
  seasons.stop();
  try { if (monitor) monitor.stop(); } catch {}
  posterMonitor.stop();
  try { sources.close(); } catch {}
  // 先停止接收新连接；已经进入的请求也不能再派生新的转码/SDK 进程。
  try { server.close(); } catch {}
  try { server.closeIdleConnections && server.closeIdleConnections(); } catch {}
  let exited = false;
  const finish = () => {
    if (exited) return;
    exited = true;
    try { db.close(); } catch {}
    process.exit(0);
  };
  // P2-10：显式关停并等待 FFmpeg/HLS 任务与官方 SDK 子进程全部 close 后才退出。
  // 各模块都幂等且拒绝新任务；任何一项失败也要收尾，不能把子进程留在后台继续跑。
  Promise.allSettled([downloads.shutdown(), backups?.stop(), posterCache.close(), shutdownLocalHls(), shutdownHlsTranscode(String(signal || "shutdown")), shutdownAllSdkPlayback(String(signal || "shutdown")), finishingNfo])
    .then((results) => {
      for (const result of results) {
        if (result.status === "rejected") {
          console.error(JSON.stringify({ event: "shutdown_cleanup_failed", signal, message: String((result.reason && result.reason.message) || result.reason) }));
        }
      }
      finish();
    });
  // 兜底：异常文件系统/无法回收的子进程不能无限阻塞；给正常 SIGKILL->close 留 8 秒。
  setTimeout(() => {
    if (!exited) console.error(JSON.stringify({ event: "shutdown_timeout", signal }));
    finish();
  }, 8000).unref();
}
for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, () => shutdown(signal));
