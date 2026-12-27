// 仅用于已登记的季资料和海报。保留原目录项的链接直至索引提交，绝不就地写多链接文件。
import path from "node:path";
import fs from "node:fs/promises";
import { setTimeout as wait } from "node:timers/promises";
import { createHash, randomUUID } from "node:crypto";
import { openRegular } from "./offline-inspect.mjs";
import { checkPath } from "./library.mjs";
import { fail } from "./errors.mjs";
import { beginMetadata, syncMetadata, settleMetadata } from "./metadata-journal.mjs";

export const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const changed = () => fail("PROTECTED","本地文件已变动或未经登记，已停止更新，请重新核对");
const id = s => [s.dev,s.ino].join(":");
const stamp = s => [id(s),s.mtimeNs,s.size].join(":");
const stat = file => fs.lstat(file,{bigint:true});

async function directory(root,dir) {
  await checkPath(root,dir);
  const s=await stat(dir);
  if(!s.isDirectory()) throw changed();
  return id(s);
}

// 不信任文件名、时间或图片尺寸。确认前后均打开同一目录项并校对内容。
export async function registeredFile(root,record,limit=8*1024*1024) {
  const file=record.path, dir=path.dirname(file);
  const parent=await directory(root,dir);
  const {handle,stat:st}=await openRegular(root,file);
  try {
    const before=await handle.stat({bigint:true});
    if(!st.size || st.size>limit || st.size!==record.bytes || st.mtimeMs!==record.modified ||
        (record.ino!=null && (st.ino!==record.ino||st.dev!==record.dev)))throw changed();
    const data=Buffer.alloc(st.size);
    if((await handle.read(data,0,st.size,0)).bytesRead!==st.size)throw changed();
    const hash=digest(data);
    if((record.digest && record.digest!==hash) || (await directory(root,dir))!==parent)throw changed();
    for(const after of [await handle.stat({bigint:true}),await stat(file)]){
      if(!after.isFile()||stamp(before)!==stamp(after)||before.ctimeNs!==after.ctimeNs)throw changed();
    }
    return {record,file,parent,stamp:stamp(before),links:st.nlink,hash,data,mode:st.mode&0o777};
  } finally { await handle.close(); }
}

export async function replaceRegistered(root,changes,save,update) {
  const prepared=[];
  const checkDir=async r=>{
    if((await directory(root,path.dirname(r.file)))!==r.parent)throw changed();
  };
  async function verify(r,file,expected,hash) {
    await checkDir(r);
    const {handle,stat:st}=await openRegular(root,file);
    try {
      if(stamp(await handle.stat({bigint:true}))!==expected || st.size>16*1024*1024 ||
          (r.singleLink&&st.nlink!==(r.linked&&!r.replaced&&expected===r.stamp?2:1)))throw changed();
      const data=Buffer.alloc(st.size);
      if((await handle.read(data,0,st.size,0)).bytesRead!==st.size || digest(data)!==hash ||
          stamp(await stat(file))!==expected)throw changed();
      return st;
    } finally {await handle.close();}
  }
  async function clean(r,file,expected) {
    if(!expected)return;
    await checkDir(r);
    if(stamp(await stat(file))===expected)await fs.unlink(file);
  }
  let rollback, uncertain=false;
  try {
    for(const r of changes) {
      const prefix=path.join(path.dirname(r.file),".aikan-art-"+randomUUID());
      const x={...r,tmp:prefix+".new",old:prefix+".old",nextHash:digest(r.next)};
      await verify(r,r.file,r.stamp,r.hash);
      const handle=await fs.open(x.tmp,"wx",r.mode);
      prepared.push(x);
      try {
        await handle.writeFile(r.next);
        await handle.sync();
        // 极空间双卷挂载在刚写完时可能暂时读到不一致的文件属性。保留创建句柄，
        // 只复核新临时文件，目录、设备、inode、长度及内容必须同时匹配才可继续。
        const own=await handle.stat({bigint:true});
        for(const delay of [0,25,80]){
          if(delay)await wait(delay);
          const current=await handle.stat({bigint:true});
          if(!current.isFile() || id(current)!==id(own) || current.nlink!==1n)throw changed();
          const candidate=stamp(current);
          try{
            if(current.size!==BigInt(r.next.length))throw changed();
            await verify(x,x.tmp,candidate,x.nextHash);
            if(stamp(await handle.stat({bigint:true}))!==candidate)throw changed();
            x.written=candidate;
            break;
          }catch(e){
            if(delay===80 || !["PROTECTED","NOT_FOUND","ENOENT"].includes(e.code))throw e;
          }
        }
      } finally {await handle.close();}
      await verify(x,x.tmp,x.written,x.nextHash);
      x.tx=await beginMetadata(root,x.file,x.tmp,x,{stamp:x.written,hash:x.nextHash});
      if(!x.tx)await fs.link(x.file,x.old);
      x.linked=true;
      await verify(x,x.old,x.stamp,x.hash);
    }
    for(const x of prepared){
      await verify(x,x.tmp,x.written,x.nextHash);
      await verify(x,x.file,x.stamp,x.hash);
      x.authority?.();
      await fs.rename(x.tmp,x.file);
      x.replaced=true;
      await syncMetadata(x.tx,true);
      x.current=await verify(x,x.file,x.written,x.nextHash);
    }
    for(const x of prepared)if(x.singleLink)await verify(x,x.file,x.written,x.nextHash);
    const previous=prepared.map(x=>({...x.record}));
    const undo=update?.();
    rollback=()=>{
      undo?.();
      prepared.forEach(({record},i)=>{
        for(const k of Object.keys(record))if(!(k in previous[i]))delete record[k];
        Object.assign(record,previous[i]);
      });
    };
    for(const x of prepared) {
      const s=x.current;
      Object.assign(x.record,{bytes:s.size,modified:s.mtimeMs,digest:x.nextHash},x.extra);
      if(x.record.ino!=null)Object.assign(x.record,{dev:s.dev,ino:s.ino});
    }
    await save(rollback);
    for(const x of prepared)await settleMetadata(x.tx,true);
  }catch(error){
    if(error.indexUncertain){uncertain=true;throw error;}
    rollback?.();
    for(const x of prepared.reverse())if(x.tx){
      await settleMetadata(x.tx,false);
    }else if(x.replaced){
      try {
        await verify(x,x.old,x.stamp,x.hash);
        await verify(x,x.file,x.written,x.nextHash);
        await fs.rename(x.old,x.file);
      } catch { x.keep=true; }
    }
    if(prepared.some(x=>x.keep))throw fail("PROTECTED","文件在写入期间发生变化，原件已保留，请核对后再操作");
    throw error;
  }finally{
    for(const x of prepared){
      if(uncertain||x.tx)continue;
      if(!x.replaced)await clean(x,x.tmp,x.written).catch(()=>{});
      if(x.linked&&!x.keep)await clean(x,x.old,x.stamp).catch(()=>{});
    }
  }
}
