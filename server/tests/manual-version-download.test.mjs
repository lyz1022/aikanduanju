// 仅用临时片库和合成片段。成功时原位更新单个文件，失败或取消不得破坏原片。
import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import syncFS from 'node:fs';
import fs from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {setTimeout as wait} from 'node:timers/promises';
import {createDownloads} from '../downloads.mjs';
import {versionIdentity} from '../media-versions.mjs';

const source='hongguo',seriesId='7890123456789012345';
const eid=n=>String(8000000000000000000n+BigInt(n));
const memo=new Map();
function video(duration=1,size='192x108',audio='zho',tint='red'){
  const key=[duration,size,audio,tint].join(':');
  if(!memo.has(key))memo.set(key,execFileSync('ffmpeg',['-v','error','-f','lavfi','-i',
    'color=c='+tint+':size='+size+':r=10:d='+duration,
    ...(audio?['-f','lavfi','-i','anullsrc=r=44100:cl=stereo:d='+duration,'-metadata:s:a:0','language='+audio,'-c:a','aac']:[]),
    '-c:v','libx264','-threads','1','-preset','ultrafast','-movflags','frag_keyframe+empty_moov','-f','mp4','pipe:1']));
  return memo.get(key);
}
async function until(fn){
  for(let i=0;i<1200;i++){if(fn())return;await wait(10);}
  assert.fail('隔离任务超时');
}
async function fixture(t){
  const dataDir=await fs.mkdtemp(path.join(tmpdir(),'aikan-version-'));
  const detail={source,id:seriesId,title:'合成剧目',builtin:true,totalEpisodes:197,
    episodes:Array.from({length:197},(_,i)=>({id:eid(i+1),name:'第 '+(i+1)+' 集'}))};
  const state={dataDir,detail,allow:true,bytes:video(),requests:[],invalidated:[],catalog:[]};
  const provider={
    invalidate(id){state.invalidated.push(id);},
    stream:async(id,options)=>{
      state.requests.push({id,options});
      const b=state.bytes;
      return {total:b.length,codec:'h264',quality:options.quality,chunk:async(start,end)=>{
        if(state.hold)await state.hold.promise;
        return b.subarray(start,end+1);
      }};
    },
  };
  const catalog={detail:async(s,id,opts)=>{
    assert.deepEqual([s,id],[source,seriesId]);state.catalog.push(opts);return structuredClone(detail);
  }};
  t.after(async()=>{state.hold?.resolve();await state.d?.shutdown();await fs.rm(dataDir,{recursive:true,force:true});});
  state.start=async()=>{
    state.d=createDownloads({dataDir,provider,catalog,log(){}});
    state.d.setOfflinePolicy({allowVersion:(_,ep)=>state.allow&&ep.versionOffer.initiatedBy===9,protected:()=>!!state.keep,excluded:()=>!!state.excluded});
    await state.d.ready;
  };
  state.finish=()=>until(()=>!state.d.list().tasks.some(t=>['queued','running','merging'].includes(t.status)));
  await state.start();
  const {id}=await state.d.create({source,id:seriesId,mode:'selection',episodeIds:[eid(168),eid(170)],merge:false});
  await state.finish();
  assert.equal(state.d.get(id).status,'done');
  const [task]=state.d.offlineTasks();
  state.index=path.join(dataDir,'downloads','tasks.json');
  state.task=task;
  state.original=path.join(task.dir,task.episodes[0].file);
  state.other=path.join(task.dir,task.episodes[1].file);
  state.history=async()=>JSON.parse(await fs.readFile(state.index)).tasks.filter(t=>t.replacement==='revision');
  state.offers=await Promise.all(task.episodes.map(async ep=>({
    id:randomUUID(),owner:id,number:ep.number,epId:ep.epId,manual:true,automatic:false,initiatedBy:9,
    identity:await versionIdentity(dataDir,path.join(task.dir,ep.file),ep),height:108,bytes:video(3,'192x108','zho','blue').length,duration:3
  })));
  state.request=(offers=[state.offers[0]],extra={})=>state.d.replaceEpisodes({source,id:seriesId,
    mode:'revision',episodeIds:offers.map(o=>o.epId),versionOffers:offers,...extra});
  state.primary=()=>state.d.localEpisodes(source,seriesId).then(r=>r.items.find(e=>e.id===eid(168)).file);
  state.url=await state.primary();
  state.requests.length=0;state.catalog.length=0;
  state.bytes=video(3,'192x108','zho','blue');
  return state;
}

