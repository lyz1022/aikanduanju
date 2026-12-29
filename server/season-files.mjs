// 仅从已核实的任务及档案发现本季资料。调用方持有季锁，预览凭据和绝对路径均留在服务端。
import fs from 'node:fs/promises';
import path from 'node:path';
import {archiveGroup,checkPath,episodeFile,seasonDir} from './library.mjs';
import {digest,registeredFile} from './archive-replace.mjs';
import {readAuditArchive} from './season-archive.mjs';
import {episodeNfo} from './episode-nfo.mjs';
import {displayFields} from './field-values.mjs';
import {fail} from './errors.mjs';

const stop=()=>{throw fail('PROTECTED','本季资料或目录归属已变化，请重新核对');};
const dirId=st=>[st.dev,st.ino].join(':');
const stamp=st=>[dirId(st),st.size,st.mtimeNs,st.ctimeNs,st.birthtimeNs,st.mode,st.nlink,st.uid,st.gid].join(':');
const stat=file=>fs.lstat(file,{bigint:true});
const hex=value=>typeof value==='string'&&/^[0-9a-f]{64}$/.test(value);
const safeName=name=>typeof name==='string'&&!!name&&path.basename(name)===name&&!/[\\\x00-\x1f]/.test(name);
const permitted=name=>safeName(name)&&(/^(?:poster|season\d{2,3}-poster)\.jpg$/.test(name)||
  /^aikanduanju-season-\d{2,3}\.json$/.test(name)||name.endsWith('.nfo')&&name!=='tvshow.nfo'&&!name.startsWith('.'));

async function directory(root,dir){
  await checkPath(root,dir);
  const st=await stat(dir);
  if(!st.isDirectory())stop();
  return dirId(st);
}

// 先核实登记和完整字节，再独立比较精确时间、目录编号、链接数与属主。
// 历史登记只提供部分字段，缺少摘要时还须由调用方提供独立内容证据。
async function snapshot(root,file,record){
  if(!permitted(path.basename(file)))stop();
  const before=await stat(file);
  if(!before.isFile()||before.nlink!==1n||!before.size)stop();
  if(!record){
    const st=await fs.lstat(file);
    record={path:file,bytes:st.size,modified:st.mtimeMs,dev:st.dev,ino:st.ino};
  }
  const r=await registeredFile(root,record,16*1024*1024);
  const after=await stat(file);
  if(file!==r.file||!after.isFile()||stamp(before)!==stamp(after)||r.links!==1||
     r.parent!==await directory(root,path.dirname(file)))stop();
  return {file,bytes:r.data.length,digest:r.hash,stamp:stamp(before),dirId:r.parent};
}

export async function verifySeasonFile(root,row){
  let field='record';
  try{
    if(!hex(row.digest)||!path.isAbsolute(row.file)||path.resolve(row.file)!==row.file)stop();
    field='parent';
    if(await directory(root,path.dirname(row.file))!==row.dirId)stop();
    field='snapshot';
    const fresh=await snapshot(root,row.file);
    if(fresh.dirId!==row.dirId){field='parent';stop();}
    if(fresh.stamp!==row.stamp){
      const expected=row.stamp.split(':'),current=fresh.stamp.split(':');
      const index=current.findIndex((value,i)=>value!==expected[i]);
      field=['dev','ino','size','mtime','ctime','birth','mode','links','uid','gid'][index]||'identity';
      stop();
    }
    if(fresh.bytes!==row.bytes||fresh.digest!==row.digest){field='digest';stop();}
    return true;
  }catch(error){
    const blocked=fail('PROTECTED','本季资料或目录归属已变化，请重新核对');
    blocked.seasonField=field;
    if(['EAGAIN','EBUSY','EINTR','ENOENT','EACCES','EIO'].includes(error.code))blocked.readCode=error.code;
    throw blocked;
  }
}

