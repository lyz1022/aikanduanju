// A12/R10 · node server/tests/library-traffic.mjs --smoke|40000|100000 idle|dual|slow
// node --test server/tests/library-traffic.mjs 另测真实入队、重启和历史读取并发。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {request} from 'node:http';
import {gunzipSync} from 'node:zlib';
import {spawnSync} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {setTimeout as wait} from 'node:timers/promises';
import {manifest,seedLibrary,stats,routes,check} from './library-scale.mjs';

const script=fileURLToPath(import.meta.url);
const [mode,scenario]=process.argv.slice(2);
const invoked=process.argv[1]&&path.resolve(process.argv[1])===script;
export {syntheticLoad,catalogDetail};
if(invoked&&!mode){
  const {default:test}=await import('node:test');
  test('A12.1 环回 HTTP 失败和不足样本不可报达标，计入最慢响应',()=>{
    const rows=Array.from({length:100},(_,i)=>({ms:i+1,responseBytes:42,jsonBytes:123}));
    assert.equal(summary(rows,100).ms.max,100);
    assert.equal(summary(rows,100).ms.p95,95);
    assert.throws(()=>summary(rows.slice(1),100));
    assert.throws(()=>summary([...rows.slice(1),{error:'timeout'}],100));
  });
  test('A12.3 保留各轮超标项，失败和冒烟样本不得报达标',()=>{
    const rounds=ms=>[100,ms,300].map(p95=>({summary:{shelf:{ms:{p95,samples:100}},
      tasks:{ms:{p95:400,samples:100}},subscriptions:{ms:{p95:400,samples:100}}}}));
    const result=grade(40000,rounds(501),[]);
    assert.equal(result.targetsMet,false);
    assert.deepEqual(result.overTarget,[{round:2,name:'shelf',p95:501,target:500}]);
    assert.equal(grade(1400,rounds(0),[]).targetsMet,null);
    assert.equal(grade(100000,rounds(501),['timeout']).targetsMet,false);
    assert.equal(grade(100000,rounds(501).slice(1),[]).targetsMet,false);
    assert.equal(grade(100000,rounds(501),[]).targetsMet,true);
  });
  test('A12.2 原始清单、队列和完成状态独立校验，重复、丢失和调序均应阻断',()=>{
    const tasks=['a','b','c','d'].map(id=>({id,status:'done',episodes:[{epId:id,status:'done'}]}));
    const info={tasks:2,manifest:manifest(tasks.slice(0,2))};
    const verify=rows=>verifyManifest(rows,info,['c','d']);
    verify(tasks);
    assert.throws(()=>verify([tasks[1],tasks[0],...tasks.slice(2)]));
    assert.throws(()=>verify(tasks.slice(1)));
    assert.throws(()=>verify([...tasks.slice(0,3),tasks[2]]));
    tasks[1].episodes[0].status='failed';
    assert.throws(()=>verify(tasks));
  });
  test('A12.2 等待队列重启后并发入队、取流和读取历史，再次重启后内容和顺序一致',t=>{
    const evidence=isolated(1400,'recovery');
    assert.equal(evidence.access.login,'HTTP');
    assert.equal(evidence.access.legacyStatus,401);
    assert.equal(evidence.access.memberStatus,403);
    assert.equal(evidence.access.postChecked,true);
    assert.equal(evidence.replayed,0);
    t.diagnostic(JSON.stringify(evidence));
  });
}

const now=()=>performance.now();
const rounded=n=>Number(n.toFixed(3));
const state='downloads/tasks.json';
const names=Object.keys(routes);
const token='traffic-'+randomUUID();
const chunkSize=4*1024*1024;
const streamBytes=2*1024**3;

function summary(rows,count){
  assert.ok(rows.every(row=>!row.error));
  const fields=['ms','responseBytes','jsonBytes'];
  return Object.fromEntries(fields.map(key=>[key,stats(rows.map(r=>r[key]),count)]));
}

