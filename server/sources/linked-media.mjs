// 用户自行提供的授权片单。这里只校验和持久化，实际连接由媒体代理检查 DNS 和重定向。
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, rename, unlink } from "node:fs/promises";
import path from "node:path";
import { fail } from "../errors.mjs";
import { isPrivateHost } from "../net.mjs";

const SOURCES = new Set(["heitao", "huangdou", "yeguo", "jinguoduanju", "duanju-one"]);
const MAX_BYTES = 2 * 1024 * 1024;
const READ_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

function fileName(source, id) {
  if (!SOURCES.has(source) || typeof id !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(id)) {
    throw fail("BAD_INPUT", "无效的片单来源或剧目编号");
  }
  // 避免大小写不敏感的卷将不同剧目 ID 指向同一文件。
  return source + "-" + createHash("sha256").update(id).digest("hex") + ".json";
}

function mediaUrl(raw) {
  const invalid = () => fail("BAD_URL", "片单仅支持不带账号、端口和参数的公网 HTTPS MP4 或 M3U8 地址");
  // URL 会自动移除默认端口、空账号和部分控制字符，解析前先检查原文。
  if (typeof raw !== "string" || raw.length > 4096 || /[\s\x00-\x1f\x7f\\?#]/u.test(raw) ||
      !/^https:\/\/(?:\[[0-9a-f:.]+\]|[^/@:\[\]]+)\//i.test(raw) || !URL.canParse(raw)) throw invalid();
  const url = new URL(raw);
  const host = url.hostname;
  const validHost = host.startsWith("[")
    ? /^\[[23][0-9a-f]{3}:/i.test(host)
    : host.length <= 253 && host.includes(".") &&
      host.split(".").every(part => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(part));
  if (!validHost || isPrivateHost(host) || /\.(?:lan|home|home\.arpa|localdomain)$/.test(host) ||
      url.protocol !== "https:" || url.username || url.password || url.port || url.search || url.hash ||
      url.href.length > 4096 || !/\.(?:mp4|m3u8)$/i.test(url.pathname)) throw invalid();
  return url.href;
}

function normalize(episodes) {
  if (!Array.isArray(episodes)) throw fail("BAD_INPUT", "片单必须为分集数组");
  const items = new Map();
  for (const ep of episodes) {
    const number = ep?.number;
    if (!Number.isSafeInteger(number) || number < 1) throw fail("BAD_INPUT", "集号必须为正整数");
    const url = mediaUrl(ep.url);
    if (items.has(number) && items.get(number).url !== url) throw fail("BAD_INPUT", "同一集号存在不同地址");
    items.set(number, { number, url });
  }
  return [...items.values()].sort((a, b) => a.number - b.number);
}

async function inspect(file) {
  const stat = await lstat(file).catch(error => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (stat && (!stat.isFile() || stat.nlink !== 1)) throw fail("BAD_INPUT", "片单必须是独立的普通文件");
  return stat;
}

async function load(file, source, id) {
  if (!await inspect(file)) return [];
  const handle = await open(file, READ_FLAGS);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink > 1) throw fail("BAD_INPUT", "片单文件无效");
    if (stat.size > MAX_BYTES) throw fail("TOO_BIG", "片单文件过大");
    const bytes = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) throw fail("BUSY", "片单已发生变化，请重试");
      offset += bytesRead;
    }
    let data;
    try { data = JSON.parse(bytes.toString("utf8")); }
    catch { throw fail("BAD_JSON", "片单 JSON 格式错误"); }
    if (data?.source !== source || data?.id !== id) throw fail("BAD_JSON", "片单与当前剧目不匹配");
    return normalize(data.episodes);
  } finally {
    await handle.close();
  }
}

async function store(file, data) {
  const stat = await inspect(file);
  if (!data.episodes.length) {
    if (stat) await unlink(file);
    return [];
  }
  const tmp = file + "." + randomUUID() + ".tmp";
  const json = JSON.stringify(data);
  if (Buffer.byteLength(json) > MAX_BYTES) throw fail("TOO_BIG", "片单文件过大");
  const handle = await open(tmp, "wx", 0o600);
  try {
    try {
      await handle.writeFile(json);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(tmp, file);
  } catch (error) {
    await unlink(tmp).catch(() => {});
    throw error;
  }
  return data.episodes;
}

// Linux 容器使用打开的目录描述符，防止操作过程中目录被替换为符号链接。
async function inDirectory(dir, fn) {
  if (!(await lstat(dir)).isDirectory()) throw fail("BAD_INPUT", "片单存储位置必须为普通目录");
  if (process.platform !== "linux") return fn(dir);
  const handle = await open(dir, READ_FLAGS | constants.O_DIRECTORY);
  try { return await fn("/proc/self/fd/" + handle.fd); }
  finally { await handle.close(); }
}

export function createLinkedMedia(dataDir) {
  const root = path.resolve(dataDir);
  async function access(source, id, episodes) {
    const name = fileName(source, id);
    const create = !!episodes?.length;
    try {
      if (create) await mkdir(root, { recursive: true, mode: 0o700 });
      return await inDirectory(root, async base => {
        const dir = path.join(base, "linked-media");
        if (create) await mkdir(dir, { recursive: true, mode: 0o700 });
        return inDirectory(dir, folder => {
          const file = path.join(folder, name);
          return episodes ? store(file, { source, id, episodes }) : load(file, source, id);
        });
      });
    } catch (error) {
      if (error.code === "ENOENT" && !create) return [];
      if (error.syscall) throw fail("SOURCE_LOAD", "无法访问授权片单，请检查存储目录及权限");
      throw error;
    }
  }
  return {
    read(source, id) { return access(source, id); },
    async save(source, id, episodes) { return access(source, id, normalize(episodes)); }
  };
}
