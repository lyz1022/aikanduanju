// 红果分集校正只按稳定的分集 ID 关联。调用方持有系列和媒体库锁，读写期间排除下载、播放及归档。
import fs from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { checkPath, episodeFile, matchesFile, seasonDir } from "./library.mjs";
import { episodeNumber } from "./episode-gaps.mjs";
import { fail } from "./errors.mjs";

function requireSafe(condition, message) {
  if (!condition) throw fail("PROTECTED", message);
}

async function exists(file) {
  try { await fs.lstat(file); return true; }
  catch (err) { if (err.code === "ENOENT") return false; throw err; }
}

function filename(lib, number, name, prefix = number) {
  const original = String(prefix).padStart(3, "0") + "-" + name + ".mp4";
  const file = episodeFile(lib, number, "", original);
  requireSafe(file === path.basename(file) && !/[\\\x00-\x1f]/.test(file), "分集路径异常");
  return file;
}

function directoryIndex(detail) {
  requireSafe(detail?.source === "hongguo" && detail.id && (detail.provisional ? detail.numberConflict === true : !detail.numberConflict) &&
    Array.isArray(detail.episodes) && detail.episodes.length, "红果目录无法核对，保留现有顺序");
  const numbers = new Set(), index = new Map();
  for (const ep of detail.episodes) {
    const number = episodeNumber(ep), id = String(ep?.id ?? "");
    requireSafe(number && !ep.provisional && !ep.numberConflict &&
      (ep.number == null || ep.number === number) && id.trim() && !["null","undefined"].includes(id) &&
      !index.has(id) && !numbers.has(number), "红果目录缺少有效且唯一的分集标识或编号");
    numbers.add(number);
    index.set(id, { number, name: ep.name });
  }
  return index;
}

function sameInode(a, b) {
  return a.dev === b.dev && a.ino === b.ino;
}

