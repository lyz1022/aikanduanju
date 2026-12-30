import assert from "node:assert/strict";
import test from "node:test";
import https from "node:https";
import {EventEmitter} from "node:events";
import {Readable} from "node:stream";
import {splitPlayUrl} from "../catalog.mjs";
import {checkNumberedLine} from "../episode-gaps.mjs";
import {createHuangjuRuntime} from "../sources/huangju.mjs";
import {SourceRuntime} from "../sources/runtime.mjs";
import {observeProbeOrder, selectProbeEpisode} from "../sources/probe-episode.mjs";

const entry=id=>({id,builtin:true});
const episode=(url,id="7")=>({vod_id:id,vod_name:"测试",vod_play_url:url,vod_play_from:"官方"});
const select=(source,item,id=item.vod_id)=>selectProbeEpisode(entry(source),id,item,
  splitPlayUrl(item.vod_play_url,item.vod_play_from));
const denied=(source,item,reason="episode",id)=>assert.throws(()=>select(source,item,id),e=>
  e.probeReason===reason && !/https|测试|secret|undefined/.test(e.message));
const observe=(source,item,url,body,site)=>{
  const args=site?[site,"detail",[item.vod_id]]:[item.vod_id];
  const probe=observeProbeOrder(source,site?"via":"detail",args);
  probe.observe(url,typeof body==="string"?body:JSON.stringify(body));
  probe.attach(item);
  return item;
};

test("选预检首集不压紧缺口，不改顺序或标识，缺首集、重号、冲突或显示补号不能验收",()=>{
  const item=episode("第3集$7:9#第 1 集$7:30");
  const lines=splitPlayUrl(item.vod_play_url,item.vod_play_from);
  const saved=structuredClone(lines);
  const choice=selectProbeEpisode(entry("hema"),"7",item,lines);
  assert.equal(choice.flag,"官方");
  assert.equal(choice.episode,lines[0].episodes[1]);
  assert.equal(choice.episode.id,"7:30");
  assert.deepEqual(lines,saved);
  for(const url of ["第3集$7:9","7:1","$7:1","第1集$7:7#第1集$7:9","第1集$7:7#第2集$7:7",
    "第1集$7:7$$$第1集$7:7","第1集$7:7#第X集$7:8"]) denied("hema",episode(url));
  denied("hema",{...item,vod_number_conflict:true});
  denied("hema",item,"identity","8");
  denied("hema",episode("第1集$8:4"),"identity");
  denied("huangguo",episode("第1集$7:2"));
  assert.equal(select("old",episode("第1集$opaque")).episode.id,"opaque");
});

test("预告、试看和受限分集受保护，脚本提供的章节表与顺序标志不作为证据",()=>{
  for(const label of ["预告","试看","花絮","第一集 trailer"]) denied("hema",episode(label+"$7:40"),"preview");
  for(const label of ["要付费","会员专享","VIP"]) denied("huangtao",episode(label+"$7:1"),"permission");
  denied("haokan",{...episode("第1集$7:4"),playable:false},"permission");
  denied("huangju",{...episode("第1集$7:4"),is_preview:1},"preview");
  denied("hema",{...episode("归来$7:1"),sourceOrder:{"7:1":1},probeEpisodeOrder:{"7:1":1},episodes:[{number:1}]});
  denied("huangguo",episode("归来$7:1"));
});