// 分集 NFO 未持有独立写入凭据。必须由分集 ID、集号、文件名及生成器字节共同确认。
// 旧视频已清空时，只能按本季已确认的标准命名还原旁挂文件名。
function episodeEvidence(tasks,owner,doc){
  const names=new Map();
  if(!doc||owner.archiveList?.at!==doc.lastVerifiedAt||!Array.isArray(owner.archiveList?.rows))return names;
  const lib=owner.library,season=displayFields(doc,owner.editor?.season);
  const series=displayFields({title:doc.seriesName},owner.editor?.series);
  const unique=(rows,key)=>{
    const m=new Map();
    for(const row of rows){
      const k=row?.[key];
      m.set(k,m.has(k)?null:row);
    }
    return m;
  };
  const roster=unique(owner.archiveList.rows,'id'),numbers=unique(owner.archiveList.rows,'number');
  const archived=unique(doc.episodes,'id'),byNumber=unique(doc.episodes,'number');
  const episodes=tasks.filter(t=>!t.mergeOnly).flatMap(t=>t.episodes.filter(e=>e.status==='done'));
  const ids=unique(episodes,'epId'),positions=unique(episodes,'number');
  for(const ep of episodes){
    const {number,epId}=ep;
    if(!Number.isSafeInteger(number)||number<1||typeof epId!=='string'||!epId||
       ep.superseded||ep.replaces||ep.retainedFile||ep.provisional||ep.numberConflict||
       ids.get(epId)!==ep||positions.get(number)!==ep)continue;
    const row=roster.get(epId),id=/^[\w.-]{1,128}$/.test(epId)?epId:'local-'+digest(epId);
    const saved=archived.get(id);
    if(row?.number!==number||numbers.get(number)!==row||saved?.number!==number||byNumber.get(number)!==saved||
        !['ready','cleaned','merged'].includes(saved.status))continue;
    const explicit=label=>Number(/^(?:第\s*([1-9]\d*)\s*集|E([1-9]\d*))$/i.exec(label||'')?.slice(1).find(Boolean));
    if(explicit(ep.name)!==number||[row.name,saved.name].some(v=>explicit(v)&&explicit(v)!==number))continue;
    const video=lib.standardNames?episodeFile(lib,number,'',ep.file):ep.file;
    if(!safeName(video)||!/[.]mp4$/i.test(video)||ep.file&&ep.file!==video||
       saved.status==='ready'&&(!ep.file||saved.file!==ep.file||saved.bytes!==ep.bytes))continue;
    const name=video.replace(/[.]mp4$/i,'.nfo');
    if(!permitted(name)||name==='season.nfo'||!ep.name)continue;
    const content=episodeNfo({show:series.title,season:lib.season,episode:number,title:ep.name,
      plot:owner.editor?.season?.desc?.locked?season.desc:ep.desc||saved.desc||season.desc,
      tags:season.tags,actors:season.actors});
    names.set(name,names.has(name)?null:digest(content));
  }
  return names;
}

const optional=async fn=>{
  try{return await fn();}
  catch(error){
    if(['ENOENT','NOT_FOUND','PROTECTED'].includes(error.code)||error instanceof SyntaxError)return null;
    throw error;
  }
};

