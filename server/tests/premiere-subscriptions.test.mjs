import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openDb} from '../db.mjs';
import {UserStore} from '../users.mjs';
import {createSubscriptions} from '../subscriptions.mjs';
import {createAccountLibrary} from '../account-library.mjs';
import {createServer} from '../http.mjs';
import {createNoticeCenter} from '../notice-center.mjs';
import {parseReminder,firstTitleKey} from '../hongguo-reminder.mjs';
import {fail} from '../errors.mjs';

const source='hongguo',id='7704627482745375806',otherId='7678321030590385176';
const title='魂武大陆，我的老婆是女帝！第一季',name='魂武大陆，我的老婆是女帝';
const date='预计1月3日上线',hour=3600000;
const reserve={source,id,premiere:true,template:'custom',delivery:'auto',autoUpdate:true,autoSeasons:true};
const pending=(releaseText=date)=>({source,id,builtin:true,title,playable:false,episodes:[],lines:[],seasons:[],
  premiere:{status:'upcoming',releaseText,origin:'reminder'}});
const live=(n=2)=>({source,id,builtin:true,title:name,seasonLookupOk:true,noSeasonTable:true,seasons:[],
  episodes:Array.from({length:n},(_,i)=>({name:'第 '+(i+1)+' 集',id:String(501000000001+i)})),totalEpisodes:n});

function fixture(t){
  const root=mkdtempSync(join(tmpdir(),'aikan-premiere-'));
  const db=openDb(root),users=new UserStore(db);
  const primary=users.register('main_account','example-pass').user.id;
  const access={primaryId:()=>primary,primary:u=>u===primary,can:()=>true,profile:()=>({platforms:[source]})};
  db.exec('CREATE TABLE family_primary (id INTEGER PRIMARY KEY,uid INTEGER)');
  db.prepare('INSERT INTO family_primary VALUES(1,?)').run(primary);
  const data={now:Date.UTC(2026,11,29,8),detail:pending(),calls:[],media:{done:[],canceled:[],failed:[]},
    events:[],tasks:[],items:[],observe:true,queue:true};
  const catalog={
    async detail(s,k,options){
      data.calls.push({s,k,options});
      if(data.error)throw data.error;
      if(data.wait)await data.wait;
      return structuredClone(data.detail);
    },
    async searchTitles(s){
      if(data.searchWait)await data.searchWait;
      return {source:s,items:data.items};
    },
  };
  const downloads={shelfTasks:()=>[],inspectSeries:async()=>structuredClone(data.media),
    create:async body=>{assert(body.shouldRun());data.tasks.push(body);data.media.active=true;}};
  const library=createAccountLibrary({db,access,downloads});
  const now=()=>data.now;
  const start=()=>createSubscriptions({db,catalog,downloads,now,mayObserve:()=>data.observe,mayQueue:()=>data.queue,
    onPremiere:e=>{if(data.failNotify)throw new Error('模拟收件箱暂不可写');data.events.push(e);data.center.premiere(e);}});
  data.sub=start();
  data.center=createNoticeCenter({db,downloads,subscriptions:data.sub,access,now,can:()=>true,localScope:()=>()=>false});
  t.after(()=>{data.sub.stop();data.center.stop();db.close();rmSync(root,{recursive:true,force:true});});
  return Object.assign(data,{db,primary,library,users,catalog,start,downloads,actions:()=>data.events.map(e=>e.action),
    check:()=>data.sub.check(0,source,id),read:()=>data.sub.list(0)[0]});
}

