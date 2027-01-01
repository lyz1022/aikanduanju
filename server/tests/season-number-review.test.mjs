import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { PassThrough } from "node:stream";
import { readAuditArchive } from "../season-archive.mjs";
import { inspectSeasonFiles } from "../season-files.mjs";
import { fixture, hasFfmpeg } from "./season-number-fixture.mjs";

const seriesId="7200000000000000001",from=20;

test("真实标准目录 99 集预览只读，确认后逐个核实原视频、非空 XML、季档案和重启登记",async t=>{
  const f=await fixture(t,99);
  const previous=await fs.readFile(f.state),preview=await f.review();
  assert.deepEqual(await f.review(),preview);
  assert.deepEqual(await fs.readFile(f.state),previous);
  assert.match(preview.fingerprint,/^[a-f\d]{64}$/);
  assert.deepEqual(preview.directory,{before:"样片/Season 20",after:"样片/Season 21"});
  assert.ok(!JSON.stringify(preview).includes(f.dataDir));
  assert.equal(preview.files.filter(r=>r.kind==="video"&&r.action==="move").length,99);
  assert.equal(preview.files.filter(r=>r.kind==="nfo"&&r.action==="regenerate").length,100);
  assert.equal(preview.files.filter(r=>r.kind==="archive"&&r.action==="regenerate").length,1);
  const oldInodes=await Promise.all(f.task.episodes.map(e=>fs.lstat(path.join(f.dir,e.file)).then(s=>s.ino)));
  await assert.rejects(fs.lstat(f.next),{code:"ENOENT"});
  const progress=[];
  assert.deepEqual(await f.review({expected:preview.fingerprint,onProgress:text=>progress.push(text)}),{ok:true});
  assert.match(progress[0],/核对季目录/);
  assert.ok(progress.some(text=>text.includes("99 / 99 集")));
  assert.ok(progress.some(text=>text.includes("提交任务索引")));
  assert.match(progress.at(-1),/原路径.*199 \/ 199 份/);
  assert.ok(!JSON.stringify(progress).includes(f.dataDir));
  await assert.rejects(fs.lstat(f.dir),{code:"ENOENT"});
  await f.open();
  const [task]=f.downloads.offlineTasks();
  assert.equal(task.dir,f.next);
  assert.deepEqual(task.library,{...f.task.library,season:21});
  const doc=await readAuditArchive(f.dataDir,[task]);
  assert.equal(doc.season,21);
  assert.equal(doc.complete,true);
  assert.equal(doc.episodes.length,99);
  assert.match(await fs.readFile(path.join(f.next,"season.nfo"),"utf8"),/<seasonnumber>21<\/seasonnumber>/);
  for(const [i,e] of task.episodes.entries()){
    assert.equal(e.epId,f.input.episodeIds[i]);
    assert.equal(e.file,f.task.episodes[i].file.replace("S20E","S21E"));
    assert.equal(doc.episodes[i].file,e.file);
    const video=path.join(f.next,e.file),st=await fs.lstat(video);
    assert.equal(st.ino,oldInodes[i]);
    assert.equal(st.nlink,1);
    assert.equal(await fs.readFile(video,"utf8"),"原片 "+(i+1));
    assert.equal(await fs.readFile(video.replace(/\.mp4$/,".nfo"),"utf8"),
      f.contents[i].replace("<season>20</season>","<season>21</season>"));
  }
  const evidence=await inspectSeasonFiles({root:f.dataDir,tasks:[task],allTasks:[task]});
  assert.equal(evidence.preserved,0);
  assert.equal(evidence.files.length,101);
  const aligned=await f.review();
  assert.deepEqual(aligned,{aligned:true,fingerprint:aligned.fingerprint,files:[],
    directory:{before:"样片/Season 21",after:"样片/Season 21"}});
  const after=await fs.readFile(f.state);
  assert.deepEqual(await f.review({expected:aligned.fingerprint}),{ok:true,aligned:true});
  assert.deepEqual(await fs.readFile(f.state),after);
  await assert.rejects(f.review({expected:preview.fingerprint}),{code:"PROTECTED"});
});