function grade(size,rounds,failures){
  const targetsMs=size===1400?null:size===40000?{shelf:500,tasks:400,subscriptions:400}:
    {shelf:900,tasks:700,subscriptions:700};
  const overTarget=[];
  let complete=rounds.length===3;
  for(const [index,round] of rounds.entries())for(const [name,target] of Object.entries(targetsMs||{})){
    const ms=round.summary[name]?.ms;
    if(!Number.isFinite(ms?.p95)||!(ms.samples>=100))complete=false;
    if(ms?.p95>target)overTarget.push({round:index+1,name,p95:ms.p95,target});
  }
  return {targetsMs,overTarget,targetsMet:targetsMs?complete&&!failures.length&&!overTarget.length:null};
}

function verifyManifest(tasks,info,added){
  assert.equal(manifest(tasks.slice(0,info.tasks)),info.manifest,'原任务顺序、分集或完成状态变化');
  assert.deepEqual(tasks.slice(info.tasks).map(t=>t.id),added,'任务重复、丢失或顺序变化');
  assert.equal(new Set(tasks.map(t=>t.id)).size,tasks.length);
}

function verifyPlaceholders(tasks,info){
  const retries=tasks.slice(0,info.tasks).filter(t=>t.status==='failed');
  assert.equal(retries.length,info.retries);
  for(const t of retries)assert.equal(fs.readFileSync(path.join(t.dir,'1.mp4'),'utf8'),'dummy');
}

// 使用真正的 TCP 连接。计时从发送请求前到收到最后一个响应字节，解压、解析和断言计入资源。
function client(port,identity){
  return async function http(route,body,expected=body?201:200){
    const auth=!identity?{}:expected===401?{authorization:'Bearer '+token}:{'x-auth-token':expected===403?identity.limited:identity.owner};
    const headers={...auth,'accept-encoding':'gzip','content-type':'application/json'};
    const start=now();
    const result=await new Promise((resolve,reject)=>{
      const req=request({host:'127.0.0.1',port,path:route,method:body?'POST':'GET',headers,
        signal:AbortSignal.timeout(30000)},res=>{
        const chunks=[];
        res.on('error',reject);
        res.on('data',chunk=>chunks.push(chunk));
        res.on('end',()=>resolve({ms:now()-start,buffer:Buffer.concat(chunks),
          encoding:res.headers['content-encoding']||'identity',status:res.statusCode}));
      });
      req.on('error',reject);
      req.end(body?JSON.stringify(body):undefined);
    });
    const {status,buffer,ms,encoding}=result;
    assert.equal(status,expected,'HTTP '+status+' '+route);
    const json=encoding==='gzip'?gunzipSync(buffer):buffer;
    return {data:JSON.parse(json),metrics:{ms:rounded(ms),status,encoding,responseBytes:buffer.length,jsonBytes:json.length}};
  };
}

function history(name,data,info){
  if(name==='subscriptions'||name==='delta')return check(name,data,info);
  const key=name==='shelf'?'items':'tasks';
  const rows=data[key].filter(t=>t.source==='hongguo');
  check(name,{...data,[key]:rows},info);
  return data[key].filter(t=>t.source!=='hongguo');
}

function series(id){
  return {source:id==='load2'?'traffic-b':'traffic-a',id,merge:false};
}
function catalogDetail(source,id){
  assert.deepEqual({source,id,merge:false},series(id));
  return {source,id,title:'环回'+id,builtin:true,episodes:[{id,name:'第 1 集'}]};
}
async function enqueue(http,id){
  return (await http('/api/downloads',series(id))).data;
}

function freeBox(size,id){
  const bytes=Buffer.alloc(size);
  bytes.writeUInt32BE(size);
  bytes.write('free',4);
  bytes.write(id,8);
  return bytes;
}
async function until(fn){
  const start=now();
  while(!fn()){
    assert.ok(now()-start<30000,'等待本机队列超时');
    await wait(10);
  }
}

