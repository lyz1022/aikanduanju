import test from 'node:test';
import assert from 'node:assert/strict';
import {h264Args, resetTranscodeEncoderCache, transcodeEncoderInfo} from '../transcode.mjs';

const gpu={encoder:'vaapi',hevcDecoder:'vaapi'};
test('HEVC 文件与流式播放在输入前指定 VAAPI，显存内转换，音轨直接复制',()=>{
  for(const kind of ['hevc','hevc-stream']){
    const args=h264Args({kind,mp4File:'video.mp4',hasAudio:true},gpu);
    assert.ok(args.indexOf('-hwaccel')>=0 && args.indexOf('-hwaccel')<args.indexOf('-i'));
    assert.equal(args[args.indexOf('-i')+1],kind==='hevc'?'video.mp4':'pipe:0');
    assert.equal(args[args.indexOf('-hwaccel_output_format')+1],'vaapi');
    assert.equal(args[args.indexOf('-vf')+1],'scale_vaapi=format=nv12');
    assert.equal(args[args.indexOf('-c:v')+1],'h264_vaapi');
    assert.equal(args[args.indexOf('-c:a')+1],'copy');
    assert.ok(!args.join(' ').includes('hwupload'));
  }
});
test('VVC 不误用 HEVC 硬解，软件帧上传核显编码，软解 HEVC 也能独立硬编',()=>{
  for(const [staged,options] of [[{kind:'vvc',vFile:'in.vvc',frameRate:'25/1'},gpu],
    [{kind:'hevc-stream'},{...gpu,hevcDecoder:'software'}]]) {
    const args=h264Args(staged,options);
    assert.ok(!args.includes('-hwaccel'));
    assert.ok(args.includes('format=nv12,hwupload')&&args.includes('h264_vaapi'));
  }
  const cpu=h264Args({kind:'hevc-stream'},{encoder:'x264',hevcDecoder:'vaapi'});
  assert.ok(cpu.includes('libx264')&&!cpu.includes('-hwaccel'));
});
test('仅配置请求不代表硬件可用，软件模式不声明核显解码',t=>{
  const saved={...process.env};
  t.after(()=>{process.env=saved;resetTranscodeEncoderCache();});
  process.env.TRANSCODE_ENCODER='x264';
  process.env.TRANSCODE_HEVC_HWACCEL='vaapi';
  resetTranscodeEncoderCache();
  const info=transcodeEncoderInfo();
  assert.equal(info.hardware,false);
  assert.equal(info.hevcDecoder,'software');
  assert.equal(info.vvcDecoder,'software');
});
