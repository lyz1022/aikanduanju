// 只存在线海报。文件名只含键和内容摘要，mtime 是写入时间，atime 用于重启后的 LRU。
import fs from "node:fs/promises";
import { constants } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import path from "node:path";
import { fail } from "./errors.mjs";

const MiB = 1024 * 1024, DAY = 86400000, MAX = 8 * MiB;
const digest = data => createHash("sha256").update(data).digest("hex");
const ENTRY = /^([a-f0-9]{64})-([a-f0-9]{64})\.poster$/;
const TEMP = /^\.poster-[a-f0-9]{32}\.tmp$/;
const CONFIG = "poster-settings.json";
const readable = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const owned = stat => stat.isFile() && stat.nlink === 1;
const same = (a,b) => a.dev === b.dev && a.ino === b.ino;

function settings(input) {
  const { limitMB, maxAgeDays } = input || {};
  if (!Number.isInteger(limitMB) || (limitMB !== 0 && (limitMB < 64 || limitMB > 4096)) ||
      !Number.isInteger(maxAgeDays) || maxAgeDays < 1 || maxAgeDays > 90)
    throw fail("BAD_INPUT", "缓存容量为 0 或 64–4096 MiB，保留时间为 1–90 天，请输入整数");
  return { limitMB, maxAgeDays };
}

// 按文件头及容器边界核对上游类型。拒绝 HTML、SVG、动画和明显截断的响应。
export function imageType(b) {
  if (!Buffer.isBuffer(b) || b.length < 32 || b.length > MAX) return "";
  const tag = i => b.toString("latin1", i, i + 4);
  if (b.readUInt16BE(0) === 0xffd8 && b[2] === 255 && b.readUInt16BE(b.length-2) === 0xffd9) {
    let frame = false;
    for (let i = 2; i+4 < b.length && b[i] === 255;) {
      const marker = b[i+1], length = b.readUInt16BE(i+2);
      if (length < 2 || i + length + 2 >= b.length) break;
      if (marker === 0xda) return frame ? "image/jpeg" : "";
      if (marker >= 0xc0 && marker <= 0xc3 && length >= 8) frame = true;
      i += 2 + length;
    }
  }
  if (b.readUInt32BE(0) === 0x89504e47 && b.readUInt32BE(4) === 0x0d0a1a0a &&
      b.readUInt32BE(8) === 13 && tag(12) === "IHDR" && tag(b.length-8) === "IEND") {
    for (let i = 8; i+12 <= b.length; i += 12+b.readUInt32BE(i)) {
      if (i+12+b.readUInt32BE(i) > b.length || tag(i+4) === "acTL") break;
      if (tag(i+4) === "IDAT" && b.readUInt32BE(i)) return "image/png";
    }
  }
  if (tag(0) === "RIFF" && b.readUInt32LE(4) === b.length - 8 && tag(8) === "WEBP") {
    for (let i = 12; i+8 <= b.length;) {
      const len = b.readUInt32LE(i+4);
      if (i+8+len > b.length || tag(i) === "ANIM") break;
      if (len && ["VP8 ", "VP8L"].includes(tag(i))) return "image/webp";
      i += 8 + len + (len % 2);
    }
  }
  if (tag(4) === "ftyp" && tag(8) === "avif") {
    let meta = false, data = false;
    for (let i = 0; i+8 <= b.length;) {
      const len = b.readUInt32BE(i);
      if (len <= 8 || i+len > b.length) return "";
      if (tag(i+4) === "meta") meta = true;
      if (tag(i+4) === "mdat") data = true;
      i += len;
      if (i === b.length && meta && data) return "image/avif";
    }
  }
  return "";
}