// 只给本进程独占的新测试库计数。快照成功原子替换后计入，分块按文件句柄实际报告写入的字节计入。
function trackWrites(dataDir){
  const file=path.join(dataDir,state),{open,rename}=fsp;
  let snapshots=0,snapshotBytes=0;
  const streams={};
  fsp.rename=async(from,to)=>{
    const bytes=to===file?fs.statSync(from).size:0;
    await rename(from,to);
    if(to===file){snapshots++;snapshotBytes+=bytes;}
  };
  fsp.open=async(name,...args)=>{
    if(args[0]==='w'&&typeof name==='string'&&name.startsWith(dataDir+path.sep)&&name.endsWith('.part')){
      const id=path.basename(name).match(/\.(dl-[a-z0-9]+-[a-f0-9]{6})\./)?.[1];
      assert.ok(id&&!Object.hasOwn(streams,id),'未知或重复打开下载分片');
      const handle=await open(name,...args);
      streams[id]=0;
      const write=handle.write.bind(handle);
      handle.write=async(...args)=>{
        const result=await write(...args);
        streams[id]+=result.bytesWritten;
        return result;
      };
      return handle;
    }
    return open(name,...args);
  };
  const read=()=>({snapshots,snapshotBytes,...streams});
  return {read,restore(){fsp.open=open;fsp.rename=rename;}};
}

function writesSince(before,after){
  const {snapshotBytes,snapshots,...streamBytesByTask}=Object.fromEntries(
    Object.entries(after).map(([k,n])=>[k,n-(before[k]??0)]));
  const partBytes=Object.values(streamBytesByTask).reduce((n,v)=>n+v,0);
  return {snapshots,snapshotBytes,partBytes,streamBytesByTask,totalBytes:snapshotBytes+partBytes};
}

function resources(writes){
  const before=writes.read(),start=now(),cpu=process.cpuUsage();
  let last=start,usage=cpu,peakCores=0,rssPeakBytes=0,rssIntegral=0,samples=0;
  const sample=()=>{
    const time=now(),delta=time-last,used=process.cpuUsage(),rss=process.memoryUsage.rss();
    const cores=(used.user-usage.user+used.system-usage.system)/(1000*delta);
    if(delta>=50||!samples)peakCores=Math.max(peakCores,cores);
    rssPeakBytes=Math.max(rssPeakBytes,rss);
    rssIntegral+=rss*delta;
    last=time;usage=used;samples++;
  };
  const timer=setInterval(sample,200);
  return ()=>{
    clearInterval(timer);
    sample();
    const ms=last-start,cpuMs=(usage.user-cpu.user+usage.system-cpu.system)/1000;
    return {elapsedMs:rounded(ms),cpuMs:rounded(cpuMs),avgCores:rounded(cpuMs/ms),
      peakCores:rounded(peakCores),rssAvgBytes:Math.round(rssIntegral/ms),rssPeakBytes,
      resourceSamples:samples,writes:writesSince(before,writes.read())};
  };
}

function syntheticLoad(mode,smoke){
  const periods=mode==='idle'?{}:{load1:3000,load2:mode==='slow'?12000:3000};
  if(smoke)for(const id of Object.keys(periods))periods[id]/=100;
  const calls=[],abort=new AbortController();
  const provider={stream(id){
    calls.push(id);
    assert.ok(periods[id]&&calls.indexOf(id)===calls.length-1,'重复取流或非测试任务');
    const box=freeBox(chunkSize,id);
    let offset=0;
    return {codec:'h264',quality:'1080p',total:streamBytes,async chunk(start,end){
      assert.equal(start,offset,'重复或错序的分块');
      assert.equal(end-start+1,chunkSize);
      if(start)await wait(periods[id],null,{signal:abort.signal});
      offset=end+1;
      return box;
    }};
  }};
  return {provider,calls,periods,stop:()=>abort.abort()};
}

