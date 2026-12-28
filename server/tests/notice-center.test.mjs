import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {openDb} from '../db.mjs';
import {createServer} from '../http.mjs';
import {createSourceHealth} from '../source-health.mjs';
import {createNoticeCenter} from '../notice-center.mjs';

function fixture(t){
  const root=mkdtempSync(path.join(tmpdir(),'aikan-notices-'));
  const db=openDb(root);
  db.exec("INSERT INTO users VALUES (1,'reader1','','',1),(2,'viewer2','','',1)");
  const health=createSourceHealth({db,threshold:3});
  const tasks=[{source:'hongguo',id:'dl-test1',title:'原剧名',seriesId:'301',library:{season:1,groupId:'local1'},
    episodes:[{epId:'1234567890124',file:'1.mp4',bytes:250,status:'done'}]}];
  const owners=new Set([1]);
  const ctx={db,sources:{get:id=>({id,builtin:true,name:'来源短剧'}),health},can:uid=>owners.has(uid),
    subscriptions:{releasePolicy:uid=>({auto:uid===1}),policy:uid=>({effective:{autoSeasons:uid===1}})},downloads:{shelfTasks:()=>tasks}};
  const center=createNoticeCenter(ctx);
  t.after(()=>{center.stop();health.close();db.close();rmSync(root,{recursive:true,force:true});});
  const list=(uid,adult=false)=>center.list(uid,adult);
  const act=(uid,id,adult=false)=>center.action(uid,{scope:uid?'u'+uid:'guest',adult,action:'open',id});
  return {db,center,tasks,owners,list,act,...ctx};
}

test('B02 可信变化按季去重，日期只保留最新版本，分级和季归属在打开前重查',async t=>{
  const {center,list,act,tasks}=fixture(t);
  const calendar=(n,change,patch={})=>center.calendar({source:'hongguo',groupId:'local1',parentIds:['301'],
    version:'v'+n,checkedAt:100+n,nextCheckAt:200+n,changes:[{kind:change,seriesId:'302',season:2,trusted:true,...patch}]});
  calendar(0,'reservation',{trusted:false});
  assert.equal(list(0).items.length,0);
  const future={releaseText:'预计2027年1月1日上线'};
  for(let i=0;i<100;i++)calendar(1,'reservation',future);
  calendar(2,'date',{change:'delayed',previousText:future.releaseText,releaseText:'预计2027年1月6日上线'});
  calendar(3,'date',{change:'earlier',previousText:'预计2027年1月6日上线',releaseText:'预计2027年1月4日上线'});
  assert.equal(list(0).items.length,2);
  const date=list(0).items[0];
  assert.match(date.subtitle,/1月6日.*1月4日/);
  assert.equal(act(0,date.id).target.upcoming,2);
  calendar(4,'released');calendar(5,'released');
  assert.equal(list(0).items.filter(v=>v.kind==='released').length,1);
  assert.match(list(1).items[0].subtitle,/追季/);
  assert.doesNotMatch(list(2).items[0].subtitle,/追季/);
  tasks[0].adult=true;
  assert.equal(list(0).items.length,0);
  assert.equal(act(1,date.id).changed,true);
  assert.ok(list(1,true).items.length>0);
  tasks.length=0;assert.equal(act(1,date.id,true).changed,true);
});

test('B03 来源事故和恢复从已提交事件补投，首次仅建基准，不向匿名投递管理详情',async t=>{
  const {sources:{health},center,list,act,owners}=fixture(t);
  const fail=()=>health.sample('hongguo','stream').failure({code:'TIMEOUT'});
  fail();fail();fail();health.sample('hongguo','stream').success();
  center.start();
  assert.deepEqual(list(1).items,[]);
  for(let i=0;i<100;i++)fail();
  assert.equal(list(1).items[0].level,'error');
  health.sample('hongguo','stream').success();
  await center.flush();await center.flush();
  const items=list(1).items;
  assert.deepEqual(items.map(m=>m.kind),['source','source']);assert.match(items[0].subtitle,/恢复/);
  assert.deepEqual(items.map(m=>m.level),['info','info']);
  assert.deepEqual(list(0).items,[]);
  assert.deepEqual(list(2).items,[]);
  assert.equal(act(1,items[0].id).target.kind,'sources');
  owners.clear();assert.equal(act(1,items[0].id).changed,true);
});
test('B04 实际 HTTP 拒绝过期身份、其他账号及匿名人写入，旧链接不泄露内容',async t=>{
  const {center,sources}=fixture(t);
  center.inbox.record({source:'hongguo',seriesId:'301',kind:'download',count:1000,version:'done',sequence:1,owner:1});
  const users={auth:k=>k==='member'?{id:1}:null};
  const server=createServer({inbox:center,sources,webDir:process.cwd(),users,token:'local-only',siteAccess:{enabled:false}});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(done=>server.close(done)));
  const get=(token,body)=>fetch('http://127.0.0.1:'+server.address().port+'/api/inbox'+(body?'/action':''),{
    headers:{'content-type':'application/json',...(token&&{'x-auth-token':token})},
    ...(body&&{method:'POST',body:JSON.stringify(body)})});
  assert.equal((await get('invalid')).status,401);
  assert.deepEqual((await (await get()).json()).items,[]);
  const res=await get('member');
  assert.equal(res.status,200);assert.equal(res.headers.get('cache-control'),'no-store');
  const payload=await res.json();assert.equal(payload.scope,'u1');assert.equal(payload.items.length,1);
  const row=payload.items[0];
  assert.equal((await get('member',{action:'remove',scope:'u2',id:row.id})).status,401);
  assert.equal((await get(null,{action:'remove',scope:'guest',id:row.id})).status,401);
  assert.equal((await get('member',{action:'read',scope:'u1',id:row.id})).status,200);
  assert.equal((await (await get('member')).json()).items[0].read,true);
});

