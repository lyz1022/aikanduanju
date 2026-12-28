import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createCatalog } from "../catalog.mjs";
import { openDb } from "../db.mjs";
import { createSubscriptions } from "../subscriptions.mjs";

const source="hongguo", id="7693116513452035134", period=3*3600000;
const template={source,id,template:"seasons",intervalHours:3};
const custom={source,id,template:"custom",autoSeasons:true,quality:"720p",intervalHours:3};
const live=(id,season,episodes=2)=>({id,season,episodes,playable:true,title:"同名测试剧"});
const prior=live("7500000000000000001",1), parent=live(id,2,142);
const next=live("7700000000000000003",3), later=live("7700000000000000004",4);
const episodes=key=>Array.from({length:key===id?142:2},(_,i)=>({
  id:String(BigInt(key)+BigInt((i+1)*100)),name:"第 "+(i+1)+" 集",number:i+1
}));

function fixture(t,official){
  const dir=mkdtempSync(path.join(tmpdir(),"aikan-defer-"));
  let time=1_000_000, db;
  const f={rows:[],patch:{},child:{},calls:[],jobs:[]};
  const catalog=official??{async detail(source,key,opts){
    f.calls.push({source,key,opts});
    const list=episodes(key);
    return structuredClone({source,id:key,builtin:true,title:"同名测试剧",finished:true,
      subscriptionComplete:true,episodes:list,totalEpisodes:list.length,seasonLookupOk:true,
      seasons:f.rows,...(!f.rows.length&&{noSeasonTable:true}),...(key===id?f.patch:f.child)});
  }};
  const downloads={
    async inspectSeries(_,key){
      return {done:key===id?episodes(id).map(e=>e.id):[],failed:[],canceled:[],...f.files};
    },
    async create(job){f.jobs.push(job);}
  };
  f.restart=()=>{
    f.sub?.stop();
    db?.close();
    db=openDb(dir);
    f.sub=createSubscriptions({db,catalog,downloads,now:()=>time});
  };
  f.restart();
  t.after(()=>{f.sub.stop();db.close();rmSync(dir,{recursive:true,force:true});});
  f.item=(key=id)=>f.sub.list(0).find(s=>s.id===key);
  f.tick=async(ms=period)=>{time+=ms;await f.sub.scan();};
  return f;
}

test("红果详情仅传递官方明确空表，定时追季需核验上游实际返回的剧号",async t=>{
  let result, wrongId=false;
  const catalog=createCatalog({
    sources:{get:key=>({id:key,type:"builtin",builtin:true})},
    provider:{
      async detail(key){
        const list=episodes(key);
        return {id:wrongId?prior.id:key,title:"同名测试剧",completionTotal:list.length,
          completionBadge:"全"+list.length+"集",episodes:list};
      },
      async seriesSeasons(_,{evidence}){
        return evidence?result:result.value;
      }
    }
  });
  const f=fixture(t,catalog);
  for(result of [{value:[],rejected:true,noSeasonTable:true},{value:[]},{value:[{}]},
    {value:[{vod_id:id,season:1,vod_episodes:142}]},
    {value:[{vod_id:id,season:1,vod_episodes:142,playable:true}],noSeasonTable:true}]){
    const d=await catalog.detail(source,id);
    assert.ok(!d.noSeasonTable);
    await assert.rejects(f.sub.preview(0,template),{code:"BAD_INPUT"});
  }
  result={value:[],noSeasonTable:true};
  const d=await catalog.detail(source,id);
  assert.deepEqual([d.seasonLookupOk,d.noSeasonTable,d.seasons,d.subscriptionComplete],[true,true,[],true]);
  const p=await f.sub.preview(0,template);
  await f.sub.save(0,{...template,previewId:p.previewId});
  result={value:[parent,next].map(s=>({...s,vod_id:s.id,vod_episodes:s.episodes}))};
  wrongId=true;
  await f.tick();
  assert.equal(f.sub.list(0).length,1);
  wrongId=false;
  await f.tick();
  await f.sub.scan();
  assert.deepEqual(f.jobs.map(j=>j.id),[next.id]);
});

test("官方明确无季表的 142 集完结剧可预览并保存追季模板，重启后仍按原周期检查",async t=>{
  const f=fixture(t);
  const p=await f.sub.preview(0,template);
  assert.equal(p.waitingSeasonTable,true);
  assert.deepEqual([p.episodes,p.seasons,p.additional,p.prefs.autoSeasons],[142,1,0,true]);
  assert.equal(f.sub.list(0).length,0);
  const item=await f.sub.save(0,{...template,previewId:p.previewId});
  assert.equal(item.waitingSeasonTable,true);
  assert.deepEqual([item.done,item.total,item.finished,item.includeSeasons],[142,142,true,false]);
  assert.equal(item.policy.actions.autoSeasons,true);
  assert.equal(item.nextCheckAt-item.lastCheckAt,period);
  f.restart();
  const calls=f.calls.length;
  assert.equal(f.item().waitingSeasonTable,true);
  await f.tick(period-1);
  assert.equal(f.calls.length,calls);
  await f.tick(1);
  assert.equal(f.calls.length,calls+1);
  assert.equal(f.item().lastCheckAt,item.nextCheckAt);
  assert.equal(f.item().nextCheckAt,item.nextCheckAt+period);
  assert.deepEqual(f.sub.list(0).map(s=>s.id),[id]);
  assert.deepEqual(f.jobs,[]);
});

