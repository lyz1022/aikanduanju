import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {normalizePlatformRules as normalize, platformDefaults as defaults} from "../sources/platform-rules.mjs";
import {OfficialRouteRuntime,verifyManifest} from "../sources/official-routes.mjs";
import {createHuangjuRuntime,guestSession} from "../sources/huangju.mjs";
import {createHuolongCatalog} from "../sources/huolong-catalog.mjs";

const fixture = (id, name) => readFileSync(new URL("../../source-hub/" + id + "/" + name,import.meta.url), "utf8");
const initial = id => JSON.parse(fixture(id, "rules.json"));
const invalid = {code:"BAD_INPUT"};

test("五种规则可从仓库载入并回退到内置，版本间配置对象相互独立",()=>{
  for (const id of ["hongguo","huolong","huangju","huangguo","huangtao"]) {
    const raw = initial(id);
    const base = normalize(id, raw);
    assert.equal(base.source,id);
    assert(Object.isFrozen(base.fields ?? base.cdn));
    raw.timeoutMs = 2000;
    const timeoutMs = base.timeoutMs === 2400 ? 2500 : 2400;
    const next = normalize(id, raw,{timeoutMs});
    assert.equal(next.timeoutMs,timeoutMs);
    assert.notEqual(base.timeoutMs,next.timeoutMs);
    assert.deepEqual(normalize(id),defaults(id));
    for (const value of [{source:"local"},{timeoutMs:"3000"},{timeoutMs:1},{timeoutMs:20001},{code:"hello"},
      JSON.parse('{"__proto__":{"ok":true}}')]) assert.throws(()=>normalize(id,value),invalid);
    assert.throws(()=>normalize(id, raw, {trusted:["https://api.huangju.net"]}), invalid);
  }
});

test("拒绝其他平台、任意链接、转义路径、方法、字段原型和本地越权配置",()=>{
  for (const [id,rules] of [
    ["hongguo",{site:"https://hongguoduanju.com.evil"}],
    ["hongguo",{fields:{detail:"constructor.prototype"}}],
    ["hongguo",{paths:{detail:"/detail?series_id=10000000000"}}],
    ["huolong",{fields:{paid:"false"}}],["huolong",{api:"https://user@pbaccess.video.qq.com"}],
    ["huolong",{paths:{catalog:"/trpc.multi_vector_layout/../delete"}}],
    ["huangju",{media:"http://video.huangju.net"}],["huangju",{api:"https://api.huangju.net:4000"}],
    ["huangju",{fields:{episodes:"__proto__.list"}}],["huangju",{paths:{play:"/play%2F.."}}],
    ["huangguo",{trusted:[defaults("huangtao").backups[0]]}],
    ["huangguo",{cdn:{manifests:defaults("huangtao").cdn.manifests}}],
    ["huangguo",{cdn:{families:["evil.com"]}}],["huangguo",{cdn:{families:["xafakw.cn"]}}],
    ["huangtao",{publishers:["https://fake.pages.dev"]}],["huangtao",{cdn:{manifests:["*.bustvg.cn"]}}],
    ["huangtao",{trusted:[defaults("huangtao").primary,"https://127.0.0.1"]}],
  ]) assert.throws(()=>normalize(id,rules), invalid);
  for (const patch of [{primary:"https://abc.example.cc"},{publisher:"https://evil.example.org"},
    {backups:["https://abc.example.cc"]},{autoSwitch:"false"},{cdn:{detectRotation:false}}])
    assert.throws(()=>normalize("huangguo",{},patch), invalid);
  assert.throws(()=>normalize("huangju",{}, {paths:{series:"/series"}}),invalid);
});

