// 分季 JSON、海报和 NFO 的断点凭据。只接受索引已知季目录内的标准名称。
// 索引不含新文件身份时回退，证据矛盾时保留原件、候选和凭据。
import fs from 'node:fs/promises';
import {constants} from 'node:fs';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {setTimeout as pause} from 'node:timers/promises';
import {openRegular} from './offline-inspect.mjs';
import {checkPath} from './library.mjs';
import {fail} from './errors.mjs';

const state=new Map(),prefix='.aikan-metadata-';
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const uncertain=()=>Object.assign(fail('PROTECTED','分季资料尚未核实，请保留现场并核对任务索引'),{indexUncertain:true});
const requireMatch=v=>{if(!v)throw uncertain();};
const base=root=>path.join(root,'downloads');
const key=s=>[s.dev,s.ino].join(':');
const stamp=s=>[key(s),s.mtimeNs,s.size].join(':');
const same=(a,b)=>!!a&&!!b&&a.stamp===b.stamp&&a.hash===b.hash;
const validName=/^(?:poster\.jpg|season\d{2,3}-poster\.jpg|tvshow\.nfo|season\.nfo|aikanduanju-season-\d{2,3}(?:\.v2-[a-f0-9-]{36})?\.json)$/;
const uuid=/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
export const metadataEnabled=root=>state.has(root);
async function directory(root,dir,sync=false){
  requireMatch((await fs.lstat(root)).isDirectory());
  await checkPath(root,dir);
  const before=await fs.lstat(dir,{bigint:true});
  requireMatch(before.isDirectory());
  if(sync){
    const h=await fs.open(dir,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
    try{requireMatch(key(await h.stat({bigint:true}))===key(before));await h.sync();}
    finally{await h.close();}
  }
  return key(before);
}
async function read(root,file,limit=16*1024*1024,observe=false){
  let entry;
  try{entry=await fs.lstat(file,{bigint:true});}catch(e){if(e.code==='ENOENT')return null;throw e;}
  const {handle,stat}=await openRegular(root,file);
  try{
    const before=await handle.stat({bigint:true});
    requireMatch(before.isFile()&&before.size>0n&&before.size<=BigInt(limit));
    const bytes=Buffer.alloc(Number(before.size));
    requireMatch((await handle.read(bytes,0,bytes.length,0)).bytesRead===bytes.length);
    await checkPath(root,path.dirname(file));
    const samples=[entry,before,await handle.stat({bigint:true}),await fs.lstat(file,{bigint:true})];
    for(const s of samples)
      requireMatch(s.isFile()&&stamp(s)===stamp(before)&&(observe||before.ctimeNs===s.ctimeNs));
    return {stamp:stamp(before),hash:sha(bytes),bytes:stat.size,modified:stat.mtimeMs,...(observe&&{samples}),
      dev:stat.dev,ino:stat.ino,links:stat.nlink,...(limit===8192&&{text:bytes.toString('utf8')})};
  }finally{await handle.close();}
}
function ticket(root,body,proof){
  const {id,file,parent,previous,next,missingRecord}=body;
  requireMatch(body.version===1&&uuid.test(id)&&typeof file==='string'&&path.resolve(file)===file&&
    validName.test(path.basename(file))&&typeof parent==='string'&&next?.hash&&next.stamp);
  const dir=path.dirname(file),stem=path.join(dir,'.aikan-art-'+id);
  return {root,file,dir,parent,previous,next,missingRecord,posterOwner:body.posterOwner,proof,old:stem+'.old',tmp:stem+'.new',marker:path.join(base(root),prefix+id+'.json')};
}
async function entries(root){
  await directory(root,base(root));
  return (await fs.readdir(base(root))).filter(name=>name.startsWith(prefix));
}
export async function hasMetadataJournal(root){return (await entries(root)).length>0;}
const recordHash=r=>sha(JSON.stringify([r.path,r.bytes,r.modified,r.dev,r.ino,r.digest]));
// 只有本季专用补图入口可登记无前任海报。路径、季号、平台和归属任务须全部吻合。
function posterIdentity(t,file){
  const {season,seriesDir}=t?.library||{};
  if(!t?.id||!t.source||!t.seriesId||t.mergeOnly||t.recovered||!Number.isInteger(season)||season<1||season>999)return;
  const dir=path.dirname(file),name=path.basename(file);
  if(dir!==t.dir&&dir!==seriesDir)return;
  if(name==='poster.jpg'?dir===seriesDir&&season!==1:name!=='season'+String(season).padStart(2,'0')+'-poster.jpg')return;
  return sha(JSON.stringify([t.id,t.source,t.seriesId,season,seriesDir,t.dir,file]));
}
function decision(tx,tasks){
  const {file,dir,previous,next}=tx,name=path.basename(file);
  const newPoster=name.endsWith('.jpg')&&!previous;
  if(newPoster)requireMatch(typeof tx.posterOwner==='string'&&tx.posterOwner.length===64);
  else requireMatch(tx.posterOwner===undefined);
  const related=tasks.filter(t=>{
    if(!t.library||t.recovered||t.mergeOnly)return false;
    if(name==='tvshow.nfo')return t.library.seriesDir===dir;
    if(name==='poster.jpg'||name==='season'+String(t.library.season).padStart(2,'0')+'-poster.jpg')
      return t.library.seriesDir===dir||t.dir===dir;
    if(t.dir!==dir)return false;
    if(name==='season.nfo')return t.library.seriesDir!==t.dir;
    return name.startsWith('aikanduanju-season-'+String(t.library.season).padStart(2,'0')+'.');
  });
  requireMatch(related.length);
  if(newPoster){
    const owned=related.filter(t=>posterIdentity(t,file)===tx.posterOwner);
    requireMatch(owned.length===1&&related.every(t=>t.source===owned[0].source&&t.seriesId===owned[0].seriesId));
  }
  const matches=tasks.flatMap(t=>(name.endsWith('.json')?[t.archiveRecord]:t.metadata||[])
    .filter(r=>r?.path===file).map(r=>({t,r})));
  if(!matches.length&&!previous){
    if(newPoster)requireMatch(!tx.missingRecord);
    return false;
  }
  requireMatch(matches.length===1&&related.includes(matches[0].t));
  if(newPoster)requireMatch(posterIdentity(matches[0].t,file)===tx.posterOwner);
  const {r}=matches[0];
  const agrees=v=>v&&v.bytes===r.bytes&&v.modified===r.modified&&
    (r.ino==null||(v.ino===r.ino&&v.dev===r.dev))&&(!r.digest||v.hash===r.digest);
  if(r.digest&&agrees(next))return true;
  requireMatch(agrees(previous)||(!previous&&tx.missingRecord===recordHash(r)));
  return false;
}
// 极空间同一文件的两个目录项及句柄有时需数秒才同时看到 link 增加或 rename 减少的链接。
// 仅允许本事务刚改变的两个链接数互相滞后。每次都要复核路径、完整字节、精确身份和时间。
function converged(rows,known,linked){
  if(!rows.length)return true;
  const expected=BigInt(known.links+rows.length-1);
  let ready=true;
  for(const {links,samples} of rows){
    for(const n of [BigInt(links),...samples.map(s=>s.nlink)]){
      if(n===expected)continue;
      requireMatch(known===linked&&(n===BigInt(known.links)||n===BigInt(known.links+1)));
      ready=false;
    }
    // FUSE 可以给同一 inode 的两个名字报告不同 ctime。只和同名路径、句柄比较。
    if(samples.some(s=>s.ctimeNs!==samples[0].ctimeNs))ready=false;
  }
  return ready;
}
async function inspect(tx,phase){
  const {root,dir,parent,file,old,tmp,marker,proof,previous,next}=tx;
  let layout;
  const sample=async()=>{
    requireMatch(await directory(root,dir)===parent);
    requireMatch(tx.control===await directory(root,base(root)));
    const current=await read(root,marker,8192);
    requireMatch(current?.links===1&&same(proof,current));
    const observe=p=>read(root,p,undefined,true);
    const live=await observe(file),backup=await observe(old),candidate=await observe(tmp);
    requireMatch(!backup||same(backup,previous));
    requireMatch(!candidate||same(candidate,next));
    requireMatch(same(live,next)||same(live,previous)||(!live&&!previous));
    if(phase==='linked')requireMatch(candidate&&same(live,previous||next)&&!!backup===!!previous);
    if(phase==='published')requireMatch(!candidate&&same(live,next)&&!!backup===!!previous);
    if(phase==='released')requireMatch(!candidate&&!backup&&same(live,previous));
    const shape=JSON.stringify([live?.stamp,backup?.stamp,candidate?.stamp]);
    layout??=shape;
    requireMatch(layout===shape);
    const prior=converged([live,backup].filter(r=>same(r,previous)),previous,tx.linked);
    const fresh=converged([live,candidate].filter(r=>same(r,next)),next,tx.linked);
    return {live,backup,candidate,ready:prior&&fresh};
  };
  // 两次独立打开读回，逐路径复核 ctime。普通本地文件无强制延迟，异常传播最多等 8952ms。
  for(const ms of [0,8,16,32,64,128,256,512,768,1024,1024,1024,1024,1024,1024,1024]){
    if(ms)await pause(ms);
    const a=await sample();
    if(a.ready){
      const b=await sample();
      if(b.ready&&['live','backup','candidate'].every(k=>a[k]?.samples[0].ctimeNs===b[k]?.samples[0].ctimeNs))return b;
    }
    requireMatch(tx.linked);
  }
  throw uncertain();
}
async function linkChecked(tx,from,to,known){
  await fs.link(from,to);
  tx.linked=known;
  try{return await inspect(tx,'linked');}catch{throw uncertain();}
}
async function remove(tx,file,wanted,limit){
  requireMatch(await directory(tx.root,path.dirname(file))===(file===tx.marker?tx.control:tx.parent));
  requireMatch(same(await read(tx.root,file,limit),wanted));
  await fs.unlink(file);
}
export async function syncMetadata(tx,published=false){
  if(!tx)return;
  requireMatch(await directory(tx.root,tx.dir,true)===tx.parent);
  // 旧档被新档替换后，.old 的链接数应先恢复，再允许提交索引。
  if(published)try{await inspect(tx,'published');}catch{throw uncertain();}
}
export async function settleMetadata(tx,committed){
  if(!tx)return;
  const {root,file,old,tmp,previous,next,marker,proof}=tx;
  try{
    const {live,backup,candidate}=await inspect(tx);
    if(committed)requireMatch(same(live,next));
    else if(same(live,next)){
      if(previous){
        requireMatch(backup&&same(await read(root,old),previous)&&same(await read(root,file),next));
        await fs.rename(old,file);
      }else await remove(tx,file,next);
    }
    await syncMetadata(tx);
    const after=await inspect(tx);
    requireMatch(committed?same(after.live,next):previous?same(after.live,previous):!after.live);
    if(after.backup)await remove(tx,old,previous);
    if(candidate)await remove(tx,tmp,next);
    await syncMetadata(tx);
    if(after.backup&&same(after.live,previous)){
      tx.linked=previous;
      await inspect(tx,'released');
    }
    await remove(tx,marker,proof,8192);
    await directory(root,base(root),true);
    state.get(root)?.delete(file);
  }catch{throw uncertain();}
}
export async function recoverMetadataJournal(root,tasks){
  try{
    const pending=[];
    for(const name of await entries(root)){
      const proof=await read(root,path.join(base(root),name),8192);
      requireMatch(proof?.links===1);
      const envelope=JSON.parse(proof.text);
      requireMatch(envelope.checksum===sha(JSON.stringify(envelope.body)));
      const tx=ticket(root,envelope.body,proof);
      requireMatch(path.basename(tx.marker)===name&&!pending.some(item=>item.tx.file===tx.file));
      tx.control=await directory(root,base(root));
      const committed=decision(tx,tasks);
      const {live,backup}=await inspect(tx);
      if(committed)requireMatch(same(live,tx.next));
      else if(tx.previous&&same(live,tx.next))requireMatch(backup);
      pending.push({tx,committed});
    }
    for(const {tx,committed} of pending)await settleMetadata(tx,committed);
    state.set(root,new Map());
  }catch{throw uncertain();}
}
// 由调用方在 .new 已写入、同步并校验后调用。先持久化凭据，再留存旧硬链接。
export async function beginMetadata(root,file,tmp,prior,expected,missing,poster){
  if(!metadataEnabled(root)||!validName.test(path.basename(file)))return;
  const pending=state.get(root);
  if(pending.has(file)){
    const old=pending.get(file);
    if(old.deferred&&!old.previous&&!(await read(root,file)))await settleMetadata(old,false);
    else throw uncertain();
  }
  const parent=await directory(root,path.dirname(file)),control=await directory(root,base(root));
  const previous=await read(root,file),next=await read(root,tmp);
  requireMatch(prior?same(previous,prior)&&(!prior.singleLink||previous.links===1):!previous);
  requireMatch(next?.links===1&&same(next,expected));
  const id=path.basename(tmp).slice('.aikan-art-'.length,-4);
  const body={version:1,id,file,parent,previous,next,...(missing&&{missingRecord:recordHash(missing)})};
  if(poster){
    body.posterOwner=posterIdentity(poster.owner,file);
    requireMatch(!previous&&body.posterOwner&&parent===poster.parent);
  }
  const tx=ticket(root,body);
  requireMatch(tmp===tx.tmp);
  const bytes=Buffer.from(JSON.stringify({body,checksum:sha(JSON.stringify(body))}));
  const h=await fs.open(tx.marker,'wx',0o600);
  try{
    await h.writeFile(bytes);await h.sync();
    tx.proof=await read(root,tx.marker,8192);
    requireMatch(tx.proof.links===1&&tx.proof.hash===sha(bytes)&&tx.proof.stamp===stamp(await h.stat({bigint:true})));
  }finally{await h.close();}
  tx.control=control;
  requireMatch(control===await directory(root,base(root),true));
  pending.set(file,tx);
  const current=previous?await linkChecked(tx,file,tx.old,previous):await inspect(tx);
  requireMatch(previous?same(current.backup,previous)&&same(current.live,previous):!current.live);
  await syncMetadata(tx);
  return tx;
}
// 新建采用排他硬链接。追加 NFO 的旧字节在调用方已按登记和打开句柄核验。
export async function publishMetadata(root,file,data,mode,prior,missing,{posterOwner,authority,parent}={}){
  const actual=await directory(root,path.dirname(file));
  if(posterOwner&&(!posterIdentity(posterOwner,file)||parent!==actual))
    throw fail("PROTECTED","补图目录或登记已变化，请重新核实");
  const tmp=path.join(path.dirname(file),'.aikan-art-'+randomUUID()+'.new');
  const h=await fs.open(tmp,'wx',mode);
  let tx;
  try{
    await h.writeFile(data);await h.sync();
    const expected={stamp:stamp(await h.stat({bigint:true})),hash:sha(data)};
    tx=await beginMetadata(root,file,tmp,prior,expected,missing,posterOwner&&{owner:posterOwner,parent});
    requireMatch(tx&&same(await read(root,tmp),expected));
    if(posterOwner)requireMatch(await directory(root,tx.dir)===parent);
    authority?.();
    if(prior){
      requireMatch(same(await read(root,file),prior));
      await fs.rename(tmp,file);
    }else{
      await linkChecked(tx,tmp,file,tx.next);
      await remove(tx,tmp,expected);
    }
    await syncMetadata(tx,true);
    const {bytes,modified,dev,ino,hash}=tx.next;
    return {tx,record:{path:file,bytes,modified,dev,ino,digest:hash}};
  }catch(error){
    if(tx&&!error.indexUncertain)await settleMetadata(tx,false);
    throw error;
  }finally{await h.close();}
}
// NFO 首次创建和下载收尾独立追加时，下一次持久化快照确认登记后再回收备份。
export async function finishMetadataJournal(root,data){
  const pending=state.get(root);
  if(!pending?.size)return;
  const entries=[...pending.values()].filter(t=>t.deferred);
  if(!entries.length)return;
  const {tasks}=JSON.parse(data);
  for(const tx of entries){
    if(!tasks.some(t=>t.metadata?.some(r=>r.path===tx.file&&r.digest===tx.next.hash)))continue;
    if(decision(tx,tasks))await settleMetadata(tx,true);
  }
}
