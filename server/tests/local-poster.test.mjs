import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync,spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm, mkdir, lstat, writeFile, symlink, unlink, link } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { backfillArt, findLocalPoster, localArtRefs, serveLocalPoster } from "../local-poster.mjs";
import { writeLibraryMetadata } from "../library-metadata.mjs";

const ff = { skip:spawnSync("ffmpeg",["-version"]).status===0 ? false : "需要 FFmpeg" };

async function setup(t) {
  const root = await mkdtemp(path.join(tmpdir(),"aikan-art-"));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const seriesDir = path.join(root,"旧库");
  const season = async n => {
    const dir = path.join(seriesDir,"Season "+String(n).padStart(2,"0"));
    await mkdir(dir,{recursive:true});
    return {
      library:{seriesName:"旧库",seriesDir,season:n},dir,source:"huangtao",seriesId:String(n),title:"旧库 第"+n+"季",
      cover:"/api/cover?source=huangtao&id="+n,libraryData:{desc:"第"+n+"季的剧情",tags:["剧目"]},
    };
  };
  return {root,seriesDir,season};
}

function image(color,size="90x120"){
  return execFileSync("ffmpeg",["-loglevel","error","-f","lavfi","-i","color=c="+color+":s="+size,
    "-frames:v","1","-c:v","png","-f","image2pipe","pipe:1"]);
}

test("分季各自保存、优先本季，断网后不再请求，手工编辑文件原样保留",ff,async t=>{
  const {root,seriesDir,season} = await setup(t);
  const first = await season(1), second = await season(2);
  const calls = [];
  const catalog = {cover:async(s,id)=>{ calls.push([s,id]); return {jpeg:image(id==="1"?"red":"blue")}; }};
  const a = await backfillArt({root,task:first,catalog});
  assert.deepEqual(a.missing,[]);
  assert.equal(a.refs.poster,"旧库/Season 01/poster.jpg");
  assert.equal(a.refs.seriesPoster,"旧库/poster.jpg");
  assert.equal(a.refs.seasonNfo,"旧库/Season 01/season.nfo");
  await writeFile(path.join(seriesDir,"tvshow.nfo"),"<tvshow><title>手工</title></tvshow>");
  const b = await backfillArt({root,task:second,catalog});
  assert.deepEqual(b.missing,[]);
  assert.equal(b.refs.poster,"旧库/Season 02/poster.jpg");
  assert.notEqual((await findLocalPoster(root,first)).etag,(await findLocalPoster(root,second)).etag);
  const file = path.join(second.dir,"season.nfo"),manual="<season><title>手动更新</title></season>";
  await writeFile(file,manual);
  const repeat = await backfillArt({root,task:second,catalog});
  assert.deepEqual(repeat.created,[]);
  await unlink(path.join(second.dir,"poster.jpg"));
  assert.equal((await findLocalPoster(root,second)).relative,"旧库/Season 02/season02-poster.jpg");
  assert.deepEqual((await backfillArt({root,task:second,catalog})).created,[path.join(second.dir,"poster.jpg")]);
  assert.deepEqual(calls,[["huangtao","1"],["huangtao","2"]]);
  assert.equal(await readFile(path.join(seriesDir,"tvshow.nfo"),"utf8"),"<tvshow><title>手工</title></tvshow>");
  assert.equal(await readFile(file,"utf8"),manual);
  await assert.rejects(backfillArt({root,task:second,detail:{source:"huangtao",id:"1"}}),{code:"BAD_INPUT"});
});

test("多链接海报只返回单帧 JPEG，多链接 NFO 只校验相对引用，不输出原文或改写",ff,async t=>{
  const {root,seriesDir,season}=await setup(t),task=await season(2);
  const poster=path.join(task.dir,"poster.jpg"),nfo=path.join(task.dir,"season.nfo");
  const bytes=Buffer.concat([image("red"),Buffer.from("private-metadata")]);
  await writeFile(poster,bytes);
  await link(poster,path.join(seriesDir,"poster.jpg"));
  const xml='<?xml version="1.0" encoding="UTF-8"?>\n<season>\n  <title>private-title</title>\n</season>\n';
  await writeFile(nfo,xml);
  await link(nfo,path.join(root,"copy.nfo"));
  const refs=await localArtRefs(root,task);
  assert.equal(refs.seasonPoster,"旧库/Season 02/poster.jpg");
  assert.equal(refs.seriesPoster,"旧库/poster.jpg");
  assert.equal(refs.seasonNfo,"旧库/Season 02/season.nfo");
  assert.doesNotMatch(JSON.stringify(refs),/private/);
  let result;
  await serveLocalPoster({headers:{}},{writeHead(){},end(data){result=data;}},root,task);
  assert.equal(result.toString("hex",0,3),"ffd8ff");
  assert(!result.includes("private-metadata"));
  assert.deepEqual(await readFile(poster),bytes);
  const st=await lstat(nfo);
  await writeLibraryMetadata({rootDir:root,seriesDir,seasonDir:task.dir,season:2,detail:{desc:"新简介"},
    settings:{poster:false},owned:[{path:nfo,bytes:st.size,modified:st.mtimeMs}]});
  assert.equal(await readFile(nfo,"utf8"),xml);
  assert.equal((await lstat(nfo)).ino,st.ino);
  await writeFile(nfo,'<!DOCTYPE season><season></season>');
  await writeFile(poster,"not-an-image");
  assert.equal((await localArtRefs(root,task)).seasonNfo,"");
  assert.equal(await findLocalPoster(root,task),null);
});