for(const id of ["huangguo","huangtao"]) {
  test(id+" 规则切换主站、备站顺序、发布页和超时，禁用自动换线及回切不误切",async t=>{
    const base = defaults(id);
    const publisher = id === "huangguo" ? "https://about.huangguoai.com" : "https://about.aihuangdou.com";
    const raw = {...base,publishers:[publisher,base.publisher]};
    const options = normalize(id,raw,{primary:base.backups[0],publisher,timeoutMs:2300,autoReturn:false});
    assert.deepEqual(options.backups,[base.primary,...base.backups.slice(1)]);
    const create = rules=>{
      const file = new URL("../../sources/builtin/"+id+".js",import.meta.url);
      const rt = new OfficialRouteRuntime({meta:{id}, rules, code:readFileSync(file,"utf8"),file:file.pathname});
      t.after(()=>rt.dispose());
      return rt;
    };
    const old = create(base), active = create(options);
    assert.equal(old.site,base.primary);
    assert.equal(active.site,base.backups[0]);
    const calls = [];
    active.handleFetch = ({id:seq,payload})=>{
      calls.push(payload);
      active.worker.send({type:"fetch-result",id:seq,ok:false,error:{code:"TIMEOUT",message:"timeout"}});
    };
    assert.deepEqual(await active.call("officialRoutes"),options.backups);
    assert(calls.some(c=>c.url===publisher+"/"));
    assert(calls.every(c=>c.timeoutMs===2300));
    let tried = [];
    active.probe = async site=>{tried.push(site); return site === options.backups[0];};
    assert.equal(await active.checkRoutes({scheduled:true}),true);
    assert.deepEqual(tried,[options.primary,options.backups[0]]);
    active.nextCheck = 0;
    tried = [];
    assert.equal(await active.checkRoutes({scheduled:true}),true);
    assert.deepEqual(tried,[options.backups[0]]);
    const fixed = create({...options,autoSwitch:false});
    tried = [];
    fixed.probe = async site=>{tried.push(site);return false;};
    assert.equal(await fixed.checkRoutes(),false);
    assert.deepEqual(tried,[options.primary]);
    assert.equal(create(base).site,old.site);
  });
}

test("新清单站仅信任本包经验证的 CDN 家族，关闭动态识别后不靠相似主机放行",async()=>{
  const source = "huangguo", host = "fresh.bustvg.cn";
  const rules = normalize(source,{cdn:{manifests:[host],families:["futurecdn.cn"],detectRotation:false}});
  async function sample(rules, segment) {
    const request = async (url,opts)=>{
      assert.equal(opts.strictGlobal,true);
      const res = opts.headers ? new Response(Buffer.alloc(1024,71),{status:206,headers:{"content-range":"bytes 0-1023/4000"}}) :
        new Response("#EXTM3U\n#EXT-X-TARGETDURATION:3\n#EXTINF:3,\nhttps://"+segment+"/a.ts\n#EXTINF:3,\nhttps://"+segment+"/b.ts");
      return {url,status:res.status,headers:res.headers,body:res.body};
    };
    return verifyManifest("https://"+host+"/x.m3u8",defaults(source).primary,null,request,{source,rules});
  }
  assert.equal(await sample(defaults(source),"tp1.futurecdn.cn"),false);
  assert.equal(await sample(rules,"tp1.futurecdn.cn"),true);
  assert.equal(await sample(rules,"tp1.notknown.cn"),false);
  assert.equal(await sample(defaults(source),"tp1.futurecdn.cn"),false);
});

