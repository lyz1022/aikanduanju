// 整季主动删除专用。资料均由服务端从任务登记重建，不接受客户端提供的路径。
import fs from 'node:fs/promises';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {setTimeout as wait} from 'node:timers/promises';
import {checkPath,retireLink} from './library.mjs';
import {fail} from './errors.mjs';
import {verifySeasonFile} from './season-files.mjs';

const identity=s=>s.dev+':'+s.ino;
const changed=(step='目录')=>{throw fail('PROTECTED','本季资料校验未通过（'+step+'），已停止清理，请重新核对');};
const stat=file=>fs.lstat(file,{bigint:true});
async function directory(root,dir,expected){
  await checkPath(root,dir);
  const st=await stat(dir);
  if(!st.isDirectory()||expected&&identity(st)!==expected)changed();
  return identity(st);
}
async function flush(root,dir,id){
  await directory(root,dir,id);
  const h=await fs.open(dir,fs.constants.O_RDONLY|fs.constants.O_DIRECTORY|fs.constants.O_NOFOLLOW);
  try{
    if(identity(await h.stat({bigint:true}))!==id)changed();
    await h.sync();
  }finally{await h.close();}
}
const readFlags=fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK;
const originalTime=row=>BigInt(row.stamp.split(':')[4]);
function checkFile(st,row){
  const original=row.stamp.split(':');
  const values=[st.dev,st.ino,st.size,st.mtimeNs,st.ctimeNs,st.birthtimeNs,st.mode,st.nlink,st.uid,st.gid];
  if(!st.isFile()||st.size!==BigInt(row.bytes)||st.ctimeNs<originalTime(row)||
     values.some((v,i)=>i!==4&&i!==7&&String(v)!==original[i]))changed('文件属性');
}

// 极空间在创建/解除硬链接后，旧目录项和句柄可能同时缓存上一次的链接数。
// 独立打开、从头完整读取每个名字。仅链接操作后允许暂时看到 1 或 2，
// 两个名字的 ctime 可以不同，同一个名字的路径和句柄必须各自稳定。
async function observe(root,ref,links,transition){
  const {row,file,dirId}=ref,dir=path.dirname(file);
  await directory(root,dir,dirId);
  const samples=[];
  function take(st){
    checkFile(st,row);
    if(st.nlink!==links&&(!transition||![1n,2n].includes(st.nlink)))changed('链接数');
    samples.push(st);
  }
  take(await stat(file));
  const h=await fs.open(file,readFlags);
  try{
    take(await h.stat({bigint:true}));
    const data=Buffer.alloc(row.bytes);
    if((await h.read(data,0,data.length,0)).bytesRead!==data.length||
       createHash('sha256').update(data).digest('hex')!==row.digest)changed('文件内容');
    await directory(root,dir,dirId);
    take(await h.stat({bigint:true}));
    take(await stat(file));
  }finally{await h.close();}
  const time=samples[0].ctimeNs;
  if(samples.every(s=>s.nlink===links&&s.ctimeNs===time))return time;
  if(!transition)changed('暂存时间');
}

// 不重复执行 link/unlink。只有本次已知操作后的可见性延迟可以再次观察。
async function settle(root,entry,paired){
  const {row}=entry;
  const refs=paired?[entry,{row,file:row.file,dirId:row.dirId}]:[entry];
  const sample=async()=>{
    const times=[];
    for(const ref of refs)times.push(await observe(root,ref,paired?2n:1n,true));
    return times;
  };
  for(const delay of [0,12,40,120,320,800]){
    if(delay)await wait(delay);
    const a=await sample();
    if(a.includes(undefined))continue;
    const b=await sample();
    if(a.every((value,i)=>value===b[i]))return b[0];
  }
  changed('链接复核');
}

