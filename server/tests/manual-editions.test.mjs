// 整季核对不访问真实片源。合成片段与账号制网页使用同一套下载、验收和原位替换逻辑。
import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {setTimeout as sleep} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {openDb} from '../db.mjs';
import {UserStore} from '../users.mjs';
import {createDownloads} from '../downloads.mjs';
import {createOffline} from '../offline.mjs';
import {createServer} from '../http.mjs';
import {createFamily} from '../permissions.mjs';
import {createAccountAccess} from '../account-access.mjs';
import {createManualEditions,editionDirectory} from '../manual-editions.mjs';

const source='hongguo',seriesId='7191234567890123456',season={source,seriesId};
const eid=n=>'7123456789000000'+String(n);
const detail=()=>({source,id:seriesId,builtin:true,finished:true,subscriptionComplete:true,title:'合成短剧第4季',
  totalEpisodes:197,episodes:Array.from({length:197},(_,k)=>({id:eid(k+1),name:'第 '+(k+1)+' 集'}))});
const authority=Object.assign(()=>true,{download:()=>true});
const samples=new Map();
function clip(seconds){
  if(!samples.has(seconds))samples.set(seconds,execFileSync('ffmpeg',['-v','error','-f','lavfi','-i',
    'testsrc2=size=192x108:r=10:d='+seconds,'-f','lavfi','-i','sine=frequency=440:duration='+seconds,
    '-c:a','aac','-c:v','libx264','-threads','1','-preset','ultrafast','-movflags','frag_keyframe+empty_moov','-f','mp4','pipe:1']));
  return samples.get(seconds);
}
async function until(read){
  for(let i=0;i<1000;i++){
    const data=await read();
    if(data)return data;
    await sleep(15);
  }
  assert.fail('临时片库处理超时');
}
async function setup(t){
  const dataDir=await fs.mkdtemp(path.join(tmpdir(),'aikan-revision-'));
  const db=openDb(dataDir),calls=[],lookups=[];
  const ctx={db,dataDir,detail:detail(),calls,lookups,backups:0};
  const catalog={async detail(){return structuredClone(ctx.detail);}};
  const durations=new Map([[eid(168),5],[eid(171),4]]);
  const provider={async quality(id){
    lookups.push(id);
    if(ctx.suspend)await ctx.suspend.promise;
    if(ctx.block===id)throw Error('upstream');
    const d=durations.get(id)||1;
    return {duration:d,tiers:[{key:'108p',height:108,size:clip(d).length,codec:'h264'}]};
  },async stream(id){
    calls.push(id);
    const raw=clip(ctx.newData?(durations.get(id)||1):1);
    return {total:raw.length,codec:'h264',quality:'108p',chunk:async(a,b)=>raw.subarray(a,b+1)};
  }};
  t.after(async()=>{
    ctx.suspend?.resolve();ctx.server?.closeAllConnections();
    if(ctx.server)await new Promise(r=>ctx.server.close(r));
    ctx.offline?.stop();await ctx.downloads?.shutdown();db.close();
    await fs.rm(dataDir,{recursive:true,force:true});
  });
  const open=ctx.open=async()=>{
    ctx.offline?.stop();await ctx.downloads?.shutdown();
    const downloads=ctx.downloads=createDownloads({catalog,provider,dataDir,log(){}});
    await downloads.ready;
    ctx.offline=createOffline({db,dataDir,downloads,catalog,provider,canManage:true,
      mayRevise:(uid,s,id)=>!ctx.family||ctx.family.can(uid,'files')&&ctx.family.can(uid,'download')&&
        ctx.family.platform(uid,s)&&ctx.family.library.exclusive(uid,s,id),
      checkpoint:async()=>{
      ctx.backups++;return {pending:ctx.pending===true};
    }});
    await ctx.offline.cleanupsReady;
  };
  await open();
  const idle=ctx.idle=()=>until(()=>!ctx.downloads.list().tasks.some(t=>['running','queued','merging'].includes(t.status)));
  await ctx.downloads.create({source,id:seriesId,mode:'selection',episodeIds:[168,169,170,171].map(eid),quality:'best',merge:false});
  await idle();
  const [first]=ctx.downloads.offlineTasks();
  assert.equal(first.status,'done');
  ctx.original=path.join(first.dir,first.episodes[0].file);
  ctx.newData=true;calls.length=0;
  const call=ctx.call=(op,b={},valid=authority,uid=1)=>ctx.offline.action(uid,'version'+op,{...season,...b},null,null,valid);
  ctx.scan=async()=>{
    const {job}=await call('check');
    return until(async()=>{const r=await call('status',{job});if(r.error)assert.fail(r.error);return r.done&&r;});
  };
  ctx.listen=async()=>{
    const users=new UserStore(db);
    const sources={list:()=>({sources:[{id:source,name:'红果短剧'}]}),get:id=>id===source?{id:source}:null};
    const deps={dataDir,db,catalog,provider,downloads:ctx.downloads,sources,users,offline:ctx.offline};
    const access=createAccountAccess(deps);
    const family=ctx.family=createFamily({...deps,access});
    await family.library.ready;
    const server=ctx.server=createServer({...deps,access,family,token:'test-only',webDir:fileURLToPath(new URL('../../web/',import.meta.url))});
    await new Promise(r=>server.listen(0,'127.0.0.1',r));
    const base='http://127.0.0.1:'+server.address().port;
    const post=(route,b,token)=>fetch(base+'/api/'+route,{method:'POST',headers:{'content-type':'application/json',
      ...(token&&{'x-auth-token':token})},body:JSON.stringify(b)});
    const response=await post('auth/login',{username:'admin',password:'adminadmin'});
    assert.equal(response.status,200);
    const {token}=await response.json();
    const cookie=response.headers.get('set-cookie').split(';')[0];
    return {base,token,cookie,post,access};
  };
  return ctx;
}

