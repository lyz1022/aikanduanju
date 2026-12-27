import test from 'node:test';
import assert from 'node:assert/strict';
import {setup,source,markers} from './release24-acl-fixture.mjs';

test('个人片库的电视授权以创建者为准，不因同步开关、管理员身份或同平台而串库',async t=>{
  const a=await setup({accounts:true});t.after(a.close);
  await a.family.library.ready;
  const {admin,trusted,member}=a.actors;
  const tv=async(owner,name,sync=false,platforms=[source])=>{
    const pin='006921';
    const res=await a.req(owner,'me/tv-accounts',{action:'create',name,pin,platforms,avatar:3,sync});
    assert.equal(res.status,200);
    const id=res.data.items.find(item=>item.name===name).id;
    const session=await a.req(null,'tv/login',{id,pin});
    assert.equal(session.status,200);
    return session.data;
  };
  const shelf=actor=>a.req(actor,'offline?view=shelf');
  const ids=async actor=>(await shelf(actor)).data.items.map(t=>t.seriesId).sort();
  const guest=await tv(member,'仅在线');
  assert.equal(guest.permissions.local,false);
  assert.deepEqual(guest.permissions.localSources,[]);
  assert.equal((await shelf(guest)).status,403);
  assert.equal((await a.req(guest,'tv/home?source=hongguo')).status,200);
  const own=await tv(trusted,'书房'),sync=await tv(trusted,'卧室',true);
  const parent=await tv(admin,'客厅'),other=await tv(trusted,'其他平台',false,['hema']);
  const id='1000000101',mature='1000000103';
  assert.equal(own.permissions.local,true);
  assert.deepEqual(await ids(own),[]);
  assert.deepEqual(await ids(parent),[id,'1000000102','1000000104']);
  a.family.claimLocal(trusted.id,source,id);
  a.family.claimLocal(trusted.id,source,mature);
  // 将同一部剧从主管理员的个人片单移出，不删除成员仍在使用的副本。
  a.family.library.unlist(admin.id,source,id);
  const play={source,id,episodeId:'ep'+id},season='offline?view=season&source='+source+'&seriesId='+id;
  for(const actor of [own,sync]){
    assert.deepEqual(await ids(actor),[id]);
    const list=await a.req(actor,'offline/shelf',{anchors:[]});
    assert.deepEqual(list.data.items.map(row=>row.seriesId),[id]);
    assert.equal(list.data.canManage,false);
    for(const name of markers.slice(1))assert.ok(!list.text.includes(name));
    assert.deepEqual((await a.req(actor,season)).data.items.map(row=>row.seriesId),[id]);
    const reply=await a.req(actor,'tv/play',play);
    assert.equal(reply.data.local,true);
    const range=await a.req(actor,reply.data.url,undefined,{range:'bytes=0-31'});
    assert.equal(range.status,206);assert.equal(range.bytes.length,32);
    for(const blocked of [guest,parent,other]){
      assert.equal((await a.req(blocked,season)).status,403);
      assert.equal((await a.req(blocked,reply.data.url)).status,403);
      assert.equal((await a.req(blocked,list.data.items[0].cover)).status,403);
    }
    assert.equal((await a.req(actor,'offline/poster/'+a.task(mature).id)).status,403);
    assert.equal((await a.req(actor,'downloads/'+a.task('1000000102').id+'/episodes/0')).status,403);
  }
  assert.deepEqual(await ids(parent),['1000000102','1000000104']);
  assert.deepEqual(await ids(other),[]);
  a.family.library.unlist(trusted.id,source,id);
  assert.deepEqual(await ids(own),[]);
  assert.equal((await a.req(own,season)).status,403);
  assert.equal((await a.req(sync,'downloads/'+a.task(id).id+'/episodes/0')).status,403);
});
