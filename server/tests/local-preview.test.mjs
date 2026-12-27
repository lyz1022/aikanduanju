import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import {execFileSync,spawnSync} from "node:child_process";
import {setTimeout as wait} from "node:timers/promises";
import {localQualityFixture} from "./quality-fixture.mjs";

const available = ["ffmpeg","ffprobe"].every(app=>spawnSync(app,["-version"]).status===0);
const options = {skip:available ? false : "需要 ffmpeg 和 ffprobe",timeout:45000};
const readJpeg = async (base,route) => {
  const res = await fetch(base+route,{headers:{authorization:"Bearer test-only"}});
  assert.equal(res.status,200);
  assert.equal(res.headers.get("content-type"),"image/jpeg");
  assert.match(res.headers.get("cache-control"),/private, no-store/);
  const bytes = Buffer.from(await res.arrayBuffer());
  assert.equal(bytes.readUInt16BE(0),0xffd8);
  assert.equal(bytes.readUInt16BE(bytes.length-2),0xffd9);
  return bytes;
};

test("本地预览受原画鉴权、稳定集号和文件校验保护，同一请求可复用且不写盘",options,async t=>{
  const {base,task,input,dir,close}=await localQualityFixture();
  t.after(close);
  const prefix="/api/downloads/"+task.id;
  const route=prefix+"/episodes/3/preview.jpg";
  const original=await fs.readFile(input);
  assert.equal((await fetch(base+route)).status,401);
  assert.equal((await fetch(base+prefix+"/episodes/0/preview.jpg?at=test-only")).status,404);
  for(const url of [route,prefix+"/file/preview.jpg"]){
    const head=await fetch(base+url+"?at=test-only",{method:"HEAD"});
    assert.equal(head.status,200);
    assert.equal((await head.arrayBuffer()).byteLength,0);
    const [a,b]=await Promise.all([readJpeg(base,url),readJpeg(base,url)]);
    assert.deepEqual(a,b);
    const size=JSON.parse(execFileSync("ffprobe",["-v","error","-show_entries","stream=width,height","-of","json","pipe:0"],{input:a}));
    const {width,height}=size.streams[0];
    assert.equal(height,800);
    assert.equal(width,450);
  }
  assert.deepEqual(await fs.readFile(input),original);
  assert.equal((await fs.readdir(dir)).length,3);
  await fs.rename(input,input+".bak");
  await fs.symlink(input+".bak",input);
  assert.equal((await fetch(base+route+"?at=test-only")).status,404);
});

test("扫描文件预览避开片头黑场、支持单帧和 HEVC，缓存不得掩盖已替换文件",options,async t=>{
  const {base,root,offline,close}=await localQualityFixture();
  t.after(close);
  const hasHevc=execFileSync("ffmpeg",["-hide_banner","-encoders"],{encoding:"utf8"}).includes("libx265");
  const files=[];
  function generate(n,color,codec="libx264"){
    const file=path.join(root,"预览 S01E0"+n+".mp4");
    execFileSync("ffmpeg",["-v","error","-f","lavfi","-i",color,
      "-c:v",codec,"-threads","1","-preset","ultrafast","-pix_fmt","yuv420p",
      ...(codec==="libx265"?["-x265-params","pools=none:log-level=error"]:[]),file]);
    files.push(file);
  }
  generate(1,"color=black:s=128x72:r=15:d=1.6[a];color=red:s=128x72:r=15:d=4[b];[a][b]concat=n=2:v=1:a=0");
  generate(2,"color=green:s=128x72:r=10:d=0.1");
  if(hasHevc)generate(3,"color=blue:s=128x72:r=10:d=2","libx265");
  const job=await offline.action(0,"scan",{});
  for(let i=0;i<300&&offline.job(0,job.jobId).status==="running";i++)await wait(10);
  const eps=(await offline.list(0)).items.flatMap(s=>s.external?s.episodes:[]).sort((a,b)=>a.number-b.number);
  assert.equal(eps.length,files.length);
  for(const [index,ep] of eps.entries()){
    const route=ep.file+"/preview.jpg";
    assert.equal((await fetch(base+route)).status,401);
    const jpeg=await readJpeg(base,route);
    const rgb=execFileSync("ffmpeg",["-v","error","-i","pipe:0","-vf","scale=1:1","-pix_fmt","rgb24","-f","rawvideo","pipe:1"],{input:jpeg});
    assert.ok(rgb[index]>100 && rgb[index]===Math.max(...rgb),String(rgb.toJSON().data));
    await fs.appendFile(files[index],"changed");
    assert.equal((await fetch(base+route+"?at=test-only")).status,404);
  }
});
