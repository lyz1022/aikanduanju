import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,unlink,rm,symlink} from 'node:fs/promises';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {openDb} from '../db.mjs';
import {createServer} from '../http.mjs';
import {createDownloads} from '../downloads.mjs';
import {createOffline} from '../offline.mjs';

async function library(t,count=3,episodes=2,movie=false) {
  const dataDir=await mkdtemp(path.join(tmpdir(),'aikan-shelf-'));
  const db=openDb(dataDir),root=path.join(dataDir,'shorts'),state=path.join(dataDir,'downloads');
  await mkdir(state);
  await mkdir(root);
  const tasks=[];
  for(let i=1;i<=count;i++){
    const seriesDir=path.join(root,'样片'+i);
    const dir=path.join(seriesDir,'Season 01');
    const rows=Array.from({length:episodes},(_,n)=>({
      epId:String(7000000000000000000n+BigInt(i*10000+n)),name:'第 '+(n+1)+' 集',number:n+1,index:n,file:(n+1)+'.mp4',
      status:'done',bytes:5,codec:'h264',quality:'1080p',meta:{width:1080,height:1920}}));
    tasks.push({id:'dl-test-'+String(i).padStart(6,'0'),source:'hongguo',seriesId:'series'+i,title:'样片'+i,dir,createdAt:i,
      library:{root,season:1,seriesDir,seriesName:'样片'+i},libraryData:{tags:['悬疑'],desc:'仅详情需要'},
      episodes:rows,hidden:i===1,status:'done',merged:{status:'none'}});
  }
  if(movie)tasks[0].merged={status:'done',file:'film.mp4',bytes:12345};
  await mkdir(tasks[0].dir,{recursive:true});
  for (const ep of tasks[0].episodes)await writeFile(path.join(tasks[0].dir,ep.file),'hello');
  await writeFile(path.join(state,'tasks.json'),JSON.stringify({version:1,tasks}));
  await writeFile(path.join(state,'settings.json'),JSON.stringify({subdir:'shorts'}));
  const downloads=createDownloads({dataDir,catalog:{},provider:{},log(){}});
  await downloads.ready;
  const options={db,downloads,catalog:{},provider:{},dataDir,canManage:true};
  const offline=createOffline(options);
  t.after(async()=>{offline.stop();db.close();await rm(dataDir,{recursive:true,force:true,maxRetries:3});});
  return {...options,tasks,offline};
}

test('列表不读取每集文件，不暴露真实路径或播放地址。指定季独立查盘，移除的文件立即不可播放',async t=>{
  const {tasks,offline,db}=await library(t);
  const [one,two]=tasks, source=one.source,seriesId=one.seriesId;
  await symlink(one.library.seriesDir,two.library.seriesDir);
  const key=JSON.stringify([source,seriesId,one.episodes[1].epId]);
  db.prepare('INSERT INTO offline_seen VALUES (?,?,?,?,?,?)').run(0,key,0,100,25,50);
  db.prepare('INSERT INTO offline_seen VALUES (?,?,?,?,?,?)').run(1,key,0,200,32,51);
  const shelf=await offline.list(0,{view:'shelf'});
  assert.equal(shelf.shelf,true);
  assert.equal(shelf.items.length,3);
  const item=shelf.items[0];
  assert.equal(item.ready,2);
  assert.equal(item.bytes,10);
  assert.equal(item.resume.pos,25);
  assert.equal((await offline.list(1,{view:'shelf'})).items[0].resume.pos,32);
  assert.equal((await offline.list(2,{view:'shelf'})).items[0].resume,null);
  assert.equal(item.episodes[0][0],one.episodes[0].epId);
  assert.match(item.cover,/^\/api\/offline\/poster\/dl-/);
  assert.doesNotMatch(JSON.stringify(item),/样片1\/|\/api\/downloads\/|仅详情需要|\.mp4/);
  const season=()=>offline.list(0,{view:'season',source,seriesId});
  const full=await season();
  assert.equal(full.items.length,1);
  assert.equal(full.items[0].desc,'仅详情需要');
  assert.equal(full.items[0].episodes[1].pos,25);
  assert.match(full.items[0].episodes[0].file,/^\/api\/downloads/);
  await unlink(path.join(one.dir,one.episodes[0].file));
  const missing=(await season()).items[0].episodes[0];
  assert.equal(missing.status,'missing');
  assert.equal(missing.file,'');
  await assert.rejects(offline.list(0,{view:'season',source,seriesId:two.seriesId}),{code:'BAD_INPUT'});
  await assert.rejects(offline.list(0,{view:'season'}),{code:'BAD_INPUT'});
  assert.deepEqual((await offline.list(0,{view:'season',source,seriesId:'unknown'})).items,[]);
});

