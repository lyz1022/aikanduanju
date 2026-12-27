// A12 · 只在新建测试库运行。node --test server/tests/library-scale.mjs
// node server/tests/library-scale.mjs --smoke [--cycles] | 40000 | 100000（标准输出为 JSON）
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {gunzipSync} from 'node:zlib';
import {ServerResponse} from 'node:http';

const seed=240, stamp=Date.UTC(2025,0,1), source='hongguo';
const first='dl-base-000000';
const script=fileURLToPath(import.meta.url);
const mode=process.argv[2];
const cli=process.argv[1]&&path.resolve(process.argv[1])===script;
export {fixture,seedLibrary,manifest,stats,routes,check};

if(cli&&!mode){
  const {default:test}=await import('node:test');
  test('A12.1 固定种子，长季、明确缺口、过期排期与重复重试均可复现',()=>{
    const sample=fixture(1400,'/fixture');
    assert.deepEqual(sample,fixture(1400,'/fixture'));
    assert.equal(sample.tasks.length,6);
    const seasons=sample.tasks.filter(t=>t.status==='done');
    assert.equal(seasons[0].episodes.length,1000);
    assert.equal(seasons[2].episodes[36].number,38);
    assert.deepEqual(sample.states[2].gapRanges,[[37,37]]);
    assert.equal(sample.stale.length,1);
    assert.equal(sample.stale[0].entries[0].stale,true);
    const ids=sample.tasks.flatMap(t=>t.episodes.map(e=>e.epId));
    assert.equal(ids.length,1401);
    assert.equal(new Set(ids).size,1400);
  });
  test('A12.2 恢复对账能发现分集丢失、状态退化和顺序变化',()=>{
    const a={id:'a',status:'done',episodes:[{epId:'1',status:'done',file:'1.mp4'}]}, b={...a,id:'b'};
    const expected=manifest([a,b]);
    assert.notEqual(manifest([b,a]),expected);
    assert.notEqual(manifest([{...a,episodes:[]},b]),expected);
    assert.notEqual(manifest([{...a,episodes:[{...a.episodes[0],status:'failed'}]},b]),expected);
  });
  test('A12.3 每轮 P95 取第 95 个值，保留慢样本，拒绝不足、错误和非有限数据',()=>{
    const values=Array.from({length:100},(_,i)=>100-i);
    assert.equal(stats(values,100).p95,95);
    assert.equal(stats(values,100).max,100);
    assert.throws(()=>stats(values.slice(1),100));
    assert.throws(()=>stats([...values.slice(1),NaN],100));
    assert.throws(()=>stats([...values.slice(1),null],100));
  });
}

// 与 shelf.test.mjs 一样，书架按登记读，不为每一集造文件。只给重试核验写固定的 5 字节占位。
function fixture(size,dataDir){
  const tasks=[],states=[],stale=[];
  let random=seed;
  const root=path.join(dataDir,'shorts');
  for(let i=0,offset=0;offset<size;i++){
    const count=i===0?1000:100, gap=i%10===2, retry=i%20===1;
    const seriesId=String(6000000000000000000n+BigInt(i)), title='合成样本'+i;
    const groupId='g'+i, seriesDir=path.join(root,title), dir=path.join(seriesDir,'Season 01');
    const episodes=Array.from({length:count},(_,index)=>{
      const number=index+1+Number(gap&&index>=36);
      random=(Math.imul(random,1664525)+1013904223)>>>0;
      const bytes=(retry&&index===0)?5:1000000+random%10000000;
      return {epId:String(7000000000000000000n+BigInt(offset++)),number,index,name:'第 '+number+' 集',
        status:'done',bytes,total:bytes,file:number+'.mp4',codec:'h264',quality:'1080p',meta:{width:1080,height:1920}};
    });
    const key=String(i).padStart(6,'0'), total=count+Number(gap);
    const task={id:'dl-base-'+key,source,seriesId,title,dir,createdAt:stamp+i*2,updatedAt:stamp+i*2,
      library:{root,season:1,seriesDir,seriesName:title,groupId},libraryData:{tags:['悬疑'],desc:'仅详情需要'},
      episodes,totalEpisodes:total,hidden:false,subscription:true,status:'done',merged:{status:'none'}};
    tasks.push(task);
    if(retry)tasks.push({...task,id:'dl-retry-'+key,status:'failed',createdAt:task.createdAt-1,
      episodes:[{...episodes[0],status:'failed',bytes:0,file:'',error:'合成重试记录'}]});
    states.push({title,total,done:count,lastCheckAt:stamp,known:episodes.map(e=>e.epId),availability:gap?'partial':'available',
      ...(gap&&{gapRanges:[[37,37]],gapLabel:'第 37 集暂未提供'})});
    if(i%20===3)stale.push({groupId,parents:[{id:seriesId,season:1}],
      entries:[{id:String(8000000000000000000n+BigInt(i)),season:2,releaseText:'预计2024年1月1日上线',available:false,stale:true}]});
  }
  return {tasks,states,stale};
}

