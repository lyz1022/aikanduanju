import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {setTimeout as wait} from 'node:timers/promises';
import {localQualityFixture} from './quality-fixture.mjs';

test('本地分集、合并长视频和扫描文件均可选画质，受站点验证和原文件身份约束',{
  skip:['ffmpeg','ffprobe'].some(app=>spawnSync(app,['-version']).status!==0),timeout:60000
},async t=>{
  const {base,dir,root,input,offline,task,close}=await localQualityFixture();
  t.after(close);
  const get=(url,headers={})=>fetch(base+url,{headers:{authorization:'Bearer test-only',...headers}});
  const first='/api/downloads/'+task.id+'/episodes/3';
  const merged='/api/downloads/'+task.id+'/file';
  const original=await fs.readFile(input);
  const ranged=await get(first,{range:'bytes=0-7'});
  assert.equal(ranged.status,206);
  assert.deepEqual(Buffer.from(await ranged.arrayBuffer()),original.subarray(0,8));
  assert.equal((await (await get('/health')).json()).localHls,true);
  const local=await (await get('/api/downloads/local?source=hongguo&id=quality')).json();
  assert.deepEqual(local.items.map(i=>[i.width,i.height]),[[1080,1920],[1080,1920]]);
  for(const suffix of ['info','720/index.m3u8','720/0.ts']){
    assert.equal((await fetch(base+first+'/hls/'+suffix)).status,401);
  }
  const playlist=await fetch(base+first+'/hls/720/index.m3u8?at=test-only');
  assert.equal(playlist.status,200);
  const text=await playlist.text();
  assert.match(text,/0\.ts\?at=test-only/);
  assert.doesNotMatch(text,/file:|\/shorts\//);
  const segment=await fetch(base+first+'/hls/720/0.ts?at=test-only');
  assert.equal(segment.status,200);
  assert.equal(new Uint8Array(await segment.arrayBuffer())[0],0x47);
  const other=await get(first+'/hls/720/index.m3u8');
  assert.doesNotMatch(await other.text(),/test-only/);
  assert.equal((await get(first+'/hls/1080/index.m3u8')).status,404);
  assert.equal((await get('/api/downloads/'+task.id+'/episodes/0/hls/info')).status,404);
  assert.equal((await get(merged+'/hls/480/index.m3u8')).status,200);
  assert.equal((await get(merged+'/hls/480/0.ts')).status,200);
  const imported=path.join(root,'导入 S01E01.mp4');
  await fs.copyFile(input,imported);
  const job=await offline.action(0,'scan',{});
  for(let i=0;i<300&&offline.job(0,job.jobId).status==='running';i++)await wait(10);
  const ref=(await offline.list(0)).items.find(s=>s.external).episodes[0].file;
  assert.equal((await get(ref+'/hls/360/0.ts')).status,200);
  await fs.appendFile(imported,'changed');
  assert.equal((await get(ref+'/hls/360/0.ts')).status,404);
  assert.deepEqual(await fs.readFile(input),original);
  assert.equal((await fs.readdir(dir)).length,3);
  await fs.rename(input,input+'.preserved');
  await fs.symlink(input+'.preserved',input);
  assert.equal((await get(first+'/hls/info')).status,404);
  assert.equal((await get(first+'/hls/720/0.ts')).status,404);
});
