import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {execFileSync,spawnSync} from 'node:child_process';
import fs from 'node:fs/promises';
import {setTimeout as wait} from 'node:timers/promises';
import {createDownloads} from '../downloads.mjs';
import {createOffline} from '../offline.mjs';
import {openDb} from '../db.mjs';
import {createCovers} from '../covers.mjs';
import {createPosterRepair} from '../poster-repair.mjs';
import {toJpeg} from '../library-metadata.mjs';
import {digest} from '../archive-replace.mjs';
import {inspectSeasonArchive} from '../season-archive.mjs';

const media={timeout:30000,skip:spawnSync('ffmpeg',['-version']).status!==0&&'需要 FFmpeg'};
const image=color=>execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','color=c='+color+':s=160x200',
  '-frames:v','1','-c:v','png','-f','image2pipe','pipe:1']);
const source='hongguo',id='19736',key={source,seriesId:id};

test('核对封面只取本次同一来源、同一剧号的图片，不借用列表缓存或同名剧',async()=>{
  const seen=[],images=[Buffer.from('old'),Buffer.from('new')];
  const covers=createCovers({get:id=>({id,builtin:true})},async(src,url,emit)=>{
    seen.push([src,url]);
    emit('20181',Buffer.from('other'));
    if(images.length)emit(id,images.shift());
  });
  covers.attach({id:'huangguo',builtin:true},{id,title:'旧名'},{vod_cover_page:'/ai-duanju/'});
  assert.equal((await covers.get('huangguo',id)).jpeg.toString(),'old');
  const fresh={fresh:true,title:'新名'};
  assert.equal((await covers.get('huangguo',id,fresh)).jpeg.toString(),'new');
  assert.equal(seen[1][1],'/search/video/'+encodeURIComponent('新名')+'/');
  await assert.rejects(covers.get('huangguo',id,fresh),{code:'NOT_FOUND'});
});

async function setup(t,checkpoint) {
  const root=await fs.mkdtemp(path.join(tmpdir(),'poster-repair-'));
  const db=openDb(root),sample=path.join(root,'video.mp4');
  execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','testsrc2=s=160x240:d=2','-c:v','libx264','-movflags','+faststart',sample]);
  const video=await fs.readFile(sample),detail={source,id,builtin:true,finished:true,subscriptionComplete:true,
    totalEpisodes:1,title:'测试样本',desc:'旧简介',tags:['科幻'],cover:'/api/cover?',episodes:[{id:'e',name:'第1集'}]};
  const state={jpeg:null,downloads:0,detail};
  const catalog={async detail(){return structuredClone(detail);},
    async cover(){if(!state.jpeg)throw new Error('no poster');return {jpeg:state.jpeg};}};
  const provider={async stream(){state.downloads++;return {codec:'h264',quality:'720p',total:video.length,chunk:async()=>video};},
    async quality(){return {tiers:[{height:720}]};}};
  const downloads=createDownloads({dataDir:root,provider,catalog,log(){}});
  await downloads.ready;
  await downloads.setSettings({subdir:'shorts'});
  const offline=createOffline({db,dataDir:root,catalog,downloads,canManage:true,checkpoint});
  t.after(async()=>{offline.stop();db.close();await fs.rm(root,{recursive:true,force:true,maxRetries:3});});
  await downloads.create({source,id,mode:'selection',episodeIds:['e'],merge:false});
  while(downloads.list().tasks.some(x=>x.status==='queued'||x.status==='running'))await wait(20);
  const [o]=downloads.offlineTasks();
  assert.equal(o.status,'done');
  const files=o.metadata.filter(m=>m.path.endsWith('.jpg'));
  assert.equal(files.length,4);
  assert(files.every(r=>r.origin==='frame' && r.digest===files[0].digest));
  const invoke=async(op,extra={},uid=0)=>offline.action(uid,op,{...key,...extra});
  async function repair(){
    const {jobId}=await invoke('archive');
    while(offline.job(0,jobId).status==='running')await wait(10);
    const job=offline.job(0,jobId);
    assert.equal(job.report.failed,0,JSON.stringify(job.report.problems));
    return job.report;
  }
  return {root,files,dir:o.dir,o,state,downloads,invoke,repair,offline,video};
}

