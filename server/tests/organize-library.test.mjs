import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import {createHash} from "node:crypto";
import {defaults,detachedGroup,episodeFile,moveSeason,planSeries,releasedSeason,seasonDir} from "../library.mjs";
import {episodeNfo} from "../episode-nfo.mjs";
import {inspectSeasonFiles,verifySeasonFile} from "../season-files.mjs";

const digest=bytes=>createHash("sha256").update(bytes).digest("hex");
const absent=file=>assert.rejects(fs.lstat(file),{code:"ENOENT"});
const stat=file=>fs.lstat(file,{bigint:true});
const unreachable=()=>assert.fail("不应提交归档");

async function fixture(t,count=1){
  const root=await fs.mkdtemp(path.join(os.tmpdir(),"aikan-organize-"));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const lib={seriesName:"归档样本",groupId:"group",seasonFolders:true,standardNames:true,root,
    season:3,seriesDir:path.join(root,"归档样本")};
  const first={source:"huangguo",seriesId:"1",library:{...lib,season:1}};
  first.dir=seasonDir(first.library);
  await fs.mkdir(first.dir,{recursive:true});
  const dst=seasonDir(lib);
  const old={source:"huangtao",seriesId:"3",dir:dst,status:"done",seasonFilesRemoved:true,
    library:{...lib,detachedFrom:lib.groupId,groupId:detachedGroup("huangtao","3",lib.groupId)},
    episodes:[{epId:"former",status:"done",file:""}],metadata:[]};
  const library={...lib,groupId:"new",seriesDir:lib.seriesDir+"-4"};
  const dir=seasonDir(library);
  await fs.mkdir(dir,{recursive:true});
  const task={id:"new",source:"huangguo",seriesId:"33",library,dir,status:"done",episodes:[],metadata:[]};
  for(let number=1;number<=count;number++){
    const file=episodeFile(library,number,""),name="第"+number+"集";
    const from=path.join(dir,file);
    await fs.writeFile(from,"movie"+number);
    const {size:bytes,mtimeMs:modified}=await fs.lstat(from);
    task.episodes.push({file,number,name,epId:"ep"+number,status:"done",bytes,modified});
  }
  const from=path.join(dir,task.episodes[0].file),to=path.join(dst,task.episodes[0].file);
  const plan=()=>planSeries({source:task.source,id:task.seriesId,title:"归档样本 第三季"},
    {groupId:lib.groupId,season:3},[first,old],root,defaults);
  const move=(commit,proof)=>moveSeason([task],[first,old,task],lib,root,commit,proof);
  return {root,lib,first,old,task,dir,dst,from,to,plan,move};
}

async function sidecars({root,task,dir}){
  const rows=task.episodes.map(({name,number,epId:id})=>({id,name,number}));
  task.archiveList={at:10,rows};
  const episodes=task.episodes.map(({epId:id,file,name,bytes,number})=>({id,file,name,bytes,number,status:"ready"}));
  const doc={format:"aikanduanju/season",version:1,seriesName:task.library.seriesName,groupId:task.library.groupId,
    source:task.source,seriesId:task.seriesId,season:3,episodes,complete:false,lastVerifiedAt:10};
  const file=path.join(dir,"aikanduanju-season-03.json"),data=JSON.stringify(doc);
  await fs.writeFile(file,data);
  const st=await fs.lstat(file);
  task.archiveRecord={path:file,bytes:st.size,modified:st.mtimeMs,dev:st.dev,ino:st.ino,digest:digest(data),
    complete:false,lastVerifiedAt:10};
  for(const ep of episodes){
    await fs.writeFile(path.join(dir,ep.file.replace(/\.mp4$/,".nfo")),
      episodeNfo({show:doc.seriesName,season:3,episode:ep.number,title:ep.name}));
  }
  const {files}=await inspectSeasonFiles({root,tasks:[task],allTasks:[task]});
  const episodeFiles=files.filter(r=>r.file.endsWith(".nfo"));
  assert.equal(episodeFiles.length,episodes.length);
  return {episodeFiles,verifyEpisode:row=>verifySeasonFile(root,row)};
}

