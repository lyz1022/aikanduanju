import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import {createCatalog} from "../catalog.mjs";
import {provider,vendor} from "../provider.mjs";

const id="1234567890123456789",other="1234567890123456790";
const ids=Array.from({length:8},(_,i)=>String(1000000000000000000n+BigInt(i+1)));
const dirPath="/reading/bookapi/directory/all_items/v/",seasonPath="/reading/bookapi/plan/v";
const pagePath="/reading/bookapi/bookmall/cell/change/v";
const row=(n,idx=n-1)=>({item_id:ids[idx],title:`第 ${n} 集`});
const dir=(numbers=[1,2,3,4],count=4,text="全4集")=>({code:0,data:{
  book_info:{book_id:id,drama_chapter_number:count,...(text?{episode_right_text:text}:{})},
  item_data_list:numbers.map(n=>row(n))}});
const season=(count=4,text="全4集")=>({series_id_str:id,season_index:3,episode_cnt:count,title:"合成示例",
  ...(text?{episode_right_text:text}:{}),cover:"https://fixture.invalid/not-requested.jpg"});
const tab=(rows=[season()])=>({code:0,data:[{video_data:rows,has_more:false}]});

function fakeVendor({directory=dir(),table=tab(),pages=[],failPath,hangPath}={}) {
  const calls=[],aborts=[],context={
    Buffer,URL,URLSearchParams,Date,APP_DEVICE:{device_id:"synthetic",iid:"test"},APP_UA:"synthetic",
    pythonUrlEncode:o=>new URLSearchParams(o).toString(),str:v=>String(v??""),cleanUrl:v=>v,
    be32:()=>Buffer.alloc(4),le32:()=>Buffer.alloc(4),xGorgon:()=>"g",helios:()=>"h",buildMedusa:()=>"m",
    axios:async(url,opts)=>{
      const u=new URL(url);calls.push({path:u.pathname,host:u.hostname,options:opts,query:u.searchParams});
      assert([dirPath,seasonPath,pagePath].includes(u.pathname),"只允许既有官方metadata端点");
      assert.equal(opts.maxRedirects,0,"禁止任意重定向");
      assert(opts.timeout>0&&opts.timeout<=5000);
      assert(opts.signal instanceof AbortSignal,"实际metadata HTTP请求必须收到取消signal");
      assert.equal(opts.signal.aborted,false);
      if(failPath===u.pathname)throw Error("synthetic timeout");
      if(hangPath===u.pathname)return new Promise((resolve,reject)=>{
        opts.signal.addEventListener("abort",()=>{aborts.push(u.pathname);reject(Error("synthetic HTTP aborted"));},{once:true});
      });
      const payload=u.pathname===dirPath?directory:u.pathname===seasonPath?table:pages.shift();
      return {status:200,data:JSON.stringify(payload)};
    },
  };
  const script=fs.readFileSync(new URL("../vendor/hongguo.series.patch.js",import.meta.url),"utf8");
  vm.runInNewContext(script+"\nthis.result={appLegacyMigrationDirectory,appLegacyMigrationSeasons};",context);
  return {api:context.result,calls,aborts};
}

function catalogFor(api,options={}){
  const entry={id:"hongguo",builtin:true,type:"builtin"};
  return createCatalog({sources:{get:s=>s==="hongguo"?(options.entry||entry):undefined},
    provider:{legacyMigrationEvidence:async q=>{
      const checkedAt=Date.now(),deadline=checkedAt+12000,signal=new AbortController().signal;
      return {directory:await api.appLegacyMigrationDirectory(q,deadline,signal),seasons:await api.appLegacyMigrationSeasons(q,deadline,signal),
        checkedAt:options.checkedAt??checkedAt};
    },detail:async()=>assert.fail("不得请求普通详情"),seriesSeasons:async()=>assert.fail("不得请求普通缓存季表")}});
}