test('真实下载抽帧缺图，单季自动复原并换版本，正式图与说明各自确认，补档不重下',media,async t=>{
  const {root,files,dir,o,state,downloads,invoke,repair,offline,video}=await setup(t);
  const season=async(view='season')=>(await offline.list(0,{view,...key})).items[0];
  const old=await season();
  const other=path.join(root,'saved-link.jpg');
  await fs.link(files[0].path,other);
  assert.equal((await repair()).poster.state,'unavailable');
  state.jpeg=image('blue');state.detail.year='2026';
  const first=await repair();
  assert.equal(first.poster.state,'updated');
  assert(first.poster.frame);
  assert.equal(first.poster.updated,4);
  assert.equal((await season()).year,'2026');
  assert.match(await fs.readFile(path.join(dir,'season.nfo'),'utf8'),/<year>2026<\/year>/);
  assert.equal(digest(await fs.readFile(other)),files[0].digest);
  const now=await season();
  assert.notEqual(now.cover,old.cover);
  assert.equal((await season('shelf')).cover,now.cover);
  assert.equal((await downloads.downloadGroups()).tasks[0].localCover,now.cover);
  assert.equal((await downloads.downloadSummary()).tasks[0].cover,now.cover);
  assert.equal(downloads.offlineTasks()[0].updatedAt,o.updatedAt);
  const original=await fs.readFile(files[0].path);
  assert.equal((await repair()).poster.state,'unchanged');
  state.jpeg=image('yellow');
  state.detail.desc='新简介';
  state.detail.tags=['古装','科幻'];
  const {poster,fields}=await repair();
  assert.equal(poster.state,'review');
  assert.match(poster.candidate,/^data:image\/jpeg;base64,/);
  assert.deepEqual(await fs.readFile(files[0].path),original);
  assert.equal((await season()).desc,'旧简介');
  assert.equal(fields.changes.length,2);
  await assert.rejects(invoke('posterapply',{token:poster.token},2));
  assert.equal((await invoke('posterapply',{token:poster.token})).updated,4);
  await assert.rejects(invoke('posterapply',{token:poster.token}));
  assert.equal((await season()).desc,'旧简介');
  assert.equal((await invoke('fieldsapply',{token:fields.token})).updated,2);
  assert.equal((await season()).desc,'新简介');
  assert.match(await fs.readFile(path.join(dir,'season.nfo'),'utf8'),/<plot>新简介<\/plot>/);
  const record=downloads.offlineTasks()[0].archiveRecord;
  const doc=JSON.parse(await fs.readFile(record.path));
  assert.deepEqual(doc.tags,['古装','科幻']);
  assert.equal(doc.desc,'新简介');
  assert.equal((await inspectSeasonArchive({root,owners:downloads.offlineTasks()})).archive,'ok');
  assert.equal(state.downloads,1);
  assert.deepEqual(await fs.readFile(path.join(dir,o.episodes[0].file)),video);
});

