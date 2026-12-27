import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createArchiveFields } from "../archive-fields.mjs";
import { archiveTask, writeConfirmedFields, writeSeasonArchive } from "../season-archive.mjs";
import { nfo } from "../library-metadata.mjs";

// 只读目录核验，写入方和索引保存均由测试替身记录，不创建视频和真实任务。
const root = fileURLToPath(new URL("../../",import.meta.url));
const seriesDir = path.join(root,"server"), dir = path.join(seriesDir,"tests");
const source = "test", id = "200", uid = 0;

function fixture() {
  const base = {source,seriesId:id,title:"旧标题",dir,library:{groupId:"a",season:1,seriesDir},episodes:[]};
  const owners = [
    {...base,id:"old",libraryData:{desc:"旧简介",tags:["古风"],fanart:"旧背景"}},
    {...base,id:"new",libraryData:{actors:["甲"],adult:true},archiveRecord:{digest:"first"}},
    {...base,id:"merged",mergeOnly:true}
  ];
  const state = {
    owners, now:1000, saves:0, writes:0,
    async save() { state.saves++; },
    async write({save,commit}) { state.writes++; const restore=commit(); await save(restore); },
  };
  const api = createArchiveFields({
    root, clock:()=>state.now, write:args=>state.write(args),
    locked:async (s,i,run,options) => {
      assert.equal(s,source);
      assert.equal(i,id);
      assert.deepEqual(options,{skipClean:true});
      state.now += state.wait || 0;
      return run({tasks:owners,save:state.save});
    }
  });
  const preview = () => api.review(uid,owners,api.merge(archiveTask(owners),{
    desc:"新简介",tags:["古风","仙侠"],actors:["甲"]
  }).changes);
  return Object.assign(state,api,{preview,confirm:token=>api.apply(uid,source,id,token)});
}

test("空值自动补齐，已有六项资料需确认，背景与目录不纳入覆盖范围",()=>{
  const f=fixture(), task=archiveTask(f.owners);
  const incoming={source,id,title:"在线标题",episodes:[{id:"7",number:7}],totalEpisodes:9,
    desc:"新简介",tags:["冒险"],actors:["乙"],directors:["丙"],score:"8.5",year:2026,fanart:"新背景"};
  const {detail,changes}=f.merge(task,incoming);
  assert.deepEqual(detail,{...incoming,desc:"旧简介",tags:["古风"],actors:["甲"],fanart:"旧背景",year:"2026",score:8.5});
  assert.deepEqual(changes,[
    {field:"desc",label:"简介",before:"旧简介",after:"新简介"},
    {field:"tags",label:"题材",before:["古风"],after:["冒险"]},
    {field:"actors",label:"演员",before:["甲"],after:["乙"]}
  ]);
  assert.equal(incoming.desc,"新简介");
  assert.equal(task.libraryData.score,undefined);
  Object.assign(task.libraryData,{year:"2025",score:8,directors:["丁"]});
  assert.deepEqual(f.merge(task,incoming).changes.map(c=>c.field),["desc","tags","actors","directors","score","year"]);
  assert.throws(()=>f.merge(task,{...incoming,id:"201"}),{code:"BAD_INPUT"});
  assert.throws(()=>f.merge(task,{...incoming,source:"other"}),{code:"BAD_INPUT"});
});

test("空的在线字段不会清空原值，忽略无效评分、空白与等值格式差异",()=>{
  const f=fixture(), task=archiveTask(f.owners);
  Object.assign(task.libraryData,{score:8,year:"2026"});
  const {detail,changes}=f.merge(task,{desc:" ",tags:[],actors:[{name:" 甲 "}],score:"8.0",year:2026});
  assert.deepEqual(changes,[]);
  assert.equal(detail.desc,"旧简介");
  assert.deepEqual(detail.tags,["古风"]);
  assert.equal(f.review(uid,f.owners,changes),undefined);
  for(const score of [0,-1,NaN,Infinity,12]) assert.equal(f.merge(task,{score}).detail.score,8);
  assert.deepEqual(f.merge(task,null),{detail:null,changes:[]});
  Object.assign(task.libraryData,{desc:" ",tags:[],score:0});
  const blank = f.merge(task,{desc:"说明 https://example.org/tmp?k=v",tags:[" ",{name:"科幻"}],score:9});
  assert.deepEqual(blank.changes,[]);
  assert.equal(blank.detail.desc,"说明");
  assert.deepEqual(blank.detail.tags,["科幻"]);
  assert.equal(blank.detail.score,9);
});

test("确认只更新最后一个可写任务，海报换图不影响确认，不信任返回给客户端的候选值",async()=>{
  const f=fixture(), original=structuredClone(f.owners);
  const plan=f.preview();
  assert.equal(plan.expiresAt,121000);
  plan.changes[0].after="伪造";
  plan.changes[1].after.push("伪造");
  const owner=f.owners[1];
  owner.posterVersion=42;
  owner.metadata=[{path:"poster.jpg"}];
  const applied=await f.confirm(plan.token);
  assert.equal(applied.ok,true);
  assert.equal(applied.updated,2);
  assert.equal(f.writes,1);
  assert.equal(f.saves,1);
  assert.deepEqual(owner.libraryData,{actors:["甲"],adult:true,desc:"新简介",tags:["古风","仙侠"]});
  assert.deepEqual(f.owners[0],original[0]);
  assert.deepEqual(f.owners[2],original[2]);
  assert.equal(owner.title,"旧标题");
  assert.deepEqual(owner.episodes,[]);
  await assert.rejects(f.confirm(plan.token),{code:"BAD_INPUT"});
});

