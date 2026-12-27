import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { episodeFile, seasonDir } from "../library.mjs";
import { planReorder, applyReorder } from "../episode-reorder.mjs";

const row = (id,n) => ({ id, name:"第 " + n + " 集" });
async function fixture(t, options = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(),"aikan-reorder-"));
  t.after(() => fs.rm(root,{recursive:true,force:true}));
  const library = { root, seriesDir:path.join(root,"演练"), groupId:"fixture", seriesName:"演练",
    season:1, seasonFolders:true, standardNames:true, ...options };
  const dir = seasonDir(library);
  await fs.mkdir(dir,{recursive:true});
  const file = n => episodeFile(library,n,"",String(n).padStart(3,"0")+"-第 "+n+" 集.mp4");
  const owners = [], detail = { source:"hongguo", id:"film", episodes:[row("b",1),row("a",2)] };
  const series = { source:"hongguo", seriesId:"film", library, dir, status:"done", merged:{ status:"none", file:"" } };
  for (const [id,n] of [["a",1],["b",2]]) {
    const src = path.join(dir,file(n));
    await fs.writeFile(src,"video-"+id);
    const stat = await fs.stat(src);
    const episode = { epId:id, status:"done", name:row(id,n).name, index:n-1, number:n, file:file(n),
      bytes:stat.size, modified:stat.mtimeMs, ...(n===1 && { provisional:true }) };
    owners.push({ ...series, id:"dl-"+id, episodes:[episode] });
  }
  const plan = () => planReorder(owners,detail,root);
  const apply = (revision,commit=async()=>{}) => applyReorder(owners,detail,root,revision,commit);
  const read = n => fs.readFile(path.join(dir,file(n)),"utf8");
  return {root,dir,file,owners,detail,plan,apply,read,a:owners[0].episodes[0],b:owners[1].episodes[0]};
}

test("仅预览不写文件，跨任务循环互换保留原下标、链接及其他任务字段",async t=>{
  const {root,dir,file,owners,plan,apply,read,a,b}=await fixture(t);
  const external=path.join(root,"other.mp4");
  await fs.link(path.join(dir,file(1)),external);
  owners[1].episodes.push({status:"failed",file:file(3),epId:"future"});
  const snapshot=structuredClone(owners);
  const preview=await plan();
  assert.deepEqual(preview.changes,[
    {id:"a",from:1,to:2,oldFile:file(1),newFile:file(2)},
    {id:"b",from:2,to:1,oldFile:file(2),newFile:file(1)}
  ]);
  assert.deepEqual(owners,snapshot);
  assert.deepEqual((await fs.readdir(dir)).sort(),[file(1),file(2)]);
  await assert.rejects(apply(undefined),/确认/);
  assert.equal(await read(1),"video-a");
  let count=0;
  await apply(preview.revision,async()=>{
    count++;
    assert.equal(await read(2),"video-a");
    assert.deepEqual([a.number,a.name,a.index,a.epId,a.provisional],[2,"第 2 集",0,"a",false]);
    assert.deepEqual([b.number,b.index,b.epId,b.provisional],[1,1,"b",false]);
  });
  assert.equal(count,1);
  assert.deepEqual(owners[1].episodes[1],snapshot[1].episodes[1]);
  assert.equal(await read(1),"video-b");
  assert.equal((await fs.stat(external)).ino,(await fs.stat(path.join(dir,file(2)))).ino);
  assert.deepEqual((await fs.readdir(dir)).sort(),[file(1),file(2)]);
  assert.deepEqual((await plan()).changes,[]);
});

test("真实缺口可校正链式改号，不把原始下标当作集数，支持非标准文件名",async t=>{
  const {dir,file,detail,plan,apply,read}=await fixture(t,{standardNames:false,seasonFolders:false});
  detail.episodes=[row("a",2),row("b",4)];
  detail.gapRanges=[[1,1],[3,3]];
  const preview=await plan();
  await apply(preview.revision);
  assert.equal(await read(2),"video-a");
  assert.equal(await read(4),"video-b");
  assert.deepEqual((await fs.readdir(dir)).sort(),[file(2),file(4)]);
});

test("原编号相同也必须确认解除暂定，不触碰原视频",async t=>{
  const {dir,file,a,detail,plan,apply}=await fixture(t);
  detail.episodes=[row("a",1),row("b",2)];
  const before=await fs.stat(path.join(dir,file(1)));
  const p=await plan();
  assert.equal(p.changes.length,1);
  assert.equal(p.changes[0].from,p.changes[0].to);
  assert.equal(a.provisional,true);
  await apply(p.revision);
  assert.equal(a.provisional,false);
  assert.equal((await fs.stat(path.join(dir,file(1)))).ctimeMs,before.ctimeMs);
});