test('旧任务无标记按原 MP4 复现截图，非截图预览需确认，手改及索引写失败保留原件',media,async t=>{
  const {root,o,files}=await setup(t);
  const original=files[0].digest,owners=[o];
  for(const r of o.metadata){delete r.digest;delete r.origin;}
  const jpeg=await toJpeg(image('yellow'),'ffmpeg',false);
  let clock=100000;
  const save=async()=>{}, api=createPosterRepair({root,ffmpeg:'ffmpeg',clock:()=>clock,allTasks:()=>owners,
    locked:(s,i,fn)=>fn({tasks:owners,save})});
  const review=(opts={})=>api.review({uid:1,owners,save,jpeg,...opts});
  const old=structuredClone(o);
  await assert.rejects(review({save:async rollback=>{rollback();throw new Error('写失败');}}),/写失败/);
  assert.deepEqual(o,old);
  for(const r of files)assert.equal(digest(await fs.readFile(r.path)),original);
  const fresh=await review();
  assert.equal(fresh.frame,true);
  assert.equal(fresh.updated,4);
  const blue=await toJpeg(image('blue'),'ffmpeg',false);
  const preview=await review({jpeg:blue});
  assert.equal(preview.state,'review');
  clock+=120001;
  await assert.rejects(api.apply(1,source,id,preview.token));
  const token=(await review({jpeg:blue})).token;
  const primary=path.join(o.dir,'poster.jpg');
  await fs.writeFile(primary,image('red'));
  await assert.rejects(api.apply(1,source,id,token));
  assert.equal((await review({jpeg:blue})).state,'protected');
  assert.deepEqual(await fs.readFile(primary),image('red'));
  assert(!(await fs.readdir(o.dir)).some(n=>n.startsWith('.aikan-art-')));
});

test('手动只补缺和不匹配来源均不覆盖已有图，分季与整剧受管副本不串季',media,async t=>{
  const {files,root,o,state,downloads,repair,invoke,offline}=await setup(t);
  state.jpeg=image('blue');
  const {jobId}=await invoke('backfill');
  while(offline.job(0,jobId).status==='running')await wait(10);
  assert.equal(offline.job(0,jobId).status,'done');
  for(const r of files)assert.equal(digest(await fs.readFile(r.path)),r.digest);
  state.detail.title='另一剧';
  assert.equal((await repair()).poster.state,'unavailable');
  for(const r of files)assert.equal(digest(await fs.readFile(r.path)),r.digest);
  const other={...o,id:'other',dir:path.join(o.library.seriesDir,'Season 02'),library:{...o.library,season:2},metadata:[]};
  const owners=downloads.offlineTasks();
  const api=createPosterRepair({root,ffmpeg:'ffmpeg',allTasks:()=>[...owners,other]});
  const report=await api.review({uid:1,owners,save:async()=>{},jpeg:await toJpeg(state.jpeg,'ffmpeg',false)});
  assert.equal(report.updated,3);
  const series=path.join(o.library.seriesDir,'poster.jpg');
  assert.equal(digest(await fs.readFile(series)),files[0].digest);
});

test('主图丢失时按其余受管截图补回后仍能自动换图；全缺时只新增',media,async t=>{
  const {dir,state,files,repair}=await setup(t);
  await fs.unlink(path.join(dir,'poster.jpg'));
  state.jpeg=image('green');
  const first=await repair();
  assert.equal(first.poster.state,'updated');
  assert.equal(first.poster.updated,4);
  for(const r of files)await fs.unlink(r.path);
  const next=await repair();
  assert.equal(next.addedPosters,1);
  assert.equal(next.poster.state,'added');
  assert.equal((await repair()).poster.state,'unchanged');
  assert.equal(state.downloads,1);
});

test('巡检无平台候选时补回的主图与受管截图逐字一致，之后可同时换四张',media,async t=>{
  const {files,downloads,state,repair}=await setup(t);
  for(const r of files)if(path.basename(r.path)==='poster.jpg')await fs.unlink(r.path);
  await downloads.withOfflineLock(source,id,({tasks})=>{tasks[0].mediaStatus.checkedAt=0;});
  await downloads.media.tick();
  for(const r of files)assert.equal(digest(await fs.readFile(r.path)),r.digest);
  state.jpeg=image('red');
  const {poster}=await repair();
  assert.equal(poster.state,'updated');
  assert.equal(poster.updated,4);
  for(const r of files)assert.notEqual(digest(await fs.readFile(r.path)),r.digest);
  assert.equal((await repair()).poster.state,'unchanged');
  assert.equal(state.downloads,1);
});

