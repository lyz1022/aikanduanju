// node server/tests/order-confirm-ui.mjs。浏览器、真实 HTTP 和下载器，文件仅写入临时片库。
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {setTimeout as wait} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {chromium} from 'playwright-core';
import {openDb} from '../db.mjs';
import {createDownloads} from '../downloads.mjs';
import {createOffline} from '../offline.mjs';
import {createServer} from '../http.mjs';
import {createSubscriptions} from '../subscriptions.mjs';
import {playableDirectory} from '../episode-numbers.mjs';

const dataDir=await fs.mkdtemp(path.join(tmpdir(),'aikan-order-'));
const db=openDb(dataDir),source='hongguo',id='1234567890123456789';
const keys=['1000000000000000001','1000000000000000002','1000000000000000003'];
let browser,server,offline,subscriptions;
try {
  const dir={bookId:id,entries:[keys[0],keys[2]].map(id=>({id,number:9})),count:2,rowCount:2};
  const raw=await playableDirectory(id,dir,[2],async()=>null);
  assert(raw.provisional);
  const ep=(id,i)=>({id,name:'第 '+(i+1)+' 集'});
  const make=(episodes,provisional)=>({source,id,title:'顺序演练',builtin:true,episodes,
    lines:[{flag:'hg',name:'红果',episodes}],provisional,numberConflict:provisional,
    numberRepaired:!provisional,finished:!provisional,totalEpisodes:provisional?7:episodes.length,subscriptionComplete:!provisional});
  let detail=make(raw.ids.map(({id},i)=>ep(id,i)),true);
  const catalog={detail:async()=>structuredClone(detail)};
  const clips=new Map();
  for(const [i,key] of keys.entries()){
    const file=path.join(dataDir,key+'.mp4');
    execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','color=s=64x96:r=12:d=2:c='+['red','green','blue'][i],
      '-c:v','libx264','-movflags','+faststart',file]);
    clips.set(key,await fs.readFile(file));
  }
  const provider={async stream(key){const bytes=clips.get(key);return {codec:'h264',total:bytes.length,async chunk(){return bytes;}};}};
  const downloads=createDownloads({dataDir,catalog,provider,log(){}});
  await downloads.ready;
  const options={db,dataDir,downloads,canManage:true,canDownload:true,catalog,provider};
  offline=createOffline(options);
  subscriptions=createSubscriptions(options);
  const sources={activeId:source,list:()=>({active:source,sources:[{id:source,name:'红果短剧'}]})};
  server=createServer({...options,offline,subscriptions,sources,token:'test-only',version:'test',
    webDir:fileURLToPath(new URL('../../web/',import.meta.url))});
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  const base='http://127.0.0.1:'+server.address().port;
  const job=await downloads.create({source,id,mode:'all',merge:true});
  while(['queued','running','merging'].includes(downloads.get(job.id).status))await wait(20);
  const task=downloads.get(job.id);
  assert.equal(task.status,'done');
  assert(!task.merged?.file);
  const filename=n=>path.join(task.dir,'顺序演练 - S01E0'+n+'.mp4');
  assert.deepEqual(await fs.readFile(filename(2)),clips.get(keys[2]));
  console.log('PASS 原列表手动下载，按第 1、2 集正常命名，不合并');
  const sub=await subscriptions.save(0,{source,id,enabled:true,autoUpdate:true,fillMissing:true});
  assert.equal(sub.status,'waiting');
  detail=make(keys.map(ep),false);
  const update=await subscriptions.check(0,source,id);
  assert.equal(update.status,'waiting');
  assert.equal(downloads.list().tasks.length,1);
  await assert.rejects(downloads.create({source,id,mode:'missing'}),/核对/);
  await assert.rejects(downloads.mergeSeries(source,id,detail),/核对/);
  const old=await downloads.reviewOrder(source,id);
  assert(old.pending && old.changes.some(c=>c.from===2&&c.to===3));
  detail=make([keys[1],keys[0],keys[2]].map(ep),false);
  await assert.rejects(downloads.reviewOrder(source,id,old.revision),/重新预览/);
  detail=make(keys.map(ep),false);
  console.log('PASS 补入第 2 集后，自动补集与合并等待确认，陈旧预览不可用');
  browser=await chromium.launch({channel:'chrome',args:['--mute-audio']});
  const p=await browser.newPage({viewport:{width:390,height:844},isMobile:true,hasTouch:true,serviceWorkers:'block'});
  p.setDefaultTimeout(7500);
  const errors=[];
  p.on('pageerror',e=>errors.push(e.message));
  let writes=0;
  p.on('request',r=>{if(r.method()==='POST'&&r.url().endsWith('/api/downloads/order'))writes++;});
  await p.goto(base+'/?token=test-only#offline');
  await p.locator('.of-name').first().tap();
  const btn=name=>p.getByRole('button',{name,exact:true});
  await btn('文件管理').tap();
  const list=p.locator('.of-order-files');
  await list.waitFor();
  const preview=await list.textContent();
  assert(preview.includes(path.basename(filename(2))) && preview.includes(path.basename(filename(3))));
  await p.locator('.of-order').getByText('取消',{exact:true}).tap();
  assert.equal(writes,0);
  const archive=async()=>JSON.parse(await fs.readFile(path.join(task.dir,'aikanduanju-season-01.json'),'utf8'));
  assert.equal((await archive()).totalEpisodes,7);
  assert.deepEqual(await fs.readFile(filename(2)),clips.get(keys[2]));
  await btn('核对顺序').tap();
  await Promise.all([
    p.waitForResponse(r=>r.url().includes('/api/offline?view=season')&&r.ok()),
    btn('确认调整分集顺序').tap(),
  ]);
  assert.equal(writes,1);
  const corrected=await archive();
  assert.equal(corrected.totalEpisodes,3);
  assert.deepEqual(corrected.episodes.map(e=>e.status),['ready','missing','ready']);
  assert.deepEqual(await fs.readFile(filename(3)),clips.get(keys[2]));
  await assert.rejects(fs.stat(filename(2)),{code:'ENOENT'});
  const now=await downloads.localEpisodes(source,id);
  assert(now.items.find(item=>item.id===keys[2]).file.endsWith('/episodes/1'));
  const recheck=await downloads.reviewOrder(source,id);
  assert(!recheck.pending);
  assert.deepEqual(errors,[]);
  console.log('PASS 文件管理预览、取消无写入、确认后只调整目标文件，播放链接保持不变');
  await subscriptions.check(0,source,id);
  for(let n=0;n<200&&!downloads.list().tasks.some(t=>t.subscription&&t.status==='done');n++)await wait(25);
  assert.deepEqual(await fs.readFile(filename(2)),clips.get(keys[1]));
  assert.deepEqual(await fs.readFile(filename(3)),clips.get(keys[2]));
  console.log('PASS 确认后订阅只补新第 2 集，旧视频内容完整');
} finally {
  await browser?.close();
  server?.closeAllConnections();server?.close();
  subscriptions?.stop();offline?.stop();db.close();
  await fs.rm(dataDir,{recursive:true,force:true,maxRetries:4});
}