async function verifyPublished(c,bytes){
  assert.deepEqual(await fs.readFile(c.original),bytes);
  assert.deepEqual(await fs.readFile(c.other),video());
  assert.equal(await c.primary(),c.url);
  const [owner]=c.d.offlineTasks();
  assert.deepEqual(c.d.shelfTasks().map(t=>t.id),[c.task.id]);
  assert.equal(c.d.offlineTasks().length,1);
  assert.equal(owner.id,c.task.id);
  const old=c.task.episodes[0],ep=owner.episodes[0];
  for(const key of ['file','epId','name','number','index'])assert.equal(ep[key],old[key],key);
  assert.equal(ep.bytes,bytes.length);
  assert.equal(ep.modified,(await fs.lstat(c.original)).mtimeMs);
  assert.equal(ep.status,'done');
  assert.ok(!ep.retainedFile&&!ep.superseded);
  assert.deepEqual((await fs.readdir(owner.dir)).filter(f=>f.endsWith('.mp4')).sort(),
    c.task.episodes.map(e=>e.file).sort());
  const inventory=await c.d.inspectSeries(source,seriesId,c.detail);
  assert.deepEqual(inventory.done,[eid(168),eid(170)]);
  assert.deepEqual(inventory.failed,[]);
  assert.deepEqual(inventory.canceled,[]);
}

test('只替换已勾选的同 ID 分集，同画质时长可变，沿用原文件和播放路径，重启后只有一个版本',async t=>{
  const c=await fixture(t);
  const nfo=c.original.replace(/[.]mp4$/,'.nfo');
  await fs.writeFile(nfo,'保留原 NFO');
  const job=await c.request();await c.finish();
  assert.equal(c.d.get(job.id).status,'done',c.d.get(job.id).episodes[0].error);
  assert.deepEqual(c.invalidated,[eid(168)]);
  assert.deepEqual(c.requests,[{id:eid(168),options:{quality:'108p',track:false,fresh:true}}]);
  assert.ok(c.catalog.every(o=>o.verifyIdentity&&o.freshSeason&&o.metadataOnly));
  await verifyPublished(c,c.bytes);
  assert.equal(await fs.readFile(nfo,'utf8'),'保留原 NFO');
  assert.ok(Math.abs(c.d.offlineTasks()[0].episodes[0].meta.duration-3)<.2);
  await assert.rejects(c.request(),/已登记|变化|失效/);
  await c.d.shutdown();
  const [receipt]=await c.history(),[ep]=receipt.episodes;
  assert.equal(receipt.subscription,false);
  assert.equal(receipt.merge,false);
  assert.equal(ep.status,'done');
  assert.equal(ep.revisionApplied,true);
  assert.equal(ep.file,'');
  assert.ok(!ep.retainedFile&&!ep.superseded&&!ep.publishing);
  await c.start();
  await verifyPublished(c,c.bytes);
  assert.equal(c.requests.length,1);
});