function manifest(tasks){
  const hash=createHash('sha256');
  for(const task of tasks)hash.update(JSON.stringify([task.id,task.source,task.seriesId,task.status,task.episodes]));
  return hash.digest('hex');
}
function stats(values,count){
  assert.equal(values.length,count);
  assert.ok(count>0&&values.every(x=>Number.isFinite(x)&&x>=0));
  const sorted=values.toSorted((a,b)=>a-b);
  return {samples:count,min:sorted[0],p50:sorted[Math.ceil(count*.50)-1],p95:sorted[Math.ceil(count*.95)-1],max:sorted.at(-1)};
}

function seedLibrary(db,dataDir,size){
  const {tasks,states,stale}=fixture(size,dataDir);
  const primary=tasks.filter(t=>t.status==='done');
  assert.equal(new Set(tasks.flatMap(t=>t.episodes.map(e=>e.epId))).size,size);
  assert.equal(primary.reduce((sum,t)=>sum+t.episodes.length,0),size);
  assert.equal(primary[0].episodes.length,1000);
  const subscribe=db.prepare('INSERT INTO subscriptions(owner,source,vod_id,revision,enabled,options,state,next_check,created_at) VALUES(0,?,?,?,1,?,?,?,?)');
  const seen=db.prepare('INSERT INTO offline_seen(user_id,k,seen,at,pos,dur) VALUES(0,?,0,?,25,50)');
  const calendar=db.prepare('INSERT INTO offline_season_calendar(group_id,parents,entries,checked,next_check) VALUES(?,?,?,?,?)');
  db.exec('BEGIN');
  for(const [i,t] of primary.entries()){
    subscribe.run(source,t.seriesId,'r'+i,'{"quality":"best"}',JSON.stringify(states[i]),stamp+21600000,stamp+i);
    seen.run(JSON.stringify([source,t.seriesId,t.episodes[0].epId]),stamp);
  }
  for(const row of stale)calendar.run(row.groupId,JSON.stringify(row.parents),JSON.stringify(row.entries),stamp,stamp+3600000);
  db.exec('COMMIT');
  for(const task of tasks.filter(t=>t.status==='failed')){
    fs.mkdirSync(task.dir,{recursive:true});
    fs.writeFileSync(path.join(task.dir,'1.mp4'),'dummy',{flag:'wx'});
  }
  const json=JSON.stringify({version:1,tasks,queue:[]});
  fs.writeFileSync('downloads/tasks.json',json,{flag:'wx'});
  return {seed,unique:size,manifest:manifest(tasks),tasks:tasks.length,seasons:states.length,
    retries:tasks.length-states.length,stale:stale.length,gaps:states.filter(s=>s.gapRanges).length,
    longest:primary[0].episodes.length,snapshotBytes:Buffer.byteLength(json)};
}

const routes={shelf:'/api/offline?view=shelf&compact=1&adult=0',tasks:'/api/downloads?view=tasks&aggregate=1&adult=0',
  subscriptions:'/api/subscriptions?adult=0',groups:'/api/downloads?view=groups&adult=0',
  delta:'/api/downloads?view=tasks&aggregate=1&adult=0&since='};
const rounded=x=>Number(x.toFixed(3));
const now=()=>performance.now();
const wall=()=>performance.timeOrigin+now();

