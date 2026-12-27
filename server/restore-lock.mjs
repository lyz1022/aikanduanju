// 使用独立 SQLite 文件的进程锁。应用退出或异常终止自动解锁，磁盘上的恢复标记必须经独立复核才能放行。
import path from 'node:path';
import fs from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {fail} from './errors.mjs';

export const maintenanceName='.aikan-maintenance.json';
export const freezeName='.aikan-restore-frozen.json';
export function acquireLibraryLock(dataDir,offline=false){
  const root=path.resolve(dataDir),file=path.join(root,'.aikan-service-lock.sqlite');
  let guard;
  try{
    if(!offline)fs.mkdirSync(root,{recursive:true});
    if(!offline&&fs.lstatSync(path.join(root,maintenanceName),{throwIfNoEntry:false}))
      throw fail('PROTECTED','已进入恢复模式，不能同时启动正常服务');
    if(!fs.lstatSync(root).isDirectory())throw Error();
    if(!offline&&fs.lstatSync(path.join(root,freezeName),{throwIfNoEntry:false}))
      throw fail('PROTECTED','恢复尚未复核，已冻结启动和调度。请离线核对恢复回执。');
    const handle=fs.openSync(file,fs.constants.O_CREAT|fs.constants.O_EXCL|fs.constants.O_WRONLY|fs.constants.O_NOFOLLOW,0o600);
    fs.closeSync(handle);
  }catch(error){
    if(error.code==='PROTECTED')throw error;
    if(error.code!=='EEXIST')throw fail('PROTECTED','无法创建媒体库互斥锁');
  }
  try{
    const st=fs.lstatSync(file);
    if(!st.isFile()||st.nlink!==1)throw Error();
    guard=new DatabaseSync(file);
    guard.exec('PRAGMA busy_timeout=0;BEGIN EXCLUSIVE');
    const live=fs.lstatSync(file);
    if(live.dev!==st.dev||live.ino!==st.ino||
      (!offline&&[maintenanceName,freezeName].some(name=>fs.lstatSync(path.join(root,name),{throwIfNoEntry:false}))))throw Error();
    return ()=>guard.close();
  }catch{
    guard?.close();
    throw fail('PROTECTED','媒体库正在使用或恢复待核。离线恢复前请先停止应用。');
  }
}
