// 仅在临时目录合成分集附件。保留真实文件和句柄，逐次注入文件系统返回的属性。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {capture,read,sha} from '../backup-files.mjs';
import {setup} from './backup-fixture.mjs';

const sample=(st,values)=>Object.assign(Object.create(Object.getPrototypeOf(st)),st,values);
const later=st=>sample(st,{ctimeNs:st.ctimeNs+1n});
function fixture(t,{name='1.nfo',change,late,wrongBytes,fromPath=false,beforeOpen=false,hardlink=false}={}){
  const f=setup(t),file=path.join(f.tasks[0].dir,name);
  if(name==='1.nfo')f.write(file,'<episodedetails><episode>1</episode></episodedetails>');
  const matches=p=>p===file;
  const ls=fs.lstat,open=fs.open;
  let calls=0,reads=0,phase='';
  const project=(st,i,atPath)=>{
    if(typeof st.ctimeNs!=='bigint'||!i)return st;
    if(i===1&&atPath&&change)return sample(later(st),change(st));
    if(i===3&&late)return sample(later(st),late(st));
    return later(st);
  };
  t.mock.method(fs,'lstat',async(p,...args)=>{
    const st=await ls(p,...args);
    return matches(p)?project(st,calls,true):st;
  });
  t.mock.method(fs,'open',async(p,...args)=>{
    if(!matches(p))return open(p,...args);
    const i=++calls,h=await open(p,...args),stat=h.stat.bind(h),readFile=h.readFile.bind(h);
    let seen=false;
    h.stat=async(...options)=>{
      const st=await stat(...options);
      return i===1&&!beforeOpen&&(!seen||fromPath)?st:project(st,i,false);
    };
    h.readFile=async(...options)=>{
      const data=await readFile(...options);
      reads++;seen=true;
      if(wrongBytes===i)data[0]^=1;
      return data;
    };
    return h;
  });
  const run=async()=>{
    if(hardlink)await fs.link(file,path.join(f.root,'second-name'));
    return capture({dataDir:f.dataDir,target:f.backupDir,phase:s=>{phase=s;}});
  };
  return {f,file,run,result:()=>({calls,reads,phase})};
}
for(const fromPath of [false,true]){
  test('已登记分集 NFO 仅 ctime 单向变化，'+(fromPath?'目录项':'句柄')+'先更新，另开两次读回相同字节',async t=>{
    const {f,file,run,result}=fixture(t,{fromPath});
    const source=await fs.readFile(file),point=await run();
    const name=path.relative(f.dataDir,file),entry=point.files.find(r=>r.path===name);
    assert.equal(result().calls,3);assert.equal(result().reads,3);
    assert.deepEqual(entry,{path:name,digest:sha(source),size:source.length,role:'episode-nfo'});
    assert.deepEqual(await fs.readFile(path.join(f.backupDir,name)),source);
    assert.deepEqual(await fs.readFile(file),source);
  });
}
const conflict={code:'PROTECTED',backupConflict:true};
for(const key of ['dev','ino','size','mtimeNs','mode','uid','gid','nlink','birthtimeNs','ctimeNs']){
  test('来源首次读完拒绝 '+key+' 变化或 ctime 回退',async t=>{
    const {run,result}=fixture(t,{change:s=>({[key]:s[key]+(key==='ctimeNs'?-1n:1n)})});
    await assert.rejects(run(),conflict);
    assert.equal(result().phase,'attachment-read');assert.equal(result().calls,1);
  });
}
for(const [label,options] of [
  ['复读内容不同',{wrongBytes:2}],['末次内容不同',{wrongBytes:3}],
  ['末次属主不同',{late:s=>({uid:s.uid+1n})}],['再次增长',{late:s=>({ctimeNs:s.ctimeNs+2n})}]
]){
  test('分集 NFO 严格复核中断，'+label+'，不落盘',async t=>{
    const {run,result,file,f}=fixture(t,options);
    await assert.rejects(run(),conflict);
    assert.equal(result().calls,options.wrongBytes||3);
    await assert.rejects(fs.stat(path.join(f.backupDir,path.relative(f.dataDir,file))),{code:'ENOENT'});
  });
}
for(const [label,options] of [
  ['分季资料',{name:'season.nfo'}],['海报',{name:'poster.jpg'}],
  ['硬链接',{hardlink:true}],['首次打开时已不同',{beforeOpen:true}]
]){
  test(label+'仍严格校验，不适用分集附件复核',async t=>{
    const {run,result}=fixture(t,options);
    await assert.rejects(run(),conflict);assert.equal(result().calls,1);
    assert.equal(result().phase,options.beforeOpen?'attachment-verify':'attachment-read');
  });
}
test('普通读取接口按原始完整指纹校验，已发布副本与恢复路径不接受延迟',async t=>{
  const {f,file,result}=fixture(t);
  await assert.rejects(read(f.dataDir,file),conflict);
  assert.equal(result().calls,1);
});
