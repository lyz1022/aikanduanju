import test from "node:test";
import assert from "node:assert/strict";
import {mkdtemp,rm,readFile,readdir} from "node:fs/promises";
import {execFileSync,spawnSync} from "node:child_process";
import path from "node:path";
import {tmpdir} from "node:os";
import {setTimeout as sleep} from "node:timers/promises";
import {createHuolongRuntime} from "../sources/huolong.mjs";
import {createDownloads} from "../downloads.mjs";

const item={id:"mzc0034rxymihvg",title:"样片",vids:["f33810ascu7","b3381wyqzei","v3381krpmez"],tags:["都市"]};
async function fixture(t,fn,sourceHealth) {
  const dir=await mkdtemp(path.join(tmpdir(),"huolong-"));
  let current=item, at=Date.now();
  const cat={
    classes:[{type_id:"new",type_name:"最新"}], async get(){return current;},
    async list(){return {items:[item]};}, async search(){return {items:[current]};}
  };
  const media={resolve:fn,close(){}};
  const open=()=>createHuolongRuntime(dir,{catalog:cat,media,now:()=>at,sourceHealth});
  const r=open();
  t.after(async()=>{r.dispose();await rm(dir,{recursive:true,force:true});});
  return {open,r,change(x){current=x;},expire(){at+=6*3600000;}};
}
async function until(f) {
  for(let i=0;i<300;i++) {if(await f())return;await sleep(20);}
  assert.fail("超时");
}
test("火龙首页、推荐、搜索、详情和播放均不泄露缺少中间集的候选",async t=>{
  const seen=[];
  const {r}=await fixture(t,async ({number})=>{
    seen.push(number);
    if(number===2)throw Object.assign(Error(),{code:"RESTRICTED"});
  });
  assert.equal((await r.call("home")).list.length,0);
  await until(()=>!r.status().pending);
  assert.deepEqual(seen,[1,3,2]);
  assert.equal((await r.call("category",["new",1])).list.length,0);
  assert.equal((await r.call("search",["样片",false,1])).list.length,0);
  await assert.rejects(r.call("detail",[item.id]));
  await assert.rejects(r.call("play",["",item.id+":"+item.vids[0]]));
});
test("火龙只持久化通过的整剧，换集、失效、过期不再显示，分段延续站点校验",async t=>{
  const {open,r,change,expire}=await fixture(t,async()=>({playlist:"#EXTM3U\nhttps://v.gtimg.com/1.ts\n#EXT-X-ENDLIST\n",codec:"hevc"}));
  await r.call("home");
  await until(()=>r.status().count===1);
  assert.equal(r.isVerified(item.id),true);
  assert.equal(r.featuredRanks().new.get(item.id),1);
  assert.equal(r.featuredRanks().hot.size,0);
  const copy=open();
  assert.equal(copy.status().count,1);
  assert.equal(copy.featuredRanks().new.size,0);
  const key=item.id+":"+item.vids[0];
  const {url}=await r.call("play",["",key]);
  const sid=url.split("/")[3];
  assert.match(r.playlist(sid,"x+y"),/0\.ts\?at=x%2By/);
  const original=await r.call("play",["",key,true]);
  assert.match(r.playlist(original.url.split("/")[3],"x+y"),/media\.ts\?u=.*&at=x%2By/);
  change({...item,vids:[...item.vids].reverse()});
  await assert.rejects(r.call("detail",[item.id]));
  assert.equal(r.status().count,0);
  assert.equal(r.isVerified(item.id),false);
  assert.equal(r.featuredRanks().new.size,0);
  assert.throws(()=>r.playlist(sid,""));
  expire(); assert.equal(copy.status().count,0);
  assert.equal(copy.isVerified(item.id),false);copy.dispose();
});
test("火龙混合 HEVC 和 AVC 只转临时副本，保留原片且输出可解码",{
  skip:spawnSync("ffmpeg",["-version"]).status!==0,timeout:30000
},async t=>{
  const dir=await mkdtemp(path.join(tmpdir(),"hl-merge-"));
  let m;
  t.after(async()=>{
    // 合并文件可读时，任务索引可能仍在落盘。
    await m?.shutdown();
    await rm(dir,{recursive:true,force:true});
  });
  const episodes=["a","b"].map((id,i)=>({name:"第"+(i+1)+"集",id}));
  const detail={source:"huolong",id:item.id,title:"测试",episodes,finished:true,builtin:true,totalEpisodes:2,subscriptionComplete:true};
  const files={};
  for(const [i,{id}] of episodes.entries()){
    const target=path.join(dir,id+".mp4");
    execFileSync("ffmpeg",["-v","error","-f","lavfi","-i","color=s=96x128:r=25:duration=2","-f","lavfi","-i","sine=d=2",
      "-c:v",i?"libx265":"libx264","-x265-params","log-level=error","-c:a","aac","-video_track_timescale","90000","-movflags","+faststart",target]);
    files[id]=await readFile(target);
  }
  const provider={async stream(id){const b=files[id];return {total:b.length,codec:id==="a"?"h264":"hevc",async chunk(){return b;}};}};
  m=createDownloads({dataDir:dir,catalog:{async detail(){return detail;}},provider,log(){},encoderInfo:()=>({active:"x264"})});
  await m.ready;
  const {id}=await m.create({source:"huolong",id:item.id,mode:"all",merge:true,keepEpisodes:true});
  await until(()=>!["queued","running","merging"].includes(m.get(id).status));
  await until(()=>m.idleForMaintenance()); // 任务完成后还会保存索引，等落盘再清理临时目录。
  const job=m.get(id);
  assert.equal(job.merged.status,"done",job.merged.error);
  assert.ok(Math.abs(job.merged.duration-4)<0.2);
  const filesOnDisk=(await readdir(job.dir)).filter(x=>x.endsWith(".mp4"));
  assert.equal(filesOnDisk.length,3);
  const merged=filesOnDisk.find(x=>!/S01E\d+/.test(x));
  assert.ok(merged);
  execFileSync("ffmpeg",["-loglevel","error","-xerror","-i",path.join(job.dir,merged),"-f","null","-"]);
  assert.deepEqual(await readFile(path.join(job.dir,filesOnDisk.find(x=>/S01E0*2/.test(x)))),files.b);
  assert.ok(!(await readdir(job.dir)).some(s=>s.startsWith(".concat-")));
});

