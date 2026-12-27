// 合成目录、内存数据库、页面原函数。不启动下载器、浏览器或监听端口。
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import {Readable,Writable} from 'node:stream';
import {once} from 'node:events';
import {createSubscriptions,subscriptionSchema} from '../subscriptions.mjs';
import {UserStore} from '../users.mjs';
import {createOffline} from '../offline.mjs';
import {createCatalog} from '../catalog.mjs';
import {createServer} from '../http.mjs';

const read=file=>readFileSync(new URL(file,import.meta.url),'utf8');
const app=read('../../web/app.js'), manage=read('../../web/v2-manage.js');
function block(from,to,source=app){
  const start=source.indexOf(from),end=source.indexOf(to,start+1);
  assert.ok(start>=0&&end>start,from);return source.slice(start,end);
}
function dbFor(t){
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  db.exec('PRAGMA foreign_keys=ON;'+block('CREATE TABLE IF NOT EXISTS users (','`;',read('../db.mjs'))+subscriptionSchema);
  db.exec("INSERT INTO users VALUES (1,'a','-','-',1),(2,'b','-','-',1)");
  return db;
}
const source='hongguo',base={source,id:'101',title:'模拟',episodes:[{id:'10',name:'第 1 集'}]};
const seasons=[1,2,3].map(n=>({id:String(100+n),season:n,episodes:1,playable:true,...(n===3&&{adult:true})}));
function fixture(t,extra={}){
  const db=dbFor(t),pending=[];
  const catalog={detail:async(s,id)=>({...base,id,seasons})};
  const downloads={inspectSeries:async(s,id)=>({done:id==='101'?['10']:[],failed:[],canceled:[],...extra}),
    create:async body=>pending.push(body.id)};
  const sub=createSubscriptions({db,catalog,downloads});
  return {db,sub,pending,catalog,downloads};
}

