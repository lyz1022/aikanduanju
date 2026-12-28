// node server/tests/nfo-status-ui.mjs [--webkit]。仅使用本机合成片库和受控的接口样本。
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {readFile,readdir} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {chromium,webkit} from 'playwright-core';
import {createServer} from '../http.mjs';
import {fixture} from './field-editor-fixture.mjs';

const origin='http://localhost:18986',web=fileURLToPath(new URL('../../web/',import.meta.url));
const engine=process.argv.includes('--webkit')?webkit:chromium;
const browser=await engine.launch(engine===chromium?{channel:'chrome'}:{});
async function check(width,files=true){
  const page=await browser.newPage({viewport:{width,height:width===320?568:840},
    hasTouch:width<600,isMobile:width<600,serviceWorkers:'block',colorScheme:width===768?'dark':'light'});
  const errors=[],reads=[],writes=[],jobs=[];
  const task={id:'dl-123456-ab1234',source:'hongguo',seriesId:'7000000000000000123',title:'雨过青山第四季',
    status:'done',summary:true,memberIds:['dl-123456-ab1234','dl-123456-ab1235'],library:{season:4,groupId:'fixture'},
    createdAt:Date.now(),progress:{done:1000,total:1000,percent:100},episodes:[]};
  const next={...task,id:'dl-123456-bb1234',seriesId:'7000000000000000124',title:'另一部样片',sharedReadOnly:true};
  const actions=['tasks','download',...(files?['files']:[])];
  const review={state:'review',total:1000,ready:937,pending:63,canRetry:true,message:'分集目录待核实，须先核对原始集号。'};
  const complete={state:'complete',total:1000,ready:1000,pending:0,canRetry:false};
  let status=review,job='running',error=false,hold;
  page.setDefaultTimeout(5500);
  page.on('pageerror',e=>errors.push(e.message));
  try{
    await page.clock.install();
    await page.route('**/*',async route=>{
      const req=route.request(),url=new URL(req.url()),path=url.pathname;
      if(url.origin!==origin)return route.abort();
      if(path==='/api/offline/episodenforetry'){
        writes.push([req.method(),req.postDataJSON()]);
        return route.fulfill({json:{ok:true,jobId:'season-job',message:'正在核对本季分集 NFO'}});
      }
      if(path==='/api/offline/job'){
        jobs.push(url.searchParams.get('id'));
        return route.fulfill({json:{status:job,message:job==='running'?'正在补齐…':'已补齐 63 份'}});
      }
      if(path.startsWith('/api/downloads/dl-')){
        reads.push([req.method(),path,Object.fromEntries(url.searchParams)]);
        const episodeNfo=status;
        if(hold)await hold;
        return error?route.fulfill({status:409,json:{error:'不输出/private/path'}}):route.fulfill({json:{episodeNfo}});
      }
      if(path.startsWith('/api/')||path==='/health')return route.fulfill({json:{
        '/health':{ok:true,managementEnabled:true,tokenRequired:false,familyEnabled:true},
        '/api/family/session':{enabled:true,role:'member',actions},
        '/api/downloads':{tasks:[task,next]},
        '/api/sources':{active:'hongguo',sources:[{id:'hongguo',name:'红果短剧'}]},
        '/api/home':{items:[],classes:[]}
      }[path]||{}});
      const file=web+(path==='/'?'index.html':path.slice(1));
      return existsSync(file)?route.fulfill({path:file}):route.abort();
    });
    await page.goto(origin);await page.click('#navTasks');
    const row=t=>page.locator('#dlList [data-row-key="'+t.id+'"]');
    const open=t=>row(t).locator('.dl-more').click();
    const dialog=page.locator('.dl-more-panel[open]'),box=dialog.locator('.dl-nfo');
    const close=()=>dialog.getByRole('button',{name:'关闭',exact:true}).click();
    const retry=box.getByRole('button',{name:'重试 NFO'});
    await row(task).waitFor();
    await page.clock.fastForward(4000);
    assert.equal(reads.length,0,'未打开任务详情时不查盘');
    await open(task);await box.getByText(review.message).waitFor();
    assert.deepEqual(reads,[['GET','/api/downloads/'+task.id,{view:'episodenfo',adult:'0'}]]);
    assert.match(await box.innerText(),/937\/1000 份\s*待核 63 份/);
    assert(await box.locator('strong span').evaluateAll(nodes=>nodes.every(n=>n.offsetHeight<25)));
    assert.equal(await retry.isVisible(),files);
    assert(await dialog.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
    if(!files){assert.equal(writes.length,0);return;}
    assert(await retry.evaluate(b=>b.offsetHeight>=44));
    if(process.env.NFO_SHOTS)await page.screenshot({path:process.env.NFO_SHOTS+'/nfo-'+engine.name()+'-'+width+'.png'});
    await retry.click();
    await box.getByText('正在核对本季分集 NFO').waitFor();
    assert(await box.locator('button').isDisabled());
    await box.locator('button').dispatchEvent('click');
    await page.clock.fastForward(2000);
    await box.getByText('正在补齐…').waitFor();
    status=complete;job='done';
    await page.clock.fastForward(2000);
    await box.getByText('已补齐 63 份').waitFor();
    assert.match(await box.innerText(),/1000\/1000 份/);
    assert.equal(await retry.isVisible(),false);
    assert.deepEqual(writes,[['POST',{source:task.source,seriesId:task.seriesId,adult:false}]]);
    assert.deepEqual(jobs,['season-job','season-job']);
    await page.clock.fastForward(12000);
    assert.equal(reads.length,2,'完整状态不反复拉取');
    await close();
    status={...review,state:'off',message:''};
    await open(task);await box.getByText('自动生成已关闭').waitFor();
    assert.equal(await retry.isVisible(),false);await close();
    status=review;
    await open(next);await box.getByText(review.message).waitFor();
    assert.equal(await retry.isVisible(),false);await close();
    error=true;await open(task);
    const reload=box.getByRole('button',{name:'重新读取'});
    await reload.waitFor();assert.doesNotMatch(await box.innerText(),/private/);
    error=false;await reload.click();await retry.waitFor();
    job='running';await retry.click();await box.getByText('正在核对本季分集 NFO').waitFor();
    await page.keyboard.press('Escape');await dialog.waitFor({state:'hidden'});
    assert(await row(task).isVisible(),'关闭资料详情后仍停留在下载列表');
    const previousJobs=jobs.length;
    await page.clock.fastForward(10000);assert.equal(jobs.length,previousJobs);
    status={...review,state:'processing',message:'后台核对中'};
    await open(task);await box.getByText('后台核对中').waitFor();
    assert.equal(await retry.isVisible(),false);
    status=complete;await page.clock.fastForward(6000);
    await box.getByText(/1000\/1000 份/).waitFor();await close();
    let release;hold=new Promise(resolve=>{release=resolve;});
    status=review;
    const delayed=page.waitForRequest(req=>req.url().includes('view=episodenfo'));
    await open(task);await delayed;await close();
    hold=null;status=complete;await open(task);await box.getByText(/1000\/1000 份/).waitFor();
    const response=page.waitForResponse(res=>res.url().includes('view=episodenfo'));
    release();await response;await page.waitForTimeout(40);
    assert.doesNotMatch(await box.innerText(),/937|待核实/);
    assert.equal(writes.length,2);
  }finally{
    await page.close();
    assert.deepEqual(errors,[]);
  }
  console.log('PASS',engine.name(),width,'分集 NFO 按需读取、去重、补齐、停用、只读、重开与迟到响应');
}
async function localRetry(){
  const app=await fixture(),page=await browser.newPage({viewport:{width:390,height:844},serviceWorkers:'block'});
  const sources={activeId:'hongguo',list:()=>({active:'hongguo',sources:[{id:'hongguo',name:'红果短剧'}]})};
  const server=createServer({webDir:web,offline:app.offline,downloads:app.downloads,sources,token:'synthetic-owner',version:'2.4.0'});
  try{
    const task=app.current(),video=task.dir+'/'+task.episodes[0].file,contents=await readFile(video);
    const before=await readdir(task.dir),downloads=app.count,writes=[];
    await app.invoke('episodenfopolicy',{enabled:true,confirm:true},0,()=>true);
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    const base='http://127.0.0.1:'+server.address().port;
    page.setDefaultTimeout(9000);
    await page.route('**/*',route=>{
      const req=route.request(),u=new URL(req.url());
      if(u.origin!==base)return route.abort();
      if(['/api/home','/api/inbox','/api/taste','/api/alerts','/api/subscriptions','/api/offline/upcoming'].includes(u.pathname))
        return route.fulfill({json:{items:[]}});
      if(req.method()==='POST'&&/^\/api\/(?:downloads|offline)\b/.test(u.pathname))writes.push(u.pathname);
      return route.continue();
    });
    await page.goto(base+'/?token=synthetic-owner');
    await page.click('#navTasks');await page.locator('#dlList .dl-more').first().click();
    const box=page.locator('.dl-more-panel[open] .dl-nfo');
    await box.getByText('0/1 份',{exact:true}).waitFor();
    await box.getByRole('button',{name:'重试 NFO'}).click();
    await box.getByText('1/1 份',{exact:true}).waitFor();
    assert.match(await box.innerText(),/已补齐 1 份/);
    assert.equal(await box.locator('button').isVisible(),false);
    assert.deepEqual(writes,['/api/offline/episodenforetry']);
    assert.equal(app.count,downloads);
    assert.deepEqual((await readdir(task.dir)).filter(f=>!before.includes(f)),[task.episodes[0].file.replace(/[.]mp4$/,'.nfo')]);
    assert.deepEqual(await readFile(video),contents);
    assert.match(await readFile(video.replace(/[.]mp4$/,'.nfo'),'utf8'),/<episode>1<\/episode>/);
    console.log('PASS',engine.name(),'真实本机接口完成重试，独立原片不变，仅新增同名 NFO');
  }finally{
    await page.close();
    await new Promise(resolve=>server.close(resolve));
    await app.clean();
  }
}
try{
  await localRetry();
  for(const width of [320,390,768,1120])await check(width);
  await check(390,false);console.log('PASS',engine.name(),'无文件权限仅显示数量和状态');
}finally{await browser.close();}