async function measure({http,downloads,info,smoke,added,writes}){
  const warmups=smoke?1:10,each=smoke?2:100,rounds=[],failures=[];
  let revision;
  async function batch(round,count){
    const raw=Object.fromEntries(names.map(name=>[name,[]]));
    for(let i=0;i<count;i++)for(const name of names){
      const start=now();
      let metrics;
      try{
        if(name==='delta')assert.ok(revision);
        const response=await http(routes[name]+(name==='delta'?revision:''));
        const data=response.data;
        metrics=response.metrics;
        if(name==='delta'&&data.unchanged){
          assert.equal(data.revision,revision);
          history(name,data,info);
        }else{
          const rows=history(name==='delta'?'tasks':name,data,info);
          if(rows){
            assert.deepEqual(rows.map(t=>t.seriesId).sort(),added.map(t=>t.seriesId).sort());
            assert.ok(rows.every(t=>name==='shelf'?t.active&&t.ready===0:t.status==='running'));
            if(name==='tasks'||name==='delta'){
              assert.ok(rows.every(t=>t.summary&&!t.episodes.length&&t.progress.done===0));
              if(name==='delta')assert.notEqual(data.revision,revision);
              revision=data.revision;
            }
          }
        }
        if(name==='delta')metrics.unchanged=data.unchanged===true;
        assert.equal(downloads.active(),added.length);
      }catch(e){
        const error=e.message.slice(0,500);
        metrics={...metrics,error,elapsedMs:rounded(now()-start)};
        failures.push({round,index:i,name,error});
        console.error('请求失败',round,i,name,error);
      }
      raw[name].push(metrics);
    }
    return raw;
  }
  const warmupRaw=await batch(0,warmups);
  for(let round=1;round<=(smoke?1:3);round++){
    const stop=resources(writes);
    const raw=await batch(round,each);
    const costs=stop();
    const result={};
    for(const [name,rows] of Object.entries(raw)){
      result[name]=rows.some(r=>r.error)?null:summary(rows,each);
    }
    rounds.push({summary:result,raw,...costs});
    console.error('完成第 '+round+' 轮',names.map(k=>[k,result[k]?.ms.p95]),costs.writes);
  }
  return {warmups,warmupRaw,each,rounds,failures,...grade(info.unique,rounds,failures)};
}

async function traffic(ctx,load){
  const {info,downloads,http,writes,smoke}=ctx;
  const added=[];
  verifyManifest(downloads.shelfTasks(),info,[]);
  const initial=writes.read();
  let hot;
  try{
    for(const id of Object.keys(load.periods))added.push(await enqueue(http,id));
    downloads.startQueue();
    await until(()=>added.every(t=>downloads.get(t.id).progress.bytes>0));
    assert.deepEqual(load.calls.toSorted(),Object.keys(load.periods));
    hot=await measure({...ctx,added});
    assert.equal(downloads.active(),added.length);
    verifyManifest(downloads.shelfTasks(),info,added.map(t=>t.id));
  }finally{
    await Promise.all(added.map(t=>downloads.cancel(t.id)));
    load.stop();
    await downloads.shutdown();
  }
  const saved=JSON.parse(fs.readFileSync(state,'utf8'));
  verifyManifest(saved.tasks,info,added.map(t=>t.id));
  verifyPlaceholders(saved.tasks,info);
  assert.deepEqual(saved.queue,[]);
  assert.deepEqual(load.calls.toSorted(),Object.keys(load.periods));
  const totals=writesSince({},writes.read());
  for(const t of added){
    assert.equal(downloads.get(t.id).status,'canceled');
    assert.equal(saved.tasks.find(row=>row.id===t.id).status,'canceled');
    assert.deepEqual(fs.readdirSync(t.dir),[],'临时文件或未完成媒体未清理');
    const bytes=totals.streamBytesByTask[t.id];
    assert.ok(bytes>0&&bytes<streamBytes);
    if(!smoke)assert.ok(hot.rounds.some(r=>r.writes.streamBytesByTask[t.id]>0),'计时期间下载未写入分片');
  }
  return {hot,load:{tasks:added.map(({id,source,seriesId})=>({id,source,seriesId})),
    calls:load.calls,periodsMs:load.periods,chunkSize,streamBytes,canceled:added.length,
    published:0,manifestOK:true},startupWrites:writesSince({},initial),writes:totals,failures:hot.failures.length};
}

