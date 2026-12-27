// 从已挂载的媒体目录重建只读索引。磁盘档案只提供资料和相对文件名，不授予来源或写入权限。
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { checkPath } from './library.mjs';
import { openRegular } from './offline-inspect.mjs';
import { fail } from './errors.mjs';
import { versionedArchiveInfo, versionedArchiveMarker } from './season-archive.mjs';

const manifestName = /^aikanduanju-season-(\d{2,3})\.json$/i;
const seasonFolder = /^Season\s+(\d{1,3})$/i;
const invalid = /[\x00-\x1f\x7f/\\]/;
const validNumber = n => Number.isSafeInteger(n) && n > 0;
const validSeason = n => validNumber(n) && n <= 999;
const idOf = (...args) => createHash('sha256').update(JSON.stringify(args)).digest('hex').slice(0,32);
const text = (s, max=512) => typeof s==='string' ? s.trim().slice(0,max) : '';
const names = a => Array.isArray(a) ? a.slice(0,100).map(v=>text(v?.name??v,120)).filter(Boolean) : [];
const video = name => typeof name==='string' && Buffer.byteLength(name)<=255 && !invalid.test(name) && !/^[.@]|\.(?:part|tmp|bak|backup)\.mp4$/i.test(name) && /\.mp4$/i.test(name);
const readable = e => ['ENOENT','EACCES','ENOTDIR','ELOOP','EPERM','BAD_INPUT','NOT_FOUND'].includes(e.code);

async function readInfo(root,dir,name,limit) {
  let handle;
  try {
    const file=path.join(dir,name),r=await openRegular(root,file);
    handle=r.handle;
    if(r.stat.nlink!==1 || r.stat.size>limit || !r.stat.size)return null;
    const buf=Buffer.alloc(r.stat.size);
    const {bytesRead}=await handle.read(buf,0,buf.length,0);
    // 空库迁移没有原任务的摘要，不能沿用受管档案的多链接例外，也不导入链接 NFO 的文本。
    const stable=s=>s.isFile()&&s.nlink===1&&s.dev===r.stat.dev&&s.ino===r.stat.ino&&s.size===r.stat.size&&
      s.mtimeMs===r.stat.mtimeMs&&s.ctimeMs===r.stat.ctimeMs;
    await checkPath(root,dir);
    return bytesRead===r.stat.size&&stable(await handle.stat())&&stable(await fs.lstat(file))?buf:null;
  } catch (e) { if(!readable(e))throw e; return null; }
  finally { await handle?.close(); }
}

// 只识别本程序写出的平面文本字段。拒绝实体、外链和带声明的复杂 XML。
async function nfo(root,dir,type) {
  const xml=(await readInfo(root,dir,type+'.nfo',512*1024))?.toString('utf8');
  if(!xml || /<!DOCTYPE|<!ENTITY/i.test(xml) || !xml.includes('<'+type+'>') || !xml.includes('</'+type+'>'))return null;
  const entities={amp:'&',lt:'<',gt:'>',quot:'"',apos:"'"};
  const list=key=>Array.from(xml.matchAll(new RegExp('<'+key+'>([^<]+)</'+key+'>','g')),m=>
    m[1].replace(/&(amp|lt|gt|quot|apos);/g,(_,name)=>entities[name]).trim());
  const one=k=>list(k)[0];
  return {title:one('title'),season:Number(one('seasonnumber')),desc:one('plot')||one('outline'),
    tags:[...new Set([...list('genre'),...list('tag')])],actors:[...new Set([...list('actor'),...list('name')])],directors:list('director'),
    score:one('rating'),year:one('year')};
}

