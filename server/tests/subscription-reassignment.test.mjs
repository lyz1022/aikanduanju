import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {openDb} from '../db.mjs';
import {createSubscriptions} from '../subscriptions.mjs';
import {createFollowCalendar} from '../follow-calendar.mjs';
import {createSeasonMonitor} from '../season-monitor.mjs';

const source='hongguo',first='701000000001',parent='701000000020',prior='701000000099',target='701000000019';
const published=(id,season)=>({id,season,playable:true,episodes:1});
const waiting={id:prior,season:19,playable:false,episodes:0,status:'预计1月1日上线'};
const released=published(target,19);
const episode='781000000001';
function scene(t,from=18) {
  const dir=mkdtempSync(path.join(tmpdir(),'season-identity-')),db=openDb(dir);
  let time=Date.UTC(2027,0,1),allowed=true;
  const now=()=>time;
  const log=createFollowCalendar({db,now});
  const table=child=>[published(first,1),published(parent,from),child];
  const jobs=[],calls=[],files=[];
  const catalog={
    rows:table(waiting),
    async detail(src,id,opts){
      calls.push([id,opts]);
      if(id===target)await catalog.hook?.();
      return structuredClone({source:src,id,builtin:true,title:'样片',seasonLookupOk:true,subscriptionComplete:true,finished:true,
        episodes:[{id:id===target?episode:id,number:1,name:'第1集'}],seasons:catalog.rows,...(id===target&&catalog.patch)});
    }
  };
  const downloads={
    getSettings:()=>({library:{detectSeasons:true,autoDownloadSeasons:true}}),
    shelfTasks:()=>files,
    downloadGroups:async()=>({tasks:[]}),
    inspectSeries:async(_,id)=>({done:id===parent?[id]:files.some(t=>t.seriesId===id)?[episode]:[],active:false,failed:[],canceled:[]}),
    async create(task,internal){assert((internal||task).shouldRun());jobs.push(task);},
  };
  const sub=createSubscriptions({db,now,catalog,downloads,followLog:log,mayQueue:()=>allowed});
  t.after(()=>{sub.stop();db.close();rmSync(dir,{recursive:true,force:true});});
  const agenda=(local=[])=>log.list({uid:1,subscriptionUid:0,subscriptions:sub.list(0),follows:[],local,
    permit:()=>true,rated:t=>t,adult:false}).items.filter(r=>r.kind!=='undated');
  return {db,now,log,catalog,downloads,sub,jobs,files,calls,table,agenda,
    book:async()=>{await sub.save(0,{source,id:parent,autoSeasons:true});catalog.rows=table(released);},
    due:async()=>{time+=6*3600_000+1;await sub.scan();await sub.scan();},
    advance:days=>time+=days*86400000,revoke:()=>{allowed=false;}};
}

test('预约换号后按原订阅授权追新季和迟发季，旧本地排期只显示一条已上线',async t=>{
  for(const from of [18,20]){
    const f=scene(t,from);
    await f.book();
    assert.deepEqual(f.agenda().map(r=>r.kind),['expected']);
    await f.due();
    assert.deepEqual(f.jobs.map(j=>[j.id,j.episodeIds]),[[target,[episode]]]);
    assert(f.calls.filter(([id])=>id===target).every(([,opts])=>opts.freshSeason));
    const old=[{source,seriesId:parent,title:'旧排期',upcoming:[{...waiting,releaseText:waiting.status,available:false}]}];
    const released=f.agenda(old);
    assert.deepEqual(released.map(r=>[r.kind,r.targetId]),[['released',target]]);
    assert.equal(released[0].scheduledText,waiting.status);
    assert(!JSON.stringify(released).includes(prior));
    f.sub.remove(0,source,target);
    await f.due();
    assert.equal(f.jobs.length,1);
    assert(!f.sub.has(0,source,target));
  }
});

