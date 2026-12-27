// 本地清晰度转换。只接收上层已核验的文件句柄；清单、分片均不在媒体库写文件。
import { spawn } from "node:child_process";
import { accessSync, constants } from "node:fs";
import path from "node:path";
import { fail } from "./errors.mjs";
import { byteRange } from "./stream.mjs";
import { transcodeEncoderInfo, hardwareDecodeArgs, hardwareScaleFilter, transcodeAttempts } from "./transcode.mjs";
import { videoFields, videoFormat } from "./video-format.mjs";

const ffmpeg = process.env.FFMPEG_PATH || "ffmpeg";
const ffprobe = process.env.FFPROBE_PATH || (path.isAbsolute(ffmpeg)
  ? path.join(path.dirname(ffmpeg), process.platform === "win32" ? "ffprobe.exe" : "ffprobe") : "ffprobe");
const rates = new Map([[720,1800],[480,900],[360,550]]);
const seconds = 4;
const jobs = new Map(), queue = [], cache = new Map();
let active = 0, closing = false, cachedBytes = 0, checked = 0, available = false;

// 健康检查只看可执行文件，硬件探测与真实编码在请求分片时进行。
export function localHlsAvailable() {
  if (Date.now()-checked > 60000) {
    checked = Date.now();
    available = [ffmpeg,ffprobe].every(program => {
      const names = path.isAbsolute(program) ? [program] :
        (process.env.PATH || "").split(path.delimiter).filter(Boolean).map(dir=>path.join(dir,program));
      return names.some(name=>{
        try { accessSync(name, constants.X_OK); return true; } catch { return false; }
      });
    });
  }
  return available && !closing;
}

const stamp = st => [st.dev,st.ino,st.size,st.mtimeMs,st.ctimeMs].join(":");
async function verify(handle,id) {
  const st = await handle.stat();
  if (!st.isFile() || !st.size || stamp(st)!==id) throw fail("NOT_FOUND","本地文件已变更");
}

function evict(key) {
  const old = cache.get(key);
  if (!old) return;
  clearTimeout(old.timer);
  cache.delete(key);
  cachedBytes -= old.size;
}

function remember(key,value) {
  const size = value.body?.length || 0;
  const timer = setTimeout(()=>evict(key),size ? 45000 : 180000).unref();
  cache.set(key,{value,size,timer});
  cachedBytes += size;
  while (cachedBytes > 32*1024*1024 || cache.size>256) evict(cache.keys().next().value);
}

function pump() {
  while (!closing && active < 2 && queue.length) {
    const job = queue.shift();
    clearTimeout(job.timer);
    active++;
    Promise.resolve().then(()=>job.run(job.controller.signal)).then(value=>{
      if (!closing && !job.controller.signal.aborted) remember(job.key,value);
      job.resolve(value);
    },job.reject).finally(()=>{
      active--;
      pump();
    });
  }
}

// 同一文件、档位、分片共享一次工作。最后一个请求离开时才取消，进程关闭后才能释放输入句柄。
async function shared(key,res,run) {
  if (closing || res.destroyed) throw fail("BUSY","本地转码已停止");
  const hit = cache.get(key);
  if (hit) return hit.value;
  let job = jobs.get(key);
  if (!job) {
    if (queue.length>=8) throw fail("BUSY","本地转码队列已满，请稍后重试");
    job = {key,run,clients:0,controller:new AbortController()};
    job.promise = new Promise((resolve,reject)=>Object.assign(job,{resolve,reject}))
      .finally(()=>jobs.delete(key));
    job.cancel = () => {
      const err = fail("BUSY","本地转码已取消或等待超时");
      job.controller.abort(err);
      const i = queue.indexOf(job);
      if (i>=0) {
        clearTimeout(job.timer);
        queue.splice(i,1);
        job.reject(err);
      }
    };
    job.timer = setTimeout(job.cancel,12000);
    jobs.set(key,job);
    queue.push(job);
    pump();
  }
  job.clients++;
  const leave = () => { if (--job.clients===0) job.cancel(); };
  res.once("close",leave);
  try { return await job.promise; }
  finally { res.off("close",leave); }
}