test("拒绝软链接与错误内容，分季图片失效后读取整剧，提供 304 和 HEAD",ff,async t=>{
  const {root,seriesDir,season}=await setup(t), task=await season(2);
  const poster = path.join(seriesDir,"poster.jpg");
  await writeFile(poster,image("yellow"));
  const alias = path.join(task.dir,"poster.jpg");
  await symlink(poster,alias);
  const corrupt=path.join(seriesDir,"season02-poster.jpg");
  await writeFile(corrupt,"<html>expired</html>");
  assert.equal((await findLocalPoster(root,task)).season,false);
  await assert.rejects(findLocalPoster(root,task,"../poster"),{code:"BAD_INPUT"});
  const server = createServer((req,res)=>serveLocalPoster(req,res,root,task).catch(()=>{res.writeHead(404);res.end();}));
  await new Promise(r=>server.listen(0,"127.0.0.1",r));
  t.after(()=>server.close());
  const uri="http://127.0.0.1:"+server.address().port;
  const result=await fetch(uri);
  assert.equal(result.status,200);
  assert.equal(result.headers.get("content-type"),"image/jpeg");
  assert.equal(Buffer.from(await result.arrayBuffer()).toString("hex",0,3),"ffd8ff");
  assert.equal((await fetch(uri,{headers:{"if-none-match":result.headers.get("etag")}})).status,304);
  const head=await fetch(uri,{method:"HEAD"});
  assert.equal(head.status,200);
  assert.equal((await head.arrayBuffer()).byteLength,0);
  await unlink(poster);
  assert.equal((await fetch(uri)).status,404);
  const result2=await backfillArt({root,task,catalog:{cover:async()=>({jpeg:image("red")})}});
  assert.equal(await readFile(corrupt,"utf8"),"<html>expired</html>");
  assert((await lstat(alias)).isSymbolicLink());
  assert.equal(result2.refs.seasonPoster,"旧库/Season 02/season02-poster.jpg");
  const linked=path.join(seriesDir,"linked");
  await symlink(task.dir,linked);
  await assert.rejects(backfillArt({root,task:{...task,dir:linked}}),{code:"BAD_INPUT"});
  await assert.rejects(backfillArt({root,task:{...task,dir:path.dirname(root)}}),{code:"BAD_INPUT"});
});

test("旧库无图且片源下架时，只从已验证的本地 MP4 取帧并标注，重复操作不更改视频",ff,async t=>{
  const {root,season}=await setup(t), task=await season(4);
  const file="第一集.mp4", full=path.join(task.dir,file);
  execFileSync("ffmpeg",["-loglevel","error","-f","lavfi","-i","testsrc2=s=128x192:d=2","-c:v","libx264",full]);
  const before=await readFile(full), st=await lstat(full);
  task.episodes=[{status:"done",file,bytes:st.size,modified:st.mtimeMs}];
  let calls=0;
  const catalog={cover:async()=>{calls++;throw new Error("已下架");}};
  const result=await backfillArt({root,task,catalog});
  assert.equal(result.generated.length,4);
  assert.deepEqual(result.missing,[]);
  assert.ok(result.generated.includes(result.refs.seasonPoster));
  assert.deepEqual((await backfillArt({root,task,catalog})).generated,[]);
  assert.equal(calls,1);
  assert.deepEqual(await readFile(full),before);
  assert.equal((await lstat(full)).mtimeMs,st.mtimeMs);
  const other=await season(5);
  other.episodes=[{status:"done",file:"../Season 04/"+file,bytes:st.size,modified:st.mtimeMs}];
  const missing=await backfillArt({root,task:other,catalog});
  assert.equal(missing.refs.seasonPoster,"");
  assert.equal(missing.refs.poster,result.refs.seriesPoster);
  assert.deepEqual(missing.missing,["seasonPoster"]);
});

test("平铺目录独立季海报、横版背景及媒体索引",ff,async t=>{
  const {root,season,seriesDir}=await setup(t),task=await season(2);
  task.dir=seriesDir;
  task.libraryData.fanart="https://example.org/wide.png";
  const result=await backfillArt({root,task,catalog:{cover:async()=>({jpeg:image("red")})},
    request:async()=>new Response(image("blue","240x120"))});
  assert.equal(result.refs.seasonNfo,"");
  assert.equal(result.refs.seasonPoster,"旧库/season02-poster.jpg");
  assert.equal(result.refs.fanart,"旧库/fanart.jpg");
  assert.deepEqual(await localArtRefs(root,task),result.refs);
  assert.equal((await findLocalPoster(root,task,"fanart")).relative,result.refs.fanart);
});