test('订阅整剧手动检查和提前通知都核实换号；已下载不重复创建任务',async t=>{
  for(const trigger of ['series','hint','existing']){
    const f=scene(t,20);await f.book();
    if(trigger==='series'){
      await f.sub.checkSeries(0,source,parent);
      while(f.sub.seriesStatus(0)?.running)await new Promise(r=>setImmediate(r));
      assert.equal(f.sub.seriesStatus(0).added,1);
    }else{
      if(trigger==='existing')f.files.push({source,seriesId:target,status:'done'});
      assert.equal(f.sub.notifyRelease({parentIds:[parent],seriesId:target,season:19,isCurrent:()=>true,
        reservation:{id:target,season:19,firstId:first,previousId:prior}}),1);
      await f.sub.scan();await f.sub.scan();
    }
    assert(f.sub.has(0,source,target));
    assert.deepEqual(f.jobs.map(j=>j.id),trigger==='existing'?[]:[target]);
  }
});

test('换号冲突、网络和目录不完整保留旧预约及派发机会，恢复后可追；子季派发前再验',async t=>{
  for(const error of ['first','moved','missing','reverse','directory','timeout','late']){
    const f=scene(t,20);await f.book();
    if(error==='first')f.catalog.rows[0].id='701000000002';
    if(error==='moved')f.catalog.rows.push(published(prior,17));
    if(error==='missing')f.catalog.rows=f.catalog.rows.slice(0,-1);
    if(error==='reverse')f.catalog.patch={seasons:f.catalog.rows.slice(1)};
    if(error==='directory')f.catalog.patch={gapRanges:[[1,1]]};
    if(error==='timeout')f.catalog.hook=()=>{throw new Error('not reachable');};
    if(error==='late'){
      await f.sub.check(0,source,parent);
      assert(f.sub.has(0,source,target));
      f.catalog.patch={seasonLookupOk:false};
      await f.sub.check(0,source,target);
    }else{
      await f.sub.check(0,source,parent);
      assert.equal(f.sub.has(0,source,target),false,error);
      assert.deepEqual(f.agenda().map(r=>r.kind),['expected'],error);
    }
    assert.deepEqual(f.jobs,[],error);
    f.catalog.rows=f.table(released);f.catalog.patch=null;f.catalog.hook=null;
    await f.due();
    assert.deepEqual(f.jobs.map(j=>j.id),[target],error);
  }
});

test('换号不绕开原号与正片的排除记录、改名确认、管理员撤权及取消订阅',async t=>{
  for(const reason of ['old','current','oldFile','deleted','order','revoke','stop']){
    const f=scene(t);await f.book();
    if(['old','current'].includes(reason))f.db.prepare('INSERT INTO hongguo_season_exclusions VALUES(0,?)').run(reason==='old'?prior:target);
    if(reason==='oldFile')f.files.push({source,seriesId:prior});
    if(reason==='deleted')f.sub.setLibraryPolicy((_,id)=>({excluded:id===prior}));
    if(reason==='order')f.downloads.hasPendingOrder=(_,id)=>id===target;
    if(reason==='revoke')f.catalog.hook=f.revoke;
    if(reason==='stop')f.catalog.hook=()=>f.sub.remove(0,source,parent);
    await f.due();await f.due();
    assert.deepEqual(f.jobs,[],reason);
    assert(!f.sub.has(0,source,target),reason);
  }
});

test('独立追剧换号先核实后派发，失败重试仍保留原预约，取消后不可派发',async t=>{
  for(const from of [18,20]){
    for(const cancel of [false,true]){
      const f=scene(t,from);
      f.db.exec("INSERT INTO users(username,phash,salt,created_at) VALUES('local','','',0)");
      f.db.prepare("INSERT INTO follows(user_id,source,vod_id,created_at) VALUES(1,?,?,1)").run(source,parent);
      const monitor=createSeasonMonitor({...f,canDownload:true,followLog:f.log});
      t.after(()=>monitor.stop());
      const inspect=()=>monitor.observe(1,parent,f.catalog.rows);
      await inspect();
      f.catalog.rows=f.table(released);
      f.catalog.patch={numberConflict:true};
      await inspect();assert.deepEqual(f.jobs,[]);
      f.catalog.patch=null;
      if(cancel)f.catalog.hook=()=>f.db.exec('DELETE FROM follows');
      await inspect();await inspect();
      assert.deepEqual(f.jobs.map(j=>j.id),cancel?[]:[target]);
    }
  }
});

