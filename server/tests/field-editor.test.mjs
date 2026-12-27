import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs/promises';
import {fixture,image,key} from './field-editor-fixture.mjs';
import {inspectSeasonArchive} from '../season-archive.mjs';
import {hasMetadataJournal} from '../metadata-journal.mjs';

const read=f=>fs.readFile(f,'utf8');
const archive=async t=>JSON.parse(await read(t.archiveRecord.path));
const pick=(t,base)=>t.metadata.find(r=>path.basename(r.path)===base);
const settings={timeout:60000};
async function setup(t,opts){
  const app=await fixture(opts);t.after(()=>app.clean());return app;
}
test('C06.1 整剧和分季分开编辑，七项默认锁定，索引、NFO、档案重启后仍一致，目录和视频不动',settings,async t=>{
  const a=await setup(t,{seasons:2});
  const initial=a.current(),original=await archive(initial),video=path.join(initial.dir,initial.episodes[0].file);
  const stamp=await fs.lstat(video);
  const series={title:{value:'山海 & 夜行'},desc:{value:'整剧简介'},tags:{value:['冒险']},
    poster:{value:image('green').toString('base64')}};
  const seq=await a.change(series,'series');
  assert.equal(seq.seasons,2);
  for(const row of a.downloads.offlineTasks()){
    const doc=await archive(row);
    assert.equal(doc.seriesName,'山海 & 夜行');
    assert.equal(doc.editor.series.title.receipt,seq.receipt);
    assert.equal(doc.desc,'山海之约');
    assert.equal(row.library.seriesName,initial.library.seriesName);
  }
  const edits={title:{value:'序章'},desc:{value:'本季 <简介>'},tags:{value:['剧情','悬疑']},actors:{value:['林晓','萧城']},
    year:{value:'2025'},score:{value:9.2},poster:{value:image('orange').toString('base64')}};
  const plan=await a.plan(edits);
  assert.equal(plan.changes.length,7);assert(plan.changes.every(v=>v.locked));
  const {receipt}=await a.edit('apply',{token:plan.token});
  await assert.rejects(a.edit('apply',{token:plan.token}),{code:'BUSY'});
  await a.restart();
  const row=a.current(),doc=await archive(row);
  assert.deepEqual(doc.episodes,original.episodes);
  assert.equal(row.dir,initial.dir);assert.equal(row.title,initial.title);
  assert.equal((await fs.lstat(video)).ino,stamp.ino);
  assert.deepEqual(doc.editor,row.editor);
  for(const [field,item] of Object.entries(edits)){
    const saved=doc.editor.season[field];
    assert.equal(saved.receipt,receipt);assert(saved.locked&&saved.at>0&&saved.source==='manual');
    if(field!=='poster')assert.deepEqual(doc[field],item.value);
  }
  assert.match(await read(path.join(row.library.seriesDir,'tvshow.nfo')),/<title>山海 &amp; 夜行<\/title>/);
  assert.match(await read(path.join(row.dir,'season.nfo')),/<plot>本季 &lt;简介&gt;<\/plot>/);
  const t2=a.downloads.offlineTasks().find(t=>t.library.season===2);
  assert.equal((await archive(t2)).title,t2.title);
  const detail=a.details[key.seriesId];
  Object.assign(detail,{desc:'平台变更',score:9.3,year:'2026',actors:['新演员'],tags:['新题材']});
  a.jpeg=image('red');
  const report=await a.repair();
  assert.equal(report.failed,0,JSON.stringify(report));
  assert.equal(report.poster.state,'locked');assert(!report.fields);
  const display=(await a.offline.list(0,{view:'season',...key})).items[0];
  assert.equal(display.title,'序章');assert.equal(display.seriesName,'山海 & 夜行');assert.equal(display.score,9.2);
  assert.deepEqual((await archive(a.current())).editor,doc.editor);
  assert.equal((await inspectSeasonArchive({root:a.root,owners:[a.current()]})).archive,'ok');
  assert.equal(await hasMetadataJournal(a.root),false);
});
test('C06.2 截图复原，解锁空项可补。独立保留或接受正式差异，改线不能替换锁定图',settings,async t=>{
  const a=await setup(t,{frame:true});
  await a.change({desc:{value:''},year:{value:'',locked:true}});
  a.jpeg=image('purple');
  const detail=a.details[key.seriesId];
  Object.assign(detail,{desc:'平台最新',tags:['冒险'],year:'2026',actors:['新演员']});
  const first=await a.repair();
  assert.equal(first.poster.state,'updated');
  assert.equal((await archive(a.current())).desc,'');
  assert.equal((await archive(a.current())).actors[0],'新演员');
  await a.change({desc:{locked:false},year:{locked:false},poster:{locked:true}});
  a.jpeg=image('yellow');
  const second=await a.repair();
  assert.equal(second.poster.state,'locked');
  assert.equal((await archive(a.current())).desc,'平台最新');
  assert.equal((await archive(a.current())).year,'2026');
  Object.assign(detail,{desc:'第二轮变化',year:'2022'});
  const third=await a.repair();
  assert.equal(third.fields.changes.length,3);
  const updated=await a.invoke('fieldsapply',{token:third.fields.token,selected:['desc']});
  assert.equal(updated.updated,1);
  const doc=await archive(a.current());
  assert.equal(doc.desc,'第二轮变化');assert.equal(doc.year,'2026');assert.deepEqual(doc.tags,['奇幻']);
  assert.equal(doc.editor.season.desc.source,'source');
  assert.match(await read(path.join(a.current().dir,'season.nfo')),/<plot>第二轮变化<\/plot>/);
  assert.equal(a.count,1);
});
test('C06.3 预览失效、越权、备份待核、外部修改、硬链接均阻断，不覆盖用户内容',settings,async t=>{
  let pending=false,calls=0;
  const a=await setup(t,{checkpoint:async()=>{calls++;return {pending};}});
  const edits={desc:{value:'仅在核实后写入'}};
  const draft=await a.plan(edits);
  assert.equal(calls,0);
  await assert.rejects(a.edit('apply',{token:draft.token},'season',()=>false),{code:'PROTECTED'});
  pending=true;await assert.rejects(a.edit('apply',{token:draft.token}),{code:'PROTECTED'});
  assert.equal(calls,1);pending=false;
  const obsolete=await a.plan(edits);
  await a.change({score:{value:8}});
  await assert.rejects(a.edit('apply',{token:obsolete.token}),{code:'BUSY'});
  const row=a.current(),file=path.join(row.dir,'season.nfo'),content=await read(file);
  const before=await a.plan(edits),copy=path.join(a.root,'outside.nfo');
  await fs.link(file,copy);
  await assert.rejects(a.edit('apply',{token:before.token}),{code:'PROTECTED'});
  assert.equal(await read(copy),content);
  await fs.unlink(copy);
  const now=await a.plan(edits);
  await fs.writeFile(file,'用户内容');
  await assert.rejects(a.edit('apply',{token:now.token}),{code:'PROTECTED'});
  assert.equal(await read(file),'用户内容');
  assert.equal((await archive(row)).desc,'山海之约');
});
test('C06.1 补集使用原始来源标识，继承已锁展示名、内容与图片，不改变文件命名',settings,async t=>{
  const a=await setup(t);
  await a.change({title:{value:'我的山海'},desc:{value:'保留资料'},actors:{value:[] ,locked:true},poster:{value:image('yellow').toString('base64')}});
  const old=a.current(),pic=pick(old,'season01-poster.jpg').digest;
  const incoming=a.details[key.seriesId];
  Object.assign(incoming,{actors:['平台演员'],desc:'平台新内容',totalEpisodes:2});
  incoming.episodes.push({id:'later',name:'第2集'});
  await a.download(key.seriesId,'later');
  const latest=a.current(),doc=await archive(latest);
  assert.equal(doc.title,'我的山海');
  assert.equal(doc.desc,'保留资料');
  assert.deepEqual(doc.actors,[]);
  assert.equal(doc.episodes.length,2);
  assert.equal(latest.dir,old.dir);
  assert.equal(latest.title,incoming.title);
  assert(!doc.episodes.some(e=>e.file.includes('我的山海')));
  assert.equal(pick(old,'season01-poster.jpg').digest,pic);
  assert.doesNotMatch(await read(path.join(old.dir,'season.nfo')),/平台新内容|平台演员/);
});
test('C06.3 临界时刻权限失效、中途保留原硬链接或换入未知文件，停止并保留用户修改',settings,async t=>{
  const a=await setup(t),file=path.join(a.current().dir,'season.nfo');
  const fields={desc:{value:'已修改'}},before=await read(file),plan=await a.plan(fields);
  let count=0;
  await assert.rejects(a.edit('apply',{token:plan.token},'season',()=>++count<8),{code:'PROTECTED'});
  assert.equal(await read(file),before);
  assert.equal((await archive(a.current())).desc,'山海之约');
  const second=await a.plan(fields);
  const rename=fs.rename;
  let hit=false;
  try{
    fs.rename=async (from,to)=>{
      const r=await rename(from,to);
      if(to===file){
        hit=true;
        await fs.writeFile(to,'用户同期编辑');
      }
      return r;
    };
    await assert.rejects(a.edit('apply',{token:second.token}),err=>err.indexUncertain===true);
  }finally{fs.rename=rename;}
  assert(hit);
  assert.equal(await read(file),'用户同期编辑');
  assert(await hasMetadataJournal(a.root));
  await assert.rejects(a.edit('read'),{code:'PROTECTED'});
  await a.restart();
  assert.match(a.downloads.migrationStatus().storageError,/中断的资料写入无法核对/);
  await assert.rejects(a.edit('read'));
  assert.equal(await read(file),'用户同期编辑');
});
test('C06.3 预览之后索引被外部修改，保留索引、原图文及所有视频',settings,async t=>{
  const a=await setup(t),file=path.join(a.root,'downloads','tasks.json'),before=await archive(a.current());
  const {token}=await a.plan({desc:{value:'新版'}});
  const changed=JSON.parse(await read(file));
  changed.tasks[0].libraryData.desc='外部修改';
  await fs.writeFile(file,JSON.stringify(changed));
  await assert.rejects(a.edit('apply',{token}),{code:'PROTECTED'});
  assert.deepEqual(JSON.parse(await read(file)),changed);
  assert.deepEqual(await archive(a.current()),before);
  assert.equal(await hasMetadataJournal(a.root),false);
});
test('C06.3 日备使用正式检查点和下载锁。只在确认前创建，可独立校验；未提交的预览不建备份',settings,async t=>{
  const {createBackups}=await import('../backup.mjs');
  const {tmpdir}=await import('node:os');
  const backupDir=await fs.mkdtemp(path.join(tmpdir(),'aikan-field-snapshot-'));
  let service,point;
  const a=await setup(t,{checkpoint:async()=>point=await service.checkpoint()});
  service=createBackups({db:a.db,dataDir:a.root,backupDir,version:'2.4.0',snapshot:a.downloads.backupWindow,
    isPending:()=>!!a.downloads.migrationStatus().pending});
  t.after(async()=>{await service.stop();await fs.rm(backupDir,{recursive:true,force:true,maxRetries:3});});
  const {token}=await a.plan({desc:{value:'已核对'}});
  assert.equal((await service.status()).points.length,0);
  await a.edit('apply',{token});
  assert.equal(point.kind,'checkpoint');assert(!point.pending);
  assert((await service.verify(point.id)).manifest);
  assert.equal((await service.status()).points.length,1);
});
