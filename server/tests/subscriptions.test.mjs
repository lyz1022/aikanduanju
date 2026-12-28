import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, rmSync } from "node:fs";
import { openDb } from "../db.mjs";
import { UserStore } from "../users.mjs";
import { createSubscriptions } from "../subscriptions.mjs";

const series = { source: "hema", id: "101" };
const hg = { source: "hongguo", id: "101" };
const episodes = (...names) => names.map(id => ({ id }));
const season = n => ({ id: String(100 + n), title: "本季 " + n, season: n, playable: true });

function setup(t, initial = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "aikan-subs-"));
  const db = openDb(root);
  const users = new UserStore(db);
  const media = {done:[],failed:[],canceled:[],active:false,merged:false,...initial};
  const created = [], merged = [];
  let time = 1_200_000, calls = 0;
  const data = { title: "真实标题", cover: "", episodes: episodes("a", "b"), finished: false };
  const catalog = { async detail(source, id) {
    ++calls;
    return structuredClone({source,id,...data});
  }};
  const downloads = {
    async inspectSeries() { return structuredClone(media); },
    async create(body) { assert.ok(body.shouldRun()); created.push(body); },
    async mergeSeries(source, id, detail, options) {
      assert.ok(options.shouldRun());
      merged.push({ source, id, detail, ...options });
      media.merged = true;
    },
  };
  function start(canDownload = true) {
    return createSubscriptions({ db, catalog, downloads, now: () => time, canDownload });
  }
  const sub = start();
  t.after(() => { sub.stop(); db.close(); rmSync(root,{ recursive:true,force:true }); });
  return {sub, db, users, media, catalog, downloads, data, created, merged, start,
    calls: () => calls, now: () => time, tick: ms => time += ms };
}

test("旧集建立基准，追更按 ID 识别新增，手动取消和临时消失不当成新增", async t => {
  const { sub, data, created, media, tick, calls } = setup(t);
  const x = await sub.save(0, { ...series, title:"不采信",fillMissing:false });
  assert.equal(x.title,"真实标题");
  assert.equal(x.intervalHours,6);
  assert.equal(x.nextCheckAt - x.lastCheckAt,21600000);
  assert.equal(created.length,0);
  data.episodes = episodes("b","c","z");
  media.canceled = ["z"];
  await sub.check(0,series.source,series.id);
  assert.deepEqual(created[0].episodeIds,["c"]);
  assert.ok(created[0].subscription && !created[0].merge);
  media.active = true;
  tick(10000);
  await sub.scan();
  assert.equal(calls(),2);
  media.active = false;
  media.done = ["c"];
  tick(10000);
  await sub.scan();
  assert.equal(sub.list(0)[0].done,1);
  data.episodes = episodes("b","a","c","z");
  await sub.check(0,series.source,series.id);
  assert.equal(created.length,1);
  await sub.save(0,{...series,fillMissing:true});
  assert.deepEqual(created[1].episodeIds,["b","a"]);
});

test("默认首检补齐，关闭追更时仅补已知缺集，失败重试可独立关闭", async t => {
  const {sub,created,media,data,tick}=setup(t,{done:["a"]});
  const first = await sub.save(0,{...series, retryFailed:false});
  assert.deepEqual(created[0].episodeIds,["b"]);
  assert.equal(first.status,"downloading");
  media.failed = ["b"];
  await sub.check(0,series.source,series.id);
  assert.equal(created.length,1);
  assert.equal(sub.list(0)[0].failed,1);
  media.done = [];
  data.episodes = episodes("a","b","c");
  await sub.save(0,{...series,autoUpdate:false});
  assert.deepEqual(created[1].episodeIds,["a"]);
  await sub.save(0,{...series,fillMissing:false,retryFailed:true});
  assert.equal(created.length,2);
  tick(60_000);
  await sub.check(0,series.source,series.id);
  assert.deepEqual(created[2].episodeIds,["b"]);
});

test("分集先按 1、5、15 分钟重试，再按订阅周期巡检，重启和重复检查不重置等待", async t => {
  const {sub,media,created,now,tick,start} = setup(t);
  await sub.save(0,series);
  media.failed = ["a"];
  media.done = ["b"];
  for (const delay of [60_000,300_000,900_000]) {
    tick(10_000);
    await sub.scan();
    assert.equal(sub.list(0)[0].nextCheckAt-now(),delay);
    assert.equal(sub.list(0)[0].retryMode,'short');
    assert.equal(sub.list(0)[0].triage.kind,'wait');
    const count=created.length;
    tick(delay-1); await sub.scan(); assert.equal(created.length,count);
    await sub.check(0,series.source,series.id);
    await sub.save(0,{...series,intervalHours:1});
    assert.equal(created.length,count);
    assert.equal(sub.list(0)[0].nextCheckAt-now(),1);
    tick(1); await sub.scan(); assert.equal(created.length,count+1);
    assert.deepEqual(created.at(-1).episodeIds,["a"]);
  }
  sub.stop();
  const next=start();
  tick(10_000);
  await next.scan();
  assert.match(next.list(0)[0].message,/巡检/);
  assert.equal(next.list(0)[0].nextCheckAt,now()+3600_000);
  next.stop();
  const resumed=start();
  tick(3599_999);
  await resumed.scan();
  await resumed.check(0,series.source,series.id);
  await resumed.save(0,{...series,fillMissing:false});
  assert.equal(resumed.list(0)[0].nextCheckAt,now()+1);
  assert.equal(created.length,4);
  tick(1);
  await Promise.all([resumed.scan(),resumed.check(0,series.source,series.id)]);
  assert.equal(created.length,5);
  assert.deepEqual(created.at(-1).episodeIds,["a"]);
  // 任务排队跨过多个周期，结束后从再次核实失败时算起，不追补错过的轮次。
  media.active=true;
  tick(6*3600_000);
  await resumed.scan();
  media.active=false;
  tick(10_000);
  await resumed.scan();
  assert.equal(created.length,5);
  assert.equal(resumed.list(0)[0].nextCheckAt,now()+3600_000);
  assert.equal(resumed.list(0)[0].retryMode,'periodic');
  assert.equal(resumed.list(0)[0].triage.kind,'action');
  tick(3600_000);
  await resumed.scan();
  assert.equal(created.length,6);
  media.done=["a","b"];
  media.failed=[];
  tick(10_000);
  await resumed.scan();
  tick(3600_000);
  await resumed.scan();
  assert.equal(created.length,6);
  assert.equal(resumed.list(0)[0].failed,0);
});

test("旧版耗尽短重试的分集到期即巡检，跳过已补齐、已取消和已下架的分集",async t=>{
  const {sub,db,media,created,tick,now,data}=setup(t);
  data.episodes=episodes("a","b","c","d","e");
  await sub.save(0,{...series,fillMissing:false,autoUpdate:false});
  const state=JSON.parse(db.prepare("SELECT state FROM subscriptions").get().state);
  state.attempts=state.known.map(ep=>[ep,{count:3}]);
  state.status="failed";
  db.prepare("UPDATE subscriptions SET state=?").run(JSON.stringify(state));
  media.failed=["a","b","d"];
  media.done=["c"];
  media.canceled=["e"];
  data.episodes=episodes("b","c","e","a");
  const period=6*3600_000;
  tick(period-1);
  await sub.check(0,series.source,series.id);
  assert.equal(sub.list(0)[0].nextCheckAt,now()+1);
  assert.equal(created.length,0);
  tick(1);
  await sub.scan();
  assert.deepEqual(created.map(t=>t.episodeIds),[["a","b"]]);
  media.canceled=["a","e"];
  media.failed=["b"];
  tick(10_000);
  await sub.scan();
  tick(period);
  await sub.save(0,{...series,retryFailed:false});
  await sub.scan();
  assert.equal(created.length,1);
  await sub.save(0,{...series,enabled:false,retryFailed:true});
  tick(period);
  await sub.scan();
  assert.equal(created.length,1);
  await sub.save(0,{...series,enabled:true});
  assert.deepEqual(created.map(t=>t.episodeIds),[["a","b"],["b"]]);
});

test("其他任务先占用下载位置时，未入队不消耗失败重试次数",async t=>{
  const {sub,downloads,created,now,tick}=setup(t,{failed:["a"],done:["b"]});
  await sub.save(0,series);
  const create=downloads.create;
  downloads.create=async()=>{throw Object.assign(new Error(),{code:"BUSY"});};
  tick(60_000); await sub.scan();
  assert.equal(created.length,0);
  downloads.create=create;
  tick(10_000); await sub.scan();
  assert.equal(created.length,1);
  tick(10_000); await sub.scan();
  assert.equal(sub.list(0)[0].nextCheckAt-now(),300_000);
});