const limits = ["-v","error","-max_alloc","268435456","-threads","1","-max_pixels","33554432"];
const input = ["-protocol_whitelist","fd","-format_whitelist","mov","-fd","3","-i","fd:"];
function execute(program,args,handle,signal,ms,limit) {
  signal.throwIfAborted();
  return new Promise((resolve,reject)=>{
    const child = spawn(program,args,{
      stdio:["ignore","pipe","ignore",handle.fd],
      env:{PATH:process.env.PATH,LIBVA_DRIVER_NAME:process.env.LIBVA_DRIVER_NAME},
    });
    const chunks=[];
    let bytes=0, error;
    const stop = err => {
      error ||= err;
      child.kill("SIGKILL");
    };
    const abort = () => stop(signal.reason);
    const timer = setTimeout(()=>stop(fail("TIMEOUT","本地转码超时")),ms);
    signal.addEventListener("abort",abort,{once:true});
    child.stdout.on("data",chunk=>{
      bytes+=chunk.length;
      if (bytes>limit) stop(fail("TOO_BIG","媒体数据超出分片上限"));
      else chunks.push(chunk);
    });
    child.stdout.on("error",()=>stop(fail("DOWNLOAD","读取本地转码输出失败")));
    child.on("error",()=>{error ||= fail("CODEC_UNSUPPORTED","无法启动本地媒体工具");});
    child.on("close",code=>{
      clearTimeout(timer);
      signal.removeEventListener("abort",abort);
      if (error) reject(error);
      else if (code!==0 || !bytes) reject(fail("CODEC_UNSUPPORTED","本地媒体处理失败，请使用原画"));
      else resolve(Buffer.concat(chunks,bytes));
    });
  });
}

async function inspect(handle,signal) {
  const data = await execute(ffprobe,[...limits,"-show_entries",
    "format=duration:stream=codec_type,codec_name,width,height,duration,avg_frame_rate:stream_disposition=attached_pic:stream="+videoFields,
    "-of","json",...input],handle,signal,10000,256*1024);
  const info = JSON.parse(data);
  const video = info.streams?.find(s=>s.codec_type==="video"&&!s.disposition?.attached_pic);
  const rotated = video?.side_data_list?.some(s=>Math.abs(s.rotation)%180===90);
  const width = rotated ? video.height : video?.width;
  const height = rotated ? video.width : video?.height;
  const duration = Number(video?.duration) || Number(info.format?.duration);
  if (!(width>0 && height>0 && duration>0 && duration<=86400))
    throw fail("CODEC_UNSUPPORTED","视频尺寸或时长无效，请使用原画");
  const [n,d] = String(video.avg_frame_rate).split("/").map(Number);
  const fps = n/d>0 ? Math.min(30,Math.max(1,Math.round(n/d))) : 25;
  // 末尾不足一帧的舍入余量并到上一段，避免产生只有音轨的末段。
  const count = Math.max(1,Math.ceil((duration-Math.max(0.1,1/fps))/seconds));
  return {width,height,duration,codec:video.codec_name,format:videoFormat(video),rotated,fps,count};
}