test("目录缺失、重复、未核实及跨季归属冲突全部拒绝",async t=>{
  const {owners,detail,root,read}=await fixture(t);
  for(const fields of [{id:"other"},{source:"x"},{provisional:true},{numberConflict:true},
    {episodes:[row("a",1)]},{episodes:[row("a",1),row("a",2)]},{episodes:[row("a",1),row("b",1)]},
    {episodes:[row("a",1),{id:"b",name:"未名"}]}]) {
    await assert.rejects(planReorder(owners,{...detail,...fields},root),{code:"PROTECTED"});
  }
  for(const fields of [{merged:{status:"done"}},{mergeOnly:true},{recovered:true},{status:"paused"},
    {seriesId:"other"},{library:null},{dir:root},{episodes:owners[1].episodes}]){
    await assert.rejects(planReorder([{...owners[0],...fields},owners[1]],detail,root),{code:"PROTECTED"});
  }
  assert.equal(await read(1),"video-a");
});

test("预览后的目录或文件变化必须重新确认，已占用目标不覆盖",async t=>{
  const {dir,file,detail,plan,apply,read}=await fixture(t);
  const preview=await plan();
  detail.episodes.push(row("c",3));
  await assert.rejects(apply(preview.revision),/确认/);
  detail.episodes=[row("a",2),row("b",3)];
  const second=await plan();
  await fs.writeFile(path.join(dir,file(3)),"manual");
  await assert.rejects(apply(second.revision),/覆盖/);
  assert.equal(await read(3),"manual");
  assert.equal(await read(2),"video-b");
  await fs.writeFile(path.join(dir,file(1)),"modified");
  await assert.rejects(plan(),/修改/);
});

test("路径穿越、分集符号链接与目录符号链接不被接受",async t=>{
  const {dir,file,a,plan}=await fixture(t);
  a.file="../escape.mp4";
  await assert.rejects(plan(),/文件名/);
  a.file=file(1);
  await fs.unlink(path.join(dir,file(1)));
  await fs.symlink(file(2),path.join(dir,file(1)));
  await assert.rejects(plan(),/替换/);
  await fs.rename(dir,dir+"-other");
  await fs.symlink(dir+"-other",dir);
  await assert.rejects(plan(),/符号链接/);
});

test("持久化失败原地恢复所有原始记录和文件",async t=>{
  const {dir,file,owners,read,plan,apply}=await fixture(t);
  const snapshot=structuredClone(owners);
  await assert.rejects(apply((await plan()).revision,async()=>{throw new Error("保存失败");}),/保存失败/);
  assert.deepEqual(snapshot,owners);
  assert.equal(await read(1),"video-a");
  assert.equal(await read(2),"video-b");
  assert.deepEqual((await fs.readdir(dir)).sort(),[file(1),file(2)]);
});

test("异常时不删除并发替换的手工文件，留下可读清单和原始硬链接",async t=>{
  const {dir,file,plan,apply,read}=await fixture(t);
  await assert.rejects(apply((await plan()).revision,async()=>{
    await fs.unlink(path.join(dir,file(1)));
    await fs.writeFile(path.join(dir,file(1)),"manual");
    throw new Error("保存失败");
  }),/恢复清单/);
  assert.equal(await read(1),"manual");
  const log=JSON.parse(await fs.readFile(path.join(dir,".aikan-reorder-S01.json"),"utf8"));
  for (const change of log.changes)
    assert.equal(await fs.readFile(path.join(dir,change.tmp),"utf8"),"video-"+change.id);
  await assert.rejects(plan(),/恢复清单/);
});

test("提交期间目标被外部替换，保留暂存副本与恢复清单",async t=>{
  const {dir,file,plan,apply,read}=await fixture(t);
  const result=await apply((await plan()).revision,async()=>{
    await fs.unlink(path.join(dir,file(2)));
    await fs.writeFile(path.join(dir,file(2)),"manual");
  });
  assert.equal(result.recoveryPending,true);
  assert.equal(await read(2),"manual");
  const log=JSON.parse(await fs.readFile(path.join(dir,".aikan-reorder-S01.json"),"utf8"));
  assert.equal(await fs.readFile(path.join(dir,log.changes[0].tmp),"utf8"),"video-a");
});

test("其他任务已主动清理的空记录保持原状，持久化回调只执行一次",async t=>{
  const {owners,plan,apply}=await fixture(t);
  const cleaned={index:9,epId:"clean",file:"",status:"done",provisional:true};
  owners[0].episodes.push({...cleaned});
  let commits=0;
  await apply((await plan()).revision,async()=>{commits++});
  const empty=await plan();
  await apply(empty.revision,async()=>{commits++});
  assert.equal(commits,1);
  assert.deepEqual(owners[0].episodes[1],cleaned);
});

test("不移动无修改时间证据或重复认领同一视频的分集",async t=>{
  const {dir,file,a,b,plan}=await fixture(t);
  const original=b.modified;
  delete b.modified;
  await assert.rejects(plan(),{code:"PROTECTED"});
  b.modified=original;
  await fs.unlink(path.join(dir,file(2)));
  await fs.link(path.join(dir,file(1)),path.join(dir,file(2)));
  b.modified=a.modified;
  await assert.rejects(plan(),/多个分集/);
});

