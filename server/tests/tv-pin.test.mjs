import test from 'node:test';
import assert from 'node:assert/strict';
import {setup,source,key} from './release24-acl-fixture.mjs';

test('网页置顶和取消只在同步电视显示，所有电视凭据只读，观看进度与个人片库隔离',async t=>{
  const a=await setup({accounts:true});t.after(a.close);
  await a.family.library.ready;
  const {admin,trusted}=a.actors;
  a.family.claimLocal(trusted.id,source,key.seriesId);
  const login=async(name,sync)=>{
    const pin='018247';
    const saved=await a.req(admin,'me/tv-accounts',{action:'create',name,avatar:2,pin,platforms:[source],sync,adult:false});
    assert.equal(saved.status,200);
    const id=saved.data.items.find(r=>r.name===name).id;
    const session=await a.req(null,'tv/login',{id,pin});
    assert.equal(session.status,200);
    return session.data;
  };
  const tv=await login('客厅',true),solo=await login('卧室',false);
  const shelf='offline?view=shelf&compact=1',season='offline?view=season&source='+source+'&seriesId='+key.seriesId;
  const row=async(actor,path=shelf)=>{
    const reply=await a.req(actor,path,path==='offline/shelf'?{anchors:[]}:undefined);
    assert.equal(reply.status,200);
    if(actor===tv||actor===solo){
      assert.equal(reply.data.canManage,false);
      assert.equal(reply.data.canPin,undefined);
    }
    const item=reply.data.items.find(r=>r.seriesId===key.seriesId);
    assert.ok(item);
    return item;
  };
  const body={...key,groupId:(await row(admin)).groupId,adult:false};
  const set=(actor,pinned)=>a.req(actor,'offline/pin',{...body,pinned});
  a.users.putHistory(admin.id,{source,id:key.seriesId,title:'测试',episodeId:'ep'+key.seriesId,pos:46,dur:128});
  const history=a.users.listHistory(admin.id);
  assert.equal((await row(tv)).pinnedAt,undefined);
  const web=await set(admin,true);
  assert.equal(web.status,200);
  assert.ok(web.data.ok&&web.data.pinnedAt>0);
  for(const path of [shelf,'offline/shelf',season])assert.equal((await row(tv,path)).pinnedAt,web.data.pinnedAt);
  assert.equal((await row(solo)).pinnedAt,undefined);
  assert.equal((await row(trusted)).pinnedAt,undefined);
  for(const actor of [tv,solo])for(const value of [true,false])assert.equal((await set(actor,value)).status,403);
  assert.equal((await row(admin)).pinnedAt,web.data.pinnedAt);
  assert.equal((await row(solo)).pinnedAt,undefined);
  assert.deepEqual((await set(admin,false)).data,{ok:true,pinnedAt:0});
  for(const path of [shelf,'offline/shelf',season])assert.equal((await row(tv,path)).pinnedAt,undefined);
  assert.deepEqual(a.users.listHistory(admin.id),history);
  assert.equal(a.db.prepare('SELECT count(*) n FROM offline_seen').get().n,0);
  await a.req(tv,'tv/logout',{});
  assert.equal((await a.req(tv,shelf)).status,401);
});
