import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {createNoticeCenter} from '../notice-center.mjs';
import {createBackups} from '../backup.mjs';
import {setup} from './backup-fixture.mjs';

const MiB=1024**2;
function fixture(t){
  const f=setup(t),visible=new Set(['101','102']);
  f.db.exec("INSERT INTO users VALUES (8,'viewer','','',1)");
  const downloads={shelfTasks:()=>f.tasks,spaceRequirement:(task,stage)=>task.spaceIssue?.required??(stage?64:2048)*MiB};
  const center=createNoticeCenter({db:f.db,downloads,now:f.now,can:uid=>uid===7,localScope:()=>(_,id)=>visible.has(id)});
  t.after(()=>center.stop());
  const open=()=>createBackups({...f.ctx,inbox:center.inbox,log:()=>{}});
  return {...f,downloads,visible,center,open,items:(uid=7,adult=false)=>center.list(uid,adult).items};
}
function pause(task,stage){
  task.status='paused';
  task.error='可用空间不足';
  task.spaceIssue={stage,required:(stage?84:2068)*MiB,freeBytes:32*MiB,index:0};
}

test('同卷媒体和暂存各自通知，重复巡检不重报，锁定的预占未释放时不发恢复',async t=>{
  const {center,tasks:[stage,media],downloads,items,visible}=fixture(t);
  let free=false;
  downloads.spaceAvailable=async(t,isStage,need)=>{
    assert.equal(t.id,isStage?stage.id:media.id);
    assert.equal(need,(isStage?84:2068)*MiB);
    return free;
  };
  await center.flush();
  pause(stage,true);pause(media,false);
  await center.flush();await center.flush();
  assert.equal(items().length,2);
  const [disk,temp]=items();
  assert.match(temp.subtitle,/转码临时空间不足.*第 1 季第 1 集.*32 MiB.*84 MiB/);
  assert.equal(temp.title,stage.title);
  assert.match(disk.subtitle,/媒体库可用空间不足/);
  assert.deepEqual(items(8),[]);
  assert.deepEqual(items(0),[]);
  visible.delete('101');
  assert.equal(items()[1].title,'下载任务');
  assert.doesNotMatch(items()[1].subtitle,/季|集/);
  visible.add('101');stage.adult=true;
  assert.equal(items()[1].title,'下载任务');
  assert.equal(items(7,true)[1].title,stage.title);
  stage.episodes[0].epId='different';
  assert.doesNotMatch(items(7,true)[1].subtitle,/集/);
  stage.status='running';delete stage.spaceIssue;
  await center.flush();assert.equal(items().length,2);
  free=true;
  await center.flush();assert.equal(items().length,3);
  assert.match(items()[0].subtitle,/转码临时空间已恢复/);
  assert.deepEqual(items().map(m=>m.level),['info','error','info']);
  media.status='done';delete media.spaceIssue;
  await center.flush();await center.flush();assert.equal(items().length,4);
  assert.match(items()[0].subtitle,/媒体库可用空间已恢复/);
});

test('旧容器的暂存设备编号变化后，以对应任务原凭据重算预留，不能按旧 2 GiB 或媒体卷阈值恢复',async t=>{
  const {center,tasks:[task],downloads,items,join}=fixture(t);
  const required=2068*MiB;
  const staging=join('not-created','tmp');
  downloads.spaceLocation=(t,stage)=>stage?staging:t.dir;
  task.status='queued';task.spaceIssue={stage:true,required};
  center.inbox.checkpoint('space:active',JSON.stringify([['old-tmpfs',{task:task.id,stage:true,required,incident:'one'}]]));
  downloads.spaceRequirement=(t,stage)=>stage?(t.spaceIssue?84:64)*MiB:2048*MiB;
  let probe;
  downloads.spaceAvailable=async(t,stage,need)=>{probe={stage,need};return need<650*MiB;};
  center.start();
  delete task.spaceIssue;
  await center.flush();await center.flush();
  assert.deepEqual(probe,{stage:true,need:84*MiB});
  await assert.rejects(fs.stat(staging),{code:'ENOENT'});
  assert.equal(items().length,1);
  assert.match(items()[0].subtitle,/转码临时空间已恢复/);
});

