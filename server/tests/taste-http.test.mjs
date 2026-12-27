import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createServer } from "../http.mjs";
import { createRecommend } from "../recommend.mjs";

test("推荐 HTTP 隔离两个账号及访客，并拒绝过期凭据和身份不符", async () => {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE users(id INTEGER PRIMARY KEY); INSERT INTO users VALUES (1),(2)");
  const users = {
    auth: key => key === "account-a" ? {id:1} : key === "account-b" ? {id:2} : null,
    listHistory: () => [],
    allHistory: () => { throw Error("must not read other accounts"); },
  };
  const items = [{source:"demo",id:"a",title:"甲",tags:["仙侠"]},{source:"demo",id:"b",title:"乙",tags:["都市"]}];
  const catalog = {recommend: async () => ({source:"demo",items})};
  const recommend = createRecommend({db,users,catalog});
  const server = createServer({recommend,users,catalog,token:"",webDir:process.cwd(),sources:{},provider:{}});
  try {
    await new Promise((resolve,reject) => { server.once("error",reject); server.listen(0,"127.0.0.1",resolve); });
    const base = "http://127.0.0.1:" + server.address().port;
    const post = (route,key,body) => fetch(base + "/api/" + route, {
      method:"POST",headers:{"content-type":"application/json",origin:base,...(key ? {"x-auth-token":key}: {})},
      body:JSON.stringify(body),
    });
    const preferences = liked => ({type:"genres",liked,disliked:[]});
    for (const [key,owner,tag] of [["account-a","u1","仙侠"],["account-b","u2","都市"]]) {
      const res = await post("taste",key,{owner,change:preferences([tag])});
      assert.equal(res.status,200);
      assert.deepEqual((await res.json()).preferences.liked,[tag]);
      assert.match(res.headers.get("cache-control"),/no-store/);
    }
    for (const [key,owner,id] of [["account-a","u1","a"],["account-b","u2","b"]]) {
      const res = await post("for-you",key,{owner,user:{id:99},guest:{prefs:{0:{liked:["古装"]}}}});
      assert.equal(res.status,200);
      assert.equal((await res.json()).items[0].id,id);
    }
    assert.equal((await post("for-you","expired",{owner:"guest"})).status,401);
    assert.equal((await post("taste","account-a",{owner:"u2",change:preferences(["古装"])})).status,401);
    assert.equal((await post("taste",null,{owner:"u1"})).status,401);
    const guest = await post("taste",null,{owner:"guest",change:preferences(["古装"])});
    assert.equal(guest.status,200);
    assert.deepEqual((await guest.json()).patch.prefs.liked,["古装"]);
    assert.deepEqual((await (await post("taste",null,{owner:"guest"})).json()).preferences.liked,[]);
    const feedback = {type:"feedback", action:"block", item:{source:"demo",id:"a",title:"甲",tags:["仙侠"]}};
    const guestPrefs = {0:{liked:["仙侠"],disliked:[],feedback:[]}};
    const blockedGuest = await post("taste",null,{owner:"guest",guest:{prefs:guestPrefs},change:feedback});
    assert.equal(blockedGuest.status,200);
    const guestBlockedPrefs = (await blockedGuest.json()).patch.prefs;
    assert.equal(guestBlockedPrefs.feedback[0].id,"a");
    const guestBlockedFeed = await post("for-you",null,{owner:"guest",guest:{prefs:{0:guestBlockedPrefs}}});
    assert.equal((await guestBlockedFeed.json()).items.find(x=>x.id==="a"),undefined);
    const guestUndo = await post("taste",null,{owner:"guest",guest:{prefs:{0:guestBlockedPrefs}},change:{type:"undo",item:feedback.item}});
    assert.equal((await guestUndo.json()).patch.prefs.feedback.length,0);
    const own = await post("taste","account-a",{owner:"u1",change:{type:"event",events:[{kind:"watch",source:"demo",id:"a",title:"甲",tags:["仙侠"],at:Date.now(),sessionId:"s1",episodeId:"e1",watchedMs:12000,coveredMs:12000,dur:30}]}});
    assert.equal(own.status,200);
    const beforeReset = db.prepare("SELECT COUNT(*) AS n FROM taste_events WHERE uid=1").get().n;
    assert.equal(beforeReset,1);
    const reset = await post("taste","account-a",{owner:"u1",change:{type:"reset"}});
    assert.equal(reset.status,200);
    assert.deepEqual((await reset.json()).preferences.liked,[]);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM taste_events WHERE uid=1").get().n,beforeReset);
    assert.deepEqual((await (await post("taste","account-b",{owner:"u2"})).json()).preferences.liked,["都市"]);

  } finally {
    if (server.listening) await new Promise(resolve => server.close(resolve));
    recommend.stop();
    db.close();
  }
});
