// 本机合成视频和临时片库。冻结第一次取流，直接检查取流前已提交的文件与索引。
import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import fs from 'node:fs/promises';
import https from 'node:https';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {setTimeout as wait} from 'node:timers/promises';
import {createDownloads} from '../downloads.mjs';
import {createPosterCache} from '../poster-cache.mjs';

const source='hongguo',id='7890123456789012345';
const signed='https://cdn.example.org/poster.image?sign=sample';
const webp=await fs.readFile(new URL('../../web/posters/home.webp',import.meta.url));
async function fixture(t,cover=signed){
  const dataDir=await fs.mkdtemp(path.join(tmpdir(),'aikan-early-'));
  const bytes=execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','color=c=red:size=192x108:r=10:d=1',
    '-f','lavfi','-i','anullsrc=r=44100:cl=stereo:d=1','-c:a','aac','-c:v','libx264','-threads','1',
    '-movflags','frag_keyframe+empty_moov','-f','mp4','pipe:1']);
  const detail={source,id,title:'合成样片第一季',desc:'合成剧情',tags:['冒险'],builtin:true,totalEpisodes:2,cover,
    episodes:[1,2].map(n=>({id:'800000000000000000'+n,name:'第 '+n+' 集'}))};
  const online=t.mock.method(https,'request',()=>{throw Error('不允许外网');});
  const cache=createPosterCache({dir:path.join(dataDir,'online-posters')});
  await cache.status();
  const hold=Promise.withResolvers(),calls=[];
  const provider={stream:async ep=>{
    calls.push(ep);await hold.promise;
    return {codec:'h264',quality:'720p',total:bytes.length,chunk:async()=>bytes};
  }};
  const catalog={detail:async()=>structuredClone(detail),cover:async()=>{throw Error('原图不可用');}};
  const d=createDownloads({provider,dataDir,posterCache:cache,catalog,log(){}});
  t.after(async()=>{hold.resolve();await d.shutdown();await cache.close();await fs.rm(dataDir,{recursive:true,force:true,maxRetries:3});});
  await d.ready;
  const read=async()=>JSON.parse(await fs.readFile(path.join(dataDir,'downloads','tasks.json'))).tasks[0];
  const until=async fn=>{for(let i=0;i<800;i++){if(fn())return;await wait(10);}assert.fail('任务等待超时');};
  const start=async()=>{
    const task=await d.create({source,id,mode:'selection',episodeIds:detail.episodes.map(r=>r.id),merge:false});
    await until(()=>calls.length>0);
    assert.equal(d.get(task.id).progress.done,0);
    return read();
  };
  const finish=async()=>{
    hold.resolve();await until(()=>!d.list().tasks.some(t=>['queued','running','merging'].includes(t.status)));
    assert.equal(d.list().tasks[0].progress.done,2);
    assert.deepEqual(calls,detail.episodes.map(e=>e.id));
  };
  return {d,read,start,finish,online,cache,catalog,calls};
}
test('下载前先写入剧集与本季 NFO、四个海报路径，排队预览缓存只读一次，完成时不重新请求',async t=>{
  const c=await fixture(t);
  await c.cache.put('image:'+signed,webp,'image/webp');
  const hits=t.mock.method(c.cache,'get');
  const task=await c.start();
  const dir=task.dir,root=task.library.seriesDir;
  const nfo=[path.join(root,'tvshow.nfo'),path.join(dir,'season.nfo')];
  for(const file of nfo){
    const body=await fs.readFile(file,'utf8');
    assert.match(body,/<plot>合成剧情<\/plot>/);assert.match(body,/<genre>冒险<\/genre>/);
  }
  const files=[root,dir].flatMap(p=>['poster.jpg','season01-poster.jpg'].map(n=>path.join(p,n)));
  assert.deepEqual(task.metadata.map(x=>x.path).sort(),[...nfo,...files].sort());
  assert.ok(task.posterVersion);assert.ok(!task.archiveRecord);
  const before=await Promise.all(files.map(async f=>(await fs.stat(f)).ino));
  for(const file of files)assert.equal((await fs.readFile(file)).readUInt16BE(0),0xffd8);
  assert.deepEqual((await fs.readdir(dir)).sort(),['poster.jpg','season.nfo','season01-poster.jpg']);
  await c.finish();
  assert.deepEqual(await Promise.all(files.map(async f=>(await fs.stat(f)).ino)),before);
  assert.equal(c.online.mock.callCount(),0);assert.equal(hits.mock.callCount(),1);
});
test('原图不可用时先有文本，不能在取流前用默认海报冒充原图，视频照常完成',async t=>{
  const c=await fixture(t,'/api/cover?source=hongguo&id='+id);
  const task=await c.start();
  assert.deepEqual(await fs.readdir(task.dir),['season.nfo']);
  await c.finish();
  assert.equal(c.online.mock.callCount(),0);
});

test('同一季首图迟迟不返回时继续视频，迟到的原图不能在后台写入', {timeout:16000},async t=>{
  const c=await fixture(t,'/api/cover?source=hongguo&id='+id);
  const late=Promise.withResolvers();
  let requests=0;
  c.catalog.cover=()=>++requests===1?late.promise:Promise.resolve({jpeg:webp});
  const task=await c.start();
  assert.equal(requests,1);
  late.resolve({jpeg:webp});
  await wait(100);
  assert.deepEqual(await fs.readdir(task.dir),['season.nfo']);
  await c.finish();
  assert.equal(requests,2);
  assert.equal((await fs.readFile(path.join(task.dir,'poster.jpg'))).readUInt16BE(0),0xffd8);
});
