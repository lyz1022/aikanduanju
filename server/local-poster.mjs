// 季海报优先于整剧海报。客户端只能选择剧和图片类型，不接受用户传入的相对路径。
import path from "node:path";
import { lstat } from "node:fs/promises";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { fail } from "./errors.mjs";
import { checkPath, matchesFile } from "./library.mjs";
import { writeLibraryMetadata, toJpeg } from "./library-metadata.mjs";
import { openRegular } from "./offline-inspect.mjs";
import { registeredFile } from "./archive-replace.mjs";

const ffmpegDefault = process.env.FFMPEG_PATH || "ffmpeg";
const maxBytes = 8 * 1024 * 1024;
const digest = data => createHash("sha256").update(data).digest("hex");

function layout(root, task) {
  const season = task.library?.season ?? task.season ?? 1;
  const dir = task.dir;
  if (!Number.isInteger(season) || season < 1 || season > 999 || !path.isAbsolute(root) ||
      !path.isAbsolute(dir) || path.resolve(dir) !== dir) throw fail("BAD_INPUT", "无效媒体目录");
  const numbered = "season" + String(season).padStart(2, "0") + "-poster";
  const folder = /^Season (\d+)$/i.exec(path.basename(dir));
  const series = task.library?.seriesDir || (Number(folder?.[1]) === season ? path.dirname(dir) : dir);
  if ((series !== dir && path.dirname(dir) !== series) ||
      path.relative(root, series).split(path.sep).includes("..")) throw fail("BAD_INPUT", "无效系列目录");
  return { season, dir, series, numbered };
}

const formats = (dir, name) => [".jpg",".jpeg",".png",".webp"].map(ext => path.join(dir,name + ext));

function candidates({ dir, series, numbered }, kind) {
  switch (kind) {
    case "season":
      return [...(dir === series ? [] : [...formats(dir,"poster"), ...formats(dir,numbered)]),
        ...formats(series,numbered)];
    case "series": return formats(series,"poster");
    case "fanart": return [...(dir === series ? [] : formats(dir,"fanart")), ...formats(series,"fanart")];
    default: throw fail("BAD_INPUT", "无效图片类型");
  }
}

// 缓存按文件身份隔离，读取仍逐次校验目录及文件类型。只给浏览器发送安全重编码的单帧 JPEG。
const cache = new Map(), loading = new Map();
let used = 0;
// 缓存未命中的海报只开两条解码队列，按文件身份合并同时到达的同图请求。
const lanes = [Promise.resolve(), Promise.resolve()];
let lane = 0;
function decode(id, buf, ffmpeg, landscape) {
  if (cache.has(id)) return cache.get(id);
  if (loading.has(id)) return loading.get(id);
  const index = lane++ % lanes.length;
  const job = lanes[index].then(async () => {
    const jpeg = await toJpeg(buf,ffmpeg,landscape);
    const entry = { jpeg, etag: '"' + digest(jpeg) + '"' };
    cache.set(id,entry);
    used += jpeg.length;
    while (used > 32 * 1024 * 1024 || cache.size > 256) {
      const first = cache.keys().next().value;
      used -= cache.get(first).jpeg.length;
      cache.delete(first);
    }
    return entry;
  }).finally(() => loading.delete(id));
  loading.set(id,job);
  lanes[index] = job.then(()=>{},()=>{});
  return job;
}

// 允许 NAS 的多链接媒体附件只读。读完后复核已打开对象和同名目录项，缓存命中也不跳过。
async function unchanged(root,file,{stat,handle}) {
  const same = st => st.isFile() && st.dev === stat.dev && st.ino === stat.ino &&
    st.size === stat.size && st.mtimeMs === stat.mtimeMs && st.ctimeMs === stat.ctimeMs;
  await checkPath(root,path.dirname(file));
  return same(await handle.stat()) && same(await lstat(file));
}