function playlist(meta,authSuffix) {
  const last = meta.duration-(meta.count-1)*seconds;
  const lines = ["#EXTM3U","#EXT-X-VERSION:3","#EXT-X-PLAYLIST-TYPE:VOD",
    "#EXT-X-TARGETDURATION:"+Math.ceil(Math.max(seconds,last)),"#EXT-X-MEDIA-SEQUENCE:0","#EXT-X-INDEPENDENT-SEGMENTS"];
  if (authSuffix && (!/^\?at=[^\s#]*$/.test(authSuffix) || meta.count*authSuffix.length>8*1024*1024))
    throw fail("BAD_INPUT","分片认证参数无效");
  for(let i=0;i<meta.count;i++){
    lines.push("#EXTINF:"+(i===meta.count-1 ? last : seconds).toFixed(6)+",", i+".ts"+authSuffix);
  }
  return Buffer.from([...lines,"#EXT-X-ENDLIST",""].join("\n"));
}

function ffmpegArgs(meta,height,index,encoder) {
  const start = seconds*index;
  const width = meta.width<=meta.height ? height : Math.round(height*meta.width/meta.height/2)*2;
  const h = meta.width<=meta.height ? Math.round(height*meta.height/meta.width/2)*2 : height;
  if (Math.max(width,h)>4096) throw fail("BAD_INPUT","视频长宽比不适合此档位");
  const bitrate = rates.get(height);
  const args = ["-nostdin",...limits,"-filter_threads","1"];
  const vaapi = encoder.active==="vaapi";
  const decoder=encoder.configured==="adaptive"?encoder.decoder:
    vaapi&&meta.codec==="hevc"&&encoder.hevcDecoder==="vaapi"&&!meta.rotated?"vaapi":"software";
  const hwDecode=decoder==="vaapi"||decoder==="qsv";
  if (hwDecode) args.push(...hardwareDecodeArgs(decoder,meta.codec));
  else if(vaapi) args.push("-vaapi_device",encoder.device);
  args.push("-ss",String(start),...input,"-t",String(Math.min(meta.duration-start,index===meta.count-1?seconds+1:seconds)),
    "-map","0:V:0","-map","0:a:0?","-map_metadata","-1","-r",String(meta.fps),"-fps_mode","cfr","-bf","0");
  if (hwDecode) {
    args.push("-vf",hardwareScaleFilter(decoder,width,h));
    if(decoder==="qsv")args.push("-c:v","h264_qsv","-preset","veryfast","-b:v",bitrate+"k");
    else args.push("-c:v","h264_vaapi","-b:v",bitrate+"k");
  } else if (vaapi) {
    const filter="format=nv12,hwupload,scale_vaapi=w="+width+":h="+h+":format=nv12";
    args.push("-vf",filter,"-c:v","h264_vaapi","-b:v",bitrate+"k");
  } else {
    args.push("-vf","scale="+width+":"+h+":flags=fast_bilinear,format=yuv420p");
    if (encoder.active==="qsv") args.push("-c:v","h264_qsv","-preset","veryfast","-b:v",bitrate+"k");
    else args.push("-c:v","libx264","-threads:v","2","-preset","veryfast","-crf","23");
  }
  // 32 kHz AAC 每 4 秒恰好 125 帧，去掉每次独立编码产生的前导帧，PTS 在分片间连续。
  args.push("-maxrate",bitrate+"k","-bufsize",bitrate*2+"k","-c:a","aac","-ac","2","-ar","32000","-b:a","96k",
    "-bsf:a","noise=drop=lt(pts\\,0)","-muxdelay","0","-mpegts_copyts","1",
    "-output_ts_offset",String(start),"-f","mpegts","pipe:1");
  return {args,decoder,encoder:vaapi?"h264_vaapi":encoder.active==="qsv"?"h264_qsv":"libx264"};
}

async function encode(meta,height,index,read,signal,record) {
  async function run(info,fallback=false) {
    const {args,encoder,decoder}=ffmpegArgs(meta,height,index,info);
    const body=await read(handle=>execute(ffmpeg,args,handle,signal,25000,6*1024*1024));
    // 只记录实际产出视频的解码和编码组合，命中已有分片缓存不重复计数。
    if(record)setImmediate(()=>{
      try { record({decoder,encoder,fallback}); } catch { /* 诊断不得切换编码器或阻断播放 */ }
    });
    return {body,encoder,decoder};
  }
  const info=transcodeEncoderInfo(meta.format);
  const attempts=transcodeAttempts(info);
  for (const [index,choice] of attempts.entries()) {
    try{return await run(choice,index>0||choice.active==="x264"&&["auto","qsv","vaapi","adaptive"].includes(info.configured));}
    catch(error){
      if(index+1===attempts.length||error.code!=="CODEC_UNSUPPORTED"||signal.aborted)throw error;
    }
  }
}

// 预览与画质转换共用文件身份、并发和内存上限。只解码已打开文件的开头，不启动整段转码。
async function preview(meta,read,signal) {
  const scale = "scale='min(800,iw)':'min(800,ih)':force_original_aspect_ratio=decrease:flags=fast_bilinear";
  async function frame(start,filter) {
    const args = ["-nostdin",...limits,"-filter_threads","1","-ss",String(start),"-t","3",...input,
      "-map","0:V:0","-an","-sn","-dn","-map_metadata","-1","-vf",filter,
      "-frames:v","1","-threads:v","1","-c:v","mjpeg","-q:v","4","-f","image2pipe","pipe:1"];
    const body=await read(handle=>execute(ffmpeg,args,handle,signal,4500,1024*1024));
    return {body};
  }
  try {
    // 跳过常见的片头黑场，有限时间内每五帧检查一次，首个非黑画面即可结束。
    return await frame(Math.min(1,meta.duration/3),
      "select='not(mod(n,5))',"+scale+",format=yuv420p,blackframe=amount=0:threshold=24,"+
      "metadata=mode=select:key=lavfi.blackframe.pblack:value=97:function=less");
  } catch (error) {
    // 极短视频可能只有一帧，跳转后无画面。仅从同一文件的起点再取一次。
    if (error.code!=="CODEC_UNSUPPORTED" || signal.aborted) throw error;
    return frame(0,scale);
  }
}

export async function serveLocalHls({req,res,handle,stat,reopen,height,file,authSuffix="",recordEncode}) {
  if (!["GET","HEAD"].includes(req.method)) throw fail("BAD_METHOD","仅支持 GET 或 HEAD");
  const segment=/^(0|[1-9]\d{0,4})\.ts$/.exec(file);
  if(file!=="info"&&file!=="preview.jpg"&&(!rates.has(height)||(!segment&&file!=="index.m3u8")))throw fail("BAD_INPUT","本地清晰度或分片无效");
  if(!localHlsAvailable())throw fail("CODEC_UNSUPPORTED","本地转码不可用");
  const id=stamp(stat);
  await verify(handle,id);
  let used=false;
  // FFmpeg 继承的 fd 与父进程共享游标。探测后或硬件回退时须用重新核验的独立只读句柄。
  async function read(fn) {
    const source=used?await reopen():handle;
    used=true;
    try {
      await verify(source,id);
      const output=await fn(source);
      await verify(source,id);
      return output;
    } finally { if(source!==handle)await source.close(); }
  }
  const meta=await shared(id,res,signal=>read(input=>inspect(input,signal)));
  const headers={"cache-control":"private, no-store","x-content-type-options":"nosniff"};
  let body;
  if(file==="preview.jpg"){
    headers["content-type"]="image/jpeg";
    const key=id+"/preview";
    if(req.method==="HEAD"&&!cache.has(key)){res.writeHead(200,headers);res.end();return;}
    body=(await shared(key,res,signal=>preview(meta,read,signal))).body;
  }else if(file==="info"){
    const {width,height,duration}=meta;
    headers["content-type"]="application/json; charset=utf-8";
    body=Buffer.from(JSON.stringify({width,height,duration}));
  }else{
    if(height>=Math.min(meta.width,meta.height))throw fail("BAD_INPUT","请选择低于原画的清晰度");
    if(!segment){
      headers["content-type"]="application/vnd.apple.mpegurl; charset=utf-8";
      body=playlist(meta,authSuffix);
    }else{
      const index=Number(segment[1]);
      if(index>=meta.count)throw fail("NOT_FOUND","本地分片不存在");
      headers["content-type"]="video/mp2t";
      headers["accept-ranges"]="bytes";
      const key=[id,height,index].join("/");
      if(req.method==="HEAD"&&!cache.has(key)){res.writeHead(200,headers);res.end();return;}
      const result=await shared(key,res,signal=>encode(meta,height,index,read,signal,recordEncode));
      headers["x-local-encoder"]=result.encoder;
      headers["x-local-decoder"]=result.decoder;
      body=result.body;
    }
  }
  if(res.destroyed)return;
  await verify(handle,id);
  const range=segment && req.headers.range;
  if(range) {
    const bounds=byteRange(range,body.length);
    if(!bounds){res.writeHead(416,{...headers,"content-range":"bytes */"+body.length});res.end();return;}
    const [a,b]=bounds;
    headers["content-range"]="bytes "+a+"-"+b+"/"+body.length;
    body=body.subarray(a,b+1);
  }
  res.writeHead(range?206:200,{...headers,"content-length":body.length});
  res.end(req.method==="HEAD"?undefined:body);
}

export async function shutdownLocalHls() {
  closing=true;
  for(const job of jobs.values())job.cancel();
  await Promise.allSettled([...jobs.values()].map(job=>job.promise));
  for(const key of cache.keys())evict(key);
}