test("受管的三份季海报随改季更新路径及档案，整剧资料和无关手工资料保持原位",{skip:!hasFfmpeg&&"需要 FFmpeg"},async t=>{
  const f=await fixture(t,2,true);
  const note=path.join(f.dir,"手工笔记.txt");
  await fs.writeFile(note,"无关资料");
  const poster=await fs.readFile(path.join(f.seriesDir,"season20-poster.jpg"));
  const tv=await fs.readFile(path.join(f.seriesDir,"tvshow.nfo"));
  const preview=await f.review();
  assert.equal(preview.files.filter(r=>r.kind==="poster"&&r.action==="move").length,3);
  assert.deepEqual(preview.files.find(r=>r.before.endsWith("手工笔记.txt")),
    {kind:"other",before:"样片/Season 20/手工笔记.txt",after:"样片/Season 20/手工笔记.txt",action:"keep"});
  assert.deepEqual(await f.review({expected:preview.fingerprint}),{ok:true});
  assert.deepEqual(await fs.readdir(f.dir),["手工笔记.txt"]);
  assert.equal(await fs.readFile(note,"utf8"),"无关资料");
  assert.deepEqual(await fs.readFile(path.join(f.seriesDir,"tvshow.nfo")),tv);
  for(const file of ["season21-poster.jpg","Season 21/season21-poster.jpg","Season 21/poster.jpg"])
    assert.deepEqual(await fs.readFile(path.join(f.seriesDir,file)),poster);
  await assert.rejects(fs.lstat(path.join(f.seriesDir,"season20-poster.jpg")),{code:"ENOENT"});
  const doc=await readAuditArchive(f.dataDir,f.downloads.offlineTasks());
  assert.equal(doc.images.seasonPoster,"Season 21/poster.jpg");
  assert.equal((await f.review()).aligned,true);
});

test("目标季目录、目标季海报或同组登记已占用均阻止整理，不接管已有文件",async t=>{
  const f=await fixture(t),preview=await f.review();
  const attempt=()=>f.review({expected:preview.fingerprint});
  const poster=path.join(f.seriesDir,"season21-poster.jpg");
  await fs.writeFile(poster,"手工海报");
  await assert.rejects(attempt(),/目标季/);
  assert.equal(await fs.readFile(poster,"utf8"),"手工海报");
  await fs.mkdir(f.next);
  const existing=path.join(f.next,"特别篇.mp4");
  await fs.writeFile(existing,"手工视频");
  await assert.rejects(attempt(),/目标季/);
  assert.equal(await fs.readFile(existing,"utf8"),"手工视频");
  assert.equal(f.downloads.offlineTasks()[0].library.season,from);
});

test("同名 NFO 手工修改、档案改动、同内容换文件和新增文件均使旧预览无效",async t=>{
  for(const kind of ["nfo","archive","video","extra","symlink","directory"]){
    const f=await fixture(t),preview=await f.review();
    const ep=f.task.episodes[0],video=path.join(f.dir,ep.file),nfo=video.replace(/\.mp4$/,".nfo");
    if(kind==="nfo")await fs.writeFile(nfo,"私人编辑");
    if(kind==="archive")await fs.appendFile(f.task.archiveRecord.path," ");
    if(kind==="video"){
      await fs.rename(video,video+".other");
      await fs.copyFile(video+".other",video);
      await fs.utimes(video,new Date(),new Date(ep.modified));
    }
    if(kind==="extra")await fs.writeFile(path.join(f.dir,"新增笔记"),"手工笔记");
    if(kind==="symlink")await fs.symlink(video,path.join(f.dir,"同名影片"));
    if(kind==="directory"){
      await fs.rename(f.dir,f.dir+"-prior");
      await fs.mkdir(f.dir);
      for(const name of await fs.readdir(f.dir+"-prior"))await fs.rename(path.join(f.dir+"-prior",name),path.join(f.dir,name));
    }
    const before=await fs.readFile(f.state);
    await assert.rejects(f.review({expected:preview.fingerprint}),undefined,kind);
    assert.deepEqual(await fs.readFile(f.state),before);
    await assert.rejects(fs.lstat(f.next),{code:"ENOENT"});
    if(kind==="nfo")assert.equal(await fs.readFile(nfo,"utf8"),"私人编辑");
  }
});

test("参数、分集签名、保护、播放、回收或权限异常均拒绝",async t=>{
  const f=await fixture(t),preview=await f.review();
  for(const patch of [
    {from:1},{from:19},{to:20},{to:1000},{seriesId:Number(seriesId)},{source:"other"},
    {guard:()=>false},{guard:()=>1},{guard:()=>Promise.resolve(true)},{guard:()=>{throw Error("撤权");}},
    {episodeIds:[...f.input.episodeIds].reverse()},{episodeIds:[f.input.episodeIds[0]]},
    {expected:""},{expected:null},{expected:"0".repeat(64)}
  ])await assert.rejects(f.review({expected:preview.fingerprint,...patch}));
  for(const policy of [
    {protected:()=>true},{autoOrderIdle:()=>false},{checking:()=>true},{hasRecycleEntries:()=>true},{excluded:()=>true}
  ]){
    f.downloads.setOfflinePolicy(policy);
    await assert.rejects(f.review({expected:preview.fingerprint}),{code:"PROTECTED"});
  }
  f.downloads.setOfflinePolicy({});
  await assert.rejects(fs.lstat(f.next),{code:"ENOENT"});
  assert.deepEqual(await f.review(),preview);
});

