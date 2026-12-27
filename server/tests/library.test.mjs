import test from "node:test";
import assert from "node:assert/strict";
import { lstat, mkdtemp, mkdir, rm, writeFile, readFile, readdir, symlink, access } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { createDownloads } from "../downloads.mjs";
import { moveSeason, suggestSeries } from "../library.mjs";

const seasons = [{ id: "a", title: "向海 第一季", season: 1 }, { id: "b", title: "向海 第二季", season: 2 }];
const specs = {
  a: { title: "向海 第一季", seasons }, b: { title: "向海 第二季", seasons },
  c: { title: "向海 第三季" }, d: { title: "向海 第四季" },
  e: { title: "向海", season: 1, collectionId: "y" }, f: { title: "向海", season: 2, collectionId: "y" },
};
async function fixture(t) {
  const dataDir = await mkdtemp(path.join(tmpdir(), "aikan-library-"));
  const catalog = { async detail(source, id) {
    return { ...specs[id], source, id, builtin: true,
      episodes: [1, 2].map(n => ({ id: id + n, name: "第 " + n + " 集" })) };
  } };
  const provider = { async stream(id) {
    const data = Buffer.alloc(16);
    data.writeUInt32BE(16); data.write("ftyp" + id, 4);
    return { codec: "h264", total: data.length, async chunk() { return data; } };
  } };
  const open = async () => {
    const manager = createDownloads({ catalog, provider, dataDir, concurrency: 3, spawn() { throw Error("no probe"); }, log() {} });
    await manager.ready;
    return manager;
  };
  t.after(async () => { await rm(dataDir, {recursive:true, force:true, maxRetries:3}); });
  return { open, dataDir, m: await open() };
}
async function done(m, id, input = {}) {
  const task = await m.create({ source: "local", id, ...input });
  for (let i = 0; i < 300; i++) {
    const result = m.get(task.id);
    if (result.status === "done") {
      assert.equal(result.progress.failed, 0);
      return result;
    }
    assert.notEqual(result.status, "failed", JSON.stringify(result));
    await wait(5);
  }
  throw Error("下载超时");
}

test("季表关联优先，同名、仅有标题和不同来源均隔离", async t => {
  const { m } = await fixture(t);
  const [a, b, c, d, e, f] = await Promise.all(Object.keys(specs).map(id => done(m, id)));
  assert.equal(a.library.groupId, b.library.groupId);
  assert.equal(e.library.groupId, f.library.groupId);
  assert.equal(new Set([a, c, d, e].map(v => v.library.groupId)).size, 4);
  assert.equal(a.dir, path.join(m.rootDir, "向海", "Season 01"));
  assert.equal(b.dir, path.join(m.rootDir, "向海", "Season 02"));
  assert.equal(b.merge, false);
  assert.equal((await readFile(path.join(b.dir, "向海 - S02E01.mp4"))).subarray(8, 10).toString(), "b1");
  const other = await done(m, "a", {source:"other"});
  assert.notEqual(other.library.groupId, a.library.groupId);
  assert.deepEqual(await readdir(path.dirname(a.dir)).then(v => v.sort()), ["Season 01", "Season 02", "tvshow.nfo"]);
  await m.remove(a.id);
  await access(path.join(path.dirname(b.dir), "tvshow.nfo"));
  await m.remove(b.id);
  await assert.rejects(access(path.dirname(a.dir)), {code:"ENOENT"});
});