// 截获响应末端，不开监听端口。调用实际路由、鉴权、数据读取、JSON 和压缩，解压与断言不计时。
function reader(server,marker,identity){
  let revision;
  return async function get(name,expected=200){
    const auth=expected===401?{authorization:'Bearer scale-test'}:{'x-auth-token':expected===403?identity.limited:identity.owner};
    const req={method:'GET',url:routes[name]+(name==='delta'?revision:''),socket:{remoteAddress:'127.0.0.1'},
      headers:{...auth,'accept-encoding':'gzip'}};
    const res=new ServerResponse(req);
    marker.ready=undefined;
    const start=now();
    const body=await new Promise((resolve,reject)=>{
      res.end=resolve;
      res.destroy=()=>reject(new Error('response aborted'));
      server.emit('request',req,res);
    });
    const end=now();
    assert.equal(res.statusCode,expected,String(res.statusCode));
    if(expected!==200)return;
    assert.ok(marker.ready>=start&&marker.ready<=end);
    const encoding=res.getHeader('content-encoding')||'identity';
    const json=encoding==='gzip'?gunzipSync(body).toString('utf8'):body;
    const data=JSON.parse(json);
    if(name==='tasks')revision=data.revision;
    return {data,metrics:{ms:rounded(end-start),readMs:rounded(marker.ready-start),encodeMs:rounded(end-marker.ready),
      jsonBytes:Buffer.byteLength(json),responseBytes:Buffer.byteLength(body),encoding},at:performance.timeOrigin+end};
  };
}
function check(name,data,info){
  if(name==='shelf'){
    assert.equal(data.shelf,true);
    assert.equal(data.items.length,info.seasons);
    assert.equal(data.items.reduce((n,t)=>n+t.ready,0),info.unique);
    assert.equal(data.items.reduce((n,t)=>n+t.gaps,0),info.gaps);
    assert.equal(data.items.filter(t=>t.upcoming.some(e=>e.stale)).length,info.stale);
    assert.ok(data.items.every(t=>t.resume.pos===25&&t.subscribed));
    assert.ok(data.items.every(t=>t.compact && t.episodes.length===2 && t.episodes[0][0]===t.resume.id));
    assert.equal(data.items[0].ready,1000);
    assert.equal(data.items[2].gaps,1);
    assert.equal(data.items[2].total,101);
  }else if(name==='subscriptions'){
    assert.equal(data.scope,'site');
    assert.equal(data.items.length,info.seasons);
    assert.equal(data.items.reduce((n,t)=>n+t.done,0),info.unique);
    assert.equal(data.items.filter(t=>t.availability==='partial').length,info.gaps);
  }else if(name==='tasks'){
    assert.equal(data.tasks.length,info.seasons);
    assert.ok(data.tasks.every(t=>t.summary&&t.episodes.length===0));
    assert.equal(new Set(data.tasks.flatMap(t=>t.memberIds)).size,info.tasks);
    assert.equal(data.tasks.reduce((n,t)=>n+t.supplemented,0),info.retries);
    assert.equal(data.tasks.reduce((n,t)=>n+t.progress.done,0),info.unique);
    assert.ok(data.revision);
  }else if(name==='groups'){
    assert.equal(data.tasks.length,info.tasks);
    assert.ok(data.tasks.every(t=>!t.episodes));
  }else if(name==='delta'){
    assert.equal(data.unchanged,true);
    assert.ok(!data.tasks);
  }else assert.fail(name);
}

async function measure(get,info,smoke){
  const warmups=smoke?1:10, each=smoke?2:100, rounds=[];
  const names=Object.keys(routes);
  // 当前进程进入量测前已经过一次首屏书架断言，计入预热。
  for(let i=0;i<warmups;i++)for(const name of names){
    if(i===0&&name==='shelf')continue;
    check(name,(await get(name)).data,info);
  }
  for(let i=0;i<(smoke?1:3);i++){
    const raw=Object.fromEntries(names.map(k=>[k,[]]));
    let rssTotal=0,rssPeak=0;
    const start=now(),cpu=process.cpuUsage();
    for(let n=0;n<each;n++)for(const name of names){
      const {metrics,data}=await get(name);
      check(name,data,info);
      raw[name].push(metrics);
      const rss=process.memoryUsage.rss();
      rssTotal+=rss;
      rssPeak=Math.max(rssPeak,rss);
    }
    const usage=process.cpuUsage(cpu);
    const summary={};
    for(const [name,rows] of Object.entries(raw)){
      summary[name]={encoding:rows[0].encoding};
      for(const field of ['ms','readMs','encodeMs','jsonBytes','responseBytes'])
        summary[name][field]=stats(rows.map(r=>r[field]),each);
    }
    const elapsedMs=rounded(now()-start);
    rounds.push({summary,raw,elapsedMs,rssAvgBytes:Math.round(rssTotal/(each*names.length)),rssPeakBytes:rssPeak,
      avgCores:rounded((usage.user+usage.system)/(1000*elapsedMs))});
    console.error('完成第 '+(i+1)+' 轮',names.map(k=>[k,summary[k].ms.p95]));
  }
  return {warmups,each,rounds};
}