test('本地换号与已有订阅锚点共同消除旧预告；不泄露内部编号、不影响其他系列',async t=>{
  const f=scene(t);
  await f.book();
  const local=[{source,seriesId:parent,title:'本地样片',upcoming:[
    {id:target,previousId:prior,season:19,available:true,releaseText:'已上线'}]}];
  const merged=f.agenda(local);
  assert.deepEqual(merged.map(r=>r.kind),['released']);
  assert(!JSON.stringify(merged).includes(prior));
  const season19={source,id:target,done:1,title:'同名也是另一部'};
  const separate=()=>f.log.list({uid:1,subscriptionUid:0,follows:[],subscriptions:[...f.sub.list(0),season19],
    permit:()=>true,rated:r=>r,adult:false}).items.filter(r=>r.kind==='expected');
  const save=firstId=>f.db.prepare('INSERT OR REPLACE INTO follow_calendar_log VALUES(?,?,?,?,?,?,?,?)')
    .run('subscription',0,source,target,1,1,f.now(),JSON.stringify({firstId,season:19,next:[],updates:[]}));
  save('701000000088');assert.equal(separate().length,1);
  save(first);assert.deepEqual(separate(),[]);
});

test('其他已知季连缺两次不能消除交叉核验基准，目录恢复后只派发一次',async t=>{
  const f=scene(t);
  const other=published('701000000022',20);
  f.catalog.rows.push(other);
  await f.book();
  await f.due();await f.due();
  assert.deepEqual(f.jobs,[]);
  f.catalog.rows.push(other);
  await f.due();
  assert.deepEqual(f.jobs.map(j=>j.id),[target]);
});

function manual(t,from=18){
  const f=scene(t,from),tables=[];
  f.catalog.loadSeasonCalendar=async(id,opts)=>{
    tables.push([id,opts]);
    return structuredClone(f.catalog.result||{rows:f.catalog.rows});
  };
  const read=()=>f.db.prepare("SELECT * FROM subscriptions ORDER BY vod_id").all();
  const refresh=options=>f.sub.refreshCalendar(0,parent,options);
  const download=(entry={id:parent,targetId:target,season:19},options)=>f.sub.calendarDownload(0,entry,options);
  return {...f,tables,read,refresh,download};
}

test('追剧页只更新日历，重复核对和确认不消费普通或迟发季的追季授权',async t=>{
  for(const from of [18,20]){
    const f=manual(t,from);await f.book();
    const initial=f.read();
    assert.deepEqual(f.sub.calendarAnchors(0),[parent]);
    assert.deepEqual(f.sub.calendarAnchors(0,{permit:()=>false}),[]);
    assert.equal((await f.download()).state,'blocked');
    f.tables.length=f.calls.length=0;
    const checked=await f.refresh();
    assert.equal(checked.state,'ok');
    assert.deepEqual(f.tables,[[parent,{fresh:true,local:true}]]);
    assert.deepEqual(f.calls,[[target,{metadataOnly:true,freshSeason:true}]]);
    assert.deepEqual(checked.items.map(r=>[r.id,r.targetId,r.episodes,r.date,r.downloadable]),
      [[parent,target,1,'2027-01-01',true]]);
    assert.deepEqual(checked.items,(await f.refresh()).items);
    assert.deepEqual(f.agenda().map(r=>[r.kind,r.targetId]),[['released',target]]);
    const prepared=await f.download();
    assert.equal(prepared.state,'ready');assert.equal(prepared.detail.id,target);
    assert.equal(prepared.review(),true);
    assert.deepEqual(f.jobs,[]);assert.deepEqual(f.read(),initial);
    await f.due();
    assert.deepEqual(f.jobs.map(j=>j.id),[target]);
    const child=JSON.parse(f.read().find(r=>r.vod_id===target).state);
    assert.equal(child.previousSeasonId,prior);
  }
});

test('已经入库的新季保留真实日期，整剧仅刷新一次父表，不反复请求已入库目录',async t=>{
  const f=manual(t);await f.book();
  f.files.push({source,seriesId:target,status:'done'});
  await f.due();
  assert.deepEqual(f.sub.calendarAnchors(0),[parent]);
  f.calls.length=0;
  const result=await f.refresh();
  assert.equal(result.state,'ok');
  assert.deepEqual(result.items,[]);
  assert.deepEqual(f.agenda().map(r=>[r.targetId,r.date]),[[target,'2027-01-01']]);
  assert.deepEqual(f.calls,[]);
  assert.equal((await f.download()).state,'blocked');
  assert.deepEqual(f.jobs,[]);
});