test('补其他季只提交确认范围，重查时不能把隐藏或新出现的季带进来',async t=>{
  const {sub,pending}=fixture(t);
  const browser={};
  vm.runInNewContext(block('function otherSeasonSummary(','function setupOtherSeasons('),browser);
  const summary=browser.otherSeasonSummary({...base,seasons:seasons.slice(0,2)},[]);
  assert.equal(summary.text,'另有 1 季，共 1 集');
  const confirmedSeasons=summary.confirmedSeasons;
  await sub.save(0,{source,id:'101',includeSeasons:true,confirmedSeasons});
  await sub.scan();
  assert.deepEqual(pending,['102']);
  assert.deepEqual(sub.list(0).map(s=>s.id).sort(),['101','102']);
});
test('弹窗确认后季号、集数、分级或剧号变化，保存前拒绝，原设置不动',async t=>{
  const {sub}=fixture(t);
  const old=await sub.save(0,{source,id:'101',enabled:false});
  for(const row of [{id:'102',season:2,episodes:2},{id:'102',season:1,episodes:1},
    {id:'103',season:3,episodes:1},{id:'104',season:4,episodes:1},null]){
    await assert.rejects(sub.save(0,{source,id:'101',enabled:true,includeSeasons:true,confirmedSeasons:[row]}),{code:'BAD_INPUT'});
    assert.deepEqual(sub.list(0),[old]);
  }
});
test('订阅和本地卡片保留旧任务、详情与已知正向分级，稀疏补集不清除',async t=>{
  const {db,sub,catalog,downloads}=fixture(t);
  catalog.detail=async()=>({...base,adult:true});
  await sub.save(0,{source,id:'101'});
  catalog.detail=async()=>base;
  assert.equal((await sub.check(0,source,'101')).adult,true);
  const row={source,seriesId:'101',title:'模拟',dir:'synthetic',episodes:[{epId:'10',status:'done',file:'a.mp4',bytes:1}]};
  downloads.shelfTasks=()=>[{...row,id:'a',libraryData:{adult:true}},{...row,id:'b'},{...row,id:'c',seriesId:'102'},
    {...row,id:'d',source:'other',seriesId:'102'}];
  downloads.setOfflinePolicy=()=>{};
  const offline=createOffline({db,downloads,canManage:true,knownMature:key=>key==='hongguo|102'});
  const shelf=await offline.list(0,{view:'shelf'});
  assert.deepEqual(shelf.items.map(s=>!!s.adult),[true,true,false]);
});
test('个人历史、收藏和追剧跨设备保留分级与稳定集 ID，旧进度不能覆盖新分集',t=>{
  const db=dbFor(t),users=new UserStore(db);
  const row={...base,adult:true,episodeId:'10',epName:'第 1 集',pos:13,dur:32,at:20};
  users.putHistory(1,row);
  users.putHistory(1,{...row,episodeId:'11',at:10});
  users.addFavorite(1,row);users.addFollow(1,row);
  users.addFavorite(1,base);users.addFollow(1,base);users.addFavorite(2,base);
  const other=new UserStore(db),h=other.listHistory(1)[0];
  assert.equal(h.episodeId,'10');
  assert.equal(h.adult,true);
  assert.equal(other.listFavorites(1)[0].adult,true);
  assert.equal(other.listFollows(1)[0].adult,true);
  assert.ok(!other.listFavorites(2)[0].adult);
  const ctx={};vm.runInNewContext(block('function historyForDetail(','function currentEpIndex('),ctx);
  const d={source,lines:[{episodes:[{id:'11',name:'第 1 集'},{id:'10',name:'第 2 集'}]}]};
  const result=ctx.historyForDetail(d,h);
  assert.equal(result.epIdx,1);assert.equal(result.epName,'第 2 集');
  assert.equal(ctx.historyForDetail({...d,orderChanged:true},{...h,episodeId:undefined}),null);
  users.deleteHistory(1,source,base.id);
  users.putHistory(1,{...row,adult:false,episodeId:'https://invalid.example/path'});
  assert.ok(!users.listHistory(1)[0].episodeId);
});
test('暂停的是下载任务时，订阅保留启用并显式标记，停止每十秒查盘',async t=>{
  const {sub,pending}=fixture(t,{active:true,paused:true,pauseReason:'space'});
  const result=await sub.save(0,{source,id:'101'});
  assert.ok(result.enabled);assert.equal(result.status,'downloadPaused');
  assert.match(result.message,/空间/);
  assert.ok(result.nextCheckAt-result.lastCheckAt>10000);
  const ctx={io:{api:async()=>({tasks:[{id:'task',source,seriesId:base.id,status:'paused',subscription:true}]})}};
  vm.runInNewContext(block('const key=t=>','function subscriptions(',manage),ctx);
  const panel={queue:await ctx.loadGroups({})};
  const row=ctx.subscriptionView(panel,{...result,status:'downloading'});
  assert.equal(row.status,'downloadPaused');assert.ok(ctx.special(row));
  assert.deepEqual(pending,[]);
});
test('仅当前集使用确认时的稳定 ID，历史更新不改变正文，原集消失时拒绝提交',async()=>{
  const episodes=[...base.episodes,{id:'11',name:'第 2 集'}],d={...base,lines:[{episodes}]};
  const nodes={},calls=[],ctx={state:{detail:d,viewSource:source,line:0},dlPlan:null,dlScope:'one',
    $:id=>nodes[id]??={style:{},classList:{remove(){}},querySelectorAll:()=>[]},
    closeMenus(){},closeMobileMenu(){},setDlScope(){},buildDlChoices(){},currentEpIndex:()=>0,dlQualityChoice:()=> 'best',
    loadDlSettings:async()=>({}),api:async()=>({tasks:[]}),syncKeepHint(){},showDownloadPlan(){},tasteOwner:()=> 'guest',
    postJson:(path,body)=>{calls.push(body);return new Promise(()=>{});}};
  vm.runInNewContext(block('function openDownloadModal(','function closeDownloadModal(')+
    block('function submitDownload(','function dlQualityChoice(')+block('function prepareDownloadPlan(','function updateOrganizeMode('),ctx);
  ctx.openDownloadModal();await new Promise(resolve=>setImmediate(resolve));
  ctx.currentEpIndex=()=>1;ctx.submitDownload();
  assert.equal(calls[0].episodeIds[0],'10');
  nodes.btnDlOk.disabled=false;episodes.shift();ctx.submitDownload();
  assert.equal(calls.length,1);
});
test('合并失败不能显示已完成',()=>{
  const t={status:'done',merged:{status:'failed'},episodes:[],progress:{done:2,total:2}};
  const v={badge:{},name:{}},state={failed:[],media:{},ready:2,total:2,settled:true};
  vm.runInNewContext(block('function dlStatusText(','function historyForDetail(')+
    block('var { active, failed, repaired, history, partial, media','var parts = [ready'),{
    t,v,states:new Map([[t,state]]),updateText:(n,text)=>{n.textContent=text}});
  assert.match(v.badge.textContent,/合并失败/);
});

