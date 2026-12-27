import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';

const read = file => readFileSync(new URL('../../web/' + file, import.meta.url), 'utf8');
const html = read('index.html');
const app = read('app.js');
const block = app.slice(app.indexOf('var subPath ='), app.indexOf('function bindOptionHelp()'));
const keys = ['enabled','autoUpdate','fillMissing','retryFailed','autoSeasons','includeSeasons','mergeOnFinish','keepEpisodes'];

function editor() {
  const elements = Object.fromEntries(keys.map(k => [k,{checked:true}]));
  elements.includeSeasons.checked = false;
  elements.intervalHours = {value:'12'};
  elements.quality = {value:'720p'};
  const requests = [], prompts = [], nodes = {};
  const ctx = vm.createContext({
    $: id => nodes[id] ||= {elements,classList:{toggle(){}}},
    window:{confirm: text => { prompts.push(text); return false; }},
    tasteOwner:()=>null,
    postJson: (path,body) => { requests.push({path,body}); return new Promise(()=>{}); }
  });
  vm.runInContext(block,ctx);
  ctx.subEditor = {data:{writable:true,currentSession:()=>true}, d:{source:'hongguo',id:'1'}};
  return {ctx,elements,requests,prompts,nodes};
}

test('订阅入口、默认开关与媒体库说明一一对应', () => {
  const ids = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map(m => m[1]));
  for (const id of ['navSubs','dSubscribe','subForm','subscriptionsModal','subscribeModal','subsList'])
    assert.ok(ids.has(id),id);
  for (const key of keys) {
    const input = html.match(new RegExp('<input[^>]+id="sub-' + key + '"[^>]*>'))[0];
    assert.equal(input.includes('checked'),!['autoSeasons','includeSeasons','mergeOnFinish'].includes(key),key);
  }
  const tips = [...html.matchAll(/<label for="([^"]+)">([^<]+)<\/label><button type="button" class="option-help" data-help="([^"]+)" aria-label="([^"]+)"/g)];
  const targets = new Set(tips.map(m=>m[1]));
  assert.equal(targets.size,tips.length); // 每个说明按钮有独立目标，包括新增的自动顺序校正。
  assert.equal(targets.size,25);
  assert.ok(targets.has("lib-autoRepairOrder"));
  for (const [,id,name,help,label] of tips) {
    assert.ok(ids.has(id),id);
    assert.equal(label,name+'说明');
    assert.ok(help.length>10);
  }
  for (const k of [...keys,'intervalHours','quality']) assert.ok(targets.has('sub-'+k));
  assert.match(read('icons/ui.svg'),/id="circle-help"/);
});

test('按来源限制新季和画质，关掉合并时始终保留原文件', () => {
  const {ctx,elements} = editor();
  const full = ctx.subOptions(elements);
  assert.equal(full.intervalHours,12);
  assert.equal(full.quality,'720p');
  assert.ok(full.autoSeasons);
  elements.quality.disabled = elements.autoSeasons.disabled = true;
  elements.mergeOnFinish.checked = elements.keepEpisodes.checked = false;
  elements.autoUpdate.checked = false;
  const basic = ctx.subOptions(elements);
  assert.equal(basic.quality,'auto');
  assert.equal(basic.autoSeasons,false);
  assert.equal(basic.keepEpisodes,true);
  assert.equal(basic.autoUpdate,false);
  assert.equal(basic.fillMissing,true);
});

test('无权限、未确认移除原分集或未确认开启新季时不发送写请求', () => {
  const {ctx,elements,requests,prompts} = editor();
  ctx.subEditor.data.writable = false;
  ctx.saveSubscription();
  assert.equal(prompts.length,0);
  ctx.subEditor.data.writable = true;
  elements.keepEpisodes.checked = false;
  ctx.saveSubscription();
  assert.match(prompts[0],/原始分集/);
  elements.keepEpisodes.checked = true;
  ctx.saveSubscription();
  assert.match(prompts[1],/新季/);
  assert.equal(requests.length,0);
});