test('旧下载空间和日备通知仍分开显示，打开时进入对应面板',t=>{
  const {center,items}=fixture(t);
  for(const reason of ['space','backup'])center.inbox.record({kind:'storage',reason,incident:reason,version:reason,sequence:1});
  const [backup,space]=items();
  const open=id=>center.action(7,{scope:'u7',action:'open',id}).target.kind;
  assert.equal(open(backup.id),'backups');assert.equal(open(space.id),'storage');
  assert.doesNotMatch(JSON.stringify(space),/备份/);
  assert.equal(backup.title,'备份与恢复');
});

test('实际写入失败时，仅凭磁盘余量充足不宣告恢复，须核实同一个分集已写入',async t=>{
  const {center,items,tasks:[task],downloads}=fixture(t);
  await center.flush();
  pause(task,true);
  task.spaceIssue.writeFailure=true;
  task.spaceIssue.freeBytes=650*MiB;
  task.episodes[0].status='pending';
  downloads.spaceAvailable=async()=>true;
  await center.flush();
  assert.match(items()[0].subtitle,/写入失败.*配额/);
  assert.doesNotMatch(items()[0].subtitle,/含预留/);
  task.status='running';delete task.spaceIssue;
  await center.flush();assert.equal(items().length,1);
  task.episodes.push({...task.episodes[0],epId:'unrelated',status:'done'});
  await center.flush();assert.equal(items().length,1);
  task.episodes[0].status='done';
  await center.flush();assert.equal(items().length,2);
  assert.match(items()[0].subtitle,/转码临时空间已恢复/);
});

test('日备盘空间不足、备份容量和系统配额分别提醒，重启后只读检查旧点不算恢复',async t=>{
  const {open,items,advance,tasks}=fixture(t),api=open();
  t.after(()=>api.stop());
  await api.run();
  const low=t.mock.method(fs,'statfs',async()=>({bavail:0,bsize:4096}));
  await assert.rejects(api.run());await assert.rejects(api.run());
  low.mock.restore();
  assert.equal((await api.status()).spaceCause,'disk');
  assert.equal(items().length,1);
  assert.match(items()[0].subtitle,/备份盘可用空间不足/);
  assert.equal(items()[0].level,'error');
  await api.stop();
  advance(3600001);
  const again=open();t.after(()=>again.stop());
  await again.tick();assert.equal(items().length,1);
  assert.equal((await again.status()).alert,true);
  await again.configure({enabled:true,at:'03:10',keep:7,limitMiB:256});
  const poster=tasks[0].metadata[0].path;
  const original=await fs.readFile(poster);
  await fs.truncate(poster,257*MiB);
  await assert.rejects(again.run());
  assert.equal((await again.status()).spaceCause,'limit');
  assert.match(items()[0].subtitle,/超过备份容量上限/);
  await fs.writeFile(poster,original);
  const mkdir=fs.mkdir,quota=t.mock.method(fs,'mkdir',async(dir,...options)=>{
    if(String(dir).includes('.stage-'))throw Object.assign(Error('secret'),{code:'EDQUOT'});
    return mkdir(dir,...options);
  });
  await assert.rejects(again.run());
  quota.mock.restore();
  assert.equal((await again.status()).spaceCause,'quota');
  assert.match(items()[0].subtitle,/存储配额已用尽/);
  assert.doesNotMatch(JSON.stringify(items()),/secret|\.stage-|短剧/);
  await again.run();assert.equal(items().length,4);
  assert.match(items()[0].subtitle,/备份已恢复/);
  assert.ok(items().every(m=>m.level==='info'),'同一轮备份的几种报错在成功后均退出重要消息');
  assert.match(items()[1].subtitle,/存储配额已用尽.*已恢复/);
  assert.match(items()[2].subtitle,/超过备份容量上限.*已恢复/);
  assert.match(items()[3].subtitle,/备份盘可用空间不足.*已恢复/);
  assert.equal((await again.status()).alert,false);
  assert.equal((await again.status()).spaceCause,undefined);
});
