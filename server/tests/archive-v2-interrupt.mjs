// 本机及 NAS 合成片库专用。仅在本测试进程中注入故障。
import fs from 'node:fs/promises';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {tmpdir} from 'node:os';
import assert from 'node:assert/strict';
import {migrationV2Fixture} from './migration-v2-ui-smoke.mjs';

export async function interruption(root) {
  const f=await migrationV2Fixture(root);
  let d=await f.start();
  const {source,id,file,original,task}=f.cases[0];
  async function attempt(p,fn){
    const {rename,open}=fs;
    try{
      fn(open,rename);
      await assert.rejects(d.applyArchiveV2(source,id,p.revision));
    }finally{fs.rename=rename;fs.open=open;}
    assert.deepEqual(await fs.readFile(file),original);
  }
  // 目标在预检后突然出现，不得覆盖，也不得把它登记成自己的。
  let occupied,locked=false;
  await attempt(await d.previewArchiveV2(source,id),open=>{
    fs.open=async(name,mode,...rest)=>{
      if(mode==='wx'&&String(name).includes('.v2-')&&String(name).endsWith('.json')){
        occupied=name;
        await assert.rejects(d.serveFile({method:'HEAD',headers:{}},{},task.id,0),{code:'BUSY'});
        locked=true;
        const h=await open(name,'wx');
        try{await h.writeFile('synthetic-foreign');}finally{await h.close();}
      }
      return open(name,mode,...rest);
    };
  });
  assert.ok(occupied&&locked);
  assert.equal(await fs.readFile(occupied,'utf8'),'synthetic-foreign');
  assert.equal(d.migrationStatus().pending,0);
  const halt=()=>{throw Object.assign(new Error('test interruption'),{code:'EIO'});};
  // 索引未改，重启只恢复隔离。明确授权后封存未发表候选。
  await attempt(await d.previewArchiveV2(source,id),(_,rename)=>{
    fs.rename=(from,to)=>to===f.stateFile?halt():rename(from,to);
  });
  d=await f.start();
  assert.deepEqual(d.migrationStatus(),{pending:1,frozen:false});
  const review=await d.previewArchiveV2(source,id);
  assert.equal(review.action,'abort');
  await assert.rejects(d.applyArchiveV2(source,id,'0'.repeat(64)));
  assert.equal((await d.applyArchiveV2(source,id,review.revision)).status,'aborted');
  assert.equal(d.migrationStatus().pending,0);
  const current=async()=>JSON.parse(await fs.readFile(f.stateFile)).tasks.find(t=>t.id===task.id);
  assert.equal((await current()).archiveRecord.path,file);
  // 索引已提交、尚未写入季标记。重启后只能补回执，绝不覆盖原档或重新写分集。
  await attempt(await d.previewArchiveV2(source,id),open=>{
    fs.open=(name,mode,...rest)=>mode==='wx'&&String(name).endsWith('.committed')?halt():open(name,mode,...rest);
  });
  const record=(await current()).archiveRecord;
  assert.notEqual(record.path,file);
  d=await f.start();
  const finish=await d.previewArchiveV2(source,id);
  assert.equal(finish.action,'finish');
  assert.equal((await d.applyArchiveV2(source,id,finish.revision)).status,'committed');
  d=await f.start();
  assert.deepEqual(d.migrationStatus(),{pending:0,frozen:false});
  assert.deepEqual((await current()).archiveRecord,record);
  assert.deepEqual(await fs.readFile(file),original);
  assert.equal(await fs.readFile(occupied,'utf8'),'synthetic-foreign');
  assert.equal(f.remote(),0);
  console.log('V216 interruption OK: collision protected, pre-index abort and post-index seal');
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  if(process.env.AIKAN_TEST_ROOT)await interruption(process.env.AIKAN_TEST_ROOT);
  else{
    const root=await fs.mkdtemp(path.join(await fs.realpath(tmpdir()),'aikan-v216-'));
    try{await interruption(root);}finally{await fs.rm(root,{recursive:true,force:true});}
  }
}