test('缺少手动证据、越季、ID 变化、编号冲突、重复授权、已合并一律拒绝',async t=>{
  const c=await fixture(t),[o]=c.offers;
  await assert.rejects(c.d.create({source,id:seriesId,mode:'revision',versionOffers:c.offers}),{code:'PROTECTED'});
  await assert.rejects(c.request([]));
  await assert.rejects(c.request(undefined,{source:'hema'}));
  await assert.rejects(c.request(undefined,{versionOffers:null}));
  await assert.rejects(c.request(undefined,{episodeIds:[eid(170)]}));
  await assert.rejects(c.request([o,o]));
  await assert.rejects(c.request([o,{...c.offers[1],initiatedBy:8}]));
  for(const change of [{initiatedBy:undefined},{initiatedBy:-1},{initiatedBy:8},{owner:'other'},{number:170},{identity:'stale'},{manual:false},{automatic:true},
    {epId:eid(171),number:171},{height:-1},{height:0},{duration:NaN},{duration:0},{bytes:-1},{bytes:0}])
    await assert.rejects(c.request([{...o,...change}]));
  for(const key of ['provisional','directoryPending','orderPending','numberConflict','countDisputed']){
    c.detail[key]=true;await assert.rejects(c.request());delete c.detail[key];
  }
  c.detail.episodes[167].id='another';await assert.rejects(c.request());c.detail.episodes[167].id=eid(168);
  c.detail.episodes[167].name='第 170 集';await assert.rejects(c.request());c.detail.episodes[167].name='第 168 集';
  c.excluded=true;await assert.rejects(c.request());c.excluded=false;
  c.keep=true;await assert.rejects(c.request());c.keep=false;
  c.allow=false;await assert.rejects(c.request());c.allow=true;
  c.d.shelfTasks()[0].merged.status='done';
  await assert.rejects(c.request(),/已合并/);
  assert.equal(c.requests.length,0);assert.equal((await c.history()).length,0);
});

test('降画质、丢音轨、无声、平台时长不符和内容相同的文件不能覆盖或触发自动重试',async t=>{
  const c=await fixture(t);
  for(const [bytes,duration,reason] of [[video(3,'96x54'),3,/分辨率/],[video(3,'192x108','eng'),3,/音轨/],
    [video(3,'192x108',''),3,/校验|音轨/],[video(3),8,/时长/],[video(),1,/相同/]]){
    c.bytes=bytes;
    const request=await c.request([{...c.offers[0],id:randomUUID(),duration,bytes:bytes.length}]);await c.finish();
    const job=c.d.get(request.id);
    assert.equal(job.status,'failed');
    assert.match(job.episodes[0].error,reason);
    assert.deepEqual(await fs.readFile(c.original),video());
    const report=await c.d.inspectSeries(source,seriesId,c.detail);
    assert.deepEqual(report.failed,[]);assert.deepEqual(report.canceled,[]);
    assert.deepEqual(report.done,[eid(168),eid(170)]);
    assert.equal(await c.primary(),c.url);
  }
  assert.deepEqual(await fs.readFile(c.original),video());
});

test('已取消的换片不纳入订阅，手动重试重查目录和原片，其他集不重下',async t=>{
  const c=await fixture(t);
  c.hold=Promise.withResolvers();
  const job=await c.request();
  await until(()=>c.requests.length===1);
  const canceled=c.d.cancel(job.id);
  await until(()=>c.d.get(job.id).status==='canceled');
  c.hold.resolve();await canceled;await c.finish();
  const report=await c.d.inspectSeries(source,seriesId,c.detail);
  assert.deepEqual(report.failed,[]);assert.deepEqual(report.canceled,[]);
  assert.equal(await c.primary(),c.url);
  c.allow=false;
  await c.d.retry(job.id);await c.finish();
  assert.equal(c.requests.length,1);
  assert.equal(c.d.get(job.id).status,'failed');
  c.allow=true;c.detail.episodes[167].id='changed';
  await c.d.retry(job.id);await c.finish();
  assert.equal(c.requests.length,1);
  assert.equal(c.d.get(job.id).status,'failed');
  c.detail.episodes[167].id=eid(168);
  await c.d.retry(job.id);await c.finish();
  assert.equal(c.requests.length,2);
  assert.equal(c.d.get(job.id).status,'done');
  assert.equal(await c.primary(),c.url);
  assert.deepEqual(c.invalidated,[eid(168),eid(168)]);
  await verifyPublished(c,c.bytes);
});

