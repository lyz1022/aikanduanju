import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { spawn, spawnSync } from "node:child_process";
import { createDownloads } from "../downloads.mjs";
import { staleLink } from "./stale-link-fixture.mjs";
import { createOffline } from "../offline.mjs";
import { openDb } from "../db.mjs";

// 最小 MP4 样本表，只有 1 帧且无音轨。播放器共用的提取逻辑真实运行，
// 只将 VVC 解码步骤替换为同帧数的测试画面，避免依赖本机 VVC 编码器。
function sample() {
  const u32 = (...values) => {
    const bytes = Buffer.alloc(values.length * 4);
    values.forEach((v,i)=>bytes.writeUInt32BE(v,i*4));
    return bytes;
  };
  const box = (type,...parts) => Buffer.concat([u32(8+parts.reduce((n,b)=>n+b.length,0)),Buffer.from(type),...parts]);
  const mdat=box("mdat",u32(3),Buffer.from([0x40,1,12]));
  const stbl=box("stbl",box("stsd",u32(0,1),box("vvc1",Buffer.alloc(16))),
    box("stts",u32(0,1,1,1)),box("stsz",u32(0,7,1)),box("stco",u32(0,1,8)),box("stsc",u32(0,1,1,1,1)));
  return Buffer.concat([mdat,box("moov",box("trak",box("mdia",box("mdhd",u32(0,0,0,25,1)),box("minf",stbl))))]);
}

const available=["ffmpeg","ffprobe"].every(f=>spawnSync(f,["-version"]).status===0);
test("VVC 以正式文件名复核一次链接状态，首轮下载即写分集 NFO",{skip:!available,timeout:20000},async t=>{
  const dataDir=await mkdtemp(join(tmpdir(),"download-vvc-links-"));
  const db=openDb(dataDir),events=[],bytes=sample();
  const source="hongguo",id="7212345678901234567";
  const provider={stream:async()=>({codec:"vvc",quality:"1080p",total:bytes.length,chunk:async()=>bytes})};
  const catalog={detail:async()=>({source,id,title:"山海游记",builtin:true,season:1,totalEpisodes:1,
    episodes:[{id:"e1",name:"第1集"}],seasons:[{id,season:1,current:true}]})};
  const downloads=createDownloads({dataDir,provider,catalog,log:raw=>events.push(JSON.parse(raw).event),
    spawn:(cmd,args,opts)=>cmd.endsWith("ffmpeg")&&args.includes("vvc")?
      spawn(cmd,["-nostdin","-v","error","-f","lavfi","-i","color=s=128x96:r=25",
        "-frames:v","1","-c:v","libx264","-f","mp4",args.at(-1)],opts):spawn(cmd,args,opts)});
  await downloads.ready;
  const offline=createOffline({dataDir,db,downloads,catalog,canManage:true});
  t.after(async()=>{offline.stop();await downloads.shutdown();db.close();await rm(dataDir,{recursive:true,force:true});});
  await downloads.setSettings({subdir:"shorts",library:{poster:false,fanart:false}});
  await offline.action(0,"episodenfopolicy",{source,seriesId:id,enabled:true,confirm:true},null,null,()=>true);
  const reads=staleLink(t,file=>String(file).endsWith("S01E01.mp4"),()=>{
    assert(!events.includes("download_transcode_done"));
  });
  const job=await downloads.create({source,id,quality:"best"});
  while(["running","queued"].includes(downloads.get(job.id).status))await wait(10);
  const task=downloads.offlineTasks()[0];
  assert.equal(task.status,"done");
  assert(events.includes("download_transcode_done"));
  assert(!events.includes("download_video_link_review"));
  assert.equal(reads(),1);
  assert(!task.episodes[0].nfoPending);
  const names=await readdir(task.dir);
  assert(names.includes(task.episodes[0].file.replace(/\.mp4$/,".nfo")));
  assert(!names.some(n=>n.includes(".part")));
  assert.equal((await offline.scanEpisodeNfo()).created,0);
});

for(const mode of ["ok","short","mismatch"]) {
  test("VVC 下载校验 "+mode,{skip:!available,timeout:20000},async t=>{
    const dataDir=await mkdtemp(join(tmpdir(),"download-vvc-"));
    t.after(()=>rm(dataDir,{recursive:true,force:true,maxRetries:3}));
    const bytes=sample();
    const calls=[];
    const provider={async stream(id,{quality}) {
      calls.push(quality);
      return {codec:"vvc",quality:"1080p",total:bytes.length,chunk:async()=>mode==="short"?bytes.subarray(1):bytes};
    }};
    const catalog={detail:async()=>({source:"hongguo",id:"42",title:"样本",builtin:true,episodes:[{id:"555",name:"第1集"}]})};
    let encoded=false;
    const m=createDownloads({catalog,provider,dataDir,log(){},spawn:(cmd,args,opts)=>{
      if (!cmd.endsWith("ffmpeg")) return spawn(cmd,args,opts);
      assert(args.includes("vvc") && args.includes("25/1") && args.includes("libx264"));
      encoded=true;
      return spawn(cmd,["-v","error","-f","lavfi","-i","color=s=128x96:r=25","-frames:v",mode==="ok"?"1":"2",
        "-c:v","libx264","-f","mp4",args.at(-1)],opts);
    }});
    await m.ready;
    const job=await m.create({source:"hongguo",id:"42",quality:"best"});
    while(["running","queued"].includes(m.get(job.id).status)) await wait(10);
    const row=m.get(job.id);
    assert.deepEqual(calls,["auto"]);
    assert.equal(encoded,mode!=="short");
    assert.equal(row.status,mode==="ok"?"done":"failed",row.episodes[0].error);
    const files=await readdir(row.dir);
    assert.equal(files.filter(f=>f.endsWith(".mp4")).length,mode==="ok"?1:0);
    assert(!files.some(f=>f.includes(".part")));
    if (mode==="ok") assert.equal(row.episodes[0].codec,"h264");
  });
}

