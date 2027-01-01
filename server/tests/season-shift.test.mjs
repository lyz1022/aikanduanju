import test from "node:test";
import assert from "node:assert/strict";
import { verifySeasonShift, seasonShiftMatches } from "../season-shift.mjs";

const source="hongguo";
const id=n=>String(7310000000000000000n+BigInt(n));
const live=(key,season,episodes=3)=>({id:id(key),season,episodes,playable:true,status:""});
const pending={...live(21,20,0),playable:false,status:"待上线"};
const first=live(1,1),special=live(20,21);

function task(row,start=1){
  return {source,seriesId:row.id,totalEpisodes:row.episodes,
    episodes:Array.from({length:row.episodes},(_,index)=>({
      epId:id(1000*row.season+index),index,number:start+index,status:"done"
    }))};
}

function fixture(count=3,start=1){
  const row={...special,episodes:count};
  const rows=[row,first,pending],calls=[];
  const previous=[{id:first.id,season:1},{id:row.id,season:20,episodes:count}];
  const tasks=[task(row,start)];
  const details=new Map();
  function addDetail(target,t){
    const detail={source,id:target.id,builtin:true,seasonLookupOk:true,seasons:structuredClone(rows).reverse(),
      totalEpisodes:target.episodes,numberStart:t.episodes[0].number,
      episodes:t.episodes.map(({epId,number})=>({id:epId,name:"第 "+number+" 集"}))};
    details.set(target.id,detail);
    return detail;
  }
  const detail=addDetail(row,tasks[0]);
  const load=async key=>{calls.push(key);return details.get(key);};
  return {rows,firstId:first.id,previous,tasks,load,detail,calls,addDetail};
}

test("同剧号特别篇从第20季移到第21季，只反查原剧号，99集可由多个选集和补集记录共同证明",async()=>{
  const f=fixture(99);
  const [old]=f.tasks;
  f.tasks=[{...old,episodes:old.episodes.filter(e=>e.index%2===1)},
    {...old,episodes:old.episodes.filter(e=>e.index%2===0)},
    {...old,episodes:[{...old.episodes[1],status:"failed"}]},
    {...old,source:"other",episodes:[]},{...old,seriesId:first.id,recovered:true}];
  const before=structuredClone([f.rows,f.previous,f.tasks,f.detail]);
  const proof=await verifySeasonShift(f);
  assert.deepEqual(f.calls,[special.id]);
  assert.deepEqual(proof,{moves:new Map([[special.id,{from:20,to:21,detail:f.detail}]])});
  assert.equal(seasonShiftMatches({...f,...proof}),true);
  assert.deepEqual([f.rows,f.previous,f.tasks,f.detail],before);
});

test("无改号无需反查，未入库历史和缺席的旧剧号均不能凭同名或同季补齐",async()=>{
  const f=fixture();
  f.rows[0]={...special,season:20};
  f.rows.pop();
  f.tasks=[];
  assert.deepEqual(await verifySeasonShift(f),{moves:new Map()});
  f.rows[0]={...f.rows[0],id:pending.id,title:"同名特别篇"};
  f.previous[1].title="同名特别篇";
  assert.equal(await verifySeasonShift(f),null);
  assert.deepEqual(f.calls,[]);
});

test("允许历史未覆盖首季、多季同时改号和跨季连续原集号，任一独立详情失败整组不通过",async()=>{
  const f=fixture(3,201);
  f.previous=[{id:special.id,season:20}];
  const next=live(22,22);
  f.rows.push(next);
  f.previous.push({id:next.id,season:21});
  f.tasks.push(task(next));
  f.detail.seasons=structuredClone(f.rows);
  const second=f.addDetail(next,f.tasks[1]);
  const proof=await verifySeasonShift(f);
  assert.deepEqual([...proof.moves].map(([key,{from,to}])=>[key,from,to]),[[special.id,20,21],[next.id,21,22]]);
  assert.deepEqual(f.calls,[special.id,next.id]);
  second.episodes[1].id=id(888);
  assert.equal(await verifySeasonShift(f),null);
  assert.equal(seasonShiftMatches({...f,...proof}),false);
});