test('大库列表的浏览器压缩协商、认证、按季加载与原接口兼容',async t=>{
  const options=await library(t,101,136);
  const server=createServer({...options,token:'test-only',sources:{},webDir:process.cwd()});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>server.close());
  const base='http://127.0.0.1:'+server.address().port+'/api/offline';
  const get=(suffix,encoding='gzip')=>fetch(base+suffix,{headers:{'accept-encoding':encoding,authorization:'Bearer test-only'}});
  assert.equal((await fetch(base+'?view=shelf')).status,401);
  const res=await get('?view=shelf');
  assert.equal(res.headers.get('content-encoding'),'gzip');
  assert.equal(res.headers.get('cache-control'),'no-store');
  const json=await res.json();
  assert.equal(json.items.length,101);
  assert.equal(json.items.reduce((n,i)=>n+i.ready,0),13736);
  const uncompressed=await get('?view=shelf','br, gzip;q=0');
  assert.equal(uncompressed.headers.get('content-encoding'),null);
  assert.deepEqual((await uncompressed.json()).items,json.items);
  const one=await (await get('?view=season&source=hongguo&seriesId=series1')).json();
  assert.equal(one.items.length,1);
  assert.equal(one.items[0].episodes.filter(e=>e.status==='ready').length,136);
  assert.equal((await get('?view=season&source=hongguo')).status,400);
  const all=await (await get('')).json();
  assert.equal(all.items.length,101);
  assert.equal(all.items[1].episodes[0].status,'missing');
});


test('合并长视频只返回当前用户的有效播放时间，不使用人工标记的时间',async t=>{
  const {offline,db}=await library(t,1,1,true);
  const key=JSON.stringify(['hongguo','series1','merged']);
  const mark=db.prepare('INSERT INTO offline_seen VALUES (?,?,?,?,?,?)');
  mark.run(0,key,0,180,55,90);
  mark.run(1,key,1,200,0,0);
  const film=async uid=>(await offline.list(uid,{view:'shelf'})).items[0].merged;
  assert.equal((await film(0)).at,180);
  assert.equal((await film(1)).at,undefined);
  assert.equal((await film(2)).at,undefined);
});

test('A01 详情、任务、订阅与本地同源同季共用统计，任务进度与在线线路不被重写',async t=>{
  const options=await library(t,2,4);
  const source='hongguo',id='series2';
  const line={source,id,title:'样片',episodes:[{id:'remote'}],totalEpisodes:13,seasons:[{id,current:true,season:1,episodes:13}]};
  const subs=[{source,id,total:8,done:1},{source:'hema',id,total:2,done:0}];
  const server=createServer({...options,catalog:{detail:async()=>line},subscriptions:{list:()=>subs},
    token:'test-only',sources:{},webDir:process.cwd()});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>server.close());
  const get=async suffix=>{
    const res=await fetch('http://127.0.0.1:'+server.address().port+'/api/'+suffix,{headers:{authorization:'Bearer test-only'}});
    assert.equal(res.status,200,suffix);return res.json();
  };
  const card=(await get('offline?view=shelf')).items.find(r=>r.seriesId===id);
  assert.equal(card.facts.displayTotal,4);
  const detail=await get('detail?source='+source+'&id='+id);
  const tasks=await get('downloads?view=tasks');
  const rows=(await get('subscriptions')).items;
  assert.equal(detail.totalEpisodes,13);assert.equal(detail.episodes.length,1);
  assert.equal(tasks.tasks[0].progress.total,4);
  assert.equal(rows[0].total,8);assert.equal(rows[1].facts,undefined);
  for(const row of [detail,detail.seasons[0],tasks.tasks[0],rows[0]])assert.deepEqual(row.facts,card.facts);
  assert.equal(line.facts,undefined);
  assert.equal(subs[0].facts,undefined);
  assert.equal((await get('downloads?view=tasks&since='+tasks.revision)).unchanged,true);
  options.db.prepare('INSERT INTO subscriptions VALUES (?,?,?,?,?,?,?,?,?)')
    .run(0,source,id,'version',1,'{}',JSON.stringify({availability:'partial',total:6,lastCheckAt:20,
      gapLabel:'已核实 4 集，目录另标 6 集，暂不合并'}),30,1);
  const refreshed=await get('downloads?view=tasks&since='+tasks.revision);
  assert.notEqual(refreshed.revision,tasks.revision);
  assert.equal(refreshed.tasks[0].facts.reason,'disputed');
});

