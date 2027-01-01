import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { execFileSync, spawnSync } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import fs from "node:fs/promises";
import axios from "axios";
import { createOfficial } from "../official.mjs";
import { createListingReview, needsReview, selectDownload } from "../download-quality.mjs";
import { createDownloads } from "../downloads.mjs";

const epId = "1111111111111111111";
const source="hongguo", id="2222222222222222222";
function tier(url,height,codec="hevc",bitrate=900828,fps=25) {
  const video={width:Math.round(height*16/9),height,fps,codec,bitrate,frames:fps*90,duration:90};
  return {url,key:height+"p",height,codec,bitrate,fps,pixelHeight:height,pixelWidth:video.width,size:11119603,video};
}
const check=(items,options={}) => selectDownload({
  list:async()=>items,canConvert:()=>true,inspect:async t=>({prepared:{total:t.size},video:t.video,stream:t.url}),...options
});

test("两路 720P 和 1080P 的档位与文件轨道分开比较，普通片头只需读取一次",async()=>{
  const a=tier("hd",1080), b=tier("low",720,"vvc",319351), c=tier("standard",720,"hevc",420430);
  a.bitrate=971663;
  const visits=[];
  const {winner,tiers}=await check([b,c,a],{inspect:async t=>{
    visits.push(t.url);return {video:t.video,prepared:{total:t.size}};
  }});
  assert.equal(winner.tier,a);
  assert.equal(tiers[0].bitrate,900828);
  assert.deepEqual(visits,["hd"]);
  assert.equal((await check([a,b,c],{quality:"720p"})).winner.tier,c);
  assert.equal(needsReview([a,b,c],"auto"),false);
  assert.equal(needsReview([c],"auto"),true);
  assert.equal(needsReview([a],"auto"),true);
  assert.equal(needsReview([b,c],"720p"),false);
  assert.equal(needsReview([b],"720p"),true);
  assert.equal(needsReview([tier("a",1080,"vvc"),b],"auto"),true);
});

test("1080P VVC 可转换时优先于 720P 原样保存，能力或容量不足时仅使用可用档",async()=>{
  const high=tier("high",1080,"vvc"), low=tier("low",720);
  assert.equal((await check([low,high])).winner.tier,high);
  assert.equal((await check([high,low],{canConvert:async()=>false})).winner.tier,low);
  await assert.rejects(check([high],{canConvert:()=>false}),/无法转换/);
});

test("实际分辨率优先于平台标签，帧率优先于同码率，编码相同时看视频轨",async()=>{
  const low=tier("low",1080), high=tier("high",720);
  low.video=tier("mismatch",480).video;
  assert.equal((await check([low,high])).winner.tier,high);
  const a=tier("first",1080,"hevc",880000), b=tier("next",1080,"hevc",960000);
  a.bitrate=1500000;
  const c=tier("recode",1080,"vvc",1600000);
  assert.equal((await check([a,b,c])).winner.tier,b);
  assert.equal((await check([c,b,a])).winner.tier,b);
  const f=tier("fast",1080,"hevc",825000,50);
  assert.equal((await check([a,b,f])).winner.tier,f);
});

test("文件头降档触发补查，头不可信时不伪造参数、不静默转入兼容档",async()=>{
  const a=tier("d",1080), b=tier("b",720), c=tier("c",1080);
  a.video=tier("actual",720).video;
  const r=await check([],{list:async extra=>extra?[a,b,c]:[a,b]});
  assert.equal(r.winner.tier,c);
  a.video=null;
  await assert.rejects(check([a,b]),{code:"DOWNLOAD"});
});

test("候选公开字段不含取流地址，逐项绑定大小与轨道，不可换成另一个同档文件",async()=>{
  const a=tier("privateid",1080,"hevc"), b=tier("privateid2",1080,"h264",1700000);
  const {tiers}=await check([a,b],{current:a.video});
  assert.equal(tiers.length,2);
  assert.ok(!JSON.stringify(tiers).includes("privateid"));
  const variant={...b.video,size:b.size};
  assert.equal((await check([a,b],{variant})).winner.tier,b);
  for(const change of [{fps:24},{size:b.size+1},{codec:"vvc"},{width:2},{bitrate:1}])
    await assert.rejects(check([a,b],{variant:{...variant,...change}}),{code:"PROTECTED"});
});

