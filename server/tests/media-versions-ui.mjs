// 在本机创建独立服务和两份合成影片，禁止对真实片库执行。
import {chromium,webkit} from 'playwright-core';
import {execFileSync} from 'node:child_process';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {openDb} from '../db.mjs';
import {createDownloads} from '../downloads.mjs';
import {probeDownloadVideoInfo} from '../download-video-info.mjs';
import {createOffline} from '../offline.mjs';
import {createSubscriptions} from '../subscriptions.mjs';
import {createServer} from '../http.mjs';

const dataDir=await fs.mkdtemp(path.join(tmpdir(),'aikan-c07-ui-')),db=openDb(dataDir);
const engine=process.argv.includes('--webkit')?webkit:chromium;
let server,downloads,browser,offline,subscriptions;
try{
  const root=path.join(dataDir,'shorts'),seriesDir=path.join(root,'山光水色'),dir=path.join(seriesDir,'Season 01');
  const state=path.join(dataDir,'downloads'),source='hongguo',seriesId='hd';
  await fs.mkdir(dir,{recursive:true});await fs.mkdir(state);
  const tasks=[];
  for(const [n,size] of ['720x1280','1080x1920'].entries()){
    const file='山光水色 - S01E01 - '+size+'.mp4';
    const filename=path.join(dir,file);
    execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','color=c=teal:s='+size+':r=6:d=24',
      '-f','lavfi','-i','sine=duration=24','-metadata:s:a:0','language=zho','-c:v','libx264','-threads','2',
      '-preset','ultrafast','-pix_fmt','yuv420p','-g','12','-c:a','aac','-movflags','+faststart',filename]);
    const st=await fs.stat(filename);
    const sourceVideo=probeDownloadVideoInfo(await fs.readFile(filename),st.size);
    assert.equal(sourceVideo.fps,6);
    tasks.push({id:'dl-ver'+n+'-abcdee',source,seriesId,title:'山光水色',dir,createdAt:n+1,status:'done',
      library:{groupId:'versions',root,season:1,seriesDir,seriesName:'山光水色'},merged:{file:'',status:'none'},
      episodes:[{epId:'one',index:0,number:1,name:'第1集',bytes:st.size,modified:st.mtimeMs,status:'done',codec:'h264',sourceVideo,
        ...(n?{superseded:true,file:'',retainedFile:file,replaces:tasks[0].id}:{file})}]});
  }
  await fs.writeFile(path.join(state,'tasks.json'),JSON.stringify({version:1,tasks}));
  await fs.writeFile(path.join(state,'settings.json'),JSON.stringify({subdir:'shorts'}));
  const catalog={async detail(src,id){
    assert.equal(src,source);assert.equal(id,seriesId);
    return {source,id:seriesId,builtin:true,title:'山光水色',episodes:[{id:'one',name:'第1集'}],
      totalEpisodes:2,finished:false,subscriptionComplete:false,gapLabel:'第 2 集暂未提供',gapRanges:[[2,2]]};
  }};
  downloads=createDownloads({dataDir,catalog,log(){}});await downloads.ready;
  let checks=0;
  const options={dataDir,db,downloads,canManage:true,catalog,provider:{
    async downloadQuality(id,{current}){
      assert.equal(id,'one');checks++;
      return {tiers:[{size:222000,height:720,video:{...current,fps:12,frames:288}}]};
    }
  }};
  offline=createOffline(options);
  subscriptions=createSubscriptions({...options,canDownload:true});
  const sub=await subscriptions.save(0,{source,id:seriesId,intervalHours:6,fillMissing:true,autoUpdate:true});
  assert.equal(sub.enabled,true);
  assert.equal(sub.done,1);
  assert.equal(sub.total,2);
  assert.equal(downloads.offlineTasks().length,2);
  await offline.action(0,'progress',{source,seriesId,id:'one',pos:12.5,dur:24,watchedMs:12500});
  const preserved=()=>({
    subs:db.prepare('SELECT * FROM subscriptions').all(),
    history:db.prepare('SELECT * FROM offline_seen').all(),
    exclusions:offline.seasonProtection(source,seriesId),
    files:downloads.offlineTasks().map(t=>[t.id,t.episodes[0].epId,t.episodes[0].number])
  });
  const original=preserved();
  assert.equal(original.subs.length,1);assert.equal(original.history[0].pos,12.5);
  const red={id:'hongguo',name:'红果短剧',builtin:true};
  const sources={activeId:'hongguo',get:id=>id==='hongguo'?red:null,list:()=>({active:'hongguo',sources:[red]})};
  server=createServer({...options,offline,sources,subscriptions,token:'test-only',version:'2.4.0',webDir:fileURLToPath(new URL('../../web/',import.meta.url))});
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  const base='http://127.0.0.1:'+server.address().port;
  browser=await engine.launch(engine===chromium?{channel:'chrome'}:{});
  const errors=[],sent=[];
  const page=await browser.newPage({viewport:{width:390,height:844},isMobile:true,hasTouch:true,serviceWorkers:'block'});
  page.setDefaultTimeout(18000);
  page.on('pageerror',e=>errors.push(e.message));
  await page.route('**/*',r=>{
    const url=new URL(r.request().url());
    if(url.origin!==base){if(!['data:','blob:'].includes(url.protocol))errors.push('站外请求');return r.abort();}
    if(['/api/home','/api/taste','/api/inbox','/api/alerts','/api/offline/upcoming'].includes(url.pathname))
      return r.fulfill({json:{items:[]}});
    if(r.request().headers()['x-owner-token'])sent.push(url.pathname);
    // 旧 Token 站整库扫描要求站点所有者。仅给本机合成站的扫描请求提供测试凭据，其他操作按原身份验证。
    if(url.pathname==='/api/offline/versionlist'&&r.request().method()==='POST'&&r.request().postDataJSON()?.scan===true)
      return r.continue({headers:{...r.request().headers(),'x-owner-token':'test-only'}});
    return r.continue();
  });
  const b=name=>page.getByRole('button',{name,exact:true});
  const panel=page.locator('.of-dialog');
  const library=async()=>{
    // 切主会立即刷新本季。等待该请求读完再导航，避免 WebKit 中断同源数据读取。
    await page.waitForLoadState('networkidle');
    await page.goto(base+'/?token=test-only#offline');
  };
  const go=async()=>{
    await library();
    await page.locator('.of-name').first().click();
    await page.getByText('文件管理',{exact:true}).first().click();
    await b('版本管理').click();
  };
  await library();
  await page.locator('.of-name').first().click();
  await page.getByText('文件管理',{exact:true}).first().click();
  assert.equal(checks,0);
  await b('检查画质').click();await b('比较版本').click();
  await b('下载候选').click();await b('确认下载候选').waitFor();
  const info=await panel.innerText();
  assert.match(info,/12 帧\/秒/);assert.match(info,/6 帧\/秒/);assert.match(info,/kbps/);
  assert.equal(await b('升级画质').count(),0);
  assert.equal(checks,1);
  assert.equal(downloads.offlineTasks().length,2);
  assert.deepEqual(preserved(),original);
  console.log('PASS 用户主动比较同分辨率、明确帧率/编码/码率及确认入口，预览不下载');
  await b('返回列表').click();
  await b('确认关联').click();await b('确认关联版本').click();
  await b('设为主版本').waitFor();
  for(const width of [360,390,768,1024,1440]){
    await page.setViewportSize({width,height:840});
    for(const size of ['200%','']){
      await page.evaluate(s=>document.documentElement.style.fontSize=s,size);
      assert.equal(await panel.evaluate(e=>e.scrollWidth>e.clientWidth+1),false);
      assert.equal(await panel.evaluate(e=>e.querySelector('.of-panel').scrollWidth>e.querySelector('.of-panel').clientWidth+1),false);
      assert.equal(await panel.evaluate(e=>[...e.querySelectorAll('.ak-versions button')].filter(b=>b.offsetHeight>0).some(b=>b.getBoundingClientRect().height<43.5)),false);
    }
    if(process.env.AIKAN_TEST_EVIDENCE&&[390,1024].includes(width))
      await page.screenshot({path:process.env.AIKAN_TEST_EVIDENCE+'/m7-c07-'+engine.name()+'-'+width+'.png'});
  }
  console.log('PASS 版本关联、360/390/768/1024/1440 布局、200% 字号与按钮触控区域');
  await b('自动获取').click();await page.getByLabel('核验站点所有者').fill('test-only');
  await b('授权本季自动获取').click();await b('停止自动获取').waitFor();
  assert.deepEqual(sent,['/api/offline/versionpolicy']);
  await b('设为主版本').click();await b('确认切换主版本').click();
  await panel.waitFor({state:'hidden'});
  const selected=await downloads.localEpisodes(source,seriesId);
  assert.equal(selected.items[0].width,1080);
  console.log('PASS 管理员单独授权，主版本指向 1080p');
  async function resume(width){
    assert.deepEqual(preserved(),original);
    await library();
    await page.locator('.of-cover').first().click();
    await page.waitForFunction(w=>{
      const v=document.getElementById('video');
      return !v.paused&&v.readyState>1&&v.currentTime>=12.25&&v.videoWidth===w;
    },width);
    const time=await page.locator('video#video').evaluate(v=>{v.pause();return v.currentTime;});
    assert.ok(Math.abs(time-12.5)<2,'续播位置超过误差范围');
    console.log('PASS',width+'p 原集续播 '+time.toFixed(3)+' 秒，原进度 12.5 秒，订阅与缺口未改变');
  }
  await resume(1080);
  await go();await b('设为主版本').click();await b('确认切换主版本').click();
  await panel.waitFor({state:'hidden'});
  assert.equal((await downloads.localEpisodes(source,seriesId)).items[0].width,720);
  await resume(720);
  await library();
  await page.locator('.of-space').click();await b('重复检测').click();
  await b('撤销关联').click();await b('确认撤销关联').click();
  await b('忽略').click();await b('确认忽略').click();await b('撤销忽略').waitFor();
  assert.equal((await fs.readdir(dir)).length,2);assert.deepEqual(errors,[]);
  assert.deepEqual(preserved(),original);
  assert.equal((await downloads.localEpisodes(source,seriesId)).items[0].width,720);
  console.log('PASS 重复检测、撤销与忽略均保留原文件和原订阅');
}finally{
  await browser?.close();subscriptions?.stop();server?.closeAllConnections();server?.close();offline?.stop();await downloads?.shutdown();
  db.close();await fs.rm(dataDir,{recursive:true,force:true,maxRetries:5});
}