// 参考 download-resilience.test.mjs，仅在子进程内中断自己测试库的任务索引发布。
async function worker(){
  const {phase,key,size,info,begin,cut}=JSON.parse(fs.readFileSync(0,'utf8'));
  const dataDir=process.cwd(),smoke=size===1400;
  assert.match(path.basename(dataDir),/^aikan-scale-[A-Za-z0-9]{6}$/);
  assert.equal(fs.realpathSync(os.tmpdir()),path.dirname(dataDir));
  assert.match(key,/^[a-f0-9-]{36}$/);
  assert.equal(fs.readFileSync('.isolated','utf8'),key);
  const state=path.join(dataDir,'downloads/tasks.json');
  const writes=[];
  const rename=fsp.rename;
  let interrupt;
  fsp.rename=async(tmp,file)=>{
    if(file===state){
      writes.push(fs.statSync(tmp).size);
      if(interrupt==='before')process.exit(81);
      await rename(tmp,file);
      if(interrupt==='after')process.exit(82);
    }else await rename(tmp,file);
  };
  if(phase==='seed'){
    fs.mkdirSync('downloads');
    fs.mkdirSync('shorts');
    fs.writeFileSync('downloads/settings.json','{"subdir":"shorts"}',{flag:'wx'});
  }
  const [{openDb},{createDownloads},{createServer},{accountDependencies,loginLab,stampLab}]=
    await Promise.all([import('../db.mjs'),import('../downloads.mjs'),import('../http.mjs'),import('./scale-accounts.mjs')]);
  const db=openDb(dataDir),catalog={},provider={},sources=new Map([[source,{id:source,builtin:true}]]);
  const downloads=createDownloads({dataDir,catalog,provider,migrationMode:'v2',deferQueueStart:true,
    concurrency:2,log:line=>console.error(line),spawn:()=>assert.fail('测试期间不应启动媒体进程')});
  const opts=accountDependencies({db,downloads,dataDir,catalog,provider,sources},key,phase);
  const {recommend,subscriptions,offline}=opts;
  const marker={};
  for(const [object,name] of [[offline,'list'],[downloads,'downloadSummary'],[downloads,'downloadGroups'],[subscriptions,'list']]){
    const read=object[name];
    object[name]=async(...args)=>{
      const data=await read(...args);
      marker.ready=now();
      return data;
    };
  }
  const server=phase==='seed'?null:createServer({...opts,token:'scale-test',webDir:dataDir});
  try{
    await downloads.ready;
    assert.deepEqual(downloads.migrationStatus(),{pending:0,frozen:false});
    if(phase==='seed')return seedLibrary(db,dataDir,size);
    const identity=await loginLab(opts,info,phase==='hot');
    const get=reader(server,marker,identity);
    const readyMs=rounded(wall()-begin);
    if(phase==='cut'){
      interrupt=cut;
      await downloads.hide(first);
      assert.fail('没有到达预期中断点');
    }
    const response=await get('shelf');
    const startup={readyMs,shelfMs:rounded(response.at-begin),snapshotBytes:writes.reduce((n,w)=>n+w,0)};
    check('shelf',response.data,info);
    const tasks=downloads.shelfTasks();
    assert.equal(manifest(tasks),info.manifest);
    assert.equal(tasks[0].id,first);
    assert.equal(tasks[0].hidden,cut==='after');
    if(phase==='restart'||phase==='cold'){
      if(cut==='after')await downloads.unhide(first);
      return {...startup,manifestOK:true,hidden:tasks[0].hidden};
    }
    assert.equal(phase,'hot');
    for(const name of Object.keys(routes)){
      await get(name,401);
      await get(name,403);
    }
    const hot=await measure(get,info,smoke);
    const saves=[];
    for(const op of ['hide','unhide','shutdown']){
      const index=writes.length, start=now();
      await downloads[op](first);
      const ms=rounded(now()-start);
      const bytes=writes.slice(index).reduce((n,w)=>n+w,0);
      const persisted=JSON.parse(fs.readFileSync(state,'utf8'));
      assert.equal(persisted.tasks[0].hidden,op==='hide');
      assert.equal(manifest(persisted.tasks),info.manifest);
      saves.push({op,ms,bytes});
    }
    return {...hot,access:{...stampLab(),legacyStatus:401,memberStatus:403},saves,totalSaveBytes:saves.reduce((n,r)=>n+r.bytes,0)};
  }finally{
    recommend?.stop();subscriptions.stop();offline.stop();
    db.close();fsp.rename=rename;
  }
}

