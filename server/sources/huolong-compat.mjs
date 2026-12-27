import { spawn } from "node:child_process";
import { fail } from "../errors.mjs";
import { h264Args, transcodeEncoderInfo } from "../transcode.mjs";
import { safeFetch, PRIVATE_FETCH_ALLOWED } from "../net.mjs";
import { readResponseLimited } from "./runtime.mjs";

let running=0;
// 只转换播放器当前需要的 HEVC 分段。保留各分段原时间戳，避免切段时音画从零开始。
function encode(input,info,signal) {
  const args=h264Args({kind:"hevc-stream",hasAudio:true},{encoder:info.active,hevcDecoder:info.hevcDecoder});
  args.splice(args.indexOf("-i"),0,"-protocol_whitelist","pipe","-copyts","-f","mpegts");
  if(info.active==="x264" && !args.includes("-threads")) args.push("-threads","2");
  args.push("-bf","0","-mpegts_copyts","1","-muxdelay","0","-f","mpegts","pipe:1");
  return new Promise((resolve,reject)=>{
    const child=spawn(process.env.FFMPEG_PATH||"ffmpeg",args,{stdio:["pipe","pipe","ignore"],signal,timeout:30000});
    let length=0;
    const chunks=[];
    child.on("error",reject);
    child.stdin.on("error",()=>{});
    child.stdout.on("data",chunk=>{
      length+=chunk.length;
      if(length>24*1024*1024) child.kill("SIGKILL");
      else chunks.push(chunk);
    });
    child.on("close",code=>{
      if(code!==0 || !length || length%188) reject(fail("UPSTREAM","火龙分段转码失败"));
      else resolve(Buffer.concat(chunks));
    });
    child.stdin.end(input);
  });
}

export async function serveCompatibleSegment(req,res,url) {
  if(running>=2) throw fail("BUSY","分段转码繁忙");
  const controller=new AbortController();
  const cancel=()=>controller.abort();
  res.once("close",cancel);
  running++;
  try {
    const signal=controller.signal;
    const upstream=await safeFetch(url,{signal,redirect:"manual",timeoutMs:20000,allowPrivate:PRIVATE_FETCH_ALLOWED});
    if(upstream.status!==200) {upstream.discard();throw fail("UPSTREAM","火龙分段暂不可用");}
    const input=await readResponseLimited(upstream,{maxBytes:24*1024*1024,signal,timeoutMs:20000});
    if(!input.length || input.length%188 || input[0]!==0x47) throw fail("UPSTREAM","分段不完整");
    const info=transcodeEncoderInfo();
    const output=await encode(input,info,signal).catch(e=>{
      if(signal.aborted || info.active==="x264") throw e;
      return encode(input,{active:"x264"},signal);
    });
    res.writeHead(200,{"content-type":"video/mp2t","content-length":output.length,"cache-control":"private, no-store"});
    res.end(output);
  } finally {
    res.off("close",cancel);
    running--;
  }
}