test('A01 书架、详情和订阅仅使用可见的最新目录，其他用户的缺口不可见',async t=>{
  const {db,offline}=await library(t,1,2);
  const put=(owner,lastCheckAt,total,gapLabel='')=>db.prepare('INSERT OR REPLACE INTO subscriptions VALUES (?,?,?,?,?,?,?,?,?)')
    .run(owner,'hongguo','series1','rev'+owner,1,'{}',JSON.stringify({lastCheckAt,total,gapLabel,
      availability:gapLabel?'partial':'available',known:['1','2']}),800,99);
  put(1,10,3,'第 3 集暂未提供');put(0,12,2);put(2,99,9,'第 9 集暂未提供');
  for(const uid of [1,0]){
    const [row]=(await offline.list(uid,{view:'season',source:'hongguo',seriesId:'series1'})).items;
    assert.equal(row.facts.displayTotal,2);
    assert.equal(row.sourceReport,undefined);
    assert.equal(row.availability,'available');
    assert.equal(row.episodes.length,2);
  }
  put(1,110,3,'第 3 集暂未提供');
  const [personal]=(await offline.list(1,{view:'shelf'})).items;
  assert.equal(personal.facts.waiting,1);
  assert.equal(personal.facts.displayTotal,3);
});

test('A03 只读核验用服务器当前可见清单，客户端伪造目标无效，已隐藏内容不计数',async t=>{
  const {offline}=await library(t,3,2);
  const visible=k=>k==='hongguo|series3';
  const submit=(command,adult=false)=>offline.action(0,'audit',{command,adult,targets:[{seriesId:'made-up'}]},visible);
  const start=await submit('start');
  assert.equal(start.total,2);
  await new Promise(resolve=>setTimeout(resolve,30));
  const report=await submit('status');
  assert.equal(report.total,2);
  assert.deepEqual(report.items.map(s=>s.seriesId),['series1','series2']);
  assert.ok(report.items.every(i=>i.status==='skipped'&&i.message));
  assert.doesNotMatch(JSON.stringify(report),/made-up|mp4|\/Users|series3/);
  assert.equal((await submit('start',true)).total,3);
  assert.equal((await submit('status')).total,2);
});

test('A01 老档案「目录暂未提供」的显式空位不能丢，历史时间沿用档案，不猜空位',async t=>{
  const {offline,downloads}=await library(t,1,2);
  const one=downloads.shelfTasks()[0];
  one.episodes[1]={...one.episodes[1],number:3};
  const old={...one,totalEpisodes:3,archiveList:{at:100,total:3,rows:one.episodes.map(e=>({id:e.epId,number:e.number})),gapLabel:'第 2 集目录暂未提供'}};
  downloads.shelfTasks=()=>[old];
  const [card]=(await offline.list(0,{view:'shelf'})).items;
  assert.equal(card.facts.checkedAt,100);assert.equal(card.facts.listed,3);
  assert.equal(card.facts.waiting,1);assert.equal(card.facts.verified,2);assert.equal(card.gaps,1);
});

test('A01 损坏的缺口只标出待核，不能卡死整库或把未知集号变成可补任务',async t=>{
  const {db,offline}=await library(t,2,2);
  db.prepare('INSERT INTO subscriptions VALUES (?,?,?,?,?,?,?,?,?)')
    .run(0,'hongguo','series1','bad-range',1,'{}',JSON.stringify({total:6,gapRanges:[null],gapLabel:'异常',
      availability:'partial',lastCheckAt:20}),30,1);
  const {items}=await offline.list(0,{view:'shelf'});
  assert.equal(items.length,2);
  assert.equal(items.find(t=>t.seriesId==='series1').triage.reason,'disputed');
  assert.ok(items.every(t=>t.facts.waiting===0));
});
test('A01 指定用户写入观看进度、另一账号更改订阅，不造成无关下载页全量重拉',async t=>{
  const {db,offline}=await library(t,1,2);
  const rev=offline.factsRevision(0);
  db.prepare('INSERT INTO offline_seen VALUES (?,?,?,?,?,?)').run(3,'[]',0,500,99,150);
  db.prepare('INSERT INTO subscriptions VALUES (?,?,?,?,?,?,?,?,?)').run(7,'hongguo','series1','version',1,'{}','{}',60,1);
  assert.deepEqual(offline.factsRevision(0),rev);
  assert.notDeepEqual(offline.factsRevision(7),rev);
});
test('A03 启动与状态复用书架的来源分级，隐藏项目不泄露数量或剧号',async t=>{
  const options=await library(t,1,2);
  const sources=new Map([['hongguo',{id:'hongguo',name:'自建片源 18+'}]]);
  const server=createServer({...options,sources,token:'test-only',webDir:process.cwd()});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>server.close());
  const url='http://127.0.0.1:'+server.address().port+'/api/offline';
  const headers={authorization:'Bearer test-only','Content-Type':'application/json'};
  const view=await (await fetch(url+'?view=shelf',{headers})).json();
  assert.equal(view.items[0].adult,true);
  for(const command of ['start','status']){
    const res=await fetch(url+'/audit',{method:'POST',headers,body:JSON.stringify({command,adult:false})});
    assert.equal(res.status,200);
    const report=await res.json();assert.equal(report.total,0);assert.deepEqual(report.items,[]);
  }
});

