import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm,writeFile,link,unlink} from 'node:fs/promises';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {execFileSync,spawnSync} from 'node:child_process';
import {setTimeout as wait} from 'node:timers/promises';
import {mediaMaintenance} from '../media-maintenance.mjs';
import {createDownloads} from '../downloads.mjs';
import {createServer} from '../http.mjs';

const minute=60000;
function setup() {
  const t={id:'one',source:'test',seriesId:'1',library:{},episodes:[{status:'done',file:'one.mp4'}]};
  const extra={...t,id:'two',hidden:true};
  const tasks=new Map([t,extra,{...t,id:'empty',episodes:[]},{...t,id:'import',recovered:true}].map(x=>[x.id,x]));
  const state={clock:10000,busy:false,missing:true,checks:0,repairs:0,saves:0};
  const save=async()=>{state.saves++};
  const m=mediaMaintenance({tasks,keyFor:t=>t.seriesId,now:()=>state.clock,save,log(){},
    async locked(s,id,fn){
      if(state.busy)throw Object.assign(new Error(),{code:'BUSY'});
      return fn({tasks:[...tasks.values()],save});
    },
    async inspect(){
      state.checks++;
      return state.missing?{missing:['seasonPoster','archive'],archive:'stale'}:{missing:[],archive:'ok'};
    },
    async repair(){state.repairs++;if(state.success)state.missing=false;}
  });
  return {m,t,extra,state,tasks};
}

test('每季独立去重，重试按首次失败后 1/10/60 分钟计时，忙时不耗次数，六小时再补',async()=>{
  const {m,t,extra,tasks,state}=setup();
  const start=state.clock;
  await m.finish([...tasks.values()]);
  assert.equal(t.mediaStatus.state,'pending');
  assert.deepEqual(t.mediaStatus.missing,['分季海报','分季 JSON 档案']);
  assert.equal(t.mediaStatus,extra.mediaStatus);
  assert(!tasks.get('empty').mediaStatus&&!tasks.get('import').mediaStatus);
  let tries=0;
  for(const at of [1,10,60]){
    state.clock=start+at*minute-1;
    await m.tick();
    assert.equal(t.mediaStatus.nextRetryAt,state.clock+1);
    state.busy=true;state.clock++;
    await m.tick();
    assert.equal(t.mediaStatus.attempts,tries);
    state.busy=false;
    await Promise.all([m.tick(),m.tick()]);
    assert.equal(state.repairs,++tries);
    assert.equal(t.mediaStatus.attempts,tries);
  }
  assert.equal(t.mediaStatus.state,'failed');
  state.success=true;
  state.clock=start+360*minute-1;
  await m.tick();
  assert.equal(state.repairs,3);
  state.clock++;await m.tick();
  assert.equal(state.repairs,4);
  assert.equal(t.mediaStatus.state,'complete');
  const repairedAt=state.clock;
  assert.equal(t.mediaProcessedAt,repairedAt);
  state.clock+=360*minute;await m.tick();
  assert.equal(state.repairs,4);
  assert.equal(t.mediaProcessedAt,repairedAt,'无缺项的常规巡检不能改变最后处理时间');
});

test('旧任务延后核验，重启接续处理中状态，已完成不接受重复重试',async()=>{
  const {m,t,state}=setup();
  m.restore(t);
  state.clock+=360*minute-1;
  await m.tick();
  assert.equal(state.checks,0);
  state.clock++;await m.tick();
  assert.equal(state.repairs,1);
  m.begin([t]);m.restore(t);
  state.success=true;await m.tick();
  assert.equal(t.mediaStatus.state,'complete');
  await assert.rejects(m.retry(t),{code:'BAD_INPUT'});
});