test("补查仅一次、最多两个通道，不合并时长不符的分集，收到限流则停止",async()=>{
  const review=createListingReview({interval:2}), current={video_duration:90};
  const policy={active:()=>true,complete:()=>false};
  let visits=0;
  const query=async duration=>{visits++;return {video_duration:duration}};
  const routes=[()=>query(120),()=>query(90.1),()=>query(90)];
  const [a,b]=await Promise.all([review(current,routes,policy),review(current,routes,policy)]);
  assert.equal(visits,2);assert.equal(a,b);
  assert.deepEqual(a,[{video_duration:90.1}]);
  assert.deepEqual(await review({...current},[async()=>{throw Error("HTTP 429")},...routes],policy),[]);
  assert.equal(visits,2);
  assert.deepEqual(await review({...current},routes,{...policy,active:()=>false}),[]);
  assert.equal(visits,2);
});

test("取消和超时停止补查，取消后不请求分集头",async()=>{
  const review=createListingReview({interval:1,budget:30});
  const ctrl=new AbortController();
  const active=()=>true,complete=()=>false;
  let calls=0;
  const pause=async signal=>{calls++;await delay(500,null,{signal})};
  const a=review({video_duration:90},[pause,pause],{active,complete,signal:ctrl.signal});
  ctrl.abort();
  assert.deepEqual(await a,[]);
  assert.deepEqual(await review({video_duration:90},[pause,pause],{active,complete}),[]);
  assert.equal(calls,2);
  await assert.rejects(check([tier("a",720)],{signal:ctrl.signal,inspect:()=>assert.fail()}),{name:"AbortError"});
});

function raw(t) {
  return {main_url:"https://test.invalid/"+t.url,video_meta:{vwidth:t.pixelWidth,vheight:t.height,definition:t.key,
    bitrate:t.bitrate,codec_type:t.codec,size:t.size,fps:t.fps}};
}
const model=rows=>({video_duration:90,video_list:rows.map(raw)});
function mockFirst(t,rows){
  t.mock.method(axios,"request",async()=>({status:200,data:{code:0,data:{[epId]:{video_model:model(rows)}}}}));
  const env={...process.env};
  process.env.HONGGUO_PRELOAD="1";process.env.HONGGUO_CURRENT_APP="off";
  t.after(()=>{for(const k of ["HONGGUO_PRELOAD","HONGGUO_CURRENT_APP"]) {
    if(env[k]===undefined)delete process.env[k];else process.env[k]=env[k];
  }});
}
test("同集在线 720P 首份缓存不被下载的多接口补查污染，下载保留相同高度不同编码",async t=>{
  const a=tier("thin",720), b=tier("x",1080,"hevc"), c=tier("y",1080,"vvc",1200000);
  mockFirst(t,[a]);
  let calls=0;
  const sdk={available:true,resolve:async id=>{assert.equal(id,epId);calls++;return model([c,b])}};
  const official=createOfficial({register:async()=>assert.fail(),deriveContentKey:()=>assert.fail(),sdk});
  assert.deepEqual((await official.info(epId)).tiers.map(t=>t.height),[720]);
  const list=await official.downloadList(epId,{quality:"auto"});
  const options=await list(false);
  assert.deepEqual(options.map(t=>t.codec),["hevc","vvc","hevc"]);
  assert.equal((await list(true)).length,3);
  assert.equal(calls,1);
  assert.equal((await official.stream(epId)).tier.height,720);
  official.invalidate(epId);
  await assert.rejects(list(true),{code:"OFFICIAL_ABORTED"});
});

