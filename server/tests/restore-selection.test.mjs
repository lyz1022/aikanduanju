// 单独的合成片库和原生 SQLite。确认、复核、回退、放行均重新取得离线锁。
import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync,readFileSync,statSync,unlinkSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {setup,hash} from './backup-fixture.mjs';
import {UserStore} from '../users.mjs';
import {createPlaylists} from '../playlists.mjs';
import {createTVAccounts} from '../tv-accounts.mjs';
import {createInbox} from '../inbox.mjs';
import {createTaste} from '../taste.mjs';
import {createBackups} from '../backup.mjs';
import {offlineRestore} from '../restore-preview.mjs';

const tables=['users','favorites','favorites_display','profile_avatars','history','history_display',
  'prefs','offline_seen','offline_state','subscriptions','follows','follows_display','follow_seasons',
  'playlists','playlist_items','inbox_prefs','tv_accounts','tv_history','taste_settings','taste_events',
  'transcode_settings'];
function state(db){
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
  assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
  return Object.fromEntries(tables.map(k=>[k,db.prepare('SELECT * FROM '+k+' ORDER BY 1,2').all()]));
}
async function sample(t){
  const f=setup(t),{db}=f,users=new UserStore(db);
  createPlaylists({db});createTVAccounts({db,users});createInbox({db});createTaste({db});
  users.addFavorite(7,{source:'hongguo',id:'101',title:'原收藏'});
  users.addFollow(7,{source:'hongguo',id:'102',title:'待追剧'});
  users.setPrefs(7,{avatar:12});
  users.setPrefs(7,{rate:1.25});
  db.exec(`
    UPDATE history SET pos=28,dur=90,updated_at=20 WHERE user_id=7;
    INSERT INTO history_display VALUES(7,'hongguo','101',0,'01',20);
    INSERT INTO follow_seasons VALUES(7,'hongguo','102',10,'[]');
    INSERT INTO playlists VALUES(7,'p1','收藏片单',0);
    INSERT INTO playlist_items VALUES(7,'p1','hongguo','101','原片单条目','',0,1);
    INSERT INTO inbox_prefs VALUES(7,'{"enabled":true}');
    INSERT INTO tv_accounts(id,ref,owner,name,avatar,grants,sync,enabled,salt,digest,revision)
      VALUES(8,'test-tv',7,'测试电视',2,'["hongguo"]',0,1,'fixture','fixture',1);
    INSERT INTO tv_history VALUES(8,'hongguo','102','{"pos":12}',10);
    INSERT INTO taste_settings VALUES(7,0,'{"liked":["古代"]}');
    INSERT INTO taste_events VALUES(7,'watch',10,'{"seconds":42}');
    CREATE TABLE transcode_settings(id INTEGER PRIMARY KEY CHECK(id=1),mode TEXT NOT NULL,hevc INTEGER NOT NULL);
    INSERT INTO transcode_settings VALUES(1,'inherit',0);`);
  const past=state(db),api=createBackups(f.ctx);
  let point;
  try{point=await api.run();}finally{await api.stop();}
  assert.equal(point.pending,false);
  users.removeFavorite(7,'hongguo','101');
  users.addFavorite(7,{source:'hongguo',id:'102',title:'新收藏'});
  users.setPrefs(7,{avatar:25});
  users.setPrefs(7,{rate:2});
  db.exec(`
    UPDATE history SET pos=71,ep_idx=1,updated_at=40;
    UPDATE history_display SET episode_id='02',stamp=40;
    UPDATE offline_seen SET pos=56,seen=1,at=40;
    UPDATE follows SET ep_count=2;
    UPDATE follows_display SET stamp=40;
    UPDATE follow_seasons SET checked_at=40,snapshot='[2]';
    UPDATE subscriptions SET revision='rev2',enabled=0;
    UPDATE playlists SET name='新片单';
    UPDATE playlist_items SET title='新片单条目';
    UPDATE inbox_prefs SET value='{"enabled":false}';
    UPDATE tv_history SET content='{"pos":60}',stamp=40;
    UPDATE taste_settings SET payload='{"liked":["都市"]}';
    UPDATE taste_events SET payload='{"seconds":81}',stamp=40;
    UPDATE transcode_settings SET mode='x264';`);
  f.write(f.join('config.json'),'{"theme":"current"}');
  f.write(f.join('downloads','settings.json'),'{"subdir":"shorts","current":true}');
  const live=state(db);
  f.close();
  const run=fn=>offlineRestore(f.ctx,fn);
  const plan=items=>run(s=>s.preview(point.id,{scope:'custom',items}));
  const check=(saved=[])=>{
    const current=new DatabaseSync(f.join('hongguo.db'),{readOnly:true});
    try{
      const rows=state(current);
      for(const k of tables)assert.deepEqual(rows[k],saved.includes(k)?past[k]:live[k],k);
    }finally{current.close();}
    assert.equal(readFileSync(f.join('config.json'),'utf8'),'{"theme":"current"}');
    assert.equal(JSON.parse(readFileSync(f.join('downloads','settings.json'))).current,true);
    for(const [i,r] of f.tasks.entries())assert.equal(readFileSync(path.join(r.dir,'1.mp4'),'utf8'),'video'+(i+1));
  };
  const confirm=async items=>{
    const p=await plan(items);
    assert.equal(p.scope,'custom');
    assert.equal(p.blocked,false,p.reasons?.join(''));
    const receipt=await run(s=>s.confirm({...p}));
    assert.equal(receipt.frozen,true);
    const reviewed=await run(s=>s.review(receipt.id));
    assert.equal(reviewed.phase,'applied');
    assert.equal(reviewed.frozen,true);
    assert.ok(reviewed.verification);
    return reviewed;
  };
  return {...f,point,plan,run,check,confirm};
}

