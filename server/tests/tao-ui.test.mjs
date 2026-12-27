import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';

const app = readFileSync(new URL('../../web/app.js', import.meta.url), 'utf8');
const functions = (from, to) => app.slice(app.indexOf('function ' + from + '('), app.indexOf('function ' + to + '('));
const ep = n => ({id: '41500:' + n, name: '第' + n + '集'});

function grid(eps, gapRanges, numberConflict = false) {
  const box = {
    children: Array.from(eps),
    insertBefore(item, before) {
      this.children.splice(before ? this.children.indexOf(before) : this.children.length, 0, item);
    }
  };
  const ctx = {document: {createElement: () => ({appendChild(note) { this.reason = note.textContent; }})}};
  vm.runInNewContext(functions('insertEpisodeGaps', 'buildDlChoices'), ctx);
  ctx.insertEpisodeGaps(box, {gapRanges, numberConflict}, eps);
  return box.children;
}

test('跳号目录显示禁用占位，播放器和下载仍使用原始可用分集', () => {
  const eps = Array.from({length: 15}, (_,i) => i+1).filter(n => n !== 12).map(ep);
  const items = grid(eps, [[12,12]]);
  assert.equal(items.length, 15);
  assert.equal(items[11].disabled, true);
  assert.equal(items[11].textContent, '第12集');
  assert.equal(items[11].reason, '暂缺');
  assert.equal(items[12], eps[11]);
  assert.deepEqual(items.filter(i => !i.disabled), eps);
  assert.equal(eps.length, 14);
  const choice = app.slice(app.indexOf("['dlSelectAll', 'dlClear']"), app.indexOf("$('btnDlOk').addEventListener"));
  assert.match(choice, /querySelectorAll\('\[data-ep-id\]'\)/);
});

test('编号冲突仍显示待核实，大段缺口用区间，不按上游总数创建元素', () => {
  const cells = grid([ep(2),ep(5)], [[1,1],[3,4],[6,999999]], true);
  assert.deepEqual(cells.map(i => i.name || i.textContent), ['第1集','第2集','第3集','第4集','第5集','第6–999999集']);
  assert.equal(cells[0].reason, '待核实');
});

test('换源、续播按真实分集身份定位，恢复第 12 集不误播，网址不作为换源 ID', () => {
  const ctx = {};
  vm.runInNewContext(functions('historyForDetail','currentEpIndex'), ctx);
  const eps = [ep(11),ep(13),ep(14)];
  const d = {source:'huangtao',id:'41500',lines:[{episodes:eps}]};
  const h = {episodeId:ep(13).id,epIdx:1,epName:ep(13).name};
  const candidate = {source:d.source,id:d.id,episodeId:h.episodeId,episodeName:h.epName,targetIndex:1};
  assert.equal(ctx.historyForDetail(d,{...h,episodeId:ep(12).id}), null);
  assert.equal(ctx.fallbackIndex(d,candidate),1);
  eps.splice(1,0,ep(12));
  assert.equal(ctx.historyForDetail(d,h).epIdx,2);
  assert.equal(ctx.historyForDetail(d,{...h,episodeId:undefined}).epIdx,2);
  assert.equal(ctx.fallbackIndex(d,candidate),2);
  assert.equal(ctx.fallbackIndex(d,{...candidate,source:'other'}),-1);
  assert.equal(ctx.stableEpisodeId('https://example.org/video?a=1'),'');
  eps.splice(2,1);
  assert.equal(ctx.fallbackIndex(d,candidate),-1);
});

function localSeason(rows, selected, extra = {}) {
  const ctx = {};
  vm.runInNewContext(functions('offlinePlayerLine','openOffline') +
    functions('onlineAfterRemoval','resolveEpisodePlay'), ctx);
  return ctx.offlinePlayerLine({episodes:rows, ...extra}, selected);
}

test('本地抽屉保留真实缺口，已清理集仍可在线播放，分集索引不含占位', () => {
  const ready = n => ({...ep(n), number:n, status:'ready', index:n-1, file:'/file/'+n});
  const a=ready(11), b={...ready(13),name:'第12集',index:11};
  const c={...ep(14),number:14,status:'cleaned'};
  const rows=[a,{id:'gap:12',number:12,status:'unavailable'},b,c,{...ep(15),number:15,status:'missing'}];
  const line=localSeason(rows,b);
  assert.deepEqual(Array.from(line.episodes,e=>e.id),[a.id,b.id,c.id]);
  assert.equal(line.episodes[1].name,'第13集');
  assert.equal(line.episodes[1].index,11);
  assert.equal(line.episodes[1].file,b.file);
  assert.equal(b.name,'第12集');
  const cells=grid(line.episodes, line.gaps);
  assert.deepEqual(cells.map(x=>x.name||x.textContent),['第11集','第12集','第13集','第14集','第15集']);
  assert.equal(cells[1].reason,'暂缺');
  assert.equal(cells[4].reason,'未下载');
  assert.equal(cells[2].id,b.id);
  assert.equal(cells[3].id,c.id);
  assert.equal(cells[3].disabled,undefined);
});

test('本地抽屉不猜跨季缺口、不重复占位，长视频沿用独立身份', () => {
  const first={id:'e',number:301,status:'ready',file:'/file/1'};
  const rows=[first,{id:'old',number:301,status:'missing'},{number:303,status:'cleaned',id:'gone'}];
  const line=localSeason(rows,first,{external:true});
  assert.equal(line.episodes[0].name,'第301集');
  assert.deepEqual(grid(line.episodes,line.gaps).map(x=>x.name||x.textContent),['第301集','第303集']);
  const merged={id:'merged',name:'合并长视频',file:'/full'};
  const movie=localSeason(rows,merged,{merged});
  assert.equal(movie.episodes.length,1);
  assert.equal(movie.episodes[0],merged);
  assert.equal(movie.gaps.length,0);
});