async function request(server,url,method='GET'){
  const req=Object.assign(Readable.from([]),{method,url,headers:{host:'test',authorization:'Bearer test',origin:'http://test',
    'content-type':'application/json'},socket:{remoteAddress:'127.0.0.1'}});
  let text='';
  const res=Object.assign(new Writable({write(buf,enc,cb){text+=buf;cb();}}),{
    setHeader(){},writeHead(status){this.statusCode=status;this.headersSent=true;}});
  const done=once(res,'finish');server.emit('request',req,res);await done;
  assert.equal(res.statusCode,200,text);return JSON.parse(text);
}
test('同源已知分级覆盖搜索、详情、分季，任务状态变更唤醒同季订阅',async()=>{
  const calls=[],catalog={searchTitles:async()=>({source,items:[base,{...base,source:'other'}]}),
    detail:async()=>({...base,seasons})};
  const server=createServer({webDir:process.cwd(),token:'test',catalog,provider:{},sources:{},
    recommend:{hasMatureKey:k=>['hongguo|101','hongguo|102'].includes(k)},
    downloads:Object.fromEntries(['pause','resume','cancel','hide','unhide'].map(op=>[op,async()=>({source,seriesId:'101',subscription:true})])),
    subscriptions:{has:()=>false,retryStarted:(...args)=>calls.push(args)}});
  const search=await request(server,'/api/search?source=hongguo&q=abc');
  assert.equal(search.items[0].adult,true);assert.ok(!search.items[1].adult);
  const d=await request(server,'/api/detail?source=hongguo&id=101');
  assert.equal(d.adult,true);assert.equal(d.seasons[1].adult,true);
  assert.ok(!base.adult&&!seasons[1].adult);
  for(const op of ['pause','resume','cancel','hide','unhide'])
    await request(server,'/api/downloads/dl-test/'+op,'POST');
  assert.deepEqual(calls,[[source,'101'],[source,'101'],[source,'101']]);
});
test('换源在裁剪候选之前核对搜索或详情的分级，普通候选仍可用',async()=>{
  const rows=['a','b','c','d','e'].map(id=>({id,type:'js',name:id}));
  const catalog=createCatalog({provider:{},sources:{list:()=>({sources:rows}),get:id=>rows.find(s=>s.id===id),
    runtime:id=>({call:async method=>({list:[{vod_id:'101',vod_name:'合成剧名',vod_play_url:'第1集$10',
      adult:id==='b'&&method==='search'||id==='c'&&method==='detail'}]})})}});
  const result=await catalog.playFallback('a',{id:'101',index:0,adult:false,knownMature:k=>k==='d|101'});
  assert.deepEqual(result.candidates.map(x=>x.source),['e']);
});

test('追剧刷新只给同账号的当前行补标，附表写入失败同时回滚个人历史',t=>{
  const db=dbFor(t),u=new UserStore(db);
  u.addFollow(1,base);u.addFollow(2,base);
  u.touchFollow(1,source,base.id,2,true);
  assert.equal(u.listFollows(1)[0].adult,true);
  assert.ok(!u.listFollows(2)[0].adult);
  u.removeFollow(1,source,base.id);u.addFollow(1,base);
  assert.ok(!u.listFollows(1)[0].adult);
  db.exec("CREATE TRIGGER fail_marks BEFORE INSERT ON history_display BEGIN SELECT RAISE(ABORT,'stop'); END");
  assert.throws(()=>u.putHistory(1,{...base,pos:18,episodeId:'10'}),/stop/);
  assert.deepEqual(u.listHistory(1),[]);
});

test('旧档案使用原来源与剧号复用分级，不能按相同标题或相同剧号误标其他平台',async t=>{
  const {db,downloads}=fixture(t);
  const task={source:'archive',seriesId:'copy',title:'模拟',dir:'synthetic',episodes:[],recovered:true,
    archiveSource:source,archiveSeriesId:'101',id:'copy'};
  downloads.shelfTasks=()=>[task,{...task,id:'other',seriesId:'other',archiveSource:'other'}];
  downloads.setOfflinePolicy=()=>{};
  const offline=createOffline({db,downloads,canManage:true,knownMature:key=>key==='hongguo|101'});
  assert.deepEqual((await offline.list(0,{view:'shelf'})).items.map(s=>!!s.adult),[true,false]);
});