test('保留季号不符的 NFO，补档报告明确列出待处理项',media,async t=>{
  const {dir,downloads,repair}=await setup(t);
  const file=path.join(dir,'season.nfo'),xml='<season><seasonnumber>2</seasonnumber></season>';
  await fs.writeFile(file,xml);
  const report=await repair();
  assert.equal(report.problems.length,1);
  assert.match(report.problems[0].reason,/分季 NFO/);
  assert.equal(downloads.offlineTasks()[0].mediaStatus.state,'pending');
  assert.equal(await fs.readFile(file,'utf8'),xml);
});

test('逐季核实只读，截图仅换对应受管副本，海报变更不得同步 NFO、档案或重下视频',media,async t=>{
  let checkpoints=0;
  const {o,state,dir,files,invoke}=await setup(t,async()=>{checkpoints++;return {pending:false};});
  const check=()=>invoke('postercheck'),fill=proof=>invoke('posterfill',{proof});
  const names=[...o.metadata.filter(m=>m.path.endsWith('.nfo')).map(m=>m.path),o.archiveRecord.path,path.join(dir,o.episodes[0].file)];
  const readAll=()=>Promise.all(names.map(async p=>digest(await fs.readFile(p))));
  const original=await readAll(),before=await check();
  assert.equal(before.state,'frame');
  assert.equal(before.decoded,true);
  assert.equal(before.origin,'frame');
  assert.equal(before.copies,4);
  assert.equal(before.missing,0);
  assert.equal(before.originalDigest,files[0].digest);
  assert.match(before.proof,/^[0-9a-f]{64}$/);
  assert.equal((await fill(before.proof)).state,'unavailable');
  state.jpeg=image('green');
  state.detail.year='2026';
  state.detail.title='另一剧';
  assert.equal((await fill(before.proof)).state,'unavailable');
  state.detail.title='测试样本';
  assert.equal(checkpoints,0);
  await assert.rejects(fill(''),{code:'BAD_INPUT'});
  const published=await fill(before.proof);
  assert.equal(published.state,'updated');
  assert.equal(published.updated,4);
  assert.equal(published.added,0);
  assert.equal(checkpoints,1);
  const after=await check();
  assert.equal(after.state,'ok');
  assert.equal(after.origin,'source');
  assert.equal(after.copies,4);
  assert.equal(after.decoded,true);
  assert.notEqual(after.originalDigest,before.originalDigest);
  state.jpeg=image('red');
  await assert.rejects(fill(before.proof),{code:'BAD_INPUT'});
  assert.equal((await check()).originalDigest,after.originalDigest);
  assert.equal(checkpoints,1);
  assert.deepEqual(await readAll(),original);
  assert.equal(state.downloads,1);
});

test('图组部分或全部缺失只补海报，不借用别剧图，保留手工和待核文件',media,async t=>{
  const {o,state,dir,files,invoke}=await setup(t);
  const check=()=>invoke('postercheck'),fill=proof=>invoke('posterfill',{proof});
  const nfo=path.join(dir,'season.nfo'),manifest=await fs.readFile(o.archiveRecord.path);
  await fs.unlink(nfo);
  for(const r of files)await fs.unlink(r.path);
  const missing=await check();
  assert.equal(missing.state,'missing');
  assert.equal(missing.decoded,false);
  assert.equal(missing.missing,4);
  state.jpeg=image('yellow');
  assert.equal((await fill(missing.proof)).added,4);
  const published=await check();
  assert.equal(published.state,'ok');
  const primary=path.join(dir,'poster.jpg');
  await fs.unlink(primary);
  const partial=await check();
  assert.equal(partial.state,'missing');
  assert.equal(partial.missing,1);
  assert.equal(partial.decoded,true);
  state.jpeg=null;
  assert.equal((await fill(partial.proof)).added,1);
  assert.equal(digest(await fs.readFile(primary)),published.originalDigest);
  assert.deepEqual(await fs.readFile(o.archiveRecord.path),manifest);
  await assert.rejects(fs.stat(nfo),{code:'ENOENT'});
  await fs.unlink(primary);
  const old=await check();
  const hand=image('red');
  await fs.writeFile(primary,hand);
  assert.equal((await check()).state,'protected');
  await assert.rejects(fill(old.proof),{code:'BAD_INPUT'});
  assert.deepEqual(await fs.readFile(primary),hand);
  await fs.writeFile(primary,Buffer.alloc(0));
  assert.equal((await check()).state,'protected');
  assert.equal((await fs.stat(primary)).size,0);
});

