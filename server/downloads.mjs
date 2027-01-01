import { isArchivedSource } from "./source-archive.mjs";
import {validateUpgrade,coversTracks,versionIdentity,versionIdentityOfStat} from './media-versions.mjs';
import { createFieldEditor } from './field-editor.mjs';
import { inheritEditedFields,acceptedFields } from './field-values.mjs';
import { isMature } from "./recommend-pool.mjs";
import { planReorder, applyReorder } from "./episode-reorder.mjs";
import { estimateStorage } from "./storage-budget.mjs";
import { createDownloadSpace, spacePaused, spaceMessage } from "./download-space.mjs";
import { videoFields, videoFormat } from "./video-format.mjs";
import { selectForInput, transcodeAttempts, transcodeStageRoot, stageVvcInput, h264Args, dropStage, transcodeEncoderInfo } from "./transcode.mjs";
import { downloadMp4 } from "./download-mp4.mjs";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { withTimeout } from "./util.mjs";
import { probeMp4Head } from "./mp4.mjs";
import { failureFields } from "./download-failure.mjs";
import { matchesVariant } from "./download-quality.mjs";
import { probeDownloadVideoInfo } from "./download-video-info.mjs";
import { byteRange } from "./stream.mjs";
import { defaults, librarySettings, planSeries, seasonDir, episodeNumbers, episodeFile, matchesFile, mergedFile, checkPath, moveSeason, removeEmpty, releasedSeason, retireLink } from "./library.mjs";
import { finishMetadataJournal, hasMetadataJournal, recoverMetadataJournal } from "./metadata-journal.mjs";
import { writeLibraryMetadata, freshPoster } from "./library-metadata.mjs";
import { createPosterRepair } from "./poster-repair.mjs";
import { createArchiveFields } from "./archive-fields.mjs";
import { fail } from "./errors.mjs";
import { mediaMaintenance } from "./media-maintenance.mjs";
import { createTaskEvents } from "./task-events.mjs";
import { episodeNumber } from "./episode-gaps.mjs";
import { taskGroups, groupSummary } from "./task-groups.mjs";
import { registeredFile } from "./archive-replace.mjs";
import { inspectSeasonFiles, verifySeasonFile } from "./season-files.mjs";
import { planSeasonNumber } from "./season-number-review.mjs";
import { verifyIsolatedSeasonFile } from "./season-remove.mjs";
import { readAuditArchive, versionedArchiveInfo, roster, archiveOwner, checkMetadataRoster, nfoUpdates, writeConfirmedFields, inspectSeasonArchive, rebindSeasonArchive, archiveTask, writeSeasonArchive, localMergeDetail, planLegacyRosterMigration, legacyTaskFingerprint } from "./season-archive.mjs";
import { createArchiveMigration } from "./archive-migration.mjs";
import { recoverArchives } from "./archive-recovery.mjs";
import { backfillArt, serveLocalPoster, localFrame } from "./local-poster.mjs";
import { inspectMedia, serveVariant } from "./offline-inspect.mjs";
import { clearPendingNfo, publicationIdentity, videoVersion } from "./video-link.mjs";
import { nfoFailure } from "./episode-nfo-maintenance.mjs";

// 下载任务：把剧集落盘到数据卷（NAS 挂载点就是 DATA_DIR），支持「全集」与「合并为一个长视频」。
// 内置红果：走 provider.stream 服务端解密，逐块写 MP4；
// 第三方 JS 源：让 ffmpeg 读本站代理地址（/api/media 或 /api/hls），复用 SSRF 防护/防盗链/HLS 重写。
const CHUNK = 4 * 1024 * 1024;
const episodeLimit = Number(process.env.DOWNLOAD_MAX_EPISODES) > 0 ? Number(process.env.DOWNLOAD_MAX_EPISODES) : Infinity;
// 目录命名：默认一剧一目录、后续任务复用（issue #20）；同名不同剧才追加 -2。
// 想回到旧版「每个任务一个 剧名-随机后缀 目录」时设 DOWNLOAD_FOLDER_SUFFIX=1。
const FOLDER_SUFFIX = /^(1|true|yes|on|id|random)$/i.test(String(process.env.DOWNLOAD_FOLDER_SUFFIX || "").trim());

