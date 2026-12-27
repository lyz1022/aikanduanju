import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import vm from "node:vm";
import {createCatalog} from "../catalog.mjs";

test("牛牛归档脚本的静态分类不能证明目录可用，离线回放超时、空列表与恢复",async()=>{
  const code=readFileSync(new URL("../../archive/sources/niuniu-1.1.1.js.txt",import.meta.url),"utf8");
  const ctx={URL};
  vm.runInNewContext(code,ctx);
  const {spider}=ctx;
  ctx.requestJson=async()=>{throw new Error("合成超时");};
  const fallback=await spider.home();
  assert.ok(fallback.class.length);
  assert.equal(fallback.list,undefined);
  await assert.rejects(spider.category(fallback.class[0].type_id,1),/合成超时/);
  ctx.requestJson=async()=>({data:{records:[],total:0}});
  assert.equal((await spider.category(fallback.class[0].type_id,1)).list.length,0);
  const requests=[];
  ctx.requestJson=async address=>{
    const endpoint=new URL(address).pathname.split("/").at(-1);
    requests.push(endpoint);
    if(endpoint==="screenType")return {data:[{children:[{children:[{name:"样本"}]}]}]};
    return {data:{records:[{id:789,name:"合成牛牛",cover:"https://fixture.invalid/synthetic.jpg",totalEpisode:8}],total:1}};
  };
  const fresh=await spider.home();
  assert.equal(fresh.class[0].type_id,"样本");
  const recovered=await spider.category(fresh.class[0].type_id,1);
  assert.equal(recovered.list[0].vod_id,"789");
  assert.deepEqual(requests,["screenType","screenMovie"]);
});

test("现役平台强制自检失败保留原首页缓存，恢复后重新取数",async()=>{
  let mode="failed";
  const entry={id:"qimao",name:"七猫短剧",builtin:true,type:"js"};
  const runtime={async call(method) {
    if(mode==="failed")throw new Error("合成故障");
    if(method==="home")return {class:[{type_id:"频道",type_name:"样本"}]};
    return {list:[{id:"345",title:mode}]};
  }};
  const catalog=createCatalog({provider:{},sources:{get:id=>id===entry.id?entry:null,runtime:()=>runtime}});
  await assert.rejects(catalog.home(entry.id),/合成故障/);
  mode="first";
  assert.equal((await catalog.home(entry.id)).items[0].title,"first");
  mode="failed";
  assert.equal((await catalog.health(entry.id)).ok,false);
  assert.equal((await catalog.home(entry.id)).items[0].title,"first");
  mode="second";
  assert.equal((await catalog.health(entry.id)).ok,true);
  assert.equal((await catalog.home(entry.id)).items[0].title,"second");
});