test("按用户、平台和剧号隔离，过期及排队超时均不写入，并发确认只执行一次",async()=>{
  const f=fixture(), {token}=f.preview();
  await assert.rejects(f.apply(1,source,id,token),{code:"BAD_INPUT"});
  await assert.rejects(f.apply(uid,"other",id,token),{code:"BAD_INPUT"});
  await assert.rejects(f.apply(uid,source,"201",token),{code:"BAD_INPUT"});
  assert.equal(f.writes,0);
  const both=await Promise.allSettled([f.confirm(token),f.confirm(token)]);
  assert.deepEqual(both.map(p=>p.status),["fulfilled","rejected"]);
  assert.equal(f.writes,1);
  for(const delay of ["now","wait"]){
    const other=fixture(), plan=other.preview();
    other[delay]=(other[delay]||0)+120000;
    await assert.rejects(other.confirm(plan.token),{code:"BAD_INPUT"});
    assert.equal(other.writes,0);
  }
});

test("签发前后资料变动、换季、任务变化、档案摘要变化和只读恢复均拒绝覆盖",async()=>{
  const before=fixture();
  const change=before.merge(archiveTask(before.owners),{desc:"候选"}).changes;
  before.owners[0].libraryData.desc="手工改动";
  assert.throws(()=>before.review(uid,before.owners,change),{code:"BUSY"});
  assert.throws(()=>before.review(uid,before.owners,[{field:"title",before:"原名",after:"新名"}]),{code:"BUSY"});
  for(const edit of [
    t=>{t[0].libraryData.desc="手动更改";},
    t=>{t[1].library.season=2;},
    t=>{t[1].id="other";},
    t=>{t[1].archiveRecord.digest="second";},
    t=>{t[1].recovered=true;},
    t=>{t.pop();},
    t=>{t.length=0;}
  ]){
    const f=fixture(), plan=f.preview();
    edit(f.owners);
    await assert.rejects(f.confirm(plan.token),{code:"BUSY"});
    assert.equal(f.writes,0);
  }
});

test("JSON 或索引保存失败恢复原引用，外层回滚仍执行，失败令牌不复用",async()=>{
  const f=fixture(), target=f.owners[1], original=target.libraryData;
  const plan=f.preview();
  let rolledBack=false;
  const critical={};
  f.save=async (undo,guard)=>{
    assert.equal(guard,critical);
    undo();
    assert.equal(target.libraryData,original);
    throw Error("索引失败");
  };
  f.write=async ({save,changes,owners,commit})=>{
    assert.deepEqual(owners,f.owners);
    assert.equal(target.libraryData,original);
    assert.equal(changes.length,2);
    const restore=commit();
    assert.equal(target.libraryData.desc,"新简介");
    await save(()=>{restore();rolledBack=true;},critical);
  };
  await assert.rejects(f.confirm(plan.token),/索引失败/);
  assert(rolledBack);
  assert.equal(target.libraryData,original);
  await assert.rejects(f.confirm(plan.token),{code:"BAD_INPUT"});
  delete target.libraryData;
  f.write=async ({commit})=>{commit();throw Error("JSON 失败");};
  await assert.rejects(f.confirm(f.preview().token),/JSON 失败/);
  assert.equal(Object.hasOwn(target,"libraryData"),false);
});

test("准备事务期间不改内存，提交时再次核验，写入方不提交则不能报成功",async()=>{
  const f=fixture(), target=f.owners[1], original=target.libraryData;
  f.write=async ({commit,save})=>{
    await Promise.resolve();
    assert.equal(target.libraryData,original);
    f.owners[0].libraryData.tags=["其他题材"];
    commit();
    await save();
  };
  await assert.rejects(f.confirm(f.preview().token),{code:"BUSY"});
  assert.equal(target.libraryData,original);
  assert.equal(f.saves,0);
  f.write=async ()=>{};
  await assert.rejects(f.confirm(f.preview().token),{code:"BUSY"});
  assert.equal(target.libraryData,original);
});

