import assert from 'node:assert/strict';
import test from 'node:test';
import {execFileSync} from 'node:child_process';
import fs from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {Socket} from 'node:net';
import path from 'node:path';
import {openDb} from '../db.mjs';
import {createDownloads} from '../downloads.mjs';
import {createInbox} from '../inbox.mjs';
import {createTaskEvents} from '../task-events.mjs';

const source='hongguo',seriesId='1234567890123456789';
const epId=n=>'episode-'+n;
const episode=(n,status='done')=>({index:n-1,epId:epId(n),number:n,name:'第 '+n+' 集',status,
  file:n+'.mp4',bytes:0});
const detail=n=>({source,id:seriesId,title:'回执测试',season:7,builtin:true,finished:true,subscriptionComplete:true,
  totalEpisodes:n,episodes:Array.from({length:n},(_,i)=>({id:epId(i+1),name:'第 '+(i+1)+' 集'}))});
let video;
function sample(){
  return video??=execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','color=blue:s=64x96:r=10:d=1',
    '-c:v','libx264','-movflags','frag_keyframe+empty_moov','-f','mp4','pipe:1']);
}

// 快照与消息库使用独立持久化。测试可在落盘、唤醒和实际登记之间任意中断并重启。
async function fixture(t){
  const dir=await fs.mkdtemp(path.join(tmpdir(),'download-notices-'));
  const root=path.join(dir,'downloads'),folder=path.join(root,'Season 07'),state=path.join(root,'tasks.json');
  let db,downloads,inbox,notices;
  const tasks=[],events=[],log=[],inputs=[],ledger=createTaskEvents({onEvent:e=>events.push(e)});
  await fs.mkdir(folder,{recursive:true});
  t.mock.method(globalThis,'fetch',()=>assert.fail('消息不访问网络'));
  const connect=t.mock.method(Socket.prototype,'connect',()=>assert.fail('禁止出站连接'));
  async function close(){
    await notices?.stop();
    await downloads?.shutdown();
    db?.close();
    notices=downloads=inbox=db=undefined;
  }
  t.after(async()=>{
    await close();
    await fs.rm(dir,{recursive:true,force:true,maxRetries:3});
    assert.equal(globalThis.fetch.mock.calls.length,0);
    assert.equal(connect.mock.calls.length,0);
  });
  async function boot({fail=false,options={},prepare}={}){
    await close();
    db=openDb(dir);
    db.exec("INSERT OR IGNORE INTO users VALUES(1,'admin','','',1),(2,'viewer','','',1)");
    db.exec('CREATE TABLE IF NOT EXISTS offline_state(k TEXT PRIMARY KEY,value TEXT NOT NULL)');
    inbox=createInbox({db,can:uid=>uid===1,resolve:(_,e)=>({allowed:true,valid:true,
      target:{season:e.season,numbers:e.numbers}})});
    const record=inbox.record;
    inbox.record=e=>{inputs.push(e);return record(e);};
    downloads=createDownloads({dataDir:dir,catalog:{},provider:{},deferQueueStart:true,log:()=>{},
      onEvent:e=>notices?.onEvent(e),...options});
    await downloads.ready;
    await prepare?.(db);
    if(fail)db.exec("CREATE TEMP TRIGGER fail_insert BEFORE INSERT ON inbox_event BEGIN SELECT RAISE(ABORT,'simulated'); END");
    const {createDownloadNotices}=await import('../download-notices.mjs');
    notices=createDownloadNotices({db,downloads,inbox,log:v=>log.push(v)});
    await notices.start();
    await notices.flush();
  }
  function row(episodes,total,extra={}){
    const at=(tasks.length+1)*1000;
    const item={source,seriesId,id:'dl-test-'+String(tasks.length+1).padStart(6,'0'),title:'回执测试',
      library:{groupId:'trusted',season:7,root,seriesDir:root,seriesName:'回执测试'},dir:folder,episodes,
      status:episodes.some(e=>e.status==='done')?'done':'failed',merged:{status:'none'},
      totalEpisodes:total,finished:true,createdAt:at,updatedAt:at+100,
      archiveList:{complete:true,finished:true,first:1,total,at,rows:detail(total).episodes.map((e,i)=>({...e,number:i+1}))},
      ...extra};
    tasks.push(item);
    return item;
  }
  async function commit(){
    await close();
    for(const task of tasks)for(const ep of task.episodes){
      if(ep.status!=='done'||ep.bytes||!ep.file)continue;
      const file=path.join(folder,ep.file);
      await fs.writeFile(file,sample());
      const st=await fs.stat(file);
      Object.assign(ep,{bytes:st.size,total:st.size,modified:st.mtimeMs,
        meta:{width:64,height:96,duration:1,size:st.size,codec:'h264'}});
    }
    const candidate=ledger.prepare(tasks);
    await fs.writeFile(state,JSON.stringify({version:1,tasks,queue:[],taskEvents:candidate.state}));
    candidate.commit();
  }
  return {dir,root,folder,state,events,inputs,log,row,commit,boot,close,get db(){return db;},get downloads(){return downloads;},
    get notices(){return notices;},get inbox(){return inbox;},
    list:(uid=1,adult=false)=>inbox.list({uid,adult}).items,
    records:()=>db.prepare('SELECT * FROM inbox_event ORDER BY id').all().map(r=>({kind:r.kind,...JSON.parse(r.payload)}))};
}