test('立即检查只列可信基准后新出现的可播季，不把普通往季和首次目录当成刚上线',async t=>{
  const f=manual(t);f.catalog.rows.pop();
  await f.sub.save(0,{source,id:parent,autoSeasons:false});
  f.calls.length=0;
  assert.deepEqual((await f.refresh()).items,[]);
  f.catalog.rows.push(published('701000000013',13),released);
  const result=await f.refresh();
  assert.deepEqual(result.items.map(i=>i.season),[19]);
  assert.deepEqual(f.calls.map(c=>c[0]),[target]);
  assert.deepEqual(f.agenda().map(r=>r.season),[19]);
  assert.equal((await f.download({id:parent,targetId:'701000000013',season:13})).state,'blocked');
  assert.deepEqual(f.jobs,[]);
});

test('临时撤下的预约保留待核，网络、目录和归属异常区分，恢复后才可勾选',async t=>{
  const f=manual(t);await f.book();
  f.catalog.result={rows:f.table(released).slice(0,-1)};
  assert.deepEqual((await f.refresh()).items,[]);
  assert.deepEqual(f.agenda().map(r=>r.kind),['expected']);
  f.catalog.result={reason:'timeout'};
  assert.equal((await f.refresh()).state,'failed');
  f.catalog.result=undefined;f.catalog.hook=()=>{throw Error('network');};
  assert.equal((await f.refresh()).state,'failed');
  f.catalog.hook=null;f.catalog.patch={gapRanges:[[1,1]]};
  assert.equal((await f.refresh()).state,'blocked');
  assert.deepEqual(f.agenda().map(r=>r.kind),['expected']);
  f.catalog.patch=null;
  assert.equal((await f.refresh()).items[0].downloadable,true);
  f.catalog.rows=f.table({...released,episodes:2});
  assert.equal((await f.download()).state,'blocked');
  assert.deepEqual(f.jobs,[]);
});

test('日历核实后取消原号、改名待核、撤销权限均使待确认失效，自动检查仍遵从原号保护',async t=>{
  for(const reason of ['old','new','rename','sub','revoke']){
    const f=manual(t,20);await f.book();await f.refresh();
    const ready=await f.download();
    if(reason==='old'||reason==='new')f.db.prepare('INSERT INTO hongguo_season_exclusions VALUES(0,?)').run(reason==='old'?prior:target);
    if(reason==='rename')f.downloads.hasPendingOrder=(_,id)=>id===prior;
    if(reason==='revoke')f.revoke();
    if(reason==='sub')f.sub.remove(0,source,parent);
    assert.equal(ready.review(),false,reason);
    assert.equal((await f.download()).state,'blocked',reason);
    await f.due();await f.due();
    assert.deepEqual(f.jobs,[],reason);
  }
});

test('独立追剧只写日历的检查不消费第十九季预约，随后保留自动追季机会',async t=>{
  const f=scene(t,20);
  f.db.exec("INSERT INTO users(username,phash,salt,created_at) VALUES('local','','',0)");
  f.db.prepare("INSERT INTO follows(user_id,source,vod_id,created_at) VALUES(1,?,?,1)").run(source,parent);
  const monitor=createSeasonMonitor({...f,canDownload:true,followLog:f.log});
  t.after(()=>monitor.stop());
  const inspect=()=>monitor.observe(1,parent,f.catalog.rows);
  await inspect();
  f.catalog.rows=f.table(released);
  f.log.observe({kind:'follow',owner:1,source,id:parent,started:1,rows:f.catalog.rows,verified:1});
  assert.deepEqual(f.jobs,[]);
  await inspect();
  assert.deepEqual(f.jobs.map(j=>j.id),[target]);
});

test('没有日期截止，已入库不显示，未下载且确认的最新季可继续选择；原号与首次检测不重置',async t=>{
  for(const local of [true,false]){
    const f=manual(t);await f.book();
    if(local){f.files.push({source,seriesId:target,status:'done'});await f.due();}
    assert.equal((await f.refresh()).items.length,local?0:1);
    f.advance(365);
    const result=await f.refresh();
    assert.deepEqual(result.items.map(r=>[r.date,r.downloadable]),local?[]:[['2027-01-01',true]]);
    assert.deepEqual(f.jobs,[]);
  }
});