test("手动跨源归并、拆分、原文件名冲突、重启后补集、保留外部文件", async t => {
  const { m, open } = await fixture(t);
  const a = await done(m, "a");
  const c = await done(m, "c", { source: "other", mode:"episodes", episodes:[0] });
  const groupId = a.library.groupId;
  await assert.rejects(m.organize(c.id,{groupId,season:1}), /已归档/);
  const dst = path.join(path.dirname(a.dir), "Season 03");
  await mkdir(dst);
  const first = path.join(dst, "向海 - S03E01.mp4");
  await writeFile(first, "user");
  await assert.rejects(m.organize(c.id,{groupId,season:3}), /未覆盖/);
  assert.equal(await readFile(first,"utf8"), "user");
  assert.equal(m.get(c.id).dir, c.dir);
  await rm(first);
  await m.organize(c.id,{groupId,season:3});
  await access(first);
  assert.match(await readFile(path.join(dst, "season.nfo"), "utf8"), /<seasonnumber>3<\/seasonnumber>/);
  await assert.rejects(access(path.dirname(c.dir)), {code:"ENOENT"});
  const restarted = await open();
  const added = await done(restarted,"c",{source:"other", mode:"missing"});
  assert.equal(added.dir,dst);
  assert.deepEqual(added.episodes.map(e=>e.epId),["c2"]);
  await assert.rejects(restarted.create({source:"other",id:"c", mode:"missing"}), /已齐全/);
  await restarted.organize(c.id,{seriesName:"独立作品",season:4,split:true});
  const next = restarted.get(c.id).dir;
  assert.equal(restarted.get(added.id).dir,next);
  assert.equal(next,path.join(m.rootDir,"独立作品","Season 04"));
  await access(path.join(next,"独立作品 - S04E02.mp4"));
  assert.match(await readFile(path.join(next,"season.nfo"), "utf8"), /<seasonnumber>4<\/seasonnumber>/);
  await assert.rejects(access(path.join(dst,"season.nfo")), { code: "ENOENT" });
  await access(path.join(path.dirname(a.dir),"tvshow.nfo"));
  assert.match(await readFile(path.join(path.dirname(next),"tvshow.nfo"),"utf8"),/<title>独立作品<\/title>/);
  await writeFile(path.join(next,"私有文件"),"user");
  await restarted.remove(c.id);
  await restarted.remove(added.id);
  assert.deepEqual(await readdir(next),["私有文件"]);
});

test("设置按字段保存，不创建季文件夹时分集和合并命名仍区分季，跨平台冲突拒绝", async t => {
  const { m, open } = await fixture(t);
  const opts = { crossSource: true, seasonFolders: false, nfo:false };
  await m.setSettings({subdir:"shorts"});
  const settings = await m.setSettings({library:opts});
  const x = await open();
  assert.equal(x.getSettings().subdir,"shorts");
  assert.deepEqual(x.getSettings().library,settings.library);
  await assert.rejects(x.setSettings({library:{crossSource:1}}),/开关/);
  const a = await done(x,"e"), b = await done(x,"b",{source:"other"});
  assert.equal(a.dir,b.dir);
  await assert.rejects(x.create({source:"another", id:"a"}),/已归档/);
  const c = await done(x,"c",{source:"other"});
  assert.notEqual(c.dir,b.dir);
  await x.remove(a.id);
  assert.deepEqual((await readdir(b.dir)).sort(),["aikanduanju-season-02.json","向海 - S02E01.mp4","向海 - S02E02.mp4"]);
});

test("仅明确季号提示候选，拒绝不合法路径、符号链接和越界季度", async t => {
  const { m,dataDir } = await fixture(t);
  assert.equal(suggestSeries({title:"向海（第十二季）"}).season,12);
  assert.equal(suggestSeries({title:"向海 S03"}).candidate,true);
  assert.equal(suggestSeries({title:"向海2"}).candidate,false);
  await assert.rejects(m.create({source:"local",id:"a",library:{season:0}}),/季度/);
  await assert.rejects(m.create({source:"local",id:"a",library:{seriesName:"../x"}}),/名称/);
  await symlink(dataDir,path.join(m.rootDir,"sym"));
  await assert.rejects(m.setSettings({subdir:path.relative(dataDir,path.join(m.rootDir,"sym","sub"))}),/符号链接/);
});

test("整理写状态失败后恢复任务及旧目录，保留原片",async t=>{
  const { dataDir }=await fixture(t);
  const dir=path.join(dataDir,"old");
  await mkdir(dir);
  await writeFile(path.join(dir,"sample.mp4"),"original");
  const old={dir,episodes:[{status:"done",file:"sample.mp4",bytes:8,index:0}]};
  const target={seasonFolders:true,season:1,standardNames:true,seriesName:"目标",seriesDir:path.join(dataDir,"new")};
  await assert.rejects(moveSeason([old],[old],target,dataDir,async()=>{throw Error("故障");}),/故障/);
  assert.equal(old.dir,dir);
  assert.equal(await readFile(path.join(dir,"sample.mp4"),"utf8"),"original");
  await assert.rejects(access(target.seriesDir),{code:"ENOENT"});
});