test("仅明确完结且可下载目录完整时合并，同一季不会重复合并", async t => {
  const {sub,data,merged,media} = setup(t,{done:["a","b"]});
  data.finished=true;
  await sub.save(0,{...series,mergeOnFinish:true,keepEpisodes:false});
  data.totalEpisodes=3;
  data.subscriptionComplete=true;
  await sub.check(0,series.source,series.id);
  assert.equal(merged.length,0);
  data.totalEpisodes=2;
  media.active=true;
  await sub.check(0,series.source,series.id);
  assert.equal(merged.length,0);
  media.active=false;
  await sub.check(0,series.source,series.id);
  assert.equal(merged[0].keepEpisodes,false);
  assert.equal(sub.list(0)[0].status,"merged");
  await sub.check(0,series.source,series.id);
  assert.equal(merged.length,1);
});

test("新一季到达后独立建订阅和分集任务，待上线、重排和冲突不触发", async t => {
  const {sub,data,created} = setup(t);
  data.seasons=[season(1),season(2),{...season(3),playable:false}];
  await sub.save(0,{...hg,autoSeasons:true,fillMissing:false,quality:"1080p"});
  assert.equal(sub.list(0).length,1);
  data.seasons=[season(1),season(3),season(3)];
  await sub.check(0,hg.source,hg.id);
  assert.equal(sub.list(0).length,1);
  data.seasons=[season(2),season(3),season(1)];
  await sub.check(0,hg.source,hg.id);
  await sub.scan();
  assert.equal(sub.list(0).length,2);
  assert.equal(created.length,1);
  assert.equal(created[0].quality,"1080p");
  assert.equal(created[0].id,"103");
  data.episodes.push({id:"c"});
  await sub.check(0,hg.source,"103");
  assert.deepEqual(created[1].episodeIds,["c"]);
  sub.remove(0,hg.source,"103");
  await sub.check(0,hg.source,hg.id);
  assert.equal(sub.list(0).length,1);
});

test("空季表只在确认无季表时建立基准，上游失败后恢复不下载旧季", async t => {
  const {sub,data}=setup(t);
  data.seasons=[]; data.seasonLookupOk=false;
  await sub.save(0,{...hg,autoSeasons:true,fillMissing:false});
  data.seasons=[season(1),season(2)]; data.seasonLookupOk=true;
  await sub.check(0,hg.source,hg.id);
  assert.equal(sub.list(0).length,1);
  data.seasons=[]; data.builtin=true; data.noSeasonTable=true;
  await sub.save(0,{...hg,id:"102",autoSeasons:true,fillMissing:false});
  data.noSeasonTable=false;
  data.seasons=[season(2),season(3)].map(s=>({...s,episodes:2}));
  await sub.check(0,hg.source,"102");
  assert.equal(sub.list(0).length,3);
});

test("旧版首季已齐时补历史季，按季号逐一核验，待上线不抢跑，重启后不重复", async t => {
  const {sub, db, data, catalog, downloads, created, start} = setup(t);
  data.seasons = [season(3), season(1), season(2), {...season(4), playable:false}];
  downloads.inspectSeries = async (_, id) => ({
    done: id === "101" ? ["a","b"] : [], failed: [], canceled: [],
  });
  await sub.save(0,{...hg, quality:"auto", autoSeasons:true});
  db.exec("UPDATE subscriptions SET options=json_remove(options,'$.includeSeasons')");
  assert.equal(sub.list(0)[0].includeSeasons,false);
  const result = await sub.save(0,{...hg,includeSeasons:true,quality:"best"});
  assert.equal(result.done,2);
  const rows = sub.list(0);
  assert.equal(rows.length,3);
  assert.ok(rows.every(r => r.includeSeasons === (r.id === hg.id) && r.quality === "best"));
  assert.ok(rows.every(r => r.autoSeasons === (r.id === hg.id)));
  const read = catalog.detail;
  let inFlight = 0;
  catalog.detail = async (...args) => {
    assert.equal(++inFlight,1);
    await new Promise(setImmediate);
    --inFlight;
    return read(...args);
  };
  await sub.scan();
  assert.deepEqual(created.map(x=>x.id),["102","103"]);
  assert.ok(created.every(x=>x.subscriptionDetail.id === x.id && x.quality === "best"));
  sub.remove(0,hg.source,"102");
  sub.stop();
  const next = start();
  data.seasons[3].playable = true;
  await next.check(0,hg.source,hg.id);
  await next.scan();
  assert.deepEqual(created.map(x=>x.id),["102","103","104"]);
  assert.equal(next.has(0,hg.source,"102"),false);
  assert.equal(next.list(0).length,3);
  next.remove(0,hg.source,"104");
  await next.check(0,hg.source,"103");
  assert.equal(next.has(0,hg.source,"104"),false);
});

test("补其他季含更早的已上线季，保留手动暂停，取消后不重新建立，未开启追季时不扩展", async t => {
  const {sub, data, created} = setup(t);
  data.seasons = [season(1),season(2),season(3)];
  await sub.save(0,{...hg,id:"102",enabled:false,quality:"720p"});
  const main = {...hg,id:"103"};
  const result = await sub.save(0,{...main,includeSeasons:true,fillMissing:false});
  assert.equal(result.quality,"best");
  await sub.scan();
  assert.deepEqual(created.map(x=>x.id),["101"]);
  const paused = sub.list(0).find(r=>r.id==="102");
  assert.equal(paused.quality,"720p");
  assert.equal(paused.status,"paused");
  sub.remove(0,hg.source,"101");
  data.seasons.push(season(4));
  await sub.check(0,hg.source,"103");
  assert.equal(sub.list(0).length,2);
  await sub.save(0,{...main,includeSeasons:false});
  await sub.save(0,{...main,includeSeasons:true});
  assert.equal(sub.has(0,hg.source,"101"),false);
  assert.equal(sub.has(0,hg.source,"104"),true);
});

test("不把开启自动追季之前已上线的季当作新增", async t => {
  const {sub,data} = setup(t);
  data.seasons = [season(1)];
  await sub.save(0,{...hg,fillMissing:false});
  data.seasons.push(season(2));
  await sub.save(0,{...hg,autoSeasons:true});
  assert.equal(sub.list(0).length,1);
  data.seasons.push(season(3));
  await sub.check(0,hg.source,hg.id);
  assert.ok(sub.has(0,hg.source,"103"));
});

test("季表缺失或冲突稍后再试，子季所属系列不一致或季号改变不得下载", async t => {
  const {sub,data,created,tick} = setup(t);
  data.seasons = []; data.seasonLookupOk = false;
  const first = await sub.save(0,{...hg,includeSeasons:true,fillMissing:false});
  assert.match(first.message,/核实季表/);
  data.seasonLookupOk = true;
  data.seasons = [season(1),season(2),season(2)];
  await sub.check(0,hg.source,hg.id);
  assert.equal(sub.list(0).length,1);
  data.seasons.pop();
  await sub.check(0,hg.source,hg.id);
  assert.equal(sub.list(0).length,2);
  for (const seasons of [[],[season(2)],[season(1),{...season(2),season:3}]]) {
    data.seasons=seasons;
    await sub.scan();
    assert.equal(created.length,0);
    assert.match(sub.list(0).find(r => r.id==="102").message,/暂缓/);
    tick(300_000);
  }
  data.seasons=[season(1),season(2)];
  await sub.scan();
  assert.deepEqual(created.map(x=>x.id),["102"]);
});

test("各来源默认不限单季集数，红果默认最高画质，显式画质保留", async t => {
  const {sub,data,created} = setup(t);
  data.episodes = Array.from({length:1201},(_,i)=>({id:String(i+1)}));
  const item=await sub.save(0,hg);
  assert.equal(item.quality,"best");
  assert.equal(created[0].episodeIds.length,1201);
  assert.equal(created[0].quality,"best");
  assert.equal((await sub.save(0,series)).total,1201);
  data.episodes = episodes("a");
  assert.equal((await sub.save(0,series)).quality,"auto");
  await sub.save(0,{...hg,quality:"auto"});
  assert.equal((await sub.save(0,{...hg,enabled:false})).quality,"auto");
});

test("显式下载上限同样约束红果，不会被默认上限覆盖", async t => {
  const {sub,created} = setup(t);
  const old = process.env.DOWNLOAD_MAX_EPISODES;
  try {
    process.env.DOWNLOAD_MAX_EPISODES = "1";
    await assert.rejects(sub.save(0,hg),{code:"BAD_INPUT"});
    assert.equal(created.length,0);
  } finally {
    if (old === undefined) delete process.env.DOWNLOAD_MAX_EPISODES;
    else process.env.DOWNLOAD_MAX_EPISODES = old;
  }
});

