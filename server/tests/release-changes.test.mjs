import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import { createOfflineSeasons } from '../offline-seasons.mjs';
import { openDb } from '../db.mjs';
import { createSubscriptions } from '../subscriptions.mjs';
import { createNoticeCenter } from '../notice-center.mjs';

const source='hongguo',groupId='local-calendar',hour=3600000;
const id=n=>String(7150000000000000000n+BigInt(n));
const live=(n=1,count=2)=>({id:id(n),season:n,playable:true,episodes:count,status:''});
const wait=(n,status='待上线')=>({...live(n,0),playable:false,status});
const selection={source,seriesId:id(1)};
const episodes=[1,2].map(n=>({id:id(100+n),name:'第 '+n+' 集'}));
function fixture(t) {
  const dir=mkdtempSync(join(tmpdir(),'aikan-calendar-test-'));
  const parent={source,seriesId:id(1),status:'done',library:{groupId,season:1,seriesDir:'/local/合成'},
    episodes:[{status:'done',epId:id(100),bytes:12,file:'test.mp4'}]};
  const f={rows:[live()],tasks:[parent],checks:[],events:[],routes:[],queue:[],clean:new Set(),
    now:Date.parse('2026-12-26T03:00:00+08:00')};
  const catalog={
    async loadSeasonCalendar(key){f.routes.push(key);return {rows:structuredClone(f.rows),reason:f.reason,cached:f.cached};},
    async detail(s,key,options){
      f.checks.push({s,key,options});
      const detail=structuredClone({source,id:key,builtin:true,seasons:f.rows,seasonLookupOk:true,
        totalEpisodes:2,episodes,...f.detail});
      if(f.hold)await f.hold.promise;
      if(f.error)throw Error('fixture');
      return detail;
    }
  };
  const downloads={shelfTasks:()=>f.tasks,async enqueueNewSeason(item,review){
    const stop=review();
    if(stop)return stop;
    f.queue.push(item.id);
    return {ok:true,state:'queued'};
  }};
  f.open=()=>{
    f.api?.stop();
    f.db?.close();
    f.db=new DatabaseSync(join(dir,'calendar.db'));
    f.api=createOfflineSeasons({db:f.db,downloads,catalog,canManage:true,now:()=>f.now,excluded:()=>false,wasCleaned:(_,key)=>f.clean.has(key),
      onCalendarChange:event=>{f.hook?.(event);f.events.push(event);}});
  };
  f.open();
  t.after(()=>{f.api.stop();f.db.close();rmSync(dir,{recursive:true,force:true});});
  f.changes=()=>f.events.flatMap(r=>r.changes||[]);
  f.scan=async (hours=24)=>{f.now+=hours*hour;await f.api.scan();};
  f.list=async(adult=false)=>(await f.api.calendar({adult})).items.flatMap(s=>s.upcoming);
  return f;
}

test('B02.1 首轮 24 季只建基准，此后新增、补日、提前、延期和上线各一次',async t=>{
  const f=fixture(t);
  f.rows=[live(),...Array.from({length:24},(_,i)=>wait(i+2,i<18?'预计2027年1月'+(i+1)+'日上线':i<22?'预计2027年2月上线':'待上线'))];
  await f.scan(0);
  assert.equal((await f.list()).length,24);
  assert.equal(f.events.length,0);
  assert.equal(f.checks.length,0);
  const text=['预计2027年2月上线','预计2027年2月17日上线','预计2027年2月16日上线','预计2027年3月1日上线','已上线'];
  for(const [i,release] of text.entries()){
    f.rows[25]=i===4?live(26):wait(26,release);
    await f.scan();
    await f.api.upcoming(selection);
    f.open();
    await f.scan();
    assert.equal(f.changes().length,i+1);
    const last=f.changes().at(-1);
    assert.deepEqual(last,{kind:i===0?'reservation':i===4?'released':'date',
      change:['reserved','specified','earlier','delayed','released'][i],seriesId:id(26),season:26,
      previousText:text[i-1]||'',releaseText:release,adult:false,trusted:true});
    const event=f.events.find(ev=>ev.changes.includes(last));
    assert.equal(event.source,source);
    assert.equal(event.groupId,groupId);
    assert.deepEqual(event.parentIds,[selection.seriesId]);
    assert.ok(event.version&&event.previousVersion&&event.nextCheckAt>event.checkedAt);
    const row=(await f.list()).at(-1);
    if(i===3){
      assert.equal(row.change,'delayed');
      assert.equal(row.previousText,text[2]);
    }
    assert.doesNotMatch(JSON.stringify(row),/715000|\/local/);
  }
  assert.equal(f.checks.length,1);
  assert.equal(f.checks[0].key,id(26));
  assert.equal(f.checks[0].options.freshSeason,true);
  assert.equal(f.checks[0].options.metadataOnly,true);
  assert.deepEqual(f.queue,[]);
});

