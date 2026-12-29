import test from "node:test";
import assert from "node:assert/strict";
import dns from "node:dns";
import https from "node:https";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { createPinnedLookup, isGlobalUnicastAddress, safeFetch } from "../net.mjs";
import { validDynamicPosterResponse } from "../poster-browser.mjs";
test("动态图片地址拒绝转换、保留和非全局单播 IP",async()=>{
  for(const ip of ["2001:2::9a","2001::1","2001:001f::1","2001:01ff::1","2001:db8::1","2001:0DB8::1",
    "2002:c000:201::1","3fff:1::1","::ffff:8.8.8.8","64:ff9b::808:808","64:ff9b:1::1",
    "fe80::1","fec0::1","fc00::1","ff00::1","4000::1","100::1","::1","::","198.18.0.1",
    "198.19.0.1","192.88.99.1","192.0.2.1","192.168.0.1","100.64.1.1","127.0.0.1","224.1.2.3","localhost"]) {
    assert.equal(isGlobalUnicastAddress(ip),false,ip);
  }
  for(const ip of ["8.8.8.8","1.1.1.1","2001:4860:4860::8888","2606:4700:4700::1111"]) assert.equal(isGlobalUnicastAddress(ip),true,ip);
  await assert.rejects(safeFetch("https://[2001:2::9a]/",{strictGlobal:true,allowPrivate:true}),{code:"BAD_URL"});
});
test("pinned DNS 混合 A/AAAA 全部检查且不复用连接，动态请求不跟重定向",async t=>{
  let records=[{address:"8.8.8.8",family:4},{address:"2001:2::9a",family:6}];
  t.mock.method(dns,"lookup",(_host,options,callback)=>{
    assert.equal(options.all,true);assert.equal(options.family,0);assert.equal(options.hints,0);
    callback(null,records);
  });
  const lookup=(options)=>new Promise((resolve,reject)=>createPinnedLookup("denied",false,true)("pic.example.cn",options,(e,...r)=>e?reject(e):resolve(r)));
  await assert.rejects(lookup({family:4}),{code:"BAD_URL"});
  records=[{address:"8.8.8.8",family:4},{address:"2606:4700::1111",family:6}];
  assert.deepEqual(await lookup({all:true}),[records]);
  assert.deepEqual(await lookup({family:6}),["2606:4700::1111",6]);
  let requested=0;
  t.mock.method(https,"request",(opts)=>{
    assert.equal(opts.agent,false);
    requested++;
    const req=new EventEmitter();req.destroy=err=>req.emit("error",err);
    req.end=()=>opts.lookup(opts.hostname,{all:true},(err,ips)=>{
      if(err)return req.emit("error",err);
      assert.deepEqual(ips,records);
      const res=Readable.from([]);res.statusCode=302;res.headers={location:"https://other.example/"};req.emit("response",res);
    });
    return req;
  });
  const res=await safeFetch("https://pic.example.cn/a.jpg",{strictGlobal:true,redirect:"follow"});
  assert.equal(res.status,302);assert.equal(requested,1);
  res.discard();
  records.push({address:"192.168.0.1",family:4});
  await assert.rejects(safeFetch("https://pic.example.cn/a.jpg",{strictGlobal:true}),{code:"BAD_URL"});
});
test("动态响应仅接受图片或受限原始八位流，派生 WebP 还需 MIME 或 magic",()=>{
  const file=(contentType,body)=>({contentType,body:Buffer.from(body)});
  assert.equal(validDynamicPosterResponse(file("binary/octet-stream",[1,2,3]),false),true);
  assert.equal(validDynamicPosterResponse(file("binary/octet-stream",[60,128,3]),false),true);
  assert.equal(validDynamicPosterResponse(file("binary/octet-stream","xxxxftypmp42"),false),false);
  assert.equal(validDynamicPosterResponse(file("binary/octet-stream",[1,2,3]),true),false);
  assert.equal(validDynamicPosterResponse(file("application/octet-stream","RIFFxxxxWEBP"),true),true);
  assert.equal(validDynamicPosterResponse(file("image/webp",[1,2,3]),true),true);
  for(const type of ["text/html","application/json","video/mp4","audio/mpeg","application/javascript","image/svg+xml",""]) assert.equal(validDynamicPosterResponse(file(type,[1,2,3]),false),false,type);
  for(const body of ["  <html>error",'{"error":1}',"[1]",""]) assert.equal(validDynamicPosterResponse(file("binary/octet-stream",body),false),false);
  assert.equal(validDynamicPosterResponse({contentType:"application/octet-stream",body:Buffer.alloc(3*1024*1024+1)},false),false);
});

test("官方压缩地址按实际栅格图片类型校验，只有核实原图允许 8 MiB",()=>{
  const body=Buffer.from([0x89,0x50,0x4e,0x47]);
  for (const contentType of ["image/png","image/jpeg","image/jpg","image/avif","IMAGE/WEBP; charset=binary"]) {
    assert.equal(validDynamicPosterResponse({body,contentType},true),true,contentType);
    for (const invalid of ["<html>fallback</html>", "<svg xmlns='http://www.w3.org/2000/svg'></svg>"]) {
      assert.equal(validDynamicPosterResponse({body:Buffer.from(invalid),contentType},true),false);
    }
  }
  const large={body:Buffer.alloc(8*1024*1024),contentType:"binary/octet-stream"};
  assert.equal(validDynamicPosterResponse(large,false,true),true);
  assert.equal(validDynamicPosterResponse({...large,contentType:"image/webp"},true,true),false);
  assert.equal(validDynamicPosterResponse(large,false),false);
  assert.equal(validDynamicPosterResponse({...large,body:Buffer.alloc(8*1024*1024+1)},false,true),false);
});