test("已有单季订阅自定义开启追季，首次见到完整季表就追已上线的后续季，不补早期季",async t=>{
  const f=fixture(t);
  await f.sub.save(0,{source,id});
  assert.ok(!f.item().waitingSeasonTable);
  const item=await f.sub.save(0,custom);
  assert.equal(item.waitingSeasonTable,true);
  f.restart();
  f.rows=[next,parent,prior];
  await f.tick();
  assert.ok(!f.item().waitingSeasonTable);
  assert.equal(f.sub.has(0,source,prior.id),false);
  const child=f.item(next.id);
  assert.deepEqual([child.seasonParent,child.seasonNumber,child.seasonPending,child.autoSeasons],[id,3,true,false]);
  assert.deepEqual(f.jobs,[]);
  f.restart();
  await f.sub.scan();
  assert.deepEqual(f.jobs.map(j=>[j.source,j.id,j.episodeIds,j.quality,j.shouldRun()]),
    [[source,next.id,episodes(next.id).map(e=>e.id),"720p",true]]);
  assert.ok(f.calls.some(c=>c.source===source&&c.key===next.id&&c.opts.freshSeason));
  assert.equal(f.sub.list(0).length,2);
});

test("追季模板只接受可信空表，不能顺带补其他季，确认前季表变化需重新预览",async t=>{
  const f=fixture(t);
  for(const patch of [
    {seasonLookupOk:false},{seasonLookupOk:undefined},{noSeasonTable:undefined},
    {noSeasonTable:false},{builtin:false},{numberConflict:true},{directoryPending:true},
    {provisional:true},{countDisputed:true},{seasons:[next]},{source:"hema"},{id:next.id},
  ]){
    f.patch=patch;
    await assert.rejects(f.sub.preview(0,template),{code:"BAD_INPUT"},Object.keys(patch).join());
  }
  f.patch={};
  await assert.rejects(f.sub.preview(0,{...template,includeSeasons:true}),{code:"BAD_INPUT"});
  const p=await f.sub.preview(0,template);
  f.rows=[parent,next];
  await assert.rejects(f.sub.save(0,{...template,previewId:p.previewId}),{code:"BUSY"});
  assert.equal(f.sub.list(0).length,0);
  assert.deepEqual(f.jobs,[]);
});

test("初查失败或缺少明确空表证据不能把恢复后已有的季当作新增",async t=>{
  for(const patch of [{seasonLookupOk:false,noSeasonTable:undefined},{noSeasonTable:undefined}]){
    const f=fixture(t);
    f.patch=patch;
    const item=await f.sub.save(0,custom);
    assert.ok(!item.waitingSeasonTable);
    f.restart();
    f.patch={};
    f.rows=[parent,next];
    await f.tick();
    assert.equal(f.sub.has(0,source,next.id),false);
    f.rows.push(later);
    await f.tick();
    await f.sub.scan();
    assert.deepEqual(f.jobs.map(j=>j.id),[later.id]);
  }
});

test("初查失败后先核实官方空表，再出现的新季可以正常追踪",async t=>{
  const f=fixture(t);
  f.patch={seasonLookupOk:false,noSeasonTable:undefined};
  const item=await f.sub.save(0,custom);
  assert.ok(!item.waitingSeasonTable);
  f.patch={};
  await f.tick();
  assert.equal(f.item().waitingSeasonTable,true);
  f.restart();
  f.rows=[parent,next];
  await f.tick();
  await f.sub.scan();
  assert.deepEqual(f.jobs.map(j=>j.id),[next.id]);
});

test("已有可信季表的追季模板保留首次基准，后续空表和重启不使旧季变成新增",async t=>{
  const f=fixture(t);
  f.rows=[parent,next,prior];
  const p=await f.sub.preview(0,template);
  const item=await f.sub.save(0,{...template,previewId:p.previewId});
  assert.ok(!item.waitingSeasonTable);
  assert.equal(f.sub.list(0).length,1);
  f.rows=[];
  await f.tick();
  f.restart();
  f.rows=[prior,parent,next,later];
  await f.tick();
  await f.sub.scan();
  assert.deepEqual(f.jobs.map(j=>j.id),[later.id]);
  assert.equal(f.sub.list(0).length,2);
});