test("合成新任务从候选到入库，在线旧档保持不变，文件逐字节直存且不保存取流地址",async t=>{
  if (spawnSync("ffmpeg",["-version"]).status!==0) return t.skip("requires ffmpeg");
  const root=await fs.mkdtemp(join(tmpdir(),"quality-flow-"));
  // 完成事件后下载器还会提交最终索引，先排空写入再回收样本目录。
  let manager;
  t.after(async()=>{
    try{await manager?.shutdown();}
    finally{await fs.rm(root,{recursive:true,force:true});}
  });
  await fs.mkdir(join(root,"downloads"));
  await fs.writeFile(join(root,"downloads/settings.json"),JSON.stringify({
    subdir:"fixture",library:{keepEpisodes:true,nfo:false,poster:false,fanart:false}
  }));
  const videos=[];
  for(const [name,fps] of [["slower",12],["faster",24]]) {
    const file=join(root,name+".mp4");
    execFileSync("ffmpeg",["-v","error","-f","lavfi","-i","testsrc2=s=320x180:r="+fps+":d=1",
      "-f","lavfi","-i","anullsrc=r=44100:cl=mono","-shortest","-threads","1",
      "-c:v","libx264","-c:a","aac","-movflags","+faststart",file]);
    const data=await fs.readFile(file);
    videos.push({data,choice:tier(name,1080,"h264",fps===12?2000000:1200000,25)});
  }
  mockFirst(t,videos.map(v=>v.choice));
  const {provider,vendor}=await import("../provider.mjs");
  const visited=[];
  t.mock.method(vendor,"prepareHeader",async stream=>{
    const name=new URL(stream.url).pathname.slice(1);
    visited.push(name);
    const {data}=videos.find(v=>v.choice.url===name);
    return {total:data.length,header:data.subarray(0,data.indexOf("mdat")-4)};
  });
  const playback=await provider.quality(epId);
  assert.equal(playback.tiers.length,1);
  assert.equal(playback.tiers[0].bitrate,2000000);
  const catalog={async detail(){return {source,id,title:"样片",builtin:true,totalEpisodes:1,
    episodes:[{id:epId,name:"第1集"}]}}};
  manager=createDownloads({dataDir:root,catalog,provider:{
    async stream(key,options) {
      const selected=await provider.stream(key,options);
      const file=videos.find(v=>v.data.length===selected.total);
      return {...selected,chunk:async(i,j)=>file.data.subarray(i,j+1)};
    }
  },log:()=>{}});
  await manager.ready;
  const job=await manager.create({source,id,mode:"selection",episodeIds:[epId],merge:false});
  for (let n=0;n<600&&["running","queued","merging"].includes(manager.get(job.id).status);n++)await delay(15);
  const completed=manager.get(job.id);
  assert.equal(completed.status,"done",completed.episodes[0].error);
  assert.deepEqual(visited,["slower","faster"]);
  const [task]=manager.shelfTasks(), [ep]=task.episodes;
  assert.equal(ep.sourceVideo.width,320);
  assert.equal(ep.sourceVideo.height,180);
  assert.equal(ep.sourceVideo.fps,24);
  assert.equal(ep.sourceVideo.frames,24);
  assert.equal(ep.sourceVideo.codec,"h264");
  assert.deepEqual(await fs.readFile(join(task.dir,ep.file)),videos[1].data);
  const saved=await fs.readFile(join(root,"downloads/tasks.json"),"utf8");
  assert.doesNotMatch(saved,/test\.invalid/);
  assert.deepEqual(JSON.parse(saved).tasks[0].episodes[0].sourceVideo,ep.sourceVideo);
  assert.deepEqual((await provider.quality(epId)).tiers,playback.tiers);
});
test("备用源损坏不影响同档好源，不能因读取失败降低分辨率或忽略失权",async()=>{
  const good=tier("good",1080), bad=tier("bad",1080), low=tier("low",720);
  const inspect=async t=>{
    if (t===bad) throw new Error("header interrupted");
    return {video:t.video,prepared:{total:t.size}};
  };
  for(const order of [[bad,good],[good,bad]])assert.equal((await check(order,{inspect})).winner.tier,good);
  await assert.rejects(check([bad,low],{inspect}),{code:"DOWNLOAD"});
  await assert.rejects(check([good,bad],{inspect:t=>{if(t===bad)throw Error("HTTP 403");return inspect(t)}}),/403/);
  let allowed=true,reads=0;
  await assert.rejects(check([good,bad],{
    check(){if(!allowed)throw Error("revoked")},
    async inspect(t){reads++;allowed=false;return inspect(t)}
  }),/revoked/);
  assert.equal(reads,1);
});

test("指定档位实测偏低或无法转换时继续补查，仍尊重手动选择的档位",async()=>{
  const v=tier("vvc",720,"vvc"), mislabeled=tier("incorrect",720);
  mislabeled.video=tier("low",360).video;
  const ok=tier("direct",720), high=tier("larger",1080);
  for (const primary of [[v],[mislabeled],[v,tier("lower",480)]]) {
    const result=await check([],{canConvert:()=>false,quality:"720p",
      list:async extra=>extra?[...primary,high,ok]:primary});
    assert.equal(result.winner.tier,ok);
  }
});

test("被取消的补查不能让同一清单的下一次查询一直拿到空结果",async()=>{
  const review=createListingReview({interval:1,budget:50}),current={video_duration:30};
  const ctrl=new AbortController();
  const policy={active:()=>true,complete:()=>true};
  const previous=review(current,[async signal=>delay(120,current,{signal})],{...policy,signal:ctrl.signal});
  ctrl.abort();
  assert.deepEqual(await previous,[]);
  assert.deepEqual(await review(current,[async()=>current],policy),[current]);
});
