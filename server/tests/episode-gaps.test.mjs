import test from "node:test";
import assert from "node:assert/strict";
import { createCatalog } from "../catalog.mjs";

function library(sources) {
  const rows = Object.entries(sources).map(([id, spec]) => ({ id, type:"js", builtin:!spec.imported }));
  return createCatalog({provider:{}, sources:{
    list:()=>({sources:rows}), get:id=>rows.find(x=>x.id===id),
    runtime:id=>({call:async method=>{
      const spec=sources[id];
      const vod={vod_id:"23",vod_name:"同一部剧",vod_total:spec.count||3,vod_remarks:"全3集",
        vod_play_url:spec.labels.map(([n, key])=>"第"+n+"集$"+(key||id+n)).join("#")};
      assert.ok(["detail","search"].includes(method));
      return {list:[vod]};
    }})
  }});
}
test("内置编号片单保留缺口、上游数量和真实最大集号，完整性独立判断",async()=>{
  for(const id of ["huangtao","huangguo","huangju","hema","qimao","xifan"]) {
    const c=library({[id]:{labels:[[3],[1]],count:2}});
    const d=await c.detail(id,"23");
    assert.equal(d.maxEpisode,3);
    assert.equal(d.totalEpisodes,3);
    assert.equal(d.declaredEpisodes,2);
    assert.equal(d.finished,false);
    assert.equal(d.subscriptionComplete,false);
    assert.deepEqual(d.gapRanges,[[2,2]]);
    assert.deepEqual(d.lines[0].episodes.map(e=>e.name),["第1集","第3集"]);
  }
});
test("错号及重复标识不参与下载，不以列表位置补号，超长缺口按区间传递",async()=>{
  const c=library({hema:{labels:[[1],[2,"same"],[3,"same"],[4],[4],[999999]]}});
  const d=await c.detail("hema","23");
  assert.deepEqual(d.episodes.map(e=>e.name),["第1集","第999999集"]);
  assert.equal(d.numberConflict,true);
  assert.deepEqual(d.gapRanges,[[2,999998]]);
});
test("只列免费前缀不虚构后续片源，外部源不套用内置规则",async()=>{
  const c=library({hema:{labels:[[1]],count:60},other:{labels:[[3],[1]],imported:true}});
  const d=await c.detail("hema","23");
  assert.equal(d.gapLabel,undefined);
  assert.equal(d.subscriptionComplete,false);
  const x=await c.detail("other","23");
  assert.deepEqual(x.episodes.map(e=>e.name),["第3集","第1集"]);
});
test("换源按真实集号，不按缺集后的下标，拒绝没有该集的候选",async()=>{
  const c=library({huangtao:{labels:[[1],[3]]},huangguo:{labels:[[1],[2],[3]]},hema:{labels:[[1],[2]]}});
  const r=await c.playFallback("huangtao",{id:"23",index:0,episodeId:"huangtao3"});
  assert.deepEqual(r.candidates.map(x=>[x.source,x.targetIndex,x.episodeId]),[["huangguo",2,"huangguo3"]]);
});

import { checkNumberedLine, readSourceOrder, sourceOrder } from "../episode-gaps.mjs";
test("上游脚本按下标补出的集号不可信，即使恰好落在正常范围内也要过滤",()=>{
  for (const id of ["qimao","xifan"]) {
    const endpoints={qimao:"https://api-read.qmplaylet.com/player/api/v1/playlet/info?playlet_id=23",
      xifan:"https://xifan-api-cn.youlishipin.com/xifan/drama/getDuanjuInfo?duanjuId=23"};
    const rows=[1,undefined,3].map((n,i)=>({sort:n,index:n,video_url:"https://sample/"+i,playUrl:"https://sample/"+i}));
    const data=JSON.stringify({data:{play_list:rows},result:{episodeList:rows}});
    const lines=[{episodes:rows.map((e,i)=>({id:e.playUrl,name:"第"+(i+1)+"集"}))}];
    const vod={vod_id:"23",[sourceOrder]:readSourceOrder(id,endpoints[id],data)};
    assert.ok(checkNumberedLine({id,builtin:true},"23",vod,lines).conflict);
    assert.deepEqual(lines[0].episodes.map(ep=>ep.name),["第1集","第3集"]);
    assert.equal(readSourceOrder(id,"https://example.com/",data),undefined);
  }
});