async function until(fn){
  for(let i=0;i<1000;i++){if(fn())return;await wait(10);}
  assert.fail('未能按期完成');
}
test('真实下载后海报失败独立入队，重启后 HTTP 手动补图，旧硬链接只更新 JSON 全程不再下载', {
  skip:spawnSync('ffmpeg',['-version']).status!==0,timeout:40000
},async t=>{
  const root=await mkdtemp(path.join(tmpdir(),'media-check-'));
  t.after(()=>rm(root,{recursive:true,force:true,maxRetries:5}));
  const sample=path.join(root,'sample.mp4');
  execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','testsrc2=s=320x480:d=1','-c:v','libx264','-movflags','+faststart',sample]);
  const bytes=await readFile(sample);
  let videos=0,details=0;
  const options={dataDir:root,log(){},catalog:{async detail(){
    details++;
    return {source:'hongguo',id:'check',builtin:true,title:'验证样本',desc:'简介',finished:true,
      subscriptionComplete:true,episodes:[{id:'a',name:'第1集'}]};
  }},provider:{async stream(){videos++;return {codec:'h264',quality:'720p',total:bytes.length,chunk:async()=>bytes};}}};
  const first=createDownloads({...options,ffmpeg:path.join(root,'unavailable')});
  await first.ready;
  const {id}=await first.create({source:'hongguo',id:'check',mode:'selection',episodeIds:['a'],merge:false});
  await until(()=>first.get(id).status==='done');
  const pending=first.get(id).mediaStatus;
  assert.equal(pending.state,'pending');
  assert(pending.missing.includes('分季海报'));
  assert(first.offlineTasks()[0].archiveRecord);
  await first.withOfflineLock('hongguo','check',({save})=>save());
  const d=createDownloads(options); await d.ready;
  assert.deepEqual(d.get(id).mediaStatus,pending);
  const server=createServer({...options,downloads:d,token:'test-only',sources:{},webDir:process.cwd()});
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  t.after(()=>server.close());
  const url='http://127.0.0.1:'+server.address().port+'/api/downloads/'+id+'/metadata-retry';
  const headers={'content-type':'application/json',origin:new URL(url).origin};
  const retry=()=>fetch(url,{method:'POST',headers:{...headers,authorization:'Bearer test-only'},body:'{}'});
  assert.equal((await fetch(url,{method:'POST',headers,body:'{}'})).status,401);
  assert.equal((await retry()).status,200);
  await until(()=>d.get(id).mediaStatus.state==='complete');
  await d.media.tick();
  assert.equal((await retry()).status,400);
  const task=d.offlineTasks()[0];
  const file=task.archiveRecord.path,backup=path.join(root,'copy.json');
  await link(file,backup);
  const original=await readFile(file);
  const nfo=path.join(task.dir,'season.nfo');
  const text=await readFile(nfo);
  await unlink(nfo);
  await assert.rejects(d.buildArchive('hongguo','check',{archiveOnly:true}),{code:'BAD_INPUT'});
  await d.syncArchive(task);
  assert.equal(d.get(id).mediaStatus.state,'pending');
  const stale=await readFile(file);
  const copy=path.join(root,'stale.json');
  await link(file,copy);
  await writeFile(nfo,text);
  await d.buildArchive('hongguo','check',{archiveOnly:true});
  assert.equal(d.get(id).mediaStatus.state,'complete');
  assert.deepEqual(await readFile(copy),stale);
  const current=JSON.parse(await readFile(file));
  assert(current.images.seasonNfo&&current.images.tvshowNfo&&current.images.seriesPoster&&current.images.seasonPoster);
  assert.deepEqual(current.episodes,JSON.parse(original).episodes);
  const video=path.join(task.dir,task.episodes[0].file);
  assert.deepEqual(await readFile(video),bytes);
  assert.deepEqual(await readFile(backup),original);
  assert.equal(videos,1);assert.equal(details,1);
});

