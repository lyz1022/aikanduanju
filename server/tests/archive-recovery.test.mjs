import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { recoverArchives } from '../archive-recovery.mjs';
import { localMergeDetail } from '../season-archive.mjs';

const mock=Buffer.from('000000106674797069736f6d00000000000000106d6f6f76000000086d7668640000000a6d6461740000','hex');
const file=(season,number)=>'示例 - S'+String(season).padStart(2,'0')+'E'+number+'.mp4';
const mediaName=season=>'aikanduanju-season-'+String(season).padStart(2,'0')+'.json';
function make(season,numbers){
  return {format:'aikanduanju/season',version:1,source:'hongguo',seriesId:'series-'+season,season,seriesName:'示例',
    title:'季 '+season,finished:true,complete:true,desc:'简介',totalEpisodes:numbers.length,numberStart:numbers[0],
    tags:['喜剧'],actors:['演员'],directors:['导演'],year:'2026',score:8.2,
    episodes:numbers.map(number=>({number,id:'ep'+number,file:file(season,number),bytes:mock.length,status:'ready'}))};
}
async function fixture(t){
  const tmp=await fs.mkdtemp(path.join(tmpdir(),'recover-'));
  t.after(()=>fs.rm(tmp,{recursive:true,force:true}));
  const root=path.join(tmp,'短剧'),series=path.join(root,'示例');
  const dir=path.join(series,'Season 02');
  await fs.mkdir(dir,{recursive:true});
  const put=(name,content,folder=dir)=>fs.writeFile(path.join(folder,name),content);
  const manifest=(row,folder=dir)=>put(mediaName(row.season),JSON.stringify(row),folder);
  return {tmp,root,series,dir,put,manifest};
}

test('迁移后按新根目录重建，原始号码连续，恢复只读且不依赖时间戳',async t=>{
  const {tmp,root,dir,put,manifest}=await fixture(t);
  const row=make(2,[132,133]);
  for(const ep of row.episodes)await put(ep.file,mock);
  row.episodes.reverse();
  row.dir='/old';row.library={root:'/old'};
  row.cover='https://example.test/no-reload';row.source='demo';
  await manifest(row);
  const before=await recoverArchives(root);
  const restored=path.join(tmp,'新盘');
  await fs.rename(root,restored);
  const moved=path.join(restored,path.relative(root,dir));
  await fs.utimes(path.join(moved,file(2,132)),5,5);
  const {items,report}=await recoverArchives(restored);
  assert.equal(report.archives,1);
  assert.equal(report.episodes,2);
  const [task]=items;
  assert.equal(task.dir,moved);
  assert.equal(task.source,'archive');
  assert.equal(task.archiveSource,'demo');
  assert.equal(task.archiveSeriesId,'series-2');
  assert.equal(task.cover,'');
  assert(task.recovered&&task.hidden&&task.keepEpisodes&&task.archiveComplete);
  assert.equal(task.seriesId,before.items[0].seriesId);
  assert.equal(task.library.groupId,before.items[0].library.groupId);
  assert.equal(task.library.root,restored);
  assert.deepEqual(task.episodes.map(e=>[e.epId,e.number,e.index]),[['ep132',132,0],['ep133',133,1]]);
  assert.equal(task.episodes[0].modified,5000);
  assert.deepEqual(task.libraryData.directors,['导演']);
  assert.equal((await recoverArchives(restored,{known:[path.join(moved,file(2,132))]})).items.length,0);
});

test('共用目录的多季仅索引已核实的文件，排除缺集、清理项及备份；长视频可独立恢复',async t=>{
  const {root,series,put,manifest}=await fixture(t);
  const row=make(1,[1,2,3,4]);
  for(const ep of row.episodes)await put(ep.file,mock,series);
  row.episodes[1].status='cleaned';
  row.episodes[2].status='missing';
  row.episodes[3].bytes++;
  await manifest(row,series);
  const other=make(2,[5,6]);
  other.episodes.forEach(e=>{e.status='merged';e.file='';});
  other.merged={file:'示例 - S02.mp4',bytes:mock.length,episodeIds:['ep5','ep6']};
  await put(other.merged.file,mock,series);
  await put(file(2,200),mock,series);
  await manifest(other,series);
  const result=await recoverArchives(root);
  assert.equal(result.report.seasons,2);
  assert.equal(result.report.episodes,1);
  assert.equal(result.report.merged,1);
  const [a,b]=result.items.sort((a,b)=>a.library.season-b.library.season);
  assert.equal(a.library.groupId,b.library.groupId);
  assert.notEqual(a.seriesId,b.seriesId);
  assert.equal(a.library.seasonFolders,false);
  assert.deepEqual(a.episodes.map(e=>e.epId),['ep1']);
  assert(!a.archiveComplete&&!b.archiveComplete);
  assert.equal(b.merged.file,other.merged.file);
  assert.deepEqual(b.merged.episodeIds,['ep5','ep6']);
});