test('B03.1 R06 首轮不重发旧回执，关页完成 1000 集，站内登记失败后重启只补一条',async t=>{
  const f=await fixture(t);
  f.row([episode(1)],1,{seriesId:'older',libraryData:{adult:true}});
  await f.commit();
  await f.boot();
  assert.deepEqual(f.records(),[]);
  f.row(Array.from({length:1000},(_,i)=>episode(i+1)),1000,{mediaStatus:{state:'pending',attempts:0,checkedAt:2050}});
  await f.commit();
  await f.boot({fail:true});
  assert.deepEqual(f.records(),[]);
  assert.equal(f.downloads.list().tasks[0].status,'done');
  await f.boot();
  const [notice]=f.records();
  assert.equal(notice?.kind,'download');
  assert.equal(notice.count,1000);
  assert.equal(notice.season,7);
  assert.ok(notice.metadataPending);
  for(let i=0;i<100;i++)for(const e of f.events)f.notices.onEvent(e);
  f.notices.onEvent({kind:'result',state:'failed',taskId:notice.taskId,version:1});
  await f.notices.flush();
  await f.boot();
  assert.deepEqual(f.records(),[notice]);
  assert.equal(f.list().length,1);
  assert.doesNotMatch(JSON.stringify([f.records(),f.log]),/\.mp4|\/Users|episode-|simulated|secret/);
});

test('B03.2 R06 补回只认同源同季同一 ID 与显式集号，同一批只列原缺口，分级保持隔离',async t=>{
  const f=await fixture(t);
  f.row([episode(2,'failed'),episode(5,'failed')],7,{libraryData:{adult:true}});
  await f.commit();
  await f.boot();
  f.row([episode(2),episode(3),episode(5)],7);
  await f.commit();
  await f.boot();
  assert.deepEqual(f.records().map(e=>[e.kind,e.numbers]),[['filled',[2,5]]]);
  assert.deepEqual(f.list(1),[]);
  assert.equal(f.list(1,true).length,1);
  const msg=f.list(1,true)[0];
  const {target}=f.inbox.action({uid:1,adult:true},{scope:'u1',action:'open',id:msg.id});
  assert.deepEqual(target,{season:7,numbers:[2,5]});
  await f.boot();
  assert.equal(f.list(1,true)[0].read,true);
});

