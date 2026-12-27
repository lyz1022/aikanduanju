import test from 'node:test';
import assert from 'node:assert/strict';
import {setup,source,markers} from './release24-acl-fixture.mjs';

const ask={action:'ask',title:'庭院花开',season:1};
async function fixture(t){
  const a=await setup({accounts:true});t.after(a.close);
  const {admin,child}=a.actors;
  const uid=child.id;
  const submit=body=>a.req(child,'me/requests',body);
  const review=(body,user=admin)=>a.req(user,'accounts/requests',{uid,revision:a.access.revision(),...body});
  const all=async()=> (await a.req(admin,'accounts')).data.childRequests;
  const shelf=async()=> (await a.req(child,'offline?view=shelf')).data.items;
  return {...a,...a.actors,uid,submit,review,all,shelf};
}
test('儿童申请不返回未核准片库，主管理员按同一季批准，结果仅通知申请人',async t=>{
  const {admin,member,child,uid,req,submit,all,review,shelf}=await fixture(t);
  assert.deepEqual(await shelf(),[]);
  for(const u of [admin,member])assert.equal((await req(u,'me/requests',ask)).status,403);
  assert.equal((await submit({...ask,uid:admin.id})).status,400);
  const response=await submit(ask);
  assert.equal(response.status,200,response.text);
  const [r]=response.data.items;
  assert.equal(r.state,'pending');
  assert(!response.text.includes(markers[1]));
  assert.notEqual((await submit(ask)).status,200);
  assert.deepEqual(await shelf(),[]);
  const [entry]=await all();
  assert.equal(entry.uid,uid);
  assert.equal(entry.id,r.id);
  assert.deepEqual((await req(admin,'inbox')).data.requests,{kind:'parent',count:1});
  assert(!('requests' in (await req(member,'inbox')).data));
  const data=(await req(admin,'family')).data;
  const book=data.library.find(i=>i.title.includes(markers[0]));
  assert(book);
  const {seriesId,groupId}=book;
  const action={action:'approve',id:r.id,source,seriesId,groupId};
  for(const u of [child,member])assert.equal((await review(action,u)).status,403);
  assert.notEqual((await review({...action,revision:data.revision-1})).status,200);
  assert.equal((await review({...action,groupId:'wrong'})).status,403);
  assert.equal((await review({...action,seriesId:'1000000103'})).status,403);
  assert.equal((await review({...action,uid:member.id})).status,403);
  assert.deepEqual(await shelf(),[]);
  assert.equal((await review(action)).status,200);
  assert.equal((await review(action)).status,403);
  assert.equal((await submit()).data.items[0].state,'approved');
  assert.deepEqual(await all(),[]);
  assert.deepEqual((await shelf()).map(s=>s.seriesId),[seriesId]);
  assert.deepEqual((await req(child,'inbox')).data.requests,{kind:'child',count:1});
  assert.equal((await submit({action:'ack',ids:[r.id]})).status,200);
  assert(!('requests' in (await req(child,'inbox')).data));
});
test('不同季、撤回、拒绝和停用均不会获得授权，家长仍可直接核准与撤销',async t=>{
  const {admin,child,uid,req,submit,all,review,shelf,access}=await fixture(t);
  const r=(await submit({...ask,season:2})).data.items[0],lib=(await req(admin,'family')).data.library;
  const {seriesId,groupId}=lib.find(b=>b.title.includes(markers[0]));
  const action={action:'approve',id:r.id,source,seriesId,groupId};
  assert.equal((await review(action)).status,403);
  assert.equal((await submit({action:'withdraw',id:r.id})).status,200);
  assert.equal((await review(action)).status,403);
  const next=(await submit(ask)).data.items[0];
  assert.equal((await review({id:next.id,action:'reject'})).status,200);
  assert.equal((await review({...action,id:next.id})).status,403);
  assert.deepEqual(await shelf(),[]);
  for(const value of [true,false]){
    const result=await req(admin,'family',{action:'approval',uid,source,seriesId,value,revision:access.revision()});
    assert.equal(result.status,200);
    assert.equal((await shelf()).length,Number(value));
  }
  const last=(await submit(ask)).data.items[0];
  assert.equal((await all()).length,1);
  access.change(admin,{action:'disable',uid,revision:access.revision()});
  assert.deepEqual(await all(),[]);
  assert.equal((await review({...action,id:last.id})).status,403);
  assert.equal((await req(child,'me/requests')).status,401);
});
test('儿童观看统计由服务端核准剧名，主管理员可看日、剧目与时段，普通成员不返回明细',async t=>{
  const {admin,child,member,uid,req,access}=await fixture(t);
  const id='1000000101',route='accounts/viewing?uid='+uid;
  const body={session:'test',seq:1,source,id,title:'错误片名',active:false,elapsedMs:12000};
  assert.equal((await req(child,'me/viewing/pulse',body)).status,403);
  assert.equal((await req(admin,'family',{action:'approval',uid,source,seriesId:id,value:true,revision:access.revision()})).status,200);
  const pulse=await req(child,'me/viewing/pulse',body);
  assert.equal(pulse.status,200,pulse.text);
  const view=(await req(admin,route)).data;
  assert(view.childDetail);
  assert.equal(view.titles.length,1);
  assert(view.titles[0].title.includes(markers[0]));
  assert.equal(view.titles[0].ms,12000);
  for(const row of view.titles[0].days){
    const sample=(await req(admin,route+'&date='+row.date)).data;
    assert.equal(sample.periods.length,1);
    assert.equal(sample.hours.reduce((s,x)=>s+x,0),row.ms);
    assert.equal(sample.titles[0].ms,row.ms);
  }
  assert.equal((await req(member,route)).status,403);
  assert.equal((await req(child,route)).status,403);
  const summary=(await req(admin,'accounts/viewing?uid='+member.id+'&childDetail=true')).data;
  for(const name of ['titles','hours','periods','childDetail'])assert(!Object.hasOwn(summary,name));
  assert.equal((await req(admin,'accounts',{action:'update',uid,role:'member',revision:access.revision()})).status,403);
});