test("严格官方metadata证据：两份原始总数一致，显式集号排序，不返回任何媒体地址",async()=>{
  const f=fakeVendor({directory:dir([3,1,4,2])}),catalog=catalogFor(f.api);
  const result=await catalog.legacyMigrationDetail("hongguo",id);
  assert(result);assert.equal(result.source,"hongguo");assert.equal(result.id,id);
  assert.deepEqual(result.episodes.map(e=>[e.id,e.number,e.name]),ids.slice(0,4).map((x,i)=>[x,i+1,`第 ${i+1} 集`]));
  assert.equal(result.totalEpisodes,4);assert.equal(result.numberStart,1);
  assert.equal(result.finished,true);assert.equal(result.subscriptionComplete,true);assert.deepEqual(result.gapRanges,[]);
  assert.equal(result.seasonLookupOk,true);assert.equal(result.legacyMigrationProof.kind,"hongguo-official-metadata-v1");
  assert.equal(result.legacyMigrationProof.sourceId,id);assert.equal(result.legacyMigrationProof.season,3);
  assert(Number.isSafeInteger(result.legacyMigrationProof.checkedAt));assert(!JSON.stringify(result).includes("https://"));
  assert.deepEqual(f.calls.map(c=>c.path),[dirPath,seasonPath]);
});

test("有权威原始空位只登记实际IDS，无明确完结证据不凭全部列出就认完结",async()=>{
  const f=fakeVendor({directory:dir([1,3]),table:tab()});
  const r=await catalogFor(f.api).legacyMigrationDetail("hongguo",id);
  assert(r);assert.deepEqual(r.episodes.map(e=>[e.id,e.number]),[[ids[0],1],[ids[2],3]]);
  assert.deepEqual(r.gapRanges,[[2,2],[4,4]]);assert.equal(r.totalEpisodes,4);
  assert.equal(r.finished,true);assert.equal(r.subscriptionComplete,false);assert(r.gapLabel);
  const unknown=fakeVendor({directory:dir([1,2,3,4],4,""),table:tab([season(4,"")])});
  const q=await catalogFor(unknown.api).legacyMigrationDetail("hongguo",id);
  assert(q);assert.equal(q.finished,false);assert.equal(q.subscriptionComplete,false);
});

test("原始目录所有权、精确ID、显式编号和独立总数异常，完整拒绝而非过滤或猜号",async t=>{
  const cases={
    wrongBook:d=>{d.data.book_info.book_id=other},
    missingBook:d=>{delete d.data.book_info.book_id},
    roundedBook:d=>{d.data.book_info.book_id=Number(id)},
    duplicateId:d=>{d.data.item_data_list[1].item_id=d.data.item_data_list[0].item_id},
    ambiguousId:d=>{d.data.item_data_list[1].vid=ids[3]},
    invalidId:d=>{d.data.item_data_list[1].item_id="id-not-numeric"},
    roundedId:d=>{d.data.item_data_list[1].item_id=Number(ids[1])},
    emptyId:d=>{delete d.data.item_data_list[1].item_id},
    duplicateNumber:d=>{d.data.item_data_list[1].title=d.data.item_data_list[0].title},
    absentNumber:d=>{delete d.data.item_data_list[1].title},
    decoratedTitle:d=>{d.data.item_data_list[1].title="第 2 集 花絮"},
    conflictingExplicitNumber:d=>{d.data.item_data_list[1].realChapterOrder=3},
    offsetWithoutEvidence:d=>{d.data.item_data_list[1].title="第 102 集"},
    countMissing:d=>{delete d.data.book_info.drama_chapter_number},
    countInvalid:d=>{d.data.book_info.drama_chapter_number="4x"},
    countTooSmall:d=>{d.data.book_info.drama_chapter_number=3},
    countTooLarge:d=>{d.data.book_info.drama_chapter_number=99999999},
    countMismatch:d=>{d.data.book_info.drama_chapter_number=5},
    noRows:d=>{d.data.item_data_list=[]},
    explicitTruncation:d=>{d.data.has_more=true},
    invalidCode:d=>{d.code=null},
  };
  for(const [name,mutate] of Object.entries(cases))await t.test(name,async()=>{
    const d=dir();mutate(d);
    const f=fakeVendor({directory:d});
    assert.equal(await catalogFor(f.api).legacyMigrationDetail("hongguo",id),null);
    assert(f.calls.every(c=>[dirPath,seasonPath].includes(c.path)));
  });
});

