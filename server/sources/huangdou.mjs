// 只读取 maiizii/shortdrama 的本地剧库目录。无网络请求，不加载封面、播放地址或账号设置。
import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import path from "node:path";
import { fail } from "../errors.mjs";

const MAX_BYTES = 32 * 1024 * 1024;
const MAX_ROWS = 100000;
const PAGE_SIZE = 24;
const MISSING = "未配置黄豆目录，请将短剧库导出的 library.json 放入数据目录下的 huangdou 文件夹";
const text = (value, limit) => typeof value === "string" ? value.trim().slice(0, limit) : "";

function count(value) {
  if (typeof value === "string" && /^\d+$/.test(value)) value = Number(value);
  return Number.isSafeInteger(value) && value > 0 ? value : 0;
}

function indexLibrary(raw) {
  let data;
  try { data = JSON.parse(raw); }
  catch { throw fail("BAD_JSON", "黄豆 library.json 不是有效的 JSON"); }
  if (!Array.isArray(data?.dramas)) throw fail("BAD_JSON", "黄豆目录缺少 dramas 数组");
  if (data.dramas.length > MAX_ROWS) throw fail("TOO_BIG", "剧库目录超过 10 万条");

  const byId = new Map();
  const types = new Set();
  for (const row of data.dramas) {
    if (row?.source !== "huangdou") continue;
    // sourceId 在上游是字符串，保留长编号与前导零，不借用其他站源的内部编号。
    const id = row.sourceId;
    const name = text(row.title, 256) || text(row.name, 256);
    if (typeof id !== "string" || !/^[\w-]{1,128}$/.test(id) || !name || byId.has(id)) {
      throw fail("BAD_JSON", "黄豆目录含无效剧名、无效或重复的 sourceId");
    }
    const total = count(row.totalEpisode) || count(row.episodeCount);
    const category = text(row.categoryName, 64);
    if (category) types.add(category);
    const tags = Array.isArray(row.tags) ? row.tags.slice(0, 20).map(t => text(t, 64)).filter(Boolean) : [];
    const remarks = [row.vip === true ? "VIP" : "", total ? total + "集" : "", text(row.remark, 80), "仅目录"];
    byId.set(id, {
      category,
      card: {
        vod_id: id, vod_name: name, vod_total: total, vod_pic: "",
        vod_tag: [...new Set([category, ...tags].filter(Boolean))].join("/"),
        vod_content: text(row.desc, 2000) || text(row.intro, 2000),
        vod_remarks: remarks.filter(Boolean).join(" · "),
      },
    });
  }
  if (!byId.size) throw fail("EMPTY", "此剧库目录没有黄豆剧目");
  return { byId, types, rows: [...byId.values()] };
}

function fileKey(stat) {
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
}

// 按打开前的尺寸限量读取。替换或写入中的目录下次请求再读，不暴露半份数据。
async function readIndex(file, stat) {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const key = fileKey(stat);
    const changed = () => fail("BUSY", "黄豆目录正在更新，请稍后重试");
    const current = await handle.stat({ bigint: true });
    if (!current.isFile() || fileKey(current) !== key) throw changed();
    const buffer = Buffer.alloc(Number(stat.size));
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (!bytesRead) throw changed();
      offset += bytesRead;
    }
    if (fileKey(await handle.stat({ bigint: true })) !== key) throw changed();
    return { key, ...indexLibrary(buffer.toString("utf8")) };
  } finally {
    await handle.close();
  }
}

function paginate(rows, page = 1) {
  const n = Number(page);
  if (!Number.isSafeInteger(n) || n < 1) throw fail("BAD_INPUT", "页码无效");
  const start = (n - 1) * PAGE_SIZE;
  const pagecount = Math.ceil(rows.length / PAGE_SIZE);
  const list = rows.slice(start, start + PAGE_SIZE).map(row => ({ ...row.card }));
  return { page: n, pagecount, hasMore: n < pagecount, list };
}

export function createHuangdouRuntime(dataDir) {
  const directory = path.join(dataDir, "huangdou");
  const file = path.join(directory, "library.json");
  let cached, pending;
  let disposed = false;

  async function load() {
    try {
      if (!(await lstat(directory)).isDirectory()) throw fail("BAD_INPUT", "黄豆目录必须是普通目录");
      const stat = await lstat(file, { bigint: true });
      if (!stat.isFile()) throw fail("BAD_INPUT", "黄豆 library.json 必须是普通文件");
      if (stat.size > MAX_BYTES) throw fail("TOO_BIG", "黄豆目录超过 32 MiB");
      return cached?.key === fileKey(stat) ? cached : await readIndex(file, stat);
    } catch (error) {
      if (error.code === "ENOENT") throw fail("NOT_FOUND", MISSING);
      if (error.syscall) throw fail("SOURCE_LOAD", "无法读取黄豆 library.json，请检查挂载与读取权限");
      throw error;
    }
  }

  return {
    file, logs: [],
    dispose() { disposed = true; cached = undefined; },
    async call(method, args = []) {
      if (disposed) throw fail("SOURCE_LOAD", "黄豆目录已关闭");
      if (method === "play") throw fail("NOT_FOUND", "黄豆仅提供本地目录，不含视频");
      pending ??= load().finally(() => { pending = undefined; });
      const index = await pending;
      if (disposed) throw fail("SOURCE_LOAD", "黄豆目录已关闭");
      cached = index;
      switch (method) {
        case "home": {
          const classes = [{ type_id: "all", type_name: "全部" }];
          for (const type of index.types) classes.push({ type_id: "category:" + type, type_name: type });
          return { class: classes, ...paginate(index.rows) };
        }
        case "category": {
          const [tid, page] = args;
          if (tid === "all") return paginate(index.rows, page);
          return paginate(index.rows.filter(row => "category:" + row.category === tid), page);
        }
        case "search": {
          const keyword = text(args[0], 256).toLowerCase();
          return paginate(keyword ? index.rows.filter(row => row.card.vod_name.toLowerCase().includes(keyword)) : [], args[2]);
        }
        case "detail": {
          const row = index.byId.get(String(args[0]));
          if (!row) throw fail("NOT_FOUND", "黄豆目录未收录此剧");
          return { list: [{ ...row.card, vod_play_from: "", vod_play_url: "" }] };
        }
        default: throw fail("BAD_METHOD", "黄豆目录不支持此操作");
      }
    },
  };
}
