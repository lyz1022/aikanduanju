import test from 'node:test';
import assert from 'node:assert/strict';
import {setup,source} from './release24-acl-fixture.mjs';
import {createFollowCalendar} from '../follow-calendar.mjs';

const id='1000000101',next='1000000105';
async function setupTest(t){
  const at=Date.UTC(2026,11,25,16,0,0);
  let time=at;
  t.mock.method(Date,'now',()=>time);
  const a=await setup({accounts:true});t.after(a.close);
  const {trusted}=a.actors;
  const log=createFollowCalendar({db:a.db,now:()=>time,log:()=>assert.fail('应用未写入观察记录')});
  const path='me/follows/calendar?adult=0';
  const list=async(who=trusted)=>{
    const r=await a.req(who,path);assert.equal(r.status,200,r.text);return r.data.items;
  };
  return {...a,log,list,at,setTime:ms=>{time=ms;}};
}
test('追剧月历不猜首播时间，账号隔离、月级待定、改期及真实发现更新只读投影',async t=>{
  const a=await setupTest(t),{trusted,member,child}=a.actors;
  await a.req(trusted,'me/follows',{source,id,title:'月历样片'});
  const started=a.users.listFollows(trusted.id)[0].at;
  const observe=(n,status)=>a.log.observe({owner:trusted.id,kind:'follow',source,id,started,
    verified:n,rows:[{id,season:1,playable:true,episodes:n},{id:next,season:2,playable:!status,episodes:status?0:6,status}]});
  observe(10,'预计1月上线');
  const item=await a.list();
  assert.equal(item.length,2);
  assert(item.every(x=>!x.date));
  assert.equal(item[1].kind,'expected');
  observe(10,'预计1月20日上线');
  const relative=(await a.list()).find(r=>r.kind==='expected');
  assert.equal(relative.date,'2027-01-20');assert.equal(relative.yearUnspecified,true);
  observe(10,'预计3月9日上线');
  assert.equal((await a.list()).find(r=>r.kind==='expected').date,undefined);
  observe(11,'预计2027年1月10日上线');
  observe(12,'预计2027年1月12日上线');
  const moved=await a.list();
  assert.equal(moved.filter(i=>i.kind==='expected').length,1);
  assert.equal(moved.find(i=>i.kind==='expected').date,'2027-01-12');
  const later=moved.find(i=>i.kind==='expected');
  assert.equal(later.change,'delayed');assert.equal(later.previousText,'预计2027年1月10日上线');
  assert.equal(relative.change,undefined);
  observe(12,'预计2027年1月12日上线');
  assert.equal((await a.list()).find(i=>i.kind==='expected').change,'delayed');
  assert.equal(moved.find(i=>i.kind==='detected').added,2);
  assert.equal(moved.find(i=>i.kind==='detected').date,'2026-12-26');
  // 目标季的分级可能只出现在更早的同源登记里，不能因此向普通显示透露预约和改期。
  const context={uid:trusted.id,subscriptionUid:trusted.id,follows:a.users.listFollows(trusted.id),
    subscriptions:[],local:[],permit:s=>s===source,rated:it=>({...it,adult:it.source===source&&it.id===next})};
  assert.equal(a.log.list({...context,adult:false}).items.some(r=>r.season===2),false);
  assert.equal(a.log.list({...context,adult:true}).items.find(r=>r.season===2).adult,true);
  observe(12,'预计2028年1月5日上线');
  observe(12,'预计1月10日上线');
  const weaker=(await a.list()).find(r=>r.kind==='expected');
  assert.equal(weaker.change,undefined);
  assert.equal(weaker.stale,true);
  assert.equal(weaker.date,'2028-01-05');
  observe(10);observe(12);
  const found=await a.list();
  assert(!found.some(i=>i.kind==='expected'));
  assert.equal(found.filter(i=>i.kind==='detected').length,1);
  assert.deepEqual(found.filter(i=>i.kind==='released').map(i=>[i.season,i.targetId,i.dateBasis,i.date]),
    [[2,next,'firstPlayable','2026-12-26']]);
  assert.equal(found.find(i=>i.season===1&&i.kind==='detected').added,2);
  assert.equal(found.find(i=>i.kind==='released').scheduledText,'预计2028年1月5日上线');
  assert.deepEqual(await a.list(member),[]);
  assert.equal((await a.req(child,'me/follows/calendar')).status,403);
  const before=a.db.prepare('SELECT total_changes() AS n').get().n;
  assert.deepEqual(await a.list(),found);
  assert.equal(a.db.prepare('SELECT total_changes() AS n').get().n,before);
  await a.req(trusted,'me/follows/'+source+'/'+id,undefined,{},'DELETE');
  assert.deepEqual(await a.list(),[]);
});