test('分享页只认同号、零正片且有显式预约标志的首播；通用“敬请期待”和预告不作证据',()=>{
  function sample(patch={},params={}){
    const linkParams={schemeParams:{video_id:id,vs_id_type:'1',video_series_id:'',...params}};
    const video_detail_data={title,series_subtitles:[date,'64.2万人预约'],
      series_episode_info:{episode_cnt:0,episode_total_cnt:0,series_status:1},...patch};
    const loaderData={'video-remind-share_page':{linkParams,pageData:{BaseResp:{StatusCode:0},video_detail_data}}};
    return parseReminder('<script async>_ROUTER_DATA = '+JSON.stringify({loaderData})+';\nfunction runWindowFn(){}</script>',id);
  }
  assert.equal(sample().premiere.releaseText,date);
  assert.equal(sample({series_subtitles:['15人预约']}).premiere.releaseText,'');
  assert.equal(sample({series_subtitles:['即将上线，敬请期待']}),null);
  assert.equal(sample({},{video_id:otherId}),null);
  assert.equal(sample({},{vs_id_type:1}),null);
  assert.equal(sample({series_episode_info:{episode_cnt:2,episode_total_cnt:2,series_status:1}}),null);
  assert.equal(firstTitleKey(title),firstTitleKey(name));
  for(const s of [name+'第二季','预告：'+name,'一品布衣6：逐鹿篇','家里家外3',name+'第六部'])assert(!firstTitleKey(s));
});

test('隔离库从 0 集预约到改期、跨年到期、有效正片和后续追更，不误领同名或重复入队',async t=>{
  const f=fixture(t);
  const first=await f.sub.save(0,{...reserve,title:'伪造',cover:'无效',fillMissing:false,intervalHours:3});
  assert.equal(first.title,title);
  assert.equal(first.effectiveIntervalHours,6);
  assert.equal(first.triage.kind,'premiere');
  assert.equal(first.total,0);
  assert.equal(f.library.owns(f.primary,source,id),false);
  assert.equal(f.db.prepare('SELECT enabled FROM subscriptions').get().enabled,0);
  assert.deepEqual(f.actions(),['reserved']);
  f.sub.stop();
  f.sub=f.start();
  assert.equal(f.sub.hasPremiere(0,id),true);
  f.now+=6*hour;
  f.detail=pending('预计12月30日上线');
  await f.sub.scan();
  assert.equal(f.read().premiere.previousText,date);
  assert.equal(f.read().effectiveIntervalHours,1);
  await f.check();
  assert.deepEqual(f.actions(),['reserved','date']);
  f.error=fail('NOT_FOUND','未取得正片');
  await f.check();
  assert(f.read().premiere.stale);
  delete f.error;
  f.detail=pending('');
  await f.check();
  assert.equal(f.read().premiere.releaseText,'预计12月30日上线');
  f.detail={...live(),id:otherId};
  await f.check();
  assert.equal(f.read().premiere.status,'review');
  assert.equal(f.tasks.length,0);
  f.detail=live();
  f.now+=hour;
  await f.sub.scan();
  assert.equal(f.read().premiere,undefined);
  assert(f.read().premieredAt);
  assert.equal(f.read().waitingSeasonTable,true);
  assert(f.library.owns(f.primary,source,id));
  assert.deepEqual(f.tasks[0].episodeIds,live().episodes.map(e=>e.id));
  assert.deepEqual(f.actions(),['reserved','date','review','released','queued']);
  assert(f.center.list(f.primary).items.some(i=>i.subtitle.includes('新剧已加入下载队列')));
  f.media.active=false;f.media.done=f.tasks[0].episodeIds;
  await f.check();
  f.detail=live(3);
  await f.check();
  assert.equal(f.tasks.length,2);
  assert.deepEqual(f.tasks[1].episodeIds,[live(3).episodes[2].id]);
  assert.equal(f.actions().filter(v=>v==='queued').length,1);
});

test('已播近名、预览编号、重复 ID、缺口、错季和待核目录均不能直接派发',async t=>{
  const f=fixture(t),d=live(),eps=d.episodes;
  for(const bad of [live(),{...pending(),source:'xifan'},{...pending(),builtin:false},
    {...pending(),title:name+'第二季'},{...pending(),id:otherId}]){
    f.detail=bad;
    await assert.rejects(f.sub.save(0,reserve));
  }
  f.detail=pending('');
  await assert.rejects(f.sub.save(0,{source,id}));
  await assert.rejects(f.sub.save(0,{...reserve,source:'hema'}));
  await f.sub.save(0,reserve);
  f.detail=pending();
  await f.check();
  assert.equal(f.read().premiere.change,'specified');
  for(const patch of [{episodes:[eps[0],eps[0]]},{episodes:[{...eps[0],id:'v1_preview'},eps[1]]},
    {numberConflict:true},{countDisputed:true},{provisional:true},{gapRanges:[[3,4]]},{directoryPending:true},
    {title:'同名作品新版本'},{title:name+'第二季'},{seasonLookupOk:false},{noSeasonTable:false},
    {seasons:[{id,season:2,episodes:2,playable:true}],noSeasonTable:false}]){
    f.detail={...d,...patch};
    await f.check();
    assert.equal(f.read().premiere.status,'review');
    assert.equal(f.tasks.length,0);
  }
  f.detail={...d,seasons:[{id,season:1,episodes:2,playable:true}],noSeasonTable:false};
  f.media.canceled=[eps[1].id];
  await f.check();
  assert.deepEqual(f.tasks[0].episodeIds,[eps[0].id]);
});

