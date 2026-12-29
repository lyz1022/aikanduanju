// 整季资料沿用视频回收凭据。原登记按文件保存，中断后只回写实际恢复成功的部分。
import path from 'node:path';
import {fail} from './errors.mjs';

const conflict=()=>{throw fail('PROTECTED','本季资料、归属或回收凭据发生变化，请重新核对');};
const fullPath=f=>path.join(f.dir,f.name);
const equal=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const seasonName=n=>String(n).padStart(2,'0');
const fields=['posterVersion','mediaStatus','mediaCheckAt','seasonFilesRemoved'];
const saved=t=>Object.fromEntries(fields.filter(k=>Object.hasOwn(t,k)).map(k=>[k,t[k]]));

export function seasonFileName(f,r){
  const group=r?.seasonFiles;
  if(!group||!f.asset||f.task!==group.task||typeof f.name!=='string'||path.basename(f.name)!==f.name||
    !Array.isArray(f.bindings)||!Number.isSafeInteger(r.season)||r.season<=0)return false;
  const no=seasonName(r.season);
  if(f.name==='season'+no+'-poster.jpg')return f.dir===group.seriesDir||f.dir===group.dir;
  if(f.dir!==group.dir||f.name==='tvshow.nfo')return false;
  if(f.name==='season.nfo'||f.name==='poster.jpg')return f.dir!==group.seriesDir;
  return f.name==='aikanduanju-season-'+no+'.json'||/^[^.].*\.nfo$/i.test(f.name);
}

// 整季移走后若另有任务取得同一季、目录或附件，不得将旧档案并入新登记。
export function checkSeasonOwners(r,tasks,allTasks){
  const group=r.seasonFiles;
  if(!group)return;
  const members=tasks.filter(t=>!t.mergeOnly);
  if(members.length!==group.members.length||!members.length||!members.some(t=>t.id===group.task))conflict();
  const names=new Set(r.files.filter(f=>f.asset).map(fullPath));
  for(const t of members){
    if(!group.members.some(m=>m.id===t.id)||t.source!==r.source||t.seriesId!==r.seriesId||
       t.dir!==group.dir||t.library?.seriesDir!==group.seriesDir||t.library?.season!==r.season||
       t.library?.groupId!==r.groupId)conflict();
    if(r.state==='stored'&&(!t.seasonFilesRemoved||t.posterVersion!=null||t.mediaStatus!=null||t.mediaCheckAt!=null))conflict();
  }
  if(group.dir!==group.seriesDir&&group.dir!==path.join(group.seriesDir,'Season '+seasonName(r.season)))conflict();
  if(!path.isAbsolute(group.dir)||path.resolve(group.dir)!==group.dir||path.resolve(group.seriesDir)!==group.seriesDir)conflict();
  for(const t of allTasks){
    if(tasks.some(o=>o.id===t.id))continue;
    if(group.dir!==group.seriesDir&&t.dir===group.dir||t.library?.seriesDir===group.seriesDir&&t.library.season===r.season||
       names.has(t.archiveRecord?.path)||t.metadata?.some(row=>names.has(row.path)))conflict();
  }
}

export function collectSeasonFiles(r,tasks,assets){
  const members=tasks.filter(t=>!t.mergeOnly);
  const t=members[0];
  if(!t?.library||!Array.isArray(assets.files)||!Array.isArray(assets.folders))conflict();
  const group=r.seasonFiles={task:t.id,dir:t.dir,seriesDir:t.library.seriesDir,
    members:members.map(o=>({id:o.id,prior:saved(o)})),folders:assets.folders};
  if(group.folders.length>1||group.folders.some(f=>f.dir!==group.dir||group.dir===group.seriesDir||!f.dirId))conflict();
  const seen=new Set();
  for(const asset of assets.files){
    const f={asset:true,task:t.id,name:path.basename(asset.file),dir:path.dirname(asset.file),dirIdentity:asset.dirId,
      bytes:asset.bytes,bindings:[]};
    if(!seasonFileName(f,r)||seen.has(asset.file)||fullPath(f)!==asset.file)conflict();
    seen.add(asset.file);
    for(const owner of tasks){
      const add=(field,entry,index)=>{
        if(entry?.path!==asset.file)return;
        if(owner.mergeOnly||entry.bytes!==asset.bytes||entry.digest&&entry.digest!==asset.digest)conflict();
        f.bindings.push({task:owner.id,field,entry,index});
      };
      owner.metadata?.forEach((m,i)=>add('metadata',m,i));
      add('archiveRecord',owner.archiveRecord);
    }
    r.files.push(f);
  }
}
function includes(f,b){
  return b.entry?.path===fullPath(f)&&(b.field==='archiveRecord'||b.field==='metadata'&&Number.isInteger(b.index)&&b.index>=0);
}
export function checkRegistration(f,tasks,restoring=false){
  for(const b of f.bindings){
    const t=tasks.find(o=>o.id===b.task&&!o.mergeOnly);
    if(!t||!includes(f,b))conflict();
    const entry=b.field==='archiveRecord'?t.archiveRecord:t.metadata?.find(m=>m.path===b.entry.path);
    if(entry&&(restoring||!equal(entry,b.entry)))conflict();
  }
  for(const t of tasks){
    for(const m of [t.archiveRecord,...(t.metadata||[])]){
      if(m?.path===fullPath(f)&&!f.bindings.some(b=>b.task===t.id&&equal(m,b.entry)))conflict();
    }
  }
}
export function detachSeasonFiles(r,files,tasks){
  if(!r.seasonFiles)return;
  const names=new Set();
  for(const f of files)if(f.asset){checkRegistration(f,tasks);names.add(fullPath(f));}
  for(const t of tasks)if(!t.mergeOnly){
    if(t.metadata)t.metadata=t.metadata.filter(m=>!names.has(m.path));
    if(names.has(t.archiveRecord?.path))delete t.archiveRecord;
    for(const k of fields)delete t[k];
    t.seasonFilesRemoved=true;
  }
}
export function attachSeasonFiles(r,files,tasks,complete){
  if(!r.seasonFiles)return;
  const bindings=[];
  for(const f of files)if(f.asset){checkRegistration(f,tasks);bindings.push(...f.bindings);}
  for(const b of bindings.sort((a,b)=>(a.index??0)-(b.index??0))){
    const t=tasks.find(o=>o.id===b.task);
    if(b.field==='archiveRecord')t.archiveRecord=b.entry;
    else if(!t.metadata?.some(m=>m.path===b.entry.path))(t.metadata||=[]).splice(b.index,0,b.entry);
  }
  if(complete)for(const m of r.seasonFiles.members){
    const t=tasks.find(o=>o.id===m.id);
    for(const k of fields){
      if(Object.hasOwn(m.prior,k))t[k]=m.prior[k];
      else delete t[k];
    }
  }
}
