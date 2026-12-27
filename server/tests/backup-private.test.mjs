// 仅合成片库和独立回环 HTTP。日备面板是站点管理入口，剧名仍属于个人片库。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,readdirSync,unlinkSync} from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {randomUUID} from 'node:crypto';
import {setup} from './backup-fixture.mjs';
import {UserStore} from '../users.mjs';
import {createAccountAccess} from '../account-access.mjs';
import {createFamily} from '../permissions.mjs';
import {createBackups} from '../backup.mjs';
import {createRestore,offlineRestore} from '../restore-preview.mjs';
import {createServer} from '../http.mjs';
import {createViewing} from '../viewing.mjs';
import {createChildRequests} from '../child-requests.mjs';

async function sample(t,beforePoint){
  const f=setup(t),db=f.db,users=new UserStore(db),memberId=7;
  const sources={get:id=>({id,name:'红果'}),list:()=>({sources:[{id:'hongguo',name:'红果'}]})};
  const access=createAccountAccess({db,users,sources});
  const admin=access.auth(users.issueToken(access.primaryId()));
  access.change(admin,{action:'update',uid:memberId,revision:access.revision(),grants:['download'],platforms:['hongguo']});
  const user=access.auth(users.issueToken(memberId));
  const [mine,other]=f.tasks;
  mine.library.seriesName='本人的节目';
  other.library.seriesName='成员独占的节目';
  // 先导入原有的一季，再模拟成员自行下载另一季。二者在同一来源，不能只按平台判断。
  const downloads={shelfTasks:()=>[mine]};
  const family=createFamily({db,users,downloads,sources,access});
  await family.library.ready;
  downloads.shelfTasks=()=>f.tasks;
  family.claimLocal(memberId,other.source,other.seriesId);
  f.save();
  const backups=createBackups(f.ctx);
  const restore=createRestore({...f.ctx,api:backups,sources});
  let after;
  const envelope={preview:async(...args)=>{
    const value=await restore.preview(...args);
    if(after){const fn=after;after=null;fn();}
    return value;
  }};
  const server=createServer({webDir:f.root,token:'fixture',users,access,downloads,sources,family,backups,restore:envelope});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  async function stop(){
    if(server.listening){server.closeAllConnections();await new Promise(r=>server.close(r));}
    await backups.stop();
  }
  t.after(stop);
  const endpoint='http://127.0.0.1:'+server.address().port+'/api/';
  const post=async(route,body,actor=admin)=>{
    const response=await fetch(endpoint+route,{method:'POST',redirect:'error',headers:{
      'content-type':'application/json','x-auth-token':actor.token},body:JSON.stringify(body)});
    return {status:response.status,value:await response.json()};
  };
  beforePoint?.({...f,access,family,admin,memberId});
  const point=await backups.run();
  const preview=(taskId,actor)=>post('backups/preview',{id:point.id,taskId,adult:true},actor);
  const claim=()=>family.claimLocal(admin.id,other.source,other.seriesId);
  const leave=()=>family.library.unlist(admin.id,other.source,other.seriesId);
  const options={...f.ctx,db:undefined};
  return {...f,admin,user,mine,other,claim,leave,point,post,preview,memberId,users,access,family,
    after:fn=>{after=fn;},async offline(){await stop();f.close();return fn=>offlineRestore(options,fn);}};
}
function noPrivate(result,other){
  const text=JSON.stringify(result);
  assert(!text.includes(other.id)&&!text.includes(other.library.seriesName),'不能返回成员私有节目或关联任务');
}

