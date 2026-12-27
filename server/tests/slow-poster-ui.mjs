// node server/tests/slow-poster-ui.mjs。两个回环 HTTP/1.1 站点，不拦截请求，以真实浏览器连接池验收。
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {readFile} from 'node:fs/promises';
import {setTimeout as sleep} from 'node:timers/promises';
import {chromium} from 'playwright-core';

const sources=['hongguo','huangguo','huangtao','huangju'].map(id=>({id,name:id}));
const gif=Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==','base64');
const held=new Set(), errors=[], saves=[], cdnRequests=[], covers=[];
let holdImages=true, peak=0, gate;
const serve=async s=>{
  await new Promise(resolve=>s.listen(0,'127.0.0.1',resolve));
  return 'http://127.0.0.1:'+s.address().port;
};
const cdn=createServer((req,res)=>{
  cdnRequests.push(req.url);
  if(req.headers.authorization||req.headers.cookie||req.headers.referer)errors.push('直连不应携带站点鉴权或来源页');
  res.writeHead(404);res.end();
});
const app=createServer(async(req,res)=>{
  const {pathname:path,searchParams:q}=new URL(req.url,'http://localhost');
  const json=d=>{res.setHeader('content-type','application/json');res.end(JSON.stringify(d));};
  if(path==='/api/sources/active'){
    let body='';
    for await(const buf of req)body+=buf;
    const {id}=JSON.parse(body);
    saves.push(id);
    if(gate)await gate.promise;
    return json({sources,active:id});
  }
  if(path==='/api/offline'){
    return json({items:Array.from({length:28},(_,i)=>({
      source:'hongguo',seriesId:String(i+1),season:1,title:'本地样本'+i,cover:'/api/offline/poster/dl-local-'+i,
      episodes:[{id:'e'+i,name:'第 1 集',number:1,status:'ready',file:'a.mp4'}]
    })),canManage:true});
  }
  if(path==='/api/downloads')return json({tasks:[]});
  if(path==='/api/subscriptions')return json({scope:'site',writable:true,items:[]});
  if(path==='/api/cover'||path==='/api/media'||path.startsWith('/api/offline/poster/')){
    if(req.httpVersion!=='1.1'||q.get('at')!=='test-only')errors.push('图片鉴权或 HTTP 版本错误');
    if(path==='/api/media'&&(q.get('poster')!=='1'||!q.get('u').startsWith(external)))errors.push('代理参数错误');
    covers.push(req.url);
    const reply=()=>{
      res.writeHead(200,{'cache-control':'private, max-age=1800','content-type':'image/gif'});
      res.end(gif);
    };
    if(!holdImages)return reply();
    held.add(reply);peak=Math.max(peak,held.size);
    res.once('close',()=>held.delete(reply));
    return;
  }
  if(path==='/api/home'){
    const source=q.get('source');
    const items=Array.from({length:30},(_,i)=>({
      source,id:String(i+1),title:'图像测试 '+i,desc:'简介',cover:source==='hongguo'?'/icons/mark.svg':
        source==='huangju'?external+'/'+i+'.jpg':'/api/cover?source='+source+'&id='+(i+1)
    }));
    return json({items,classes:[]});
  }
  if(path==='/api/sources')return json({sources,active:'hongguo'});
  if(path==='/health')return json({ok:true,managementEnabled:true});
  if(path.startsWith('/api/'))return json({});
  const file=path==='/'?'/index.html':path;
  if(!/^\/(?:[\w-]+\/)?[\w.-]+\.(html|js|css|svg|webp|png)$/.test(file)){res.writeHead(404);res.end();return;}
  try{
    const data=await readFile(new URL('../../web'+file,import.meta.url));
    res.setHeader('content-type',({html:'text/html',js:'application/javascript',css:'text/css',svg:'image/svg+xml'})[file.split('.').at(-1)]||'application/octet-stream');
    res.end(data);
  }catch{res.writeHead(404);res.end();}
});
async function until(condition,why){
  for(let i=0;i<100&&!condition();i++)await sleep(20);
  assert(condition(),why);
}
const browser=await chromium.launch(process.env.CHROME_PATH?{executablePath:process.env.CHROME_PATH}:{channel:'chrome'});
const root=await serve(app),external=(await serve(cdn)).replace('127.0.0.1','localhost');
try{
  for(const id of ['huangtao','huangguo','huangju']){
    const p=await browser.newPage({serviceWorkers:'block',viewport:{width:390,height:844},isMobile:true,hasTouch:true});
    p.on('pageerror',e=>errors.push(e.message));
    p.setDefaultTimeout(2500);
    await p.addInitScript(()=>{
      localStorage.setItem('hg_adult_enabled_v1','1');
      localStorage.setItem('hg_token','test-only');
    });
    const choose=async source=>{
      await p.tap('#btnMenuSource');
      await p.tap('#sourceChoices [data-source='+source+']');
      await p.waitForSelector('#grid .card[data-source='+source+']');
      assert.equal(await p.locator('#btnMenuSource').getAttribute('aria-expanded'),'false');
    };
    const start=saves.length;
    peak=0;covers.length=0;holdImages=true;
    await p.goto(root+'/?debug=1&source='+id,{waitUntil:'domcontentloaded'});
    await until(()=>held.size===3,'应按并发限制开始海报请求');
    await sleep(120);
    assert.equal(peak,3);
    assert.equal(new Set(covers).size,covers.length,'精选和背景不重复取图');
    assert.match(await p.locator('#hhImg').getAttribute('src'),/^data:image/);
    assert(!await p.locator('#hhBg').evaluate(n=>n.style.backgroundImage.includes('/api/')),'背景不能跳过队列');
    gate=Promise.withResolvers();
    await choose('hongguo');
    await until(()=>saves.length===start+1&&held.size===0,'切源不等待海报，离开后旧请求释放');
    await choose(id);
    await until(()=>held.size===3,'重新进入能继续加载');
    assert.equal(saves.length,start+1,'来源保存应串行');
    gate.resolve();gate=null;
    await until(()=>saves.length===start+2,'最新选择已保存');
    assert.deepEqual(saves.slice(start),['hongguo',id]);
    // 临时移除整个列表后重新挂入，避免观察器泄漏、海报永久卡在占位状态。
    await p.evaluate(()=>{
      window.saved=document.querySelector('#content');
      saved.remove();
    });
    await until(()=>!held.size,'移除节点应释放请求');
    holdImages=false;
    // 2.0 的精选切换区只有圆点，隐藏的缩略图不能占用连接。
    await p.setViewportSize({width:1440,height:900});
    await p.evaluate(()=>document.querySelector('#main').append(saved));
    await p.waitForFunction(()=>document.querySelector('#hhImg').naturalWidth===1&&
      document.querySelector('#hhBg').style.backgroundImage.includes('/api/')&&document.querySelector('#grid .poster').naturalWidth===1);
    assert.equal(await p.locator('#currentSource').textContent(),id);
    assert.equal(peak,3);
    if(id==='huangju'){
      gate=Promise.withResolvers();
      await choose('hongguo');
      await until(()=>saves.length===start+3,'来源保存请求已发出');
      await choose('huangtao');
      await p.evaluate(()=>localStorage.setItem('hg_adult_enabled_v1','0'));
      const done=p.waitForResponse(r=>r.url().endsWith('/api/sources/active'));
      gate.resolve();gate=null;await done;
      await p.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
      assert.equal(saves.length,start+3,'显示权限关闭后不能补发队列中的受限来源选择');
    }
    await p.close();
    console.log('PASS',id,'慢图并发、切换与持久化顺序、移除重挂、主图和片单');
  }
  // 即使本地图片服务完全挂起，切换管理页仍必须能够加载数据。
  const local=await browser.newPage({serviceWorkers:'block',viewport:{width:390,height:844}});
  await local.addInitScript(()=>localStorage.setItem('hg_token','test-only'));
  local.setDefaultTimeout(3500);holdImages=true;peak=0;
  await local.goto(root+'/#offline',{waitUntil:'domcontentloaded'});
  await until(()=>held.size===3,'本地海报也应预留连接');
  assert.equal(peak,3);
  const subs=local.waitForResponse(r=>new URL(r.url()).pathname==='/api/subscriptions');
  await local.click('#navSubs');
  await subs;
  await until(()=>!held.size,'离开本地观看应释放旧图请求');
  await local.click('#navTasks');
  await local.waitForSelector('#navTasks[aria-current=page]');
  await local.click('#btnHome');
  await local.waitForSelector('#grid .card[data-source=hongguo]');
  await local.close();
  console.log('PASS 本地海报挂起时切换订阅、下载与首页');
  assert(cdnRequests.length&&cdnRequests.every(url=>!url.includes('test-only')),'不向第三方发送站点口令');
  assert.deepEqual(errors,[]);
}finally{
  gate?.resolve();
  await browser.close();
  for(const server of [app,cdn]){server.closeAllConnections();server.close();}
}