// 仅接受 retireLink 在同一父目录中隔离的这一个对象，不按目录名扫描或推断归属。
export async function verifyIsolatedSeasonFile(root,row,file,confirmTarget){
  const parent=path.dirname(row.file),dir=path.dirname(file);
  if(path.dirname(dir)!==parent||!path.basename(dir).startsWith('.aikan-retire-')||
     path.basename(file)!=='item')changed('隔离路径');
  await directory(root,parent,row.dirId);
  const dirId=await directory(root,dir);
  const entry={row,file,dirId};
  const time=await settle(root,entry,false);
  await directory(root,parent,row.dirId);
  try{await confirmTarget();}
  catch(error){
    // 新索引已经提交，不能撤回目标。只允许将仍可证明的旧档排他还原到原来的空位。
    if(await observe(root,entry,1n,false)!==time)changed('还原前复核');
    await directory(root,parent,row.dirId);
    await fs.link(file,row.file);
    await settle(root,entry,true);
    await flush(root,parent,row.dirId);
    await settle(root,entry,true);
    await fs.unlink(file);
    await settle(root,{row,file:row.file,dirId:row.dirId},false);
    throw error;
  }
  if(await observe(root,entry,1n,false)!==time)changed('移除前复核');
}

// 只移除预览中的独立空季目录，用户在预览后放入任何东西都不会被递归删除。
export async function removeEmptySeasons(root,assets,guard){
  let count=0;
  for(const {dir,dirId} of assets.folders){
    guard();
    await directory(root,dir,dirId);
    if((await fs.readdir(dir)).length)continue;
    const parent=path.dirname(dir),parentId=await directory(root,parent);
    await directory(root,dir,dirId);
    guard();
    try{await fs.rmdir(dir);}
    catch(e){if(e.code==='ENOTEMPTY'||e.code==='EEXIST')continue;throw e;}
    await flush(root,parent,parentId);
    count++;
  }
  return count;
}
export async function finishSeasonRemoval(root,assets,lock,guard){
  const tasks=lock.tasks,files=assets.files,selected=new Set(files.map(f=>f.file));
  const series=tasks[0].library.seriesDir;
  if(!series||series===root||selected.size!==files.length)changed();
  const seriesId=await directory(root,series);
  // 极空间会在新建空目录第一次收到已有文件的硬链接后，改变目录编号，
  // 连原句柄也可能一起变化。只使用预览核准的原父目录，整笔操作持有目录句柄。
  const parents=new Map(),moved=[];
  let committed=false;
  async function checkParent(row){
    const dir=path.dirname(row.file),h=parents.get(dir);
    if(!h||identity(await h.stat({bigint:true}))!==row.dirId)changed('原件目录');
    await directory(root,dir,row.dirId);
    await directory(root,series,seriesId);
  }
  async function syncParents(){
    for(const [dir,h] of parents){
      const row=files.find(f=>path.dirname(f.file)===dir);
      await checkParent(row);
      await h.sync();
    }
  }
  const verify=async entry=>{
    await checkParent(entry.row);
    if(entry.time===undefined||await observe(root,entry,1n,false)!==entry.time)changed('暂存复核');
  };
  async function release(entry,paired){
    const {row,file,before}=entry;
    await checkParent(row);
    // 暂存名与原件同目录。和撤下原名一样，先隔离再核对，不能直接删除共享目录中的路径。
    const verifyLast=async held=>{
      const dirId=await directory(root,path.dirname(held));
      await settle(root,{row,file:held,dirId},false);
      await checkParent(row);
      guard();
    };
    if(!await retireLink(root,file,before,paired?row.file:undefined,paired?undefined:verifyLast))changed('释放暂存');
  }
  async function restore(entry){
    const {row,file}=entry;
    await checkParent(row);
    // 原名可能已撤下，随后才在读回时失败。仅在原名明确不存在时排他放回。
    const absent=entry.attempted&&await stat(row.file).then(()=>false,e=>{
      if(e.code==='ENOENT')return true;
      throw e;
    });
    if(absent){
      if(entry.time===undefined)entry.time=await settle(root,entry,false);
      await verify(entry);
      await fs.link(file,row.file);
    }
    await settle(root,entry,true);
    await parents.get(path.dirname(file)).sync();
    await checkParent(row);
    await settle(root,entry,true);
    await release(entry,true);
    await settle(root,{row,file:row.file,dirId:row.dirId},false);
  }
  guard();
  try{
    if(files.length){
      for(const row of files){
        const dir=path.dirname(row.file);
        if(!parents.has(dir)){
          await directory(root,dir,row.dirId);
          parents.set(dir,await fs.open(dir,readFlags|fs.constants.O_DIRECTORY));
        }
        await checkParent(row);
      }
      for(const row of files){
        const dir=path.dirname(row.file),file=path.join(dir,'.aikan-season-remove-'+randomUUID());
        await checkParent(row);
        await verifySeasonFile(root,row);
        const original=await fs.open(row.file,readFlags);
        const entry={row,file,dirId:row.dirId,attempted:false};
        try{
          const before=await original.stat({bigint:true});
          checkFile(before,row);
          if(before.nlink!==1n||before.ctimeNs!==originalTime(row))changed('原件复核');
          entry.before=before;
          guard();
          await fs.link(row.file,file);
          moved.push(entry);
          await checkParent(row);
          await parents.get(dir).sync();
          await settle(root,entry,true);
          let pinned=await original.stat({bigint:true});
          checkFile(pinned,row);
          if(pinned.nlink===1n){
            if((await original.read(Buffer.alloc(1),0,1,0)).bytesRead!==1)changed('原件读回');
            pinned=await original.stat({bigint:true});
            checkFile(pinned,row);
          }
          if(pinned.nlink!==2n)changed('原件链接');
        }finally{await original.close();}
        await checkParent(row);
        guard();
        entry.attempted=true;
        if(!await retireLink(root,row.file,entry.before,file))changed('撤下原件');
        entry.time=await settle(root,entry,false);
      }
      await syncParents();
      for(const entry of moved)await verify(entry);
    }
    guard();
    const saved=tasks.map(t=>[t,Object.fromEntries(['metadata','archiveRecord','posterVersion','mediaStatus','mediaCheckAt','seasonFilesRemoved']
      .filter(k=>Object.hasOwn(t,k)).map(k=>[k,t[k]]))]);
    const rollback=()=>{
      for(const [t,record]of saved){
        for(const k of ['metadata','archiveRecord','posterVersion','mediaStatus','mediaCheckAt','seasonFilesRemoved'])delete t[k];
        Object.assign(t,record);
      }
    };
    for(const t of tasks){
      if(t.metadata)t.metadata=t.metadata.filter(r=>!selected.has(r.path));
      if(selected.has(t.archiveRecord?.path))delete t.archiveRecord;
      delete t.posterVersion;delete t.mediaStatus;delete t.mediaCheckAt;
      t.seasonFilesRemoved=true;
    }
    try{await lock.save(rollback);}
    catch(e){if(!e.indexUncertain)rollback();throw e;}
    committed=true;
    for(const entry of moved){
      await verify(entry);
      guard();
      await release(entry,false);
    }
    await syncParents();
    return await removeEmptySeasons(root,assets,guard);
  }catch(e){
    // 仅在确认索引尚未提交时回放暂存，排他 link 不会覆盖用户后来放回的同名文件。
    if(!committed&&!e.indexUncertain){
      let recoveryError;
      for(const entry of moved.reverse()){
        try{await restore(entry);}
        catch(error){recoveryError??=error;}
      }
      if(!recoveryError){
        try{await syncParents();}catch(error){recoveryError=error;}
      }
      if(recoveryError){
        const blocked=fail('PROTECTED','本季清理中止，未能还原全部资料，请核对原件和暂存目录');
        blocked.cause=new AggregateError([e,recoveryError]);
        throw blocked;
      }
    }
    throw e;
  }finally{await Promise.all([...parents.values()].map(h=>h.close()));}
}
