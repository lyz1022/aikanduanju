import fs from "node:fs/promises";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { fail } from "./errors.mjs";

export const defaults = Object.freeze({
  groupSeries: true, seasonFolders: true, standardNames: true, poster: true, fanart: true, nfo: true,
  detectSeasons: true, autoDownloadSeasons: false, autoRepairOrder: false, crossSource: false, merge: false, keepEpisodes: true,
});

export function librarySettings(input = {}, prev = defaults) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw fail("BAD_INPUT", "媒体库设置无效");
  const next = { ...prev };
  for (const key of Object.keys(defaults)) {
    if (!Object.hasOwn(input, key)) continue;
    if (typeof input[key] !== "boolean") throw fail("BAD_INPUT", "媒体库设置应为开关");
    next[key] = input[key];
  }
  return next;
}

const badChars = /[\u0000-\u001f<>:"/\\|?*\u007f]/g;
const group = (...parts) => createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 32);
const validSeason = n => Number.isInteger(n) && n >= 1 && n <= 999;
const pad = n => String(n).padStart(2, "0");
function clean(value) {
  return Array.from(String(value || "").replace(badChars, " ").replace(/\s+/g, " ").trim()).slice(0, 50).join("").replace(/[. ]+$/, "") || "未命名";
}

// 只有末尾明确的「第 N 季」或 Snn 才作为候选，续作数字、相似剧名不建立关联。
export function seasonTag(value) {
  const title = String(value || "").trim();
  const m = /^(.+?)[\s·_-]*[（(【\[]?(?:第\s*(\d{1,3}|[一二三四五六七八九]|[一二三四五六七八九]?十[一二三四五六七八九]?)\s*季|S(\d{1,3}))[）)】\]]?$/i.exec(title);
  if (!m) return { title };
  const digits = "〇一二三四五六七八九";
  const raw = m[2] || m[3];
  const [tens, units] = raw.split("十");
  const n = /^\d+$/.test(raw) ? Number(raw) : units === undefined ? digits.indexOf(raw)
    : (tens ? digits.indexOf(tens) : 1) * 10 + (units ? digits.indexOf(units) : 0);
  return validSeason(n) ? { title: m[1].trim(), season: n } : { title };
}

export function suggestSeries(detail) {
  const { source, id, collectionId } = detail;
  const rows = Array.isArray(detail.seasons) ? detail.seasons.filter(r => r?.id && validSeason(Number(r.season))) : [];
  const validTable = new Set(rows.map(r => String(r.id))).size === rows.length &&
    new Set(rows.map(r => Number(r.season))).size === rows.length;
  const official = validTable && rows.find(r => String(r.id) === String(id));
  const first = official && rows.reduce((a, b) => +a.season <= +b.season ? a : b);
  const season = Number(official?.season || detail.season);
  const parsed = seasonTag(detail.title);
  const verified = validSeason(season);
  const seriesName = clean(seasonTag(first?.title).title || parsed.title || id);
  // 完整季表的首季与此前单独下载的第一季使用同一 key。没有关联信息时严格按来源与作品 ID 隔离。
  const groupId = verified && collectionId ? group("collection", source, String(collectionId))
    : group("work", source, String(first?.id || id));
  return { seriesName, groupId, season: verified ? season : parsed.season || 1,
    candidate: !verified && Boolean(parsed.season) };
}

export async function checkPath(root, dir) {
  if (!path.isAbsolute(dir) || path.resolve(dir) !== dir) throw fail("BAD_INPUT", "目录无效");
  const rel = path.relative(root, dir);
  if (path.isAbsolute(rel) || rel.split(path.sep).includes("..")) throw fail("BAD_INPUT", "目标不在媒体目录下");
  let current = root;
  for (const part of rel.split(path.sep)) {
    current = path.join(current, part);
    try {
      if (!(await fs.lstat(current)).isDirectory()) throw fail("BAD_INPUT", "媒体目录不可为符号链接或文件");
    } catch (err) { if (err.code !== "ENOENT") throw err; }
  }
}

async function exists(file) {
  try { await fs.lstat(file); return true; }
  catch (e) { if (e.code === "ENOENT") return false; throw e; }
}

