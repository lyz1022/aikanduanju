import test from 'node:test';
import assert from 'node:assert/strict';
import {seasonStatus} from "../season-status.mjs";
import {seasonFacts} from '../season-facts.mjs';

// 来自 2.1.21 的 15 季差异，复建集号和身份，绝不把模拟 ID 当作平台证据。
const gaps=[['万妖',4,70,5,56],['万妖',5,65,59],['万妖',9,108,106],['九恶妃',4,300,148],
 ['大乾',8,312,97],['大乾',12,370,141,142],['聚宝仙盆',9,100,59],['聚宝仙盆',10,200,23],
 ['聚宝仙盆',11,200,144],['逆江湖',13,101,12],['仙帝',1,114,45]];
const disputes=[['典狱长',1,130,129],['心动',4,123,91],['仙帝',3,131,130]];
function sample([name,season,total,...missing],report,retained=false){
  const item={source:'hongguo',seriesId:name+'-'+season,groupId:name,season,total,
    episodes:Array.from({length:report?.verified||total},(_,i)=>({id:name+season+'-'+i,number:i+1,
      status:!retained&&missing.includes(i+1)?'unavailable':'ready'}))};
  const facts=seasonFacts(item,{report:report||{gaps:missing}});
  return {...item,facts,availability:'partial',autoFill:true,nextCheckAt:21600000};
}
test('A04.1 重放 8 部 15 季，11 季等片、3 季待核、1 季本地已保留，人工 0',()=>{
  const rows=[...gaps.map(r=>sample(r)),...disputes.map(r=>sample(r,{listed:r[2],verified:r[3]})),sample(['九恶妃',5,403,59],null,true)];
  assert.equal(new Set(rows.map(r=>r.groupId)).size,8);
  const before=structuredClone(rows);
  const states=rows.map(row=>seasonStatus(row));
  assert.equal(states.filter(s=>s.kind==='wait').length,14);
  assert.deepEqual(states.at(-1),{kind:'ok',reason:'retained',label:'本地已齐'});
  assert.deepEqual(rows.at(-1).facts.retainedNumbers,[59]);
  assert.deepEqual(rows[0].facts.waitingNumbers,[5,56]);
  assert.equal(seasonStatus({...rows.at(-1),total:404}).kind,'wait');
  assert.deepEqual(['gap','disputed','retained'].map(reason=>states.filter(s=>s.reason===reason).length),[11,3,1]);
  assert.equal(rows.reduce((n,row)=>n+row.facts.waiting,0),13);
  assert.deepEqual(rows,before);
});
test('A04.2 区分等待自动重试、已用尽、普通暂停和低空间暂停',()=>{
  for(const [row,kind] of [
    [{status:'downloading',failed:1},'active'],[{status:'downloadPaused',pauseReason:'manual'},'paused'],
    [{status:'downloadPaused',pauseReason:'space'},'action'],[{status:'failed',retryMode:'short'},'wait'],
    [{status:'failed',retryMode:'periodic'},'action'],[{orderPending:true},'action'],
    [{availability:'network'},'wait'],[{availability:'delisted'},'wait'],[{availability:'available'},'ok']
  ])assert.equal(seasonStatus(row).kind,kind,JSON.stringify(row));
});
test('A04.3 缺口与损坏并存时优先展示修复，保留缺口，恢复后取消待办',()=>{
  const s=sample(gaps[3]);
  s.facts.damaged=1;
  assert.equal(seasonStatus(s).reason,'damaged');
  assert.equal(seasonStatus(s).target,'check');
  assert.equal(s.facts.reason,'gap');
  s.facts.damaged=0;
  assert.equal(seasonStatus(s).kind,'wait');
  s.orderPending=true;
  assert.equal(seasonStatus(s).target,'files');
});
test('本地与订阅使用一致的自动补集口径',()=>{
  const facts={missing:1};
  assert.deepEqual(seasonStatus({facts,autoFill:true}),seasonStatus({facts,enabled:true,fillMissing:true}));
});
