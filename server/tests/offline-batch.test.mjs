// 书架批量选择只传分季身份和索引状态。只有本机合成样本会进入预览和回收。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {openDb} from '../db.mjs';
import {createDownloads} from '../downloads.mjs';
import {createOffline} from '../offline.mjs';
import {setup} from './release24-acl-fixture.mjs';

const select=({source,seriesId,groupId,season,updatedAt,ready,merged})=>
  ({source,seriesId,groupId,season,updatedAt,ready,merged:!!merged,includeMerged:true});
const payload=(...rows)=>({wholeSeasons:true,adult:false,watchedOnly:false,groups:rows.map(select)});

test('四万集紧凑索引不查盘，仅核对选中季，略过未选季的损坏目录并保留合并片与真实集号',async t=>{
  const dataDir=await fs.mkdtemp(path.join(tmpdir(),'aikan-batch-'));
  const db=openDb(dataDir),root=path.join(dataDir,'shorts'),state=path.join(dataDir,'downloads');
  let offline,downloads;
  t.after(async()=>{offline?.stop();await downloads?.shutdown();db.close();await fs.rm(dataDir,{recursive:true,force:true});});
  await fs.mkdir(state);await fs.mkdir(root);
  const tasks=Array.from({length:250},(_,i)=>{
    const id=String(i+1),seriesName='合成剧集 '+id;
    const dir=path.join(root,id,'Season 01');
    const episodes=Array.from({length:160},(_,index)=>({
      index,epId:id+'-ep-'+index,number:index+1+(index>=147?1:0),status:'done',bytes:1,file:(index+1)+'.mp4'
    }));
    return {source:'hongguo',seriesId:id,id:'dl-s'+id+'-abcdef',title:seriesName,dir,createdAt:i+10,status:'done',
      library:{root,groupId:'g'+id,season:1,seriesName,seriesDir:path.dirname(dir)},episodes,merged:{status:'none'}};
  });
  const first=tasks[0];
  first.merged={status:'done',bytes:1,file:'movie.mp4'};
  await fs.mkdir(first.dir,{recursive:true});
  for(const ep of [...first.episodes,first.merged]){
    const filename=path.join(first.dir,ep.file);
    await fs.writeFile(filename,'x');
    ep.modified=(await fs.lstat(filename)).mtimeMs;
  }
  // 未选季中故意留下不可用的目录。若误做全库核对，测试应失败。
  await fs.symlink(path.dirname(first.dir),path.dirname(tasks[1].dir));
  await fs.writeFile(path.join(state,'tasks.json'),JSON.stringify({version:1,tasks}));
  await fs.writeFile(path.join(state,'settings.json'),JSON.stringify({subdir:'shorts'}));
  downloads=createDownloads({dataDir,log(){}});
  await downloads.ready;
  offline=createOffline({db,dataDir,downloads,canManage:true});
  await offline.cleanupsReady;
  const touched=new Set(),stat=fs.lstat;
  t.mock.method(fs,'lstat',async(file,...rest)=>{
    if(typeof file==='string'&&file.startsWith(root+path.sep)&&file.endsWith('.mp4'))touched.add(file);
    return stat(file,...rest);
  });
  const begin=performance.now();
  const shelf=await offline.list(0,{view:'shelf',compact:true});
  const listMs=Math.round(performance.now()-begin);
  assert.equal(shelf.items.reduce((n,s)=>n+s.ready,0),40000);assert.equal(touched.size,0);
  const season=shelf.items.find(s=>s.seriesId==='1');
  assert.equal(season.episodes.length,1);
  const check=async(body,guard)=>offline.action(0,'preview',body,undefined,undefined,guard);
  const selected=payload(season);
  const denied=()=>true;denied.localExclusive=()=>false;
  await assert.rejects(check(selected,denied),{code:'PROTECTED'});
  await assert.rejects(check({...selected,groups:[select(season),select(season)]}),{code:'BAD_INPUT'});
  await assert.rejects(check({...selected,wholeSeasons:false}),{code:'BAD_INPUT'});
  await assert.rejects(check({...selected,watchedOnly:true}),{code:'BAD_INPUT'});
  await assert.rejects(check({...selected,groups:[{...select(season),ids:[]}]}),{code:'BAD_INPUT'});
  assert.equal(touched.size,0);
  const start=performance.now(),row=await check(selected);
  assert.equal(row.count,161);assert.equal(row.mergedCount,1);
  assert.deepEqual(row.seasons,[{source:first.source,seriesId:'1',numbers:first.episodes.map(ep=>ep.number),merged:true}]);
  assert(!JSON.stringify(row).includes('.mp4'));assert(!JSON.stringify(row).includes(dataDir));
  assert.equal(touched.size,161);assert([...touched].every(f=>path.dirname(f)===first.dir));
  t.diagnostic('4 万集索引 '+listMs+' ms，视频属性读取 0 个，选 1 季预览 '+Math.round(performance.now()-start)+' ms，只读取 161 个本季视频');
  await assert.rejects(check(payload({...season,groupId:'其他剧'})),{code:'BAD_INPUT'});
  await assert.rejects(check(payload({...season,ready:1})),{code:'BAD_INPUT'});
  await assert.rejects(offline.action(0,'preview',selected,()=>true),{code:'BAD_INPUT'});
  const target=path.join(first.dir,'1.mp4');
  await fs.link(target,path.join(first.dir,'other.mp4'));
  await assert.rejects(offline.action(0,'confirm',{token:row.token}),/硬链接/);
  assert.equal((await fs.lstat(target)).nlink,2);
  await assert.rejects(offline.action(0,'confirm',{token:row.token}),/过期/);
});

