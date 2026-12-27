// R04 临时片库，真实订阅、队列、重试、查盘和任务索引。只替换来源与订阅时钟。
import test from 'node:test';
import assert from 'node:assert/strict';
import {Socket} from 'node:net';
import {execFileSync} from 'node:child_process';
import {mkdtemp,readFile,readdir,rm,stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as wait} from 'node:timers/promises';
import {openDb} from '../db.mjs';
import {createDownloads} from '../downloads.mjs';
import {createSubscriptions} from '../subscriptions.mjs';

const source='hongguo',id='7100000000000000001';
const at=i=>String(8000000000000000000n+BigInt(i));
const busy=new Set(['running','queued','merging']);
async function until(ready){
  for(let n=0;n<1000;n++){
    if(ready())return;
    await wait(5);
  }
  assert.fail('等待本机任务到达预定阶段超时');
}

async function fixture(t,partial){
  const reject=()=>assert.fail('隔离来源不可联网');
  const sockets=t.mock.method(Socket.prototype,'connect',reject);
  const fetches=t.mock.method(globalThis,'fetch',reject);
  const dataDir=await mkdtemp(join(tmpdir(),'aikan-retry-race-'));
  const db=openDb(dataDir);
  const calls=[],gate=Promise.withResolvers();
  let sub,downloads,clock=Date.now(),unavailable=true;
  t.after(async()=>{
    gate.resolve();
    sub?.stop();
    await downloads?.shutdown();
    db.close();
    await rm(dataDir,{recursive:true,force:true,maxRetries:3});
    assert.equal(sockets.mock.calls.length+fetches.mock.calls.length,0);
  });
  const target=partial?2:1;
  const detail={source,id,title:'合成重试演练',builtin:true,finished:true,subscriptionComplete:true,
    totalEpisodes:partial?3:1,episodes:(partial?[1,2,3]:[1]).map(n=>({id:at(n),name:'第 '+n+' 集'}))};
  const catalog={async detail(s,k){assert.equal(s,source);assert.equal(k,id);return structuredClone(detail);}};
  const video=join(dataDir,'fixture.mp4');
  execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','color=c=blue:s=64x96:d=0.4',
    '-c:v','libx264','-threads','1','-movflags','+faststart',video]);
  const clip=await readFile(video);
  const provider={async stream(ep){
    calls.push(ep);
    if(unavailable&&(!partial||ep!==at(1)))throw Error('本机模拟取流失败');
    if(!unavailable)await gate.promise;
    return {codec:'h264',total:clip.length,chunk:async()=>clip};
  }};
  downloads=createDownloads({dataDir,provider,catalog,concurrency:2,log(){}});
  await downloads.ready;
  await downloads.setSettings({library:{poster:false,fanart:false,nfo:false}});
  sub=createSubscriptions({db,downloads,catalog,now:()=>clock});
  const list=()=>downloads.list().tasks;
  const idle=()=>until(()=>!downloads.active()&&!list().some(r=>busy.has(r.status)));
  const check=()=>sub.check(0,source,id);
  const inspect=()=>downloads.inspectSeries(source,id,detail);
  await sub.save(0,{source,id,intervalHours:6,autoUpdate:true,autoSeasons:false,
    fillMissing:true,retryFailed:true,mergeOnFinish:false});
  await idle();
  assert.equal(list().length,1);
  const original=list()[0];
  assert.equal(original.status,partial?'done':'failed');
  assert.equal(original.subscription,true);
  assert.equal(original.progress.failed,partial?2:1);
  assert.deepEqual((await inspect()).failed,(partial?[2,3]:[1]).map(at));
  const task=downloads.offlineTasks().find(e=>e.id===original.id);
  const first=partial?join(task.dir,task.episodes[0].file):null;
  const initial=first&&await stat(first);
  if(partial)downloads.setOfflinePolicy({excluded:(s,k,ep)=>s===source&&k===id&&ep===at(3)});
  const pending=await check();
  assert.equal(pending.status,'failed');
  assert.equal(pending.retryMode,'short');
  assert.equal(pending.nextCheckAt-clock,60000);
  assert.deepEqual((await inspect()).failed,[at(target)]);
  calls.length=0;
  unavailable=false;
  clock=pending.nextCheckAt;
  const retry=async()=>{
    // 与真实 POST /downloads/:id/retry 路由一致，只有调用下载器成功后才唤醒订阅。
    const job=await downloads.retry(original.id,partial?{index:1}:{});
    assert(job.subscription);
    sub.retryStarted(job.source,job.seriesId);
    return job;
  };
  const compete=()=>Promise.all([sub.scan(),check()]);
  async function verify(who,allowed=true,priorFinished=false){
    gate.resolve();
    await idle();
    const [after]=sub.list(0);
    const afterRace={status:after.status,failed:after.failed,reason:after.triage?.reason,
      nextCheckMs:after.nextCheckAt-clock};
    clock+=6*3600000;
    await compete();
    await idle();
    const seen=await inspect();
    const rows=JSON.parse(await readFile(join(dataDir,'downloads','tasks.json'),'utf8'));
    const ready=rows.tasks.flatMap(t=>t.episodes.filter(e=>e.status==='done'));
    const expected=[...(partial?[at(1)]:[]),...(allowed?[at(target)]:[])];
    t.diagnostic(JSON.stringify({who,partial,recoveryCalls:calls.length,taskCount:rows.tasks.length,
      completed:ready.length,excluded:seen.canceled.length,remaining:rows.queue.length,afterRace,
      nextInspection:sub.list(0)[0].status}));
    assert.deepEqual(calls,allowed?[at(target)]:[],'只有获准分集可以再次取流，且只能取一次');
    assert.deepEqual(seen.done,expected);
    assert.deepEqual(seen.canceled,[...(!allowed?[at(target)]:[]),...(partial?[at(3)]:[])]);
    assert.deepEqual(seen.failed,[]);
    assert.deepEqual(ready.map(e=>e.epId).toSorted(),expected);
    assert.equal(rows.tasks.length,who==='automatic'?2:1);
    assert.deepEqual(rows.queue,[]);
    assert.equal((await readdir(task.dir)).filter(f=>f.endsWith('.mp4')).length,expected.length);
    if(allowed){
      assert.equal(after.status,priorFinished?(partial?'waiting':'complete'):'downloading',
        '重试接管本季时不能把旧失败状态持久化到下一轮巡检');
      if(who==='manual')assert.equal(after.failed,0);
      if(priorFinished){
        assert.equal(after.done,expected.length);
        assert(!['failed','retry'].includes(after.triage?.reason));
      }else assert.equal(afterRace.nextCheckMs,10000);
    }
    if(first){
      const after=await stat(first);
      assert.deepEqual([after.ino,after.mtimeMs],[initial.ino,initial.mtimeMs]);
      assert.deepEqual(await readFile(first),clip);
    }
    if(allowed){
      const ep=ready.find(e=>e.epId===at(target));
      assert.equal(ep.number,target);
      assert.deepEqual(await readFile(join(task.dir,ep.file)),clip);
    }
  }
  return {downloads,sub,original,retry,compete,verify,calls,gate,idle};
}