test("拆分季使用已保存的分季海报，不丢失原系列的海报，提交失败时可撤回", async t => {
  const root=await mkdtemp(path.join(tmpdir(),"aikan-poster-"));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const seriesDir=path.join(root,"原剧"), dir=path.join(seriesDir,"Season 02");
  await mkdir(dir,{recursive:true});
  const file=path.join(dir,"season02-poster.jpg");
  await writeFile(file,"second");
  await writeFile(path.join(seriesDir,"poster.jpg"),"first");
  const item={dir,library:{seriesDir,season:2},episodes:[],metadata:[{path:file,bytes:6}]};
  const target={seriesDir:path.join(root,"新剧"),seriesName:"新剧",seasonFolders:true,season:1};
  const all=[item,{library:{seriesDir,season:1}}];
  await assert.rejects(moveSeason([item],all,target,root,async()=>{throw Error('rollback');}),/rollback/);
  await assert.rejects(access(target.seriesDir));
  await moveSeason([item],all,target,root,async()=>{});
  assert.equal(await readFile(path.join(seriesDir,"poster.jpg"),'utf8'),"first");
  const newCover=path.join(target.seriesDir,"poster.jpg");
  assert.equal(await readFile(newCover,'utf8'),"second");
  assert.ok(item.metadata.some(m=>m.path===newCover && m.bytes===6));
  await writeFile(newCover,"custom");
  assert.equal(await readFile(path.join(item.dir,"season01-poster.jpg"),'utf8'),"second");
});

test("多任务分季整理保留系列海报、各季海报和季档案，不串季，不在目录间误移", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "series-move-"));
  t.after(() => rm(root, {recursive:true, force:true}));
  const from = path.join(root, "剧集"), s2 = path.join(from, "Season 02");
  await mkdir(s2, { recursive: true });
  const files = [
    [from, "poster.jpg", "first"], [from, "tvshow.nfo", "summary"],
    [from, "season02-poster.jpg", "two"], [s2, "season02-poster.jpg", "two"],
    [s2, "poster.jpg", "two"], [s2, "season.nfo", "summary two"],
  ];
  const series = { seriesDir: from, seasonFolders: true, seriesName: "剧集", season: 2 };
  const a = { dir: s2, library: series, episodes: [], metadata: [] };
  const b = { ...a, metadata: [] };
  const first = { dir: path.join(from,"Season 01"), library:{ ...series, season:1 } };
  for (const [dir, name, data] of files) {
    const file = path.join(dir, name);
    await writeFile(file, data);
    const stat = await lstat(file);
    (dir === from ? a : b).metadata.push({path:file, bytes:stat.size, modified:stat.mtimeMs});
  }
  const target = { ...series, seriesDir:path.join(root, "独立") };
  const all = [a, b, first];
  await assert.rejects(moveSeason([a,b], all, target, root, async () => { throw Error("撤回"); }), /撤回/);
  for (const [dir, name, data] of files) assert.equal(await readFile(path.join(dir,name), "utf8"),data);
  assert.deepEqual(first.metadata, []);
  await moveSeason([a,b], all, target, root, async () => {});
  assert.equal(await readFile(path.join(from,"poster.jpg"), "utf8"), "first");
  assert.deepEqual(first.metadata.map(m=>path.basename(m.path)).sort(), ["poster.jpg","tvshow.nfo"]);
  assert.deepEqual((await readdir(from)).sort(), ["poster.jpg","tvshow.nfo"]);
  for (const key of ["poster.jpg", "season02-poster.jpg", "Season 02/poster.jpg", "Season 02/season02-poster.jpg"]) {
    assert.equal(await readFile(path.join(target.seriesDir,key),"utf8"), "two");
  }
  assert.equal(await readFile(path.join(target.seriesDir,"Season 02/season.nfo"),"utf8"), "summary two");
  assert.equal(a.dir,b.dir);
  assert.equal(new Set([...a.metadata,...b.metadata].map(m=>m.path)).size,5);
});
