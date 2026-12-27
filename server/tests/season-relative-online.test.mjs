import test from 'node:test';
import assert from 'node:assert/strict';
import {resolveEpisodeNumbers} from '../episode-numbers.mjs';
import {createCatalog} from '../catalog.mjs';
import {episodeNumber} from '../episode-gaps.mjs';
import {episodeFile,episodeNumbers} from '../library.mjs';
import {roster} from '../season-archive.mjs';

const id='8000000000000000001';
const range=(start,n)=>Array.from({length:n},(_,i)=>start+i);
function fixture(numbers,count=numbers.length){
  const entries=numbers.map((number,i)=>({id:String(8100000000000000000n+BigInt(i)),number}));
  const allItemIds=entries.map(e=>e.id);
  const chapters=allItemIds.map((itemId,i)=>({itemId,realChapterOrder:i%2?String(i+1):i+1}));
  return {
    directory:{bookId:id,count,rowCount:numbers.length,entries},
    official:{allItemIds,chapterListWithVolume:[chapters.slice(0,2),chapters.slice(2)]},
    totals:[count,count,count],
  };
}
const resolve=f=>resolveEpisodeNumbers(id,f.directory,f.totals,async requested=>{
  assert.equal(requested,id);
  if(f.offline)throw Error('fixture timeout');
  return f.official;
});
// 按 provider.detail 原输出投影，测试内不加载线上接口。
async function detail({ids,count,...flags},patch={},advertised=count,source='hongguo'){
  const response={id,title:'山海行',completionTotal:count,completionBadge:'全'+count+'集',directoryTotal:count,
    episodes:ids.map(e=>({...e,title:'第 '+e.number+' 集'})),...flags,...patch};
  const catalog=createCatalog({
    sources:{get:key=>({type:'builtin',id:key,builtin:true})},
    provider:{detail:async()=>response,seriesSeasons:async()=>[{id,season:5,vod_episodes:advertised}]},
  });
  const result=await catalog.detail(source,id,{metadataOnly:true});
  assert(response.episodes.every(ep=>!Object.hasOwn(ep,'displayNumber')));
  return result;
}
function originalOnly(d){
  assert(!Object.hasOwn(d,'seasonRelative'));
  for(const ep of [...d.episodes,...d.lines.flatMap(l=>l.episodes)])assert(!Object.hasOwn(ep,'displayNumber'));
}

test('整季原编号连续且每个分集标识和独立章号吻合，仅追加本季显示号',async()=>{
  for(const [first,total] of [[201,199],[228,227]]){
    const numbers=range(first,total),f=fixture(numbers);
    const resolved=await resolve(f);
    assert.equal(resolved.seasonRelative,true);
    assert.deepEqual(resolved.ids,f.directory.entries);
    assert(!resolved.numberRepaired);
    const d=await detail(resolved);
    assert.equal(d.seasonRelative,true);
    assert.equal(d.numberStart,first);
    assert.equal(d.totalEpisodes,total);
    assert.equal(d.maxEpisode,first+total-1);
    assert.equal(d.subscriptionComplete,true);
    assert.equal(d.lines.length,1);
    for(const rows of [d.episodes,d.lines[0].episodes]){
      assert.deepEqual(rows.map(e=>e.displayNumber),range(1,total));
      assert.deepEqual(rows.map(e=>e.id),f.official.allItemIds);
      assert.deepEqual(rows.map(e=>e.name),numbers.map(n=>'第 '+n+' 集'));
      assert.deepEqual(rows.map(episodeNumber),numbers);
    }
    // 模拟独立目录失联，原有偏移认定及所有写入侧输入必须逐项一致。
    f.offline=true;
    const baseline=await detail(await resolve(f));
    originalOnly(baseline);
    const clean=structuredClone(d);
    delete clean.seasonRelative;
    for(const ep of [...clean.episodes,...clean.lines[0].episodes])delete ep.displayNumber;
    assert.deepEqual(clean,baseline);
    assert.deepEqual(episodeNumbers(d),numbers);
    assert.equal(episodeFile({seriesName:'山海行',season:5,standardNames:true},episodeNumbers(d)[0],'',''),
      '山海行 - S05E'+first+'.mp4');
    assert.deepEqual({...roster(d),at:0},{...roster(baseline),at:0});
  }
});