test('启动仅优先登记过的单一档案身份冲突，按季去重，忙则再试，不提前普通维护',async ctx=>{
  const at=Date.now(),clock={now:at},counts={repair:0,check:0,save:0},attempts=[];
  const base={source:'test',library:{},status:'done',episodes:[{status:'done',file:'1.mp4'}],
    mediaCheckAt:at+999999,mediaProcessedAt:77,archiveRecord:{path:'/fixture/season.json',digest:'0'.repeat(64),bytes:30},
    mediaStatus:{state:'pending',attempts:2,firstFailureAt:at-100,nextRetryAt:at+200000,
      checkedAt:at-100,message:'档案与应用记录不符，已保留原文件',missing:['分季 JSON 档案']}};
  const tasks=new Map();
  function add(id,change=()=>{}) {
    const t={...structuredClone(base),id,seriesId:id};change(t);tasks.set(id,t);return t;
  }
  add('pending');
  add('sibling',t=>{t.seriesId='pending';delete t.archiveRecord});
  add('failed',t=>{t.mediaStatus.state='failed';t.mediaStatus.attempts=3;t.mediaStatus.nextRetryAt=0});
  add('busy');add('mismatch');
  add('no-registration',t=>delete t.archiveRecord);
  add('bad-digest',t=>t.archiveRecord.digest='not-digest');
  add('manual',t=>t.mediaStatus.manual=true);
  add('bad-message',t=>t.mediaStatus.message+='x');
  add('extra-missing',t=>t.mediaStatus.missing.push('分季海报'));
  add('wrong-order',t=>t.mediaStatus.missing.unshift('分季海报'));
  add('media-failed',t=>t.status='failed');
  add('mixed');add('broken-sibling',t=>{t.seriesId='mixed';t.status='failed';delete t.archiveRecord});
  add('restored');add('old-failed',t=>{t.seriesId='restored';t.status='failed';t.episodes[0]={status:'failed',bytes:0};delete t.archiveRecord});
  add('nonterminal');add('interrupted',t=>{t.seriesId='nonterminal';t.status='interrupted';delete t.archiveRecord});
  add('done',t=>{t.mediaStatus.state='complete';t.mediaStatus.checkedAt=at});
  add('no-status',t=>delete t.mediaStatus);
  let busy=true;
  const m=mediaMaintenance({tasks,keyFor:t=>t.seriesId,now:()=>clock.now,log(){},
    save:async()=>{counts.save++},
    async locked(source,id,fn,options){
      if(clock.now===at)assert.equal(options?.skipClean,true,'提前核验禁止顺带清理或写其他文件');
      if(id==='busy'&&busy)throw Object.assign(new Error('playing'),{code:'BUSY'});
      return fn({tasks:[...tasks.values()].filter(t=>t.seriesId===id),save:async()=>{counts.save++},
        skipCleanup(){}});
    },
    async rebind(owners){
      const id=owners[0].seriesId;attempts.push(id);
      if(id==='mismatch'||id==='mixed')return null;
      return {apply:()=>true,rollback(){},result:{archive:'ok',missing:[]}};
    },
    async inspect(){counts.check++;return {archive:'conflict',missing:['archive']}},
    async repair(){counts.repair++}});
  for(const t of tasks.values())m.restore(t);
  m.restore(tasks.get('pending'));
  const before=new Map([...tasks].map(([id,t])=>[id,structuredClone(t)]));
  m.start();ctx.after(()=>m.stop());
  await until(()=>counts.save===3);
  assert.deepEqual(attempts,['pending','failed','mismatch','mixed','restored']);
  for(const id of ['pending','sibling','failed','restored'])assert.equal(tasks.get(id).mediaStatus.state,'complete');
  for(const [id,t] of tasks)if(!['pending','sibling','failed','restored'].includes(id))assert.deepEqual(t,before.get(id));
  assert.equal(counts.check,0);assert.equal(counts.repair,0);
  busy=false;await Promise.all([m.tick(),m.tick()]);
  assert.equal(tasks.get('busy').mediaStatus.state,'complete');
  assert.deepEqual(attempts,['pending','failed','mismatch','mixed','restored','busy']);
  const completedAt=tasks.get('busy').mediaProcessedAt;
  await m.tick();m.stop();m.start();await wait(20);
  assert.equal(tasks.get('busy').mediaProcessedAt,completedAt);
  assert.equal(counts.save,4);assert.equal(counts.check,0);
  // 真冲突保留原计划；恰逢原定巡检时恢复原先的尝试次数和失败状态规则。
  for(const t of [...tasks.values()])if(t.id!=='mismatch')tasks.delete(t.id);
  clock.now=before.get('mismatch').mediaStatus.nextRetryAt;
  await m.tick();
  assert.equal(counts.check,1);assert.equal(counts.repair,0);
  assert.equal(tasks.get('mismatch').mediaStatus.state,'failed');
  assert.equal(tasks.get('mismatch').mediaStatus.attempts,3);
  assert.equal(tasks.get('mismatch').mediaStatus.firstFailureAt,before.get('mismatch').mediaStatus.firstFailureAt);
  assert.equal(attempts.filter(id=>id==='mismatch').length,2);
});
