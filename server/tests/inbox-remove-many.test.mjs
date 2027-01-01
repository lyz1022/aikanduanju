import test from 'node:test';
import assert from 'node:assert/strict';
import {setup,source} from './release24-acl-fixture.mjs';

test('消息批量移除通过本机 HTTP 重验儿童、分级和跨页清单，仅放宽本动作的请求体',async t=>{
  const app=await setup({accounts:true});
  t.after(app.close);
  const {admin,child,trusted}=app.actors;
  const list=async(user,adult=false)=>{
    const r=await app.req(user,'inbox?adult='+Number(adult));
    assert.equal(r.status,200);
    return r.data.items;
  };
  const submit=(user,body)=>app.req(user,'inbox/action',body);
  const batch=(user,ids)=>({scope:'u'+user.id,action:'removeMany',adult:false,includeUnread:true,ids});
  const original=await list(admin),all=await list(admin,true);
  const rated=all.filter(r=>!original.some(m=>m.id===r.id));
  assert.equal(rated.length,1);
  const restricted=await submit(admin,batch(admin,[original[0].id,rated[0].id]));
  assert.deepEqual(restricted.data,{ok:true,changed:true});
  assert.deepEqual(await list(admin,true),all);
  // 儿童的观看批准不授予下载通知权限。已能查看的成员在移除时也要重新核对片库归属。
  const approval=await app.req(admin,'family',{action:'approval',uid:child.id,source,seriesId:'1000000101',
    value:true,revision:app.access.revision()});
  assert.equal(approval.status,200);
  assert.deepEqual(await list(child),[]);
  assert.deepEqual((await submit(child,batch(child,original.map(m=>m.id)))).data,{ok:true,changed:true});
  for(const series of ['1000000101','1000000102'])app.family.claimLocal(trusted.id,source,series);
  const visible=await list(trusted);
  assert.equal(visible.length,2);
  app.family.library.unlist(trusted.id,source,'1000000102');
  const denied=await submit(trusted,batch(trusted,visible.map(m=>m.id)));
  assert.deepEqual(denied.data,{ok:true,changed:true});
  const current=await list(trusted);
  assert.equal(current.length,1);assert.equal(current[0].read,false);
  assert.deepEqual((await submit(trusted,batch(trusted,[current[0].id]))).data,{ok:true,removed:1});
  assert.deepEqual(await list(trusted),[]);
  assert.deepEqual(await list(admin),original);

  // 真实的长编号清单，消息原件按独立事项生成。其他动作即使字符数不超限也按字节检查。
  app.inbox.inbox.atomic(()=>{
    for(let i=1;i<=4000;i++)app.inbox.inbox.record({kind:'storage',reason:'space',change:'stage',
      origin:'test',incident:String(i),sequence:i,version:String(i)});
  });
  const messages=(await list(admin)).filter(r=>r.kind==='storage');
  assert.equal(messages.length,4000);
  const body=batch(admin,messages.map(m=>m.id));
  assert(Buffer.byteLength(JSON.stringify(body))>16384);
  const maximum=batch(admin,Array.from({length:50_000},(_,i)=>Number.MAX_SAFE_INTEGER-i));
  assert.deepEqual((await submit(admin,maximum)).data,{ok:true,changed:true});
  for(const large of [{action:'read',scope:body.scope,adult:false,id:messages[0].id,padding:'字'.repeat(6000)},
    {...body,padding:'x'.repeat(1024*1024)}]){
    const response=await submit(admin,large);
    assert.equal(response.status,400);assert.equal(response.data.code,'TOO_BIG');
  }
  assert.deepEqual((await submit(admin,{...body,includeUnread:false})).data,{ok:true,changed:true});
  const result=await submit(admin,body);
  assert.equal(result.status,200);assert.deepEqual(result.data,{ok:true,removed:4000});
  assert.deepEqual(await list(admin,true),all);
  assert.equal(app.db.prepare("SELECT count(*) n FROM inbox_event WHERE kind='storage'").get().n,4000);
});