test('R07 备份预览只列本人仍持有的季，加入同一季后可见，移出后不可见',async t=>{
  const f=await sample(t);
  const original=await f.preview();
  assert.equal(original.status,200);noPrivate(original.value,f.other);
  assert.deepEqual(original.value.choices.map(i=>i.id),[f.mine.id]);
  assert.equal((await f.preview(f.mine.id)).status,200);
  f.claim();
  assert.deepEqual((await f.preview()).value.choices.map(i=>i.id),[f.mine.id,f.other.id]);
  const shared=await f.preview(f.other.id);
  assert.equal(shared.status,200);assert.equal(shared.value.blocked,false);
  f.leave();
  noPrivate((await f.preview()).value,f.other);
  const removed=await f.preview(f.other.id);assert.equal(removed.status,403);noPrivate(removed.value,f.other);
});
test('R07 旧任务号、成年显示或成员登录不能读取私有分季预览',async t=>{
  const f=await sample(t);
  assert.equal((await f.preview(f.mine.id,f.user)).status,403);
  const other=await f.preview(f.other.id);assert.equal(other.status,403);noPrivate(other.value,f.other);
});
test('R07 备份保留旧季但当前任务已移除，不能再显示旧标题',async t=>{
  const f=await sample(t);
  f.claim();f.save([f.mine]);
  noPrivate((await f.preview()).value,f.other);
  const stale=await f.preview(f.other.id);assert.equal(stale.status,403);noPrivate(stale.value,f.other);
});
test('R07 清空最后一集但保留历史任务和订阅归属时，不再显示旧季',async t=>{
  const f=await sample(t);
  f.claim();
  unlinkSync(path.join(f.other.dir,f.other.episodes[0].file));
  Object.assign(f.other.episodes[0],{status:'missing',file:'',bytes:0});
  f.save();
  noPrivate((await f.preview()).value,f.other);
  const stale=await f.preview(f.other.id);assert.equal(stale.status,403);noPrivate(stale.value,f.other);
});
test('R07 本季剩余合并片或由补集任务持有，仍可选择旧档案，其他季不能冒领',async t=>{
  const f=await sample(t);
  f.claim();
  const original=f.other.episodes[0];
  const combined={...f.other,id:'dl-merge-000103',mergeOnly:true,episodes:[],metadata:[],archiveRecord:null,
    merged:{status:'done',bytes:original.bytes,file:original.file}};
  f.other.episodes=[{...original,file:'',inMerged:true}];
  f.save([...f.tasks,combined]);
  assert((await f.preview()).value.choices.some(c=>c.id===f.other.id));
  f.save([...f.tasks,{...combined,library:{...combined.library,season:3}}]);
  noPrivate((await f.preview()).value,f.other);
});
test('R07 核对期间移出片库或退出原会话，响应发出前仍要重新检查',async t=>{
  const f=await sample(t);
  f.claim();f.after(f.leave);
  const stale=await f.preview(f.other.id);assert.equal(stale.status,403);noPrivate(stale.value,f.other);
  f.claim();f.after(f.leave);
  const list=await f.preview();assert([200,403].includes(list.status));noPrivate(list.value,f.other);
  f.claim();f.after(()=>f.users.logout(f.admin.token));
  const ended=await f.preview(f.other.id);assert([401,403].includes(ended.status));noPrivate(ended.value,f.other);
});
for(const area of ['观看限额','片库归属','片库隐藏']){
  test('R11 整库恢复遇到'+area+'变更阻止回退，无关单季资料仍可独立恢复',async t=>{
    const f=await sample(t);
    assert.equal((await f.preview()).value.blocked,false);
    if(area==='观看限额'){
      const changed=await f.post('accounts/viewing',{uid:f.memberId,revision:0,minutes:20,start:420,end:1180});
      assert.equal(changed.status,200);
    }else{
      f.claim();
      if(area==='片库隐藏')f.leave();
    }
    const current=f.db.prepare('SELECT * FROM account_library ORDER BY uid,source,series').all();
    const limits=f.db.prepare('SELECT * FROM viewing_policy').all();
    const plan=await f.preview();
    assert.equal(plan.status,200);assert.equal(plan.value.blocked,true);
    assert(plan.value.reasons.some(s=>/权限|归属|观看/.test(s)));
    assert.equal((await f.preview(f.mine.id)).value.blocked,false);
    const run=await f.offline();
    const table=await run(tools=>tools.preview(f.point.id));
    assert.equal(table.blocked,true);
    await assert.rejects(run(tools=>tools.confirm(table)),{code:'PROTECTED'});
    const art=f.mine.metadata[0].path,bytes=readFileSync(art);
    const media=path.join(f.mine.dir,f.mine.episodes[0].file),video=readFileSync(media);
    unlinkSync(art);
    const seasonal=await run(tools=>tools.preview(f.point.id,{taskId:f.mine.id}));
    assert.equal(seasonal.blocked,false);assert.equal(seasonal.missing,1);
    const receipt=await run(tools=>tools.confirm(seasonal));
    assert.equal(receipt.frozen,true);
    assert.deepEqual(readFileSync(art),bytes);assert.deepEqual(readFileSync(media),video);
    const db=new DatabaseSync(f.join('hongguo.db'),{readOnly:true});
    try{
      assert.deepEqual(db.prepare('SELECT * FROM account_library ORDER BY uid,source,series').all(),current);
      assert.deepEqual(db.prepare('SELECT * FROM viewing_policy').all(),limits);
    }finally{db.close();}
  });
}

