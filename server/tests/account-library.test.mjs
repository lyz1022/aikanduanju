import test from 'node:test';
import assert from 'node:assert/strict';
import {setTimeout as wait} from 'node:timers/promises';
import {setup,source} from './release24-acl-fixture.mjs';
import {createAccountLibrary} from '../account-library.mjs';
const first='1000000101',privateId='1000000105';
const open=async t=>{const x=await setup({accounts:true});t.after(x.close);await x.family.library.ready;return x;};
const select=id=>({id,source,mode:'selection',episodeIds:['ep'+id],merge:false});
const paths=id=>['downloads/'+id,'downloads/'+id+'/timeline','offline/poster/'+id,
  'downloads/'+id+'/episodes/0','downloads/'+id+'/episodes/0/hls/info','downloads/'+id+'/episodes/0/preview.jpg'];
test('没有下载许可的成员不能通过列表、详情和媒体链接查看本地或操作订阅',async t=>{
  const a=await open(t),{member,admin}=a.actors;
  assert(!a.family.localAccess(member.id));
  for(const p of ['downloads','offline','offline/calendar','subscriptions','downloads/local?source='+source+'&id='+first,...paths(a.task(first).id)]){
    const r=await a.req(member,p);
    assert.equal(r.status,403,p);
  }
  assert.equal((await a.req(member,'downloads',select(first))).status,403);
  assert.equal((await a.req(member,'subscriptions',{source,id:first,delivery:'notify'})).status,403);
  assert.equal((await a.req(member,'home?source='+source)).status,200);
  assert.equal((await a.req(admin,'offline?view=shelf')).status,200);
});
test('成员独占内容不会出现在主管理员片单、任务和媒体链接。申请同集后只复用一份物理文件',async t=>{
  const a=await open(t),{trusted,admin}=a.actors;
  const {req,downloads,family}=a;
  const before=downloads.shelfTasks().length;
  assert.equal((await req(trusted,'offline?view=shelf')).data.items.length,0);
  const create=await req(trusted,'downloads',select(privateId));
  assert.equal(create.status,201,create.data.error);
  const id=create.data.id;
  for(let n=0;n<400&&downloads.shelfTasks().find(t=>t.id===id)?.status!=='done';n++)await wait(35);
  assert.equal(downloads.shelfTasks().find(t=>t.id===id).status,'done');
  const local='downloads/local?source='+source+'&id='+privateId;
  assert.equal((await req(trusted,local)).data.items.length,1);
  assert.equal((await req(admin,local)).data.items.length,0);
  const access=()=>createAccountLibrary({db:a.db,downloads,access:a.access});
  const again=access();await again.ready;
  assert(!again.scope(admin.id)(source,privateId));
  assert(again.scope(trusted.id)(source,privateId));
  for(const p of [...paths(id),'offline?view=season&source='+source+'&seriesId='+privateId]){
    assert.equal((await req(admin,p)).status,403,p);
  }
  for(const p of ['downloads','downloads?view=groups&adult=1','downloads?view=tasks&aggregate=1&adult=1','offline?view=shelf','family','inbox?adult=1','accounts']){
    const r=await req(admin,p);assert.equal(r.status,200,p);assert(!r.text.includes(privateId)&&!r.text.includes(id)&&!r.text.includes('未授权样片'),p);
  }
  const search=async who=>(await req(who,'search?q=sample&source='+source)).data.items.find(t=>t.id===privateId);
  assert.equal((await search(admin)).downloaded,false);
  assert.equal((await search(trusted)).downloaded,true);
  assert.equal((await req(admin,'family',{action:'approval',uid:a.actors.child.id,source,seriesId:privateId,
    value:true,revision:a.access.revision()})).status,403);
  assert.equal((await req(admin,'offline/episodenfopolicy',{enabled:true,adult:true,confirm:true,batch:[{source,seriesId:privateId}]})).status,403);
  const join=await req(admin,'downloads',select(privateId));
  assert.equal(join.status,201,join.data.error);assert.equal(join.data.status,'done');
  assert.equal((await req(admin,'downloads/order',{source,id:privateId,revision:'1'.repeat(64)})).status,403);
  assert.equal(join.data.reused,true);assert.equal(join.data.id,id);
  assert.equal(downloads.shelfTasks().length,before+1);
  assert.equal((await req(admin,local)).data.items.length,1);
  for(const who of [admin,trusted]){
    assert.equal((await req(who,'downloads/'+id+'/hide',{})).status,403);
    const list=await req(who,'offline?view=shelf');
    assert(list.data.items.find(t=>t.seriesId===privateId)?.sharedReadOnly);
  }
  assert.equal((await req(trusted,'offline/unlist',{source,id:privateId})).status,200);
  assert(!family.localScope(trusted.id)(source,privateId));
  assert(family.localScope(admin.id)(source,privateId));
  assert.equal((await req(trusted,local)).data.items.length,0);
  assert.equal((await req(admin,local)).data.items.length,1);
  assert.equal((await req(trusted,'downloads',select(privateId))).data.reused,true);
  assert.equal(downloads.shelfTasks().length,before+1);
  assert.equal((await req(trusted,local)).data.items.length,1);
});
test('个人订阅关联现有剧目，后台检查不能复活用户主动移出的季',async t=>{
  const a=await open(t),who=a.actors.trusted;
  const sub={source,id:first,delivery:'notify'};
  const before=a.downloads.shelfTasks().length;
  assert.equal((await a.req(who,'subscriptions',sub)).status,200);
  assert(a.family.localScope(who.id)(source,first));
  assert.equal(a.downloads.shelfTasks().length,before);
  assert.equal((await a.req(who,'offline/unlist',{source,id:first})).status,200);
  a.db.prepare('UPDATE subscriptions SET next_check=next_check+1000 WHERE owner=?').run(who.id);
  assert(!a.family.localScope(who.id)(source,first));
  assert(a.family.localScope(a.actors.admin.id)(source,first));
  assert.equal((await a.req(who,'subscriptions',sub)).status,200);
  assert(a.family.localScope(who.id)(source,first));
});