test("多季入库中途失败，子订阅与已纳入记录一起回滚，检查可重试", async t => {
  const {sub,db,data,created} = setup(t);
  data.seasons = [season(1),season(2),season(3)];
  db.exec(`CREATE TRIGGER reject_third BEFORE INSERT ON subscriptions WHEN NEW.vod_id='103'
    BEGIN SELECT RAISE(ABORT, 'busy'); END;`);
  const result=await sub.save(0,{...hg,includeSeasons:true,fillMissing:false});
  assert.equal(result.status,"failed");
  assert.equal(sub.list(0).length,1);
  db.exec("DROP TRIGGER reject_third");
  await sub.check(0,hg.source,hg.id);
  await sub.scan();
  assert.deepEqual(created.map(x=>x.id),["102","103"]);
});

test("并发检查共享请求，取消或暂停时上游迟到的结果不能重新开始下载", async t => {
  const {sub,catalog,created,calls} = setup(t);
  await sub.save(0,{...series,fillMissing:false});
  const read=catalog.detail;
  const gate=Promise.withResolvers(), started=Promise.withResolvers();
  catalog.detail=async (...args)=>{started.resolve();await gate.promise;return {...await read(...args),episodes:episodes("a","b","c")};};
  const checks=[1,2,3].map(()=>sub.check(0,series.source,series.id));
  await started.promise;
  await sub.save(0,{...series,enabled:false});
  gate.resolve();await Promise.all(checks);
  assert.equal(sub.list(0)[0].status,"paused");
  assert.equal(calls(),2);
  assert.equal(created.length,0);
  assert.ok(sub.has(0,series.source,series.id));
  sub.remove(0,series.source,series.id);
  assert.equal(sub.list(0).length,0);
});

test("个人订阅和共享订阅隔离，重启保留基准，账号注销仅删除个人设置", async t => {
  const {users,sub,data,start,created} = setup(t);
  const user=users.register("sub_test","test-password").user;
  await sub.save(user.id,{...series,fillMissing:false});
  await sub.save(0,{...series,enabled:false});
  sub.stop();
  const next=start();
  data.episodes.push({id:"c"});
  await next.check(user.id,series.source,series.id);
  assert.deepEqual(created[0].episodeIds,["c"]);
  users.deleteAccount(user.id,"test-password");
  assert.equal(next.list(0)[0].enabled,false);
  assert.equal(next.has(user.id,series.source,series.id),false);
  assert.throws(()=>next.list(user.id),{code:"UNAUTHORIZED"});
});

test("权限、来源、间隔及选项严格校验，未授权或不可用来源不能注入剧集信息", async t => {
  const {sub,start,created,catalog} = setup(t);
  await assert.rejects(start(false).save(0,series), {code:"PROTECTED"});
  await assert.rejects(sub.save(42,series),{code:"UNAUTHORIZED"});
  for (const opts of [{quality:"1080p"},{quality:"best"},{autoSeasons:true},{includeSeasons:true},{includeSeasons:"true"},{intervalHours:0},{enabled:"1"},{source:"../"}])
    await assert.rejects(sub.save(0,{...series,...opts}),{code:"BAD_INPUT"});
  catalog.detail=async()=>({ ...series, episodes:episodes("a","a") });
  await assert.rejects(sub.save(0,series),{code:"BAD_INPUT"});
  assert.equal(created.length,0);
  assert.deepEqual(sub.list(0),[]);
});

test("合并排队期间立即返回，跨账号去重及保留，暂停使旧任务失效", {timeout:2500}, async t => {
  const {sub,data,downloads,media,tick,calls,users} = setup(t,{done:["a","b"]});
  Object.assign(data,{finished:true,subscriptionComplete:true});
  const gate = Promise.withResolvers();
  let count=0, options;
  downloads.mergeSeries = async (_source,_id,_d,opts) => {
    ++count; options=opts;
    await gate.promise;
    media.merged=true;
  };
  const first = await sub.save(0,{...series,mergeOnFinish:true,keepEpisodes:false});
  assert.equal(first.status,"downloading");
  assert.ok(options.shouldRun());
  assert.equal(options.shouldKeep(),false);
  await sub.check(0,series.source,series.id);
  tick(10_000); await sub.scan();
  assert.equal(calls(),1);
  const user=users.register("test_merge","test-password").user;
  await sub.save(user.id,{...series,mergeOnFinish:true});
  assert.ok(options.shouldKeep());
  assert.equal(count,1);
  await sub.save(0,{...series,enabled:false});
  assert.equal(options.shouldRun(),false);
  gate.resolve(); await new Promise(setImmediate);
  assert.equal(sub.list(0)[0].status,"paused");
  tick(10_000); await sub.scan();
  assert.equal(sub.list(user.id)[0].status,"merged");
  assert.equal(count,1);
});

test("手动取消的合并不会自动重建，只有关闭再开启完结合并才会重试", async t => {
  const {sub,data,downloads,tick,start} = setup(t,{done:["a","b"]});
  Object.assign(data,{finished:true,subscriptionComplete:true});
  let count=0;
  downloads.mergeSeries = async () => {
    ++count;
    throw Object.assign(new Error("不向用户透露"),{canceled:true});
  };
  await sub.save(0,{...series,mergeOnFinish:true});
  assert.match(sub.list(0)[0].message,/取消合并/);
  sub.stop();
  const next=start();
  tick(86400_000); await next.scan();
  await next.check(0,series.source,series.id);
  assert.equal(count,1);
  await next.save(0,{...series,mergeOnFinish:false});
  await next.save(0,{...series,mergeOnFinish:true});
  assert.equal(count,2);
});

test("合并失败按 1、5、15 分钟重试，手动检查不能提前重试或超过三次", async t => {
  const {sub,data,downloads,tick} = setup(t,{done:["a","b"]});
  Object.assign(data,{finished:true,subscriptionComplete:true});
  let count=0;
  downloads.mergeSeries = async () => {
    ++count;
    throw new Error("secret");
  };
  await sub.save(0,{...series,mergeOnFinish:true});
  assert.equal(count,1);
  for (const delay of [60_000,300_000,900_000]) {
    const before=count;
    tick(delay-1);
    await sub.check(0,series.source,series.id);
    assert.equal(count,before);
    tick(1); await sub.scan();
    assert.equal(count,before+1);
  }
  tick(86400_000);
  await sub.check(0,series.source,series.id);
  assert.equal(count,4);
  assert.equal(sub.list(0)[0].status,"failed");
  assert.match(sub.list(0)[0].message,/上限/);
});

test("手动重试后立即观察下载进度，不改变同剧暂停订阅和其他剧的计划", async t => {
  const {sub,media,created,tick} = setup(t,{done:["a"],failed:["b"]});
  await sub.save(0,{...series,retryFailed:false});
  await sub.save(0,{...hg,enabled:false});
  await sub.save(0,{...series,id:"102",retryFailed:false});
  media.active=true;
  sub.retryStarted(series.source,series.id);
  sub.retryStarted(hg.source,hg.id);
  await sub.scan();
  assert.equal(sub.list(0).find(s=>s.source===series.source&&s.id===series.id).status,"downloading");
  assert.equal(sub.list(0).find(s=>s.source===hg.source).status,"paused");
  assert.equal(sub.list(0).find(s=>s.id==="102").status,"failed");
  media.active=false;
  media.done=["a","b"];
  media.failed=[];
  tick(10001);
  await sub.scan();
  assert.equal(sub.list(0).find(s=>s.source===series.source&&s.id===series.id).done,2);
  assert.equal(created.length,0);
});

test("明确下架须跨时段重复核验，保留进度与资料，重启后恢复上架仅追新集",async t=>{
  const {sub,media,data,start,tick,now,catalog,created}=setup(t,{done:["a","b"]});
  Object.assign(data,{cover:"old-poster",finished:true,subscriptionComplete:true,totalEpisodes:2});
  const first=await sub.save(0,{...series,intervalHours:3});
  const hour=3600000;
  const read=catalog.detail;
  catalog.detail=async()=>{throw Object.assign(new Error("该剧目已下架"),{code:"NOT_FOUND"});};
  for(let i=0;i<3;i++){
    const item=await sub.check(0,series.source,series.id);
    assert.equal(item.availability,"suspected");
    assert.equal(item.delistChecks,1);
    assert.equal(item.nextCheckAt-now(),hour*3);
    assert.equal(item.done,2);
  }
  tick(hour*3);
  await sub.scan();
  assert.equal(sub.list(0)[0].delistChecks,2);
  sub.stop();
  const restarted=start();
  tick(hour*3);
  await restarted.scan();
  const item=restarted.list(0)[0];
  assert.equal(item.availability,"delisted");
  assert.equal(item.status,"waiting");
  for(const k of ["title","cover","finished","total","done","intervalHours","enabled"])assert.equal(item[k],first[k]);
  assert.equal(item.nextCheckAt-now(),hour*24);
  assert.equal(item.effectiveIntervalHours,24);
  assert.equal(created.length,0);
  catalog.detail=read;
  data.episodes.push({id:"c"});
  data.totalEpisodes=3;
  tick(hour*24-1);
  await restarted.scan();assert.equal(created.length,0);
  tick(1);
  await restarted.scan();
  assert.equal(restarted.list(0)[0].availability,"restored");
  assert.deepEqual(created.map(it=>it.episodeIds),[["c"]]);
  media.done.push("c");
  tick(10000);await restarted.scan();
  const x=restarted.list(0)[0];
  assert.equal(x.availability,"restored");
  assert.equal(x.nextCheckAt-now(),hour*3);
  tick(hour*3);await restarted.scan();
  assert.equal(restarted.list(0)[0].availability,"available");
  assert.equal(created.length,1);
});