test("季表必须唯一含当前官方作品、合法季号、明确总数与完整分页",async t=>{
  const cases={
    missingTarget:r=>{r.data[0].video_data[0].series_id_str=other},
    duplicateTarget:r=>{r.data[0].video_data.push({...season(),season_index:4})},
    duplicateSeason:r=>{r.data[0].video_data.push({...season(),series_id_str:other})},
    seasonInvalid:r=>{r.data[0].video_data[0].season_index="3x"},
    disabled:r=>{r.data[0].video_data[0].disable_play=true},
    upcoming:r=>{r.data[0].video_data[0].episode_cnt=0;r.data[0].video_data[0].subscribe_item={}},
    countMismatch:r=>{r.data[0].video_data[0].episode_cnt=5},
    countCoerced:r=>{r.data[0].video_data[0].episode_cnt="4x"},
    countMissing:r=>{delete r.data[0].video_data[0].episode_cnt},
    multipleCells:r=>{r.data.push({...r.data[0]})},
    noCells:r=>{r.data=[]},
    missingPaginationFlag:r=>{delete r.data[0].has_more},
    badPaginationFlag:r=>{r.data[0].has_more="true"},
    badCursor:r=>{r.data[0].has_more=true;r.data[0].next_offset=1},
    rejected:r=>{r.code=42},
  };
  for(const [name,mutate] of Object.entries(cases))await t.test(name,async()=>{
    const r=tab();mutate(r);
    const f=fakeVendor({table:r});
    assert.equal(await catalogFor(f.api).legacyMigrationDetail("hongguo",id),null);
  });
  const upcoming={series_id_str:other,season_index:4,episode_cnt:0,title:"待上线合成季",subscribe_item:{}};
  const more={code:0,data:[{video_data:[upcoming],has_more:true,cell_id_str:"cell",session_id:"synthetic",next_offset:1}]};
  const f=fakeVendor({table:more,pages:[{code:0,data:{cell_view:{video_data:[season()],has_more:false}}}]});
  const result=await catalogFor(f.api).legacyMigrationDetail("hongguo",id);
  assert(result);assert.deepEqual(result.seasons.map(s=>[s.season,s.id,s.playable]),[[3,id,true],[4,other,false]]);
  assert.deepEqual(f.calls.map(c=>c.path),[dirPath,seasonPath,pagePath]);
  const repeated=fakeVendor({table:more,pages:[{code:0,data:{cell_view:{video_data:[season()],has_more:true,
    cell_id_str:"cell",session_id:"synthetic",next_offset:1}}}]});
  assert.equal(await catalogFor(repeated.api).legacyMigrationDetail("hongguo",id),null);
  assert.equal(repeated.calls.length,3);
});

test("完整行数量不能代替原始完结证据，矛盾的完结标记或明确计数必须跳过",async()=>{
  for(const [a,b] of [["全4集","更新至3集"],["全5集","全4集"],["已完结","全3集"]]){
    const f=fakeVendor({directory:dir([1,2,3,4],4,a),table:tab([season(4,b)])});
    assert.equal(await catalogFor(f.api).legacyMigrationDetail("hongguo",id),null);
  }
  const f=fakeVendor({directory:dir([1,2,3,4],4,"更新至4集"),table:tab([season(4,"")])});
  const r=await catalogFor(f.api).legacyMigrationDetail("hongguo",id);
  assert(r);assert.equal(r.finished,false);assert.equal(r.subscriptionComplete,false);
});

test("只允许内置红果准确ID与服务端近期证据；超时或失败不向网页、另一宿主或其他源兜底",async()=>{
  for(const [source,badId,options] of [
    ["hongguo","bad",{}],["hongguo","hongguo:"+id,{}],["hongguo",Number(id),{}],["huangguo",id,{}],
    ["hongguo",id,{entry:{id:"hongguo",type:"js",builtin:true}}],
    ["hongguo",id,{entry:{id:"hongguo",type:"builtin",builtin:false}}],
  ]){
    const f=fakeVendor();
    assert.equal(await catalogFor(f.api,options).legacyMigrationDetail(source,badId),null);
    assert.equal(f.calls.length,0);
  }
  for(const checkedAt of [Date.now()-31000,Date.now()+31000,0,1.5]){
    const f=fakeVendor();assert.equal(await catalogFor(f.api,{checkedAt}).legacyMigrationDetail("hongguo",id),null);
  }
  for(const failPath of [dirPath,seasonPath]){
    const f=fakeVendor({failPath});
    assert.equal(await catalogFor(f.api).legacyMigrationDetail("hongguo",id),null);
    assert.deepEqual(f.calls.map(c=>c.path),failPath===dirPath?[dirPath]:[dirPath,seasonPath]);
  }
  const expired=fakeVendor();
  await assert.rejects(expired.api.appLegacyMigrationDirectory(id,Date.now()-1,new AbortController().signal));
  const preAborted=new AbortController();preAborted.abort();
  await assert.rejects(expired.api.appLegacyMigrationDirectory(id,Date.now()+12000,preAborted.signal));
  assert.equal(expired.calls.length,0);
});