function safeName(value, fallback = "download") {
  const raw = String(value == null ? "" : value)
    .replace(/[\u0000-\u001f<>:"/\\|?*\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[. ]+$/g, "");
  const text = Array.from(raw).slice(0, 80).join("").trim();
  return text || fallback;
}

// 保存目录：相对 DATA_DIR 的子路径（NAS 上的挂载目录），不允许 ../ 逃逸。
function normalizeSubdir(value) {
  const raw = String(value == null ? "" : value).replace(/\\/g, "/").trim();
  if (!raw) return "downloads";
  const parts = raw.split("/").filter((part) => part && part !== ".");
  if (!parts.length || parts.some((part) => part === ".." || /[\u0000-\u001f\u007f]/.test(part))) return null;
  return parts.join("/").slice(0, 120);
}

function canceledError() {
  const error = new Error("已取消下载");
  error.canceled = true;
  return error;
}

function statusOfTask(task) {
  const total = task.episodes.length;
  let done = 0;
  let failed = 0;
  let bytes = 0;
  let totalBytes = 0;
  for (const ep of task.episodes) {
    if (ep.status === "done") done += 1;
    if (ep.status === "failed") failed += 1;
    bytes += Number(ep.bytes) || 0;
    if (ep.total) totalBytes += Number(ep.total) || 0;
  }
  // 未开始的分集没有长度，不能用已知字节分母将整季误报为 100%。
  const writing = task.episodes.find(ep => ep.status === "running");
  const fraction = writing?.total > 0 ? Math.min(1, (writing.bytes || 0) / writing.total) : 0;
  const percent = total > 0 ? Math.min(done === total ? 100 : 99, Math.round((done + fraction) * 100 / total)) : 0;
  return { total, done, failed, bytes, totalBytes, percent };
}

export function createDownloads({
  onEvent,
  posterCache,
  catalog,
  provider,
  dataDir,
  ffmpeg = process.env.FFMPEG_PATH || "ffmpeg",
  selfBase = "http://127.0.0.1:" + (process.env.PORT || "8787"),
  token = "",
  concurrency = Number(process.env.DOWNLOAD_CONCURRENCY || 1) || 1,
  log = (line) => console.log(line),
  // 测试可注入假子进程；缺省走真实 spawn，生产行为不变。
  spawn: spawnProcess = spawn,
  encoderInfo = transcodeEncoderInfo,
  measureStorage,
  backupDir,
  onSpaceResume,
  mayResumeSpace=()=>true,
  deferQueueStart = false,
  restoreQueue = true,
  migrationMode = 'v1',
  sourceHealth,
}) {
  const dataRoot = path.resolve(dataDir);
  // 任务状态固定放 DATA_DIR/downloads，避免改保存目录后历史任务丢失；实际文件放可配置子目录。
  const stateDir = path.join(dataRoot, "downloads");
  const stateFile = path.join(stateDir, "tasks.json");
  const migration=createArchiveMigration({root:dataRoot,stateDir,stateFile,log,migrationMode});
  const settingsFile = path.join(stateDir, "settings.json");
  const defaultSubdir = normalizeSubdir(process.env.DOWNLOAD_DIR || "downloads") || "downloads";
  let subdir = defaultSubdir;
  let rootDir = path.join(dataRoot, subdir);
  const tasks = new Map();
  const taskEvents = createTaskEvents({onEvent,log,detailFor:id=>tasks.get(id)?._detail});
  let taskRevision = 0;
  let queue = [];
  let queueEdits = 0;
  let queueReady = !deferQueueStart;
  let closing = false;
  const initializedFile = path.join(stateDir, ".tasks-initialized");
  const mediaRoots = new Map();
  let initialized = false;
  let hasIndex = false;
  let storageError = "";
  let storageCode="PROTECTED";
  function stopStorage(reason,code="PROTECTED") {
    storageError = reason;
    storageCode=code;
    migration.freeze();
    throw fail(storageCode,reason);
  }
  async function rootVersion(dir) {
    await checkPath(dataRoot,dir);
    const st=await fsp.lstat(dir,{bigint:true});
    if (!st.isDirectory()) throw fail("PROTECTED","媒体根目录无效");
    return st.dev+":"+st.ino;
  }
  async function requireVolume(dir) {
    if (migration.frozen) throw fail("PROTECTED",storageError || "索引待核");
    if (!mediaRoots.has(dir)) return;
    const actual=await rootVersion(dir).catch(()=>null);
    if (actual!==mediaRoots.get(dir)) stopStorage("媒体目录不可用或已更换，请核对挂载后重新启动");
  }
  async function checkVolumes(rows) {
    const roots=new Map();
    for(const task of rows) {
      if (!task.library?.root || !task.dir) continue;
      const dir=task.library.root;
      if(!roots.has(dir))roots.set(dir,new Set());
      if(task.merged?.file || task.episodes.some(e=>e.status==="done" && !e.superseded && e.file))
        roots.get(dir).add(task.dir);
    }
    // 尚未确认旧根目录前绝不 mkdir。缺少单个分集仍交给正常补集处理。
    for(const [root,dirs] of roots) {
      const version=await rootVersion(root).catch(()=>null);
      if(!version)stopStorage("历史媒体目录不可用，已停止自动补集");
      let seen=false;
      for(const dir of dirs) {
        await checkPath(root,dir);
        try {if((await fsp.lstat(dir)).isDirectory()){seen=true;break;}}
        catch(e){if(e.code!=="ENOENT")throw e;}
      }
      if(dirs.size&&!seen)stopStorage("没有找到已登记的媒体目录，请核对挂载");
      mediaRoots.set(root,version);
    }
    await fsp.mkdir(rootDir,{recursive:true});
    mediaRoots.set(rootDir,await rootVersion(rootDir));
  }
  let migrationDispatchHeld=false;
  const running = new Set();
  let encoderTail = Promise.resolve();
  let loaded = false;
  let loadPromise = null;
  let saveSeq = 0;
  let saveBatch = null;
  let saveLoopRunning = false;
  let indexReadBarrier=false;
  let lastSaveError = "";
  // 同一部剧的 create / retry 必须原子串行；否则并发请求都会在 await 之后才看到 tasks，
  // 于是各建一个任务并共用同一目录/临时文件。key 在第一个 await 之前先占位。
  const seriesLocks = new Map();
  let library = defaults;
  let policy = {};
  const readers = new Map(), mutating = new Set();
  const holdsMedia = task => task.replacement!=="revision";
  const reserved = task => ["queued", "running", "merging", "paused"].includes(task.status);
  const excluded = (task, epId) => !!policy.excluded?.(task.source, task.seriesId, epId);
  // 手动恢复权限限于当次删除。即使旧任务失败后重试，也不能覆盖后续的主动删除。
  const restoring = (task, ep) => task.replacement === "repair" && !!ep.restoreStamp &&
    policy.cleanStamp?.(task.source, task.seriesId, ep.epId) === ep.restoreStamp;
  const protectedSeries = task => task.source==="archive" || !!policy.protected?.(task.source, task.seriesId);
  const noSpace = error => error?.code === "ENOSPC" || error?.code === "EDQUOT" ||
    /no space left on device|disk quota exceeded/i.test(error?.message || "");
  const keyFor = task => seriesKeyOf(task.source, task.seriesId || task.id);

  // 暂停只冻结派发。抛出暂停信号可在 filter 替换原数组或逐集撤权移除前保留全部待办。
  const revoked = new Error("自动下载授权已失效");
  let subscriptionResume;
  function holdSubscription(task) {
    task._pause = true;
    throw canceledError();
  }
  function authorized(task, ep) {
    if (task._resumeAllowed) {
      if (excluded(task,ep.epId) || !task._resumeAllowed(ep.epId)) holdSubscription(task);
      return true;
    }
    if (!task._stillAuthorized) return true;
    if (excluded(task,ep.epId)) return false;
    if (task._stillAuthorized(ep.epId) === true) return true;
    if (task._parentPaused?.()) holdSubscription(task);
    return false;
  }
  // 手动换片只核实已选的同一红果分集，不能把同一集号下的新 ID 当作旧版本。
  function revisionOffer(o) {
    if (!o || o.manual !== true || o.automatic !== false || !Number.isSafeInteger(o.initiatedBy) || o.initiatedBy<0 ||
        ![o.id,o.owner,o.epId,o.identity].every(v=>typeof v==="string" && !!v.trim()) ||
        !Number.isSafeInteger(o.number) || o.number<1 || !Number.isSafeInteger(o.height) || o.height<=0 ||
        !Number.isSafeInteger(o.bytes) || o.bytes<=0 || !Number.isFinite(o.duration) || o.duration<=0)
      throw fail("PROTECTED","缺少本次手动检查的分集证据，请重新检查");
    const {id,owner,epId,number,identity,height,bytes,duration,initiatedBy}=o;
    return {id,owner,epId,number,identity,height,bytes,duration,initiatedBy,manual:true,automatic:false};
  }
  function verifyRevisionDirectory(source,id,detail,selection,offers) {
    const ids=validateSeries(source,id,detail);
    if(source!=="hongguo" || detail.source!==source || detail.id!==id || !detail.builtin ||
        detail.directoryPending || detail.orderPending || detail.numberConflict || detail.countDisputed || detail.provisional ||
        !Array.isArray(offers) || !offers.length || !Array.isArray(selection) || selection.length!==offers.length ||
        new Set(selection).size!==offers.length || new Set(offers.map(o=>o.id)).size!==offers.length ||
        new Set(offers.map(o=>o.epId)).size!==offers.length || new Set(offers.map(o=>o.initiatedBy)).size!==1)
      throw fail("PROTECTED","目录或手动换片范围待核实，请重新检查");
    const numbers=detail.episodes.map(episodeNumber);
    const byId=new Map(ids.map((ep,i)=>[ep,numbers[i]])),selected=new Set(selection);
    if(numbers.includes(null) || new Set(numbers).size!==numbers.length ||
        detail.episodes.some(e=>typeof e.id!=="string"||selected.has(e.id)&&(e.available===false||e.playable===false))||
        offers.some(o=>!selected.has(o.epId)||byId.get(o.epId)!==o.number))
      throw fail("PROTECTED","平台分集 ID 或编号已变化，请重新核对");
  }
  async function versionOrigin(task,ep,recovery=false){
    const offer=ep.versionOffer,owner=tasks.get(ep.replaces);
    const original=owner?.episodes.find(e=>e.epId===ep.epId&&e.status==="done"&&!e.superseded);
    if(task.replacement==="revision"){
      revisionOffer(offer);
      const key=keyFor(task);
      if(task.source!=="hongguo"||!task.builtin||task.merge||task.subscription||owner?.recovered||
          owner?.dir!==task.dir||offer.epId!==ep.epId||ep.provisional||pendingOrder.has(key)||
          protectedSeries(task)||excluded(task,ep.epId)||
          [...tasks.values()].some(t=>keyFor(t)===key&&t.merged?.status==="done"))
        throw fail("PROTECTED","本季状态或分集归属已变化，未替换原片");
    }
    if(!original?.file||!offer?.identity||owner.id!==offer.owner||keyFor(owner)!==keyFor(task)||
        original.inMerged||original.provisional||original.number!==offer.number||ep.number!==offer.number||
        path.basename(original.file)!==original.file||
        await versionIdentity(dataRoot,path.join(owner.dir,original.file),original)!==offer.identity)
      throw fail("PROTECTED","原片身份或分集顺序已变化，已停止发布");
    // 中断恢复仅核对已落盘文件，不能重新取流或切主。新发布始终复核发起账号。
    if(!recovery)requireDispatch(task,ep);
  }
  function requireDispatch(task, ep) {
    task._guard.check();
    if(ep.versionOffer&&!policy.allowVersion?.(task,ep))throw fail("PROTECTED","版本下载授权或原片状态已变化");
    if (!authorized(task, ep)) throw revoked;
  }
  function endAuthorization(task) {
    const finish = task._onAuthorizationEnd;
    delete task._onAuthorizationEnd;
    delete task._stillAuthorized;
    delete task._parentPaused;
    delete task._resumeAllowed;
    try { finish?.(); }
    catch { log(JSON.stringify({event:"download_authorization_cleanup_failed",taskId:task.id})); }
  }
  async function withdrawEmpty(task) {
    // 只释放没有任何完成/失败记录的空占位，保留已有文件、旧任务和目录归属。
    task.status = "interrupted";
    task.error = revoked.message;
    tasks.delete(task.id);
    endAuthorization(task);
    return withSeriesLock("library", async () => {
      if (migration.blocked([task]) || [...tasks.values()].some(t=>t.dir===task.dir)) return;
      await requireVolume(task.library?.root || rootDir);
      await checkPath(dataRoot, task.dir);
      await removeEmpty(task);
    });
  }

  // 健康统计是旁路观测。统计库或监听器异常不能将已落盘的视频改成失败。
  let healthWarning=false;
  function observeHealth(fn){
    if(!sourceHealth)return;
    try{return fn();}
    catch{
      if(!healthWarning)log(JSON.stringify({event:"source_health_unavailable"}));
      healthWarning=true;
    }
  }

  const space=createDownloadSpace({measure:measureStorage,stageRoot:transcodeStageRoot(),backupDir,dataRoot,policy:()=>policy});
  const storage=space.guard,ensureSpace=space.media;
  const deferredMerge=()=>Object.assign(fail("DOWNLOAD","可用空间不足，已推迟合并并保留分集"),{space:true});
  async function storageBudget(request){
    await load();
    return estimateStorage({dataRoot,rootDir,stageRoot:transcodeStageRoot(),tasks:[...tasks.values()],
      policy,request,measure:measureStorage});
  }

  // 清理操作先在数据库写排除再删除文件。若清理后直接整理或补回，旧记录不得重新认领相同文件名。
  async function releaseCleaned(related) {
    let changed = false;
    for (const task of related) {
      for (const ep of task.episodes) {
        if (!ep.file || ep.status !== "done" || !excluded(task, ep.epId) || path.basename(ep.file) !== ep.file) continue;
        await checkPath(dataRoot, task.dir);
        try { await fsp.lstat(path.join(task.dir, ep.file)); }
        catch (error) {
          if (error.code !== "ENOENT") throw error;
          ep.file = "";
          changed = true;
        }
      }
    }
    if (changed) await persistApi("offline_cleaned");
  }

  async function withOfflineLock(source, seriesId, fn, { skipClean = false, allowPartialHandoff = false, editScope } = {}) {
    await load();
    const key = seriesKeyOf(source, seriesId);
    return withSeriesLock(key, () => withSeriesLock("library", async () => {
      const related = [...tasks.values()].filter(t => holdsMedia(t) && t.source === source && t.seriesId === seriesId);
      if(migration.blockedKey(source,seriesId))throw fail("PROTECTED","档案迁移恢复待核");
      if ([...tasks.values()].some(t=>keyFor(t)===key&&reserved(t)) || readers.has(key)) throw fail("BUSY", "本季正在下载、合并或播放，请稍后再操作");
      const seriesDir=editScope&&archiveTask(related)?.library?.seriesDir;
      const group=editScope==='series'&&seriesDir?[...tasks.values()].filter(t=>t.library?.seriesDir===seriesDir):related;
      const keys=new Set(group.map(keyFor));
      if(editScope&&(!seriesDir||!keys.has(key)||migration.frozen||migration.blocked(group)||group.some(reserved)||
          [...keys].some(k=>readers.has(k)||mutating.has(k)||pendingOrder.has(k))))
        throw fail("PROTECTED","资料编辑需要各相关季空闲且无待核事务");
      keys.add(key);
      for(const k of keys)mutating.add(k);
      let safeToClean=false;
      function restoreMerged(owner) {
        if(!owner?.mergeOnly||owner.source!==source||owner.seriesId!==seriesId||
          !/^dl-[a-z0-9]+-[a-f0-9]{6}$/.test(owner.id)||tasks.has(owner.id)||
          owner.merged?.status!=='done'||!related.some(t=>t.dir===owner.dir&&!t.mergeOnly)||
          owner.episodes.some(ep=>ep.file||!ep.inMerged)||Object.keys(owner).some(k=>k.startsWith('_')))
          throw fail('PROTECTED','长视频原记录已变化，不能恢复');
        tasks.set(owner.id,structuredClone(owner));
      }
      function clearMerged(owner) {
        // 独立合并任务的分集是临时引用，移除成片后不能继续作为文件来源。
        if (owner.mergeOnly) tasks.delete(owner.id);
        else {
          owner.merged = { status: "none", file: "", bytes: 0, error: "" };
          for (const ep of owner.episodes) if (ep.inMerged) ep.inMerged = false;
        }
      }
      try {
        await requireNoOrderRecovery(related,undefined,undefined,{allowPartialHandoff});
        if(editScope){
          await requireVolume(archiveTask(related).library.root);
          for(const k of keys)if(k!==key)await requireNoOrderRecovery(group.filter(t=>keyFor(t)===k));
        }
        safeToClean=true;
        return await fn({ tasks: related, group:group.filter(holdsMedia), save: (rollback,critical) => persistApi("offline",rollback,critical), clearMerged, restoreMerged, skipCleanup:()=>{safeToClean=false;} });
      } finally {
        try { if (!skipClean && safeToClean && !await hasOrderRecovery(related)) await releaseCleaned(related); }
        finally { for(const k of keys)mutating.delete(k); }
      }
    }));
  }

  function checkCommitError(error) {
    if(!error?.indexUncertain || migration.frozen)return;
    storageError="资料与索引提交结果待核，请保留文件和登记";
    migration.freeze();
    log(JSON.stringify({event:"metadata_recovery_required"}));
  }

  function withSeriesLock(key, fn) {
    const previous = seriesLocks.get(key) || Promise.resolve();
    const run = previous.catch(() => {}).then(fn);
    const tail = run.catch(checkCommitError);
    seriesLocks.set(key, tail);
    tail.then(() => {
      if (seriesLocks.get(key) === tail) seriesLocks.delete(key);
    });
    return run;
  }

  function seriesKeyOf(source, seriesId) {
    return String(source) + "|" + String(seriesId);
  }

  function hasSourceGap(detail) {
    return !!(detail.numberConflict || detail.gapLabel || detail.gapRanges?.length);
  }

  function episodeEntry(detail, index, lib, number) {
    const ep = detail.episodes[index] || {};
    const label = ep.name || "第 " + (index + 1) + " 集";
    // 更换授权片单时保留旧文件，避免同名分集被新地址的内容覆盖。
    const linked = detail.linkedMedia && /^linked:[\w-]+:\d+:([a-f0-9]{20})$/.exec(ep.id);
    const variant = linked ? "-" + linked[1] : "";
    const old = String(hasSourceGap(detail) ? number : index + 1).padStart(3, "0") + "-" + safeName(label, "ep" + (index + 1)) + variant + ".mp4";
    return {
      number,
      index,
      epId: String(ep.id),
      ...(detail.provisional ? {provisional:true} : {}),
      name: label,
      file: episodeFile(lib, number, variant, old),
      status: "pending",
      bytes: 0,
      total: 0,
      error: "",
    };
  }

  async function ensureRoot() {
    await checkPath(dataRoot, stateDir);
    await checkPath(dataRoot, rootDir);
    await fsp.mkdir(stateDir, { recursive: true });
  }

  function readSettings() {
    try {
      const parsed = JSON.parse(fs.readFileSync(settingsFile, "utf8"));
      const saved = normalizeSubdir(parsed && parsed.subdir);
      if (saved) subdir = saved;
      library = librarySettings(parsed.library);
    } catch (error) {
      if (error.code!=="ENOENT") stopStorage("下载设置无法读取，请核对原目录和设置");
    }
    rootDir = path.join(dataRoot, subdir);
  }

  function getSettings() {
    return { subdir, dir: rootDir, base: dataRoot, defaultSubdir, library: { ...library } };
  }

  async function setSettings(body, {autoOrderAuthorized = false} = {}) {
    await load();
    if(migration.pendingCount||migration.frozen)throw fail("PROTECTED","档案迁移恢复待核");
    const options = librarySettings(body?.library, library);
    // 在设置锁内校验 off→on，防止旧页面或直接 POST 越过管理口令。
    if (options.autoRepairOrder && !library.autoRepairOrder && !autoOrderAuthorized)
      throw fail("PROTECTED","开启自动校正需要验证本站管理口令，请在设置中输入正确口令");
    const next = normalizeSubdir(body?.subdir ?? body?.dir ?? subdir);
    if (!next) throw fail("BAD_INPUT", "目录名无效：只能是 DATA_DIR 下的相对路径，不能包含 ..");
    const target = path.join(dataRoot, next);
    if (target !== dataRoot && !target.startsWith(dataRoot + path.sep)) {
      throw fail("BAD_INPUT", "目录必须位于数据目录内");
    }
    await checkPath(dataRoot, target);
    await fsp.mkdir(target, { recursive: true });
    const tmp = settingsFile + "." + process.pid + "." + (++saveSeq) + "." + crypto.randomBytes(4).toString("hex") + ".tmp";
    try {
      await fsp.writeFile(tmp, JSON.stringify({ subdir: next, library: options }, null, 2));
      const handle = await fsp.open(tmp, "r+");
      try {
        await handle.sync();
      } finally {
        await handle.close();
      }
      await fsp.rename(tmp, settingsFile);
    } catch (error) {
      await fsp.rm(tmp, { force: true }).catch(() => {});
      reportSaveError("set_settings", error);
      throw error;
    }
    library = options;
    subdir = next;
    rootDir = target;
    mediaRoots.set(target,await rootVersion(target));
    // 新目录立即生效；已有任务仍指向各自的原目录，避免历史文件“消失”。
    return getSettings();
  }

  function reportSaveError(context, error) {
    const message = String((error && error.message) || error).slice(0, 300);
    lastSaveError = message;
    log(JSON.stringify({ event: "downloads_save_failed", context, message }));
    return error;
  }

  function snapshotTasks(include) {
    // 整季合并只在产物通过校验后入库。崩溃前的临时引用不应成为可重试的下载任务。
    return Array.from(tasks.values()).filter(t => (!include || include(t)) && (!t.mergeOnly || t.merged.status === "done")).map((task) => {
      const copy = {};
      // 下划线字段都是本次运行期的句柄/令牌（_proc/_runToken/_guard/_runDone 等），不落盘。
      for (const key of Object.keys(task)) if (!key.startsWith("_")) copy[key] = task[key];
      return copy;
    });
  }

  async function writeStateSnapshot(critical=[]) {
    const order = queue.filter(task => !task.mergeOnly && task.status === "queued").map(task => task.id);
    const rows = snapshotTasks();
    const receipts = taskEvents.prepare(rows,[...tasks.values()].filter(t=>t.mergeOnly&&t.merged?.status!=="done"));
    const data = JSON.stringify({ version: 1, tasks: rows, queue: order, taskEvents:receipts.state });
    if(!initialized) {
      const marker=await fsp.open(initializedFile,fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_NOFOLLOW,0o600);
      try {await marker.sync();} finally {await marker.close();}
      await migration.syncIndex();
      initialized=true;
    }
    // 每次写盘独立 tmp，并在 rename 前 fsync；写失败只清理自己的 tmp，不影响旧状态文件。
    const tmp = stateFile + "." + process.pid + "." + (++saveSeq) + "." + crypto.randomBytes(4).toString("hex") + ".tmp";
    const strict=critical.some(w=>w.critical.v2);
    if(strict){
      // 暂存文件的创建句柄要一直保留到索引切换。不能依赖释放句柄后重新打开的缓存身份。
      const stat={bigint:true},prior=await fsp.lstat(stateFile,stat);
      const sameFile=(a,b)=>a.isFile()&&b.isFile()&&a.nlink===1n&&b.nlink===1n&&
        a.dev===b.dev&&a.ino===b.ino&&a.size===b.size&&a.mtimeNs===b.mtimeNs&&
        a.uid===b.uid&&a.gid===b.gid&&a.mode===b.mode;
      const writer=await fsp.open(tmp,"wx+",0o600);
      try{
        const bytes=Buffer.from(data);
        await writer.writeFile(bytes);
        await writer.sync();
        const stamp=await writer.stat(stat);
        for(const w of critical)await w.critical.beforeRename?.();
        // NAS 可在写入完成后异步更新新文件 ctime。创建句柄始终持有，其他属性必须从创建起不变。
        // 每次独立复读都比较全部字节。只有读回窗口内单独的 ctime 变化允许再读一次，不重写。
        for(let pass=0;pass<2;pass++){
          const begin=await writer.stat(stat);
          const reader=await fsp.open(tmp,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);
          try{
            const opened=await reader.stat(stat);
            if(!sameFile(begin,stamp)||!sameFile(opened,stamp))
              throw fail("PROTECTED","迁移索引复开身份不符");
            if(!bytes.equals(await reader.readFile()))throw fail("PROTECTED","迁移索引内容不符");
            const checks=[opened,await reader.stat(stat),await writer.stat(stat),await fsp.lstat(tmp,stat)];
            if(!checks.every(s=>sameFile(s,stamp)))throw fail("PROTECTED","迁移索引读回后身份不符");
            if(!checks.every(s=>s.ctimeNs===begin.ctimeNs)){
              if(pass===0)continue;
              throw fail("PROTECTED","迁移索引读回期间状态不稳定");
            }
            const current=await fsp.lstat(stateFile,stat);
            if(!sameFile(current,prior)||current.ctimeNs!==prior.ctimeNs)throw fail("PROTECTED","原索引已变化");
            for(const w of critical)w.critical.assertRename?.();
            await fsp.rename(tmp,stateFile);
            return {receipts};
          }finally{await reader.close();}
        }
        throw fail("PROTECTED","迁移索引未提交");
      }finally{await writer.close();}
    }
    const stat=async file=>fsp.lstat(file,{bigint:true}).catch(e=>{
      if(e.code!=="ENOENT")throw e;
      return null;
    });
    const same=(a,b)=>!a || !b ? a===b : a.isFile() && b.isFile() && a.nlink===1n && b.nlink===1n &&
      a.dev===b.dev && a.ino===b.ino && a.size===b.size && a.mtimeNs===b.mtimeNs;
    const before=await stat(stateFile);
    if(hasIndex && !before && !await stat(stateDir))
      stopStorage("任务索引目录不存在，已停止写入","ENOENT");
    if(hasIndex!==!!before || !same(before,before))stopStorage("任务索引文件已变化，请核对数据卷");
    let stamp;
    try {
      await fsp.writeFile(tmp,data,{flag:"wx",mode:0o600});
      const handle=await fsp.open(tmp,fs.constants.O_RDWR|fs.constants.O_NOFOLLOW);
      try {
        await handle.sync();
        stamp=await handle.stat({bigint:true});
        if(!same(stamp,stamp)||stamp.size!==BigInt(Buffer.byteLength(data)))throw fail("PROTECTED","索引临时文件写入不完整");
      } finally {await handle.close();}
      for(const w of critical)await w.critical.beforeRename?.();
      if(!same(before,await stat(stateFile)) || !same(stamp,await stat(tmp)))
        stopStorage("任务索引发布前状态已变化");
      for(const w of critical)w.critical.assertRename?.();
      try { await fsp.rename(tmp,stateFile); }
      catch(error){
        // NAS 可能已执行 rename、只丢失了响应。明确未提交才允许回滚，证据不足时保留两边。
        if(critical.length)throw error;
        let old=false,committed=false;
        try {
          const current=await stat(stateFile);
          const staged=await stat(tmp);
          old=same(before,current) && same(stamp,staged);
          if(!staged && same(stamp,current)){
            const h=await fsp.open(stateFile,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);
            try {
              committed=same(stamp,await h.stat({bigint:true})) && Buffer.from(data).equals(await h.readFile()) &&
                same(stamp,await h.stat({bigint:true})) && same(stamp,await stat(stateFile));
            } finally {await h.close();}
          }
        } catch {committed=false;}
        if(!old && !committed)stopStorage("无法确认任务索引提交结果，已保留现场");
        if(!committed)throw error;
      }
      hasIndex=true;
      return {receipts,snapshot:data};
    }catch(error){
      if(!migration.frozen && error.code!=="EEXIST" && stamp && same(stamp,await stat(tmp).catch(()=>null)))
        await fsp.unlink(tmp).catch(()=>{});
      throw error;
    }
  }

  // 单飞保存：同一时刻只允许一个写盘循环；写盘期间的新请求合并成下一轮快照（dirty 合并），
  // 每个调用方的 Promise 只在「包含它调用之后状态」的那次写盘成功后 resolve，失败则 reject。
  function save(rollback,critical) {
    if(migration.frozen){rollback?.();return Promise.reject(fail("PROTECTED","档案迁移索引待核，已暂停写入"));}
    return new Promise((resolve, reject) => {
      if (!saveBatch) saveBatch = { waiters: [] };
      saveBatch.waiters.push({ resolve, reject, ...(typeof rollback==="function"?{rollback}:{}),...(critical?{critical}:{}) });
      kickSaveLoop();
    });
  }

  function kickSaveLoop(){
    if(saveBatch&&!saveLoopRunning&&!indexReadBarrier){saveLoopRunning=true;void runSaveLoop();}
  }
  // 管理旧态恢复不写任务索引，但必须在一个真实稳定的保存窗口持有证据。
  // 已在途的普通保存自然完成；等待期间/持锁期间新保存仅留在原有batch，不丢弃。
  async function withIndexReadBarrier(fn){
    if(indexReadBarrier)throw fail("BUSY","索引正在核验");
    indexReadBarrier=true;
    try{
      const until=Date.now()+5000;
      while(saveLoopRunning){
        if(Date.now()>until)throw fail("BUSY","索引正在保存，请稍后重新核验");
        await new Promise(r=>setTimeout(r,10));
      }
      return await fn();
    }finally{indexReadBarrier=false;kickSaveLoop();}
  }

  async function runSaveLoop() {
    try {
      while (saveBatch&&!indexReadBarrier) {
        const batch = saveBatch;
        saveBatch = null;
        try {
          if(migration.frozen)throw fail("PROTECTED","档案迁移索引待核，已暂停写入");
          // 关键迁移等待写盘槽时仍是旧内存登记；先完成最后一轮异步核验，再同步提交快照。
          const critical=batch.waiters.filter(w=>w.critical);
          for(const w of critical)await w.critical.prepare?.();
          for(const w of critical)w.critical.apply?.();
          const {snapshot,receipts}=await writeStateSnapshot(critical);
          try {
            await migration.syncIndex();
            if(snapshot)await finishMetadataJournal(dataRoot,snapshot);
          }
          catch(error) {
            // rename 已完成，不能把内存回退到旧快照后继续覆盖索引。
            migration.freeze();
            throw error;
          }
          receipts.commit();
          taskRevision++;
          lastSaveError = "";
          for (const waiter of batch.waiters) waiter.resolve();
        } catch (error) {
          lastSaveError = String((error && error.message) || error).slice(0, 300);
          // 档案迁移索引rename之后也可能返回错误。暂停全局保存循环，先看实际持久状态；
          // 已提交或无法核实就冻结，不允许其他任务把旧记录覆盖回去。
          let uncertain=migration.frozen;
          for(const waiter of batch.waiters)if(waiter.critical){
            try{if(await waiter.critical.verifyFailure()!=="old")uncertain=true;}catch{uncertain=true;}
          }
          if(uncertain){
            migration.freeze();
            error.indexUncertain=true;
          }
          // 明确旧状态时才同步回滚；不确定状态只保全现场，等待重启核实。
          if(!uncertain)for(const waiter of [...batch.waiters].reverse())if(waiter.rollback){
            try{waiter.rollback();}catch{log(JSON.stringify({event:"downloads_save_rollback_failed"}));}
          }
          for (const waiter of batch.waiters) waiter.reject(error);
          // 让被拒绝的操作先回滚，避免并发进度保存把失败的调序再次写入快照。
          if (saveBatch) await new Promise(resolve => setImmediate(resolve));
        }
      }
    } finally {
      saveLoopRunning = false;
      kickSaveLoop();
    }
  }

  // API 路径：保存失败必须让调用方（HTTP 层）感知并报错。
  async function persistApi(context,rollback,critical) {
    try {
      await save(rollback,critical);
    } catch (error) {
      reportSaveError(context, error);
      throw error;
    }
  }

  // 后台进度路径：不静默吞错，记录日志并通过 list().saveError 暴露告警。
  async function persistBackground(context) {
    try {
      await save();
    } catch (error) {
      reportSaveError(context, error);
    }
  }

  // 分块偏移和转码百分比只用于实时展示。临时分片不能在重启后直接续用。
  // 开始、逐集成功或失败、暂停、取消、调序、合并及关停仍在对应状态边界提交快照。
  // 对外返回的精简结构：前端只拿展示需要的字段与播放地址。
  function displayFields(task) {
    const data = task.libraryData;
    return {
      ...(task.archiveSource && {archiveSource:task.archiveSource}),
      ...(data?.tags?.length && {tags:data.tags}),
      ...(data?.rating && {rating:data.rating}),
      ...(data?.adult === true && {adult:true}),
    };
  }
  const pauseReason=task=>task.error?.includes('空间不足')?'space':'manual';
  // 对外链接用稳定的原始集号，追加分集重排数组后仍指向原来的分集。
  function publicEpisode(task,ep,position) {
    const index=Number.isInteger(ep.index)?ep.index:position;
    return {index,name:ep.name,epId:ep.epId,status:ep.status,bytes:Number(ep.bytes)||0,total:Number(ep.total)||0,
      ...(ep.status==="failed" ? failureFields(ep.error) : {error:""}),codec:ep.codec||"",quality:ep.quality||"",fallback:ep.fallback||"",
      file:ep.status==="done"&&ep.file?"/api/downloads/"+task.id+"/episodes/"+index:""};
  }

  function publicTask(task, summary = false) {
    const stat = statusOfTask(task);
    const position = task.status === "queued" ? queue.indexOf(task) : -1;
    return {
      id: task.id,
      source: task.source,
      seriesId: task.seriesId || task.id,
      ...displayFields(task),
      title: task.title,
      cover: task.cover || "",
      quality: task.quality,
      subscription: task.subscription === true,
      hidden: !!task.hidden,
      mediaStatus: task.mediaStatus,
      mergeOnly: !!task.mergeOnly,
      ...(position >= 0 && { queuePosition: position + 1, queueSize: queue.length }),
      ...(position >= 0 && task.waitingForSource && {waitingForSource:true}),
      replacement: task.replacement || "",
      merge: !!task.merge,
      finished: !!task.finished,
      status: task.status,
      ...(task.status==='paused'&&{pauseReason:pauseReason(task)}),
      error: task.error || "",
      dir: task.dir,
      library: task.library ? { groupId: task.library.groupId, seriesName: task.library.seriesName, season: task.library.season } : null,
      createdAt: task.createdAt,
      updatedAt: task.updatedAt,
      episodes: summary ? failedEpisodes(task,stat) : task.episodes.map((ep,i)=>publicEpisode(task,ep,i)),
      merged: {
        status: task.merged.status,
        bytes: Number(task.merged.bytes) || 0,
        error: task.merged.error || "",
        codec: task.merged.codec || "",
        duration: Number(task.merged.duration) || 0,
        file: task.merged.status === "done" ? "/api/downloads/" + task.id + "/file" : "",
      },
      progress: stat,
    };
  }

  // 下载面板只需要可重试分集；仍按原始 index 提交，不能使用筛选后的数组下标。
  function failedEpisodes(task,stat) {
    const failed=[];
    if(stat.failed)task.episodes.forEach((ep,i)=>{
      if(ep.status==="failed")failed.push({index:Number.isInteger(ep.index)?ep.index:i,
        epId:ep.epId,name:ep.name,...failureFields(ep.error),status:"failed"});
    });
    return failed;
  }

  function list() {
    return {
      dir: rootDir,
      concurrency,
      saveError: lastSaveError || "",
      tasks: Array.from(tasks.values())
        .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
        .map(task => publicTask(task)),
    };
  }

  // 失败任务只保留历史记录。按同源同剧合并核对缺失 ID，绝不把别的任务的文件归给它。
  // 不改动同步 list()/get()，磁盘核对仅用于 HTTP 展示及实际重试。
  async function verifiedTasks(id) {
    await load();
    const result = id === undefined ? list() : { tasks: [publicTask(get(id))] };
    if (id === undefined) result.tasks = result.tasks.filter(task => !task.hidden);
    await verifyFailures(result.tasks);
    return id === undefined ? result : result.tasks[0];
  }

  async function verifyFailures(rows) {
    const groups = new Map();
    for (const task of rows) {
      task.progress.recovered = 0;
      if (!task.progress.failed) continue;
      const key = seriesKeyOf(task.source, task.seriesId);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(task);
    }
    for (const [key, group] of groups) {
      const failed = group.flatMap(t => t.episodes.filter(ep => ep.status === "failed" && ep.epId));
      let done;
      try { ({ done } = await scanSeries(key, failed.map(ep => ep.epId))); }
      catch { continue; } // 无法确认的文件不能标作已补齐，重试提交前会严格复查。
      for (const t of group) {
        const original = tasks.get(t.id);
        const replacements=new Map();
        original?.episodes.forEach((ep,i)=>{
          if(ep.replaces)replacements.set(Number.isInteger(ep.index)?ep.index:i,ep.replaces);
        });
        t.episodes.forEach(ep => {
          if (ep.status !== "failed") return;
          const owner = replacements.get(ep.index);
          ep.recovered = done.has(ep.epId) && (!owner ||
            !tasks.get(owner)?.episodes.some(prev => prev.epId === ep.epId && !prev.superseded));
        });
        t.progress.recovered = t.episodes.filter(ep => ep.recovered).length;
      }
    }
  }

  // 同一作品的补集、重试和归档行共用正向分级，不能用任务 ID、剧名或目录猜作品身份。
  function taskRatings(scope) {
    const marked = new Set(), known = new Map();
    if (!scope) return marked;
    const identity=t=>t.archiveSource && t.archiveSeriesId ? seriesKeyOf(t.archiveSource,t.archiveSeriesId)
      : t.source && t.seriesId ? seriesKeyOf(t.source,t.seriesId) : null;
    const keys = new Set();
    for (const task of tasks.values()) {
      const k=identity(task);
      if(k && !known.has(k))known.set(k,!!scope.known(k));
      if((k && known.get(k)) || scope.marked(task)) {
        marked.add(task.id);
        if(k)keys.add(k);
      }
    }
    for(const t of tasks.values())if(keys.has(identity(t)))marked.add(t.id);
    return marked;
  }

  const posterUrl=t=>"/api/offline/poster/"+t.id+(t.posterVersion?"?v="+t.posterVersion:"");

  // 轻量分组接口只提供本地海报候选，不在每次订阅轮询时逐季查盘。
  async function downloadGroups(scope = null, {includeHidden=false}={}) {
    await load();
    const rated=taskRatings(scope);
    return {tasks:[...tasks.values()].filter(t=>(!scope?.permit||scope.permit(t)) && (!t.hidden || (!scope && includeHidden)) && (scope?.allow || !rated.has(t.id))).sort((a,b)=>b.createdAt-a.createdAt)
      .map(t=>({id:t.id,source:t.source,seriesId:t.seriesId||t.id,...displayFields(t),...(rated.has(t.id)&&{adult:true}),
        status:t.status,...(t.status==='paused'&&{pauseReason:pauseReason(t)}),subscription:!!t.subscription,mergeOnly:!!t.mergeOnly,replacement:!!t.replacement,
        progress:{failed:t.episodes.filter(e=>e.status==="failed").length},
        ...(t.library && (t.posterVersion || t.archiveRecord || t.merged?.file || t.episodes.some(e=>e.status==="done" && e.file))
          ? {localCover:posterUrl(t)} : {}),
        library:t.library?{groupId:t.library.groupId,seriesName:t.library.seriesName,season:t.library.season,
          ...(t.library.detachedFrom&&{detached:true})}:null}))};
  }

  async function seasonDownload(members,rows,recoveredBy) {
    const visible=members.filter(t=>rows.has(t.id));
    if(!visible.length)return null;
    let records;
    const row=await groupSummary(visible,{rows,excluded,members,
      // 隐藏成功任务不影响已有文件的有效性，但不返回隐藏任务 ID 或操作。
      verify:async (_,ids)=>{
        const result=await scanSeries(keyFor(visible[0]),ids,members);
        records=result.records;
        return result.done;
      },
      recovered:id=>{
        const owner=records.get(id)?.task;
        if(owner&&rows.has(owner.id))recoveredBy?.set(id,owner.id);
      }});
    row.timelineRevision=Math.max(...visible.map(taskEvents.revision));
    return row;
  }

  async function taskTimeline(id,scope=null) {
    await load();
    const anchor=get(id),rated=taskRatings(scope);
    const permitted=t=>(!scope?.permit||scope.permit(t))&&!t.hidden&&(scope?.allow||!rated.has(t.id));
    if(!permitted(anchor))throw fail("NOT_FOUND","下载任务不存在");
    if(taskEvents.unavailable)throw fail("PROTECTED","下载时间线回执无法核实，原始记录已保留");
    const related=[...tasks.values()].filter(t=>t.source===anchor.source&&t.seriesId===anchor.seriesId);
    const members=taskGroups(related).find(group=>group.includes(anchor));
    const visible=members.filter(permitted);
    const rows=new Map(visible.map(t=>[t.id,publicTask(t,true)]));
    const recoveredBy=new Map();
    const row=await seasonDownload(members,rows,recoveredBy);
    const current=taskRatings(scope);
    if(visible.some(t=>tasks.get(t.id)!==t||t.hidden||(!scope?.allow&&current.has(t.id))))
      throw fail("NOT_FOUND","下载任务不存在");
    if(!taskEvents.matches(visible))throw fail("BUSY","任务正在保存，稍后重新展开时间线");
    const {done,total,failed,excluded:removed}=row.progress;
    // 用当前可见、通过查盘的归属标出补回任务，不把原视频 ID、文件名或取流地址写入时间线。
    const events=taskEvents.timeline(visible);
    if(recoveredBy.size)for(const event of events)if(event.kind==="failure") {
      const entry=tasks.get(event.taskId).episodes.find((e,i)=>e.status==="failed"&&(e.index??i)===event.index);
      const owner=recoveredBy.get(entry?.epId);
      if(owner)event.recoveredBy=owner;
    }
    return {events,result:{done,total,failed,excluded:removed,
      verificationPending:row.verificationPending}};
  }

  // 只保留上次核验的版本号，不缓存请求内容。打开、手动刷新和操作后始终重新查盘。
  let lastSummary,lastAggregate;
  // 旧版换片把原任务的更新时间也记到了换片当天。只有换片回执、原件登记和原处理时间
  // 三者同时吻合才校正列表的日期，不迁移历史索引，也不覆盖后来真正的任务处理时间。
  function revisionOwners(){
    const result=new Set();
    for(const job of tasks.values()){
      if(job.replacement!=="revision")continue;
      for(const e of job.episodes){
        if(!e.revisionApplied||e.status!=="done"||e.file)continue;
        const owner=tasks.get(e.replaces);
        if(!owner||owner.status!=="done"||owner.source!==job.source||owner.seriesId!==job.seriesId||
          !(owner.mediaProcessedAt>=owner.createdAt&&owner.mediaProcessedAt<job.createdAt&&
            job.createdAt<=owner.updatedAt&&owner.updatedAt<=job.updatedAt))continue;
        if(owner.episodes.some(old=>old.file&&old.status==="done"&&old.epId===e.epId&&old.number===e.number&&
          old.bytes===e.bytes&&old.modified>0&&old.modified===e.modified))result.add(owner.id);
      }
    }
    return result;
  }
  async function downloadSummary(since, hiddenOnly = false, scope = null, factsRevision = null, aggregate = false) {
    await load();
    const rated=taskRatings(scope), blocked=scope && !scope.allow;
    const visible=[...tasks.values()].filter(t=>(!scope?.permit||scope.permit(t)) && !!t.hidden===hiddenOnly && (!blocked || !rated.has(t.id))).sort((a,b)=>b.createdAt-a.createdAt);
    const revised=revisionOwners();
    const rows=visible.map(task=>{
      const row=publicTask(task,true);
      row.summary=true;
      if(rated.has(task.id))row.adult=true;
      row.processedAt=revised.has(task.id)?task.mediaProcessedAt:
        Math.max(task.updatedAt || task.createdAt || 0, task.mediaProcessedAt || 0);
      row.fallback=task.episodes.find(ep=>ep.fallback)?.fallback||"";
      if(task.library && (task.posterVersion || row.progress.done || row.merged.file || task.archiveRecord)) {
        row.remoteCover=row.cover;
        row.cover=posterUrl(holdsMedia(task)?task:tasks.get(task.episodes[0]?.replaces)||task);
      }
      return row;
    });
    if(blocked){
      const queued=rows.filter(row=>row.queuePosition>0).sort((a,b)=>a.queuePosition-b.queuePosition);
      queued.forEach((row,i)=>{row.queuePosition=i+1;row.queueSize=queued.length;});
    }
    const fingerprint=data=>crypto.createHash("sha256").update(JSON.stringify(data)).digest("hex");
    if(aggregate&&!hiddenOnly) {
      // 不缓存内容。提交代号覆盖隐藏、补集、更名等索引变更；可见行同时覆盖未落盘的实时进度。
      // 只有带 since 的同范围轮询可复用上一次核验。手动打开或刷新、操作后的读取均重新查盘。
      const stamp=fingerprint([taskRevision,!!blocked,factsRevision,rows]);
      const age=Date.now()-lastAggregate?.at;
      if(since&&since===lastAggregate?.revision&&stamp===lastAggregate.stamp&&age>=0&&age<15000)
        return {unchanged:true,revision:since};
      const detail=new Map(rows.map(r=>[r.id,r])),summaries=[];
      for(const members of taskGroups(scope?.permit?[...tasks.values()].filter(scope.permit):tasks.values())) {
        const row=await seasonDownload(members,detail);
        if(row)summaries.push(row);
      }
      // 分集核验期间可能有其他浏览器隐藏了任务，也可能刚更新了分级依据。
      const current=taskRatings(scope);
      if(visible.some(t=>tasks.get(t.id)!==t||t.hidden||rated.has(t.id)!==current.has(t.id)))
        throw fail("BUSY","下载列表可见范围已变化，请刷新");
      const revision=fingerprint(['seasons',!!blocked,factsRevision,summaries]);
      if(!summaries.some(row=>row.verificationPending))lastAggregate={stamp,revision,at:Date.now()};
      else lastAggregate=null;
      return since===revision?{unchanged:true,revision}:{tasks:summaries,revision};
    }
    const stamp=fingerprint([hiddenOnly,!!blocked,factsRevision,rows,[...tasks.values()].filter(t=>!!t.hidden!==hiddenOnly).map(t=>[t.id,t.updatedAt,t.status])]);
    if(since && since===lastSummary?.revision && stamp===lastSummary.stamp && Date.now()-lastSummary.at<15000)
      return {unchanged:true,revision:since};

    // 和完整任务共用磁盘核验，避免旧失败记录重复计数。只有存在重试记录时才建立原任务索引。
    const originals=new Map();
    for(const row of rows){
      if(!row.subscription || row.status!=="failed" || row.progress.done || !row.progress.failed)continue;
      const key=seriesKeyOf(row.source,row.seriesId);
      if(!originals.has(key))originals.set(key,visible.filter(other=>other.subscription &&
        seriesKeyOf(other.source,other.seriesId||other.id)===key && other.episodes.some(e=>e.status==="done"))
        .map(other=>({id:other.id,ids:new Set(other.episodes.map(e=>e.epId))})));
      row.retryOf=originals.get(key).find(other=>tasks.get(row.id).episodes.every(e=>e.epId&&other.ids.has(e.epId)))?.id||"";
    }
    await verifyFailures(rows);
    for(const row of rows) {
      row.episodes=row.episodes.filter(e=>!e.recovered);
      if(!row.episodes.length)row.retryOf="";
    }
    const revision=fingerprint([hiddenOnly,!!blocked,factsRevision,rows]);
    lastSummary={stamp,revision,at:Date.now()};
    return since===revision?{unchanged:true,revision}:{tasks:rows,revision};
  }

  function get(id) {
    const task = tasks.get(String(id || ""));
    if (!task) throw fail("NOT_FOUND", "下载任务不存在");
    return task;
  }

  function runningCount() {
    let count = 0;
    for (const task of tasks.values()) {
      if (task.status === "running" || task.status === "merging") count += 1;
    }
    return count;
  }

  function load() {
    if(storageError)return Promise.reject(fail(storageCode,storageError));
    if (loaded) return Promise.resolve();
    if(migration.frozen)return Promise.reject(fail("PROTECTED","档案迁移索引待核，请重启核实"));
    if (!loadPromise) {
      loadPromise = doLoad().catch((error) => {
        loadPromise = null;
        throw error;
      });
    }
    return loadPromise;
  }

  async function doLoad() {
    readSettings();
    await ensureRoot();
    await migration.loadPending();
    async function recoverMetadata(rows) {
      try { await recoverMetadataJournal(dataRoot,rows); }
      catch {stopStorage("中断的资料写入无法核对，已保留文件和登记");}
    }
    initialized=await fsp.lstat(initializedFile).then(st=>{
      if (!st.isFile() || st.nlink!==1)stopStorage("索引初始化标记异常，已暂停写入");
      return true;
    },e=>{
      if(e.code==="ENOENT")return false;
      throw e;
    });
    let raw = "";
    try {
      const st=await fsp.lstat(stateFile);
      if(!st.isFile() || st.nlink!==1)stopStorage("任务索引文件异常，已暂停写入");
      raw = await fsp.readFile(stateFile);
      hasIndex=true;
    } catch (error) {
      if (error && error.code === "ENOENT") {
        if(migration.pendingCount){migration.freeze();throw fail("PROTECTED","档案迁移待核且原索引不存在");}
        const names=await fsp.readdir(stateDir);
        if(initialized || names.some(n=>n.startsWith("tasks.json.") || n==="archive-v2" || n==="archive-migrations") ||
           await hasMetadataJournal(dataRoot) || policy.hasHistory?.())stopStorage("已登记片库缺少任务索引，请核对数据卷和备份");
        await checkVolumes([]);
        await recoverMetadata([]);
        loaded = true;
        return;
      }
      // 迁移未完成时，原索引无法读取不能继续恢复或启动普通写入。
      if(migration.pendingCount)migration.freeze();
      // 读失败（权限/IO）不能当作「没有历史」继续：向上报错，下一次调用重试。
      throw error;
    }
    let parsed = null;
    let corrupt = "";
    try {
      parsed = JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(raw));
      if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.tasks)) corrupt = "状态文件结构不合法";
    } catch (error) {
      corrupt = "JSON 解析失败：" + String((error && error.message) || error);
    }
    if(corrupt&&migration.pendingCount){migration.freeze();throw fail("PROTECTED","档案迁移待核且原索引不可读取");}
    if (corrupt) {
      // 保留原件，重复启动复用相同字节的备份。只有人工核实后才恢复写入。
      const backup = stateFile + ".corrupt-" + crypto.createHash("sha256").update(raw).digest("hex");
      try {
        await fsp.writeFile(backup, raw, { flag: "wx" });
      } catch (error) {
        if(error.code!=="EEXIST" || !(await fsp.readFile(backup).catch(()=>null))?.equals(raw))
          reportSaveError("backup_corrupt", error);
      }
      log(JSON.stringify({ event: "downloads_state_corrupt", reason: corrupt.slice(0, 200), backup }));
      stopStorage("任务索引损坏，已保留原件并暂停写入");
    }
    const ids=new Set();
    for (const task of parsed.tasks) {
      if(!task || !/^dl-[a-z0-9]+-[0-9a-f]{6}$/.test(task.id) || ids.has(task.id) ||
          !Array.isArray(task.episodes) || task.episodes.some(e=>!e || typeof e!=="object"))
        stopStorage("任务索引含无效或重复记录，已暂停写入");
      ids.add(task.id);
    }
    try {
      const keys=JSON.parse(await fsp.readFile(orderFile,"utf8"));
      if(!Array.isArray(keys) || keys.some(k=>typeof k!=="string" || !k.startsWith("hongguo|")))throw Error();
      for(const key of keys)pendingOrder.add(key);
    } catch(error) {
      if(error.code!=="ENOENT")stopStorage("顺序待核登记异常，已暂停写入");
    }
    await checkVolumes(parsed.tasks);
    if(migration.pendingCount && await hasMetadataJournal(dataRoot))
      stopStorage("档案与资料恢复同时待核，已保留现场");
    await recoverMetadata(parsed.tasks);
    await migration.recoverOnLoad(parsed.tasks);
    taskEvents.restore(parsed.tasks,parsed.taskEvents);
    const order = new Set(restoreQueue && Array.isArray(parsed.queue) ? parsed.queue : []);
    for (const task of parsed.tasks) {
      if(isArchivedSource(task.source)||migration.blocked([task])){tasks.set(task.id,task);continue;}
      // 整季任务只有已验证的成片才会存盘。清理分集时若被中断，保留多余原片，不能重跑合并。
      if (task.mergeOnly && task.merged?.status === "done") task.status = "done";
      // 只自动恢复新版本明确登记、尚未开始的普通下载。订阅条件、合并输入等运行时
      // 约束不能跨重启重建；旧版队列和在途任务也继续按「已中断」处理。
      const waiting = task.status === "queued" && order.has(task.id) && task.restoreQueued === true &&
        !task.hidden && !task.canceled && !task.mergeOnly && !task.subscription && !task.replacement &&
        !pendingOrder.has(keyFor(task)) && task.source !== "archive" && !task.episodes.some(ep => ep.status === "running");
      if (!waiting && ["queued", "running", "merging"].includes(task.status)) {
        task.status = "interrupted";
        task.error = "服务重启导致中断，可点「重试」继续";
        for (const ep of task.episodes) if (ep.status === "running") ep.status = "pending";
      }
      if (task.merged && task.merged.status === "running") {
        task.merged.status = "failed";
        task.merged.error = "合并被中断";
      }
      task._proc = null;
      task.canceled = false;
      media.restore(task);
      tasks.set(task.id, task);
    }
    queue = [...order].map(id => tasks.get(id)).filter(task => task?.status === "queued" && !isArchivedSource(task.source));
    await reconcilePublished();
    await persistApi("load");
    loaded = true;
    pump();
  }

  function withAuth(url, credential) {
    if (!credential || new URL(url).origin !== new URL(selfBase).origin) return url;
    if (/[?&]at=/.test(url)) return url;
    return url + (url.indexOf("?") === -1 ? "?" : "&") + "at=" + encodeURIComponent(credential);
  }

  function proxyUrlFor(task, episode) {
    return catalog.play(task.source, {
      flag: task.lineFlag || "flag",
      id: episode.epId,
      ...(task.source==="huolong" ? {download:true} : {}),
    });
  }

  function makeGuard(task, runToken) {
    let rejectSignal;
    const signal = new Promise((_resolve, reject) => { rejectSignal = reject; });
    // 没有 wait 方时也先挂一个处理函数，避免取消时产生未处理拒绝。
    signal.catch(() => {});
    const controller = new AbortController();
    const guard = {
      canceled: false,
      abort:controller.signal,
      signal,
      cancel() {
        if (guard.canceled) return;
        guard.canceled = true;
        controller.abort();
        rejectSignal(canceledError());
      },
      check() {
        if (task._runToken !== runToken || guard.canceled || task.canceled) throw canceledError();
      },
    };
    return guard;
  }

  function whileRunning(task, runToken, promise) {
    const guard = task._guard;
    if (task._runToken !== runToken || !guard) return Promise.reject(canceledError());
    if (guard.canceled || task.canceled) return Promise.reject(canceledError());
    return Promise.race([Promise.resolve(promise), guard.signal]);
  }

  // VVC 整集暂存、编码和火龙混合编码合并共用一个位置。普通直存和 -c copy 不排这条队。
  // 等待中允许立即取消，但不得提前放行后面的任务；已开始的转换须等进程退出再交接。
  async function withEncoder(task, runToken, convert) {
    const previous = encoderTail;
    let release;
    const done = new Promise(resolve => { release = resolve; });
    encoderTail = previous.then(() => done);
    try {
      await whileRunning(task, runToken, previous);
      task._guard.check();
      return await convert();
    } finally { release(); }
  }

  function trackChild(task, child) {
    let resolveExit;
    const exit = new Promise((resolve) => { resolveExit = resolve; });
    let exited = false;
    const markExit = () => {
      if (exited) return;
      exited = true;
      if (task._proc === child) {
        task._proc = null;
        task._procExit = null;
      }
      resolveExit();
    };
    if (child && typeof child.once === "function") {
      child.once("exit", markExit);
      child.once("close", markExit);
      child.once("error", markExit);
    }
    task._proc = child;
    task._procExit = exit;
    return {
      exit,
      // 仅在子进程真的结束（exit/close/error）时才清空句柄；release 供已知已结束的路径调用。
      release: markExit,
    };
  }

  // 取消时先终止并等待子进程真正退出，避免旧进程还在写目录时新 run 已启动。
  async function stopChild(task) {
    const child = task._proc;
    const exit = task._procExit;
    if (!child) return;
    try { child.kill("SIGTERM"); } catch { /* already gone */ }
    if (!exit) return;
    let finished = false;
    let timer = null;
    await new Promise((resolve) => {
      const done = () => {
        if (finished) return;
        finished = true;
        if (timer) clearTimeout(timer);
        resolve();
      };
      exit.then(done);
      timer = setTimeout(() => {
        try { child.kill("SIGKILL"); } catch { /* already gone */ }
        // SIGKILL 后再等进程真实退出；极少数不可杀状态 1s 后兜底。
        timer = setTimeout(done, 1000);
        if (timer.unref) timer.unref();
      }, 2000);
      if (timer.unref) timer.unref();
    });
  }

  function runFfmpeg(task, runToken, args, onProgress) {
    return new Promise((resolve, reject) => {
      const guard = task._guard;
      if (task._runToken !== runToken || task.canceled || (guard && guard.canceled)) {
        reject(canceledError());
        return;
      }
      let child;
      try {
        child = spawnProcess(ffmpeg, ["-hide_banner", "-nostdin", "-y", "-loglevel", "error", "-progress", "pipe:1", ...args], {
          windowsHide: true,
        });
      } catch (error) {
        reject(new Error("无法启动 ffmpeg：" + String((error && error.message) || error)));
        return;
      }
      const tracker = trackChild(task, child);
      let stderr = "";
      let stdout = "";
      child.stdout.on("data", (data) => {
        stdout += data.toString("utf8");
        if (stdout.length > 16000) stdout = stdout.slice(-16000);
        const lines = stdout.split(/\r?\n/);
        const values = {};
        for (const line of lines) {
          const at = line.indexOf("=");
          if (at > 0) values[line.slice(0, at).trim()] = line.slice(at + 1).trim();
        }
        if (onProgress) onProgress(values);
      });
      child.stderr.on("data", (data) => {
        stderr += data.toString("utf8");
        if (stderr.length > 8000) stderr = stderr.slice(-8000);
      });
      child.on("error", (error) => {
        tracker.release();
        if (error && error.code === "ENOENT") reject(new Error("未找到 ffmpeg：第三方源下载与合并需要 ffmpeg（部署镜像已内置）"));
        else reject(new Error("ffmpeg 启动失败：" + String((error && error.message) || error)));
      });
      child.on("close", (code, signal) => {
        tracker.release();
        if (task._runToken !== runToken) {
          reject(canceledError());
          return;
        }
        if (task.canceled || (guard && guard.canceled)) {
          reject(canceledError());
          return;
        }
        if (code === 0) {
          resolve({ stderr });
          return;
        }
        const tail = stderr.replace(/https?:\/\/[^\s'"]+/gi, "[媒体地址]").trim().split(/\r?\n/).filter(Boolean).slice(-3).join(" ").slice(0, 300);
        const error = new Error("ffmpeg 处理失败（" + (signal || "退出码 " + code) + "）" + (tail ? "：" + tail : ""));
        if (args.includes("-xerror") && task._stagedEpisode) error.transcoding = true;
        if (args.includes("h264_qsv") || args.includes("h264_vaapi")) {
          // 多行诊断的尾部可能只有退出码。优先识别磁盘错误，只有明确的设备或编码失败才允许重试。
          if (/no space left on device|disk quota exceeded/i.test(stderr)) error.code = "ENOSPC";
          else if (!signal && !/read-only file system|input\/output error|error writing|error opening output file|error muxing|invalid data found|error decoding/i.test(stderr)) {
            error.encoderFailure = /\[h264_(?:qsv|vaapi) @|\[AVHWDeviceContext @|\[(?:Parsed_)?hwupload|(?:error|failed) (?:while )?opening encoder|no VA display|error initializing an internal MFX session/i.test(stderr);
          }
        }
        reject(error);
      });
    });
  }

  // ffprobe：确认「下载下来的到底是什么编码」。红果同一部剧的不同分集可能混 HEVC 与 H.266(VVC)，
  // 而 VVC 文件多数播放器放不了，也绝对不能和别的编码 concat 在一起。
  const ffprobe =
    process.env.FFPROBE_PATH ||
    (path.isAbsolute(ffmpeg)
      ? path.join(path.dirname(ffmpeg), process.platform === "win32" ? "ffprobe.exe" : "ffprobe")
      : "ffprobe");

  function runProbe(file, task = null, runToken = null, formats = null) {
    return new Promise((resolve) => {
      const guard = task && task._guard;
      if (task && (task._runToken !== runToken || task.canceled || (guard && guard.canceled))) {
        resolve(null);
        return;
      }
      let child;
      try {
        child = spawnProcess(ffprobe, ["-v", "error", "-show_entries", "format=duration,size:stream=codec_type,codec_name,width,height,nb_frames,duration"+(formats?","+videoFields:""), "-of", "json", file], { windowsHide: true });
      } catch {
        resolve(null);
        return;
      }
      if (task) trackChild(task, child);
      let out = "";
      let done = false;
      const finish = (value) => {
        if (done) return;
        done = true;
        try { child.kill(); } catch { /* already exited */ }
        resolve(value);
      };
      const timer = setTimeout(() => finish(null), 15000);
      if (timer.unref) timer.unref();
      child.stdout.on("data", (data) => {
        out += data.toString("utf8");
        if (out.length > 262144) out = out.slice(-262144);
      });
      child.on("error", () => { clearTimeout(timer); finish(null); });
      child.on("close", (code) => {
        clearTimeout(timer);
        if (code !== 0) { finish(null); return; }
        try {
          const parsed = JSON.parse(out);
          const video = (parsed.streams || []).find((item) => item.codec_type === "video") || {};
          if(formats)formats.set(file,videoFormat(video));
          const duration = Number(parsed.format && parsed.format.duration) || 0;
          const size = Number(parsed.format && parsed.format.size) || 0;
          finish({ frames: Number(video.nb_frames) || 0, videoDuration: Number(video.duration) || 0,
            hasAudio: (parsed.streams || []).some(item => item.codec_type === "audio"),
            codec: String(video.codec_name || "").toLowerCase(), width: Number(video.width) || 0, height: Number(video.height) || 0, duration, size });
        } catch {
          finish(null);
        }
      });
    });
  }

  async function probeEpisode(task, episode, runToken) {
    const meta = await whileRunning(task, runToken, runProbe(path.join(task.dir, episode.file), task, runToken));
    if (task._runToken !== runToken) throw canceledError();
    task._guard.check();
    if (!meta) return null;
    episode.meta = meta;
    episode.codec = meta.codec;
    episode.width = meta.width;
    episode.height = meta.height;
    episode.duration = Math.round(meta.duration * 1000) / 1000;
    return meta;
  }

  // 排他发布，不覆盖已存在的文件（包括用户放入的文件及上游重新排号前的文件）。
  async function syncDir(dir) {
    const handle=await fsp.open(dir,fs.constants.O_RDONLY|fs.constants.O_DIRECTORY|fs.constants.O_NOFOLLOW);
    try { await handle.sync(); } finally { await handle.close(); }
  }

  async function publish(tmp, file) {
    try { await fsp.link(tmp, file); }
    catch (e) {
      if (e.code === "EEXIST") throw fail("BAD_INPUT", "已有同名文件，未覆盖");
      throw e;
    }
    try { await syncDir(path.dirname(file)); }
    catch(error) { error.published=true;throw error; }
    try {
      await fsp.unlink(tmp);
      await syncDir(path.dirname(file));
    } catch(error) {
      // 成品已经排他发布。保留可核对的异常，不重下视频或按文件名补删。
      log(JSON.stringify({event:"download_temp_retire_failed",code:error.code||"UNKNOWN"}));
    }
  }

  async function publicationProof(file) {
    const handle=await fsp.open(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);
    try {
      const stamp=publicationIdentity;
      const st=await handle.stat({bigint:true});
      if(!st.isFile() || st.size<=0n)throw fail("PROTECTED","分集候选无效");
      await handle.sync();
      const hash=crypto.createHash("sha256");
      for await (const chunk of handle.createReadStream({autoClose:false}))hash.update(chunk);
      const live=await fsp.lstat(file,{bigint:true});
      if(stamp(live)!==stamp(st) || stamp(await handle.stat({bigint:true}))!==stamp(st))
        throw fail("PROTECTED","分集核验时发生变化");
      return {identity:stamp(st),bytes:Number(st.size),modified:(await handle.stat()).mtimeMs,digest:hash.digest("hex")};
    } finally {await handle.close();}
  }

  const samePublication=(a,b)=>a.identity===b.identity&&a.digest===b.digest&&a.bytes===b.bytes;
  function revisionStat(file,proof) {
    const st=fs.lstatSync(file,{bigint:true});
    if(!st.isFile()||st.nlink!==1n||[st.dev,st.ino,st.size,st.mtimeNs].join(":")!==proof.identity)
      throw fail("PROTECTED","分集被改动或另有硬链接，请先核对原文件");
    return st;
  }

  // 原任务始终是唯一播放入口。换片任务只保留下载回执，不参与片库、补集或版本管理。
  function finishRevision(task,ep,owner,original,proof){
    if(original.nfoPending)original.nfoIdentity=proof.identity;
    const record={bytes:proof.bytes,total:proof.bytes,modified:proof.modified,status:"done",error:""};
    for(const k of ["meta","width","height","duration","codec","channel","quality","fallback","sourceVideo"])
      if(ep[k]!==undefined)original[k]=ep[k];else delete original[k];
    Object.assign(original,record);
    // 正片登记和独立回执一起提交，原下载日期保持不变。
    Object.assign(ep,record,{file:"",revisionApplied:true});
    delete ep.publishing;
    task.updatedAt=Date.now();
  }

  async function syncRevisionArchive(owner){
    if(owner.library&&[...tasks.values()].some(t=>holdsMedia(t)&&keyFor(t)===keyFor(owner)&&t.archiveRecord))
      await archiveCurrent(owner);
  }

  async function commitRevision(task,ep,tmp,proof,previous){
    const key=keyFor(task);
    // 停止请求持有剧集锁等待本轮结束。此处只持目录锁，避免取消和发布互相等待。
    return withSeriesLock("library",async()=>{
      task._guard.check();
      if(mutating.has(key)||readers.has(key)||migration.frozen)throw fail("BUSY","本季正在使用，请稍后重试");
      mutating.add(key);
      let switched=false;
      try{
        const group=[...tasks.values()].filter(t=>keyFor(t)===key);
        if(migration.blocked(group))throw fail("PROTECTED","本季档案正在核对");
        await requireNoOrderRecovery(group);
        await checkPath(dataRoot,task.dir);
        await versionOrigin(task,ep);
        const owner=tasks.get(ep.replaces),target=path.join(task.dir,previous.file);
        if(path.dirname(tmp)!==task.dir||!owner.episodes.includes(previous)||!previous.file.endsWith(".mp4")||
            group.some(t=>t.episodes.some(e=>e!==previous&&e.file===previous.file)))
          throw fail("PROTECTED","原片的目录或归属有变化");
        const original=await publicationProof(target);
        if(original.digest===proof.digest)throw fail("DOWNLOAD","平台视频和本地原片内容相同，无需换片");
        ep.publishing={...proof,id:ep.epId,revision:true,file:ep.file,tmp:path.basename(tmp),
          original:{...original,file:previous.file}};
        await persistApi("revision_intent");
        await checkPath(dataRoot,task.dir);
        await versionOrigin(task,ep);
        // 与最后一次鉴权、原片及临时文件身份复核之间不让出事件循环。只在同一目录原子改名。
        if(migration.frozen||readers.has(key)||previous.file!==ep.publishing.original.file||
            versionIdentityOfStat(revisionStat(target,original))!==ep.versionOffer.identity)
          throw fail("PROTECTED","原片已变化或正在使用，请重新检查");
        revisionStat(tmp,proof);
        fs.renameSync(tmp,target);
        switched=true;
        await syncDir(task.dir);
        const committed=await publicationProof(target);
        if(!samePublication(committed,proof))stopStorage("换片后文件待核对，请保留现场");
        finishRevision(task,ep,owner,previous,committed);
        // 仅同步原任务已有的分季档案。即使下集取消，本集的大小和时长也已登记。
        await syncRevisionArchive(owner);
        await persistApi("revision_applied");
      }catch(error){
        if(switched)stopStorage("换片后文件或索引待核对，已暂停写入");
        delete ep.publishing;
        throw error;
      }finally{mutating.delete(key);}
    });
  }

  // 重启只核对原路径。已改名则补登记，未改名则保留原片，不能根据同名文件推断成功。
  async function recoverRevision(task,ep,p){
    const offer=revisionOffer(ep.versionOffer),owner=tasks.get(ep.replaces);
    const original=owner?.episodes.find(e=>e.epId===ep.epId&&e.status==="done"&&!e.superseded);
    if(task.replacement!=="revision"||p.revision!==true||!original?.file||!p.original||
        task.source!=="hongguo"||owner.dir!==task.dir||keyFor(owner)!==keyFor(task)||offer.owner!==owner.id||
        offer.epId!==ep.epId||offer.number!==original.number||ep.number!==original.number||
        original.file!==p.original.file||path.basename(original.file)!==original.file||original.bytes!==p.original.bytes||
        typeof p.tmp!=="string"||path.basename(p.tmp)!==p.tmp||!p.tmp.startsWith(ep.file+"."+task.id+".")||
        !/^[a-f0-9]{12}[.]part$/.test(p.tmp.slice(ep.file.length+task.id.length+2)))
      throw fail("PROTECTED","换片凭据不符");
    const target=path.join(task.dir,original.file),proof=await publicationProof(target);
    revisionStat(target,proof);
    if(samePublication(proof,p)){
      finishRevision(task,ep,owner,original,proof);
      await syncRevisionArchive(owner);
      if(task.episodes.every(e=>e.status==="done")){task.status="done";task.error="";}
    }else{
      if(!samePublication(proof,p.original))throw fail("PROTECTED","原文件与记录不符");
      await versionOrigin(task,ep,true);
      const tmp=path.join(task.dir,p.tmp);
      let trial;
      try{trial=await publicationProof(tmp);}catch(e){if(e.code!=="ENOENT")throw e;}
      if(trial){
        if(!samePublication(trial,p))throw fail("PROTECTED","临时文件与记录不符");
        revisionStat(tmp,p);
        fs.unlinkSync(tmp);
      }
      delete ep.publishing;
    }
  }

  async function reconcilePublished() {
    for(const task of tasks.values()) {
      if(migration.blocked([task]))continue;
      for(const ep of task.episodes) {
        const p=ep.publishing;
        if(!p)continue;
        if(typeof ep.file!=="string" || path.basename(ep.file)!==ep.file || !ep.file ||
            ep.epId!==p.id || p.file!==ep.file)stopStorage("中断分集登记不符");
        await checkPath(dataRoot,task.dir);
        if(p.revision||task.replacement==="revision"){
          try{await recoverRevision(task,ep,p);}
          catch{stopStorage("中断换片的原片或分集身份已变化，已保留现场");}
          continue;
        }
        const file=path.join(task.dir,ep.file);
        let proof;
        try { proof=await publicationProof(file); }
        catch(error) {
          if(error.code==="ENOENT"){delete ep.publishing;continue;}
          stopStorage("中断分集无法核验，已保留现场");
        }
        if(proof.identity!==p.identity || proof.digest!==p.digest || proof.bytes!==p.bytes ||
            (excluded(task,ep.epId)&&!restoring(task,ep)))stopStorage("中断分集已变化，已保留现场");
        const owner=ep.replaces && tasks.get(ep.replaces);
        const previous=owner?.episodes.find(e=>e.epId===ep.epId&&e.status==="done"&&!e.superseded);
        if(ep.replaces && (!previous?.file || keyFor(owner)!==keyFor(task)))
          stopStorage("中断分集的原记录已变化");
        finishPublication(task,ep,{size:proof.bytes,mtimeMs:proof.modified},previous);
        delete ep.publishing;
      }
      // 仅恢复明确选择不保留分集、已提交成片清理意图的任务。
      if(task.pruning && task.merged?.status==="done" && task.keepEpisodes===false && !task.mergeOnly){
        await checkPath(dataRoot,task.dir);
        if(!await validFile(task.dir,task.merged))stopStorage("合并视频已变化，请核对保留的原片");
        for(const ep of task.episodes) {
          if(!ep.file || !task.pruning.includes(ep.epId))continue;
          if(path.basename(ep.file)!==ep.file)stopStorage("清理中的分集路径无效");
          try {await fsp.lstat(path.join(task.dir,ep.file));}
          catch(error) {
            if(error.code!=="ENOENT")throw error;
            ep.file="";ep.inMerged=true;
            clearPendingNfo(ep);
          }
        }
        delete task.pruning;
      }
    }
  }

  // 修复和升级只写入新文件。核对平台分集 ID、原记录和实际视频规格，禁止串剧、降档或丢音轨。
  async function publishEpisode(task, episode, tmp, file) {
    // HLS 与转码输出事先没有准确长度。成品替换原片前必须再次核对真实余额。
    await ensureSpace(task);
    task._guard.check();
    const stat = await fsp.lstat(tmp);
    if (!stat.isFile() || !stat.size) throw fail("DOWNLOAD", "分集文件无效");
    let previous;
    if (task.replacement) {
      const owner = episode.replaces ? get(episode.replaces) : null;
      previous = owner?.episodes.find(ep => ep.epId === episode.epId && !ep.superseded && ep.status === "done");
      if ((excluded(task, episode.epId) && !restoring(task, episode)) ||
          (owner && (keyFor(task) !== keyFor(owner) || !previous?.file || previous.inMerged)))
        throw fail("DOWNLOAD", "原分集已变化，未发布新文件");
      const cancel = new AbortController();
      task._guard.signal.catch(() => cancel.abort());
      const revision=task.replacement==="revision";
      const opts = { signal: cancel.signal, ffmpeg, ffprobe, tracks:revision||task.replacement==="upgrade" };
      let before = previous?.meta;
      if (revision || task.replacement === "upgrade") {
        if(revision)await versionOrigin(task,episode);
        if (!await validFile(owner.dir, previous)) throw fail("DOWNLOAD", "原片已变化，不能升级画质");
        before = await inspectMedia(dataRoot, path.join(owner.dir, previous.file), opts);
        if (!before.ok) throw fail("DOWNLOAD", "无法核实原片规格，不能升级画质");
      }
      const meta = await inspectMedia(dataRoot, tmp, { ...opts, deep: true });
      if (!meta.ok || meta.bytes !== stat.size || (before?.hasAudio || before?.audio) && !meta.audio ||
          (!revision && before?.duration > 0 && Math.abs(meta.duration - before.duration) > Math.max(1, before.duration * .02)))
        throw fail("DOWNLOAD", "新视频校验未通过，保留原文件");
      if (task.replacement === "upgrade" && !episode.versionOffer?.variant &&
          (meta.width < before.width || meta.height < before.height ||
          meta.width * meta.height <= before.width * before.height))
        throw fail("DOWNLOAD", "新视频分辨率没有提升，保留原文件");
      if(task.replacement==="upgrade"&&!coversTracks(before,meta))
        throw fail("DOWNLOAD","音轨或字幕发生变化，已保留原文件");
      if(revision){
        // 错片修正后实际长度可以不同，时长证据只与本轮平台数据核对。
        const offer=episode.versionOffer;
        if(!meta.deep||!meta.audio||!meta.tracks.some(t=>t.type==="audio")||!coversTracks(before,meta))
          throw fail("DOWNLOAD","新版分集的音轨或字幕不完整，保留原片");
        if(meta.width<before.width||meta.height<before.height||Math.min(meta.width,meta.height)<offer.height)
          throw fail("DOWNLOAD","新版分集的分辨率不足，保留原片");
        if(Math.abs(meta.duration-offer.duration)>=1)
          throw fail("DOWNLOAD","新版分集与本次平台时长不符，请重新检查");
      }else if(episode.versionOffer){
        const ref=(t,e)=>({source:t.source,seriesId:t.seriesId,epId:e.epId,number:e.number,sourceVideo:e.sourceVideo});
        const result=validateUpgrade(before,meta,ref(owner,previous),ref(task,episode),episode.versionOffer);
        if(!result.ok||Math.min(meta.width,meta.height)<episode.versionOffer.height)
          throw fail("DOWNLOAD",result.reason||"新视频未达到候选档位，保留原文件");
        if(!await validFile(owner.dir,previous))throw fail("PROTECTED","原片已变化");
        requireDispatch(task,episode);
      }
      Object.assign(episode, { meta: { ...meta, hasAudio: meta.audio }, codec: meta.codec,
        width: meta.width, height: meta.height, duration: meta.duration });
    }
    // 排他发布前保存精确的分集、候选身份和摘要。没有此证据时绝不按文件名接管。
    const proof=await publicationProof(tmp);
    if(proof.bytes!==stat.size || proof.modified!==stat.mtimeMs)throw fail("DOWNLOAD","分集候选已变化");
    task._guard.check();
    if(task.replacement==="revision")return commitRevision(task,episode,tmp,proof,previous);
    episode.publishing={...proof,id:episode.epId,file:episode.file};
    // 与原片发布凭据同一笔持久化。即使 link 成功后马上断电，核实原片时也能恢复待写记录。
    if(task._nfoRevision&&task._nfoRevision===policy.episodeNfo?.revision()&&library.nfo!==false)
      episode.publishing.nfoPending=task._nfoRevision;
    try {
      await persistApi("publish_intent");
      task._guard.check();
      if(episode.versionOffer)await versionOrigin(task,episode);
      await publish(tmp,file);
    } catch(error) {
      if(!error.published)delete episode.publishing;
      else stopStorage("分集发布后目录同步失败，请重新核验");
      throw error;
    }
    finishPublication(task,episode,stat,previous);
    delete episode.publishing;
    // 直下视频随后由 ffprobe 打开成品；转码只探测过临时名。在原片交给资料流程前
    // 按刚登记的发布身份复核。无法证实单链接时保留成品和待写标记，由资料流程独立检查。
    try {
      if((await fsp.lstat(file)).nlink!==1)await videoVersion(dataRoot,file,proof,proof.identity);
    } catch(error) {
      log(JSON.stringify({event:"download_video_link_review",taskId:task.id,index:episode.index,code:error.code||"UNKNOWN"}));
    }
  }

  function finishPublication(task,episode,stat,previous) {
    // 发布后即便暂停打断接下来的探测，也不能把已成功发布的文件退回 pending。
    Object.assign(episode, { status: "done", bytes: stat.size, total: stat.size, modified: stat.mtimeMs });
    if(episode.publishing?.nfoPending&&!task.mergeOnly&&!task.replacement){
      episode.nfoPending=episode.publishing.nfoPending;
      // 即时生成、暂停恢复和跨进程巡检都核对发布时的原片身份。
      episode.nfoIdentity=episode.publishing.identity;
    }
    if (restoring(task, episode)) policy.restored(task.source, task.seriesId, episode.epId, episode.restoreStamp);
    // 正常补回同名文件时，原缺失记录也不得再把新文件判成损坏或参与目录迁移。
    if (!previous && episode.replacesMissing) {
      for (const priorId of episode.replacesMissing) {
        const old = tasks.get(priorId)?.episodes.find(e => e.epId === episode.epId && e.file === episode.file);
        if (old) { old.file = ""; old.superseded = true; }
      }
    }
    if(previous&&episode.versionOffer){
      // 中断恢复也执行同一分支。主版本保持原任务所有权，候选须由用户在版本管理中确认。
      episode.superseded=true;
      episode.retainedFile=episode.file;
      episode.file="";
      return;
    }
    if (previous) {
      previous.superseded = true;
      previous.retainedFile = previous.file;
      previous.file = "";
    }
  }

  // 红果有些集只提供 VVC。沿用站内播放的原帧率和音轨，不把 VVC 文件直接当普通 MP4 发布。
  async function downloadVvc(task, episode, runToken, stream, file, tmp) {
    const guard = task._guard;
    const controller = new AbortController();
    guard.signal.catch(() => controller.abort());
    let staged;
    try {
      const total = Number(stream.total);
      episode.total = total;
      let stageWrite;
      staged = await stageVvcInput({
        total,
        async beforeWrite(dir,bytes){
          stageWrite={bytes,...await space.stage(task,episode,dir,bytes)};
          guard.check();
        },
        async chunk(start, end) {
          guard.check();
          const data = await whileRunning(task, runToken, withTimeout(stream.chunk(start, end), 30000, "分块读取超时"));
          guard.check();
          if (data.length !== end - start + 1) throw fail("DOWNLOAD", "VVC 视频分块不完整");
          return data;
        },
      }, controller.signal).catch(error=>{
        if(noSpace(error)){
          error.stage=true;
          // 原生写入也可能在预占通过后报错，不能误记成媒体盘故障。
          if(stageWrite)Object.assign(error,stageWrite,{writeFailure:true});
        }
        throw error;
      });
      guard.check();
      storage.release(episode);
      task._stagedEpisode=episode;
      if (!staged.frameRate || !staged.frames) throw fail("DOWNLOAD", "缺少原始视频帧率或帧数，未转码");
      const [num, den] = staged.frameRate.split("/").map(Number);
      const duration = staged.frames * den / num;
      let encoder = encoderInfo({codec:"vvc"}).active;
      const encode = async () => {
        task._transcodeWritten=0;
        await ensureSpace(task,total,true);
        guard.check();
        const args = h264Args(staged, { encoder });
        if (encoder === "x264" && !args.includes("-threads")) args.push("-threads", "2");
        return runFfmpeg(task, runToken, ["-xerror", "-threads", "2", ...args, "-movflags", "+faststart", "-f", "mp4", tmp],
          values => {
            const written=Number(values.total_size);
            if(Number.isSafeInteger(written)&&written>0){
              task._transcodeWritten=written;
              storage.written(task,written);
            }
            const seconds = Number(values.out_time_us) / 1000000;
            if (seconds > 0) episode.bytes = Math.min(total - 1, Math.floor(total * seconds / duration));
            task.updatedAt = Date.now();
          });
      };
      try {
        await encode();
      } catch (error) {
        guard.check();
        if (!error.encoderFailure || encoder === "x264") throw error;
        // 在旧进程关闭后复用已暂存的 VVC 和音轨，失败时只重试一次，不重新取流。
        await fsp.rm(tmp, { force: true });
        guard.check();
        log(JSON.stringify({ event: "download_encoder_fallback", taskId: task.id, index: episode.index, encoder }));
        encoder = "x264";
        episode.bytes = 0;
        await encode();
      }
      guard.check();
      const meta = await whileRunning(task, runToken, runProbe(tmp, task, runToken));
      guard.check();
      if (!meta || meta.codec !== "h264" || !meta.width || !meta.height || !meta.size ||
          meta.frames !== staged.frames || (staged.hasAudio && !meta.hasAudio) ||
          !(duration > 0) || Math.abs(meta.videoDuration - duration) > 0.15 || Math.abs(meta.duration - duration) > 1) {
        throw fail("DOWNLOAD", "转码文件帧数、时长或音轨校验未通过，未保存");
      }
      const stat = await fsp.lstat(tmp);
      guard.check();
      if (!stat.isFile() || stat.size !== meta.size) throw fail("DOWNLOAD", "转码文件大小异常");
      await publishEpisode(task, episode, tmp, file);
      Object.assign(episode, { modified: stat.mtimeMs, bytes: stat.size, total: stat.size,
        stageBytes:staged.stageBytes,meta, codec: meta.codec, width: meta.width, height: meta.height, duration: meta.duration });
      log(JSON.stringify({ event: "download_transcode_done", taskId: task.id, index: episode.index, encoder }));
    } finally {
      if (staged) await dropStage(staged.dir);
      storage.release(episode);
      delete task._transcodeWritten;
      delete task._stagedEpisode;
      if(episode.status!=="done"&&!episode.publishing)await fsp.rm(tmp, { force: true }).catch(() => {});
    }
  }

  async function downloadBuiltin(task, episode, runToken) {
    const guard = task._guard;
    guard.check();
    const file = episode.file ? path.join(task.dir, episode.file) : "";
    if (!file) throw new Error("分集文件名缺失");
    // 临时分片按 task id + 本次 runToken 隔离，旧进程/并发任务绝不共用同一个 .part。
    const tmp = file + "." + task.id + "." + runToken + ".part";
    let stream = null;
    // 播放器保留原在线策略。只有新取流进入下载选档；手动换片仍与确认时的清单绑定。
    const best = task.quality === "best";
    const revision=task.replacement==="revision";
    let wanted = revision ? episode.versionOffer.height+"p" : best ? "auto" : task.quality || "auto";
    const variant = episode.versionOffer?.variant;
    delete episode.sourceVideo;
    const open = (quality, fresh) =>
      withTimeout(
        provider.stream(episode.epId, {
          quality, track:false, ...(fresh && { fresh:true }),
          ...(!revision && quality!=="compat" && {download:{
            strict:best || !!variant, variant, check:()=>requireDispatch(task,episode),
            signal:AbortSignal.any([guard.abort, AbortSignal.timeout(28000)]),
          }}),
        }),
        30000,
        "取流超时"
      );
    try {
      // 只清本次手动换片选中的分集，避免官方模型或取流地址沿用旧视频。
      if(revision)provider.invalidate?.(episode.epId);
      stream = await whileRunning(task, runToken, open(wanted,revision));
      guard.check();
    } catch (error) {
      if ((error && error.canceled) || task.canceled || guard.canceled) throw canceledError();
      requireDispatch(task, episode);
      if (best || variant || ["PROTECTED","DOWNLOAD","CENC_UNSUPPORTED","OFFICIAL_ABORTED"].includes(error?.code)) throw error;
      if (wanted !== "compat") {
        // 指定档位拿不到（该集没这档 / 上游风控）：退到官网明文 360P，至少能下下来。
        stream = await whileRunning(task, runToken, open("compat", false));
        guard.check();
        episode.fallback = "该集没有「" + wanted + "」档，已下载 360P 兼容版（H.264）";
        wanted = "compat";
      } else {
        // 上游取址偶发空响应：换新签名重试一次（与播放链路的容错一致）。
        stream = await whileRunning(task, runToken, open("compat", true));
        guard.check();
      }
    } finally {
      // 取址还没开始读取媒体。失权后，迟到的失败也不能阻断其他人的补集。
      requireDispatch(task, episode);
    }
    if (best && stream.quality === "compat") {
      throw fail("DOWNLOAD", "高清源未返回可用视频，请稍后重试或手动选择兼容档");
    }
    guard.check();
    // 只接收确认时展示的档位和长度。等待期间平台再次更换文件，必须重新检查。
    if(revision&&(stream.quality!==wanted||Number(stream.total)!==episode.versionOffer.bytes))
      throw fail("PROTECTED","平台文件已再次变化，请重新检查本季片源");
    if (variant && !matchesVariant(variant, stream.sourceVideo, stream.total))
      throw fail("PROTECTED", "候选画质已变化，请重新检查");
    if (stream.sourceVideo) episode.sourceVideo = stream.sourceVideo;
    episode.quality = stream.quality || wanted;
    episode.codec = String(stream.codec || "").toLowerCase();
    episode.channel = stream.channel || "";
    await ensureSpace(task, Number(stream.total) || 0, true);
    if (episode.codec === "vvc") return withEncoder(task, runToken, () => {
      requireDispatch(task, episode);
      return downloadVvc(task, episode, runToken, stream, file, tmp);
    });
    const total = Number(stream.total) || 0;
    if (!total) throw new Error("上游没有返回分集长度");
    episode.total = total;
    let handle = await fsp.open(tmp, task.replacement==="revision"?"wx":"w");
    try {
      requireDispatch(task, episode);
      let offset = 0;
      while (offset < total) {
        guard.check();
        const end = Math.min(offset + CHUNK - 1, total - 1);
        const chunk = Buffer.from(await whileRunning(task, runToken, withTimeout(stream.chunk(offset, end), 30000, "分块读取超时")));
        guard.check();
        const want = end - offset + 1;
        if (chunk.length !== want) throw new Error("分块长度不一致（" + chunk.length + "/" + want + "）");
        if (offset === 0) {
          const probe = probeMp4Head(chunk);
          if (!probe.ok) throw new Error("首块不是 MP4（" + (probe.reason || probe.box || "unknown") + "）");
          const measured = probeDownloadVideoInfo(chunk,total);
          if (episode.sourceVideo && (!measured || Object.keys(measured).some(k => measured[k] !== episode.sourceVideo[k])))
            throw fail("DOWNLOAD","分集视频轨在选档后发生变化，请重试");
          if (measured) episode.sourceVideo = measured;
        }
        for (let pos=0;pos<chunk.length;) {
          guard.check();
          const {bytesWritten}=await handle.write(chunk,pos,chunk.length-pos,offset+pos);
          if (!bytesWritten) throw fail("DOWNLOAD","分集写入未取得进展");
          pos+=bytesWritten;
        }
        guard.check();
        offset += chunk.length;
        storage.written(task,offset);
        episode.bytes = offset;
        task.updatedAt = Date.now();
      }
      guard.check();
      if ((await handle.stat()).size!==total) throw fail("DOWNLOAD","分集写入长度不符");
      await handle.sync();
      guard.check();
      await handle.close();
      handle = null;
      guard.check();
      await publishEpisode(task, episode, tmp, file);
      guard.check();
      episode.bytes = total;
      episode.total = total;
      if (!task.replacement) await probeEpisode(task, episode, runToken);
    } catch (error) {
      if (handle) await handle.close().catch(() => {});
      if(episode.status!=="done"&&!episode.publishing)await fsp.rm(tmp, { force: true }).catch(() => {});
      throw error;
    }
  }

  async function downloadJs(task, episode, runToken) {
    const guard = task._guard;
    guard.check();
    let play;
    try {
      play = await whileRunning(task, runToken, withTimeout(proxyUrlFor(task, episode), 60000, "解析播放地址超时"));
    } finally {
      requireDispatch(task, episode);
    }
    const type = String((play && play.type) || "");
    let url = String((play && play.url) || "");
    if (!url) throw new Error("源没有返回播放地址");
    if (type !== "mp4" && type !== "hls") throw new Error("该源返回的地址格式不支持下载（" + (type || "unknown") + "）");
    if (url.startsWith("/")) url = selfBase + url;
    const credential = typeof token === "function" ? token() : token;
    url = withAuth(url, credential);
    const file = path.join(task.dir, episode.file);
    const tmp = file + "." + task.id + "." + runToken + ".part.mp4";
    try {
      await fsp.rm(tmp, { force: true }).catch(() => {});
      requireDispatch(task, episode);
      if (type === "mp4" && play.url.startsWith("/api/media?")) {
        const controller = new AbortController();
        guard.signal.catch(() => controller.abort());
        await downloadMp4({ selfBase, route: play.url, token: credential, tmp, signal: controller.signal,
          beforeWrite:(total,offset)=>ensureSpace(task,total-offset,offset===0),
          progress(bytes, total) {
            guard.check();
            storage.written(task,bytes);
            episode.bytes = bytes;
            episode.total = total;
            task.updatedAt = Date.now();
          },
        });
      } else {
        // 黄果、黄桃使用独立 TS 分片。避免开放式 Range 被媒体代理切成 2 MiB 后，
        // 部分 FFmpeg 版本把尚未读完的分片作为完整输入交给封装器。
        const input = ["huangguo", "huangtao", "huolong"].includes(task.source) && type === "hls" ? ["-http_seekable", "0"] : [];
        await ensureSpace(task);
        requireDispatch(task, episode);
        await runFfmpeg(task, runToken, [...input, "-i", url, "-c", "copy", "-movflags", "+faststart", tmp], (values) => {
          const size = Number(values.total_size) || 0;
          if (size > 0) episode.bytes = size;
          task.updatedAt = Date.now();
        });
      }
      guard.check();
      const stat = await fsp.stat(tmp).catch(() => null);
      guard.check();
      if (!stat || !stat.size) {
        await fsp.rm(tmp, { force: true }).catch(() => {});
        throw new Error("下载结果为空（源地址可能已失效）");
      }
      guard.check();
      if (task.source==="huolong") {
        const meta=await whileRunning(task, runToken, runProbe(tmp, task, runToken));
        if (!meta?.hasAudio || !meta.width || !meta.duration || !play.duration || Math.abs(meta.duration-play.duration)>1.5)
          throw new Error("火龙正片轨道或时长不完整，已保留重试机会");
        guard.check();
      }
      await publishEpisode(task, episode, tmp, file);
      guard.check();
      episode.bytes = stat.size;
      episode.total = stat.size;
      if (!task.replacement) await probeEpisode(task, episode, runToken);
    } catch (error) {
      if(episode.status!=="done"&&!episode.publishing)await fsp.rm(tmp, { force: true }).catch(() => {});
      throw error;
    }
  }

  // 仅记录可核验的文件版本。旧合集、缺少元数据、外部引用等情形仍可播放，不能据此批量清理原片。
  async function mergeIdentity(dir, record) {
    if (!record.file || record.modified == null || path.basename(record.file) !== record.file) return null;
    const st = await fsp.lstat(path.join(dir,record.file)).catch(() => null);
    if (!st || st.nlink !== 1 || !matchesFile(st, record)) return null;
    return [st.dev, st.ino, st.size, st.mtimeMs, st.ctimeMs];
  }

  async function merge(task, runToken) {
    const guard = task._guard;
    guard.check();
    // 合并顺序必须按分集序号，不能按追加顺序（issue #20 引入追加后可能乱序）。
    const done = task.mergeOnly
      ? task._inputs.map(({ ep }, index) => ({ ...ep, index }))
      : task.episodes.filter(ep => ep.status === "done" && ep.file).sort((a, b) => a.index - b.index);
    if (done.length < 2) return;
    let outputBytes=done.reduce((sum,ep)=>sum+ep.bytes,0);
    await ensureSpace(task,outputBytes);
    guard.check();
    // 临时清单与输出分片按 task id + runToken 隔离，取消/重试不会与旧进程共用文件。
    const listFile = path.join(task.dir, ".concat-" + task.id + "-" + runToken + ".txt");
    const out = path.join(task.dir, mergedFile(task.library, safeName(task.title, "merged")));
    const tmp = out + "." + task.id + "." + runToken + ".part.mp4";
    const intermediates = new Map();
    // 复用合并前的逐集复核，不给旧索引补写推测的位深，也不增加第二次磁盘探测。
    const formats = task.source==="huolong"?new Map():null;
    const originals = [];

    try {
      // 合并前强制重新 probe 每一集（不能信任旧 meta）：缺失、探测失败、零时长或编码/分辨率不一致都不得合并。
      for (const ep of done) {
        guard.check();
        if (task.keepEpisodes !== false) {
          const identity = await mergeIdentity(task.dir,ep);
          originals.push({ id:String(ep.epId), file:ep.file, identity });
        }
        if (task.mergeOnly && !await validFile(task.dir, ep)) throw new Error("分集在等待合并时已变更");
        const meta = await whileRunning(task, runToken, runProbe(path.join(task.dir, ep.file), task, runToken, formats));
        guard.check();
        if (!meta || !meta.codec || !(Number(meta.duration) > 0)) {
          const why = !meta ? "探测失败或无法解析" : (!meta.codec ? "缺少视频编码信息" : "时长无效（" + meta.duration + "s）");
          throw new Error("合并前探测未通过：第 " + (ep.index + 1) + " 集" + why + "，未合并（已保留每集文件）");
        }
        ep.meta = meta;
        ep.codec = meta.codec;
        ep.width = meta.width;
        ep.height = meta.height;
        ep.duration = Math.round(meta.duration * 1000) / 1000;
      }
      // 火龙偶尔在同一剧内交替下发 HEVC 和 AVC。仅为合并准备兼容副本，原始分集不动。
      const mixed = task.source==="huolong" && done.some(ep=>ep.meta.codec==="h264") &&
        done.some(ep=>ep.meta.codec==="hevc") && done.every(ep=>["h264","hevc"].includes(ep.meta.codec) &&
          ep.meta.hasAudio && ep.meta.width===done[0].meta.width && ep.meta.height===done[0].meta.height);
      if (mixed) {
        const snapshot=encoderInfo();
        for (const ep of done) {
          if(ep.meta.codec!=="hevc") continue;
          guard.check();
          const input=path.join(task.dir,ep.file);
          const output=listFile+"-"+ep.index+".mp4";
          intermediates.set(ep,output);
          const info=selectForInput(snapshot,formats.get(input));
          const convert=async ({active:encoder,hevcDecoder})=>{
            await ensureSpace(task,outputBytes+ep.bytes,true);
            guard.check();
            const args=h264Args({kind:"hevc",mp4File:input,hasAudio:true},{encoder,hevcDecoder});
            if(encoder==="x264" && !args.includes("-threads")) args.push("-threads","2");
            await runFfmpeg(task,runToken,[...args,"-video_track_timescale","90000",output],()=>{});
          };
          await withEncoder(task, runToken, async () => {
            const attempts=transcodeAttempts(info);
            for(const [i,choice] of attempts.entries()){
              try{await convert(choice);break;}
              catch(e){
                if(i+1===attempts.length||!e.encoderFailure)throw e;
                guard.check();
              }
            }
          });
          const converted=await whileRunning(task,runToken,runProbe(output,task,runToken));
          if(converted?.codec!=="h264" || !converted.hasAudio || converted.width!==ep.meta.width ||
            converted.height!==ep.meta.height || Math.abs(converted.duration-ep.meta.duration)>1)
            throw new Error("合并用兼容分集验证失败，原始分集已保留");
          outputBytes+=(await fsp.lstat(output)).size-ep.bytes;
        }
      }
      // 编码/分辨率不一致绝对不能 concat：ffmpeg 可能返回 0，产出一个只有第一集能播的坏文件。
      const sigs = new Set(done.map((ep) => (intermediates.has(ep) ? "h264" : ep.meta.codec) + "|" + ep.meta.width + "x" + ep.meta.height));
      if (sigs.size > 1) {
        task.merged = {
          status: "skipped",
          file: "",
          bytes: 0,
          error: "分集编码/分辨率不一致（" + Array.from(sigs).join("、") + "），已保留每集文件、未合并",
        };
        task.updatedAt = Date.now();
        await persistBackground("merge_skipped");
        return;
      }
      guard.check();
      task._mergeOutputBytes=outputBytes;
      task.status = "merging";
      task.merged = { status: "running", file: "", bytes: 0, error: "" };
      task.updatedAt = Date.now();
      await persistBackground("merge_start");
      guard.check();
      const lines = done.map((ep) => {
        const abs = (intermediates.get(ep) || path.join(task.dir, ep.file)).replace(/'/g, "'\\''");
        return "file '" + abs + "'";
      });
      await fsp.writeFile(listFile, lines.join("\n") + "\n");
      guard.check();
      await fsp.rm(tmp, { force: true }).catch(() => {});
      guard.check();
      await ensureSpace(task,outputBytes,true);
      await runFfmpeg(task, runToken, ["-f", "concat", "-safe", "0", "-i", listFile, "-c", "copy", "-movflags", "+faststart", tmp], (values) => {
        const size = Number(values.total_size) || 0;
        if (size > 0 && task._runToken === runToken) {
          storage.written(task,size);
          task.merged.bytes = size;
          task.updatedAt = Date.now();
        }
      });
      guard.check();
      const stat = await fsp.stat(tmp).catch(() => null);
      guard.check();
      if (!stat || !stat.size) throw new Error("合并结果为空");
      guard.check();
      // 在独占临时名上完成校验。最终名一旦发布，任何失败分支都不能按路径删除它。
      // 合并后校验：probe 失败、零时长或明显短于分集合计（ffmpeg 退出码 0 的静默截断）都标失败，绝不 done。
      const mergedMeta = await whileRunning(task, runToken, runProbe(tmp, task, runToken));
      guard.check();
      if (!mergedMeta || !mergedMeta.codec || !(Number(mergedMeta.duration) > 0)) {
        throw new Error("合并校验未通过：合并后探测失败或时长为 0（已保留每集文件）");
      }
      const expected = done.reduce((sum, ep) => sum + (Number(ep.duration) || 0), 0);
      if (!(expected > 0)) throw new Error("合并校验未通过：分集总时长无效（已保留每集文件）");
      const tolerance = Math.max(2, expected * 0.02);
      if (mergedMeta.duration < expected - tolerance) {
        throw new Error(
          "合并校验未通过：合并后 " + mergedMeta.duration.toFixed(1) + "s，分集合计约 " + expected.toFixed(1) + "s（已保留每集文件）"
        );
      }
      const checked=await fsp.lstat(tmp);
      if (!checked.isFile() || checked.nlink!==1 || checked.dev!==stat.dev || checked.ino!==stat.ino ||
          checked.size!==stat.size || checked.mtimeMs!==stat.mtimeMs)
        throw fail("DOWNLOAD","合并候选已变化，保留原片");
      guard.check();
      const movieHandle=await fsp.open(tmp,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);
      try {await movieHandle.sync();} finally {await movieHandle.close();}
      guard.check();
      await ensureSpace(task);
      guard.check();
      await publish(tmp, out);
      // 版本证明只决定是否展示“清理已合并原片”，不参与合并、重试、自动补集的判定。
      let proof;
      if (originals.length === done.length && originals.every(e => e.identity)) {
        const movie = await mergeIdentity(task.dir,{file:path.basename(out),bytes:stat.size,modified:stat.mtimeMs});
        if (movie && movie[0] === stat.dev && movie[1] === stat.ino) {
          proof = {movie, originals};
          // 仅为逐段时长可核实、没有混合转码的成片建立选集定位。用探测原值，避免逐集取整积累误差。
          const duration=done.reduce((sum,ep)=>sum+ep.meta.duration,0);
          if (!intermediates.size && Math.abs(mergedMeta.duration-duration)<0.25) {
            let time=0;
            for (const [i,entry] of originals.entries()) {
              entry.start=time;
              time+=done[i].meta.duration;
            }
          }
        }
        guard.check();
      }
      task.merged = {
        status: "done",
        ...(proof && {proof}),
        file: path.basename(out),
        bytes: stat.size,
        modified: stat.mtimeMs,
        error: "",
        codec: mergedMeta.codec,
        duration: Math.round(mergedMeta.duration * 1000) / 1000,
      };
      task.updatedAt = Date.now();
    } catch (error) {
      const canceled = !!(error && error.canceled) || guard.canceled || task.canceled || task._runToken !== runToken;
      await fsp.rm(tmp, { force: true }).catch(() => {});

      if (task._runToken === runToken) {
        if (canceled) {
          task.merged = { status: "canceled", file: "", bytes: 0, error: "已取消" };
          task.updatedAt = Date.now();
          throw (error && error.canceled) ? error : canceledError();
        }
        task.merged = { status: "failed", file: "", bytes: 0, error: String((error && error.message) || error).slice(0, 300) };
        if (noSpace(error)) throw error;
        task.updatedAt = Date.now();
      } else if (error && error.canceled) {
        throw error;
      }
    } finally {
      storage.release(task);
      delete task._mergeOutputBytes;
      for(const temp of intermediates.values()) await fsp.rm(temp,{force:true}).catch(()=>{});
      await fsp.rm(listFile, { force: true }).catch(() => {});
    }
  }

  const inspect = owners => inspectSeasonArchive({root:dataRoot,owners,settings:library,ffmpeg,excluded:policy.excluded});
  const media = mediaMaintenance({
    tasks, keyFor, locked:withOfflineLock, inspect, log,
    rebind:owners=>{
      const owned=new Set(owners), paths=new Set(owners.map(t=>t.archiveRecord?.path).filter(Boolean));
      // 季锁和library锁内，若其他任务声明同一档案或同季目录，拒绝重新认领。
      if([...tasks.values()].some(t=>holdsMedia(t)&&!owned.has(t)&&(paths.has(t.archiveRecord?.path)||
        owners.some(o=>o.dir===t.dir&&o.library?.season===t.library?.season))))return null;
      return rebindSeasonArchive({root:dataRoot,owners,settings:library,ffmpeg,excluded:policy.excluded});
    },
    save:() => persistBackground("media_check"),
    repair:(owners,result) => fillSeason(owners,null,result.missing.every(k=>k==="archive") ? result.refs : null),
  });

  const editFields=createFieldEditor({root:dataRoot,ffmpeg,locked:withOfflineLock});
  const posters=createPosterRepair({root:dataRoot,ffmpeg,locked:withOfflineLock,allTasks:()=>[...tasks.values()].filter(holdsMedia),
    async official(t){
      const d=await catalog.detail(t.source,t.seriesId,{subscriptionMerge:true,metadataOnly:true,verifyIdentity:true});
      if(d.source!==t.source||String(d.id)!==t.seriesId||!d.episodes?.length||!t.title.trim()||t.title.trim()!==d.title?.trim())return null;
      return freshPoster(d,catalog,ffmpeg);
    },
  });
  const fields=createArchiveFields({root:dataRoot,locked:withOfflineLock,
    write:args=>writeConfirmedFields({root:dataRoot,...args})});

  async function fillSeason(owners,detail,refs,{imagesOnly=false,official,save,syncNfo=false}={}) {
    const t = archiveTask(owners);
    if (!t || !t.library || t.source === "archive") throw fail("BAD_INPUT","请选择已归档的分集");
    await checkPath(dataRoot,t.dir);
    await checkPath(dataRoot,t.library.seriesDir);
    // 只在候选上补资料。目录查询、取图及 JSON 发布期间，别季的保存仍然看到原记录。
    const draft=owners.map(o=>({...o,...(o.metadata&&{metadata:o.metadata.map(m=>({...m}))})}));
    const target=archiveOwner(draft);
    if(detail){
      checkMetadataRoster(owners,detail);
      target.libraryData={...target.libraryData};
      const filled=[];
      for(const [field,r] of Object.entries(target.editor?.season||{})){
        if(field==='poster'||field==='title'||r.locked)continue;
        if(!(Array.isArray(r.value)?r.value.length:r.value)&&(Array.isArray(detail[field])?detail[field].length:detail[field]))
          filled.push({field,after:detail[field]});
      }
      if(filled.length)target.editor=acceptedFields(target.editor,filled,Date.now());
      if(isMature(detail))target.libraryData.adult=true;
      for(const k of ["desc","actors","directors","tags","fanart","year","score"]){
        if(Array.isArray(detail[k])?detail[k].length:detail[k]) target.libraryData[k]=detail[k];
      }
      if(detail.cover)target.cover=detail.cover;
    }
    const created=new Map();
    let check;
    async function commit(undoRecord){
      if(save){
        media.begin(draft);
        check=await inspect(draft);
        if(check.archive!=="ok")throw fail("BUSY","本季档案在补齐期间发生变化");
        await media.finish(draft,0,0,check);
      }
      const changes=[];
      for(const [i,o] of owners.entries()){
        const next=draft[i];
        for(const k of ["metadata","editor","libraryData","cover","posterVersion","archiveRecord","archiveList","mediaStatus","mediaProcessedAt"]){
          if(o[k]===next[k])continue;
          changes.push([o,k,o[k],Object.hasOwn(o,k)]);
          if(Object.hasOwn(next,k))o[k]=next[k];else delete o[k];
        }
      }
      const rollback=()=>{
        for(const [o,k,value,had] of changes.splice(0)){
          if(had)o[k]=value;else delete o[k];
        }
        undoRecord();
      };
      try {await (save?save(rollback):persistApi("media_archive",rollback));}
      catch(error){if(!error.indexUncertain)rollback();throw error;}
    }
    try{
      // 仅清单过期时不访问平台，也不生成或改写任何海报和 NFO。
      const art=refs?{refs,created:[],generated:[],missing:[]}:await backfillArt({
        root:dataRoot,task:t,settings:library,detail:detail||undefined,catalog,ffmpeg,log,
        official,owned:owners.flatMap(o=>o.metadata||[]),record:(file,info)=>created.set(file,{path:file,...info})});
      for(const file of art.created){
        const rec=created.get(file);
        if(!rec)throw fail("PROTECTED","未能核实新建资料");
        await registeredFile(dataRoot,rec);
        const prev=draft.flatMap(v=>v.metadata||[]).find(m=>m.path===file);
        if(prev)Object.assign(prev,rec);else (target.metadata||=[]).push(rec);
      }
      const addedPoster=!refs&&!art.hadPoster&&!!art.refs.seasonPoster;
      if(addedPoster)for(const o of draft)o.posterVersion=Date.now();
      const nfoFiles=syncNfo&&detail&&library.nfo!==false?await nfoUpdates(dataRoot,draft,t):[];
      const doc=await writeSeasonArchive({root:dataRoot,owners:draft,ffmpeg,detail,imagesOnly,refs:art.refs,
        excluded:policy.excluded,save:commit,nfoFiles});
      return {refs:art.refs,generated:art.generated.length,missing:check?.missing||art.missing,complete:doc.complete,addedPoster,
        updated:art.created.length+nfoFiles.length,count:doc.episodes.filter(e=>e.status==="ready").length,verified:!!detail};
    }catch(error){
      if(error.indexUncertain)throw error;
      // backfillArt 只排他新建。索引未提交时仅回收仍能核对到本次创建句柄的单链接附件。
      for(const rec of created.values()){
        try{
          await registeredFile(dataRoot,rec);
          const st=await fsp.lstat(rec.path);
          if(st.nlink===1&&st.dev===rec.dev&&st.ino===rec.ino&&st.size===rec.bytes&&st.mtimeMs===rec.modified)await fsp.unlink(rec.path);
        }catch{log(JSON.stringify({event:"media_attachment_retained",taskId:t.id}));}
      }
      throw error;
    }
  }

  // 远程查详情在锁外，取得锁后再次核对任务，避免重组期间沿用旧路径。
  async function buildArchive(source, seriesId, { refresh = true, archiveOnly = false, uid, posterOnly = false, refreshTask } = {}) {
    await load();
    if(migration.blockedKey(source,seriesId))throw fail("PROTECTED","档案迁移恢复待核");
    let detail = null;
    if (!archiveOnly && refresh && source !== "archive") {
      try {
        const d = await catalog.detail(source, seriesId, {subscriptionMerge:true,metadataOnly:true,verifyIdentity:true});
        if (d.source === source && String(d.id) === seriesId && d.episodes?.length) detail = d;
      } catch(error) { if(refreshTask)throw error; /* 失联时使用已下载的资料 */ }
    }
    const single=uid!==undefined && !archiveOnly && library.poster!==false;
    const official=single && detail ? await freshPoster(detail,catalog,ffmpeg) : null;
    return withOfflineLock(source,seriesId,async ({tasks:owners,save}) => {
      const t=archiveTask(owners);
      if(!t?.library)throw fail("BAD_INPUT","本季未入库");
      const matched=detail && !!t.title.trim() && t.title.trim()===detail.title?.trim();
      if(refreshTask){
        if(!owners.includes(refreshTask))throw fail("BUSY","任务已变化，请重新选择");
        if(!matched||refreshTask.title.trim()!==t.title.trim())throw fail("BAD_INPUT","来源返回的剧目不匹配");
      }
      if(posterOnly){
        if(!single)throw fail("BAD_INPUT","请先启用海报功能");
        return posters.review({uid,owners,save,jpeg:matched?official:null,auto:false});
      }
      const local=await inspect(owners);
      if(local.archive==="conflict" || (archiveOnly && local.missing.some(k=>k!=="archive"))){
        await media.finish(owners,0,0,local);
        await save();
        throw fail("BAD_INPUT","档案不匹配或本地资料仍有缺失，已保留原文件");
      }
      const merge=fields.merge(t,matched?detail:null);
      const outcome=await fillSeason(owners,merge.detail,archiveOnly?local.refs:null,{
        imagesOnly:archiveOnly,official:matched?official:null,save,syncNfo:uid!==undefined||!!refreshTask,
      });
      if(refreshTask)return {updated:outcome.updated,missing:archiveOwner(owners).mediaStatus?.missing||[],
        ...(merge.changes.length&&{pendingFields:merge.changes.length})};
      if(single){
        if(outcome.addedPoster){
          outcome.poster=outcome.generated ? {state:"generated",message:"未取得平台海报，已用视频截图临时补齐"}
            : {state:"added",message:"已补齐本季海报"};
        }else if(!outcome.refs.seasonPoster)outcome.poster={state:"absent",message:"本季仍缺海报，请稍后再试"};
        else outcome.poster=await posters.review({uid,owners,save,jpeg:matched?official:null});
      }
      if(uid!==undefined){
        outcome.fields=fields.review(uid,owners,merge.changes);
        if(!outcome.fields && matched && library.nfo!==false && detail.desc)
          outcome.fields=await fields.reviewPlot(uid,owners,detail.desc);
      }
      return outcome;
    },{skipClean:true});
  }

  async function archiveCurrent(t,detail) {
    if(!t.library||t.source==="archive")return;
    const owners=[...tasks.values()].filter(x=>holdsMedia(x)&&keyFor(x)===keyFor(t));
    // 整季清空后仅保留订阅、集号与禁补凭据，后台刷新不得重建季目录。
    if(owners.some(o=>o.seasonFilesRemoved)){
      if(!owners.some(o=>o.merged?.file||o.episodes.some(e=>e.status==="done"&&e.file&&!e.superseded)))return;
      for(const o of owners)delete o.seasonFilesRemoved;
    }
    if(migration.blocked(owners))throw fail("PROTECTED","档案迁移恢复待核");
    try{
      await writeSeasonArchive({root:dataRoot,owners,detail,ffmpeg,excluded:policy.excluded,save:undo=>persistApi("season_archive",undo)});
    }catch(error){
      checkCommitError(error);
      log(JSON.stringify({event:"archive_deferred",taskId:t.id}));
      if(error.indexUncertain)throw error;
    }
    await media.finish(owners);
  }

  function occupiedFiles(){
    const known=new Set();
    for(const t of tasks.values()){
      for(const ep of [...t.episodes,t.merged]){
        for(const f of [ep?.file,ep?.retainedFile])if(f)known.add(path.join(t.dir,f));
      }
    }
    return known;
  }

  async function rebuildLibrary(){
    await load();
    if(migration.pendingCount||migration.frozen)throw fail("PROTECTED","档案迁移恢复待核");
    const root=rootDir;
    const {items,report,archiveDirs}=await recoverArchives(root,{known:occupiedFiles()});
    return withSeriesLock("library",async()=>{
      if(migration.pendingCount||migration.frozen)throw fail("PROTECTED","档案迁移恢复待核");
      if(root!==rootDir)throw fail("BUSY","下载目录已变化，请重新扫描");
      const known=occupiedFiles(),inserted=[];
      const keys=new Set([...tasks.values()].flatMap(t=>[keyFor(t),seriesKeyOf(t.archiveSource,t.archiveSeriesId)]));
      try{
        for(const t of items){
          const files=[...t.episodes,...(t.merged?.file?[t.merged]:[])];
          if(keys.has(keyFor(t))||keys.has(seriesKeyOf(t.archiveSource,t.archiveSeriesId))||
              files.some(e=>known.has(path.join(t.dir,e.file)))){
            report.conflicts++;report.seasons--;report.episodes-=t.episodes.length;continue;
          }
          await checkPath(root,t.dir);
          for(const e of files){
            if(!await validFile(t.dir,e))throw fail("BUSY","扫描期间视频已更改，未提交索引");
            known.add(path.join(t.dir,e.file));
          }
          t.id="dl-"+Date.now().toString(36)+"-"+crypto.randomBytes(3).toString("hex");
          keys.add(keyFor(t));
          keys.add(seriesKeyOf(t.archiveSource,t.archiveSeriesId));
          inserted.push(t);
        }
        for(const t of inserted)tasks.set(t.id,t);
        if(inserted.length)await persistApi("rebuild");
      }catch(err){
        for(const t of inserted)tasks.delete(t.id);
        throw err;
      }
      return {report,archiveDirs};
    });
  }

  async function metadata(task, fresh, prepare) {
    const lib = task.library;
    if (!lib) return { updated: 0, missing: ["归档信息"] };
    const names = { nfo: "剧集资料", seasonNfo: "分季资料", poster: "海报", fanart: "背景图", directory: "目录" };
    const missing = new Set();
    const owners = [...tasks.values()].filter(t => holdsMedia(t) && t.source === task.source && t.seriesId === task.seriesId &&
      t.dir === task.dir && t.library?.season === lib.season);
    const owned = owners.flatMap(t => t.metadata || []);
    const detail = fresh || task._detail || { ...task.libraryData, title: task.title,
      source: task.source, id: task.seriesId, cover: task.cover };
    const images=new Map();
    const created = await writeLibraryMetadata({
      journalRoot:dataRoot,editor:archiveTask(owners)?.editor||task.editor,posterCache,prepare,
      detail, seriesName: lib.seriesName, season: lib.season, seriesDir: lib.seriesDir,
      seasonDir: task.dir, rootDir: lib.root, settings: library, catalog, ffmpeg, log,
      artwork: { record:(file,info)=>images.set(file,info), frame: prepare ? undefined : () => localFrame(dataRoot, archiveTask(owners), ffmpeg) },
      owned, onMissing: key => missing.add(names[key] || "媒体资料"),
    }).catch(error=>{checkCommitError(error);throw error;});
    task.metadata ||= [];
    for (const file of created) {
      const stat = await fsp.lstat(file);
      const record = { path: file, bytes: stat.size, modified: stat.mtimeMs, ...images.get(file) };
      const prior = owned.find(m => m.path === file);
      if (prior) Object.assign(prior, record);
      else task.metadata.push(record);
    }
    if(created.some(file=>/(?:^|\/)(?:season\d{2,3}-)?poster\.jpg$/.test(file)))
      task.posterVersion=Math.max(Date.now(),(task.posterVersion||0)+1);
    return { updated: created.length, missing: [...missing] };
  }

  // 单季开始执行才准备附属文件。未排到的任务不写媒体库，补集/恢复不覆盖已有资料。
  async function prepareMedia(task,episode){
    const check=()=>{
      requireDispatch(task,episode);
      if(closing||migration.frozen||migration.blocked([task])||pendingOrder.has(keyFor(task)))
        throw fail("PROTECTED","本季资料暂时不能写入");
    };
    task._preparing=withSeriesLock("library",async()=>{
      check();
      const result=await metadata(task,undefined,check);
      if(result.updated)await persistBackground("media_prepared");
    });
    try{await task._preparing;}
    catch(error){
      if(error.canceled||error===revoked||error.indexUncertain||migration.frozen)throw error;
      log(JSON.stringify({event:"library_prepare_deferred",taskId:task.id}));
    }finally{delete task._preparing;}
    check();
  }

  async function refreshMetadata(id) {
    await load();
    const original = get(id);
    if(migration.blocked([original]))throw fail("PROTECTED","档案迁移恢复待核");
    if(original.recovered)throw fail("PROTECTED","恢复的本地文件为只读");
    if (!original.library || original.mergeOnly) throw fail("BAD_INPUT", "请选择已归档的分集任务");
    return buildArchive(original.source,original.seriesId,{refreshTask:original});
  }

  async function discardMergedEpisodes(task) {
    if (task.keepEpisodes !== false || task.merged?.status !== "done") return;
    // 受同盘回收保护时，合并不再隐式清除原片。用户仍可从已合并原片入口逐季确认。
    if(policy.recycle?.(task))return;
    if(!task.mergeOnly)task.pruning=task.episodes.filter(e=>e.status==="done"&&e.file).map(e=>e.epId);
    try {
      await persistApi("merge_verified");
      const inputs = task.mergeOnly ? task._inputs : task.episodes.map(ep => ({ task, ep }));
      for (const { task: owner, ep } of inputs) {
        if (ep.status !== "done" || !ep.file) continue;
        if (task.mergeOnly && (!owner.subscription || !ep.modified)) continue;
        if ([...tasks.values()].some(other => other !== owner && other.dir === task.dir && other.episodes.some(e => e.file === ep.file))) continue;
        await checkPath(dataRoot, task.dir);
        if (!await validFile(task.dir, task.merged)) throw new Error("合并文件已变更，保留原始分集");
        const file = path.join(task.dir, ep.file);
        const stat = await fsp.lstat(file);
        if (!matchesFile(stat, ep)) continue;
        if (protectedSeries(task) || readers.has(keyFor(task))) return;
        task._guard.check();
        if (task.mergeOnly && (task._shouldRun?.() === false || task._shouldKeep?.())) return;
        await fsp.unlink(file);
        ep.file = "";
        clearPendingNfo(ep);
        ep.inMerged = !task.mergeOnly; // 跨任务合并的文件归独立长视频任务所有。
      }
      await syncDir(task.dir);
    } finally {
      delete task.pruning;
    }
  }

  // 新下载与后续补写共用同一套目录核验。允许目录留空位，不按数组下标推断集号。
  function validateNfoDirectory(owners,detail) {
    const first=owners.find(t=>!t.mergeOnly),lib=first?.library;
    const reject=()=>{throw fail("EPISODE_CONFLICT","本季分集身份、集号或目录待核实");};
    if(!lib||!first.source||!first.seriesId||["archive","external"].includes(first.source)||
        pendingOrder.has(keyFor(first))||migration.blocked(owners)||
        owners.some(t=>t.recovered||t.partialOrderHandoff||keyFor(t)!==keyFor(first)||t.dir!==first.dir||
          t.library?.season!==lib.season||t.library?.groupId!==lib.groupId)||
        detail?.source!==first.source||String(detail.id)!==first.seriesId||detail.orderPending||
        detail.season&&Number(detail.season)!==lib.season)reject();
    if(detail.seasons?.length){
      const current=detail.seasons.filter(row=>String(row?.id)===first.seriesId);
      if(current.length!==1||Number(current[0].season)!==lib.season||
          detail.seasons.some(row=>row!==current[0]&&(row?.current||Number(row?.season)===lib.season)))reject();
    }
    const ids=validateSeries(first.source,first.seriesId,detail);
    checkMetadataRoster(owners,detail);
    const directory=new Map();
    for(const [i,row] of detail.episodes.entries()){
      const number=episodeNumber(row)||Number(/^E([1-9]\d*)$/i.exec(row.name||"")?.[1]);
      if(!Number.isSafeInteger(number)||number<1||row.provisional||row.numberConflict||
          row.available===false||row.playable===false)reject();
      directory.set(ids[i],{id:ids[i],number,name:row.name,desc:row.desc,plot:row.plot});
    }
    for(const t of owners)if(!t.mergeOnly)for(const ep of t.episodes){
      if(!ep.superseded&&(!ep.epId||ep.provisional||ep.numberConflict||
          !Number.isSafeInteger(ep.number)||directory.get(ep.epId)?.number!==ep.number))reject();
    }
    return directory;
  }

  function readNfoDetail(task) {
    return catalog.detail(task.source,task.seriesId,{verifyIdentity:true,metadataOnly:true,
      subscriptionMerge:true,freshSeason:task.source==="hongguo"});
  }

  function episodeWriter(task,runToken,revision) {
    const key=keyFor(task),owners=[...tasks.values()].filter(t=>holdsMedia(t)&&keyFor(t)===key);
    const guard=task._guard;
    const journal=path.join(task.dir,".aikan-reorder-S"+String(task.library.season).padStart(2,"0")+".json");
    let directory,checked=false,reported=false;
    const enabled=()=>library.nfo!==false&&policy.episodeNfo?.revision()===revision;
    const pending=ep=>ep.nfoPending===revision&&ep.status==="done"&&ep.file&&!ep.superseded&&!ep.inMerged;
    // 每个空位独占创建前核实开关和播放状态，取得句柄后完成这一份。归属及顺序保护始终有效。
    const check=(claimed=false)=>{
      if(task._runToken!==runToken||tasks.get(task.id)!==task||!claimed&&(!enabled()||readers.has(key))||
          migration.frozen||migration.blocked(owners)||pendingOrder.has(key))
        throw fail("PROTECTED","本季正在使用或集号尚待核实");
    };
    function deferred(stage,error){
      if(!reported){
        log(JSON.stringify({event:"episode_nfo_deferred",taskId:task.id,stage,...nfoFailure(error)}));
        reported=true;
      }
    }
    return async (episode,final=false)=>{
      if(!enabled()||closing||!final&&task.merge&&task.keepEpisodes===false)return;
      const rows=episode?[episode]:task.episodes.filter(pending);
      if(!rows.length&&(!final||task._detail||task.archiveList))return;
      // 只在缺少本次详情时查询。暂时不可用时先继续下载，收尾最多再查一次，网络请求不占库锁。
      const appended=task._nfoAppend;
      if(appended||!checked||final&&(!directory||rows.some(ep=>!directory.has(ep.epId)))){
        const refresh=!appended&&(checked||!task._detail);
        delete task._nfoAppend;
        directory=null;
        checked=true;
        try{
          const detail=refresh?await whileRunning(task,runToken,readNfoDetail(task)):appended||task._detail;
          guard.check();
          directory=validateNfoDirectory(owners,detail);
          task._detail=detail;
        }catch(error){
          guard.check();
          deferred("directory",error);
          return;
        }
      }
      if(!directory)return;
      for(const ep of rows){
        guard.check();
        if(closing)break;
        const official=directory.get(ep.epId);
        if(!pending(ep)||!official||official.number!==ep.number)continue;
        try{
          await withSeriesLock("library",async()=>{
            guard.check();
            if(closing)return;
            check();
            // 运行前已核对整目录和全部暂存文件。持锁写单集时只复查本季的改名凭据。
            await checkPath(dataRoot,task.dir);
            const held=await fsp.lstat(journal).catch(e=>{if(e.code!=="ENOENT")throw e;});
            if(held)throw fail("PROTECTED","分集校正记录待核实");
            guard.check();
            if(closing)return;
            const result=await policy.episodeNfo.freshOne(owners,task,ep,revision,check,official);
            if(result==="created"||result==="existing")clearPendingNfo(ep);
          });
        }catch(error){
          guard.check();
          deferred("write",error);
          if(!enabled()||closing||migration.frozen||readers.has(key)||pendingOrder.has(key))break;
        }
      }
    };
  }

  let dispatchSerial=0;
  // 冷却时在两集之间让出并发槽。归还时保持原先排在本任务前面的条目和同源派发顺序。
  function runTask(task,previous=new Set()) {
    // 取出任务后同步占用运行槽，避免操作请求命中已出队却尚未启动的任务。
    if (task.status !== "queued") return Promise.resolve();
    const ticket=++dispatchSerial;
    delete task.waitingForSource;
    delete task._coolingTicket;
    const runToken = crypto.randomBytes(6).toString("hex");
    const guard = makeGuard(task, runToken);
    let resolveRunDone;
    const runDone = new Promise((resolve) => { resolveRunDone = resolve; });
    task._runToken = runToken;
    task._guard = guard;
    task._runDone = runDone;
    const nfoRevision=!task.mergeOnly&&!task.replacement&&!task.recovered&&task.library&&library.nfo!==false&&policy.episodeNfo?.revision();
    const writeNfo=nfoRevision?episodeWriter(task,runToken,nfoRevision):null;
    if(writeNfo)task._nfoRevision=nfoRevision;
    task.canceled = false;
    task._pause = false;
    task._sealed = false;
    task.updatedAt = Date.now();
    return (async () => {
      try {
        if (task._stillAuthorized) {
          task.episodes = task.episodes.filter(ep => ep.status !== "pending" || authorized(task, ep));
          if (!task.episodes.length) return await withdrawEmpty(task);
        }
        task.status = "running";
        delete task.spaceIssue;
        if (task._shouldRun?.() === false) throw canceledError();
        if (pendingOrder.has(keyFor(task))) throw fail("BUSY","请先在文件管理中核对分集顺序");
        await requireVolume(task.library?.root || rootDir);
        await requireNoOrderRecovery([...tasks.values()].filter(t=>keyFor(t)===keyFor(task)));
        await checkPath(dataRoot, task.dir);
        if (task.episodes.some(e => e.file && path.basename(e.file) !== e.file)) throw fail("BAD_INPUT", "文件名无效");
        if(task.replacement==="revision"){
          // 排队、暂停或中断后不能用当时的目录为本次取流背书。
          const pending=task.episodes.filter(e=>e.status==="pending");
          if(pending.length){
            for(const ep of pending)requireDispatch(task,ep);
            const detail=await whileRunning(task,runToken,catalog.detail(task.source,task.seriesId,
              {verifyIdentity:true,freshSeason:true,metadataOnly:true}));
            verifyRevisionDirectory(task.source,task.seriesId,detail,pending.map(e=>e.epId),
              pending.map(e=>revisionOffer(e.versionOffer)));
            requireOrder(detail);
          }
        }
        await persistBackground("run_start");
        if(writeNfo)await writeNfo();
        let prepare=task.library&&!task.mergeOnly&&!task.replacement&&!task.recovered&&task.source!=="archive"&&
          (library.poster!==false||library.nfo!==false||library.fanart!==false);
        // 用「取下一个 pending」而不是 for..of：追加分集时数组会变长并重排，迭代器会漏项。
        for (;;) {
          guard.check();
          if (closing || migration.frozen || pendingOrder.has(keyFor(task))) {
            task.status="interrupted";
            task.error=closing?"服务即将关闭，可点「重试」继续":"请先核对任务索引和分集顺序";
            return;
          }
          const episode = task.episodes.find((item) => item.status === "pending");
          if (!episode) {
            // 与追加时的最后一次同步检查配对。此后合并输入和任务范围不可再改变。
            task._sealed = true;
            break;
          }
          if(!task.mergeOnly&&observeHealth(()=>sourceHealth.blocked?.(task.source,0))){
            await editQueue(async ()=>{
              guard.check();
              if(closing||migration.frozen){task.status="interrupted";return;}
              const after=queue.findIndex(t=>!previous.has(t.id)&&!(t._coolingTicket<ticket));
              task.status='queued';
              task.waitingForSource=true;
              task._coolingTicket=ticket;
              task.updatedAt=Date.now();
              queue.splice(after<0?queue.length:after,0,task);
              await persistBackground("source_wait");
            });
            return;
          }
          episode.status = "running";
          episode.total = 0;
          const sample=observeHealth(()=>sourceHealth.episode?.(task.source));
          episode.error = "";
          task.updatedAt = Date.now();
          try {
            await ensureSpace(task);
            if(episode.versionOffer)await versionOrigin(task,episode);
            requireDispatch(task, episode);
            if(prepare){
              prepare=false;
              await prepareMedia(task,episode);
            }
            if (task.builtin) await downloadBuiltin(task, episode, runToken);
            else await downloadJs(task, episode, runToken);
            guard.check();
            episode.status = "done";
            episode.error = "";
            observeHealth(()=>sample?.success());
          } catch (error) {
            if(error.indexUncertain||migration.frozen||task.replacement==="revision"&&(episode.publishing||episode.revisionApplied))throw error;
            const canceled = !!(error && error.canceled) || task._runToken !== runToken || guard.canceled || task.canceled;
            if (canceled) {
              if (task._runToken === runToken && episode.status !== "done") {
                episode.status = "pending";
                episode.bytes = 0;
                episode.error = "";
              }
              throw (error && error.canceled) ? error : canceledError();
            }
            guard.check();
            if (error === revoked) {
              task.episodes.splice(task.episodes.indexOf(episode),1);
              if (!task.episodes.length) return await withdrawEmpty(task);
              continue;
            }
            observeHealth(()=>sample?.failure(error,{disk:noSpace(error)}));
            if (noSpace(error)) {
              error.episodeIndex=episode.index;
              episode.status = "pending";
              episode.bytes = 0;
              throw error;
            }
            episode.status = "failed";
            episode.bytes = 0;
            // 只保存固定文案，远端响应与 FFmpeg 原始输出不进入任务、日志和重试提示。
            episode.error = failureFields(error).error;
            log(JSON.stringify({ event: "download_episode_failed", taskId: task.id, index: episode.index, message: episode.error }));
          } finally {
            storage.release(task);
          }
          guard.check();
          if(writeNfo&&episode.status==="done"&&episode.nfoPending===nfoRevision)await writeNfo(episode);
          guard.check();
          task.updatedAt = Date.now();
          await persistBackground("episode");
        }
        guard.check();
        const doneCount = task.episodes.filter((ep) => ep.status === "done").length;
        // 部分失败时不拼出缺集长片。旧任务已有长片时仅补独立分集，不覆盖原片。
        const shouldMerge = task.merge && task.merged.status !== "done" && doneCount >= 2 &&
          doneCount === task.episodes.length;
        if (shouldMerge) {
          if (task.mergeOnly) {
            requireQueueEntry(task);
            if (task._shouldRun?.() === false) throw canceledError();
          }
          await merge(task, runToken);
        }
        guard.check();
        if (doneCount && holdsMedia(task)) {
          if (!task.mergeOnly) media.begin([task]);
          if (!task.mergeOnly) await withSeriesLock("library", () => metadata(task)).catch(() => log(JSON.stringify({ event: "library_metadata_failed", taskId: task.id })));
          guard.check();
          if (shouldMerge) await discardMergedEpisodes(task);
          if(writeNfo)await writeNfo(null,true);
          guard.check();
          await withSeriesLock("library", () => archiveCurrent(task,task._detail));
          guard.check();
        }
        const stat = statusOfTask(task);
        task.status = stat.done > 0 ? "done" : "failed";
        if (stat.done === 0) task.error = "全部分集下载失败";
        else if (stat.failed > 0) task.error = stat.failed + " 集下载失败（可重试）";
        else task.error = "";
        if (task.merged && task.merged.status === "failed") {
          task.error = (task.error ? task.error + "；" : "") + "合并失败：" + task.merged.error;
        }
        task.updatedAt = Date.now();
      } catch (error) {
        const canceled = !!(error && error.canceled) || guard.canceled || task.canceled;
        if (canceled) {
          guard.cancel();
          // 无论是否已收到 close，都先终止并等待子进程真正退出，避免旧进程留在后台写文件。
          // 只有当前 run 才能动 task._proc，旧 run 的 catch 绝不能误杀新 run 的子进程。
          if (task._runToken === runToken) await stopChild(task);
          if (task._runToken === runToken) {
            task.status = task._pause ? "paused" : "canceled";
            task.error = task._pause ? "已暂停" : "已取消";
            for (const ep of task.episodes) {
              if (ep.status === "running") {
                ep.status = "pending";
                ep.bytes = 0;
                ep.error = "";
              }
            }
            task.updatedAt = Date.now();
          }
        } else if (task._runToken === runToken) {
          if(task.mergeOnly&&noSpace(error))task._deferredMerge=true;
          if(!task.mergeOnly&&noSpace(error)){
            task.spaceIssue={stage:error.stage===true,required:error.requiredBytes||0,index:error.episodeIndex,
              bytes:error.bytes,freeBytes:error.freeBytes,reserveBytes:error.reserveBytes};
            if(error.writeFailure||!Number.isSafeInteger(error.requiredBytes)){
              task.spaceIssue.writeFailure=true;
              task.spaceIssue.freeBytes=await space.remaining(task,error.stage===true);
            }
          }
          task.status = noSpace(error) && !task.mergeOnly ? "paused" : "failed";
          task.error = noSpace(error) ? spaceMessage(error.stage) : String((error && error.message) || error).slice(0, 300);
          task.updatedAt = Date.now();
        }
      } finally {
        if (task._runToken === runToken) {
          // 只清理本次 run 的句柄；取消后立即 retry 的新 token/guard/runDone 绝不会被旧 finally 误清。
          task._proc = null;
          task._procExit = null;
          delete task._nfoRevision;
          if(task.status!=="queued"){
            delete task._detail;
            delete task._nfoAppend;
            delete task._inputs;
            delete task._shouldRun;
            delete task._shouldKeep;
            if(task.status!=="paused")endAuthorization(task);
          }
          task.canceled = false;
          task._runToken = null;
          task._guard = null;
          task.updatedAt = Date.now();
          if (task.mediaStatus?.state === "processing") media.restore(task);
          if(task.status!=="queued")await persistBackground("run_finish");
          if(task.mergeOnly&&task.merged.status!=="done")tasks.delete(task.id);
        }
        if (task._runDone === runDone) task._runDone = null;
        resolveRunDone();
        task._finish?.();
        delete task._finish;
        delete task._completion;
      }
    })();
  }

  // 队列修改只在短暂写盘期间阻止派发，不等待正在执行的下载或 FFmpeg。
  // 在等待锁之前先计数，确保排队任务被暂停或取消时不会在等待中启动。
  async function editQueue(fn) {
    queueEdits++;
    try { return await withSeriesLock("queue", fn); }
    finally {
      queueEdits--;
      pump();
    }
  }

  function requireQueueEntry(task) {
    if (migration.blocked([task])) throw fail("PROTECTED","档案迁移恢复待核");
    if (pendingOrder.has(keyFor(task))) throw fail("BUSY","请先在文件管理中核对分集顺序");
    if (task.episodes.some(ep => (task.mergeOnly || ep.status==="pending") && excluded(task,ep.epId) && !restoring(task,ep)))
      throw fail("BAD_INPUT","所选分集已主动清理，请先恢复补集");
  }

  function unresolvedRecycle(t) {
    if(policy.hasRecycleEntries?.(t.source,t.seriesId))return true;
    if(policy.recycleUnresolved)return policy.recycleUnresolved(t);
    return !!(t.recycledMovie||t.merged?.recycled||t.episodes.some(e=>e.recycled));
  }

  // 已解除关联的空季仅保留历史和清理凭据。为它预留一个尚不存在的独立目录，
  // 不创建任何目录，不动原系列文件；以后手动恢复只能使用新位置。
  async function planReleasedPaths(all,lib) {
    if(!lib?.seasonFolders||lib.detachedFrom)return [];
    const dir=seasonDir(lib);
    const detached=all.filter(t=>t.library?.detachedFrom&&t.dir===dir);
    if(!detached.length)return [];
    await requireVolume(lib.root);
    const released=await releasedSeason(all,lib);
    if(!detached.every(t=>released.includes(t))||released.some(t=>unresolvedRecycle(t)||
      protectedSeries(t)||reserved(t)||readers.has(keyFor(t))||mutating.has(keyFor(t))||
      pendingOrder.has(keyFor(t))||policy.checking?.(t.source,t.seriesId)))
      throw fail("PROTECTED","目标季尚有旧资料或待核记录，未接管原目录");
    await requireNoOrderRecovery(released);
    const plans=[];
    for(const t of released){
      const old=t.library;
      let seriesDir=plans.find(([prev])=>keyFor(prev)===keyFor(t))?.[1].library.seriesDir;
      if(!seriesDir){
        const occupied=[...all.filter(other=>keyFor(other)!==keyFor(t)),...plans.map(([,draft])=>draft)];
        const spare=await planSeries({source:t.source,id:t.seriesId,title:t.title},
          {seriesName:old.seriesName,season:old.season,split:true},occupied,old.root,old);
        seriesDir=spare.seriesDir;
      }
      const library={...old,seriesDir};
      plans.push([t,{library,dir:seasonDir(library)}]);
    }
    return plans;
  }

  // 只在最终保存前同步切换这些字段，避免其他任务的进度快照提前带上未提交的路径。
  function applyPathChanges(changes) {
    const undo=[];
    for(const [t,next] of changes)for(const key of Object.keys(next)){
      const had=Object.hasOwn(t,key),before=t[key];
      undo.push(()=>{if(had)t[key]=before;else delete t[key];});
      if(next[key]===undefined)delete t[key];else t[key]=next[key];
    }
    return ()=>{for(const restore of undo)restore();};
  }

  function enqueue(task, context, shouldRun, released=[]) {
    return editQueue(async () => {
      const owners = [...tasks.values()].filter(t=>keyFor(t)===keyFor(task));
      await requireNoOrderRecovery(owners,task.dir,task.library?.season);
      requireQueueEntry(task);
      if (typeof shouldRun === "function" && !shouldRun()) throw fail("BUSY","订阅已暂停或取消，或新季条件已变化");
      // 去重检查不能见到尚未提交的任务。最后一次复核与登记、排队之间不再等待。
      const undoPaths=applyPathChanges(released);
      if (context === "create") tasks.set(task.id,task);
      queue.push(task);
      const rollback=()=>{
        undoPaths();
        if (context === "create") tasks.delete(task.id);
        const i=queue.indexOf(task);
        if (i>=0) queue.splice(i,1);
      };
      try { await persistApi(context,rollback); }
      catch (error) { if (!error.indexUncertain) rollback(); throw error; }
    });
  }

  async function move(id, { direction, targetId } = {}) {
    if (!["top", "up", "down", "bottom", "position"].includes(direction)) throw fail("BAD_INPUT", "无效的队列移动方向");
    await load();
    const task = get(id);
    return withSeriesLock(keyFor(task), () => editQueue(async () => {
      if(migration.blocked([task]))throw fail("PROTECTED","档案迁移恢复待核");
      const from = queue.indexOf(task);
      if (from < 0 || task.status !== "queued") throw fail("BAD_INPUT", "只能调整排队中的任务");
      // 按目标任务在锁内定位，避免输入顺位后队列已前进，或客户端过滤了部分来源。
      const to = direction === "position" ? queue.findIndex(t => t.id === targetId && t.status === "queued") :
        { top: 0, up: Math.max(0, from - 1), down: Math.min(queue.length - 1, from + 1), bottom: queue.length - 1 }[direction];
      if (to < 0) throw fail("BAD_INPUT", "目标任务已离开队列，请刷新后重新选择");
      if (from !== to) {
        queue.splice(from, 1);
        queue.splice(to, 0, task);
        try { await persistApi("move"); delete task._coolingTicket; }
        catch (error) {
          queue.splice(to, 1);
          queue.splice(from, 0, task);
          throw error;
        }
      }
      return publicTask(task);
    }));
  }

  // 每次只取出实际派发的一项，不重排用户的等待队列，也不打断已启动的任务。
  // 先让尚无任务运行的平台获得位置，找不到时同平台可再开一个。
  function nextQueued() {
    const sources = new Map(), series = new Set(), dirs = new Set();
    for (const task of running) {
      sources.set(task.source, (sources.get(task.source) || 0) + 1);
      series.add(keyFor(task));
      dirs.add(task.dir); // runTask 的 checkPath 只接受规范的绝对路径。
    }
    let second = -1;
    for (let i = 0; i < queue.length; i++) {
      const task = queue[i];
      if (task.status !== "queued" || isArchivedSource(task.source) || series.has(keyFor(task)) || dirs.has(task.dir)||migration.blocked([task])) continue;
      const count = sources.get(task.source) || 0;
      if(sourceHealth&&!task.mergeOnly&&task.episodes.some(e=>e.status==='pending')&&
          observeHealth(()=>sourceHealth.blocked?.(task.source,count)))continue;
      if (!count) return i;
      if (count === 1 && second < 0) second = i;
    }
    return second;
  }

  const offHealth=observeHealth(()=>sourceHealth.onReady?.(pump));
  function pump() {
    if (closing || !loaded || !queueReady || queueEdits || migrationDispatchHeld || migration.frozen) return;
    while (running.size < concurrency) {
      const index = nextQueued();
      if (index < 0) return;
      if(migration.blocked([queue[index]]))return;
      const [task] = queue.splice(index, 1);
      running.add(task);
      runTask(task,new Set(queue.slice(0,index).map(t=>t.id)))
        .catch((error) => {
          log(JSON.stringify({ event: "download_task_error", taskId: task.id, message: String((error && error.message) || error).slice(0, 300) }));
        })
        .finally(() => {
          running.delete(task);
          pump();
        });
    }
  }

  async function create(body, followSeason) {
    if(body?.mode==="revision")throw fail("PROTECTED","请从手动换片检查结果中选择分集");
    const source = String((body && body.source) || "").trim();
    if (!source) throw fail("BAD_INPUT","下载需要指定来源");
    if (isArchivedSource(source)) throw fail("PROTECTED","该来源已归档");
    if(source==="archive")throw fail("PROTECTED","恢复的本地文件为只读");
    const seriesId = String((body && (body.id || body.seriesId)) || "").trim();
    // 在第一个 await 之前同步占下 series key 的锁：并发 create 只能串行进入。
    const key = seriesKeyOf(source, seriesId);
    return withSeriesLock(key, () => createLocked(body, source, seriesId, key, followSeason));
  }

  function validateSeries(source, id, detail) {
    if (!source || !id || (detail?.source && source !== detail.source) ||
        (detail?.id != null && id !== String(detail.id))) {
      throw fail("BAD_INPUT", "订阅来源或作品编号不一致");
    }
    const episodes = detail?.episodes;
    if (!Array.isArray(episodes) || episodes.length > episodeLimit) throw fail("BAD_INPUT", "订阅分集目录无效");
    const ids = episodes.map(ep => String(ep?.id ?? ""));
    if (ids.some(x => !x.trim()) || new Set(ids).size !== ids.length)
      throw fail("BAD_INPUT", "分集编号缺失或重复，无法确定缺集");
    return ids;
  }

  async function validFile(dir, record) {
    if (!record?.file || record.bytes <= 0 || path.basename(record.file) !== record.file) return false;
    try { return matchesFile(await fsp.lstat(path.join(dir, record.file)), record); }
    catch (error) {
      if (error.code === "ENOENT") return false;
      throw fail("DOWNLOAD", "无法核对已有文件，请检查目录权限");
    }
  }

  // 选集只认来源、剧 ID 和分集 ID，整季合并文件不代表可单独播放某一集。
  async function localEpisodes(source, id) {
    if (typeof source !== "string" || !source.trim() || typeof id !== "string" || !id.trim())
      throw fail("BAD_INPUT", "请指定来源和剧集编号");
    await load();
    const candidates = [];
    let active = false;
    for (const task of tasks.values()) {
      if (task.source !== source || task.seriesId !== id) continue;
      if (reserved(task)) active = true;
      if (task.mergeOnly||!holdsMedia(task)) continue;
      const dir = task.dir;
      try { await checkPath(dataRoot, dir); }
      catch { continue; } // 旧目录失效不能影响同剧其他任务。
      // 分批查盘，不占用全局归档锁，避免长剧轮询阻塞其他剧的下载或整理。
      const episodes = task.episodes.slice();
      for (let start = 0; start < episodes.length; start += 16) {
        const batch = episodes.slice(start, start + 16);
        const ready = await Promise.all(batch.map(ep =>
          ep.status === "done" && !ep.superseded && !ep.inMerged && ep.epId && ep.bytes > 0 &&
          validFile(dir, ep).catch(() => false)
        ));
        if (tasks.get(task.id) !== task || task.dir !== dir) break;
        batch.forEach((ep, offset) => {
          if (!ready[offset] || !ep.file) return;
          const index = Number.isInteger(ep.index) ? ep.index : start + offset;
          if (index >= 0) candidates.push({ task, dir, ep, index });
        });
      }
    }
    const found = new Map();
    for (const { task, dir, ep, index } of candidates) {
      // 等待其他分集查盘时可能已完成移除、归档或合并清理。
      if (tasks.get(task.id) !== task || task.dir !== dir || !ep.file || ep.inMerged || ep.superseded) continue;
      const key = String(ep.epId);
      const width = ep.meta?.width || ep.width, height = ep.meta?.height || ep.height;
      found.set(key, {
        id: key, file: "/api/downloads/" + task.id + "/episodes/" + index,
        ...(width > 0 && height > 0 ? {width, height} : {}),
        codec: ep.codec || "", quality: ep.quality || "",
      });
    }
    return { source, id, items: [...found.values()], active };
  }

  // 聚合多个任务时按源内分集 ID 校验，不能拿任务总集数推断一季已齐。
  async function scanSeries(key, ids, members=tasks.values()) {
    const wanted = new Set(ids);
    const records = new Map(), errors = new Map(), done = new Set();
    let active = false, dir = "", merged = null, paused;
    for (const task of members) {
      if (seriesKeyOf(task.source, task.seriesId || task.id) !== key) continue;
      await requireVolume(task.library?.root || rootDir);
      if (reserved(task)) active = true;
      if (task.status==="paused") paused=task;
      if(!holdsMedia(task))continue;
      dir ||= task.dir;
      await checkPath(dataRoot, task.dir);
      const hasMovie = task.merged?.status === "done" && await validFile(task.dir, task.merged);
      if (hasMovie && ids.length >= 2) {
        const covered = task.merged.episodeIds || task.episodes.filter(ep => ep.status === "done")
          .sort((a, b) => a.index - b.index).map(ep => ep.epId);
        if (covered.length === ids.length && covered.every((epId, i) => epId === ids[i])) merged = task;
      }
      const files = [];
      for (const ep of task.episodes) {
        if (!wanted.has(ep.epId) || ep.superseded) continue;
        if (ep.status !== "done") {
          if (task.replacement === "upgrade") continue;
          if (task.status === "canceled") errors.set(ep.epId, "canceled");
          else if (ep.status === "failed" || ["failed", "interrupted"].includes(task.status)) errors.set(ep.epId, "failed");
          continue;
        }
        if (!task.mergeOnly) errors.delete(ep.epId);
        if (ep.inMerged) {
          if (hasMovie && !task.keepEpisodes) done.add(ep.epId);
        } else files.push(ep);
      }
      // 同季的失败集可能已由其他任务补齐，分批查盘，仍按原顺序记录结果。
      for (let i = 0; i < files.length; i += 16) {
        const batch = files.slice(i, i + 16);
        const found = await Promise.all(batch.map(ep => validFile(task.dir, ep)));
        batch.forEach((ep, n) => {
          if (!found[n]) return;
          records.set(ep.epId, { task, ep });
          done.add(ep.epId);
        });
      }
    }
    const [source, ...parts] = key.split("|");
    const id = parts.join("|");
    for (const epId of wanted) {
      if (policy.excluded?.(source, id, epId)) errors.set(epId, "canceled");
    }
    return { records, merged, active, dir, done, errors, paused };
  }

  // 对比的是已保存文件与稳定视频 ID 的双向映射。正常补缺不会改变其他集号。
  const pendingOrder = new Set();
  const orderReceipts = new Map();
  const orderFile=path.join(stateDir,"order-pending.json");
  // 只在状态实际改变时同步发布一个小集合。与几十 MB 的任务索引及改号事务独立。
  function setOrderHold(key,waiting) {
    if (pendingOrder.has(key)===waiting) return;
    if (!loaded || migration.frozen) throw fail("PROTECTED","索引未就绪，不能修改分集顺序状态");
    const next=new Set(pendingOrder);
    if(waiting)next.add(key);else next.delete(key);
    const tmp=orderFile+"."+crypto.randomUUID()+".tmp";
    try {
      const fd=fs.openSync(tmp,"wx",0o600);
      try {fs.writeFileSync(fd,JSON.stringify([...next]));fs.fsyncSync(fd);}
      finally {fs.closeSync(fd);}
      fs.renameSync(tmp,orderFile);
      const dir=fs.openSync(stateDir,fs.constants.O_RDONLY|fs.constants.O_DIRECTORY|fs.constants.O_NOFOLLOW);
      try {fs.fsyncSync(dir);} finally {fs.closeSync(dir);}
    } catch {
      pendingOrder.add(key);
      stopStorage("顺序待核记录写入失败，已暂停写入");
    }
    if(waiting)pendingOrder.add(key);
    else {pendingOrder.delete(key);orderReceipts.delete(key);}
  }
  function orderStatus(detail) {
    if (detail?.source !== "hongguo" || !detail.id || !detail.episodes?.length ||
        detail.episodes.some(e=>!e.name)) return false;
    const key = seriesKeyOf(detail.source, detail.id);
    if (detail.directoryPending) return pendingOrder.has(key);
    const numbers = episodeNumbers(detail);
    const desired = new Map(), slots = new Map();
    detail.episodes.forEach((ep,i) => {
      desired.set(String(ep.id), numbers[i]);
      slots.set(numbers[i], String(ep.id));
    });
    for (const t of tasks.values()) {
      if (keyFor(t) !== key || t.mergeOnly || t.recovered) continue;
      for (const e of t.episodes) {
        if (e.status !== "done" || e.inMerged || e.superseded || !e.file || !e.epId || excluded(t,e.epId)) continue;
        const number = desired.get(e.epId), slot = slots.get(e.number);
        if ((number && number !== e.number) || (slot && slot !== e.epId)) {
          setOrderHold(key,true);
          // 顺序待核另有独立的原子登记。相同目录反复检查不唤醒收件箱，回调失败不能影响待核保护。
          if(onEvent && !detail.numberConflict && !detail.provisional && !detail.countDisputed &&
             desired.size===numbers.length && slots.size===numbers.length &&
             detail.episodes.every((ep,i)=>typeof ep.id==='string'&&/^[\w.-]+$/.test(ep.id)&&episodeNumber(ep)===numbers[i])) {
            const version=crypto.createHash('sha256').update(JSON.stringify([...desired])).digest('hex');
            if(orderReceipts.get(key)?.version!==version) {
              const receipt={kind:'order',taskId:t.id,version,number:e.number,at:Date.now()};
              orderReceipts.set(key,receipt);
              const failed=()=>log(JSON.stringify({event:'order_notice_deferred'}));
              try {Promise.resolve(onEvent({...receipt})).catch(failed);} catch {failed();}
            }
          }
          return true;
        }
      }
    }
    if(!pendingOrder.has(key))return false;
    const coversLocal=[...tasks.values()].filter(t=>keyFor(t)===key && !t.mergeOnly && !t.recovered)
      .every(t=>t.episodes.every(e=>e.status!=="done" || !e.file || e.superseded || excluded(t,e.epId) || desired.has(e.epId)));
    if (coversLocal && !detail.numberConflict && !detail.provisional && !detail.countDisputed) setOrderHold(key,false);
    return pendingOrder.has(key);
  }

  function requireOrder(detail) {
    if (orderStatus(detail)) throw fail("BAD_INPUT", "请先在本地观看的文件管理中核对分集顺序");
  }

  async function reviewOrder(source, id, revision, canApply) {
    if (source !== "hongguo" || !/^[1-9]\d{9,29}$/.test(id))
      throw fail("BAD_INPUT", "请选择红果剧目");
    await load();
    if(migration.blockedKey(source,id))throw fail("PROTECTED","档案迁移恢复待核");
    const detail = await catalog.detail(source, id);
    if (detail.source !== source || detail.id !== id || !detail.episodes?.length)
      throw fail("BAD_INPUT", "来源或剧目已变化，无法核对");
    if(await orderRecoveryPending(source,id)) {
      if(revision!==undefined)throw fail("PROTECTED","存在未解决的分集校正恢复清单，请人工核对");
      return {pending:true,changes:[],note:"存在未解决的分集校正恢复清单，请人工核对",recoveryPending:true};
    }
    const pending = orderStatus(detail);
    if (!pending || (detail.numberConflict && !detail.provisional)) {
      if (revision !== undefined) throw fail("BAD_INPUT", "目录有变化，请重新核对");
      const note = detail.numberConflict && !detail.provisional ?
        "目录信息不足，保留现有文件和顺序" : "本地集号与来源一致，无需调整";
      return {pending, changes:[], note};
    }
    const key = seriesKeyOf(source,id);
    // 预览只读取。确认在下载器的剧目锁和库锁内重新核验，客户端不能指定路径。
    function guard(owners) {
      for (const other of tasks.values()) {
        if (keyFor(other) !== key && other.dir === owners[0]?.dir &&
            (!other.library || other.library.season === owners[0].library?.season))
          throw fail("PROTECTED","同一目录和季号存在其他剧目，不能调整");
      }
      if (!owners.length || owners.some(protectedSeries) || owners.some(reserved) ||
          owners.some(t => t.mediaStatus?.state === "processing") || policy.checking?.(source,id))
        throw fail("BUSY", "请先解除本季保护或等待当前任务完成");
    }
    if (revision === undefined) {
      return withSeriesLock("library", async () => {
        const owners = [...tasks.values()].filter(t => keyFor(t) === key);
        guard(owners);
        return {pending, ...await planReorder(owners.filter(holdsMedia), detail, dataRoot)};
      });
    }
    return withOfflineLock(source, id, async ({tasks:owners, save}) => {
      guard(owners);
      canApply?.();
      const result = await applyReorder(owners, detail, dataRoot, revision, save);
      if(result.recoveryPending) {
        setOrderHold(key,true);
        return {ok:true,changed:result.changes.length,recoveryPending:true};
      }
      setOrderHold(key,false);
      policy.orderChanged?.(source,id,{manual:true,recoveryPending:!!result.recoveryPending});
      // 仅在用户确认且新目录完整覆盖旧档案、旧任务的所有 ID 后，纠正历史误报的总集数。
      const checked = detail.numberRepaired && !detail.countDisputed && !detail.numberConflict && roster(detail);
      if (checked?.complete) {
        const ids = new Set(checked.rows.map(e => e.id));
        if (owners.every(t => t.episodes.every(e => ids.has(e.epId)) &&
            (t.archiveList?.rows || []).every(e => ids.has(e.id)))) {
          for (const task of owners) task.totalEpisodes = checked.total;
        }
      }
      for (const task of owners) task.updatedAt = Date.now();
      await archiveCurrent(owners[0], detail);
      await persistBackground("order_archive");
      return {ok:true, changed:result.changes.length, recoveryPending:!!result.recoveryPending};
    });
  }

  // 新目录必须为来源完整核验的红果单季；普通与部分本地校正共用这个权威入口。
  function autoOrderDirectory(source,id,detail) {
    const ids = detail?.episodes?.map(e=>e.id) || [];
    const wanted = new Set(ids);
    const current = detail?.seasons?.filter(s=>s.id===id && s.playable!==false) || [];
    const seasonRows = detail?.seasons || [];
    if (source!=="hongguo" || detail?.source!==source || detail?.id!==id ||
        !detail.numberRepaired || detail.finished!==true || detail.subscriptionComplete!==true ||
        !detail.seasonLookupOk || current.length!==1 || current[0].episodes!==ids.length ||
        new Set(seasonRows.map(s=>s.id)).size!==seasonRows.length ||
        new Set(seasonRows.map(s=>s.season)).size!==seasonRows.length ||
        !Number.isInteger(current[0].season) || current[0].season<1 ||
        detail.countDisputed || detail.directoryPending || detail.numberConflict || detail.provisional ||
        detail.gapLabel || detail.gapRanges?.length || detail.numberStart>1 ||
        detail.totalEpisodes!==ids.length || !ids.length || wanted.size!==ids.length ||
        ids.some(x=>typeof x!=="string" || !/^[1-9]\d{9,29}$/.test(x)) ||
        detail.episodes.some((e,i)=>Number(/^第\s*(\d+)\s*集$/.exec(e.name)?.[1])!==i+1)) return null;
    return {ids,wanted,season:current[0].season,signature:crypto.createHash("sha256").update(JSON.stringify(ids)).digest("hex")};
  }
  // 部分本地模式不是「少了视频也可改号」：仅允许旧登记过的源缺口，
  // 所有既有分集必须唯一、已完整落盘且仍由同一个季档案登记持有。
  async function partialOrderFiles(owners,source,id,authority,expectedDone,{before=true}={}) {
    const {ids,wanted,season}=authority, key=seriesKeyOf(source,id);
    const episodes=owners.flatMap(t=>t.episodes), local=new Map(episodes.map(e=>[e.epId,e]));
    const fileNames=new Set(episodes.map(e=>e.file));
    if (!owners.length || !local.size || (before?local.size>=ids.length:local.size>ids.length) || local.size!==episodes.length ||
        fileNames.size!==episodes.length || !Array.isArray(expectedDone) ||
        expectedDone.length!==local.size || new Set(expectedDone).size!==local.size ||
        expectedDone.some(ep=>!local.has(ep)) ||
        owners.some(t=>protectedSeries(t)||reserved(t)||t.recovered||t.mergeOnly||t.replacement||
          t.status!=="done"||!t.episodes.length||t.merged?.file||t.merged?.status==="done"||
          t.mediaStatus?.state==="processing"||t.library?.season!==season) ||
        [...tasks.values()].some(t=>keyFor(t)!==key && t.dir===owners[0]?.dir) ||
        episodes.some(e=>!wanted.has(e.epId)||e.status!=="done"||!e.file||e.inMerged||e.superseded||
          e.retainedFile||e.replaces||e.replacesMissing?.length||!Number.isFinite(e.modified)||
          !Number.isSafeInteger(e.bytes)||e.bytes<=0||policy.excluded?.(source,id,e.epId))) return null;
    const archived=owners.filter(t=>t.archiveRecord), rosters=owners.filter(t=>t.archiveList);
    if (archived.length!==1 || rosters.length!==1 || archived[0]!==rosters[0]) return null;
    const saved=rosters[0].archiveList;
    if (saved.total!==ids.length || saved.first!==1 || !Array.isArray(saved.rows)) return null;
    if (before) {
      // 旧官方目录确实记录过缺口，不把普通新剧更新或用户只选部分下载视作此恢复场景。
      if (archived[0].archiveRecord.complete!==false || saved.complete!==false || saved.rows.length!==local.size ||
          new Set(saved.rows.map(r=>r.id)).size!==local.size ||
          saved.rows.some(r=>!local.has(r.id)||local.get(r.id).number!==r.number||
            local.get(r.id).name!==r.name)) return null;
    } else {
      // 交接只能凭本轮完整官方目录的封存登记，不能借普通补档重写旧100条清单绕过。
      if (saved.complete!==true||saved.rows.length!==ids.length||
          saved.rows.some((r,i)=>r.id!==ids[i]||r.number!==i+1)||
          archived[0].archiveRecord.complete!==(local.size===ids.length)) return null;
    }
    if (saved.rows.some(r=>!wanted.has(r.id))) return null;
    // 不接管未知的本地视频或残余下载文件；尚未登记的官方ID应确实没有本地文件。
    const names=await fsp.readdir(owners[0].dir);
    if (names.some(name=>/\.part(?:\.mp4)?$/i.test(name) ||
        (/\.mp4$/i.test(name)&&!fileNames.has(name)))) return null;
    const info=await scanSeries(key,ids);
    if (info.active||info.merged||info.errors.size||info.done.size!==local.size||
        [...local.keys()].some(ep=>!info.done.has(ep))) return null;
    // 尤其不能先改号再尝试重认领旧JSON。档案身份与内容必须已经精确登记成功。
    const archive=await inspect(owners);
    if (archive.archive!=="ok"||archive.missing.length) return null;
    return {done:local.size,localIds:[...local.keys()]};
  }

  // 自动校正仅从站点订阅的常规巡检进入。单独锁内复核，绝不调用补集/合并。
  async function tryAutoRepairOrder(source, id, detail, { shouldRun, beforeApply, expectedDone }) {
    if (!library.autoRepairOrder || !shouldRun()) return {skipped:true};
    const authority=autoOrderDirectory(source,id,detail);
    if (!authority) return {skipped:true};
    const {ids,wanted,season}=authority;
    return withOfflineLock(source,id,async ({tasks:owners,save})=>{
      const key=seriesKeyOf(source,id);
      if (!library.autoRepairOrder || !shouldRun() || !orderStatus(detail) ||
          !owners.length || owners.some(t=>protectedSeries(t) || reserved(t) || t.recovered || t.mergeOnly ||
            t.status!=="done" || t.merged?.file || t.merged?.status==="done" ||
            t.mediaStatus?.state==="processing" || t.library?.season!==season ||
            (t.archiveList?.rows||[]).some(e=>!wanted.has(e.id))) ||
          policy.checking?.(source,id) || !policy.autoOrderIdle?.(source,id,ids)) return {skipped:true};
      if ([...tasks.values()].some(t=>keyFor(t)!==key && t.dir===owners[0]?.dir)) return {skipped:true};
      const episodes=owners.flatMap(t=>t.episodes);
      const partial=episodes.length<ids.length;
      let done=ids.length, partialInfo;
      if (partial) {
        const verified=await partialOrderFiles(owners,source,id,authority,expectedDone);
        if (!verified) return {skipped:true};
        done=verified.done;
        partialInfo={roster:authority.signature,localIds:verified.localIds};
      } else {
        if (episodes.length!==ids.length || new Set(episodes.map(e=>e.epId)).size!==ids.length ||
            episodes.some(e=>!wanted.has(e.epId) || e.status!=="done" || !e.file ||
              e.inMerged || e.superseded || policy.excluded?.(source,id,e.epId))) return {skipped:true};
        const info=await scanSeries(key,ids);
        if (info.active || info.merged || info.errors.size || info.done.size!==ids.length) return {skipped:true};
      }
      const plan=await planReorder(owners,detail,dataRoot);
      if (!plan.changes.length || !library.autoRepairOrder || !shouldRun() ||
          !policy.autoOrderIdle(source,id,ids)) return {skipped:true};
      const signature=crypto.createHash("sha256").update(JSON.stringify(plan.changes.map(
        e=>[e.id,e.from,e.to,e.oldFile,e.newFile]).sort())).digest("hex");
      if (!beforeApply(signature,{partial,done,...partialInfo})) return {skipped:true};
      const handoffOwner=partial?owners.find(t=>t.archiveRecord):null;
      const result=await applyReorder(owners,detail,dataRoot,plan.revision,async()=>{
        if (!library.autoRepairOrder || !shouldRun() || !policy.autoOrderIdle(source,id,ids))
          throw fail("BUSY","自动校正授权或文件状态已变化");
        if (handoffOwner) {
          const marker={version:1,source,id,groupId:handoffOwner.library.groupId,season,
            roster:partialInfo.roster,localIds:partialInfo.localIds};
          const rollback=()=>{if(handoffOwner.partialOrderHandoff===marker)delete handoffOwner.partialOrderHandoff;};
          handoffOwner.partialOrderHandoff=marker;
          try {await save(rollback);} catch(error){if(!error.indexUncertain)rollback();throw error;}
        } else await save();
      });
      if (result.recoveryPending) return {recoveryPending:true};
      setOrderHold(key,false);
      policy.orderChanged?.(source,id);
      for (const owner of owners) { owner.totalEpisodes=ids.length; owner.updatedAt=Date.now(); }
      await archiveCurrent(owners[0],detail);
      if (partial) {
        // 新分集路径已提交；后续档案更新仍需明确成功。失败不回退已提交路径，
        // 不允许下一轮自动入队，独立审核状态会等待档案正常恢复。
        if (owners.some(t=>t.mediaStatus?.state!=="complete"))
          return {archivePending:true,changed:result.changes.length,done};
        await save();
      } else await persistBackground("order_archive");
      return {ok:true,changed:result.changes.length,done};
    },{skipClean:true});
  }

  // 交接标记与新分集路径在同一任务快照持久化，而不是只存在某个订阅的审核记录。
  // 所有owner共用，订阅删除/重建不会丢失；实际入队前在系列锁和库锁中再核实。
  async function checkPartialHandoff(owners,source,id,detail) {
    const holders=owners.filter(t=>t.partialOrderHandoff);
    if (!holders.length) return null;
    const holder=holders[0], marker=holder.partialOrderHandoff;
    const authority=autoOrderDirectory(source,id,detail);
    const current=owners.flatMap(t=>t.episodes.map(e=>e.epId));
    if (holders.length!==1||marker.version!==1||marker.source!==source||marker.id!==id||
        !authority||authority.signature!==marker.roster||marker.season!==authority.season||
        owners.some(t=>t.library?.groupId!==marker.groupId||t.library?.season!==marker.season)||
        !Array.isArray(marker.localIds)||!marker.localIds.length||
        new Set(marker.localIds).size!==marker.localIds.length||
        marker.localIds.some(ep=>!current.includes(ep))||orderStatus(detail)||readers.has(seriesKeyOf(source,id))||
        policy.checking?.(source,id)) return false;
    const checked=await partialOrderFiles(owners,source,id,authority,current,{before:false});
    if (!checked) return false;
    const plan=await planReorder(owners,detail,dataRoot);
    return plan.changes.length?false:{holder,marker,done:checked.done};
  }

  // 改号提交后若进程中断/新档案保存失败，不能仅凭 orderPending 消失就续下载。
  // 只在同一季锁中重新核实当前权威目录、所有本地记录和已登记档案，不重做改号。
  async function verifyPartialOrderArchive(source,id,detail,{shouldRun,expectedDone,roster,originalIds,release=false}) {
    const authority=autoOrderDirectory(source,id,detail);
    if (!authority||authority.signature!==roster||!shouldRun()||
        !Array.isArray(originalIds)||!originalIds.length||!Array.isArray(expectedDone)||
        originalIds.some(ep=>!expectedDone.includes(ep))) return false;
    return withOfflineLock(source,id,async({tasks:owners,save})=>{
      if (!shouldRun()||orderStatus(detail)) return false;
      const marked=await checkPartialHandoff(owners,source,id,detail);
      if (marked===false) return false;
      // 其他订阅可能已在严格校验后接管补集。无标记时也只能依据当前完整档案复核。
      const checked=await partialOrderFiles(owners,source,id,authority,expectedDone,{before:false});
      if (!checked||!shouldRun()) return false;
      const plan=await planReorder(owners,detail,dataRoot);
      if (plan.changes.length||!shouldRun()) return false;
      if (marked&&(checked.done===authority.ids.length||release)) {
        // 所有分集已齐或此订阅明确不选任何分集；严格保存释放交接标记。
        const {holder,marker}=marked;
        const rollback=()=>{holder.partialOrderHandoff=marker;};
        delete holder.partialOrderHandoff;
        try {await save(rollback);} catch(error){if(!error.indexUncertain)rollback();throw error;}
      } else await save();
      return true;
    },{skipClean:true,allowPartialHandoff:true});
  }

  // 清单属于实际目录，而非订阅者或审核状态；不存在所有者时仍核查新任务目标目录。
  // 无法安全查询、残留暂存或任一季清单均拒绝同目录文件写入，不读取、不清理。
  async function hasOrderRecovery(owners, extraDir, extraSeason) {
    const dirs=new Map();
    const add=(dir,season)=>{
      if(!dirs.has(dir))dirs.set(dir,new Set());
      dirs.get(dir).add(Number.isInteger(season) ? season : null);
    };
    for(const t of owners)add(t.dir,t.library?.season);
    if(extraDir)add(extraDir,extraSeason);
    for(const [dir,seasons] of dirs) {
      try {
        await checkPath(dataRoot,dir);
        const names=await fsp.readdir(dir);
        if(names.some(name=>{
          const journal=/^\.aikan-reorder-S(\d{2,3})\.json$/.exec(name);
          if(journal)return seasons.has(null)||seasons.has(Number(journal[1]));
          // 原生暂存名字没有季号，发现遗留时不能证明归属，保护该物理目录。
          return /^\.aikan-reorder-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}-\d+\.tmp$/.test(name);
        }))return true;
      } catch(e) {
        // 目录确实不存在时还没有恢复清单；权限错误/非目录/不安全路径都拒绝。
        if(e.code!=="ENOENT")return true;
      }
    }
    return false;
  }

  async function requireNoOrderRecovery(owners,extraDir,extraSeason,{allowPartialHandoff=false}={}) {
    if(migration.blocked(owners,extraDir))throw fail("PROTECTED","档案迁移恢复待核，保留文件和记录");
    if (!allowPartialHandoff&&(owners.some(t=>t.partialOrderHandoff)||
        (extraDir&&[...tasks.values()].some(t=>t.dir===extraDir&&t.partialOrderHandoff))))
      throw fail("PROTECTED","分集校正后的分季档案尚待核验，请核对后继续");
    if(await hasOrderRecovery(owners,extraDir,extraSeason))
      throw fail("PROTECTED","存在未解决的分集校正恢复清单，或无法核实目录，请人工核对");
  }

  async function orderRecoveryPending(source,id) {
    await load();
    return withSeriesLock("library",()=>hasOrderRecovery(
      [...tasks.values()].filter(t=>t.source===source&&t.seriesId===id)));
  }

  async function inspectSeries(source, id, detail) {
    await load();
    const ids = validateSeries(source, String(id ?? ""), detail);
    const key = seriesKeyOf(source, id);
    return withSeriesLock("library", async () => {
      const info = await scanSeries(key, ids);
      const missing = ids.filter(epId => !info.done.has(epId));
      const pending=detail.id && orderStatus(detail);
      return {
        ...(pending ? { orderPending:true } : {}),
        active: info.active, merged: !!info.merged, dir: info.dir,
        ...(info.paused && {paused:true,pauseReason:pauseReason(info.paused)}),
        done: ids.filter(epId => info.done.has(epId)),
        failed: missing.filter(epId => info.errors.get(epId) === "failed"),
        canceled: missing.filter(epId => info.errors.get(epId) === "canceled"),
      };
    });
  }

  async function missingIndexes(detail, key) {
    const ids = detail.episodes.map(ep => String(ep.id ?? ""));
    if (ids.some(id => !id) || new Set(ids).size !== ids.length)
      throw fail("BAD_INPUT", "分集编号缺失或重复，无法确定缺集");
    const info = await scanSeries(key, ids);
    if (info.active) throw fail("BUSY", "请等当前任务结束后再补集");
    return ids.flatMap((epId, index) => info.done.has(epId) || policy.excluded?.(detail.source, String(detail.id ?? detail.seriesId), epId) ? [] : [index]);
  }

  // 单独记录整季长视频。原始任务保留对分集的所有权，删除其中任一个不会连带删除另一份。
  async function mergeSeries(source, id, detail, { keepEpisodes = true, shouldRun, shouldKeep } = {}) {
    await load();
    const seriesId = String(id ?? "");
    const ids = validateSeries(source, seriesId, detail);
    if (hasSourceGap(detail) ||
        detail.subscriptionComplete !== true || !detail.finished || ids.length < 2 ||
        (detail.totalEpisodes != null && Number(detail.totalEpisodes) !== ids.length)) {
      throw fail("BAD_INPUT", "尚未明确完结或可用分集不完整");
    }
    const key = seriesKeyOf(source, seriesId);
    const task = await withSeriesLock(key, () => withSeriesLock("library", async () => {
      await requireNoOrderRecovery([...tasks.values()].filter(t=>keyFor(t)===key));
      const info = await scanSeries(key, ids);
      requireOrder(detail);
      if (info.active) throw fail("BUSY", "请等待本季任务结束再合并");
      if (info.merged) return info.merged;
      const inputs = ids.map(epId => info.records.get(epId));
      if (inputs.some(item => !item || item.task.dir !== info.dir) ||
          new Set(inputs.map(item => item.ep.file)).size !== ids.length)
        throw fail("BAD_INPUT", "本季分集文件缺失、重复或不在同一目录");
      const first = inputs[0].task;
      // 独立合并任务只在运行期存在。空间不足时不占用队列，原始分集保持可用。
      try { await ensureSpace(first,inputs.reduce((sum,item)=>sum+item.ep.bytes,0)); }
      catch(error){ if(noSpace(error))throw deferredMerge();throw error; }
      if (/[\0\r\n]/.test(info.dir) || inputs.some(v=>/[\0\r\n]/.test(v.ep.file)))
        throw fail("BAD_INPUT","本季文件名不支持合并");
      const now = Date.now();
      const job = {
        id: "dl-" + now + "-" + crypto.randomBytes(3).toString("hex"),
        source, seriesId, title: first.title, cover: first.cover, quality: first.quality, library: first.library,
        ...((isMature(detail)||isMature(first.libraryData)) && {libraryData:{adult:true}}),
        createdAt: now, updatedAt: now, status: "queued", mode: "all", dir: info.dir, finished: true,
        merge: true, mergeOnly: true, keepEpisodes: keepEpisodes !== false,
        merged: { status: "none", file: "", bytes: 0, error: "" },
        episodes: inputs.map(({ ep }, index) => ({ ...ep, index, file: "", inMerged: true })),
        _inputs: inputs,
        _mergeOwner: (inputs.find(item=>!item.task.hidden)?.task||first).id,
      };
      if (typeof shouldKeep === "function") job._shouldKeep = shouldKeep;
      if (typeof shouldRun === "function") job._shouldRun = shouldRun;
      job._completion = new Promise(resolve => { job._finish = resolve; });
      await editQueue(async () => {
        await requireNoOrderRecovery([...tasks.values()].filter(t=>keyFor(t)===key));
        requireQueueEntry(job);
        if (job._shouldRun?.() === false) throw fail("BUSY", "订阅已暂停或取消");
        tasks.set(job.id, job);
        queue.push(job);
        // 队列和分集输入仍只在内存中，快照仅保留原季上的合并回执。
        await persistApi("merge_queued",()=>{
          tasks.delete(job.id);
          const at=queue.indexOf(job);
          if(at>=0)queue.splice(at,1);
        });
      });
      return job;
    }));
    // FFmpeg 不占用目录锁，其他剧的下载和当前任务取消仍然可用。
    await task._completion;
    if (task.status === "canceled") throw Object.assign(fail("DOWNLOAD", "用户已取消整季合并"), { canceled: true });
    if (task._deferredMerge)throw deferredMerge();
    if (task.merged.status !== "done") throw fail("DOWNLOAD", task.merged.error || task.error || "整季合并失败");
    return publicTask(task);
  }

  // 仅限本地观看从官方季表确认的新季。与订阅、手动下载使用同一把剧锁和库锁。
  // 不把服务端核实的详情暴露为普通 HTTP 下载参数，不追加已有任务或解除清理标记。
  async function enqueueNewSeason(detail, review, placement) {
    await load();
    const source="hongguo", id=detail.id, key=seriesKeyOf(source,id);
    return withSeriesLock(key, () => withSeriesLock("library", async () => {
      if (migration.blockedKey(source,id)) throw fail("PROTECTED","档案迁移恢复待核");
      const stop=review();
      if (stop) return stop;
      if ([...tasks.values()].some(t=>keyFor(t)===key)) throw fail("BUSY","该季已有任务");
      const ids=validateSeries(source,id,detail);
      if (!ids.length) throw fail("BAD_INPUT","没有可下载的分集");
      await allocate({mode:"selection",episodeIds:ids,quality:"best",merge:false,library:placement,shouldRun:()=>!review()},
        source,id,key,detail);
      return {ok:true,state:"queued",message:"本季已加入下载任务",releaseText:"已上线"};
    }));
  }

  async function createLocked(body, source, seriesId, key, followSeason) {
    await load();
    if(migration.blockedKey(source,seriesId))throw fail("PROTECTED","档案迁移恢复待核");
    if (!seriesId) throw fail("BAD_INPUT", "缺少剧 id");
    // 追剧核实的目录只从内部第二参数进入，不能由 HTTP 请求体提供。避免反查之后再取一份不同目录。
    if (followSeason) {
      if (source !== "hongguo" || body.mode !== "missing" || body.merge || body.subscription ||
          typeof followSeason.shouldRun !== "function" || !followSeason.shouldRun())
        throw fail("BUSY", "新季下载条件已变化");
      validateSeries(source, seriesId, followSeason.detail);
      body = {...body, shouldRun:followSeason.shouldRun, stillAuthorized:followSeason.stillAuthorized,
        onAuthorizationEnd:followSeason.onAuthorizationEnd};
    } else if (body.subscription !== true) {
      // 普通下载请求体不能影响服务端自动授权。
      body = {...body, stillAuthorized:undefined, onAuthorizationEnd:undefined};
    }
    const detail = followSeason ? followSeason.detail : body.subscription === true && body.subscriptionDetail
      ? body.subscriptionDetail : await catalog.detail(source, seriesId);
    if (!Array.isArray(detail?.episodes) || !detail.episodes.length) throw fail("NOT_FOUND", "这部剧没有可下载的分集");
    if (detail.episodes.length > episodeLimit) throw fail("BAD_INPUT", "分集超过上限（" + episodeLimit + " 集）");
    return withSeriesLock("library", () => allocate(body, source, seriesId, key, detail));
  }

  // 仅供离线库校验后的内部调用，用户传入普通下载参数不能绕过已下载去重。
  async function replaceEpisodes({ source, id, episodeIds, mode, review, versionOffers }) {
    const revision=mode==="revision";
    if (!["repair", "upgrade", "revision"].includes(mode) || !source || !id)
      throw fail("BAD_INPUT", "请选择要修复或升级的剧目");
    if(revision&&(source!=="hongguo"||!Array.isArray(versionOffers)||!versionOffers.length))
      throw fail("PROTECTED","手动换片需要红果目录和本次核实的候选");
    const seriesId = String(id), key = seriesKeyOf(source, seriesId);
    await load();
    return withSeriesLock(key, async () => {
      const detail = revision?await catalog.detail(source,seriesId,{verifyIdentity:true,freshSeason:true,metadataOnly:true}):
        await catalog.detail(source, seriesId);
      if(!revision)validateSeries(source, seriesId, detail);
      return withSeriesLock("library", async () => {
        await requireNoOrderRecovery([...tasks.values()].filter(t=>keyFor(t)===key));
        const restore = await review?.();
        if(revision){
          versionOffers=versionOffers.map(revisionOffer);
          verifyRevisionDirectory(source,seriesId,detail,episodeIds,versionOffers);
          episodeIds=episodeIds.slice();
        }
        return allocate({ mode: "selection", episodeIds, quality: "best", merge: false },
          source, seriesId, key, detail, mode, revision?undefined:restore, versionOffers);
      });
    });
  }

  // 回执仅描述这次选择，不写回原任务，不继承其订阅、隐藏状态、路径或其他分集。
  // 必须有本次查盘的逐集记录。整季成片、旧任务计数或题名都不能替代分集证明。
  function reuseReceipt(source,seriesId,detail,whole,selected,records,active) {
    if(detail.source!==source||String(detail.id??"")!==seriesId||detail.numberConflict||detail.provisional||
        detail.directoryPending||detail.countDisputed||pendingOrder.has(seriesKeyOf(source,seriesId))||
        (whole&&(hasSourceGap(detail)||(detail.totalEpisodes!=null&&Number(detail.totalEpisodes)!==detail.episodes.length))))
      throw fail("PROTECTED","分集目录待核实，暂不能确认已有下载");
    const working=new Map(active?.episodes.map(ep=>[ep.epId,ep]));
    const owners=new Set(),files=new Set(),positions=new Map();
    let waiting=false;
    const episodes=selected.map(id=>{
      const saved=records.get(id);
      const task=saved?.task??active,ep=saved?.ep??working.get(id);
      if(!task||!ep||task.source!==source||task.seriesId!==seriesId||task.mergeOnly||task.recovered||
          tasks.get(task.id)!==task||ep.epId!==id||ep.superseded||ep.inMerged||excluded(task,id))
        throw fail("PROTECTED","无法核实独立分集，请检查本地文件");
      if(!owners.has(task.id)){
        // 每个任务只建一次原始地址索引，不能让重复 index 把链接指向另一集。
        const taken=new Set();
        task.episodes.forEach((entry,i)=>{
          const index=Number.isInteger(entry.index)?entry.index:i;
          if(index<0||taken.has(index))throw fail("PROTECTED","分集索引冲突");
          taken.add(index);
          positions.set(entry,index);
        });
        owners.add(task.id);
      }
      if(saved){
        if(ep.status!=="done"||!ep.file||task!==active&&task.status!=="done")
          throw fail("PROTECTED","已有分集所属任务状态待核实");
        const file=path.join(task.dir,ep.file);
        if(files.has(file))throw fail("PROTECTED","分集文件归属冲突");
        files.add(file);
      }else{
        if(!["queued","running"].includes(task.status)||!["pending","running"].includes(ep.status))
          throw fail("BUSY","当前下载状态已变化，请稍后再试");
        waiting=true;
      }
      if(!positions.has(ep))throw fail("PROTECTED","原分集记录已变化");
      const row=publicEpisode(task,ep,positions.get(ep));
      return {...row,error:"",fallback:""};
    });
    const reusedTaskIds=[...owners];
    const adult=isMature(detail)||reusedTaskIds.some(id=>isMature(tasks.get(id).libraryData));
    return {id:waiting?active.id:reusedTaskIds[0],source,seriesId,title:detail.title||seriesId,...(adult&&{adult:true}),
      status:waiting?active.status:"done",episodes,progress:statusOfTask({episodes}),reused:true,reusedTaskIds};
  }

  async function allocate(body, source, seriesId, key, detail, replacement = "", restore, versionOffers) {
    const owners=[...tasks.values()].filter(t=>keyFor(t)===key);
    await requireVolume(owners[0]?.library?.root || rootDir);
    await requireNoOrderRecovery(owners,undefined,undefined,{allowPartialHandoff:true});
    const handoff=await checkPartialHandoff(owners,source,seriesId,detail);
    if (handoff===false||(handoff&&(replacement||body.merge)))
      throw fail("PROTECTED","分集校正后的分季档案尚待核验，请核对后继续");
    if (body.subscription === true) {
      validateSeries(source, seriesId, detail);
      if (body.mode !== "selection" || body.merge) throw fail("BAD_INPUT", "订阅必须按分集 ID 创建下载任务");
    }
    const builtin = !!detail.builtin;
    const quality = builtin ? String(body?.quality || "best") : "auto";
    if (builtin && !["best", "auto", "1080p", "720p", "540p", "480p", "360p", "compat"].includes(quality)) {
      throw fail("BAD_INPUT", "清晰度参数无效");
    }
    requireOrder(detail);
    if ((detail.provisional || detail.directoryPending) && (body.subscription || replacement || body?.mode === "missing"))
      throw fail("BAD_INPUT", "当前目录支持手动下载，暂不自动补集或合并");
    const numbers = episodeNumbers(detail);
    const missing = body?.mode === "missing";
    // 来源明确存在缺口时，即便已下载全部可信分集，也不能生成缺集长片。
    const incomplete = hasSourceGap(detail);
    if (source && detail.source && detail.source !== source) throw fail("BAD_INPUT", "下载来源与请求不一致");
    let indexes;
    if (missing) {
      if (!source) throw fail("BAD_INPUT", "补集需要指定来源");
      indexes = await missingIndexes(detail, key);
      if (!indexes.length) throw fail("BAD_INPUT", "当前可下载的分集已齐全");
    } else if (body?.mode === "selection") {
      if (!Array.isArray(body.episodeIds) || !body.episodeIds.length || body.episodeIds.length > episodeLimit)
        throw fail("BAD_INPUT", "请选择要下载的分集");
      const chosen = new Set(body.episodeIds);
      indexes = [];
      detail.episodes.forEach((ep, i) => { if (chosen.has(String(ep.id))) indexes.push(i); });
      if (indexes.length !== chosen.size || new Set(indexes.map(i => String(detail.episodes[i].id))).size !== chosen.size)
        throw fail("BAD_INPUT", "可用分集已变化，请刷新后重新选择");
    } else if (body?.mode === "episodes") {
      if(!Array.isArray(body.episodes))throw fail("BAD_INPUT","请选择要下载的分集");
      const set = new Set();
      for (const value of body.episodes) {
        const index = Math.floor(Number(value));
        if (!Number.isInteger(index) || index < 0 || index >= detail.episodes.length) {
          throw fail("BAD_INPUT", "分集序号超出范围");
        }
        set.add(index);
      }
      indexes = Array.from(set).sort((a, b) => a - b);
      if (!indexes.length) throw fail("BAD_INPUT", "请选择要下载的分集");
    } else {
      indexes = detail.episodes.map((_, index) => index);
    }
    if (indexes.some(index => {
      const epId = String(detail.episodes[index].id);
      return policy.excluded?.(source, seriesId, epId) && !restore?.has(epId);
    }))
      throw fail("BAD_INPUT", "所选分集已主动清理，请先在本地观看中恢复补集");
    const manual=owners.length>0&&!missing&&!replacement&&body.subscription!==true;
    const whole=body.mode!=="selection"&&body.mode!=="episodes";
    const chosen=manual?validateSeries(source,seriesId,detail):null;
    // 部分命中时旧任务只作关联，不能把这些字段存入任务索引或改变其原有授权。
    let reusedTaskIds;
    const previous=(selected,records,active)=>{
      const local=selected.filter(id=>records.has(id)&&records.get(id).task!==active);
      if(!local.length||detail.provisional||detail.directoryPending||detail.countDisputed||detail.numberConflict)return;
      return reuseReceipt(source,seriesId,detail,false,local,records).reusedTaskIds;
    };
    let active = null;
    for (const task of tasks.values()) {
      if (seriesKeyOf(task.source, task.seriesId || task.id) !== key) continue;
      if (task.status === "queued" || task.status === "running") {
        active = task;
        break;
      }
      if (task.status === "paused") throw fail("BUSY", "本季有已暂停的任务，请继续或取消原任务");
      if (task.status === "merging") throw fail("BUSY", "这部剧正在合并长视频，等合并完成后再说");
    }
    // 同一部剧已经在下载时不再拒绝，把新选的分集追加进正在跑的任务（issue #20 第 2 点）。
    if (active) {
      if (body.subscription === true || active.mergeOnly || active.subscription || active._stillAuthorized || active.replacement || replacement)
        throw fail("BUSY", "该作品正在执行订阅任务，请稍后重试");
      // 上游补回缺集后原目录下标可能已经偏移，所有追加入口都要核对身份。
      if ((active.merge && incomplete) || active.episodes.some(ep => ep.epId !== String(detail.episodes[ep.index]?.id)))
        throw fail("BUSY", "可用分集已变化，请在当前任务结束后重新选择");
      const have = new Set(active.episodes.map(ep=>ep.epId));
      const selected = indexes.map(i=>String(detail.episodes[i].id));
      if(selected.some(id=>!have.has(id)) && active._sealed && active.status==="running")
        throw fail("BUSY","本季正在收尾，请稍后重新选集");
      const {done,records} = await scanSeries(key,selected);
      const added = indexes.filter((i,n)=>!have.has(selected[n]) && !done.has(selected[n]));
      if (isMature(detail) && active.libraryData?.adult!==true) {
        const previous=active.libraryData;
        active.libraryData={...previous,adult:true};
        await persistApi("append_rating",()=>{active.libraryData=previous;});
      }
      if (!added.length) return reuseReceipt(source,seriesId,detail,whole,selected,records,active);
      if (active.status!=="queued" && (active.status!=="running" || active._sealed))
        throw fail("BUSY","本季正在收尾，请稍后重新选集");
      reusedTaskIds=previous(selected,records,active);
      const snapshot = { episodes: active.episodes.slice(), mode: active.mode, updatedAt: active.updatedAt };
      for (const index of added) active.episodes.push(episodeEntry(detail, index, active.library, numbers[index]));
      active.episodes.sort((a, b) => a.index - b.index);
      active.mode = active.episodes.length >= detail.episodes.length ? "all" : "episodes";
      active.updatedAt = Date.now();
      try {
        await persistApi("append");
      } catch (error) {
        active.episodes = snapshot.episodes;
        active.mode = snapshot.mode;
        active.updatedAt = snapshot.updatedAt;
        throw error;
      }
      // 追加的分集可能刚刚上线。复用本次详情，写入前重新核对所有旧、新 ID 和集号。
      if(library.nfo!==false&&policy.episodeNfo?.revision())active._nfoAppend=detail;
      log(JSON.stringify({ event: "download_append", taskId: active.id, episodes: added.length, title: active.title }));
      return {...publicTask(active),appended:true,...(reusedTaskIds&&{reusedTaskIds})};
    }
    const all = [...tasks.values()];
    if (manual) {
      const selected=indexes.map(i=>chosen[i]);
      const info=await scanSeries(key,selected,owners);
      if(info.active)throw fail("BUSY","本季任务已变化，请稍后再试");
      indexes=indexes.filter(i=>!info.done.has(chosen[i]));
      if(!indexes.length)return reuseReceipt(source,seriesId,detail,whole,selected,info.records);
      reusedTaskIds=previous(selected,info.records);
    } else if (!replacement && !missing && owners.length) {
      const needed = new Set(await missingIndexes(detail, key));
      indexes = indexes.filter(i => needed.has(i));
      if (!indexes.length) throw fail("BAD_INPUT", "所选分集已下载");
    }
    if(versionOffers){
      const revision=replacement==="revision";
      if((!revision&&replacement!=="upgrade")||source!=="hongguo"||!builtin||pendingOrder.has(key)||readers.has(key)||
          owners.some(t=>t.episodes.some(e=>e.provisional&&!e.superseded&&e.file))||
          versionOffers.length!==indexes.length)throw fail("PROTECTED","待核对分集顺序、正在播放或来源不支持升级");
      if(revision){
        if(owners.some(t=>t.recovered||protectedSeries(t)||t.merged?.status==="done"))
          throw fail("PROTECTED","本季已合并、受保护或原片归属待核实，不能换片");
        const ids=new Set(),numbers=new Set();
        for(const t of owners)for(const e of t.episodes){
          if(e.superseded||!e.file||e.status!=="done")continue;
          if(ids.has(e.epId)||numbers.has(e.number))throw fail("PROTECTED","本季有重复的分集归属，请先核对文件");
          ids.add(e.epId);numbers.add(e.number);
        }
      }
      const offers=new Map(versionOffers.map(o=>[o.epId,o]));
      let bytes=0;
      for(const i of indexes){
        const offer=offers.get(String(detail.episodes[i].id)),owner=owners.find(t=>t.id===offer?.owner);
        const ep=owner?.episodes.find(e=>e.epId===offer.epId);
        if(!ep||ep.status!=="done"||ep.superseded||ep.inMerged||ep.number!==numbers[i]||offer.number!==ep.number||
            !await validFile(owner.dir,ep)||owners.some(t=>t.episodes.some(e=>e.versionOffer?.id===offer.id)))
          throw fail("PROTECTED","版本候选已登记或原片已变化");
        if(revision&&await versionIdentity(dataRoot,path.join(owner.dir,ep.file),ep)!==offer.identity)
          throw fail("PROTECTED","原片文件身份已变化，请重新检查");
        bytes+=Math.max(ep.bytes,offer.bytes);
      }
      await ensureSpace(owners[0],bytes);
    }
    const merged = !missing && !incomplete && (body?.merge !== undefined ? !!body.merge : library.merge);
    const now = Date.now();
    const id = "dl-" + now.toString(36) + "-" + crypto.randomBytes(3).toString("hex");
    const lib = await planSeries({ ...detail, source: detail.source || source, id: seriesId },
      body?.library, all, rootDir, library, FOLDER_SUFFIX ? "-" + id.slice(-6) : "");
    const dir = lib ? seasonDir(lib) : all.find(t => t.source === (detail.source || source) && t.seriesId === seriesId).dir;
    if (handoff&&(merged||dir!==handoff.holder.dir||lib?.groupId!==handoff.marker.groupId||lib?.season!==handoff.marker.season))
      throw fail("PROTECTED","校正后补集必须保留原分季归属和文件");
    await requireNoOrderRecovery([],dir,lib?.season,{allowPartialHandoff:!!handoff});
    const released=await planReleasedPaths(all,lib);
    await checkPath(dataRoot, dir);
    if(released.length){
      try{await fsp.mkdir(dir);}
      catch(e){
        if(e.code==="EEXIST")throw fail("PROTECTED","目标季目录已变化，未接管原目录");
        throw e;
      }
    }else await fsp.mkdir(dir,{recursive:true});
    const line = (detail.lines || [])[0] || {};
    const task = {
      id,
      source: detail.source || source,
      seriesId,
      title: String(detail.title || seriesId),
      cover: detail.cover || "",
      finished: !!detail.finished,
      totalEpisodes: Math.max(detail.episodes.length, Number(detail.totalEpisodes) || 0),
      replacement,
      builtin,
      quality,
      merge: merged && indexes.length >= 2,
      lineFlag: line.flag || "flag",
      mode: indexes.length === detail.episodes.length ? "all" : "episodes",
      status: "queued",
      error: "",
      dir,
      library: lib,
      libraryData: { ...(isMature(detail) && {adult:true}), desc: detail.desc, tags: detail.tags, year: detail.year, actors: detail.actors, directors: detail.directors, fanart: detail.fanart, score: detail.score },
      keepEpisodes: library.keepEpisodes,
      subscription: body.subscription === true,
      // mode 会根据选集数归一化，需在这里排除自动补集、订阅及修复任务。
      restoreQueued: !missing && !replacement && !body.subscription && !(merged && library.keepEpisodes === false),
      _detail: detail,
      ...(typeof body.stillAuthorized === "function" && {_stillAuthorized:body.stillAuthorized}),
      ...(body.subscription===true && typeof body.parentPaused==="function" && {
        _parentPaused:body.parentPaused, subscriptionGrant:body.subscriptionGrant
      }),
      ...(typeof body.onAuthorizationEnd === "function" && {_onAuthorizationEnd:body.onAuthorizationEnd}),
      episodes: indexes.map((index) => episodeEntry(detail, index, lib, numbers[index])),
      merged: { status: "none", file: "", bytes: 0, error: "" },
      createdAt: now,
      updatedAt: now,
      canceled: false,
      _proc: null,
    };
    inheritEditedFields(task,all);
    // 文件长度改变时按损坏处理，重新下载到独立文件，保留磁盘上变更后的旧文件。
    for (const ep of task.episodes) {
      if (replacement) {
        if (restore?.has(ep.epId)) ep.restoreStamp = restore.get(ep.epId);
        const owner = all.findLast(t => !t.mergeOnly && keyFor(t) === key && t.episodes.some(previous =>
          previous.epId === ep.epId && !previous.superseded && previous.status === "done" && previous.file && !previous.inMerged));
        if (!owner && replacement === "repair") continue;
        if (!owner) throw fail("BAD_INPUT", "未找到原分集记录，请使用普通补集");
        ep.replaces = owner.id;
        if(versionOffers){
          ep.versionOffer=versionOffers.find(o=>o.epId===ep.epId);
          if(ep.versionOffer.owner!==owner.id||!policy.allowVersion?.(task,ep))throw fail("PROTECTED","候选归属或授权已变化");
        }
        ep.file = ep.file.replace(/\.mp4$/, "-" + id.slice(-6) + ".mp4");
        continue;
      }
      const prior = all.filter(t => t.dir === dir && t.episodes.some(e => e.status === "done" && e.file === ep.file));
      if (prior.length && fs.existsSync(path.join(dir, ep.file))) {
        ep.file = ep.file.replace(/\.mp4$/, "-" + id.slice(-6) + ".mp4");
      } else if (prior.length) ep.replacesMissing = prior.map(t => t.id);
    }
    if (typeof body.shouldRun === "function" && !body.shouldRun()) {
      await removeEmpty(task);
      throw fail("BUSY", "订阅已暂停或取消");
    }
    try {
      if (handoff) {
        // 与真正的入队共用同一系列锁/库锁，再次核实所有旧文件、权威目录及档案。
        const verified=await checkPartialHandoff(owners,source,seriesId,detail);
        if (!verified||verified.holder!==handoff.holder||verified.marker!==handoff.marker||
            (typeof body.shouldRun==="function"&&!body.shouldRun()))
          throw fail("PROTECTED","分集校正交接条件已变化，暂缓补集");
        await editQueue(async()=>{
          const {holder,marker}=verified;
          const permitted=()=>tasks.get(holder.id)===holder&&holder.partialOrderHandoff===marker&&
            !readers.has(key)&&(typeof body.shouldRun!=="function"||body.shouldRun());
          // 等待全局队列锁期间，订阅可被关闭，读者或外部文件也可能变化。
          // 真正放行前在队列锁内复核；最后一次授权检查与同步更新之间不再 await。
          if (!permitted()) throw fail("PROTECTED","分集校正交接条件或订阅授权已变化，暂缓补集");
          await requireNoOrderRecovery(owners,task.dir,task.library?.season,{allowPartialHandoff:true});
          const current=await checkPartialHandoff(owners,source,seriesId,detail);
          requireQueueEntry(task);
          if (!current||current.holder!==holder||current.marker!==marker||!permitted())
            throw fail("PROTECTED","分集校正交接条件或订阅授权已变化，暂缓补集");
          const rollback=()=>{
            holder.partialOrderHandoff=marker;
            tasks.delete(task.id);
            const pos=queue.indexOf(task);
            if(pos>=0)queue.splice(pos,1);
          };
          // 标记释放和补集队列创建必须同一快照；失败先恢复全剧阻断再允许别的保存。
          delete holder.partialOrderHandoff;tasks.set(task.id,task);queue.push(task);
          try {await persistApi("partial_order_handoff",rollback);}
          catch(error){if(!error.indexUncertain)rollback();throw error;}
        });
      } else {
        await enqueue(task,"create",body.shouldRun,released);
      }
    } catch (error) {
      if (!error.indexUncertain) {
        tasks.delete(task.id);
        await removeEmpty(task);
      }
      throw error;
    }
    log(JSON.stringify({ event: "download_created", taskId: task.id, title: task.title, episodes: task.episodes.length, merge: task.merge, quality }));
    return {...publicTask(task),...(reusedTaskIds&&{reusedTaskIds})};
  }

  async function setHidden(id, hidden) {
    await load();
    const task = get(id);
    return withSeriesLock(keyFor(task), async () => {
      if (task !== get(id) || reserved(task)) throw fail("BUSY", "请先结束任务再修改记录显示");
      if(migration.blocked([task]))throw fail("PROTECTED","档案迁移恢复待核");
      if (!!task.hidden !== hidden) {
        const previous = task.hidden;
        task.hidden = hidden;
        try { await persistApi(hidden ? "hide" : "unhide"); }
        catch (error) { task.hidden = previous; throw error; }
      }
      return { ok: true, id };
    });
  }

  // 暂停保留已完成分集，当前未完成的一集重新开始；继续只处理 pending，不重试失败集。
  async function resume(id,autoIssue) {
    await load();
    const task = get(id);
    const key = keyFor(task);
    return withSeriesLock(key, async () => {
      if (pendingOrder.has(key)) throw fail("BUSY","请先在文件管理中核对分集顺序");
      if (task !== get(id) || task.status !== "paused") throw fail("BAD_INPUT", "只能继续已暂停的下载任务");
      if(autoIssue&&!autoCandidate(task,autoIssue))throw fail("BUSY","下载状态已变化");
      await requireNoOrderRecovery([...tasks.values()].filter(t=>keyFor(t)===key));
      if ([...tasks.values()].some(t => t !== task && keyFor(t) === key && reserved(t))) throw fail("BUSY", "本季另有下载任务");
      await checkPath(dataRoot, task.dir);
      const merging=task.merge&&task.merged?.status!=="done"&&task.episodes.every(ep=>ep.status==="done");
      const issue=spacePaused(task)&&task.spaceIssue;
      const output=issue?.stage?task.episodes.find(ep=>ep.status==='pending'&&ep.codec==='vvc')?.total:0;
      try { await ensureSpace(task,merging?task.episodes.reduce((n,e)=>n+e.bytes,0):output||0); }
      catch (error) { if (noSpace(error)) throw fail("DOWNLOAD",spaceMessage(false)); throw error; }
      if(issue&&!await space.available(task,issue.stage,0,!!autoIssue))
        throw fail("DOWNLOAD",spaceMessage(issue.stage));
      // 订阅的函数授权不随索引落盘。跨重启继续前重新绑定，不能把缺失的回调视为许可。
      if(task.subscription && !task._stillAuthorized && subscriptionResume){
        const pending=task.episodes.filter(e=>e.status==="pending").map(e=>e.epId);
        const valid=subscriptionResume(task.source,task.seriesId,task.subscriptionGrant,pending);
        if(!valid || pending.some(id=>excluded(task,id)))
          throw fail("PROTECTED","请先恢复发起季并核对本季的订阅权限");
        task._resumeAllowed=valid;
      }
      const snapshot = { status: task.status, error: task.error, updatedAt: task.updatedAt };
      Object.assign(task, { status: "queued", error: "", updatedAt: Date.now() });
      try { await enqueue(task, "resume",autoIssue?()=>canCheckSpace()&&task.spaceIssue===autoIssue&&authorizedForSpace(task):undefined); }
      catch (error) { Object.assign(task, snapshot); throw error; }
      return publicTask(task);
    });
  }

  // 仅重新派发容量保护留下的原任务。手动暂停、订阅撤权、手动删除、改名待核及维护期间均不动。
  let spaceTimer,spaceScan;
  const canCheckSpace=()=>loaded&&queueReady&&!closing&&!migration.frozen&&!migrationBusy&&!migrationDispatchHeld&&
    !indexReadBarrier&&!storageError&&!lastSaveError&&mayResumeSpace();
  function authorizedForSpace(t){
    if(t.subscription&&!t._stillAuthorized&&!t._resumeAllowed&&!subscriptionResume)return false;
    return t.episodes.every(ep=>ep.status!=='pending'||(
      (!t._stillAuthorized||t._stillAuthorized(ep.epId)===true)&&
      (!t._resumeAllowed||t._resumeAllowed(ep.epId)===true)&&
      (!ep.versionOffer||policy.allowVersion?.(t,ep))));
  }
  function autoCandidate(t,issue){
    return canCheckSpace()&&spacePaused(t)&&t.spaceIssue===issue&&t.dir&&!t.hidden&&!t.canceled&&!t._runDone&&
      !t.mergeOnly&&t.source!=='archive'&&!isArchivedSource(t.source)&&!migration.blocked([t])&&
      !pendingOrder.has(keyFor(t))&&!mutating.has(keyFor(t))&&!policy.checking?.(t.source,t.seriesId)&&authorizedForSpace(t);
  }
  function checkPausedSpace(){
    if(spaceScan)return spaceScan;
    if(!canCheckSpace())return Promise.resolve(0);
    spaceScan=(async()=>{
      let count=0;
      // 使用任务快照，避免同轮捞回再次暂停的任务。只追加到原队列尾部。
      const paused=[...tasks.values()].filter(spacePaused).sort((a,b)=>a.updatedAt-b.updatedAt);
      for(const task of paused){
        if(!canCheckSpace())break;
        try{
          if(!autoCandidate(task,task.spaceIssue))continue;
          const resumed=await resume(task.id,task.spaceIssue);
          count++;
          if(resumed.replacement!=='revision')onSpaceResume?.(resumed.source,resumed.seriesId);
        }catch(error){
          if(!['DOWNLOAD','BUSY','BAD_INPUT','PROTECTED','NOT_FOUND'].includes(error?.code))
            log(JSON.stringify({event:'space_resume_deferred',taskId:task.id}));
        }
      }
      return count;
    })().finally(()=>{spaceScan=null;});
    return spaceScan;
  }
  function scheduleSpaceCheck(delay){
    if(spaceTimer||closing)return;
    spaceTimer=setTimeout(()=>{
      spaceTimer=null;
      checkPausedSpace().catch(()=>log(JSON.stringify({event:'space_check_failed'})))
        .finally(()=>scheduleSpaceCheck(60000));
    },delay);
    spaceTimer.unref();
  }

  async function stop(id, pause = false) {
    await load();
    const initial = get(id);
    if(migration.blocked([initial]))throw fail("PROTECTED","档案迁移恢复待核");
    if(initial.source==="archive"&&!initial.mergeOnly)throw fail("PROTECTED","恢复的本地文件为只读");
    if (initial.status === "done" || initial.status === "failed" || initial.status === "canceled" || initial.status === "interrupted") {
      return publicTask(initial);
    }
    const key = seriesKeyOf(initial.source, initial.seriesId || initial.id);
    return withSeriesLock(key, async () => {
      const task = get(id);
      if(migration.blocked([task]))throw fail("PROTECTED","档案迁移恢复待核");
      if (task.status === "done" || task.status === "failed" || task.status === "canceled" || task.status === "interrupted") {
        return publicTask(task);
      }
      if (pause && (task.mergeOnly || task.status === "merging")) throw fail("BAD_INPUT", "合并期间仅可取消");
      if (pause && task.status === "paused" && !spacePaused(task)) return publicTask(task);
      if (task.status === "queued" || task.status === "paused") {
        return editQueue(async () => {
          const snapshot = { status: task.status, error: task.error, updatedAt: task.updatedAt };
          const pos = queue.indexOf(task);
          if (pos >= 0) queue.splice(pos, 1);
          task.status = pause ? "paused" : "canceled";
          task.error = pause ? "已暂停" : "已取消";
          task.updatedAt = Date.now();
          try { await persistApi("cancel_queued"); }
          catch (error) {
            Object.assign(task, snapshot);
            if (pos >= 0) queue.splice(pos, 0, task);
            throw error;
          }
          if (task.mergeOnly) {
            tasks.delete(task.id);
            task._finish();
          } else {
            if (!pause) endAuthorization(task);
          }
          return publicTask(task);
        });
      }
      task._pause = pause;
      task.canceled = true;
      task.updatedAt = Date.now();
      const runDone = task._runDone;
      task._guard?.cancel();
      await stopChild(task);
      if (runDone) await runDone;
      task.updatedAt = Date.now();
      await persistApi("cancel");
      return publicTask(task);
    });
  }

  async function retry(id, { index } = {}) {
    if (index !== undefined && (!Number.isSafeInteger(index) || index < 0))
      throw fail("BAD_INPUT", "无效的分集索引");
    await load();
    const initial = get(id);
    if(initial.source==="archive"&&!initial.mergeOnly)throw fail("PROTECTED","恢复的本地文件为只读");
    const key = seriesKeyOf(initial.source, initial.seriesId || initial.id);
    return withSeriesLock(key, () => withSeriesLock("library", async () => {
      const task = get(id);
      if (reserved(task)) {
        throw fail("BUSY", "任务正在进行中");
      }
      const partial = task.status === "done" && task.episodes.some(ep => ep.status === "failed");
      if (!partial && !["failed", "canceled", "interrupted"].includes(task.status)) {
        throw fail("BAD_INPUT", "只有失败、部分失败、已取消或已中断的任务可以重试");
      }
      await requireNoOrderRecovery([...tasks.values()].filter(t=>keyFor(t)===key));
      // 同剧已有别的活跃任务时不能并行重试，否则会争用同一目录/输出。
      for (const other of tasks.values()) {
        if (other === task) continue;
        if (seriesKeyOf(other.source, other.seriesId || other.id) !== key) continue;
        if (reserved(other)) {
          throw fail("BUSY", "这部剧已有任务正在进行中");
        }
      }
      const selected = task.episodes.filter((ep, pos) => index === undefined
        ? ep.status !== "done"
        : ep.status === "failed" && (Number.isInteger(ep.index) ? ep.index : pos) === index);
      if (index !== undefined && (selected.length !== 1 || task.episodes.some(ep => ep.status === "pending")))
        throw fail("BAD_INPUT", "请选择一集失败的分集，已取消或中断的任务请整体重试");
      // 校验和入队在同一剧目及目录锁内。恢复的分集仍归原成功任务所有。
      const { done } = await scanSeries(key, selected.map(ep => ep.epId));
      if (task.replacement) {
        // 原文件存在不能视作修复或升级成功，但其他任务已经接管时不可再替换。
        for (const ep of selected) {
          if (ep.replaces && tasks.get(ep.replaces)?.episodes.some(prev => prev.epId === ep.epId && !prev.superseded))
            done.delete(ep.epId);
        }
      }
      if (selected.some(ep => excluded(task, ep.epId) && !restoring(task, ep))) throw fail("BAD_INPUT", "所选分集已主动清理，请先恢复补集");
      const pending = selected.filter(ep => !done.has(ep.epId));
      if (task.source === "hongguo" && pending.length) {
        if (pendingOrder.has(key)) throw fail("BUSY", "请先在文件管理中核对分集顺序");
        // 旧失败任务可能仍指向调整前的文件名，不能重占其他视频的集号。
        // 同一集已丢失时允许原位补回。旧记录保留文件名不等于文件仍在。
        const names = new Map(pending.map(e=>[e.file, e.epId]));
        for (const t of tasks.values()) if (t.dir === task.dir &&
          t.episodes.some(e=>e.status === "done" && e.file && names.has(e.file) && !e.superseded &&
            (keyFor(t) !== key || names.get(e.file) !== e.epId)))
          throw fail("BAD_INPUT","原文件名已被占用，请从最新目录重新选择分集");
      }
      if (selected.length && pending.length === 0) throw fail("BAD_INPUT", "所选分集已由其他任务补齐");
      const snapshot = {
        status: task.status,
        error: task.error,
        merged: task.merged,
        episodes: task.episodes.map((ep) => Object.assign({}, ep)),
        updatedAt: task.updatedAt,
        canceled: task.canceled,
      };
      snapshot.hidden = task.hidden;
      task.hidden = false;
      task.canceled = false;
      task.error = "";
      task.status = "queued";
      if (task.merged.status === "done") {
        // 旧版允许合并部分集。固定该长片实际包含的分集集合，避免补齐后误认作整季。
        if (!task.merged.episodeIds) task.merged = { ...task.merged, episodeIds: task.episodes
          .filter(ep => ep.status === "done").sort((a,b) => a.index - b.index).map(ep => ep.epId) };
      } else task.merged = { status: "none", file: "", bytes: 0, error: "" };
      for (const ep of selected) {
        if (done.has(ep.epId)) {
          ep.status = "failed";
          continue;
        }
        ep.status = "pending";
        ep.bytes = ep.total = 0;
        ep.error = ep.fallback = "";
      }
      task.updatedAt = Date.now();
      try {
        await enqueue(task, "retry");
      } catch (error) {
        task.status = snapshot.status;
        task.error = snapshot.error;
        task.hidden = snapshot.hidden;
        task.merged = snapshot.merged;
        task.episodes = snapshot.episodes;
        task.updatedAt = snapshot.updatedAt;
        task.canceled = snapshot.canceled;
        throw error;
      }
      return publicTask(task);
    }));
  }

  async function retireArchive({dir,library,archiveRecord:r},proof,confirmTarget) {
    // 迁移原件与凭据必须保留。只核退已登记并可证明独占的普通季档案。
    if(!r || r.migrationTxn || !library ||
       r.path!==path.join(dir,"aikanduanju-season-"+String(library.season).padStart(2,"0")+".json"))return false;
    let stage="source",targetError;
    const requireTarget=async()=>{
      try{await confirmTarget();}
      catch(error){targetError=error;throw error;}
    };
    const retain=(reason,code)=>{
      log(JSON.stringify({event:"archive_retained",stage,reason,...(code&&{code})}));
      return false;
    };
    const referenced=()=>[...tasks.values()].some(t=>t.archiveRecord?.path===r.path||t.metadata?.some(m=>m.path===r.path));
    try {
      let st;
      for(let attempt=0;;attempt++){
        try{
          await checkPath(dataRoot,dir);
          st=await fsp.lstat(r.path,{bigint:true});
          if(!st.isFile()||st.nlink!==1n)return retain("links");
          if(proof){
            if(proof.file!==r.path||proof.digest!==r.digest)return retain("record");
            if(referenced())return retain("reference");
            await verifySeasonFile(dataRoot,proof);
          }else{
            const checked=await registeredFile(dataRoot,r,16*1024*1024);
            if(checked.links!==1||checked.hash!==r.digest)return retain("record");
          }
          break;
        }catch(error){
          // 只重取尚未产生目录变动的只读核验，绝不重复撤名、写索引或放宽身份要求。
          if(!proof||attempt>=2||!["EAGAIN","EBUSY","EINTR"].includes(error.readCode||error.code))throw error;
          await new Promise(resolve=>setTimeout(resolve,attempt?80:20));
        }
      }
      if(proof)await requireTarget();
      stage="retire";
      const verify=proof?async held=>{
        stage="isolated";
        await verifyIsolatedSeasonFile(dataRoot,proof,held,requireTarget);
        if(referenced())throw fail("PROTECTED","原档案仍有其他引用");
        stage="release";
      }:undefined;
      return await retireLink(dataRoot,r.path,st,undefined,verify)||retain("identity");
    }catch(e){
      if(targetError)throw targetError;
      const code=e.readCode||e.code;
      return retain(e.seasonField||"verification",/^[A-Z_]{2,24}$/.test(code||"")?code:"UNKNOWN");
    }
  }

  async function organizeFiles(task,related,all,lib,released,numberPlan) {
    const owners=related.filter(holdsMedia);
    const old=owners.find(o=>o.archiveRecord);
    const before=old&&{dir:old.dir,library:old.library,archiveRecord:old.archiveRecord};
    const assets=numberPlan?.assets || (task.library?await inspectSeasonFiles({root:dataRoot,tasks:owners,allTasks:all.filter(holdsMedia)}):{files:[]});
    const archive=assets.files.find(r=>r.file===before?.archiveRecord.path);
    const episodeFiles=assets.files.filter(r=>r.file.endsWith(".nfo")&&path.basename(r.file)!=="season.nfo");
    if(before&&!archive){
      const record=before.archiveRecord;
      if(!(record.migrationTxn||versionedArchiveInfo(path.basename(record.path)))||!await readAuditArchive(dataRoot,owners))
        throw fail("PROTECTED","原分季档案未通过独占核验，未移动文件");
    }
    // moveSeason 暂存时只调整副本，包括留在原系列的共享附件。档案读回前，
    // 即使其他任务保存进度，也不会把暂存路径或半份档案登记写入全局索引。
    const originals=all.map(t=>({...t}));
    const drafts=originals.map(t=>({...t}));
    const moving=drafts.filter((_,i)=>related.includes(all[i]));
    const target=moving.filter(holdsMedia);
    const keys=["dir","library","episodes","merged","metadata","archiveRecord","archiveList","libraryData"];
    const save=async()=>{
      const current=await readAuditArchive(dataRoot,target,{checkPublished:true});
      if(!current)throw fail("PROTECTED","目标档案读回未通过，未提交整理");
      const beforeRename=numberPlan && await numberPlan.beforeCommit(current);
      const changes=[...released];
      drafts.forEach((next,i)=>{
        const edited=keys.filter(k=>next[k]!==originals[i][k]);
        if(!edited.length)return;
        if(edited.some(k=>all[i][k]!==originals[i][k])||tasks.get(all[i].id)!==all[i])
          throw fail("BUSY","整理期间原任务已变化，请重新核对");
        changes.push([all[i],Object.fromEntries(edited.map(k=>[k,next[k]]))]);
      });
      if(numberPlan){
        // 等到真实索引写入槽再切换内存登记。只有能证明原索引仍在时才能撤回新路径。
        const version=async()=>{
          const s=await fsp.lstat(stateFile,{bigint:true});
          return [s.dev,s.ino,s.size,s.mtimeNs,s.ctimeNs,s.nlink].join(":");
        };
        let prior,undo;
        return persistApi("season_number",()=>undo?.(),{
          prepare:async()=>{prior=await version();},
          apply(){numberPlan.guard();undo=applyPathChanges(changes);},
          beforeRename,
          assertRename:numberPlan.guard,
          verifyFailure:async()=>!undo || prior===await version()?"old":"unknown"
        });
      }
      const rollback=applyPathChanges(changes);
      await persistApi("organize",rollback);
    };
    const commit=async()=>{
      numberPlan?.progress("正在复核新季档案并提交任务索引");
      const doc=await writeSeasonArchive({root:dataRoot,owners:target,ffmpeg,excluded:policy.excluded,organizing:true,save});
      if(!doc)throw fail("PROTECTED","无法建立本季档案，未提交整理");
    };
    // 新索引已落盘。撤下其他旧文件前完成新档读回和旧档核验，避免源目录
    // 视图在撤下同级文件时改变。读回失败必须保留两侧，不得走提交前回滚。
    const afterCommit=async()=>{
      numberPlan?.progress("任务索引已提交，正在复核新档案和原路径");
      const after=owners.find(o=>o.archiveRecord)?.archiveRecord;
      const confirmTarget=async()=>{
        if(!after||!owners.some(o=>o.archiveRecord===after)||!await readAuditArchive(dataRoot,owners,{checkPublished:true}))
          throw fail("PROTECTED","整理后的分季档案待核，已保留原档案");
      };
      await confirmTarget();
      if(!before||before.archiveRecord.path===after.path)return 0;
      if(archive&&await retireArchive(before,archive,confirmTarget))return 0;
      await confirmTarget();
      return 1;
    };
    const retained=await moveSeason(moving,drafts,lib,dataRoot,commit,
      {episodeFiles,verifyEpisode:row=>verifySeasonFile(dataRoot,row),afterCommit,numberPlan});
    // 改季确认只包含清单中的资料，不借整理触发联网补图或写入其他附属文件。
    if(numberPlan)return retained;
    const result=await metadata(task);
    if(result.updated)await writeSeasonArchive({root:dataRoot,owners,ffmpeg,excluded:policy.excluded,organizing:true,
      save:undo=>persistApi("organized_metadata",undo)});
    const status=await inspectSeasonArchive({root:dataRoot,owners,settings:library,ffmpeg,excluded:policy.excluded,organizing:true});
    await media.finish(owners,0,0,status);
    await persistApi("organized_metadata");
    if(status.archive!=="ok")throw fail("PROTECTED","整理后的分季档案与登记不符，请核对");
    return retained;
  }

  async function reviewSeasonNumber({source,seriesId,from,to,episodeIds,expected,guard,onProgress}={}) {
    const validId=id=>typeof id==="string" && /^[1-9]\d{9,29}$/.test(id);
    if(source!=="hongguo" || !validId(seriesId) || from===to ||
       ![from,to].every(n=>Number.isSafeInteger(n) && n>1 && n<=999) ||
       !Array.isArray(episodeIds) || !episodeIds.length || !episodeIds.every(validId) ||
       new Set(episodeIds).size!==episodeIds.length || typeof guard!=="function" ||
       expected!==undefined && (typeof expected!=="string" || !/^[a-f0-9]{64}$/.test(expected)))
      throw fail("BAD_INPUT","请重新核对改季的剧号、季号和分集清单");
    const ids=[...episodeIds];
    // 进度只用于展示，观察者故障不能中断已经提交的文件核退。
    const progress=text=>{
      try{onProgress?.(text);}
      catch{log(JSON.stringify({event:"season_number_progress_failed"}));}
    };
    return withOfflineLock(source,seriesId,async({tasks:owners,group})=>{
      const all=[...tasks.values()],task=owners[0],old=task?.library;
      const check=()=>{
        if(guard()!==true)throw fail("PROTECTED","改季授权已失效，请重新预览");
        if(closing || migrationBusy || migration.frozen || migration.pendingCount || migration.blocked(group) ||
           group.some(t=>reserved(t) || readers.has(keyFor(t)) || pendingOrder.has(keyFor(t)) ||
             running.has(t) || t._runToken || t._runDone || t.merged?.status==="running" ||
             t.partialOrderHandoff || t.mediaStatus?.state==="processing" || policy.checking?.(t.source,t.seriesId)) ||
           owners.some(t=>protectedSeries(t) || unresolvedRecycle(t) || t.episodes.some(e=>excluded(t,e.epId))) ||
           policy.autoOrderIdle?.(source,seriesId,ids)===false)
          throw fail("PROTECTED","请等待播放、下载和整理结束，并核对保留、回收或迁移记录");
      };
      check();
      progress("正在核对季目录、分集文件和档案");
      if(!old || ![from,to].includes(old.season) || all.some(t=>t.source===source && t.seriesId===seriesId && !owners.includes(t)))
        throw fail("PROTECTED","原季归属或任务已变化，请重新预览");
      const lib={...old,season:to};
      await requireNoOrderRecovery(owners,seasonDir(lib),to);
      const plan=await planSeasonNumber({root:dataRoot,owners,all,lib,from,episodeIds:ids,guard:check,progress});
      check();
      if(expected===undefined)return plan.preview;
      if(plan.preview.fingerprint!==expected)throw fail("PROTECTED","文件清单已变化，请重新预览");
      if(plan.preview.aligned)return {ok:true,aligned:true};
      const retained=await organizeFiles(task,owners,all,lib,[],plan);
      return {ok:true,...(retained&&{retained,message:"部分原路径需人工核对，已保留文件"})};
    },{skipClean:true,editScope:"series"});
  }

  async function organize(id, body) {
    await load();
    return withSeriesLock("library", async () => {
      const task = get(id), all = [...tasks.values()];
      if(task.source==="archive")throw fail("PROTECTED","恢复的本地文件为只读");
      const related = all.filter(t => t.source === task.source && t.seriesId === task.seriesId);
      const rest = all.filter(t => !related.includes(t));
      const input = { seriesName: task.library?.seriesName || task.title, season: task.library?.season || 1, ...body };
      const current = task.library;
      const sameGroup = current && !input.split && (!input.groupId || input.groupId === current.groupId);
      if (sameGroup) {
        const shared = rest.some(t => t.library?.groupId === current.groupId);
        if (shared && input.seriesName !== current.seriesName)
          throw fail("BAD_INPUT", "系列还有其他季，请选择拆为独立系列后再改名");
        input.groupId = shared ? current.groupId : "";
        if (!shared) input.split = true;
      }
      const lib = await planSeries({ source: task.source, id: task.seriesId, title: task.title }, input, rest, rootDir, library);
      if (sameGroup && !input.groupId) {
        lib.groupId = current.groupId;
        if (lib.seriesName === current.seriesName) Object.assign(lib, { root: current.root, seriesDir: current.seriesDir });
      }
      const parent=rest.find(t=>t.library?.groupId===lib.groupId&&!t.library.detachedFrom);
      if(parent&&parent.library.seriesDir!==lib.seriesDir)
        throw fail("PROTECTED","目标季仍有旧资料，不能移入所选系列目录");
      const involved=all.filter(t=>related.includes(t)||t.library&&[lib.groupId,current?.groupId].includes(t.library.groupId));
      if(involved.some(t=>reserved(t)||readers.has(keyFor(t))||mutating.has(keyFor(t))))
        throw fail("BUSY","请等待该系列的下载或播放完成");
      await requireVolume(lib.root);
      if(current?.root)await requireVolume(current.root);
      await requireNoOrderRecovery(related,seasonDir(lib),lib.season);
      if(related.some(t=>unresolvedRecycle(t)||policy.checking?.(t.source,t.seriesId)))
        throw fail("PROTECTED","该季有回收记录或仍在核对，请稍后再整理");
      if(related.some(t=>t.seasonFilesRemoved)&&!related.some(t=>t.merged?.file||
          t.episodes.some(e=>e.status==="done"&&e.file&&!e.superseded)))
        throw fail("PROTECTED","本季已经清空，没有可整理的实体文件");
      const released=await planReleasedPaths(rest,lib);
      const keys=new Set([...involved,...released.map(([t])=>t)].map(keyFor));
      if([...keys].some(k=>readers.has(k)||mutating.has(k)))throw fail("BUSY","请等待该系列的下载或播放完成");
      for(const k of keys)mutating.add(k);
      try{
        await releaseCleaned(related);
        const retained=await organizeFiles(task,related,all,lib,released);
        if(retained)log(JSON.stringify({event:"organize_files_retained",taskId:id,count:retained}));
        return {ok:true,...(retained&&{retained,message:"部分原路径需人工核对，已保留文件"})};
      }finally{for(const k of keys)mutating.delete(k);}
    });
  }

  async function remove(id) {
    await load();
    const initial = get(id);
    if(initial.source==="archive"&&!initial.mergeOnly)throw fail("PROTECTED","恢复的本地文件为只读");
    const key = seriesKeyOf(initial.source, initial.seriesId || initial.id);
    return withSeriesLock(key, () => withSeriesLock("library", async () => {
      const task = get(id);
      await requireNoOrderRecovery([...tasks.values()].filter(t=>keyFor(t)===key));
      if(policy.recycle?.(task)&&[...task.episodes,task.merged].some(e=>e?.status==='done'||e?.recycled))
        throw fail('PROTECTED','该卷已启用回收保护，请在本地观看中预览并移除视频');
      if (protectedSeries(task) || readers.has(key)) throw fail("BUSY", "该剧正在播放或已设为保留");
      if (reserved(task)) {
        throw fail("BUSY", "请先取消任务再删除");
      }
      await checkPath(dataRoot, task.dir);
      if (task.library) await checkPath(dataRoot, task.library.seriesDir);
      const others = [...tasks.values()].filter(t => t !== task);
      if (others.some(t => t.mergeOnly && t._inputs?.some(item => item.task === task)))
        throw fail("BUSY", "本季正在合并，请稍后删除分集");
      const transfers = [];
      const files = [];
      for (const m of task.metadata || []) {
        const sibling = others.find(t => (t.library?.seriesDir === path.dirname(m.path) && !/^season\d+-poster/.test(path.basename(m.path))) ||
          (t.dir === task.dir && t.library?.season === task.library?.season));
        if (sibling) {
          sibling.metadata ||= [];
          sibling.metadata.push(m);
          transfers.push([sibling, m]);
        } else files.push(m);
      }
      tasks.delete(task.id);
      try {
        await persistApi("remove");
      } catch (error) {
        tasks.set(task.id, task);
        for (const [t, m] of transfers) t.metadata = t.metadata.filter(v => v !== m);
        throw error;
      }
      for (const ep of [...task.episodes, task.merged]) {
        if (ep?.status !== "done" || !ep.file || path.basename(ep.file) !== ep.file) continue;
        if (!others.some(t => t.dir === task.dir && [...t.episodes, t.merged].some(e => e?.file === ep.file && e.status === "done")))
          files.push({ path: path.join(task.dir, ep.file), ...ep });
      }
      for (const file of files) {
        if (![task.dir, task.library?.seriesDir].includes(path.dirname(file.path))) continue;
        try {
          const stat = await fsp.lstat(file.path);
          if (matchesFile(stat, file)) await fsp.unlink(file.path);
        } catch (e) {
          if (e.code !== "ENOENT") log(JSON.stringify({ event: "download_remove_failed", taskId: task.id }));
        }
      }
      const next=others.find(t=>keyFor(t)===key && !t.mergeOnly);
      if(next && !next.recovered){
        if(task.archiveRecord)next.archiveRecord=task.archiveRecord;
        if(task.archiveList)next.archiveList=task.archiveList;
        await archiveCurrent(next);
        await persistBackground("remaining_archive");
      }else if(!next)await retireArchive(task);
      if (!others.some(t => t.dir === task.dir)) await removeEmpty(task);
      return { ok: true, id: task.id };
    }));
  }

  function fileRecord(task, index) {
    if (index === "merged") {
      if (!task.merged || task.merged.status !== "done" || !task.merged.file) throw fail("NOT_FOUND", "合并文件尚未生成");
      return task.merged;
    }
    const wanted = Number(index);
    if (!Number.isInteger(wanted) || wanted < 0) throw fail("NOT_FOUND", "分集文件尚未生成");
    // 优先按稳定原始集号（ep.index）寻址；仅当旧数据缺 index 时才回退数组下标。
    let ep = task.episodes.find((item) => item.index === wanted);
    if (!ep) {
      const legacy = task.episodes[wanted];
      if (legacy && !Number.isInteger(legacy.index)) ep = legacy;
    }
    if (!ep || ep.status !== "done" || !ep.file) throw fail("NOT_FOUND", "分集文件尚未生成");
    return ep;
  }

  // 只读文件服务：支持 Range 与 HEAD，播放器/浏览器可直接拖动进度。
  function holdReader(task) {
    const key = keyFor(task);
    readers.set(key, (readers.get(key) || 0) + 1);
    return () => {
      const left = readers.get(key) - 1;
      if (left > 0) readers.set(key, left);
      else readers.delete(key);
    };
  }

  async function serveFile(req, res, id, index, variant) {
    const task = get(id);
    if (index === "merged" && task.merged.status !== "done") throw fail("NOT_FOUND", task.merged.status === "skipped" ? "分集编码不一致，未合并长视频" : "合并文件不存在");
    if (mutating.has(keyFor(task))) throw fail("BUSY", "媒体库正在整理该剧");
    const record = fileRecord(task, index);
    if (path.basename(record.file) !== record.file) throw fail("NOT_FOUND", "文件不存在");
    const file = path.join(task.dir, record.file);
    if (variant) {
      const release = holdReader(task);
      try {
        return await serveVariant(req,res,dataRoot,file,variant,stat=>
          tasks.get(task.id)===task && !mutating.has(keyFor(task)) && record.status==="done" &&
          record.file && path.join(task.dir,record.file)===file && matchesFile(stat,record));
      } finally { release(); }
    }
    // 列表刷新和实际点击之间，文件可能被移走或被同名文件替换。校验与读取共用已打开的文件。
    let handle, total;
    try {
      await checkPath(dataRoot, task.dir);
      handle = await fsp.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      const stat = await handle.stat();
      if (!matchesFile(stat, record) || !stat.size) throw fail("NOT_FOUND", "文件已变更");
      total = stat.size;
    } catch {
      if (handle) await handle.close();
      throw fail("NOT_FOUND", "文件不存在或已变更");
    }
    const range = byteRange(req.headers.range, total);
    const headers = {
      "content-type": "video/mp4",
      "accept-ranges": "bytes",
      "cache-control": "private, max-age=0, no-transform",
      "x-content-type-options": "nosniff",
    };
    const name = path.basename(file);
    headers["content-disposition"] = "inline; filename*=UTF-8''" + encodeURIComponent(name);
    if (!range) {
      await handle.close();
      res.writeHead(416, Object.assign({}, headers, { "content-range": "bytes */" + total }));
      res.end();
      return;
    }
    const [start, end] = range;
    headers["content-range"] = "bytes " + start + "-" + end + "/" + total;
    headers["content-length"] = String(end - start + 1);
    res.writeHead(req.headers.range ? 206 : 200, headers);
    if (req.method === "HEAD" || res.destroyed) {
      await handle.close();
      res.end();
      return;
    }
    const key = keyFor(task);
    if (mutating.has(key) || tasks.get(task.id) !== task || record.status !== "done" || !record.file) {
      await handle.close();
      res.destroy();
      return;
    }
    const stream = handle.createReadStream({ start, end });
    stream.once("close", holdReader(task));
    stream.on("error", () => res.destroy());
    res.on("close", () => stream.destroy());
    stream.pipe(res);
  }

  // 仅显式管理请求支持单季预览、确认revision后执行；不会自动盘点/抓取全库。
  const migrationPlans=new Map();
  let migrationBusy=false,migrationInFlight=null,migrationExternalBusy=()=>false;
  function migrationKey(source,id){
    if(source!=="hongguo"||typeof id!=="string"||!(/^[1-9]\d{9,29}$/.test(id)))
      throw fail("BAD_INPUT","请选择明确的红果剧目");
    return seriesKeyOf(source,id);
  }
  function migrationOwners(owners,registered=false){
    const t=owners[0];
    return owners.length===1&&t?.status==="done"&&
      (registered||(t.archiveRecord?.complete===false&&t.archiveRecord.lastVerifiedAt===0&&!Object.hasOwn(t,"archiveList")))&&
      (!t.mediaStatus||t.mediaStatus.state==="complete")&&
      !protectedSeries(t)&&!policy.checking?.(t.source,t.seriesId)&&
      !t.partialOrderHandoff&&!pendingOrder.has(keyFor(t))&&!migrationExternalBusy(t.source,t.seriesId)&&
      ![...tasks.values()].some(o=>o!==t&&(o.dir===t.dir||o.archiveRecord?.path===t.archiveRecord?.path));
  }
  function cancelLegacyMigration(source,id,revision){
    const key=migrationKey(source,id),plan=migrationPlans.get(key);
    if(migrationBusy)throw fail("BUSY","迁移正在核验或提交，不可中途取消");
    if(!plan||plan.revision!==revision)throw fail("BAD_INPUT","迁移预览不存在或已失效");
    migrationPlans.delete(key);return {status:"canceled"};
  }
  // running集合包含run_finish尚在收尾的任务；额外检查异常/合并状态与句柄，
  // 不能在已有写视频/合并的任务仍可发表文件时开启可能冻结全局索引的事务。
  function migrationQueueIdle(){
    return running.size===0&&![...tasks.values()].some(t=>t.status==="running"||t.status==="merging"||
      t.merged?.status==="running"||t._runToken||t._runDone||t._proc||t._procExit);
  }
  // 独立版本只追加文件，管理请求按季串行，不能与分集改名、订阅维护或读者并发。
  async function archiveRequestV2(source,id,revision,proof){
    const key=migrationKey(source,id),applying=revision!==undefined;
    if(migrationBusy||migration.frozen)throw fail("BUSY","档案迁移正在核验或等待处理");
    migrationBusy=true;
    if(applying){migrationDispatchHeld=true;migrationInFlight=key;}
    try{
      await load();
      const preview=migrationPlans.get(key);
      if(applying){
        if(!preview?.v2||preview.revision!==revision||Date.now()>preview.until)
          throw fail("BAD_INPUT","迁移预览不存在或已失效，请重新核对");
        migrationPlans.delete(key);proof=preview.proof;
      }
      const resolving=migration.v2.pending(source,id);
      if(applying&&resolving!==preview.resolving)throw fail("BAD_INPUT","事务已变化，请重新核对");
      const targets=()=>[...tasks.values()].filter(t=>keyFor(t)===key);
      const current=targets();
      if(!resolving&&current.some(t=>Object.hasOwn(t,"archiveList"))&&!migration.blocked(current))
        return {status:"skipped",reason:"already-migrated"};
      if(!migrationOwners(current,resolving))return {status:"skipped",reason:"local-not-eligible"};
      if(!resolving&&migration.blocked(current)&&!proof)throw fail("PROTECTED","已有待核事务，需要独立原件证明");
      if(!migrationQueueIdle())return {status:"skipped",reason:"downloads-busy"};
      let detail;
      if(!resolving){
        try{detail=await catalog.legacyMigrationDetail(source,id);}catch{}
        if(!detail)return {status:"skipped",reason:"source-not-verified"};
      }
      return await withSeriesLock(key,()=>withSeriesLock("library",async()=>{
        const related=targets(),owner=related[0];
        const guard=(registered=false)=>loaded&&!migration.frozen&&(!applying||migrationDispatchHeld)&&
          migrationQueueIdle()&&!readers.has(key)&&!related.some(reserved)&&migrationOwners(related,registered)&&
          tasks.get(owner.id)===owner&&targets().length===1&&!owner.episodes.some(e=>excluded(owner,e.epId));
        if(!guard(resolving)||await hasOrderRecovery(related))throw fail("PROTECTED","播放、队列或分集顺序待核");
        mutating.add(key);
        try{
          let result,media;
          if(resolving){
            if(proof)throw fail("PROTECTED","请单独核对本次中断");
            result=await withIndexReadBarrier(()=>migration.v2.resolve(owner,()=>guard(true),revision));
          }else{
            const preparedOriginal=await migration.v2.authorize(owner,proof);
            const plan=await planLegacyRosterMigration({root:dataRoot,owners:related,detail,settings:library,
              excluded:policy.excluded,preparedOriginal});
            if(!plan||plan.rejected)return {status:"skipped",reason:"proof-mismatch",stage:plan?.stage||"local-inspection-error"};
            if(applying){
              if(plan.revision!==revision)throw fail("BAD_INPUT","档案或官方目录已变化，请重新预览");
              return await migration.v2.apply(plan,proof,preview.media,(rollback,critical)=>persistApi("offline",rollback,critical),guard);
            }
            media=await migration.v2.evidence(owner);
            result={status:"ready",revision:plan.revision,rows:plan.roster.rows.length,total:plan.roster.total,
              complete:plan.complete,completionEvidence:plan.roster.completionEvidence};
          }
          if(!applying)migrationPlans.set(key,{v2:true,media,revision:result.revision,until:Date.now()+600000,resolving,
            proof:proof?structuredClone(proof):undefined});
          return result;
        }finally{mutating.delete(key);}
      }));
    }finally{
      migrationBusy=false;
      if(applying){migrationDispatchHeld=false;migrationInFlight=null;pump();}
    }
  }

  async function migrationRequest(source,id,revision){
    if(migrationMode==="v2")return archiveRequestV2(source,id,revision);
    if(source!=="hongguo")return {status:"skipped",reason:"unsupported-source"};
    const key=migrationKey(source,id);
    if(migrationBusy)throw fail("BUSY","已有档案迁移正在处理");
    migrationBusy=true;
    // 在第一个await之前阻断任何新派发；不改变原队列、不终止在途任务。
    const applying=revision!==undefined;
    if(applying)migrationDispatchHeld=true;
    try{
      await load();
      const owners=[...tasks.values()].filter(t=>keyFor(t)===key);
      if(owners.some(t=>Object.hasOwn(t,"archiveList"))&&!migration.blocked(owners))
        return {status:"skipped",reason:"already-migrated"};
      if(!migrationOwners(owners)||migration.blocked(owners)||typeof catalog.legacyMigrationDetail!=="function")
        return {status:"skipped",reason:"local-not-eligible"};
      const preview=migrationPlans.get(key);
      if(revision!==undefined&&(!preview||preview.revision!==revision||Date.now()>preview.until))
        throw fail("BAD_INPUT","迁移预览不存在或已失效，请重新核对");
      if(applying&&!migrationQueueIdle())return {status:"skipped",reason:"downloads-busy"};
      if(applying){migrationPlans.delete(key);migrationInFlight=key;}
      let detail;
      try{detail=await catalog.legacyMigrationDetail(source,id);}catch{return {status:"skipped",reason:"source-not-verified"};}
      if(!detail)return {status:"skipped",reason:"source-not-verified"};
      return await withOfflineLock(source,id,async ({tasks:related,save})=>{
        if(!migrationOwners(related))return {status:"skipped",reason:"local-changed"};
        if(applying&&!migrationQueueIdle())return {status:"skipped",reason:"downloads-busy"};
        let plan;
        try{plan=await planLegacyRosterMigration({root:dataRoot,owners:related,detail,settings:library,excluded:policy.excluded});}
        catch{return {status:"skipped",reason:"proof-mismatch",stage:"local-inspection-error"};}
        if(!plan||plan.rejected)return {status:"skipped",reason:"proof-mismatch",stage:plan?.stage||"local-inspection-error"};
        if(revision===undefined){
          // 用户确认可以超过30秒；apply重新取得鲜活证明，并比较不含检查时间的语义摘要。
          migrationPlans.set(key,{revision:plan.revision,until:Date.now()+10*60000});
          return {status:"ready",revision:plan.revision,rows:plan.roster.rows.length,total:plan.roster.total,complete:plan.complete,completionEvidence:plan.roster.completionEvidence};
        }
        if(plan.revision!==revision)throw fail("BAD_INPUT","来源或原档案已变化，请重新预览");
        return migration.apply(plan,save,(registered)=>migrationDispatchHeld&&migrationQueueIdle()&&migrationOwners(related,registered)&&
          !related.some(t=>t.episodes.some(e=>excluded(t,e.epId))));
      },{skipClean:true});
    }finally{
      migrationBusy=false;migrationInFlight=null;
      if(applying){migrationDispatchHeld=false;pump();} // 未知持久提交仍由frozen阻断。
    }
  }

  // 仅已登记的未发表workspace旧态；不借用普通withOfflineLock绕过pending。
  // 该窄入口仅把已证实的中央事务收尾，季/文件/任务/订阅均不写。
  async function recoverUnpublishedMigration(source,id,revision){
    const key=migrationKey(source,id);
    if(typeof revision!=="string"||!(/^[a-f0-9]{64}$/.test(revision)))throw fail("BAD_INPUT","恢复诊断编号无效");
    if(migrationBusy)throw fail("BUSY","已有档案迁移正在处理");
    if(!loaded||migration.frozen)throw fail("PROTECTED","索引状态尚待核对");
    migrationBusy=true;migrationDispatchHeld=true;migrationInFlight=key;
    try{
      if(!migrationQueueIdle())return {status:"skipped",reason:"downloads-busy"};
      return await withSeriesLock(key,()=>withSeriesLock("library",async()=>{
        const related=[...tasks.values()].filter(t=>keyFor(t)===key);
        const eligible=expected=>{
          const owner=related[0];
          return loaded&&!migration.frozen&&migrationDispatchHeld&&migrationQueueIdle()&&
            !readers.has(key)&&migrationOwners(related)&&tasks.get(owner.id)===owner&&
            [...tasks.values()].filter(t=>keyFor(t)===key).length===1&&
            !related.some(t=>t.episodes.some(e=>excluded(t,e.epId)))&&
            (!expected||(owner.id===expected.id&&legacyTaskFingerprint(owner)===legacyTaskFingerprint(expected)&&
              JSON.stringify(owner.archiveRecord)===JSON.stringify(expected.archiveRecord)&&!Object.hasOwn(owner,"archiveList")));
        };
        if(!eligible())throw fail("PROTECTED","本季当前状态需要重新核对");
        mutating.add(key);
        try{
          return await withIndexReadBarrier(()=>migration.recoverUnpublished(source,id,revision,
            expected=>indexReadBarrier&&!saveLoopRunning&&eligible(expected)));
        }finally{mutating.delete(key);}
      }));
    }finally{migrationBusy=false;migrationDispatchHeld=false;migrationInFlight=null;pump();}
  }

  function noticeMembers(id){
    const anchor=tasks.get(id);
    if(!loaded||migration.frozen||taskEvents.unavailable||!anchor||anchor.hidden||
      anchor.recovered||anchor.mergeOnly||anchor.source==='archive')return;
    const key=keyFor(anchor);
    const related=[...tasks.values()].filter(t=>keyFor(t)===key);
    const members=taskGroups(related.filter(t=>!t.mergeOnly)).find(group=>group.includes(anchor));
    if(!members||migration.blocked(members))return;
    return {anchor,key,members,busy:mutating.has(key)||related.some(reserved)||pendingOrder.has(key)};
  }

  // 点击旧待办时重新核对原提交和当前归属。视频和资料各自的后续回执互不替代。
  function noticeAttention(e){
    const group=noticeMembers(e?.taskId);
    if(!group||group.busy||!taskEvents.matches(group.members))return false;
    const {anchor:t,members}=group;
    if(t.source!==e.source||t.seriesId!==e.seriesId||t.library?.season!==e.season||
       t.library?.groupId!==e.groupId||!['metadata','episodes'].includes(e.reason))return false;
    const kind=e.reason==='metadata'?'metadata':'result';
    const last=taskEvents.timeline([t]).findLast(v=>v.taskId===t.id&&v.kind===kind);
    if(!last||last.version!==e.sequence||!last.version)return false;
    const done=new Set();
    for(const owner of members)for(const ep of owner.episodes){
      if(ep.status==='done'&&!ep.superseded&&!excluded(owner,ep.epId)&&
          (ep.file&&ep.bytes>0||ep.inMerged&&owner.merged?.status==='done'&&owner.merged.file))
        done.add(ep.epId);
    }
    if(kind==='metadata')return last.state==='failed'&&!!done.size&&t.status==='done'&&
      t.mediaStatus?.state==='failed'&&!t.mediaStatus.manual&&t.mediaStatus.attempts>=3&&!!t.mediaStatus.missing?.length;
    return ['partial','failed'].includes(last.state)&&t.episodes.some(ep=>ep.status==='failed'&&
      ep.epId&&!ep.provisional&&!excluded(t,ep.epId)&&!done.has(ep.epId));
  }

  // 允许站点报告故障。确认状态不明时，停止派发且拒绝覆盖本地记录。
  const ready = load().catch((error) => {
    log(JSON.stringify({ event: "downloads_load_failed", message: String((error && error.message) || error).slice(0, 200) }));
  });

  return {
    ready,
    // 日备读取已落盘的索引，不取消下载。新提交继续排在原保存队列，资料复制在锁外进行。
    backupWindow:fn=>withSeriesLock('library',()=>withIndexReadBarrier(async()=>{
      if(!loaded||migration.frozen||migrationBusy||closing)throw fail('BUSY','当前状态不允许备份');
      return fn();
    })),
    maintenanceIdle:()=>loaded&&!closing&&!spaceScan&&!storageError&&!migrationBusy&&!migration.frozen&&!migration.pendingCount&&
      migrationQueueIdle()&&!readers.size&&!mutating.size&&!media.busy()&&![...tasks.values()].some(t=>t.status==='queued'),
    migrationStatus:()=>({pending:migration.pendingCount,frozen:migration.frozen,...(storageError && {storageError})}),
    archiveProtection:(source,id)=>migration.frozen?"frozen":
      migration.blockedKey(source,id)?"pending":undefined,
    // 不等待load()或触发恢复/队列；只检查正在盘上的已登记迁移信息。
    diagnoseLegacyMigration:(source,id)=>migrationBusy?{status:"busy"}:migration.diagnose(source,id),
    recoverUnpublishedMigration,
    migrationBlocked:(source,id)=>migrationInFlight===seriesKeyOf(source,id)||migration.blockedKey(source,id)||
      migration.blocked([...tasks.values()].filter(t=>t.source===source&&t.seriesId===id)),
    setMigrationGuard:fn=>{migrationExternalBusy=typeof fn==="function"?fn:()=>false;},
    previewArchiveV2:(source,id,proof)=>archiveRequestV2(source,id,undefined,proof),
    applyArchiveV2:(source,id,revision)=>archiveRequestV2(source,id,revision),
    previewLegacyMigration:(source,id)=>migrationRequest(source,id),
    applyLegacyMigration:(source,id,revision)=>migrationRequest(source,id,revision),
    cancelLegacyMigration,
    list,
    verifiedTasks, downloadSummary, downloadGroups, taskTimeline,
    // 站内消息只读已提交的时间线。旧库保留零版本，外部回调不能注入回执或重新派发任务。
    noticeOrders:()=>[...pendingOrder].map(key=>[key,orderReceipts.get(key)]),
    noticeAttention,
    noticeReceipts(since,waiting,held=[]) {
      if(!loaded||migration.frozen||taskEvents.unavailable)return null;
      const heldIds=new Set(held.map(([id])=>id)),heldKeys=new Set(held.map(([,k])=>k));
      const changed=[...tasks.values()].filter(t=>!t.mergeOnly&&!t.recovered&&
        (taskEvents.revision(t)>since||waiting.has(t.id)||heldIds.has(t.id)));
      const events=taskEvents.timeline(changed).filter(e=>
        heldKeys.has(e.key)||(e.kind==='result'&&['done','failed','partial','mergeFailed'].includes(e.state)&&
          (e.version>since||waiting.get(e.taskId)===e.version))||
        (e.kind==='metadata'&&e.state==='failed'&&e.version>since));
      // 本次视频完成只结清旧失败；同一提交新产生的资料待办仍然有效。
      events.sort((a,b)=>a.version-b.version||Number(a.kind==='metadata')-Number(b.kind==='metadata'));
      return {version:taskEvents.version,events};
    },
    noticeGroup(id) {
      const group=noticeMembers(id);
      if(!group)return null;
      const {anchor,members,key,busy}=group;
      const revision=taskEvents.version,selected=new Set(members);
      return {tasks:structuredClone(snapshotTasks(t=>selected.has(t))),events:taskEvents.timeline(members),
        busy,gaps:taskEvents.gaps(anchor),expected:taskEvents.expected(anchor),
        excluded:ep=>excluded(anchor,ep.epId),
        current:()=>!migration.frozen&&!mutating.has(key)&&taskEvents.version===revision&&
          members.every(t=>tasks.get(t.id)===t)&&!anchor.hidden&&taskEvents.matches(members)};
    },
    reviewOrder, tryAutoRepairOrder, verifyPartialOrderArchive, orderRecoveryPending, orderStatus, hasPendingOrder:(source,id)=>pendingOrder.has(seriesKeyOf(source,id)),
    get: (id) => publicTask(get(id)),
    create,
    enqueueNewSeason,
    localEpisodes,
    inspectSeries,
    mergeSeries,
    cancel: id => stop(id),
    pause: id => stop(id, true),
    move,
    startQueue() {
      queueReady=true;
      pump();
      // 给升级前保存的队列留出原序恢复窗口。
      scheduleSpaceCheck(180000);
    },
    checkPausedSpace,
    async shutdown() {
      closing=true;
      clearTimeout(spaceTimer);
      if(spaceScan)await spaceScan;
      observeHealth(()=>offHealth?.());
      queueReady=false;
      await Promise.allSettled([...running].map(t=>t._runDone).filter(Boolean));
      if (loaded && !migration.frozen && !migrationBusy) await persistApi("shutdown");
    },
    resume,
    hide: id => setHidden(id, true),
    unhide: id => setHidden(id, false),
    // 详情只复制所选季。列表只在当前同步调用中读取任务摘要，不克隆所有分集的探测数据和档案。
    offlineTasks: include => structuredClone(snapshotTasks(t=>holdsMedia(t)&&(!include||include(t)))),
    contentTimes:taskEvents.content,
    // 换片任务只登记处理进度。文件、分集号及播放地址始终由原任务持有。
    shelfTasks: () => snapshotTasks(holdsMedia),
    taskScope(id){
      const t=tasks.get(id);
      return t&&{source:t.source,seriesId:t.seriesId};
    },
    // 含尚未产出长片、因而有意不进入持久化快照的合并任务。
    setSubscriptionResume:fn=>{subscriptionResume=fn;},
    isSeasonActive:(source,id)=>{
      for(const t of tasks.values())if(t.source===source&&t.seriesId===id&&!t.mergeOnly&&!t.replacement&&
        (t.status==="queued"||!t._pause&&["running","merging"].includes(t.status)))return true;
      return false;
    },
    isPaused:(source,id)=>{
      for(const t of tasks.values())if(t.source===source&&t.seriesId===id&&t.status==='paused')return true;
      return false;
    },
    hasReservedSeason:(source,id)=>{
      const key=seriesKeyOf(source,id);
      for(const task of tasks.values())if(reserved(task)&&keyFor(task)===key)return true;
      return mutating.has(key);
    },
    buildArchive, rebuildLibrary, media, editFields, applyPoster:posters.apply, applyFields:fields.apply,
    checkPoster:posters.check,fillPoster:(source,id,proof,preflight,authority)=>posters.fill(source,id,proof,preflight,()=>{
      authority();
      if(library.poster===false)throw fail("BAD_INPUT","请先启用海报功能");
    }),
    fillPublication:(id,expected)=>fields.fill(id,expected,key=>provider.publication(key)),
    async retryMetadata(id) { await load(); return media.retry(get(id)); },
    localMerge: (s,id) => localMergeDetail(dataRoot,[...tasks.values()].filter(t=>t.source===s&&t.seriesId===id)),
    async servePoster(req,res,id,kind){
      // 复用正在落盘的封面，避免网页与下载器同时向平台取同一份图。
      const task=get(id);
      if(task._preparing)await task._preparing.catch(()=>{});
      if(res.destroyed)return;
      req.checkFamily?.();
      return serveLocalPoster(req,res,dataRoot,get(id),kind);
    },
    // 仅供本站受保护的图片路由使用，不把带签名的原始地址交给任务摘要或日志。
    posterOrigin(id){
      const task=get(id);
      if(task.recovered||task.source==='archive')return null;
      return {source:task.source,seriesId:task.seriesId,cover:task.cover};
    },
    syncArchive: task => archiveCurrent(task),
    validateNfoDirectory, readNfoDetail,
    withOfflineLock,
    replaceEpisodes,
    storageBudget,
    storageStatus:async()=>{await load();return space.status(rootDir,tasks.values());},
    spaceRequirement:space.requirement,
    spaceLocation:space.location,
    spaceAvailable:space.available,
    setOfflinePolicy: hooks => { policy = hooks || {}; taskRevision++; },
    retry,
    remove,
    organize,
    reviewSeasonNumber,
    refreshMetadata,
    serveFile,
    active: runningCount,
    idleForMaintenance:migrationQueueIdle,
    getSettings,
    setSettings: (body, authorization) => withSeriesLock("library", () => setSettings(body,authorization)),
    get rootDir() { return rootDir; },
  };
}