test('A12 本地首屏只取首集、本人和浏览器的续播与紧随集，其他账号和失效记录不影响结果',async t=>{
  const options=await library(t,2,120);
  const {db,offline,tasks}=options;
  const {source,seriesId,episodes}=tasks[0];
  for(const [uid,num] of [[0,60],[1,75]]){
    const key=JSON.stringify([source,seriesId,episodes[num-1].epId]);
    db.prepare('INSERT INTO offline_seen VALUES (?,?,?,?,?,?)').run(uid,key,0,100,25,50);
  }
  const view={view:'shelf',compact:true,anchors:[{source,seriesId,id:episodes[115].epId}]};
  const mini=await offline.list(0,view);
  const [one,two]=mini.items;
  assert.equal(one.ready,120);
  assert.equal(one.compact,true);
  assert.deepEqual(one.episodes.map(r=>r[1]),[1,60,61,116,117]);
  assert.deepEqual(two.episodes.map(r=>r[1]),[1]);
  assert.equal(one.anchor,episodes[115].epId);
  const mine=await offline.list(1,{...view,anchors:[{source,seriesId,name:'第 119 集'}]});
  assert.deepEqual(mine.items[0].episodes.map(r=>r[1]),[1,75,76,119,120]);
  assert.equal(mine.items[0].anchor,episodes[118].epId);
  const old=await offline.list(0,{view:'shelf'});
  assert.equal(old.items[0].episodes.length,120);
  assert.deepEqual(old.items[0].facts,one.facts);
  const wrong=await offline.list(0,{...view,anchors:[{source,seriesId,id:'other',name:'第 119 集'}]});
  assert.deepEqual(wrong.items[0].episodes.map(r=>r[1]),[1,60,61]);
  assert.equal(wrong.items[0].anchor,undefined);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM offline_seen').get().n,2);
});
test('A12 书架只读续播定位需原权限，丢弃多余字段，不在响应返回时间和无关集号',async t=>{
  const options=await library(t,2,18);
  const server=createServer({...options,token:'test-only',sources:{},webDir:process.cwd()});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>server.close());
  const base='http://127.0.0.1:'+server.address().port+'/api/offline';
  const {source,seriesId,episodes}=options.tasks[0];
  const anchor={source,seriesId,id:episodes[9].epId,at:1234567890,pos:239,token:'secret-entry'};
  const query=(rows,auth=true)=>fetch(base+'/shelf',{method:'POST',headers:{'content-type':'application/json',
    ...(auth&&{authorization:'Bearer test-only'})},body:JSON.stringify({anchors:rows})});
  assert.equal((await query([anchor],false)).status,401);
  assert.equal((await query(Array(101).fill(anchor))).status,400);
  const response=await query([anchor]);
  assert.equal(response.status,200);
  assert.equal(response.headers.get('cache-control'),'no-store');
  const data=await response.json();
  assert.deepEqual(data.items[0].episodes.map(r=>r[1]),[1,10,11]);
  assert.doesNotMatch(JSON.stringify(data),/secret-entry|1234567890/);
  const get=await fetch(base+'?view=shelf&compact=1',{headers:{authorization:'Bearer test-only'}});
  const full=await get.json();
  assert.deepEqual(full.items[0].episodes.map(r=>r[1]),[1]);
  assert.equal(options.db.prepare('SELECT COUNT(*) AS n FROM offline_seen').get().n,0);
});

test('A12 订阅只读接口支持压缩，跨季统计投影与完整书架一致',async t=>{
  const options=await library(t,4,12);
  const real=await options.offline.list(0,{view:'shelf'});
  const rows=options.tasks.map(({source,seriesId})=>({source,id:seriesId}));
  const server=createServer({...options,token:'test-only',sources:{},subscriptions:{list:()=>rows},webDir:process.cwd()});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>server.close());
  const url='http://127.0.0.1:'+server.address().port+'/api/subscriptions?adult=0';
  const res=await fetch(url,{headers:{authorization:'Bearer test-only','accept-encoding':'gzip'}});
  assert.equal(res.headers.get('content-encoding'),'gzip');
  const body=await res.json();
  assert.deepEqual(body.items.map(i=>i.facts),real.items.map(i=>i.facts));
});