test('提醒模式与暂停不会认领本地视频，撤权和删除阻止迟到的首播任务',async t=>{
  const f=fixture(t);
  await f.sub.save(0,{...reserve,delivery:'notify'});
  await f.sub.save(0,{source,id,premiere:true,enabled:false,delivery:'notify'});
  f.detail=live();f.now+=24*hour;
  await f.sub.scan();
  assert.equal(f.read().status,'paused');
  await f.sub.save(0,{source,id,premiere:true,enabled:true,delivery:'notify'});
  assert.deepEqual(f.actions(),['reserved','released']);
  assert(!f.library.owns(f.primary,source,id));
  f.sub.remove(0,source,id);
  f.detail=pending();
  await f.sub.save(0,reserve);
  f.detail=live();
  f.observe=false;f.now+=24*hour;
  await f.sub.scan();
  assert(f.read().premiere);
  f.observe=true;
  let unblock;
  f.wait=new Promise(r=>unblock=r);
  const request=f.check();
  await new Promise(r=>setImmediate(r));
  f.sub.remove(0,source,id);
  unblock();
  await assert.rejects(request);
  assert.equal(f.sub.list(0).length,0);
  assert.equal(f.tasks.length,0);
  assert.equal(f.sub.seasonExcluded(0,id),true);
});

test('心愿按账号保存，手动确认候选前不授权订阅，不保留分享参数',async t=>{
  const f=fixture(t);
  const user=f.users.register('member_1','example-pass').user.id;
  const act=(action,title,key,owner=0)=>f.sub.wish(owner,{action,title,key,source});
  const direct=await act('resolve',id);
  assert.equal(direct.item.id,id);
  assert(f.calls[0].options.premiereLookup);
  for(const value of ['https://example.com/?uid=test','schemeParams=sensitive','https://novelquickapp.com/'])
    await assert.rejects(act('add',value));
  f.items=[pending(),{...live(),id:otherId},{...live(),id:'112111000000',title:name+'第2季'}];
  const {wishes:[w]}=await act('add',name);
  assert.deepEqual(w.candidates.map(c=>c.id),[id,otherId]);
  assert.deepEqual(f.actions(),['candidate']);
  assert.equal(f.sub.list(0).length,0);
  await act('check',null,w.key);
  assert.deepEqual(f.actions(),['candidate']);
  assert.equal(f.sub.wishes(user).length,0);
  await assert.rejects(act('remove',null,w.key,user));
  await assert.rejects(f.sub.save(user,{...reserve,wishKey:w.key}));
  await act('pause',null,w.key);
  await assert.rejects(f.sub.save(0,{...reserve,wishKey:w.key}));
  await act('resume',null,w.key);
  await f.sub.save(0,{...reserve,wishKey:w.key});
  assert.deepEqual(f.sub.wishes(0),[]);
  assert.equal(f.tasks.length,0);
});