test('B03.1/2 普通单集、待核集号、已清理、空白、被替换和未通过检查的视频不发布',async t=>{
  const f=await fixture(t);
  await f.boot();
  const cases=['single','subset','disputed','cleaned','empty','damaged','provisional','hidden','mismatch','noscan','replaced','swapped'];
  for(const name of cases){
    const r=f.row([episode(1),episode(2)],2,{seriesId:name});
    if(name==='single'){r.episodes.pop();r.totalEpisodes=1;r.archiveList.rows.pop();r.archiveList.total=1;}
    if(name==='subset')r.episodes.pop();
    if(name==='disputed')r.archiveList.complete=false;
    if(name==='provisional')r.episodes[1].provisional=true;
    if(name==='hidden')r.hidden=true;
    if(name==='mismatch')r.episodes[0].epId='other';
    if(name==='swapped')r.episodes.reverse().forEach((ep,i)=>ep.number=i+1);
    for(const ep of r.episodes)ep.file=name+'-'+ep.file;
    if(name==='noscan')Object.assign(r.episodes[0],{bytes:3,modified:10});
  }
  await f.commit();
  await fs.writeFile(path.join(f.folder,'empty-1.mp4'),'');
  await fs.writeFile(path.join(f.folder,'replaced-2.mp4'),'abc');
  await f.boot({prepare:async db=>{
    const stat=await fs.stat(path.join(f.folder,'damaged-1.mp4'));
    const store=db.prepare('INSERT OR REPLACE INTO offline_state VALUES(?,?)');
    store.run(JSON.stringify(['clean',source,'cleaned',epId(1)]),'10');
    store.run(JSON.stringify(['inspect',source,'damaged',epId(1)]),JSON.stringify({
      ok:false,stamp:JSON.stringify([stat.dev,stat.ino,stat.size,stat.mtimeMs])}));
  }});
  assert.deepEqual(f.records(),[]);
});

test('B03.2 旧失败与缺失仅凭相同位置不算补回，换 ID、换季、清理和空视频均拦截',async t=>{
  const f=await fixture(t);
  const cases=['new-id','new-season','cleaned','empty','moved','no-number','other-source','blank'];
  for(const name of cases)f.row([episode(3,'failed')],5,{seriesId:name});
  await f.commit();
  await f.boot();
  for(const name of cases){
    const ep=episode(3);
    ep.file=name+'-'+ep.file;
    const task=f.row([ep],5,{seriesId:name});
    if(name==='new-id')ep.epId='new-id';
    if(name==='new-season')task.library.season=8;
    if(name==='moved')ep.number=4;
    if(name==='no-number')delete ep.number;
    if(name==='other-source')task.source='other';
    if(name==='blank')ep.epId=' ';
  }
  await f.commit();
  await fs.writeFile(path.join(f.folder,'empty-3.mp4'),'');
  await f.boot({prepare:db=>db.prepare('INSERT OR REPLACE INTO offline_state VALUES(?,?)')
    .run(JSON.stringify(['clean',source,'cleaned',epId(3)]),'10')});
  assert.deepEqual(f.records(),[]);
});

test('R06 短重试和资料待补期间静默，耗尽后每季每原因合并一条，仅管理者可见',async t=>{
  const f=await fixture(t);
  await f.boot();
  const r=f.row([episode(1),episode(2,'failed')],2,{subscription:true,
    mediaStatus:{state:'pending',attempts:1,checkedAt:1050}});
  await f.commit();
  const sub={status:'failed',failed:1,retryMode:'short',attempts:[[epId(2),{count:1,due:2500}]]};
  await f.boot({prepare:db=>db.prepare('INSERT INTO subscriptions VALUES(?,?,?,?,?,?,?,?,?)')
    .run(0,source,seriesId,'a',1,JSON.stringify({enabled:true,retryFailed:true}),JSON.stringify(sub),2500,100)});
  assert.deepEqual(f.records(),[]);
  sub.retryMode='periodic';
  sub.attempts[0][1].count=3;
  f.db.prepare('UPDATE subscriptions SET state=?').run(JSON.stringify(sub));
  await f.notices.flush();
  assert.deepEqual(f.records().map(e=>e.reason),['episodes']);
  r.mediaStatus={state:'failed',attempts:3,missing:['分季 NFO'],checkedAt:2000};
  await f.commit();
  await f.boot();
  assert.deepEqual(f.records().map(e=>e.reason),['episodes','metadata']);
  assert.deepEqual(f.list(1).map(e=>e.kind),['attention','attention']);
  assert.deepEqual(f.list(2),[]);
  assert.deepEqual(f.list(0),[]);
  for(const e of f.events)f.notices.onEvent(e);
  await f.notices.flush();
  assert.equal(f.records().length,2);
});