export function seasonDir(lib) {
  return lib.seasonFolders ? path.join(lib.seriesDir, "Season " + pad(lib.season)) : lib.seriesDir;
}

export async function planSeries(detail, options, tasks, root, settings, suffix = "") {
  const input = options ?? {};
  if (typeof input !== "object" || Array.isArray(input) ||
      (input.seriesName !== undefined && typeof input.seriesName !== "string") ||
      (input.groupId !== undefined && typeof input.groupId !== "string") ||
      (input.split !== undefined && typeof input.split !== "boolean")) throw fail("BAD_INPUT", "归档参数无效");
  const { source, id } = detail;
  const hint = suggestSeries(detail);
  const same = tasks.find(t => t.source === source && t.seriesId === String(id));
  if (same) return same.library || null; // 老任务继续使用原有路径和命名。
  const season = input.season === undefined ? hint.season : Number(input.season);
  if (!validSeason(season)) throw fail("BAD_INPUT", "季度须为 1 至 999 的整数");
  const explicit = input.seriesName !== undefined;
  const seriesName = explicit ? String(input.seriesName).trim() : hint.seriesName;
  if (!seriesName || seriesName !== clean(seriesName) || /[. ]$/.test(seriesName) || /^\.+$/.test(seriesName))
    throw fail("BAD_INPUT", "系列名称最多 50 字，不可包含路径分隔符或特殊字符");
  const split = input.split === true;
  const members = tasks.filter(t => t.library);
  const existing = members.find(t => t.library.groupId === input.groupId);
  if (!split && input.groupId && !existing && input.groupId !== hint.groupId) throw fail("BAD_INPUT", "所选系列已不存在，请刷新");
  let groupId = split ? randomUUID() : existing?.library.groupId || (settings.groupSeries ? hint.groupId : group("work", source, String(id)));
  let target = members.find(t => t.library.groupId === groupId);
  const confirmed = Boolean(!hint.candidate && (validSeason(Number(detail.season)) ||
    (Array.isArray(detail.seasons) && detail.seasons.some(r => r && String(r.id) === String(id) && validSeason(Number(r.season))))));
  if (!target && !split && settings.groupSeries && settings.crossSource && confirmed) {
    const matches = members.filter(t => t.source !== source && t.library.confirmed && t.library.seriesName === seriesName);
    if (new Set(matches.map(t => t.library.groupId)).size === 1) {
      groupId = matches[0].library.groupId;
      target = matches[0];
    }
  }
  if (members.some(t => t.library.groupId === groupId && t.library.season === season)) {
    throw fail("BAD_INPUT", "目标季已归档其他作品，请选择空闲季号或独立存放");
  }
  const lib = { root, seriesName, groupId, season, confirmed, seasonFolders: settings.seasonFolders, standardNames: settings.standardNames };
  if (target) {
    lib.root = target.library.root;
    lib.seriesName = target.library.seriesName;
    lib.seriesDir = target.library.seriesDir;
    lib.seasonFolders = target.library.seasonFolders;
  } else {
    const base = path.join(root, seriesName + suffix);
    let dir = base, n = 2;
    while (tasks.some(t => (t.library?.seriesDir || t.dir) === dir) || await exists(dir)) dir = base + "-" + n++;
    lib.seriesDir = dir;
  }
  return lib;
}

export function episodeNumbers(detail) {
  // 缺集时可用列表下标并非集号，仅在所有标签都是明确且唯一的集号时采用它们。
  const numbers = detail.episodes.map(ep => Number(/^(?:第\s*(\d+)\s*集|E(\d+))$/i.exec(ep.name || "")?.slice(1).find(Boolean)));
  return numbers.every(n => Number.isSafeInteger(n) && n > 0) && new Set(numbers).size === numbers.length ? numbers : numbers.map((_, index) => index + 1);
}

export function episodeFile(lib, number, variant, original) {
  if (!lib) return original;
  if (!lib.standardNames) return lib.seasonFolders ? original : "S" + pad(lib.season) + "-" + original;
  let stem = lib.seriesName;
  while (Buffer.byteLength(stem) > 164) stem = Array.from(stem).slice(0, -1).join("");
  return stem + " - S" + pad(lib.season) + "E" + pad(number) + variant + ".mp4";
}

