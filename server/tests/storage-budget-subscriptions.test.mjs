import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {tmpdir} from 'node:os';
import fs from 'node:fs/promises';
import {openDb} from '../db.mjs';
import {createSubscriptions} from '../subscriptions.mjs';
import {createServer} from '../http.mjs';
const series={source:'hema',id:'101'};
const episodes=[{id:'a'},{id:'b'}];

async function setup(t){
  const root=await fs.mkdtemp(path.join(tmpdir(),'budget-sub-'));
  const db=openDb(root);
  let time=1000,space=false;
  const calls=[],merges=[];
  const downloads={
    storageBudget:async req=>{calls.push(req);return {volumes:[{freeBytes:128}]};},
    inspectSeries:async()=>({active:false,merged:false,failed:[],canceled:[],done:['a','b']}),
    async mergeSeries(){merges.push(time);if(!space)throw Object.assign(Error('space'),{space:true});},
  };
  const catalog={detail:async()=>({...series,episodes,finished:true,totalEpisodes:2,subscriptionComplete:true})};
  const sub=createSubscriptions({db,downloads,catalog,now:()=>time});
  t.after(async()=>{sub.stop();db.close();await fs.rm(root,{recursive:true,force:true});});
  return {sub,downloads,calls,merges,tick:n=>time+=n,release:()=>{space=true;}};
}
test('A11 订阅模板仅预览当前授权的选集，估算故障不阻止订阅确认',async t=>{
  const {sub,downloads,calls,merges}=await setup(t);
  for(const template of ['archive','new','notify']){
    const plan=await sub.preview(0,{...series,template});
    assert.ok(plan.previewId);
    assert.equal(plan.budget.volumes[0].freeBytes,128);
    assert.deepEqual(calls.at(-1).ids,template==='archive'?['a','b']:[]);
  }
  assert.equal(merges.length,0);
  assert.deepEqual(sub.list(0),[]);
  downloads.storageBudget=async()=>{throw Error('/private/path');};
  const body={...series,template:'archive'};
  const plan=await sub.preview(0,body);
  assert.equal(plan.budget,null);
  assert.doesNotMatch(JSON.stringify(plan),/private/);
  await sub.save(0,{...body,previewId:plan.previewId});
  assert.equal(sub.list(0).length,1);
});
test('A11.3 订阅遇到空间不足推迟合并且不消耗失败次数，释放后按原间隔复查',async t=>{
  const {sub,merges,tick,release}=await setup(t);
  await sub.save(0,{...series,intervalHours:1,mergeOnFinish:true,retryFailed:false});
  assert.equal(merges.length,1);
  assert.equal(sub.list(0)[0].status,'waiting');
  assert.match(sub.list(0)[0].message,/空间不足.*推迟合并/);
  tick(3599999);await sub.scan();assert.equal(merges.length,1);
  release();tick(1);await sub.scan();
  assert.equal(merges.length,2);
  assert.equal(sub.list(0)[0].status,'merged');
});
test('A11 预览接口复用站点权限，拒绝未授权请求，不触发创建下载',async t=>{
  const {downloads,calls}=await setup(t);
  const server=createServer({downloads,webDir:process.cwd(),token:'test',sources:{},catalog:{},provider:{}});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>server.close());
  const origin='http://127.0.0.1:'+server.address().port;
  const call=token=>fetch(origin+'/api/downloads/storage-budget',{method:'POST',
    headers:{origin,'content-type':'application/json',authorization:'Bearer '+token},
    body:JSON.stringify({...series,operation:'download',ids:['a','b']})});
  assert.equal((await call('wrong')).status,401);
  assert.equal(calls.length,0);
  const response=await call('test');
  assert.equal(response.status,200);
  assert.equal((await response.json()).volumes[0].freeBytes,128);
  assert.equal(calls.length,1);
});
