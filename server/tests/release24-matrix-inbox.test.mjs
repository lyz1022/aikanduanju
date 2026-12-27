// R06. Real inbox, delivery, access control and SQLite. Downloads enter at their committed
// receipt boundary. Their file, gap and retry checks have separate download-notices tests.
import test from 'node:test';
import assert from 'node:assert/strict';
import {Socket as TcpSocket} from 'node:net';
import {Socket as UdpSocket} from 'node:dgram';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {openDb} from '../db.mjs';
import {UserStore} from '../users.mjs';
import {createFamily} from '../permissions.mjs';
import {createNoticeCenter} from '../notice-center.mjs';
import {createSourceHealth} from '../source-health.mjs';

const matrix=[
  ['reservation',/新增预约/,{kind:'local',seriesId:'301',upcoming:2}],
  ['date',/1月1日.*1月8日/,{kind:'local',seriesId:'301',upcoming:2}],
  ['released',/按订阅规则追季/,{kind:'local',seriesId:'301',upcoming:2}],
  ['download',/1000 集已下载/,{kind:'local',seriesId:'303'}],
  ['filled',/148 集/,{kind:'local',seriesId:'304',number:148}],
  ['attention',/订阅间隔复查/,{kind:'tasks',taskId:'dl-305'}],
  ['source',/来源暂不可用/,{kind:'sources'}],
  ['storage',/可用空间不足/,{kind:'storage'}],
  ['files',/核对文件名/,{kind:'local',seriesId:'306',tab:'files'}],
];
const source='hongguo';
const row=(id,n=1)=>({source,id:'dl-'+id,seriesId:id,title:'合成目录 '+id,status:'done',
  library:{season:1,groupId:'g'+id},episodes:[{epId:'e'+n,number:n,status:'done',file:n+'.mp4',bytes:64}]});
const unread=items=>items.filter(v=>!v.read).length;

