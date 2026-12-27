// 全部视频、资料和账号均为临时合成数据，仅走应用自己的回收路径。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {openDb} from '../db.mjs';
import {UserStore} from '../users.mjs';
import {createAccountAccess} from '../account-access.mjs';
import {createAccountLibrary} from '../account-library.mjs';
import {createDownloads} from '../downloads.mjs';
import {createOffline} from '../offline.mjs';
import {createSubscriptions} from '../subscriptions.mjs';
import {createAccountStorage} from '../account-storage.mjs';
const source='hongguo';
const codes=code=>e=>e.code===code&&!/私密|\.mp4|短剧目录|dl-|source|\.json/.test(e.message);
const denied=codes('PROTECTED'),busy=codes('BUSY');
async function setup(t,{bin=true,sharedOnly=false}={}){
  const root=await fs.mkdtemp(path.join(tmpdir(),'ak-clear-')),db=openDb(root),users=new UserStore(db);
  let offline,downloads,subscriptions;
  t.after(async()=>{offline?.stop();subscriptions?.stop();await downloads?.shutdown();db.close();await fs.rm(root,{recursive:true,force:true});});
  const sources={list:()=>({sources:[{id:source,name:'测试来源'}]}),get:id=>id===source?{id}:null};
  const access=createAccountAccess({db,users,sources});
  const admin=access.auth(access.login('admin','adminadmin').token);
  const add=username=>{
    access.change(admin,{action:'create',revision:access.revision(),role:'member',username,password:'demo-only-test',
      grants:['download','files','subscribe'],platforms:[source]});
    return access.auth(access.login(username,'demo-only-test').token);
  };
  const child=add('account_a'),other=add('account_b'),uid=child.id;
  const library=createAccountLibrary({db,access});await library.ready;
  const dir=path.join(root,'shorts'),state=path.join(root,'downloads');
  await fs.mkdir(state);
  await fs.writeFile(path.join(state,'settings.json'),JSON.stringify({subdir:'shorts'}));
  const tasks=[];
  const file=(series,name)=>path.join(dir,String(series),name);
  for(const seriesId of ['1','2','3']){
    await fs.mkdir(file(seriesId,''),{recursive:true});
    await fs.writeFile(file(seriesId,'season.nfo'),'手工资料');
    const episodes=[];
    for(const epId of ['a','b']){
      const name=epId+'.mp4',p=file(seriesId,name);
      await fs.writeFile(p,epId+seriesId);
      const st=await fs.lstat(p);
      episodes.push({index:episodes.length,epId,name:'已核实',number:episodes.length?149:147,
        status:'done',file:name,bytes:st.size,modified:st.mtimeMs});
    }
    tasks.push({source,seriesId,id:'dl-s'+seriesId+'-abcdef',title:'私密剧名'+seriesId,episodes,dir:file(seriesId,''),
      createdAt:1,status:'done',merged:{status:'none',file:''}});
  }
  await fs.writeFile(path.join(state,'tasks.json'),JSON.stringify({version:1,tasks}));
  downloads=createDownloads({dataDir:root,log(){}});await downloads.ready;
  const hooks={checkpoint:async()=>{}};
  offline=createOffline({db,dataDir:root,downloads,canManage:true,checkpoint:()=>hooks.checkpoint()});
  await offline.cleanupsReady;
  const catalog={detail:async(s,id)=>({source:s,id,title:'私密剧名',builtin:true,episodes:[{id:'a'},{id:'b'}],
    subscriptionComplete:true,finished:true,totalEpisodes:2})};
  subscriptions=createSubscriptions({db,catalog,downloads});
  const register=(user,id,enabled=true)=>{
    const options={enabled,autoUpdate:true,fillMissing:true,retryFailed:true,autoSeasons:true,delivery:'auto',keepEpisodes:true};
    db.prepare('INSERT INTO subscriptions VALUES(?,?,?,?,?,?,?,?,?)').run(user.id,source,id,'rev'+id+user.id,+enabled,
      JSON.stringify(options),JSON.stringify({title:'私密剧名',gapLabel:'第 148 集暂无片源',known:['a','b'],done:2}),Date.now(),1);
  };
  if(!sharedOnly)register(child,'1');
  register(child,'2',false);register(other,'2');library.unlist(other.id,source,'2');
  library.claim(admin.id,source,'3');
  users.addFollow(uid,{source,id:'4',title:'旧追剧'});
  const api=createAccountStorage({library,access,downloads,offline,subscriptions});
  const actor=user=>({uid:user.id,accounts:true,admin:user.id===admin.id,primary:user.id===admin.id,
    valid:priv=>access.can(user.id,priv?'admin':'files'),permit:s=>access.canPlatform(user.id,s),library,adult:true});
  const recycle=(user,op,b={})=>offline.recycle(op,b,actor(user));
  if(bin){
    const {volumes:[vol]}=await recycle(admin,'list');
    await recycle(admin,'settings',{volume:vol.id,revision:vol.revision,enabled:true,days:7,limitGiB:20,automatic:false});
  }
  const members=()=>api.members(access.members());
  const preview=()=>api.preview(admin,{uid});
  const clear=p=>api.clear(admin,{uid,token:p.token,confirm:true});
  return {uid,db,admin,child,other,library,access,users,downloads,offline,subscriptions,api,hooks,members,preview,clear,recycle,file};
}