test("首次季表仅有预约时不派发，按周期确认上线后再追，保留手动取消的分集",async t=>{
  const f=fixture(t);
  await f.sub.save(0,custom);
  f.rows=[parent,{...next,episodes:0,status:"预计2月9日上线",playable:false}];
  await f.tick();
  assert.match(f.item().message,/第 3 季预计2月9日上线/);
  assert.ok(!f.item().waitingSeasonTable);
  assert.equal(f.sub.list(0).length,1);
  assert.deepEqual(f.jobs,[]);
  f.restart();
  f.rows=[parent,next];
  const [first,second]=episodes(next.id);
  f.files={canceled:[first.id]};
  await f.tick();
  assert.doesNotMatch(f.item().message,/预计2月9日上线/);
  await f.sub.scan();
  assert.deepEqual(f.jobs.map(j=>[j.id,j.episodeIds]),[[next.id,[second.id]]]);
});

test("可播标记与状态或集数矛盾时不建订阅，也不能记成旧季导致恢复后漏追",async t=>{
  for(const patch of [{status:"待上线"},{episodes:0},{episodes:undefined}]){
    const f=fixture(t);
    await f.sub.save(0,custom);
    f.rows=[parent,{...next,...patch}];
    await f.tick();
    assert.equal(f.sub.has(0,source,next.id),false,JSON.stringify(patch));
    f.restart();
    f.rows=[parent,next];
    await f.tick();
    await f.sub.scan();
    assert.deepEqual(f.jobs.map(j=>j.id),[next.id],JSON.stringify(patch));
  }
});

test("等待中遇到同名异剧、来源不符、失败或冲突的季表不能扩订，恢复后不漏追",async t=>{
  const f=fixture(t);
  await f.sub.save(0,custom);
  f.rows=[parent,next];
  for(const patch of [
    {id:prior.id},{source:"hema"},{builtin:false},{seasons:[prior,next]},{seasonLookupOk:false},
    {seasons:[parent,next,next]},{seasons:[parent,next,{...later,season:next.season}]},
    {seasons:[parent,{...next,id:"bad"}]},{seasons:[{...parent,playable:false},next]},
    {numberConflict:true},{directoryPending:true},{provisional:true},{countDisputed:true},
  ]){
    f.patch=patch;
    await f.tick();
    assert.equal(f.sub.list(0).length,1,JSON.stringify(patch));
    assert.deepEqual(f.jobs,[]);
  }
  f.restart();
  f.patch={};
  await f.tick();
  await f.sub.scan();
  assert.deepEqual(f.jobs.map(j=>j.id),[next.id]);
});

test("当前季改号待核时不能追季，子表归属或上线信息不符时不能下载",async t=>{
  const f=fixture(t);
  await f.sub.save(0,custom);
  f.rows=[parent,next];
  f.files={orderPending:true};
  await f.tick();
  assert.equal(f.sub.list(0).length,1);
  f.files={};
  await f.tick();
  assert.equal(f.item(next.id).seasonPending,true);
  f.patch={seasons:[parent]};
  await f.sub.scan();
  assert.deepEqual(f.jobs,[]);
  f.patch={};
  for(const child of [
    {seasons:[next]},{seasons:[{...parent,season:1},next]},{seasons:[parent,{...next,season:4}]},
    {seasonLookupOk:false},{directoryPending:true,numberConflict:true},{builtin:false},
    {seasons:[parent,{...next,status:"待上线"}]},{seasons:[parent,{...next,episodes:0}]},
  ]){
    f.child=child;
    await f.sub.check(0,source,next.id);
    assert.deepEqual(f.jobs.map(j=>j.id),[],JSON.stringify(child));
  }
  f.child={};
  await f.sub.check(0,source,next.id);
  assert.deepEqual(f.jobs.map(j=>j.id),[next.id]);
});

test("等待期间暂停并重启不巡检，恢复后仍追季，子季主动退订不重建",async t=>{
  const f=fixture(t);
  await f.sub.save(0,custom);
  await f.sub.save(0,{source,id,enabled:false});
  f.restart();
  const count=f.calls.length;
  f.rows=[parent,next];
  await f.tick();
  assert.equal(f.calls.length,count);
  assert.equal(f.item().status,"paused");
  assert.equal(f.sub.list(0).length,1);
  await f.sub.save(0,{source,id,enabled:true});
  await f.sub.scan();
  assert.deepEqual(f.jobs.map(j=>j.id),[next.id]);
  f.sub.remove(0,source,next.id);
  assert.equal(f.jobs[0].shouldRun(),false);
  f.restart();
  await f.tick();
  await f.sub.scan();
  assert.equal(f.sub.has(0,source,next.id),false);
  assert.equal(f.jobs.length,1);
});

test("等待期间关闭追季后重新开启只追之后新增的季，父季取消后不再派发",async t=>{
  const f=fixture(t);
  await f.sub.save(0,custom);
  const off=await f.sub.save(0,{source,id,autoSeasons:false});
  assert.ok(!off.waitingSeasonTable);
  f.restart();
  f.rows=[parent,next];
  await f.sub.save(0,custom);
  assert.equal(f.sub.has(0,source,next.id),false);
  f.rows.push(later);
  await f.tick();
  assert.equal(f.item(later.id).seasonPending,true);
  f.sub.remove(0,source,id);
  f.restart();
  await f.tick();
  assert.deepEqual(f.jobs,[]);
  assert.equal(f.sub.has(0,source,id),false);
});