export function createPosterCache({ dir, now = Date.now }) {
  const root = path.resolve(dir);
  let policy = { limitMB:512, maxAgeDays:30 };
  const entries = new Map();
  let usedBytes = 0, pending = 0, closed = false, oldest = Infinity, directory;
  const status = () => ({ ...policy, usedBytes, count:entries.size });
  const account = entry => {
    entries.set(entry.id, entry);
    usedBytes += entry.size;
    oldest = Math.min(oldest, entry.created);
  };
  const file = name => path.join(process.platform === "linux" ? "/proc/self/fd/" + directory.fd : root, name);
  const inspect = name => fs.lstat(file(name)).catch(e => { if (e.code !== "ENOENT") throw e; });
  async function remove(entry) {
    const st = await inspect(entry.name);
    if (st && owned(st) && same(st,entry)) await fs.unlink(file(entry.name));
    if (entries.delete(entry.id)) usedBytes -= entry.size;
  }

  // 写入前先为整个新文件腾出空间。按需排序，普通命中不扫描目录。
  async function prune(extra = 0) {
    const cutoff = now() - policy.maxAgeDays * DAY;
    if (oldest <= cutoff) {
      oldest = Infinity;
      for (const entry of entries.values()) {
        if (entry.created <= cutoff) await remove(entry);
        else oldest = Math.min(oldest,entry.created);
      }
    }
    if (usedBytes + extra > policy.limitMB * MiB) {
      for (const entry of [...entries.values()].sort((a,b) => a.last - b.last)) {
        if (usedBytes + extra <= policy.limitMB * MiB * .95) break;
        await remove(entry);
      }
    }
  }

  async function atomic(name, body, stamp) {
    const dest = await inspect(name);
    if (dest && !owned(dest)) throw new Error("海报缓存路径不可用");
    const tmp = file(".poster-" + randomBytes(16).toString("hex") + ".tmp");
    const handle = await fs.open(tmp, "wx", 0o600);
    try {
      await handle.writeFile(body);
      if (stamp !== undefined) await handle.utimes(new Date(stamp), new Date(stamp));
      const stat = await handle.stat();
      await fs.rename(tmp, file(name));
      return stat;
    } catch (err) {
      await fs.unlink(tmp).catch(() => {});
      throw err;
    } finally { await handle.close(); }
  }

  async function init() {
    await fs.mkdir(root, { recursive:true, mode:0o700 });
    directory = await fs.open(root, readable | constants.O_DIRECTORY);
    const st = await inspect(CONFIG);
    if (st) {
      if (!owned(st) || st.size > 1024) throw new Error("海报缓存设置文件异常");
      const handle = await fs.open(file(CONFIG), readable);
      try { policy = settings(JSON.parse(await handle.readFile("utf8"))); }
      finally { await handle.close(); }
    }
    const files = await fs.readdir(file("."));
    for (let start = 0; start < files.length; start += 16) {
      await Promise.all(files.slice(start,start+16).map(async name => {
        const match = ENTRY.exec(name);
        if (!match && !TEMP.test(name)) return;
        const st = await inspect(name);
        if (!st || !owned(st)) return;
        if (!match || !st.size || st.size > MAX || st.mtimeMs > now()+DAY) return fs.unlink(file(name));
        const [,id,hash] = match;
        if (entries.has(id)) throw new Error("海报缓存文件重复");
        account({ id, hash, name, ino:st.ino, dev:st.dev, size:st.size, created:st.mtimeMs, last:st.atimeMs });
      }));
    }
    await prune();
  }

  // 单写者，初始化、清理及配置变更与正在读写的文件互斥。缓存不可用时让上层照常取图。
  let failed;
  let tail = init().catch(error => { failed = error; });
  function run(fn) {
    if (closed) return Promise.reject(new Error("海报缓存已关闭"));
    const result = tail.then(async () => {
      if (failed) throw failed;
      if (!same(await fs.lstat(root), await directory.stat())) throw new Error("海报缓存目录已更改");
      return fn();
    });
    tail = result.catch(() => {});
    return result;
  }
  const timer = setInterval(() => { run(prune).catch(() => {}); }, 3600000);
  timer.unref();

  return {
    get limitMB() { return policy.limitMB; },
    status: () => run(async () => { await prune(); return status(); }),
    configure: input => run(async () => {
      const next = settings(input);
      await atomic(CONFIG, JSON.stringify(next));
      policy = next;
      await prune();
      return status();
    }),
    clear: () => run(async () => {
      for (const entry of entries.values()) await remove(entry);
      return status();
    }),
    async get(key) {
      return run(async () => {
        const entry = entries.get(digest(key));
        if (!entry) return null;
        if (!policy.limitMB || now() - entry.created >= policy.maxAgeDays * DAY) {
          await remove(entry);
          return null;
        }
        let handle;
        try {
          handle = await fs.open(file(entry.name), readable);
          const st = await handle.stat();
          if (owned(st) && same(st,entry) && st.size === entry.size) {
            const body = await handle.readFile();
            const type = imageType(body);
            if (type && digest(body) === entry.hash) {
              entry.last = now();
              await handle.utimes(new Date(entry.last), new Date(entry.created)).catch(() => {});
              return { body, type };
            }
          }
        } catch (err) {
          if (!["ENOENT","ELOOP"].includes(err.code)) throw err;
        } finally { await handle?.close(); }
        await remove(entry);
        return null;
      }).catch(() => null);
    },
    async put(key, body, type) {
      const mime = imageType(body);
      if (!mime || mime !== String(type).split(";")[0].trim().toLowerCase() ||
          pending + body.length > 32 * MiB) return false;
      pending += body.length;
      try {
        return await run(async () => {
          if (!policy.limitMB) return false;
          const id = digest(key), hash = digest(body), name = id + "-" + hash + ".poster";
          const previous = entries.get(id);
          if (previous) await remove(previous);
          await prune(body.length);
          const stamp = now();
          const st = await atomic(name, body, stamp);
          account({ id, hash, name, size:st.size, ino:st.ino, dev:st.dev, created:stamp, last:stamp });
          return true;
        }).catch(() => false);
      } finally { pending -= body.length; }
    },
    async close() {
      closed = true;
      clearInterval(timer);
      await tail;
      await directory?.close();
    },
  };
}