test('整季核对只由用户触发，不传集号、不自动下载，勾选后原位替换，仅留一份并沿用播放路径',async t=>{
  const c=await setup(t),{call}=c;
  await c.offline.maintain();
  assert.deepEqual(c.lookups,[]);
  await assert.rejects(call('check',{ids:[eid(168)]}),/预选/);
  const result=await c.scan();
  assert.equal(result.checked,4);assert.equal(result.unchanged,2);
  assert.deepEqual(result.items.map(r=>[r.number,r.state]),[[168,'changed'],[171,'changed']]);
  assert.deepEqual(c.calls,[]);assert.equal(c.backups,0);
  const pick={refs:[result.items[0].ref],confirm:true};
  await assert.rejects(call('fetch',{...pick,confirm:false}),/确认/);
  await assert.rejects(call('fetch',{...pick,refs:[...pick.refs,...pick.refs]}),/确认/);
  await assert.rejects(call('fetch',pick,authority,2),/失效/);
  const url=async()=>(await c.downloads.localEpisodes(source,seriesId)).items.find(e=>e.id===eid(168))?.file;
  const orig=await url(),before=c.downloads.offlineTasks()[0];assert.ok(orig);
  assert.deepEqual(await fs.readFile(c.original),clip(1));
  await call('fetch',pick);await c.idle();
  assert.deepEqual(c.calls,[eid(168)]);
  await assert.rejects(call('fetch',pick),/失效/);
  const reopened=await call('check',{resume:true});
  assert.ok(reopened.readOnly&&reopened.items.every(i=>!i.ref));
  assert.equal(c.lookups.length,4);
  const checkOwner=async()=>{
    const tasks=c.downloads.offlineTasks();
    assert.equal(tasks.length,1);
    assert.equal(tasks[0].id,before.id);
    assert.deepEqual(tasks[0].episodes.map(e=>[e.file,e.number,e.epId]),before.episodes.map(e=>[e.file,e.number,e.epId]));
    assert.equal(await url(),orig);
    for(const e of tasks[0].episodes){
      assert.ok(!e.retainedFile&&!e.superseded);
      assert.deepEqual(await fs.readFile(path.join(before.dir,e.file)),clip(e.number===168?5:1));
    }
    assert.equal((await fs.readdir(before.dir)).filter(f=>/\.(mp4|part)$/.test(f)).length,4);
  };
  await checkOwner();await c.open();await checkOwner();
  const repeat=await c.scan();
  assert.deepEqual(repeat.items.map(i=>i.number),[171]);
  assert.deepEqual(c.calls,[eid(168)]);
  assert.equal(c.db.prepare('SELECT count(*) n FROM subscriptions').get().n,0);
  assert.equal(c.backups,1);
});
test('权限与文件变化、未核实目录、后台检查失败和中途取消均不写入',async t=>{
  const c=await setup(t),{call}=c;
  for(const valid of [()=>false,Object.assign(()=>true,{download:()=>false}),Object.assign(()=>true,{download:()=>true,localExclusive:()=>false})])
    await assert.rejects(call('check',{},valid),{code:'PROTECTED'});
  c.suspend=Promise.withResolvers();
  const start=await call('check');await until(()=>c.lookups.length);
  assert.equal((await call('check')).job,start.job);
  await assert.rejects(call('status',{job:start.job},authority,2),/失效/);
  await call('cancel',{job:start.job});c.suspend.resolve();c.suspend=null;
  await until(()=>!c.offline.busy());
  await assert.rejects(call('status',{job:start.job}),/失效/);
  c.detail.episodes[167].id='9000000000000000';c.block=eid(169);
  const result=await c.scan();
  assert.equal(result.items.filter(i=>i.state==='blocked'&&!i.ref).length,2);
  const one=result.items.find(i=>i.number===171);
  c.pending=true;
  await assert.rejects(call('fetch',{refs:[one.ref],confirm:true}),/检查点/);
  c.pending=false;
  const original=c.downloads.offlineTasks()[0];
  const file=path.join(original.dir,original.episodes.find(e=>e.number===171).file);
  await fs.appendFile(file,'changed');
  await assert.rejects(call('fetch',{refs:[one.ref],confirm:true}),/变化|失效/);
  assert.deepEqual(c.calls,[]);
});
test('实际网页接口校验登录、归属、用户确认和最新分集 ID，播放地址不变',async t=>{
  const c=await setup(t);
  const {base,token,cookie,post,access}=await c.listen();
  const action=async(k,b={})=>{
    const r=await post('offline/version'+k,{...season,...b},token);
    const d=await r.json();assert.equal(r.status,200,JSON.stringify(d));return d;
  };
  assert.equal((await post('offline/versioncheck',season)).status,401);
  async function checked(params){
    const {job}=await action('check',params);
    return until(async()=>{const s=await action('status',{job});return s.done&&s.items[0];});
  }
  const item=await checked({resume:true});
  const reopened=await action('check',{resume:true});
  assert.equal(reopened.items[0].ref,item.ref);
  assert.equal(c.lookups.length,4);
  const path=(await c.downloads.localEpisodes(source,seriesId)).items.find(e=>e.id===item.epId).file;
  const admin=access.auth(token);
  access.change(admin,{revision:access.revision(),action:'create',username:'member2',password:'member-test',role:'member',platforms:[source],grants:['download','files']});
  const other=access.login('member2','member-test').token;
  const pick={...season,refs:[item.ref],confirm:true};
  const request=(body,auth=token)=>post('offline/versionfetch',body,auth);
  assert.ok([400,403].includes((await request(pick,other)).status));
  assert.equal((await request({...pick,confirm:false})).status,400);
  c.detail.episodes[167].id='9000000000000001';
  assert.ok([400,403,409].includes((await request(pick)).status));
  assert.deepEqual(c.calls,[]);
  c.detail=detail();
  assert.ok([400,403,409].includes((await request(pick)).status),'原目录恢复后旧授权不能重新生效');
  const fresh=await checked({refresh:true});
  assert.notEqual(fresh.ref,item.ref);
  await action('fetch',{...pick,refs:[fresh.ref]});await c.idle();
  const response=await fetch(base+path,{headers:{cookie,Range:'bytes=0-100'}});
  assert.equal(response.status,206);
  assert.equal(response.headers.get('content-range'),'bytes 0-100/'+clip(5).length);
  assert.deepEqual(await fs.readFile(c.original),clip(5));
});
test('明确分集身份，编号重复或只有列表位置均不能作为证据',async()=>{
  const d=detail(),read=()=>editionDirectory({detail:async()=>d},source,seriesId);
  assert.equal((await read()).size,197);
  d.episodes[0].name='试播';
  await assert.rejects(read(),/唯一/);
  d.episodes[0].name='第 2 集';
  await assert.rejects(read(),/唯一/);
});

