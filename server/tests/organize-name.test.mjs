import test from 'node:test';
import assert from 'node:assert/strict';
import titles from '../../web/title-search.js';

const group=(name,id,used=[1,2])=>({name,id,seasons:new Set(used)});
test('整理系列把原名和近名提到前面，保留所有候选，不改原分组',()=>{
  const many=Array.from({length:180},(_,id)=>group('记录'+id,id));
  const values=[...many,group('有五个姐姐的我外传','extra'),group('有五个姐姐的我','exact'),group('有五个姐姐的我第1季','same'),group('有五个姐姐的她','similar')];
  const ranked=titles.organizeGroups(values,'《有五個姐姐的我》第三季',3);
  assert.deepEqual(ranked.slice(0,4).map(x=>x.id),['exact','same','extra','similar']);
  assert.deepEqual(ranked.slice(4),many);
  assert.equal(values[0],many[0]);
  assert.equal(ranked[0],values[181]);
});
test('只在同分时优先可加入季号，数字量词统一，短词和无关项目保留原序',()=>{
  const groups=[group('甲','other'),group('有5个姐姐的我','used',[3]),group('有五个姐姐的我','available'),
    group('有8个姐姐的我','different'),group('我有魔法','short')];
  assert.deepEqual(titles.organizeGroups(groups,'有５个姐姐的我 S03',3).map(x=>x.id),['available','used','other','different','short']);
  assert.deepEqual(titles.organizeGroups(groups,'我',3),groups);
  assert.deepEqual(titles.organizeGroups(groups,'',3),groups);
});
test('归档只用剧名，兼顾缩写和标点，标题无需共享季号',()=>{
  const choices=[group('江山','short'),group('天河无尽 云中剑','first'),group('云中剑：天河无尽','second')];
  assert.deepEqual(titles.organizeGroups(choices,'云中剑 天河无尽 第二季',2).map(s=>s.id),['second','short','first']);
  assert.deepEqual(titles.organizeGroups(choices,'天河无尽',2).map(s=>s.id),['first','second','short']);
});
