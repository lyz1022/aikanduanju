import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
const window={};
vm.runInNewContext(readFileSync(new URL('../../web/home-activity.js',import.meta.url),'utf8'),{window});
const {updated,rows}=window.AikanActivity;
const source='hongguo',seriesId='s1';
const ep=n=>({id:'e'+n,number:n,status:'ready',file:'e'+n+'.mp4'});
const season=(id,n,options={})=>({source,seriesId:id,title:'同名',season:n,groupId:'group',ready:2,
  subscribed:true,addedAt:n,contentUpdatedAt:2*n,downloadedAt:3*n,episodes:[ep(1),ep(2)],...options});
const one=season(seriesId,1),two=season('s2',2);
const done={source,id:seriesId,episodeId:'e1',pos:30,dur:30,at:12345678};
const titles=state=>['recent','downloads','seasons'].map(mode=>Array.from(state[mode],row=>row.seriesId));
test('B06 屏蔽整组作品，不按名称误伤，已看与少推荐保留更新，主动续看仍在',()=>{
  const other=season('s3',2,{groupId:'other'});
  const list=[one,two,other];
  const feedback=action=>[{source,id:seriesId,action}];
  const display=entries=>rows([done],list,[],()=>false,entries);
  const blocked=display(feedback('block'));
  assert.deepEqual(titles(blocked),[['s3'],['s3'],['s3']]);
  assert.equal(blocked.resume[0].history,done);
  for(const action of ['watched','less','reduceGenre'])assert.deepEqual(titles(display(feedback(action))),titles(display([])));
  assert.deepEqual(titles(display([{source:'hema',id:seriesId,action:'block'}])),titles(display([])));
  assert.deepEqual(titles(display(null)),[[],[],[]]);
  assert.equal(display(null).resume.length,1);
});
test('B06 最近更新仅采信本季稳定分集身份，独立进度优先，初次播放从已核实首集开始',()=>{
  assert.equal(updated(one,[]).ep.id,'e1');
  assert.equal(updated(one,[done]).ep.id,'e2');
  const h={...done,pos:14.25};
  assert.equal(updated(one,[h]).position,14.25);
  assert.equal(updated(one,[{...done,id:'s2'}]).ep.id,'e1');
  assert.equal(updated(one,[{...done,source:'hema'}]).ep.id,'e1');
  const next={...ep(2),at:done.at-1,pos:11.25,dur:60};
  assert.equal(updated({...one,episodes:[ep(1),next]},[done]).position,11.25);
  assert.equal(updated({...one,episodes:[ep(1),{...next,at:done.at+1}]},[h]).ep.id,'e2');
  assert.deepEqual(one.episodes,[ep(1),ep(2)]);
});
test('B06 中间缺集、待调序、改号、摘要和文件异常时不自动跳转，返回原因',()=>{
  for(const key of ['orderPending','orderWatch','orderChanged','numberConflict','provisional','summary']){
    const result=updated({...one,[key]:true},[done]);
    assert.equal(result.ep,undefined,key);
    assert.ok(result.message,key);
  }
  for(const episodes of [[ep(1),ep(3)],[ep(2)],[ep(1),ep(2),ep(2)],
    [ep(1),{...ep(2),file:''}],[ep(1),{...ep(2),status:'damaged'}],[]]){
    const result=updated({...one,episodes},[done]);
    assert.equal(result.ep,undefined);
    assert.ok(result.message);
  }
  assert.equal(updated(one,[{...done,episodeId:'missing'}]).ep,undefined);
  assert.equal(updated({...one,episodes:[ep(2)]},[]).ep,undefined);
  assert.equal(updated({...one,episodes:[ep(147),ep(149)]},[{...done,episodeId:'e147'}]).gap,148);
});
test('B06 首页新一季按服务端核实的预约展示，特别篇先上线不挡正季',()=>{
  const scheduled={source,season:19,releaseText:'预计1月1日上线'};
  const earlier=season('s18',18);
  const bonus=season('s20',20,{subscribed:false,upcoming:[scheduled]});
  const list=(item,extra=[])=>rows([],[earlier,{...bonus,upcoming:[item]},...extra],[],v=>v.adult).seasons;
  const [entry]=list(scheduled);
  assert.equal(entry.seriesId,'s20');
  assert.equal(entry.upcoming,19);
  assert.equal(entry.date,scheduled.releaseText);
  assert.equal(list({...scheduled,available:true})[0].date,'已上线');
  assert.equal(list(scheduled,[season('s19',19)])[0].date,undefined);
  assert.equal(list(scheduled,[season('other19',19,{groupId:'another'})])[0].upcoming,19);
  for(const state of [{queued:true},{verifying:true},{stale:true},{adult:true},{season:0},{season:18},{season:20},{season:'19'}])
    assert.equal(list({...scheduled,...state})[0].date,undefined);
});