test('日历勾选用新目录和账号复核，隐藏分级不泄露，改名未恢复或服务端撤权都不能派发',async t=>{
  const f=manual(t);await f.book();
  f.catalog.patch={adult:true};
  assert.deepEqual((await f.refresh()).items,[]);
  const adult={adult:true};
  const result=await f.refresh(adult);
  assert.equal(result.items[0].adult,true);
  assert.deepEqual((await f.refresh()).items,[]);
  assert.equal((await f.download()).state,'blocked');
  f.downloads.orderRecoveryPending=async(_,id)=>id===prior;
  assert.equal((await f.download(undefined,adult)).state,'blocked');
  f.downloads.orderRecoveryPending=async()=>false;
  assert.equal((await f.download(undefined,adult)).state,'ready');
  await assert.rejects(f.refresh({checkCurrent(){throw Error('no permission');}}),/no permission/);
  assert.deepEqual(f.jobs,[]);
});

test('仅确认为单季且原剧号成为第一季时，首次公布季表即可勾选并复验后续季',async t=>{
  for(const mode of ['confirmed','network','other']){
    const f=manual(t);
    f.catalog.rows=[];
    const detail=f.catalog.detail;
    f.catalog.detail=async(src,id,opts)=>({...await detail(src,id,opts),
      ...(!f.catalog.rows.length&&{noSeasonTable:mode!=='network',seasonLookupOk:mode!=='network'})});
    await f.sub.save(0,{source,id:parent,autoSeasons:true});
    const before=f.read();
    f.catalog.rows=mode==='other'?f.table(released):[published(parent,1),published(target,2)];
    const result=await f.refresh();
    assert.deepEqual(result.items.map(r=>[r.season,r.downloadable]),mode==='confirmed'?[[2,true]]:[],mode);
    if(mode==='confirmed'){
      const checked=await f.download(result.items[0]);
      assert.equal(checked.state,'ready');assert(checked.review());
      assert.deepEqual(f.agenda().map(r=>[r.kind,r.targetId]),[['released',target]]);
    }
    assert.deepEqual(f.read(),before);
    assert.deepEqual(f.jobs,[]);
  }
});

const newer=published('701000000021',21);
test('同日后上线的第十九季晚于第二十季，按首次检测顺序且保留日历全部记录',async t=>{
  const f=manual(t);
  await f.sub.save(0,{source,id:parent,autoSeasons:false});
  const special=published('701000000122',20);
  f.catalog.rows.push(special);
  assert.deepEqual((await f.refresh()).items.map(r=>r.season),[20]);
  f.advance(0.25);f.catalog.rows=f.table(released).concat(special);
  const latest=await f.refresh();
  assert.deepEqual(latest.items.map(r=>r.season),[19]);
  assert.equal((await f.download(latest.items[0])).state,'ready');
  assert.deepEqual(f.agenda().map(r=>r.season).sort(),[19,20]);
  f.advance(2);
  assert.deepEqual((await f.refresh()).items.map(r=>r.season),[19]);
});

test('最新季出现后旧凭据失效，即使最新季无法选择也不递补过往季',async t=>{
  for(const mode of ['local','queued','skipped','deleted','order','hidden']){
    const f=manual(t);await f.book();
    const old=(await f.refresh()).items[0];
    assert.equal(f.sub.calendarCurrent(0,parent,old),true);
    const ready=await f.download(old);
    f.advance(2);f.catalog.rows.push({...newer,adult:mode==='hidden'});
    assert.equal((await f.download(old)).state,'blocked',mode);
    if(mode==='local'||mode==='queued'){
      f.db.prepare("INSERT INTO subscriptions SELECT owner,source,?,revision||'x',enabled,options,?,next_check,created_at FROM subscriptions WHERE vod_id=?")
        .run(newer.id,JSON.stringify({status:mode==='queued'?'downloading':'complete',done:mode==='local'?1:0}),parent);
    }
    if(mode==='skipped')f.db.prepare('INSERT INTO hongguo_season_exclusions VALUES(0,?)').run(newer.id);
    if(mode==='deleted')f.sub.setLibraryPolicy((_,id)=>({excluded:id===newer.id}));
    if(mode==='order')f.downloads.hasPendingOrder=(_,id)=>id===newer.id;
    assert.deepEqual((await f.refresh()).items,[],mode);
    assert.deepEqual((await f.refresh()).items,[],mode);
    if(mode!=='hidden')assert.equal(f.sub.calendarCurrent(0,parent,old),false,mode);
    assert.equal(ready.review(),false);
    assert.deepEqual(f.jobs,[]);
  }
});

