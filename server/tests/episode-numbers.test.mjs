import test from "node:test";
import assert from "node:assert/strict";
import { resolveEpisodeNumbers } from "../episode-numbers.mjs";
import { publicMessage, statusOf } from "../errors.mjs";
import { createCatalog } from "../catalog.mjs";

const bookId = "7695724916183665726";
function fixture(numbers, count = numbers.length) {
  const entries = numbers.map((number,i) => ({number, id: String(7695754259031149630n + BigInt(i))}));
  const allItemIds = entries.map(e => e.id);
  const chapters = allItemIds.map((itemId,i) => ({itemId, realChapterOrder: String(i+1)}));
  return { directory:{ bookId, count, rowCount:entries.length, entries },
    data:{ allItemIds, chapterListWithVolume:[chapters] }, chapters };
}

test("547 集中 70 个越界标题，按完整的独立序号和精确 ID 核对，不能用数值型 ID", async () => {
  const {directory,data}=fixture(Array.from({length:547},(_,i)=>i<70 ? 548+i%67 : i+1));
  const r=await resolveEpisodeNumbers(bookId,directory,[547,547],async id=>{assert.equal(id,bookId);return data});
  assert.equal(r.numberRepaired,true);
  assert.deepEqual(r.ids,data.allItemIds.map((id,i)=>({id,number:i+1})));
  assert.equal(directory.entries[0].number,548);
});

test("拒绝有缺项、错位、重复或异常序号的辅助目录，只保留原始可靠集号",async()=>{
  for(const change of [
    ({data})=>data.allItemIds.pop(), ({chapters})=>chapters.reverse(),
    ({chapters})=>chapters[0].itemId=Number(chapters[0].itemId),
    ({chapters})=>chapters[0].realChapterOrder="2",
    ({chapters})=>chapters[0].realChapterOrder="1a",
    ({chapters})=>delete chapters[0].realChapterOrder,
    ({chapters})=>chapters[0].realChapterOrder=true,
    ({directory})=>directory.rowCount++, ({directory})=>directory.count=5,
  ]){
    const f=fixture([9,2,9,4]);change(f);
    const result=await resolveEpisodeNumbers(bookId,f.directory,[4],async()=>f.data);
    assert.equal(result.numberConflict,true);
    assert.deepEqual(result.ids.map(e=>e.number),[2,4]);
  }
});

test("已有合法集号不允许被公开目录覆盖，也不接受其他剧、重复 ID 或全部无法核实的片单",async()=>{
  const f=fixture([8,3,8,2]);
  const result=await resolveEpisodeNumbers(bookId,f.directory,[4],async()=>f.data);
  assert.equal(result.numberConflict,true);
  assert.deepEqual(result.ids.map(e=>e.number),[2,3]);
  const dup=fixture([1,2]);dup.directory.entries[1].id=dup.directory.entries[0].id;
  for (const d of [dup.directory,{...f.directory,bookId:"999"},fixture([9,9]).directory])
    await assert.rejects(resolveEpisodeNumbers(bookId,d,[],async()=>null),{code:"EPISODE_CONFLICT"});
});

test("第 148 集真实缺口和跨季连续编号即使辅助目录从 1 连排也不能顺移",async()=>{
  let calls=0;
  for (const [numbers,total] of [[Array.from({length:300},(_,i)=>i+1).filter(n=>n!==148),300],[[201,202],2]]) {
    const {directory,data}=fixture(numbers,total);
    const r=await resolveEpisodeNumbers(bookId,directory,[total,total,total],async()=>{calls++;return data});
    assert.deepEqual(r.ids.map(e=>e.number),numbers);
  }
  assert.equal(calls,2);
});

test("目录超时保留可信子集，保留总数、禁止合并，后续可恢复",async()=>{
  const {directory,data}=fixture([8,2,8,4]);
  let online=false;
  const provider={detail:async()=>{
    const {ids,...flags}=await resolveEpisodeNumbers(bookId,directory,[4],async()=>{
      if (!online) throw Error("timeout");
      return data;
    });
    return {...flags,title:"测试",completionBadge:"全4集",completionTotal:4,
      episodes:ids.map(e=>({...e,title:"第 "+e.number+" 集"}))};
  }};
  const catalog=createCatalog({provider,sources:{get:id=>({type:"builtin",id})}});
  const d=await catalog.detail("hongguo",bookId);
  assert.equal(d.numberConflict,true);
  assert.equal(d.gapLabel,"第 1、3 集暂未提供");
  assert.equal(d.totalEpisodes,4);
  assert.equal(d.subscriptionComplete,false);
  assert.equal(d.finished,false);
  online=true;
  const full=await catalog.detail("hongguo",bookId);
  assert.equal(full.subscriptionComplete,true);
  assert.equal(full.numberRepaired,true);
});

test("分集异常固定分类且不泄露上游原文",()=>{
  for(const [code,status] of [["EPISODE_CONFLICT",502],["EPISODE_PERMISSION",403],["EPISODE_NETWORK",503]]){
    assert.equal(statusOf(code),status);
    assert.doesNotMatch(publicMessage({code,message:"secret"}),/secret/);
  }
});

