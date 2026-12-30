// 只归档已知控制文件和已登记的媒体资料。所有读写都从服务端配置的目录开始。
import fs from 'node:fs/promises';
import path from 'node:path';
import {constants} from 'node:fs';
import {createHash} from 'node:crypto';
import {setTimeout as wait} from 'node:timers/promises';
import {DatabaseSync,backup} from 'node:sqlite';
import {fail} from './errors.mjs';

export const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
export const json=value=>Buffer.from(JSON.stringify(value));
export const idOf=s=>[s.dev,s.ino].join(':');
export const stamp=s=>[idOf(s),s.size,s.mtimeNs,s.ctimeNs,s.mode,s.nlink].join(':');
// 新备份的私有副本单独核对属主和创建时间，原文件指纹及已有恢复点格式保持不变。
export const copyIdentity=s=>[idOf(s),s.size,s.mtimeNs,s.mode,s.nlink,s.uid,s.gid,s.birthtimeNs].join(':');
export const need=(ok,message='备份或目录身份无法核实，已停止操作')=>{if(!ok)throw fail('PROTECTED',message);};
// 只给已取得快照后检测到的变化分类。仍使用 PROTECTED，恢复路径保持原有拒绝语义。
function unchanged(ok,message='备份时资料发生变化，请稍后再试'){
  if(!ok)throw Object.assign(fail('PROTECTED',message),{backupConflict:true});
}
export const at=async file=>fs.lstat(file,{bigint:true}).catch(e=>{if(e.code!=='ENOENT')throw e;return null;});
export const isChild=(root,file)=>typeof file==='string'&&path.isAbsolute(file)&&path.resolve(file)===file&&file.startsWith(root+path.sep);
export function relative(root,file){
  need(isChild(root,file));
  return path.relative(root,file);
}
export function absolute(root,name){
  need(typeof name==='string'&&name.length>0&&!name.includes('\0')&&!path.isAbsolute(name)&&
    name.split('/').every(s=>s&&s!=='.'&&s!=='..'));
  const result=path.join(root,name);
  need(relative(root,result)===name);
  return result;
}
export async function directory(root,target=root,create=false){
  const parts=target===root?[]:relative(root,target).split(path.sep);
  let dir=root,st=await at(dir);
  need(st?.isDirectory());
  for(const name of parts){
    dir=path.join(dir,name);
    st=await at(dir);
    if(!st&&create){await fs.mkdir(dir,{mode:0o700});st=await at(dir);}
    need(st?.isDirectory());
  }
  return idOf(st);
}
export async function syncDir(dir){
  const handle=await fs.open(dir,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
  try{await handle.sync();}finally{await handle.close();}
}
export async function entries(root,dir,optional=false,source){
  if(optional&&!(await at(dir))){
    // 缺少目录可忽略。父级存在符号链接时禁止当作缺少资料。
    if(path.dirname(dir)!==root)await directory(root,path.dirname(dir));
    return [];
  }
  const identity=await directory(root,dir);
  // 读取源清单期间持有目录句柄。即便新旧路径列出的文件同名，也不能拼接两次快照。
  const handle=source&&await fs.open(dir,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
  try{
    const opened=handle&&idOf(await handle.stat({bigint:true}));
    const result=await fs.readdir(dir);
    const after=await directory(root,dir);
    if(!handle)unchanged(identity===after);
    else{
      const held=idOf(await handle.stat({bigint:true}));
      const ids=[identity,opened,after,held];
      if(ids.some(id=>id!==identity)){
        const fields=['dev','ino'].filter((_,i)=>new Set(ids.map(id=>id.split(':')[i])).size>1);
        // 仅当路径重新指向仍打开的目录时，允许调用方丢弃快照后另起一次。
        // 真实替换会使原句柄与当前路径分离，不允许用文件名相同代替身份核验。
        const stable=opened===held&&held===await directory(root,dir)&&held===await directory(root,dir);
        throw Object.assign(fail('PROTECTED','备份源目录身份发生变化'),{
          backupConflict:true,sourceChange:{...source,fields},stable
        });
      }
    }
    return result.sort();
  }finally{await handle?.close();}
}
export async function read(root,file,options={}){
  return readVersion(root,file,options);
}
// 只有本次清单确认的分集附件才传入 pin。恢复、控制文件和已发布点继续走原严格读取。
async function readVersion(root,file,{privateOnly=false,max=512*1024*1024,hashOnly=false},pin){
  const dir=path.dirname(file),parent=await directory(root,dir);
  const handle=await fs.open(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try{
    const st=await handle.stat({bigint:true});
    need(st.isFile()&&st.size<=BigInt(max)&&(!privateOnly||st.nlink===1n&&(st.mode&0o077n)===0n));
    let bytes,digest;
    if(hashOnly){
      const hash=createHash('sha256');
      let size=0n;
      for await(const chunk of handle.createReadStream({autoClose:false})){
        size+=BigInt(chunk.length);hash.update(chunk);
      }
      unchanged(size===st.size);
      digest=hash.digest('hex');
    }else{
      bytes=await handle.readFile();
      unchanged(BigInt(bytes.length)===st.size);
      digest=sha(bytes);
    }
    const end=await handle.stat({bigint:true});
    if(!pin?.initial)unchanged(stamp(st)===stamp(end));
    unchanged(parent===await directory(root,dir));
    const after=await at(file);
    unchanged(after);
    if(privateOnly||pin){
      const copy=pin?.copy??copyIdentity(st);
      unchanged((!pin||parent===pin.parent)&&[st,end,after].every(s=>s.isFile()&&copyIdentity(s)===copy));
    }
    if(stamp(st)!==stamp(end)||stamp(st)!==stamp(after)){
      // 初读句柄必须与扫描时的完整指纹一致。只观察单向的 ctime 更新，复读不进入此分支。
      unchanged(pin?.initial===stamp(st)&&[st,end,after].every(s=>typeof s.ctimeNs==='bigint')&&
        st.ctimeNs<=end.ctimeNs&&end.ctimeNs<=after.ctimeNs&&st.ctimeNs<after.ctimeNs);
      pin.advanced=stamp(after);
    }
    return {bytes,digest,stamp:stamp(st),parent,size:Number(st.size),links:Number(st.nlink),
      ...(privateOnly&&{copy:copyIdentity(st),ctime:String(st.ctimeNs)})};
  }finally{await handle.close();}
}
async function readAttachment(root,ref){
  const file=absolute(root,ref.path),options={max:32*1024*1024};
  if(!ref.nfo)return read(root,file,options);
  const probe={...ref.nfo,initial:ref.stamp};
  const first=await readVersion(root,file,options,probe);
  if(probe.advanced){
    // 首次完整内容为比较基准。每次另开只读句柄，全部属性包括新 ctime 必须稳定。
    // 任一复读不一致即中止，不重试有差异的内容，也不更新扫描时的快照。
    for(const delay of [24,8]){
      await wait(delay);
      const next=await readVersion(root,file,options,ref.nfo);
      unchanged(next.stamp===probe.advanced&&next.digest===first.digest&&next.bytes.equals(first.bytes));
    }
  }
  return first;
}
export async function write(root,file,bytes){
  const dir=path.dirname(file),parent=await directory(root,dir,true);
  const handle=await fs.open(file,'wx',0o600);
  try{
    await handle.writeFile(bytes);
    await handle.sync();
    const st=await handle.stat({bigint:true});
    need(st.isFile()&&st.nlink===1n&&parent===await directory(root,dir)&&idOf(st)===idOf(await at(file)));
  }finally{await handle.close();}
}
const indexName='downloads/tasks.json';
const controlFiles=new Set(['hongguo.db','config.json','sources-state.json','source-hub.json','online-posters/poster-settings.json',
  'huangdou/library.json',indexName,'downloads/.tasks-initialized','downloads/order-pending.json','downloads/settings.json']);
const receipts=/^downloads\/(?:archive-v2|archive-migrations)\/[a-z0-9.-]+\.(?:original|aborted|committed|intent|pending|backup)\.json$/;
const recovery=/^downloads\/restore-receipts\/[a-f0-9-]{36}\.json$/;
const metadata=/^downloads\/\.aikan-metadata-[a-f0-9-]{36}\.json$/;
const sourceFiles=/^(?:(?:sources|builtin-source-updates)\/[\w.-]+\.js|linked-media\/[\w-]+\.json)$/;
const artwork=/^(?:(?:poster|fanart|season\d{2,3}-poster)\.(?:jpg|jpeg|webp|png)|(?:tvshow|season)\.nfo|aikanduanju-season-\d{2,3}(?:\.v2-[a-f0-9-]{36})?\.json(?:\.committed)?)$/;
const inFlight=/^(?:\.aikan-reorder-S\d{2,3}\.json|\.aikan-art-[a-f0-9-]{36}\.(?:new|old))$/;
export const control=name=>controlFiles.has(name)||receipts.test(name)||recovery.test(name)||metadata.test(name)||sourceFiles.test(name);
export const media=name=>artwork.test(path.basename(name))||inFlight.test(path.basename(name));
export function taskRows(raw){
  const obj=raw?JSON.parse(raw):{version:1,tasks:[],queue:[]};
  need(obj?.version===1&&Array.isArray(obj.tasks)&&(obj.queue===undefined||Array.isArray(obj.queue)));
  const ids=new Set();
  for(const t of obj.tasks){
    need(t&&typeof t.id==='string'&&/^dl-[a-z0-9]+-[0-9a-f]{6}$/.test(t.id)&&!ids.has(t.id)&&Array.isArray(t.episodes));
    ids.add(t.id);
  }
  const q=obj.queue||[];
  need(new Set(q).size===q.length&&q.every(id=>ids.has(id)));
  return obj;
}
export function locations(root,tasks){
  const dirs=new Set(),videos=new Set(),expected=new Set(),sidecars=new Map(),owners=new Map();
  for(const t of tasks){
    if(!t.dir)continue;
    need(isChild(root,t.dir));
    const lib=t.library;
    if(lib){
      need(isChild(root,lib.seriesDir)&&(!lib.root||isChild(root,lib.root)&&(lib.seriesDir===lib.root||isChild(lib.root,lib.seriesDir)))&&
        (lib.seriesDir===t.dir||isChild(lib.seriesDir,t.dir)));
      dirs.add(lib.seriesDir);
      for(const record of [t.archiveRecord,...(t.metadata||[])]){
        if(!record?.path)continue;
        if(record.path.endsWith('.nfo')){
          const ids=owners.get(record.path)||new Set();
          ids.add(t.id);
          owners.set(record.path,ids);
        }
        if(!media(record.path))continue;
        if([lib.seriesDir,t.dir].includes(path.dirname(record.path)))expected.add(relative(root,record.path));
      }
    }
    dirs.add(t.dir);
    for(const ep of [...t.episodes,t.merged]){
      if(ep?.status!=='done'||ep.superseded||ep.inMerged||!ep.file)continue;
      need(typeof ep.file==='string'&&path.basename(ep.file)===ep.file&&/\.mp4$/i.test(ep.file));
      const video=path.join(t.dir,ep.file);
      videos.add(relative(root,video));
      // 分集 NFO 必须是唯一已登记分集的同主名边车。合并项、待核编号和不完整记录不授予归属。
      if(!lib||!Number.isSafeInteger(lib.season)||lib.season<1||!t.source||!t.seriesId||ep===t.merged||
          !ep.epId||ep.provisional||!Number.isSafeInteger(ep.bytes)||ep.bytes<1||
          ep.file.startsWith('.')||ep.file.includes('\\'))continue;
      const key=relative(root,video.slice(0,-4)+'.nfo');
      if(media(key))continue;
      sidecars.set(key,sidecars.has(key)?null:{video,bytes:ep.bytes,task:t.id});
    }
  }
  for(const [key,row] of sidecars){
    const refs=owners.get(absolute(root,key));
    if(!row||refs&&(refs.size!==1||!refs.has(row.task)))sidecars.delete(key);
    else if(refs)expected.add(key);
  }
  return {dirs,videos,expected,sidecars};
}

export async function inventory(root,data){
  const names=new Set();
  let ordinal=0;
  for(const rel of controlFiles)if(rel!=='hongguo.db'&&await at(absolute(root,rel)))names.add(rel);
  for(const d of ['downloads','downloads/archive-migrations','downloads/archive-v2','downloads/restore-receipts','sources','builtin-source-updates','linked-media']){
    if(d.startsWith('downloads/')&&!await at(path.join(root,'downloads')))continue;
    for(const name of await entries(root,path.join(root,d),true,{area:'control',ordinal:++ordinal})){
      const rel=d+'/'+name;
      if(control(rel))names.add(rel);
    }
  }
  const {dirs,expected,sidecars}=locations(root,data.tasks);
  ordinal=0;
  for(const dir of dirs){
    const rel=relative(root,dir);
    let parent=root;
    for(const part of rel.split('/')){
      parent=path.join(parent,part);
      const st=await at(parent);
      if(!st)break;
      need(st.isDirectory());
    }
    if(!await at(dir))continue;
    for(const name of await entries(root,dir,false,{area:'media',ordinal:++ordinal})){
      const key=path.join(rel,name);
      if(media(name)){names.add(key);continue;}
      const side=sidecars.get(key);
      if(!side)continue;
      const st=await at(side.video);
      if(st?.isFile()&&Number(st.size)===side.bytes)names.add(key);
    }
  }
  return {names:[...names].sort(),missing:[...expected].filter(n=>!names.has(n))};
}
export function databaseReport(db){
  need(db.prepare('PRAGMA integrity_check').get().integrity_check==='ok'&&!db.prepare('PRAGMA foreign_key_check').get(),
    '备份数据库完整性检查未通过');
  const tables={};
  const rows=db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all();
  need(['users','subscriptions','history'].every(n=>rows.some(r=>r.name===n)));
  for(const {name} of rows){
    need(/^[a-zA-Z0-9_]+$/.test(name));
    const hash=createHash('sha256');
    let n=0;
    const q=db.prepare('SELECT * FROM "'+name+'"');q.setReadBigInts(true);
    for(const row of q.iterate()){
      hash.update(JSON.stringify(row,(_,v)=>typeof v==='bigint'?String(v):v)+'\n');n++;
    }
    tables[name]={n,digest:hash.digest('hex')};
  }
  const exclusions=tables.offline_state?db.prepare("SELECT k,value FROM offline_state WHERE k LIKE '[\"clean\",%' ORDER BY k").all():[];
  const recycle=tables.offline_recycle_records&&!!db.prepare(
    "SELECT 1 FROM offline_recycle_records WHERE state IN ('moving','restoring','purging','held') LIMIT 1").get();
  const unsettled=recycle||tables.offline_state&&!!db.prepare("SELECT 1 FROM offline_state WHERE k LIKE '[\"clean-intent\",%' LIMIT 1").get();
  return {tables,excluded:exclusions.length,exclusionHash:sha(json(exclusions)),unsettled:!!unsettled};
}
export function inspectDb(file){
  const db=new DatabaseSync(file,{readOnly:true});
  try{return databaseReport(db);}finally{db.close();}
}
export async function pendingFiles(root,files){
  const names=new Set(files.map(f=>f.path));
  for(const name of names){
    if(metadata.test(name)||inFlight.test(path.basename(name)))return true;
    if(name.startsWith('downloads/archive-migrations/')&&name.endsWith('.pending.json')){
      const key=path.basename(name).split('.')[0];
      const prior=await read(root,absolute(root,name));
      let retired=false;
      for(const candidate of names){
        if(!candidate.startsWith('downloads/archive-v2/'+key+'.')||!candidate.endsWith('.committed.json'))continue;
        const receipt=JSON.parse((await read(root,absolute(root,candidate))).bytes);
        if(receipt.key===key&&receipt.state==='committed'&&receipt.retired===prior.digest)retired=true;
      }
      if(!retired)return true;
    }
    if(name.startsWith('downloads/archive-v2/')&&name.endsWith('.intent.json')){
      const base=name.slice(0,-12);
      if(!names.has(base+'.committed.json')&&!names.has(base+'.aborted.json'))return true;
    }
  }
  return false;
}
export async function capture({dataDir:root,target,snapshot=fn=>fn(),isPending=()=>false,now=Date.now,limit=Infinity,phase=()=>{},checkSource}){
  let required=0;
  const budget=bytes=>{
    required+=Number(bytes);
    if(required>limit){phase('capacity');throw fail('PROTECTED','单个恢复点已超过容量上限');}
  };
  const file=path.join(root,'hongguo.db'),to=path.join(target,'hongguo.db');
  let view,detail;
  try{
    // 索引读屏障只保护控制面及文件身份清单。大附件复制与数据库页备份在屏障外完成。
    phase('snapshot');
    detail=await snapshot(async()=>{
      phase('database-source');
      const before=await at(file);
      need(before?.isFile()&&before.nlink===1n);
      phase('index-read');
      const index=path.join(root,indexName);
      const initial=await at(index),raw=initial?(await read(root,index)).bytes:null;
      const data=taskRows(raw);
      need(raw||!await at(path.join(root,'downloads','.tasks-initialized')),'任务索引缺失');
      checkSource?.({database:idOf(before),index:initial&&stamp(initial),digest:raw&&sha(raw)});
      phase('source-list');
      const {names,missing}=await inventory(root,data);
      const files=[],deferred=[],pins=[],parents=new Map();
      for(const rel of names){
        const src=absolute(root,rel);
        if(control(rel)){
          phase('control-read');
          const source=rel===indexName?{bytes:raw,stamp:stamp(initial)}:await read(root,src);
          const {bytes}=source;
          pins.push({src,stamp:source.stamp});
          budget(bytes.length);
          phase('control-write');
          await write(target,absolute(target,rel),bytes);
          files.push({path:rel,size:bytes.length,digest:sha(bytes)});
        }else{
          phase('attachment-stat');
          const st=await at(src);
          unchanged(st);need(st.isFile());
          budget(st.size);
          const record={path:rel,stamp:stamp(st)};
          // inventory 只接纳唯一已登记视频的同名 .nfo；整剧、分季及多链接仍按原规则校验。
          if(!media(rel)&&rel.endsWith('.nfo')&&st.nlink===1n&&st.size>0n&&
              [st.dev,st.ino,st.mode,st.uid,st.gid,st.birthtimeNs,st.mtimeNs,st.ctimeNs].every(n=>typeof n==='bigint')){
            const dir=path.dirname(src);
            if(!parents.has(dir))parents.set(dir,await directory(root,dir));
            record.nfo={copy:copyIdentity(st),parent:parents.get(dir)};
          }
          deferred.push(record);
        }
      }
      phase('database-snapshot');
      view=new DatabaseSync(file,{readOnly:true});
      view.exec('PRAGMA busy_timeout=5000;BEGIN;SELECT count(*) FROM sqlite_schema');
      const atTime=now();
      budget(view.prepare('PRAGMA page_count').get().page_count*view.prepare('PRAGMA page_size').get().page_size);
      phase('disk-space');
      const disk=await fs.statfs(target);
      need(disk.bavail*disk.bsize>required+16*1024*1024,'日备所在卷空间不足');
      for(const pin of pins){
        phase(pin.src===index?'index-verify':'control-verify');
        const current=await at(pin.src);
        unchanged(current&&stamp(current)===pin.stamp,'备份时配置已变化，请稍后再试');
      }
      phase('source-verify');
      unchanged(sha(json((await inventory(root,data)).names))===sha(json(names)),'备份时附件清单已变化');
      phase('database-verify');
      const active=await at(file);
      need(active&&idOf(before)===idOf(active));
      phase('index-verify');
      const current=await at(index);
      unchanged(initial?current&&stamp(initial)===stamp(current):!current);
      return {files,deferred,missing,at:atTime,pending:!!isPending()};
    });
    phase('database-copy');
    await backup(view,to,{rate:128});
  }finally{view?.close();}
  phase('database-permissions');
  await fs.chmod(to,0o600);
  phase('database-close-wal');
  const db=new DatabaseSync(to);
  try{db.exec('PRAGMA journal_mode=DELETE');}finally{db.close();}
  phase('database-audit');
  const audit=inspectDb(to);
  phase('database-readback');
  const copied=await read(target,to,{privateOnly:true,hashOnly:true,max:2**32});
  detail.files.push({path:'hongguo.db',size:copied.size,digest:copied.digest});
  for(const ref of detail.deferred){
    phase('attachment-read');
    const entry=await readAttachment(root,ref);
    phase('attachment-verify');
    unchanged(entry.stamp===ref.stamp);
    phase('attachment-write');
    await write(target,absolute(target,ref.path),entry.bytes);
    detail.files.push({path:ref.path,size:entry.size,digest:entry.digest,...(!media(ref.path)&&{role:'episode-nfo'})});
  }
  delete detail.deferred;
  detail.files.sort((a,b)=>a.path.localeCompare(b.path,'en'));
  phase('pending-check');
  return {...detail,audit,pending:detail.pending||await pendingFiles(target,detail.files)||audit.unsettled};
}