test('同一轮发现两季无可靠顺序时仅记入日历，不能依据集数或季号任取一季',async t=>{
  const f=manual(t);await f.book();f.catalog.rows.push(newer);
  const both=await f.refresh();
  assert.equal(both.state,'blocked');
  assert.deepEqual(both.items,[]);
  assert.deepEqual(f.agenda().map(r=>r.season).sort(),[19,21]);
  f.advance(1);assert.equal((await f.refresh()).state,'blocked');
  f.catalog.rows.push(published('701000000022',22));
  assert.deepEqual((await f.refresh()).items.map(i=>i.season),[22]);
});

test('同系列另一个订阅已经核实当前发起季是最新季，不能把旧季当作候选',async t=>{
  const f=manual(t);await f.book();
  await f.refresh();
  const other='701000000010';
  f.advance(1);
  f.catalog.rows.push(published(other,10));
  const priorInfo={season:10,firstId:first,updates:[],next:[
    {id:parent,season:18,available:true,detected:'2027-01-02',detectedAt:f.now()}]};
  f.db.prepare("INSERT INTO subscriptions SELECT owner,source,?,revision||'x',enabled,options,?,next_check,created_at FROM subscriptions WHERE vod_id=?")
    .run(other,'{}',parent);
  f.db.prepare("INSERT INTO follow_calendar_log SELECT kind,owner,source,?,started,high,updated,? FROM follow_calendar_log WHERE series=?")
    .run(other,JSON.stringify(priorInfo),parent);
  assert.deepEqual((await f.refresh()).items,[]);
  assert.equal((await f.download()).state,'blocked');
  assert.equal(f.sub.calendarCurrent(0,parent),true);
  f.sub.remove(0,source,parent);
  assert.equal(f.sub.calendarCurrent(0,parent),false);
});

test('没有预约卡的第十九季晚于特别篇，官网首次可见时间晚于可信旧季表才允许手选',async t=>{
  for(const kind of ['new','old','unknown','future','gap','after-observation']){
    const f=manual(t,20);
    f.catalog.rows.pop();
    await f.sub.save(0,{source,id:parent,autoSeasons:false});
    const base=f.now();
    f.advance(1);
    f.catalog.rows.push(released);
    f.catalog.patch=kind==='unknown'?{}:{seasonPublishedAt:kind==='old'?base-60000:kind==='future'?f.now()+1:base+60000};
    if(kind==='gap')f.catalog.patch.gapRanges=[[1,1]];
    if(kind==='after-observation')await f.due();
    const found=await f.refresh();
    if(kind==='new'||kind==='after-observation'){
      assert.deepEqual(found.items.map(r=>r.season),[19],kind);
      assert.equal((await f.download(found.items[0])).state,'ready');
      assert.equal((await f.refresh()).items.length,1);
    }else{
      assert.deepEqual(found.items,[],kind);
      assert.equal((await f.download()).state,'blocked');
    }
    assert.deepEqual(f.jobs,[]);
  }
});

test('同一轮发现两季按官网首次可见时间选最新，时刻相同不按较大季号猜测',async t=>{
  for(const gap of [0,60000]){
    const f=manual(t);
    f.catalog.rows.pop();
    await f.sub.save(0,{source,id:parent,autoSeasons:false});
    f.advance(1);
    const detail=f.catalog.detail;
    f.catalog.detail=async(s,id,opts)=>({...await detail(s,id,opts),
      seasonPublishedAt:f.now()-120000+(id===target?gap:0)});
    f.catalog.rows.push(newer,released);
    const result=await f.refresh();
    assert.deepEqual(result.items.map(i=>i.season),gap?[19]:[]);
    if(gap)assert.equal((await f.download(result.items[0])).state,'ready');
    assert.deepEqual(f.jobs,[]);
  }
});