test("河马按同次官方网站返回的 chapterIndex，章节 ID 不等于集号",()=>{
  const url="https://www.kuaikaw.cn/drama/7";
  const host=(key,changes={})=>{
    const data={bookInfoVo:{bookId:7},chapterList:[{chapterId:1,chapterIndex:3,isCharge:0},
      {chapterId:401,chapterIndex:1,isCharge:"0",...changes}]};
    return observe("hema",episode(key),url,'<script id="__NEXT_DATA__">'+JSON.stringify({props:{pageProps:data}})+'</script>');
  };
  const raw="第3集$7:1#归来$7:401", item=host(raw);
  assert.deepEqual(select("hema",item),{flag:"官方",episode:{id:"7:401",name:"归来"}});
  assert.equal(JSON.stringify(item),JSON.stringify(episode(raw)));
  denied("hema",JSON.parse(JSON.stringify(item)));
  denied("hema",host(raw,{chapterIndex:3}));
  denied("hema",host(raw,{chapterIndex:2}));
  denied("hema",host(raw,{isCharge:1}),"permission");
  denied("hema",host("第2集：归来$7:401"));
  denied("hema",host("第二集：归来$7:401"));
  assert.equal(select("hema",host("第一集：归来$7:401")).episode.id,"7:401");
  denied("hema",host("第1集$7:1"));
  const formal=splitPlayUrl(raw);
  assert.equal(checkNumberedLine(entry("hema"),"7",item,formal).conflict,true);
  assert.deepEqual(formal[0].episodes.map(x=>x.id),["7:1"]);
});

test("好看只接受完整唯一的官方 vid_list，长剧号和分集 ID 不转为数字",()=>{
  const id="7000000000000000001", vid="7000000000000000002", other="7000000000000000003";
  const detail=extra=>observe("haokan",episode("后章$"+id+":"+other+"#首章$"+id+":"+vid,id),
    "https://sv.baidu.com/haokan/ui-video/playlet/rec/detail",{status:0,data:{
      playlet_id:id,playlet_type:"2",episodes_num:2,vid_list:[vid,other],...extra}});
  assert.equal(select("haokan",detail()).episode.id,id+":"+vid);
  denied("haokan",detail({episodes_num:3}));
  denied("haokan",detail({vid_list:[vid,vid]}));
  denied("haokan",detail({playlet_id:vid}),"identity");
  denied("haokan",detail({playlet_type:"1"}),"permission");
});

for (const cat of [true,false]) {
  const source=cat?"qimao":"xifan";
  test(source+" 只认当前剧号的原始编号和精确地址，缺号、重号、换址、换剧及受限记录跳过",()=>{
    const id=cat?"7":"7#video", link="https://media.example/1?token=secret";
    const endpoint=cat?"https://api-read.qmplaylet.com/player/api/v1/playlet/info?playlet_id=7":
      "https://xifan-api-cn.youlishipin.com/xifan/drama/getDuanjuInfo?duanjuId=7&source=video";
    const detail=(n,fields={},url=endpoint,label="序章")=>{
      const row={sort:n,index:n,video_url:link,playUrl:link,...fields};
      const body=cat?{data:{playlet_id:"7",play_list:[row]}}:{result:{duanjuId:"7",episodeList:[row]}};
      return observe(source,episode(label+"$"+link,id),url,body);
    };
    assert.equal(select(source,detail(1)).episode.id,link);
    denied(source,detail(2));
    denied(source,detail(0));
    denied(source,detail(undefined,{},endpoint,"第1集"));
    denied(source,detail(1,{playUrl:link+"x",video_url:link+"x"}));
    denied(source,detail(1,{},endpoint.replace("=7","=8")),"identity");
    denied(source,detail(1,{is_paid:1}),"permission");
    const swapped=link+"&"+(cat?"playlet_id":"duanjuId")+"=99";
    denied(source,detail(1,{playUrl:swapped,video_url:swapped}),"identity");
    denied(source,detail(1,{},endpoint,"EP02"));
  });
}