test('按来源和剧集 ID 提交，保存中防止重复点击', () => {
  const {ctx,elements,requests,nodes} = editor();
  elements.autoSeasons.checked = false;
  ctx.saveSubscription();
  ctx.saveSubscription();
  assert.equal(requests.length,1);
  assert.equal(requests[0].path,'/api/subscriptions');
  assert.equal(requests[0].body.id,'1');
  assert.equal(requests[0].body.source,'hongguo');
  assert.equal(requests[0].body.quality,'720p');
  assert.equal(nodes.subSave.disabled,true);
});

test('切换账号后旧列表与旧表单均不可跨账号写入', () => {
  const {ctx,elements,requests,nodes} = editor();
  elements.autoSeasons.checked = false;
  ctx.subEditor.data.currentSession = () => false;
  ctx.saveSubscription();
  ctx.subAction({data:ctx.subEditor.data},ctx.subEditor.d,'check');
  assert.match(nodes.subMsg.textContent,/登录状态已变化/);
  assert.match(nodes.subsMsg.textContent,/登录状态已变化/);
  assert.equal(requests.length,0);
});

test('补季排除本季、待上线和已订阅的季，批量确认前不下载', () => {
  const {ctx,elements,requests,prompts} = editor();
  const d = ctx.subEditor.d;
  d.seasons = [
    {id:'1',playable:true,episodes:72},
    {id:'2',playable:true,episodes:100},
    {id:'3',playable:true,episodes:115},
    {id:'4',playable:false,episodes:80},
    {id:'5',playable:true,episodes:606},
  ];
  const summary = ctx.otherSeasonSummary(d,[{source:'hongguo',id:'3',enabled:false},{source:'hema',id:'2'}]);
  assert.equal(summary.text,'另有 2 季，共 706 集');
  ctx.subEditor.seasonSummary = summary;
  elements.includeSeasons.checked = true;
  elements.autoSeasons.checked = false;
  ctx.saveSubscription();
  assert.match(prompts[0],/2 季，共 706 集/);
  assert.equal(requests.length,0);
  ctx.window.confirm = () => true;
  ctx.saveSubscription();
  assert.equal(requests[0].body.includeSeasons,true);
  assert.equal(requests[0].body.autoSeasons,false);
});

test('无有效季表时禁止新开补季，其他来源不下发批量下载', () => {
  const {ctx,elements,requests} = editor();
  elements.includeSeasons.checked = true;
  assert.equal(ctx.otherSeasonSummary({id:'1',seasons:[{id:'2'}]},[]),null);
  assert.equal(ctx.otherSeasonSummary({seasonLookupOk:false,seasons:[]},[]),null);
  ctx.saveSubscription();
  assert.equal(requests.length,0);
  elements.autoSeasons.disabled = true;
  assert.equal(ctx.subOptions(elements).includeSeasons,false);
});

test('红果新下载默认最高可用，保留已保存的手动画质', () => {
  for (const id of ['dlQuality','sub-quality']) {
    const select = html.slice(html.indexOf('<select id="'+id+'"')).split('</select>')[0];
    assert.match(select,/^<select[^>]*>\s*<option value="best">最高可用/);
    assert.match(select,/value="auto"/);
  }
  const choice = app.slice(app.indexOf('function dlQualityChoice()'), app.indexOf('function loadDlSettings()'));
  for (const value of [null,'auto','720p']) {
    const pick = vm.runInNewContext(choice+';dlQualityChoice()', {localStorage:{getItem:()=>value}});
    assert.equal(pick, value || 'best');
  }
});