test("已校正后的旧确认码不可重复使用，既有正式编号插入新集需要重新预览",async t=>{
  const {a,b,detail,read,plan,apply}=await fixture(t);
  const revision=(await plan()).revision;
  await apply(revision);
  await assert.rejects(apply(revision),/重新预览/);
  detail.episodes=[row("c",1),row("b",2),row("a",3)];
  const second=await plan();
  assert.equal(second.changes.length,2);
  assert.equal(a.provisional,false);
  assert.equal(b.provisional,false);
  await apply(second.revision);
  assert.equal(await read(2),"video-b");
  assert.equal(await read(3),"video-a");
});

test("列表顺序后续变化可确认调整，不能用未核实目录覆盖原有正式编号",async t=>{
  const {owners,root,detail,a,b,read}=await fixture(t);
  const listed={...detail,provisional:true,numberConflict:true};
  await assert.rejects(planReorder(owners,listed,root),{code:'PROTECTED'});
  b.provisional=true;
  const plan=await planReorder(owners,listed,root);
  await applyReorder(owners,listed,root,plan.revision,async()=>{});
  assert.equal(await read(1),'video-b');
  assert.equal(await read(2),'video-a');
  assert(a.provisional&&b.provisional);
});


test("源名路径属性陈旧，两个实际句柄核验后仍可安全交换",async t=>{
  const {dir,file,plan,apply,read}=await fixture(t);
  const real=fs.lstat; let stale=0;
  try {
    fs.lstat=async (target,...args)=>{
      const st=await real(target,...args);
      if(target===path.join(dir,file(1)) && st.nlink>=2){stale++; st.nlink=1;}
      return st;
    };
    await apply((await plan()).revision);
  } finally { fs.lstat=real; }
  assert(stale); assert.equal(await read(1),"video-b"); assert.equal(await read(2),"video-a");
  assert.deepEqual((await fs.readdir(dir)).sort(),[file(1),file(2)].sort());
});

test("两个实际留存句柄均报告单链接时拒绝移除原名",async t=>{
  const {dir,file,owners,plan,apply,read}=await fixture(t);
  const before=structuredClone(owners), rev=(await plan()).revision;
  const real=fs.open; let injected=0, commits=0, phase=true;
  try {
    fs.open=async (target,...args)=>{
      const h=await real(target,...args);
      if(phase && typeof args[0]==="number"){
        const stat=h.stat.bind(h);
        h.stat=async (...opts)=>{
          const st=await stat(...opts);
          if(injected<4){injected++; st.nlink=1;}
          if(injected===4) phase=false;
          return st;
        };
      }
      return h;
    };
    await assert.rejects(apply(rev,async()=>{commits++;}),/缺少保留链接/);
  } finally { fs.open=real; }
  assert.equal(injected,4); assert.equal(commits,0); assert.deepEqual(owners,before);
  assert.equal(await read(1),"video-a"); assert.equal(await read(2),"video-b");
  assert.deepEqual((await fs.readdir(dir)).sort(),[file(1),file(2)].sort());
});

test("即使另一硬链接存在，预期留存路径被并发替换亦不得移除旧名",async t=>{
  const {root,dir,file,owners,plan,apply,read}=await fixture(t);
  const source=path.join(dir,file(1)), elsewhere=path.join(root,"outside.mp4");
  await fs.link(source,elsewhere);
  const before=structuredClone(owners), rev=(await plan()).revision;
  const real=fs.open; let replaced=false, commits=0;
  try {
    fs.open=async (target,...args)=>{
      if(!replaced && typeof args[0]==="number" && String(target).endsWith("-0.tmp")){
        replaced=true;
        await fs.unlink(target);
        await fs.writeFile(target,"manual");
        assert.equal((await fs.lstat(source)).nlink,2);
      }
      return real(target,...args);
    };
    await assert.rejects(apply(rev,async()=>{commits++;}),/恢复清单/);
  } finally { fs.open=real; }
  assert(replaced); assert.equal(commits,0); assert.deepEqual(owners,before);
  assert.equal(await read(1),"video-a"); assert.equal(await read(2),"video-b");
  assert.equal(await fs.readFile(elsewhere,"utf8"),"video-a");
  const log=JSON.parse(await fs.readFile(path.join(dir,".aikan-reorder-S01.json"),"utf8"));
  assert.equal(await fs.readFile(path.join(dir,log.changes[0].tmp),"utf8"),"manual");
});

test("源名句柄报告单链接，但明确留存名句柄正常且身份一致时可校正",async t=>{
  const {dir,file,plan,apply,read}=await fixture(t);
  const source=path.join(dir,file(1));
  const real=fs.open; let stale=0;
  try {
    fs.open=async (target,...args)=>{
      const h=await real(target,...args);
      if(target===source && typeof args[0]==="number"){
        const stat=h.stat.bind(h);
        h.stat=async (...opts)=>{
          const st=await stat(...opts); stale++; st.nlink=1; return st;
        };
      }
      return h;
    };
    await apply((await plan()).revision);
  } finally { fs.open=real; }
  assert(stale); assert.equal(await read(1),"video-b"); assert.equal(await read(2),"video-a");
  assert.deepEqual((await fs.readdir(dir)).sort(),[file(1),file(2)].sort());
});
