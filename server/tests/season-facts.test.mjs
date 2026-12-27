import test from 'node:test';
import assert from 'node:assert/strict';
import {seasonFacts} from "../season-facts.mjs";
const local=(season,count,total=300)=>({
  source:'hongguo',seriesId:'700000000000000000'+season,groupId:'group',season,total,
  episodes:Array.from({length:count},(_,i)=>({id:String(7100000000000000000n+BigInt(i)),number:i+1,status:'ready'}))
});
function proof(item) {
  const {source,seriesId,groupId,season,episodes}=item;
  return {source,seriesId,groupId,season,complete:true,verified:episodes.length,listed:episodes.length,checkedAt:12,
    roster:episodes.map(({id,number})=>[id,number])};
}
test('A01.1/A01.2 核实数、平台标注与历史保护各自保留，目录数量差不能变成分集',()=>{
  const row=local(1,129,130),before=structuredClone(row);
  const report={verified:129,listed:130};
  const out=seasonFacts(row,{report});
  assert.deepEqual([out.displayTotal,out.verified,out.listed,out.protectedTotal,out.playable],[129,129,130,130,129]);
  assert.equal(out.reason,'disputed');
  assert.deepEqual(row,before);
});
test('A01.3 合集和散集同 ID 只计一次，暂缺、主动移除、来源下架、本地损坏分开',()=>{
  const row=local(1,6,6),[a,b,c,d,e,f]=row.episodes;
  b.status='merged';c.status='cleaned';d.status='damaged';e.status='unavailable';e.id='gap:5';
  row.upcoming=[{season:2,episodes:35}];
  const out=seasonFacts(row,{report:{gaps:[5,6]},mergedIds:new Set([a.id,b.id])});
  assert.deepEqual([out.playable,out.direct,out.mergedOnly,out.damaged,out.excluded,out.waiting,out.retained,out.displayTotal],[3,2,1,1,1,1,1,6]);
  assert.equal(out.reason,'gap');
  assert.equal(out.upcoming,1);
  assert.equal(seasonFacts(row,{report:{gaps:[6]}}).reason,'retained');
  assert.equal(seasonFacts(row,{report:{gaps:[3]}}).waiting,0);
});
test('A02.1/A02.3 两季旧总数分别保留 300，只显示已独立核实的 83 和 77。反复求值不改编号或任务',()=>{
  const rows=[local(1,83),local(2,77)],before=structuredClone(rows);
  const read=()=>rows.map(item=>seasonFacts(item,{proof:proof(item)}));
  const first=read();
  assert.deepEqual(first.map(v=>v.displayTotal),[83,77]);
  assert.deepEqual(first.map(v=>v.protectedTotal),[300,300]);
  assert.deepEqual(read(),first);assert.deepEqual(rows,before);
});
test('A02.2 同名、错季、缩表、旧证据、换号、未完结、目录冲突均不下调保护值',()=>{
  const item=local(1,83),p=proof(item);
  for(const diff of [{complete:false},{source:'xifan'},{season:2},{seriesId:'other'},{groupId:'other'},{listed:77},{verified:82},
      {roster:p.roster.slice(1)},{roster:p.roster.map(([id,n])=>[id,n===2?1:n])},
      {roster:p.roster.map((x,i)=>i===1?p.roster[0]:x)}]){
    assert.equal(seasonFacts(item,{proof:{...p,...diff}}).displayTotal,300);
  }
  for(const patch of [{orderPending:true},{orderWatch:true},{active:true},{recovered:true},{external:true}])
    assert.equal(seasonFacts({...item,...patch},{proof:p}).displayTotal,300);
  assert.equal(seasonFacts(item,{proof:p,observedAt:13}).displayTotal,300);
  assert.equal(seasonFacts(item,{proof:p,report:{gaps:[84]}}).displayTotal,300);
  item.episodes[2].status='cleaned';
  assert.equal(seasonFacts(item,{proof:p}).displayTotal,300);
});
test('独立合并任务覆盖的 ID 不会丢失，无对应散集时也能计入本地。',()=>{
  const row=local(1,1,0);
  const rolled=seasonFacts(row,{mergedIds:new Set([row.episodes[0].id,'two','three'])});
  assert.equal(rolled.playable,3);
  assert.equal(rolled.mergedOnly,2);assert.equal(rolled.displayTotal,3);
});
test('清理、已损坏、合并片覆盖与待上线季分开计数',()=>{
  const item=local(1,4,4);
  item.episodes[1].status='damaged';item.episodes[2].status='cleaned';
  item.episodes[3]={id:'gap:4',number:4,status:'unavailable'};
  const facts=seasonFacts(item,{mergedIds:new Set(['movie-id']),mergedNumbers:new Map([['movie-id',4]]),report:{gaps:[3,4]}});
  assert.deepEqual([facts.playable,facts.onDisk,facts.damaged,facts.excluded,facts.retained,facts.waiting],[2,3,1,1,1,0]);
});
