import test from "node:test";
import assert from "node:assert/strict";
import { checkHuolongInfo, createHuolongMedia, parseHuolongPlaylist, tsCodec } from "../sources/huolong-media.mjs";

const base = "https://video.gtimg.com/test/index.m3u8";
const sample = {id:"mzc0034rxymihvg",vid:"f33810ascu7",number:1,title:"测试"};
const video = {
  cid:sample.id,vid:sample.vid,ti:"测试-第1集",st:2,enc:"0",drm:0,
  td:"12.345",ul:{ui:[{url:base}]}
};
const info = {code:"0.0",em:0,exem:0,preview:12,vl:{vi:[video]}};
const manifest = [
  "#EXTM3U","#EXT-X-VERSION:3","#EXT-X-PLAYLIST-TYPE:VOD","#EXT-X-TARGETDURATION:8",
  "#EXTINF:7.2,","one.ts","#EXTINF:5.145,","two.ts","#EXT-X-ENDLIST",""
].join("\n");

test("火龙仅接受匹配的无保护完整正片，业务错误保留临时不可用语义", () => {
  const actual = checkHuolongInfo(info, sample);
  assert.equal(actual.url,base);
  assert.equal(actual.duration,12.345);
  for (const bad of [{drm:1},{enc:"1"},{st:8},{cid:"other"},{vid:"other"},{ti:"第11集"}]) {
    assert.throws(()=>checkHuolongInfo({...info,vl:{vi:[{...video,...bad}]}},sample),{code:"RESTRICTED"});
  }
  for (const bad of [{preview:6},{em:1},{exem:1}]) {
    assert.throws(()=>checkHuolongInfo({...info,...bad},sample),{code:"RESTRICTED"});
  }
  assert.throws(()=>checkHuolongInfo({code:"80.1"},sample),{code:"UPSTREAM"});
});