test("真实provider迁移入口每次新读两份metadata，不使用普通缓存、网页、媒体或身份注册",async t=>{
  const names=["appLegacyMigrationDirectory","appLegacyMigrationSeasons","appSeriesDirectory","appSeriesSeasons",
    "appSeriesDetail","routerData","webSeriesVidList","webPlayStream","resolveStream","prepareHeader","registerPlaybackDevice"];
  const old=new Map(names.map(k=>[k,vendor[k]])),calls=[];
  t.after(()=>{for(const [k,v] of old)vendor[k]=v;});
  for(const k of names.slice(2))vendor[k]=async()=>{calls.push(k);throw new Error("禁止调用普通通道")};
  let n=4;
  vendor.appLegacyMigrationDirectory=async(q,deadline)=>{
    assert.equal(q,id);assert(deadline-Date.now()<=12000&&deadline>Date.now());calls.push("directory");
    return {bookId:q,count:4,entries:ids.slice(0,n).map((id,i)=>({id,number:i+1})),completionText:"全4集"};
  };
  vendor.appLegacyMigrationSeasons=async(q,deadline)=>{
    assert.equal(q,id);assert(deadline-Date.now()<=12000&&deadline>Date.now());calls.push("seasons");
    return [{id:q,season:3,episodes:4,playable:true,title:"合成示例",completionText:"全4集"}];
  };
  const catalog=createCatalog({provider,sources:{get:s=>s==="hongguo"?{id:s,type:"builtin",builtin:true}:undefined}});
  const full=await catalog.legacyMigrationDetail("hongguo",id);assert(full?.subscriptionComplete);
  n=3;
  const partial=await catalog.legacyMigrationDetail("hongguo",id);assert(partial);assert.equal(partial.episodes.length,3);
  assert(!partial.subscriptionComplete);assert.deepEqual(partial.gapRanges,[[4,4]]);
  assert.deepEqual(calls,["directory","seasons","directory","seasons"]);
  vendor.appLegacyMigrationDirectory=async()=>{calls.push("directory-error");throw Error("synthetic timeout")};
  assert.equal(await catalog.legacyMigrationDetail("hongguo",id),null);
  assert.deepEqual(calls,["directory","seasons","directory","seasons","directory-error"]);
});

test("片单证据时效从第一路取证开始，第二路慢响应不会延长30秒证据窗口",async t=>{
  const start=1700000000000;
  t.mock.timers.enable({apis:["setTimeout","Date"],now:start});
  const oldDir=vendor.appLegacyMigrationDirectory,oldSeasons=vendor.appLegacyMigrationSeasons;
  t.after(()=>{vendor.appLegacyMigrationDirectory=oldDir;vendor.appLegacyMigrationSeasons=oldSeasons;});
  let first,second;const signals=[];
  vendor.appLegacyMigrationDirectory=(q,deadline,signal)=>{
    assert.equal(q,id);assert.equal(deadline,start+12000);signals.push(signal);
    return new Promise(r=>first=r);
  };
  vendor.appLegacyMigrationSeasons=(q,deadline,signal)=>{
    assert.equal(q,id);assert.equal(deadline,start+12000);signals.push(signal);
    return new Promise(r=>second=r);
  };
  const pending=provider.legacyMigrationEvidence(id);
  t.mock.timers.tick(7000);first({bookId:id,count:4,entries:[]});await Promise.resolve();
  assert(second);t.mock.timers.tick(4000);second([]);
  const result=await pending;
  assert(result);assert.equal(result.checkedAt,start);
  assert(signals[0] instanceof AbortSignal);assert.equal(signals[0],signals[1]);
  assert.equal(signals[0].aborted,false);
  t.mock.timers.tick(12000);assert.equal(signals[0].aborted,false,"成功后必须清除总预算计时器");
});

