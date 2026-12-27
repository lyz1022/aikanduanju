import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {setup} from './backup-fixture.mjs';
import {createBackups} from '../backup.mjs';

// 在遍历暂存树时只改变一次 lstat 样本。打开文件、读回数据与最后复核仍走真实路径。
function probe(t,mutation,{published=false,late}={}){
  const ls=fs.lstat,open=fs.open,readdir=fs.readdir;
  let walking=false,hit=false,reads=0;
  const matches=f=>typeof f==='string'&&f.includes(published?'/point-':'/.stage-point-')&&f.endsWith('/payload/shorts/合成剧/Season 01/poster.jpg');
  t.mock.method(fs,'readdir',async(p,...args)=>{
    if(matches(path.join(p,'poster.jpg')))walking=true;
    return readdir(p,...args);
  });
  t.mock.method(fs,'lstat',async(p,...args)=>{
    const st=await ls(p,...args);
    if(!walking||hit||!matches(p)||typeof st.ctimeNs!=='bigint')return st;
    hit=true;
    return Object.assign(Object.create(Object.getPrototypeOf(st)),st,mutation(st));
  });
  t.mock.method(fs,'open',async(p,...args)=>{
    if(hit&&matches(p)&&typeof args[0]==='number'){
      reads++;
      if(reads===2&&late)await late(p);
    }
    return open(p,...args);
  });
  return ()=>({hit,reads});
}
function start(t){
  const f=setup(t),api=createBackups({...f.ctx,log:()=>{}});
  t.after(()=>api.stop());
  return {api,f};
}
const early=s=>({ctimeNs:s.ctimeNs-1n});
test('新备份清单扫描时 ctime 略早，必须独立打开两次并用摘要确认',async t=>{
  const {api}=start(t);
  const seen=probe(t,early);
  const point=await api.run();
  assert.deepEqual(seen(),{hit:true,reads:2});
  assert.equal(point.pending,false);
  assert.equal((await api.verify(point.id)).digest,point.digest);
});
test('已发布的恢复点即使只有 ctime 变化也继续拒绝',async t=>{
  const {api}=start(t);
  const point=await api.run();
  const seen=probe(t,early,{published:true});
  await assert.rejects(api.verify(point.id),{code:'PROTECTED'});
  assert.deepEqual(seen(),{hit:true,reads:1});
});
for(const key of ['ino','dev','size','mtimeNs','birthtimeNs','nlink','uid','gid','mode','ctimeNs']){
  test('新备份拒绝目录清单与读回的 '+key+' 异常',async t=>{
    const {api}=start(t),seen=probe(t,s=>({...early(s),[key]:s[key]+1n}));
    await assert.rejects(api.run(),{code:'PROTECTED'});
    assert(seen().hit);assert.equal((await api.status()).points.length,0);
  });
}
test('第二次开启时被同大小文件取代，不能发成恢复点',async t=>{
  const {api}=start(t);
  const seen=probe(t,early,{late:async p=>{
    await fs.writeFile(p+'.replace','replace',{mode:0o600});
    await fs.rename(p+'.replace',p);
  }});
  await assert.rejects(api.run(),{code:'PROTECTED'});
  assert.deepEqual(seen(),{hit:true,reads:2});
  assert.equal((await api.status()).points.length,0);
});
