import assert from 'node:assert/strict';
import fs from 'node:fs/promises';

// 模拟同卷 .part 名已消失，但首次读取内容前路径、文件句柄都还返回 2。
export function staleLink(t,file,onRead){
  const match=typeof file==="function"?file:p=>p===file;
  const open=fs.open,ls=fs.lstat;
  let fresh=false,reads=0;
  const links=st=>{
    if(!fresh)st.nlink=typeof st.nlink==='bigint'?2n:2;
    return st;
  };
  t.mock.method(fs,'lstat',async(p,...args)=>{
    const st=await ls(p,...args);
    return match(p)?links(st):st;
  });
  t.mock.method(fs,'open',async(p,flags,...args)=>{
    const h=await open(p,flags,...args);
    if(!match(p))return h;
    const stat=h.stat.bind(h),read=h.read.bind(h);
    h.stat=async(...a)=>links(await stat(...a));
    h.read=async(buf,pos,len,offset)=>{
      reads++;
      assert.equal(len,1);assert.equal(offset,0);
      const result=await read(buf,pos,len,offset);
      fresh=true;
      return await onRead?.(result)||result;
    };
    return h;
  });
  return ()=>reads;
}