// 只读取顶层盒头，跳过媒体载荷。整库迁移时无需逐集解码数十 GB 的视频。
async function mp4Header(handle,size) {
  const b=Buffer.alloc(16);
  let offset=0,moov=false,mdat=false;
  for(let boxes=0;boxes<256 && offset+8<=size;boxes++){
    const {bytesRead}=await handle.read(b,0,b.length,offset);
    if(bytesRead<8)return false;
    const type=b.toString('latin1',4,8);
    const small=b.readUInt32BE(0);
    if(small===1 && bytesRead<16)return false;
    const length=small===1 ? Number(b.readBigUInt64BE(8)) : small || size-offset;
    const payload=length-(small===1?16:8);
    if(!Number.isSafeInteger(length)||payload<0||length>size-offset)return false;
    if(!offset && (type!=='ftyp'||payload<8))return false;
    if(type==='moov' && payload>=8)moov=true;
    if(type==='mdat' && payload>0)mdat=true;
    if(moov&&mdat)return true;
    offset+=length;
  }
  return false;
}

async function media(root,dir,file,bytes) {
  if(!video(file))return null;
  let handle;
  try {
    const r=await openRegular(root,path.join(dir,file));
    handle=r.handle;
    const {stat}=r;
    if(stat.nlink!==1 || stat.size<16 || (bytes!==undefined && stat.size!==bytes))return null;
    if(!await mp4Header(handle,stat.size))return null;
    const current=await handle.stat();
    if(current.size!==stat.size || current.mtimeMs!==stat.mtimeMs)return null;
    return {file,bytes:stat.size,modified:stat.mtimeMs,status:'done',error:''};
  } catch(e) { if(!readable(e))throw e;return null; }
  finally { await handle?.close(); }
}

function nfoCandidates(files,season,seasonFolders) {
  const eps=[];
  for(const file of files){
    const numbered=/(?:^|[ ._-])S(\d{1,3})E(\d+)\.mp4$/i.exec(file);
    const legacy=seasonFolders?/^(\d+)-[^/]+\.mp4$/i.exec(file):/^S(\d{1,3})-(\d+)-[^/]+\.mp4$/i.exec(file);
    const number=numbered && +numbered[1]===season ? +numbered[2] :
      legacy && seasonFolders ? +legacy[1] : legacy && +legacy[1]===season ? +legacy[2] : 0;
    if(validNumber(number))eps.push({number,id:'local-'+number,file,status:'ready'});
  }
  return eps;
}

function attributes(row) {
  return {desc:text(row.desc,12000),actors:names(row.actors),directors:names(row.directors),
    tags:names(row.tags),score:['number','string'].includes(typeof row.score)&&Number.isFinite(+row.score)?+row.score:0,
    year:text(typeof row.year==='number'?String(row.year):row.year,4)};
}