test("换组、首季漂移、剧号或季号重复、已播行消失、改号季下架或集数变化均不反查",async()=>{
  const f=fixture();
  const old=f.previous[1];
  for(const patch of [
    {firstId:id(9)}, {firstId:Number(first.id)}, {rows:[]}, {previous:[]}, {previous:null},
    {rows:[{...first,season:2},special]}, {rows:[special,pending]}, {rows:[special,first,first]},
    {rows:[special,first,{...pending,season:21}]}, {rows:[special,first,{...pending,id:special.id}]},
    {rows:[special,first,{...pending,source:"other"}]}, {rows:[special,first,{...pending,season:1000}]},
    {rows:[{...special,playable:false},first]}, {rows:[{...special,status:"待上线"},first]},
    {rows:[special,{...first,playable:false,episodes:0}]}, {rows:[special,first,{...pending,id:Number(pending.id)}]},
    {previous:[old,old]}, {previous:[old,{...old,id:pending.id}]},
    {previous:[old,{id:id(33),season:3}]}, {previous:[{...old,episodes:4}]}
  ]){
    assert.equal(await verifySeasonShift({...f,...patch}),null,JSON.stringify(patch));
  }
  assert.deepEqual(f.calls,[]);
});

test("仅局部分集、编号冲突、恢复档案、跨源或未核实的历史均拒绝",async()=>{
  const f=fixture();
  const [old]=f.tasks;
  const [a,b,c]=old.episodes;
  for(const tasks of [
    undefined, [], [{...old,source:"other"}], [{...old,recovered:true}], [{...old,builtin:false}],
    [{...old,episodes:[a,b]}], [{...old,episodes:[a,b,b,c]}],
    [old,{...old,episodes:[{...a,epId:id(234)}]}], [old,{...old,episodes:[{...a,number:7}]}],
    ...[{index:-1},{index:undefined},{index:"0"},{number:0},{epId:Number(a.epId)},{status:"failed"},
        {superseded:true},{provisional:true},{numberConflict:true}].map(change=>[{...old,episodes:[{...a,...change},b,c]}])
  ]){
    assert.equal(await verifySeasonShift({...f,tasks}),null,JSON.stringify(tasks));
  }
  assert.deepEqual(f.calls,[]);
});

test("同名、同集数或 ID 集合相同都不足以替代两张完整季表和逐集同序核对",async()=>{
  const f=fixture();
  const [a,b,c]=f.detail.episodes;
  for(const change of [
    {source:"other"},{id:pending.id},{seasonLookupOk:undefined},{noSeasonTable:true},{builtin:false},
    {orderPending:true},{provisional:true},{directoryPending:true},{numberConflict:true},{countDisputed:true},
    {totalEpisodes:4},{declaredEpisodes:1},{gapRanges:[[1,1]]},{numberStart:2},
    {seasons:[first,special]}, {seasons:[first,special,{...pending,status:"预计1月上线"}]},
    {seasons:[first,special,{...pending,source:"other"}]}, {seasons:[first,pending,{...special,season:22}]},
    {episodes:[a,c]}, {episodes:[a,c,b]}, {episodes:[a,b,{...c,id:b.id}]},
    {episodes:[{...a,id:b.id},{...b,id:a.id},c]}, {episodes:[a,{...b,id:id(234)},c]},
    {episodes:[a,{...b,number:1},c]}, {episodes:[a,{...b,available:false},c]}
  ]){
    assert.equal(await verifySeasonShift({...f,load:async()=>({...f.detail,...change})}),null,JSON.stringify(change));
  }
  assert.equal(await verifySeasonShift({...f,load:async()=>{throw Error("timeout");}}),null);
});

test("同步重验会拒绝反查后发生的归属、分集或证明变化，不再访问平台",async()=>{
  const f=fixture();
  const {moves}=await verifySeasonShift(f);
  for(const change of [
    {previous:[f.previous[0]]},{rows:[first,special]},{tasks:[]},{moves:new Map()},
    {moves:new Map([[special.id,{...moves.get(special.id),from:19}]])},
    {moves:new Map([...moves,[pending.id,moves.get(special.id)]])}
  ])assert.equal(seasonShiftMatches({...f,moves,...change}),false);
  f.tasks[0].episodes[1].epId=id(999);
  assert.equal(seasonShiftMatches({...f,moves}),false);
  assert.deepEqual(f.calls,[special.id]);
});

test("只记录了较长原目录的前几集、或旧档案与下载记录冲突时不接受缩表",async()=>{
  const f=fixture();
  const [old]=f.tasks;
  delete f.previous[1].episodes;
  const rows=old.episodes.map(({epId:id,number})=>({id,number}));
  old.archiveList={first:1,total:3,complete:true,rows};
  assert.ok(await verifySeasonShift(f));
  old.totalEpisodes=4;
  assert.equal(await verifySeasonShift(f),null);
  old.totalEpisodes=3;
  old.archiveList.total=4;
  assert.equal(await verifySeasonShift(f),null);
  old.archiveList.total=3;
  rows[1].id=id(888);
  assert.equal(await verifySeasonShift(f),null);
});

test("已知旧首季身份与首季基准冲突时，不能按普通改号处理",async()=>{
  const f=fixture();
  f.previous=[{id:special.id,season:1}];
  assert.equal(await verifySeasonShift(f),null);
});