test("剧果新 API / 字段快照和旧会话互相隔离，付费或其他剧号仍拒绝",async t=>{
  const rules = normalize("huangju",{api:"https://api2.huangju.net", media:"https://video2.huangju.net",
    paths:{series:"/v2/series",play:"/v2/playback"},fields:{episodes:"parts.free",description:"intro.text"}});
  const create = (config, wrong, vip)=>{
    const rt = createHuangjuRuntime(async(url,opts)=>{
      assert.equal(opts.allowPrivate,false);
      assert.equal(opts.strictGlobal,true);
      assert.equal(new URL(url).origin, config.api);
      const play = url === config.api + config.paths.play + "/800";
      if (!play) assert.equal(url,config.api+config.paths.series+"/demo-10");
      const row = [{id:800,epNo:1,playable:true,vip}];
      const book = {id:10,slug:"demo",title:"示例",description:"初版",intro:{text:"新版"},
        ...(config === rules ? {parts:{free:row}} : {episodes:row})};
      const data = play ? {episodeId:800,dramaId:wrong ? 11 : 10,epNo:1,url:config.media+"/a.mp4"} : book;
      return new Response(JSON.stringify(data), {headers:{"set-cookie":"test=demo; Path=/; Secure; Domain=.huangju.net"}});
    },{rules:config,isolated:true});
    t.after(()=>rt.dispose());
    return rt;
  };
  const old=create(defaults("huangju")), active=create(rules);
  const play=rt=>rt.call("play",["", "demo-10:800"]);
  assert.equal((await active.call("detail",["demo-10"])).list[0].vod_content,"新版");
  assert.equal((await old.call("detail",["demo-10"])).list[0].vod_content,"初版");
  const before = await play(old), after = await play(active);
  assert.throws(()=>old.guestSession(before.sessionId,before.url).allowChild(after.url));
  assert.throws(()=>guestSession(after.sessionId,after.url));
  assert.equal(active.guestSession(after.sessionId,after.url).cookie,"test=demo");
  await assert.rejects(play(create(rules,true)),{code:"NOT_FOUND"});
  await assert.rejects(play(create(rules,false,true)),{code:"NOT_FOUND"});
});

test("火龙新目录字段和路径复用既有逐集身份校验，不接纳收费、错剧和重复视频",async()=>{
  const id = "123456789012345", vid = "00000000001";
  const rules = {api:"https://pbaccess2.video.qq.com",timeoutMs:3000,fields:{details:"payload.rows"},
    paths:{detail:defaults("huolong").paths.detail+"V2"}};
  let patch = {};
  const catalog = createHuolongCatalog(async(url,opts)=>{
    assert.equal(opts.timeoutMs,3000);
    assert.equal(new URL(url).origin+new URL(url).pathname,rules.api+rules.paths.detail);
    const row = {title:"示例",type_name:"动漫",positive_trailer:"1",is_free:true,pay_status:"0",
      video_ids:[vid],video_num:"1",episode_all:"1",...patch};
    return new Response(JSON.stringify({ret:0,data:{payload:{rows:{[id]:row}}}}));
  },{rules});
  assert.deepEqual((await catalog.get(id)).vids,[vid]);
  for (patch of [{cover_id:"111111111111111"},{pay_status:"1"},{video_ids:[vid,vid],video_num:"2",episode_all:"2"}])
    assert.equal(await catalog.get(id),null);
});

test("火龙裸数字标题必须与完整目录的剧号、视频 ID、位次和位数一致，保留原有权限保护",async()=>{
  const {checkHuolongInfo} = await import("../sources/huolong-media.mjs");
  const orderedVids=Array.from({length:30},(_,i)=>String(i+1).padStart(11,"0"));
  const id="123456789012345";
  function read(number, patch={}, options={}, info={}) {
    const vid=orderedVids[number-1];
    const row={cid:id,vid,ti:String(number).padStart(2,"0"),drm:0,enc:"0",st:2,td:"16.2",
      ul:{ui:[{url:"https://video.gtimg.com/test/index.m3u8"}]},...patch};
    return checkHuolongInfo({code:"0.0",em:0,exem:0,preview:16,vl:{vi:[row]},...info},
      {id,vid,number,orderedVids,...options});
  }
  for (const n of [1,2,30]) assert.equal(read(n).duration,16.2);
  const denied={code:"RESTRICTED"};
  for (const ti of ["1","001","01 ","预告 01","1/30","11","00",1])
    assert.throws(()=>read(1,{ti}),denied);
  for (const patch of [{cid:"123456789012346"},{vid:orderedVids[1]},{drm:1},{enc:"1"},{st:1}])
    assert.throws(()=>read(1,patch),denied);
  for (const list of [undefined,[orderedVids[0]],[...orderedVids].reverse(),orderedVids.concat(orderedVids[0]),
      orderedVids.concat("invalid")]) assert.throws(()=>read(1,{}, {orderedVids:list}),denied);
  for (const patch of [{preview:3},{em:1},{exem:1}]) assert.throws(()=>read(1,{},{},patch),denied);
  assert.equal(read(1,{ti:"示例 第1集"},{orderedVids:undefined}).duration,16.2);
});