async function worker(){
  const {phase,key,size,info,mode,previous}=JSON.parse(fs.readFileSync(0,'utf8'));
  const dataDir=process.cwd(),smoke=size===1400;
  assert.match(path.basename(dataDir),/^aikan-traffic-[A-Za-z0-9]{6}$/);
  assert.equal(fs.realpathSync(os.tmpdir()),path.dirname(dataDir));
  assert.match(key,/^[a-f0-9-]{36}$/);
  assert.equal(fs.readFileSync('.isolated','utf8'),key);
  if(phase==='seed'){
    fs.mkdirSync('downloads');fs.mkdirSync('shorts');
    fs.writeFileSync('downloads/settings.json',JSON.stringify({subdir:'shorts',
      library:{poster:false,fanart:false,nfo:false}}),{flag:'wx'});
  }
  const [{openDb},{createDownloads},{createServer},{accountDependencies,loginLab,stampLab}]=
    await Promise.all([import('../db.mjs'),import('../downloads.mjs'),import('../http.mjs'),import('./scale-accounts.mjs')]);
  const writes=trackWrites(dataDir);
  const load=mode==='recovery'?recoveryLoad():syntheticLoad(mode,smoke);
  const db=openDb(dataDir),catalog={detail:catalogDetail},provider=load.provider;
  const sources=new Map(['hongguo','traffic-a','traffic-b'].map(id=>[id,{id,builtin:true}]));
  const saveErrors=[];
  function log(line){
    if(line.includes('downloads_save_failed'))saveErrors.push(line);
    console.error(line);
  }
  const downloads=createDownloads({dataDir,catalog,provider,migrationMode:'v2',deferQueueStart:true,
    concurrency:mode==='recovery'?1:2,log,spawn(){throw Error('禁用外部媒体处理');}});
  const opts=accountDependencies({db,downloads,dataDir,catalog,provider,sources},key,phase);
  const {recommend,subscriptions,offline}=opts;
  const server=phase==='seed'?null:createServer({...opts,token,webDir:dataDir});
  try{
    await downloads.ready;
    assert.deepEqual(downloads.migrationStatus(),{pending:0,frozen:false});
    if(phase==='seed')return seedLibrary(db,dataDir,size);
    await new Promise((resolve,reject)=>server.once('error',reject).listen(0,'127.0.0.1',resolve));
    const signIn=client(server.address().port,null);
    const identity=await loginLab(opts,info,true,async body=>(await signIn('/api/auth/login',body,200)).data);
    const http=client(server.address().port,identity);
    assert.equal((await http('/api/auth/me')).data.primary,true);
    for(const path of Object.values(routes)){
      await http(path,undefined,401);
      await http(path,undefined,403);
    }
    await http('/api/downloads',series('load1'),401);
    await http('/api/downloads',series('load1'),403);
    assert.deepEqual(load.calls,[]);
    const result=mode==='recovery'?await recover({phase,previous,http,downloads,info,load}):
      await traffic({http,downloads,info,writes,smoke},load);
    assert.deepEqual(saveErrors,[],'任务快照写入失败');
    return {...result,access:{...stampLab(),login:'HTTP',legacyStatus:401,memberStatus:403,postChecked:true}};
  }finally{
    server?.close();server?.closeAllConnections();
    recommend?.stop();subscriptions.stop();offline.stop();db.close();writes.restore();
  }
}

