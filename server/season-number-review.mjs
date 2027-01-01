// 只为已复核的同剧号改季生成一次性文件清单。路径、文件身份和 XML 均在服务器重建。
import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { digest, registeredFile } from "./archive-replace.mjs";
import { fail } from "./errors.mjs";
import { checkPath, episodeFile, retireLink, seasonDir } from "./library.mjs";
import { inspectSeasonFiles, verifySeasonFile } from "./season-files.mjs";
import { verifyIsolatedSeasonFile } from "./season-remove.mjs";
import { readAuditArchive } from "./season-archive.mjs";
import { videoVersion } from "./video-link.mjs";

const pad=n=>String(n).padStart(2,"0");
const stat=file=>fs.lstat(file,{bigint:true});
const inode=s=>[s.dev,s.ino,s.birthtimeNs,s.mode,s.uid,s.gid].join(":");
const version=s=>[inode(s),s.size,s.mtimeNs].join(":");
const stamp=s=>[version(s),s.ctimeNs,s.nlink].join(":");
const changed="季目录、分集或资料已变化，请重新预览";
const requireMatch=(ok,message=changed)=>{if(!ok)throw fail("PROTECTED",message);};

async function absent(file){
  try{await stat(file);}
  catch(error){if(error.code==="ENOENT")return;throw error;}
  throw fail("PROTECTED","目标季目录或资料已存在，不能覆盖");
}

// 用户的无关文件留在原处。中断后仅复核已改好的新目录，不重复改名或接管原目录。
const unrelated=name=>!/^aikanduanju-season-|^\.aikan-|\.(?:mp4|nfo)$|^(?:poster|season\d+-poster)\.(?:jpe?g|png|webp)$/i.test(name);
async function remainingFiles(dir){
  let before;
  try{before=await stat(dir);}
  catch(error){if(error.code==="ENOENT")return [];throw error;}
  requireMatch(before.isDirectory());
  const identities=[stamp(before)];
  for(const name of (await fs.readdir(dir)).sort()){
    const s=await stat(path.join(dir,name));
    requireMatch(s.isFile() && s.nlink===1n && unrelated(name),"原季仍有待核实的影片或资料");
    identities.push([name,stamp(s)]);
  }
  requireMatch(stamp(await stat(dir))===stamp(before));
  return identities;
}

async function readNfo(root,row,from,to,season){
  const {mtimeMs}=await fs.lstat(row.file);
  const {data,mode}=await registeredFile(root,{path:row.file,modified:mtimeMs,bytes:row.bytes,digest:row.digest});
  const text=data.toString("utf8"),tag=season?"seasonnumber":"season";
  const original="<"+tag+">"+from+"</"+tag+">";
  requireMatch(Buffer.from(text).equals(data) && text.includes("\n  "+original+"\n") &&
    text.split("<"+tag+">").length===2,"原 NFO 季号无法核实，已保留原件");
  const bytes=Buffer.from(text.replace(original,"<"+tag+">"+to+"</"+tag+">"));
  return {row,bytes,mode};
}

// 只在本次排他创建的新季目录中写入。临时名的内容全部读回后，才能排他发布为正式文件。
async function publishNfo(root,to,rewrite,created){
  const {bytes,mode}=rewrite;
  await checkPath(root,path.dirname(to));
  const tmp=path.join(path.dirname(to),".aikan-nfo-"+randomUUID()+".tmp");
  const handle=await fs.open(tmp,"wx+",mode);
  let written,linked=false;
  try{
    const initial=await handle.stat({bigint:true});
    try{
      await handle.writeFile(bytes);
      await handle.sync();
    }finally{
      const final=await handle.stat({bigint:true});
      if(inode(final)===inode(initial) && final.nlink===1n)written=final;
    }
    const s=await handle.stat();
    const record={path:to,dev:s.dev,ino:s.ino,bytes:bytes.length,modified:s.mtimeMs,digest:digest(bytes)};
    requireMatch(written && (await registeredFile(root,{...record,path:tmp})).links===1 &&
      stamp(written)===stamp(await stat(tmp)));
    await fs.link(tmp,to);
    linked=true;
    created.set(to,{stamp:written});
    requireMatch(await retireLink(root,tmp,written,to));
    const final=await stat(to);
    requireMatch(version(final)===version(written) && final.nlink===1n);
    rewrite.record=record;
    rewrite.identity=stamp(final);
    await verifyWritten(root,rewrite);
    return record;
  }finally{
    await handle.close();
    if(written && !linked)await retireLink(root,tmp,written).catch(()=>false);
  }
}

async function verifyWritten(root,rewrite){
  const {record,identity}=rewrite;
  requireMatch(record && (await registeredFile(root,record)).links===1 && stamp(await stat(record.path))===identity);
}