test('实际 HTTP 预览：共享、他人归属、令牌串用、保护状态与回收策略变化均阻止删除',async t=>{
  const app=await setup({accounts:true});t.after(app.close);
  const {actors:{admin,trusted},req,family,task}=app;
  const shelf=async()=> (await req(admin,'offline?view=shelf&compact=1')).data.items;
  const preview=(rows,actor=admin)=>req(actor,'offline/preview',payload(...rows));
  const confirm=(p,actor=admin)=>req(actor,'offline/confirm',{token:p.data.token});
  const list=await shelf(),one=list.find(r=>r.seriesId==='1000000101'),two=list.find(r=>r.seriesId==='1000000102');
  const filename=r=>{const d=task(r.seriesId);return path.join(d.dir,d.episodes[0].file);};
  const p=await preview([one,two]);assert.equal(p.status,200);assert.equal(p.data.count,2);
  assert.equal((await preview([one],trusted)).status,403);
  assert.equal((await confirm(p,trusted)).status,403);
  family.library.claim(trusted.id,two.source,two.seriesId);
  assert.equal((await confirm(p)).status,403);
  assert.equal((await preview([two])).status,403);
  assert.equal((await shelf()).find(r=>r.seriesId===two.seriesId).sharedReadOnly,true);
  const protect=keep=>req(admin,'offline/protect',{source:one.source,seriesId:one.seriesId,keep});
  const before=await preview([one]);
  assert.equal((await protect(true)).status,200);
  assert.equal((await confirm(before)).status,400);
  assert.equal((await protect(false)).status,200);
  const stale=await preview([one]);
  const {volumes:[v]}=(await req(admin,'recycle')).data;
  assert.equal((await req(admin,'recycle/settings',{volume:v.id,revision:v.revision,enabled:true,days:7,limitGiB:20,automatic:false})).status,200);
  assert.equal((await confirm(stale)).status,400);
  await fs.access(filename(one));await fs.access(filename(two));
  const valid=await preview([one]);assert.equal(valid.data.recycle.days,7);
  const original=filename(one);
  assert.equal((await confirm(valid)).status,200);
  assert.equal((await confirm(valid)).status,400);
  await assert.rejects(fs.access(original),{code:'ENOENT'});await fs.access(filename(two));
  assert.equal((await req(admin,'recycle')).data.items.length,1);
  assert.equal((await shelf()).find(r=>r.seriesId===one.seriesId).ready,0);
});
