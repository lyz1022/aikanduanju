import fs from "node:fs/promises";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { fail } from "./errors.mjs";
import { statIdentityRepresentation } from "./stat-identity.mjs";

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
// 清空后只改变逻辑归属。原目录、分季 JSON 和其他文件继续使用原来的物理身份。
export const detachedGroup = (source,id,from) => group("detached", source, String(id), from);
export function archiveGroup(task) {
  const {groupId,detachedFrom} = task.library;
  if (!detachedFrom) return groupId;
  if (typeof detachedFrom !== "string" || groupId !== detachedGroup(task.source,task.seriesId,detachedFrom))
    throw fail("PROTECTED","独立归档身份不一致，已保留本地档案");
  return detachedFrom;
}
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

// 仅释放明确清空的独立季。回收账本、播放及其他在途操作由持有库锁的调用方复核。
export function clearedDetached(t) {
  return !!(t.library?.detachedFrom && t.library.seasonFolders && t.seasonFilesRemoved===true &&
    !t.archiveRecord && !t.metadata?.length && !t.recovered && !t.partialOrderHandoff && !t.mergeOnly &&
    !t._runToken && !["queued","running","merging","paused"].includes(t.status) &&
    !t.merged?.file && !["running","done"].includes(t.merged?.status) &&
    t.episodes.every(e=>!e.file && !e.retainedFile && !e.inMerged && !e.publishing && e.status!=="running"));
}

