// 独立探测只用当前样本的直连图片。绕过在线和本地缓存，不带账号、播放会话或用户请求头。
import { fail } from "./errors.mjs";
import { safeFetch } from "./net.mjs";
import { imageType } from "./poster-cache.mjs";
import { toJpeg } from "./library-metadata.mjs";
import { readResponseLimited } from "./sources/runtime.mjs";
import { directPosterHeaders, directPosterHostMatches } from "./sources/poster-direct-rules.mjs";

const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";
const MAX_BYTES = 8 * 1024 * 1024;
const invalid = () => fail("CODEC_UNSUPPORTED","海报内容损坏或无法解码");

export async function probeDirectPoster({source,poster,url,signal,request=safeFetch}) {
  if (!directPosterHostMatches(source,poster,url)) throw fail("NOT_FOUND","没有可核验的直连海报");
  const timeout = AbortSignal.timeout(12000);
  const stop = signal ? AbortSignal.any([signal,timeout]) : timeout;
  const headers = {"user-agent":UA, "accept-encoding":"identity", "cache-control":"no-cache",
    ...directPosterHeaders(source,poster,url)};
  const href = new URL(url).href;
  let bytes;
  try {
    stop.throwIfAborted();
    const response = await request(href,{headers,signal:stop,timeoutMs:6500,
      allowPrivate:false,strictGlobal:true,redirect:"manual"});
    if (response.status !== 200 || response.redirected || (response.url && response.url !== href) ||
        response.headers.has("content-range")) {
      response.discard?.();
      throw fail("SOURCE_LOAD","海报请求未成功");
    }
    const type = (response.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
    if (!["image/jpeg","image/png","image/webp","image/avif"].includes(type)) {
      response.discard?.();
      throw invalid();
    }
    bytes = await readResponseLimited(response,{signal:stop,maxBytes:MAX_BYTES,timeoutMs:6500,label:"海报"});
    if (imageType(bytes) !== type) throw invalid();
  } catch (error) {
    signal?.throwIfAborted();
    if (timeout.aborted || error?.code === "TIMEOUT") throw fail("TIMEOUT","海报请求超时");
    if (error?.code === "TOO_BIG") throw fail("TOO_BIG","海报超过大小限制");
    if (error?.code === "CODEC_UNSUPPORTED") throw invalid();
    throw fail("SOURCE_LOAD","海报请求未成功");
  }

  // 与下载附件同一套单帧解码限制。FFmpeg 仅允许管道输入，限制像素、内存、输出和时间。
  signal?.throwIfAborted();
  try { await toJpeg(bytes,process.env.FFMPEG_PATH || "ffmpeg",false); }
  catch { throw invalid(); }
  signal?.throwIfAborted();
  return bytes;
}
