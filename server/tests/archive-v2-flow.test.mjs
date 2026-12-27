import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createServer} from '../http.mjs';
import {smoke} from './migration-v2-ui-smoke.mjs';
import {interruption} from './archive-v2-interrupt.mjs';
import {preparedV1Fixture,takeover} from './archive-v2-takeover.mjs';

async function temporary(t){
  const root=await fs.mkdtemp(path.join(await fs.realpath(tmpdir()),'aikan-v216-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  return root;
}
test('V2 正常及缺集季保留旧原件、完成标记和独立备份，重启后不重复写入',async t=>smoke(await temporary(t)));
test('V2 拒绝覆盖外来项目，能区分索引提交前后中断',async t=>interruption(await temporary(t)));
test('V2 接管未发布的旧 prepared 全程不打开身份异常的工作目录',async t=>takeover(await temporary(t)));
test('V2 管理接口权限、原件证明、唯一预览、旧回执封存和重启',async t=>{
  const f=await preparedV1Fixture(await temporary(t)),d=await f.start();
  const {source,id}=f.c;
  const server=createServer({downloads:d,catalog:f.options.catalog,provider:f.options.provider,
    sources:new Map(),token:'synthetic-management',siteAccess:{enabled:false},webDir:process.cwd()});
  await new Promise(r=>server.listen(0,'127.0.0.1',r));t.after(()=>server.close());
  const origin='http://127.0.0.1:'+server.address().port;
  const call=async(action,props={},auth=true)=>fetch(origin+'/api/downloads/archive-migration/v2/'+action,{
    method:'POST',headers:{origin,'content-type':'application/json',...(auth?{authorization:'Bearer synthetic-management'}:{})},
    body:JSON.stringify({source,id,...props})});
  assert.equal(d.archiveProtection(source,id),'pending');
  assert.equal((await call('preview',{},false)).status,403);
  assert.equal((await call('apply')).status,400);
  assert.equal((await call('preview',{proof:f.proof,path:'untrusted'})).status,400);
  assert.equal((await call('preview')).status,403);
  for(const field of ['marker','owner']){
    const r=await call('preview',{proof:{...f.proof,[field]:'f'.repeat(64)}});
    assert.equal(r.status,403);
    assert(!JSON.stringify(await r.json()).includes(f.root));
  }
  const p=await (await call('preview',{proof:f.proof})).json();
  assert.equal(p.status,'ready');
  assert.equal((await call('apply',{revision:'0'.repeat(64)})).status,400);
  assert.equal((await (await call('apply',{revision:p.revision})).json()).status,'migrated');
  assert.equal((await call('apply',{revision:p.revision})).status,400);
  const other=await f.start();
  assert.equal(other.archiveProtection(source,id),undefined);
  assert.equal((await other.diagnoseLegacyMigration(source,id)).status,'not-pending');
  assert.equal((await other.previewArchiveV2(source,id)).reason,'already-migrated');
});
test('V2 单独恢复旧索引不会使已经封存的旧档案复活',async t=>{
  const f=await preparedV1Fixture(await temporary(t)),d=await f.start();
  const {source,id}=f.c;
  const previous=await fs.readFile(f.stateFile);
  const p=await d.previewArchiveV2(source,id,f.proof);
  assert.equal((await d.applyArchiveV2(source,id,p.revision)).status,'migrated');
  await fs.writeFile(f.stateFile,previous);
  const restored=await f.start();
  assert.equal(restored.archiveProtection(source,id),'frozen');
  assert.equal(restored.migrationStatus().frozen,true);
  assert.deepEqual(await fs.readFile(f.stateFile),previous);
});
test('预览后即使分集大小和修改时间不变，身份记录变化也必须在归档前停止',async t=>{
  const f=await preparedV1Fixture(await temporary(t)),d=await f.start();
  const {source,id}=f.c;
  const previous=await fs.readFile(f.stateFile);
  const p=await d.previewArchiveV2(source,id,f.proof);
  const video=path.join(f.owner.dir,f.owner.episodes[0].file);
  const st=await fs.stat(video,{bigint:true});
  await fs.chmod(video,Number(st.mode&0o777n)^0o100);
  const after=await fs.stat(video,{bigint:true});
  assert.deepEqual([after.size,after.mtimeNs],[st.size,st.mtimeNs]);
  assert.notEqual(after.ctimeNs,st.ctimeNs);
  await assert.rejects(d.applyArchiveV2(source,id,p.revision),{code:'PROTECTED'});
  assert.deepEqual(await fs.readFile(f.stateFile),previous);
  await assert.rejects(fs.stat(path.join(f.stateDir,'archive-v2')),{code:'ENOENT'});
});