test('首播首次复核时多个季已同时上线，仍由订阅设置和用户排除决定是否追季',async t=>{
  const second='7704627482745375901';
  for(const [follow,exclude] of [[true,false],[false,false],[true,true]]){
    const f=fixture(t);
    if(exclude){
      f.detail={...live(),id:second,title:name+'第二季'};
      await f.sub.save(0,{source,id:second,delivery:'notify'});
      f.sub.remove(0,source,second);
    }
    f.detail=pending();
    await f.sub.save(0,{...reserve,autoSeasons:follow});
    const seasons=[{id,season:1,episodes:2,playable:true},{id:second,season:2,episodes:1,playable:true}];
    f.detail={...live(),noSeasonTable:false,seasons};
    await f.check();
    assert.equal(f.sub.has(0,source,second),follow&&!exclude);
    assert.equal(f.tasks.length,1);
    if(follow&&!exclude){
      f.detail={...live(1),id:second,noSeasonTable:false,seasons:[seasons[1]]};
      await f.sub.check(0,source,second);
      assert.equal(f.tasks.length,1,'对方季表缺少第一季，不能直接下载');
    }
  }
});

test('预约通知暂时写入失败时可跨重启重投，不重下，不向已取消的预约补发',async t=>{
  const f=fixture(t);
  f.failNotify=true;
  await f.sub.save(0,reserve);
  f.detail=live();
  await f.check();
  assert.equal(f.tasks.length,1);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM hongguo_notice_retry').get().n,3);
  f.sub.stop();f.sub=f.start();
  f.failNotify=false;
  f.now+=2*60000;
  await f.sub.scan();
  await f.sub.scan();
  assert.deepEqual(f.actions(),['reserved','released','queued']);
  assert.equal(f.tasks.length,1);
  assert.equal(f.center.list(f.primary).items.filter(i=>i.kind==='premiere').length,3);
  f.sub.remove(0,source,id);
  f.failNotify=true;
  f.detail=pending();
  await f.sub.save(0,reserve);
  f.sub.remove(0,source,id);
  f.failNotify=false;f.now+=hour;
  await f.sub.scan();
  assert.equal(f.actions().length,3);
  assert.equal(f.center.list(f.primary).items.length,0);
});

test('心愿候选跨重启可打开，不完整检索不移除旧候选，删除后旧请求不能写回',async t=>{
  const f=fixture(t);
  f.items=[pending()];
  const {wishes:[w]}=await f.sub.wish(0,{source,action:'add',title:name});
  f.sub.stop();f.sub=f.start();
  assert(f.sub.hasPremiere(0,id));
  f.catalog.searchTitles=async()=>({source,partial:true,items:[{...live(),id:otherId}]});
  await f.sub.wish(0,{source,action:'check',key:w.key});
  assert(f.sub.hasPremiere(0,id));
  let unblock;
  f.catalog.searchTitles=()=>new Promise(r=>unblock=()=>r({source,items:[pending()]}));
  const check=f.sub.wish(0,{source,action:'check',key:w.key});
  await f.sub.wish(0,{source,action:'remove',key:w.key});
  unblock();
  await check;
  assert.deepEqual(f.sub.wishes(0),[]);
  assert.equal(f.sub.hasPremiere(0,id),false);
  assert.equal(f.sub.has(0,source,id),false);
});

test('HTTP 预约详情重开、核对剧号、正式订阅与错误会话隔离',async t=>{
  const f=fixture(t),token='site-test';
  const server=createServer({subscriptions:f.sub,token,webDir:process.cwd(),catalog:f.catalog,
    users:f.users,downloads:f.downloads,sources:{get:s=>s===source?{builtin:true}:null},provider:{}});
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  t.after(()=>server.close());
  const base='http://127.0.0.1:'+server.address().port;
  const api=(path,body,key)=>fetch(base+'/api/'+path,{method:body?'POST':'GET',headers:{
    'content-type':'application/json',authorization:'Bearer '+token,origin:base,...(key&&{'x-auth-token':key})},
    body:body?JSON.stringify(body):undefined});
  const data={source,action:'resolve',title:id};
  assert.equal((await api('subscriptions/wishes',data,'bad-session')).status,401);
  assert.equal((await (await api('subscriptions/wishes',data)).json()).item.id,id);
  assert.equal((await api('subscriptions',reserve)).status,200);
  const list=await (await api('subscriptions')).json();
  assert.equal(list.items[0].premiere.releaseText,date);
  assert.deepEqual(list.wishes,[]);
  const page=await api('detail?source='+source+'&id='+id);
  assert.equal(page.status,200);
  assert(f.calls.at(-1).options.premiereLookup);
});