function environment(temp){
  const disk=fs.statfsSync(temp);
  const sha=file=>createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  const cgroup=key=>fs.existsSync('/sys/fs/cgroup/'+key)?fs.readFileSync('/sys/fs/cgroup/'+key,'utf8').trim():null;
  return {app:JSON.parse(fs.readFileSync(new URL('../package.json',import.meta.url),'utf8')).version,
    scriptSHA256:sha(script),fixtureSHA256:sha(new URL('./library-scale.mjs',import.meta.url)),
    node:process.version,os:os.type(),release:os.release(),arch:os.arch(),cpu:os.cpus()[0].model,
    cores:os.availableParallelism(),cpuQuota:cgroup('cpu.max'),memoryBytes:os.totalmem(),memoryLimit:cgroup('memory.max'),
    diskType:disk.type,freeBytes:disk.bavail*disk.bsize,cache:'未清空系统文件缓存',
    scope:'同进程环回 HTTP/1.1 串行读取至接收完响应体，30 秒超时。进程 CPU 和 RSS 约每 200 ms 采样，含客户端解压与断言。写盘仅统计成功替换的任务快照和媒体分块的逻辑字节。',
    unmeasured:'外部网络、浏览器、NAS、核显和解码、文件系统物理写放大。下载负载仅限临时分片，未发布、未计为下载成功。'};
}

// 造数和测量分进程，独立堆，只有临时目录内的任务快照和 SQLite 会跨重启保留。
function isolated(size,mode){
  const temp=fs.mkdtempSync(path.join(os.tmpdir(),'aikan-traffic-')),key=randomUUID();
  let info;
  function run(phase,previous){
    const result=spawnSync(process.execPath,['--disable-warning=ExperimentalWarning',script,'--worker'],{
      cwd:temp,env:{TMPDIR:os.tmpdir(),TZ:'UTC'},timeout:phase==='hot'?1500000:65000,
      input:JSON.stringify({phase,key,size,info,mode,previous}),encoding:'utf8',
      maxBuffer:8*1024*1024,stdio:['pipe','pipe','inherit']});
    if(result.error)throw result.error;
    assert.equal(result.status,0,phase+' 子进程退出 '+(result.signal||result.status));
    return JSON.parse(result.stdout);
  }
  try{
    fs.writeFileSync(path.join(temp,'.isolated'),key,{flag:'wx'});
    info=run('seed');
    info.dbBytes=fs.statSync(path.join(temp,'hongguo.db')).size;
    if(mode==='recovery')return run('verify',run('drain',run('queue')));
    const env=environment(temp);
    return {at:new Date().toISOString(),scenario:mode,smoke:size===1400,env,info,routes,...run('hot')};
  }finally{
    fs.rmSync(temp,{recursive:true,force:true,maxRetries:3});
  }
}

if(invoked&&mode==='--worker'){
  console.log=console.error;
  process.stdout.write(JSON.stringify(await worker()));
}else if(invoked&&mode){
  assert.ok(['--smoke','40000','100000'].includes(mode)&&['idle','dual','slow'].includes(scenario),
    '用法 node server/tests/library-traffic.mjs --smoke|40000|100000 idle|dual|slow');
  const result=isolated(mode==='--smoke'?1400:Number(mode),scenario);
  console.log(JSON.stringify(result,null,2));
  if(result.failures)process.exitCode=1;
}

// 小库单独验证实际发布和队列恢复。首个分块由读取方放行，避免依赖机器速度猜测重叠窗口。
// 用不同内容的 32 字节 free box 对账文件；只验证队列、写入和发布，不能用作可解码播放样本。
function recoveryLoad(){
  const gate=Promise.withResolvers(),calls=[];
  const provider={stream(id){
    calls.push(id);
    return {codec:'h264',quality:'1080p',total:32,async chunk(){
      await gate.promise;
      return freeBox(32,id);
    }};
  }};
  return {provider,calls,release:gate.resolve};
}