// 同卷归档建立或撤下链接时，首次读取可能刷新 ctime。不能因此把下一张
// 副本写进季档案。持有首个句柄，只重读同一原件，路径、属性和字节必须相符。
async function organizedPoster(root,file,record,ffmpeg) {
  const changed=()=>{throw fail("PROTECTED","整理时海报发生变化，请重新核对");};
  const initial=await record.handle.stat({bigint:true});
  const same=s=>s.isFile()&&["dev","ino","size","mtimeNs","birthtimeNs","mode","uid","gid"].every(k=>s[k]===initial[k]);
  let original;
  for(const delay of [0,20,80]){
    if(delay)await new Promise(resolve=>setTimeout(resolve,delay));
    const current=delay?await openRegular(root,file):record;
    try{
      const {handle,stat}=current;
      const before=await handle.stat({bigint:true});
      if(!same(before)||BigInt(stat.size)!==initial.size)changed();
      const bytes=Buffer.alloc(stat.size);
      if((await handle.read(bytes,0,bytes.length,0)).bytesRead!==bytes.length||
          (original&&!original.equals(bytes)))changed();
      original=bytes;
      let entry;
      try{entry=await decode("organize:"+digest(bytes),bytes,ffmpeg,false);}
      catch{entry=null;}
      const after=await handle.stat({bigint:true}),named=await lstat(file,{bigint:true});
      if(!same(after)||!same(named))changed();
      if([after,named].every(s=>s.ctimeNs===before.ctimeNs&&s.nlink===before.nlink)&&
          await unchanged(root,file,current))return entry;
    }finally{if(delay)await current.handle.close();}
  }
  changed();
}

async function image(root, dirs, kind, ffmpeg = ffmpegDefault, organizing=false) {
  for (const file of candidates(dirs,kind)) {
    let handle;
    try {
      const record = await openRegular(root,file);
      handle = record.handle;
      const st = record.stat;
      if (!st.size || st.size > maxBytes) continue;
      if (organizing) {
        const entry=await organizedPoster(root,file,record,ffmpeg).catch(()=>{
          throw fail("PROTECTED","整理时海报无法稳定读回，请重新核对");
        });
        if(!entry)continue;
        return { ...entry, relative:path.relative(root,file), modified:st.mtimeMs, bytes:st.size, season:kind==="season" };
      }
      const id = [st.dev,st.ino,st.size,st.mtimeMs,st.ctimeMs,kind === "fanart"].join(":");
      let entry = cache.get(id);
      if (!entry) {
        const buf = Buffer.alloc(st.size);
        const { bytesRead } = await handle.read(buf,0,buf.length,0);
        if (bytesRead !== st.size || !await unchanged(root,file,record)) continue;
        entry = await decode(id,buf,ffmpeg,kind === "fanart");
      }
      if (!await unchanged(root,file,record)) continue;
      return { ...entry, relative:path.relative(root,file), modified:st.mtimeMs, bytes:st.size, season:kind==="season" };
    } catch (error) {
      if(organizing&&error.code==="PROTECTED")throw error;
      // 已移除、软链接、非图片或解码失败，继续查找下一张可用图。
    }
    finally { await handle?.close(); }
  }
  return null;
}

async function bestImage(root,task,kind) {
  const dirs = layout(root,task);
  if (kind === "fanart") return image(root,dirs,"fanart");
  if (kind !== "poster") throw fail("BAD_INPUT","无效图片类型");
  return await image(root,dirs,"season") || image(root,dirs,"series");
}

export async function findLocalPoster(root,task,kind="poster") {
  const img = await bestImage(root,task,kind);
  if (!img) return null;
  const {jpeg,...result} = img;
  return result;
}

export async function serveLocalPoster(req,res,root,task,kind="poster") {
  const img = await bestImage(root,task,kind);
  if (!img) throw fail("NOT_FOUND","本地图片不存在");
  const headers = { "cache-control":"private, no-cache", "x-content-type-options":"nosniff", etag:img.etag };
  if (req.headers["if-none-match"] === img.etag) {
    res.writeHead(304,headers);
    return res.end();
  }
  res.writeHead(200,{ ...headers, "content-type":"image/jpeg", "content-length":img.jpeg.length });
  res.end(req.method === "HEAD" ? undefined : img.jpeg);
}