test("只有解绑且彻底清空的独立季可复用，季海报、实体目录、登记、原片及进行中任务均阻止接管",async t=>{
  const {old,lib,dst,first,plan}=await fixture(t);
  assert.equal((await plan()).seriesDir,lib.seriesDir);
  assert.deepEqual(await releasedSeason([old,first],lib),[old]);
  for(const changes of [{seasonFilesRemoved:false},{archiveRecord:{}},{metadata:[{}]},{status:"paused"},
    {merged:{status:"done"}},{episodes:[{file:"mine.mp4"}]},{episodes:[{retainedFile:"earlier.mp4"}]}]){
    assert.deepEqual(await releasedSeason([{...old,...changes},first],lib),[]);
  }
  const poster=path.join(lib.seriesDir,"season03-poster.jpg");
  await fs.writeFile(poster,"personal");
  assert.notEqual((await plan()).seriesDir,lib.seriesDir);
  await fs.unlink(poster);
  await fs.mkdir(dst);
  assert.notEqual((await plan()).seriesDir,lib.seriesDir);
  assert.deepEqual(await fs.readdir(dst),[]);
});

test("高位设备号及 inode 的两种 Stats 表示兼容，三集视频及核实过的 NFO 保持各自精确身份",async t=>{
  const lstat=fs.lstat,open=fs.open;
  const signed=(raw,opt)=>opt?.bigint?BigInt.asIntN(64,raw):Number(raw);
  const map=(s,opt)=>{
    s.ino=signed(2n**63n+BigInt(s.ino),opt);
    s.dev=signed(2n**63n+BigInt(s.dev),opt);
    return s;
  };
  t.mock.method(fs,"lstat",async(file,opt)=>map(await lstat(file,opt),opt));
  t.mock.method(fs,"open",async(...args)=>{
    const h=await open(...args),read=h.stat.bind(h);
    h.stat=async opt=>map(await read(opt),opt);
    return h;
  });
  const f=await fixture(t,3),proof=await sidecars(f);
  const names=(await fs.readdir(f.dir)).filter(n=>!n.endsWith(".json")).sort();
  const ids=await Promise.all(names.map(async n=>(await stat(path.join(f.dir,n))).ino));
  assert.equal(names.length,6);
  assert(ids.every(i=>i<0n));
  let committed=0;
  assert.equal(await f.move(async()=>{
    committed++;
    for(const n of names)assert.equal((await stat(path.join(f.dir,n))).ino,(await stat(path.join(f.dst,n))).ino);
  },proof),0);
  assert.equal(committed,1);
  assert.deepEqual(await fs.readdir(f.dir),["aikanduanju-season-03.json"]);
  assert.deepEqual((await fs.readdir(f.dst)).sort(),names);
  assert.deepEqual(await Promise.all(names.map(async n=>(await stat(path.join(f.dst,n))).ino)),ids);
});

test("相邻大 inode 舍入到同一 Number 时仍拒绝在两次精确检查间发生的替换",async t=>{
  const f=await fixture(t),lstat=fs.lstat;
  let n=0;
  t.mock.method(fs,"lstat",async(file,opt)=>{
    const s=await lstat(file,opt);
    if(file===f.from)s.ino=opt?.bigint?BigInt.asIntN(64,2n**63n+BigInt(++n)):Number(2n**63n+1n);
    return s;
  });
  await assert.rejects(f.move(unreachable),/已变更/);
  assert.equal(await fs.readFile(f.from,"utf8"),"movie1");
  await absent(f.dst);
});

test("刚建立的链接数延迟可见时，等待两端精确身份及链接数复核后再清理旧文件",async t=>{
  const f=await fixture(t),lstat=fs.lstat;
  let committed=false,reads=0;
  t.mock.method(fs,"lstat",async(file,opt)=>{
    const s=await lstat(file,opt);
    if(committed && file===f.to && opt?.bigint && ++reads<=2)s.nlink=1n;
    return s;
  });
  assert.equal(await f.move(async()=>{committed=true;}),0);
  assert(reads>=3);
  assert.equal(await fs.readFile(f.to,"utf8"),"movie1");
  await absent(f.dir);
});

test("登记过的海报被同大小同时间内容替换，摘要不符时保全原片和现有海报",async t=>{
  const f=await fixture(t);
  const file=path.join(f.dir,"poster.jpg");
  await fs.writeFile(file,"source");
  await fs.utimes(file,1700000000,1700000000);
  const st=await fs.lstat(file);
  f.task.metadata.push({path:file,bytes:st.size,modified:st.mtimeMs,digest:digest("source")});
  await fs.writeFile(file,"manual");
  await fs.utimes(file,1700000000,1700000000);
  await assert.rejects(f.move(unreachable),/变更/);
  assert.equal(await fs.readFile(file,"utf8"),"manual");
  assert.equal(await fs.readFile(f.from,"utf8"),"movie1");
  await absent(f.dst);
});