test('原序号偏移而独立章号、类型、总量、归属或分集标识有疑点，不按位置猜显示号',async()=>{
  for(const change of [
    f=>f.offline=true,f=>f.official=null,f=>f.directory.bookId='',
    f=>f.official.allItemIds.reverse(),f=>f.official.allItemIds.pop(),
    f=>f.official.chapterListWithVolume.reverse(),f=>f.official.chapterListWithVolume[1].pop(),
    f=>f.official.chapterListWithVolume[0][1].itemId=f.directory.entries[0].id,
    f=>f.official.chapterListWithVolume[0][0].itemId=Number(f.directory.entries[0].id),
    f=>f.official.chapterListWithVolume[0][0].realChapterOrder='01',
    f=>f.official.chapterListWithVolume[1][0].realChapterOrder=2,
    f=>delete f.official.chapterListWithVolume[1][0].realChapterOrder,
  ]){
    const f=fixture([17,18,19,20]);change(f);
    const r=await resolve(f);
    assert.deepEqual(r,{ids:f.directory.entries,count:4});
    originalOnly(await detail(r));
  }
  const normal=fixture([1,2,3]);
  let calls=0;
  assert.deepEqual(await resolveEpisodeNumbers(id,normal.directory,normal.totals,()=>{calls++;return normal.official;}),
    {ids:normal.directory.entries,count:3});
  assert.equal(calls,0);
  const dup=fixture([17,18,19,20]);
  dup.directory.entries[1].id=dup.directory.entries[0].id;
  await assert.rejects(resolve(dup),{code:'EPISODE_CONFLICT'});
});

test('独立目录从 1 连排也不能压紧明确空位，真实第 148 集继续保留',async()=>{
  const numbers=range(1,300).filter(n=>n!==148);
  const f=fixture(numbers,300),resolved=await resolve(f);
  assert.deepEqual(resolved,{ids:f.directory.entries,count:300});
  const d=await detail(resolved);
  originalOnly(d);
  assert.deepEqual(d.gapRanges,[[148,148]]);
  assert.equal(d.episodes[147].name,'第 149 集');
  assert.equal(d.subscriptionComplete,false);
  assert.deepEqual(episodeNumbers(d),numbers);
  assert.equal(roster(d).complete,false);
});

test('只有独立目录或只有整季偏移证据均不够，其他来源也不能沿用红果展示规则',async()=>{
  const r=await resolve(fixture([17,18,19,20]));
  for(const patch of [{seasonRelative:false},{seasonRelative:'true'},{directoryPending:true},{provisional:true},
    {countDisputed:true},{numberConflict:true},{completionBadge:'更新至4集'},{completionTotal:5},{directoryTotal:5}])
    originalOnly(await detail(r,patch));
  originalOnly(await detail(r,{},0));
  originalOnly(await detail(r,{},4,'other'));
  const repaired=await resolve(fixture([1,9,9,10]));
  assert.equal(repaired.numberRepaired,true);
  assert(!Object.hasOwn(repaired,'seasonRelative'));
  originalOnly(await detail(repaired));
});

test('缺少季表时，逐项比对独立目录、真实章节号及原始标题，不按总数推断',async()=>{
  const {verifyArchivedOrder}=await import('../episode-numbers.mjs');
  for(const mode of ['ok','sameTotal','moved','renamed','gap','partial','unknown']){
    const f=fixture([228,229,230]);
    const eps=f.directory.entries;
    const rows=f.official.chapterListWithVolume.flat();
    for(const [i,row]of rows.entries())row.title='第'+eps[i].number+'集';
    if(mode==='sameTotal')rows[1].itemId=rows[0].itemId;
    if(mode==='moved')rows[1].realChapterOrder=1;
    if(mode==='renamed')rows[0].title='第1集';
    if(mode==='gap')eps[2].number++;
    if(mode==='partial')f.official.allItemIds.pop();
    if(mode==='unknown')delete rows[1].realChapterOrder;
    assert.equal(await verifyArchivedOrder(id,eps,async key=>{assert.equal(key,id);return f.official;}),mode==='ok',mode);
  }
});
