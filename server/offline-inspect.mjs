// 极空间离线库只读检查。根目录来自服务端配置，外部视频只能按扫描索引定位。
import fs from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { checkPath } from "./library.mjs";
import { serveLocalHls } from "./local-hls.mjs";
import { byteRange } from "./stream.mjs";
import { fail } from "./errors.mjs";

const flags = constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW;
const changed = () => fail("NOT_FOUND", "媒体文件不存在或已变更");
const same = (stat, rec) => stat.dev === rec.dev && stat.ino === rec.ino && stat.size === rec.bytes && stat.mtimeMs === rec.mtimeMs;
const record = stat => ({ bytes: stat.size, dev: stat.dev, ino: stat.ino, mtimeMs: stat.mtimeMs });

async function checkDir(root, dir) {
  if (!path.isAbsolute(root) || !(await fs.lstat(root)).isDirectory()) throw fail("BAD_INPUT", "媒体根目录无效");
  await checkPath(root, dir);
}

export async function openRegular(root, file, expected) {
  if (!path.isAbsolute(file) || path.resolve(file) !== file) throw fail("BAD_INPUT", "媒体路径无效");
  await checkDir(root, path.dirname(file));
  const before = await fs.lstat(file);
  if (!before.isFile() || (expected && !same(before, expected))) throw changed();
  const handle = await fs.open(file, flags);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || !same(stat, record(before))) throw changed();
    // Linux 上核对已打开的对象，防止检查父目录与打开文件之间目录被替换。
    if (process.platform === "linux") {
      const approved = path.join(await fs.realpath(root), path.relative(root, file));
      if (await fs.readlink("/proc/self/fd/" + handle.fd) !== approved) throw changed();
    }
    return { handle, stat };
  } catch (err) {
    await handle.close();
    throw err;
  }
}

// 仅读分季文件，不使用整剧 tvshow.nfo 的第一季剧情。忽略外部实体和非文本内容。
export async function readSeasonPlot(root,dir,season) {
  let handle;
  try {
    const file=await openRegular(root,path.join(dir,'season.nfo'));
    handle=file.handle;
    if(file.stat.nlink!==1||file.stat.size>512*1024)return '';
    const buf=Buffer.alloc(file.stat.size);
    const {bytesRead}=await handle.read(buf,0,buf.length,0);
    if(bytesRead!==buf.length)return '';
    const xml=buf.toString('utf8');
    if(/<!DOCTYPE|<!ENTITY/i.test(xml)||!/<season>/i.test(xml))return '';
    const number=/<seasonnumber>\s*(\d+)\s*<\/seasonnumber>/i.exec(xml);
    if(!number||Number(number[1])!==season)return '';
    const plot=/<plot>([^<]+)<\/plot>/i.exec(xml)?.[1]||/<outline>([^<]+)<\/outline>/i.exec(xml)?.[1]||'';
    const entities={amp:'&',lt:'<',gt:'>',quot:'"',apos:"'"};
    return plot.replace(/&(amp|lt|gt|quot|apos);/g,(_,name)=>entities[name]).trim().slice(0,12000);
  } catch { return ''; }
  finally { await handle?.close(); }
}

export async function diskUsage(root) {
  await checkDir(root, root);
  const { blocks, bsize, bavail } = await fs.statfs(root);
  return { totalBytes: blocks * bsize, freeBytes: bavail * bsize };
}

// 仅允许 FFmpeg 7+ 访问继承的只读 fd。限制格式、资源、运行时间和错误输出。
// 工具/环境错误不应触发自动重下。仅媒体检查失败返回 ok:false。
function mediaCommand(exe, args, handle, signal, timeoutMs) {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(exe, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe", handle.fd] });
    let out = "", err = "", reason;
    function stop(error) {
      reason ??= error;
      child.kill("SIGKILL");
    }
    const abort = () => stop(signal.reason);
    signal?.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(() => stop(fail("TIMEOUT", "媒体检查超时")), timeoutMs);
    child.stdout.on("data", chunk => {
      if (out.length < 262144) out += chunk;
      else stop(fail("TOO_BIG", "媒体检查结果过大"));
    });
    child.stderr.on("data", chunk => { if (err.length < 8192) err += chunk; });
    child.on("error", () => { reason ??= fail("BUSY", "无法启动媒体检查工具"); });
    child.on("close", (code, killed) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      if (reason) return reject(reason);
      if (killed || /Option .*not found|Unrecognized option|Protocol not found|Unknown decoder|Decoder .* not found|Cannot allocate memory/i.test(err))
        return reject(fail("BUSY", "媒体检查工具不可用或不支持该格式"));
      resolve({ ok: code === 0 && !err.trim(), out });
    });
  });
}

