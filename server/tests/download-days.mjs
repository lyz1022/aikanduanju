// node server/tests/download-days.mjs。按本地自然日分组，使用模拟任务和可控时钟。
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {chromium,webkit} from 'playwright-core';

const root='http://localhost:18897';
const web=fileURLToPath(new URL('../../web/',import.meta.url));
const browser=process.argv.includes('--webkit')?await webkit.launch():await chromium.launch(process.env.CHROME_PATH?{executablePath:process.env.CHROME_PATH}:{channel:'chrome'});
try {
  for (const width of [1120,320]) {
    const p=await browser.newPage({viewport:{width,height:820},timezoneId:'Asia/Shanghai',serviceWorkers:'block'});
    p.setDefaultTimeout(6000);
    const now=Date.parse('2026-03-01T23:40:00+08:00'),covers=[],errors=[],reads=[];
    await p.clock.install({time:new Date(now)});
    p.on('pageerror',e=>errors.push(e.message));
    const failed={index:3,name:'第 4 集',epId:'4',status:'failed',error:'测试错误'};
    function task(id,age,status='done',extra={}) {
      return {id,seriesId:id,source:'hongguo',title:'本机任务 '+id,status,summary:true,episodes:[],
        createdAt:age==null?null:now-age*86400000,progress:{total:1,done:1,percent:100},
        cover:'/api/offline/poster/'+id,...extra};
    }
    const tasks=[
      task('retry',0,'failed',{retryOf:'original',subscription:true,seriesId:'original',
        episodes:[failed],progress:{total:1,done:0,failed:1}}),
      task('running',1,'running',{progress:{total:300,done:266,percent:89,bytes:2716566815}}),
      task('original',3,'done',{subscription:true,updatedAt:now-86400000}),
      task('partial',4,'done',{episodes:[failed],progress:{done:1,total:2,failed:1}}),
      task('finished',3,'done',{updatedAt:now-60000,progress:{total:212,done:212,percent:100,bytes:1405894656}}),
      task('fixed',5,'done',{processedAt:now-120000,replacement:'revision',progress:{total:2,done:2,percent:100,bytes:12320768}}),
      task('paused',2,'paused'),
      task('space',2,'paused',{pauseReason:'space'}),
      task('short',2,'failed',{subscription:true,retryMode:'short',episodes:[failed],progress:{failed:1,done:0,total:1}}),
      task('partialRetry',2,'done',{subscription:true,retryMode:'short',episodes:[failed],progress:{failed:1,done:2,total:3}}),
      task('queued',2,'queued'),
      task('interrupted',2,'interrupted'),
      task('merging',3,'merging'),
      task('metadata',5,'done',{mediaStatus:{state:'processing'},merged:{status:'done',bytes:10485760},progress:{total:10,done:10,bytes:9437184}}),
      task('failed',8,'failed',{episodes:[failed],progress:{done:0,total:1,failed:1}}),
      task('mergeerror',4,'done',{merged:{status:'failed'}}),
      task('canceled',1,'canceled'),
      task('unknown',null),
      task('recovered',4,'failed',{progress:{total:2,failed:2,recovered:2,done:0}}),
      task('other',null,'done',{mediaStatus:{state:'pending',missing:['海报']}}),
    ];
    let revision='initial';
    await p.route('**/*',route=>{
      const url=new URL(route.request().url()),path=url.pathname;
      if(url.origin!==root)return route.abort();
      if(path.startsWith('/api/offline/poster/')){
        covers.push(path.split('/').pop());
        return route.fulfill({contentType:'image/svg+xml',body:'<svg xmlns="http://www.w3.org/2000/svg" width="10" height="12"/>'});
      }
      if(path==='/api/downloads'){
        reads.push(url.searchParams);
        return route.fulfill({json:url.searchParams.get('since')===revision?{unchanged:true}:{tasks,revision}});
      }
      if(path.startsWith('/api/')||path==='/health')return route.fulfill({json:{
        '/health':{ok:true,tokenRequired:false,managementEnabled:true},
        '/api/sources':{active:'hongguo',sources:[{id:'hongguo',name:'红果短剧'}]},
        '/api/home':{items:[],classes:[]}
      }[path]||{}});
      const file=web+(path==='/'?'index.html':path.slice(1));
      return existsSync(file)?route.fulfill({path:file}):route.abort();
    });
    await p.goto(root);
    const open=async()=>{
      await p.click('#btnMenuHistory');
      await Promise.all([p.waitForResponse(r=>new URL(r.url()).pathname==='/api/downloads'),p.click('#btnDownloads')]);
    };
    const tick=ms=>Promise.all([p.waitForResponse(r=>new URL(r.url()).pathname==='/api/downloads'),p.clock.fastForward(ms)]);
    await open();
    const box=p.locator('#dlList'),groups=box.locator('.download-day'),buttons=box.locator('.dl-date');
    const expanded=()=>buttons.evaluateAll(list=>list.map(b=>b.getAttribute('aria-expanded')==='true'));
    await box.locator('.dlbadge.history').waitFor();
    const ids=group=>group.locator('.dlrow').evaluateAll(rows=>rows.map(row=>row.dataset.rowKey).sort());
    const today=groups.first();
    const current=['running','queued','merging','metadata','other','partial','paused','space','short','partialRetry','interrupted','failed','mergeerror'];
    await box.locator('img').first().evaluate(im=>im.decode());
    assert.equal(reads[0].get('view'),'tasks');
    assert.deepEqual(await expanded(),[true,false,false,false]);
    assert.deepEqual(await ids(today),[...current,'finished','fixed','retry'].sort());
    assert(!covers.some(x=>['original','recovered','canceled','unknown'].includes(x)),'不加载历史日期海报');
    // 普通暂停、短重试仍留在今天，只有低空间需要人工操作。
    assert.match(await buttons.first().innerText(),/今天.*3月1日[\s\S]*4 进行中.*6 需处理/);
    assert.match(await buttons.nth(1).innerText(),/昨天.*2月28日[\s\S]*2 项/);
    assert.doesNotMatch(await buttons.nth(2).innerText(),/需处理/);
    assert.match(await buttons.last().innerText(),/未知日期/);
    assert.match(await p.locator('#dlDirHint').innerText(),/4 个进行中.*6 个需处理/);
    assert.equal(await box.locator('[data-row-key=short] .dlbadge').textContent(),'等待自动重试');
    await p.locator('#downloadsModal [data-filter=待处理]').click();
    assert.equal(await box.locator('[data-row-key=paused]').count(),0);
    assert.equal(await box.locator('[data-row-key=short]').count(),0);
    assert.match(await box.locator('[data-row-key=space] .dlbadge').textContent(),/空间不足/);
    await p.locator('#downloadsModal [data-filter=已完成]').click();
    assert.equal(await box.locator('[data-row-key=partialRetry]').count(),0,'部分下载成功但仍在重试，不能列为已完成');
    await p.locator('#downloadsModal [data-filter=全部]').click();
    assert.match(await box.locator('[data-row-key="finished"] .dlmeta').innerText(),/23:39/);
    const size=async id=>(await box.locator('[data-row-key="'+id+'"] .dlmeta').innerText()).replaceAll('\u00a0',' ');
    assert.match(await size('running'),/266\/300 集 · 2\.53 GB/);
    assert.match(await size('finished'),/212\/212 集 · 1\.31 GB/);
    assert.match(await size('fixed'),/替换片源 · 2\/2 集 · 11\.8 MB/);
    assert.match(await size('metadata'),/长视频 10\.0 MB/);
    assert.doesNotMatch(await size('metadata'),/9\.0 MB/);
    assert.doesNotMatch(await size('queued'),/0 B/);
    await box.getByText('查看原任务',{exact:true}).click();
    const original=groups.nth(1).locator('[data-row-key="original"]');
    await original.waitFor();
    const img=await original.locator('img').elementHandle();
    assert.deepEqual(await expanded(),[true,true,false,false]);
    tasks[1].progress={total:300,done:300,percent:100,bytes:3221225472};
    tasks[1].status='done';tasks[1].updatedAt=now;revision='second';
    await tick(2000);
    await today.locator('[data-row-key="running"] .dlbadge.done').waitFor();
    assert.match(await size('running'),/300\/300 集 · 3\.00 GB/);
    assert.deepEqual(await expanded(),[true,true,false,false]);
    assert.equal(await original.locator('img').evaluate((el,prev)=>el===prev,img),true);
    assert.match(await buttons.first().innerText(),/3 进行中/);
    await original.getByRole('dialog').getByRole('button',{name:'关闭'}).click();
    await p.locator('#dlDirHint .dl-expand').click();
    assert.deepEqual(await expanded(),[true,true,true,true]);
    assert.equal(await groups.nth(2).locator('.dlbadge').innerText(),'已补齐');
    await p.locator('#btnDlClose').click();
    await open();
    assert.deepEqual(await expanded(),[true,false,false,false]);
    await buttons.last().click();
    await tick(2000);
    assert.deepEqual(await expanded(),[true,false,false,true]);
    assert.equal(reads.at(-1).get('since'),revision);
    await tick(30*60*1000);
    await p.waitForFunction(()=>document.querySelector('#dlList .dl-date').textContent.includes('3月2日'));
    assert.equal(reads.at(-1).get('since'),null);
    assert.deepEqual(await expanded(),[true,false,false,false,false]);
    assert.deepEqual(await ids(today),current.filter(x=>x!=='running').sort());
    await buttons.nth(1).click();
    assert.deepEqual(await ids(groups.nth(1)),['finished','fixed','retry','running']);
    assert.deepEqual(errors,[]);
    console.log('PASS',width,'处理时间归档、旧活动和待处理置于今天、展开保留、跨午夜');
    await p.close();
  }
}finally{await browser.close();}
