import test from 'node:test';
import fs from 'node:fs/promises';
import {existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {execFileSync,spawnSync,spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {setTimeout as wait} from 'node:timers/promises';
import assert from 'node:assert/strict';
import {createDownloads} from '../downloads.mjs';
import {openDb} from '../db.mjs';
import {createOffline} from '../offline.mjs';
const script=fileURLToPath(import.meta.url),here=tmpdir();
const ffmpeg=spawnSync('ffmpeg',['-version']).status===0 && spawnSync('ffprobe',['-version']).status===0;
const source='hongguo',id='1234567890123456789', [A,B,C]=['1100000000000000001','1100000000000000002','1100000000000000003'];
const detail=(n=3)=>({id,source,title:'合成样本',builtin:true,finished:true,subscriptionComplete:true,totalEpisodes:n,
  episodes:[A,B,C].slice(0,n).map((id,i)=>({id,name:'第'+(i+1)+'集'}))});
const sel=(...episodeIds)=>({source,id,mode:'selection',episodeIds,merge:false});
const name=x=>({[A]:'A',[B]:'B',[C]:'C'})[x]??x;
const temp=async()=>fs.mkdtemp(path.join(here,'aikan-resilience-'));
const fileAt=root=>path.join(root,'downloads/tasks.json');
const read=async root=>JSON.parse(await fs.readFile(fileAt(root),'utf8'));
async function until(test){for(let i=0;i<800;i++){if(await test())return;await wait(10)}throw Error('timeout')}
async function finish(m,job){
  const p=job.id;
  await until(()=>!['running','queued','merging'].includes(m.get(p).status));
  await until(async()=> (await read(m.getSettings().base)).tasks.find(x=>x.id===p)?.status===m.get(p).status);
  return m.get(p)
}
async function init(root,keepEpisodes=true){
  assert.equal(path.dirname(root),path.resolve(here));
  await fs.mkdir(path.join(root,'downloads'),{recursive:true});
  await fs.writeFile(path.join(root,'downloads/settings.json'),JSON.stringify({subdir:'shorts',library:{keepEpisodes,nfo:false,poster:false,fanart:false}}));
  execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','color=s=64x96:r=12:d=1:c=green','-threads','1','-c:v','libx264','-movflags','+faststart',path.join(root,'fixture.mp4')]);
}
async function open(root,opts={},n=3) {
  assert.equal(path.dirname(root),path.resolve(here));
  const calls=[],events=[],clip=await fs.readFile(path.join(root,'fixture.mp4'));
  const catalog={async detail(){return detail(n)}};
  const provider={async stream(e){calls.push(name(e));return {codec:'h264',quality:'1080p',total:clip.length,chunk:async(a,b)=>clip.subarray(a,b+1)}}};
  const m=createDownloads({dataDir:root,catalog,provider,migrationMode:'v2',log:line=>events.push(JSON.parse(line).event),...opts});
  await m.ready;
  return {m,calls,events,clip,catalog,provider};
}

const phase=process.argv[2];
if(phase){
  const root=process.argv[3];assert.equal(path.dirname(root),path.resolve(here));assert.match(path.basename(root),/^aikan-resilience-[a-zA-Z0-9]+$/);
  const {m,catalog,provider}=await open(root,{},2);
  if(phase==='clean'){
    const db=openDb(root);
    const offline=createOffline({db,catalog,provider,dataDir:root,downloads:m,canManage:true});
    await finish(m,await m.create(sel(A,B)));
    const {token}=await offline.action(0,'preview',{groups:[{source,seriesId:id,ids:[A]}]});
    const unlink=fs.unlink;
    fs.unlink=async(file)=>{if(file.endsWith('E01.mp4'))process.exit(83);return unlink(file)};
    await offline.action(0,'confirm',{token});
    throw Error('cut not reached')
  }
  const unlink=fs.unlink;
  fs.unlink=async function(file){
    await unlink(file);
    if(phase==='publish' && file.endsWith('.part'))process.exit(81);
    if(phase==='prune' && file.endsWith('E01.mp4'))process.exit(82);
  };
  await finish(m,await m.create(phase==='publish'?sel(A):{...sel(A,B),merge:true}));
  throw Error('cut not reached');
}
async function cut(root,mode){
  const env={...process.env}; delete env.NODE_TEST_CONTEXT;
  const r=spawnSync(process.execPath,[script,mode,root],{env,cwd:here,timeout:15000,encoding:'utf8'});
  assert.equal(r.status,mode==='publish'?81:mode==='prune'?82:83,r.stderr);
}

function scenario(title,run) {
  test(title,{skip:!ffmpeg && '需要 FFmpeg、FFprobe',timeout:30000},async t=>{
    const root=await temp();
    const {open,rename}=fs;
    t.after(async()=>{
      fs.open=open;fs.rename=rename;
      await fs.rm(root,{recursive:true,force:true,maxRetries:3});
    });
    await run(root,t);
  });
}
scenario('D1 发布后索引保存前退出，只认领原成品，二次启动不重下',async root=>{
  await init(root);await cut(root,'publish');
  const first=(await read(root)).tasks[0],file=path.join(first.dir,first.episodes[0].file);
  for(let n=0;n<2;n++){
    const {m,clip,calls}=await open(root,{},2);
    assert.deepEqual(await fs.readFile(file),clip);
    assert.deepEqual((await m.inspectSeries(source,id,detail(2))).done,[A]);
    assert.deepEqual(calls,[]);
  }
});
scenario('D1 发布后同名文件被替换，不能认领或自动再取流',async root=>{
  await init(root);await cut(root,'publish');
  const first=(await read(root)).tasks[0],file=path.join(first.dir,first.episodes[0].file);
  await fs.rename(file,file+'.saved');await fs.writeFile(file,'different');
  const {m,calls}=await open(root,{deferQueueStart:true},2);
  await assert.rejects(m.retry(first.id),{code:'PROTECTED'});
  assert.deepEqual(calls,[]);assert.equal(await fs.readFile(file,'utf8'),'different');
});
scenario('D2 自动清原片中断后完整成片不重复补集',async root=>{
  await init(root,false);await cut(root,'prune');
  const {m}=await open(root,{deferQueueStart:true},2);
  const info=await m.inspectSeries(source,id,detail(2));
  assert.ok(info.merged);assert.deepEqual(info.done,[A,B]);
  await assert.rejects(m.create({source,id,mode:'missing'}),/齐全/);
});
scenario('D3 追加选集跨旧任务去重',async root=>{
  await init(root);const {m}=await open(root);await finish(m,await m.create(sel(A)));
  const {m:x,calls}=await open(root,{deferQueueStart:true});
  const j=await x.create(sel(B)),j2=await x.create(sel(A,B,C));
  assert.equal(j.id,j2.id);x.startQueue();const f=await finish(x,j);
  assert.deepEqual(calls,['B','C']);assert.equal(f.progress.failed,0);
});
scenario('D4 合并输入确定后拒绝追加，不遗留 pending',async root=>{
  await init(root);let count=0,arrived=false,release;
  const {m,calls}=await open(root,{spawn:(bin,args,opts)=>{
    if(bin.endsWith('ffprobe')&&++count===3){
      // Use the actual local probe. Delay delivery of its close event until the API has accepted the append.
      const child=spawn(bin,args,opts),emit=child.emit.bind(child);
      child.emit=(ev,...rest)=>{if(ev==='close'){release=()=>emit(ev,...rest);arrived=true;return true}return emit(ev,...rest)};
      return child
    }
    return spawn(bin,args,opts)
  }});
  const job=await m.create({...sel(A,B),merge:true});
  await until(()=>arrived);

  try{await assert.rejects(m.create(sel(C)),{code:'BUSY'})}finally{release()}
  const f=await finish(m,job);assert.equal(f.merged.status,'done');
  assert.deepEqual(calls,['A','B']);assert.equal(f.progress.done,f.progress.total);
});
scenario('D5 短写时按实际写入长度继续，成品须逐字节一致',async root=>{
  await init(root);const {m,clip}=await open(root);
  const openHandle=fs.open;
  fs.open=async(file,...args)=>{
    const h=await openHandle(file,...args);
    if(String(file).endsWith('.part')){
      const write=h.write.bind(h);
      h.write=(buffer,start,length,at)=>write(buffer,start,Math.min(32,length),at)
    }
    return h
  };
  const job=await finish(m,await m.create(sel(A)));
  fs.open=openHandle;
  const first=m.offlineTasks()[0],e=first.episodes[0],st=await fs.stat(path.join(first.dir,e.file));

  assert.equal(st.size,clip.length);assert.equal(job.progress.done,1);
  assert.deepEqual(await fs.readFile(path.join(first.dir,e.file)),clip);
});
for(const mode of ['truncated','missing','duplicate','empty-root','missing-root'])scenario('D6/D10 有历史时拦截异常启动 '+mode,async root=>{
  await init(root);const {m}=await open(root);
  await finish(m,await m.create(sel(A)));
  const index=fileAt(root),saved=await read(root);
  if(mode==='truncated')await fs.writeFile(index,'{"version":1,"tasks":[');
  if(mode==='missing')await fs.rename(index,index+'.saved');
  if(mode==='duplicate')await fs.writeFile(index,JSON.stringify({...saved,tasks:[...saved.tasks,...saved.tasks]}));
  if(mode.endsWith('root')){
    await fs.rename(path.join(root,'shorts'),path.join(root,'detached-original'));
    if(mode==='empty-root')await fs.mkdir(path.join(root,'shorts'));
  }
  const before=existsSync(index)?await fs.readFile(index):null;
  for(let i=0;i<2;i++){
    const {m:x,calls}=await open(root,{deferQueueStart:true});
    assert.ok(x.migrationStatus().frozen);
    await assert.rejects(x.create(sel(A)),{code:'PROTECTED'});
    assert.deepEqual(calls,[]);assert.deepEqual(existsSync(index)?await fs.readFile(index):null,before);
    if(mode==='missing-root')assert.ok(!existsSync(path.join(root,'shorts')));
  }
});
scenario('D7 下载必须明确来源，空白来源不能绕过清理排除',async root=>{
  await init(root);
  const {m,calls}=await open(root,{deferQueueStart:true});
  m.setOfflinePolicy({excluded:(s,k,e)=>s===source&&k===id&&e===A});
  await assert.rejects(m.create(sel(A)),/主动清理/);
  for(const key of ['',undefined,'  '])await assert.rejects(m.create({...sel(A),source:key}),{code:'BAD_INPUT'});
  assert.deepEqual(calls,[]);assert.equal(m.list().tasks.length,0);
});
scenario('D8 校验合并片时出现同名文件，只保留外部文件',async root=>{
  await init(root);
  const io=await import('node:fs');
  let replaced;
  const {m}=await open(root,{spawn(bin,args,opts){
    const p=args.at(-1);
    if(bin.endsWith('ffprobe') && path.basename(p).startsWith('合成样本.mp4') && !replaced){
      assert.ok(p.startsWith(root+'/shorts/'));replaced=path.join(path.dirname(p),'合成样本.mp4');
      const tmp=replaced+'.manual';io.writeFileSync(tmp,'MANUAL SENTINEL DO NOT REMOVE',{flag:'wx'});
      io.renameSync(tmp,replaced);
      assert.equal(io.readFileSync(replaced,'utf8'),'MANUAL SENTINEL DO NOT REMOVE');
    }
    return spawn(bin,args,opts)
  }},2);
  const job=await finish(m,await m.create({...sel(A,B),merge:true}));
  assert.ok(replaced);

  assert.equal(job.merged.status,'failed');assert.ok(existsSync(replaced));assert.equal(await fs.readFile(replaced,'utf8'),'MANUAL SENTINEL DO NOT REMOVE');
});
scenario('D9 普通顺序冲突跨重启不允许旧失败任务错号重试',async root=>{
  await init(root);const {m,provider}=await open(root,{},2);
  const stream=provider.stream;
  provider.stream=async e=>{if(e===B)throw Error('fixture B failed');return stream(e)};
  const job=await finish(m,await m.create(sel(A,B)));
  assert.equal(job.progress.failed,1);
  const latest=detail();latest.episodes=[C,A,B].map((id,i)=>({id,name:'第'+(i+1)+'集'}));
  const conflict=await m.inspectSeries(source,id,latest);

  assert.ok(conflict.orderPending);await assert.rejects(m.retry(job.id),/顺序/);
  const {m:x,calls}=await open(root,{deferQueueStart:true});
  assert.ok(x.hasPendingOrder(source,id));await assert.rejects(x.retry(job.id),/顺序/);
  assert.deepEqual(calls,[]);
});
scenario('D11 整理提交后被换入旧路径的文件不能删除',async root=>{
  await init(root);
  const {m}=await open(root,{},2);
  const job=await finish(m,await m.create(sel(A)));
  const old=m.offlineTasks()[0],sourcePath=path.join(old.dir,old.episodes[0].file);
  assert.ok(sourcePath.startsWith(root+'/shorts/'));
  const rename=fs.rename;
  let changed=false;
  fs.rename=async (a,b)=>{
    await rename(a,b);
    if(b===fileAt(root)&&!changed){
      const now=(await read(root)).tasks[0];
      if(now.dir!==old.dir){
        const temp=sourcePath+'.manual';await fs.writeFile(temp,'NEW EXTERNAL FILE',{flag:'wx'});
        await rename(temp,sourcePath);assert.equal(await fs.readFile(sourcePath,'utf8'),'NEW EXTERNAL FILE');changed=true
      }
    }
  };
  const result=await m.organize(job.id,{seriesName:'合成新组',split:true});
  fs.rename=rename;
  const fresh=m.offlineTasks()[0];

  assert.ok(changed);assert.ok(result.ok);assert.ok(existsSync(path.join(fresh.dir,fresh.episodes[0].file)));
  assert.ok(existsSync(sourcePath));assert.equal(await fs.readFile(sourcePath,'utf8'),'NEW EXTERNAL FILE');
});
scenario('D12 写入清理意图后退出，摘要与详情均保留原片',async (root,t)=>{
  await init(root);await cut(root,'clean');
  const db=openDb(root);
  const {m,catalog,provider}=await open(root,{deferQueueStart:true},2);
  const offline=createOffline({db,catalog,provider,dataDir:root,downloads:m,canManage:true});
  const shelf=(await offline.list(0,{view:'shelf'})).items[0];
  const season=(await offline.list(0,{view:'season',source,seriesId:id})).items[0];
  const old=m.offlineTasks()[0];

  t.after(()=>{offline.stop();db.close()});
  assert.ok(existsSync(path.join(old.dir,old.episodes[0].file)));
  assert.equal(shelf.ready,2);assert.equal(shelf.cleaned.length,0);
  assert.deepEqual(season.episodes.map(e=>e.status),['ready','ready']);
});

scenario('S10 新订阅证明来源恢复后，旧缓存不得把下载失败标为来源缺集',async (root,t)=>{
  await init(root);
  const {m,provider,catalog}=await open(root);
  const stream=provider.stream;
  provider.stream=async e=>{if(e===B)throw Error('B not saved');return stream(e)};
  await finish(m,await m.create(sel(A,B,C)));
  const db=openDb(root);
  db.prepare('INSERT INTO subscriptions VALUES(?,?,?,?,?,?,?,?,?)').run(0,source,id,'test',1,'{}',
    JSON.stringify({lastCheckAt:200,total:3,availability:'available',failed:1,known:[A,B,C],gapLabel:''}),0,1);
  const initOffline=()=>createOffline({db,downloads:m,catalog,provider,dataDir:root,canManage:true});
  initOffline().stop();
  db.prepare('INSERT OR REPLACE INTO offline_state VALUES(?,?)').run(JSON.stringify(['catalog',source,id]),
    JSON.stringify({checkedAt:100,episodes:[{id:A,number:1},{id:C,number:3}],total:3,gaps:[2],gapLabel:'第 2 集暂未提供'}));
  const offline=initOffline();
  t.after(()=>{offline.stop();db.close()});
  const item=(await offline.list(0,{view:'season',source,seriesId:id})).items[0];
  assert.equal(item.episodes.find(e=>e.id===B).status,'missing');
  assert.ok(!item.episodes.some(e=>e.id==='gap:2'));
});

scenario('关停时不再派发后续任务，已完成分集和待处理队列均可再次读取',async root=>{
  await init(root);
  const {m,provider,calls}=await open(root);
  const stream=provider.stream;let release;
  provider.stream=async e=>{const result=await stream(e);await new Promise(r=>release=r);return result};
  await m.create(sel(A,B));await until(()=>!!release);
  assert.equal(typeof m.shutdown,'function');
  const drain=m.shutdown();release();await drain;
  assert.deepEqual(calls,['A']);
  const next=await open(root,{deferQueueStart:true});
  assert.equal(next.m.offlineTasks()[0].status,'interrupted');
  assert.deepEqual((await next.m.inspectSeries(source,id,detail())).done,[A]);
});

test('R1 纯文件名配对拒绝无意图的终态回执，不重放事务',async()=>{
  const {checkReceiptPairs}=await import('../archive-v2.mjs');
  const base='a'.repeat(64)+'.bdbac5b7-7b5c-4491-bf68-942576be1b74';
  const check=(...names)=>checkReceiptPairs(new Set(names.map(n=>base+'.'+n+'.json')));
  assert.throws(()=>check('committed'),{code:'PROTECTED'});
  assert.throws(()=>check('aborted'),{code:'PROTECTED'});
  assert.throws(()=>check('intent','committed','aborted'),{code:'PROTECTED'});
  check('intent');check('intent','committed');check('original');
});
scenario('索引 rename 实际成功却返回异常时核对字节和身份，不把已提交任务回退', async root=>{
  await init(root);
  const {m}=await open(root,{deferQueueStart:true});
  const rename=fs.rename;
  let cut=false;
  fs.rename=async(a,b)=>{
    await rename(a,b);
    if(!cut && b===fileAt(root)){cut=true;throw Object.assign(Error('rename reply lost'),{code:'EIO'});}
  };
  const job=await m.create(sel(A));
  assert.ok(cut);
  assert.equal((await read(root)).tasks[0].id,job.id);
  assert.equal(m.offlineTasks()[0].id,job.id);
  assert.equal(m.migrationStatus().frozen,false);
});
scenario('索引提交期间目标被其他文件替换，写入冻结并保留新现场', async root=>{
  await init(root);
  const {m}=await open(root,{deferQueueStart:true});
  const rename=fs.rename;
  const sentinel=Buffer.from('external task state');
  fs.rename=async(a,b)=>{
    if(b!==fileAt(root))return rename(a,b);
    await rename(a,b);
    await fs.writeFile(b+'.other',sentinel);
    await rename(b+'.other',b);
    throw Object.assign(Error('rename reply lost'),{code:'EIO'});
  };
  await assert.rejects(m.create(sel(A)));
  assert.equal(m.migrationStatus().frozen,true);
  await assert.rejects(m.create(sel(B)),{code:'PROTECTED'});
  assert.deepEqual(await fs.readFile(fileAt(root)),sentinel);
});
scenario('D12 删除已完成却返回错误，重开仍记为主动清理，不再次取流',async (root,t)=>{
  await init(root);
  const db=openDb(root);
  const {m,catalog,provider}=await open(root,{},2);
  const offline=createOffline({db,catalog,provider,dataDir:root,downloads:m,canManage:true});
  t.after(()=>{offline.stop();db.close()});
  await finish(m,await m.create(sel(A,B)));
  const {token}=await offline.action(0,'preview',{groups:[{source,seriesId:id,ids:[A]}]});
  const unlink=fs.unlink;
  let hit=false;
  fs.unlink=async file=>{
    await unlink(file);
    if(file.endsWith('E01.mp4')){hit=true;throw Object.assign(Error('late unlink error'),{code:'EIO'})}
  };
  try{await assert.rejects(offline.action(0,'confirm',{token}));}finally{fs.unlink=unlink;}
  assert.ok(hit);
  offline.stop();
  for(let i=0;i<2;i++){
    const {m:x,calls}=await open(root,{deferQueueStart:true},2);
    const fresh=createOffline({db,catalog,provider,dataDir:root,downloads:x,canManage:true});
    const season=(await fresh.list(0,{view:'season',source,seriesId:id})).items[0];
    assert.deepEqual(season.episodes.map(e=>e.status),['cleaned','ready']);
    assert.deepEqual(calls,[]);
    fresh.stop();
  }
});
