import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {setup,source} from './release24-acl-fixture.mjs';
import {createViewing} from '../viewing.mjs';

function clock(t,initial='2026-12-26T08:00:00+08:00'){
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  db.exec("CREATE TABLE users(id INTEGER PRIMARY KEY); INSERT INTO users VALUES (1),(2),(3);"+
    "CREATE TABLE family_roles(uid INTEGER PRIMARY KEY,role TEXT);INSERT INTO family_roles VALUES (1,'admin'),(2,'member'),(3,'child');");
  let stamp=Date.parse(initial);
  const open=()=>createViewing({db,now:()=>stamp,access:{primary:uid=>uid===1,can:(uid)=>uid!==3,canPlatform:(_,s)=>s!=='off'}});
  const v=open(),seq={};
  const pulse=(login,elapsedMs,values={},sync=true)=>v.pulse({uid:2,login,sync},
    {source:'hongguo',id:'a',title:'例剧',active:true,session:login,seq:seq[login]=(seq[login]||0)+1,elapsedMs,...values});
  const limit=(minutes,start=null,end=null,uid=2,revision=0)=>v.configure(1,{uid,minutes,start,end,revision});
  return {v,open,db,pulse,limit,tick:ms=>stamp+=ms};
}
test('本人按日按剧按小时交叉筛选，午夜分摊和跨月、重启保存',t=>{
  const a=clock(t,'2026-12-01T23:59:54+08:00'),{pulse,tick,v}=a;
  pulse('a',0);tick(14000);pulse('a',14000,{active:false});
  tick(70000);
  pulse('b',0,{id:'b'});tick(15000);pulse('b',15000,{id:'b',title:'其他'});
  const stats=a.open().report(2);
  assert.equal(stats.todayMs,23000);assert.equal(stats.totalMs,29000);
  assert.equal(stats.hours[23],6000);assert.equal(stats.hours[0],23000);
  assert.deepEqual(stats.titles.find(t=>t.id==='a').days,[{date:'2026-12-01',ms:6000},{date:'2026-12-02',ms:8000}]);
  assert.equal(stats.periods.length,2);
  const day=v.report(2,{date:'2026-12-01'});
  assert.equal(day.periods[0].ms,6000);assert.equal(day.titles.length,1);
  assert.equal(day.hours.reduce((a,b)=>a+b),6000);
  tick(32*86400000);
  const month=v.report(2,{month:'2026-12'});
  assert.equal(month.days.length,31);assert.equal(month.date,'2026-12-31');
  assert.equal(month.titles[0].ms,15000);assert.equal(month.firstDate,'2026-12-01');
  assert.equal(v.report(2).titles.length,0);
  assert.throws(()=>v.report(2,{month:'2026-02',date:'2026-02-29'}));
});
test('同时观看不同步电视、网页和同步电视，跨心跳顺序只计一次，匿名时段不泄露节目',t=>{
  const {pulse,tick,v,limit}=clock(t);
  limit(1);
  pulse('web',0);tick(2000);pulse('tv',0,{title:'不公开'},false);
  tick(10000);pulse('web',12000);tick(4000);pulse('tv',14000,{title:'不公开'},false);
  pulse('late',12000);pulse('late',12000,{seq:1});
  const r=v.report(2);
  assert.equal(r.todayMs,16000);
  assert.equal(r.remainingMs,44000);
  assert.deepEqual(r.titles.map(v=>v.title),['例剧']);
  assert.equal(r.titles[0].ms,12000);
  for(const k of ['periods','titles','hours'])assert(!Object.hasOwn(v.report(1,{uid:2}),k));
  assert.equal(v.report(1).totalMs,0);
  assert.throws(()=>v.report(3,{uid:2}));assert.throws(()=>limit(3));
  assert.throws(()=>limit(1,null,null,1));assert.throws(()=>limit(3,0,0,3));
});
test('只在指定时段内记账，按实耗截断，零点重新给额，支持跨夜',t=>{
  const {v,limit,tick,pulse}=clock(t,'2026-12-26T21:59:56+08:00');
  assert.equal(limit(1,22*60,7*60).reason,'window');
  assert.throws(()=>v.enforce(2),/时段/);
  tick(4000);pulse('a',0);
  for(let i=1;i<=5;i++){tick(13000);pulse('a',i*13000);}
  assert.equal(v.status(2).reason,'daily');assert.throws(()=>v.enforce(2),/已用完/);
  assert.equal(v.report(2).todayMs,60000);
  tick(7200000-65000);
  assert.equal(v.report(2).remainingMs,60000);
  assert.equal(v.enforce(2),true);
  limit(0,1320,420,2,1);
  tick(7*3600000-1000);
  assert.equal(v.status(2).untilMs,1000);
  tick(1000);assert.equal(v.status(2).reason,'window');
  assert.equal(limit(0,null,null,2,2).allowed,true);
});
test('限额区间账与逐毫秒参考集合一致，重报、乱序和重叠不扩增，短看不写剧名',t=>{
  const {v,pulse,tick}=clock(t);
  let n=0;
  const seen=new Set();
  for(let i=0;i<150;i++){
    const delta=101*i%1234;n+=delta;tick(delta);
    const duration=Math.min(n,(i*543)%5100);
    pulse(String(i),duration,{active:false});
    for(let j=n-duration;j<n;j++)seen.add(j);
    assert.equal(v.status(2).todayMs,seen.size);
  }
  assert.deepEqual(v.report(2).titles,[]);
});
test('账号制 HTTP，主管理员只能看汇总，名下多台电视共享额度，允许查询，限时拒绝媒体但不影响下载和登录',async t=>{
  const a=await setup({accounts:true});t.after(a.close);await a.family.library.ready;
  const {trusted,admin,child}=a.actors,{req}=a,uid=trusted.id;
  const id='1000000101';
  a.family.library.claim(uid,source,id);
  const pin='008257';
  const res=await req(trusted,'me/tv-accounts',{action:'create',name:'书房',pin,platforms:[source],avatar:2,sync:false});
  const tv=(await req(null,'tv/login',{id:res.data.items[0].id,pin})).data;
  assert.equal(tv.permissions.viewing,true);
  const pulse={session:'test',seq:1,source,id,title:'隐私检查',active:false,elapsedMs:12000};
  assert.equal((await req(tv,'tv/viewing/pulse',pulse)).status,200);
  assert.equal((await req(trusted,'me/viewing')).data.todayMs,12000);
  assert.deepEqual((await req(trusted,'me/viewing')).data.titles,[]);
  assert.equal((await req(child,'me/viewing')).status,200);
  const manage='accounts/viewing',adminRead=manage+'?uid='+uid;
  assert.equal((await req(trusted,adminRead)).status,403);
  const first=(await req(admin,adminRead)).data;
  assert.equal(first.todayMs,12000);
  assert(!('titles' in first||'periods' in first||'hours' in first));
  const cur=(Math.floor(Date.now()/60000)+480)%1440;
  const body={uid,revision:0,minutes:60,start:(cur+5)%1440,end:(cur+6)%1440};
  assert.equal((await req(trusted,manage,body)).status,403);
  assert.equal((await req(admin,manage,body)).data.reason,'window');
  assert.equal((await req(tv,'tv/me')).data.permissions.limited,true);
  for(const who of [trusted,tv]){
    const raw='downloads/'+a.task(id).id+'/episodes/0';
    const r=await req(who,raw,undefined,{range:'bytes=0-63','X-Aikan-Viewing':'1'});
    assert.equal(r.status,403);assert.match(r.text,/观看的时段/);
    assert.equal((await req(who,'offline?view=shelf')).status,200);
  }
  assert.equal((await req(trusted,'downloads?view=tasks')).status,200);
  assert.equal((await req(trusted,'play?source='+source+'&id='+id)).status,403);
  assert.equal((await req(admin,manage,{...body,revision:1,start:null,end:null,minutes:0})).status,200);
  assert.equal((await req(tv,'downloads/'+a.task(id).id+'/episodes/0',undefined,{range:'bytes=0-31'})).status,206);
});
