import fs from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { execFileSync, spawnSync } from "node:child_process";
import { createDownloads } from "../downloads.mjs";
import { digest } from "../archive-replace.mjs";
import { episodeFile, seasonDir } from "../library.mjs";
import { nfo } from "../library-metadata.mjs";
import { episodeNfo } from "../episode-nfo.mjs";
import { writeSeasonArchive } from "../season-archive.mjs";

const source="hongguo",seriesId="7200000000000000001",seriesName="样片",from=20,to=21;
export const hasFfmpeg=spawnSync("ffmpeg",["-version"]).status===0;
export async function fixture(t,count=2,pictures=false){
  const dataDir=await fs.mkdtemp(path.join(tmpdir(),"season-number-review-"));
  const root=path.join(dataDir,"downloads"),state=path.join(root,"tasks.json"),seriesDir=path.join(root,seriesName);
  const library={root,seriesDir,seriesName,groupId:"group",season:from,seasonFolders:true,standardNames:true,confirmed:true};
  const dir=seasonDir(library),next=seasonDir({...library,season:to});
  let downloads;
  t.after(async()=>{await downloads?.shutdown();await fs.rm(dataDir,{recursive:true,force:true,maxRetries:3});});
  await fs.mkdir(dir,{recursive:true});
  const task={id:"dl-review-007abc",source,seriesId,dir,library,title:"样片 特别篇",builtin:true,status:"done",
    mode:"all",finished:true,totalEpisodes:count,createdAt:100,updatedAt:200,episodes:[],merged:{status:"none"},
    libraryData:{desc:"古镇的故事 & <小院>。",tags:["古装","悬疑"],actors:["甲","乙"]},metadata:[]};
  const metadata=async(file,content)=>{
    await fs.writeFile(file,content,{flag:"wx"});
    const s=await fs.lstat(file);
    task.metadata.push({path:file,bytes:s.size,modified:s.mtimeMs,ino:s.ino,dev:s.dev,digest:digest(content)});
  };
  await metadata(path.join(dir,"season.nfo"),nfo({...task.libraryData,title:task.title},seriesName,from));
  await metadata(path.join(seriesDir,"tvshow.nfo"),nfo(task.libraryData,seriesName));
  if(pictures){
    const jpg=execFileSync("ffmpeg",["-v","error","-f","lavfi","-i","color=s=64x64","-frames:v","1","-f","mjpeg","pipe:1"]);
    for(const file of ["season20-poster.jpg","Season 20/season20-poster.jpg","Season 20/poster.jpg"])
      await metadata(path.join(seriesDir,file),jpg);
  }
  const contents=[];
  for(let index=0;index<count;index++){
    const number=index+1,epId=String(7300000000000000000n+BigInt(number)),name="第 "+number+" 集";
    const file=episodeFile(library,number,"",""),video=path.join(dir,file);
    await fs.writeFile(video,"原片 "+number,{flag:"wx"});
    const s=await fs.lstat(video);
    task.episodes.push({epId,index,number,name,file,bytes:s.size,modified:s.mtimeMs,status:"done"});
    contents.push(episodeNfo({show:seriesName,season:from,episode:number,title:name,plot:task.libraryData.desc,
      tags:task.libraryData.tags,actors:task.libraryData.actors}));
    await fs.writeFile(video.replace(/\.mp4$/,".nfo"),contents.at(-1),{flag:"wx"});
  }
  const detail={source,id:seriesId,totalEpisodes:count,finished:true,subscriptionComplete:true,
    episodes:task.episodes.map(e=>({id:e.epId,name:e.name}))};
  await writeSeasonArchive({root:dataDir,owners:[task],detail,ffmpeg:"ffmpeg"});
  await fs.writeFile(state,JSON.stringify({version:1,tasks:[task],queue:[]}));
  async function open(){
    await downloads?.shutdown();
    downloads=createDownloads({dataDir,catalog:{},provider:{},log(){},deferQueueStart:true});
    await downloads.ready;
  }
  await open();
  const input={source,seriesId,from,to,episodeIds:detail.episodes.map(e=>e.id),guard:()=>true};
  const review=(options={})=>downloads.reviewSeasonNumber({...input,...options});
  return {review,open,dataDir,state,seriesDir,dir,next,task,contents,input,get downloads(){return downloads;}};
}
