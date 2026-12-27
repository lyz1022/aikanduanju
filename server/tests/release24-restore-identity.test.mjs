// R11 真实 SQLite、非空家庭角色与电视权限、手工编辑回执，以及完全独立的恢复目录。
import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {mkdtemp,mkdir,readFile,rm} from 'node:fs/promises';
import {createTVAccounts} from '../tv-accounts.mjs';
import {tvProgress} from '../tv-progress.mjs';
import {UserStore} from '../users.mjs';
import {createFamily} from '../permissions.mjs';
import {createBackups} from '../backup.mjs';
import {createRestore,offlineRestore} from '../restore-preview.mjs';
import {setup} from './backup-fixture.mjs';
import {fixture,image} from './field-editor-fixture.mjs';

const sources={get:()=>({}),list:()=>({sources:[{id:'hongguo',name:'红果'},{id:'haokan',name:'好看'}]})};
async function register(db,family,uid){
  const users=new UserStore(db),token=users.issueToken(uid),user=users.auth(token);
  const tv=createTVAccounts({db,users,family,sources});
  const info=await tv.change(user,{action:'create',name:'客厅',avatar:7,platforms:['hongguo','haokan'],pin:'042819',sync:false});
  const id=info.items[0].id;
  const tvToken=await tv.login({id,pin:'042819'}),actor=tv.authenticate(tvToken);
  const progress=tvProgress({db,users});
  const series={source:'hongguo',id:'901',episodeId:'90101'};
  function watch(pos){
    const session=progress.start(actor,series);
    assert.deepEqual(progress.accept(actor,'history',{...series,play:{...session,active:true,seq:1},pos,dur:150,watchedMs:15000},
      {title:'客厅演练',name:'第 1 集',index:0,local:true}),{ok:true});
  }
  watch(30);assert.equal(progress.history(actor)[0].pos,30);
  return {users,user,token,tv,actor,id,tvToken,watch};
}
const tableNames=['tv_accounts','tv_logins','tv_history','tv_sessions'];
function snapshot(db){
  return Object.fromEntries(tableNames.map(name=>[name,db.prepare('SELECT * FROM '+name).all()]));
}

for(const action of ['disable','pin','logout','permissions']){
  test('C05.2 R11 电视权限变化阻断整库回退，保留已变更设置 · '+action,async t=>{
    const f=setup(t),u=await register(f.db,null,7);
    const api=createBackups(f.ctx),tools=createRestore({...f.ctx,api,sources});
    try{
      const point=await api.run();
      assert.equal((await tools.preview(point.id)).blocked,false);
      if(action==='logout')u.tv.logout(u.tvToken);
      else if(action==='permissions')await u.tv.change(u.user,{action:'update',id:u.id,name:'客厅',avatar:7,platforms:['hongguo']});
      else await u.tv.change(u.user,{action,id:u.id,pin:'718254'});
      const before=snapshot(f.db);
      const plan=await tools.preview(point.id);
      assert.equal(plan.blocked,true);
      assert.match(plan.reasons.join(' '),/身份|权限/);
      assert.deepEqual(snapshot(f.db),before);
      if(action==='permissions')assert.deepEqual(u.tv.authenticate(u.tvToken).platforms,['hongguo']);
      else assert.throws(()=>u.tv.authenticate(u.tvToken));
      const report=JSON.stringify(plan);
      assert(!report.includes(u.tvToken)&&!report.includes(u.token)&&!report.includes('042819'));
    }finally{await api.stop();}
  });
}

test('C05.2 R11 无电视表旧备份与空表互容，已有新电视账号时必须阻止覆盖',async t=>{
  const f=setup(t),users=new UserStore(f.db);
  const owner=users.auth(users.issueToken(7));
  const api=createBackups(f.ctx),tools=createRestore({...f.ctx,api,sources});
  try{
    const point=await api.run();
    const tv=createTVAccounts({db:f.db,users,sources});
    assert.equal((await tools.preview(point.id)).blocked,false);
    await tv.change(owner,{action:'create',name:'新电视',avatar:0,platforms:['hongguo'],pin:'000006'});
    const plan=await tools.preview(point.id);
    assert.equal(plan.blocked,true);assert.match(plan.reasons.join(' '),/权限/);
    assert.equal(tv.owner(owner).items.length,1);
  }finally{await api.stop();}
});

