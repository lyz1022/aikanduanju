// 只采纳视频轨自己的像素格式，分辨率、源标签和 CPU 型号都不能证明位深。
import {spawn} from 'node:child_process';
import path from 'node:path';

const formats=new Map([['yuv420p',8],['nv12',8],['yuv420p10le',10],['p010le',10]]);
export const videoFields='profile,pix_fmt,bits_per_raw_sample:stream_side_data=rotation';
export function videoFormat(video){
  const codec=String(video?.codec_name||'').toLowerCase();
  const profile=String(video?.profile||''),pixFmt=String(video?.pix_fmt||'');
  const raw=Number(video?.bits_per_raw_sample||0);
  const rotated=video?.side_data_list?.some(row=>row?.rotation!=null&&Number(row.rotation)!==0)??false;
  let bitDepth=formats.get(pixFmt)||0;
  // 保守处理冲突、非 4:2:0、旋转及未验证的 profile，不让 FFmpeg 猜测硬解能力。
  if(rotated||raw!==0&&raw!==bitDepth||
     !(codec==='h264'&&bitDepth===8&&['Constrained Baseline','Baseline','Main','High'].includes(profile)||
       codec==='hevc'&&(bitDepth===8&&profile==='Main'||bitDepth===10&&profile==='Main 10')))bitDepth=0;
  return {codec,profile,pixFmt,bitDepth,rotated};
}

// 快启任务只读已缓冲的 MP4 头部。既不重新访问上游，也不消耗即将交给 FFmpeg 的流。
// 无法证明位深时保留软件解码，已核验的硬件编码仍可使用。仅自适应模式会触发此探测。
export async function stagedFormat(staged,signal){
  const fallback={codec:'hevc',bitDepth:0};
  if(staged.kind==='vvc')return {codec:'vvc'};
  const streaming=staged.kind==='hevc-stream';
  if(signal.aborted||!(streaming?Buffer.isBuffer(staged.head)&&staged.head.length:
     staged.kind==='hevc'&&path.isAbsolute(staged.mp4File||'')))return fallback;
  const ffmpeg=process.env.FFMPEG_PATH||'ffmpeg';
  const bin=process.env.FFPROBE_PATH||(path.isAbsolute(ffmpeg)?
    path.join(path.dirname(ffmpeg),process.platform==='win32'?'ffprobe.exe':'ffprobe'):'ffprobe');
  return new Promise(resolve=>{
    const args=['-v','error','-protocol_whitelist',streaming?'pipe':'file','-f','mov','-select_streams','V:0',
      '-threads','1','-show_entries','stream=codec_name,'+videoFields,'-of','json',streaming?'pipe:0':staged.mp4File];
    let child;
    try{child=spawn(bin,args,{windowsHide:true,stdio:[streaming?'pipe':'ignore','pipe','ignore']});}
    catch{return resolve(fallback);}
    let text='',failed=false;
    const stop=()=>{failed=true;child.kill('SIGKILL');};
    const timer=setTimeout(stop,3000);timer.unref();
    signal.addEventListener('abort',stop,{once:true});
    child.once('error',()=>{failed=true;});
    child.stdout.on('error',stop);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data',chunk=>{
      if(text.length+chunk.length>65536)stop();
      else text+=chunk;
    });
    child.once('close',code=>{
      clearTimeout(timer);
      signal.removeEventListener('abort',stop);
      if(!failed&&!signal.aborted&&code===0){
        try{
          const meta=videoFormat(JSON.parse(text).streams?.[0]);
          if(meta.codec==='hevc')return resolve(meta);
        }catch{/* 不完整的 moov 不能作为硬解依据。 */}
      }
      resolve(fallback);
    });
    if(streaming){
      child.stdin.on('error',e=>{if(e.code!=='EPIPE')stop();});
      child.stdin.end(staged.head);
    }
  });
}