test('补全资料单独提交，无须重新下载且同任务防重复', async () => {
  const fn = app.slice(app.indexOf('var metadataPending ='),app.indexOf('function renderDownloads('));
  const calls = [], feedback = [];
  const ctx = vm.createContext({
    dlAction: (text,cls,click) => ({text,click}),
    window:{confirm:()=>true},
    postJson: async path => {calls.push(path); return {updated:2,missing:['分季海报']};},
    toast: text => feedback.push(text),refreshDownloads:()=>{}
  });
  vm.runInContext(fn,ctx);
  const b = ctx.metadataButton({id:'dl-1',title:'样本'});
  b.click(); b.click();
  assert.equal(b.disabled,true);
  await new Promise(r=>setImmediate(r));
  assert.deepEqual(calls,['/api/downloads/dl-1/metadata']);
  assert.match(feedback[0],/更新 2 个文件.*分季海报/);
});

test('订阅管理分别展示来源状态、任务状态，暂停与检查中优先',()=>{
  const {ctx}=editor();
  for (const [availability,text] of Object.entries({
    network:'网络异常',restricted:'访问受限',conflict:'分集编号冲突',partial:'部分片源暂缺',suspected:'疑似下架',delisted:'来源已下架',restored:'已恢复上架',
  })){
    assert.equal(ctx.subStatusText('waiting',{availability}),text);
    assert.equal(ctx.subStatusText('paused',{availability}),'已暂停');
    assert.equal(ctx.subStatusText('checking',{availability}),'检查中');
  }
  assert.equal(ctx.subStatusText('downloading',{availability:'restored'}),'已恢复上架 · 下载中');
});

test('红果稀疏片单及恢复后按分集身份续播，缺失时不播放旧下标的其他集',()=>{
  const fn=app.slice(app.indexOf('function historyForDetail('),app.indexOf('function currentEpIndex('));
  const ctx={};
  vm.runInNewContext(fn,ctx);
  const ep=n=>({id:String(10+n),name:'第 '+n+' 集'});
  const d={source:'hongguo',numberConflict:true,lines:[{episodes:[ep(1),ep(3)]}]};
  const h={lineIdx:0,epIdx:2,episodeId:'13',epName:'第 3 集',pos:12};
  assert.equal(ctx.historyForDetail(d,h).epIdx,1);
  assert.equal(ctx.historyForDetail(d,{...h,episodeId:'12',epIdx:1}),null);
  assert.equal(ctx.historyForDetail(d,{...h,episodeId:undefined}).epIdx,1);
  d.lines[0].episodes.splice(1,0,ep(2));
  d.numberConflict=false;
  assert.equal(ctx.historyForDetail(d,{...h,epIdx:1}).epIdx,2);
  assert.equal(ctx.historyForDetail({...d,source:'hema'},h),h);
});

test('分集编号冲突或存在真实空位都不能误标为全集或默认合并',()=>{
  const fn=app.slice(app.indexOf('function updateDownloadBtn('),app.indexOf('function markChoice('));
  const nodes={dDownload:{classList:{toggle(){}}},dlMerge:{checked:true},dlCount:{},
    dlChoices:{querySelectorAll:()=>[]}};
  const detail={finished:true,lines:[{episodes:[{},{}]}]};
  const ctx={state:{detail},dlScope:'all',$:id=>nodes[id],setIconLabel:(b,icon,text)=>b.text=text,syncKeepHint(){}};
  vm.runInNewContext(fn,ctx);
  for(const partial of [{numberConflict:true},{gapLabel:'第 2 集暂未提供'}]){
    ctx.state.detail={...detail,...partial};
    ctx.updateDownloadBtn();ctx.syncDlChoices();
    assert.equal(nodes.dDownload.text,'下载可播集');
    assert.equal(nodes.dlMerge.disabled,true);
    assert.equal(nodes.dlMerge.checked,false);
  }
  ctx.state.detail={...detail,numberRepaired:true};
  ctx.updateDownloadBtn();ctx.syncDlChoices();
  assert.equal(nodes.dDownload.text,'下载全集');
  assert.equal(nodes.dlMerge.disabled,false);
});
