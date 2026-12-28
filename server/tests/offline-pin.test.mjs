import test from 'node:test';
import assert from 'node:assert/strict';
import {fixture,key} from './field-editor-fixture.mjs';

async function setup(t){
  const f=await fixture({seasons:2});
  t.after(()=>f.clean());
  f.db.exec("INSERT INTO users VALUES(1,'first','','',1),(2,'second','','',1)");
  const get=async(uid=1,options={view:'shelf',compact:true})=>(await f.offline.list(uid,options)).items;
  const rows=await get();
  assert.equal(rows.length,2);
  assert.equal(rows[0].groupId,rows[1].groupId);
  const body={...key,groupId:rows[0].groupId,pinned:true,adult:false};
  const pin=(patch={},uid=1,allow=()=>true,adult=()=>false)=>f.offline.pin(uid,{...body,...patch},adult,allow);
  return {f,get,pin};
}

test('同剧多季共享个人置顶，跨设备重读、重启、重复提交及从另一季取消均不改变播放和原任务',async t=>{
  const {f,get,pin}=await setup(t);
  const before=JSON.stringify(f.downloads.offlineTasks());
  const result=await pin();
  assert.ok(result.ok&&Number.isSafeInteger(result.pinnedAt)&&result.pinnedAt>0);
  assert.deepEqual(await pin(),result);
  assert.equal(JSON.stringify(f.downloads.offlineTasks()),before);
  // 可见状态先于任务索引落盘。等原实例完成写入后再建新实例，避免并发测试读到半轮任务。
  await f.downloads.shutdown();
  await f.restart();
  // 旧任务缺少资料巡检时间时，重启会初始化该字段。分别比对两轮置顶前后的完整任务。
  const afterRestart=JSON.stringify(f.downloads.offlineTasks());
  for(const view of [{},{view:'shelf'},{view:'shelf',compact:true},{view:'season',source:key.source,seriesId:'60242'}]){
    const rows=await get(1,view);
    assert.ok(rows.length&&rows.every(s=>s.pinnedAt===result.pinnedAt));
    assert.ok((await get(2,view)).every(s=>!s.pinnedAt));
    assert.ok((await get(0,view)).every(s=>!s.pinnedAt));
  }
  await pin({},2);
  assert.deepEqual(await pin({seriesId:'60242',pinned:false}),{ok:true,pinnedAt:0});
  assert.ok((await get()).every(s=>!s.pinnedAt));
  assert.ok((await get(2)).every(s=>s.pinnedAt));
  assert.equal(f.db.prepare('SELECT count(*) n FROM offline_seen').get().n,0);
  assert.equal(JSON.stringify(f.downloads.offlineTasks()),afterRestart);
});

test('拒绝冒用账号、错误归组、越权、隐藏内容与操作中撤权，不留下置顶标记',async t=>{
  const {pin,get}=await setup(t);
  for(const patch of [{groupId:'other'},{seriesId:'other'},{pinned:'false'},{adult:'yes'}])
    await assert.rejects(pin(patch),{code:'BAD_INPUT'});
  await assert.rejects(pin({},0),{code:'PROTECTED'});
  await assert.rejects(pin({},1,()=>false),{code:'PROTECTED'});
  let calls=0;
  await assert.rejects(pin({},1,()=>++calls===1),{code:'PROTECTED'});
  await assert.rejects(pin({},1,()=>true,()=>true),{code:'PROTECTED'});
  assert.ok((await get()).every(s=>!s.pinnedAt));
  assert.ok((await pin({adult:true},1,()=>true,()=>true)).pinnedAt);
});