test('北京时间跨日分开计数，3 次增集、1 季首次可播和 4 次预计，读取旧记录不改写或重复发提醒',async t=>{
  const a=await setupTest(t),{trusted}=a.actors;
  const anchors=[id,'1000000102','1000000104'];
  for(const target of anchors)
    assert.equal((await a.req(trusted,'me/follows',{source,id:target,title:'追剧样片'+target.slice(-1)})).status,200);
  const follows=a.users.listFollows(trusted.id);
  const observe=(target,verified,playable=false)=>a.log.observe({source,id:target,owner:trusted.id,kind:'follow',
    started:follows.find(f=>f.id===target).at,verified,rows:target===id?[
      {id,season:1,playable:true,episodes:verified},
      {id:next,season:2,playable,episodes:playable?8:0,status:playable?'':'预计2026年12月31日上线'},
      ...[3,4,5,6].map(season=>({id:String(1000000110+season),season,playable:false,episodes:0,
        status:'预计2026年12月'+(25+season)+'日上线'})),
      // 首次建立基准就可播的存量季不能计作新上线。
      {id:'1000000117',season:7,playable:true,episodes:30},
    ]:undefined});
  for(const target of anchors)observe(target,10);
  a.setTime(Date.UTC(2026,11,27,15,59,59));
  for(const target of anchors)observe(target,11);
  a.setTime(Date.UTC(2026,11,27,16,0,0));
  observe(id,11,true);
  a.setTime(Date.UTC(2026,11,28,19,0,0));
  observe(id,11,true);
  const read=()=>a.db.prepare("SELECT info FROM follow_calendar_log WHERE kind='follow' AND owner=? AND series=?")
    .get(trusted.id,id).info;
  const before=read(),changes=a.db.prepare('SELECT total_changes() AS n');
  const {next:plans}=JSON.parse(before);
  assert.equal(plans.find(r=>r.id===next).detected,'2026-12-28');
  assert.equal(plans.find(r=>r.season===7).detected,'');
  const n=changes.get().n,items=await a.list();
  const dates=kind=>items.filter(i=>i.kind===kind).map(i=>i.date).sort();
  assert.deepEqual(dates('released'),['2026-12-28']);
  assert.deepEqual(dates('detected'),Array(3).fill('2026-12-27'));
  assert.deepEqual(dates('expected'),[28,29,30,31].map(d=>'2026-12-'+d));
  const release=items.find(r=>r.kind==='released');
  assert.deepEqual([release.targetId,release.dateBasis,release.season,release.added,release.epCount],
    [next,'firstPlayable',2,undefined,undefined]);
  assert(items.filter(r=>r.kind==='detected').every(r=>r.added===1&&!r.dateBasis&&!r.targetId));
  assert.deepEqual(await a.list(),items);
  assert.equal(read(),before);
  assert.equal(changes.get().n,n);
});
test('预计上线日期只比较同季可信变动，保留提前和延期，按北京时间跨年，不推算模糊日期',async t=>{
  const a=await setupTest(t),{trusted}=a.actors;
  await a.req(trusted,'me/follows',{source,id,title:'跨年样片'});
  const started=a.users.listFollows(trusted.id)[0].at;
  async function observe(status){
    a.log.observe({owner:trusted.id,kind:'follow',source,id,started,verified:10,rows:[
      {id,season:1,playable:true,episodes:10},{id:next,season:2,playable:!status,episodes:status?0:5,status}]});
    const list=await a.list();
    return list.filter(r=>r.change).map(r=>[r.change,r.previousText,r.releaseText,r.shiftDays]);
  }
  assert.deepEqual(await observe('待上线'),[]);
  assert.deepEqual(await observe('预计12月上线'),[]);
  assert.deepEqual(await observe('预计12月27日上线'),[]);
  const moved=[['delayed','预计12月27日上线','预计1月2日上线',6]];
  assert.deepEqual(await observe('预计1月2日上线'),moved);
  assert.deepEqual(await observe('待上线'),[]);
  assert.deepEqual(await observe('预计1月2日上线'),moved);
  assert.deepEqual(await observe('暂不可播放'),[]);
  assert.deepEqual(await observe('预计1月2日上线'),moved);
  assert.deepEqual(await observe('预计12月30日上线'),[['earlier','预计1月2日上线','预计12月30日上线',-3]]);
  assert.deepEqual(await observe('预计2026年12月30日上线'),[]);
  assert.deepEqual(await observe('预计2027年1月1日上线'),[['delayed','预计2026年12月30日上线','预计2027年1月1日上线',2]]);
  assert.deepEqual(await observe('预计2026年12月31日上线'),[['earlier','预计2027年1月1日上线','预计2026年12月31日上线',-1]]);
  assert.deepEqual(await observe('预计2026年12月25日上线'),[]);
  assert.deepEqual(await observe(''),[]);
});