test('B02.2 日期已过、过期缓存、短表、缺日、断网及恢复原排期均不宣告延期',async t=>{
  const f=fixture(t);
  const before=[live(),wait(2,'预计2026年12月26日上线'),wait(3)];
  f.rows=before;
  await f.scan(0);
  await f.scan();
  for(const rows of [[],[live(),live(2)],[live(),wait(2),wait(3)],[live(),wait(2,'预计2026年12月上线'),wait(3)]]){
    f.rows=rows;
    await f.scan();
    assert.ok((await f.list()).every(row=>row.stale));
  }
  f.reason='network';
  await f.scan();
  f.reason=null; f.cached=true; f.rows=[live(),live(2),wait(3)];
  await f.api.upcoming(selection);
  f.cached=false; f.rows=before;
  await f.scan();
  assert.equal(f.events.length,0);
  assert.equal(f.checks.length,0);
  assert.equal((await f.list())[0].change,undefined);
  f.rows=[live(),wait(2,'预计2027年1月1日上线'),wait(3)];
  await f.scan();
  assert.equal(f.changes()[0]?.change,'delayed');
  f.rows=[live(),wait(2,'预计2027年01月01日上线'),wait(3)];
  await f.scan();
  assert.equal(f.changes().length,1);
});

test('B02.2 不能以缺少年份的跨月变化断定延期，可信补充日期保留原文',async t=>{
  const f=fixture(t);
  f.rows=[live(),wait(2),wait(3,'预计12月30日上线')];
  await f.scan(0);
  f.rows=[live(),wait(2,'预计2月上线'),wait(3,'预计1月20日上线')];
  await f.scan();
  assert.deepEqual(f.changes().map(r=>r.change),['specified','changed']);
  assert.equal(f.changes()[0].previousText,'上线时间未公布');
  assert.equal(f.changes()[1].previousText,'预计12月30日上线');
  assert.ok((await f.list()).every(row=>row.change!=='delayed'));
});

test('本地预约重复巡检和重启后保留首次改期核对时间，通知及普通列表保持原有精度',async t=>{
  const f=fixture(t);
  f.rows=[live(),wait(2,'预计12月27日上线')];await f.scan(0);
  f.rows=[live(),wait(2,'预计1月2日上线')];await f.scan(24);
  const at=f.now;
  f.open();await f.scan(24);
  assert.deepEqual(f.changes().map(r=>r.change),['changed']);
  assert.equal(f.changes()[0].comparedAt,undefined);
  assert.equal((await f.list())[0].comparedAt,undefined);
  const result=await f.api.calendar({withTargets:true});
  assert.equal(result.items[0].upcoming[0].comparedAt,at);
  assert.deepEqual(f.queue,[]);
});

test('B02.3 分季反查与分集证明通过前暂存待复核，重启重试只广播一次',async t=>{
  const f=fixture(t);
  f.rows=[live(),wait(2),wait(3)];
  await f.scan(0);
  f.rows=[live(),live(2),wait(3)];
  const bad=[
    {id:id(3)},{source:'hema'},{builtin:false},{seasonLookupOk:false},{seasons:[live(2)]},
    {seasons:[live(),live(2)]},{seasons:[live(),live(2,5),wait(3)]},
    {seasons:[live(),live(2),{...wait(3),id:id(7)}]},
    {provisional:true},{directoryPending:true},{countDisputed:true},{numberConflict:true},{totalEpisodes:9},
    {episodes:[]},{episodes:[episodes[0]]},{episodes:[...episodes].reverse()},{episodes:[episodes[0],episodes[0]]},
    {episodes:[episodes[0],{...episodes[1],id:'preview'}]},{episodes:[episodes[0],{...episodes[1],name:'第 3 集'}]}
  ];
  for(const detail of bad){
    f.detail=detail;
    await f.scan();
    const row=(await f.list())[0];
    assert.equal(row.verifying,true,JSON.stringify(detail));
    assert.equal(f.changes().length,0,JSON.stringify(detail));
    assert.equal(f.queue.length,0);
    f.open();
  }
  f.detail={};f.error=true;
  await f.scan();assert.equal(f.changes().length,0);
  f.error=false;
  await f.scan(1);
  assert.equal(f.changes().length,1);
  assert.equal(f.changes()[0].change,'released');
  assert.equal((await f.list())[0].verifying,undefined);
  f.open();
  await f.scan();
  assert.equal(f.changes().length,1);
  assert.equal(f.queue.length,0);
});