export function mergedFile(lib, title) {
  if (!lib) return title + ".mp4";
  return lib.seriesName + (lib.seasonFolders ? "" : " - S" + pad(lib.season)) + ".mp4";
}

// 再次核对文件身份，避免与下载时同名、同大小的替换文件被误删。
export function matchesFile(stat, record) {
  return stat.isFile() && stat.size === record.bytes &&
    (record.modified === undefined || record.modified === stat.mtimeMs);
}

// 不对共享路径做“先检查、后直接 unlink”。原子移入同卷独占目录后再次核验；
// 若在 rename 前一刻被替换，排他恢复，不覆盖第三方新建的同名文件。
async function retireLink(root,file,expected,keep) {
  const dir=path.dirname(file);
  await checkPath(root,dir);
  const stat=p=>fs.lstat(p,{bigint:true});
  const same=s=>s.isFile() && s.dev===expected.dev && s.ino===expected.ino &&
    s.size===expected.size && s.mtimeNs===expected.mtimeNs;
  const retained=async()=>!keep || (await stat(keep).then(s=>same(s)&&s.nlink>=2n,()=>false));
  if (!same(await stat(file)) || !await retained()) return false;
  const folder=await fs.mkdtemp(path.join(dir,".aikan-retire-"));
  const held=path.join(folder,"item");
  try {
    await fs.rename(file,held);
    if (!same(await stat(held)) || !await retained()) {
      await fs.link(held,file);
      // 身份异常时保留隔离副本，不再自动删除。
      return false;
    }
    await fs.unlink(held);
    return true;
  } finally {
    await fs.rmdir(folder).catch(()=>{});
  }
}

