import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';
import * as events from '../task-events.mjs';

const load=()=>{
  const win={};
  vm.runInNewContext(readFileSync(new URL('../../web/home-activity.js',import.meta.url),'utf8'),{window:win});
  return win.AikanActivity;
};
const h={source:'hongguo',id:'s',pos:20,dur:100,episodeId:'a',at:1000};
const entries=[{id:'a',number:147},{id:'b',number:148},{id:'c',number:149}];
test('B05 确定同季 ID 和准确下一集，完播不跨 148 空位、不把位置套在其他分集上',()=>{
  const {resolve}=load();
  assert.equal(resolve(h,entries).position,20);
  const end={...h,pos:100};
  assert.equal(resolve(end,entries).ep.id,'b');
  assert.equal(resolve(end,entries).position,0);
  assert.equal(resolve(end,[entries[0],entries[2]]).gap,148);
  assert.equal(resolve(end,[entries[0],entries[1],{id:'d',number:148}]).ep,undefined);
  assert.equal(resolve(end,[{id:'a',number:1},{id:'a',number:2}]).ep,undefined);
  assert.equal(resolve({...h,episodeId:'c',pos:100},entries).ep,undefined);
  assert.equal(resolve({...h,episodeId:'Z',epName:'第 147 集'},entries).ep,undefined);
  assert.equal(resolve(end,entries,true).ep,undefined);
});
test('B06 已核实内容时间不受停启、资料更新或扫描影响，旧无凭证不使用任务修改时刻',()=>{
  const t={updatedAt:80,createdAt:1};
  assert.deepEqual(events.contentTimes([],t),{});
  const log=[{kind:'verified',at:100,count:1,version:2},{kind:'verified',at:200,count:1,version:3},
    {kind:'result',at:201,version:3,state:'done'},{kind:'metadata',at:900,version:4,state:'complete'}];
  assert.deepEqual(events.contentTimes(log,t),{addedAt:100,contentUpdatedAt:200,downloadedAt:201});
  t.updatedAt=1800;assert.equal(events.contentTimes(log,t).contentUpdatedAt,200);
  assert.deepEqual(events.contentTimes(log,{...t,replacement:'upgrade'}),{});
});
test('B05/B06 同剧按组去重，空、恰好十秒、隐藏分级和未关注排期不出卡片',()=>{
  const {rows}=load(),empty=()=>rows([],[],[],()=>false);
  assert.ok(Object.values(empty()).every(a=>a.length===0));
  const item={source:'hongguo',seriesId:'s',contentUpdatedAt:30,groupId:'1',addedAt:20,season:1,
    title:'一',ready:2,updatedAt:500,posterVersion:500,upcoming:[{season:3,releaseText:'待上线'}]};
  const two={...item,seriesId:'s2',season:2,contentUpdatedAt:35,downloadedAt:50};
  const many=rows([h,{...h,id:'s2',at:2000},{...h,id:'s3',watchedMs:10000},{...h,id:'x',adult:true}],
    [two,item,{...item,seriesId:'x',groupId:'x',adult:true}],[],v=>v.adult);
  assert.equal(many.resume.length,1);assert.equal(many.resume[0].history.id,'s2');
  assert.equal(many.recent.length,1);assert.equal(many.recent[0].season,2);
  assert.equal(many.seasons.length,0);assert.equal(many.downloads.length,1);
  const tracked=rows([],[two,{...item,subscribed:true}],[],()=>false);
  assert.equal(tracked.seasons.length,1);assert.equal(tracked.seasons[0].upcoming,3);
});
