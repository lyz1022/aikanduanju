import { open } from "node:fs/promises";
import { probeMp4Head } from "./mp4.mjs";

const BLOCK = 2 * 1024 * 1024;

// 本站代理把开放式 Range 限为一块。部分 FFmpeg 版本见到首块 EOF 就成功退出，
// 因此直封装的 MP4 要根据 Content-Range 主动续传，并在发布前核对整个文件。
export async function downloadMp4({ selfBase, route, token, tmp, signal, progress, beforeWrite }) {
  if (!route.startsWith("/api/media?")) throw new Error("无效的站内媒体地址");
  const url = new URL(route, selfBase);
  const file = await open(tmp, "wx");
  let offset = 0, total = 0, etag;
  try {
    do {
      signal.throwIfAborted();
      const end = Math.min(offset + BLOCK, total || Infinity) - 1;
      const headers = { Range: "bytes=" + offset + "-" + end, "Accept-Encoding": "identity" };
      if (token) headers.Authorization = "Bearer " + token;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 60000);
      try {
        const res = await fetch(url, { headers, redirect: "error", signal: AbortSignal.any([signal, controller.signal]) });
        const range = res.headers.get("content-range");
        const length = Number(res.headers.get("content-length"));
        const tag = res.headers.get("etag");
        if (offset && etag && tag && tag !== etag) throw new Error("分集内容已变化");
        if (!offset) etag = tag;
        let limit;
        if (res.status === 206) {
          const m = /^bytes (\d+)-(\d+)\/(\d+)$/i.exec(range || "");
          if (!m || Number(m[1]) !== offset || Number(m[2]) > end || Number(m[2]) < offset ||
              Number(m[2]) >= Number(m[3]) || (total && total !== Number(m[3]))) {
            throw new Error("媒体分块范围与预期不一致");
          }
          total = Number(m[3]);
          limit = Number(m[2]) + 1;
        } else if (res.status === 200 && !offset && !range) {
          // 不支持 Range 的源只接受长度明确的完整响应。
          limit = total = length;
        } else throw new Error("无法续传媒体分块，HTTP " + res.status);
        if (!Number.isSafeInteger(total) || total < 8 || (length && length !== limit - offset))
          throw new Error("无法确认分集长度");
        if(beforeWrite)await beforeWrite(total,offset);
        for await (const chunk of res.body) {
          signal.throwIfAborted();
          if (offset + chunk.byteLength > limit) throw new Error("媒体分块超长");
          await file.writeFile(chunk);
          offset += chunk.byteLength;
          progress(offset, total);
        }
        if (offset !== limit) throw new Error("媒体分块不完整");
      } finally {
        clearTimeout(timer);
        controller.abort();
      }
    } while (offset < total);
    if ((await file.stat()).size !== total) throw new Error("下载文件长度不匹配");
  } finally { await file.close(); }
  const reader = await open(tmp, "r");
  try {
    const head = Buffer.alloc(32);
    const { bytesRead } = await reader.read(head);
    if (!probeMp4Head(head.subarray(0, bytesRead)).ok) throw new Error("下载内容不是 MP4");
  } finally { await reader.close(); }
}
