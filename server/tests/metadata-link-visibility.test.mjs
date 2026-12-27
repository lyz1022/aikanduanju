// 仅操作合成文件。真实 link、rename、摘要与读回，替换的只有属性样本与退避时间。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import timers from 'node:timers/promises';
import {syncBuiltinESMExports} from 'node:module';
import {writeSeasonArchive} from '../season-archive.mjs';
import {recoverMetadataJournal,hasMetadataJournal} from '../metadata-journal.mjs';

async function fixture(t,fault){
  const root=await fs.mkdtemp(path.join(tmpdir(),'meta-visibility-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const base=root+'/downloads',seriesDir=root+'/shorts/合成',dir=seriesDir+'/Season 05';
  const file=dir+'/aikanduanju-season-05.json',index=base+'/tasks.json';
  await fs.mkdir(dir,{recursive:true});await fs.mkdir(base);
  const task={id:'dl-ab-123456',source:'hongguo',seriesId:'111111111111111',title:'合成',dir,
    episodes:[{epId:'a',number:1,status:'done',file:'one.mp4',bytes:3}],
    library:{season:5,seriesName:'合成',seriesDir,root:root+'/shorts'},libraryData:{desc:'原始'}};
  await fs.writeFile(dir+'/one.mp4','abc');
  await writeSeasonArchive({root,owners:[task]});
  const original=await fs.readFile(file),old=await fs.lstat(file,{bigint:true});
  const save=()=>fs.writeFile(index,JSON.stringify({tasks:[task]}));
  await save();await recoverMetadataJournal(root,[task]);
  const x={root,dir,file,old,original,link:0,rename:0,commits:0};
  const {open,lstat,link,rename}=fs;
  t.mock.method(timers,'setTimeout',async ms=>{if(x.phase)x[x.phase]+=ms;});
  syncBuiltinESMExports();
  x.restore=()=>{t.mock.restoreAll();syncBuiltinESMExports();};
  t.after(x.restore);
  t.mock.method(fs,'link',async(a,b)=>{
    await link(a,b);
    if(a===file&&b.endsWith('.old')){x.backup=b;x.phase='link';}
  });
  t.mock.method(fs,'rename',async(a,b)=>{
    await rename(a,b);
    if(b===file)x.phase='rename';
  });
  const change=(p,st,kind)=>{
    if(x.phase&&(p===file||p===x.backup||p===dir||p.endsWith('.new')))fault(x,p,st,kind);
    return st;
  };
  t.mock.method(fs,'lstat',async(p,opts)=>change(p,await lstat(p,opts),'path'));
  t.mock.method(fs,'open',async(p,...args)=>{
    const h=await open(p,...args),stat=h.stat.bind(h);
    h.stat=async opts=>change(p,await stat(opts),'fd');
    return h;
  });
  x.run=async()=>{
    task.libraryData.desc='更新';
    await writeSeasonArchive({root,owners:[task],save:async()=>{x.commits++;await save();}});
  };
  x.recover=async()=>{
    x.restore();
    for(let i=0;i<2;i++){
      const {tasks}=JSON.parse(await fs.readFile(index));
      await recoverMetadataJournal(root,tasks);
      assert.equal(await hasMetadataJournal(root),false);
      assert.equal(JSON.parse(await fs.readFile(file)).desc,x.commits?'更新':'原始');
      assert.deepEqual(await fs.readFile(dir+'/one.mp4','utf8'),'abc');
    }
  };
  return x;
}

test('普通文件系统正常提交不等待',async t=>{
  const x=await fixture(t,()=>{});
  await x.run();assert.equal(x.commits,1);assert.equal(x.link+x.rename,0);
  await x.recover();
});
for(const mode of ['link','rename','both','numeric','ctime'])test('同一对象的链接属性收敛 '+mode,async t=>{
  const x=await fixture(t,(x,p,s,kind)=>{
    const big=typeof s.nlink==='bigint';
    if(x.phase==='link'&&x.link<4103){
      if(['link','both'].includes(mode)&&p===x.file)s.nlink=big?1n:1;
      if(mode==='numeric'&&p===x.backup&&!big&&kind==='fd')s.nlink=1;
      if(mode==='ctime'&&p===x.file&&big&&kind==='path')s.ctimeNs-=100n;
    }
    if(x.phase==='rename'&&x.rename<4103&&['rename','both'].includes(mode)&&p===x.backup)s.nlink=big?2n:2;
    // NAS 两个别名计数收敛后，各路径自己的 ctime 仍不同。该路径与自身 fd 必须一致。
    if(mode==='both'&&p===x.backup&&big)s.ctimeNs-=500n;
  });
  await x.run();
  assert.equal(x.commits,1);
  if(mode!=='rename')assert(x.link>=4103&&x.link<=8000);
  if(['rename','both'].includes(mode))assert(x.rename>=4103&&x.rename<=8000);
  assert.equal(await hasMetadataJournal(x.root),false);
  await x.recover();
});
for(const mode of ['permanent','rename-stale','changing-clock','alien-ino','alien-dev','parent','mtime','extra-link'])test('分季更新保护 '+mode,async t=>{
  let round=0;
  const x=await fixture(t,(x,p,s,kind)=>{
    if(mode==='parent'&&p===x.dir&&typeof s.ino==='bigint')s.ino+=1n;
    if(mode==='changing-clock'&&p===x.backup&&typeof s.ino==='bigint'){
      if(kind==='path')round++;
      s.ctimeNs+=BigInt(Math.ceil(round/2));
    }
    if(p!==x.backup||kind!=='path'||typeof s.ino!=='bigint')return;
    if(mode==='permanent')s.nlink=1n;
    if(mode==='rename-stale'&&x.phase==='rename')s.nlink=2n;
    if(mode==='alien-ino')s.ino+=1n;
    if(mode==='alien-dev')s.dev+=1n;
    if(mode==='mtime')s.mtimeNs+=1n;
    if(mode==='extra-link')s.nlink=3n;
  });
  await assert.rejects(x.run(),{indexUncertain:true});
  assert.equal(x.commits,0);
  assert.equal(await hasMetadataJournal(x.root),true);
  assert.deepEqual(await fs.readFile(x.backup),x.original);
  if(['permanent','rename-stale','changing-clock'].includes(mode))assert(x.link+x.rename>=8000&&x.link+x.rename<=10000);
  else assert.equal(x.link+x.rename,0);
  await x.recover();
});