function benchmark(size,cycles=false){
  const temp=fs.mkdtempSync(path.join(os.tmpdir(),'aikan-scale-'));
  const key=randomUUID(),smoke=size===1400;
  let info;
  function run(phase,cut){
    const result=spawnSync(process.execPath,['--disable-warning=ExperimentalWarning',script,'--worker'],{
      cwd:temp,env:{TMPDIR:os.tmpdir(),TZ:'UTC'},timeout:phase==='hot'?480000:65000,
      input:JSON.stringify({phase,key,size,info,cut,begin:wall()}),encoding:'utf8',maxBuffer:8*1024*1024,
      stdio:['pipe','pipe','inherit']});
    if(result.error)throw result.error;
    assert.equal(result.status,phase==='cut'?(cut==='before'?81:82):0,phase+' 子进程退出 '+(result.signal||result.status));
    if(phase!=='cut')return JSON.parse(result.stdout);
  }
  try{
    fs.writeFileSync(path.join(temp,'.isolated'),key,{flag:'wx'});
    info=run('seed');
    info.dbBytes=fs.statSync(path.join(temp,'hongguo.db')).size;
    console.error('已生成样本',info);
    const cold=Array.from({length:smoke&&!cycles?1:5},()=>run('cold'));
    const hot=run('hot');
    const restarts=[];
    for(let i=0;i<(smoke&&!cycles?2:10);i++){
      const cut=i%2?'after':'before';
      run('cut',cut);
      restarts.push({cut,...run('restart',cut)});
    }
    const disk=fs.statfsSync(temp);
    const env={app:JSON.parse(fs.readFileSync(new URL('../package.json',import.meta.url),'utf8')).version,
      scriptSHA256:createHash('sha256').update(fs.readFileSync(script)).digest('hex'),node:process.version,os:os.type(),release:os.release(),arch:os.arch(),cpu:os.cpus()[0].model,
      cores:os.availableParallelism(),memoryBytes:os.totalmem(),diskType:disk.type,freeBytes:disk.bavail*disk.bsize,
      cpuQuota:fs.existsSync('/sys/fs/cgroup/cpu.max')?fs.readFileSync('/sys/fs/cgroup/cpu.max','utf8').trim():null,
      load:'本机、单请求串行、无下载，系统文件缓存未清空，核数及容器配额见 cores 和 cpuQuota',
      scope:'新进程到账号初始化、登录和书架响应完成。热态用真实路由到 res.end，含 JSON 和协商压缩，不监听网络。统计快照写入的逻辑字节。资源含解码与断言。',
      unmeasured:'NAS、局域网传输、整站启动、真实磁盘写放大、浏览器、播放、双下载、慢源、并发读写、队列恢复与断电耐久性'};
    return {at:new Date().toISOString(),smoke,env,info,routes,cold,hot,restarts,failures:0};
  }finally{
    fs.rmSync(temp,{recursive:true,force:true,maxRetries:3});
  }
}
if(cli&&mode==='--worker'){
  console.log=console.error;
  process.stdout.write(JSON.stringify(await worker()));
}
else if(cli&&mode){
  assert.ok(['--smoke','40000','100000'].includes(mode),'仅支持 --smoke、40000 或 100000');
  assert(process.argv.length===3||mode==='--smoke'&&process.argv.length===4&&process.argv[3]==='--cycles');
  console.log(JSON.stringify(benchmark(mode==='--smoke'?1400:Number(mode),process.argv[3]==='--cycles'),null,2));
}