// 整季删除后保留的清理记录仍指向原目录。新季占用前须同时确认旧目录、系列下的编号海报均已撤走。
export async function releasedSeason(tasks,lib) {
  if (!lib?.seasonFolders) return [];
  const dir=seasonDir(lib);
  const previous=tasks.filter(t=>t.library?.detachedFrom && t.library.seriesDir===lib.seriesDir &&
    t.library.season===lib.season);
  if (!previous.length || previous.some(t=>!clearedDetached(t) || t.dir!==dir || archiveGroup(t)!==lib.groupId) ||
      tasks.some(t=>t.dir===dir && !previous.includes(t))) return [];
  await checkPath(lib.root,lib.seriesDir);
  if (await exists(dir) || await exists(path.join(lib.seriesDir,"season"+pad(lib.season)+"-poster.jpg"))) return [];
  return previous;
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
  const existing = members.find(t => !t.library.detachedFrom && t.library.groupId === input.groupId);
  if (!split && input.groupId && !existing && input.groupId !== hint.groupId) throw fail("BAD_INPUT", "所选系列已不存在，请刷新");
  let groupId = split ? randomUUID() : existing?.library.groupId || (settings.groupSeries ? hint.groupId : group("work", source, String(id)));
  let target = members.find(t => !t.library.detachedFrom && t.library.groupId === groupId);
  const confirmed = Boolean(!hint.candidate && (validSeason(Number(detail.season)) ||
    (Array.isArray(detail.seasons) && detail.seasons.some(r => r && String(r.id) === String(id) && validSeason(Number(r.season))))));
  if (!target && !split && settings.groupSeries && settings.crossSource && confirmed) {
    const matches = members.filter(t => t.source !== source && !t.library.detachedFrom && t.library.confirmed && t.library.seriesName === seriesName);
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
  }
  // 取消关联本身不会释放目录。仅当该位置的旧季已全部清空才允许复用。
  const detached = target && members.some(t => t.library.detachedFrom && t.library.seriesDir === lib.seriesDir &&
      (t.library.season === season || !lib.seasonFolders));
  if (!target || (detached && !(await releasedSeason(tasks,lib)).length)) {
    const base = path.join(lib.root, lib.seriesName + suffix);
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

const exactStat=file=>fs.lstat(file,{bigint:true});
const sameFile=(s,expected)=>s.isFile() && s.dev===expected.dev && s.ino===expected.ino &&
  s.size===expected.size && s.mtimeNs===expected.mtimeNs;

// 不对共享路径做“先检查、后直接 unlink”。原子移入同卷独占目录后再次核验；
// 若在 rename 前一刻被替换，排他恢复，不覆盖第三方新建的同名文件。
export async function retireLink(root,file,expected,keep,verifyIsolated) {
  const dir=path.dirname(file);
  await checkPath(root,dir);
  if (keep) await checkPath(root,path.dirname(keep));
  // NAS 的目录项和已打开句柄可能长时间同时缓存旧链接数。仅在已知硬链接操作
  // 与实际计数不符时读取一字节刷新。两端仍须是同一精确文件并重新满足目标计数。
  async function refresh(entry) {
    const h=await fs.open(entry,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
    try {
      const valid=s=>sameFile(s,expected)&&s.mode===expected.mode&&s.uid===expected.uid&&s.gid===expected.gid;
      if(!valid(await h.stat({bigint:true}))||!expected.size)return false;
      if((await h.read(Buffer.alloc(1),0,1,0)).bytesRead!==1)return false;
      return valid(await h.stat({bigint:true}))&&valid(await exactStat(entry));
    }finally{await h.close();}
  }
  async function retained(entry) {
    // NAS 刚建链接时可能仍报告旧计数。仅等待本次 1 → 2 的传播，任一身份变化即停止。
    for (const delay of [0,8,16,32,64,128,256,512,1024]) {
      if (delay) await wait(delay);
      const current=await exactStat(entry);
      if (!sameFile(current,expected)) return false;
      if (!keep) return current.nlink===expected.nlink;
      const other=await exactStat(keep).catch(()=>null);
      if (!other || !sameFile(other,expected)) return false;
      if (current.nlink===expected.nlink+1n && other.nlink===expected.nlink+1n) return true;
      if (expected.nlink!==1n || ![current,other].every(s=>s.nlink===1n || s.nlink===2n)) return false;
      if (!delay&&((current.nlink===1n&&!await refresh(entry))||(other.nlink===1n&&!await refresh(keep))))return false;
    }
    return false;
  }
  if (!await retained(file)) return false;
  const folder=await fs.mkdtemp(path.join(dir,".aikan-retire-"));
  const held=path.join(folder,"item");
  try {
    await fs.rename(file,held);
    if (!await retained(held)) {
      await fs.link(held,file);
      // 身份异常时保留隔离副本，不再自动删除。
      return false;
    }
    // 单链接季资料在隔离后由调用方再验原件属性和完整摘要，失败保留现场。
    if(verifyIsolated)await verifyIsolated(held);
    await fs.unlink(held);
    if(keep){
      const after=await exactStat(keep);
      if(!sameFile(after,expected))return false;
      if(after.nlink!==expected.nlink){
        if(after.nlink!==expected.nlink+1n||!await refresh(keep))return false;
        const final=await exactStat(keep);
        if(!sameFile(final,expected)||final.nlink!==expected.nlink)return false;
      }
    }
    return true;
  } finally {
    await fs.rmdir(folder).catch(()=>{});
  }
}

// 先用同卷硬链接排他创建新文件，持久化新路径成功后才移除旧文件。目标存在或跨卷均安全拒绝。
export async function moveSeason(tasks, all, lib, root, commit, {episodeFiles=[],verifyEpisode,afterCommit,numberPlan}={}) {
  const dir = seasonDir(lib);
  await checkPath(root, dir);
  for (const t of tasks) await checkPath(root, t.dir);
  const created = new Map(), moved = new Map();
  const sidecars=new Map(episodeFiles.map(r=>[r.file,r]));
  const conflict=()=>{throw fail("BAD_INPUT","目标已有同名文件，未覆盖");};
  let retained=0,prepared=0;
  async function remember(file,record) {
    const st=await exactStat(file);
    const current=await fs.lstat(file);
    const changed=()=>{throw fail("BAD_INPUT","整理时原文件已变更");};
    // 普通 Stats 兼容旧登记的毫秒精度，跨时刻、跨路径的身份一律精确比较。
    if(!st.isFile() || statIdentityRepresentation(current.dev,st.dev)==="mismatch" ||
        statIdentityRepresentation(current.ino,st.ino)==="mismatch" || Number(st.size)!==current.size ||
        !matchesFile(current,record) || record.ino!=null && (record.dev!==current.dev || record.ino!==current.ino)) changed();
    if (sidecars.get(file)===record) {
      if (!verifyEpisode || !await verifyEpisode(record)) changed();
    } else if (record.path && record.digest) {
      const h=await fs.open(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
      try {
        if (!sameFile(await h.stat({bigint:true}),st) || st.size>16n*1024n*1024n) changed();
        const data=Buffer.alloc(current.size);
        if ((await h.read(data,0,data.length,0)).bytesRead!==data.length ||
            createHash("sha256").update(data).digest("hex")!==record.digest) changed();
      } finally {await h.close();}
    }
    const after=await exactStat(file);
    if (!sameFile(after,st) || st.ctimeNs!==after.ctimeNs) changed();
    return st;
  }
  const prev = tasks.map(t => ({ dir: t.dir, library: t.library, episodes: t.episodes, merged: t.merged, metadata: t.metadata }));
  const transfers = [];
  const oldGroup = prev[0].library?.seriesDir;
  const remaining = oldGroup && all.find(t => !tasks.includes(t) && t.library?.seriesDir === oldGroup);
  const prefix="aikanduanju-season-"+pad(lib.season);
  const archive=path.join(dir,prefix+".json");
  if (!tasks.some(t=>t.dir===dir && t.archiveRecord?.path===archive) && await exists(archive)) conflict();
  const released=all.some(t=>!tasks.includes(t) && t.library?.detachedFrom && t.dir===dir);
  if (released && !(await releasedSeason(all,lib)).length) conflict();
  let made;
  async function stage(from, to, record) {
    if (moved.get(from)?.to===to) return;
    if (moved.has(from) || from!==to && await exists(to)) conflict();
    const stamp=await remember(from,record);
    numberPlan?.checkStage(from,to,stamp);
    if (from===to) return;
    if(numberPlan && from.endsWith(".nfo")){
      const next=await numberPlan.regenerate(from,to,created);
      moved.set(from,{stamp,regenerated:true});
      return next;
    }
    try { await fs.link(from, to); }
    catch (e) { if(e.code==="EEXIST") conflict(); throw e; }
    moved.set(from, {stamp,to});
    created.set(to, {stamp,from});
    if (!sameFile(await exactStat(to),stamp)) throw fail("BAD_INPUT","整理时文件被替换");
  }
  async function stageEpisode(t,ep,file) {
    const from=path.join(t.dir,ep.file),to=path.join(dir,file);
    await stage(from,to,ep);
    if (from===to || !/\.mp4$/i.test(from)) return;
    const source=from.replace(/\.mp4$/i,".nfo"),destination=to.replace(/\.mp4$/i,".nfo");
    if (await exists(destination)) conflict();
    const row=sidecars.get(source);
    // 已核实的旁挂文件在原季可原样搬移，明确确认改季时才按清单重建 XML。
    if (row && t.library?.seriesName===lib.seriesName && (numberPlan || t.library.season===lib.season))
      await stage(source,destination,row);
    else if (await exists(source)) {
      if(numberPlan)conflict();
      retained++;
    }
    numberPlan?.progress("正在准备新季文件，已完成 "+(++prepared)+" / "+numberPlan.total+" 集");
  }
  try {
    // 已清空的目录必须由本次排他创建，不能在计划和执行之间接管别人新建的目录。
    if(numberPlan)await numberPlan.beforeMove();
    if (released || numberPlan) {
      try { await fs.mkdir(dir); made=dir; }
      catch (e) { if (e.code==="EEXIST") conflict(); throw e; }
    } else made=await fs.mkdir(dir, {recursive:true});
    await checkPath(root,dir);
    if (dir!==prev[0].dir || lib.season!==prev[0].library?.season) {
      const poster="season"+pad(lib.season)+"-poster.jpg";
      const names=await fs.readdir(dir);
      if (names.some(n=>n.startsWith(prefix+".v2-") && /\.json(?:\.committed)?$/.test(n) ||
          lib.seasonFolders && (n===poster || n==="season.nfo" || n==="poster.jpg")) ||
          (oldGroup!==lib.seriesDir || lib.season!==prev[0].library?.season) &&
          await exists(path.join(lib.seriesDir,poster))) conflict();
    }
    const updates = [];
    for (const t of tasks) {
      if ([...t.episodes, t.merged].some(e => e?.file && path.basename(e.file) !== e.file))
        throw fail("BAD_INPUT", "文件名无效，无法整理");
      const episodes = [];
      for (const ep of t.episodes) {
        const variant = ep.epId?.match(/^linked:[\w-]+:\d+:([a-f0-9]{20})$/);
        const file = episodeFile(lib, ep.number || ep.index + 1, variant ? "-" + variant[1] : "", ep.file);
        if (ep.status === "done" && ep.file) await stageEpisode(t,ep,file);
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
        if(numberPlan && nested && name==="season.nfo"){
          metadata.push({...m,...await stage(m.path,dst,m)});
          continue;
        }
        // 季目录改为平铺时，只保留系列目录内的标准季海报。季号变化后的 NFO 在提交后按新季号生成。
        if (nested && (!lib.seasonFolders || (name === "season.nfo" && t.library.season !== lib.season))) {
          if (matchesFile(await fs.lstat(m.path), m)) moved.set(m.path,{stamp:await remember(m.path,m)});
          else retained++;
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
            else retained++;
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
    for (const [file,{stamp,from}] of created) {
      if (!sameFile(await exactStat(file),stamp) || from && !sameFile(await exactStat(from),stamp))
        throw fail("BAD_INPUT","整理时文件被替换");
    }
    tasks.forEach((t, i) => Object.assign(t, updates[i]));
    if (transfers.length) remaining.metadata = [...(remaining.metadata || []), ...transfers];
    await commit();
  } catch (error) {
    // 索引可能已实际发布，回滚新链接会使其指向空目录。保留两侧供恢复核对。
    if (error.indexUncertain) throw error;
    if (transfers.length) remaining.metadata = (remaining.metadata || []).filter(m => !transfers.includes(m));
    tasks.forEach((t, i) => Object.assign(t, prev[i]));
    for (const [file,{stamp,from}] of created) await retireLink(root,file,stamp,from).catch(()=>false);
    if (made) await fs.rmdir(dir).catch(()=>{});
    if (made===lib.seriesDir && dir!==made) await fs.rmdir(made).catch(()=>{});
    throw error;
  }
  // 已提交之后不能将目标文件作为未提交的临时链接撤回。
  if (afterCommit) retained+=await afterCommit();
  // 先核退新旧身份独立的 NFO。撤下视频链接后原季目录在部分挂载上可能换号。
  const retire=numberPlan?[...moved].sort((a,b)=>Number(!!b[1].regenerated)-Number(!!a[1].regenerated)):moved;
  let checked=0;
  for (const [old,{stamp,to,regenerated}] of retire) {
    const verify=regenerated?held=>numberPlan.retireNfo(old,held):undefined;
    if(regenerated && !await numberPlan.retireNfo(old).catch(()=>false))retained++;
    else if (!transfers.some(m => m.path === old) && !await retireLink(root,old,stamp,to,verify).catch(()=>false)) retained++;
    numberPlan?.progress("正在清理已确认的原路径，已检查 "+(++checked)+" / "+moved.size+" 份");
  }
  if (dir !== prev[0].dir) await removeEmpty(prev[0]);
  return retained;
}

export async function removeEmpty(task) {
  await fs.rmdir(task.dir).catch(() => {});
  if (task.library?.seriesDir && task.library.seriesDir !== task.dir) await fs.rmdir(task.library.seriesDir).catch(() => {});
}