export async function recoverArchives(root,{known=[],signal}={}){
  const report={archives:0,nfo:0,seasons:0,episodes:0,merged:0,skipped:0,conflicts:0};
  const items=[],archiveDirs=new Set(),indexed=new Set(known);
  if(!path.isAbsolute(root)||path.resolve(root)!==root||!(await fs.lstat(root)).isDirectory())throw fail('BAD_INPUT','媒体根目录无效');

  async function restore(dir,season,seasonFolders,row,archiveDigest,archiveFile){
    const manifest=!!archiveDigest;
    const seriesDir=seasonFolders?path.dirname(dir):dir;
    const source=manifest?row.source:'nfo',id=manifest?row.seriesId:String(season);
    if(!validSeason(season)||row.season!==season||!Array.isArray(row.episodes)||
       typeof source!=='string'||!source.trim()||source.length>64||typeof id!=='string'||!id.trim()||id.length>256){
      report.skipped++;return;
    }
    const namesSeen=new Set(),numbers=new Set(),ids=new Set(),episodes=[];
    const available=row.episodes.filter(e=>e?.status==='ready');
    const merged=row.merged;
    // 已有任务的季不拆成第二个条目，尤其不能把同季升级前保留的原件当作新分集。
    for(const e of [...available,...(merged?[merged]:[])]){
      if(!video(e.file))continue;
      if(indexed.has(path.join(dir,e.file)) || namesSeen.has(e.file)){
        report.conflicts++;return;
      }
      namesSeen.add(e.file);
    }
    for(const e of available){
      signal?.throwIfAborted();
      if(!validNumber(e.number)||typeof e.id!=='string'||!e.id.trim()||e.id.length>2048||
         (manifest&&!validNumber(e.bytes))){
        report.skipped++;continue;
      }
      if(numbers.has(e.number)||ids.has(e.id)){report.conflicts++;return;}
      numbers.add(e.number);ids.add(e.id);
      const spec=typeof e.file==='string' && /(?:^|[ ._-])S(\d{1,3})E(\d+)(?:[.-]|$)/i.exec(e.file);
      if(spec && (+spec[1]!==season||+spec[2]!==e.number)){report.conflicts++;return;}
      const record=await media(root,dir,e.file,e.bytes);
      if(!record){report.skipped++;continue;}
      const codec=text(e.codec,48),width=validNumber(e.width)?e.width:0,height=validNumber(e.height)?e.height:0;
      const duration=Number.isFinite(e.duration)&&e.duration>0?e.duration:0;
      episodes.push({...record,name:text(e.name)||'第 '+e.number+' 集',number:e.number,epId:e.id,total:record.bytes,
        quality:text(e.quality,32),codec,meta:{codec,width,height,duration},duration});
    }
    episodes.sort((a,b)=>a.number-b.number);
    episodes.forEach((e,index)=>{e.index=index;});
    let movie;
    if(merged){
      movie=validNumber(merged.bytes)&&await media(root,dir,merged.file,merged.bytes);
      if(movie){
        if(Array.isArray(merged.episodeIds) && merged.episodeIds.every(v=>typeof v==='string'&&v.length<=2048))
          movie.episodeIds=merged.episodeIds;
      }else report.skipped++;
    }
    if(!episodes.length&&!movie)return;
    const total=validNumber(row.totalEpisodes)?row.totalEpisodes:episodes.length;
    const first=row.numberStart??1;
    const complete=manifest && row.finished===true && row.complete===true && validNumber(row.totalEpisodes) &&
      validNumber(first) && row.episodes.length===total && episodes.length===total && episodes.every((e,i)=>e.number===first+i);
    const seriesName=text(row.seriesName,180)||path.basename(seriesDir);
    if(!seriesName||invalid.test(seriesName)||/[\u2028\u2029]/.test(seriesName)||/^\.+$/.test(seriesName)){report.skipped++;return;}
    const relative=path.relative(root,seriesDir);
    const groupId='archive-'+idOf(relative);
    const seriesId=idOf(source,id,relative,season);
    const updatedAt=episodes.reduce((last,e)=>Math.max(last,e.modified),movie?.modified||0);
    items.push({source:'archive',seriesId,archiveSource:source,archiveSeriesId:manifest?id:seriesId,archiveComplete:complete,archiveDigest,archiveFile,
      archiveVerifiedAt:validNumber(row.lastVerifiedAt)?row.lastVerifiedAt:0,
      archiveNumberStart:validNumber(first)?first:1,recovered:true,hidden:true,keepEpisodes:true,
      title:text(row.title)||seriesName+' 第'+season+'季',finished:manifest&&row.finished===true,
      totalEpisodes:total,dir,libraryData:attributes(row),library:{root,seriesDir,seasonFolders,season,groupId,seriesName,
        standardNames:true,confirmed:false},quality:'local',episodes,createdAt:updatedAt,updatedAt,status:'done',error:'',
      cover:'',metadata:[],mode:'all',merge:!!movie,merged:movie||{status:'none',file:'',bytes:0,error:''}});
    report[manifest?'archives':'nfo']++;
    report.seasons++;report.episodes+=episodes.length;if(movie)report.merged++;
  }

  async function walk(dir,depth){
    signal?.throwIfAborted();
    await checkPath(root,dir);
    const children=[],files=[],seasons=new Map(),commits=new Map();
    let invalidManifest=false;
    const entries=await fs.opendir(dir);
    for await(const entry of entries){
      signal?.throwIfAborted();
      const name=entry.name;
      if(invalid.test(name)||name.startsWith('.')||name.startsWith('@'))continue;
      // 仅按本层完成标记选版本。未发表候选不被打开，也绝不递归旧事务的隐藏目录。
      const marker=/^aikanduanju-season-(\d{2,3})\.v2-.*\.json\.committed$/i.exec(name);
      if(marker){
        archiveDirs.add(dir);
        const n=+marker[1],file=name.slice(0,-'.committed'.length);
        if(commits.has(n)||!entry.isFile()||!name.endsWith('.committed')||!versionedArchiveInfo(file)){
          commits.set(n,null);report.conflicts++;
        }else commits.set(n,file);
        continue;
      }
      if(versionedArchiveInfo(name))continue;
      const match=manifestName.exec(name);
      if(match){
        archiveDirs.add(dir);
        const n=+match[1];
        if(!entry.isFile()||!validSeason(n)||seasons.has(n)){invalidManifest=true;report.conflicts++;}
        else seasons.set(n,name);
      }else if(entry.isSymbolicLink())continue;
      else if(entry.isDirectory()){
        if(depth<32&&!/^backup(?:[-_]|$)/i.test(name))children.push(path.join(dir,name));
        else report.skipped++;
      }else if(entry.isFile()&&video(name))files.push(name);
    }
    const folder=dir===root?null:seasonFolder.exec(path.basename(dir));
    for(const [n,name] of commits)seasons.set(n,name);
    if(!invalidManifest && seasons.size){
      for(const [n,name] of seasons){
        if(folder&&+folder[1]!==n){report.conflicts++;continue;}
        if(!name)continue;
        const version=versionedArchiveInfo(name);
        const marker=version&&await readInfo(root,dir,name+'.committed',1024);
        let committedId;
        if(version){
          try{if(marker)committedId=JSON.parse(marker)?.id;}
          catch(e){if(!(e instanceof SyntaxError))throw e;}
          if(typeof committedId!=='string'||!committedId.trim()||committedId.length>256||
             !marker.equals(versionedArchiveMarker(committedId,n,version.txn))){report.conflicts++;continue;}
        }
        const bytes=await readInfo(root,dir,name,16*1024*1024);
        let row;
        try{if(bytes)row=JSON.parse(bytes.toString('utf8').replace(/^\ufeff/,''));}
        catch(e){if(!(e instanceof SyntaxError))throw e;}
        if(row?.format!=='aikanduanju/season'||row.version!==1){report.skipped++;continue;}
        if(version){
          if(row.source!=='hongguo'||row.seriesId!==committedId||row.season!==n||
             !(await readInfo(root,dir,name+'.committed',1024))?.equals(marker)){report.conflicts++;continue;}
        }
        await restore(dir,n,!!folder,row,createHash('sha256').update(bytes).digest('hex'),name);
      }
    }else if(files.length&&!invalidManifest){
      const info=await nfo(root,dir,'season');
      const series=await nfo(root,folder?path.dirname(dir):dir,'tvshow');
      if(info||series){
        archiveDirs.add(dir);
        const numbers=folder?new Set([+folder[1]]):new Set(files.map(f=>+(/(?:^|[ ._-])S(\d{1,3})(?:E\d+|-\d+-[^/]+)\.mp4$/i.exec(f)?.[1]||0)).filter(validSeason));
        for(const season of numbers){
          const details=info?.season===season?info:(!folder&&season===1?series:null);
          if(folder&&info&&info.season!==season){report.conflicts++;continue;}
          const episodes=nfoCandidates(files,season,!!folder);
          if(episodes.length)await restore(dir,season,!!folder,{...details,seriesName:series?.title,season,episodes});
        }
      }
    }
    for(const child of children){
      try{await walk(child,depth+1);}
      catch(e){if(!readable(e))throw e;report.skipped++;}
    }
  }
  await walk(root,0);
  return {items,report,archiveDirs};
}