test('本地历史保留明确分级，新记录合并时不能降级，跨设备只发送稳定编号',async()=>{
  const store=new Map(),sent=[];
  const state={user:{id:1},detail:null};
  const ctx={state,accountsOnly:()=>false,localStorage:{getItem:k=>store.get(k),setItem:(k,v)=>store.set(k,v)},
    putJson:async(_,body)=>sent.push(body),tasteOwner:()=> 'user1',HIST_KEY:'history',HIST_MAX:100,
    setTimeout:()=>1,clearTimeout(){},api:async()=>({items:[{...base,at:Date.now()+1000}]})};
  vm.runInNewContext(block('const adultKey =','const displayRoute =')+
    block('function matureMark(','function rememberSource(')+
    block('function historyStorageKey(','function histUpdate(')+
    block('var pushTimer =','// ---- 收藏 ----'),ctx);
  ctx.histTouch({...base,adult:true,episodeId:'10'});
  assert.equal(ctx.visibleHistory().length,0);
  await ctx.pushHistory(ctx.histLoad()[0]);
  assert.equal(sent[0].episodeId,'10');assert.equal(sent[0].adult,true);
  await ctx.pushHistoryStrict({...base,episodeId:'https://invalid.example/stream'});
  assert.equal(sent[1].episodeId,undefined);
  await ctx.mergeServerHistory();
  assert.equal(ctx.visibleHistory().length,0);
  assert.equal(ctx.histLoad().length,1);
});

test('已隐藏的全系列检查不在关闭状态下显示季号、原因或数量',async t=>{
  const {sub,downloads,catalog}=fixture(t);
  catalog.detail=async()=>({...base,adult:true});
  downloads.downloadGroups=async()=>({tasks:[]});
  await sub.save(0,base);
  await sub.checkSeries(0,source,base.id);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(sub.seriesStatus(0).checked,1);
  assert.equal(sub.seriesStatus(0,{permit:s=>s!==source}),null);
  assert.equal(sub.seriesStatus(0,{permit:s=>s===source}).checked,1);
  assert.equal(sub.seriesStatus(0,{hideAdult:true}),null);
});

test('补季确认框实际提交季号、剧号与集数，不能只传开关',()=>{
  const d={...base,seasons:seasons.slice(0,2)};
  const elements=Object.fromEntries(['enabled','autoUpdate','fillMissing','retryFailed','autoSeasons','includeSeasons',
    'mergeOnFinish','keepEpisodes'].map(k=>[k,{checked:!['mergeOnFinish','autoSeasons'].includes(k)}]));
  elements.quality={value:'best'};elements.intervalHours={value:'6'};
  const nodes={subForm:{elements}},calls=[];
  const env={d,$:id=>nodes[id]??={classList:{toggle(){}}},window:{confirm:()=>true},tasteOwner:()=> 'guest',
    postJson:(_,body)=>{calls.push(body);return new Promise(()=>{})}};
  vm.runInNewContext(block('var subPath =','function bindOptionHelp(')+
    'subEditor={d,data:{currentSession:()=>true,writable:true},seasonSummary:otherSeasonSummary(d,[])}; saveSubscription()',env);
  assert.deepEqual(structuredClone(calls[0].confirmedSeasons),[{id:'102',season:2,episodes:1}]);
});

test('暂停订阅保留补季确认范围，恢复时新增季不能自动混入；旧请求仍兼容',async t=>{
  const {sub,catalog,pending}=fixture(t);
  const confirmedSeasons=[{id:'102',season:2,episodes:1}];
  await sub.save(0,{source,id:'101',includeSeasons:true,enabled:false,confirmedSeasons});
  sub.retryStarted(source,'101');await sub.scan();
  assert.equal(sub.list(0)[0].status,'paused');assert.deepEqual(pending,[]);
  catalog.detail=async(s,id)=>({...base,id,seasons:[...seasons,{id:'104',season:4,episodes:1,playable:true}]});
  await sub.save(0,{source,id:'101',enabled:true});await sub.scan();
  assert.deepEqual(pending,['102']);
  const old=fixture(t);
  await old.sub.save(0,{source,id:'101',includeSeasons:true});
  assert.deepEqual(old.sub.list(0).map(row=>row.id).sort(),['101','102','103']);
});

test('已取消的子季即使在另一父季的补季确认范围内也不会重建，明确重订才解除',async t=>{
  const {sub,pending}=fixture(t);
  await sub.save(0,{source,id:'102',enabled:false});
  sub.remove(0,source,'102');
  assert.equal(sub.seasonExcluded(0,'102'),true);
  await sub.save(0,{source,id:'101',includeSeasons:true,confirmedSeasons:[{id:'102',season:2,episodes:1}]});
  await sub.scan();
  assert.deepEqual(pending,[]);
  assert.deepEqual(sub.list(0).map(s=>s.id),['101']);
  await sub.save(0,{source,id:'102',enabled:false});
  assert.equal(sub.seasonExcluded(0,'102'),false);
});