export async function inspectSeasonFiles({root,tasks,allTasks}){
  const first=tasks?.[0],lib=first?.library,dir=first?.dir;
  if(!lib||!Array.isArray(allTasks)||!Number.isSafeInteger(lib.season)||lib.season<1||lib.season>999||
    !lib.seriesDir||!lib.seriesName||!lib.groupId||!first.source||!first.seriesId||
    !path.isAbsolute(root)||path.resolve(root)!==root||!(await stat(root)).isDirectory()||
    root===lib.seriesDir||seasonDir(lib)!==dir)stop();
  const group=archiveGroup(first);
  if(tasks.some(t=>t.source!==first.source||t.seriesId!==first.seriesId||t.dir!==dir||!t.library||
      t.recovered||t.partialOrderHandoff||t.library.season!==lib.season||t.library.seriesDir!==lib.seriesDir||
      t.library.groupId!==lib.groupId||seasonDir(t.library)!==dir||archiveGroup(t)!==group))stop();
  const series=lib.seriesDir,separate=dir!==series;
  const ids=new Set(tasks.map(t=>t.id).filter(Boolean));
  const others=allTasks.filter(t=>!tasks.includes(t)&&!(t.id&&ids.has(t.id)&&t.source===first.source&&t.seriesId===first.seriesId));
  if(others.some(t=>separate&&t.dir===dir||t.library?.seriesDir===series&&t.library?.season===lib.season))stop();
  const reserved=new Set(others.flatMap(t=>[t.archiveRecord,...(t.metadata||[])].map(r=>r?.path)));
  // 扁平库的其他季视频可能共用同一物理目录，校验各自主名占用。
  for(const other of others)if(other.dir===dir){
    for(const ep of [...(other.episodes||[]),other.merged]){
      for(const name of [ep?.file,ep?.retainedFile]){
        if(safeName(name)&&/\.mp4$/i.test(name))reserved.add(path.join(dir,name.replace(/\.mp4$/i,'.nfo')));
      }
    }
  }
  const records=tasks.flatMap(t=>t.metadata||[]);
  const number=String(lib.season).padStart(2,'0'),poster='season'+number+'-poster.jpg';
  const target=path.join(dir,'aikanduanju-season-'+number+'.json');
  const posters=[path.join(series,poster)];
  if(separate)posters.push(path.join(dir,poster),path.join(dir,'poster.jpg'));
  const kept=new Set(),files=[],folders=[];
  const scan=async base=>{
    await checkPath(root,base);
    const current=await fs.lstat(base,{bigint:true}).catch(e=>{if(e.code!=='ENOENT')throw e;});
    if(!current)return;
    if(!current.isDirectory())stop();
    const id=dirId(current);
    if(base===dir&&separate){
      const videos=new Set();
      for(const t of tasks)for(const ep of [...(t.episodes||[]),t.merged]){
        if(ep?.status==='done'&&!ep.superseded&&!ep.inMerged&&safeName(ep.file)&&/\.mp4$/i.test(ep.file))videos.add(ep.file);
      }
      for(const item of await fs.readdir(base,{withFileTypes:true})){
        if(item.isFile()&&videos.has(item.name))continue;
        kept.add(path.join(base,item.name));
      }
    }
    if(await directory(root,base)!==id)stop();
    return id;
  };
  const seriesId=await scan(series),seasonId=separate?await scan(dir):seriesId;
  const exists=async file=>{
    try{await stat(file);kept.add(file);return true;}
    catch(e){if(e.code!=='ENOENT')throw e;return false;}
  };
  const registered=async file=>{
    if(!await exists(file)||reserved.has(file))return;
    const refs=records.filter(m=>m.path===file);
    if(refs.length!==1||refs[0].origin==='manual')return;
    const row=await optional(()=>snapshot(root,file,refs[0]));
    return row&&{row,hasDigest:hex(refs[0].digest)};
  };
  const add=row=>{
    if(row.dirId!==(path.dirname(row.file)===series?seriesId:seasonId)||!kept.delete(row.file))stop();
    files.push(row);
  };
  const pictures=[];
  for(const file of posters)pictures.push(await registered(file));
  if(!tasks.some(t=>t.editor?.season?.poster?.locked)){
    // 三个旧海报副本缺少摘要时逐个复读，禁止用单个文件认领整季图片。
    const same=pictures.length===3&&pictures.every(p=>p&&p.row.digest===pictures[0].row.digest);
    if(same&&pictures.some(p=>!p.hasDigest)){
      for(const p of pictures)await verifySeasonFile(root,p.row);
    }
    for(const p of pictures)if(p&&(p.hasDigest||same))add(p.row);
  }
  if(separate){
    const season=await registered(path.join(dir,'season.nfo'));
    if(season?.hasDigest)add(season.row);
  }
  const owner=tasks.find(t=>t.archiveRecord);
  const doc=owner&&await optional(()=>readAuditArchive(root,tasks,{checkPublished:true}));
  // 迁移原件及其提交凭据必须保留，不根据文件名前缀推断清理范围。
  if(await exists(target)&&doc&&owner.archiveRecord.path===target&&!owner.archiveRecord.migrationTxn&&!reserved.has(target)){
    const archive=await optional(()=>snapshot(root,target,owner.archiveRecord));
    if(archive)add(archive);
  }
  if(doc)for(const [name,expected]of episodeEvidence(tasks,owner,doc)){
    const file=path.join(dir,name);
    if(!expected||reserved.has(file)||!await exists(file))continue;
    const row=await optional(()=>snapshot(root,file));
    if(row?.digest===expected)add(row);
  }
  if(seriesId&&seriesId!==await directory(root,series)||seasonId&&seasonId!==await directory(root,dir))stop();
  if(separate&&seasonId&&![...kept].some(f=>path.dirname(f)===dir))folders.push({dir,dirId:seasonId});
  files.sort((a,b)=>a.file<b.file?-1:a.file>b.file?1:0);
  return {files,folders,preserved:kept.size};
}