async function prepare(owners, detail, root) {
  const official = directoryIndex(detail);
  const first = owners?.[0], lib = first?.library, dir = first?.dir;
  requireSafe(Array.isArray(owners) && lib && Number.isSafeInteger(lib.season) && lib.season >= 1 && lib.season <= 999 &&
    typeof lib.seriesDir === "string" && typeof lib.seriesName === "string" && lib.seriesName.trim() &&
    typeof lib.standardNames === "boolean" && typeof lib.seasonFolders === "boolean" &&
    lib.seriesDir !== root && (!lib.root || path.dirname(lib.seriesDir) === lib.root) && seasonDir(lib) === dir &&
    path.isAbsolute(root) && (await fs.lstat(root)).isDirectory(), "无法确认分季目录归属");
  await checkPath(root, lib.seriesDir);
  await checkPath(root, dir);
  const folder = await fs.lstat(dir);
  const journal = path.join(dir, ".aikan-reorder-S" + String(lib.season).padStart(2, "0") + ".json");
  requireSafe(!(await exists(journal)), "仍有未清理的校正记录，请先核对恢复清单");
  const files = new Set(), inodes = new Set(), ids = new Set(), tasks = new Set(), destinations = new Set();
  const rows = [], serial = [];
  for (const task of owners) {
    const local = task.library;
    requireSafe(task.id && !tasks.has(task.id) && task.source === detail.source && task.seriesId === String(detail.id) &&
      Array.isArray(task.episodes) && task.dir === dir && local &&
      ["seriesName","seriesDir","season","groupId","standardNames","seasonFolders","root"].every(k => local[k] === lib[k]),
      "下载记录不属于同一作品及分季目录");
    tasks.add(task.id);
    requireSafe(!task.recovered && !task.mergeOnly && !task.merged?.file && task.merged?.status !== "done" &&
      !["queued","running","merging","paused"].includes(task.status), "已合并、恢复索引或活动任务不可校正");
    const indexes = new Set();
    for (const ep of task.episodes) {
      if (ep.status !== "done") continue;
      // 已清理或已替换的记录没有可移动的目录项；绝不能再据此认领同名文件。
      if (ep.file === "" && !ep.inMerged) continue;
      requireSafe(!detail.provisional || ep.provisional, "无法核实来源顺序，保留已有正式集号");
      const reference = official.get(ep.epId);
      requireSafe(reference && !ids.has(ep.epId) && !ep.inMerged && !ep.superseded &&
        Number.isSafeInteger(ep.index) && ep.index >= 0 && !indexes.has(ep.index) &&
        Number.isSafeInteger(ep.number) && ep.number > 0 && ep.number === episodeNumber(ep) &&
        ep.bytes > 0 && Number.isFinite(ep.modified), "本地分集标识重复、缺失或无法与官方目录核对");
      ids.add(ep.epId);
      indexes.add(ep.index);
      // 补集冲突或画质升级可能附带原任务编号。只认可本任务实际生成的后缀。
      const suffix = /-[a-f0-9]{6}$/.exec(task.id)?.[0];
      const valid = [ep.index + 1, ep.number].some(prefix => {
        const name = filename(lib, ep.number, ep.name, prefix);
        return ep.file === name || (suffix && ep.file === name.slice(0, -4) + suffix + ".mp4");
      });
      requireSafe(valid && !files.has(ep.file), "原文件名异常或有多个归属，不能自动改名");
      files.add(ep.file);
      const stat = await fs.lstat(path.join(dir, ep.file)).catch(() => null);
      requireSafe(stat && matchesFile(stat, ep), "视频已丢失、替换或修改，不能校正");
      const inode = stat.dev + ":" + stat.ino;
      requireSafe(!inodes.has(inode), "同一视频对应多个分集，无法核实归属");
      inodes.add(inode);
      const to = reference.number;
      const newFile = ep.number === to ? ep.file : filename(lib, to, reference.name);
      requireSafe(!destinations.has(newFile), "多个分集指向同一目标文件");
      destinations.add(newFile);
      serial.push([task.id, ep.index, ep.epId, ep.number, ep.name, ep.file, !!ep.provisional,
        stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs]);
      if (ep.number !== to || ep.provisional) {
        const change = { id: ep.epId, from: ep.number, to, oldFile: ep.file, newFile };
        rows.push({ ep, change, name: reference.name, stat, before: { ...ep } });
      }
    }
  }
  requireSafe(ids.size, "没有可以核对的已下载分集");
  for (const name of destinations) {
    if (!files.has(name)) requireSafe(!(await exists(path.join(dir, name))), "目标文件已存在，不能覆盖");
  }
  const changes = rows.map(row => row.change);
  const revision = createHash("sha256").update(JSON.stringify([
    detail.id, !!detail.provisional, [...official], dir, folder.dev, folder.ino, lib.groupId, lib.season, serial, changes
  ])).digest("hex");
  const plan = { revision, changes };
  return { plan, rows, dir, journal, folder };
}

export async function planReorder(owners, detail, root) {
  return (await prepare(owners, detail, root)).plan;
}