test('按项恢复收藏、头像和网页进度，保留新倍速、电视记录及订阅，放行不扩大范围',async t=>{
  const f=await sample(t),index=readFileSync(f.index);
  const result=await f.confirm(['avatars','history','favorites']);
  const selected=['favorites','favorites_display','profile_avatars','history','history_display'];
  f.check(selected);
  assert.deepEqual(readFileSync(f.index),index);
  await assert.rejects(f.run(s=>s.release({...result,verification:'stale'})));
  assert.equal((await f.run(s=>s.release(result))).frozen,false);
  f.check(selected);
  assert.deepEqual(readFileSync(f.index),index);
});

test('可选数据库项目组合恢复，关注与订阅一起恢复，撤回后恢复当前全部状态',async t=>{
  const f=await sample(t);
  const applied=await f.confirm(['watchlist','playlists','preferences','notifications','transcoding',
    'recommendations','tvHistory','seen','feedback']);
  f.check(['subscriptions','follows','follows_display','follow_seasons','playlists','playlist_items','prefs',
    'inbox_prefs','transcode_settings','taste_settings','tv_history','offline_seen','taste_events']);
  const reverted=await f.run(s=>s.rollback(applied.id));
  const review=await f.run(s=>s.review(reverted.id));
  assert.equal(review.phase,'reverted');
  await assert.rejects(f.run(s=>s.release(applied)));
  assert.equal((await f.run(s=>s.release(review))).frozen,false);
  f.check();
});

test('混选收藏、缺失海报、季 NFO 和档案，更新原索引的附件标识，撤回只收回本次补件',async t=>{
  const f=await sample(t),[a,b]=f.tasks;
  const missing=[a.metadata[0].path,b.metadata[1].path,b.archiveRecord.path];
  const bytes=missing.map(p=>readFileSync(p));
  const unchanged=readFileSync(b.metadata[0].path);
  missing.forEach(p=>unlinkSync(p));
  a.title='备份之后的名称';f.save();
  const live=f.load();
  const result=await f.confirm(['posters','nfo','archives','favorites']);
  f.check(['favorites','favorites_display']);
  const now=f.load();
  assert.equal(now.tasks[0].title,a.title);
  for(const [i,record] of [now.tasks[0].metadata[0],now.tasks[1].metadata[1],now.tasks[1].archiveRecord].entries()){
    const file=missing[i],st=statSync(file);
    assert.deepEqual(readFileSync(file),bytes[i]);
    assert.equal(record.path,file);assert.equal(record.digest,hash(bytes[i]));
    assert.equal(record.ino,st.ino);assert.equal(record.dev,st.dev);
    assert.equal(record.bytes,st.size);assert.equal(record.modified,st.mtimeMs);
  }
  assert.deepEqual(readFileSync(b.metadata[0].path),unchanged);
  const back=await f.run(s=>s.rollback(result.id));
  assert.equal(back.phase,'reverted');
  assert.equal((await f.run(s=>s.release(back))).frozen,false);
  f.check();
  assert.deepEqual(f.load(),live);
  for(const file of missing)assert.equal(existsSync(file),false);
  assert.deepEqual(readFileSync(b.metadata[0].path),unchanged);
});

