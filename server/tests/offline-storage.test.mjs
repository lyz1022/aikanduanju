// 空间核验只使用临时片库和回环 HTTP。未看季保留不可读的合成目录，防止回归到扫描全库。
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {openDb} from '../db.mjs';
import {createDownloads} from '../downloads.mjs';
import {createOffline} from '../offline.mjs';
import {createTVAccounts} from '../tv-accounts.mjs';
import {setup,source} from './release24-acl-fixture.mjs';

const seen=(db,uid,id,ep,flag=true)=>db.prepare('INSERT OR REPLACE INTO offline_seen VALUES(?,?,?,?,?,?)')
  .run(uid,JSON.stringify([source,id,ep]),Number(flag),Date.now(),0,0);

async function library(t,{bulk=false,merged=false}={}){
  const dataDir=await fs.mkdtemp(path.join(tmpdir(),'aikan-storage-'));
  const db=openDb(dataDir),root=path.join(dataDir,'shorts'),state=path.join(dataDir,'downloads');
  let downloads,offline;
  t.after(async()=>{offline?.stop();await downloads?.shutdown();db.close();await fs.rm(dataDir,{recursive:true,force:true});});
  db.exec("INSERT INTO users VALUES(1,'first','','',1),(2,'second','','',1)");
  await fs.mkdir(state);
  const tasks=Array.from({length:bulk?250:1},(_,i)=>{
    const seriesId=String(i+1),seriesDir=path.join(root,seriesId),dir=path.join(seriesDir,'Season 01');
    const episodes=Array.from({length:bulk?160:2},(_,index)=>({
      epId:'ep'+index,index,number:index+1,status:'done',file:index+'.mp4',bytes:1
    }));
    return {source,seriesId,dir,id:'dl-s'+seriesId+'-abcdef',title:'样本'+seriesId,status:'done',createdAt:1,
      library:{root,seriesDir,groupId:'g'+seriesId,seriesName:'样本'+seriesId,season:1},
      episodes,totalEpisodes:episodes.length,finished:true,merged:{status:'none'}};
  });
  const [one]=tasks,filename=name=>path.join(one.dir,name);
  await fs.mkdir(one.dir,{recursive:true});
  const save=async record=>{
    await fs.writeFile(filename(record.file),'x');
    const st=await fs.lstat(filename(record.file));
    record.modified=st.mtimeMs;
    return [st.dev,st.ino,st.size,st.mtimeMs,st.ctimeMs];
  };
  const originals=[];
  for(const ep of one.episodes)originals.push({id:ep.epId,file:ep.file,identity:await save(ep)});
  if(merged){
    const movie={status:'done',file:'long.mp4',bytes:1,episodeIds:one.episodes.map(ep=>ep.epId)};
    movie.proof={movie:await save(movie),originals};
    tasks.push({...one,id:'dl-film-abcdef',mergeOnly:true,merged:movie,createdAt:2,
      episodes:one.episodes.map(ep=>({...ep,file:'',inMerged:true}))});
  }
  if(bulk)await fs.symlink(one.library.seriesDir,tasks[1].library.seriesDir);
  await fs.writeFile(path.join(state,'settings.json'),JSON.stringify({subdir:'shorts'}));
  await fs.writeFile(path.join(state,'tasks.json'),JSON.stringify({version:1,tasks}));
  downloads=createDownloads({dataDir,log(){}});
  await downloads.ready;
  offline=createOffline({db,dataDir,downloads,canManage:true,primaryId:1});
  await offline.cleanupsReady;
  const check=async()=>{
    const result=await offline.list(1,{view:'storage',adult:false});
    assert.equal(result.storageCheck,true);
    return result.items;
  };
  return {db,offline,downloads,filename,check,mark:(uid,flag)=>seen(db,uid,'1','ep0',flag)};
}

test('空间核验跳过四万集中的未看季，只精查候选季，返回清理所需字段',async t=>{
  const {db,offline,check,mark,filename}=await library(t,{bulk:true});
  const checked=new Set(),lstat=fs.lstat;
  t.mock.method(fs,'lstat',async(file,...args)=>{
    if(typeof file==='string'&&file.endsWith('.mp4'))checked.add(file);
    return lstat(file,...args);
  });
  const shelf=await offline.list(1,{view:'shelf',compact:true});
  assert.equal(shelf.items.reduce((n,s)=>n+s.ready,0),40000);
  assert.deepEqual(await check(),[]);
  assert.equal(checked.size,0);
  mark(1);mark(2);
  const {groupId,season,updatedAt}=shelf.items.find(s=>s.seriesId==='1');
  const before=db.prepare('SELECT * FROM offline_seen').all();
  const result=await check();
  assert.equal(result.length,1);
  assert.deepEqual(result[0],{source,seriesId:'1',groupId,season,updatedAt,
    episodes:[{id:'ep0',number:1,bytes:1,cleanable:true}]});
  assert(checked.has(filename('0.mp4')));
  assert([...checked].every(f=>path.dirname(f)===path.dirname(filename('0.mp4'))));
  assert.deepEqual(db.prepare('SELECT * FROM offline_seen').all(),before);
});

