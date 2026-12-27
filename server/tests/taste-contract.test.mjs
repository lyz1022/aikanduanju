import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import {createRecommend} from "../recommend.mjs";

test("本地未看排除确实看过的剧，不误删只创建过进度行的剧；保留卡片展示元数据",async()=>{
  const db=new DatabaseSync(":memory:");
  db.exec("CREATE TABLE users(id INTEGER PRIMARY KEY); INSERT INTO users VALUES(1); CREATE TABLE offline_seen(user_id,k,seen,at)");
  const stamp=Date.now(), mark=db.prepare("INSERT INTO offline_seen VALUES(1,?,?,?)");
  for(const [id,seen] of [["1",0],["2",1]])mark.run(JSON.stringify(["demo",id,"ep1"]),seen,stamp);
  const rec=createRecommend({db,users:{listHistory:()=>[]},catalog:{}});
  try{
    const candidates=["1","2"].map(id=>({source:"demo",id,title:"剧"+id,cover:"https://example.invalid/test.jpg",remarks:"全12集",score:8.5}));
    candidates.push({id:"invalid",title:"没有来源"});
    const {items}=await rec.forYou({user:{id:1},mode:"local",candidates});
    assert.deepEqual(items.map(i=>i.id),["1"]);
    assert.equal(items[0].cover,candidates[0].cover);
    assert.equal(items[0].remarks,"全12集");
  }finally{rec.stop();db.close();}
});