test('B02.3 首次已上线无历史提醒，分季表与详情的成人标志按严格范围合并',async t=>{
  const f=fixture(t);
  f.rows=[live(),live(2),wait(3)];
  await f.scan(0);
  assert.deepEqual(f.events,[]);
  assert.deepEqual(f.checks,[]);
  f.rows=[live(),live(2),live(3)];
  f.detail={adult:true};
  await f.scan();
  assert.equal(f.changes()[0]?.adult,true);
  assert.deepEqual((await f.list()).map(r=>r.season),[2]);
  assert.equal((await f.list(true)).at(-1).adult,true);
  assert.equal(f.queue.length,0);
});

test('B02.3 前台只读发现上线，后台单独复核。迟到详情遇网络失败或过期后不得发布',async t=>{
  for(const scenario of ['network','expired','removed','stop']){
    const f=fixture(t);
    await f.scan(0);
    f.rows=[live(),live(2)];
    await f.api.upcoming(selection);
    assert.equal(f.changes().length,0);
    assert.equal(f.checks.length,0);
    f.hold=Promise.withResolvers();
    const scan=f.scan(0);
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(f.checks.length,1,scenario);
    if(scenario==='network'){
      f.reason='network';
      await f.api.upcoming(selection);
    }else if(scenario==='expired')f.now+=24*hour;
    else if(scenario==='removed')f.tasks.length=0;
    else f.api.stop();
    f.hold.resolve();
    await scan;
    assert.equal(f.changes().length,0,scenario);
    assert.equal(f.queue.length,0);
  }
});

test('B02.3 同步投递失败和正式上线证明回滚，恢复复查后只入箱一次',async t=>{
  const f=fixture(t);
  f.db.exec('CREATE TABLE receipts(version TEXT PRIMARY KEY)');
  f.rows=[live(),wait(2,'预计2027年1月1日上线')];
  await f.scan(0);
  f.rows=[live(),live(2)];
  const insert=version=>f.db.prepare('INSERT INTO receipts VALUES (?)').run(version);
  f.hook=event=>{
    if(!event.changes?.some(row=>row.kind==='released'))return;
    insert(event.version);
    throw Error('fixture');
  };
  await f.scan();
  const total=()=>f.db.prepare('SELECT count(*) AS n FROM receipts').get().n;
  assert.equal(total(),0);
  assert.equal(f.changes().length,0);
  f.open();f.hook=event=>{if(event.changes.some(row=>row.kind==='released'))insert(event.version);};
  await f.scan();await f.scan();
  assert.equal(total(),1);
  assert.equal(f.changes()[0].previousText,'预计2027年1月1日上线');
});

test('B02.2 未证实上线后恢复原排期，不能把已上线作为原文生成第二条补充日期提醒',async t=>{
  const f=fixture(t);
  f.rows=[live(),wait(2,'预计2027年1月1日上线')];await f.scan(0);
  f.rows=[live(),live(2)];f.detail={provisional:true};await f.scan();
  f.open();
  f.rows=[live(),wait(2,'预计2027年1月1日上线')];await f.scan();
  assert.deepEqual(f.changes(),[]);
  f.rows=[live(),live(2)];await f.scan();
  f.rows=[live(),wait(2,'预计2027年1月3日上线')];await f.scan();
  assert.equal(f.changes().length,1);
  assert.equal(f.changes()[0].change,'delayed');
  assert.equal(f.changes()[0].previousText,'预计2027年1月1日上线');
});

test('B02.3 同一毫秒后发检查的集数发生变化，迟到旧详情不能发布或入队',async t=>{
  const f=fixture(t);
  f.rows=[live(),wait(2)];await f.scan(0);
  f.rows=[live(),live(2)];
  f.hold=Promise.withResolvers();
  const old=f.api.check({...selection,season:2});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(f.checks.length,1);
  f.rows=[live(),live(2,3)];
  await f.api.upcoming(selection);
  f.hold.resolve();
  assert.equal((await old).state,'blocked');
  assert.deepEqual(f.queue,[]);
  assert.deepEqual(f.changes(),[]);
  assert.equal((await f.list())[0].verifying,true);
});

