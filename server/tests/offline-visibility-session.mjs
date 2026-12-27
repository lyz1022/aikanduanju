// node server/tests/offline-visibility-session.mjs。加载真实页面，所有接口和播放片段均由测试提供。
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {existsSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {chromium} from 'playwright-core';

const base='http://localhost:18978';
const web=fileURLToPath(new URL('../../web/',import.meta.url));
const clip=execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','color=s=96x144:r=12:d=30',
  '-c:v','libx264','-pix_fmt','yuv420p','-movflags','frag_keyframe+empty_moov','-f','mp4','pipe:1']);
const season=(id,source,title,groupId=id,num=1)=>({
  source,seriesId:id,seriesName:title,title,groupId,season:num,total:2,ready:2,bytes:clip.length*2,
  finished:true,cover:'/api/offline/poster/dl-'+id+'?v=1',tags:[source==='hongguo'?'普通题材':'隐藏题材'],
  episodes:[1,2].map(number=>({id:id+'-'+number,number,index:number-1,name:'第 '+number+' 集',status:'ready',
    bytes:clip.length,file:'/api/downloads/dl-'+id+'/episodes/'+(number-1)}))
});
const rows=[season('101','hongguo','普通剧'),season('102','huangtao','私有样本'),
  {...season('103','hongguo','标记样本'),adult:true},season('104','huangguo','隐藏混合季','101',2)];