test("火龙网络中断只重试失败集，检查全部通过之前不发布",async t=>{
  const seen=[];
  const {r}=await fixture(t,async ({number})=>{
    seen.push(number);
    if(number===3 && seen.length===2) throw Object.assign(Error(),{code:"UPSTREAM"});
  });
  await r.call("home");
  await until(()=>seen.length===2);
  assert.equal(r.status().count,0);
  await until(()=>r.status().count===1);
  assert.deepEqual(seen,[1,3,3,2]);
});

test("火龙历史候选只给完整且有效的目录副本，不能沿用旧许可",async t=>{
  const seen=[];
  let blocked=false;
  const {r,open,expire}=await fixture(t,async ({number,orderedVids},options)=>{
    assert.deepEqual(orderedVids,item.vids);
    seen.push([number,!!options?.probe]);
    if(blocked) throw Object.assign(new Error("https://private.invalid/?token=SECRET"),
      {code:"RESTRICTED",probeReason:"preview"});
    return {playlist:"#EXTM3U\nhttps://v.gtimg.com/1.ts\n#EXT-X-ENDLIST\n",codec:"h264"};
  });
  assert.deepEqual(r.verifiedSamples(),[]);
  await r.call("home");
  await until(()=>r.status().count===1);
  const copy=open();
  t.after(()=>copy.dispose());
  const rows=copy.verifiedSamples();
  assert.deepEqual(rows,[{id:item.id,title:item.title,vids:item.vids}]);
  assert.deepEqual(copy.verifiedSamples(0),[]);
  rows[0].vids.length=0;
  rows[0].title="错误";
  assert.deepEqual(copy.verifiedSamples(1)[0].vids,item.vids);
  assert.equal(copy.verifiedSamples()[0].title,item.title);
  assert.deepEqual(seen,[[1,true],[3,true],[2,true]]);
  const key=item.id+":"+item.vids[1];
  await r.call("play",["",key]);
  await r.call("play",["",key,true]);
  assert.deepEqual(seen.slice(-2),[[2,false],[2,false]]);
  blocked=true;
  await assert.rejects(r.call("play",["",key,true]),e=>e.code==="NOT_FOUND" && e.probeReason==="preview" &&
    !/SECRET|https:/.test(e.message));
  assert.deepEqual(r.verifiedSamples(),[]);
  expire();
  assert.deepEqual(copy.verifiedSamples(),[]);
});

test("火龙身份冲突不反复请求、不计入来源故障，失败原因只允许固定文案",async t=>{
  let calls=0, failures=0;
  const {r}=await fixture(t,async()=>{
    calls++;
    throw Object.assign(new Error("https://private.invalid/?token=SECRET"),{code:"UPSTREAM",probeReason:"identity"});
  },{sample(){return {success(){},failure(){failures++;}};},scheduled(){}});
  await r.call("home");
  await until(()=>!r.status().pending);
  assert.equal(calls,1);
  assert.equal(failures,0);
  assert.equal(r.status().count,0);
  assert.match(r.logs.join(""),/身份/);
  assert.doesNotMatch(r.logs.join(""),/token|SECRET|https:/);
});
