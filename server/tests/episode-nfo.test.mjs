// 完全本地合成媒体。沿用 C06 夹具以覆盖人工锁定后真实分季资料。
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import * as fs from 'node:fs/promises';
import {fixture,key} from './field-editor-fixture.mjs';
import {episodeNfo} from '../episode-nfo.mjs';

const guard=()=>true;
async function setup(t,options){
  const app=await fixture(options);t.after(()=>app.clean());
  const task=app.current(),ep=task.episodes[0],video=path.join(task.dir,ep.file);
  app.video=video;app.target=video.replace(/[.]mp4$/,'.nfo');
  app.call=(op,body={},auth=guard,uid=0)=>app.invoke('episodenfo'+op,body,uid,auth);
  app.preview=()=>app.call('preview');
  app.confirm=token=>app.call('apply',{token});
  app.policy=enabled=>app.call('policy',{enabled,confirm:true});
  app.more=async(n=3)=>{
    const d=app.details[key.seriesId];
    d.episodes.push({name:'第'+n+'集',id:'extra'+n});
    d.totalEpisodes=n;
    if(n===3){d.finished=false;d.subscriptionComplete=false;d.gapRanges=[[2,2]];d.gapLabel='第 2 集暂未提供';}
    await app.download(key.seriesId,'extra'+n);
  };
  return app;
}

test('C08 分集 NFO 使用真实标题与剧情，XML 转义、过滤凭据和控制字符，缺值不编造',()=>{
  const content=episodeNfo({show:'山海 & <旧>"',season:2,episode:149,title:'守门人',plot:'夜雨\u0000 & 灯火 https://example.invalid/secret token=a12'});
  assert.match(content,/^<\?xml[^>]*>\n<episodedetails>/);
  assert.match(content,/<showtitle>山海 &amp; &lt;旧&gt;&quot;<\/showtitle>/);
  assert.match(content,/<episode>149<\/episode>/);
  assert.match(content,/<plot>夜雨 &amp; 灯火<\/plot>/);
  assert.doesNotMatch(content,/secret|token|https:|\x00|<year>|<rating>/);
  assert.throws(()=>episodeNfo({show:'山',season:2,episode:0,title:'坏集号'}));
});

test('C08 已确认的第 1、3 集生成同名 NFO，保留第 2 集空位，预览只读且不可重放',async t=>{
  let calls=0;
  const a=await setup(t,{checkpoint:async()=>{calls++;}});
  await a.more();
  const {dir}=a.current();
  const before=await fs.readdir(dir),video=await fs.readFile(a.video),tasks=a.downloads.offlineTasks();
  assert(!before.some(f=>f.includes('S01E')&&f.endsWith('.nfo')));
  const p=await a.preview();
  assert.equal(p.enabled,false);assert.equal(calls,0);assert.deepEqual(await fs.readdir(dir),before);
  assert.deepEqual(p.files.map(x=>x.number),[1,3]);
  assert(!JSON.stringify(p).includes(a.root));
  const r=await a.confirm(p.token);
  assert.equal(r.created,2);assert.equal(calls,1);
  assert.deepEqual(a.downloads.offlineTasks(),tasks);
  assert.deepEqual(await fs.readFile(a.video),video);
  const text=await fs.readFile(a.target,'utf8');
  assert.match(text,/<showtitle>山海游记<\/showtitle>/);assert.match(text,/<plot>山海之约<\/plot>/);
  assert.match(text,/<season>1<\/season>/);
  assert.match(await fs.readFile(a.target.replace('S01E01','S01E03'),'utf8'),/<episode>3<\/episode>/);
  assert(!(await fs.readdir(dir)).some(f=>f.includes('S01E02')));
  await assert.rejects(a.confirm(p.token),/无效|过期/);
  assert.equal((await a.preview()).existing,2);
});

test('C08 已有人工作品、硬链接、符号链接与占位目录均保留，视频有多个链接时跳过',async t=>{
  const a=await setup(t),outside=path.join(a.root,'owned.nfo');
  await fs.writeFile(outside,'手工内容');
  for(const kind of ['file','link','symlink','directory']){
    if(kind==='link')await fs.link(outside,a.target);
    if(kind==='symlink')await fs.symlink(outside,a.target);
    if(kind==='directory')await fs.mkdir(a.target);
    if(kind==='file')await fs.writeFile(a.target,'手工内容');
    const p=await a.preview();
    assert.equal(p.files.length,0);assert.equal(p.existing,1);assert(!p.token);
    assert.equal(await fs.readFile(outside,'utf8'),'手工内容');
    if(kind==='directory')await fs.rmdir(a.target);
    else await fs.unlink(a.target);
  }
  await fs.link(a.video,a.video+'.bak');
  assert.equal((await a.preview()).files.length,0);
});