test("空片单、接口故障、限流与无权限不能当作下架，不能覆盖已有本地统计",async t=>{
  const {sub,tick,now,catalog,data}=setup(t,{done:["a","b"]});
  Object.assign(data,{cover:"existing",totalEpisodes:2,finished:true});
  const original=await sub.save(0,series);
  const broken=[
    ["TIMEOUT","连接超时","network"],
    ["ECONNRESET","https://example.com/private?key=secret","network"],
    ["NOT_FOUND","源不存在","unavailable"],
    ["NOT_FOUND","该内容未公开或暂不可用","suspected"],
    ["NOT_FOUND","HTTP 404","suspected"],
    ["UPSTREAM","目录异常","unavailable"],
    ["EMPTY","详情为空","unavailable"],
    ["RATE_LIMITED","请稍后再试","unavailable"],
    ["","无分集","unavailable"],
  ];
  for(const [code,message,expected] of broken){
    catalog.detail=async()=>{
      if(!code)return {...series,title:"下架占位",cover:"",episodes:[]};
      throw Object.assign(new Error(message),{code});
    };
    for(let i=0;i<4;i++){
      tick(6*3600000);
      await sub.scan();
      const x=sub.list(0)[0];
      assert.equal(x.availability,expected);
      assert.equal(x.delistChecks,0);
      assert.equal(x.nextCheckAt-now(),6*3600000);
      assert.doesNotMatch(x.message,/secret/);
      for(const key of ["title","cover","done","total","finished","enabled"])assert.equal(x[key],original[key]);
    }
  }
});

test("部分片源暂缺时仅统计落盘的旧集，避免错误合并；可用分集恢复后校验并继续",async t=>{
  const {sub,media,data,merged,created,downloads}=setup(t,{done:["a","b"]});
  downloads.inspectSeries=async(_,id,detail)=>({...media,done:media.done.filter(k=>detail.episodes.some(e=>e.id===k))});
  await sub.save(0,{...series,mergeOnFinish:true});
  Object.assign(data,{episodes:episodes("a"),finished:true,subscriptionComplete:true,totalEpisodes:1});
  const partial=await sub.check(0,series.source,series.id);
  assert.equal(partial.availability,"partial");
  assert.equal(partial.total,2);
  assert.equal(partial.done,2);
  assert.equal(merged.length,0);
  media.done.pop();
  assert.equal((await sub.check(0,series.source,series.id)).done,1);
  assert.equal(created.length,0);
  data.totalEpisodes=2;
  data.episodes=episodes("a","b");
  const returned=await sub.check(0,series.source,series.id);
  assert.equal(returned.availability,"available");
  assert.deepEqual(created.map(j=>j.episodeIds),[["b"]]);
});

test("失败证据被网络异常打断后重新累计，本地检查错误不能触发下架",async t=>{
  const {sub,downloads,tick,catalog}=setup(t,{done:["a","b"]});
  await sub.save(0,series);
  const current=catalog.detail;
  const gone=async()=>{throw Object.assign(new Error("作品已下架"),{code:"NOT_FOUND"});};
  catalog.detail=gone;
  await sub.check(0,series.source,series.id);
  catalog.detail=async()=>{throw Object.assign(new Error("timeout"),{code:"TIMEOUT"});};
  tick(3600000);
  assert.equal((await sub.check(0,series.source,series.id)).availability,"network");
  catalog.detail=gone;
  assert.equal((await sub.check(0,series.source,series.id)).delistChecks,1);
  catalog.detail=current;
  downloads.inspectSeries=gone;
  for(let i=0;i<4;i++){
    tick(3600000);
    const x=await sub.check(0,series.source,series.id);
    assert.equal(x.status,"failed");
    assert.equal(x.delistChecks,0);
    assert.notEqual(x.availability,"delisted");
  }
});

test("只追新增的订阅首检为空时不推断下架，首批上架后按原设置下载", async t=>{
  const {sub,data,created}=setup(t);
  data.episodes=[];
  const empty=await sub.save(0,{...series,fillMissing:false});
  assert.equal(empty.availability,"unavailable");
  data.episodes=episodes("a","b");
  const next=await sub.check(0,series.source,series.id);
  assert.equal(next.status,"downloading");
  assert.equal(next.availability,"available");
  assert.deepEqual(created[0].episodeIds,["a","b"]);
});

test("编号冲突、权限不足均按原周期复核，不误判下架，不丢本地统计", async t=>{
  const {sub,media,data,created,merged,tick,now,catalog}=setup(t,{done:["a","b"]});
  const read=catalog.detail;
  await sub.save(0,{...hg,intervalHours:3,mergeOnFinish:true});
  const period=3*3600000;
  for(const [code,message,expected] of [
    ["EPISODE_CONFLICT","secret","conflict"],
    ["EPISODE_NETWORK","secret","network"],
    ["EPISODE_PERMISSION","secret","restricted"],
    ["UPSTREAM","DIRECTORY_NUMBER_CONFLICT","conflict"],
    ["UPSTREAM","Request failed with status code 403","restricted"],
    ["UNAUTHORIZED","secret","restricted"],
    ["PROTECTED","secret","restricted"],
    ["UPSTREAM","DIRECTORY_REJECTED: 无权限","restricted"],
    ["EPISODE_CONFLICT","secret","conflict"]
  ]) {
    catalog.detail=async()=>{throw Object.assign(new Error(message),{code});};
    tick(period); await sub.scan();
    const x=sub.list(0)[0];
    assert.equal(x.availability,expected);
    assert.equal(x.delistChecks,0);
    assert.equal(x.done,2);
    assert.equal(x.total,2);
    assert.equal(x.nextCheckAt,now()+period);
    assert.doesNotMatch(x.message,/secret/);
    assert.equal(created.length+merged.length,0);
  }
  catalog.detail=read;
  Object.assign(data,{numberRepaired:true,episodes:episodes("a","b","c"),totalEpisodes:3});
  tick(period-1); await sub.scan(); assert.equal(created.length,0);
  tick(1); await sub.scan();
  assert.equal(sub.list(0)[0].availability,"available");
  assert.deepEqual(created.map(job=>job.episodeIds),[["c"]]);
  media.done.push("c");
});

test("编号待核实只下可靠集，重启后按期补回原范围内的缺集，保留取消记录和追更选项",async t=>{
  const {sub,media,data,created,merged,tick,start}=setup(t,{done:["a"],canceled:["c"]});
  const ep=(id,n)=>({id,name:"第 "+n+" 集"});
  Object.assign(data,{numberConflict:true,gapLabel:"第 2、3 集待核实",totalEpisodes:4,finished:true,
    episodes:[ep("a",1),ep("d",4)]});
  const x=await sub.save(0,{...hg,autoUpdate:false,mergeOnFinish:true});
  assert.equal(x.availability,"conflict");
  assert.equal(x.total,4);
  assert.match(x.message,/第 2、3 集待核实/);
  assert.deepEqual(created.map(job=>job.episodeIds),[["d"]]);
  media.done.push("d");
  tick(10000); await sub.scan();
  const y=sub.list(0)[0];
  assert.equal(y.status,"waiting");
  assert.equal(y.done,2);
  assert.equal(merged.length,0);
  sub.stop();
  const next=start();
  Object.assign(data,{numberConflict:false,numberRepaired:true,gapLabel:"",totalEpisodes:5,subscriptionComplete:true,
    episodes:[ep("a",1),ep("b",2),ep("c",3),ep("d",4),ep("e",5)]});
  tick(6*3600000); await next.scan();
  assert.deepEqual(created.map(job=>job.episodeIds),[["d"],["b"]]);
  assert.equal(next.list(0)[0].availability,"available");
  assert.doesNotMatch(next.list(0)[0].message,/待核实/);
  assert.equal(merged.length,0);
});