test('只补历史海报逐项核实权限、检查点及落盘前文件身份',media,async t=>{
  let pending=true,allowed=true;
  const {offline,files,state,invoke}=await setup(t,async()=>{if(!pending)allowed=false;return {pending};});
  const guard=Object.assign(()=>allowed,{permit:()=>true,localPermit:()=>true,localExclusive:()=>false});
  const {proof}=await invoke('postercheck');
  state.jpeg=image('blue');
  const run=()=>offline.action(0,'posterfill',{...key,proof},null,null,guard);
  await assert.rejects(run(),{code:'PROTECTED'});
  guard.localExclusive=()=>true;
  await assert.rejects(run(),{code:'PROTECTED'});
  pending=false;
  await assert.rejects(run(),{code:'PROTECTED'});
  for(const r of files)assert.equal(digest(await fs.readFile(r.path)),r.digest);
});

test('历史核验不复活已清空的季，也不得创建或覆盖存在手工替代名的海报',media,async t=>{
  const {o,dir,files,invoke}=await setup(t);
  for(const r of files)await fs.unlink(r.path);
  await fs.writeFile(path.join(dir,'poster.png'),Buffer.alloc(0));
  assert.equal((await invoke('postercheck')).state,'protected');
  await fs.unlink(path.join(dir,'poster.png'));
  await fs.unlink(path.join(dir,o.episodes[0].file));
  await assert.rejects(invoke('postercheck'),{code:'BAD_INPUT'});
});

test('补图建立检查点后若其他操作写入同名文件，原件及索引保留，不能部分提交',media,async t=>{
  let moved;
  const {downloads,files,dir,state,invoke}=await setup(t,async()=>moved());
  const original=files[0].digest,hand=image('red'),primary=path.join(dir,'poster.jpg');
  state.jpeg=image('teal');
  await fs.unlink(primary);
  const check=await invoke('postercheck');
  assert.equal(check.state,'frame');
  assert.equal(check.missing,1);
  moved=async()=>{await fs.writeFile(primary,hand);};
  await assert.rejects(invoke('posterfill',{proof:check.proof}),{code:'BAD_INPUT'});
  assert.deepEqual(await fs.readFile(primary),hand);
  for(const r of downloads.offlineTasks()[0].metadata.filter(r=>r.path.endsWith('.jpg')))assert.equal(r.digest,original);
  moved=async()=>{};
  await fs.unlink(primary);
  const result=await invoke('posterfill',{proof:check.proof});
  assert.equal(result.added,1);
  assert.equal(result.updated,3);
  const after=await invoke('postercheck');
  assert.equal(after.copies,4);
  assert.equal(after.origin,'source');
});

test('旧图判断按受管字节及本地重新抽帧，不以尺寸或失效录像推断',media,async t=>{
  const {downloads,invoke,dir,o,video}=await setup(t);
  await downloads.withOfflineLock(source,id,({tasks})=>{
    for(const m of tasks[0].metadata.filter(r=>r.path.endsWith('.jpg'))){delete m.origin;delete m.digest;}
  });
  const checked=await invoke('postercheck');
  assert.equal(checked.origin,'legacy');
  assert.equal(checked.state,'frame');
  const file=path.join(dir,o.episodes[0].file);
  await fs.writeFile(file,Buffer.alloc(video.length));
  const st=await fs.stat(file);
  await downloads.withOfflineLock(source,id,({tasks})=>{tasks[0].episodes[0].modified=st.mtimeMs;});
  assert.equal((await invoke('postercheck')).state,'protected');
});
