import test from "node:test";
import assert from "node:assert/strict";
import { createCatalog } from "../catalog.mjs";

function catalogFor(vod, matches = []) {
  return createCatalog({ provider: {}, sources: {
    get: id => ({ id, builtin: true, type: "js" }),
    runtime: () => ({ call: async method => method === "detail" ? [vod] : { list: matches } }),
  } });
}
const series = { vod_id: "123", vod_name: "同名剧", vod_remarks: "共2集", vod_play_url: "第1集$a#第2集$b" };

test("七猫冷启动只信任同 ID、同总集数的完结片单", async () => {
  const card = { ...series, vod_remarks: "2集 · 已完结" };
  for (const row of [card, {...card, vod_id:"2"}, {...card, vod_remarks:"3集 · 已完结"}]) {
    const c = catalogFor(series, [row]);
    assert.equal((await c.detail("qimao","123")).subscriptionComplete, false);
    assert.equal((await c.detail("qimao","123", {subscriptionMerge: true})).subscriptionComplete, row === card);
  }
});

test("缺集、重复集、非连续集、矛盾状态均不允许完结合并", async () => {
  const done = { ...series, vod_remarks: "全2集" };
  for (const row of [done, {...done,vod_total:3}, {...done,vod_play_url:"第1集$a#第2集$a"},
      {...done,vod_play_url:"第1集$a#第3集$b"}, {...done, vod_finished:false}, {...done,vod_play_url:"第1集$a"}]) {
    assert.equal((await catalogFor(row).detail("hema","123")).subscriptionComplete, row === done);
  }
  assert.equal((await catalogFor(done).detail("xifan","123")).subscriptionComplete, false);
  const tags = { ...series, vod_remarks: "共2集 · 热门完结作品" };
  assert.equal((await catalogFor(tags).detail("qimao", "123")).subscriptionComplete, false);
});

test("红果合成徽标不触发合并，季表接口拒绝不能作为官方明确空表", async () => {
  const c = createCatalog({sources:{get:id=>({id,type:"builtin"})}, provider:{
    detail:async()=>({badge:"全2集",completionBadge:"",title:"样本",episodes:[{id:"11"},{id:"12"}]}),
    seriesSeasons:async()=>{throw Error("SERIES_REJECTED");},
  }});
  const row = await c.detail("hongguo","123");
  assert.equal(row.subscriptionComplete,false);
  assert.equal(row.seasonLookupOk,false);
  assert.equal(row.noSeasonTable,undefined);
  assert.deepEqual(row.seasons,[]);
});

import { createServer } from "../http.mjs";
import { openDb } from "../db.mjs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("订阅 HTTP 根据认证区分站点与个人，过期会话不回退，未配置口令不能写", async t => {
  for (const token of ["", "site-test"]) {
    const received = [];
    const subscriptions = { list: uid => [uid], has: () => true, save: uid => received.push(uid), checkSeries: uid=>{received.push(uid);return {running:true};} };
    const server = createServer({
      subscriptions, token, webDir: process.cwd(), sources:{}, catalog:{}, provider:{},
      users: { auth: key => key === "user-test" ? {id: 7} : null },
      downloads: {create: body => ({ subscription: body.subscription })},
    });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    t.after(() => server.close());
    const base = "http://127.0.0.1:" + server.address().port;
    function request(key, post = false, path = "subscriptions") {
      return fetch(base + "/api/" + path, {
        method: post ? "POST" : "GET",
        headers: { "content-type":"application/json", origin:base, ...(token ? {authorization:"Bearer "+token}:{}),
          ...(key ? {"x-auth-token":key}:{}) },
        body: post ? JSON.stringify({source:"hema", id:"1", owner:777, subscription:true}) : undefined,
      });
    }
    if (!token) {
      assert.equal((await request(null,true)).status,403);
      assert.equal((await request(null,true,"subscriptions/check-series")).status,403);
      assert.equal((await (await request()).json()).writable,false);
      assert.deepEqual(received,[]);
      continue;
    }
    assert.equal((await request("expired",true)).status,401);
    assert.equal((await (await request()).json()).scope,"site");
    assert.equal((await (await request("user-test")).json()).scope,"personal");
    for(const key of [null,"user-test"]) assert.equal((await request(key,true)).status,200);
    assert.deepEqual(received,[0,7]);
    assert.equal((await request("expired",true,"subscriptions/check-series")).status,401);
    for(const key of [null,"user-test"])assert.equal((await request(key,true,"subscriptions/check-series")).status,202);
    assert.deepEqual(received,[0,7,0,7]);
    assert.equal((await (await request(null,true,"downloads")).json()).subscription,false);
  }
});