test("两路共享12秒绝对预算：第二路慢响应收到实际abort后立即返回，不延长或请求额外通道",async t=>{
  const start=1700000000000;
  t.mock.timers.enable({apis:["setTimeout","Date"],now:start});
  const oldDir=vendor.appLegacyMigrationDirectory,oldSeasons=vendor.appLegacyMigrationSeasons;
  t.after(()=>{vendor.appLegacyMigrationDirectory=oldDir;vendor.appLegacyMigrationSeasons=oldSeasons;});
  let first,dirSignal,seasonSignal,aborted=0,seasonCalls=0;
  vendor.appLegacyMigrationDirectory=(q,deadline,signal)=>{
    dirSignal=signal;return new Promise(r=>first=r);
  };
  vendor.appLegacyMigrationSeasons=(q,deadline,signal)=>{
    seasonCalls++;seasonSignal=signal;
    if(!signal)return Promise.resolve([]);
    return new Promise((r,reject)=>signal.addEventListener("abort",()=>{aborted++;reject(Error("aborted"));},{once:true}));
  };
  const pending=provider.legacyMigrationEvidence(id);
  t.mock.timers.tick(8000);first({bookId:id,count:4,entries:[]});await Promise.resolve();
  assert.equal(seasonCalls,1);assert(dirSignal instanceof AbortSignal);
  assert.equal(dirSignal,seasonSignal);t.mock.timers.tick(3999);assert.equal(aborted,0);
  t.mock.timers.tick(1);assert.equal(aborted,1);assert.equal(dirSignal.aborted,true);
  assert.equal(await pending,null);assert.equal(seasonCalls,1);
});

for(const hangPath of [dirPath,pagePath])
test("绝对期限使模拟Axios传输实际收到abort，停止后续目录或分页："+hangPath,async t=>{
  const start=1700000000000;
  t.mock.timers.enable({apis:["setTimeout","Date"],now:start});
  const oldDir=vendor.appLegacyMigrationDirectory,oldSeasons=vendor.appLegacyMigrationSeasons;
  t.after(()=>{vendor.appLegacyMigrationDirectory=oldDir;vendor.appLegacyMigrationSeasons=oldSeasons;});
  const table={code:0,data:[{video_data:[season()],has_more:true,cell_id_str:"cell",session_id:"synthetic",next_offset:1}]};
  const f=fakeVendor({table,hangPath});
  vendor.appLegacyMigrationDirectory=f.api.appLegacyMigrationDirectory;
  vendor.appLegacyMigrationSeasons=f.api.appLegacyMigrationSeasons;
  const pending=provider.legacyMigrationEvidence(id);
  const expected=hangPath===dirPath?[dirPath]:[dirPath,seasonPath,pagePath];
  // 只让合成响应Promise推进到被阻塞的传输；不推进墙钟。
  for(let i=0;i<30&&f.calls.length<expected.length;i++)await Promise.resolve();
  assert.deepEqual(f.calls.map(c=>c.path),expected);
  const signal=f.calls[0].options.signal;
  assert(f.calls.every(c=>c.options.signal===signal));
  t.mock.timers.tick(11999);assert.deepEqual(f.aborts,[]);
  t.mock.timers.tick(1);assert.deepEqual(f.aborts,[hangPath]);
  assert.equal(await pending,null);
  assert.deepEqual(f.calls.map(c=>c.path),expected);
});

test("metadata早期失败也清理总预算计时器，无后续季表请求",async t=>{
  t.mock.timers.enable({apis:["setTimeout","Date"],now:1700000000000});
  const oldDir=vendor.appLegacyMigrationDirectory,oldSeasons=vendor.appLegacyMigrationSeasons;
  t.after(()=>{vendor.appLegacyMigrationDirectory=oldDir;vendor.appLegacyMigrationSeasons=oldSeasons;});
  let signal,seasonCalls=0;
  vendor.appLegacyMigrationDirectory=async(q,deadline,s)=>{signal=s;throw Error("synthetic rejection")};
  vendor.appLegacyMigrationSeasons=async()=>{seasonCalls++;return []};
  assert.equal(await provider.legacyMigrationEvidence(id),null);
  assert(signal instanceof AbortSignal);assert.equal(seasonCalls,0);
  t.mock.timers.tick(12000);assert.equal(signal.aborted,false,"失败后定时器亦应清除");
});