test('R06 顺序待确认以已提交差异版本去重，旧待核只建基准，重启不重发',async t=>{
  const f=await fixture(t);
  f.row([episode(1),episode(2),episode(3)],3);
  await f.commit();
  await f.boot();
  const order=(...numbers)=>({...detail(3),episodes:numbers.map((n,i)=>({id:epId(n),name:'第 '+(i+1)+' 集'}))});
  for(let i=0;i<100;i++)assert.equal(f.downloads.orderStatus(order(2,1,3)),true);
  await f.notices.flush();
  assert.deepEqual(f.records().map(e=>e.kind),['files']);
  assert.deepEqual(f.list(2),[]);
  await f.boot();
  f.downloads.orderStatus(order(2,1,3));
  await f.notices.flush();
  assert.equal(f.records().length,1);
  f.downloads.orderStatus(order(3,2,1));
  await f.notices.flush();
  assert.equal(f.records().length,2);
  assert.deepEqual(f.list(0),[]);
  assert.deepEqual((await fs.readdir(f.folder)).sort(),['1.mp4','2.mp4','3.mp4']);
});

test('R06 文件待核已保存、消息登记失败后重启补投，首次接入已有待核不补发',async t=>{
  const f=await fixture(t);
  f.row([episode(1),episode(2)],2);
  await f.commit();
  const order={...detail(2),episodes:[{id:epId(2),name:'第 1 集'},{id:epId(1),name:'第 2 集'}]};
  await f.boot({fail:true});
  assert.equal(f.downloads.orderStatus(order),true);
  await f.notices.flush();
  assert.deepEqual(f.records(),[]);
  await f.boot();
  assert.deepEqual(f.records().map(e=>e.kind),['files']);
  assert.equal(f.downloads.hasPendingOrder(source,seriesId),true);
  await f.boot();
  assert.equal(f.records().length,1);
});

test('B03.2 真实任务入队前已核实来源缺口，下载后只报该缺口和全季，常规单集保持静默',async t=>{
  const f=await fixture(t);
  let d={...detail(4),episodes:detail(4).episodes.filter((_,i)=>i!==1),
    subscriptionComplete:false,gapLabel:'第 2 集暂未提供',gapRanges:[[2,2]]};
  const streams=[];
  const options={catalog:{detail:async()=>d},provider:{stream:async id=>{
    streams.push(id);
    return {codec:'h264',quality:'1080p',total:sample().length,chunk:async()=>sample()};
  }}};
  await f.boot({options});
  f.downloads.startQueue();
  const launch=async episodeIds=>{
    const task=await f.downloads.create({source,id:seriesId,mode:'selection',episodeIds,merge:false});
    const {setTimeout:wait}=await import('node:timers/promises');
    for(let i=0;i<500;i++){
      const timeline=await f.downloads.taskTimeline(task.id).catch(()=>null);
      if(timeline?.events.some(e=>e.taskId===task.id&&e.kind==='result'&&e.state==='done'))break;
      await wait(10);
    }
    assert.equal(f.downloads.get(task.id).status,'done');
    await f.notices.flush();
  };
  await launch([epId(1)]);
  assert.deepEqual(f.records(),[]);
  await launch([epId(3),epId(4)]);
  assert.deepEqual(f.records(),[]);
  d=detail(4);
  await launch([epId(2)]);
  assert.deepEqual(f.records().map(e=>[e.kind,e.numbers??e.count]),[['filled',[2]],['download',4]]);
  await f.boot({options});
  assert.equal(f.records().length,2);
  assert.deepEqual(streams,[1,3,4,2].map(epId));
});

test('R06 完整前一批失败已被补回，后续只重试剩余单集不重复报旧缺口',async t=>{
  const f=await fixture(t);
  const r=f.row([episode(1,'failed'),episode(2,'failed'),episode(3)],3);
  await f.commit();
  await f.boot();
  async function retry(index){
    r.status='queued';
    r.episodes[index].status='pending';
    await f.commit();
    r.status='done';
    r.episodes[index].status='done';
    await f.commit();
    await f.boot();
  }
  await retry(0);
  await retry(1);
  assert.deepEqual(f.records().filter(e=>e.kind==='filled').map(e=>e.numbers),[[1],[2]]);
  assert.deepEqual(f.list().map(r=>r.kind).sort(),['download','filled','filled']);
});