const mediaInput = ["-protocol_whitelist", "fd", "-format_whitelist", "mov", "-fd", "3", "-i", "fd:"];
const limits = ["-v", "error", "-max_alloc", "268435456", "-threads", "1", "-max_pixels", "33554432"];
let decoding = false;
export async function inspectMedia(root, file, {
  deep = false, tracks = false, signal, ffmpeg = process.env.FFMPEG_PATH || "ffmpeg",
  ffprobe = process.env.FFPROBE_PATH || (path.isAbsolute(ffmpeg) ? path.join(path.dirname(ffmpeg), "ffprobe") : "ffprobe"),
  timeoutMs,
} = {}) {
  signal?.throwIfAborted();
  const { handle, stat } = await openRegular(root, file);
  const bytes = stat.size;
  let result;
  try {
    if (!bytes) return { ok: false, bytes, error: "空文件" };
    const probe = await mediaCommand(ffprobe, [...limits, "-show_entries",
      "format=duration:stream=codec_type,codec_name,width,height,nb_frames,avg_frame_rate,bit_rate,channels:stream_tags=language:stream_disposition=attached_pic",
      "-of", "json", ...mediaInput], handle, signal, timeoutMs ?? 15000);
    if (!probe.ok) return { ok: false, bytes, error: "无法读取 MP4 媒体信息" };
    const meta = JSON.parse(probe.out);
    const video = meta.streams?.find(s => s.codec_type === "video" && !s.disposition?.attached_pic);
    const duration = Number(meta.format?.duration);
    if (!(video?.width > 0 && video.height > 0 && duration > 0 && Number.isFinite(duration)))
      return { ok: false, bytes, error: "缺少有效视频轨道或时长" };
    result = { ok: true, bytes, width: video.width, height: video.height, codec: video.codec_name || "",
      duration, audio: meta.streams.some(s => s.codec_type === "audio"), deep };
    // 同分辨率候选以视频轨核对，文件大小包含音轨和封装，不能拿来推算视频码率。
    const [numerator, denominator] = String(video.avg_frame_rate).split("/").map(Number);
    if (numerator > 0 && denominator > 0 && Number.isFinite(numerator / denominator))
      result.fps = numerator / denominator;
    if (Number.isSafeInteger(Number(video.bit_rate)) && Number(video.bit_rate) > 0)
      result.bitrate = Number(video.bit_rate);
    if(tracks) result.tracks=meta.streams.filter(s=>["audio","subtitle"].includes(s.codec_type)).map(s=>({
      type:s.codec_type,codec:s.codec_name||"",language:String(s.tags?.language||"und").toLowerCase().slice(0,16),
      channels:s.codec_type==="audio"?Number(s.channels)||0:0,
    }));
    if (!same(await handle.stat(), record(stat))) throw changed();
  } finally { await handle.close(); }

  if (!deep) return result;
  if (decoding) throw fail("BUSY", "已有深度检查正在运行");
  // FFprobe 会推进共享文件描述符的偏移，重新打开并确认仍是同一版本。
  const input = await openRegular(root, file, record(stat));
  if (decoding) { await input.handle.close(); throw fail("BUSY", "已有深度检查正在运行"); }
  decoding = true;
  try {
    const check = await mediaCommand(ffmpeg, [...limits, "-nostdin", "-xerror", "-abort_on", "empty_output_stream",
      "-readrate", "8", ...mediaInput, "-map", "0:V:0", "-map", tracks?"0:a?":"0:a:0?", "-f", "null", "-"],
      input.handle, signal, timeoutMs ?? Math.min(3600000, Math.ceil(result.duration * 1000 + 30000)));
    if (!same(await input.handle.stat(), record(stat))) throw changed();
    return check.ok ? result : { ...result, ok: false, error: "音视频解码检查失败" };
  } finally { decoding = false; await input.handle.close(); }
}

const temporary = /\.(?:part(?:\.mp4)?|tmp)$/i;
function identify(relative) {
  const { name, dir } = path.parse(relative);
  const match = /^(?:(.+?)[ ._-]+)?S(\d{1,3})E(\d+)$/i.exec(name);
  if (!match) return;
  const season = Number(match[2]), episode = Number(match[3]);
  if (!season || !Number.isSafeInteger(episode) || episode < 1) return;
  const folder = /^Season\s+(\d+)$/i.exec(path.basename(dir));
  if (folder && Number(folder[1]) !== season) return;
  const title = (match[1] || path.basename(folder ? path.dirname(dir) : dir)).trim();
  if (title && title !== ".") return { title, season, episode };
}

// 只对同长度、不同物理文件逐个读取全文，绝不凭剧名或大小判重。
async function fingerprint(root, row, signal) {
  const { handle } = await openRegular(root, row.file, row);
  try {
    const hash = createHash("sha256");
    const chunk = Buffer.allocUnsafe(512 * 1024);
    let offset = 0;
    while (offset < row.bytes) {
      signal?.throwIfAborted();
      const { bytesRead } = await handle.read(chunk, 0, Math.min(chunk.length, row.bytes - offset), offset);
      if (!bytesRead) throw changed();
      hash.update(chunk.subarray(0, bytesRead));
      offset += bytesRead;
    }
    if (!same(await handle.stat(), row)) throw changed();
    return hash.digest("hex");
  } finally { await handle.close(); }
}