// 先用同卷硬链接排他创建新文件，持久化新路径成功后才移除旧文件。目标存在或跨卷均安全拒绝。
export async function moveSeason(tasks, all, lib, root, commit) {
  const dir = seasonDir(lib);
  await checkPath(root, dir);
  for (const t of tasks) await checkPath(root, t.dir);
  const created = new Map(), moved = new Map();
  async function remember(file,record) {
    const st=await fs.lstat(file,{bigint:true});
    const current=await fs.lstat(file);
    if(!st.isFile() || Number(st.dev)!==current.dev || Number(st.ino)!==current.ino ||
        Number(st.size)!==current.size || !matchesFile(current,record))
      throw fail("BAD_INPUT","整理时原文件已变更");
    return st;
  }
  const prev = tasks.map(t => ({ dir: t.dir, library: t.library, episodes: t.episodes, merged: t.merged, metadata: t.metadata }));
  const transfers = [];
  const oldGroup = prev[0].library?.seriesDir;
  const remaining = oldGroup && all.find(t => !tasks.includes(t) && t.library?.seriesDir === oldGroup);
  await fs.mkdir(dir, { recursive: true });
  async function stage(from, to, record) {
    if (from === to || moved.get(from)?.to === to) return;
    const stat = await fs.lstat(from);
    if (!matchesFile(stat, record)) throw fail("BAD_INPUT", "文件已经丢失或变更，无法整理");
    if (await exists(to)) throw fail("BAD_INPUT", "目标已有同名文件，未覆盖");
    const stamp=await remember(from,record);
    await fs.link(from, to);
    moved.set(from, {stamp,to});
    created.set(to, {stamp,from});
    const result=await fs.lstat(to,{bigint:true});
    if (result.dev!==stamp.dev || result.ino!==stamp.ino) throw fail("BAD_INPUT","整理时文件被替换");
  }
  try {
    const updates = [];
    for (const t of tasks) {
      if ([...t.episodes, t.merged].some(e => e?.file && path.basename(e.file) !== e.file))
        throw fail("BAD_INPUT", "文件名无效，无法整理");
      const episodes = [];
      for (const ep of t.episodes) {
        const variant = ep.epId?.match(/^linked:[\w-]+:\d+:([a-f0-9]{20})$/);
        const file = episodeFile(lib, ep.number || ep.index + 1, variant ? "-" + variant[1] : "", ep.file);
        if (ep.status === "done" && ep.file) await stage(path.join(t.dir, ep.file), path.join(dir, file), ep);
        episodes.push({ ...ep, file: ep.file ? file : "" });
      }
      const merged = { ...t.merged };
      if (merged.file) {
        merged.file = mergedFile(lib, t.title);
        await stage(path.join(t.dir, t.merged.file), path.join(dir, merged.file), t.merged);
      }
      const metadata = [];
      for (const m of t.metadata || []) {
        const name = path.basename(m.path);
        const parent = path.dirname(m.path);
        if (![t.dir, oldGroup].includes(parent)) throw fail("BAD_INPUT", "附属文件路径异常");
        const numbered = /^season\d+-poster\.jpg$/.test(name);
        const nested = parent !== oldGroup;
        const seasonFile = nested || numbered;
        const dst = path.join(nested ? dir : lib.seriesDir, numbered ? "season" + pad(lib.season) + "-poster.jpg" : name);
        // 季目录改为平铺时，只保留系列目录内的标准季海报。季号变化后的 NFO 在提交后按新季号生成。
        if (nested && (!lib.seasonFolders || (name === "season.nfo" && t.library.season !== lib.season))) {
          if (matchesFile(await fs.lstat(m.path), m)) moved.set(m.path,{stamp:await remember(m.path,m)});
          continue;
        }
        if (!seasonFile && oldGroup !== lib.seriesDir) {
          if (remaining) {
            transfers.push(m);
            continue;
          }
          if (await exists(dst) || (name === "tvshow.nfo" && t.library?.seriesName !== lib.seriesName)) {
            const stat = await fs.lstat(m.path);
            if (matchesFile(stat, m)) moved.set(m.path,{stamp:await remember(m.path,m)});
            continue;
          }
        }
        await stage(m.path, dst, m);
        metadata.push({ ...m, path: dst });
      }
      updates.push({ dir, library: lib, episodes, merged, metadata });
    }
    // 从多季系列拆出时，原总海报归原系列所有。新系列直接复用本季已核验的海报，
    // 不依赖可能已经过期的上游临时图片地址，也不修改用户自己的总海报。
    if (oldGroup && oldGroup !== lib.seriesDir && !all.some(t => t.library?.seriesDir === lib.seriesDir)) {
      const cover = path.join(lib.seriesDir, "poster.jpg");
      const seasonCover = path.join(dir, "season" + pad(lib.season) + "-poster.jpg");
      const saved = updates.flatMap(u => u.metadata).find(m => m.path === seasonCover);
      if (saved && !await exists(cover) && matchesFile(await fs.lstat(seasonCover), saved)) {
        await fs.copyFile(seasonCover, cover, fs.constants.COPYFILE_EXCL);
        created.set(cover,{stamp:await fs.lstat(cover,{bigint:true})});
        const stat = await fs.lstat(cover);
        updates[0].metadata.push({ path: cover, bytes: stat.size, modified: stat.mtimeMs });
      }
    }
    tasks.forEach((t, i) => Object.assign(t, updates[i]));
    if (transfers.length) remaining.metadata = [...(remaining.metadata || []), ...transfers];
    await commit();
  } catch (error) {
    if (transfers.length) remaining.metadata = (remaining.metadata || []).filter(m => !transfers.includes(m));
    tasks.forEach((t, i) => Object.assign(t, prev[i]));
    for (const [file,{stamp,from}] of created) await retireLink(root,file,stamp,from).catch(()=>false);
    if (dir !== prev[0].dir) await removeEmpty({dir, library:lib});
    throw error;
  }
  let retained=0;
  for (const [old,{stamp,to}] of moved) {
    if (!transfers.some(m => m.path === old) && !await retireLink(root,old,stamp,to).catch(()=>false)) retained++;
  }
  if (dir !== prev[0].dir) await removeEmpty(prev[0]);
  return retained;
}

export async function removeEmpty(task) {
  await fs.rmdir(task.dir).catch(() => {});
  if (task.library?.seriesDir && task.library.seriesDir !== task.dir) await fs.rmdir(task.library.seriesDir).catch(() => {});
}