test("典狱长首季标称 130，季表和独立目录只有 129，恢复核实的 ID 但不虚构第 130 集",async()=>{
  const labels=Array.from({length:130},(_,i)=>i+131).filter(n=>n!==239);
  labels[28]=131;
  const {directory,data}=fixture(labels,130);
  const r=await resolveEpisodeNumbers(bookId,directory,[129,129,129],async()=>data);
  assert.equal(r.numberRepaired,true);
  assert.equal(r.countDisputed,true);
  assert.equal(r.count,130);
  assert.deepEqual(r.ids,data.allItemIds.map((id,i)=>({id,number:i+1})));
  const {ids,count,...flags}=r;
  const provider={detail:async()=>({...flags,directoryTotal:count,badge:"全129集",completionBadge:"全129集",
    completionTotal:129,episodes:ids.map(ep=>({...ep,title:"第 "+ep.number+" 集"}))}),
    seriesSeasons:async()=>[{id:bookId,season:1,episodes:129}]};
  const c=createCatalog({provider,sources:{get:id=>({type:"builtin",id})}});
  const d=await c.detail('hongguo',bookId);
  assert.equal(d.episodes.length,129);
  assert.equal(d.subscriptionComplete,false);
  assert.equal(d.finished,false);
  assert.equal(d.gapRanges,undefined);
  assert.match(d.gapLabel,/129.*130/);
  assert.equal(d.maxEpisode,129);
});

test("不同总数的修复要求完整唯一 ID、季表、原剧和独立序号全部吻合，不能重排可信缺口",async()=>{
  for(const bad of [
    f=>f.totals[0]=undefined, f=>f.totals[1]=5, f=>f.directory.rowCount++,
    f=>f.directory.bookId='',f=>f.chapters[2].realChapterOrder='4',
    f=>f.chapters[1].itemId='bad',f=>f.data.allItemIds.reverse(),f=>f.directory.count=6,
    f=>f.directory.entries[1].id=f.directory.entries[0].id,
  ]){
    const f={...fixture([6,6,9,10],5),totals:[4,4]};
    bad(f);
    await assert.rejects(resolveEpisodeNumbers(bookId,f.directory,f.totals,async()=>f.data),{code:'EPISODE_CONFLICT'});
  }
  const disputed=fixture([9,9,10,11],7);
  const safe=await resolveEpisodeNumbers(bookId,disputed.directory,[4,4],async()=>disputed.data);
  assert(safe.countDisputed && safe.ids.length===4 && safe.count===7);
  const {directory,data}=fixture([1,2,4,5],5);
  const r=await resolveEpisodeNumbers(bookId,directory,[4,4],async()=>data);
  assert.deepEqual(r.ids.map(e=>e.number),[1,2,4,5]);
  assert(!r.numberRepaired);
});

test("无可信集号时仅允许本剧完整唯一的原列表，已知跳号绝不顺移",async()=>{
  const {playableDirectory}=await import('../episode-numbers.mjs');
  const {directory}=fixture([8,8,8]);
  const resolve=d=>playableDirectory(bookId,d,[3],async()=>null);
  const recovered=await resolve(directory);
  assert(recovered.provisional && recovered.numberConflict && !recovered.numberRepaired);
  assert.deepEqual(recovered.ids,directory.entries.map((e,i)=>({id:e.id,number:i+1})));
  for(const dir of [{...directory,bookId:""},{...directory,bookId:"1234567890123456789"},
      {...directory,rowCount:4},{...directory,entries:directory.entries.map(e=>({...e,id:"bad"}))},
      {...directory,entries:directory.entries.map(()=>directory.entries[0])}]){
    await assert.rejects(resolve(dir),{code:'EPISODE_CONFLICT'});
  }
  const gap=await resolve(fixture([1,3],3).directory);
  assert.deepEqual(gap.ids.map(e=>e.number),[1,3]);
  assert(!gap.provisional);
});

test("混合偏移、整体偏移、多段偏移及重复标题，按季表、官网和两份完整 ID 恢复",async()=>{
  for(const [numbers,appCount] of [
    [Array.from({length:140},(_,i)=>i<3?i+1:i+117),119],
    [Array.from({length:115},(_,i)=>i+143),147],
    [[1,7,7,2,8,12],9],[[1,3,3,7,5],5],[[1,4,3,2],4],[[1,2,3,4],7]
  ]){
    const n=numbers.length;
    const {directory,data}=fixture(numbers,appCount);
    let calls=0;
    const r=await resolveEpisodeNumbers(bookId,directory,[n,n,n],async()=>{calls++;return data});
    assert.equal(calls,1);
    assert.deepEqual(r,{count:n,numberRepaired:true,ids:data.allItemIds.map((id,i)=>({id,number:i+1}))});
    const {ids,count,...flags}=r;
    const provider={detail:async()=>({...flags,directoryTotal:count,completionBadge:'全'+n+'集',
      completionTotal:n,episodes:ids.map(ep=>({...ep,title:'第 '+ep.number+' 集'}))}),
      seriesSeasons:async()=>[{id:bookId,season:1,vod_episodes:n}]};
    const result=await createCatalog({provider,sources:{get:id=>({type:'builtin',id})}}).detail('hongguo',bookId);
    assert.equal(result.totalEpisodes,n);
    assert.equal(result.subscriptionComplete,true);
    assert.equal(result.finished,true);
    assert.equal(result.gapLabel,undefined);
    assert.equal(result.episodes[n-1].id,directory.entries[n-1].id);
  }
});

