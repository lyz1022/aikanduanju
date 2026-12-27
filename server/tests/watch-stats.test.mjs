import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const script = readFileSync(new URL('../../web/app.js', import.meta.url), 'utf8');
function section(a,b) {
  const start = script.indexOf(a), end = script.indexOf(b,start + 1);
  assert(start >= 0 && end > start);
  return script.slice(start,end);
}

// 直接执行播放器计时、身份核实、历史合并代码。宿主使用可控的媒体时间轴和隔离存储。
function fixture(previous = {}) {
  let now = 0, id = 0;
  const store = new Map(Object.entries(previous)), pushes = [], signals = [], timers = new Map(), clearedFrames = [], dismissedSearchFor = [];
  const state = {detail:{source:'demo',id:'a',title:'示例',tags:['都市'],lines:[{episodes:[{id:'ep'}]}]},
    line:0,epIdx:0,viewSource:'demo',user:null};
  const ctx = {profileAvatar:null,
    discovery:{dismissSearch(){dismissedSearchFor.push(ctx.tasteOwner());}},
    state, performance:{now:()=>now}, window:{addEventListener(){}},
    localStorage:{getItem:k=>store.get(k),setItem:(k,v)=>store.set(k,v),removeItem:k=>store.delete(k)},
    $(){}, clearNextFrame(){clearedFrames.push(ctx.tasteOwner());}, closePlayer(){ctx.watch=null;}, updateResumeBar(){}, setFollowBadge(){}, renderEps(){},
    toast(){}, isAdult:()=>false, visibleHistory:()=>ctx.histLoad(), recordLocal(){},
    epSeekKey:()=>state.srcEpKey, recordTaste:signal=>signals.push(structuredClone(signal)),
    putJson:async (path,payload)=>pushes.push([ctx.tasteOwner(),payload.id]),
    setTimeout:fn=>{timers.set(++id,fn);return id;},clearTimeout:n=>timers.delete(n)
  };
  vm.runInNewContext(section('var HIST_KEY =','function refreshMe()')+
    section('var pushTimer =','// ---- 收藏 ----')+section('var watch = null;','function canAutoNext()'),ctx);
  const video = {currentTime:0,duration:100,paused:false,seeking:false,readyState:3,playbackRate:1};
  const login = uid => {
    ctx.setUserToken(uid ? 'user'+uid : '');
    state.user = uid ? {id:uid} : null;
    ctx.renderAccount();
  };
  function tick(seconds, pos, event = 'timeupdate') {
    now += seconds * 1000;
    video.currentTime = pos;
    ctx.sampleWatch(video, event);
  }
  function start(auto = false) {
    state.srcEpKey = 'ep';
    ctx.startWatch({source:'demo',id:'a',episodeId:'ep'},false,auto);
    tick(0,0,'playing');
  }
  ctx.renderAccount();
  return {ctx,state,video,tick,signals,login,start,store,pushes,timers,clearedFrames,dismissedSearchFor};
}

test('3 倍速、长按 2 倍速与 0.75 倍速切换时只累计实际观看时间', () => {
  const {ctx,video,start,tick,signals} = fixture();
  video.playbackRate=3;
  start();
  video.playbackRate=2;
  tick(4,12,'ratechange');
  video.playbackRate=3;
  tick(2,16,'ratechange');
  video.playbackRate=.75;
  tick(4,28,'ratechange');
  ctx.saveProgress(video);
  assert.equal(signals.length,0);
  tick(4,31);
  ctx.saveProgress(video);
  assert.equal(signals[0].watchedMs,14000);
  assert.equal(signals[0].coveredMs,31000);
});

test('准确计时与区间去重，倍速和拖动不能抬高实际时长，片尾跳转不算完播', () => {
  const {ctx,video,start,tick,signals} = fixture();
  video.playbackRate = 2;
  start();
  tick(10,20);
  ctx.saveProgress(video);
  assert.equal(signals.length,0);
  assert.equal(ctx.histLoad().length,0);
  tick(8,20,'waiting');
  tick(10,20,'playing');
  tick(1,22);
  ctx.saveProgress(video);
  assert.equal(signals[0].watchedMs,11000);
  assert.equal(signals[0].coveredMs,22000);
  tick(1,10,'seeking');
  tick(0,10,'playing');
  tick(8,26);
  tick(.2,98,'seeking');
  tick(1,98,'playing');
  tick(1,100);
  ctx.saveProgress(video,true);
  const last = signals.at(-1);
  assert.equal(signals[0].sessionId,last.sessionId);
  assert.equal(last.watchedMs,20000);
  assert.equal(last.coveredMs,28000);
  assert.deepEqual(last.intervals,[[0,26000],[98000,100000]]);
  assert.equal(last.complete,false);
  assert.equal(ctx.tasteHistory().length,1);
});