test("火龙点播清单规范化为绝对 HTTPS 地址，拒绝短片、重复、加密、跳站及私网地址", () => {
  const {playlist,segments} = parseHuolongPlaylist(manifest,base,12.345);
  assert.deepEqual(segments,["https://video.gtimg.com/test/one.ts","https://video.gtimg.com/test/two.ts"]);
  assert.match(playlist,/#EXTINF:7\.2,\nhttps:\/\/video\.gtimg\.com\/test\/one\.ts/);
  for (const entry of [
    "two.ts","file:///tmp/a.ts","https://video.gtimg.com@127.0.0.1/a.ts","//127.0.0.1/a.ts",
    "https://video.gtimg.com.attacker.org/t.ts","https://test.gtimg.com:9443/t.ts","http://video.gtimg.com/t.ts",
    "#EXT-X-KEY:METHOD=NONE\none.ts","/media.m3u8","https://u@video.gtimg.com/a.ts"
  ]) assert.throws(()=>parseHuolongPlaylist(manifest.replace("one.ts",entry),base,12.345),{code:"RESTRICTED"});
  assert.throws(()=>parseHuolongPlaylist(manifest.replace("#EXT-X-ENDLIST",""),base,12.345),{code:"RESTRICTED"});
  assert.throws(()=>parseHuolongPlaylist(manifest,base,75),{code:"RESTRICTED"});
});

test("火龙视频编码从 TS 中 PAT 指向的 PMT 读取，不能从文件名或另一节目推测", () => {
  const data = Buffer.alloc(376,0xff);
  data.set([0x47,0x40,0,0x10,0, 0,0xb0,13,0,1,0xc1,0,0,0,1,0xe1,0],0);
  data.set([0x47,0x41,0,0x10,0, 2,0xb0,18,0,1,0xc1,0,0,0xe1,0x01,0xf0,0,0x1b,0xe1,0x01,0xf0,0],188);
  assert.equal(tsCodec(data),"h264");
  data[188+17]=0x24;
  assert.equal(tsCodec(data),"hevc");
  assert.equal(tsCodec(data.subarray(0,200)),"");
  data[188+2]=1;
  assert.equal(tsCodec(data),"");
});

test("火龙未验证的编号不会传给浏览器，关闭后拒绝新的解析", async()=>{
  const media = createHuolongMedia();
  for (const arg of [{id:"../foo"},{vid:[]},{number:0},{number:1.5}]) {
    await assert.rejects(media.resolve({...sample,...arg}),{code:"RESTRICTED"});
  }
  await media.close();
  await assert.rejects(media.resolve(sample),{code:"BUSY"});
});

test("非标准火龙标题须有完整唯一目录、明确位次、同剧分享许可与视频身份",()=>{
  const orderedVids=Array.from({length:12},(_,i)=>i===0?sample.vid:String(i+1).padStart(11,"0"));
  const target={...sample,orderedVids};
  const grant={can_play:true,cid_title:sample.title,cid:sample.id,vid:sample.vid};
  const read=(ti,opts=target,proof=grant,patch={})=>checkHuolongInfo({...info,vl:{vi:[{...video,ti}]},...patch},opts,proof);
  for (const title of ["测试 第01集","测试第1集：归来","《测试》 第01话","测试","《测试》"]) {
    assert.equal(read(title).duration,12.345);
    assert.throws(()=>read(title,sample),{code:"RESTRICTED",probeReason:"episode"});
    assert.throws(()=>read(title,target,null),{code:"UPSTREAM",probeReason:"permission"});
    assert.throws(()=>read(title,target,{...grant,cid_title:"其他"}),{code:"UPSTREAM",probeReason:"identity"});
    assert.throws(()=>read(title,target,{...grant,vid:orderedVids[1]}),{code:"UPSTREAM",probeReason:"episode"});
    assert.throws(()=>read(title,target,{...grant,can_play:false}),{code:"RESTRICTED",probeReason:"permission"});
    assert.throws(()=>read(title,target,grant,{preview:2}),{code:"RESTRICTED",probeReason:"preview"});
    for(const list of [[...orderedVids].reverse(),orderedVids.concat(orderedVids[1]),orderedVids.concat("invalid")])
      assert.throws(()=>read(title,{...target,orderedVids:list}),{code:"RESTRICTED",probeReason:"episode"});
  }
  const generic={can_play:true,cid_title:sample.title};
  assert.throws(()=>read("测试",target,generic),{code:"RESTRICTED",probeReason:"episode"});
  assert.throws(()=>read("测试",target,{...grant,cid:undefined}),{code:"RESTRICTED",probeReason:"episode"});
  assert.throws(()=>read("测试",target,{...grant,vid:undefined}),{code:"RESTRICTED",probeReason:"episode"});
  const only={...video,ti:"测试"};
  assert.throws(()=>checkHuolongInfo({...info,vl:{vi:[only,only]}},target,grant),{code:"RESTRICTED",probeReason:"episode"});
  assert.throws(()=>checkHuolongInfo({...info,vl:{vi:[only]}},target),{code:"RESTRICTED",probeReason:"episode"});
  for(const ti of ["测试第2集","测试第2季 第1集","测试 第二季 第1集","测试第1集 第1集","测试 1/12","测试-001",
    "测试 第001集","测试 第1话 第2集","测试 第01集：第二季","测试 第1集—2","测试1 第1集","预 告 第1集",
    "测试 先导片 第1集","测试 第01集 花絮","测试 付费 第1集","测试 试播 第1集","测试 ＶＩＰ 第1集","别名 第01话","01 ","1",1])
    assert.throws(()=>read(ti),{code:"RESTRICTED"},String(ti));
  // 原始严格补零格式与标准分集别名仍然适用。
  for(const ti of ["01","第1集","标准别名-第1集"])assert.equal(read(ti).duration,12.345);
});

test("火龙核验固定原因码区分权限、试看、身份、清单、格式与加密，拒绝泄露上游文本",()=>{
  const denied=(fn,probeReason,code="RESTRICTED")=>assert.throws(fn,error=>
    error.code===code && error.probeReason===probeReason && !/SECRET|https?:|token/i.test(error.message));
  const call=(patch={},fields={})=>()=>checkHuolongInfo({...info,...fields,vl:{vi:[{...video,...patch}]}},sample);
  for(const patch of [{is_vip:true},{need_pay:true},{pay_status:"1"},{is_free:false},{st:0}])denied(call(patch),"permission");
  for(const patch of [{is_trial:1},{is_preview:true},{is_trailer:true},{ti:"花絮 第1集"}])denied(call(patch),"preview");
  for(const value of [0,1,"",true,null,NaN,Infinity,["12"]])denied(call({},{preview:value}),"preview");
  denied(call({},{code:"SECRET"}),"format","UPSTREAM");
  denied(call({ti:1}),"format");
  denied(call({cid:"unrelated"}),"identity");
  denied(call({vid:"unrelated"}),"episode");
  denied(call({drm:1}),"encrypted");
  denied(call({enc:"1"}),"encrypted");
  denied(call({ul:{ui:[{url:"https://s.invalid/a?token=SECRET"}]}}),"playlist");
  denied(()=>parseHuolongPlaylist("not a playlist",base,12),"playlist");
  denied(()=>parseHuolongPlaylist(manifest.replace("#EXTINF:7.2,","#EXT-X-KEY:METHOD=AES-128\n#EXTINF:7.2,"),base,12.345),"encrypted");
});