test("第 2 版旧库升级保留账号、登录记录和偏好", () => {
  const dir = mkdtempSync(join(tmpdir(), "subscription-upgrade-"));
  let db = openDb(dir);
  try {
    db.exec(`DROP TRIGGER subscriptions_delete_user; DROP TABLE subscriptions; PRAGMA user_version=2;
      INSERT INTO users VALUES(9,'example','hash','salt',42);
      INSERT INTO auth_tokens VALUES('test-session',9,123,456);
      INSERT INTO prefs VALUES(9,1.5,123);`);
    db.close();
    db = openDb(dir);
    assert.equal(db.prepare("pragma user_version").get().user_version,3);
    assert.equal(db.prepare("select count(*) as n from subscriptions").get().n,0);
    assert.equal(db.prepare("select playback_rate from prefs join users on users.id=prefs.user_id join auth_tokens on auth_tokens.user_id=users.id where token='test-session' and username='example'").get().playback_rate,1.5);
  } finally {
    db.close();
    rmSync(dir,{recursive:true});
  }
});

test("红果季表集数高于详情时保留差额并阻止提前合并", async () => {
  const c = createCatalog({sources:{get:id=>({id,type:"builtin"})}, provider:{
    detail:async()=>({badge:"全2集",completionTotal:2,title:"样本",episodes:[{id:"11"},{id:"12"}]}),
    seriesSeasons:async()=>[{id:"123",season:4,vod_episodes:3}],
  }});
  const row = await c.detail("hongguo","123");
  assert.equal(row.totalEpisodes,3);
  assert.equal(row.episodes.length,2);
  assert.equal(row.subscriptionComplete,false);
});

test("跳过上游缺失集时保留真实集号，缺集恢复后允许合并",async()=>{
  let numbers=[1,3,4];
  const c=createCatalog({sources:{get:id=>({id,type:"builtin"})},provider:{
    detail:async()=>({badge:"全"+numbers.length+"集",completionTotal:numbers.length,title:"样本",
      episodes:numbers.map(number=>({id:String(100+number),number,title:"第 "+number+" 集"}))}),
    seriesSeasons:async()=>[{id:"123",season:4,vod_episodes:4}]
  }});
  const row=await c.detail("hongguo","123");
  assert.equal(row.totalEpisodes,4);
  assert.equal(row.episodes[1].name,"第 3 集");
  assert.equal(row.gapLabel,"第 2 集暂未提供");
  assert.equal(row.subscriptionComplete,false);
  numbers=[1,2,3,4];
  const full=await c.detail("hongguo","123");
  assert.equal(full.gapLabel,undefined);
  assert.equal(full.subscriptionComplete,true);
});

test("季表和完结详情一致时保留跨季连续原号，缺集或证据冲突仍报告缺口",async()=>{
  let numbers=[132,133,134],advertised=3;
  const c=createCatalog({sources:{get:id=>({id,type:"builtin"})},provider:{
    detail:async()=>({badge:"全3集",completionBadge:"全3集",completionTotal:3,title:"样本",
      episodes:numbers.map(number=>({id:String(100+number),number,title:"第 "+number+" 集"}))}),
    seriesSeasons:async()=>[{id:"123",season:3,vod_episodes:advertised}]
  }});
  const row=await c.detail("hongguo","123");
  assert.equal(row.totalEpisodes,3);
  assert.equal(row.episodes[0].name,"第 132 集");
  assert.equal(row.gapLabel,undefined);
  assert.equal(row.subscriptionComplete,true);
  advertised=134;
  assert.equal((await c.detail("hongguo","123")).subscriptionComplete,false);
  advertised=3;
  numbers=[132,134,135];
  assert.match((await c.detail("hongguo","123")).gapLabel,/133/);
});

test('内置详情错误映射保留下架证据强度，不能将普通 404 或设备无效当作作品下架',async()=>{
  for(const [message,signal] of [['Request failed with status code 404','missing'],['设备身份无效','unavailable'],['详情接口不存在','unavailable'],['剧集不存在','gone']]){
    const c=createCatalog({sources:{get:id=>({id,type:"builtin"})},provider:{
      detail:async()=>{throw new Error(message);},seriesSeasons:async()=>[]
    }});
    await assert.rejects(c.detail("hongguo","123"), {code:"NOT_FOUND",detailFailure:signal});
  }
});