export async function scanOffline(root, { known = [], duplicates = false, signal, visit, include } = {}) {
  signal?.throwIfAborted();
  const result = { ...await diskUsage(root), external: [], temporaryBytes: 0, duplicateBytes: 0, duplicates: [],
    videoBytes: 0, videoCount: 0, unrecognized: 0, skipped: 0 };
  const indexed = new Set(known), seen = new Set(), sizes = new Map();
  async function walk(dir) {
    await checkDir(root, dir);
    const entries = await fs.opendir(dir);
    for await (const entry of entries) {
      signal?.throwIfAborted();
      const file = path.join(dir, entry.name);
      try {
        if (entry.isSymbolicLink()) { result.skipped++; continue; }
        if (entry.isDirectory()) {
          if (!entry.name.startsWith(".") && !entry.name.startsWith("@")) await walk(file);
          continue;
        }
        if (!entry.isFile() || !(/\.mp4$/i.test(file) || temporary.test(file))) continue;
        if (include && !include(file)) continue;
        const stat = await fs.lstat(file);
        if (!stat.isFile()) { result.skipped++; continue; }
        const inode = stat.dev + ":" + stat.ino;
        if(visit&&stat.size&&!entry.name.startsWith(".")&&!temporary.test(file))visit(file,stat);
        if (seen.has(inode)) continue;
        seen.add(inode);
        if (temporary.test(file)) { result.temporaryBytes += stat.size; continue; }
        if (entry.name.startsWith(".")) continue;
        result.videoCount++;
        result.videoBytes += stat.size;
        const row = { file, ...record(stat) };
        if (duplicates && stat.size) {
          if (!sizes.has(stat.size)) sizes.set(stat.size, []);
          sizes.get(stat.size).push(row);
        }
        if (indexed.has(file)) continue;
        const relative = path.relative(root, file), episode = identify(relative);
        if (episode && stat.size) result.external.push({ ...row, relative, ...episode });
        else result.unrecognized++;
      } catch (err) {
        signal?.throwIfAborted();
        if (!["ENOENT", "EACCES", "ENOTDIR", "EPERM", "BAD_INPUT"].includes(err.code)) throw err;
        result.skipped++;
      }
    }
  }
  await walk(root);
  for (const [bytes, rows] of sizes) {
    if (rows.length === 1) continue;
    const groups = new Map();
    for (const row of rows) {
      signal?.throwIfAborted();
      try {
        const key = await fingerprint(root, row, signal);
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(row.file);
      } catch (err) {
        signal?.throwIfAborted();
        if (!["ENOENT", "NOT_FOUND", "EACCES", "EPERM", "BAD_INPUT"].includes(err.code)) throw err;
        result.skipped++;
      }
    }
    for (const files of groups.values()) if (files.length > 1) {
      result.duplicates.push({ files, bytes });
      result.duplicateBytes += bytes * (files.length - 1);
    }
  }
  return result;
}

// 只从校验过的文件描述符读取。探测和转码需要独立的文件游标。
export async function serveVariant(req,res,root,file,variant,verify) {
  if (!/\.mp4$/i.test(file) || temporary.test(file)) throw changed();
  const {handle,stat}=await openRegular(root,file).catch(()=>{throw changed();});
  try {
    if (!stat.size || !verify(stat)) throw changed();
    const reopen=async()=> (await openRegular(root,file,record(stat))).handle;
    return await serveLocalHls({req,res,handle,stat,reopen,...variant});
  } finally { await handle.close(); }
}

export async function serveExternal(req, res, root, file, expected, variant) {
  if (req.method !== "GET" && req.method !== "HEAD") throw fail("BAD_METHOD", "请求方式无效");
  if (!/\.mp4$/i.test(file) || temporary.test(file)) throw changed();
  if (variant) return serveVariant(req,res,root,file,variant,st=>same(st,expected));
  const { handle, stat } = await openRegular(root, file, expected).catch(() => { throw changed(); });
  let stream;
  try {
    const total = stat.size;
    if (!total) throw changed();
    const headers = { "content-type": "video/mp4", "accept-ranges": "bytes",
      "cache-control": "private, no-store, no-transform", "x-content-type-options": "nosniff" };
    const range = byteRange(req.headers.range, total);
    if (!range) {
      res.writeHead(416, { ...headers, "content-range": "bytes */" + total });
      res.end();
      return;
    }
    const [start, end] = range;
    if (req.headers.range) headers["content-range"] = "bytes " + start + "-" + end + "/" + total;
    headers["content-length"] = String(end - start + 1);
    res.writeHead(req.headers.range ? 206 : 200, headers);
    if (req.method === "HEAD" || res.destroyed) { res.end(); return; }
    stream = handle.createReadStream({ start, end });
    stream.on("error", () => res.destroy());
    res.on("close", () => stream.destroy());
    stream.pipe(res);
  } finally { if (!stream) await handle.close(); }
}