test("即使未返回空位说明或总数不足，冲突标志仍阻止误报全集和合并",async t=>{
  const {sub,data,merged,created}=setup(t,{done:["a","b"]});
  Object.assign(data,{numberConflict:true,totalEpisodes:2,subscriptionComplete:true,finished:true});
  const x=await sub.save(0,{...hg,mergeOnFinish:true});
  assert.equal(x.availability,"conflict");
  assert.equal(x.status,"waiting");
  assert.equal(merged.length+created.length,0);
});

test("手动检查区分子季季表缺失、冲突和系列不匹配；匹配恢复时才入队", async t => {
  const { sub, data, created } = setup(t);
  data.seasons = [season(1), season(2), season(3)];
  const parent = { ...hg, id:"102" };
  await sub.save(0,{...parent, includeSeasons:true, fillMissing:false});
  assert.equal(sub.has(0,"hongguo","103"),true);
  const child = () => sub.check(0,"hongguo","103");
  for (const [ok, rows, reason] of [
    [false, [], /季表查询未成功/],
    [true, [], /未返回分季记录/],
    [true, [season(3)], /只列出当前季/],
    [true, [season(1),season(2),{...season(3),season:5}], /预期第3季，季表标为第5季/],
    [true, [season(1),season(2),season(3),season(3)], /重复或无效/],
    [true, [season(1),season(2)], /未列出当前剧目/],
    [true, [season(1),season(2),{...season(3),playable:false}], /当前季标为不可播放/],
    [true, [{...season(1),id:"901"},season(2),season(3)], /首季编号.*不一致/],
    [true, [season(1),season(3)], /未列出发起订阅的季/],
    [true, [season(1),{...season(2),playable:false},season(3)], /发起订阅的季标为不可播放/]
  ]) {
    data.seasonLookupOk = ok;
    data.seasons = rows;
    const result = await child();
    assert.equal(result.status,"waiting");
    assert.match(result.message, reason);
    assert.match(result.message, /暂缓下载/);
    assert.equal(created.length,0);
  }
  data.seasons=[season(1),season(2),season(3)];
  await child();
  assert.deepEqual(created.map(x=>x.id),["103"]);
});

test("整剧检查：以当前账号订阅和官方季表核对，无下载记录的新季仅核实后入队，不开启长期追季", async t=>{
  const {sub,db,data,downloads,catalog,created}=setup(t);
  downloads.downloadGroups=async()=>({tasks:[]});
  data.seasons=[season(1)];
  await sub.save(0,{...hg,fillMissing:false,autoSeasons:false});
  data.seasons=[season(1),season(2),{...season(3),playable:false}];
  const original=catalog.detail.bind(catalog);
  let release; const gate=new Promise(r=>release=r);
  catalog.detail=async(s,id,opts)=>{assert.equal(opts.metadataOnly,true);await gate;return original(s,id);};
  const first=await sub.checkSeries(0,hg.source,hg.id);
  assert.equal(first.running,true);
  assert.deepEqual(await sub.checkSeries(0,hg.source,hg.id),first);
  release();
  const finish=async()=>{for(let i=0;i<40 && sub.seriesStatus(0).running;i++)await new Promise(r=>setImmediate(r)); return sub.seriesStatus(0);};
  assert.deepEqual(await finish(),{running:false,checked:2,total:2,added:1,paused:0,attention:0,waiting:0,issues:[],queued:1,discovery:'verified'});
  assert.deepEqual(created.map(x=>x.id),['102']);
  assert.equal(sub.list(0).find(x=>x.id===hg.id).autoSeasons,false);
  assert.equal(db.prepare("select json_extract(state,'$.expectedSeason.season') s from subscriptions where vod_id='102'").get().s,2);
  await sub.remove(0,hg.source,'102');
  await sub.checkSeries(0,hg.source,hg.id);await finish();
  assert.equal(sub.has(0,hg.source,'102'),false);
  assert.equal(sub.has(0,hg.source,'103'),false);
});

test("全系列单季异常不阻断；暂停、不同来源、同名其他组、跨账号不触发",async t=>{
  const {sub,db,data,downloads,catalog,created,users}=setup(t);
  data.seasons=[season(1),season(2),season(3),season(4)];
  for(const id of ['101','102','103','104','105'])await sub.save(0,{...hg,id,enabled:id!=='103',fillMissing:false});
  db.exec("insert into users(id,username,phash,salt,created_at) values(9,'other','x','y',0)");
  await sub.save(9,{...hg,id:'101',fillMissing:false});
  await sub.save(9,{...hg,id:'106',fillMissing:false});
  downloads.downloadGroups=async()=>({tasks:['101','102','103','104','105','106'].map((id,i)=>({
    source:'hongguo',seriesId:id,library:{groupId:id==='105'?'other':'g',season:i+1,seriesName:'同名'}
  }))});
  const ids=[],original=catalog.detail.bind(catalog);
  catalog.detail=async(s,id,opts)=>{assert.equal(opts.metadataOnly,true);ids.push(id);if(id==='102')throw new Error('network');return original(s,id);};
  await sub.checkSeries(0,'hongguo','101');
  for(let i=0;i<30&&sub.seriesStatus(0).running;i++)await new Promise(r=>setImmediate(r));
  const result=sub.seriesStatus(0);
  assert.deepEqual(ids,['101','102','104']);
  assert.equal(result.paused,1);assert.equal(result.attention,0);assert.equal(result.waiting,1);assert.equal(result.issues[0].waiting,true);
  assert.equal(result.checked,3);assert.equal(result.issues[0].id,"102");assert.equal(sub.seriesStatus(9),null);
  await assert.rejects(sub.checkSeries(0,'hongguo','106'),{code:'NOT_FOUND'});
  assert.equal(created.length,0);
});

test("主季暂停时换用启用季不复活取消的第五季；本次核实的新第六季才入队",async t=>{
  const {sub,db,data,downloads,created}=setup(t);
  downloads.downloadGroups=async()=>({tasks:['101','102'].map((id,i)=>({source:'hongguo',seriesId:id,library:{groupId:'g',season:i+1}}))});
  data.seasons=[season(1),season(2)];
  await sub.save(0,{...hg,id:'101',enabled:false,fillMissing:false});
  await sub.save(0,{...hg,id:'102',fillMissing:false});
  db.prepare("update subscriptions set state=json_set(state,'$.handledSeasons', json(?)) where vod_id=?").run('["105"]','101');
  data.seasons=[season(1),season(2),season(5),season(6)];
  await sub.checkSeries(0,'hongguo','101');
  for(let i=0;i<50&&sub.seriesStatus(0).running;i++)await new Promise(r=>setImmediate(r));
  assert.equal(sub.seriesStatus(0).added,1);assert.equal(sub.seriesStatus(0).queued,1);
  assert.equal(sub.seriesStatus(0).paused,1);assert.deepEqual(created.map(t=>t.id),['106']);
  assert.equal(sub.has(0,'hongguo','105'),false);
});

test("正在检查时取消发起订阅，不根据旧视图添加新季或入队",async t=>{
  const {sub,data,downloads,created,catalog}=setup(t);
  downloads.downloadGroups=async()=>({tasks:[]});
  data.seasons=[season(1)];
  await sub.save(0,{...hg,fillMissing:false});
  data.seasons=[season(1),season(2)];
  const original=catalog.detail.bind(catalog);
  let release,entered;
  const hit=new Promise(resolve=>entered=resolve),gate=new Promise(resolve=>release=resolve);
  catalog.detail=async(s,id,o)=>{entered();await gate;return original(s,id,o);};
  await sub.checkSeries(0,hg.source,hg.id);await hit;sub.remove(0,hg.source,hg.id);release();
  for(let i=0;i<30&&sub.seriesStatus(0).running;i++)await new Promise(r=>setImmediate(r));
  assert.equal(created.length,0);assert.deepEqual(sub.list(0),[]);
});

test("新季已有订阅但无NAS下载组：隶属关系仍触发反查，冲突不得入队并报告该季",async t=>{
  const {sub,data,downloads,catalog,created}=setup(t);
  downloads.downloadGroups=async()=>({tasks:[1,2,3,4].map(n=>({source:'hongguo',seriesId:season(n).id,library:{groupId:'one',season:n}}))});
  data.seasons=[1,2,3,4].map(season);
  await sub.save(0,{...hg,autoSeasons:true,fillMissing:false});
  for(const n of [2,3,4])await sub.save(0,{...hg,id:season(n).id,fillMissing:false});
  data.seasons=[1,2,3,4,5].map(season);
  await sub.check(0,'hongguo','101');assert.ok(sub.has(0,'hongguo','105'));
  const original=catalog.detail.bind(catalog), calls=[];
  catalog.detail=async(s,id,opts)=>{
    calls.push(id);const d=await original(s,id,opts);
    if(id==='105') d.seasons=[season(1),{...season(5),season:4}]; return d;
  };
  await sub.checkSeries(0,'hongguo','101');
  for(let i=0;i<30&&sub.seriesStatus(0).running;i++)await new Promise(r=>setImmediate(r));
  const r=sub.seriesStatus(0);
  assert.deepEqual(calls,['101','102','103','104','105']);assert.equal(r.checked,5);assert.equal(r.queued,0);assert.equal(r.added,0);
  assert.equal(r.issues[0].season,5);assert.match(r.issues[0].reason,/暂缓下载/);assert.equal(created.length,0);
});