test('B02.3 归属冲突和已清理的预约均不投递，正常预约仍可核对',async t=>{
  const f=fixture(t);
  await f.scan(0);
  f.clean.add(id(2));
  f.tasks.push({...f.tasks[0],seriesId:id(3),library:{season:1,groupId:'other',seriesDir:'/local/other'}});
  f.rows=[live(),wait(2),wait(3),wait(4)];
  await f.scan();
  assert.deepEqual((await f.list()).map(r=>r.season),[4]);
  assert.deepEqual(f.changes().map(r=>r.season),[4]);
});

test('B02.3 真实排期、站内收件箱和 A08 联动，未订阅、只提醒与自动追季相互隔离',async t=>{
  for(const delivery of ['none','notify','auto']){
    const dir=mkdtempSync(join(tmpdir(),'aikan-release-policy-')),db=openDb(dir);
    db.exec("INSERT INTO users(username,phash,salt,created_at) VALUES ('reader1','','',0),('reader2','','',0)");
    const jobs=[],parent=id(1),child=id(2),now=()=>clock;
    let clock=Date.parse('2026-12-26T03:00:00+08:00'),rows=[live()],center;
    const tasks=[{source,seriesId:parent,status:'done',title:'合成父季',library:{groupId,season:1,seriesDir:'/local/合成'},
      episodes:[{status:'done',epId:id(11),bytes:12,file:'test.mp4'}]}];
    const catalog={
      async loadSeasonCalendar(){return {rows:structuredClone(rows)};},
      async detail(s,key){
        return structuredClone({source:s,id:key,builtin:true,seasonLookupOk:true,seasons:rows,title:'合成剧',
          totalEpisodes:2,finished:true,subscriptionComplete:true,
          episodes:key===parent?episodes.map((ep,i)=>({...ep,id:id(11+i)})):episodes});
      }
    };
    const downloads={shelfTasks:()=>tasks,
      async inspectSeries(s,key){return {done:key===parent?[id(11),id(12)]:[],active:false,failed:[],canceled:[]};},
      async create(job){assert.ok(job.shouldRun());jobs.push(job);}};
    const subscriptions=createSubscriptions({db,downloads,catalog,now});
    const api=createOfflineSeasons({db,downloads,catalog,now,canManage:true,excluded:()=>false,wasCleaned:()=>false,
      notifyRelease:subscriptions.notifyRelease,onCalendarChange:event=>center.calendar(event)});
    center=createNoticeCenter({db,downloads,subscriptions,now,allowed:uid=>uid!==2});
    t.after(()=>{center.stop();api.stop();subscriptions.stop();db.close();rmSync(dir,{recursive:true,force:true});});
    if(delivery!=='none')await subscriptions.save(1,{source,id:parent,autoSeasons:true,delivery});
    const inbox=()=>center.list(1).items;
    await api.scan();
    assert.equal(inbox().length,0);
    rows=[live(),wait(2,'预计2027年1月上线')];clock+=5000;
    await api.upcoming(selection);
    const ticket=inbox()[0];
    assert.equal(ticket.kind,'reservation');
    assert.deepEqual(center.action(1,{action:'open',scope:'u1',id:ticket.id}).target,
      {kind:'local',source,seriesId:parent,upcoming:2});
    rows=[live(),wait(2,'预计2027年1月10日上线')];clock+=5000;await api.upcoming(selection);
    rows=[live(),wait(2,'预计2027年1月11日上线')];clock+=5000;await api.upcoming(selection);
    assert.deepEqual(inbox().map(item=>item.kind),['date','reservation']);
    assert.match(inbox()[0].subtitle,/1月10日.*1月11日/);
    rows=[live(),live(2)];clock+=5000;
    await api.upcoming(selection);
    await subscriptions.scan();
    assert.equal(jobs.length,0);
    assert.equal(inbox().some(r=>r.kind==='released'),false);
    await api.scan();
    await subscriptions.scan();await subscriptions.scan();
    assert.deepEqual(inbox().map(item=>item.kind),['released','date','reservation']);
    assert.deepEqual(center.list(2).items,[]);
    assert.equal(center.action(2,{action:'open',scope:'u2',id:ticket.id}).changed,true);
    assert.equal(subscriptions.has(1,source,child),delivery==='auto');
    assert.deepEqual(jobs.map(job=>[job.id,job.episodeIds]),delivery==='auto'?[[child,episodes.map(ep=>ep.id)]]:[]);
  }
});
