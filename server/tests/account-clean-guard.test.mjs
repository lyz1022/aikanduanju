// 普通文件管理的预览凭据不能越过其后才发生的账号共享。
import test from 'node:test';
import assert from 'node:assert/strict';
import {setup,source} from './release24-acl-fixture.mjs';

const seriesId='1000000101';
async function fixture(t,recycle=false){
  const a=await setup({accounts:true});t.after(a.close);
  await a.family.library.ready;
  const {admin,trusted}=a.actors;
  if(recycle){
    const {volumes:[v]}=(await a.req(admin,'recycle')).data;
    const setting={volume:v.id,revision:v.revision,enabled:true,automatic:false,days:7,limitGiB:20};
    assert.equal((await a.req(admin,'recycle/settings',setting)).status,200);
  }
  const path='downloads/'+a.task(seriesId).id+'/episodes/0';
  const read=owner=>a.req(owner,path,undefined,{range:'bytes=0-127'});
  const before=await read(admin);
  assert.equal(before.status,206);
  const body={groups:[{source,seriesId,ids:['ep'+seriesId],includeMerged:true}]};
  const preview=await a.req(admin,'offline/preview',body);
  assert.equal(preview.status,200,preview.text);
  assert.equal(!!preview.data.recycle,recycle);
  const confirm=()=>a.req(admin,'offline/confirm',{token:preview.data.token});
  const verify=async()=>{
    for(const owner of [admin,trusted]){
      const after=await read(owner);
      assert.equal(after.status,206);
      assert.deepEqual(after.bytes,before.bytes);
    }
    assert.equal(a.db.prepare('SELECT count(*) n FROM offline_recycle_records').get().n,0);
    assert.equal(a.db.prepare("SELECT count(*) n FROM offline_state WHERE k LIKE '%clean%'").get().n,0);
  };
  return {...a,confirm,verify,admin,trusted};
}

test('预览后另一成员订阅该季，即使对方随后隐藏也禁止沿用旧凭据移除',async t=>{
  const a=await fixture(t);
  assert.equal((await a.req(a.trusted,'subscriptions',{source,id:seriesId,delivery:'notify'})).status,200);
  a.family.library.unlist(a.trusted.id,source,seriesId);
  const reply=await a.confirm();
  assert.equal(reply.status,403,reply.text);
  a.family.library.claim(a.trusted.id,source,seriesId);
  await a.verify();
});

for(const recycle of [false,true])test('进入文件锁后出现新引用也应中止'+(recycle?'同卷回收':'普通清理'),async t=>{
  const a=await fixture(t,recycle);
  const lock=a.downloads.withOfflineLock;
  let reached=false;
  a.downloads.withOfflineLock=(s,id,fn,options)=>lock(s,id,async held=>{
    if(id===seriesId){
      reached=true;
      a.family.library.claim(a.trusted.id,s,id);
    }
    return fn(held);
  },options);
  const reply=await a.confirm();
  assert.ok(reached);
  assert.equal(reply.status,403,reply.text);
  await a.verify();
});
