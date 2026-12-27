import test from 'node:test';
import assert from 'node:assert/strict';
import calendar from '../../web/season-calendar.js';

const source='hongguo';
const now=Date.parse('2026-12-31T16:00:00Z');
function rows(labels,at=now) {
  const upcoming=labels.map((text,i)=>({source,season:i+2,available:false,queued:false,
    ...(typeof text==='string'?{releaseText:text}:text)}));
  return calendar.agenda([{id:'one',title:'合成剧目',upcoming:[...upcoming,upcoming[0]]}],at);
}
const selected=(items,filter)=>items.filter(row=>calendar.matches(row,filter)).map(row=>row.item.season).sort((a,b)=>a-b);

test('B01.1 18 个准确日、4 个仅月份、2 个未公布去重，月份不补到月初',()=>{
  const all=rows(Array.from({length:24},(_,i)=>i<18?'预计2027年1月'+(i+1)+'日上线':
    i<22?'预计'+(i-15)+'月上线':'上线时间未公布'));
  assert.equal(all.length,24);
  assert.equal(all.filter(row=>row.date).length,18);
  assert.equal(new Set(all.map(row=>row.item.season)).size,24);
  assert.deepEqual(selected(all,'monthOnly'),[20,21,22,23]);
  assert.deepEqual(selected(all,'unknown'),[24,25]);
  assert.deepEqual(selected(all,'today'),[2]);
  assert.deepEqual(selected(all,'week'),[3,4,5,6,7,8,9]);
  assert.equal(selected(all,'month').length,17);
  assert.equal(selected(all,'all').length,24);
});

test('B01.2 北京时间午夜切换，今天和明日起 7 或 30 天互斥，跨年不跳到错误年度',()=>{
  const releases=['预计2026年12月31日上线','预计1月1日上线','预计1月7日上线','预计1月8日上线',
    '预计2027年1月30日上线','预计2027年1月31日上线','预计2027年2月1日上线','预计2028年1月1日上线'];
  const old=rows(releases,now-1),fresh=rows(releases);
  assert.deepEqual(selected(old,'today'),[2]);
  assert.deepEqual(selected(old,'week'),[3,4]);
  assert.deepEqual(selected(old,'month'),[3,4,5,6]);
  assert.deepEqual(selected(fresh,'today'),[3]);
  assert.deepEqual(selected(fresh,'week'),[4,5]);
  assert.deepEqual(selected(fresh,'month'),[4,5,6,7]);
  assert.deepEqual(selected(fresh,'review'),[2]);
  assert.deepEqual(selected(fresh,'delayed'),[]);
});

test('B01.2 闰年和日期精度按官方原文，年份未知的远期月日不填年份或移到 3 月',()=>{
  const labels=['预计2月29日上线','预计2028年2月29日上线','预计2月上线','预计2027年2月29日上线',
    '预计4月31日上线','预计12月1日上线','预计2027年1月1日上线<script>'];
  const normal=rows(labels,Date.parse('2027-02-28T04:00:00Z'));
  assert.deepEqual(selected(normal,'week'),[]);
  assert.deepEqual(normal.filter(row=>row.date).map(row=>row.date),['2028-02-29']);
  const leap=rows(labels,Date.parse('2028-02-28T04:00:00Z'));
  assert.deepEqual(selected(leap,'week'),[2,3]);
  assert.deepEqual(leap.filter(row=>row.date).map(row=>row.date),['2028-02-29','2028-02-29']);
  assert.deepEqual(selected(leap,'monthOnly'),[4]);
  assert.equal(calendar.parseDate('预计4月31日上线'),null);
  assert.equal(calendar.parseDate('预计2027年2月29日上线'),null);
  assert.equal(calendar.parseDate('预计2027年1月1日上线<script>'),null);
  assert.equal(calendar.parseDate('预计1月12日上线').year,0);
});

test('B01.2 过期、未复核和普通改期不归入已延期，短表的已上线也不作确认',()=>{
  const date={releaseText:'预计2027年2月2日上线',change:'delayed',previousText:'预计2027年1月1日上线'};
  const live={releaseText:'已上线',available:true};
  const all=rows([date,{...date,stale:true},{...date,change:'changed'},live,{...live,verifying:true},
    {...live,stale:true},{...date,releaseText:'预计2026年12月31日上线',change:'earlier'}]);
  assert.deepEqual(selected(all,'delayed'),[2]);
  assert.deepEqual(selected(all,'review'),[3,6,7,8]);
  assert.deepEqual(selected(all,'live'),[5]);
  assert.deepEqual(selected(all,'unknown'),[]);
});

test('B01.2 缺年份的旧月日保留待确认，不补写明年或自动宣告延期',()=>{
  const all=rows(['预计12月31日上线','预计2026年12月上线','预计2027年1月上线']);
  assert.deepEqual(selected(all,'review'),[2,3]);
  assert.deepEqual(selected(all,'delayed'),[]);
  assert.ok(all.every(row=>!row.date));
});
