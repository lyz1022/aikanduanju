import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempSync,rmSync,readFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {videoFormat,stagedFormat} from '../video-format.mjs';
import {probeSamples} from '../transcode-formats.mjs';

test('转码判定只接受轨道自身的格式和位深，不凭文件名、分辨率或容器类型硬解',()=>{
  const track={codec_name:'hevc',profile:'Main 10',pix_fmt:'yuv420p10le',bits_per_raw_sample:'10'};
  assert.equal(videoFormat(track).bitDepth,10);
  for(const delta of [{profile:'Main'}, {bits_per_raw_sample:8}, {codec_name:'h264'},
    {pix_fmt:'yuv422p10le'}, {pix_fmt:'none'}, {side_data_list:[{rotation:-90}]}, {profile:null}]){
    assert.equal(videoFormat({...track,...delta}).bitDepth,0);
  }
  const avc={codec_name:'h264',pix_fmt:'yuv420p',profile:'High'};
  assert.equal(videoFormat(avc).bitDepth,8);
  assert.equal(videoFormat({...avc,profile:'High 10'}).bitDepth,0);
  assert.equal(videoFormat({...avc,profile:'Main',bits_per_raw_sample:'N/A'}).bitDepth,0);
  assert.equal(videoFormat({codec_name:'vvc',width:3840}).bitDepth,0);
});

test('实测 HEVC 文件和快启头分别识别 Main 与 Main10，缓冲区不变，探测不向上游取流',async t=>{
  const dir=mkdtempSync(path.join(os.tmpdir(),'aikan-probe-'));
  t.after(()=>rmSync(dir,{force:true,recursive:true}));
  const signal=new AbortController().signal;
  for(const depth of [8,10]){
    const mp4File=path.join(dir,'clip-'+depth+'.mp4');
    execFileSync('ffmpeg',['-v','error','-nostdin','-f','hevc','-i','pipe:0','-c:v','copy','-tag:v','hvc1','-movflags','+faststart',mp4File],
      {input:Buffer.from(probeSamples['hevc_'+depth],'base64'),timeout:5000});
    const meta=await stagedFormat({kind:'hevc',mp4File},signal);
    assert.equal(meta.bitDepth,depth);
    const head=readFileSync(mp4File),copy=Buffer.from(head);
    assert.deepEqual(await stagedFormat({kind:'hevc-stream',head,stream:{read(){assert.fail('不能发新请求');}}},signal),meta);
    assert.deepEqual(head,copy);
  }
  assert.deepEqual(await stagedFormat({kind:'vvc'},signal),{codec:'vvc'});
  assert.equal((await stagedFormat({kind:'hevc-stream',head:Buffer.alloc(25)},signal)).bitDepth,0);
  assert.equal((await stagedFormat({kind:'hevc-stream',head:Buffer.alloc(20)},AbortSignal.abort())).bitDepth,0);
});
