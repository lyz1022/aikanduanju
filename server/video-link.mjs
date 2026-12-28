// 分集发布和 NFO 共用的只读校验。绝不根据目录中只有一个名字推断链接数。
import fs from 'node:fs/promises';
import {fail} from './errors.mjs';
import {matchesFile} from './library.mjs';
import {openRegular} from './offline-inspect.mjs';

const check=ok=>{if(!ok)throw fail('PROTECTED','原片身份或硬链接待核实');};
export const publicationIdentity=st=>[st.dev,st.ino,st.size,st.mtimeNs].join(':');
const version=st=>[st.dev,st.ino,st.size,st.mtimeNs,st.ctimeNs,st.nlink].join(':');

export function clearPendingNfo(ep){
  delete ep.nfoPending;
  delete ep.nfoIdentity;
}

// SATA 上临时名已移除后，lstat 和 fstat 可能仍同时返回 2。
// 仅当登记的原片完整匹配才以正式文件名读取一个字节，然后重新要求单链接。
export async function videoVersion(root,file,record,publication=record.nfoIdentity){
  const {handle,stat}=await openRegular(root,file);
  try{
    const first=await handle.stat({bigint:true});
    check(matchesFile(stat,record)&&Number.isFinite(record.modified)&&stat.size>0&&
      first.isFile()&&first.size===BigInt(stat.size)&&first.nlink===BigInt(stat.nlink)&&
      (publication===undefined||publicationIdentity(first)===publication));
    if(first.nlink===1n)return version(first);
    check(first.nlink===2n);
    const original=await fs.lstat(file,{bigint:true});
    check(original.isFile()&&version(original)===version(first));
    const {bytesRead}=await handle.read(Buffer.alloc(1),0,1,0);
    check(bytesRead===1);
    const fresh=await handle.stat({bigint:true});
    check(fresh.isFile()&&fresh.nlink===1n&&publicationIdentity(fresh)===publicationIdentity(first)&&
      fresh.mode===first.mode&&fresh.uid===first.uid&&fresh.gid===first.gid&&
      fresh.birthtimeNs===first.birthtimeNs&&fresh.ctimeNs>=first.ctimeNs);
    const stable=st=>check(st.isFile()&&version(st)===version(fresh));
    const reopened=await openRegular(root,file);
    try{
      check(reopened.stat.nlink===1&&matchesFile(reopened.stat,record));
      stable(await reopened.handle.stat({bigint:true}));
      stable(await fs.lstat(file,{bigint:true}));
      stable(await handle.stat({bigint:true}));
    }finally{await reopened.handle.close();}
    return version(fresh);
  }finally{await handle.close();}
}