test('自选范围不允许空选、未知项、预览后换项或扩大范围，不能降为整库恢复',async t=>{
  const f=await sample(t),index=readFileSync(f.index);
  for(const items of [[],['users'],['favorites','unregistered'],null,'avatars']){
    await assert.rejects(f.plan(items));
  }
  const p=await f.plan(['favorites']);
  assert.equal(p.scope,'custom');
  for(const mod of [{items:['avatars']},{items:['favorites','history']},{scope:'library'},{items:[]}]){
    await assert.rejects(f.run(s=>s.confirm({...p,...mod})));
  }
  assert.equal((await f.run(s=>s.status())).frozen,false);
  f.check();
  assert.deepEqual(readFileSync(f.index),index);
});

test('手工海报不可覆盖，预览后新增手工附件也不能只恢复同批数据库',async t=>{
  const f=await sample(t),poster=f.tasks[0].metadata[0].path,index=readFileSync(f.index);
  unlinkSync(poster);
  const p=await f.plan(['posters','avatars']);
  assert.equal(p.blocked,false);
  writeFileSync(poster,'用户手工海报');
  await assert.rejects(f.run(s=>s.confirm({...p})));
  const blocked=await f.plan(['posters','avatars']);
  assert.equal(blocked.blocked,true);
  await assert.rejects(f.run(s=>s.confirm({...blocked})));
  assert.equal((await f.run(s=>s.status())).frozen,false);
  assert.equal(readFileSync(poster,'utf8'),'用户手工海报');
  assert.deepEqual(readFileSync(f.index),index);
  f.check();
});

test('版本化分季档案只补当前登记的 JSON，不改迁移标记，标记变化时拒绝恢复',async t=>{
  const {versionedArchiveName,versionedArchiveMarker}=await import('../season-archive.mjs');
  const f=setup(t),[season]=f.tasks;
  const txn='ab1250fa-c23d-42ac-b690-1d84c848226a';
  const file=path.join(season.dir,versionedArchiveName(1,txn)),marker=file+'.committed';
  const data=readFileSync(season.archiveRecord.path);
  const signature=versionedArchiveMarker(season.seriesId,1,txn);
  season.archiveRecord=f.write(file,data);
  f.write(marker,signature);f.save();
  const api=createBackups(f.ctx),point=await api.run();
  await api.stop();f.close();unlinkSync(file);
  const run=fn=>offlineRestore(f.ctx,fn),scope={scope:'custom',items:['archives']};
  writeFileSync(marker,'other');
  const blocked=await run(s=>s.preview(point.id,scope));
  assert.ok(blocked.blocked&&blocked.reasons.some(r=>r.includes('提交标记')));
  writeFileSync(marker,signature);
  const plan=await run(s=>s.preview(point.id,scope));
  assert.equal(plan.missing,1);assert(!plan.blocked);
  const result=await run(s=>s.confirm(plan));
  await run(s=>s.release(result));
  assert.deepEqual(readFileSync(file),data);
  assert.deepEqual(readFileSync(marker),signature);
});

test('在线准备仅核对清单和归属，完整性校验留在维护模式，账号变动阻止误覆盖',async t=>{
  const {createRestore}=await import('../restore-preview.mjs');
  const f=setup(t),api=createBackups(f.ctx),p=await api.run();
  const live=createRestore({...f.ctx,api:{...api,verify(){throw Error('不应在交接前逐文件核对');}}});
  const handoff=await live.prepare(p.id,{permit:row=>row.id===f.tasks[0].id});
  assert.equal(handoff.digest,p.digest);
  assert.deepEqual(handoff.choices.map(c=>c.id),[f.tasks[0].id]);
  const checkpoint=await api.checkpoint();
  await assert.rejects(live.prepare(checkpoint.id,{}),/日备/);
  f.db.exec("UPDATE users SET username='changed' WHERE id=7");
  await api.stop();f.close();
  const plan=await offlineRestore(f.ctx,s=>s.preview(p.id,{scope:'custom',items:['history']}));
  assert(plan.blocked&&plan.reasons.some(text=>text.includes('账号')));
});
