// node server/tests/local-subscriptions-ui.mjs。真实删除仅作用于本测试生成的临时文件。
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {chromium} from 'playwright-core';
import {openDb} from '../db.mjs';
import {createDownloads} from '../downloads.mjs';
import {createOffline} from '../offline.mjs';
import {createServer} from '../http.mjs';

const dataDir=await fs.mkdtemp(path.join(tmpdir(),'aikan-manage-'));
const db=openDb(dataDir),source='hongguo',state=path.join(dataDir,'downloads');
let offline,server,browser;
try{
  const tasks=[];
  for(const n of [1,2,3]){
    const seriesId=String(n),root=path.join(dataDir,'shorts'),seriesDir=path.join(root,'演练'),dir=path.join(seriesDir,'Season 0'+n);
    await fs.mkdir(dir,{recursive:true});
    const make=async file=>{
      const disk=path.join(dir,file);
      await fs.writeFile(disk,file);
      const st=await fs.stat(disk);
      return {status:'done',file,bytes:st.size,modified:st.mtimeMs};
    };
    const episodes=[];
    for(let i=1;i<=2;i++)episodes.push({epId:n+'-'+i,number:i,index:i-1,name:'第 '+i+' 集',...await make(i+'.mp4')});
    tasks.push({source,id:'dl-test'+n+'-abcdef',title:'本地管理演练 第 '+n+' 季',seriesId,dir,createdAt:n,status:'done',
      library:{root,seriesDir,seriesName:'本地管理演练',groupId:'show',season:n},episodes,merged:await make('full.mp4')});
  }
  await fs.mkdir(state);
  await fs.writeFile(path.join(state,'tasks.json'),JSON.stringify({version:1,tasks}));
  const downloads=createDownloads({dataDir,log(){}});
  await downloads.ready;
  const opts={db,dataDir,downloads,canManage:true,catalog:{},provider:{}};
  offline=createOffline(opts);
  const sources={activeId:source,list:()=>({active:source,sources:[{id:source,name:'红果短剧'}]})};
  server=createServer({...opts,offline,sources,token:'test-only',version:'test',webDir:fileURLToPath(new URL('../../web/',import.meta.url))});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const base='http://127.0.0.1:'+server.address().port;
  browser=await chromium.launch(process.env.CHROME_PATH?{executablePath:process.env.CHROME_PATH}:{channel:'chrome'});
  const p=await browser.newPage({viewport:{width:1024,height:650},isMobile:true,hasTouch:true,serviceWorkers:'block'});
  p.setDefaultTimeout(6000);
  let items=[],deletes=0;
  const errors=[],requests=[];
  p.on('pageerror',err=>errors.push(err.message));
  await p.route('**/*',async r=>{
    const req=r.request(),u=new URL(req.url());
    if(u.origin!==base)return r.abort();
    if(u.pathname==='/api/subscriptions'){
      if(req.method()==='POST')items=[{...req.postDataJSON(),seasonSupported:true,title:'本地管理演练'}];
      if(req.method()==='DELETE'){
        assert.equal(u.searchParams.get('id'),items[0].id);deletes++;items=[];
      }
      return r.fulfill({json:{items,scope:'site',writable:true,item:items[0]}});
    }
    if(u.pathname==='/api/detail')return r.fulfill({json:{source,id:u.searchParams.get('id'),seasons:[]}});
    if(u.pathname==='/api/offline/redownload'){
      requests.push(req.postDataJSON());return r.fulfill({json:{ok:true,message:'已加入任务'}});
    }
    return r.continue();
  });
  const btn=name=>p.getByRole('button',{name,exact:true});
  const sub=p.locator('.of-subscription');
  const go=()=>p.goto(base+'/?token=test-only#offline/detail?source=hongguo&seriesId=1&tab=info');
  const subscribe=async()=>{
    await btn('订阅本季').tap();await p.tap('#subSave');
    await btn('已订阅').waitFor();assert.equal(items[0].id,'1');
  };
  const cancel=async()=>{
    await sub.tap();
    p.once('dialog',d=>d.accept());
    await p.tap('#subRemove');
    await p.locator('#subDeleteFiles').waitFor();
    assert.equal(await p.evaluate(()=>document.activeElement.id),'subKeepFiles');
  };
  await go();
  await subscribe();
  await cancel();await p.tap('#subKeepFiles');
  assert.equal(deletes,1);
  assert.equal((await fs.readdir(tasks[0].dir)).filter(f=>f.endsWith('.mp4')).length,3);
  console.log('PASS 新增、取消、默认保留、不误删');
  await subscribe();
  await cancel();await p.tap('#subDeleteFiles');
  await p.locator('.of-online').first().waitFor();
  assert.equal((await fs.readdir(tasks[0].dir)).filter(f=>f.endsWith('.mp4')).length,0);
  assert.equal(await p.locator('.of-online').count(),2);
  await btn('选择分集').tap();await p.locator('.of-online').first().tap();
  await btn('下载所选 1 集').tap();await btn('确认下载 1 集').tap();
  await p.locator('.of-dialog').waitFor({state:'hidden'});
  await btn('补齐本季').tap();await btn('确认下载 2 集').tap();
  await p.locator('.of-dialog').waitFor({state:'hidden'});
  assert.deepEqual(requests.map(x=>x.ids),[['1-1'],['1-1','1-2']]);
  console.log('PASS 取消后再确认删除本季，单集和整季可手动补回');
  await subscribe(); // 整剧清空时故意保留第一季的有效订阅。
  await btn('第 2 季').tap();
  await btn('选择分集').tap();
  await p.locator('.of-episodes button').first().tap();
  await btn('删除所选 1 集').tap();await btn('确认删除 1 集').tap();
  await p.locator('.of-online').waitFor();
  assert.deepEqual((await fs.readdir(tasks[1].dir)).filter(f=>f.endsWith('.mp4')).sort(),['2.mp4','full.mp4']);
  await btn('文件管理').tap();
  await btn('删除本季').tap();await btn('确认删除 1 集、1 个合并长视频').waitFor();
  await btn('取消').tap();
  await btn('删除整部').tap();await btn('确认删除 3 集、2 个合并长视频').tap();
  await p.locator('.of-dialog').waitFor({state:'hidden'});
  for(const t of tasks)assert.equal((await fs.readdir(t.dir)).filter(f=>f.endsWith('.mp4')).length,0);
  const empty=async()=>{
    await p.locator('.of-grid .of-empty').waitFor();
    assert.equal(await p.locator('.of-grid article,.of-detail').count(),0);
    assert.equal(new URL(p.url()).hash,'#offline');
  };
  await empty();
  assert.equal(items[0].id,'1');
  assert.equal(items[0].enabled,true);
  assert.equal(deletes,2);
  await p.reload();await empty();
  await go();await empty(); // 旧详情链接也不能重新显示已删空的剧。
  items=[];
  await p.reload();await empty();
  assert.deepEqual(errors,[]);
  console.log('PASS 仍有订阅时删完整剧立即移出，刷新、旧链接和无订阅时均不再展示');
}finally{
  await browser?.close();server?.closeAllConnections();server?.close();offline?.stop();db.close();
  await fs.rm(dataDir,{recursive:true,force:true});
}