test('同时选择两集，下载中原片变化只阻止该集，另一集仍按原名更新',async t=>{
  const c=await fixture(t);
  c.hold=Promise.withResolvers();
  const request=await c.request(c.offers);
  await until(()=>c.requests.length===1);
  await fs.rename(c.original,c.original+'.kept');
  await fs.writeFile(c.original,video());
  c.hold.resolve();await c.finish();
  const job=c.d.get(request.id);
  assert.equal(job.status,'done');
  assert.equal(job.episodes.length,2);
  assert.equal(job.episodes[0].status,'failed');
  assert.deepEqual(await fs.readFile(c.original),video());
  assert.match(job.episodes[0].error,/原片|文件或目录已变化/);
  assert.equal(job.episodes[1].status,'done');
  assert.deepEqual(await fs.readFile(c.other),c.bytes);
  assert.equal(job.episodes[1].file,'');
  const history=await c.d.downloadSummary(null,false,null,null,true);
  assert.deepEqual(history.tasks.find(t=>t.id===job.id).revisionEpisodes,{applied:'170',remaining:'168'});
  assert.deepEqual(await fs.readFile(c.original+'.kept'),video());
});

test('手动换片下载中撤销授权，不发布文件且继续播放原片',async t=>{
  const c=await fixture(t);
  c.hold=Promise.withResolvers();
  const request=await c.request();
  await until(()=>c.requests.length===1);
  c.allow=false;
  c.hold.resolve();await c.finish();
  const job=c.d.get(request.id);
  assert.equal(job.status,'failed');
  assert.match(job.episodes[0].error,/授权/);
  assert.deepEqual(await fs.readFile(c.original),video());
  assert.equal(await c.primary(),c.url);
});

const digest=b=>createHash('sha256').update(b).digest('hex');
for(const [phase,title] of [
  ['before','原子改名前中断，旧片继续有效'],
  ['after','原子改名完成但索引未提交，按新片凭据完成登记'],
  ['unrelated','同名文件与新旧凭据都不匹配，停止接管并保留现场']
])test('中断恢复 · '+title,async t=>{
  const c=await fixture(t);
  const rename=syncFS.renameSync;
  let snapshot,temporary;
  // 仅截取本测试临时目录内目标视频的实际发布意图，不伪造索引或修改原库。
  const interceptor=t.mock.method(syncFS,'renameSync',function(from,to){
    if(to===c.original){
      snapshot=syncFS.readFileSync(c.index);
      temporary=from;
      if(phase==='before')throw Object.assign(new Error('模拟改名前中断'),{code:'EIO'});
    }
    return rename(from,to);
  });
  const request=await c.request();await c.finish();
  interceptor.mock.restore();
  assert.ok(snapshot,c.d.get(request.id).episodes[0].error);
  assert.equal(path.dirname(temporary),path.dirname(c.original));
  assert.match(temporary,/[.]part$/);
  const job=JSON.parse(snapshot).tasks.find(t=>t.id===request.id);
  const [ep]=job.episodes,p=ep.publishing;
  assert.equal(p.revision,true);
  assert.equal(p.id,eid(168));assert.equal(p.file,ep.file);
  assert.equal(p.original.file,path.basename(c.original));
  assert.equal(p.original.digest,digest(video()));
  assert.equal(p.digest,digest(c.bytes));
  assert.equal(ep.versionOffer.initiatedBy,9);
  await c.d.shutdown();
  await fs.writeFile(c.index,snapshot);
  if(phase==='unrelated'){
    const external=Buffer.from(c.bytes);external[external.length-1]^=1;
    await fs.writeFile(c.original,external);
    await c.start();
    assert.equal(c.d.migrationStatus().frozen,true);
    assert.ok(c.d.migrationStatus().storageError);
    assert.deepEqual(await fs.readFile(c.original),external);
    assert.ok((await c.history())[0].episodes[0].publishing);
    return;
  }
  await c.start();
  await verifyPublished(c,phase==='after'?c.bytes:video());
  const [receipt]=await c.history(),[row]=receipt.episodes;
  assert.equal(row.publishing,undefined);
  assert.equal(row.revisionApplied===true,phase==='after');
  if(phase==='after'){
    assert.equal(row.status,'done');
    assert.equal(row.file,'');
  }
  assert.equal(c.requests.length,1);
});

