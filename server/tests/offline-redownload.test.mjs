import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync,spawnSync} from 'node:child_process';
import {mkdtemp,readFile,rm,unlink,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {createDownloads} from '../downloads.mjs';
import {createOffline} from '../offline.mjs';
import {createServer} from '../http.mjs';
import {openDb} from '../db.mjs';

const video={timeout:25000,skip:['ffmpeg','ffprobe'].some(bin=>spawnSync(bin,['-version']).status!==0)&&'需要 FFmpeg'};
const source='hongguo',id='112233',season={source,seriesId:id};
async function fixture(t){
  const dataDir=await mkdtemp(path.join(tmpdir(),'offline-redownload-'));
  const db=openDb(dataDir);
  t.after(async()=>{offline.stop();db.close();await rm(dataDir,{recursive:true,force:true,maxRetries:3});});
  const detail={source,id,title:'本季补集演练',builtin:true,subscriptionComplete:true,finished:true,totalEpisodes:4,
    episodes:['a','b','c','d'].map((ep,i)=>({id:ep,name:'第'+(i+1)+'集'}))};
  const catalog={async detail(){return structuredClone(detail);}};
  const file=path.join(dataDir,'sample.mp4');
  execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','color=s=64x96:d=0.5','-c:v','libx264','-movflags','+faststart',file]);
  const bytes=await readFile(file);
  const provider={calls:[],async stream(ep){
    this.calls.push(ep);
    if(this.offline===ep)throw new Error('上游暂缺分集');
    return {codec:'h264',quality:'720p',total:bytes.length,chunk:async()=>bytes};
  }};
  const downloads=createDownloads({catalog,provider,dataDir,log(){}});
  await downloads.ready;
  const offline=createOffline({db,dataDir,downloads,catalog,provider,canManage:true});
  async function finish(){
    for(let i=0;i<2000;i++){
      if(!downloads.list().tasks.some(t=>['running','merging','queued'].includes(t.status)))return;
      await delay(8);
    }
    assert.fail('任务未结束');
  }
  const original=await downloads.create({source,id,mode:'all',merge:false});
  await finish();
  const task=downloads.offlineTasks().find(t=>t.id===original.id);
  assert.equal(task.status,'done');
  provider.calls=[];
  const action=(op,b)=>offline.action(0,op,{...season,...b});
  const status=async()=>(await offline.list(0)).items[0].episodes.map(e=>e.status);
  const clean=async ids=>{
    const {token}=await action('preview',{groups:[{...season,ids}]});
    await action('confirm',{token});
  };
  return {provider,offline,downloads,catalog,detail,status,clean,finish,
    inspect:()=>downloads.inspectSeries(source,id,detail),
    file:i=>path.join(task.dir,task.episodes[i].file),redownload:ids=>action('redownload',{ids})};
}

test('重下指定已清理单集仅解除本集排除，普通下载请求不能绕过限制',video,async t=>{
  const f=await fixture(t);
  await f.clean(['a','c']);
  const server=createServer({...f,token:'test',sources:{},webDir:process.cwd()});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>server.close());
  const origin='http://127.0.0.1:'+server.address().port;
  const send=(uri,b,token='test')=>fetch(origin+uri,{method:'POST',headers:{
    origin,authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify(b)});
  const b={...season,ids:['a']};
  assert.equal((await send('/api/offline/redownload',b,'invalid')).status,401);
  assert.equal((await send('/api/downloads',{source,id,mode:'selection',episodeIds:['a'],restore:true})).status,400);
  for(const ids of [[],['a','a'],['a','b'],['x']])await assert.rejects(f.redownload(ids),{code:'BAD_INPUT'});
  const result=await send('/api/offline/redownload',b);
  assert.equal(result.status,200);
  assert.equal((await result.json()).count,1);
  await f.finish();
  assert.deepEqual(f.provider.calls,['a']);
  assert.deepEqual(await f.status(),['ready','ready','cleaned','ready']);
  assert.deepEqual((await f.inspect()).canceled,['c']);
});

test('本季明确选中的已清理、缺失、损坏分集可同时补齐，原有正常文件和手工文件不动',video,async t=>{
  const f=await fixture(t);
  await f.clean(['a']);
  await unlink(f.file(1));
  await writeFile(f.file(2),'手工文件');
  const previous=await readFile(f.file(3));
  assert.equal((await f.redownload(['c','a','b'])).count,3);
  await f.finish();
  assert.deepEqual(f.provider.calls,['a','b','c']);
  assert.deepEqual(await f.status(),Array(4).fill('ready'));
  assert.equal(await readFile(f.file(2),'utf8'),'手工文件');
  assert.deepEqual(await readFile(f.file(3)),previous);
});

test('来源目录或视频不可用时保留排除，恢复成功后旧失败任务不能重新覆盖后来的删除',video,async t=>{
  const f=await fixture(t);
  await f.clean(['a','b']);
  const first=f.detail.episodes.shift();
  await assert.rejects(f.redownload(['a','b']),{code:'BAD_INPUT'});
  f.detail.episodes.unshift(first);
  assert.deepEqual((await f.inspect()).canceled,['a','b']);
  f.provider.offline='a';
  await f.redownload(['a','b']);await f.finish();
  assert.deepEqual((await f.inspect()).canceled,['a']);
  const failed=f.downloads.list().tasks.find(t=>t.episodes.some(e=>e.status==='failed'));
  assert(failed);
  f.provider.offline='';
  await f.redownload(['a']);await f.finish();
  assert.deepEqual((await f.inspect()).canceled,[]);
  await f.clean(['a']);
  await assert.rejects(f.downloads.retry(failed.id),{code:'BAD_INPUT'});
  assert.deepEqual((await f.inspect()).canceled,['a']);
});

test('合并片单独保留时可重下原集，整季删除后按指定列表补回且保留其他集的排除',video,async t=>{
  const f=await fixture(t);
  await f.offline.action(0,'merge',season);
  await f.clean(['a']);
  await f.redownload(['a']);
  await f.finish();
  assert.deepEqual(await f.status(),Array(4).fill('ready'));
  const plan=await f.offline.action(0,'preview',{groups:[{...season,ids:['a','b','c','d'],includeMerged:true}]});
  assert.equal(plan.mergedCount,1);
  await f.offline.action(0,'confirm',{token:plan.token});
  assert.deepEqual(await f.status(),Array(4).fill('cleaned'));
  await f.redownload(['b','c','d']);
  await f.finish();
  assert.deepEqual(await f.status(),['cleaned','ready','ready','ready']);
  assert.deepEqual((await f.inspect()).canceled,['a']);
});
