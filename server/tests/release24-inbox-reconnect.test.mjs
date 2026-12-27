// R06 仅临时 SQLite 和本进程独占的回环端口。实际断开 TCP，未送达的请求不由测试端补写。
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {Socket as TcpSocket} from 'node:net';
import {Socket as UdpSocket} from 'node:dgram';
import {request} from 'node:http';
import {once} from 'node:events';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {openDb} from '../db.mjs';
import {UserStore} from '../users.mjs';
import {createAccountAccess} from '../account-access.mjs';
import {createFamily} from '../permissions.mjs';
import {createSourceHealth} from '../source-health.mjs';
import {createNoticeCenter} from '../notice-center.mjs';
import {createServer} from '../http.mjs';

const source='hongguo';
const matrix=[
  ['reservation',/新增预约/,{kind:'local',seriesId:'301',upcoming:2}],
  ['date',/延期上线.*1月1日.*1月8日/,{kind:'local',seriesId:'301',upcoming:2}],
  ['released',/按订阅规则追季/,{kind:'local',seriesId:'301',upcoming:2}],
  ['download',/全季已下载/,{kind:'local',seriesId:'303'}],
  ['filled',/补回第 148 集/,{kind:'local',seriesId:'304',number:148}],
  ['attention',/按订阅间隔复查/,{kind:'tasks',taskId:'dl-305'}],
  ['source',/来源暂不可用/,{kind:'sources'}],
  ['storage',/可用空间不足/,{kind:'storage'}],
  ['files',/核对文件名/,{kind:'local',seriesId:'306',tab:'files'}]
];
const unread=rows=>rows.filter(r=>!r.read).length;
const only=(rows,kind)=>{
  const hits=rows.filter(r=>r.kind===kind);
  assert.equal(hits.length,1);
  return hits[0];
};