async function onDisk(t) {
  const root=await fs.mkdtemp(path.join(os.tmpdir(),"aikan-fields-"));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const seriesDir=path.join(root,"短剧"), dir=path.join(seriesDir,"Season 01");
  await fs.mkdir(dir,{recursive:true});
  const season=path.join(dir,"season.nfo"), show=path.join(seriesDir,"tvshow.nfo");
  const original={desc:"旧简介",tags:["古风"],actors:["甲"],directors:["乙"],year:"2025",score:7};
  const task={id:"task",source,seriesId:id,title:"短剧 第一季",dir,episodes:[],metadata:[],
    library:{groupId:"g",seriesName:"短剧",season:1,seriesDir},libraryData:original,
    archiveList:{rows:[{id:"e1",number:1},{id:"e3",number:3}],total:3,first:1,gapLabel:"缺第 2 集"}};
  const owners=[task];
  for(const [file,n] of [[season,1],[show,undefined]]){
    await fs.writeFile(file,nfo({...original,title:task.title},"短剧",n));
    const st=await fs.stat(file);
    task.metadata.push({path:file,bytes:st.size,modified:st.mtimeMs});
  }
  const doc=await writeSeasonArchive({root,owners,refs:{}});
  const file=task.archiveRecord.path;
  const values={desc:"新简介",tags:["历史"],actors:["丙"],directors:["丁"],year:"2026",score:9};
  const state={task,season,show,doc,file,values,async save(){}};
  const api=createArchiveFields({
    root,locked:(_s,_i,fn)=>fn({tasks:owners,save:state.save}),
    write:args=>writeConfirmedFields({root,...args})
  });
  const {token}=api.review(uid,owners,api.merge(task,values).changes);
  state.apply=()=>api.apply(uid,source,id,token);
  return state;
}

test("真实受管 JSON 只替换已确认字段，保留缺集和手改的整剧 NFO",async t=>{
  const {task,doc,file,season,show,values,apply}=await onDisk(t);
  await fs.writeFile(show,"手工整理");
  const old=await fs.readFile(file,"utf8");
  const result=await apply();
  assert.equal(result.updated,6);
  const updated=JSON.parse(await fs.readFile(file,"utf8"));
  assert.deepEqual(updated,{...JSON.parse(old),...values,updatedAt:updated.updatedAt});
  assert.deepEqual(updated.episodes,doc.episodes);
  assert.equal(updated.gapLabel,"缺第 2 集");
  assert.equal(updated.complete,false);
  assert.deepEqual(task.libraryData,values);
  assert.match(await fs.readFile(season,"utf8"),/<plot>新简介<\/plot>/);
  assert.equal(await fs.readFile(show,"utf8"),"手工整理");
});

test("真实多文件更新在保存失败时恢复 JSON、NFO 和内存登记",async t=>{
  const f=await onDisk(t);
  const before=structuredClone(f.task);
  const contents=()=>Promise.all([f.file,f.show,f.season].map(file=>fs.readFile(file,"utf8")));
  const files=await contents();
  f.save=async undo=>{
    assert.equal(f.task.libraryData.desc,"新简介");
    assert.notEqual(f.task.archiveRecord.digest,before.archiveRecord.digest);
    undo();
    throw Error("模拟索引保存失败");
  };
  await assert.rejects(f.apply(),/模拟索引保存失败/);
  assert.deepEqual(f.task,before);
  assert.deepEqual(await contents(),files);
});

test("同季早期任务的 NFO 简介需独立确认，不改分季档案、分集、整剧或手工文件",async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),"aikan-synopsis-"));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const seriesDir=path.join(root,"同剧"),dir=path.join(seriesDir,"Season 02");
  await fs.mkdir(dir,{recursive:true});
  const file=path.join(dir,"season.nfo");
  const base={source,seriesId:id,dir,title:"同剧第二季",episodes:[],library:{season:2,seriesDir,seriesName:"同剧",groupId:"show"}};
  const first={...base,id:"1",libraryData:{desc:"旧文",tags:["奇幻"]}};
  const latest={...base,id:"2",libraryData:{desc:"新文",tags:["奇幻"],score:8,year:"2026"}};
  const owners=[first,latest];
  await fs.writeFile(file,nfo({...latest.libraryData,title:base.title,desc:"旧文"},"同剧",2));
  const stat=await fs.stat(file);
  first.metadata=[{path:file,bytes:stat.size,modified:stat.mtimeMs}];
  await writeSeasonArchive({root,owners,refs:{}});
  const original=await fs.readFile(latest.archiveRecord.path);
  let saves=0;
  const api=createArchiveFields({root,locked:(s,i,fn)=>fn({tasks:owners,save:async()=>{saves++;}})});
  assert.equal(await api.reviewPlot(uid,owners,"来源已变化"),undefined);
  const plan=await api.reviewPlot(uid,owners,"新文");
  assert.deepEqual(plan.changes.map(c=>[c.before,c.after]),[["旧文","新文"]]);
  assert.match(await fs.readFile(file,"utf8"),/<plot>旧文<\/plot>/);
  await assert.rejects(api.apply(1,source,id,plan.token));
  await api.apply(uid,source,id,plan.token);
  assert.equal(await fs.readFile(file,"utf8"),nfo({...latest.libraryData,title:base.title},"同剧",2));
  assert.deepEqual(await fs.readFile(latest.archiveRecord.path),original);
  assert.equal(await api.reviewPlot(uid,owners,"新文"),undefined);
  await fs.writeFile(file,"手工调整");
  assert.equal(await api.reviewPlot(uid,owners,"新文"),undefined);
  assert.equal(saves,1);
});
