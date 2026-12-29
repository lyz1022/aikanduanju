// 只在临时片库执行真实的整季预览与确认。片源、视频和图片均由本机夹具生成。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {fixture,key} from './field-editor-fixture.mjs';

async function inventory(dir){
  const files=new Map();
  for(const name of (await fs.readdir(dir,{recursive:true})).sort()){
    const file=path.join(dir,name),st=await fs.lstat(file);
    assert(st.isFile()||st.isDirectory());
    files.set(file,st.isFile()?createHash('sha256').update(await fs.readFile(file)).digest('hex'):'directory');
  }
  return files;
}

async function setup(t){
  const f=await fixture({seasons:3});
  t.after(async()=>{await f.downloads.shutdown();await f.clean();});
  const other={id:'70241',season:1,title:'另一部作品'};
  f.details[other.id]={...f.details[key.seriesId],...other,collectionId:'another',seasons:[other],
    episodes:[{id:'e'+other.id,name:'第1集'}]};
  await f.download(other.id,'e'+other.id);
  await f.invoke('episodenfopolicy',{enabled:true,confirm:true},0,()=>true);
  await f.offline.scanEpisodeNfo();
  const tasks=f.downloads.offlineTasks(),rows=tasks.filter(v=>v.seriesId!==other.id)
    .sort((a,b)=>a.library.season-b.library.season);
  const {groupId,seriesDir}=rows[0].library;
  const root=path.join(f.root,'shorts');
  assert.equal(tasks.length,4);
  assert.deepEqual(rows.map(v=>v.library.season),[1,2,3]);
  assert(rows.every(v=>v.library.groupId===groupId&&v.library.seriesDir===seriesDir));
  assert.notEqual(tasks.find(v=>v.seriesId===other.id).library.groupId,groupId);
  assert.equal(new Set(tasks.map(v=>v.dir)).size,4);
  const poster=v=>path.join(seriesDir,'season'+String(v.library.season).padStart(2,'0')+'-poster.jpg');
  const video=v=>path.join(v.dir,v.episodes[0].file);
  const snapshot=()=>inventory(root),before=await snapshot();
  for(const v of rows){
    assert(v.dir.startsWith(seriesDir+path.sep)&&v.archiveRecord.digest);
    assert(before.has(v.archiveRecord.path)&&before.has(video(v))&&before.has(video(v).replace(/\.mp4$/,'.nfo')));
    for(const filename of [poster(v),path.join(v.dir,'season.nfo'),path.join(v.dir,'poster.jpg')]){
      assert(before.has(filename)&&v.metadata.some(m=>m.path===filename));
    }
  }
  for(const name of ['tvshow.nfo','poster.jpg'])assert(before.has(path.join(seriesDir,name)));
  const shelf=async()=>(await f.offline.list(0,{view:'shelf',compact:true})).items;
  const initial=await shelf();
  const groups=rows.map(task=>{
    const {source,seriesId,groupId,season,updatedAt,ready,merged}=initial.find(r=>r.seriesId===task.seriesId);
    return {source,seriesId,groupId,season,updatedAt,ready,merged:!!merged,includeMerged:true};
  });
  const preview=(selected=groups,guard)=>f.invoke('preview',{wholeSeasons:true,removeSeasonFiles:true,
    watchedOnly:false,adult:false,groups:selected},0,guard);
  const confirm=({token},guard)=>f.invoke('confirm',{token},0,guard);
  return {f,rows,groups,video,poster,preview,confirm,shelf,before,snapshot};
}

for(const indices of [[1],[0,2],[0,1,2]])test('空间管理清理第 '+indices.map(i=>i+1).join('、')+' 季，保留未选季、剧级资料和其他作品',async t=>{
  const {f,rows,groups,poster,preview,confirm,shelf,before,snapshot}=await setup(t);
  const selected=indices.map(i=>groups[i]);
  const tasks=f.downloads.offlineTasks();
  const plan=await preview(selected);
  assert.deepEqual(plan.seasons.map(s=>s.seriesId),selected.map(s=>s.seriesId));
  assert.equal(plan.count,selected.length);
  assert.equal(plan.seasonFiles.folders,selected.length);
  assert.equal(plan.seasonFiles.preserved,0);
  assert.deepEqual(await snapshot(),before);
  assert.deepEqual(f.downloads.offlineTasks(),tasks);
  const expected=new Map(before);
  for(const row of indices.map(i=>rows[i])){
    for(const file of before.keys()){
      if(file===poster(row)||file===row.dir||file.startsWith(row.dir+path.sep))expected.delete(file);
    }
  }
  assert.equal(plan.seasonFiles.count,before.size-expected.size-plan.count-plan.seasonFiles.folders);
  const result=await confirm(plan);
  assert.equal(result.count,plan.count);
  assert.equal(result.seasonFiles.folders,selected.length);
  assert.deepEqual(await snapshot(),expected);
  await assert.rejects(confirm(plan),/过期/);
  for(const row of await shelf()){
    const removed=selected.some(s=>s.seriesId===row.seriesId);
    assert.equal(row.ready,removed?0:1);
    assert.equal(!!row.seasonFilesRemoved,removed);
    assert.equal(row.facts.excluded,removed?1:0);
  }
});

test('任一季受保护、共享、归属变化或预览后原件变化，确认前阻止整批删除',async t=>{
  const {f,rows,groups,video,preview,confirm,before,snapshot}=await setup(t);
  const last=rows.at(-1);
  const protect=keep=>f.invoke('protect',{seriesId:last.seriesId,keep});
  const stale=await preview();
  await protect(true);
  await assert.rejects(preview(),/保护/);
  await assert.rejects(confirm(stale),/保护/);
  await protect(false);
  const shared=Object.assign(()=>true,{localExclusive:(source,id)=>id!==last.seriesId});
  await assert.rejects(preview(groups,shared),{code:'PROTECTED'});
  await assert.rejects(confirm(await preview(),shared),{code:'PROTECTED'});
  await assert.rejects(preview(groups.map((g,i)=>i===2?{...g,groupId:'other'}:g)),/归属/);
  assert.deepEqual(await snapshot(),before);
  const linked=await preview();
  await fs.link(video(last),path.join(f.root,'reference.mp4'));
  await assert.rejects(confirm(linked),/硬链接/);
  assert.deepEqual(await snapshot(),before);
  await fs.unlink(path.join(f.root,'reference.mp4'));
  const changed=await preview();
  await fs.appendFile(path.join(last.dir,'season.nfo'),'人工修订');
  const afterEdit=await snapshot();
  await assert.rejects(confirm(changed),/变化|变动/);
  assert.deepEqual(await snapshot(),afterEdit);
});
