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
test('A11.1 展示分卷占用区间、余额与按需推迟合并的提示',()=>{
  const text=StorageBudget.text(report);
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