test('原日期过去后，继续使用核实改期时的近期窗口，不把原月日滚到下一年',async t=>{
  const a=await setupTest(t),{trusted}=a.actors;
  await a.req(trusted,'me/follows',{source,id,title:'跨年预约'});
  const follows=a.users.listFollows(trusted.id),started=follows[0].at;
  let time=a.at;
  const log=createFollowCalendar({db:a.db,now:()=>time});
  const observe=status=>log.observe({owner:trusted.id,kind:'follow',source,id,started,verified:3,rows:[
    {id,season:1,playable:true,episodes:3},{id:next,season:2,playable:false,episodes:0,status}]});
  const list=()=>log.list({uid:trusted.id,follows,subscriptions:[],permit:()=>true,rated:r=>r,adult:false})
    .items.filter(r=>r.kind==='expected').map(r=>[r.date,r.shiftDays]);
  observe('预计12月27日上线');observe('预计1月2日上线');
  assert.deepEqual(list(),[['2027-01-02',6]]);
  time+=3*86400000;
  observe('预计1月2日上线');
  assert.deepEqual(list(),[['2027-01-02',6]]);
  time+=365*86400000;
  assert.deepEqual(list(),[['2028-01-02',undefined]]);
});

test('同一目标季合并后仍保留可验证的改期，旧记录或不一致的标识不参与比较',async t=>{
  const a=await setupTest(t),{trusted}=a.actors;
  await a.req(trusted,'me/follows',{source,id,title:'预约样片'});
  const follows=a.users.listFollows(trusted.id),started=follows[0].at;
  const forecast=status=>a.log.observe({owner:trusted.id,kind:'follow',source,id,started,verified:3,rows:[
    {id,season:1,playable:true,episodes:3},{id:next,season:2,playable:false,episodes:0,status}]});
  const list=(patch={},time=1)=>a.log.list({uid:trusted.id,subscriptionUid:trusted.id,follows,subscriptions:[],
    local:[{source,seriesId:'1000000102',title:'本地样片',calendarStatus:{lastSuccessAt:a.at+time},
      upcoming:[{id:next,season:2,available:false,releaseText:'预计2027年2月上线',...patch}]}],
    permit:()=>true,rated:r=>r,adult:false}).items.filter(i=>i.kind==='expected');
  const proof={change:'earlier',previousText:'预计2027年3月上线'};
  forecast('预计2027年2月上线');
  assert.deepEqual(list(proof,-1).map(r=>[r.change,r.shiftDays,r.local]),[['earlier',undefined,true]]);
  assert.equal(list({...proof,stale:true},-1)[0].change,undefined);
  assert.equal(list({...proof,change:'delayed'})[0].change,undefined);
  assert.equal(list({...proof,previousText:'预计2027年2月上线'})[0].change,undefined);
  forecast('预计2027年3月上线');forecast('预计2027年2月上线');
  assert.deepEqual(list().map(r=>[r.change,r.previousText,r.title]),[['earlier',proof.previousText,'本地样片']]);
  assert.equal(list({releaseText:'预计2027年02月上线',change:'specified',previousText:'上线时间未公布'})[0].change,'earlier');
  assert.equal(list({releaseText:'预计2027年2月1日上线',change:'specified',previousText:'预计2027年2月上线'})[0].change,undefined);
  assert.equal(list({releaseText:'预计2027年4月上线'})[0].change,undefined);
  assert.deepEqual(list({season:3}),[]);
  assert.deepEqual(list({adult:true}),[]);
  assert.deepEqual(list({id:'1000000199'}).map(r=>r.change),[undefined,'earlier']);
});