test('仅 NFO 时恢复剧名和分季简介，不用整剧剧情填充后续季，不推断已完结',async t=>{
  const {root,series,put}=await fixture(t);
  await put('tvshow.nfo','<tvshow><title>示例 &amp; 剧</title><plot>全剧</plot></tvshow>',series);
  await put('season.nfo','<season><seasonnumber>2</seasonnumber><title>第二季</title><plot>分季 &lt;剧情&gt;</plot><genre>情感</genre><actor><name>示例演员</name></actor></season>');
  await put(file(2,2001),mock);
  await put(file(3,1),mock);
  await put('002-第 2 集.mp4',mock);
  await put('完整视频.mp4',mock);
  const dir3=path.join(series,'Season 03');
  await fs.mkdir(dir3);
  await put(file(3,8),mock,dir3);
  const {items,report}=await recoverArchives(root);
  assert.equal(report.nfo,2);
  const [a,b]=items.sort((a,b)=>a.library.season-b.library.season);
  assert.equal(a.library.groupId,b.library.groupId);
  assert.equal(a.library.seriesName,'示例 & 剧');
  assert.equal(a.title,'第二季');
  assert.equal(a.archiveSeriesId,a.seriesId);
  assert.equal(a.libraryData.desc,'分季 <剧情>');
  assert.deepEqual(a.libraryData.tags,['情感']);
  assert.deepEqual(a.libraryData.actors,['示例演员']);
  assert.equal(b.libraryData.desc,'');
  assert(!a.finished&&!a.archiveComplete);
  assert.deepEqual(a.episodes.map(e=>e.number),[2,2001]);
});

test('不索引符号链接、硬链接、跨目录文件、无效容器及重号冲突，损坏清单不降级导入旧片',async t=>{
  const {root,dir,tmp,put,manifest}=await fixture(t);
  const row=make(2,[1,2,3,4,5,6]);
  await put('outside.mp4',mock,tmp);
  await fs.symlink(path.join(tmp,'outside.mp4'),path.join(dir,file(2,1)));
  await fs.link(path.join(tmp,'outside.mp4'),path.join(dir,file(2,2)));
  row.episodes[2].file='../../outside.mp4';
  row.episodes[3].file=path.join(tmp,'outside.mp4');
  const missingMovie=Buffer.from(mock);missingMovie.write('free',20);
  await put(file(2,5),missingMovie);
  await put(file(2,6),mock);
  await manifest(row);
  const result=await recoverArchives(root);
  assert.equal(result.report.skipped,5);
  assert.deepEqual(result.items[0].episodes.map(v=>v.number),[6]);
  assert(!result.items[0].archiveComplete);
  row.episodes[0].id=row.episodes[1].id;
  await manifest(row);
  assert.equal((await recoverArchives(root)).report.conflicts,1);
  await put('season.nfo','<season><seasonnumber>2</seasonnumber></season>');
  await put(mediaName(2),'{broken');
  assert.equal((await recoverArchives(root)).items.length,0);
  await assert.rejects(recoverArchives(root,{signal:AbortSignal.abort()}),{name:'AbortError'});
});

test('空库扫描不读取未经登记的多链接 JSON 或 NFO 文本',async t=>{
  const {root,dir,tmp,put,manifest}=await fixture(t);
  const row=make(2,[1]);
  await put(row.episodes[0].file,mock);
  await put('season.nfo','<season><seasonnumber>2</seasonnumber><plot>私有文本</plot></season>',tmp);
  await fs.link(path.join(tmp,'season.nfo'),path.join(dir,'season.nfo'));
  assert.equal((await recoverArchives(root)).items.length,0);
  await manifest(row,tmp);
  await fs.link(path.join(tmp,mediaName(2)),path.join(dir,mediaName(2)));
  assert.equal((await recoverArchives(root)).items.length,0);
});