test('R04 真失败任务：整单手动重试与到期巡检、手动检查同时启动，仅取流一次',{timeout:15000},async t=>{
  const c=await fixture(t,false);
  const [result]=await Promise.all([c.retry().then(job=>job.id,e=>e.code),c.compete()]);
  assert([c.original.id,'BUSY'].includes(result));
  await until(()=>c.calls.length);
  assert.equal(c.downloads.active(),1);
  await c.verify(result==='BUSY'?'automatic':'manual');
});

test('R04 自动重试先入队：并发单集重试被拒，已完成和手动排除均不重复',{timeout:15000},async t=>{
  const c=await fixture(t,true);
  const create=c.downloads.create,release=Promise.withResolvers();
  let accepted=false;
  t.mock.method(c.downloads,'create',async(...args)=>{
    const result=await create(...args);
    accepted=true;
    await release.promise;
    return result;
  });
  const work=c.compete();
  try{
    await until(()=>accepted&&c.calls.length);
    await assert.rejects(c.retry(),{code:'BUSY'});
    assert.equal(c.downloads.active(),1);
  }finally{release.resolve();await work;}
  await c.verify('automatic');
});

test('R04 三路同时检查已手动排除的失败集，禁止重试、入队或落盘',{timeout:15000},async t=>{
  const c=await fixture(t,false);
  c.downloads.setOfflinePolicy({excluded:(s,k,ep)=>s===source&&k===id&&ep===at(1)});
  await Promise.all([assert.rejects(c.retry(),{code:'BAD_INPUT'}),c.compete()]);
  await c.verify('excluded',false);
});

for(const [finished,partial] of [[false,true],[true,true],[true,false]]){
  test('R04 订阅已查到失败项，'+(partial?'单集':'整单')+'重试在第二次保护核对返回前'+(finished?'已落盘':'仍在下载')+'，不能重复派发',
    {timeout:15000},async t=>{
      const c=await fixture(t,partial);
      const inspect=c.downloads.orderRecoveryPending,release=Promise.withResolvers();
      let held=false;
      // 真实 inspectSeries 已返回。只延迟异步恢复清单读取的返回时间，不替换判定或伪造失败。
      t.mock.method(c.downloads,'orderRecoveryPending',async(...args)=>{
        const result=await inspect(...args);
        held=true;
        await release.promise;
        return result;
      });
      const work=c.compete();
      try{
        await until(()=>held);
        assert.equal((await c.retry()).id,c.original.id);
        await until(()=>c.calls.length);
        if(finished){
          c.gate.resolve();
          await c.idle();
        }
      }finally{release.resolve();await work;}
      await c.verify('manual',true,finished);
    });
}

for(const code of ['BAD_INPUT','BUSY']){
  test('R04 '+code+' 无实盘证据，不能因为错误文字写着已下载而清除失败',async t=>{
    const c=await fixture(t,false);
    const create=t.mock.method(c.downloads,'create',async()=>{
      throw Object.assign(Error('所选分集已下载'),{code});
    });
    await c.compete();
    const [s]=c.sub.list(0);
    assert.equal(create.mock.calls.length,1);
    assert.deepEqual([s.status,s.done,s.failed],['failed',0,1]);
    assert.equal(c.downloads.get(c.original.id).status,'failed');
    assert.deepEqual(c.calls,[]);
  });
}

test('R04 检查后新增手动排除，阻止自动补回，不能当成已齐',async t=>{
  const c=await fixture(t,false);
  const create=c.downloads.create;
  const guarded=t.mock.method(c.downloads,'create',async(...args)=>{
    c.downloads.setOfflinePolicy({excluded:(s,k,ep)=>s===source&&k===id&&ep===at(1)});
    return create(...args);
  });
  await c.compete();
  assert.equal(guarded.mock.calls.length,1);
  const [s]=c.sub.list(0);
  assert.deepEqual([s.status,s.done,s.failed],['waiting',0,0]);
  await c.verify('excluded',false);
});