test('C05.3 R11 历史及播放会话独立恢复，未更改的电视授权仍有效，之后可撤回',async t=>{
  const f=setup(t),u=await register(f.db,null,7);
  const api=createBackups(f.ctx),tools=createRestore({...f.ctx,api,sources});
  const before=snapshot(f.db);
  const point=await api.run();
  u.watch(78);
  const after=snapshot(f.db);
  assert.notDeepEqual(before.tv_history,after.tv_history);
  assert.notDeepEqual(before.tv_sessions,after.tv_sessions);
  assert.deepEqual(before.tv_accounts,after.tv_accounts);
  assert.deepEqual(before.tv_logins,after.tv_logins);
  const preview=await tools.preview(point.id);assert.equal(preview.blocked,false);
  await api.stop();f.close();
  const run=fn=>offlineRestore(f.ctx,fn);
  const restore=await run(tools=>tools.preview(point.id));
  const result=await run(tools=>tools.confirm(restore));
  function verify(expected){
    const db=new DatabaseSync(f.join('hongguo.db'),{readOnly:true});
    try{assert.deepEqual(snapshot(db),expected);}finally{db.close();}
  }
  verify(before);
  const rollback=await run(tools=>tools.rollback(result.id));
  verify(after);await run(tools=>tools.release(rollback));
});

test('C05.2 R11 切换家庭角色及关闭家庭模式后，不能回退已撤销的权限',async t=>{
  const f=setup(t),users=new UserStore(f.db),owner=users.auth(users.issueToken(7));
  const second=users.register('policy_member','synthetic').user.id;
  const family=createFamily({db:f.db,users,downloads:{shelfTasks:()=>f.tasks},sources});
  family.change(owner,{action:'enable'},true);
  const before={action:'role',uid:second,role:'member',grants:['files']};
  family.change(owner,before);
  const api=createBackups(f.ctx),tools=createRestore({...f.ctx,api,sources});
  try{
    const point=await api.run();
    family.change(owner,{action:'role',uid:second,role:'guest'});
    assert.equal((await tools.preview(point.id)).blocked,true);
    assert.equal(family.can(second,'files'),false);
    family.change(owner,{action:'disable'},true);
    assert.equal((await tools.preview(point.id)).blocked,true);
    assert.equal(family.enabled(),false);
  }finally{await api.stop();}
});

test('C04.2 C05.1 R11 空库恢复非空电视账号、会话、进度和两季编辑锁、海报、NFO、分季档案及回执',async t=>{
  const f=await fixture({seasons:2}),extra=await mkdtemp(path.join(tmpdir(),'aikan24-points-'));
  const target=path.join(extra,'empty'),backupDir=path.join(extra,'daily');
  await mkdir(target);await mkdir(backupDir);
  const ctx={db:f.db,dataDir:f.root,backupDir,sources,version:'2.4.0',snapshot:fn=>f.downloads.backupWindow(fn)};
  const api=createBackups(ctx),tools=createRestore({...ctx,api});
  t.after(async()=>{await api.stop();await f.clean();await rm(extra,{recursive:true,force:true});});
  const uid=new UserStore(f.db).register('restore_account','synthetic').user.id;
  const auth=await register(f.db,null,uid);
  const series=await f.change({title:{value:'已编辑的整剧'}},'series');
  const local=await f.change({desc:{value:'锁定本季简介'},actors:{value:['甲','乙']},poster:{value:image('yellow').toString('base64')}});
  const before=snapshot(f.db),catalog=f.downloads.offlineTasks();
  const point=await api.run();
  const {manifest}=await api.verify(point.id);
  for(const table of tableNames)assert.equal(manifest.audit.tables[table].n,1);
  const result=await tools.rehearse(point.id,target);
  assert.equal(result.matches,true);assert.equal(result.frozen,true);assert.equal(result.archives,2);
  const db=new DatabaseSync(path.join(target,'hongguo.db'),{readOnly:true});
  try{
    assert.deepEqual(snapshot(db),before);
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
  }finally{db.close();}
  const report=JSON.stringify([result,point,manifest.audit]);
  assert(!report.includes(auth.tvToken)&&!report.includes(auth.token)&&!report.includes('042819'));
  const restored=JSON.parse(await readFile(path.join(target,'downloads','tasks.json'),'utf8')).tasks;
  assert.equal(restored.length,catalog.length);
  for(const owner of catalog){
    const row=restored.find(t=>t.id===owner.id);
    assert.deepEqual(row.editor,owner.editor);
    assert.equal(row.editor.series.title.receipt,series.receipt);
    if(row.library.season===1){
      assert.equal(row.editor.season.desc.value,'锁定本季简介');
      assert.equal(row.editor.season.desc.locked,true);
      assert.equal(row.editor.season.poster.receipt,local.receipt);
    }
    const saved=path.join(target,path.relative(f.root,row.archiveRecord.path));
    assert.deepEqual(JSON.parse(await readFile(saved,'utf8')).editor,row.editor);
    for(const ref of [owner.archiveRecord,...(owner.metadata||[])]){
      assert.deepEqual(await readFile(path.join(target,path.relative(f.root,ref.path))),await readFile(ref.path));
    }
    await assert.rejects(readFile(path.join(target,path.relative(f.root,owner.dir),owner.episodes[0].file)),{code:'ENOENT'});
  }
});