test('外部实体、超大档案与季号不符的资料均拒绝',async t=>{
  const {root,dir,put}=await fixture(t);
  await put(file(2,1),mock);
  await put('season.nfo','<!DOCTYPE season [<!ENTITY ext SYSTEM "file:///private">]><season><seasonnumber>2</seasonnumber></season>');
  assert.equal((await recoverArchives(root)).items.length,0);
  await put('season.nfo','<season><seasonnumber>1</seasonnumber></season>');
  assert.equal((await recoverArchives(root)).items.length,0);
  await put(mediaName(2),'');
  await fs.truncate(path.join(dir,mediaName(2)),17*1024*1024);
  assert.equal((await recoverArchives(root)).items.length,0);
});

test('真实 MP4 清单恢复后可由 FFprobe 读取',{skip:spawnSync('ffmpeg',['-version']).status!==0},async t=>{
  const {root,dir,put,manifest}=await fixture(t);
  const result=spawnSync('ffmpeg',['-v','error','-f','lavfi','-i','color=s=64x96:d=0.5','-c:v','libx264','-movflags','frag_keyframe+empty_moov','-f','mp4','pipe:1']);
  assert.equal(result.status,0);
  const row=make(2,[1]);
  row.episodes[0].bytes=result.stdout.length;
  await put(row.episodes[0].file,result.stdout);
  await manifest(row);
  const {items}=await recoverArchives(root);
  const e=items[0].episodes[0];
  assert.equal(spawnSync('ffprobe',['-v','error',path.join(dir,e.file)]).status,0);
});

test('以标准文件名从同一目录的总 NFO 还原多季，忽略升级前的同名副本和临时文件',async t=>{
  const {root,series,put}=await fixture(t);
  await put('tvshow.nfo','<tvshow><title>示例</title><plot>最初一季</plot></tvshow>',series);
  await put(file(1,3),mock,series);
  await put('S02-005-第五集.mp4',mock,series);
  await put('示例 - S01E3-abcdef.mp4',mock,series);
  await put('示例 - S01E4.part.mp4',mock,series);
  const {items,report}=await recoverArchives(root);
  assert.equal(report.nfo,2);
  const [a,b]=items.sort((a,b)=>a.library.season-b.library.season);
  assert.equal(a.library.groupId,b.library.groupId);
  assert.equal(a.libraryData.desc,'最初一季');
  assert.equal(b.libraryData.desc,'');
  assert.deepEqual(a.episodes.map(e=>e.number),[3]);
  assert.deepEqual(b.episodes.map(e=>e.number),[5]);
});

test('摘要覆盖原始清单字节，拒绝把含有控制符的剧名传给合并器',async t=>{
  const {root,put,manifest}=await fixture(t);
  const row=make(2,[1]);
  await put(row.episodes[0].file,mock);
  const bytes=Buffer.from('\ufeff'+JSON.stringify(row,null,2)+'\n');
  await put(mediaName(2),bytes);
  const {items}=await recoverArchives(root);
  assert.equal(items[0].archiveDigest,createHash('sha256').update(bytes).digest('hex'));
  row.seriesName="恶意\nfile 'sample.mp4'";
  await manifest(row);
  assert.equal((await recoverArchives(root)).items.length,0);
});

test('普通与迁移后的季清单均须校验摘要，文件缺失、链接与同长度篡改均禁止合并',async t=>{
  const {root,dir,tmp,put,manifest}=await fixture(t);
  const row=make(2,[1,2]);
  for(const ep of row.episodes)await put(ep.file,mock);
  await manifest(row);
  const [restored]=(await recoverArchives(root)).items;
  const file=path.join(dir,mediaName(2));
  const st=await fs.stat(file);
  const original={...restored,recovered:false,archiveList:{complete:true,rows:row.episodes},
    archiveRecord:{complete:true,bytes:st.size,modified:st.mtimeMs,digest:restored.archiveDigest}};
  for(const item of [original,restored])assert.equal((await localMergeDetail(root,[item])).episodes.length,2);
  row.title='季 8';
  await manifest(row);
  original.archiveRecord.modified=(await fs.stat(file)).mtimeMs;
  const denied=async ()=>{
    for(const item of [original,restored])await assert.rejects(localMergeDetail(root,[item]),{code:'BAD_INPUT'});
  };
  await denied();
  await fs.unlink(file);
  await denied();
  row.title='季 2';
  await manifest(row,tmp);
  await fs.symlink(path.join(tmp,mediaName(2)),file);
  await denied();
});