test('C08 预览后候选被抢占、原片同名替换或账号权限撤销时不得覆盖',async t=>{
  const a=await setup(t);
  const p=await a.preview();
  await fs.writeFile(a.target,'人工文件');
  await assert.rejects(a.confirm(p.token),/变化|过期/);
  assert.equal(await fs.readFile(a.target,'utf8'),'人工文件');
  await fs.unlink(a.target);
  const original=await a.preview();
  await assert.rejects(a.call('apply',{token:original.token},guard,9),/过期|无效/);
  await assert.rejects(a.call('apply',{token:original.token},()=>false),/权限/);
  await fs.rename(a.video,a.video+'.orig');await fs.copyFile(a.video+'.orig',a.video);
  await assert.rejects(a.confirm(original.token),/变化|过期/);
  await assert.rejects(fs.stat(a.target),{code:'ENOENT'});
});

test('C08 编辑锁定值优先。锁定空简介不被原始剧情填回',async t=>{
  const a=await setup(t);
  await a.change({title:{value:'镇海 & 远行',locked:true}},'series');
  await a.change({desc:{value:'',locked:true}});
  const p=await a.preview();
  await a.confirm(p.token);
  const xml=await fs.readFile(a.target,'utf8');
  assert.match(xml,/<showtitle>镇海 &amp; 远行<\/showtitle>/);
  assert.doesNotMatch(xml,/山海之约|<plot>/);
});

test('C08 受保护、待核顺序或备份检查点待核时不写分集 NFO',async t=>{
  const a=await setup(t,{checkpoint:async()=>({pending:true})});
  const p=await a.preview();
  await assert.rejects(a.confirm(p.token),/检查点/);
  await a.invoke('protect',{keep:true});await assert.rejects(a.preview(),/保护/);
  await a.invoke('protect',{keep:false});
  a.downloads.hasPendingOrder=()=>true;
  await assert.rejects(a.preview(),/顺序/);
  await assert.rejects(fs.stat(a.target),{code:'ENOENT'});
});

test('C08 仅明确授权后自动写新完成的分集，重启保留配置，旧集与缺集不受影响',async t=>{
  const a=await setup(t);
  await assert.rejects(a.call('policy',{enabled:true,confirm:true},admin=>!admin),/权限/);
  await assert.rejects(a.call('policy',{enabled:true}),/确认/);
  await a.policy(true);
  // 等待原下载器持久化收尾后再重启，避免两次打开同一任务索引。
  await a.downloads.shutdown();
  await a.restart();
  assert.equal((await a.preview()).enabled,true);
  await a.more();
  assert.match(await fs.readFile(a.target.replace('S01E01','S01E03'),'utf8'),/<episode>3<\/episode>/);
  await assert.rejects(fs.stat(a.target),{code:'ENOENT'});
  assert.deepEqual((await a.preview()).files.map(f=>f.number),[1]);
  await a.policy(false);assert.equal((await a.preview()).enabled,false);
});

test('C08 自动导出遇到同名手工文件保持原样，不把下载成功改成失败',async t=>{
  const a=await setup(t);
  await a.policy(true);
  const name=a.target.replace('S01E01','S01E02');
  await fs.writeFile(name,'自制元数据');
  await a.more(2);assert.equal(await fs.readFile(name,'utf8'),'自制元数据');
  assert.equal(a.downloads.offlineTasks().at(-1).status,'done');
});

test('C08 新下载有可核实分集剧情时优先使用，保留分季真值',async t=>{
  const a=await setup(t);
  await a.policy(true);
  const d=a.details[key.seriesId];
  d.episodes.push({name:'第2集',id:'next',desc:'河畔重逢 & 渡口'});
  d.totalEpisodes=2;
  await a.download(key.seriesId,'next');
  const text=await fs.readFile(a.target.replace('S01E01','S01E02'),'utf8');
  assert.match(text,/<plot>河畔重逢 &amp; 渡口<\/plot>/);
  assert.equal(a.current().libraryData.desc,'山海之约');
});

test('C08 只读跳过待核实集号、合并视频及替代版，不凭顺序补号',async t=>{
  const a=await setup(t);
  const [job]=a.downloads.shelfTasks();
  const original=job.episodes[0];
  for(const change of [{number:2},{provisional:true},{name:'片头'},{inMerged:true},{replaces:'other'},{retainedFile:'other.mp4'}]){
    job.episodes[0]={...original,...change};
    const p=await a.preview();
    assert.equal(p.files.length,0);
    assert.equal(p.token,null);
  }
  job.episodes[0]=original;
  assert.equal((await a.preview()).files.length,1);
  const ticket=await a.preview();
  job.episodes[0]={...original,provisional:true};
  await assert.rejects(a.confirm(ticket.token),/变化/);
  await assert.rejects(fs.stat(a.target),{code:'ENOENT'});
});

test('C08 授权在检查点等待期间撤销时中止，不对真实片名做回退',async t=>{
  let granted=true;
  const a=await setup(t,{checkpoint:async()=>{granted=false;return {pending:false};}});
  const p=await a.preview();
  await assert.rejects(a.call('apply',{token:p.token},()=>granted),/权限/);
  await assert.rejects(fs.stat(a.target),{code:'ENOENT'});
});