// 可控时钟和可变本地文件身份。所有断言检查真实请求次数，不通过等待 15 分钟来验证超时。
function memory(){
  let now=1700000000000;
  const ctx={lookups:0,directories:0,submissions:0,local:'one',changed:true};
  const rows=[168,169].map(number=>({...season,number,key:'key-'+number,season:4,primary:true,
    epId:eid(number),file:'e'+number,owner:'one',trusted:true,info:{duration:10,bytes:500,width:1080,height:1920}}));
  ctx.rows=rows;
  const api=createManualEditions({
    now:()=>now,inventory:()=>rows,active:()=>false,protectedSeason:()=>false,checking:()=>false,
    permits:()=>!ctx.revoked,permitted:()=>true,backup:async()=>{},
    downloads:{shelfTasks:()=>[season],replaceEpisodes:async req=>{await req.review();ctx.submissions++;}},
    physical:async(_,r)=>({links:1,signature:'stable',identity:r.number===169?ctx.local:'file'}),
    catalog:{async detail(){ctx.directories++;return detail();}},
    provider:{async quality(id){
      ctx.lookups++;
      if(ctx.hold)await ctx.hold.promise;
      return {duration:id===eid(168)&&ctx.changed?37:10,tiers:[{height:1080,size:500}]};
    }}
  });
  ctx.go=async(op,body={},uid=7,adult=false)=>api.action('version'+op,{uid,adult,valid:authority},{...season,...body});
  ctx.open=(uid=7,adult=false)=>ctx.go('check',{resume:true},uid,adult);
  ctx.completed=async(uid=7,adult=false)=>{
    const start=await ctx.open(uid,adult);
    if(start.done)return start;
    return until(async()=>{const done=await ctx.go('status',{job:start.job},uid,adult);return done.done&&done;});
  };
  ctx.advance=n=>{now+=n;};
  ctx.stop=()=>api.stop();
  return ctx;
}
test('关闭后仍在检查或已完成时恢复同一任务，跨账号和成人显示范围严格隔离',async()=>{
  const c=memory();
  c.hold=Promise.withResolvers();
  const first=await c.open();
  await until(()=>c.lookups===1);
  assert.equal((await c.open()).job,first.job);
  await assert.rejects(c.open(8),{code:'BUSY'});
  await assert.rejects(c.open(7,true),{code:'BUSY'});
  c.hold.resolve();
  const completed=await c.completed();
  assert.equal(first.job,completed.job);
  assert.equal(completed.completedAt,1700000000000);
  const pick={refs:[completed.items[0].ref],confirm:true};
  assert.deepEqual(await c.open(),completed);
  assert.equal(c.directories,1);assert.equal(c.lookups,2);
  const other=await c.completed(8),adult=await c.completed(7,true);
  assert.notEqual(other.job,completed.job);
  assert.notEqual(adult.job,completed.job);
  assert.equal((await c.open()).job,first.job);
  assert.equal(c.lookups,6);
  await assert.rejects(c.go('fetch',pick,8),/失效/);
  await assert.rejects(c.go('fetch',pick,7,true),/失效/);
  const refresh=await c.go('check',{refresh:true});
  assert.notEqual(refresh.job,first.job);
  await assert.rejects(c.go('status',{job:first.job}),/失效/);
  await assert.rejects(c.go('fetch',pick),/失效/);
  assert.equal((await c.completed()).job,refresh.job);
  assert.equal(c.lookups,8);
  assert.equal((await c.open(8)).job,other.job);
  assert.equal(c.submissions,0);
});
test('无差异也能直接取回，旧客户端仍可重新发起；重启不会把上次任务当成授权',async()=>{
  const c=memory();c.changed=false;
  const a=await c.completed();
  assert.deepEqual(a.items,[]);assert.equal(a.unchanged,2);
  assert.equal((await c.open()).job,a.job);
  c.advance(1500000);
  assert.equal((await c.open()).job,a.job);
  assert.equal(c.lookups,2);
  const oldClient=await c.go('check');
  assert.notEqual(oldClient.job,a.job);
  assert.equal((await c.completed()).job,oldClient.job);
  assert.equal(c.lookups,4);
  c.stop();
  await assert.rejects(c.go('status',{job:oldClient.job}),/失效/);
  assert.equal(c.lookups,4);
});
test('15 分钟后只保留可读对比，24 小时后只提示过期，不自动重扫或延长确认',async()=>{
  const c=memory(),a=await c.completed(),pick={refs:[a.items[0].ref],confirm:true};
  c.advance(899999);
  assert.equal((await c.open()).confirmRemainingMs,1);
  c.advance(1);
  const stale=await c.open();
  assert.match(stale.readOnly,/过期/);
  assert.equal(stale.confirmRemainingMs,0);
  assert.ok(stale.items[0].remote&&!stale.items[0].ref);
  assert.equal(stale.completedAt,a.completedAt);
  await assert.rejects(c.go('fetch',pick),/失效/);
  c.advance(86400000-900000);
  const expired=await c.open();
  assert.match(expired.error,/重新检查/);assert.deepEqual(expired.items,[]);
  assert.equal(c.lookups,2);assert.equal(c.directories,1);
  assert.equal(c.submissions,0);
});
test('无差异集的物理文件、集表、授权变动或取消均使旧引用永久失效',async()=>{
  for(const cause of ['local','roster','revoked','cancel']){
    const c=memory(),a=await c.completed(),pick={refs:[a.items[0].ref],confirm:true};
    if(cause==='cancel')await c.go('cancel',{job:a.job});
    else if(cause==='revoked'){
      c.revoked=true;await assert.rejects(c.open(),{code:'PROTECTED'});c.revoked=false;
    }else{
      if(cause==='local')c.local='other';else c.rows[1].key='replaced';
      const stale=await c.open();assert.ok(stale.readOnly&&!stale.items[0].ref);
      c.local='one';c.rows[1].key='key-169';
    }
    await assert.rejects(c.go('fetch',pick),/失效/);
    assert.equal(c.submissions,0);assert.equal(c.lookups,2);
  }
});
