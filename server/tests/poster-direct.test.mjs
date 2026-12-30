import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { directDefaults, directPosterHeaders, directPosterHostMatches, directPosterUrl, validateDirectRules } from "../sources/poster-direct-rules.mjs";
import { imageType } from "../poster-cache.mjs";
import { probeDirectPoster } from "../poster-direct-probe.mjs";

const sites = {
  hongguo:["series_cover","p6-novel.byteimg.com","p3-novel.byteimg.com"],
  huolong:["new_pic_vt","vcover-vt-pic.puui.qpic.cn"],
  huangju:["coverUrl","video.huangju.net","video2.huangju.net"],
  haokan:["playlet_poster","pic.rmb.bdstatic.com"],
  hema:["coverWap","seoali.zqkanshu.com"],
  qimao:["image_link","cdn.wtzw.com"],
  xifan:["coverImageUrl","img-cdn.youlishipin.com","xifan.heytapimage.com"],
};
const image = readFileSync(new URL("../../web/posters/home.webp",import.meta.url));
const decode = {skip:spawnSync(process.env.FFMPEG_PATH || "ffmpeg",["-version"]).status===0 ? false : "需要 ffmpeg"};
const url = "https://cdn.wtzw.com/p/1.webp";
const rules = patch=>validateDirectRules("qimao",{...directDefaults("qimao"),...patch});

for (const [source,[field,...hosts]] of Object.entries(sites)) {
  test(source+" 默认直连规则兼容旧包、平台原字段和适配后的 vod_pic",()=>{
    const saved = JSON.parse(readFileSync(new URL("../../source-hub/"+source+"/poster.json",import.meta.url),"utf8"));
    assert.deepEqual(validateDirectRules(source,saved),directDefaults(source));
    for (const host of hosts) {
      const value = "https://" + host + "/cover.jpg?token=demo";
      assert.equal(directPosterUrl(source,saved,{[field]:value}),value);
      assert.equal(directPosterUrl(source,undefined,{vod_pic:value}),value);
      assert.equal(directPosterHostMatches(source,saved,value),true);
      assert.deepEqual(directPosterHeaders(source,saved,value),{});
      assert.equal(directPosterUrl(source,saved,{[field]:value.replace(host,host+".invalid")}),"");
    }
  });
}

test("模板不能修改其他来源、任意 URL、敏感头、查找原型及循环替换",()=>{
  const old = "cdn.wtzw.com", next = "cdn2.wtzw.com";
  for (const patch of [
    {mode:"capture"}, {headers:{Authorization:"example"}}, {accept:"text/html"}, {referer:"https://api.example.com"},
    {agent:"test\r\nCookie: bad"}, {baseHost:"127.0.0.1"}, {families:["com"]}, {families:["zqkanshu.com"]},
    {hosts:["localhost"]}, {hosts:["*.img.example.cn"]}, {hosts:["cdn.secret.internal"]},
    {hosts:["video.huangju.net"]}, {hosts:["pic.rmb.bdstatic.com"]}, {hosts:["https://cdn.test.cn/path"]},
    {fields:["cover.__proto__"]}, {fields:["constructor"]}, {fields:["img[0]"]}, {fields:["a.b.c.d.e"]},
    {fields:["a","a"]}, {fields:[]}, {priority:"auto"}, {thumbnails:["prototype"]},
    {pathPrefix:"/a"}, {baseHost:old,pathPrefix:"/../private"}, {baseHost:old,pathSuffix:".js"},
    {replacements:[{from:old,to:"host.invalid"}]}, {replacements:[{from:old,to:old}]},
    {replacements:[{from:old,to:next},{from:next,to:old}]}
  ]) assert.throws(()=>rules(patch),{code:"BAD_INPUT"});
  assert.throws(()=>directDefaults("huangtao"),{code:"BAD_INPUT"});
});

test("点路径、原图与缩略图顺序、受限相对路径拼接和旧原图保留",()=>{
  const poster = rules({fields:["nested.art"],thumbnails:["preview"],priority:"thumbnail",
    baseHost:"cdn.wtzw.com",pathPrefix:"/assets",pathSuffix:".png"});
  const raw = {nested:{art:url},preview:"/2026/ab_CD-3"};
  assert.equal(directPosterUrl("qimao",poster,raw),"https://cdn.wtzw.com/assets/2026/ab_CD-3.png");
  assert.equal(directPosterUrl("qimao",{...poster,priority:"original"},raw),url);
  assert.equal(directPosterUrl("qimao",poster,Object.create(raw)),"");
  for (const preview of ["../f","%2E%2E/url","//host.net/id","a//b","query?x=y","javascript:alert(1)","data:image/png,",null]) {
    assert.equal(directPosterUrl("qimao",poster,{...raw,preview}),url);
  }
  const prior = "https://old.example.net/still-valid.jpg";
  assert.equal(directPosterUrl("qimao",poster,{},prior),prior);
  assert.deepEqual(directPosterHeaders("qimao",poster,prior),{});
  const series_cover="https://p6-novel.byteimg.com/p.jpg?t=1&amp;v=2";
  assert.equal(directPosterUrl("hongguo",undefined,{series_cover}),series_cover.replace("&amp;","&"));
  const img="https://p3-reading-sign.fqnovelpic.com/novel-pic/cover.heic?x=secret";
  assert.equal(directPosterUrl("hongguo",undefined,{img}),"https://p3-novel.byteimg.com/novel-pic/cover~tplv-shrink:640:0.image");
});

