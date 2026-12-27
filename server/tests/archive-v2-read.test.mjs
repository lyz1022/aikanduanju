import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { recoverArchives } from '../archive-recovery.mjs';
import { versionedArchiveName, versionedArchiveMarker, inspectSeasonArchive, localMergeDetail,
  writeSeasonArchive, planLegacyRosterMigration } from '../season-archive.mjs';

const sample=Buffer.from('000000106674797069736f6d00000000000000106d6f6f76000000086d7668640000000a6d6461740000','hex');
const digest=data=>createHash('sha256').update(data).digest('hex');

async function fixture(t){
  const root=await fs.mkdtemp(path.join(tmpdir(),'aikan-season-v2-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const seriesDir=path.join(root,'示例'),dir=path.join(seriesDir,'Season 01');
  await fs.mkdir(dir,{recursive:true});
  const id='7700000000000000001',source='hongguo';
  const task={id:'dl-a-000001',title:'示例',dir,source,seriesId:id,status:'done',finished:true,totalEpisodes:2,
    merged:{status:'none'},episodes:[],libraryData:{desc:'原简介'},
    library:{seriesDir,seriesName:'示例',season:1,groupId:'test-group',seasonFolders:true}};
  for(const number of [1,2]){
    const file='S01E'+number+'.mp4',p=path.join(dir,file);
    await fs.writeFile(p,sample);
    task.episodes.push({epId:'70000000000000000'+number,number,name:'第'+number+'集',
      status:'done',index:number-1,file,bytes:sample.length,modified:(await fs.stat(p)).mtimeMs});
  }
  const options={root,owners:[task],settings:{poster:false,nfo:false}};
  const detail={id,source,seasonLookupOk:true,numberStart:1,totalEpisodes:2,finished:true,subscriptionComplete:true,
    seasons:[{id,season:1,episodes:2}],episodes:task.episodes.map(e=>({id:e.epId,name:e.name,number:e.number})),
    legacyMigrationProof:{kind:'hongguo-official-metadata-v1',sourceId:id,season:1,directoryTotal:2,seasonTotal:2,
      completionEvidence:'confirmed-ended',checkedAt:Date.now()}};
  await writeSeasonArchive({...options,refs:{}});
  const old=task.archiveRecord.path,original=await fs.readFile(old);
  const txn=randomUUID(),name=versionedArchiveName(1,txn),file=path.join(dir,name),marker=file+'.committed';
  const receipt=Buffer.from(JSON.stringify({version:2,source,id,season:1,txn}));
  async function register(){
    const plan=await planLegacyRosterMigration({...options,detail});
    assert(plan.newBytes);
    await fs.writeFile(file,plan.newBytes,{flag:'wx'});
    const st=await fs.stat(file);
    task.archiveRecord={path:file,dev:st.dev,ino:st.ino,bytes:st.size,modified:st.mtimeMs,digest:digest(plan.newBytes),
      migrationTxn:txn,updatedAt:plan.updatedAt,complete:true,lastVerifiedAt:plan.checkedAt};
    task.archiveList=plan.roster;
  }
  return {root,dir,id,task,options,detail,old,original,txn,name,file,marker,receipt,register};
}

test('只接受规范的分季新档名与 UUID，标记无换行且确定字段顺序',async t=>{
  const f=await fixture(t);
  assert.equal(f.name,'aikanduanju-season-01.v2-'+f.txn+'.json');
  assert.equal(versionedArchiveName(123,f.txn),'aikanduanju-season-123.v2-'+f.txn+'.json');
  assert.deepEqual(versionedArchiveMarker(f.id,1,f.txn),f.receipt);
  for(const arg of [0,1000,'01',1.5])assert.throws(()=>versionedArchiveName(arg,f.txn));
  for(const value of [f.txn+'/../','A'+f.txn.slice(1),f.txn.slice(1),null])assert.throws(()=>versionedArchiveName(1,value));
});

test('受管索引只认同季版本，补档、二次写入和合并不访问旧档案或陌生工作区',async t=>{
  const f=await fixture(t);await f.register();
  const hidden=path.join(f.dir,'.aikan-archive-migrate-'+randomUUID());
  await fs.mkdir(hidden);
  await fs.link(f.old,path.join(hidden,'old.json'));
  const open=fs.open;
  let reads=0;
  fs.open=async(file,...args)=>{if(file===f.old||file.startsWith(hidden))reads++;return open(file,...args);};
  try{
    assert.equal((await inspectSeasonArchive(f.options)).archive,'ok');
    assert.equal((await localMergeDetail(f.root,[f.task])).episodes.length,2);
    f.task.libraryData.desc='新简介';
    assert.equal((await inspectSeasonArchive(f.options)).archive,'stale');
    await writeSeasonArchive({...f.options,refs:{}});
    await writeSeasonArchive({...f.options,refs:{},imagesOnly:true});
    assert.equal(f.task.archiveRecord.path,f.file);
    assert.equal(f.task.archiveRecord.migrationTxn,f.txn);
    assert.equal(JSON.parse(await fs.readFile(f.file)).desc,'新简介');
    assert.equal((await localMergeDetail(f.root,[f.task])).episodes.length,2);
  }finally{fs.open=open;}
  assert.equal(reads,0);
  assert.deepEqual(await fs.readFile(f.old),f.original);
  assert.deepEqual(await fs.readFile(path.join(hidden,'old.json')),f.original);
  await fs.link(f.file,path.join(f.root,'alias'));
  assert.equal((await inspectSeasonArchive(f.options)).archive,'conflict');
  await assert.rejects(writeSeasonArchive(f.options),{code:'BUSY'});
  await assert.rejects(localMergeDetail(f.root,[f.task]));
});

test('重组后的目录或季号使用新的常规档名；非法版本登记受保护',async t=>{
  for(const mode of ['dir','season','invalid','wrong-txn','duplicate'])await t.test(mode,async st=>{
    const f=await fixture(st);await f.register();
    if(['invalid','wrong-txn','duplicate'].includes(mode)){
      if(mode==='invalid')f.task.archiveRecord.path=path.join(f.dir,'aikanduanju-season-01.v2-bad.json');
      if(mode==='wrong-txn')f.task.archiveRecord.migrationTxn=randomUUID();
      if(mode==='duplicate')f.options.owners.push({...f.task,archiveRecord:{path:f.old}});
      await assert.rejects(writeSeasonArchive(f.options),{code:'PROTECTED'});
    }else{
      if(mode==='dir'){
        f.task.dir=path.join(f.root,'new');
        await fs.mkdir(f.task.dir);
      }else f.task.library.season=2;
      await writeSeasonArchive({...f.options,refs:{}});
      assert.equal(f.task.archiveRecord.path,path.join(f.task.dir,'aikanduanju-season-0'+f.task.library.season+'.json'));
      assert.equal(f.task.archiveRecord.migrationTxn,undefined);
    }
    assert.deepEqual(await fs.readFile(f.old),f.original);
  });
});

test('无索引时仅核实完成标记后恢复新档，未提交候选和隐藏工作区不读取',async t=>{
  const f=await fixture(t);await f.register();
  const hidden=path.join(f.dir,'.aikan-archive-migrate-'+randomUUID());
  await fs.mkdir(hidden);
  const open=fs.open,opendir=fs.opendir,seen=[];
  fs.open=async(file,...args)=>{seen.push(file);return open(file,...args);};
  fs.opendir=async(dir,...args)=>{seen.push(dir);return opendir(dir,...args);};
  try{
    const before=await recoverArchives(f.root);
    assert.equal(before.items.length,1);
    assert.equal(before.items[0].archiveFile,path.basename(f.old));
    assert(!seen.includes(f.file));
    assert(!seen.includes(hidden));
    await fs.writeFile(f.marker,f.receipt);
    await fs.link(f.old,path.join(hidden,'old.json'));
    seen.length=0;
    const after=await recoverArchives(f.root);
    assert.equal(after.items.length,1);
    assert.equal(after.items[0].archiveFile,f.name);
    assert.equal(after.items[0].archiveDigest,f.task.archiveRecord.digest);
    assert(!seen.includes(f.old));
    assert(!seen.includes(hidden));
    assert.equal((await localMergeDetail(f.root,after.items)).episodes.length,2);
    await fs.unlink(f.marker);
    await assert.rejects(localMergeDetail(f.root,after.items));
  }finally{fs.open=open;fs.opendir=opendir;}
});

test('空库重建对标记损坏、身份不匹配、重复、别名或候选被移除的季不做推断',async t=>{
  for(const mode of ['newline','invalid','wrong-id','wrong-source','wrong-txn','duplicate','marker-link','marker-symlink','candidate-link','absent','bad-doc'])
    await t.test(mode,async st=>{
      const f=await fixture(st);await f.register();
      const body=JSON.parse(f.receipt);
      if(mode==='wrong-id')body.id='other';
      if(mode==='wrong-source')body.source='other';
      if(mode==='wrong-txn')body.txn=randomUUID();
      await fs.writeFile(f.marker,mode==='invalid'?'{':JSON.stringify(body)+(mode==='newline'?'\n':''));
      if(mode==='duplicate'){
        const txn=randomUUID(),file=path.join(f.dir,versionedArchiveName(1,txn));
        await fs.copyFile(f.file,file);
        await fs.writeFile(file+'.committed',versionedArchiveMarker(f.id,1,txn));
      }
      if(mode==='marker-link')await fs.link(f.marker,path.join(f.root,'alias'));
      if(mode==='marker-symlink'){
        await fs.rename(f.marker,path.join(f.root,'original'));
        await fs.symlink(path.join(f.root,'original'),f.marker);
      }
      if(mode==='candidate-link')await fs.link(f.file,path.join(f.root,'alias'));
      if(mode==='absent')await fs.unlink(f.file);
      if(mode==='bad-doc')await fs.writeFile(f.file,'{}');
      const {report,items}=await recoverArchives(f.root);
      assert.equal(items.length,0);assert(report.conflicts+report.skipped>0);
      assert.deepEqual(await fs.readFile(f.old),f.original);
    });
});

test('prepared 双链只接受受信原始 Buffer，拒绝缺失、非 Buffer、错误字节和额外链接',async t=>{
  const f=await fixture(t),extra=path.join(f.root,'extra');
  const plan=preparedOriginal=>planLegacyRosterMigration({...f.options,detail:f.detail,preparedOriginal});
  assert.equal((await plan()).complete,true);
  await fs.link(f.old,extra);
  for(const input of [undefined,f.original.toString(),Buffer.from('wrong')])
    assert.equal((await plan(input)).stage,'archive-file-links');
  assert.equal((await plan(f.original)).complete,true);
  await fs.link(extra,path.join(f.root,'third'));
  assert.equal((await plan(f.original)).stage,'archive-file-links');
  assert.deepEqual(await fs.readFile(f.old),f.original);
});
