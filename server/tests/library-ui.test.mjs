import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import {defaults} from '../library.mjs';

const script = readFileSync(new URL('../../web/app.js', import.meta.url), 'utf8');
const html = readFileSync(new URL('../../web/index.html', import.meta.url), 'utf8');
function ui() {
  const elements = Object.fromEntries(Object.entries(defaults).map(([key, checked]) => [key,{ name:key, checked }]));
  const nodes = {
    libForm: {elements}, libExample: {}, libOptions: {querySelectorAll: () => Object.values(elements)},
    dlSubdir:{value:'shorts'}, btnLibCancel:{}, libMsg:{}, btnDlSaveDir:{}, libAutoOrderToken:{value:'',focus(){}}
  };
  const posts = [];
  const ctx = {
    $: id => nodes[id], state:{tokenRequired:true}, nodes, elements, posts,
    sourceLabel: s => s, window:{confirm:() => false}, toast(){},
    postJson(url, body, options) { posts.push({url, body:JSON.parse(JSON.stringify(body)), ...(options&&{options:JSON.parse(JSON.stringify(options))})}); return new Promise(()=>{}); }
  };
  const start = script.indexOf('var librarySession =');
  vm.runInNewContext(script.slice(start,script.indexOf('function quickDownloadEp(',start)),ctx);
  return ctx;
}

test('全站下载偏好与服务端字段一致，合并与跨源默认关闭',()=>{
  const names = [...html.matchAll(/role="switch" name="(\w+)"/g)].map(m=>m[1]).sort();
  assert.deepEqual(names,Object.keys(defaults).sort());
  assert.equal(defaults.merge,false);
  assert.equal(defaults.crossSource,false);
  assert.equal(defaults.autoDownloadSeasons,false);
  assert.equal(defaults.keepEpisodes,true);
  const c=ui();
  c.syncLibraryOptions();
  assert.match(c.nodes.libExample.textContent,/Season 01 .*S01E01/);
  c.elements.detectSeasons.checked=c.elements.seasonFolders.checked=c.elements.standardNames.checked=false;
  c.elements.autoDownloadSeasons.checked=true;
  c.syncLibraryOptions();
  assert.equal(c.elements.autoDownloadSeasons.checked,false);
  assert.equal(c.elements.autoDownloadSeasons.disabled,true);
  assert.match(c.nodes.libExample.textContent,/S01-001-/);
});

test('保存全站设置前确认自动下载及移除分集，重复提交只发送一次',()=>{
  const c=ui();
  c.librarySession={initial:{library:defaults},saving:false};
  c.elements.autoDownloadSeasons.checked=true;
  c.saveDlSettings();
  assert.equal(c.posts.length,0);
  c.elements.keepEpisodes.checked=false;
  let count=0;
  c.window.confirm=()=>{count++;return true;};
  c.saveDlSettings(); c.saveDlSettings();
  assert.equal(count,2);
  assert.deepEqual(c.posts,[{url:'/api/downloads/settings',body:{subdir:'shorts',library:{...defaults,keepEpisodes:false,autoDownloadSeasons:true}}}]);
});

test('默认归档不发送覆盖参数，手动关联按系列标识匹配，已占用季号不能合并',()=>{
  const c=ui();
  const initial={seriesName:'山海',season:2,groupId:'b'};
  const task={source:'hongguo',library:{seriesName:'山海',season:1,groupId:'a'}};
  const groups=c.libraryGroups([task,task,{source:'other', library:{...task.library,groupId:'another'}}]);
  const editor={initial,groups};
  assert.equal(groups.length,2);
  assert.equal(c.organizeChoice(editor,'current','山海',2),null);
  assert.throws(()=>c.organizeChoice(editor,'join:a','山海',1),/占用/);
  assert.equal(c.organizeChoice(editor,'join:another','山海',2).groupId,'another');
  assert.equal(c.organizeChoice(editor,'split','山海',2).split,true);
  assert.throws(()=>c.organizeChoice(editor,'current','../山海',1));
  for (const season of [0,-1,1.2,1000]) assert.throws(()=>c.organizeChoice(editor,'current','山海',season));
});

test("开启自动校正明确要求管理口令，取消不提交，口令仅一次请求头且清空输入",()=>{
  const c=ui();
  c.librarySession={initial:{library:defaults},saving:false};
  c.elements.autoRepairOrder.checked=true;
  c.saveDlSettings();assert.equal(c.posts.length,0);
  assert.match(c.nodes.libMsg.textContent,/管理口令/);
  c.nodes.libAutoOrderToken.value="synthetic-one-time";
  c.saveDlSettings();assert.equal(c.posts.length,0);assert.equal(c.nodes.libAutoOrderToken.value,"");
  c.window.confirm=()=>true;
  c.nodes.libAutoOrderToken.value="synthetic-one-time";
  c.saveDlSettings();assert.equal(c.posts.length,1);
  assert.equal(c.posts[0].body.library.autoRepairOrder,true);
  assert.equal(c.posts[0].options.headers.Authorization,"Bearer synthetic-one-time");
  assert(!JSON.stringify(c.posts[0].body).includes("synthetic-one-time"));
  assert.equal(c.nodes.libAutoOrderToken.value,"");
});

test('已取消归属的空季不占用分组，在线重下仅向恢复接口提交确认过的已清理分集',async()=>{
  const c=ui();
  const task={source:'huangtao',seriesId:'30',library:{seriesName:'山海',season:3,groupId:'own',detached:true}};
  assert.equal(c.libraryGroups([task]).length,0);
  const plan={task};
  const body={source:task.source,id:'30',mode:'selection',episodeIds:['A','B']},posts=[];
  c.api=async()=>({items:[{source:body.source,seriesId:body.id,groupId:'own',episodes:[
    {id:'A',status:'cleaned'},{id:'B',status:'ready'},{id:'C',status:'cleaned'}]}]});
  c.postJson=async(url,payload)=>{posts.push([url,JSON.parse(JSON.stringify(payload))]);return {ok:true};};
  await assert.rejects(c.submitLibraryDownload(plan,body,()=>true),/取消/);
  c.window.confirm=()=>true;
  await assert.rejects(c.submitLibraryDownload(plan,body,()=>false),/变化/);
  assert.equal(posts.length,0);
  await c.submitLibraryDownload(plan,body,()=>true);
  assert.deepEqual(posts,[['/api/offline/restore',{source:'huangtao',seriesId:'30',groupId:'own',ids:['A']}]]);
  await c.submitLibraryDownload(plan,{...body,mode:'missing'},()=>true);
  assert.equal(posts[1][0],'/api/downloads');
});
