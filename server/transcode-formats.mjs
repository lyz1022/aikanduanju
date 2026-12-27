// 仅允许使用部署指定的渲染节点。网页不能传入设备路径、输入文件、编码器名称或 FFmpeg 参数。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const renderNode = process.env.VAAPI_DEVICE || '/dev/dri/renderD128';
const linuxNode = process.platform === 'linux' && /^\/dev\/dri\/renderD\d+$/.test(renderNode);
const backends = ['qsv', 'vaapi'];

// 本机生成的 320×192 纯蓝画面，每条 5 帧。去除编码器信息 SEI，位深、帧数由本机 ffprobe 测试复核。
// ffmpeg -f lavfi -i color=c=blue:s=320x192:r=25 -frames:v 5 -pix_fmt yuv420p -c:v libx264
//   -threads 1 -bsf:v filter_units=remove_types=6 -f h264 pipe:1
// HEVC 为 yuv420p 或 yuv420p10le，libx265 -x265-params pools=none:frame-threads=1:log-level=error
//   -bsf:v 'filter_units=remove_types=39|40' -f hevc pipe:1。设备不必先支持 HEVC 编码才能检测解码。
export const probeSamples = Object.freeze({
  h264_8:'AAAAAWdkAAys2UFBmwEQAAADABAAAAMDIPFCmWAAAAABaOvjyyLAAAABZYiEADP//t8y+BTWhQ50QjNkdLzCXHY3F3KsUvzWH9LQYLIgABA9KsDkJ8vO6iUAgQAAD0C8gRXBZSCA7IEAAAABQZokbEK//jhAAD0gAAAAAUGeQniF/wACbwAAAAEBnmF0Qr8AA1IAAAABAZ5jakK/AANT',
  hevc_8:'AAAAAUABDAH//wFgAAADAJAAAAMAAAMAPJWYCQAAAAFCAQEBYAAAAwCQAAADAAADADygCggMFllZpJMrwFoCAAADAAIAAAMAMhAAAAABRAHBcrQiQAAAASgBrx2A98+hP/5S1o8OAep1rr6zWG148ECGSYwAAAMAAAMAAA8IAAAAAQIB0CFJ4QxjsPmIlQeEAAAAAQIB4ESVeGEki4AUEAAAAAEAAeAk/X6LCmCJgCRgAAAAAQAB4Ga1/UYUQImAJGA=',
  hevc_10:'AAAAAUABDAH//wIgAAADAJAAAAMAAAMAPJWYCQAAAAFCAQECIAAAAwCQAAADAAADADygCggME2WVmkkyvAWgIAAAAwAgAAADAyEAAAABRAHBcrQiQAAAASgBrx2A98/Jj/+xjaPOtx7zV5kHl8CYqY/vGC8B2lmAAAADAAADAAGhAAAAAQIB0CFJ4QxjsPmIlQeEAAAAAQIB4ESVeGEki4AUEAAAAAEAAeAk/X6LCmCJgCRgAAAAAQAB4Ga1/UYUQImAJGA=',
});

export function hardwareDecodeArgs(decoder, codec) {
  if (!['h264','hevc'].includes(codec)) return [];
  if (decoder === 'vaapi') return ['-hwaccel','vaapi','-hwaccel_device',renderNode,'-hwaccel_output_format','vaapi'];
  if (decoder === 'qsv') {
    // 限定硬件实现和设备帧，避免把自动回退的 CPU 解码误记为 QSV。
    const device = 'qsv=akq:hw' + (linuxNode ? ',child_device=' + renderNode : '');
    return ['-init_hw_device',device,'-hwaccel','qsv','-hwaccel_device','akq',
      '-hwaccel_output_format','qsv','-c:v',codec+'_qsv'];
  }
  return [];
}

export function hardwareScaleFilter(decoder, width, height) {
  if (!backends.includes(decoder)) throw new Error('未知硬件缩放方式');
  let size = '';
  if (width !== undefined || height !== undefined) {
    if (![width,height].every(v => Number.isInteger(v) && v > 0 && v <= 4096)) throw new Error('缩放尺寸无效');
    size = 'w='+width+':h='+height+':';
  }
  return 'scale_'+decoder+'='+size+'format=nv12';
}

// 型号只用于说明。驱动能否执行某个格式必须由实际试转决定。
export function deviceReference() {
  const safeName = text => typeof text === 'string' && /^[\w .()+@-]{1,128}$/.test(text) ? text.trim() : '';
  let model='', vendor='', driver='';
  if (linuxNode && fs.existsSync(renderNode)) {
    const dir='/sys/class/drm/'+path.basename(renderNode)+'/device/';
    const field = name => {
      try { return fs.readFileSync(dir+name, 'utf8').trim(); } catch { return ''; }
    };
    model = safeName(field('product_name'));
    vendor = ({'0x8086':'Intel','0x1002':'AMD','0x10de':'NVIDIA'})[field('vendor')] || '';
    try { driver = safeName(path.basename(fs.readlinkSync(dir+'driver'))); } catch {}
  }
  if (!model) {
    const cpu = safeName(os.cpus()?.[0]?.model);
    if (cpu) model = 'CPU · '+cpu;
  }
  return { model, vendor, driver };
}