test('B03 打开补回和调序通知时，已清理或改号、旧版本都不跳转',t=>{
  const {center,tasks,act,downloads}=fixture(t);
  const ep=tasks[0].episodes[0];ep.number=148;
  const base={source:'hongguo',seriesId:'301',season:1,groupId:'local1',sequence:1,version:'1'};
  center.inbox.record({...base,kind:'filled',numbers:[148],episodeIds:[ep.epId]});
  assert.equal(act(1,1).target.number,148);
  ep.number=149;assert.equal(act(1,1).changed,true);
  ep.number=148;ep.superseded=true;assert.equal(act(1,1).changed,true);
  ep.superseded=false;
  downloads.hasPendingOrder=()=>true;
  let version='1';
  downloads.noticeOrders=()=>[['hongguo|301',{version}]];
  center.inbox.record({...base,kind:'files',reason:'order'});
  assert.equal(act(1,2).target.tab,'files');
  version='2';assert.equal(act(1,2).changed,true);
  version=undefined;
  center.inbox.checkpoint('download-notices',JSON.stringify({orders:[['hongguo|301','1']]}));
  assert.equal(act(1,2).target.tab,'files');
  center.inbox.checkpoint('download-order-receipts',JSON.stringify([['hongguo|301',{version:'2'}]]));
  assert.equal(act(1,2).changed,true);
});

test('B03 空间按实际卷去重，只有故障解除才提示恢复，重启不能漏掉复核',async t=>{
  const {center,tasks,downloads,list,db,sources,can}=fixture(t);
  await center.flush();
  tasks[0].status='paused';tasks[0].error='可用空间不足';tasks[0].dir=tmpdir();
  downloads.spaceRequirement=()=>0;
  tasks.push({...tasks[0],id:'dl-test2'});
  await center.flush();await center.flush();
  assert.equal(list(1).items.length,1);
  assert.deepEqual(list(0).items,[]);
  center.stop();tasks[0].status='done';
  const second=createNoticeCenter({db,downloads,sources,can});
  await second.flush();assert.equal(second.list(1).items.length,1);
  second.stop();tasks[1].status='done';
  const next=createNoticeCenter({db,downloads,sources,can});
  await next.flush();await next.flush();
  const result=next.list(1);
  assert.equal(result.items.length,2);
  assert.match(result.items[0].subtitle,/恢复/);
  next.stop();
});

test('B03/B04 打开时重新核对原始分集身份和当前有效的待办，不能用相同集号替换链接',t=>{
  const {center,downloads,tasks,act,list}=fixture(t);
  const ep=tasks[0].episodes[0];ep.number=3;
  const base={source:'hongguo',seriesId:'301',season:1,groupId:'local1',sequence:1,version:'1'};
  center.inbox.record({...base,kind:'filled',numbers:[3],episodeIds:[ep.epId]});
  assert.equal(act(1,1).target.number,3);
  ep.epId='replacement';assert.equal(act(1,1).changed,true);
  downloads.noticeAttention=e=>e.sequence===2;
  center.inbox.record({...base,sequence:2,version:'2',kind:'attention',reason:'metadata',taskId:'dl-test1'});
  assert.equal(act(1,2).target.tab,'files');
  downloads.noticeAttention=()=>false;
  assert.equal(act(1,2).changed,true);assert.ok(!list(1).items.some(e=>e.kind==='attention'));
});

test('B04 拒绝父季不能从新季消息看到父季信息，消息不按倒退的机器时钟丢弃新版本',t=>{
  const f=fixture(t);
  let blocked=false;
  const center=createNoticeCenter({...f,allowed:(_,e)=>!(blocked&&e.seriesId==='301')});
  const record=(n,d)=>center.calendar({source:'hongguo',groupId:'local1',parentIds:['301'],version:'v'+d,checkedAt:n,
    changes:[{kind:'date',seriesId:'302',season:2,trusted:true,releaseText:'第'+d+'日'}]});
  record(500,1);record(300,2);
  const row=center.list(1).items[0];assert.match(row.subtitle,/第2日/);
  blocked=true;assert.deepEqual(center.list(1).items,[]);
  assert.equal(center.action(1,{scope:'u1',action:'open',id:row.id}).changed,true);
  center.stop();
});

test('B04 来源事故绑定事发时订阅，读取最新本地分级，改订其他剧不能恢复原未读',t=>{
  const {db,sources:{health},center,tasks,list}=fixture(t);
  const insert=db.prepare("INSERT INTO subscriptions VALUES(2,'hongguo',?,?,1,'{}','{}',0,1)");
  insert.run('301','rev1');center.start();
  for(let n=0;n<3;n++)health.sample('hongguo','stream').failure({code:'TIMEOUT'});
  assert.equal(list(2).items.length,1);
  tasks[0].libraryData={adult:true};assert.deepEqual(list(2).items,[]);
  assert.equal(list(2,true).items.length,1);
  db.exec('DELETE FROM subscriptions WHERE owner=2');insert.run('302','rev2');
  assert.deepEqual(list(2,true).items,[]);
});

test('B03 已存在的空间暂停只建基准，不补发历史或对应恢复',async t=>{
  const {center,tasks,downloads,list}=fixture(t);
  Object.assign(tasks[0],{status:'paused',error:'可用空间不足',dir:tmpdir()});
  downloads.spaceRequirement=()=>0;
  await center.flush();assert.deepEqual(list(1).items,[]);
  tasks[0].status='done';await center.flush();assert.deepEqual(list(1).items,[]);
});