for (const [mode, active, expected, status] of [
  ["qsv", "qsv", ["h264_qsv"], "done"],
  ["vaapi", "vaapi", ["h264_vaapi"], "done"],
  ["fallback", "qsv", ["h264_qsv", "libx264"], "done"],
  ["bothFail", "vaapi", ["h264_vaapi", "libx264"], "failed"],
  ["space", "qsv", ["h264_qsv"], "paused"],
  ["write", "vaapi", ["h264_vaapi"], "failed"],
  ["input", "qsv", ["h264_qsv"], "failed"],
  ["cancel", "vaapi", ["h264_vaapi"], "canceled"],
  ["mismatch", "qsv", ["h264_qsv"], "failed"],
]) {
  test("VVC 下载编码器与回退 "+mode,{skip:!available,timeout:20000},async t=>{
    const dataDir=await mkdtemp(join(tmpdir(),"download-encoder-"));
    t.after(()=>rm(dataDir,{recursive:true,force:true,maxRetries:3}));
    const bytes=sample(), attempts=[], events=[];
    let streams=0;
    const provider={async stream() {
      streams++;
      return {codec:"vvc",quality:"1080p",total:bytes.length,chunk:async()=>bytes};
    }};
    const catalog={detail:async()=>({source:"hongguo",id:"42",title:"样本",builtin:true,episodes:[{id:"555",name:"第1集"}]})};
    const m=createDownloads({catalog,provider,dataDir,log:v=>events.push(JSON.parse(v)),encoderInfo:()=>({active}),
      spawn:(cmd,args,opts)=>{
        if (!cmd.endsWith("ffmpeg") || !args.includes("vvc")) return spawn(cmd,args,opts);
        const encoder=args[args.indexOf("-c:v")+1];
        const tmp=args.at(-1);
        attempts.push(encoder);
        assert(!args.includes("-hwaccel"));
        if (encoder==="h264_vaapi") assert(args.includes("format=nv12,hwupload"));
        if (encoder!=="libx264" && mode==="cancel") return spawn(process.execPath,["-e","setTimeout(()=>{},10000)"],opts);
        const failure={
          fallback:"[h264_qsv @ 0x0] Error initializing an internal MFX session",
          bothFail:"Error while opening encoder",
          space:"No space left on device\n1\n2\n3\n[h264_qsv @ 0x0] error",
          write:"[h264_vaapi @ 0x0] error\nError writing trailer: Input/output error",
          input:"[vvc @ 0x0] Error decoding a frame"
        }[mode];
        if (failure && (encoder!=="libx264" || mode==="bothFail")) {
          return spawn(process.execPath,["-e",`require("fs").writeFileSync(process.argv[1],"partial");
            console.error(process.argv[2]);process.exitCode=1`,tmp,failure],opts);
        }
        // 不传 -y。回退前若未清除半成品，真实 FFmpeg 将拒绝覆盖。
        return spawn(cmd,["-nostdin","-v","error","-f","lavfi","-i","color=s=128x96:r=25","-frames:v",mode==="mismatch"?"2":"1",
          "-c:v","libx264","-f","mp4",tmp],opts);
      }});
    await m.ready;
    const job=await m.create({source:"hongguo",id:"42",quality:"best"});
    while(["queued","running"].includes(m.get(job.id).status)) {
      if(mode==="cancel" && attempts.length)await m.cancel(job.id);
      await wait(10);
    }
    const row=m.get(job.id);
    assert.deepEqual(attempts,expected);
    assert.equal(streams,1);
    assert.equal(row.status,status,row.episodes[0].error);
    assert.equal(events.filter(v=>v.event==="download_encoder_fallback").length,expected.length-1);
    assert.deepEqual(events.filter(v=>v.event==="download_transcode_done").map(v=>v.encoder),
      status==="done"?[mode==="fallback"?"x264":active]:[]);
    const files=await readdir(row.dir);
    assert.equal(files.filter(f=>f.endsWith(".mp4")).length,status==="done"?1:0);
    assert(!files.some(f=>f.includes(".part")));
  });
}