async function recover({phase,previous,http,downloads,info,load}){
  const read=async name=>history(name,(await http(routes[name])).data,info);
  const saved=()=>JSON.parse(fs.readFileSync(state,'utf8'));
  const ids=previous?.ids??[];
  verifyManifest(downloads.shelfTasks(),info,ids);
  if(phase==='queue'){
    const [a,duplicate]=await Promise.all([enqueue(http,'first'),enqueue(http,'first')]);
    assert.equal(a.id,duplicate.id);
    const b=await enqueue(http,'second'),c=await enqueue(http,'third');
    await downloads.move(c.id,{direction:'position',targetId:b.id});
    ids.push(a.id,b.id,c.id);
    const order=[a.id,c.id,b.id];
    await downloads.shutdown();
    assert.deepEqual(saved().queue,order);
    verifyManifest(saved().tasks,info,ids);
    assert.deepEqual(load.calls,[]);
    return {order,ids};
  }
  if(phase==='drain'){
    const {order}=previous;
    assert.deepEqual(saved().queue,order);
    assert.deepEqual(order.map(id=>downloads.get(id).queuePosition),[1,2,3]);
    downloads.startQueue();
    try{
      await until(()=>load.calls.length>0);
      const [a,b,d,shelf,tasks]=await Promise.all([enqueue(http,'first'),enqueue(http,'second'),
        enqueue(http,'fourth'),read('shelf'),read('tasks')]);
      assert.equal(a.id,ids[0]);
      assert.equal(b.id,ids[1]);
      assert.ok(shelf.some(t=>t.seriesId==='first'&&t.active&&t.ready===0));
      assert.ok(tasks.some(t=>t.id===a.id&&t.status==='running'&&t.progress.done===0));
      assert.deepEqual(load.calls,['first']);
      ids.push(d.id);
      assert.deepEqual(saved().queue,[...order.slice(1),d.id]);
    }finally{load.release();}
    await until(()=>!downloads.active()&&ids.every(id=>downloads.get(id).status!=='queued'));
    assert.deepEqual(ids.map(id=>downloads.get(id).status),ids.map(()=>'done'));
    await downloads.shutdown();
    assert.deepEqual(load.calls,['first','third','second','fourth']);
    const result=saved();
    assert.deepEqual(result.queue,[]);
    verifyManifest(result.tasks,info,ids);
    return {ids,calls:load.calls,completedManifest:manifest(result.tasks)};
  }
  assert.equal(phase,'verify');
  downloads.startQueue();
  const shelf=await read('shelf'),tasks=await read('tasks');
  assert.equal(shelf.length,ids.length);
  assert.ok(shelf.every(t=>t.ready===1&&!t.active));
  assert.equal(tasks.length,ids.length);
  assert.ok(tasks.every(t=>t.status==='done'&&t.progress.done===1));
  await downloads.shutdown();
  assert.deepEqual(load.calls,[],'已完成任务不得重新取流');
  const result=saved();
  assert.deepEqual(result.queue,[]);
  verifyManifest(result.tasks,info,ids);
  verifyPlaceholders(result.tasks,info);
  assert.equal(manifest(result.tasks),previous.completedManifest);
  for(const t of result.tasks.slice(info.tasks)){
    assert.equal(t.episodes.length,1);
    const [ep]=t.episodes;
    assert.equal(ep.status,'done');
    assert.equal(ep.epId,t.seriesId);
    assert.deepEqual(fs.readFileSync(path.join(t.dir,ep.file)),freeBox(32,t.seriesId));
    assert.deepEqual(fs.readdirSync(t.dir).filter(f=>f.endsWith('.mp4')||f.endsWith('.part')),[ep.file]);
  }
  return {unique:info.unique,originalManifest:info.manifest,completedManifest:previous.completedManifest,
    restarts:2,providerOrder:previous.calls,verifiedFiles:ids.length,replayed:load.calls.length};
}