test('手动标记会计入全员已看，独立电视只看授权平台，确认前撤销已看仍拒绝清理',async t=>{
  const {db,offline,check,mark,filename}=await library(t);
  createTVAccounts({db});
  const tv=(id,sync,platform)=>db.prepare("INSERT INTO tv_accounts VALUES(?,?,?,?,0,?,?,1,'test','test',1,0,0,0)")
    .run(id,'ref'+id,1,'电视'+id,JSON.stringify([platform]),sync);
  tv(1,1,source);tv(2,0,'hema');tv(3,0,source);
  mark(0);mark(1);mark(-3);
  assert.deepEqual(await check(),[]);
  mark(2);mark(-3,false);
  assert.deepEqual(await check(),[]);
  mark(-3);
  assert.deepEqual((await check())[0].episodes.map(e=>e.id),['ep0']);
  const plan=await offline.action(1,'preview',{watchedOnly:true,groups:[{source,seriesId:'1',ids:['ep0']}]});
  mark(-3,false);
  await assert.rejects(offline.action(1,'confirm',{token:plan.token}),/观看记录|观看状态|文件状态/);
  assert.equal(await fs.readFile(filename('0.mp4'),'utf8'),'x');
});

test('已看候选遇到保留、硬链接、待确认顺序或同季缺片时不列为可清理',async t=>{
  const {offline,downloads,filename,check,mark}=await library(t);
  mark(1);mark(2);
  assert.equal((await check()).length,1);
  const protect=keep=>offline.action(1,'protect',{source,seriesId:'1',keep});
  await protect(true);assert.deepEqual(await check(),[]);
  await protect(false);assert.equal((await check()).length,1);
  await fs.link(filename('0.mp4'),filename('shared.mp4'));
  assert.deepEqual(await check(),[]);
  await fs.unlink(filename('shared.mp4'));
  const pending=t.mock.method(downloads,'hasPendingOrder',()=>true);
  assert.deepEqual(await check(),[]);
  pending.mock.restore();
  const archive=t.mock.method(downloads,'archiveProtection',()=>'pending');
  assert.deepEqual(await check(),[]);
  archive.mock.restore();
  assert.equal((await check()).length,1);
  await fs.unlink(filename('1.mp4'));
  assert.deepEqual(await check(),[]);
});

test('独立合并任务按原片逐一验明，未看原片只供合并清理，合并视频变化即失效',async t=>{
  const {offline,filename,check}=await library(t,{merged:true});
  const full=await offline.list(1,{view:'season',source,seriesId:'1'});
  assert.equal(full.items[0].originalsVerified,true);
  const [row]=await check();
  assert.equal(row.originalsVerified,true);
  assert.deepEqual(row.episodes.map(e=>[e.id,e.number,e.bytes,!!e.cleanable]),[['ep0',1,1,false],['ep1',2,1,false]]);
  await fs.appendFile(filename('long.mp4'),'changed');
  assert.deepEqual(await check(),[]);
});

test('账号制空间核验只对主管理员开放，过滤共享、其他成员独占及当前隐藏季',async t=>{
  const app=await setup({accounts:true});t.after(app.close);
  const {db,family,req,actors:{admin,member,trusted,child},details,task}=app;
  await family.library.ready;
  const request=(actor,adult=0)=>req(actor,'offline?view=storage&adult='+adult);
  assert.equal((await request(null)).status,401);
  for(const actor of [member,trusted,child])assert.equal((await request(actor,1)).status,403);
  const users=[0,...db.prepare('SELECT id FROM users').all().map(row=>row.id)];
  for(const {id,episodes} of details)for(const uid of users)seen(db,uid,id,episodes[0].id);
  const [own,shared,hidden,other]=details;
  for(const d of [shared,other])family.library.claim(trusted.id,source,d.id);
  family.library.unlist(admin.id,source,other.id);
  const touched=new Set(),lstat=fs.lstat;
  t.mock.method(fs,'lstat',async(file,...args)=>{
    if(typeof file==='string'&&file.endsWith('.mp4'))touched.add(path.dirname(file));
    return lstat(file,...args);
  });
  for(const adult of [0,1]){
    touched.clear();
    const {status,data}=await request(admin,adult);
    assert.equal(status,200);
    assert.equal(data.storageCheck,true);
    const allowed=adult?[own.id,hidden.id]:[own.id];
    assert.deepEqual(data.items.map(s=>s.seriesId).sort(),allowed);
    assert.deepEqual(touched,new Set(allowed.map(id=>task(id).dir)));
  }
});

test('兼容模式沿用文件授权，未授权成员不能查询清理明细',async t=>{
  const app=await setup();t.after(app.close);
  const {req,actors:{member,trusted}}=app;
  const route='offline?view=storage&adult=0';
  assert.equal((await req(member,route)).status,403);
  const {status,data}=await req(trusted,route);
  assert.equal(status,200);
  assert.equal(data.storageCheck,true);
  assert.deepEqual(data.items,[]);
});
