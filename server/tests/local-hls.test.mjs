// node --test server/tests/local-hls.test.mjs。合成片源与转码均在本机，测试结束释放缓存和临时文件。
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, open, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { localHlsAvailable, serveLocalHls, shutdownLocalHls } from "../local-hls.mjs";

const video={skip:["ffmpeg","ffprobe"].some(cmd=>spawnSync(cmd,["-version"]).status!==0)&&"需要 FFmpeg",timeout:40000};
after(shutdownLocalHls);

async function sample(t,size,duration,audio,fps=24){
  const dir=await mkdtemp(path.join(tmpdir(),"aikan-local-hls-"));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const file=path.join(dir,"sample.mp4");
  const sound=audio?["-f","lavfi","-i","sine=frequency=440:duration="+duration,"-c:a","aac"]:[];
  execFileSync("ffmpeg",["-v","error","-f","lavfi","-i","testsrc2=s="+size+":r="+fps+":d="+duration,
    ...sound,"-c:v","libx264","-preset","ultrafast","-movflags","+faststart",file]);
  const reopen=()=>open(file,"r");
  async function send(name,height,options={}){
    const handle=await reopen();
    const res=new EventEmitter();
    res.writeHead=(code,headers)=>Object.assign(res,{code,headers});
    res.end=body=>{res.body=body;};
    const req={method:options.method||"GET",headers:{range:options.range}};
    try {
      await serveLocalHls({req,res,handle,stat:await handle.stat(),file:name,height,reopen,...options});
      return res;
    } finally {await handle.close();}
  }
  return {send,file,reopen};
}

function probe(body){
  execFileSync("ffmpeg",["-v","error","-xerror","-i","pipe:0","-f","null","-"],{input:body});
  return JSON.parse(execFileSync("ffprobe",["-v","error","-show_entries",
    "stream=codec_name,width,height,start_time,duration", "-of","json","-i","pipe:0"],{input:body})).streams;
}

test("竖屏保比例 1080→720/480，完整时长和独立寻址，分段音画时间戳连续，原文件不变",video,async t=>{
  const {send,file}=await sample(t,"1080x1920",8.625,true);
  const before=await readFile(file);
  assert(localHlsAvailable());
  const info=JSON.parse((await send("info",0)).body);
  assert.deepEqual(info,{width:1080,height:1920,duration:8.625});
  const playlist=await send("index.m3u8",720,{authSuffix:"?at=test%2Bonly"});
  assert.equal(playlist.code,200);
  assert.equal(playlist.headers["cache-control"],"private, no-store");
  assert.match(String(playlist.body),/#EXT-X-PLAYLIST-TYPE:VOD/);
  assert.deepEqual(String(playlist.body).split("\n").filter(v=>v.endsWith("only")),
    ["0.ts?at=test%2Bonly","1.ts?at=test%2Bonly","2.ts?at=test%2Bonly"]);
  assert.match(String(playlist.body),/#EXTINF:0\.625000,[\s\S]*#EXT-X-ENDLIST/);
  assert(!String((await send("index.m3u8",720)).body).includes("test%2Bonly"));
  const tail=await send("2.ts",720);
  assert.equal(tail.headers["content-type"],"video/mp2t");
  assert(["h264_qsv","h264_vaapi","libx264"].includes(tail.headers["x-local-encoder"]));
  assert.equal(tail.body.length%188,0);
  const tracks=probe(tail.body);
  assert.deepEqual(tracks.map(s=>s.codec_name),["h264","aac"]);
  assert.deepEqual([tracks[0].width,tracks[0].height],[720,1280]);
  for(const track of tracks)assert.equal(+track.start_time,8);
  const [a,b]=await Promise.all([send("0.ts",480),send("1.ts",480)]);
  for(const [i,body] of [a.body,b.body].entries()){
    const [v,sound]=probe(body);
    assert.deepEqual([v.width,v.height],[480,854]);
    assert.equal(+v.start_time,i*4);
    assert.equal(+sound.start_time,i*4);
  }
  const joined=Buffer.concat([a.body,b.body]);
  const pts=JSON.parse(execFileSync("ffprobe",["-v","quiet","-show_entries","packet=stream_index,pts_time,duration_time",
    "-of","json","-i","pipe:0"],{input:joined})).packets;
  for(const stream of [0,1]){
    const packets=pts.filter(p=>p.stream_index===stream);
    assert.equal(packets.length,stream?250:192);
    for(let i=1;i<packets.length;i++)
      assert(Math.abs(+packets[i].pts_time-packets[i-1].pts_time-packets[i-1].duration_time)<0.0001);
  }
  assert.deepEqual(await readFile(file),before);
});

test("横屏无音轨，分片直达、重复请求合并、Range、非法参数与禁止放大",video,async t=>{
  const {send}=await sample(t,"1280x720",2,false);
  const [a,b]=await Promise.all([send("0.ts",360),send("0.ts",360)]);
  assert.equal(a.body,b.body);
  const streams=probe(a.body);
  assert.equal(streams.length,1);
  assert.deepEqual([streams[0].width,streams[0].height],[640,360]);
  const partial=await send("0.ts",360,{range:"bytes=0-187"});
  assert.equal(partial.code,206);
  assert.deepEqual(partial.body,a.body.subarray(0,188));
  assert.equal((await send("0.ts",360,{range:"bytes=10000000000-"})).code,416);
  assert.equal((await send("0.ts",360,{method:"HEAD"})).body,undefined);
  await assert.rejects(send("index.m3u8",720),{code:"BAD_INPUT"});
  await assert.rejects(send("0.ts",500),{code:"BAD_INPUT"});
  await assert.rejects(send("1.ts",360),{code:"NOT_FOUND"});
  await assert.rejects(send("../0.ts",360),{code:"BAD_INPUT"});
  await assert.rejects(send("index.m3u8",360,{authSuffix:"?at=test\n#bad"}),{code:"BAD_INPUT"});
  await assert.rejects(send("0.ts",360,{method:"POST"}),{code:"BAD_METHOD"});
});

test("探测后替换文件句柄会拒绝读取，不能套用旧尺寸",video,async t=>{
  const first=await sample(t,"640x480",1,false);
  const second=await sample(t,"640x480",1,true);
  await assert.rejects(first.send("0.ts",360,{reopen:second.reopen}),{code:"NOT_FOUND"});
});

test("单客户端退出不会中止共享的分片；停止服务后不再接受转码",video,async t=>{
  const {send,reopen}=await sample(t,"640x480",1,true);
  const gate=Promise.withResolvers(), entered=Promise.withResolvers(), joined=Promise.withResolvers();
  const first=new EventEmitter(), second=new EventEmitter();
  const openAfterGate=async()=>{entered.resolve();await gate.promise;return reopen();};
  const a=send("0.ts",360,{res:first,reopen:openAfterGate});
  await entered.promise;
  second.writeHead=status=>{second.code=status;};
  second.end=body=>{second.body=body;};
  second.on("newListener",name=>{if(name==="close")joined.resolve();});
  const b=send("0.ts",360,{res:second});
  await joined.promise;
  first.destroyed=true;
  first.emit("close");
  gate.resolve();
  await Promise.all([a,b]);
  assert.equal(second.code,200);
  assert.equal(second.body[0],0x47);
  await shutdownLocalHls();
  assert.equal(localHlsAvailable(),false);
  await assert.rejects(send("info",0),{code:"CODEC_UNSUPPORTED"});
});