for(const name of ["aikanduanju-season-03.json","aikanduanju-season-03.v2-00000000-0000-0000-0000-000000000000.json",
  "season.nfo","poster.jpg","season03-poster.jpg","归档样本 - S03E01.nfo","归档样本 - S03E01.mp4"])
test("目标已有同名 "+name+" 时停止，原目录和目标文件均保留",async t=>{
  const f=await fixture(t);
  await fs.mkdir(f.dst);
  const occupied=path.join(f.dst,name);
  await fs.writeFile(occupied,"manual");
  await assert.rejects(moveSeason([f.task],[f.first,f.task],f.lib,f.root,unreachable),/未覆盖/);
  assert.equal(f.task.dir,f.dir);
  assert.equal(await fs.readFile(occupied,"utf8"),"manual");
  assert.equal(await fs.readFile(f.from,"utf8"),"movie1");
  assert.deepEqual(await fs.readdir(f.dst),[path.basename(occupied)]);
});

test("旧季已清空但目标目录在执行前一刻重新出现，拒绝接管且不删除该目录",async t=>{
  const f=await fixture(t);
  const mkdir=fs.mkdir;
  t.mock.method(fs,"mkdir",async (dir,opt)=>{
    if(dir===f.dst)await mkdir(dir);
    return mkdir(dir,opt);
  });
  await assert.rejects(f.move(unreachable),/未覆盖/);
  assert.deepEqual(await fs.readdir(f.dst),[]);
  assert.equal(await fs.readFile(f.from,"utf8"),"movie1");
});

test("核实后被人重写的 NFO 阻断整理，未登记的手工 NFO 只保留和报告",async t=>{
  const f=await fixture(t),proof=await sidecars(f);
  const side=proof.episodeFiles[0].file;
  await fs.writeFile(side,"manual");
  await assert.rejects(f.move(unreachable,proof),/变化|变更/);
  await absent(f.dst);
  assert.equal(await f.move(async()=>{}),1);
  assert.equal(await fs.readFile(side,"utf8"),"manual");
  await absent(f.to.replace(/mp4$/,"nfo"));
});

for(const uncertain of [false,true])test("索引"+(uncertain?"结果不明时同时保留源和目标":"确认未提交时撤回且不删除新换入的第三方文件"),async t=>{
  const f=await fixture(t),proof=await sidecars(f);
  const target=f.to.replace(/mp4$/,"nfo");
  await assert.rejects(f.move(async()=>{
    if(!uncertain){
      await fs.unlink(target);
      await fs.writeFile(target,"manual",{flag:"wx"});
    }
    throw Object.assign(Error("故障"),{indexUncertain:uncertain});
  },proof),/故障/);
  assert.equal(await fs.readFile(f.from,"utf8"),"movie1");
  const xml=await fs.readFile(proof.episodeFiles[0].file,"utf8");
  assert.match(xml,/<episode>1<\/episode>/);
  assert.equal(await fs.readFile(target,"utf8"),uncertain?xml:"manual");
  if(uncertain)assert.equal((await stat(f.from)).ino,(await stat(f.to)).ino);
  else {await absent(f.to);assert.equal(f.task.dir,f.dir);}
});

test("链接计数经实读才刷新，清理原名后新名必须重新单链接",async t=>{
  const f=await fixture(t),lstat=fs.lstat,open=fs.open;
  let committed=false;
  const readCounts=new Set();
  t.mock.method(fs,'lstat',async(file,opt)=>{
    const st=await lstat(file,opt);
    if(committed&&opt?.bigint&&file===f.to&&!readCounts.has(st.nlink))
      st.nlink=st.nlink===2n?1n:2n;
    return st;
  });
  t.mock.method(fs,'open',async(file,...args)=>{
    const h=await open(file,...args),read=h.read.bind(h);
    if(file===f.to)h.read=async(...params)=>{
      const n=await h.stat({bigint:true});
      const out=await read(...params);
      if(out.bytesRead)readCounts.add(n.nlink);
      return out;
    };
    return h;
  });
  assert.equal(await f.move(async()=>{committed=true;}),0);
  assert.deepEqual([...readCounts],[2n,1n]);
  assert.equal((await stat(f.to)).nlink,1n);
  await absent(f.dir);
});
