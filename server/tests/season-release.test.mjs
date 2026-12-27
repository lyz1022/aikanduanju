import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const script=fs.readFileSync(new URL('../vendor/hongguo.series.patch.js',import.meta.url),'utf8');
const seriesId='1000000000000000001';
const subtitles=items=>items.map(content=>({content}));
async function readTable(data,code=0){
  const context={str:v=>String(v??''),cleanUrl:v=>v,api:async path=>{
    assert.equal(path,'/reading/bookapi/plan/v');
    return {code,data};
  }};
  vm.runInNewContext(script+'\nhgDiscoveryGet=api;this.seasons=appSeriesSeasons;',context);
  return context.seasons(seriesId);
}

async function season(top=[],nested=[],extra={}){
  const video={series_id_str:seriesId,season_index:3,title:'合成第三季',episode_cnt:0,
    subscribe_item:{sub_title_list:subtitles(nested)},sub_title_list:subtitles(top),...extra};
  const result=await readTable([{video_data:[video]}]);
  assert.equal(result.noSeasonTable,undefined);
  const {list}=result;
  assert.equal(list.length,1);
  return list[0];
}

test('红果待上线季只显示官方提供的日期精度，预约人数与顺序不影响结果',async()=>{
  for(const [top,nested,want] of [
    [['预计12月28日上线','29万人预约'],['预计12月28日上线'],'预计12月28日上线'],
    [['163万人预约'],['14.9万人预约','预计1月20日上线'],'预计1月20日上线'],
    [['预计1月上线'],[],'预计1月上线'],
    [[],['预计2027年2月上线'],'预计2027年2月上线'],
    [[],['预计2028年2月29日上线'],'预计2028年2月29日上线']
  ]){
    const row=await season(top,nested);
    assert.equal(row.status,want);
    assert.equal(row.vod_remarks,want);
    assert.equal(row.playable,false);
    assert.equal(row.vod_release_status,'upcoming');
    assert.equal(row.vod_episodes,0);
  }
});

test('红果无可靠日期或排期互相矛盾时仍显示待上线，不推算具体日期',async()=>{
  for(const [top,nested] of [
    [['15.1万人预约','即将上线'],[]],
    [['预计1月20日上线'],['预计1月21日上线']],
    [['预计1月上线','预计2月上线'],[]],
    [['预计1月20日上线<script>'],['点击查看']],
    [['预计13月上线'],['预计0月12日上线']],
    [['预计2027年2月29日上线'],[]],
    [['预计4月31日上线'],[]],
    [[null,{},123],[]]
  ]){
    const row=await season(top,nested);
    assert.equal(row.status,'待上线');
    assert.equal(row.playable,false);
  }
});

test('排期不改变已发布季的集数和可播条件，未预约禁播也不显示排期',async()=>{
  for(const [extra,status,playable] of [
    [{episode_cnt:11},'',true],
    [{episode_cnt:11,disable_play:true},'暂不可播放',false],
    [{subscribe_item:null,disable_play:true},'暂不可播放',false]
  ]){
    const row=await season(['预计1月1日上线'],[],extra);
    assert.equal(row.status,status);
    assert.equal(row.playable,playable);
    assert.equal(row.vod_release_status,'');
    assert.equal(row.vod_episodes,extra.episode_cnt||0);
  }
});

test('官方空表或完整原著卡才标记未返回视频季表，畸形响应和分页状态均不作为证据',async()=>{
  const book={cell_name:'系列剧',show_type:547,has_more:false,book_data:[{book_name:'合成原著'}]};
  for(const data of [[],[book]]){
    const result=await readTable(data);
    assert.equal(result.noSeasonTable,true);
    assert.equal(result.list.length,0);
  }
  for(const data of [undefined,null,{},[null],[{}],[book,{}],[{...book,has_more:true}],
      [{...book,video_data:[]}],[{...book,video_data:[null]}],[{...book,video_data:{}}],
      [{...book,book_data:[]}],[{...book,book_data:[{}]}],[{...book,cell_name:'其他'}]]){
    assert.equal((await readTable(data)).noSeasonTable,undefined);
  }
  assert.equal((await readTable([],null)).noSeasonTable,undefined);
  await assert.rejects(readTable([book],1),/SERIES_REJECTED/);
});

test("原始季表同剧号跨页或同页冲突不可被后行覆盖，完全一致的重复可去重",async()=>{
  const one={series_id_str:seriesId,season_index:1,title:'第一季',episode_cnt:2};
  const two={...one,series_id_str:"1000000000000000002",season_index:2,title:'第二季'};
  assert.equal((await readTable([{video_data:[one,two,two]}])).list.length,2);
  for(const change of [{season_index:3},{episode_cnt:1},{disable_play:true}]){
    const conflict={...two,...change};
    await assert.rejects(readTable([{video_data:[one,two,conflict]}]),/SERIES_CONFLICT/);
    const context={str:v=>String(v??''),cleanUrl:v=>v,api:async route=>
      route.includes("plan")?{code:0,data:[{video_data:[one,two],has_more:true,cell_id_str:"1",next_offset:2}]}:
        {code:0,data:{cell_view:{video_data:[conflict]}}}};
    vm.runInNewContext(script+'\nhgDiscoveryGet=api;this.seasons=appSeriesSeasons;',context);
    await assert.rejects(context.seasons(seriesId),/SERIES_CONFLICT/);
  }
});