test('预览只返回容量和数量，独占视频移到原成员回收区，隐藏的共用项、资料、缺集、订阅与历史受保护',async t=>{
  const f=await setup(t),{uid,admin,child,other,library,subscriptions,users,file,db}=f;
  users.putHistory(uid,{source,id:'1',pos:50,dur:100,title:'个人历史'});
  assert.deepEqual(f.members().find(r=>r.id===uid).storage,{bytes:8,sharedBytes:4});
  assert.equal(f.members().find(r=>r.id===admin.id).storage,undefined);
  const p=await f.preview(),stats={uid,bytes:8,sharedBytes:4,freeBytes:4,count:4};
  assert.deepEqual(p,{...stats,token:p.token});
  const before=structuredClone(subscriptions.list(other.id));
  assert.deepEqual(await f.clear(p),{ok:true,...stats,released:0});
  await assert.rejects(f.clear(p),busy);
  assert.equal(db.prepare('SELECT count(*) n FROM account_library WHERE uid=?').get(uid).n,0);
  assert.equal(db.prepare('SELECT visible FROM account_library WHERE uid=?').get(other.id).visible,0);
  assert.deepEqual(subscriptions.list(other.id),before);
  assert.equal(users.listHistory(uid)[0].pos,50);
  assert.equal(users.listFollows(uid)[0].id,'4');
  assert.ok(subscriptions.seasonExcluded(uid,'4'));
  assert.ok(!subscriptions.seasonExcluded(other.id,'4'));
  assert.equal(f.offline.seasonProtection(source,'1').excluded,2);
  assert.equal(f.offline.seasonProtection(source,'2').excluded,0);
  for(const s of subscriptions.list(uid)){
    assert.equal(s.delivery,'notify');assert.equal(s.enabled,s.id==='1');
    assert.equal(JSON.parse(db.prepare('SELECT state FROM subscriptions WHERE owner=? AND vod_id=?').get(uid,s.id).state).gapLabel,'第 148 集暂无片源');
    for(const k of ['autoUpdate','retryFailed','autoSeasons','fillMissing'])assert.equal(s[k],false);
  }
  assert.equal(await fs.readFile(file(1,'season.nfo'),'utf8'),'手工资料');
  for(const ep of ['a','b']){
    await assert.rejects(fs.stat(file(1,ep+'.mp4')),{code:'ENOENT'});
    for(const n of [2,3])assert.equal(await fs.readFile(file(n,ep+'.mp4'),'utf8'),ep+n);
  }
  const {items:[row]}=await f.recycle(child,'list');
  assert.equal(row.count,2);
  for(const actor of [admin,other]){
    assert.deepEqual((await f.recycle(actor,'list')).items,[]);
    for(const kind of ['restore','review','purge'])await assert.rejects(f.recycle(actor,'preview',{kind,ids:[row.id]}),denied);
  }
  for(const kind of ['review','purge'])await assert.rejects(f.recycle(child,'preview',{kind,ids:[row.id]}),denied);
  const restore=await f.recycle(child,'preview',{kind:'restore',ids:[row.id]});
  await assert.rejects(f.recycle(other,'apply',{token:restore.token}),denied);
  await f.recycle(child,'apply',{token:restore.token});
  assert.equal(await fs.readFile(file(1,'a.mp4'),'utf8'),'a1');
  assert.ok(library.owns(uid,source,'1'));
  assert.ok(!library.owns(admin.id,source,'1'));
  assert.ok(!subscriptions.list(uid).find(s=>s.id==='1').autoSeasons);
});

test('只有共用副本时只释放个人引用，无回收区也不改视频和全局排除',async t=>{
  const f=await setup(t,{sharedOnly:true,bin:false});
  const p=await f.preview();
  assert.equal(p.freeBytes,0);assert.equal(p.sharedBytes,4);
  await f.clear(p);
  assert.equal(f.offline.seasonProtection(source,'2').excluded,0);
  assert.equal(await fs.readFile(f.file(2,'a.mp4'),'utf8'),'a2');
  assert.equal(f.members().find(r=>r.id===f.uid).storage.bytes,0);
});