test("按来源精确授权新图床和防盗链头，签名查询不跨域，原有轮换可关闭",()=>{
  const host = "img.example.cn";
  const poster = rules({hosts:[host],replacements:[{from:"cdn.wtzw.com",to:host}],
    accept:"modern",referer:"site",agent:"mobile"});
  const moved = directPosterUrl("qimao",poster,{image_link:url});
  assert.equal(moved,"https://img.example.cn/p/1.webp");
  assert.equal(directPosterUrl("qimao",poster,{},moved),moved);
  assert.equal(directPosterUrl("qimao",poster,{},url+"?sign=key"),url+"?sign=key");
  const headers = directPosterHeaders("qimao",poster,moved);
  assert.deepEqual(Object.keys(headers).sort(),["accept","origin","referer","user-agent"]);
  assert.equal(headers.referer,"https://api-store.qmplaylet.com/");
  assert.equal(headers.origin,"https://api-store.qmplaylet.com");
  assert.match(headers.accept,/webp/);
  assert.match(headers["user-agent"],/Mobile/);
  assert.equal(directPosterHeaders("qimao",{...poster,referer:"image"},moved).referer,"https://img.example.cn/");
  const fixed = rules({families:[],hosts:[host]});
  assert.equal(directPosterHostMatches("qimao",fixed,moved),true);
  assert.equal(directPosterHostMatches("qimao",fixed,url),false);
  assert.equal(directPosterHostMatches("qimao",fixed,moved.replace(host,"sub."+host)),false);
});

test("仅允许核准主机，私网、凭据、跨源和额外端口不产生探测",async()=>{
  const poster = rules({referer:"site"});
  let calls=0;
  for (const bad of ["http://cdn.wtzw.com/p", "https://127.0.0.1/p", "https://[::1]/p", "https://cdn.wtzw.com.evil.org/p",
    "https://cdn.wtzw.com:4433/p", "https://cdn.wtzw.com@evil.net/p", "https://user:key@cdn.wtzw.com/p",
    "https://cdn.wtzw.com/p#token", "https://video.huangju.net/a.jpg", "https://cdn.wtzw.com/\nfile"]) {
    assert.deepEqual(directPosterHeaders("qimao",poster,bad),{});
    await assert.rejects(probeDirectPoster({source:"qimao",poster,url:bad,request:()=>{calls++;}}),{code:"NOT_FOUND"});
  }
  assert.equal(calls,0);
});

test("新鲜图片探测实际解码 WebP，不复用缓存，不将不完整或伪造的图判为恢复",decode,async()=>{
  const poster=rules({referer:"site",accept:"image"});
  const calls=[];
  const request=async(href,opts)=>{
    calls.push({href,...opts});
    return new Response(image,{headers:{"content-type":"image/webp; charset=binary"}});
  };
  for (let i=0;i<2;i++) assert.deepEqual(await probeDirectPoster({source:"qimao",poster,url,request}),image);
  assert.equal(calls.length,2);
  for (const call of calls) {
    assert.equal(call.href,url);
    assert.equal(call.redirect,"manual");
    assert.equal(call.allowPrivate,false);
    assert.equal(call.strictGlobal,true);
    assert.equal(call.headers.referer,"https://api-store.qmplaylet.com/");
    assert.equal(call.headers.accept,"image/*");
    assert.equal(call.headers["cache-control"],"no-cache");
    assert.equal(call.headers.cookie,undefined);
    assert.equal(call.headers.authorization,undefined);
  }
  const fake = Buffer.alloc(36);
  fake.write("RIFF"); fake.writeUInt32LE(28,4); fake.write("WEBPVP8 ",8); fake.writeUInt32LE(16,16);
  assert.equal(imageType(fake),"image/webp");
  await assert.rejects(probeDirectPoster({source:"qimao",url,request:()=>new Response(fake,
    {headers:{"content-type":"image/webp"}})}),{code:"CODEC_UNSUPPORTED"});
});

test("拒绝重定向、限额外响应、HTML 和截断，取消或出错不回显敏感地址",async()=>{
  for (const [status,extra,body,code] of [
    [302,{location:"https://elsewhere.example/image"},image,"SOURCE_LOAD"],
    [206,{},image,"SOURCE_LOAD"],
    [200,{"content-range":"bytes 0-10/30"},image,"SOURCE_LOAD"],
    [200,{"content-length":"8388609"},"x","TOO_BIG"],
    [200,{"content-type":"text/html"},"<html>","CODEC_UNSUPPORTED"],
    [200,{"content-type":"image/png"},image,"CODEC_UNSUPPORTED"],
    [200,{},image.subarray(0,128),"CODEC_UNSUPPORTED"],
  ]) {
    const request=()=>new Response(body,{status,headers:{"content-type":"image/webp",...extra}});
    await assert.rejects(probeDirectPoster({source:"qimao",url,request}),{code});
  }
  const request=()=>{throw new Error("https://cdn.wtzw.com/i?token=secret");};
  await assert.rejects(probeDirectPoster({source:"qimao",url,request}),e=>e.code==="SOURCE_LOAD" && !e.message.includes("secret"));
  const signal=AbortSignal.abort();
  await assert.rejects(probeDirectPoster({source:"qimao",url,request,signal}),{name:"AbortError"});
});