test('仅订阅也能进入当前账号的日历，基准和重新检查不冒充上线',async t=>{
  const a=await setupTest(t),{trusted,admin}=a.actors;
  const sub=await a.req(trusted,'subscriptions',{source,id,delivery:'notify'});
  assert.equal(sub.status,200);
  const entry=a.db.prepare('SELECT created_at,revision FROM subscriptions WHERE owner=? AND source=? AND vod_id=?').get(trusted.id,source,id);
  const args={kind:'subscription',source,id,owner:trusted.id,started:entry.created_at,rev:entry.revision};
  a.log.observe({...args,verified:8});
  a.log.observe({...args,verified:9,rev:'expired'});
  assert((await a.list()).every(x=>!x.date));
  a.log.observe({...args,verified:10});
  const results=await a.list();
  assert.equal(results.length,2);
  assert.equal(results[1].subscribed,true);assert.equal(results[1].added,2);
  assert.deepEqual(await a.list(admin),[]);
});
test('本地剧无订阅也有日历，只返回已经授权的本地分季，读取时不触发下载',async t=>{
  const a=await setupTest(t);
  const task=a.task(id);
  const items=JSON.stringify([{id:next,season:2,available:false,releaseText:'预计2027年1月7日上线',change:'delayed',previousText:'预计2027年1月1日上线'}]);
  a.db.prepare('INSERT INTO offline_season_calendar(group_id,parents,entries,checked,next_check) VALUES(?,?,?,?,?)')
    .run(task.library.groupId,JSON.stringify([{id,season:1}]),items,a.at,a.at+86400000);
  const before=a.downloads.shelfTasks().map(x=>[x.id,x.status]);
  const old=await a.list(a.actors.admin);
  assert.equal(old[0].stale,true);
  assert.equal(old[0].change,undefined);
  const proof={lastAttemptAt:a.at,lastSuccessAt:a.at,status:'ok',version:'1',generation:'1',validUntil:Date.now()+86400000};
  a.db.prepare('UPDATE offline_season_calendar SET verification=? WHERE group_id=?')
    .run(JSON.stringify(proof),task.library.groupId);
  const rows=await a.list(a.actors.admin);
  assert.equal(rows.length,1);
  assert.equal(rows[0].local,true);
  assert.equal(rows[0].localSchedule,true);
  assert.equal(rows[0].id,id);
  assert.equal(rows[0].date,'2027-01-07');
  assert.equal(rows[0].season,2);
  assert.equal(rows[0].change,'delayed');assert.equal(rows[0].previousText,'预计2027年1月1日上线');
  assert.match(rows[0].cover,/^\/api\/offline\/poster\//);
  assert(!rows[0].subscribed&&!rows[0].followed);
  assert.deepEqual(await a.list(a.actors.trusted),[]);
  assert.deepEqual(a.downloads.shelfTasks().map(x=>[x.id,x.status]),before);
});

test('同剧有追剧和订阅时，仅核对集数不会让较旧的排期覆盖更新的季表',async t=>{
  const a=await setupTest(t),{trusted}=a.actors;
  await a.req(trusted,'me/follows',{source,id,title:'合并排期样片'});
  const started=a.users.listFollows(trusted.id)[0].at;
  await a.req(trusted,'subscriptions',{source,id,delivery:'notify'});
  const sub=a.db.prepare('SELECT created_at,revision FROM subscriptions WHERE owner=? AND source=? AND vod_id=?')
    .get(trusted.id,source,id);
  let time=a.at;
  const log=createFollowCalendar({db:a.db,now:()=>time++,log:()=>assert.fail('排期写入失败')});
  const rows=day=>[{id,season:1,playable:true,episodes:10},
    {id:next,season:2,playable:false,episodes:0,status:'预计2027年1月'+day+'日上线'}];
  const args={source,id,owner:trusted.id,kind:'follow',started,verified:10};
  log.observe({...args,rows:rows(4)});
  for(const day of [4,9])log.observe({...args,kind:'subscription',started:sub.created_at,rev:sub.revision,rows:rows(day)});
  log.observe({...args,verified:11});
  const list=await a.list();
  assert.deepEqual(list.filter(i=>i.kind==='expected').map(i=>[i.date,i.change]),[['2027-01-09','delayed']]);
  assert.equal(list.find(i=>i.kind==='detected').added,1);
});

test('日历按目标季去重，把来自第六季的二月预告归给第十二季，不改在追清单或泄露预约剧号',async t=>{
  const a=await setupTest(t),{admin}=a.actors;
  const earlier='1000000102',title='分季日历';
  const task=a.task(id);
  const anchor=task.library.season;
  // 来自较早一季的订阅和本地排期使用不同的查询剧号。
  await a.req(admin,'me/follows',{source,id:earlier,title:title+'第六季'});
  const started=a.users.listFollows(admin.id).find(v=>v.id===earlier).at;
  a.log.observe({owner:admin.id,kind:'follow',source,id:earlier,started,verified:130,rows:[
    {id:earlier,season:6,playable:true,episodes:130},
    {id:next,season:12,playable:false,episodes:0,status:'预计2月上线'}]});
  const stamp={lastAttemptAt:a.at,lastSuccessAt:a.at,status:'ok',version:'1',generation:'1',validUntil:a.at+86400000};
  a.db.prepare('INSERT INTO offline_season_calendar(group_id,parents,entries,checked,next_check,verification) VALUES(?,?,?,?,?,?)')
    .run(task.library.groupId,JSON.stringify([{id,season:anchor}]),JSON.stringify([{id:next,season:12,available:false,releaseText:'预计2月上线'}]),
         a.at,a.at+86400000,JSON.stringify(stamp));
  const before=a.db.prepare('SELECT total_changes() AS n').get().n;
  const rows=await a.list(admin);
  assert.deepEqual(rows.filter(s=>s.kind==='expected').map(r=>[r.season,r.releaseText,r.localSchedule,r.date]),[[12,'预计2月上线',true,undefined]]);
  assert.equal(rows.find(r=>r.kind==='undated').title,title+'第六季');
  assert.equal(rows.find(r=>r.kind==='undated').local,true);
  assert.equal(rows.find(r=>r.kind==='expected').otherSeason,'previous');
  assert(!JSON.stringify(rows).includes(next));
  const plain=await a.req(admin,'offline/calendar?adult=0');
  assert.equal(plain.status,200);assert(!JSON.stringify(plain.data).includes(next));
  assert.equal(a.db.prepare('SELECT total_changes() AS n').get().n,before);
  assert.deepEqual(await a.list(a.actors.trusted),[]);
});

test('仅凭当前账号已收录的目标季剔除旧预告，其他账号仍看到自己的排期，真实分集增量独立保留',async t=>{
  const a=await setupTest(t),{admin,trusted}=a.actors;
  for(const who of [admin,trusted]){
    await a.req(who,'me/follows',{source,id:next,title:'分季日历第六季'});
    const started=a.users.listFollows(who.id).find(v=>v.id===next).at;
    a.log.observe({owner:who.id,kind:'follow',source,id:next,started,prev:129,verified:130,rows:[
      {id:next,season:6,playable:true,episodes:130},{id,season:12,playable:false,episodes:0,status:'预计2月上线'}]});
  }
  const result=await a.list(admin);
  assert(!result.some(r=>r.kind==='expected'));
  assert.equal(result.find(r=>r.kind==='detected').added,1);
  const forMember=await a.list(trusted);
  assert.deepEqual(forMember.filter(r=>r.kind==='expected').map(r=>[r.title,r.season,r.releaseText]),[['分季日历',12,'预计2月上线']]);
});

test('跨季预告不以最大季号剔除，较早的待播季上线只记一次，其他往季不补造上线历史',async t=>{
  const a=await setupTest(t),{trusted}=a.actors;
  await a.req(trusted,'me/follows',{source,id,title:'分季日历第二十季'});
  const started=a.users.listFollows(trusted.id)[0].at;
  const observe=(available,status='预计1月1日上线')=>a.log.observe({owner:trusted.id,kind:'follow',source,id,started,verified:99,rows:[
    {id:'1000000118',season:18,playable:true,episodes:100},
    {id:next,season:19,playable:available,episodes:available?80:0,status:available?'':status,title:'分季日历番外'},
    {id,season:20,playable:true,episodes:99}]});
  observe(false,'暂不可播放');
  assert.equal((await a.list()).filter(r=>r.kind==='expected').length,0);
  observe(false,'待上线');
  assert.deepEqual((await a.list()).filter(r=>r.kind==='expected').map(r=>[r.season,r.date]),[[19,undefined]]);
  observe(false);
  assert.deepEqual((await a.list()).filter(r=>r.kind==='expected').map(r=>[r.season,r.title,r.date]),[[19,'分季日历番外','2027-01-01']]);
  observe(true);observe(true);
  assert.deepEqual((await a.list()).filter(r=>r.kind!=='undated').map(r=>[r.season,r.kind,r.targetId]),[[19,'released',next]]);
});

test('双入口改期合并取可信日期，弱化时间不顶掉完整日期，同名不同剧号保持独立',async t=>{
  const a=await setupTest(t),{trusted}=a.actors;
  await a.req(trusted,'me/follows',{source,id,title:'同名样片'});
  const follows=a.users.listFollows(trusted.id),started=follows[0].at;
  const forecast=status=>a.log.observe({owner:trusted.id,kind:'follow',source,id,started,verified:3,rows:[
    {id,season:1,playable:true,episodes:3},{id:next,season:2,playable:false,episodes:0,status}]});
  const list=(releaseText,target=next)=>a.log.list({uid:trusted.id,subscriptionUid:trusted.id,
    follows,subscriptions:[],local:[{source,seriesId:'1000000102',title:'同名样片',groupId:'example',
      calendarStatus:{lastSuccessAt:a.at-1},upcoming:[{id:target,season:2,releaseText,available:false}]}],
    permit:()=>true,rated:r=>r,adult:false}).items.filter(i=>i.kind==='expected');
  forecast('预计2月上线');
  assert.deepEqual(list('预计2027年2月7日上线').map(r=>[r.releaseText,r.stale]),[['预计2027年2月7日上线',true]]);
  forecast('预计2027年2月9日上线');
  assert.deepEqual(list('预计2027年2月7日上线').map(r=>r.date),['2027-02-09']);
  assert.equal(list('预计2027年2月9日上线','1000000123').length,2);
});

test('跨季观察次序不改变首次发现日期和分级保护',()=>{
  const other='1000000102';
  for(const reverse of [true,false]){
    const follows=[id,other].map((v,i)=>({source,id:v,title:'分级排期',at:i+1}));
    const db={exec(){},prepare(){return {get(kind,owner,s,series){
      const first=series===id;
      return {started:first?1:2,updated:first?101:102,info:JSON.stringify({season:first?1:2,updates:[],
        next:[{id:next,season:3,adult:first,available:true,detected:first?'2026-12-27':''}]})};
    }}}};
    const c=createFollowCalendar({db,now:()=>Date.UTC(2026,11,28)});
    const list=adult=>c.list({uid:1,subscriptionUid:1,follows:reverse?[...follows].reverse():follows,
      subscriptions:[],local:[],permit:()=>true,rated:r=>r,adult}).items.filter(r=>r.kind!=='undated');
    assert.deepEqual(list(false),[]);
    assert.deepEqual(list(true).map(v=>[v.kind,v.season,v.date,v.adult]),[['released',3,'2026-12-27',true]]);
  }
});

test('旧追剧、订阅与本地预约按同一目标季合并，仅保留最早有效可播日期，不能用轮询时间或错号补造',()=>{
  const now=Date.UTC(2026,11,28,15,59,59);
  const parent={id,source,title:'预约样片',at:1},target={id:next,season:2,available:true};
  const snapshots=new Map();
  const c=createFollowCalendar({now:()=>now,db:{exec(){},prepare(){return {get:kind=>snapshots.get(kind)};}}});
  const save=(kind,child)=>snapshots.set(kind,{started:1,updated:now,info:JSON.stringify({
    season:1,seasonsAt:now,updates:[],next:[{...target,...child}]})});
  const list=(patch={})=>c.list({uid:1,subscriptionUid:1,follows:[parent],subscriptions:[parent],
    permit:()=>true,rated:r=>r,adult:false,...patch}).items.filter(r=>r.kind!=='undated');
  for(const invalid of [{},{detected:''},{detected:'2026-02-29'},{detected:'2026-12-29'},
    {detected:'2026-12-28T00:00:00Z'},{detected:now},{detected:'2026-12-28',id},
    {detected:'2026-12-28',season:1},{detected:'2026-12-28',available:1}]){
    save('follow',invalid);
    assert.deepEqual(list(),[]);
  }
  save('follow',{detected:'2026-12-28'});
  save('subscription',{detected:'2026-12-27'});
  assert.deepEqual(list({permit:()=>false}),[]);
  assert.deepEqual(list({rated:r=>({...r,adult:r.id===next})}),[]);
  const local=[{source,seriesId:id,title:parent.title,localSeason:1,upcoming:[
    {id:next,season:2,available:true,releaseText:'已上线',queued:true}]}];
  const project=()=>list({local,owned:new Set([JSON.stringify([source,next])])})
    .map(r=>[r.kind,r.targetId,r.date,r.dateBasis,r.local,r.queued]);
  const result=[['released',next,'2026-12-27','firstPlayable',true,true]];
  assert.deepEqual(project(),result);
  save('follow',{detected:'2026-02-30'});
  assert.deepEqual(project(),result);
  snapshots.clear();
  assert.deepEqual(list({local}).map(r=>[r.kind,r.date,r.dateBasis]),[['released',undefined,undefined]]);
});

test('日历脚本沿用网络优先的静态路径，旧版缓存必须重新验证，账号日历不缓存',async t=>{
  const a=await setupTest(t);
  const index=await a.req(null,'/'),sw=await a.req(null,'/sw.js');
  assert.match(index.text,/src="\/follow-calendar\.js"/);
  assert.match(sw.text,/'\/follow-calendar\.js'/);
  const script=await a.req(null,'/follow-calendar.js',undefined,{'if-none-match':'"older-calendar"'});
  assert.equal(script.status,200);
  assert.equal(script.headers.get('cache-control'),'no-cache');
  assert.match(script.text,/scheduledText/);
  assert.doesNotMatch(script.text,/首次发现可播|非官方首播时间/);
  const etag=script.headers.get('etag');
  assert(etag);
  assert.equal((await a.req(null,'/follow-calendar.js',undefined,{'if-none-match':etag})).status,304);
  const personal=await a.req(a.actors.trusted,'me/follows/calendar?adult=0');
  assert.equal(personal.status,200);
  assert.match(personal.headers.get('cache-control'),/no-store/);
});

test('订阅预约只认当前账号、版本、发起季与目标季的明确记录，上线后仍可核对',async t=>{
  const a=await setupTest(t),{trusted}=a.actors;
  assert.equal((await a.req(trusted,'subscriptions',{source,id,delivery:'notify'})).status,200);
  const sub=a.db.prepare('SELECT created_at,revision FROM subscriptions WHERE owner=? AND source=? AND vod_id=?')
    .get(trusted.id,source,id);
  const parent={kind:'subscription',source,id,owner:trusted.id,started:sub.created_at};
  const proof={...parent,revision:sub.revision,firstId:'1000000118',parentSeason:20,target:next,season:19};
  const observe=status=>a.log.observe({...parent,rev:sub.revision,verified:10,rows:[
    {id:proof.firstId,season:18,playable:true,episodes:100},
    {id:next,season:19,playable:!status,episodes:status?0:6,status},
    {id,season:20,playable:true,episodes:10}]});
  observe('暂不可播放');assert.equal(a.log.reserved(proof),false);
  observe('预计2月上线');assert.equal(a.log.reserved(proof),true);
  observe('暂不可播放');
  assert.equal(a.log.reserved(proof),true);
  assert.equal((await a.list()).find(r=>r.kind==='expected').stale,true);
  for(const patch of [{id:next},{owner:0},{revision:'expired'},{kind:'follow'},{started:sub.created_at+1},
    {source:'other'},{firstId:id},{parentSeason:21},{target:'1000000119'},{season:18}])
    assert.equal(a.log.reserved({...proof,...patch}),false);
  observe('');assert.equal(a.log.reserved(proof),true);
  assert.equal(a.log.reserved({...proof,target:proof.firstId,season:18}),false);
  observe('预计2月上线');
  const updates=(await a.list()).filter(r=>r.kind!=='undated');
  assert.deepEqual(updates.map(r=>[r.season,r.kind]),[[19,'released']]);
  a.db.prepare('DELETE FROM subscriptions WHERE owner=? AND source=? AND vod_id=?').run(trusted.id,source,id);
  assert.equal(a.log.reserved(proof),false);
});

test('过往可播季回传旧预约时不再预告、不重新授权，较早季有真实预约时显示其他季可看',async t=>{
  const a=await setupTest(t),{trusted}=a.actors;
  await a.req(trusted,'me/follows',{source,id,title:'分季日历第二十季'});
  const follows=a.users.listFollows(trusted.id),started=follows[0].at;
  const arg={kind:'follow',source,id,owner:trusted.id,started};
  const firstId='1000000118';
  const observe=status=>a.log.observe({...arg,verified:10,rows:[
    {id:firstId,season:18,playable:!status,episodes:status?0:50,status},
    {id:next,season:19,playable:false,episodes:0,status:'待上线'},
    {id,season:20,playable:true,episodes:10}]});
  observe('');observe('预计3月上线');
  assert.equal(a.log.reserved({...arg,firstId,parentSeason:20,target:firstId,season:18}),false);
  assert.deepEqual((await a.list()).filter(v=>v.kind==='expected').map(v=>v.season),[19]);
  const local=[{source,seriesId:id,localSeason:20,title:'分季日历',upcoming:[
    {id:next,season:19,releaseText:'上线时间未公布',available:false}]}];
  const result=a.log.list({uid:trusted.id,subscriptionUid:trusted.id,follows,subscriptions:[],
    local,permit:()=>true,rated:r=>r,adult:false});
  const expected=result.items.filter(r=>r.kind==='expected');
  assert.deepEqual(expected.map(r=>[r.season,r.otherSeason]),[[19,'other']]);
  assert(!JSON.stringify(expected).includes(next));
});

test('预约改期后上线保持最后一次预约原文，不用发现日期补写，后续检查和暂不可播不丢失',async t=>{
  const a=await setupTest(t),{trusted}=a.actors;
  await a.req(trusted,'me/follows',{source,id,title:'预约原文'});
  const started=a.users.listFollows(trusted.id)[0].at;
  const observe=status=>a.log.observe({kind:'follow',owner:trusted.id,source,id,started,verified:3,
    rows:[{id,season:1,episodes:3,playable:true},{id:next,season:2,episodes:status?0:3,playable:!status,status}]});
  const released=async()=> (await a.list()).find(row=>row.kind==='released');
  observe('预计1月5日上线');
  a.setTime(a.at+3600000);
  observe('预计1月1日上线');
  a.setTime(Date.UTC(2027,0,2));
  observe('');
  assert.equal((await released()).date,'2027-01-02');
  for(const state of ['', '暂不可播放','']){
    observe(state);
    const r=await released();
    assert.equal(r.scheduledText,'预计1月1日上线');
    assert(!r.change&&!r.previousText&&!r.releaseText&&!r.scheduledAt);
  }
});

test('从同系列同季合并可信预约文案，不向其他系列或无预约的剧推测日期',()=>{
  const now=Date.UTC(2027,0,2),other='1000000102';
  const follows=[id,other].map((v,i)=>({source,id:v,title:'预约日期',at:i+1}));
  const label='预计1月上线';
  function view({firstId=id,reserved=true,scheduledText=label,season=3}={},reverse=false){
    const db={exec(){},prepare(){return {get(kind,owner,s,series){
      const first=series===id;
      const meta=first?{reserved,scheduledText,scheduledAt:now-86400000}:{};
      return {started:first?1:2,updated:first?101:102,info:JSON.stringify({firstId:first?firstId:id,season:first?1:2,updates:[],
        next:[{id:next,season:first?season:3,available:true,detected:'2027-01-01',publishedAt:now-43200000,...meta}]})};
    }}}};
    return createFollowCalendar({db,now:()=>now}).list({uid:1,subscriptionUid:1,
      follows:reverse?[...follows].reverse():follows,subscriptions:[],local:[],permit:()=>true,rated:r=>r,adult:false})
      .items.find(r=>r.kind==='released');
  }
  for(const reverse of [true,false]){
    assert.equal(view({},reverse).scheduledText,label);
    for(const extra of [{firstId:other},{season:4},{reserved:false},{scheduledText:'预计2月30日上线'},{scheduledText:'已上线'}])
      assert.equal(view(extra,reverse).scheduledText,undefined);
  }
});
