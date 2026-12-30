import test from "node:test";
import assert from "node:assert/strict";
import {probeReason,probeText,probeMessage} from "../sources/probe-reasons.mjs";
const privateValue="https://private.invalid/path?token=SECRET /data/media 未公开剧名";
const unsafe=/SECRET|Bearer|private\.invalid|\/data\/|未公开剧名|undefined|function|\[object/;

test("预检只按已知阶段与固定原因码解释，忽略未经核准的地址、标题和内部报错",()=>{
  for(const phase of ["catalog","detail","search","stream","playlist","segment","poster"]){
    assert.equal(probeReason({code:"UPSTREAM",message:privateValue},phase),phase);
    assert.equal(probeReason({probeReason:privateValue,code:privateValue},phase),phase);
    assert.doesNotMatch(probeText(phase),unsafe);
  }
  for(const code of ["permission","preview","identity","episode","encrypted","format","network","timeout","limited",
    "poster_denied","poster_format","poster_size","poster_missing","samples","protected","unknown"]){
    assert.equal(probeReason({probeReason:code,message:privateValue},"catalog"),code);
    assert.doesNotMatch(probeMessage({status:"failed",reason:code,error:privateValue}),unsafe);
  }
  let reads=0;
  const changing={get probeReason(){return ++reads===1?"poster_format":privateValue;}};
  assert.equal(probeReason(changing,"stream"),"poster_format");
  for(const bad of [null,undefined,["permission"],{code:"samples"},"__proto__","constructor",privateValue]){
    assert.equal(probeReason({probeReason:bad,code:bad},bad),"unknown");
    assert.equal(probeText(bad),probeText("unknown"));
    assert.doesNotMatch(probeMessage({status:"failed",reason:bad,samples:bad,reused:bad,skipped:bad}),unsafe);
  }
});

test("从上游状态码和业务码区分网络、权限、格式、节目身份及可验证样本不足",()=>{
  for(const [expected,codes] of [
    ["network",["EAI_AGAIN","ENOTFOUND","ECONNRESET","ROUTE_DNS","ROUTE_CONNECT","ROUTE_TLS","HTTP_502","EPISODE_NETWORK"]],
    ["timeout",["TIMEOUT","ETIMEDOUT","HTTP_504","UND_ERR_CONNECT_TIMEOUT"]],
    ["limited",["RATE_LIMITED","HTTP_429","UPSTREAM_COOLDOWN"]],
    ["permission",["RESTRICTED","EPISODE_PERMISSION","HTTP_403"]],
    ["protected",["BAD_URL","PROTECTED"]],
    ["episode",["EPISODE_CONFLICT","MISSING_EPISODE"]],
    ["encrypted",["ENCRYPTED","CENC_UNSUPPORTED"]],
    ["format",["CODEC_UNSUPPORTED","BAD_JSON"]],
    ["stream",["ROUTE_PLAYBACK","NO_URL"]],
    ["playlist",["ROUTE_MANIFEST"]],
    ["segment",["ROUTE_SEGMENT","ROUTE_CDN"]],
    ["samples",["ROUTE_SAMPLE"]]
  ]){
    for(const code of codes)assert.equal(probeReason({code},"detail"),expected,code);
  }
  assert.equal(probeReason({httpStatus:403},"playlist"),"permission");
  assert.equal(probeReason({httpStatus:429},"catalog"),"limited");
  assert.equal(probeReason({httpStatus:503},"stream"),"network");
  assert.equal(probeReason({code:"UPSTREAM",routeCause:"ROUTE_DNS"},"catalog"),"network");
  assert.equal(probeReason({httpStatus:403},"poster"),"poster_denied");
  assert.equal(probeReason({code:"HTTP_401"},"poster"),"poster_denied");
  assert.equal(probeReason({code:"NOT_FOUND"},"poster"),"poster_missing");
  assert.equal(probeReason({code:"NOT_FOUND"},"detail"),"detail");
  assert.equal(probeReason({code:"TOO_BIG"},"poster"),"poster_size");
  assert.equal(probeReason({code:"CODEC_UNSUPPORTED"},"poster"),"poster_format");
  assert.equal(probeReason({code:"POSTER_PROBE"},"stream"),"poster");
});

test("样本不足和验证失败分别解释，跳过的限制样本不等同于整站异常",()=>{
  const skipped=probeMessage({status:"insufficient",reason:"permission",samples:1,skipped:2});
  assert.match(skipped,/样本不足/);
  assert.match(skipped,/访问/);
  assert.match(skipped,/重试|复查/);
  assert.doesNotMatch(skipped,/平台异常|来源异常|失败|不可用/);
  const failed=probeMessage({status:"failed",reason:"poster_format"});
  assert.match(failed,/海报/);
  assert.match(failed,/检查|核对/);
  assert.match(probeMessage({status:"passed",skipped:1,reused:1}),/通过.*历史样本.*跳过/);
  for(const [action,pattern] of [["test",/试连/],["configure",/未保存/],["apply",/当前版本不变/],["install",/暂未安装/]])
    assert.match(probeMessage({status:"insufficient",reason:"samples",action}),pattern);
});