test('合并视频、连播与续播使用稳定的剧集身份，清晰度切换不重复计时，重复观看产生新会话', () => {
  const {ctx,state,video,start,tick,signals} = fixture();
  state.detail.offline = {tags:['奇幻'],total:51,groupId:'family'};
  state.detail.lines[0].episodes[0].id = 'merged';
  start(true);
  tick(30,30);
  ctx.startWatch(null,true);
  tick(1,30,'playing');
  tick(62,92);
  ctx.saveProgress(video,true);
  assert.equal(signals.length,1);
  const signal = signals[0];
  assert.equal(signal.watchedMs,92000);
  assert.deepEqual(signal.tags,['奇幻']);
  assert.equal(signal.auto,true);
  assert.equal(signal.complete,true);
  assert.equal(signal.episodeId,'merged');
  assert.equal(signal.groupId,'family');
  start();
  tick(22,22);
  ctx.saveProgress(video);
  assert.notEqual(signal.sessionId,signals[1].sessionId);
  assert.equal(signals[1].auto,false);
});

test('账号 A、B 和访客分别读写；旧版混合历史保留续看，不跨身份补推或用于访客推荐', async () => {
  const {ctx,login,store,pushes,timers,clearedFrames,dismissedSearchFor} = fixture();
  store.set('hg_watch_v1', JSON.stringify([{source:'demo',id:'legacy'}]));
  assert.equal(ctx.histLoad().length,1);
  assert.equal(ctx.tasteHistory().length,0);
  ctx.histTouch({source:'demo',id:'guest'});
  login(1);
  ctx.api=async()=>({items:[]});
  await ctx.mergeServerHistory();
  assert.equal(ctx.histLoad().length,0);
  assert.equal(pushes.length,0);
  ctx.histTouch({source:'demo',id:'a'});
  assert.equal(timers.size,1);
  login(2);
  assert.equal(timers.size,0);
  assert.equal(ctx.tasteHistory().length,0);
  ctx.histTouch({source:'demo',id:'b'});
  login(1);
  assert.equal(ctx.tasteHistory()[0].id,'a');
  login(0);
  assert.deepEqual(Array.from(ctx.tasteHistory(),r=>r.id),['guest']);
  assert.deepEqual(clearedFrames,['u1','u2','u1','guest']);
  assert.deepEqual(dismissedSearchFor,['u1','u2','u1','guest']);
  assert.equal(pushes.length,0);
});

test('拒绝跨标签页旧播放和其他账号迟到的历史响应、失败重试及后台补推', async () => {
  const {ctx,login,store,start,tick,video,signals,pushes,timers} = fixture();
  login(1);
  const pending=Promise.withResolvers();
  ctx.api = () => pending.promise;
  const merge = ctx.mergeServerHistory();
  start();
  tick(20,20);
  ctx.histTouch({source:'demo',id:'old'});
  store.set('hg_user_token','user2');
  assert.equal(ctx.tasteOwner(),'');
  ctx.saveProgress(video);
  assert.equal(signals.length,0);
  for (const send of timers.values()) send();
  assert.equal(pushes.length,0);
  login(2);
  pending.resolve({items:[{source:'demo',id:'from-account-1'}]});
  await merge;
  assert.equal(ctx.histLoad().length,0);
  const slow=Promise.withResolvers();
  ctx.putJson = async () => { pushes.push(ctx.tasteOwner()); return slow.promise; };
  const sync=ctx.backfillHistory(['a','b','c','d','e','f'].map(id=>({id})));
  login(3);
  slow.reject(new Error('断线'));
  await sync;
  assert.deepEqual(pushes,['u2','u2','u2']);
});

test('旧版已登录浏览器的混合记录不出现在退出后的访客历史，原始记录保留', () => {
  const legacy = JSON.stringify([{source:'demo',id:'legacy'}]);
  const {ctx,login,store,dismissedSearchFor}=fixture({hg_user_token:'user1',hg_watch_v1:legacy});
  assert.equal(ctx.tasteOwner(),'');
  assert.equal(ctx.histLoad().length,0);
  login(1);
  ctx.histTouch({source:'demo',id:'a'});
  login(0);
  assert.equal(ctx.histLoad().length,0);
  ctx.histTouch({source:'demo',id:'guest'});
  assert.equal(ctx.histLoad().length,1);
  assert.equal(store.get('hg_watch_v1'),legacy);
  login(1);
  assert.equal(ctx.histLoad()[0].id,'a');
  assert.deepEqual(dismissedSearchFor,['u1','guest','u1']);
});

test('首次渲染或分阶段装载没有发现页控制器时，账号核实仍可安全进行', () => {
  const {ctx,login}=fixture({hg_user_token:'user1'});
  ctx.discovery=undefined; // 对应完整 app.js 中已提升但未赋值的 var discovery 或旧资源混装
  login(1);
  assert.equal(ctx.tasteOwner(),'u1');
  login(0);
  assert.equal(ctx.tasteOwner(),'guest');
});
