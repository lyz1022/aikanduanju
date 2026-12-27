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