// 通过真实计时模块生成时间段和剧目明细，恢复后同时核对计时判定和实际落盘值。
function play(f,steps=80){
  const viewing=createViewing(f);
  for(let seq=1;seq<=steps;seq++){
    f.advance(15000);
    viewing.pulse({uid:f.memberId,login:'local-sample'},{session:'watch',seq,elapsedMs:seq*15000,
      source:'hongguo',id:'102',title:'合成测试剧',active:true});
  }
  return viewing.status(f.memberId);
}
function usage(db){
  return {
    days:db.prepare('SELECT * FROM viewing_days ORDER BY uid,day').all(),
    titles:db.prepare('SELECT * FROM viewing_titles ORDER BY uid,day,source,series').all(),
  };
}
function limit(f){
  createViewing(f).configure(f.admin.id,{uid:f.memberId,revision:0,minutes:20,start:null,end:null});
}
function readCurrent(f,check){
  const db=new DatabaseSync(f.join('hongguo.db'),{readOnly:true});
  try{check(db);}finally{db.close();}
}
test('R07 R11 只发生正常观看，当前用时与逐剧明细不应单独产生可回退变更',async t=>{
  const f=await sample(t,limit);
  assert.equal(play(f).allowed,false);
  const result=await f.preview();
  assert.equal(result.status,200);assert.equal(result.value.blocked,false);
  assert.equal(result.value.changed,0);
});
for(const limited of [true,false]){
  test('R07 R11 整库恢复和撤回均保留当前统计与额度 · '+(limited?'今日 20 分钟用完':'不限时'),async t=>{
    const f=await sample(t,limited?limit:undefined);
    const before=play(f);
    assert.equal(before.remainingMs,limited?0:null);assert.equal(before.allowed,!limited);
    const stats=usage(f.db);
    assert.equal(stats.days[0].ms,1200000);assert.equal(stats.titles[0].ms,1200000);
    f.db.exec('UPDATE history SET updated_at=42');
    const run=await f.offline();
    const plan=await run(tools=>tools.preview(f.point.id));
    assert.equal(plan.blocked,false);assert.equal(plan.changed,1);
    const result=await run(tools=>tools.confirm(plan));
    const inspect=(expected)=>readCurrent(f,db=>{
      assert.equal(db.prepare('SELECT updated_at FROM history').get().updated_at,expected);
      const viewing=createViewing({db,now:f.now});
      const after=viewing.status(f.memberId);
      assert.equal(after.remainingMs,before.remainingMs);assert.equal(after.allowed,before.allowed);
      if(limited)assert.throws(()=>viewing.enforce(f.memberId),{code:'PROTECTED'});
      assert.deepEqual(usage(db),stats);
    });
    inspect(1);
    const reverted=await run(tools=>tools.rollback(result.id));
    assert.equal(reverted.phase,'reverted');inspect(42);
    await run(tools=>tools.release(reverted));
  });
}
test('R07 R11 儿童撤回、家长拒绝及新提交申请不会被旧待核列表替换',async t=>{
  let uid,requests,ids;
  const f=await sample(t,ctx=>{
    const {admin,access}=ctx;
    uid=access.change(admin,{revision:access.revision(),action:'create',username:'child_sample',
      password:randomUUID(),role:'child',platforms:['hongguo']}).uid;
    requests=createChildRequests(ctx);
    for(const season of [1,2])requests.list(uid,{action:'ask',title:'合成剧',season});
    ids=requests.list(uid).items.map(r=>r.id);
  });
  requests.list(uid,{action:'withdraw',id:ids[0]});
  requests.review(f.admin,{action:'reject',id:ids[1],uid,revision:f.access.revision()});
  requests.list(uid,{action:'ask',title:'合成剧',season:3});
  const state=db=>db.prepare('SELECT season,state,acknowledged FROM child_view_requests ORDER BY season').all();
  const expected=state(f.db);
  assert.deepEqual(expected.map(r=>r.state),['rejected','withdrawn','pending']);
  f.db.exec('UPDATE history SET updated_at=42');
  const run=await f.offline();
  const plan=await run(tools=>tools.preview(f.point.id));
  assert.equal(plan.blocked,false);
  const result=await run(tools=>tools.confirm(plan));
  await run(tools=>tools.release(result));
  readCurrent(f,db=>assert.deepEqual(state(db),expected));
});
for(const side of ['当前库','恢复点']){
  test('R11 '+side+'缺少观看统计配对表，整库保护，单季资料预览不受影响',async t=>{
    const drop=f=>f.db.exec('DROP TABLE viewing_titles');
    const f=await sample(t,side==='恢复点'?drop:null);
    createViewing(f);
    play(f,2);
    if(side==='当前库')drop(f);
    const plan=await f.preview();
    assert.equal(plan.status,200);assert.equal(plan.value.blocked,true);
    assert.match(plan.value.reasons.join(''),/观看/);
    const single=await f.preview(f.mine.id);assert.equal(single.status,200);assert.equal(single.value.blocked,false);
    const run=await f.offline();
    const full=await run(tools=>tools.preview(f.point.id));
    assert.equal(full.blocked,true);
    await assert.rejects(run(tools=>tools.confirm(full)),{code:'PROTECTED'});
    const singleOffline=await run(tools=>tools.preview(f.point.id,{taskId:f.mine.id}));
    assert.equal(singleOffline.blocked,false);
  });
}
test('R11 早期 2.4 未建统计和申请表，分季可预览，整库只在候选库补结构并保留当前统计',async t=>{
  const f=await sample(t,ctx=>ctx.db.exec('DROP TABLE viewing_titles; DROP TABLE viewing_days; DROP TABLE viewing_policy; DROP TRIGGER child_request_role; DROP TABLE child_view_requests'));
  createChildRequests(f);play(f,3);
  const stats=usage(f.db);
  const single=await f.preview(f.mine.id);
  assert.equal(single.status,200);assert.equal(single.value.blocked,false);
  f.db.exec('UPDATE history SET updated_at=42');
  const run=await f.offline();
  const plan=await run(tools=>tools.preview(f.point.id));
  assert.equal(plan.blocked,false);
  const result=await run(tools=>tools.confirm(plan));
  await run(tools=>tools.release(result));
  readCurrent(f,db=>{
    assert.deepEqual(usage(db),stats);
    assert.equal(db.prepare('SELECT count(*) n FROM child_view_requests').get().n,0);
    assert.equal(db.prepare('SELECT updated_at FROM history').get().updated_at,1);
  });
});
test('R11 当前儿童申请表缺失禁止回退，仍可单独预览季资料',async t=>{
  const f=await sample(t);
  f.db.exec('DROP TRIGGER child_request_role; DROP TABLE child_view_requests');
  const result=await f.preview();
  assert.equal(result.status,200);assert.equal(result.value.blocked,true);
  assert.match(result.value.reasons.join(''),/儿童申请/);
  assert.equal((await f.preview(f.mine.id)).value.blocked,false);
});
test('R11 当前统计表结构与恢复候选不兼容时，停止发布且无未提交数据库副本',async t=>{
  const f=await sample(t);
  play(f,1);
  f.db.exec('ALTER TABLE viewing_days ADD COLUMN future INTEGER; UPDATE history SET updated_at=42');
  const stats=usage(f.db),run=await f.offline();
  const plan=await run(tools=>tools.preview(f.point.id));
  await assert.rejects(run(tools=>tools.confirm(plan)),{code:'PROTECTED'});
  assert.deepEqual(readdirSync(f.dataDir).filter(s=>s.startsWith('.aikan-restore-')),[]);
  readCurrent(f,db=>{
    assert.deepEqual(usage(db),stats);
    assert.equal(db.prepare('SELECT updated_at FROM history').get().updated_at,42);
  });
});