test("全系列检查期间被取消的初始订阅不会由返回的新季表重建", async t=>{
  const {sub,data,downloads,catalog,created}=setup(t);
  downloads.downloadGroups=async()=>({tasks:["101","105"].map((id,i)=>({source:"hongguo",seriesId:id,library:{groupId:"g",season:i?5:1}}))});
  data.seasons=[season(1)];
  await sub.save(0,{...hg,autoSeasons:true,fillMissing:false});
  data.seasons=[season(1),season(5)];
  await sub.save(0,{...hg,id:"105",fillMissing:false});
  const original=catalog.detail.bind(catalog);let release,entered;
  const hit=new Promise(r=>entered=r),gate=new Promise(r=>release=r);
  catalog.detail=async(s,id,o)=>{if(id==="101"){entered();await gate;}return original(s,id,o);};
  await sub.checkSeries(0,"hongguo","101");await hit;await sub.remove(0,"hongguo","105");release();
  for(let i=0;i<30&&sub.seriesStatus(0).running;i++)await new Promise(r=>setImmediate(r));
  assert.equal(sub.has(0,"hongguo","105"),false);assert.equal(sub.seriesStatus(0).added,0);assert.equal(created.length,0);
});

test("新增季事务整体回滚时不会虚报已新增或入队",async t=>{
  const {sub,db,data,downloads,created}=setup(t);
  downloads.downloadGroups=async()=>({tasks:[]});
  data.seasons=[season(1)];
  await sub.save(0,{...hg,autoSeasons:true,fillMissing:false});
  db.exec("CREATE TRIGGER test_new_season_abort BEFORE INSERT ON subscriptions WHEN NEW.vod_id='103' BEGIN SELECT RAISE(ABORT, 'synthetic rollback'); END;");
  data.seasons=[season(1),season(2),season(3)];
  await sub.checkSeries(0,"hongguo","101");
  for(let i=0;i<30&&sub.seriesStatus(0).running;i++)await new Promise(r=>setImmediate(r));
  const r=sub.seriesStatus(0);assert.equal(r.added,0);assert.equal(r.queued,0);assert.equal(r.attention,1);
  assert.equal(sub.has(0,"hongguo","102"),false);assert.equal(sub.has(0,"hongguo","103"),false);assert.equal(created.length,0);
});


test("第二个有追季任务的成员发现新季时同一全系列检查继续核实子季",async t=>{
  const {sub,data,downloads,catalog,created}=setup(t);
  downloads.downloadGroups=async()=>({tasks:["101","102"].map((id,i)=>({source:"hongguo",seriesId:id,library:{groupId:"g",season:i+1}}))});
  data.seasons=[season(1),season(2)];
  for(const id of ["101","102"])await sub.save(0,{...hg,id,autoSeasons:true,fillMissing:false});
  const original=catalog.detail.bind(catalog),calls=[];
  catalog.detail=async(s,id,o)=>{calls.push(id);const d=await original(s,id,o);if(id!=="101")d.seasons=[season(1),season(2),season(3)];return d;};
  await sub.checkSeries(0,"hongguo","101");
  for(let i=0;i<40&&sub.seriesStatus(0).running;i++)await new Promise(r=>setImmediate(r));
  const r=sub.seriesStatus(0);assert.deepEqual(calls,["101","102","103"]);assert.equal(r.total,3);assert.equal(r.checked,3);
  assert.equal(r.added,1);assert.equal(r.queued,1);assert.deepEqual(created.map(x=>x.id),["103"]);
});

test("取消子订阅后另一父季的定时巡检、补其他季和排期均不复活，明确重订可解除",async t=>{
  const {sub,data,tick,start,created,db}=setup(t);
  data.seasons=[season(1),season(2)];
  for(const n of [1,2])await sub.save(0,{...hg,id:season(n).id,autoSeasons:true,fillMissing:false});
  data.seasons.push(season(3));
  await sub.check(0,hg.source,"101");
  assert.equal(sub.has(0,hg.source,"103"),true);
  sub.remove(0,hg.source,"103");
  sub.stop();
  const next=start();
  t.after(()=>next.stop());
  assert.equal(next.notifyRelease({parentIds:["102"],seriesId:"103",season:3}),0);
  tick(6*3600000);await next.scan();await next.scan();
  assert.equal(next.has(0,hg.source,"103"),false);
  assert.equal(created.length,0);
  await next.save(0,{...hg,id:"102",includeSeasons:true});
  assert.equal(next.has(0,hg.source,"103"),false);
  next.remove(0,hg.source,"101");
  next.remove(0,hg.source,"102");
  await next.save(0,{...hg,fillMissing:false,includeSeasons:true});
  assert.equal(next.has(0,hg.source,"103"),false);
  db.exec("INSERT INTO users(id,username,phash,salt,created_at) VALUES(7,'u7','','',0)");
  await next.save(7,{...hg,fillMissing:false,includeSeasons:true});
  assert.equal(next.has(7,hg.source,"103"),true);
  await next.save(0,{...hg,id:"103",fillMissing:false});
  assert.equal(next.has(0,hg.source,"103"),true);
  assert.equal(next.seasonExcluded(0,"103"),false);
});

test("子季必须反查父季的原始季号，既有候选缺少父季号时重新核实",async t=>{
  for(const legacy of [false,true]){
    const {sub,catalog,data,created,db}=setup(t);
    data.seasons=[season(1),season(2)];
    await sub.save(0,{...hg,id:"102",autoSeasons:true,fillMissing:false});
    data.seasons.push(season(3));
    await sub.check(0,hg.source,"102");
    if(legacy)db.exec("UPDATE subscriptions SET state=json_remove(state,'$.expectedSeason.parentSeason') WHERE vod_id='103'");
    const original=catalog.detail.bind(catalog);
    catalog.loadSeasons=async id=>{assert.equal(id,"102");return data.seasons;};
    catalog.detail=async (...args)=>({...await original(...args),seasons:[season(1),season(3),{...season(2),season:4}]});
    const item=await sub.check(0,hg.source,"103");
    assert.equal(created.length,0);
    assert.match(item.message,/父季|发起订阅/);
    catalog.detail=original;
    await sub.check(0,hg.source,"103");
    assert.deepEqual(created.map(x=>x.id),["103"]);
  }
});

test("隐藏下载历史不影响全系列检查已确认分组，官方季表缺失也核对同组已订阅季",async t=>{
  const {sub,downloads,data,catalog}=setup(t);
  data.seasonLookupOk=false;
  for(const n of [1,2,3])await sub.save(0,{...hg,id:season(n).id,fillMissing:false});
  downloads.downloadGroups=async(scope,options)=>({tasks:[1,2,3].filter(n=>n!==3||options?.includeHidden)
    .map(n=>({source:hg.source,seriesId:season(n).id,library:{season:n,groupId:"g"}}))});
  const calls=[],original=catalog.detail.bind(catalog);
  catalog.detail=async(s,id,opts)=>{calls.push(id);return original(s,id,opts);};
  await sub.checkSeries(0,hg.source,"101");
  for(let i=0;i<30&&sub.seriesStatus(0).running;i++)await new Promise(setImmediate);
  assert.deepEqual(calls,["101","102","103"]);
  assert.equal(sub.seriesStatus(0).checked,3);
});

test("网页预览 ID 不能推进正式目录基准，恢复后只派发正式新集",async t=>{
  const {sub,data,created,db}=setup(t);
  await sub.save(0,{...hg,fillMissing:false});
  const read=()=>JSON.parse(db.prepare("SELECT state FROM subscriptions WHERE vod_id='101'").get().state);
  data.episodes=episodes("v1_"+"x".repeat(24));
  const row=await sub.check(0,hg.source,"101");
  assert.equal(row.availability,"conflict");
  assert.deepEqual(read().known,["a","b"]);
  assert.equal(created.length,0);
  data.episodes=episodes("a","b","c");
  await sub.check(0,hg.source,"101");
  assert.deepEqual(created.map(t=>t.episodeIds),[["c"]]);
});

