import { displayFields } from './field-values.mjs';
// 下载目录的附属文件。只接收服务端的详情和最终目录，不在 NFO 或日志中保存图片地址、凭证或分集地址。
import path from "node:path";
import { lstat, open, rename, unlink } from "node:fs/promises";
import { constants } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { safeFetch } from "./net.mjs";
import { metadataEnabled, publishMetadata } from "./metadata-journal.mjs";
import { readResponseLimited } from "./sources/runtime.mjs";

const MAX_IMAGE = 8 * 1024 * 1024;
const ENTITIES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" };

function xml(value, length = 512) {
  if (typeof value !== "string" && typeof value !== "number") return "";
  return String(value).replace(/\bBearer\s+[\w.+~\/=-]+/gi, "")
    .replace(/https?:\/\/[^\s<>"']+/gi, "")
    .replace(/\b(?:token|access_token|api_key|authorization)\s*[:=]\s*\S+/gi, "")
    .replace(/[^\t\n\r\x20-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]/gu, "")
    .trim().slice(0, length).toWellFormed().replace(/[&<>"']/g, ch => ENTITIES[ch]);
}

export {xml as nfoText};

function names(items) {
  const list = Array.isArray(items) ? items : typeof items === "string" ? items.split(/[,，、/|]/) : [];
  return new Set(list.slice(0, 100).map(entry => xml(entry?.name || entry, 120)).filter(Boolean));
}

// 只补齐由本程序写出的无属性 XML。已有的简介、标签和演员等优先，不以新值覆盖。
export function nfo(detail, seriesName, season, previous = "") {
  const root = season ? "season" : "tvshow";
  const start = '<?xml version="1.0" encoding="UTF-8"?>\n<' + root + '>\n';
  const end = "</" + root + ">\n";
  if (previous && (!previous.startsWith(start) || !previous.endsWith(end))) return previous;
  const fields = [];
  const add = (key, value) => {
    if (value && !previous.includes("<" + key + ">")) fields.push("  <" + key + ">" + value + "</" + key + ">\n");
  };
  if (season) {
    add("title", xml(detail.title) || xml(seriesName) + " 第" + season + "季");
    add("seasonnumber", season);
  } else add("title", xml(seriesName) || xml(detail.title));
  const plot = /<plot>([^<]+)<\/plot>/.exec(previous)?.[1] || xml(detail.desc, 12000);
  add("plot", plot);
  add("outline", plot);
  if (/^\d{4}$/.test(detail.year)) add("year", Number(detail.year));
  const score = Number(detail.score);
  if (score > 0 && score <= 10) add("rating", score);
  const existing = new Set([...previous.matchAll(/<genre>([^<]+)<\/genre>/g)].map(m => m[1]));
  for (const genre of existing.size ? existing : names(detail.tags)) {
    add("genre", genre);
    add("tag", genre);
  }
  for (const name of names(detail.actors)) add("actor", "<name>" + name + "</name>");
  return (previous ? previous.slice(0, -end.length) : start) + fields.join("") + end;
}

async function externalImage(href, request, signal = AbortSignal.timeout(12000), image) {
  signal.throwIfAborted();
  const u = new URL(image?.href||href);
  if (!/^https?:$/.test(u.protocol) || u.username || u.password) throw new Error("invalid image URL");
  const res = await request(u.href, { signal, timeoutMs: 8000, allowPrivate: false, ...(image && {strictGlobal:true}),
    headers: { "user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36", accept: "image/*", "accept-encoding": "identity", ...image?.headers } });
  if (!res.ok) { res.discard?.(); throw new Error("image unavailable"); }
  return readResponseLimited(res, { signal, maxBytes: MAX_IMAGE, timeoutMs: 8000 });
}

async function posterImage(detail, catalog, request, fresh=false, signal) {
  // 站内封面按来源与作品 ID 查询，不把来源返回的相对地址交给通用 HTTP 客户端。
  const { source, cover } = detail;
  const id = detail.seriesId || detail.id;
  if (cover && !cover.startsWith("/api/cover?")) return externalImage(cover, request, signal, catalog?.imageRequest?.(cover,source));
  const result = fresh ? await catalog.cover(source, String(id), {fresh,title:detail.title}) : await catalog.cover(source, String(id));
  return result.jpeg || externalImage(result.href, request, signal);
}

// 红果详情的大图带有效期。仅当已知域名及资源名完全匹配，才按同一封面 ID 请求公共 JPEG。
function publicCover(detail) {
  if (detail.source !== "hongguo" || !URL.canParse(detail.cover)) return;
  const u = new URL(detail.cover);
  if (u.origin !== "https://p3-reading-sign.fqnovelpic.com" || u.username || u.password) return;
  const match = /^\/novel-pic\/([a-f0-9]{32})~tplv-81nmtwyey9-superreso-aifit:1200:0\.image$/i.exec(u.pathname);
  if (match) return "https://p3-novel.byteimg.com/novel-pic/" + match[1] + "~tplv-shrink:640:0.image";
}

// 不允许 FFmpeg 自行打开文件、播放列表或网络地址。只解码单帧并重新编码，去掉原始 EXIF。
export function toJpeg(input, ffmpeg, landscape) {
  if (!Buffer.isBuffer(input) || input.length > MAX_IMAGE) throw new Error("invalid image");
  const prefix = input.toString("hex", 0, 12);
  let codec;
  if (prefix.startsWith("ffd8ff")) codec = "mjpeg";
  else if (prefix.startsWith("89504e470d0a1a0a")) codec = "png";
  else if (/^52494646.{8}57454250/.test(prefix)) codec = "webp";
  else if (/^47494638(37|39)61/.test(prefix)) codec = "gif";
  else if (/^.{8}6674797061766966/.test(prefix)) codec = "av1";
  else throw new Error("unsupported image");
  const filter = (landscape ? "select='gt(iw,ih)'," : "") +
    "scale='min(1920,iw)':'min(2560,ih)':force_original_aspect_ratio=decrease";
  const args = ["-nostdin", "-v", "error", "-max_alloc", "67108864", "-max_pixels", "24000000",
    "-protocol_whitelist", "pipe", "-threads", "1",
    ...(codec === "av1" ? ["-f", "mov"] : ["-f", "image2pipe", "-c:v", codec]),
    "-i", "pipe:0", "-map", "0:v:0", "-an", "-sn", "-dn", "-frames:v", "1", "-map_metadata", "-1",
    "-vf", filter, "-threads", "1", "-c:v", "mjpeg", "-q:v", "2", "-f", "image2pipe", "pipe:1"];
  return new Promise((resolve, reject) => {
    const child = execFile(ffmpeg, args, { encoding: "buffer", timeout: 10000, killSignal: "SIGKILL",
      maxBuffer: MAX_IMAGE, env: { PATH: process.env.PATH } }, (error, data) => {
      if (error || !data.length) reject(new Error("image conversion failed"));
      else resolve(data);
    });
    child.stdin.on("error", () => {}); // 解码提前终止时由退出状态统一处理。
    child.stdin.end(input);
  });
}

// 只使用刚核实的同剧详情及平台图片。手动核对失败不能用缓存或视频帧代替。
export async function freshPoster(detail,catalog,ffmpeg,request=safeFetch) {
  if (!detail?.cover) return null;
  const alternate = publicCover(detail);
  for (const cover of [detail.cover,alternate].filter(Boolean)) {
    try {
      return await toJpeg(await posterImage({...detail,cover},catalog,request,true),ffmpeg,false);
    } catch { /* 红果签名失效时只允许同一资源的公开地址。 */ }
  }
  return null;
}

async function vacant(file) {
  try { await lstat(file); return false; }
  catch (e) { if (e.code === "ENOENT") return true; throw e; }
}

export async function writeLibraryMetadata({
  detail, seriesName, season, seriesDir, seasonDir, rootDir, owned = [], onMissing = () => {},
  settings = {}, catalog, request = safeFetch, ffmpeg = process.env.FFMPEG_PATH || "ffmpeg", log = () => {},
  artwork = {}, journalRoot, knownFiles = owned, editor, posterCache, prepare,
}) {
  const created = [];
  function warn(kind, stage) {
    onMissing(kind);
    log(JSON.stringify({ event: "library_metadata_skipped", kind, stage }));
  }
  // 仅写入调用方已创建的这一级剧目录和季目录。网络等待后重验目录身份，避免误写刚移走或替换的任务。
  try {
    if (!Number.isInteger(season) || season < 1 || season > 999 || !path.isAbsolute(rootDir) ||
        path.dirname(seriesDir) !== rootDir || (seasonDir !== seriesDir && path.dirname(seasonDir) !== seriesDir) ||
        [seriesDir, seasonDir].some(d => path.resolve(d) !== d)) throw new Error("unexpected directory");
    const dirs = new Map();
    for (const dir of new Set([rootDir, seriesDir, seasonDir])) {
      const stat = await lstat(dir);
      if (!stat.isDirectory()) throw new Error("not directory");
      dirs.set(dir, stat);
    }
    async function checkDirs() {
      prepare?.();
      for (const [dir, before] of dirs) {
        const after = await lstat(dir);
        if (after.dev !== before.dev || after.ino !== before.ino || !after.isDirectory()) throw new Error("directory changed");
      }
    }
    async function save(file, data, origin) {
      await checkDirs();
      let handle;
      try { handle = await open(file, "wx", 0o644); }
      catch (e) { if (e.code === "EEXIST") return; throw e; }
      try {
        await handle.writeFile(data);
        const st=await handle.stat();
        artwork.record?.(file,{...(origin&&{origin}),digest:createHash("sha256").update(data).digest("hex"),
          dev:st.dev,ino:st.ino,bytes:st.size,modified:st.mtimeMs});
        created.push(file);
      } catch (e) {
        const own = await handle.stat();
        const current = await lstat(file).catch(() => null);
        if (current?.dev === own.dev && current.ino === own.ino) await unlink(file).catch(() => {});
        throw e;
      } finally { await handle.close(); }
    }
    async function publishNfo(file,text,mode,prior) {
      const missing=!prior&&knownFiles.find(r=>r.path===file);
      const {tx,record}=await publishMetadata(journalRoot,file,Buffer.from(text),mode,prior,missing);
      tx.deferred=true;
      artwork.record?.(file,record);
      created.push(file);
    }
    async function saveNfo(file, number) {
      if(prepare&&!await vacant(file))return;
      const scoped=displayFields(detail,number?editor?.season:editor?.series);
      const name=number?seriesName:editor?.series?.title?.value||seriesName;
      // 人工分季修改不能反向填充整剧 NFO。已有总档案只在没有独立分季编辑时自动补空。
      if(!number&&editor?.season&&!await vacant(file))return;
      const record = owned.find(item => item.path === file);
      // 后续季数据只用于自己的季目录，不拿后续季的剧情和分类修补已有总档案。
      if (!record || (!number && season !== 1) || await vacant(file)) {
        if(metadataEnabled(journalRoot)){
          await checkDirs();
          if(!await vacant(file))return;
          return publishNfo(file,nfo(scoped,name,number),0o644);
        }
        return save(file, nfo(scoped, name, number));
      }
      const matches = stat => stat.isFile() && stat.nlink === 1 && stat.size === record.bytes &&
        stat.size <= 512 * 1024 && stat.mtimeMs === record.modified &&
        (record.ino == null || (record.ino === stat.ino && record.dev === stat.dev));
      await checkDirs();
      if (!matches(await lstat(file))) return;
      const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const before = await handle.stat();
        if (!matches(before)) return;
        const previous = await handle.readFile("utf8");
        if (record.digest && createHash("sha256").update(previous).digest("hex") !== record.digest) return;
        const updated = nfo(scoped, name, number, previous);
        if (!previous || updated === previous) return;
        if(metadataEnabled(journalRoot)){
          await checkDirs();
          const st=await handle.stat({bigint:true});
          return publishNfo(file,updated,before.mode & 0o777,{
            stamp:[st.dev,st.ino,st.mtimeNs,st.size].join(":"),
            hash:createHash("sha256").update(previous).digest("hex")});
        }
        const tmp = file + "." + randomUUID() + ".tmp";
        const output = await open(tmp, "wx", before.mode & 0o777);
        try {
          await output.writeFile(updated);
          await output.sync();
          await checkDirs();
          const current = await lstat(file);
          if (!matches(current) || current.dev !== before.dev || current.ino !== before.ino) return;
          const st=await output.stat();
          await rename(tmp, file);
          artwork.record?.(file,{digest:createHash("sha256").update(updated).digest("hex"),
            dev:st.dev,ino:st.ino,bytes:st.size,modified:st.mtimeMs});
          created.push(file);
        } finally {
          await output.close();
          await unlink(tmp).catch(() => {});
        }
      } finally { await handle.close(); }
    }
    const numbered = "season" + String(season).padStart(2, "0") + "-poster.jpg";
    if (settings.nfo !== false) {
      try { await saveNfo(path.join(seriesDir, "tvshow.nfo")); }
      catch (error) { if(error.indexUncertain)throw error;warn("nfo"); }
      if (seasonDir !== seriesDir) {
        try { await saveNfo(path.join(seasonDir, "season.nfo"), season); }
        catch (error) { if(error.indexUncertain)throw error;warn("seasonNfo"); }
      }
    }
    // 开始下载时海报与背景图共用五秒取图预算，只给读操作限时。
    // 站内图片适配器可能不支持中止，迟到的结果不得继续转码或写盘。
    const budget=prepare?AbortSignal.timeout(5000):null;
    async function acquire(read){
      if(!budget)return read();
      prepare();
      budget.throwIfAborted();
      let cancel;
      const expired=new Promise((_,reject)=>{
        cancel=()=>reject(budget.reason);
        budget.addEventListener("abort",cancel,{once:true});
      });
      try{return await Promise.race([read(budget),expired]);}
      finally{budget.removeEventListener("abort",cancel);}
    }
    if (settings.poster !== false) {
      let stage = "directory";
      try {
        const targets = [path.join(seriesDir, numbered)];
        if (seasonDir !== seriesDir) targets.push(path.join(seasonDir, "poster.jpg"), path.join(seasonDir, numbered));
        const series = path.join(seriesDir, "poster.jpg");
        const needSeries = !editor?.series?.poster?.locked && !artwork.series && await vacant(series);
        if(editor?.season?.poster?.locked&&(!artwork.season||createHash("sha256").update(artwork.season).digest("hex")!==editor.season.poster.value))
          targets.length=0;
        if (needSeries || (await Promise.all(targets.map(vacant))).some(Boolean)) {
          async function getImage(source) {
            stage = "fetch";
            // 和网页共用相同的精确键。先读经过类型和摘要核验的在线缓存；
            // 只取原图，仍通过下方单帧 JPEG 解码及目录校验，不复制缓存文件。
            const id=source.seriesId||source.id;
            const key=source.cover.startsWith("/api/cover?")?"cover:"+source.source+":"+id:"image:"+source.cover;
            const data=await acquire(async signal=>{
              const cached=posterCache?.limitMB&&await posterCache.get(key);
              signal?.throwIfAborted();
              return cached?.body || posterImage(source,catalog,request,false,signal);
            });
            stage = "convert";
            return toJpeg(data, ffmpeg, false);
          }
          let image = artwork.season;
          let origin = image ? (artwork.origin || "local") : "source";
          if (!image && detail.cover) {
            const cover = publicCover(detail);
            for (const src of cover ? [detail.cover, cover] : [detail.cover]) {
              if (src !== detail.cover) log(JSON.stringify({ event: "library_poster_retry", stage }));
              try { image = await getImage({ ...detail, cover: src }); break; }
              catch (error) {
                if (cover && src !== cover) continue;
                if (!artwork.frame) throw error;
                log(JSON.stringify({ event: "library_poster_frame", stage }));
              }
            }
          }
          if (!image && artwork.frame) {
            stage = "frame";
            origin = "frame";
            image = await artwork.frame();
          }
          if (!image) onMissing("poster");
          else {
            stage = "write";
            if (needSeries) await save(series, image, origin);
            for (const file of targets) await save(file, image, origin);
          }
        }
      } catch { warn("poster", stage); }
    }
    if (settings.fanart !== false && !artwork.fanart && detail.fanart) {
      try {
        const file = path.join(seriesDir, "fanart.jpg");
        if (await vacant(file)) await save(file, await toJpeg(await acquire(signal=>externalImage(detail.fanart,request,signal)), ffmpeg, true));
      } catch { warn("fanart"); }
    }
  } catch (error) { if(error.indexUncertain)throw error;warn("directory"); }
  return created;
}