test('B03.1 多批回执离线积压只把整季完成记到最后成功的任务，不重复统计较早批次',async t=>{
  const f=await fixture(t);
  await f.boot();
  f.row([episode(1),episode(2)],3);
  await f.commit();
  const last=f.row([episode(3)],3);
  await f.commit();
  await f.boot();
  assert.deepEqual(f.records().map(e=>[e.kind,e.taskId]),[['download',last.id]]);
});

test('R06 无效来源身份不入箱且不阻断其他季，重复或同文件冒领不能算整季',async t=>{
  const f=await fixture(t);
  await f.boot();
  const invalid=f.row([episode(1),episode(2)],2,{seriesId:'https://site.invalid/?token=secret'});
  for(const ep of invalid.episodes)ep.file='not-'+ep.file;
  f.row([episode(1),{...episode(2),file:'1.mp4'}],2,{seriesId:'same-file'});
  const real=f.row([episode(1),episode(2)],2);
  for(const ep of real.episodes)ep.file='real-'+ep.file;
  await f.commit();
  await f.boot();
  assert.deepEqual(f.records().map(e=>e.taskId),[real.id]);
  assert.doesNotMatch(JSON.stringify(f.db.prepare('SELECT * FROM inbox_position').all()),/site.invalid|secret/);
});

test('R06 旧顺序待核只建基准，暂定目录或没有明确集号的后续检查不能生成新版本',async t=>{
  const f=await fixture(t);
  f.row([episode(1),episode(2)],2);
  await f.commit();
  await fs.writeFile(path.join(f.root,'order-pending.json'),JSON.stringify([source+'|'+seriesId]));
  await f.boot();
  const order={...detail(2),episodes:[{id:epId(2),name:'第 1 集'},{id:epId(1),name:'第 2 集'}]};
  assert.equal(f.downloads.orderStatus(order),true);
  await f.notices.flush();
  assert.deepEqual(f.records(),[]);
  f.downloads.orderStatus({...order,provisional:true});
  f.downloads.orderStatus({...order,episodes:[{id:'unknown',name:'预告'},{id:epId(1),name:'未知'}]});
  await f.notices.flush();
  assert.deepEqual(f.records(),[]);
});

test('R06 资料待办只针对仍有可播放视频的一季，空白、清理或残留回执保持静默',async t=>{
  const f=await fixture(t);
  await f.boot();
  const r=f.row([episode(1)],1,{mediaStatus:{state:'failed',attempts:3,checkedAt:2010,missing:['分季 NFO']}});
  await f.commit();
  await fs.unlink(path.join(f.folder,r.episodes[0].file));
  await f.boot();
  assert.deepEqual(f.records(),[]);
});

test('R06 顺序确认需核对发生变更的本地文件，已清理或丢失不发送文件消息',async t=>{
  const f=await fixture(t);
  f.row([episode(1),episode(2)],2);
  await f.commit();
  await f.boot();
  await fs.unlink(path.join(f.folder,'1.mp4'));
  await fs.unlink(path.join(f.folder,'2.mp4'));
  const order={...detail(2),episodes:[{id:epId(2),name:'第 1 集'},{id:epId(1),name:'第 2 集'}]};
  assert.equal(f.downloads.orderStatus(order),true);
  await f.notices.flush();
  assert.deepEqual(f.records(),[]);
});

test('R06 短重试等待期间重新核对订阅状态，无需每轮重新扫描已成功的视频',async t=>{
  const f=await fixture(t);
  await f.boot();
  f.row([episode(1),episode(2,'failed')],2,{subscription:true});
  await f.commit();
  const sub={status:'failed',failed:1,retryMode:'short',attempts:[[epId(2),{count:1,due:2500}]]};
  await f.boot({prepare:db=>db.prepare('INSERT INTO subscriptions VALUES(?,?,?,?,?,?,?,?,?)')
    .run(0,source,seriesId,'a',1,JSON.stringify({enabled:true,retryFailed:true}),JSON.stringify(sub),2500,100)});
  const stat=t.mock.method(fs,'lstat');
  await f.notices.flush();
  assert.equal(stat.mock.calls.length,0);
  assert.deepEqual(f.records(),[]);
});