test('实际下载列表独立显示换片进度，补档、重启后原任务仍登记唯一的分季 JSON',async t=>{
  const c=await fixture(t);
  const before=c.task.archiveRecord;
  assert.ok(before?.path);
  const summary=async id=>{
    const rows=await c.d.downloadSummary(null,false,null,null,true);
    const receipt=rows.tasks.find(r=>r.id===id);
    assert.equal(receipt?.replacement,'revision');
    assert.deepEqual(receipt.memberIds,[id]);
    assert.deepEqual(receipt.revisionEpisodes,receipt.progress.done?
      {applied:'168',remaining:''}:{applied:'',remaining:'168'});
    return receipt.progress;
  };
  c.hold=Promise.withResolvers();
  const {id}=await c.request();await until(()=>c.requests.length===1);
  assert.equal((await summary(id)).done,0);
  c.hold.resolve();await c.finish();
  const done=await summary(id);
  assert.equal(done.total,1);assert.equal(done.done,1);assert.equal(done.percent,100);
  const check=async()=>{
    const [owner]=c.d.shelfTasks();
    assert.equal(owner.archiveRecord?.path,before.path);
    const json=JSON.parse(await fs.readFile(before.path,'utf8'));
    const e=json.episodes.find(e=>e.number===168);
    assert.equal(e.file,path.basename(c.original));
    assert.equal(e.bytes,c.bytes.length);assert.ok(Math.abs(e.duration-3)<.2);
    assert.equal(json.episodes.filter(e=>e.number===168).length,1);
    assert.equal((await c.history())[0].archiveRecord,undefined);
  };
  await check();
  await c.d.withOfflineLock(source,seriesId,async({tasks,group})=>{
    assert.deepEqual(tasks.map(t=>t.id),[c.task.id]);
    assert.deepEqual(group.map(t=>t.id),[c.task.id]);
    await c.d.syncArchive(tasks[0]);
  });
  await check();await c.d.shutdown();await c.start();await check();
});

test('原路径有额外的硬链接时禁止覆盖',async t=>{
  const c=await fixture(t);
  const duplicate=c.original+'.duplicate';
  await fs.link(c.original,duplicate);
  await assert.rejects(c.request(),/变化|失效/);
  assert.deepEqual(await fs.readFile(c.original),video());
  assert.deepEqual(await fs.readFile(duplicate),video());
});

test('确认后红果再次换片，取流大小已不同，不接管未确认的文件',async t=>{
  const c=await fixture(t);
  const reviewed=c.offers[0];
  const job=await c.request([{...reviewed,bytes:reviewed.bytes+1}]);
  await c.finish();
  const result=c.d.get(job.id);
  assert.equal(result.status,'failed');
  assert.match(result.episodes[0].error,/平台文件已再次变化/);
  await verifyPublished(c,video());
});

test('换片只更新新回执的处理日期，旧版被推到今天的整季记录按独立证据还原，后续操作仍按新时间',async t=>{
  const c=await fixture(t);
  const {id,updatedAt}=c.task;
  const job=await c.request();await c.finish();
  assert.equal(c.d.get(job.id).status,'done');
  assert.equal(c.d.get(id).updatedAt,updatedAt);
  await c.d.shutdown();
  const data=JSON.parse(await fs.readFile(c.index));
  const owner=data.tasks.find(t=>t.id===id),receipt=data.tasks.find(t=>t.id===job.id);
  const prior=receipt.createdAt-2*86400000;
  owner.createdAt=prior-60000;
  owner.mediaProcessedAt=prior;
  owner.updatedAt=receipt.updatedAt;
  const reload=async expected=>{
    await fs.writeFile(c.index,JSON.stringify(data));await c.start();
    for(const grouped of [false,true]){
      const summary=await c.d.downloadSummary(null,false,null,null,grouped);
      assert.equal(summary.tasks.length,2);
      assert.equal(summary.tasks.find(t=>t.id===id).processedAt,expected);
      const r=summary.tasks.find(t=>t.id===job.id);
      assert.equal(r.processedAt,receipt.updatedAt);
      assert.equal(r.progress.done,1);
    }
    await c.d.shutdown();
  };
  await reload(prior);
  owner.updatedAt=receipt.updatedAt+100;
  await reload(owner.updatedAt);
  owner.updatedAt=receipt.updatedAt;
  receipt.episodes[0].modified++;
  await reload(owner.updatedAt);
});
