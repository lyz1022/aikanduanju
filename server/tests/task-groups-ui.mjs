// node server/tests/task-groups-ui.mjs · 隔离任务索引和真实路由，浏览器不访问外站。
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {chromium,webkit} from 'playwright-core';
import {fixture,task,episode} from './task-fixture.mjs';

const engine=process.env.BROWSER==='webkit'?webkit:chromium;
const browser=await engine.launch(engine===webkit?{}:{channel:'chrome'});
const web=fileURLToPath(new URL('../../web/',import.meta.url));
try {
  for(const width of [360,390,768,1024,1440]) {
    const page=await browser.newPage({viewport:{width,height:820},serviceWorkers:'block'});
    const cleanup=[];
    try {
      const posts=[],errors=[],reads=[];
      page.on('pageerror',e=>errors.push(e.message));
      page.setDefaultTimeout(5000);
      const now=Date.now(),recent={createdAt:now,updatedAt:now};
      const first=task(1,[episode(3,'failed'),episode(1)],{...recent,createdAt:now-300});
      const additional=task(2,[episode(3)],{...recent,createdAt:now-200});
      const partial=task(3,[{...episode(25,'failed'),error:'未能核实分集视频轨，请稍后重试'}],{...recent,createdAt:now-100});
      const other=task(4,[{...episode(28,'failed'),error:'ECONNRESET https://private/token=secret'}],recent);
      const series={seriesId:'merge-error',title:'合并异常样本',dir:'other'};
      const merged=task(5,[episode(5)],{...series,merge:true,merged:{status:'failed',error:'合并未通过校验'}});
      const more=task(6,[episode(6)],series);
      const unfinished=['interrupted','canceled'].map((status,i)=>task(i+7,[episode(0),episode(1,'failed'),episode(2,'pending')],
        {...recent,seriesId:status,title:'混合任务'+i,dir:status,status,subscription:false}));
      const finalizer=task(9,[episode(0)],{...recent,seriesId:'finish',title:'收尾异常样本',dir:'finish',
        status:'failed',subscription:false,error:'档案异常 /Users/private/token.txt'});
      const archive={seriesId:'long',title:'长季样本',dir:'long',...recent};
      const broken=task(10,Array.from({length:300},(_,i)=>({...episode(i,'failed'),error:'未能核实分集视频轨，请稍后重试'})),archive);
      const metadata=task(11,[episode(400)],{...archive,mediaStatus:{state:'failed',missing:['分季 NFO']}});
      const rated={...recent,seriesId:'restricted',title:'分级样本',dir:'restricted'};
      const limited=task(12,[episode(0)],{...rated,libraryData:{adult:true}});
      const follow=task(13,[episode(1)],rated);
      const single=task(14,[episode(2)],{...recent,seriesId:'single',title:'独立样本',dir:'single'});
      const {dir,base,downloads}=await fixture({after:fn=>cleanup.push(fn)},
        [first,additional,partial,other,merged,more,...unfinished,finalizer,broken,metadata,limited,follow,single]);
      await fs.writeFile(dir+'/4.mp4','abc');
      await page.addInitScript(()=>localStorage.setItem('hg_token','test'));
      await page.route('**/*',route=>{
        const req=route.request(),u=new URL(req.url()),p=u.pathname;
        if(u.origin!==base)return route.abort();
        if(p.startsWith('/api/downloads')){
          if(req.method()==='POST')posts.push([p,req.postDataJSON()]);
          else reads.push(u);
          return route.continue();
        }
        if(p.startsWith('/api/')||p==='/health')return route.fulfill({json:({
          '/health':{ok:true,tokenRequired:true,managementEnabled:true},
          '/api/sources':{active:'hongguo',sources:[{id:'hongguo',name:'红果短剧'}]},
          '/api/home':{items:[],classes:[]},
          '/api/offline':{items:[{...first,season:7,groupId:'verified',cover:'',total:2,episodes:[
            {status:'ready',number:4,id:'unique-3',index:3,file:'/local/test'}]}],storage:{},canManage:true}
        })[p]||{}});
        return route.fulfill({path:web+(p==='/'?'index.html':p.slice(1))});
      });
      await page.goto(base);
      await page.waitForSelector('#btnHome[aria-current=page]',{state:'attached'});
      await page.locator('#navTasks').dispatchEvent('click');
      const list=page.locator('#dlList'),row=list.locator('.dlrow').filter({hasText:'同名剧'});
      await row.first().waitFor();
      assert.equal(await row.count(),1);
      for(const [i,task] of unfinished.entries()){
        const mixed=list.locator('[data-row-key="'+task.id+'"]');
        assert.equal(await mixed.locator('.dlbadge').innerText(),i?'已取消':'已中断');
        await mixed.getByRole('button',{name:'重试整个任务',exact:true}).waitFor();
        assert.equal(await mixed.getByRole('button',{name:'重试失败集'}).count(),0);
      }
      const finishRow=list.locator('[data-row-key="'+finalizer.id+'"]');
      assert.match(await finishRow.locator('.dlbadge').innerText(),/收尾失败/);
      assert.equal(await finishRow.getByRole('button',{name:/重试/}).count(),0);
      await finishRow.getByRole('button',{name:'文件管理'}).waitFor();
      const mergeRow=list.locator('.dlrow').filter({hasText:'合并异常样本'});
      assert.equal(await mergeRow.count(),1);
      assert.match(await mergeRow.locator('.dlmeta').innerText(),/2\/2 集/);
      assert.equal(await mergeRow.locator('.dlbadge').innerText(),'分集已完成 · 合并失败');
      await mergeRow.getByRole('button',{name:'文件管理'}).waitFor();
      await page.locator('#downloadsModal [data-filter=已完成]').click();
      assert.equal(await mergeRow.count(),0,'合并失败不能出现在已完成');
      await page.locator('#downloadsModal [data-filter=全部]').click();
      assert.match(await row.locator('.dlmeta').innerText(),/2\/4 集.*已补 1 集.*失败 2 集/);
      assert.equal(await list.getByRole('button',{name:/播放/}).count(),0);
      assert.equal(reads.filter(u=>u.pathname.endsWith('/timeline')).length,0);
      assert.equal(await list.getByText('分级样本').count(),0);
      const completed=list.locator('[data-row-key="'+single.id+'"]');
      assert.equal(await completed.count(),1);
      assert.equal(await completed.locator('.dl-timeline').count(),0);
      assert.equal(await finishRow.locator('.dl-timeline').count(),0);
      for(const task of unfinished)assert.equal(await list.locator('[data-row-key="'+task.id+'"] .dl-timeline').count(),0);
      const history=row.locator('.dl-timeline');
      const open=history.locator(':scope > summary');
      assert.equal(await open.innerText(),'历史任务 · 4 条');
      await open.click();
      await history.getByText(/首次下载/).first().waitFor();
      const lines=history.locator('li');
      assert.equal(await lines.count(),4);
      assert.deepEqual(await lines.evaluateAll(rows=>rows.map(r=>r.dataset.taskId)),[other.id,partial.id,additional.id,first.id]);
      assert.equal(await lines.locator('time').count(),4);
      assert.doesNotMatch(await history.innerText(),/dl-test-|时间线|任务结束/);
      assert.match(await lines.last().innerText(),/已补回/);
      assert.match(await lines.last().innerText(),/完成 1 集/);
      await lines.last().locator('summary').click();
      const log=await history.textContent();
      assert.match(log,/时间未知/);
      assert.match(log,/第 4 集.*失败/);
      assert.match(log,/补集/);
      assert.match(log,/补回/);
      assert.doesNotMatch(log,/https?:|token|private|\/Users|\.mp4|task-events-/);
      for(const t of [first,additional,partial,other])assert.ok(log.includes(t.id));
      assert.equal(reads.filter(u=>u.pathname.endsWith('/timeline')).length,1);
      await lines.last().locator('summary').click();
      await open.click();await open.click();
      await history.getByText(/首次下载/).first().waitFor();
      assert.equal(reads.filter(u=>u.pathname.endsWith('/timeline')).length,1);
      assert.equal(reads.filter(u=>u.pathname.endsWith('/timeline'))[0].searchParams.get('adult'),'0');
      assert.equal(await list.evaluate(el=>el.scrollWidth<=el.clientWidth+1),true);
      assert.equal(await row.getByRole('button',{name:'重试失败集'}).count(),0,'不能对多个子任务批量重试');
      if(process.env.TASK_EVIDENCE_DIR)await page.screenshot({path:process.env.TASK_EVIDENCE_DIR+'/r24-tasks-'+engine.name()+'-'+width+'.png'});
      const large=list.locator('.dlrow').filter({hasText:'长季样本'}).locator('.dl-timeline');
      const longRow=list.locator('[data-row-key="'+broken.id+'"]');
      assert.match(await longRow.locator('.dlmeta').innerText(),/视频轨校验未通过/);
      assert.equal(await longRow.locator('.retry-cause').count(),1);
      assert.match(await longRow.locator('.retry-cause').textContent(),/反馈剧名和集号/);
      await large.locator(':scope > summary').click();
      await large.getByText('资料待补',{exact:true}).waitFor();
      assert.equal(await large.locator('li').count(),2);
      assert.equal(await large.getByRole('button',{name:'查看失败集'}).count(),1);
      assert.equal(await large.getByRole('button',{name:'查看资料'}).count(),1);
      assert.match(await large.innerText(),/失败 300 集/);
      assert.equal(await large.locator('li').last().locator('summary').evaluate(s=>s.getBoundingClientRect().height>=44),true);
      assert.equal(await list.evaluate(el=>el.scrollWidth<=el.clientWidth+1),true);
      await large.locator(':scope > summary').click();
      const event=history.locator('li[data-task-id="'+partial.id+'"]');
      await event.getByRole('button',{name:'查看失败集'}).click();
      const dialog=row.getByRole('dialog');
      assert.equal(await dialog.locator('.retry-item:focus').getAttribute('data-task-id'),partial.id);
      assert.equal(await dialog.locator('.retry-item:focus').getAttribute('data-index'),'25');
      assert.match(await row.locator('.dlmeta').innerText(),/2 种失败原因/);
      assert.match(await dialog.locator('.retry-item:focus').innerText(),/视频轨校验未通过[\s\S]*画质或时长/);
      assert.match(await dialog.locator('.retry-item[data-index="28"]').innerText(),/网络连接失败[\s\S]*网络和域名解析/);
      assert(await dialog.evaluate(el=>el.scrollWidth<=el.clientWidth+1),'窄屏失败详情不横向溢出');
      assert.doesNotMatch(await dialog.innerHTML(),/https?:|token=|private|\/Users|\.mp4|task-events-/);
      assert.doesNotMatch(await list.textContent(),/https?:|token=|private|\/Users|\.mp4|task-events-/);
      if(process.env.TASK_EVIDENCE_DIR)await page.screenshot({path:process.env.TASK_EVIDENCE_DIR+'/r24-tasks-failure-'+engine.name()+'-'+width+'.png'});
      await dialog.getByRole('button',{name:'重试第 26 集'}).click();
      await row.getByRole('button',{name:'暂停',exact:true}).waitFor();
      assert.equal(downloads.get(partial.id).status,'queued');
      assert.equal(downloads.get(other.id).status,'failed');
      await row.getByRole('button',{name:'暂停',exact:true}).click();
      await row.getByRole('button',{name:'继续',exact:true}).click();
      await row.getByRole('button',{name:'暂停',exact:true}).waitFor();
      await row.locator('.dl-more').click();
      page.once('dialog',d=>d.accept());
      await dialog.getByRole('button',{name:'取消下载'}).click();
      await page.waitForFunction(()=>!document.querySelector('#dlList .dlbadge.queued'));
      assert.deepEqual(posts,[
        ['/api/downloads/'+partial.id+'/retry',{index:25}],['/api/downloads/'+partial.id+'/pause',{}],
        ['/api/downloads/'+partial.id+'/resume',{}],['/api/downloads/'+partial.id+'/cancel',{}]]);
      await row.locator('.histtitle').click();
      const detail=page.locator('#offlinePage section.of-detail');
      await detail.waitFor();
      assert.match(await detail.locator('.of-media').innerText(),/第 7 季/);
      assert.deepEqual(errors,[]);
      console.log('PASS',engine.name(),width,'单任务隐藏、多次下载折叠、分级过滤、按需读取复用、300 集失败汇总、补回与资料状态、原始失败索引、弹窗脱敏、暂停继续取消、对应季详情');
    } finally {
      await page.close();
      for(const close of cleanup)await close();
    }
  }
}finally{await browser.close();}