test('R06 任务被较早失败后续补齐，重启不按旧回执额外提醒，常规权限撤销不写任务',async t=>{
  const f=await fixture(t);
  await f.boot();
  const bad=f.row([episode(1,'failed')],2);
  await f.commit();
  f.row([episode(1),episode(2)],2);
  await f.commit();
  await f.boot();
  assert.deepEqual(f.records().map(r=>r.kind).sort(),['download','filled']);
  assert.equal(f.downloads.get(bad.id).status,'failed');
  const before=await fs.readFile(f.state);
  const first=f.list(2)[0];
  f.inbox.action({uid:2,adult:false},{scope:'u2',action:'remove',id:first.id});
  assert.equal(f.list(1).length,2);
  assert.equal(f.list(2).length,1);
  await f.notices.flush();
  assert.deepEqual(await fs.readFile(f.state),before);
});

test('B03.1 原有分季 JSON 需要保护时，按入队时核实的完整目录确认视频，保留原文件并标资料待补',async t=>{
  const f=await fixture(t);
  const options={catalog:{detail:async()=>detail(2)},provider:{stream:async()=>({
    codec:'h264',quality:'1080p',total:sample().length,chunk:async()=>sample()})}};
  await f.boot({options});
  const task=await f.downloads.create({source,id:seriesId,mode:'all',merge:false});
  const archive=path.join(task.dir,'aikanduanju-season-07.json');
  await fs.writeFile(archive,'user file');
  f.downloads.startQueue();
  const {setTimeout:wait}=await import('node:timers/promises');
  for(let i=0;i<500;i++){
    const timeline=await f.downloads.taskTimeline(task.id).catch(()=>null);
    if(timeline?.events.some(e=>e.taskId===task.id&&e.kind==='result'&&e.state==='done'))break;
    await wait(10);
  }
  await f.notices.flush();
  assert.equal(f.downloads.get(task.id).status,'done');
  assert.equal(await fs.readFile(archive,'utf8'),'user file');
  assert.deepEqual(f.records().map(e=>[e.kind,e.count,e.metadataPending]),[['download',2,true]]);
  await f.boot({options});
  assert.equal(f.records().length,1);
  assert.doesNotMatch(JSON.stringify(JSON.parse(await fs.readFile(f.state)).taskEvents),/episode-|mp4|user file/);
});

test('R06 顺序事件遇到系统时间回拨按提交次序保留不同已核实版本',async t=>{
  const f=await fixture(t);
  f.row([episode(1),episode(2),episode(3)],3);
  await f.commit();
  await f.boot();
  let at=6000;
  t.mock.method(Date,'now',()=>at);
  const order=(...numbers)=>({...detail(3),episodes:numbers.map((n,i)=>({id:epId(n),name:'第 '+(i+1)+' 集'}))});
  f.downloads.orderStatus(order(2,1,3));
  await f.notices.flush();
  at-=1000;
  f.downloads.orderStatus(order(3,2,1));
  await f.notices.flush();
  assert.deepEqual(f.records().map(e=>[e.kind,e.at]),[['files',6000],['files',5000]]);
});

test('R06 同版本视频已齐与资料失败同时提交，整季通知保留资料待补，管理员另见处理入口',async t=>{
  const f=await fixture(t);
  await f.boot();
  f.row([episode(1),episode(2)],2,{mediaStatus:{state:'failed',attempts:3,checkedAt:1600,missing:['分季 NFO']}});
  await f.commit();
  await f.boot();
  assert.deepEqual(f.list(1).map(r=>r.kind).sort(),['attention','download']);
  assert.deepEqual(f.list(2).map(r=>r.kind),['download']);
  assert.match(f.list(2)[0].subtitle,/资料待补/);
});

test('B03.2 补回按原集号对齐每个不可变 ID，任务内部顺序不改变到达目标',async t=>{
  const f=await fixture(t);
  f.row([episode(2,'failed'),episode(5,'failed')],6);
  await f.commit();
  await f.boot();
  f.row([episode(5),episode(2)],6);
  await f.commit();
  await f.boot();
  const item=f.inputs.find(e=>e.kind==='filled');
  assert.deepEqual(item.numbers,[2,5]);
  assert.deepEqual(item.episodeIds,[epId(2),epId(5)]);
});

