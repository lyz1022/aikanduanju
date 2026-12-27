import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {UserStore} from '../users.mjs';
import {openDb} from '../db.mjs';
import {createBackups} from '../backup.mjs';
import {offlineRestore} from '../restore-preview.mjs';
import {setup as fixture} from './backup-fixture.mjs';
import {setup} from './release24-acl-fixture.mjs';

test('网页六档倍速按账号隔离，旧 0.5× 按 1× 显示且读取不改原记录、头像和更新时间',async t=>{
  const a=await setup({accounts:true});t.after(a.close);
  const {member,admin,child}=a.actors;
  const save=(viewer,item)=>a.req(viewer,'me/prefs',item,{},'PUT');
  const read=async viewer=>(await a.req(viewer,'me/prefs')).data.prefs;
  const second={token:a.users.issueToken(member.id)};
  const raw=()=>a.db.prepare('SELECT playback_rate, updated_at FROM prefs WHERE user_id=?').get(member.id);
  a.db.prepare('INSERT INTO prefs VALUES(?,0.5,1234)').run(member.id);
  const legacy=raw();
  assert.equal((await save(member,{avatar:12})).status,200);
  assert.equal((await save(admin,{rate:3})).status,200);
  assert.deepEqual(await read(second),{rate:1,updatedAt:1234,avatar:12});
  assert.deepEqual(await read(member),await read(second));
  assert.deepEqual(raw(),legacy);
  assert.equal((await save(child,{rate:3})).status,403);
  assert.equal((await save(null,{rate:3})).status,401);
  for(const rate of [0.5,0.25,1.75,2.5,4,true,null,[3]]){
    assert.equal((await save(member,{rate})).status,400);
  }
  assert.deepEqual(raw(),legacy);
  const separate=await read(admin);
  for(const rate of [0.75,1,1.25,1.5,2,3]){
    assert.equal((await save(member,{rate})).status,200);
    const result=await read(second);
    assert.equal(result.rate,rate);
    assert.equal(result.avatar,12);
    assert(result.updatedAt>1234);
    assert.deepEqual(await read(admin),separate);
  }
});

test('网页头像使用当前账号。另一设备同步，头像和倍速分别写入，不改电视、平台或分级授权',async t=>{
  const a=await setup({accounts:true});t.after(a.close);
  const {admin,member,child}=a.actors;
  const save=(viewer,item)=>a.req(viewer,'me/prefs',item,{},'PUT');
  const read=async viewer=>(await a.req(viewer,'me/prefs')).data.prefs;
  const second={token:a.users.issueToken(member.id)};
  const tv=await a.req(admin,'me/tv-accounts',{action:'create',name:'客厅',pin:'005721',avatar:8,
    platforms:['hongguo'],sync:false,adult:false});
  assert.equal(tv.status,200);
  const before=(await a.req(admin,'me/tv-accounts')).data;
  const scope=(await a.req(member,'family')).data;
  assert.equal((await save(member,{rate:1.5})).status,200);
  const original=await read(member);
  assert.equal((await save(admin,{avatar:29})).status,200);
  assert.equal((await save(member,{avatar:0})).status,200);
  assert.deepEqual(await read(second),{...original,avatar:0});
  assert.equal((await read(admin)).avatar,29);
  assert.equal((await read(admin)).rate,null);
  assert.equal((await save(second,{rate:1.25})).status,200);
  assert.equal((await read(member)).avatar,0);
  assert.equal((await read(member)).rate,1.25);
  assert.equal((await save(null,{avatar:1})).status,401);
  assert.equal((await save(child,{avatar:1})).status,403);
  for(const input of [{avatar:30},{avatar:-1},{avatar:3.1},{avatar:'5'},{avatar:null},{avatar:{url:'invalid'}},
    {avatar:1,uid:admin.id},{avatar:1,rate:2}])assert.equal((await save(member,input)).status,400);
  assert.equal((await read(member)).avatar,0);
  assert.equal((await read(admin)).avatar,29);
  assert.deepEqual((await a.req(admin,'me/tv-accounts')).data,before);
  assert.deepEqual((await a.req(member,'family')).data,scope);
});

test('旧倍速表不改结构。重新打开保存头像，删除账号级联清除，复用用户名不会继承原图',t=>{
  const f=fixture(t);
  f.db.exec('INSERT INTO prefs VALUES(7,1.5,42)');
  const users=new UserStore(f.db);
  assert.deepEqual(users.getPrefs(7),{rate:1.5,updatedAt:42});
  const temp=users.register('avatar_case','local-fixture').user;
  users.setPrefs(temp.id,{avatar:24});
  const replay=openDb(f.dataDir);
  try{
    const other=new UserStore(replay);
    assert.equal(other.getPrefs(temp.id).avatar,24);
    assert.equal(other.getPrefs(7).rate,1.5);
    other.deleteAccount(temp.id,'local-fixture');
    assert.equal(replay.prepare('SELECT count(*) n FROM profile_avatars').get().n,0);
    const next=other.register('avatar_case','local-fixture').user;
    assert.equal(other.getPrefs(next.id).avatar,undefined);
    assert.deepEqual(replay.prepare('PRAGMA foreign_key_check').all(),[]);
  }finally{replay.close();}
});

test('日备、整库离线恢复与撤回分别保留对应的用户头像',async t=>{
  const f=fixture(t),users=new UserStore(f.db);
  users.setPrefs(7,{avatar:13});
  const api=createBackups(f.ctx);
  const point=await api.run();
  const snap=await api.verify(point.id);
  assert.equal(snap.manifest.audit.tables.profile_avatars.n,1);
  users.setPrefs(7,{avatar:28});
  await api.stop();f.close();
  const read=()=>{
    const db=new DatabaseSync(f.join('hongguo.db'),{readOnly:true});
    try{return db.prepare('SELECT avatar FROM profile_avatars WHERE user_id=7').get().avatar;}finally{db.close();}
  };
  const run=fn=>offlineRestore(f.ctx,fn);
  const preview=await run(s=>s.preview(point.id));
  assert.equal(preview.blocked,false,preview.reasons.join(''));
  const receipt=await run(s=>s.confirm(preview));
  assert.equal(read(),13);
  const rollback=await run(s=>s.rollback(receipt.id));
  assert.equal(read(),28);
  assert.equal((await run(s=>s.release(rollback))).frozen,false);
});