test("明确官方已完结的312集目录仅缺第97集：finished保真而全集证据必须保持false",async()=>{
  const rows=Array.from({length:312},(_,i)=>({item_id:String(1000000000000000000n+BigInt(i+1)),title:`第 ${i+1} 集`}))
    .filter((_,i)=>i!==96);
  const directory=text=>({code:0,data:{book_info:{book_id:id,drama_chapter_number:312,
    ...(text?{episode_right_text:text}:{})},item_data_list:rows}});
  const known=fakeVendor({directory:directory("全312集"),table:tab([season(312,"已完结")])});
  const r=await catalogFor(known.api).legacyMigrationDetail("hongguo",id);
  assert(r);assert.equal(r.totalEpisodes,312);assert.equal(r.episodes.length,311);
  assert.equal(r.finished,true,"来源明确结束状态独立于实际目录缺失");
  assert.equal(r.legacyMigrationProof.completionEvidence,"confirmed-ended");
  assert.equal(r.subscriptionComplete,false);assert.deepEqual(r.gapRanges,[[97,97]]);
  assert(!r.episodes.some(e=>e.number===97));assert.deepEqual(r.episodes.map(e=>e.id),rows.map(e=>e.item_id));
  const unknown=fakeVendor({directory:directory(""),table:tab([season(312,"")])});
  const q=await catalogFor(unknown.api).legacyMigrationDetail("hongguo",id);
  assert(q);assert.equal(q.finished,false);assert.equal(q.subscriptionComplete,false);
  assert.equal(q.legacyMigrationProof.completionEvidence,"unknown");
  assert.deepEqual(q.gapRanges,[[97,97]]);assert.deepEqual(q.episodes.map(e=>e.id),rows.map(e=>e.item_id));
  const disputed=fakeVendor({directory:directory("已完结"),table:tab([season(312,"更新至311集")])});
  assert.equal(await catalogFor(disputed.api).legacyMigrationDetail("hongguo",id),null);
});

test("迁移证明严格区分官方明确结束、进行中与未知；未知或缺号绝不升级全集",async()=>{
  const cases=[
    {numbers:[1,2,3,4],a:"全4集",b:"",evidence:"confirmed-ended",finished:true,complete:true},
    {numbers:[1,2,3],a:"",b:"已完结",evidence:"confirmed-ended",finished:true,complete:false},
    {numbers:[1,2,3,4],a:"",b:"更新至4集",evidence:"confirmed-ongoing",finished:false,complete:false},
    {numbers:[1,2,3],a:"连载中",b:"",evidence:"confirmed-ongoing",finished:false,complete:false},
    {numbers:[1,2,3,4],a:"",b:"",evidence:"unknown",finished:false,complete:false},
    {numbers:[1,3,4],a:"",b:"共4集",evidence:"unknown",finished:false,complete:false},
  ];
  for(const {numbers,a,b,evidence,finished,complete} of cases){
    const directory=dir(numbers,4,a),table=tab([season(4,b)]);
    // 普通详情可合成全N集徽标，或回填缓存卡片文案；任何这些非权威字段都不构成证明。
    directory.data.book_info.badge="全4集";
    directory.data.book_info.desc="已完结";
    table.data[0].video_data[0].badge="全4集";
    const f=fakeVendor({directory,table});
    const r=await catalogFor(f.api).legacyMigrationDetail("hongguo",id);
    assert(r);assert.equal(r.legacyMigrationProof.completionEvidence,evidence);
    assert.equal(r.finished,finished);assert.equal(r.subscriptionComplete,complete);
    assert.deepEqual(r.episodes.map(ep=>ep.number),numbers);
    assert.deepEqual(f.calls.map(c=>c.path),[dirPath,seasonPath]);
  }
  const contradiction=fakeVendor({directory:dir([1,2,3,4],4,"全4集"),table:tab([season(4,"更新至4集")])});
  assert.equal(await catalogFor(contradiction.api).legacyMigrationDetail("hongguo",id),null);
});