// Use the same permission methods as the live service, including re-checks on notification open.
test('R06 关页投递、重复回执、权限和重启，九类各三组',async t=>{
  const root=await mkdtemp(path.join(tmpdir(),'aikan-release-inbox-'));
  let db,center,health,roles;
  const outbound={fetch:0,tcp:0,udp:0};
  const reject=name=>()=>{outbound[name]++;throw Error('站内投递禁止外联');};
  t.mock.method(globalThis,'fetch',reject('fetch'));
  t.mock.method(TcpSocket.prototype,'connect',reject('tcp'));
  t.mock.method(UdpSocket.prototype,'send',reject('udp'));
  const disk={id:'space',source,seriesId:'307',status:'done',dir:root,episodes:[]};
  const tasks=[row('301'),row('303'),row('304',148),{...row('305'),status:'failed',episodes:[]},row('306'),disk];
  const downloads={
    shelfTasks:()=>tasks,noticeAttention:e=>e.taskId==='dl-305',
    noticeOrders:()=>[[source+'|306',{version:'v306'}]],
    hasPendingOrder:(s,id)=>s===source&&id==='306',spaceRequirement:()=>0
  };
  const subscriptions={releasePolicy:uid=>({auto:uid===1}),policy:()=>({effective:{retryFailed:true}})};
  const fail=()=>health.sample(source,'stream').failure({code:'TIMEOUT'});
  function close(){center?.stop();health?.close();if(db?.isOpen)db.close();}
  t.after(async()=>{
    close();
    await rm(root,{recursive:true,force:true,maxRetries:3});
    assert.deepEqual(outbound,{fetch:0,tcp:0,udp:0});
  });
  function boot(seed=false) {
    close();
    db=openDb(root);
    const users=new UserStore(db);
    health=createSourceHealth({db,threshold:3});
    const sources={get:id=>({id,builtin:true,name:'样本来源'}),health};
    roles=createFamily({db,users,sources,downloads});
    if(seed){
      db.exec("INSERT INTO users VALUES(1,'editor','','',1),(2,'child','','',1),(3,'member','','',1)");
      const admin=users.auth(users.issueToken(1));
      roles.change(admin,{action:'enable'},true);
      roles.change(admin,{action:'role',uid:2,role:'child'},false);
      roles.change(admin,{action:'role',uid:3,role:'member'},false);
      fail();fail();fail();health.sample(source,'stream').success();
    }
    center=createNoticeCenter({db,downloads,sources,subscriptions,can:roles.can,allowed:roles.allowed});
    center.start();
  }
  const list=uid=>center.list(uid).items;
  const action=(uid,action,id)=>center.action(uid,{scope:uid?'u'+uid:'guest',action,id});
  const committed=(kind,seriesId,patch)=>center.inbox.record({
    kind,source,seriesId,season:1,groupId:'g'+seriesId,taskId:'dl-'+seriesId,origin:'task',
    version:'v'+seriesId,sequence:Number(seriesId),...patch});
  const calendar=(kind,patch)=>center.calendar({source,groupId:'g301',parentIds:['301'],version:'v-'+kind,
    changes:[{kind,season:2,seriesId:'302',trusted:true,...patch}]});
  const releaseText='预计2027年1月1日上线';
  function replay(){
    calendar('reservation',{releaseText});
    calendar('date',{previousText:releaseText,releaseText:'预计2027年1月8日上线',change:'delayed'});
    calendar('released',{});
    committed('download','303',{count:1000});
    committed('filled','304',{numbers:[148],episodeIds:['e148']});
    committed('attention','305',{reason:'episodes'});
    committed('files','306',{reason:'order'});
  }
  boot(true);
  await center.flush();
  assert.equal(health.events().length,2);
  assert.deepEqual(list(1),[],'首轮不向管理者重发历史故障和恢复');
  assert.equal(roles.profile(2).role,'child');
  // No receiver is polling. New source and space incidents enter through actual ingestion.
  fail();fail();fail();
  disk.status='paused';disk.error='可用空间不足';
  await center.flush();
  replay();
  const count=()=>db.prepare('SELECT count(*) AS n FROM inbox_event').get().n;
  assert.equal(count(),matrix.length);
  db.exec("CREATE TEMP TRIGGER fail_publish BEFORE INSERT ON inbox_head BEGIN SELECT RAISE(ABORT,'pending'); END");
  assert.throws(()=>center.inbox.deliver(),/pending/);
  assert.equal(db.prepare('SELECT count(*) n FROM inbox_event WHERE published=0').get().n,7);
  boot();
  await center.flush();
  const first=list(1);
  assert.equal(first.length,matrix.length);
  assert.equal(unread(first),matrix.length);
  const before=JSON.stringify(tasks);
  for(let i=0;i<100;i++){
    replay();
    fail();
    await center.flush();
  }
  // A late failure predating the completed season cannot resurrect a task.
  assert.equal(committed('attention','303',{reason:'episodes',version:'old',sequence:302}),false);
  assert.equal(count(),matrix.length);
  boot();
  await center.flush();
  const repeated=list(1);
  assert.deepEqual(repeated,first);
  assert.equal(unread(repeated),matrix.length);
  assert.equal(list(0).length,0);
  assert.equal(list(2).length,0);
  assert.deepEqual(list(3).map(e=>e.kind).sort(),matrix.slice(0,5).map(([k])=>k).sort());
  for(const [kind,pattern,target] of matrix){
    const one=items=>items.filter(v=>v.kind===kind);
    const id=one(first)[0]?.id;
    await t.test(kind+' 正常',st=>{
      assert.equal(one(first).length,1);
      assert.match(one(first)[0].subtitle,pattern);
      assert.equal(unread(one(first)),1);
      st.diagnostic(JSON.stringify({kind,mode:'normal',items:1,unread:1,subtitle:one(first)[0].subtitle}));
    });
    await t.test(kind+' 重复一百次并重启',st=>{
      assert.deepEqual(one(repeated),one(first));
      assert.equal(unread(one(repeated)),1);
      st.diagnostic(JSON.stringify({kind,mode:'repeat',deliveries:100,items:1,unread:1,id}));
    });
    await t.test(kind+' 无权限直接打开与读写',st=>{
      for(const uid of [0,2]){
        assert.deepEqual(one(list(uid)),[]);
        assert.deepEqual(action(uid,'open',id),{ok:true,changed:true});
      }
      assert.deepEqual(action(2,'read',id),{ok:true,changed:true});
      assert.deepEqual(action(2,'remove',id),{ok:true,changed:true});
      if(['source','storage','files','attention'].includes(kind)){
        assert.deepEqual(action(3,'open',id),{ok:true,changed:true});
      }
      assert.equal(unread(one(list(1))),1);
      st.diagnostic(JSON.stringify({kind,mode:'denied',items:0,unread:0,open:'changed',ownerUnread:1}));
    });
    const go=action(1,'open',id).target;
    for(const [k,v] of Object.entries(target))assert.equal(go?.[k],v,kind+' '+k);
  }
  assert.equal(unread(list(1)),0);
  assert.equal(unread(list(3)),5);
  boot();
  await center.flush();
  assert.equal(list(1).length,9);
  assert.equal(unread(list(1)),0);
  assert.equal(unread(list(3)),5);
  assert.equal(list(2).length,0);
  assert.equal(JSON.stringify(tasks),before,'查看不触发业务动作');
  assert.deepEqual(outbound,{fetch:0,tcp:0,udp:0});
  t.diagnostic(JSON.stringify({initialHistory:0,closedTabCount:9,reopenedUnread:9,readThenRestart:0,
    memberUnread:5,unapproved:0,guest:0,outbound}));
});