test("原目录有偏移但独立顺序或总数无法交叉确认，不把范围内的错号用于自动操作",async()=>{
  for(const change of [
    f=>f.totals[0]=0,f=>f.totals[1]=8,f=>f.totals[2]=8,
    f=>f.chapters[3].realChapterOrder=2, f=>f.chapters[1].itemId=f.chapters[2].itemId,
    f=>f.data.allItemIds.reverse(),f=>f.data.allItemIds.pop(),f=>f.data=null,
  ]){
    const f={...fixture([1,4,5,6],3),totals:[4,4,4]};
    change(f);
    const r=await resolveEpisodeNumbers(bookId,f.directory,f.totals,async()=>f.data);
    assert(r.numberConflict && r.directoryPending && !r.numberRepaired);
    assert.deepEqual(r.ids,[f.directory.entries[0]]);
  }
});

test("常规连续目录不额外查询，异常目录超时后允许下一次恢复",async()=>{
  const normal=fixture([1,2,3]);
  let calls=0;
  await resolveEpisodeNumbers(bookId,normal.directory,[3,3,3],async()=>calls++);
  assert.equal(calls,0);
  const {directory,data}=fixture([1,4,5,6],3);
  const run=()=>resolveEpisodeNumbers(bookId,directory,[4,4,4],async()=>{
    if(!calls++)throw Error("timeout");
    return data;
  });
  assert((await run()).directoryPending);
  assert.equal((await run()).ids.length,4);
  assert.equal(calls,2);
});

function noSeries(numbers, count = numbers.length) {
  const f=fixture(numbers,count), n=numbers.length;
  Object.assign(f.directory,{chapterCount:String(n),finalCount:n,serialCount:n});
  return {...f,seasons:[],confirmed:true,page:{series_id:bookId,episode_cnt:n,episode_right_text:'全'+n+'集',
    series_episode_info:{episode_cnt:n,episode_total_cnt:n}}};
}
async function singleResult(f,lookup=()=>f.data) {
  const { standaloneTotal }=await import('../episode-numbers.mjs');
  const count=standaloneTotal(bookId,f.directory,f.page,f.seasons,f.confirmed);
  return resolveEpisodeNumbers(bookId,f.directory,[undefined,f.page.episode_cnt,f.directory.rowCount],lookup,count);
}

test("无视频季表的作品也用独立序号核对，处理混合越界、乱序、重复、空标题和错误总数",async()=>{
  const mixed=Array.from({length:129},(_,i)=>i<76?i+1:i===76?132:i<87?i+2:i+3);
  for(const [labels,count] of [[mixed,131],[[1,5,5,2],5],[[4,2,1,3],4],[[0,0,0,0],7],[[1,2,3,4],8]]){
    const f=noSeries(labels,count);
    const r=await singleResult(f);
    assert.deepEqual(r,{ids:f.data.allItemIds.map((id,i)=>({id,number:i+1})),count:labels.length,numberRepaired:true});
  }
});

test("无分季表的独立证明必须绑定原剧、明确完结总数和完整有序的两组分集 ID",async()=>{
  for(const change of [
    f=>f.seasons=null,f=>f.confirmed=false,f=>f.seasons.push({id:'other'}),
    f=>f.page.series_id='other',f=>f.page.series_id=Number(bookId),f=>f.page.episode_cnt=3,
    f=>f.page.episode_right_text='更新至4集',f=>f.page.episode_right_text='全4集 预告',
    f=>f.page.series_episode_info.episode_cnt='4x',f=>delete f.page.series_episode_info.episode_total_cnt,
    f=>f.directory.chapterCount=5,f=>f.directory.serialCount=3,f=>f.directory.finalCount=0,
    f=>f.directory.hasMore=true,f=>f.directory.bookId='',f=>f.directory.rowCount++,
    f=>f.chapters[1].realChapterOrder=1,f=>f.chapters[1].itemId='other',f=>f.data.allItemIds.reverse(),
    f=>f.data=null
  ]){
    const f=noSeries([1,6,4,5],5);change(f);
    const r=await singleResult(f);
    assert(!r.numberRepaired && r.directoryPending && r.numberConflict);
    assert.deepEqual(r.ids,[f.directory.entries[0]]);
  }
});

test("即便官网完结和独立序号吻合，真实缺口、跨季连续集号也不得压紧",async()=>{
  for(const [numbers,n] of [[[1,2,4,5],5],[[21,22,23],3],[Array.from({length:300},(_,i)=>i+1).filter(v=>v!==148),300]]){
    const f=noSeries(numbers,n);
    const r=await singleResult(f);
    assert.deepEqual(r.ids,f.directory.entries);
    assert(!r.numberRepaired);
  }
});