test('R06 账号制收件箱真实断连与恢复，九类各三组，跨重启和百次重投不重复',async t=>{
  let db,server,health,center,port,blocked=false,disconnected=0,received=0,boots=0;
  const host='127.0.0.1',outbound={tcp:0,udp:0,fetch:0};
  const reject=kind=>()=>{outbound[kind]++;throw Error('禁止回环端口之外的网络请求');};
  const connect=TcpSocket.prototype.connect;
  t.mock.method(TcpSocket.prototype,'connect',function(...args){
    const options=Array.isArray(args[0])?args[0][0]:args[0];
    if(!port||options?.host!==host||Number(options.port)!==port||options.path)return reject('tcp')();
    return connect.apply(this,args);
  });
  t.mock.method(UdpSocket.prototype,'send',reject('udp'));
  t.mock.method(globalThis,'fetch',reject('fetch'));
  const root=await mkdtemp(join(tmpdir(),'aikan24-inbox-reconnect-'));
  const key=()=>randomBytes(16).toString('hex');
  const admin={username:'fixture_owner',password:key()},member={username:'fixture_other',password:key()};
  const platforms=[{id:source,name:'本地样本',builtin:true},{id:'hema',name:'另一平台',builtin:true}];
  const season=(id,number=1)=>({id:'dl-'+id,source,seriesId:id,title:'片库样本'+id,status:'done',
    library:{groupId:'g'+id,season:1},episodes:[{number,epId:'e'+number,bytes:64,status:'done',file:number+'.mp4'}]});
  const disk={source,id:'space',seriesId:'307',status:'done',dir:root,episodes:[]};
  const tasks=[season('301'),season('303'),season('304',148),
    {...season('305'),status:'failed',episodes:[]},season('306'),disk];
  const downloads={shelfTasks:()=>tasks,noticeAttention:e=>e.taskId==='dl-305',
    noticeOrders:()=>[[source+'|306',{version:'v306'}]],hasPendingOrder:(s,id)=>s===source&&id==='306',
    spaceRequirement:()=>0};
  const subscriptions={releasePolicy:uid=>({auto:uid===0}),policy:()=>({effective:{retryFailed:true}})};
  const fail=()=>health.sample(source,'stream').failure({code:'TIMEOUT'});
  const saved=new Map();
  async function close(){
    center?.stop();
    if(server?.listening){
      server.closeAllConnections();
      await new Promise(resolve=>server.close(resolve));
    }
    port=null;
    health?.close();
    if(db?.isOpen)db.close();
  }
  t.after(async()=>{
    await close();
    await rm(root,{recursive:true,force:true,maxRetries:3});
    assert.deepEqual(outbound,{tcp:0,udp:0,fetch:0});
  });
  async function boot(){
    await close();
    db=openDb(root);
    const users=new UserStore(db);
    health=createSourceHealth({db,threshold:3});
    const sources={activeId:source,get:id=>platforms.find(x=>x.id===id),list:()=>({active:source,sources:platforms}),health};
    const deps={db,users,sources,downloads};
    if(!boots){
      const legacy=createFamily(deps);
      const user=users.register(admin.username,admin.password);
      legacy.change(users.auth(user.token),{action:'enable'},true);
      fail();fail();fail();health.sample(source,'stream').success();
    }
    const access=createAccountAccess(deps);
    const family=createFamily({...deps,access});
    assert.equal(family.accountsRequired,true);
    assert(family.localScope(access.primaryId())(source,'301'));
    center=createNoticeCenter({...deps,access,subscriptions,can:family.can,allowed:family.allowed,localScope:family.localScope});
    if(!boots){
      const write=center.inbox.record;
      t.mock.method(center.inbox,'record',e=>{
        const ok=write(e);
        if(ok)saved.set(e.kind,structuredClone(e));
        return ok;
      });
    }
    center.start();
    await center.flush();
    server=createServer({...deps,access,family,subscriptions,inbox:center,token:key(),version:'2.4.0',
      webDir:fileURLToPath(new URL('../../web/',import.meta.url))});
    server.prependListener('connection',socket=>{if(blocked){disconnected++;socket.destroy();}});
    server.on('request',()=>{received++;});
    server.listen(0,host);
    await once(server,'listening');
    port=server.address().port;
    boots++;
    return access;
  }
  async function api(token,path='/api/inbox',body,expected=200){
    assert(['auth/login','inbox','inbox/action'].some(s=>'/api/'+s===path));
    const req=request({host,port,path,method:body?'POST':'GET',agent:false,
      headers:{'Content-Type':'application/json',...(token&&{'X-Auth-Token':token})}});
    req.setTimeout(5000,()=>req.destroy(Error('本机请求超时')));
    const wait=once(req,'response');
    req.end(body?JSON.stringify(body):undefined);
    const [res]=await wait;
    assert.equal(res.statusCode,expected);
    const buffers=[];
    for await(const part of res)buffers.push(part);
    return JSON.parse(Buffer.concat(buffers));
  }
  const access=await boot();
  const owner=await api(null,'/api/auth/login',admin);
  assert(owner.primary);
  const changed=access.change(access.auth(owner.token),{...member,action:'create',role:'member',
    revision:access.revision(),platforms:['hema'],grants:[]});
  assert.equal(access.canPlatform(changed.uid,source),false);
  const other=await api(null,'/api/auth/login',member);
  assert(!other.primary);
  await api(null,'/api/inbox',undefined,401);
  const initial=await api(owner.token),denied=await api(other.token);
  assert.notEqual(initial.scope,denied.scope);
  assert.deepEqual([initial.items,denied.items],[[],[]],'既有事故只建立基准');
  const get=async who=>(await api(who.token)).items;
  const action=(who,scope,action,id)=>api(who.token,'/api/inbox/action',{scope,action,id});
  const before=received;
  blocked=true;
  await assert.rejects(get(owner),{code:'ECONNRESET'});
  fail();fail();fail();
  disk.status='paused';disk.error='可用空间不足';
  await center.flush();
  const date='预计2027年1月1日上线';
  for(const [kind,props] of [['reservation',{releaseText:date}],
      ['date',{previousText:date,releaseText:'预计2027年1月8日上线',change:'delayed'}],['released',{}]]){
    center.calendar({source,groupId:'g301',parentIds:['301'],version:'v-'+kind,
      changes:[{kind,season:2,seriesId:'302',trusted:true,...props}]});
  }
  for(const [kind,id,props] of [['download','303',{}],['filled','304',{numbers:[148],episodeIds:['e148']}],
      ['attention','305',{reason:'episodes'}],['files','306',{reason:'order'}]]){
    center.inbox.record({source,kind,seriesId:id,taskId:'dl-'+id,season:1,groupId:'g'+id,
      version:'v'+id,sequence:Number(id),origin:'task',...props});
  }
  await center.flush();
  assert.equal(saved.size,9);
  const count=()=>db.prepare('SELECT count(*) n FROM inbox_event').get().n;
  assert.equal(count(),9);
  const firstId=db.prepare('SELECT MIN(id) n FROM inbox_event').get().n;
  await assert.rejects(action(owner,initial.scope,'read',firstId),{code:'ECONNRESET'});
  assert.equal(received,before);
  assert.equal(disconnected,2);
  blocked=false;
  const first=await get(owner);
  assert.equal(first.length,9);
  assert.equal(unread(first),9);
  const replay=()=>{
    for(const event of saved.values())assert.equal(center.inbox.record(event),false);
  };
  const oldTasks=JSON.stringify(tasks);
  for(let i=0;i<100;i++)replay();
  await boot();
  replay();
  await center.flush();
  const again=await get(owner);
  assert.deepEqual(again,first);
  assert.equal(count(),9);
  assert.deepEqual(await get(other),[]);
  for(const [kind,subtitle,target] of matrix){
    const event=only(first,kind);
    await t.test(kind+' · 断网期间送达，重连后可见',()=>{
      assert.match(event.subtitle,subtitle);
      assert.equal(event.read,false);
    });
    await t.test(kind+' · 重投百次与服务重启',()=>{
      assert.deepEqual(only(again,kind),event);
    });
    await t.test(kind+' · 未授权成员不可见且不能操作',async()=>{
      for(const op of ['open','read','remove'])
        assert.deepEqual(await action(other,denied.scope,op,event.id),{ok:true,changed:true});
      assert.equal(only(await get(owner),kind).read,false);
    });
    const result=await action(owner,initial.scope,'open',event.id);
    for(const [k,v] of Object.entries(target))assert.equal(result.target?.[k],v);
  }
  assert.equal(unread(await get(owner)),0);
  await boot();
  const final=await get(owner);
  assert.deepEqual(final,first.map(e=>({...e,read:true})));
  assert.deepEqual(await get(other),[]);
  assert.equal(count(),9);
  assert.equal(JSON.stringify(tasks),oldTasks);
  assert.deepEqual(outbound,{tcp:0,udp:0,fetch:0});
  t.diagnostic(JSON.stringify({boots,disconnected,types:9,groups:27,initial:0,afterReconnect:unread(first),
    afterReplay:unread(again),afterReadAndRestart:unread(final),denied:0,outbound}));
});
