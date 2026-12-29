import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, readFile, writeFile, rm, readdir} from 'node:fs/promises';
import {execFileSync,spawnSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {setTimeout as wait} from 'node:timers/promises';
import {createDownloads} from '../downloads.mjs';
import {createOffline} from '../offline.mjs';
import {openDb} from '../db.mjs';
import {readAuditArchive} from '../season-archive.mjs';

const media={timeout:30000,skip:['ffmpeg','ffprobe'].some(n=>spawnSync(n,['-version']).status!==0)&&'需要 FFmpeg'};
const key={source:'huangtao',seriesId:'33'},actor=()=>true;
async function fixture(t){
  const dataDir=await mkdtemp(path.join(tmpdir(),'aikan-detach-')),db=openDb(dataDir);
  const sample=path.join(dataDir,'sample.mp4');
  execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','color=s=96x128:d=0.5','-c:v','libx264','-movflags','+faststart',sample]);
  const bytes=await readFile(sample);
  const catalog={async detail(source,id){
    return {source,id,title:'海湾第'+id[0]+'季',builtin:true,finished:true,subscriptionComplete:true,totalEpisodes:1,
      episodes:[{id:id+'a',name:'第1集'}]};
  }};
  const provider={async stream(){return {codec:'h264',quality:'720p',total:bytes.length,chunk:async()=>bytes};}};
  let downloads,offline;
  const open=async()=>{
    offline?.stop();
    downloads=createDownloads({dataDir,catalog,provider,log(){}});
    await downloads.ready;
    offline=createOffline({db,dataDir,catalog,provider,downloads,canManage:true});
  };
  t.after(async()=>{offline?.stop();db.close();await rm(dataDir,{recursive:true,force:true,maxRetries:3});});
  await open();
  const finish=async()=>{
    for(let i=0;i<1000;i++){
      if(!downloads.list().tasks.some(t=>['running','merging','queued'].includes(t.status)))return;
      await wait(10);
    }
    assert.fail('下载未完成');
  };
  const create=async(source,id,library)=>{
    const task=await downloads.create({source,id,library,mode:'all',merge:false});
    await finish();
    assert.equal(downloads.get(task.id).status,'done');
    return downloads.offlineTasks().find(t=>t.id===task.id);
  };
  const first=await create('huangguo','11');
  const groupId=first.library.groupId;
  const second=await create('huangguo','22',{groupId,season:2});
  const third=await create(key.source,key.seriesId,{groupId,season:3});
  const action=(op,extras,guard=actor)=>offline.action(0,op,{...key,...extras},null,null,guard);
  const detach=(extras,guard)=>action('detach',{taskId:third.id,groupId,season:3,...extras},guard);
  const read=async()=> (await offline.list(0,{view:'season',...key,adult:true})).items[0];
  const clean=async()=>{
    const {token}=await action('preview',{groups:[{...key,ids:['33a']}]});
    await action('confirm',{token});
    assert.equal((await read()).episodes[0].status,'cleaned');
  };
  return {open,db,dataDir,first,second,third,action,detach,read,clean,create,groupId,finish,
    get tasks(){return downloads.offlineTasks();},get downloads(){return downloads;}};
}

test('取消订阅并清理的跨平台季仅解除归属，原资料、清理排除与历史不变，可重新手动下载',media,async t=>{
  const f=await fixture(t);
  await f.clean();
  const before=f.tasks;
  const file=path.join(f.third.dir,'个人备注.txt');
  await writeFile(file,'保留');
  const snapshot=async()=>Promise.all((await readdir(f.third.dir)).sort().map(async name=>[name,await readFile(path.join(f.third.dir,name))]));
  const prior=await snapshot();
  assert.equal((await f.read()).archive,true);
  assert.equal((await f.detach()).ok,true);
  assert.deepEqual(await snapshot(),prior);
  const item=await f.read();
  assert.notEqual(item.groupId,f.groupId);
  assert.equal(item.archive,true);
  assert.equal(item.episodes[0].status,'cleaned');
  assert.deepEqual(f.tasks.slice(0,2),before.slice(0,2));
  assert.deepEqual({...f.tasks[2],library:before[2].library},before[2]);
  const group=(await f.downloads.downloadGroups()).tasks.find(t=>t.id===f.third.id);
  assert.equal(group.library.detached,true);
  await f.open();
  assert.equal((await f.read()).groupId,item.groupId);
  const physical=f.tasks.filter(t=>t.source===key.source&&t.seriesId===key.seriesId);
  const stored=await readAuditArchive(f.dataDir,physical);
  assert.equal(stored.groupId,f.groupId);
  assert.equal(stored.episodes[0].status,'cleaned');
  physical[0].library.detachedFrom='unrelated';
  await assert.rejects(readAuditArchive(f.dataDir,physical),{code:'PROTECTED'});
  await assert.rejects(f.detach(),/归属|变化/);
  await assert.rejects(f.create(key.source,key.seriesId),/主动清理/);
  const newThird=await f.create('huangguo','34',{season:3,groupId:f.groupId});
  assert.equal(newThird.library.groupId,f.groupId);
  assert.notEqual(newThird.library.seriesDir,f.third.library.seriesDir);
  assert.deepEqual(await snapshot(),prior);
  await assert.rejects(f.action('restore',{ids:['33a'],groupId:f.groupId}),/归属/);
  assert.equal((await f.action('restore',{ids:['33a'],groupId:item.groupId})).count,1);
  await f.finish();
  const downloaded=await f.read();
  assert.equal(downloaded.groupId,item.groupId);
  assert.equal(downloaded.episodes[0].status,'ready');
  assert.equal(downloaded.archive,true);
  const refreshed=await readAuditArchive(f.dataDir,f.tasks.filter(t=>t.source===key.source&&t.seriesId===key.seriesId));
  assert.equal(refreshed.episodes[0].status,'ready');
  assert.equal(refreshed.groupId,f.groupId);
  assert.equal(await readFile(file,'utf8'),'保留');
});

test('解除空季必须已明确清理，条件变化、仍有订阅、保护、共用及普通成员均拒绝',media,async t=>{
  const f=await fixture(t);
  await assert.rejects(f.detach(),/清理/);
  await f.clean();
  await assert.rejects(f.detach({season:2}),/归属|变化/);
  await assert.rejects(f.detach({taskId:f.first.id}),/归属|变化/);
  await assert.rejects(f.detach({},admin=>!admin),{code:'PROTECTED'});
  await assert.rejects(f.detach({},Object.assign(()=>true,{localExclusive:()=>false})),{code:'PROTECTED'});
  await f.action('protect',{keep:true});
  await assert.rejects(f.detach(),/保留|保护/);
  await f.action('protect',{keep:false});
  f.db.prepare("INSERT INTO subscriptions VALUES(0,?,?,'v1',0,'{}','{}',0,0)").run(key.source,key.seriesId);
  await assert.rejects(f.detach(),/订阅/);
  assert.equal((await f.read()).groupId,f.groupId);
});

test('正式账号校验只允许主管理员操作自己独占的空季，停用旧页面的重复请求',media,async t=>{
  const {setup,source}=await import('./release24-acl-fixture.mjs');
  const a=await setup({accounts:true});
  t.after(a.close);
  const {admin,trusted}=a.actors,groupId=a.task('1000000101').library.groupId,seriesId='1000000105';
  const result=await a.req(admin,'downloads',{source,id:seriesId,library:{groupId,season:3},mode:'all',merge:false});
  assert.equal(result.status,201,result.data.error);
  const taskId=result.data.id;
  for(let n=0;n<500&&a.downloads.get(taskId).status!=='done';n++)await wait(20);
  assert.equal(a.downloads.get(taskId).status,'done');
  const group={source,seriesId,taskId,season:3,groupId};
  const route='offline/detach';
  const preview=await a.req(admin,'offline/preview',{groups:[{source,seriesId,ids:['ep'+seriesId]}]});
  assert.equal(preview.status,200,preview.data.error);
  const removed=await a.req(admin,'offline/confirm',{token:preview.data.token});
  assert.equal(removed.status,200,removed.data.error);
  assert.equal((await a.req(trusted,route,group)).status,403);
  const ok=await a.req(admin,route,group);
  assert.equal(ok.status,200,ok.data.error);
  assert.notEqual(a.downloads.get(taskId).library.groupId,groupId);
  assert.equal((await a.req(admin,route,group)).status,400);
});

const whole=(ids=['33a'])=>({watchedOnly:false,removeSeasonFiles:true,groups:[{...key,ids,includeMerged:true}]});
test('明确删除整季才清理受管资料和空季目录，保留前两季和防补标记，重启后不报档案缺失',media,async t=>{
  const f=await fixture(t);
  const prior=f.tasks.slice(0,2);
  const name=path.join(f.third.library.seriesDir,'season03-poster.jpg');
  assert.ok((await readFile(name)).length>0);
  const plan=await f.action('preview',whole());
  assert.equal(plan.count,1);
  assert.ok(plan.seasonFiles?.count>=3);
  assert.ok(plan.seasonFiles.bytes>0);
  assert.equal(plan.seasonFiles.folders,1);
  assert(!JSON.stringify(plan).includes(f.dataDir));
  await f.action('confirm',{token:plan.token});
  await assert.rejects(readFile(name),{code:'ENOENT'});
  await assert.rejects(readdir(f.third.dir),{code:'ENOENT'});
  assert.deepEqual(f.tasks.slice(0,2),prior);
  await f.open();
  const detail=await f.read();
  assert.equal(detail.episodes[0].status,'cleaned');
  assert.equal(detail.seasonFilesRemoved,true);
  const row=f.tasks.find(x=>x.seriesId==='33');
  assert.ok(!row.archiveRecord&&!row.metadata?.length&&!row.episodes[0].file);
  assert.equal(row.seasonFilesRemoved,true);
  assert.equal((await f.downloads.inspectSeries(key.source,key.seriesId,{source:key.source,id:key.seriesId,episodes:[{id:'33a'}]})).active,false);
});

test('已删视频且已取消关联的季可按空清单补清资料，不需要伪造视频，不改变旧归属排除',media,async t=>{
  const f=await fixture(t);
  await f.clean();await f.detach();
  const prior=await f.read();
  const p=await f.action('preview',whole([]));
  assert.equal(p.count,0);
  assert.ok(p.seasonFiles?.count>=3);
  const result=await f.action('confirm',{token:p.token});
  assert.equal(result.seasonFiles.count,p.seasonFiles.count);
  await assert.rejects(readdir(f.third.dir),{code:'ENOENT'});
  const last=await f.read();
  assert.equal(last.groupId,prior.groupId);
  assert.equal(last.episodes[0].status,'cleaned');
  assert.equal(f.tasks.find(t=>t.id===f.third.id).library.detachedFrom,f.groupId);
  await assert.rejects(f.action('preview',whole([])));
});

test('整季预览后资料变化、撤权与缩小范围必须在删视频之前拒绝',media,async t=>{
  const f=await fixture(t);
  await assert.rejects(f.action('preview',{...whole(),watchedOnly:true}));
  await assert.rejects(f.action('preview',{...whole(),groups:[{...key,ids:['33a']}]}));
  await assert.rejects(f.action('preview',whole([])));
  const p=await f.action('preview',whole());
  await assert.rejects(f.action('confirm',{token:p.token},()=>false));
  const q=await f.action('preview',whole());
  await writeFile(path.join(f.third.dir,'poster.jpg'),'人工更新');
  await assert.rejects(f.action('confirm',{token:q.token}));
  assert.equal((await f.read()).episodes[0].status,'ready');
  assert.equal(await readFile(path.join(f.third.dir,'poster.jpg'),'utf8'),'人工更新');
});

test('删除整季不递归删除手工文件，保留存在手工内容的目录',media,async t=>{
  const f=await fixture(t);
  const note=path.join(f.third.dir,'我的笔记.txt');
  await writeFile(note,'个人');
  const p=await f.action('preview',whole());
  assert.ok(p.seasonFiles?.preserved>0);
  await f.action('confirm',{token:p.token});
  assert.equal(await readFile(note,'utf8'),'个人');
  assert.equal((await f.read()).episodes[0].status,'cleaned');
});

test('整季清空后手动下载已清理集，重新建立目录和资料，重启可播',media,async t=>{
  const f=await fixture(t);
  const p=await f.action('preview',whole());
  await f.action('confirm',{token:p.token});
  await f.open();
  const owner=f.tasks.find(t=>t.seriesId==='33');
  await f.downloads.syncArchive(owner);
  await assert.rejects(readdir(f.third.dir),{code:'ENOENT'});
  assert.equal((await f.action('restore',{ids:['33a'],groupId:f.groupId})).count,1);
  await f.finish();
  await f.open();
  const item=await f.read();
  assert.equal(item.episodes[0].status,'ready');
  assert.ok(!item.seasonFilesRemoved);
  assert.ok((await readdir(f.third.dir)).includes('aikanduanju-season-03.json'));
});

test('资料清理失败时，尚未提交的资料退回原位置且不覆盖后来出现的文件',media,async t=>{
  const f=await fixture(t);
  await f.clean();await f.detach();
  const {inspectSeasonFiles}=await import('../season-files.mjs');
  const {finishSeasonRemoval}=await import('../season-remove.mjs');
  const allTasks=f.tasks,tasks=allTasks.filter(row=>row.id===f.third.id);
  const assets=await inspectSeasonFiles({root:f.dataDir,tasks,allTasks});
  assert.ok(assets.files.length>=3);
  const before=await Promise.all(assets.files.map(({file})=>readFile(file)));
  const previous=structuredClone(tasks);
  await assert.rejects(finishSeasonRemoval(f.dataDir,assets,{tasks,save:async()=>{throw Error('模拟拒绝写入');}},()=>{}),/模拟拒绝写入/);
  assert.deepEqual(tasks,previous);
  assert.deepEqual(await Promise.all(assets.files.map(({file})=>readFile(file))),before);
  assert.ok(!(await readdir(f.third.library.seriesDir)).some(n=>n.startsWith('.aikan-season-remove-')));
  const fresh=await inspectSeasonFiles({root:f.dataDir,tasks,allTasks});
  const file=fresh.files.at(-1).file;
  await assert.rejects(finishSeasonRemoval(f.dataDir,fresh,{tasks,save:async()=>{
    await writeFile(file,'临时人工资料',{flag:'wx'});throw Error('模拟拒绝写入');
  }},()=>{}));
  assert.equal(await readFile(file,'utf8'),'临时人工资料');
  assert.ok((await readdir(f.third.library.seriesDir)).some(n=>n.startsWith('.aikan-season-remove-')));
});