// 本地 NFO 只检查结构，不解析外部资源或把正文写进档案。
// 单一根节点，标签成对闭合。手写文件可省略季号，提供时必须是唯一的本季编号。
function validNfo(xml,season){
  if(/<!DOCTYPE|<!ENTITY|[\0-\x08\x0b\x0c\x0e-\x1f]/i.test(xml))return false;
  const root=season?'season':'tvshow', stack=[];
  const token=/[^<]+|<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\?xml\s+[^?]*\?>|<\/([\w:.-]+)\s*>|<([A-Za-z_:][\w:.-]*)(?:\s+[A-Za-z_:][\w:.-]*\s*=\s*(?:"[^"<]*"|'[^'<]*'))*\s*(\/?)>/gy;
  let found=false,number=false;
  while(token.lastIndex<xml.length){
    const m=token.exec(xml);
    if(!m)return false;
    const [text,closing,opening,empty]=m;
    if(text.startsWith('<?xml')){
      if(m.index!==0)return false;
    }else if(text.startsWith('<!--'))continue;
    else if(closing){
      if(stack.pop()!==closing)return false;
    }else if(opening){
      if(!stack.length){
        if(found || empty || opening.toLowerCase()!==root)return false;
        found=true;
      }
      if(season&&opening.toLowerCase()==='seasonnumber'){
        if(number||stack.length!==1||empty)return false;
        const value=/^\s*([0-9]+)\s*<\/seasonnumber\s*>/i.exec(xml.slice(token.lastIndex));
        if(!value||Number(value[1])!==season)return false;
        number=true;
      }
      if(!empty)stack.push(opening);
    }else if(!stack.length&&text.trim())return false;
  }
  return found&&!stack.length;
}

async function nfoRef(root,file,season) {
  let handle;
  try {
    const record = await openRegular(root,file);
    handle = record.handle;
    // 仅判断固定名称的 NFO 是否可用，不导出或索引其中的文本。
    if (!record.stat.size || record.stat.size > 512 * 1024) return "";
    const buf = Buffer.alloc(record.stat.size);
    if ((await handle.read(buf,0,buf.length,0)).bytesRead !== buf.length || !await unchanged(root,file,record)) return "";
    if (!validNfo(new TextDecoder("utf-8",{fatal:true}).decode(buf),season)) return "";
    return path.relative(root,file);
  } catch { return ""; }
  finally { await handle?.close(); }
}

export async function localArtRefs(root, task, ffmpeg, organizing=false) {
  const dirs = layout(root,task);
  const seasonPoster = (await image(root,dirs,"season",ffmpeg,organizing))?.relative || "";
  const seriesPoster = (await image(root,dirs,"series",ffmpeg,organizing))?.relative || "";
  return {
    poster:seasonPoster || seriesPoster, seasonPoster, seriesPoster,
    fanart:(await image(root,dirs,"fanart",ffmpeg))?.relative || "",
    seasonNfo:dirs.dir !== dirs.series ? await nfoRef(root,path.join(dirs.dir,"season.nfo"),dirs.season) : "",
    tvshowNfo:await nfoRef(root,path.join(dirs.series,"tvshow.nfo")),
  };
}

export function missingArt(root,task,refs,settings={},fanart=task.libraryData?.fanart) {
  const dirs = layout(root,task);
  const expected = [
    ...(settings.nfo === false ? [] : dirs.series===dirs.dir?["tvshowNfo"]:["tvshowNfo","seasonNfo"]),
    ...(settings.poster === false ? [] : ["seriesPoster","seasonPoster"]),
    ...(settings.fanart !== false && fanart ? ["fanart"] : []),
  ];
  return expected.filter(k=>!refs[k]);
}

// 使用已打开且校验身份的本地 MP4，只解码前段少量帧，选取代表帧。禁止 FFmpeg 另开文件或网络。
function frameFromHandle(handle,ffmpeg) {
  const args = ["-nostdin","-v","error","-xerror","-max_alloc","134217728","-max_pixels","24000000",
    "-protocol_whitelist","fd","-format_whitelist","mov","-threads","1","-fd","3","-i","fd:",
    "-map","0:V:0","-an","-sn","-dn","-map_metadata","-1","-frames:v","1","-filter_threads","1",
    "-vf","scale='min(800,iw)':'min(1200,ih)':force_original_aspect_ratio=decrease,thumbnail=48",
    "-threads","1","-c:v","mjpeg","-q:v","3","-f","image2pipe","pipe:1"];
  return new Promise((resolve,reject) => {
    const child = spawn(ffmpeg,args,{stdio:["ignore","pipe","ignore",handle.fd],env:{PATH:process.env.PATH},
      timeout:12000,killSignal:"SIGKILL"});
    const chunks = [];
    let bytes = 0;
    child.stdout.on("data",chunk => {
      bytes += chunk.length;
      if (bytes > maxBytes) child.kill("SIGKILL");
      else chunks.push(chunk);
    });
    child.on("error",reject);
    child.on("close",code => {
      if (code || code === null || !bytes || bytes > maxBytes) reject(new Error("无法提取本地画面"));
      else resolve(Buffer.concat(chunks));
    });
  });
}

export async function localFrame(root,task,ffmpeg) {
  const choices = [...(task.episodes||[]),task.merged].filter(e=>e?.status==="done" &&
    !e.superseded && e.file && path.basename(e.file)===e.file && /\.mp4$/i.test(e.file));
  let attempts = 0;
  for (const ep of choices) {
    let handle;
    try {
      const r = await openRegular(root,path.join(task.dir,ep.file));
      handle = r.handle;
      if (!matchesFile(r.stat,ep) || !r.stat.size) continue;
      if (++attempts > 2) break;
      const data = await frameFromHandle(handle,ffmpeg);
      if (matchesFile(await handle.stat(),ep)) return data;
    } catch { /* 损坏或文件已变化，尝试另一集。 */ }
    finally { await handle?.close(); }
  }
  return null;
}

// 只新增缺项。不给普通补档传入 owned，避免即使是旧版生成的文件也被重写。
export async function backfillArt({root,task,detail,catalog,settings={},request,ffmpeg=ffmpegDefault,log,official,record,owned=[]}) {
  const dirs = layout(root,task);
  await checkPath(root,dirs.dir);
  if (dirs.series === root) throw fail("BAD_INPUT","请先归档到独立剧目录");
  const source = task.source, id = String(task.seriesId);
  if (detail && (detail.source !== source || String(detail.id) !== id)) throw fail("BAD_INPUT","剧集编号不匹配");
  const local = { ...task.libraryData, title:task.title, cover:task.cover };
  for (const [k,v] of Object.entries(detail||{})) if (v && (!Array.isArray(v)||v.length)) local[k] = v;
  if (!local.cover && ["huangguo","huangtao"].includes(source)) local.cover = "/api/cover?";
  let generated = false;
  const existing=settings.poster !== false && await image(root,dirs,"season",ffmpeg);
  // 缺一个副本时避免再压一遍 JPEG，否则补出来的主图会和原来的截帧失去对应关系。
  let exact;
  if(existing) {
    const item=owned.find(r=>r.path===path.join(root,existing.relative));
    if(item && item.path.endsWith(".jpg")) {
      const original=await registeredFile(root,item).catch(()=>null);
      if(original && original.data[0]===255 && original.data[1]===216) {
        if(item.digest)exact=original;
        else {
          const copies=new Set([path.join(dirs.dir,"poster.jpg"),path.join(dirs.dir,dirs.numbered+".jpg"),
            path.join(dirs.series,dirs.numbered+".jpg")]);
          for(const r of owned){
            if(r.path===item.path || !copies.has(r.path))continue;
            const other=await registeredFile(root,r).catch(()=>null);
            if(other?.hash===original.hash){exact=original;break;}
          }
        }
      }
    }
  }
  const artwork = {
    record, origin:existing?(exact?.record.origin || "local"):"source",
    season:exact?.data || existing?.jpeg || official,
    series:settings.poster !== false && (await image(root,dirs,"series",ffmpeg))?.jpeg,
    fanart:settings.fanart !== false && (await image(root,dirs,"fanart",ffmpeg))?.jpeg,
    frame:async () => {
      const frame = await localFrame(root,task,ffmpeg);
      generated = !!frame;
      return frame;
    },
  };
  const created = await writeLibraryMetadata({
    detail:{...local,source,id,seriesId:id},seriesName:task.library?.seriesName||task.title,
    season:dirs.season,rootDir:path.dirname(dirs.series),seriesDir:dirs.series,seasonDir:dirs.dir,
    settings,catalog,request,ffmpeg,log,artwork,journalRoot:root,knownFiles:owned,editor:task.editor,
  });
  const refs = await localArtRefs(root,task,ffmpeg);
  return {created,refs,hadPoster:!!existing,generated:generated?created.filter(f=>/poster\.jpg$/i.test(f)).map(f=>path.relative(root,f)):[],
    missing:missingArt(root,task,refs,settings,local.fanart)};
}
