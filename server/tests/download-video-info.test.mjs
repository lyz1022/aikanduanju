import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { probeDownloadVideoInfo, VIDEO_INFO_HEAD_BYTES } from "../download-video-info.mjs";

function words(...values) {
  const data = Buffer.alloc(values.length * 4);
  values.forEach((value, i) => data.writeUInt32BE(value, i * 4));
  return data;
}

function box(type, ...parts) {
  const body = Buffer.concat(parts);
  return Buffer.concat([words(body.length + 8), Buffer.from(type), body]);
}

const ftyp = box("ftyp", Buffer.from("isom"), words(0));
const header = (...children) => Buffer.concat([ftyp, box("moov", ...children)]);
function track({
  entry = "hvc1", config = box("hvcC", Buffer.from([1]), Buffer.alloc(22)),
  width = 1080, height = 1920, handler = "vide",
  mdhd = words(0, 0, 0, 1000, 160, 0),
  stts = words(0, 2, 2, 30, 2, 50),
  stsz = words(0, 0, 4, 2100, 2200, 2000, 1700),
  extras = [], edits = [],
} = {}) {
  const visual = Buffer.alloc(78);
  visual.writeUInt16BE(1, 6);
  visual.writeUInt16BE(width, 24);
  visual.writeUInt16BE(height, 26);
  const stsd = box("stsd", words(0, 1), box(entry, visual, config));
  const stbl = box("stbl", stsd, box("stts", stts), box("stsz", stsz), ...extras);
  return box("trak", box("mdia", box("hdlr", words(0, 0), Buffer.from(handler), Buffer.alloc(12)),
    box("mdhd", mdhd), box("minf", stbl)), ...edits);
}

const expected = { codec: "hevc", width: 1080, height: 1920, fps: 25, frames: 4, duration: 0.16, bitrate: 400000 };
test("仅取视频采样表，忽略音轨、容器总长及声明的码率，支持可变时长与固定样本大小", () => {
  const audio = track({handler:"soun", stsz:words(0,1000,3)});
  const head = header(audio, track({extras:[box("btrt", words(0, 4000000, 890000))]}));
  const before = Buffer.from(head);
  assert.deepEqual(probeDownloadVideoInfo(head, 123456), expected);
  assert.deepEqual(head, before);
  const v1 = track({ mdhd: words(1 << 24, 0, 0, 0, 0, 1000, 0, 160, 0), stsz: words(0, 2000, 4) });
  const extended = Buffer.concat([ftyp, words(1), Buffer.from("moov"), words(0, 16 + v1.length), v1]);
  assert.deepEqual(probeDownloadVideoInfo(new Uint8Array(extended)), expected);
});

test("媒体时长较长时须交叉核实单段剪辑时长和播放速率", () => {
  const mvhd = box("mvhd", words(0, 0, 0, 600, 96));
  const source = elst => header(mvhd, track({
    mdhd: words(0, 0, 0, 1000, 180, 0),
    edits: [box("edts", box("elst", elst))],
  }));
  assert.deepEqual(probeDownloadVideoInfo(source(words(0, 1, 96, 20, 65536))), expected);
  assert.deepEqual(probeDownloadVideoInfo(source(words(1 << 24, 1, 0, 96, 0, 20, 65536))), expected);
  for (const invalid of [
    words(0, 1, 95, 20, 65536), words(0, 1, 96, 20, 32768),
    words(0, 1, 96, 0xffffffff, 65536), words(0, 2, 96, 20, 65536),
  ]) assert.equal(probeDownloadVideoInfo(source(invalid)), null);
});

test("显式 VVC 配置覆盖平台沿用的 hvc1 标签，拒绝冲突或缺失的配置", () => {
  const vvc = box("bv2C", words(1));
  assert.equal(probeDownloadVideoInfo(header(track({entry:"vvi1",config:box("vvcC",words(1))}))),null);
  for (const meta of [{entry:"vvc1",config:box("vvcC", words(1))},{entry:"hvc1",config:vvc}]) {
    assert.deepEqual(probeDownloadVideoInfo(header(track(meta))), {...expected,codec:"vvc"});
  }
  for (const config of [Buffer.alloc(0), box("avcC", words(1)), Buffer.concat([box("hvcC", Buffer.alloc(23,1)), vvc])]) {
    assert.equal(probeDownloadVideoInfo(header(track({config}))), null);
  }
});