test('B03 旧待办在资料已修复、补集已接管、同一任务已重试时均不得再作为处理目标',async t=>{
  const f=await fixture(t);
  await f.boot();
  const task=f.row([episode(1),episode(2,'failed')],2,{mediaStatus:{
    state:'failed',attempts:3,checkedAt:2200,missing:['分季 NFO']}});
  await f.commit();
  await f.boot();
  const attention=f.inputs.filter(r=>r.kind==='attention');
  assert.equal(attention.length,2);
  for(const row of attention){
    assert.equal(f.downloads.noticeAttention(row),true);
    assert.equal(f.downloads.noticeAttention({...row,sequence:row.sequence+1}),false);
    assert.equal(f.downloads.noticeAttention({...row,season:3}),false);
    assert.equal(f.downloads.noticeAttention({...row,source:'other'}),false);
  }
  task.mediaStatus={state:'complete',attempts:0,checkedAt:3200};
  await f.commit();
  f.row([episode(2)],2);
  await f.commit();
  await f.boot();
  for(const row of attention)assert.equal(f.downloads.noticeAttention(row),false);
});

test('B03.2 同季另一个任务尚未结案时保留第一批补回，重启后等活动任务结束再按批补投',async t=>{
  const f=await fixture(t);
  f.row([episode(1),episode(2,'failed')],3);
  await f.commit();
  await f.boot();
  const recovered=f.row([episode(2)],3);
  await f.commit();
  const active=f.row([episode(3,'pending')],3,{status:'paused'});
  await f.commit();
  await f.boot();
  assert.deepEqual(f.records(),[]);
  await f.boot();
  assert.deepEqual(f.records(),[]);
  active.status='queued';
  await f.commit();
  active.status='done';
  active.episodes[0].status='done';
  await f.commit();
  await f.boot();
  assert.deepEqual(f.records().map(e=>[e.kind,e.taskId,e.numbers||e.count]),[
    ['filled',recovered.id,[2]],['download',active.id,3]]);
  await f.boot();
  assert.equal(f.records().length,2);
});

test('B03 生产者与实际收件箱联测，同号更换任一原 ID 都使旧补回链接失效，任务关闭后不再显示待办',async t=>{
  const {createNoticeCenter}=await import('../notice-center.mjs');
  const f=await fixture(t);
  await f.boot();
  f.row([episode(2,'failed'),episode(5,'failed')],6);
  await f.commit();
  await f.boot();
  const open=()=>createNoticeCenter({db:f.db,downloads:f.downloads,can:uid=>uid===1});
  const first=open();
  const todo=first.list(1).items[0];
  assert.equal(todo.kind,'attention');
  assert.equal(first.action(1,{action:'open',scope:'u1',id:todo.id}).target.kind,'tasks');
  first.stop();
  const fixed=f.row([episode(5),episode(2)],6);
  await f.commit();
  await f.boot();
  const center=open();
  const [msg]=center.list(1).items;
  assert.equal(msg.kind,'filled');
  assert.equal(center.action(1,{action:'open',scope:'u1',id:todo.id}).changed,true);
  const action={action:'open',scope:'u1',id:msg.id};
  assert.equal(center.action(1,action).target.number,2);
  assert.doesNotMatch(JSON.stringify(f.records()),/episode-2|episode-5/);
  center.stop();
  fixed.episodes[0].epId='same-number-new-id';
  await f.commit();
  await f.boot();
  const restarted=open();
  assert.equal(restarted.action(1,action).changed,true);
  restarted.stop();
});

test('下载异常通知只保留安全的失败类别，不把片源路径写入收件箱',async t=>{
  const f=await fixture(t);
  await f.boot();
  f.row([1,2].map(n=>({...episode(n,'failed'),error:'未能核实分集视频轨，请稍后重试 https://example.invalid/secret.mp4'})),2);
  await f.commit();
  await f.boot();
  const [notice]=f.list();
  assert.equal(notice.category,'下载失败');
  assert.match(notice.subtitle,/2 集下载未完成.*视频轨校验未通过/);
  assert.equal(f.records()[0].failureKind,'track');
  assert.doesNotMatch(JSON.stringify(f.records()),/example\.invalid|secret/);
  assert.deepEqual(f.list(2),[]);
});
