// 真实下载 API、真实弹窗，模拟媒体源保持当前任务运行，不请求外部网络。
import assert from 'node:assert/strict';
import {chromium} from 'playwright-core';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createDownloads} from '../downloads.mjs';
import {createServer} from '../http.mjs';

const browser=await chromium.launch({channel:'chrome',headless:true});
async function test(width){
  const dataDir=await mkdtemp(path.join(tmpdir(),'aikan-queue-ui-'));
  const webDir=fileURLToPath(new URL('../../web/',import.meta.url));
  const catalog={async detail(source,id){
    return {source,id,builtin:true,title:'本地下载任务 '+id,episodes:[{id,name:'第1集'}]};
  }};
  const provider={stream:()=>new Promise(()=>{})};
  const downloads=createDownloads({dataDir,catalog,provider,log(){}});
  const server=createServer({provider,catalog,downloads,sources:{},token:'demo',webDir});
  const page=await browser.newPage({viewport:{width,height:780},serviceWorkers:'block'});
  page.setDefaultTimeout(4000);
  const errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  try{
    await new Promise(r=>server.listen(0,'127.0.0.1',r));
    const site='http://127.0.0.1:'+server.address().port;
    const ids=[];
    for (const id of ['甲','乙','丙','丁']) ids.push((await downloads.create({source:'local',id})).id);
    await page.addInitScript(()=>localStorage.setItem('hg_token','demo'));
    await page.route('**/*',route=>{
      const {origin,pathname}=new URL(route.request().url());
      if(origin!==site)return route.abort();
      if(pathname.startsWith('/api/')&&!pathname.startsWith('/api/downloads')){
        const json=pathname==='/api/sources'?{active:'hongguo',sources:[{id:'hongguo',name:'红果短剧'}]}:{items:[],classes:[]};
        return route.fulfill({json});
      }
      if(pathname==='/health')return route.fulfill({json:{ok:true,tokenRequired:true}});
      return route.continue();
    });
    await page.goto(site+'/?at=demo');
    await page.click('#btnMenuHistory');
    await page.click('#btnDownloads');
    const list=page.locator('#dlList'),row=n=>list.locator('[data-row-key="'+ids[n]+'"]');
    const order=async ns=>{
      await page.waitForFunction(expected=>JSON.stringify([...document.querySelectorAll('#dlList .dlrow .dlbadge.queued')].map(e=>e.closest('.dlrow').dataset.rowKey))===JSON.stringify(expected),ns.map(n=>ids[n]));
      assert.ok(await list.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
    };
    await order([1,2,3]);
    if (width>700) {
      const starts=await list.locator('.am-indicator').evaluateAll(rows=>rows.map(r=>r.getBoundingClientRect().left));
      assert.equal(new Set(starts).size,1,'下载和排队状态列对齐');
    }
    const sort=row(3).getByRole('button',{name:'调整下载顺序'});
    const popup=row(3).getByRole('dialog');
    const position=popup.getByLabel('排队位置');
    const save=popup.getByText('确认调整');
    const find=page.getByPlaceholder('搜索任务');
    await find.fill('丁');
    await sort.click();
    assert.equal(await position.locator('option').count(),3);
    assert.equal(await position.inputValue(),ids[3]);
    assert.ok(await save.isDisabled());
    assert.ok(await popup.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
    await popup.getByText('移到最前').click();
    await find.fill(''); await order([3,1,2]);
    await sort.click();
    assert.ok(await popup.getByText('移到最前').isDisabled());
    await position.selectOption(ids[1]); await save.click(); await order([1,3,2]);
    await sort.click();
    await position.selectOption(ids[2]); await save.click(); await order([1,2,3]);
    await sort.click();
    // 其他设备移动队列后，不能继续提交原选择。
    await position.selectOption(ids[1]);
    await downloads.move(ids[1],{direction:'down'});
    await popup.getByText(/队列已变化/).waitFor();
    assert.equal(await position.inputValue(),ids[3]);
    assert.ok(await save.isDisabled());
    await page.goBack();
    await popup.waitFor({state:'hidden'});
    await list.waitFor();
    await order([2,1,3]);
    const act=(n,name)=>row(n).getByRole('button',{name,exact:true}).click();
    await act(1,'暂停'); await order([2,3]);
    await act(1,'继续'); await order([2,3,1]);
    await act(0,'暂停');await order([3,1]);
    assert.equal(downloads.get(ids[2]).status,'running');
    assert.equal(await row(0).locator('.dlacts .danger').count(),0);
    await row(0).locator('.dl-more').click();
    page.once('dialog',d=>d.dismiss());
    await act(0,'取消下载');
    assert.equal(downloads.get(ids[0]).status,'paused');
    page.once('dialog',d=>d.accept());
    await act(0,'取消下载');
    await row(0).locator('.dlbadge.canceled').waitFor();
    assert.equal(downloads.get(ids[0]).status,'canceled');
    assert.deepEqual(errors,[]);
    console.log(width,'queue controls OK');
  }finally{
    await page.close();
    for(const t of downloads.list().tasks)await downloads.cancel(t.id);
    await new Promise(r=>server.close(r));
    await rm(dataDir,{recursive:true,force:true,maxRetries:3});
  }
}
try{for(const width of [390,320,768,1024,1120])await test(width);}finally{await browser.close();}