test("已留存的网页预览不算丢失正式 ID，完整恢复时保留旧记录、补集和只追新设置",async t=>{
  for (const fillMissing of [true,false]){
    const {sub,data,created,db,media}=setup(t);
    const preview="v1_"+"p".repeat(24);
    const ids=["1234567890123","1234567890124","1234567890125"];
    await sub.save(0,{...hg,fillMissing:false});
    db.prepare("UPDATE subscriptions SET state=?,options=json_set(options,'$.fillMissing',json(?)) WHERE vod_id='101'")
      .run(JSON.stringify({known:[preview],tracked:[preview],total:3}),String(fillMissing));
    Object.assign(data,{builtin:true,finished:true,subscriptionComplete:true,totalEpisodes:3,
      episodes:ids.map((id,i)=>({id,name:"第 "+(i+1)+" 集"}))});
    const check=()=>sub.check(0,hg.source,hg.id);
    await check();
    assert.deepEqual(created.map(job=>job.episodeIds),fillMissing?[ids]:[]);
    media.done=ids;
    const last=await check();
    assert.equal(last.availability,"available");
    assert.equal(last.status,"complete");
    const stored=JSON.parse(db.prepare("SELECT state FROM subscriptions").get().state);
    assert.deepEqual(stored.known,ids);
    assert.deepEqual(stored.legacyPreviewIds,[preview]);
    data.episodes=data.episodes.slice(0,2);
    data.finished=data.subscriptionComplete=false;
    assert.equal((await check()).availability,"partial");
  }
});

test("取消记录按账号隔离，删除账号时清除排除信息，旧父季的已处理记录仍有效",async t=>{
  const {sub,data,db}=setup(t);
  db.exec("INSERT INTO users(id,username,phash,salt,created_at) VALUES(7,'u7','','',0)");
  data.seasons=[season(1),season(2)];
  for(const id of ["101","102"])await sub.save(7,{...hg,id,fillMissing:false});
  sub.remove(7,hg.source,"102");
  assert.equal(sub.seasonExcluded(7,"102"),true);
  assert.equal(sub.seasonExcluded(0,"102"),false);
  db.exec("DELETE FROM users WHERE id=7");
  assert.equal(sub.seasonExcluded(7,"101"),false);
  assert.equal(sub.seasonExcluded(7,"102"),false);
  for(const id of ["101","102"])await sub.save(0,{...hg,id,fillMissing:false,autoSeasons:true});
  db.exec("UPDATE subscriptions SET state=json_set(state,'$.handledSeasons',json('[\"103\"]')) WHERE vod_id='101'");
  data.seasons.push(season(3));
  await sub.check(0,hg.source,"102");
  assert.equal(sub.has(0,hg.source,"103"),false);
});

test("旧预览已保存在本地或被明确取消时，不覆盖基准也不按位置自动下载正式版",async t=>{
  for(const evidence of ["done","canceled"]){
    const {sub,data,created,db,media}=setup(t);
    const preview="v1_"+"z".repeat(24);
    await sub.save(0,{...hg,fillMissing:false});
    db.prepare("UPDATE subscriptions SET state=? WHERE vod_id='101'").run(JSON.stringify({known:[preview],tracked:[preview]}));
    media[evidence]=[preview];
    Object.assign(data,{builtin:true,finished:true,subscriptionComplete:true,totalEpisodes:1,
      episodes:[{id:"1234567890123",name:"第 1 集"}]});
    const row=await sub.check(0,hg.source,"101");
    assert.equal(created.length,0);
    assert.match(row.message,/预览|核对/);
    assert.deepEqual(JSON.parse(db.prepare("SELECT state FROM subscriptions").get().state).known,[preview]);
  }
});

test('A08 仅提醒或停止自动下载时，旧开关、全系列手动复查、失败重试和合并不派发',async t=>{
  for(const delivery of ['notify','manual']){
    const {sub,created,merged,media,data,downloads,tick}=setup(t);
    downloads.downloadGroups=async()=>({tasks:[]});
    data.seasons=[season(1)];data.episodes=episodes('a','b');
    const item=await sub.save(0,{...hg,delivery,autoSeasons:true,mergeOnFinish:true});
    assert.equal(item.delivery,delivery);
    assert.equal(item.policy.actions.fillMissing,false);
    assert.equal(item.policy.actions.autoSeasons,false);
    assert.equal(created.length,0);
    data.seasons.push(season(2));data.episodes.push({id:'c'});
    media.failed=['a'];tick(24*3600000);
    await sub.scan();await sub.check(0,hg.source,hg.id);
    await sub.checkSeries(0,hg.source,hg.id);
    for(let i=0;i<40&&sub.seriesStatus(0)?.running;i++)await new Promise(r=>setImmediate(r));
    media.done=['a','b','c'];media.failed=[];
    Object.assign(data,{finished:true,totalEpisodes:3,subscriptionComplete:true});
    await sub.check(0,hg.source,hg.id);
    assert.equal(created.length,0);assert.equal(merged.length,0);assert.equal(sub.has(0,'hongguo','102'),false);
  }
});
test('A07 个人仅提醒，站点订阅继续追季，预览和保存均给出有效开关，不暴露其他用户',async t=>{
  const {sub,db,created,data}=setup(t);
  db.exec("INSERT INTO users VALUES (7,'reader','-','-',1),(8,'private-name','-','-',1)");
  data.seasons=[season(1)];
  await sub.save(0,{...hg,autoSeasons:true});
  const before=created.length;
  const options={...hg,delivery:'notify',autoSeasons:true};
  const preview=await sub.preview(7,options);
  assert.equal(sub.has(7,'hongguo','101'),false);
  const saved=await sub.save(7,options);
  for(const item of [preview,saved]){
    assert.equal(item.policy.sharedAlso,true);
    assert.equal(item.policy.actions.autoSeasons,false);
    assert.equal(item.policy.effective.autoSeasons,true);
    assert.equal(item.policy.effective.fillMissing,true);
    assert.doesNotMatch(JSON.stringify(item.policy),/private-name|reader/);
  }
  assert.equal(created.length,before);
  await sub.remove(7,hg.source,hg.id);
  assert.equal(sub.has(0,hg.source,hg.id),true);
  assert.equal(sub.list(0)[0].policy.actions.autoSeasons,true);
  await assert.rejects(sub.save(7,{...options,delivery:'INVALID'}),{code:'BAD_INPUT'});
});
test('A08 父季目录未确认、顺序待确认、下载暂停均不能提前创建新季任务',async t=>{
  for(const mark of ['orderPending','directoryPending','paused']){
    const {sub,data,media,created,tick}=setup(t,{done:['a','b']});
    data.seasons=[season(1)];await sub.save(0,{...hg,autoSeasons:true});
    data.seasons.push(season(2));
    if(mark==='directoryPending')data.directoryPending=true;else media[mark]=true;
    await sub.check(0,hg.source,hg.id);tick(10);await sub.scan();
    assert.equal(sub.has(0,'hongguo','102'),false,mark);
    assert.equal(created.length,0);
    delete media[mark];delete data[mark];
    await sub.check(0,hg.source,hg.id);
    assert.equal(sub.has(0,'hongguo','102'),true,'解除后仍可发现 '+mark);
  }
});
test('A08 已发现但未反查的子季不继承已撤销的父季授权，单独修改子季可独立启用',async t=>{
  for(const change of ['pause','cancel','notify']){
    const {sub,data,media,created,tick}=setup(t,{done:['a','b']});
    data.seasons=[season(1)];await sub.save(0,{...hg,autoSeasons:true});
    data.seasons.push(season(2));await sub.check(0,hg.source,hg.id);
    assert.ok(sub.has(0,'hongguo','102'));
    if(change==='cancel')await sub.remove(0,hg.source,hg.id);
    else await sub.save(0,{...hg,...(change==='pause'?{enabled:false}:{delivery:'notify'})});
    media.done=[];tick(10000);await sub.scan();assert.equal(created.length,0,change);
    await sub.save(0,{...hg,id:'102',delivery:'auto',enabled:true,fillMissing:true});
    assert.equal(created.length,1);assert.equal(created[0].id,'102');
  }
});
test('A08 原始保存响应晚到，不能重建此账号在其他窗口已经取消的订阅',async t=>{
  const {sub,catalog,data,created}=setup(t);
  let release;const gate=new Promise(r=>release=r);
  const original=catalog.detail.bind(catalog);let first=true;
  catalog.detail=async(...args)=>{if(first){first=false;await gate;}return original(...args);};
  data.seasons=[season(1)];
  const pending=sub.save(0,hg);
  await sub.save(0,{...hg,enabled:false});await sub.remove(0,hg.source,hg.id);
  release();await assert.rejects(pending,{code:'BUSY'});
  assert.equal(created.length,0);assert.equal(sub.has(0,hg.source,hg.id),false);assert.equal(sub.seasonExcluded(0,hg.id),true);
});
test('A08 已排队任务启动前重新核实当前集授权，不扩大到从未授权的 ID',async t=>{
  const {sub,created}=setup(t);
  await sub.save(0,series);
  const job=created[0];
  assert.equal(job.stillAuthorized('a'),true);assert.equal(job.stillAuthorized('other'),false);
  await sub.save(0,{...series,delivery:'notify'});
  assert.equal(job.stillAuthorized('a'),false);
});
test('A08 同一季两份有效授权只下 1 次，撤销第一份不越权中断第二份，最后一份撤销后失效',async t=>{
  const {sub,db,media,created,data}=setup(t);
  db.exec("INSERT INTO users VALUES (7,'member7','-','-',1),(8,'member8','-','-',1)");
  await sub.save(7,series);
  const job=created[0];
  media.active=true;
  data.episodes=episodes('b');
  await sub.save(8,series);
  assert.equal(created.length,1);
  await sub.remove(7,series.source,series.id);
  assert.equal(job.stillAuthorized('a'),false);
  assert.equal(job.stillAuthorized('b'),true);
  await sub.save(8,{...series,delivery:'notify'});
  assert.equal(job.stillAuthorized('b'),false);
});
test('A08 仅追新增不得授权另一账号的历史补齐，释放后不保留任何授权',async t=>{
  const {sub,db,media,created}=setup(t);
  db.exec("INSERT INTO users VALUES (7,'member7','-','-',1)");
  await sub.save(0,series);
  const job=created[0];
  media.active=true;
  await sub.save(7,{...series,fillMissing:false});
  await sub.remove(0,series.source,series.id);
  assert.equal(job.stillAuthorized('a'),false);
  job.onAuthorizationEnd();
  assert.equal(job.stillAuthorized('b'),false);
});