test("索引发布前撤权或任务索引写入失败，恢复原任务、档案、视频和分集资料",async t=>{
  for(const mode of ["guard","index"]){
    const f=await fixture(t);
    const preview=await f.review(),original=await fs.readFile(f.state);
    const snapshot=async()=>Promise.all((await fs.readdir(f.dir)).sort().map(async n=>[n,await fs.readFile(path.join(f.dir,n))]));
    const before=await snapshot(),rename=fs.rename,write=fs.writeFile;
    let active=true,hit=false;
    fs.rename=async(...args)=>{
      if(mode==="index" && args[1]===f.state){
        hit=true;
        throw Error("索引拒绝写入");
      }
      return rename(...args);
    };
    fs.writeFile=async(...args)=>{
      if(mode==="guard" && String(args[0]).startsWith(f.state+".")){
        active=false;
        hit=true;
      }
      return write(...args);
    };
    try{
      await assert.rejects(f.review({expected:preview.fingerprint,guard:()=>active}),/授权|索引拒绝/);
    }finally{fs.rename=rename;fs.writeFile=write;}
    assert.equal(hit,true);
    assert.deepEqual(await fs.readFile(f.state),original);
    assert.deepEqual(await snapshot(),before);
    await assert.rejects(fs.lstat(f.next),{code:"ENOENT"});
    assert.equal(f.downloads.offlineTasks()[0].library.season,from);
    assert.equal((await readAuditArchive(f.dataDir,f.downloads.offlineTasks())).season,from);
  }
});

test("持有真实播放锁、待确认分集改名或存在改名恢复清单时均阻断",async t=>{
  const f=await fixture(t),preview=await f.review();
  const res=new PassThrough({highWaterMark:1});res.writeHead=()=>{};
  await f.downloads.serveFile({method:"GET",headers:{}},res,f.task.id,0);
  try{await assert.rejects(f.review({expected:preview.fingerprint}),{code:"BUSY"});}
  finally{res.destroy();}
  const g=await fixture(t);
  await fs.writeFile(path.join(g.dir,".aikan-reorder-S20.json"),"pending");
  await assert.rejects(g.review(),/恢复清单/);
  const h=await fixture(t);
  const order={source:h.input.source,id:seriesId,episodes:h.input.episodeIds.map((id,i)=>({id,name:"第 "+(2-i)+" 集"}))};
  assert.equal(h.downloads.orderStatus(order),true);
  await assert.rejects(h.review(),{code:"PROTECTED"});
});

test("相同预览并发确认只能提交一次，进度接收失败不破坏已提交的清理",async t=>{
  const f=await fixture(t),preview=await f.review();
  const apply=()=>f.review({expected:preview.fingerprint,onProgress:text=>{
    if(text.includes("原路径"))throw Error("进度通道关闭");
  }});
  const outcomes=await Promise.allSettled([apply(),apply()]);
  assert.equal(outcomes.filter(o=>o.status==="fulfilled"&&o.value.ok).length,1);
  assert.equal(outcomes.filter(o=>o.status==="rejected"&&o.reason.code==="PROTECTED").length,1);
  await assert.rejects(fs.lstat(f.dir),{code:"ENOENT"});
  assert.equal((await f.review()).aligned,true);
});

test("目标新建后有他人抢先写入同名分集 NFO，原件和他人文件均保留",async t=>{
  const f=await fixture(t),{fingerprint}=await f.review();
  const original=await fs.readFile(f.state);
  const file=path.join(f.next,"样片 - S21E01.nfo"),link=fs.link;
  let occupied=false;
  fs.link=async(from,to)=>{
    if(!occupied&&to===file){
      occupied=true;
      await fs.writeFile(file,"用户文件",{flag:"wx"});
    }
    return link(from,to);
  };
  try{await assert.rejects(f.review({expected:fingerprint}));}
  finally{fs.link=link;}
  assert.equal(occupied,true);
  assert.deepEqual(await fs.readFile(f.state),original);
  assert.deepEqual(await fs.readdir(f.next),[path.basename(file)]);
  assert.equal(await fs.readFile(file,"utf8"),"用户文件");
  assert.ok(await readAuditArchive(f.dataDir,f.downloads.offlineTasks()));
});

test("等待任务索引写盘时新增用户文件，发布前重新核验目录并撤回本次暂存",async t=>{
  const f=await fixture(t),{fingerprint}=await f.review();
  const original=await fs.readFile(f.state),write=fs.writeFile;
  const note=path.join(f.next,"手工资料.txt");
  fs.writeFile=async(...args)=>{
    await write(...args);
    if(String(args[0]).startsWith(f.state+"."))await write(note,"手工资料",{flag:"wx"});
  };
  try{await assert.rejects(f.review({expected:fingerprint}),{code:"PROTECTED"});}
  finally{fs.writeFile=write;}
  assert.deepEqual(await fs.readFile(f.state),original);
  assert.deepEqual(await fs.readdir(f.next),[path.basename(note)]);
  assert.equal(await fs.readFile(note,"utf8"),"手工资料");
  assert.equal((await readAuditArchive(f.dataDir,f.downloads.offlineTasks())).season,from);
});