export async function planSeasonNumber({root,owners,all,lib,from:original,episodeIds,guard,progress}){
  const {library:old,dir}=owners[0],next=seasonDir(lib),series=old.seriesDir;
  const {season:from}=old,{season:to}=lib,aligned=from===to;
  const previousDir=seasonDir({...old,season:original});
  requireMatch(old.seasonFolders===true && old.standardNames===true && !old.detachedFrom &&
    path.dirname(series)===old.root && dir===seasonDir(old) && owners.every(t=>
      isDeepStrictEqual(t.library,old) && t.dir===dir && t.status==="done" && !t.recovered && !t.seasonFilesRemoved &&
      !t.mergeOnly && !t.replacement && !t.merged?.file && t.merged?.status!=="done" && !t.archiveRecord?.migrationTxn),
    "仅支持已归档、使用标准分季目录和文件名的原分集");
  requireMatch(!all.some(t=>!owners.includes(t) && (
    t.dir===dir || t.dir===next || t.dir===previousDir || t.library?.groupId===old.groupId && t.library.seriesDir!==series ||
    t.library?.seriesDir===series && (t.library.groupId!==old.groupId || [original,to].includes(t.library.season)) ||
    t.archiveSource===owners[0].source && t.archiveSeriesId===owners[0].seriesId ||
    [t.archiveRecord,...(t.metadata||[])].some(m=>m?.path && [dir,next].includes(path.dirname(m.path))))),
    "原季或目标季另有归档记录，请先核对");
  await checkPath(root,dir);
  const prior=await stat(dir),base=await stat(series);
  requireMatch(prior.isDirectory() && base.isDirectory());
  const remaining=aligned?await remainingFiles(previousDir):[];
  if(!aligned)await absent(next);
  const poster=n=>"season"+pad(n)+"-poster.jpg";
  const targetPoster=path.join(series,poster(aligned?original:to));
  const vacantPoster=async()=>{
    for(const suffix of [".jpg",".jpeg",".png",".webp"])await absent(targetPoster.replace(/\.jpg$/,suffix));
  };
  await vacantPoster();
  const assets=await inspectSeasonFiles({root,tasks:owners,allTasks:all});
  const checked=new Map(assets.files.map(row=>[row.file,row]));
  const records=owners.filter(t=>t.archiveRecord);
  const doc=await readAuditArchive(root,owners);
  const archive=records[0]?.archiveRecord?.path;
  requireMatch(records.length===1 && checked.has(archive) && doc && doc.seriesName===old.seriesName &&
    !doc.merged && !doc.gapLabel && doc.totalEpisodes===episodeIds.length && doc.episodes.length===episodeIds.length &&
    records[0].archiveList?.rows?.length===episodeIds.length && records[0].archiveList.at===doc.lastVerifiedAt,
    "原始季档案或分集目录待核实，不能改季");

  const entries=new Map(),destinations=new Set(),rewrites=new Map();
  const relative=f=>path.relative(old.root,f);
  async function add(file,destination,kind,action,proof){
    requireMatch(!entries.has(file) && !destinations.has(destination) &&
      [dir,series].includes(path.dirname(file)) && [next,series,dir].includes(path.dirname(destination)));
    const st=await stat(file);
    requireMatch(st.isFile() && st.nlink===1n,"存在非普通文件或共享硬链接，请先核对");
    const row={kind,before:relative(file),after:relative(destination),action};
    entries.set(file,{destination,row,identity:stamp(st),version:version(st),digest:proof?.digest});
    destinations.add(destination);
    if(action==="regenerate" && kind==="nfo"){
      requireMatch(proof,"同名 NFO 未经核实，不能改季");
      rewrites.set(file,await readNfo(root,proof,from,to,path.basename(file)==="season.nfo"));
    }
  }

  const expected=structuredClone(doc);
  expected.season=to;
  const names=new Set(await fs.readdir(dir));
  const episodes=owners.flatMap(t=>t.episodes);
  requireMatch(episodes.length===episodeIds.length && new Set(episodes.map(e=>e.index)).size===episodes.length);
  for(const ep of episodes){
    const i=ep.index,row=doc.episodes[i],saved=records[0].archiveList.rows[i];
    requireMatch(Number.isSafeInteger(i) && i>=0 && episodeIds[i]===ep.epId && row?.id===ep.epId &&
      saved?.id===ep.epId && row.number===ep.number && saved.number===ep.number && ep.number===doc.numberStart+i &&
      !ep.provisional && !ep.numberConflict && !ep.superseded && !ep.retainedFile && !ep.inMerged && !ep.replaces &&
      !ep.publishing && !ep.nfoPending && ep.status==="done" && row.status==="ready" && row.bytes===ep.bytes &&
      ep.file && ep.file===row.file && ep.file===episodeFile(old,ep.number,"",ep.file) && names.has(ep.file),
      "原分集、文件名或顺序不符，请重新核对");
    const name=episodeFile(lib,ep.number,"",ep.file),file=path.join(dir,ep.file);
    await videoVersion(root,file,ep);
    await add(file,path.join(next,name),"video","move");
    expected.episodes[i].file=name;
    const sidecar=ep.file.replace(/\.mp4$/i,".nfo");
    if(names.has(sidecar)){
      const original=path.join(dir,sidecar);
      await add(original,path.join(next,name.replace(/\.mp4$/i,".nfo")),"nfo","regenerate",checked.get(original));
    }
  }
  await add(archive,path.join(next,"aikanduanju-season-"+pad(to)+".json"),"archive","regenerate",checked.get(archive));
  for(const m of owners.flatMap(t=>t.metadata||[])){
    const file=m.path,name=path.basename(file),nested=path.dirname(file)===dir;
    const numbered=name===poster(from),season=nested && name==="season.nfo";
    const shared=!nested && path.dirname(file)===series && ["tvshow.nfo","poster.jpg","fanart.jpg"].includes(name);
    requireMatch(shared || checked.has(file) && (numbered || season || nested && name==="poster.jpg"),
      "本季资料未通过受管文件核验，已保留原件");
    const dest=path.join(nested?next:series,numbered?poster(to):name);
    await add(file,dest,name.endsWith(".nfo")?"nfo":"poster",shared?"keep":season?"regenerate":"move",checked.get(file)||m);
  }
  for(const name of names){
    const file=path.join(dir,name);
    if(entries.has(file))continue;
    requireMatch(!checked.has(file) && unrelated(name),"本季有未核实的旁挂资料，未改动文件");
    await add(file,file,"other","keep");
  }
  if(!entries.has(path.join(series,poster(from))))await absent(path.join(series,poster(from)));
  for(const [key,name] of Object.entries(expected.images)){
    const dest=entries.get(path.join(series,name))?.destination;
    if(dest)expected.images[key]=path.relative(series,dest);
  }
  const ordered=[...entries.values()].sort((a,b)=>a.row.before<b.row.before?-1:1);
  const directory={before:relative(dir),after:relative(next)};
  const fingerprint=digest(JSON.stringify([owners.map(t=>[t.id,t.source,t.seriesId,t.library,t.metadata,t.archiveRecord]),
    episodeIds,original,from,to,directory,stamp(base),stamp(prior),remaining,ordered]));
  const preview={fingerprint,directory,files:aligned?[]:ordered.map(e=>e.row),...(aligned&&{aligned:true})};

  async function beforeMove(){
    progress("正在准备第 "+to+" 季目录");
    requireMatch(stamp(await stat(series))===stamp(base) && stamp(await stat(dir))===stamp(prior));
    await vacantPoster();
    guard();
  }
  function checkStage(file,destination,st){
    const entry=entries.get(file);
    requireMatch(entry?.destination===destination && entry.identity===stamp(st));
  }
  async function beforeCommit(current){
    requireMatch(current && isDeepStrictEqual({...current,updatedAt:doc.updatedAt},expected),
      "新分季档案与预览不符，未提交调整");
    requireMatch(inode(await stat(series))===inode(base) && stamp(await stat(dir))===stamp(prior));
    await checkPath(root,next);
    const folder=await stat(next),names=await fs.readdir(next);
    const archiveFile=entries.get(archive).destination,archiveIdentity=stamp(await stat(archiveFile));
    requireMatch(names.length===[...destinations].filter(file=>path.dirname(file)===next).length &&
      names.every(name=>destinations.has(path.join(next,name))),"目标季目录有新增或缺失文件，请重新预览");
    for(const rewrite of rewrites.values())await verifyWritten(root,rewrite);
    guard();
    // 保存任务索引可能要等其他下载写完。真正发布索引前再次检查两边的文件和目录。
    return async()=>{
      requireMatch(stamp(await stat(archiveFile))===archiveIdentity && stamp(await stat(next))===stamp(folder) &&
        stamp(await stat(dir))===stamp(prior) &&
        inode(await stat(series))===inode(base));
      for(const [file,item] of entries){
        if(item.row.action!=="move")requireMatch(stamp(await stat(file))===item.identity);
        else {
          const a=await stat(file),b=await stat(item.destination);
          requireMatch(version(a)===item.version && version(b)===item.version);
        }
      }
      for(const {record,identity} of rewrites.values())requireMatch(stamp(await stat(record.path))===identity);
    };
  }
  async function retireNfo(file,held){
    const rewrite=rewrites.get(file);
    if(!held){
      await verifySeasonFile(root,rewrite.row);
      await verifyWritten(root,rewrite);
      return true;
    }
    await verifyIsolatedSeasonFile(root,rewrite.row,held,()=>verifyWritten(root,rewrite));
  }
  async function regenerate(file,destination,created){
    const rewrite=rewrites.get(file);
    requireMatch(rewrite);
    await verifySeasonFile(root,rewrite.row);
    return publishNfo(root,destination,rewrite,created);
  }
  return {assets,preview,guard,progress,total:episodeIds.length,beforeMove,checkStage,beforeCommit,regenerate,retireNfo};
}