test("黄果按公开 ep_num 和本剧 ID，拒绝重复、受限与未发布记录",()=>{
  const site="https://d99c8.fsiczmhnrk.cc", path=site+"/api/videos/7";
  const detail=(ep={},other=[],url=path)=>observe("huangguo",episode("开场$7:1"),url,
    {status:1,data:{id:7,episodes:[{status:1,ep_num:1,...ep},...other]}},site);
  assert.equal(select("huangguo",detail()).episode.id,"7:1");
  denied("huangguo",detail({vip:1}),"permission");
  denied("huangguo",detail({status:0}),"permission");
  denied("huangguo",detail({preview_only:true}),"preview");
  denied("huangguo",detail({ep_num:2}));
  denied("huangguo",detail({},[{status:1,ep_num:1}]));
  denied("huangguo",detail({},[],path+"2"),"identity");
});

test("黄桃按同站规范页的数字与剧目链接交叉核对，跳过错号、伪造、重复和预告",()=>{
  const site="https://aihuangdou.com", url=site+"/drama/7/";
  const link='<a href="/video/7/"><b>1</b></a>';
  const detail=(html=link)=>observe("huangtao",episode("开场$7:1"),url,
    '<link rel="canonical" href="'+url+'"><div id="nineEpisodeGrid" data-total="3">'+html+'</div>',site);
  assert.equal(select("huangtao",detail()).episode.id,"7:1");
  denied("huangtao",detail(link.replace(">1<",">2<")));
  denied("huangtao",detail(link.replace("/7/","/8/")),"identity");
  denied("huangtao",detail(link.replace("<a ",'<a class="preview" ')),"preview");
  denied("huangtao",detail(link.replace("<a ",'<a data-vip="1" ')),"permission");
  denied("huangtao",detail(link+link));
});

test("剧果使用隔离目录中通过授权与重复检查的原始 epNo，正式详情不附加探测证据",async()=>{
  const request=async url=>{
    const body=JSON.stringify({slug:"title",id:7,title:"测试",episodes:[{id:505,epNo:1,playable:true}]});
    const reply=new Response(body);
    return {url,status:200,ok:true,headers:reply.headers,body:reply.body};
  };
  for(const isolated of [true,false]) {
    const runtime=createHuangjuRuntime(request,{isolated});
    try {
      const item=(await runtime.call("detail",["title-7"])).list[0];
      item.vod_play_url="开场$title-7:505";
      if (isolated) assert.equal(select("huangju",item).episode.id,"title-7:505");
      else denied("huangju",item);
    } finally {runtime.dispose();}
  }
});

test("JS 候选在真实工作进程抓取原始详情，证据仅限该次访问且不会泄漏给常规运行时",async t=>{
  const link="https://cdn.example.com/series/a.mp4";
  const code='var spider={async detail(id){await fetch("https://www.kuaikaw.cn/drama/"+id);'+
    'return {list:[{vod_id:id,vod_play_url:"开场$"+id+":401"}]}}}';
  t.mock.method(https,"request",options=>{
    assert.equal(options.agent,false);
    assert.equal(options.hostname,"www.kuaikaw.cn");
    const request=new EventEmitter();
    request.destroy=error=>request.emit("error",error);
    request.end=()=>{
      const bookId=options.path.split("/").at(-1);
      const data={bookInfoVo:{bookId},chapterList:[{chapterId:401,chapterIndex:bookId==="8"?2:1,isCharge:0,
        chapterVideoVo:{mp4:link}}]};
      const text='<script id="__NEXT_DATA__">'+JSON.stringify({props:{pageProps:data}})+'</script>';
      const res=Readable.from([Buffer.from(text)]);res.headers={};res.statusCode=200;
      request.emit("response",res);
    };
    return request;
  });
  for (const active of [true,false]) {
    const rt=new SourceRuntime({code,meta:{id:"hema",builtin:true,hub:true,rules:{timeoutMs:3000}},file:"fixture.js"});
    if (active) rt.observeProbeOrder=observeProbeOrder;
    try {
      const [first,second]=await Promise.all(["7","8"].map(async id=>(await rt.call("detail",[id])).list[0]));
      if (active) assert.equal(select("hema",first).episode.id,"7:401");
      else denied("hema",first);
      denied("hema",second);
    } finally {rt.dispose();}
  }
});
