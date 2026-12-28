import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFile} from 'node:fs/promises';
const window={};
vm.runInNewContext(await readFile(new URL('../../web/storage-budget.js',import.meta.url),'utf8'),{window,setTimeout,clearTimeout});
const {StorageBudget}=window;
const GiB=1024**3;
const range=(lo,hi=lo)=>({min:lo*GiB,max:hi*GiB});
const media={roles:['media'],freeBytes:186*GiB,queued:range(42),addition:range(30,38),reserveBytes:0,
  transcodePeak:range(0),mergePeak:range(0),remaining:range(106,114),recycleBytes:2*GiB};
const report={volumes:[media]};
test('存储空间按用途显示实际预留和任务需求，不将相同存储位置相加',()=>{
  const MiB=1024**2;
  const rows=StorageBudget.status({locations:[
    {role:'backup',state:'ok',freeBytes:387*GiB,reserveBytes:16*MiB,sharedWith:['data']},
    {role:'stage',state:'insufficient',freeBytes:80*MiB,reserveBytes:64*MiB,claimedBytes:4*MiB,requiredBytes:84*MiB},
    {role:'data',state:'ok',freeBytes:387*GiB,reserveBytes:null,sharedWith:['backup','/private/path']},
    {role:'media',state:'ok',freeBytes:12.5*1024*GiB,reserveBytes:2*GiB}
  ]});
  assert.deepEqual(Array.from(rows,r=>r.name),['短剧媒体库','应用数据','转码暂存','备份目录']);
  assert.match(rows[0].parts.join(' '),/可用 12.5 TiB 预留 2 GiB/);
  assert.match(rows[1].parts.join(' '),/可用 387 GiB 预留 未知 与备份目录共用空间/);
  assert.equal(rows[2].label,'空间不足');
  assert.match(rows[2].parts.join(' '),/可用 80 MiB 预留 64 MiB 已预占 4 MiB 任务需 84 MiB（含预留）/);
  assert.match(rows[3].parts.join(' '),/预留 16 MiB 与应用数据共用空间/);
  assert.doesNotMatch(JSON.stringify(rows),/private|NaN|undefined/);
});
test('缺项、未启用或读取失败不伪装成零可用量或正常',()=>{
  const rows=StorageBudget.status({locations:[
    {role:'data',state:'ok',freeBytes:null,reserveBytes:null},
    {role:'backup',state:'disabled',freeBytes:null,reserveBytes:null},
    {role:'stage',state:'unavailable',error:'/private/path'}
  ]});
  assert.equal(rows[0].label,'无法读取');
  assert.equal(rows[2].label,'无法读取');
  assert.equal(rows[3].label,'未启用');
  assert.doesNotMatch(JSON.stringify(rows),/正常|0 B|private/);
  assert.throws(()=>StorageBudget.status({locations:[]}),/无法读取/);
});
test('A11.1 展示分卷占用区间、余额与按需推迟合并的提示',()=>{
  const text=StorageBudget.text(report);
  assert.match(StorageBudget.text({volumes:[{...media,roles:['stage'],insufficient:true}]}),/转码临时空间可能不足/);
  assert.match(text,/30–38 GiB/);
  assert.match(text,/106–114 GiB/);
  assert.match(text,/42 GiB/);
  assert.match(text,/回收.*2 GiB/);
  assert.match(StorageBudget.text({volumes:[{...media,insufficient:true,mergePeak:range(150)}]}),/推迟合并/);
  assert.match(StorageBudget.text({volumes:[{...media,roles:['data','stage']}]}),/暂存/);
});
test('A11.2 未知不显示 0 字节，不反射报错路径',()=>{
  const text=StorageBudget.text({volumes:[{...media,addition:null,remaining:null}]});
  assert.match(text,/新增未知/);
  assert.match(text,/余额未知/);
  assert.match(text,/10 集/);
  assert.doesNotMatch(text,/NaN|undefined/);
  assert.match(StorageBudget.text(null),/未知/);
});
test('A11.2 连续切换预览只展示最新请求，异常时仍提示硬保护',async()=>{
  const node={textContent:'',isConnected:true};
  let release,start;
  const started=new Promise(r=>{start=r;});
  const first=StorageBudget.preview(node,async()=>{start();return new Promise(r=>{release=r;});},{},0);
  await started;
  await StorageBudget.preview(node,async()=>report,{},0);
  release({volumes:[{...media,addition:null}]});
  await first;
  assert.match(node.textContent,/30–38 GiB/);
  await StorageBudget.preview(node,async()=>{throw Error('/private/path');},{},0);
  assert.match(node.textContent,/未知.*复核/);
  assert.doesNotMatch(node.textContent,/private/);
});