const unavailable = reason => ({ available:false, transcode:false, reason });
const formatKeys = [...Object.keys(probeSamples), 'vvc'];

// 同一格式先试完整链路。若输出端或缩放不可用，独立下载到内存并核对五帧长度，分清解码与编码。
export function trialFormat(key, backend, {run, encodeArgs, canEncode, decodeOnly=true}) {
  const codec=key==='h264_8'?'h264':'hevc';
  const sample=Buffer.from(probeSamples[key], 'base64');
  const prefix=[...hardwareDecodeArgs(backend,codec),'-f',codec,'-i','pipe:0','-frames:v','5'];
  if (canEncode) {
    // 要求编码器实际输出五帧。只读到头部、疏漏某帧或仅成功初始化设备都不能算通过。
    const size=decodeOnly?[256,144]:[];
    const progress=run([...prefix,...encodeArgs(backend,true,...size),'-progress','pipe:1','-f','null','-'],sample)?.toString();
    if (/^frame=5$/m.test(progress) && /^progress=end$/m.test(progress))
      return {available:true,transcode:true,reason:''};
  }
  if (decodeOnly) {
    const ten=key==='hevc_10';
    const output=run([...prefix,'-vf','hwdownload,format='+(ten?'p010le':'nv12'),
      '-c:v','rawvideo','-threads','1','-f','rawvideo','pipe:1'],sample);
    if (output?.length===320*192*5*(ten?3:1.5)) return {available:true,transcode:false,
      reason:canEncode?'硬解通过，缩放或转码试验未通过':'硬解通过，缺少可用的同设备编码器'};
  }
  return unavailable('本次硬解试验未通过');
}

function adaptiveRoute(encoders, status) {
  const capable = name => encoders?.[name]?.available===true;
  const decoder = backends.find(name => capable(name) && status?.[name]?.available===true &&
    status[name].transcode===true) || 'software';
  const encoder = decoder!=='software' ? decoder : backends.find(capable) || 'x264';
  return {decoder, encoder};
}

export function probeFormats({encoders, hevc, disabled, run, encodeArgs}) {
  const formats={};
  for (const key of formatKeys) {
    const result={};
    for (const backend of backends) {
      const reason = key==='vvc' ? 'VVC 由软件解码' :
        key.startsWith('hevc') && !hevc ? '部署配置已关闭 HEVC 转码' : disabled[backend];
      result[backend] = reason ? unavailable(reason) :
        trialFormat(key,backend,{run,encodeArgs,canEncode:encoders[backend].available});
    }
    formats[key] = {...result,...adaptiveRoute(encoders,result)};
  }
  return formats;
}

const route = (encoder,decoder='software') => ({encoder,decoder});
export function formatRoutes(info, caps, hevcEnabled) {
  return Object.fromEntries(formatKeys.map(key => [key,
    key==='vvc' || (!hevcEnabled && key.startsWith('hevc')) ?
      route(info.active) : adaptiveRoute(caps,caps?.formats?.[key])
  ]));
}

function identify(meta) {
  const {codec,bitDepth,rotated}=meta;
  const fmt=meta.pixFmt ?? meta.pix_fmt;
  if (rotated || typeof meta.profile!=='string' && meta.profile!=null) return;
  const profile=(meta.profile||'').toLowerCase().replace(/[ -]/g,'');
  if (bitDepth===8 && ['yuv420p','nv12'].includes(fmt)) {
    if (codec==='h264' && ['','baseline','constrainedbaseline','main','high'].includes(profile)) return 'h264_8';
    if (codec==='hevc' && ['','main'].includes(profile)) return 'hevc_8';
  }
  if (bitDepth===10 && codec==='hevc' && ['yuv420p10le','p010le'].includes(fmt) &&
      ['','main10'].includes(profile)) return 'hevc_10';
}

// 只读快照；同一转码任务中途不重新读取正在变化的全局设置。
export function selectForInput(snapshot, meta={}) {
  if (snapshot.configured!=='adaptive') {
    const decoder = meta.codec==='hevc' && !meta.rotated ? snapshot.hevcDecoder : 'software';
    return {...snapshot, decoder:decoder||'software', hevcDecoder:decoder||'software'};
  }
  const key=identify(meta);
  const {encoder,decoder}=key&&snapshot.formats?.[key] || route(snapshot.active);
  return {...snapshot,active:encoder,hardware:encoder!=='x264',decoder,
    hevcDecoder:meta.codec==='hevc'?decoder:'software',
    device:encoder==='vaapi'?renderNode:encoder==='qsv'?'/dev/dri':''};
}

export function transcodeAttempts(info) {
  const result=[info];
  if (info.active==='x264') return result;
  const software={...info,decoder:'software',hevcDecoder:'software'};
  if (info.configured==='adaptive' && backends.includes(info.decoder)) result.push(software);
  result.push({...software,active:'x264',hardware:false,device:''});
  return result;
}