test('未启用回收区不得退回永久删除，禁用本人、非主管理员及额外字段',async t=>{
  const f=await setup(t,{bin:false});
  await assert.rejects(f.preview(),denied);
  await assert.rejects(f.api.preview(f.admin,{uid:f.admin.id}),denied);
  await assert.rejects(f.api.preview(f.other,{uid:f.uid}),denied);
  await assert.rejects(f.api.preview(f.admin,{uid:f.uid,override:true}),codes('BAD_INPUT'));
  assert.equal(await fs.readFile(f.file(1,'a.mp4'),'utf8'),'a1');
  assert.ok(f.subscriptions.list(f.uid).some(s=>s.autoUpdate));
});

test('清理凭据绑定主管理员会话和目标成员。订阅更新、其他成员加入、原片变更时旧确认不可执行',async t=>{
  const f=await setup(t),{uid,admin,child,other,api,library,db}=f;
  const p=await f.preview(),ask={uid,token:p.token,confirm:true};
  await assert.rejects(api.clear(child,ask),denied);
  await assert.rejects(api.clear(admin,{...ask,uid:other.id}),busy);
  const second=f.access.auth(f.access.login('admin','adminadmin').token);
  await assert.rejects(api.clear(second,ask),busy);
  await assert.rejects(api.clear(admin,{...ask,confirm:1}),codes('BAD_INPUT'));
  await assert.rejects(api.clear(admin,{...ask,extra:true}),codes('BAD_INPUT'));
  db.prepare('UPDATE subscriptions SET revision=? WHERE owner=?').run('other-revision',uid);
  await assert.rejects(f.clear(p),busy);
  const changed=await f.preview();
  await fs.appendFile(f.file(1,'a.mp4'),'new');
  await assert.rejects(f.clear(changed),busy);
  assert.equal(await fs.readFile(f.file(1,'a.mp4'),'utf8'),'a1new');
  assert.equal(await fs.readFile(f.file(1,'b.mp4'),'utf8'),'b1');
  const s=await fs.stat(f.file(1,'a.mp4'));
  assert.equal(s.size,5);
  await assert.rejects(f.preview(),denied);
  assert.ok(library.owns(uid,source,'1'));
  assert.equal((await f.recycle(child,'list')).items.length,0);
});

test('重新确认前和写入检查点期间的共享、订阅、并发、播放与保护检查不留绕过路径',async t=>{
  const f=await setup(t),{uid,library,other,offline,downloads}=f;
  const p=await f.preview();
  library.claim(other.id,source,'1');
  await assert.rejects(f.clear(p),busy);
  library.unlist(other.id,source,'1');
  const shared=await f.preview();
  assert.equal(shared.freeBytes,0);
  f.db.prepare('DELETE FROM account_library WHERE uid=? AND series=?').run(other.id,'1');
  await offline.action(uid,'protect',{source,seriesId:'1',keep:true});
  await assert.rejects(f.preview(),denied);
  await offline.action(uid,'protect',{source,seriesId:'1',keep:false});
  const lock=downloads.withOfflineLock;
  downloads.withOfflineLock=async()=>{throw Error('私密剧名 正在播放');};
  await assert.rejects(f.preview(),busy);
  downloads.withOfflineLock=lock;
  const pending=await f.preview();
  let entered=false;
  f.hooks.checkpoint=async()=>{
    entered=true;
    assert.throws(()=>library.claim(other.id,source,'1'),busy);
    await assert.rejects(f.subscriptions.save(uid,{source,id:'1',enabled:true}),busy);
    await assert.rejects(f.subscriptions.save(other.id,{source,id:'1',enabled:true}),busy);
    assert.ok(f.subscriptions.seasonExcluded(uid,'4'));
    throw Error('私密剧名 检查点不可用');
  };
  await assert.rejects(f.clear(pending),busy);
  assert.ok(entered);
  assert.ok(!f.subscriptions.seasonExcluded(uid,'4'));
  assert.ok(library.owns(uid,source,'1'));
  assert.ok(f.subscriptions.list(uid).some(s=>s.autoUpdate));
  assert.equal(await fs.readFile(f.file(1,'a.mp4'),'utf8'),'a1');
});

test('回收区旧归属只交主管理员。本人恢复时核对第三方接管，过期凭据不覆盖其他副本',async t=>{
  const f=await setup(t),{admin,child,other,offline,library}=f;
  const move=await offline.action(0,'preview',{groups:[{source,seriesId:'3',ids:['a']}]});
  await offline.action(0,'confirm',{token:move.token});
  const {items:[legacy]}=await f.recycle(admin,'list');
  assert.equal(legacy.seriesId,'3');
  assert.deepEqual((await f.recycle(child,'list')).items,[]);
  const p=await f.preview();await f.clear(p);
  const {items:[mine]}=await f.recycle(child,'list');
  const restore=await f.recycle(child,'preview',{kind:'restore',ids:[mine.id]});
  library.claim(other.id,source,'1');
  await assert.rejects(f.recycle(child,'apply',{token:restore.token}),denied);
  await assert.rejects(f.recycle(child,'preview',{kind:'restore',ids:[mine.id]}),denied);
  await assert.rejects(fs.stat(f.file(1,'a.mp4')),{code:'ENOENT'});
  assert.equal((await f.recycle(child,'list')).items[0].state,'stored');
  assert.ok(!library.owns(child.id,source,'1'));
});