test("标识或计数不可信时不推断画质，截断与超大输入均有界", () => {
  const valid = header(track());
  for (let i=0; i<valid.length; i++) assert.equal(probeDownloadVideoInfo(valid.subarray(0,i)), null);
  for (const input of [null, {}, "mp4", header(track(),track()), header(track(),box("mvex")),
    Buffer.concat([words(1),Buffer.from("moov"),words(0xffffffff,0xffffffff)]),
    Buffer.concat([ftyp, box("free",Buffer.alloc(VIDEO_INFO_HEAD_BYTES)), valid.subarray(ftyp.length)])]) {
    assert.equal(probeDownloadVideoInfo(input), null);
  }
  for (const corrupt of [
    {width:0}, {height:0}, {handler:"soun"}, {mdhd:words(0,0,0,0,160,0)}, {mdhd:words(0,0,0,1000,180,0)},
    {stts:words(0,1,4,0)}, {stts:words(0,0xffffffff,4,40)}, {stts:words(0,1,3,40)},
    {stsz:words(0,0,4,2100,2100)}, {stsz:words(0,0xffffffff,0xffffffff)}, {stsz:words(0,0,4,1,1,1,0)},
    {extras:[box("stsz",words(0,2,4))]}, {extras:[box("stz2",words(0,8,4))]},
  ]) assert.equal(probeDownloadVideoInfo(header(track(corrupt))), null);
  assert.equal(probeDownloadVideoInfo(valid, valid.length+50), null);
  const tooLong = Buffer.concat([valid,words(1000000),Buffer.from("mdat")]);
  assert.equal(probeDownloadVideoInfo(tooLong, 64000), null);
  assert.deepEqual(probeDownloadVideoInfo(tooLong, valid.length+1000000), expected);
});

const encoders = spawnSync("ffmpeg", ["-hide_banner", "-encoders"], { encoding:"utf8" }).stdout || "";
const hasProbe = spawnSync("ffprobe", ["-version"]).status === 0;
for (const [encoder,tag,size,rate] of [
  ["libx264","avc1","320x180","30000/1001"],
  ["libx265","hvc1","180x320","25"],
  ["libx265","hev1","320x180","24000/1001"],
]) test(tag+" 合成含 AAC 音轨的快启文件，只给 ftyp 和 moov，视频参数与 ffprobe 逐项一致", {
  skip: hasProbe && encoders.includes(encoder) ? false : "本机需要 ffprobe 和 "+encoder, timeout: 15000,
}, t => {
  const dir = mkdtempSync(join(tmpdir(),"aikan-header-"));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const file = join(dir,"fixture.mp4");
  execFileSync("ffmpeg", ["-v","error","-nostdin","-f","lavfi","-i","testsrc2=s="+size+":r="+rate,
    "-f","lavfi","-i","anullsrc=channel_layout=stereo:sample_rate=44100","-t","1.3","-c:v",encoder,
    ...(encoder==="libx265"?["-x265-params","log-level=error:pools=1:frame-threads=1"]:[]),
    "-tag:v",tag,"-threads","1","-c:a","aac","-movflags","+faststart",file],{timeout:7000});
  const contents = readFileSync(file);
  const start = contents.readUInt32BE(0);
  assert.equal(contents.toString("latin1",start+4,start+8),"moov");
  const end = start + contents.readUInt32BE(start);
  const info = probeDownloadVideoInfo(contents.subarray(0,end),contents.length);
  const [video] = JSON.parse(execFileSync("ffprobe", ["-v","error","-select_streams","v:0",
    "-show_entries","stream=codec_name,width,height,nb_frames,bit_rate,avg_frame_rate,duration","-of","json",file],
  {encoding:"utf8",timeout:4000})).streams;
  assert.equal(info.codec,video.codec_name);
  assert.equal(info.width,video.width);
  assert.equal(info.height,video.height);
  assert.equal(info.frames,Number(video.nb_frames));
  assert.ok(Math.abs(info.duration-Number(video.duration))<1e-6);
  const [num,den] = video.avg_frame_rate.split("/").map(Number);
  assert.ok(Math.abs(info.fps-num/den)<1e-6);
  assert.equal(info.bitrate,Number(video.bit_rate));
  for (const n of [end+1, end+12, contents.length]) {
    assert.deepEqual(probeDownloadVideoInfo(contents.subarray(0,n),contents.length),info);
  }
});