test('A13 四套预设在预览后按选择生效，只追新增不下载已有集，预览无写入',async t=>{
  for(const template of ['archive','new','seasons','notify']){
    const {data,sub,created}=setup(t);
    data.seasons=[season(1)];
    const request={...hg,template};
    const p=await sub.preview(0,request);
    assert.equal(p.episodes,2);
    assert.ok(p.previewId);
    assert.equal(created.length,0);assert.equal(sub.list(0).length,0);
    const row=await sub.save(0,{...request,previewId:p.previewId});
    assert.deepEqual(row.policy.actions,p.policy.actions);
    assert.equal(row.template,template);
    assert.equal(row.delivery,template==='notify'?'notify':'auto');
    assert.equal(row.autoSeasons,template==='seasons');
    assert.equal(created.length,['new','notify'].includes(template)?0:1,template);
    data.episodes.push({id:'c'});
    if(template==='new'){
      await sub.check(0,hg.source,hg.id);
      assert.deepEqual(created.map(v=>v.episodeIds),[['c']]);
    }
    await assert.rejects(sub.save(0,{...request,previewId:p.previewId}),{code:'BUSY'});
  }
});
test('A13 模板跨账号、选定集号、季表或设置发生变化，不能沿用旧确认',async t=>{
  const {sub,data,created,db}=setup(t);
  db.exec("INSERT INTO users VALUES (1,'person','-','-',1)");
  data.seasons=[season(1),season(2)];
  const req={...hg,template:'archive',includeSeasons:true,confirmedSeasons:[{id:'102',season:2,episodes:0}]};
  async function confirmed(){return {...req,previewId:(await sub.preview(0,req)).previewId};}
  await assert.rejects(sub.save(1,await confirmed()),{code:'BUSY'});
  await assert.rejects(sub.save(0,{...await confirmed(),mergeOnFinish:true}),{code:'BUSY'});
  const stale=await confirmed();data.episodes[1].id='replaced';
  await assert.rejects(sub.save(0,stale),{code:'BUSY'});
  const old=await confirmed();data.seasons.push(season(3));
  await assert.rejects(sub.save(0,old),{code:'BUSY'});
  assert.equal(sub.list(0).length,0);assert.equal(created.length,0);
});
test('A13 单季来源不可使用自动追季，模板不附带额外清理、不能跳过确认',async t=>{
  const {sub,data,created}=setup(t);
  await assert.rejects(sub.preview(0,{...series,template:'seasons'}),{code:'BAD_INPUT'});
  await assert.rejects(sub.preview(0,{...hg,template:'seasons'}),{code:'BAD_INPUT'});
  await assert.rejects(sub.save(0,{...series,template:'archive'}),{code:'BUSY'});
  const p=await sub.preview(0,{...series,template:'archive'});
  assert.equal(p.prefs.includeSeasons,false);assert.equal(p.prefs.keepEpisodes,true);assert.equal(p.prefs.mergeOnFinish,false);
  const item=await sub.save(0,{...series,template:'archive',previewId:p.previewId});
  assert.ok(item.fillMissing);assert.equal(created.length,1);
});

test('A13 预览在途时，其选中的其他季刚订阅又取消，原操作不能复活', async t=>{
  const {sub,catalog,data,created}=setup(t);
  data.seasons=[season(1),season(2)];
  const req={...hg,template:'archive',includeSeasons:true,confirmedSeasons:[{id:'102',season:2,episodes:0}]};
  let release;const gate=new Promise(r=>release=r);
  const lookup=catalog.detail.bind(catalog);
  catalog.detail=async (s,id)=>{if(id==='101')await gate;return lookup(s,id);};
  const plan=sub.preview(0,req);
  await sub.save(0,{...hg,id:'102',enabled:false});await sub.remove(0,'hongguo','102');
  release();
  await assert.rejects(plan,{code:'BUSY'});
  assert.equal(created.length,0);
});

test('A07 共享单独生效时按动作说明，任务暂停覆盖实际开关，旧追剧必须确实存在', async t=>{
  const {sub,db,downloads}=setup(t);
  db.exec("INSERT INTO users VALUES (7,'member7','-','-',1)");
  downloads.getSettings=()=>({library:{detectSeasons:true,autoDownloadSeasons:true}});
  assert.equal(sub.policy(7,hg.source,hg.id).legacy,'none');
  await sub.save(0,series);
  const p=sub.policy(7,series.source,series.id);
  assert.equal(p.origins.fillMissing,'shared');
  assert.equal(p.effective.fillMissing,true);
  downloads.isPaused=()=>true;
  const after=sub.policy(7,series.source,series.id);
  assert.equal(after.effective.fillMissing,false);
  assert.match(after.reason,/暂停/);
});

test("B02.3 追季提示分辨本人的子季排除和独立共享策略，不改变任何派发",async t=>{
  const {sub,db,data,created}=setup(t);
  db.exec("INSERT INTO users VALUES(7,'reader','','',1)");
  data.seasons=[season(1),season(2)];
  const policy=()=>sub.releasePolicy(7,['101'],'102');
  await sub.save(7,{...hg,autoSeasons:true,fillMissing:false});
  assert.equal(policy().auto,true);
  await sub.save(7,{...hg,id:'102',delivery:'notify'});
  assert.equal(policy().auto,false);
  sub.remove(7,hg.source,'102');
  assert.equal(policy().auto,false);
  await sub.save(0,{...hg,autoSeasons:true,fillMissing:false});
  assert.deepEqual(policy(),{auto:true,shared:true});
  await sub.save(0,{...hg,id:'102',delivery:'manual'});
  assert.equal(policy().auto,false);
  assert.deepEqual(created,[]);
});

test("C01 成员失去下载授权时不能新派发或创建追季子订阅，个人规则保留，站点共享任务独立",async t=>{
  const {sub,data,db,downloads,catalog,created}=setup(t);
  sub.stop();
  db.exec("INSERT INTO users VALUES(9,'account','','',1)");
  let authorized=true;
  const family=createSubscriptions({db,downloads,catalog,mayQueue:uid=>uid===0||authorized});
  t.after(()=>family.stop());
  data.seasons=[season(1)];
  await family.save(9,{...hg,fillMissing:false,autoSeasons:true});
  authorized=false;
  data.seasons.push(season(2));data.episodes.push({id:'c'});
  await family.check(9,hg.source,hg.id);
  assert.equal(created.length,0);assert.equal(family.has(9,hg.source,'102'),false);
  assert.equal(family.policy(9,hg.source,hg.id).actions.autoSeasons,false);
  await family.save(0,{...hg,fillMissing:true});
  assert.equal(created.length,1);
  assert.equal(family.policy(9,hg.source,hg.id).sharedAlso,true);
  authorized=true;
  assert.ok(family.policy(9,hg.source,hg.id).actions.autoSeasons);
});
