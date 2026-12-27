// R05. Two-slot queue trace across a real on-disk restart. Only "complete" gets
// generated MP4 bytes. The remaining streams wait until the operator pauses/cancels.
import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync,spawnSync} from 'node:child_process';
import {Socket} from 'node:net';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {setTimeout as wait} from 'node:timers/promises';
import {createDownloads} from '../downloads.mjs';
import {openDb} from '../db.mjs';
import {createSourceHealth} from '../source-health.mjs';

const tools=['ffmpeg','ffprobe'].every(name=>spawnSync(name,['-version']).status===0);
const ready=async check=>{
  for(let n=0;n<600;n++){
    if(check())return;
    await wait(10);
  }
  assert.fail('队列未按预期推进');
};

test('R05 双路调度、故障保护、调序和重启前后的任务清单',
  {timeout:25000,skip:!tools&&'需要 FFmpeg、FFprobe'},async t=>{
    const dataDir=await mkdtemp(path.join(tmpdir(),'aikan-queue-matrix-'));
    let db,health,downloads;
    const starts=[],ids=new Map();
    const trace=[];
    const socket=t.mock.method(Socket.prototype,'connect',()=>assert.fail('不允许访问真实源'));
    const catalog={async detail(source,id){
      return {id,source,title:id,builtin:true,episodes:[{id,name:'第1集'}]};
    }};
    const movie=execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','color=blue:s=64x96:r=12:d=0.5',
      '-c:v','libx264','-threads','1','-movflags','frag_keyframe+empty_moov','-f','mp4','pipe:1']);
    const provider={async stream(id){
      starts.push(id);
      if(id!=='complete')return new Promise(()=>{});
      return {codec:'h264',quality:'1080p',total:movie.length,chunk:async()=>movie};
    }};
    const rows=()=>downloads.list().tasks;
    const task=name=>downloads.get(ids.get(name));
    const add=async (name,source)=>{
      const r=await downloads.create({source,id:name,quality:'best'});
      ids.set(name,r.id);
    };
    const cancel=name=>downloads.cancel(ids.get(name));
    const pause=name=>downloads.pause(ids.get(name));
    async function close(){
      if(!db?.isOpen)return;
      await downloads.shutdown();
      health.close();
      db.close();
    }
    t.after(async()=>{
      if(db?.isOpen){
        for(const row of rows())if(['running','queued'].includes(row.status))await downloads.cancel(row.id);
        await close();
      }
      await rm(dataDir,{recursive:true,force:true,maxRetries:3});
      assert.equal(socket.mock.calls.length,0);
    });
    async function boot(){
      await close();
      db=openDb(dataDir);
      health=createSourceHealth({db,threshold:3});
      downloads=createDownloads({dataDir,sourceHealth:health,catalog,provider,concurrency:2,deferQueueStart:true,log(){}});
      await downloads.ready;
    }
    function snapshot(label){
      const by=kind=>rows().filter(r=>r.status===kind).sort((a,b)=>a.queuePosition-b.queuePosition)
        .map(r=>r.seriesId);
      const state={label,running:by('running').sort(),waiting:by('queued'),
        done:by('done'),paused:by('paused').sort(),canceled:by('canceled').sort()};
      assert.deepEqual(state.done,['complete']);
      assert.ok(downloads.active()<=2);
      assert.ok(state.running.length<=2);
      trace.push(state);
      t.diagnostic(JSON.stringify(state));
      return state;
    }
    async function dispatch(label,names){
      await ready(()=>names.every(name=>task(name).status==='running'&&starts.includes(name)));
      const current=snapshot(label);
      assert.deepEqual(current.running,names.toSorted());
      return current;
    }
    await boot();
    await downloads.setSettings({library:{poster:false,fanart:false,nfo:false}});
    await add('complete','hongguo');
    downloads.startQueue();
    await ready(()=>task('complete').status==='done'&&!downloads.active());
    const done=downloads.offlineTasks().find(r=>r.seriesId==='complete');
    const file=path.join(done.dir,done.episodes[0].file);
    const initial=await readFile(file);
    assert.ok(initial.length>0);
    await boot();
    for(const name of ['a1','a2','a3','p0','x0'])await add(name,'hongguo');
    for(const name of ['b1','b2'])await add(name,'hema');
    await add('c1','xifan');
    await pause('p0');
    await cancel('x0');
    for(const name of ['a3','c1'])await downloads.move(ids.get(name),{direction:'top'});
    for(let n=0;n<3;n++)health.sample('xifan','stream').failure({code:'TIMEOUT'});
    assert.ok(health.blocked('xifan',0));
    const before=snapshot('reordered');
    assert.deepEqual(before.waiting,['c1','a3','a1','a2','b1','b2']);
    await boot();
    assert.equal(health.blocked('xifan',0),true);
    assert.deepEqual(snapshot('reopened'),{...before,label:'reopened'});
    assert.deepEqual(starts,['complete']);
    downloads.startQueue();
    assert.deepEqual((await dispatch('different-platforms',['a3','b1'])).waiting,['c1','a1','a2','b2']);
    health.sample('xifan','stream').success();
    assert.deepEqual(snapshot('no-preemption').running,['a3','b1']);
    await pause('b1');
    await dispatch('restored-first',['a3','c1']);
    await cancel('c1');
    await dispatch('other-source',['a3','b2']);
    await cancel('b2');
    await dispatch('same-source-two',['a3','a1']);
    await cancel('a3');
    await dispatch('last-two',['a1','a2']);
    await pause('a2');
    await cancel('a1');
    await ready(()=>!downloads.active());
    const final=snapshot('settled');
    assert.deepEqual(final.paused,['a2','b1','p0']);
    assert.deepEqual(final.canceled,['a1','a3','b2','c1','x0']);
    await boot();
    downloads.startQueue();
    assert.deepEqual(snapshot('reopened-idle'),{...final,label:'reopened-idle'});
    assert.deepEqual(starts.toSorted(),['a1','a2','a3','b1','b2','c1','complete']);
    assert.deepEqual(await readFile(file),initial);
    t.diagnostic(JSON.stringify({starts,snapshots:trace.length,originalBytes:initial.length,
      maxActive:Math.max(...trace.map(r=>r.running.length)),outbound:socket.mock.calls.length}));
  });