const browser=await chromium.launch(process.env.CHROME_BIN?{executablePath:process.env.CHROME_BIN}:{channel:'chrome'});
async function test(width){
  const mobile=width<600;
  const page=await browser.newPage({viewport:{width,height:850},isMobile:mobile,hasTouch:mobile,serviceWorkers:'block'});
  page.setDefaultTimeout(4000);
  const errors=[],writes=[],privateCovers=[];
  page.on('pageerror',e=>errors.push(e.message));
  await page.addInitScript(()=>{
    if(localStorage.getItem('hg_adult_enabled_v1')==null)localStorage.setItem('hg_adult_enabled_v1','1');
    window.leaks=[];
    // 即使旧内容在两个动画帧之间已被移除，也不能在隐藏时创建对应卡片。
    new MutationObserver(changes=>{
      if(!window.guard)return;
      for(const change of changes)for(const node of change.addedNodes){
        if(node.nodeType===1&&node.closest('#offlinePage')&&/私有样本|标记样本|隐藏混合季|隐藏题材/.test(node.textContent))leaks.push(node.className);
      }
    }).observe(document,{childList:true,subtree:true});
    window.guard=true;
  });
  await page.route('**/*',route=>{
    const req=route.request(),{origin,pathname,searchParams}=new URL(req.url());
    if(origin!==base)return route.abort();
    if(pathname.startsWith('/api/offline/poster/')){
      if(!pathname.endsWith('101'))privateCovers.push(pathname);
      return route.fulfill({contentType:'image/gif',body:Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==','base64')});
    }
    if(pathname.includes('/episodes/')){
      const range=/^bytes=(\d+)-(\d*)$/.exec(req.headers().range||'');
      const start=Number(range?.[1]||0),end=range?.[2]?Math.min(+range[2],clip.length-1):clip.length-1;
      const headers={'accept-ranges':'bytes'};
      if(range)headers['content-range']='bytes '+start+'-'+end+'/'+clip.length;
      return route.fulfill({status:range?206:200,contentType:'video/mp4',headers,body:clip.subarray(start,end+1)});
    }
    if(pathname.startsWith('/api/')||pathname==='/health'){
      if(req.method()!=='GET')writes.push(pathname);
      let items=rows;
      if(searchParams.get('view')==='season')items=rows.filter(r=>r.seriesId===searchParams.get('seriesId'));
      if(searchParams.get('view')==='shelf')items=rows.map(r=>({...r,episodes:r.episodes.map(e=>[e.id,e.number,e.name])}));
      const cards=[{source:searchParams.get('source')||'hongguo',id:'900',title:'在线样本'}];
      const json={
        '/health':{ok:true,managementEnabled:true,tokenRequired:false},
        '/api/sources':{active:'hongguo',sources:[{id:'hongguo',name:'红果短剧',builtin:true},{id:'hema',name:'河马剧场',builtin:true},
          {id:'huangtao',name:'黄桃短剧',builtin:true}]},
        '/api/home':{items:cards,classes:[]},'/api/recommend':{items:cards},'/api/for-you':{items:cards},
        '/api/offline':{items,shelf:searchParams.get('view')==='shelf',canManage:true,settings:{},storage:{}},
        '/api/offline/archive':{jobId:'job'},'/api/offline/job':{status:'done',report:{posters:1,poster:{state:'unchanged',message:'原图一致'}}},
        '/api/downloads':{tasks:[]},'/api/subscriptions':{items:[],scope:'site',writable:true}
      }[pathname]||{ok:true};
      return route.fulfill({json});
    }
    const file=web+(pathname==='/'?'index.html':pathname.slice(1));
    return existsSync(file)?route.fulfill({path:file}):route.abort();
  });
  const tap=async selector=>{
    const el=page.locator(selector).first();
    if(mobile)await el.tap();else await el.click();
  };
  const wait=selector=>page.locator(selector).first().waitFor();
  const button=name=>page.getByRole('button',{name,exact:true});
  const eye=page.locator('.of-visibility'),local=page.locator('#offlinePage');
  let baseline=0;
  async function hidden(name){
    await wait('.of-visibility');
    assert.equal(await eye.getAttribute('aria-pressed'),'true',name+' 后应默认隐藏');
    assert.equal(await local.locator('article').count(),1,name);
    assert.doesNotMatch(await local.textContent(),/私有样本|标记样本|隐藏混合季|隐藏题材/);
    assert.deepEqual(await page.evaluate(()=>window.leaks),[],name+' 不得闪现隐藏数据');
    assert.equal(privateCovers.length,baseline,name+' 不得加载隐藏海报');
    assert.equal(await page.evaluate(()=>localStorage.getItem('hg_adult_enabled_v1')),'1');
  }
  async function reveal(){
    await page.evaluate(()=>{window.guard=false;});
    await eye.click();
    await wait('.of-grid img[src*="/poster/dl-102"]');
    await page.waitForFunction(()=>[...document.querySelectorAll('.of-grid img')].every(img=>img.complete&&!img.hasAttribute('aria-busy')));
    assert.equal(await eye.getAttribute('aria-pressed'),'false');
    baseline=privateCovers.length;
  }
  async function guard(){
    await page.evaluate(()=>{window.guard=true;});
    baseline=privateCovers.length;
  }
  await page.goto(base+'/#offline');
  await hidden('首屏');
  await reveal();await guard();await tap('#btnHome');await wait('#btnHome.active');await tap('#btnOffline');
  await hidden('首页重新进入');
  await reveal();await guard();await tap('#btnOffline');await hidden('再次点击本地观看');
  await reveal();await guard();await tap('#btnRecommend');await wait('#btnRecommend.active');await page.goBack();
  await hidden('推荐返回');
  await reveal();await guard();await tap('#btnMenuSource');await tap('#sourceChoices [data-source="hema"]');
  await wait('#btnHome.active');await tap('#btnOffline');await hidden('切换数据源');
  for(const [name,open,modal,close] of [
    ['订阅', ['#navSubs'],'#subscriptionsModal','#subsClose'],
    ['下载', ['#navTasks'],'#downloadsModal',null],
    ['历史', ['#btnMenuHistory','#btnHistory'],'#histModal',null],
    ['个人设置',mobile?['#btnMobileMenu','[data-profile-action="btnSettings"]']:['#btnMenuAccount','#btnSettings'],'#settings','#btnSettingsBack'],
    ['数据源管理',['#btnMenuSource','#btnManage'],'#manageModal','#btnManageClose']
  ]){
    await reveal();await guard();
    for(const selector of open)await tap(selector);
    await wait(modal);
    if(close)await tap(close);else await page.goBack();
    await page.locator(modal).waitFor({state:'hidden'});
    await hidden(name);
  }
  await reveal();await page.reload();await hidden('整页刷新');
  await reveal();await local.locator('.of-name').filter({hasText:'私有样本'}).click();
  await wait('.of-episodes button');await button('文件管理').click();await button('补齐本季档案').click();
  await button('返回文件管理').click();await button('选集').click();await tap('.of-episodes button');
  await page.waitForFunction(()=>!document.querySelector('#video').paused);
  await page.goBack();await wait('.of-episodes button');await page.goBack();await wait('.of-visibility');
  assert.equal(await eye.getAttribute('aria-pressed'),'false','本地详情、补档和播放器返回仍属同一次浏览');
  assert.match(await local.innerText(),/私有样本/);
  await local.locator('.of-name').filter({hasText:'私有样本'}).click();await wait('.of-detail');
  await guard();await tap('#navTasks');await wait('#downloadsModal');await tap('#btnDlClose');
  await hidden('受限详情切出');
  await reveal();await local.locator('.of-name').filter({hasText:'普通剧'}).click();
  await button('第 2 季').waitFor();await guard();await tap('#navSubs');await wait('#subscriptionsModal');await tap('#subsClose');
  assert.equal(await button('第 2 季').count(),0,'混合剧详情不得残留受限季');
  await button('返回本地观看').click();await hidden('普通剧详情切出');
  await page.goto(base+'/#offline/detail?source=huangtao&seriesId=102');await page.reload();await hidden('直接恢复受限地址');
  assert.deepEqual(writes.filter(path=>path.startsWith('/api/offline/')),['/api/offline/archive']);
  for(const adult of [false,true]){
    await page.goto(base+'/?group-check='+Number(adult)+'#offline');await wait('.of-visibility');
    if(adult)await reveal();
    await local.locator('.of-name').filter({hasText:'普通剧'}).click();
    await wait('.of-episodes button');await button('文件管理').click();await button('设为保留').click();
    const post=page.waitForRequest(r=>r.url().endsWith('/api/offline/protect'));
    await page.locator('.of-dialog[open]').getByRole('button',{name:'确认',exact:true}).click();
    const body=(await post).postDataJSON();
    assert.equal(body.whole,true);
    assert.deepEqual(body.targets,rows.filter(s=>s.groupId==='101'&&(adult||s.source==='hongguo'))
      .map(({source,seriesId,season,groupId})=>({source,seriesId,season,groupId})));
    await page.locator('.of-dialog[open]').waitFor({state:'hidden'});
    await button('返回本地观看').waitFor();
  }
  assert.deepEqual(errors,[]);
  await page.close();
  console.log('本地观看临时显示、跨页恢复隐藏、内部返回、海报请求及混合来源保护范围检查通过',width);
}
try{for(const width of [1120,390])await test(width);}
finally{await browser.close();}