export async function applyReorder(owners, detail, root, revision, commit) {
  const { plan, rows, dir, journal, folder } = await prepare(owners, detail, root);
  requireSafe(revision === plan.revision && typeof commit === "function", "校正计划已变化，请重新预览并确认");
  if (!rows.length) return plan;
  const moving = rows.filter(r => r.change.oldFile !== r.change.newFile);
  const token = randomUUID();
  for (const [i,row] of moving.entries()) row.tmp = ".aikan-reorder-" + token + "-" + i + ".tmp";

  async function guard() {
    await checkPath(root, dir);
    requireSafe(sameInode(folder, await fs.lstat(dir)), "校正过程中媒体目录发生变化");
  }
  // 暂存链接先于删除旧名落盘，新文件名先于持久化任务记录落盘。
  async function syncFolder() {
    await guard();
    const handle = await fs.open(dir, "r");
    try {
      requireSafe(sameInode(folder, await handle.stat()), "无法核验媒体目录");
      await handle.sync();
    } finally { await handle.close(); }
  }
  async function verify(row, file) {
    const stat = await fs.lstat(path.join(dir, file));
    requireSafe(sameInode(stat, row.stat) && matchesFile(stat, row.before), "校正期间文件发生变化，已停止");
    return stat;
  }
  async function remove(row, file, retained) {
    await guard();
    requireSafe(file !== retained, "不能移除唯一的保留路径");
    // 部分挂载卷的路径属性缓存可能报告过期的 nlink。必须真正打开
    // 两个不同且身份一致的目录项，在句柄上核验，不能只相信单一路径的 nlink。
    requireSafe(Number.isInteger(constants.O_NOFOLLOW), "系统不支持禁止跟随链接打开文件");
    const flags = constants.O_RDONLY | constants.O_NOFOLLOW;
    let removing, keeping;
    try {
      await verify(row, file);
      await verify(row, retained);
      removing = await fs.open(path.join(dir, file), flags);
      keeping = await fs.open(path.join(dir, retained), flags);
      let linked = false;
      for (let attempt=0; attempt<2; attempt++) {
        const [a,b] = await Promise.all([removing.stat(),keeping.stat()]);
        requireSafe(sameInode(a,row.stat) && sameInode(b,row.stat) &&
          matchesFile(a,row.before) && matchesFile(b,row.before), "校正期间保留链接身份变化，已停止");
        if (a.nlink>=2 || b.nlink>=2) { linked=true; break; }
      }
      requireSafe(linked, "视频缺少保留链接，已停止移除目录项");
      // 句柄仍保持打开，再次核对路径，防止此前打开期间目录项被替换。
      await guard();
      await verify(row, file);
      await verify(row, retained);
      await fs.unlink(path.join(dir, file));
    } finally {
      // 删除完成后不能由关句柄异常覆盖结果，否则调用方会漏记已移除的路径。
      await Promise.allSettled([removing?.close(), keeping?.close()]);
    }
  }
  async function link(row, from, to) {
    await guard();
    await verify(row, from);
    await fs.link(path.join(dir, from), path.join(dir, to));
  }

  // 排他写恢复清单。进程意外退出后，保留旧名、目标名及中转文件映射，拒绝继续改动。
  await guard();
  const handle = await fs.open(journal, "wx", 0o600);
  let journalStat;
  const staged = [], detached = [], published = [];
  async function cleanup(record) {
    for (const row of staged) {
      await verify(row, row.change[record]);
      await remove(row, row.tmp, row.change[record]);
    }
    await guard();
    const now = await fs.lstat(journal);
    requireSafe(journalStat && sameInode(journalStat, now) && now.mtimeMs === journalStat.mtimeMs, "恢复清单已变化");
    await fs.unlink(journal);
  }
  try {
    try {
      await handle.writeFile(JSON.stringify({ version: 1, seriesId: detail.id, revision,
        changes: rows.map(r => ({...r.change, tmp:r.tmp, bytes:r.stat.size, modified:r.stat.mtimeMs,
          dev:String(r.stat.dev), ino:String(r.stat.ino)})) }));
      await handle.sync();
    } finally {
      try { journalStat = await handle.stat(); }
      finally { await handle.close(); }
    }

    // 所有旧文件均已排他建立硬链接并校验后，才允许移除任何旧目录项，支持链式和循环换名。
    for (const row of moving) {
      await link(row, row.change.oldFile, row.tmp);
      staged.push(row);
      await verify(row, row.tmp);
    }
    if (moving.length) await syncFolder();
    for (const row of moving) {
      await verify(row, row.tmp);
      await remove(row, row.change.oldFile, row.tmp);
      detached.push(row);
    }
    for (const row of moving) {
      await link(row, row.tmp, row.change.newFile);
      published.push(row);
    }
    if (moving.length) await syncFolder();
    else await guard();
    for (const row of rows) await verify(row, row.change.newFile);
    for (const { ep, change, name } of rows)
      Object.assign(ep, { number: change.to, name, file: change.newFile, provisional:!!detail.provisional });
    await commit();
  } catch (error) {
    // 先还原内存，避免并发快照保存失败的改号。只撤销本次创建且身份未变的目录项。
    for (const { ep, before } of rows) {
      Object.assign(ep, before);
      if (!Object.hasOwn(before,"provisional")) delete ep.provisional;
    }
    try {
      for (const row of published) {
        await verify(row, row.tmp);
        await remove(row, row.change.newFile, row.tmp);
      }
      for (const row of detached) await link(row, row.tmp, row.change.oldFile);
      if (detached.length) await syncFolder();
      await cleanup("oldFile");
    } catch {
      throw fail("PROTECTED", "校正中断，已保留视频及恢复清单，请核对后再操作");
    }
    throw error;
  }
  // 状态已持久化，清理失败不可反向撤销已提交的操作。
  try { await cleanup("newFile"); } catch { return { ...plan, recoveryPending:true }; }
  return plan;
}
