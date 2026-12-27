import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createDownloads} from '../downloads.mjs';
import {createCatalog} from '../catalog.mjs';
import {createOffline} from '../offline.mjs';
import {openDb} from '../db.mjs';
import {nfo,writeLibraryMetadata} from '../library-metadata.mjs';
import {registeredFile} from '../archive-replace.mjs';
import {inspectSeasonArchive, writeSeasonArchive} from '../season-archive.mjs';

const source='fixture', id='101', title='春天', uid=1;
const settings={nfo:true,poster:false,fanart:false};
async function fixture(t,{failed=false,initial=true}={}){
  const root=await fs.mkdtemp(path.join(tmpdir(),'metadata-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true,maxRetries:3}));
  const base=path.join(root,'downloads'),seriesDir=path.join(base,title),dir=path.join(seriesDir,'Season 01');
  await fs.mkdir(dir,{recursive:true});
  const input={vod_id:id,vod_name:title,vod_content:'原文',vod_total:2,vod_finished:true,vod_play_url:'第1集$a#第2集$b'};
  const catalog=createCatalog({provider:{},sources:{get:s=>({id:s,type:'local',builtin:false}),
    runtime:()=>({async call(op){assert.equal(op,'detail');return [structuredClone(input)];}})}});
  const detail=await catalog.detail(source,id,{verifyIdentity:true});
  const task={id:'dl-a-123456',source,seriesId:id,title,dir,libraryData:{desc:'原文'},status:'done',
    metadata:[],episodes:[],merged:{status:'none'},totalEpisodes:2,finished:true,createdAt:1,
    library:{root:base,seriesName:title,season:1,seriesDir,groupId:'fixture'}};
  for(const [i,e] of detail.episodes.entries()){
    if(failed&&i===1)break;
    const file=(i+1)+'.mp4',p=path.join(dir,file);
    await fs.writeFile(p,'fixture '+e.id);
    const st=await fs.stat(p);
    task.episodes.push({index:i,epId:e.id,number:i+1,name:e.name,file,bytes:st.size,modified:st.mtimeMs,status:'done'});
  }
  const season=path.join(dir,'season.nfo'),show=path.join(seriesDir,'tvshow.nfo');
  for(const [file,n] of [[season,1],[show,undefined]]){
    await fs.writeFile(file,nfo(detail,title,n));
    const st=await fs.stat(file);
    task.metadata.push({path:file,bytes:st.size,modified:st.mtimeMs});
  }
  const owners=[task];
  if(initial)await writeSeasonArchive({root,owners,detail});
  const archive=path.join(dir,'aikanduanju-season-01.json'),index=path.join(base,'tasks.json');
  if(failed)owners.push({...task,id:'dl-b-654321',createdAt:2,status:'failed',metadata:[],archiveRecord:undefined,
    archiveList:undefined,libraryData:{desc:'未确认的新简介'},episodes:[{epId:'b',number:2,status:'failed',file:'2.mp4',bytes:0}]});
  task.mediaCheckAt=0;
  await fs.writeFile(index,JSON.stringify({version:1,tasks:owners,queue:[]}));
  await fs.writeFile(path.join(base,'settings.json'),JSON.stringify({subdir:'downloads',library:settings}));
  const d=createDownloads({dataDir:root,catalog,deferQueueStart:true,log(){}});
  await d.ready;
  const build=()=>d.buildArchive(source,id,{uid});
  const refresh=()=>d.refreshMetadata(task.id);
  const read=async()=>JSON.parse(await fs.readFile(archive));
  return {root,d,build,refresh,read,task,input,season,show,index,archive};
}

test('刷新资料校验来源原始剧号和剧名，不直接替换非空字段',async t=>{
  const {refresh,task,input,read}=await fixture(t);
  const original=await read();
  input.vod_content='别剧';input.vod_id='202';
  await assert.rejects(refresh(),{code:'BAD_INPUT'});
  input.vod_id=id;input.vod_name='别剧';
  await assert.rejects(refresh(),{code:'BAD_INPUT'});
  assert.deepEqual(await read(),original);
  input.vod_name=title;input.vod_year='2026';
  assert.equal((await refresh()).pendingFields,1);
  assert.equal((await read()).desc,task.libraryData.desc);
  assert.equal((await read()).year,'2026');
});

for(const initial of [true,false])test('普通补档索引提交失败保留原登记和原目录项，允许重试 '+(initial?'替换':'首建'),async t=>{
  const {d,root,index,archive,build,input}=await fixture(t,{initial});
  const before=d.offlineTasks()[0];
  const original=initial&&await fs.readFile(archive);
  input.vod_year='2026';
  const rename=fs.rename;
  fs.rename=async(a,b)=>{if(b===index)throw Error('index unavailable');return rename(a,b);};
  try {await assert.rejects(build(),/index unavailable/);} finally {fs.rename=rename;}
  const owners=d.offlineTasks();
  assert.deepEqual(owners[0].libraryData,before.libraryData);
  assert.deepEqual(owners[0].archiveRecord,before.archiveRecord);
  if(initial)assert.deepEqual(await fs.readFile(archive),original);
  else await assert.rejects(fs.stat(archive),{code:'ENOENT'});
  const persisted=JSON.parse(await fs.readFile(index)).tasks;
  assert.equal((await inspectSeasonArchive({root,owners:persisted,settings})).archive,initial?'ok':'missing');
  await build();
  assert.equal((await inspectSeasonArchive({root,owners:d.offlineTasks(),settings})).archive,'ok');
});

test('定时检查不会把档案登记和简介交给没有成功分集的任务',async t=>{
  const {root,d,read}=await fixture(t,{failed:true});
  const before=await read();
  await d.media.tick();
  assert.deepEqual(await read(),before);
  const [old,failed]=d.offlineTasks();
  assert.ok(old.archiveRecord);
  assert.equal(failed.archiveRecord,undefined);
  assert.equal(failed.status,'failed');
  const db=openDb(root), offline=createOffline({db,downloads:d,canManage:true,dataDir:root});
  try{
    const [season]=(await offline.list(0,{view:'season',source,seriesId:id})).items;
    assert.equal(season.desc,'原文');
    assert.equal(season.taskId,old.id);
  }finally{offline.stop();db.close();}
});

test('受管 NFO 经补缺后再次确认仍与 JSON 和索引同步',async t=>{
  const {input,read,build,refresh,d,show,season,task}=await fixture(t);
  const confirm=async desc=>{
    input.vod_content=desc;
    const {fields}=await build();
    await d.applyFields(uid,source,id,fields.token);
  };
  await confirm('第一次确认');
  input.vod_year='2026';
  assert.equal((await refresh()).updated,2);
  for(const record of d.offlineTasks()[0].metadata)await registeredFile(task.library.root,record);
  await confirm('第二次确认');
  assert.equal((await read()).desc,'第二次确认');
  for(const file of [show,season])assert.match(await fs.readFile(file,'utf8'),/<plot>第二次确认<\/plot>/);
});

test('JSON 已手工修改时，补档不会创建 NFO 或保留未提交的任务字段',async t=>{
  const {build,input,d,archive,season}=await fixture(t);
  const before=d.offlineTasks()[0];
  await fs.appendFile(archive,' ');
  await fs.unlink(season);
  input.vod_year='2026';
  await assert.rejects(build());
  assert.deepEqual(d.offlineTasks()[0].libraryData,before.libraryData);
  assert.equal(d.offlineTasks()[0].mediaStatus.state,'pending');
  await assert.rejects(fs.stat(season),{code:'ENOENT'});
});

test('NFO 标签缺失、错误季号和重复季号均作为缺项保留原件',async t=>{
  const {d,root,season}=await fixture(t);
  for(const xml of ['<season><seasonnumber>1</seasonnumber><plot>中断</season>',
    '<season><seasonnumber>2</seasonnumber></season>',
    '<season><seasonnumber>1</seasonnumber><seasonnumber>2</seasonnumber></season>']){
    await fs.writeFile(season,xml);
    const result=await inspectSeasonArchive({root,owners:d.offlineTasks(),settings});
    assert.ok(result.missing.includes('seasonNfo'));
    assert.equal(await fs.readFile(season,'utf8'),xml);
  }
});

test('资料补齐拒绝同号换 ID 或同 ID 改号，允许确实追加新集',async t=>{
  const {build,refresh,input,read}=await fixture(t);
  const original=await read();
  for(const line of ['第1集$a#第2集$c','第1集$b#第2集$a','第1集$a#第1集$b']){
    input.vod_play_url=line;
    await assert.rejects(build(),{code:'EPISODE_CONFLICT'});
    await assert.rejects(refresh(),{code:'EPISODE_CONFLICT'});
    assert.deepEqual(await read(),original);
  }
  input.vod_play_url='第1集$a#第2集$b#第3集$c';input.vod_total=3;
  await build();
  assert.deepEqual((await read()).episodes.map(e=>e.number),[1,2,3]);
});

test('受管 NFO 发布中断时，JSON 与已替换的其他文件也还原',async t=>{
  const {build,d,archive,season,show,input,index}=await fixture(t);
  const before=d.offlineTasks();
  const bytes=()=>Promise.all([archive,season,show,index].map(file=>fs.readFile(file)));
  const original=await bytes();
  input.vod_year='2026';
  const rename=fs.rename;
  fs.rename=async(a,b)=>{if(b===show&&a.endsWith('.new'))throw Error('NFO unavailable');return rename(a,b);};
  try{await assert.rejects(build(),/NFO unavailable/);}finally{fs.rename=rename;}
  assert.deepEqual(d.offlineTasks(),before);
  assert.deepEqual(await bytes(),original);
});

test('索引失败仅清理此次新增且未被改动的附件',async t=>{
  const {build,season,show,index}=await fixture(t);
  await fs.unlink(season);
  await fs.unlink(show);
  const rename=fs.rename;
  fs.rename=async(a,b)=>{
    if(b===index){await fs.writeFile(show,'人工修订');throw Error('index unavailable');}
    return rename(a,b);
  };
  try{await assert.rejects(build(),/index unavailable/);}finally{fs.rename=rename;}
  assert.equal(await fs.readFile(show,'utf8'),'人工修订');
  await assert.rejects(fs.stat(season),{code:'ENOENT'});
});

test('自动补档的索引保存失败可在原档案基础上重新补齐',async t=>{
  const {root,d,archive,season,index}=await fixture(t);
  const original=await fs.readFile(archive);
  await fs.unlink(season);
  const rename=fs.rename;
  fs.rename=async(a,b)=>{if(b===index)throw Error('index unavailable');return rename(a,b);};
  try{await d.media.tick();}finally{fs.rename=rename;}
  assert.deepEqual(await fs.readFile(archive),original);
  await assert.rejects(fs.stat(season),{code:'ENOENT'});
  await d.withOfflineLock(source,id,({tasks})=>{tasks[0].mediaStatus.nextRetryAt=0;});
  await d.media.tick();
  const owners=d.offlineTasks();
  assert.equal(owners[0].mediaStatus.state,'complete');
  assert.deepEqual((await inspectSeasonArchive({root,owners,settings})).missing,[]);
});

test('下载收尾追加受管 NFO 字段后重新登记内容摘要与文件身份',async t=>{
  const {root,d,task,season}=await fixture(t);
  const recorded=new Map(),owned=d.offlineTasks()[0].metadata;
  for(const r of owned)r.digest=(await registeredFile(root,r)).hash;
  const detail={...task.libraryData,title,year:'2026'};
  const created=await writeLibraryMetadata({detail,seriesName:title,season:1,settings,
    rootDir:task.library.root,seriesDir:task.library.seriesDir,seasonDir:task.dir,
    owned,artwork:{record:(file,info)=>recorded.set(file,info)}});
  assert.ok(created.includes(season));
  for(const record of owned){
    const updated=recorded.get(record.path);
    assert.ok(updated?.digest);
    assert.notEqual(updated.digest,record.digest);
    await registeredFile(root,{...record,...updated});
  }
});

test('内置来源的资料查询同样拒绝错剧号',async()=>{
  const catalog=createCatalog({sources:{get:s=>({id:s,type:'builtin',builtin:true})},
    provider:{async detail(){return {id:'202',title,episodes:[{id:'12'}]};}}});
  await assert.rejects(catalog.detail('hongguo',id,{metadataOnly:true,verifyIdentity:true}),{code:'BAD_INPUT'});
});

test('多附件索引已提交但目录同步失败，重开按实际落盘版本核对，两次均一致', async t=>{
  const {root,d,build,read,index,input}=await fixture(t);
  input.vod_year='2026';
  const {open,rename}=fs;
  let committed=false,interrupted=false;
  fs.rename=async(a,b)=>{
    await rename(a,b);
    if(b===index)committed=true;
  };
  fs.open=async(file,...args)=>{
    const h=await open(file,...args);
    if(committed&&!interrupted&&file===path.dirname(index)){
      h.sync=async()=>{interrupted=true;throw Object.assign(Error('directory not synced'),{code:'EIO'});};
    }
    return h;
  };
  try {await assert.rejects(build());} finally {fs.open=open;fs.rename=rename;}
  assert.ok(committed && interrupted);
  assert.equal(d.migrationStatus().frozen,true);
  assert.equal((await read()).year,'2026');
  for(let repeat=0;repeat<2;repeat++){
    const fresh=createDownloads({dataDir:root,catalog:{},migrationMode:'v2',deferQueueStart:true,log(){}});
    await fresh.ready;
    assert.equal(fresh.migrationStatus().frozen,false);
    const owners=fresh.offlineTasks();
    assert.equal((await inspectSeasonArchive({root,owners,settings})).archive,'ok');
    assert.equal(owners[0].libraryData.year,'2026');
    for(const r of owners[0].metadata)await registeredFile(root,r);
    assert.equal((await fs.readdir(path.dirname(index))).some(n=>n.startsWith('.aikan-metadata-')),false);
  }
});