test('HTTP 成员私有样片走真实下载、预览、回收、恢复和播放。主管理员不获标题，永久清理不可伪造',async t=>{
  const {setup}=await import('./release24-acl-fixture.mjs');
  const a=await setup({accounts:true});t.after(a.close);await a.family.library.ready;
  const {admin,trusted,member}=a.actors,{req,downloads}=a,uid=trusted.id;
  const id='1000000105';
  const pending=await req(trusted,'downloads',{source,id,mode:'selection',episodeIds:['ep'+id],merge:false});
  assert.equal(pending.status,201);
  const current=()=>downloads.shelfTasks().find(t=>t.id===pending.data.id);
  for(let n=0;n<400&&current()?.status!=='done';n++)await new Promise(r=>setTimeout(r,30));
  assert.equal(current()?.status,'done');
  const link='downloads/'+pending.data.id+'/episodes/0';
  const stream=actor=>req(actor,link,undefined,{range:'bytes=0-127'});
  const before=await stream(trusted);
  assert.equal(before.status,206);
  const summary=await req(admin,'accounts');
  assert.equal(summary.data.members.find(r=>r.id===uid).storage.bytes,current().episodes[0].bytes);
  assert.equal((await req(trusted,'accounts/storage/preview',{uid})).status,403);
  const {volumes:[v]}=(await req(admin,'recycle')).data;
  const settings={volume:v.id,revision:v.revision,enabled:true,automatic:false,days:7,limitGiB:20};
  assert.equal((await req(trusted,'recycle/settings',settings)).status,403);
  assert.equal((await req(admin,'recycle/settings',settings)).status,200);
  const p=await req(admin,'accounts/storage/preview',{uid});
  assert.equal(p.status,200,p.data.message);
  assert.equal(p.data.count,1);
  const clear=await req(admin,'accounts/storage/clear',{uid,token:p.data.token,confirm:true});
  assert.equal(clear.status,200,clear.text);
  assert.equal(clear.data.released,0);
  assert.equal((await stream(trusted)).status,403);
  const managerBin=await req(admin,'recycle');
  assert.deepEqual(managerBin.data.items,[]);
  for(const result of [summary,p,clear,managerBin]){
    for(const secret of [id,pending.data.id,'未授权样片',a.root])assert.ok(!result.text.includes(secret));
  }
  assert.equal((await req(member,'recycle')).status,403);
  const bin=await req(trusted,'recycle');
  assert.equal(bin.status,200);
  const ids=bin.data.items.map(row=>row.id);
  assert.equal(ids.length,1);
  for(const kind of ['purge','review'])assert.equal((await req(trusted,'recycle/preview',{kind,ids})).status,403);
  assert.equal((await req(admin,'recycle/preview',{kind:'restore',ids})).status,403);
  const valid=await req(trusted,'recycle/preview',{kind:'restore',ids});
  assert.equal(valid.status,200);
  const replay=await req(trusted,'recycle/apply',{token:valid.data.token,kind:'purge',permanent:true});
  assert.equal(replay.status,403);
  assert.equal((await req(trusted,'recycle/apply',{token:valid.data.token,permanent:true})).status,403);
  assert.equal((await stream(trusted)).status,403);
  assert.equal((await req(trusted,'recycle/apply',{token:valid.data.token,permanent:false})).status,200);
  assert.deepEqual((await stream(trusted)).bytes,before.bytes);
  assert.equal((await stream(admin)).status,403);
});

test('原订阅资料异常在接触文件前停止，禁用或切换登录身份后不能沿用旧预览',async t=>{
  const f=await setup(t);
  const p=await f.preview();
  f.db.prepare("UPDATE subscriptions SET state='[]' WHERE owner=? AND vod_id='1'").run(f.uid);
  await assert.rejects(f.clear(p),denied);
  assert.equal(await fs.readFile(f.file(1,'a.mp4'),'utf8'),'a1');
  assert.deepEqual((await f.recycle(f.child,'list')).items,[]);
  const next=await f.preview();
  f.users.logout(f.admin.token);
  await assert.rejects(f.clear(next),denied);
  assert.equal(await fs.readFile(f.file(1,'b.mp4'),'utf8'),'b1');
});
