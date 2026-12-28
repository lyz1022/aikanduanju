// node server/tests/offline-ui.mjs。只使用页面内存中的测试数据，拒绝所有站外请求。
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
const dir=fileURLToPath(new URL('../../web/',import.meta.url));
const inlineIcons=fs.readFileSync(dir+'index.html','utf8').match(/<svg id="ak-icons"[\s\S]*?<\/svg>/)[0];
const browser=await chromium.launch({executablePath:process.env.CHROME_BIN||[
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome','/usr/bin/chromium','/usr/bin/google-chrome'
].find(path=>fs.existsSync(path)),headless:true});
const server='http://localhost:18879';
async function test(width) {
  const page=await browser.newPage({viewport:{width,height:820},serviceWorkers:'block'});
  page.setDefaultTimeout(3500);
  const errors=[], posterRequests=[];
  page.on('pageerror',e=>errors.push(e.message));
  await page.route('**/*',route=>{
    const {origin,pathname}=new URL(route.request().url());
    if (origin!==server) return route.abort();
    if (pathname.startsWith('/poster/private-')) {
      posterRequests.push(pathname);
      return route.fulfill({contentType:'image/gif',body:Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==','base64')});
    }
    if (pathname==='/') {
      const css=['style','discovery','detail','subscriptions','offline'].map(name=>'<link rel="stylesheet" href="/'+name+'.css">').join('');
      return route.fulfill({contentType:'text/html',body:'<!doctype html><html lang="zh-CN" data-theme="'+(width>400?'light':'dark')+'"><meta charset="utf-8">'+css+inlineIcons+'<main id="main"><section id="offlinePage"></section></main><script src="/title-search.js"></script><script src="/offline.js"></script></html>'});
    }
    if (/^\/[a-z-]+\.css$/.test(pathname)||pathname==='/offline.js'||pathname==='/title-search.js'||pathname==='/icons/ui.svg')
      return route.fulfill({path:dir+pathname.slice(1)});
    return route.abort();
  });
  await page.goto(server);
  await page.evaluate(async()=>{
    const season=(id,n,count)=>({
      source:'hongguo',seriesId:id,seriesName:'九恶妃每日一问，陛下驾崩了吗？',title:'九恶妃第'+n+'季',season:n,
      groupId:'A',cover:'',tags:['古装','悬疑'],total:count,bytes:count*123456,dir:'媒体库/短剧/九恶妃',metadata:true,
      finished:true,episodes:Array.from({length:count},(_,index)=>({
        id:id+'-'+index,index,number:index+1,name:'第 '+(index+1)+' 集',status:'ready',file:'/local/'+id+'/'+index,
        bytes:123456,seen:index<2,cleanable:index<2,codec:'h264',quality:'1080p',at:0
      }))
    });
    const first=season('1',1,3),second=season('2',2,606);
    Object.assign(first,{sourceName:'红果短剧',archive:true,localPoster:true,remoteCover:'https://example.org/1.png',
      cover:'/api/offline/poster/1',year:'2026',score:8.6,directors:['甲导演'],actors:[{name:'乙演员'}],lastVerifiedAt:1766766656000,
      availability:'network',desc:'第一季的故事'});
    second.tags=['悬疑'];
    second.availability='delisted';
    second.desc='第二季剧情。'.repeat(65)+'<b>结尾</b>';
    Object.assign(second.episodes[147],{status:'unavailable',file:''});
    Object.assign(second.episodes[199],{status:'missing',file:''});
    Object.assign(second.episodes[200],{pos:12,at:100,dur:60});
    window.records={writes:[],plays:[],errors:[],history:[],covers:[]};
    const city={...season('3',1,4),seriesName:'雨夜重逢',title:'雨夜重逢',groupId:'B',
      tags:['都市','爱情','悬疑','亲情','喜剧','青春','言情','家庭','复仇','甜宠','年代','刑侦','推理','校园','重生','恋爱','创业','剧情','现代','逆袭','治愈','职场','成长','励志']};
    // 仅用虚构剧名。主题、片名和封面均设置可辨识标记，避免只测卡片数量。
    const restricted=[
      {source:'huangguo'},
      {source:'archive',recovered:true,archiveSource:'huangtao'},
      {source:'custom',sourceName:'演示源（18+）'},
      {source:'custom-wide'},
      {source:'hongguo',tags:['18+','独有题材']},
      {source:'huangju',episodes:[{id:'removed',number:1,status:'cleaned'}]}
    ].map((extra,i)=>({
      ...season('private-'+i,1,1),groupId:'private-'+i,seriesName:'测试隐藏剧'+i,title:'测试隐藏剧'+i,
      bytes:1024**3,cover:'/poster/private-'+i,tags:['独有题材'],...extra
    }));
    restricted[0].updatedAt=123; // 显示时插入列表最前面，不应挪动原有卡片。
    city.cover='/api/offline/poster/3?v=1';
    const mixed={...season('private-mixed',3,1),source:'huangguo',cover:'/poster/private-mixed',tags:['混合季标签']};
    window.items={items:[first,second,city,mixed,...restricted],canManage:true,storage:{free:9e9,total:1e11},settings:{minFreeGB:2}};
    window.controller=window.createOffline({
      adultEnabled:()=>records.adultEnabled,
      cover:(...args)=>{records.covers.push(args);const img=document.createElement('img');img.src=args[0]?.startsWith('/poster/private-')?args[0]:'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==';return img;},
      toast:s=>records.errors.push(s),
      sourceLabel:id=>id==='custom-wide'?'扩展来源（18＋）':id,
      history:()=>records.history,
      getJson:async (path,q)=>path==='/api/offline'?(q?.view==='season'
        ?{items:items.items.filter(s=>s.source===q.source&&s.seriesId===q.seriesId)}:items):{status:'done',message:'已完成',
        report:{seasons:2,episodes:609,archives:2,posters:2,generated:1,failed:0,skipped:1,conflicts:0,nfo:2}},
      postJson:async(path,body)=>{
        records.writes.push([path,body]);
        if(path.endsWith('/preview')){
          const count=body.groups.reduce((n,g)=>n+g.ids.length,0);
          return {token:'once',bytes:123456*count,count};
        }
        if(['/archive','/backfill','/rebuild','/check'].some(s=>path.endsWith(s)))return {jobId:'test'};
        if(path.endsWith('/repair'))second.episodes[199].status='active';
        return {ok:true};
      },
      play:(s,ep,pos)=>records.plays.push([s.seriesId,ep.id,pos])
    });
    await controller.open();
  });
  const button=label=>page.getByRole('button',{name:label,exact:true});
  const dialog=page.locator('dialog[open]');
  const detail=page.locator('#offlinePage section.of-detail');
  const storage=page.locator('#offlinePage section.of-storage');
  const genre=label=>page.locator('.of-genres').getByRole('button',{name:label,exact:true});
  const pager=detail.locator('.of-pager');
  const prev=pager.getByRole('button',{name:'上一页'});
  const next=pager.getByRole('button',{name:'下一页'});
  const jump=detail.getByLabel('跳转到集号');
  const back=async()=>{
    await button('返回本地观看').click();
    await page.locator('.of-grid').waitFor();
    assert.equal(await dialog.count(),0);
  };
  const posterBox=()=>detail.locator('.of-media .of-poster').evaluate(img=>{
    const {x,y,width,height}=img.getBoundingClientRect();
    return [x+scrollX,y+scrollY,width,height];
  });
  const close=()=>dialog.getByRole('button',{name:'关闭',exact:true}).click();
  const check=async()=>{
    assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth&&
      Array.from(document.querySelectorAll('dialog[open]')).every(d=>d.scrollWidth<=d.clientWidth+1)), '页面溢出 '+width);
    assert.deepEqual(errors,[]);
  };
  const visibleToggle=page.locator('#offlinePage .of-visibility');
  const iconOnly=async id=>{
    assert.equal(await visibleToggle.textContent(),'');
    const use=visibleToggle.locator('svg use');
    assert.equal(await use.getAttribute('href'),'#ak-i-'+id);
    assert.ok(await use.evaluate(el=>el.getBBox().width>0 && el.getBBox().height>0));
    assert.equal(await page.locator('#ak-i-'+id+' path').count(),1);
    assert.equal(await page.locator('#ak-i-'+id+' circle').count(),id==='eye'?1:0);
    assert.deepEqual(await visibleToggle.evaluate(b=>[getComputedStyle(b).backgroundColor,getComputedStyle(b).backgroundImage]),['rgba(0, 0, 0, 0)','none']);
  };
  const stats=page.locator('.of-tools');
  const statsText=((3+606+4)*123456/1024**2).toFixed(2)+' MiB';
  const privateCovers=()=>page.evaluate(()=>records.covers.filter(([url])=>url.startsWith('/poster/private-')).length);
  assert.equal(await page.locator('#offlinePage h1').innerText(),'本地观看');
  // 站点未开启时，不创建入口。旧地址、任务直达、统计、筛选、全选都只访问普通季。
  assert.equal(await visibleToggle.count(),0);
  assert.match(await stats.innerText(),/2 部/);
  assert((await stats.innerText()).includes(statsText));
  await page.evaluate(async()=>{
    const target={source:'huangguo',seriesId:'private-0'};
    history.replaceState(null,'','#offline/detail?'+new URLSearchParams(target));
    await controller.open({restore:true});
    await controller.open(target);
  });
  assert.equal(await detail.count(),0);
  assert.equal(await visibleToggle.count(),0);
  assert.doesNotMatch(await page.locator('#offlinePage').innerText(),/测试隐藏剧|独有题材|混合季标签/);
  assert.doesNotMatch(await page.evaluate(()=>records.errors.join(' ')),/眼睛|18[+＋]|测试隐藏剧/);
  assert.equal(await privateCovers(),0);
  await button('空间管理').click();
  assert.equal(await storage.locator('.of-storage-size').first().innerText(),statsText);
  assert.doesNotMatch(await storage.innerText(),/测试隐藏剧/);
  await back();
  await button('批量管理').click();
  await button('全选当前结果').click();
  assert.equal(await page.locator('.of-cover[aria-pressed=true]').count(),2);
  await button('完成').click();
  assert.equal(await page.evaluate(()=>records.writes.length),0);
  await page.evaluate(async()=>{records.errors=[];records.adultEnabled=true;await controller.open();});
  assert.equal(await visibleToggle.getAttribute('aria-pressed'),'true');
  await iconOnly('eye-off');
  assert.match(await stats.innerText(),/2 部/);
  assert((await stats.innerText()).includes(statsText));
  assert.equal(await page.locator('.of-genres [data-tag="独有题材"],.of-genres [data-tag="混合季标签"]').count(),0);
  const mixedTitle=page.locator('.of-name').filter({hasText:'九恶妃'});
  await mixedTitle.click();
  assert.equal(await button('第 2 季').count(),1);
  assert.equal(await button('第 3 季').count(),0,'混合来源只显示普通季');
  await back();
  assert.equal(await page.locator('article').count(),2);
  await page.getByLabel('搜索本地观看').fill('测试隐藏剧');
  assert.equal(await page.locator('article').count(),0);
  await page.getByLabel('搜索本地观看').fill('');
  await button('筛选').click();
  assert.doesNotMatch(await dialog.getByLabel('来源').textContent(),/huangguo|huangju|18[+＋]|本地档案/);
  await close();
  await button('空间管理').click();
  assert.doesNotMatch(await storage.innerText(),/测试隐藏剧/);
  assert.equal(await storage.locator('.of-storage-size').first().innerText(),statsText);
  await back();
  assert.equal(await privateCovers(),0,'隐藏时不应构建对应封面');
  assert.equal(posterRequests.length,0);
  const stable=await page.evaluate(()=>{
    const toggle=()=>document.querySelector('.of-visibility').click();
    const grid=document.querySelector('.of-grid');
    const original=[...grid.querySelectorAll('article,.of-cover,.of-poster')];
    const observer=new MutationObserver(()=>{});
    observer.observe(document.querySelector('#offlinePage'),{subtree:true,childList:true});
    const start=records.covers.length;
    toggle();
    const shown=[...grid.querySelectorAll('.of-poster')];
    const added=records.covers.length-start;
    toggle();
    const hidden=shown.filter(img=>!img.isConnected).length;
    toggle();
    const reused=shown.every(img=>img.isConnected);
    toggle();
    const detached=observer.takeRecords().some(m=>[...m.removedNodes].some(n=>n===grid||original.includes(n)));
    observer.disconnect();
    return {added,hidden,reused,detached,created:records.covers.length-start};
  });
  assert.deepEqual(stable,{added:5,hidden:5,reused:true,detached:false,created:5},'多次切换只创建首次显示的海报，普通卡片始终不离开文档');
  await visibleToggle.click();
  assert.equal(await visibleToggle.getAttribute('aria-pressed'),'false');
  await iconOnly('eye');
  assert.match(await stats.innerText(),/7 部/);
  assert.equal(await page.locator('article').count(),7);
  assert.equal(await page.getByText('测试隐藏剧5',{exact:true}).count(),0,'仅有在线集的剧不显示');
  await page.waitForFunction(()=>[...document.querySelectorAll('.of-grid img')].every(img=>img.complete&&img.naturalWidth));
  assert.equal(posterRequests.length,5,'反复显示、隐藏只请求每张图片一次');
  assert.equal(new Set(posterRequests).size,5);
  await mixedTitle.click();
  assert.equal(await button('第 3 季').count(),1);
  await back();
  await genre('独有题材').click();
  assert.equal(await page.locator('article').count(),5);
  await page.evaluate(()=>{records.covers=[];});
  await visibleToggle.click();
  assert.equal(await visibleToggle.getAttribute('aria-pressed'),'true');
  assert.equal(await page.locator('article').count(),2,'重新隐藏后移除不再匹配的题材条件');
  assert.equal(await privateCovers(),0);
  assert.equal(await page.evaluate(()=>records.writes.length),0,'切换不修改服务端数据');
  await page.evaluate(async()=>{
    const city=items.items[2], mixed=items.items[3];
    Object.assign(mixed.episodes[0],{pos:30,at:900,dur:60});
    city.cover='/api/offline/poster/3?v=2';
    await controller.refresh();
    const img=[...document.querySelectorAll('article')].find(a=>a.innerText.includes(city.title)).querySelector('img');
    img.dispatchEvent(new Event('error'));
    await controller.refresh();
    await controller.refresh();
  });
  assert.deepEqual(await page.evaluate(()=>records.covers.map(args=>args[0])),['/api/offline/poster/3?v=2','/api/offline/poster/3?v=2'],'仅版本变更及出错重试替换图片，隐藏时不预取混合剧的隐藏季');
  const mixedCover=mixedTitle.locator('xpath=ancestor::article').locator('.of-cover');
  await visibleToggle.click();
  assert.match(await mixedCover.innerText(),/第3季/);
  await mixedCover.click();
  assert.deepEqual(await page.evaluate(()=>records.plays.pop()),['private-mixed','private-mixed-0',30]);
  await button('批量管理').click();
  await button('全选当前结果').click();
  await visibleToggle.click();
  assert.equal(await page.locator('.of-cover[aria-pressed]').count(),0);
  assert.match(await mixedCover.innerText(),/第2季/);
  await mixedCover.click();
  assert.deepEqual(await page.evaluate(()=>records.plays.pop()),['2','2-200',12]);
  assert.equal(await privateCovers(),1,'仅在显示后加载混合剧有续播进度的隐藏季封面');
  await check();
  // 预览只发送可见季，并在取消后确认无删除请求。
  await button('批量管理').click();
  await button('全选当前结果').click();
  await button('删除所选').click();
  await page.getByText('确认清理范围').waitFor();
  assert.deepEqual(await page.evaluate(()=>records.writes.at(-1)[1].groups.map(g=>g.seriesId).sort()),['1','2','3']);
  assert.doesNotMatch(await dialog.innerText(),/测试隐藏剧/);
  await button('取消').click();
  await button('完成').click();
  assert.equal(await page.evaluate(()=>records.writes.length),1);
  await page.evaluate(async()=>{items.items.splice(3);await controller.refresh();});
  // 各季题材以整剧为单位去重，首季独有题材也应可筛选，和搜索同时生效。
  assert.equal(await page.locator('article').count(),2);
  assert.equal(await page.locator('.of-more').count(),0);
  assert.equal(await page.getByText('•••',{exact:true}).count(),0);
  const more=genre('更多');
  const visibleTags=page.locator('.of-genres .chip:visible');
  assert.equal(await visibleTags.count(),6); // 全部 + 前五个题材
  assert.equal(await visibleTags.nth(1).innerText(),'悬疑');
  await more.click();
  assert.equal(await genre('悬疑').count(),1);
  await genre('职场').click();
  await genre('收起').click();
  assert.equal(await genre('职场').getAttribute('aria-expanded'),'false');
  assert.deepEqual(await page.locator('.of-name').allTextContents(),['雨夜重逢']);
  await genre('职场').click();
  await genre('都市').click();
  assert.deepEqual(await page.locator('.of-name').allTextContents(),['雨夜重逢']);
  const search=page.getByLabel('搜索本地观看');
  await search.fill('九恶妃');
  assert.equal(await page.locator('article').count(),0);
  await genre('古装').click();
  await genre('收起').click();
  assert.equal(await page.locator('article').count(),1);
  await page.locator('.of-name').click();
  await detail.waitFor();
  assert.equal(await dialog.count(),0);
  assert.equal(await page.locator('.of-grid').count(),0);
  await page.goBack();
  await genre('古装').waitFor();
  assert.equal(await page.locator('.of-genres .chip[data-tag="古装"]').getAttribute('aria-pressed'),'true');
  assert.equal(await search.inputValue(),'九恶妃');
  await page.goForward();
  await detail.waitFor();
  assert.equal(await jump.inputValue(),'200');
  await back();
  assert.equal(await search.inputValue(),'九恶妃');
  await search.fill('');
  assert.equal(await page.locator('article').count(),1);
  await genre('全部').click();
  assert.equal(await page.locator('article').count(),2);
  await page.evaluate(async()=>{ items.items.pop(); await controller.refresh(); });
  await check();
  assert.equal(await more.count(),0);
  await page.locator('.of-cover').click();
  assert.deepEqual(await page.evaluate(()=>records.plays),[['2','2-200',12]]);
  await page.locator('.of-name').click();
  await check();
  const plot=detail.locator('.of-plot');
  const cover=await posterBox();
  assert(cover[2]>0 && cover[3]>0);
  assert.match(await plot.innerText(),/^第二季剧情/);
  assert.equal(await plot.locator('b').count(),0);
  await plot.locator('..').getByRole('button',{name:'展开',exact:true}).click();
  assert(await plot.evaluate(p=>p.scrollHeight<=p.clientHeight+1));
  assert.deepEqual(await posterBox(),cover,'展开简介不应改变海报在页面中的位置或尺寸');
  await plot.locator('..').getByRole('button',{name:'收起',exact:true}).click();
  assert.deepEqual(await posterBox(),cover,'收起简介不应改变海报在页面中的位置或尺寸');
  await button('第 1 季').click();
  assert.equal(await plot.innerText(),'第一季的故事');
  assert.equal(await pager.count(),0);
  assert.equal(await jump.count(),0);
  await button('第 2 季').click();
  await plot.locator('..').getByRole('button',{name:'展开',exact:true}).waitFor();
  assert.match(await plot.innerText(),/^第二季剧情/);
  await check();
  // 606 集定位续播页；页尾按钮与集号跳转同步，播放器关闭后的刷新保留当前页。
  assert.equal(await jump.inputValue(),'200');
  assert(await pager.evaluate(p=>p.getBoundingClientRect().top>=document.querySelector('.of-episodes').getBoundingClientRect().bottom),
    '选集翻页按钮应位于分集列表末尾');
  await next.click();
  assert.equal(await jump.inputValue(),'250');
  await page.evaluate(()=>controller.refresh());
  assert.equal(await jump.inputValue(),'250');
  await prev.click();
  assert.equal(await jump.inputValue(),'200');
  assert.equal(await pager.locator('[aria-current=page]').textContent(),'5');
  if(await pager.locator('.of-pages').isVisible()) {
    await pager.getByRole('button',{name:'第 4 页',exact:true}).click();
    assert.equal(await jump.inputValue(),'150');
  }
  if (width<=680) assert.equal(await pager.locator('.of-page-indicator').innerText(),'5 / 13');
  await jump.selectOption('100');
  await page.getByRole('button',{name:/第 148 集 · 片源暂缺/}).click();
  await check();
  await button('补本集').click();
  await button('确认提交').click();
  await page.waitForFunction(()=>[...document.querySelectorAll('.of-feedback')].some(f=>f.textContent.includes('操作已完成')) ||
    window.records.errors.includes('操作已完成'));
  assert.deepEqual(await page.evaluate(()=>records.writes.at(-1)),['/api/offline/repair',{source:'hongguo',seriesId:'2',ids:['2-199']}]);
  await button('文件管理').click();
  await check();
  assert.match(await detail.innerText(),/来源已下架/);
  await button('选择分集').click();
  await jump.selectOption('0');
  assert(await prev.isDisabled());
  const firstCell=detail.locator('.of-episodes button').first();
  await firstCell.click();
  await next.click();
  assert.equal(await jump.inputValue(),'50');
  await prev.click();
  assert.equal(await firstCell.getAttribute('aria-pressed'),'true');
  await jump.selectOption('550');
  await next.click();
  assert.equal(await jump.inputValue(),'600');
  assert(await next.isDisabled());
  assert.equal(await detail.locator('.of-episodes button').count(),6);
  await page.locator('.of-episodes button').last().click();
  await button('删除所选 2 集').click();
  await page.getByText('确认清理范围').waitFor();
  assert.deepEqual(await page.evaluate(()=>records.writes.at(-1)[1].groups[0].ids),['2-0','2-605']);
  await check();
  await button('取消').click();
  assert(!await page.evaluate(()=>records.writes.some(([p])=>p.endsWith('/confirm'))));
  await back();
  await button('空间管理').click();
  await storage.waitFor();
  assert.equal(await dialog.count(),0);
  await check();
  await button('全局设置').click();await check();await close();await back();
  await page.evaluate(()=>controller.open({source:'hongguo',seriesId:'1'}));
  assert.match(await detail.locator('.of-media').innerText(),/第 1 季/);
  await back();
  // 整剧去掉最后一个视频时立即移出，合并片或重新下载的分集可使它重新出现。
  await page.evaluate(async()=>{
    window.savedItems=structuredClone(items.items);
    for(const s of items.items)s.episodes.forEach(e=>Object.assign(e,{file:'',status:'cleaned'}));
    await controller.refresh();
  });
  assert.equal(await page.locator('article').count(),0);
  await page.evaluate(async()=>{
    items.items[1].merged={file:'/local/full.mp4',id:'merged'};
    await controller.refresh();
  });
  assert.equal(await page.locator('article').count(),1);
  await page.evaluate(async()=>{
    items.items[1].merged=null;
    items.items[0].episodes[0]=savedItems[0].episodes[0];
    await controller.refresh();
  });
  assert.equal(await page.locator('article').count(),1);
  await page.locator('.of-name').click();
  await button('第 2 季').click();
  assert(await detail.locator('.of-online').count()>0);
  await back();
  await page.evaluate(async()=>{items.items=savedItems;await controller.refresh();});
  // 无播放进度时从最早可播季开始。下载顺序、批量标记和不可用分集不能抢占续播。
  await page.evaluate(async()=>{
    const [,second]=items.items;
    items.items.reverse();
    second.updatedAt=99999;
    Object.assign(second.episodes[200],{at:0,pos:0,dur:0});
    await controller.refresh();
  });
  const expectPlay=async(expected)=>{
    await page.locator('.of-cover').click();
    assert.deepEqual(await page.evaluate(()=>records.plays.at(-1)),expected);
  };
  await expectPlay(['1','1-0',0]);
  assert.match(await page.locator('.of-cover-label').innerText(),/第1季/);
  await page.locator('.of-name').click();
  assert.match(await detail.locator('.of-media').innerText(),/第 1 季/);
  await back();
  await page.evaluate(async()=>{
    const [second,first]=items.items;
    Object.assign(second.episodes[8],{at:900,pos:0,dur:0,seen:true});
    Object.assign(second.episodes[9],{at:910,pos:0,dur:0,seen:false});
    records.history=[{source:'hongguo',id:'2',epName:'第 201 集',pos:0,at:920}];
    first.episodes[0].status='missing';
    await controller.refresh();
  });
  await expectPlay(['1','1-1',0]);
  await page.evaluate(async()=>{
    for (const ep of items.items[1].episodes) ep.status='missing';
    await controller.refresh();
  });
  await expectPlay(['2','2-0',0]);
  await page.evaluate(async()=>{
    for (const ep of items.items[1].episodes) ep.status='ready';
    records.history=[{source:'hongguo',id:'2',epName:'第 7 集',pos:13,dur:61,at:700}];
    await controller.refresh();
  });
  await expectPlay(['2','2-6',13]);
  await page.evaluate(async()=>{
    records.history=[{source:'hongguo',id:'2',episodeId:'missing',pos:13,dur:61,at:710}];
    await controller.refresh();
  });
  await expectPlay(['1','1-0',0]);
  await page.evaluate(()=>controller.open({source:'hongguo',seriesId:'2'}));
  assert.match(await detail.locator('.of-media').innerText(),/第 2 季/);
  await back();
  // 档案、补档与重建的入口各自确认，取消核对时不发送请求。
  const lastWrite=()=>page.evaluate(()=>records.writes.at(-1));
  await button('空间管理').click();
  const before=await lastWrite();
  await button('补齐本地档案').click();await check();
  await button('返回').click();
  assert.deepEqual(await lastWrite(),before);
  for (const [title,confirm,op] of [['补齐本地档案','确认补齐','backfill'],['重建媒体索引','确认重建','rebuild']]) {
    await button(title).click();await button(confirm).click();
    await button('返回空间管理').waitFor();
    assert.deepEqual(await lastWrite(),['/api/offline/'+op,{}]);
    assert.match(await dialog.innerText(),/视频取帧/);
    assert.match(await dialog.innerText(),/冲突/);
    await check();await button('返回空间管理').click();
  }
  await back();
  await page.evaluate(()=>controller.open({source:'hongguo',seriesId:'1'}));
  // 详情图不复用列表元素，最后一个可选参数 previous 应为空。
  assert.deepEqual(await page.evaluate(()=>records.covers.at(-1).slice(4)),[['古装','悬疑'],'https://example.org/1.png',undefined]);
  await button('文件管理').click();
  assert.match(await detail.innerText(),/网络异常/);
  assert.doesNotMatch(await detail.innerText(),/来源已下架/);
  await button('查看档案').click();await check();
  for (const text of ['甲导演','乙演员','8.6','2026','红果短剧','本地海报','第一季的故事'])
    assert((await dialog.innerText()).includes(text));
  await button('返回文件管理').click();await button('合并预览').click();
  assert.match(await dialog.innerText(),/联网核实/);await button('返回').click();
  await button('补齐本季档案').click();
  assert.equal(await button('确认补齐').count(),0);
  await button('返回文件管理').waitFor();
  assert.deepEqual(await lastWrite(),['/api/offline/archive',{source:'hongguo',seriesId:'1'}]);
  await close();
  await page.evaluate(async()=>{
    const found=items.items.find(s=>s.seriesId==='1');
    Object.assign(found,{recovered:true,archiveComplete:true});
    await controller.open({source:found.source,seriesId:found.seriesId});
  });
  assert.equal(await button('选择分集').count(),0);
  await button('查缺补集').click();assert.equal(await button('快速检查').count(),0);
  await button('文件管理').click();await check();
  for(const title of ['补齐本季档案','设为保留','选择分集','删除本季','整理'])
    assert.equal(await button(title).count(),0);
  await button('合并预览').click();
  assert.match(await dialog.innerText(),/无需联网/);
  await button('确认合并').click();
  await button('合并预览').waitFor();
  assert.deepEqual(await lastWrite(),['/api/offline/merge',{source:'hongguo',seriesId:'1',background:true}]);
  await back();
  await page.evaluate(async()=>{
    const found=items.items.find(s=>s.seriesId==='1');
    Object.assign(found,{archiveComplete:false});
    await controller.open({source:found.source,seriesId:found.seriesId});
  });
  await button('文件管理').click();assert.equal(await button('合并预览').count(),0);await back();
  await button('批量管理').click();assert(await page.locator('.of-cover').isDisabled());
  await button('完成').click();
  await page.evaluate(async()=>{items.canManage=false;await controller.refresh();});
  assert.equal(await button('批量管理').count(),0);
  await page.locator('.of-name').click();await button('文件管理').click();
  assert.equal(await button('删除本季').count(),0);
  await check();await page.close();
  console.log('offline UI',width,'OK');
}
// 加载实际页面和海报队列，模拟单季补档、独立审批及版本化的订阅海报。
async function testArchive(width){
  const page=await browser.newPage({viewport:{width,height:800},serviceWorkers:'block'});
  page.setDefaultTimeout(5000);
  const errors=[],writes=[],requests=[];
  page.on('pageerror',err=>errors.push(err.message));
  const key={source:'hongguo',seriesId:'1234'},id='dl-test-1234',url='/api/offline/poster/'+id;
  const season={...key,title:'本地样本',season:1,groupId:'one',desc:'原简介',localPoster:true,
    total:1,bytes:1234,archive:true,episodes:[{id:'e1',number:1,status:'ready',file:'/local.mp4',bytes:1234}]};
  let version=1,report={},pending,fail=false,failJob=true;
  await page.route('**/*',async route=>{
    const req=route.request(),{origin,pathname,searchParams}=new URL(req.url());
    if(origin!==server)return route.abort();
    const cover=url+'?v='+version;
    const send=json=>route.fulfill({json});
    if(pathname===url){
      requests.push(searchParams.get('v'));
      return route.fulfill({contentType:'image/gif',body:Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==','base64')});
    }
    if(pathname==='/api/offline'){
      if(searchParams.get('view')!=='shelf'&&searchParams.get('view')!=='season')errors.push('补档不应扫描全库');
      return send({items:[{...season,cover}],canManage:true});
    }
    if(pathname==='/api/offline/job'){
      if(failJob)return route.fulfill({status:409,json:{error:'当前网络不可用'}});
      if(pending){await pending.promise;pending=null;}
      return send({status:'done',report:{posters:1,addedPosters:0,keptPosters:1,...report}});
    }
    if(pathname.startsWith('/api/offline/')&&req.method()==='POST'){
      const op=pathname.split('/').pop();
      writes.push([op,req.postDataJSON()]);
      if(op==='archive')return send({jobId:'test'});
      if(fail)return route.fulfill({status:409,json:{error:'文件已变动，请重新核对'}});
      if(op==='posterapply'){version++;return send({ok:true,updated:4,message:'已更新海报'});}
      if(op==='fieldsapply'){season.desc='新简介';return send({ok:true,updated:3,message:'已更新资料'});}
      return route.abort();
    }
    if(pathname==='/api/downloads')return send({tasks:[
      {...key,id,localCover:cover+'&x=1'},{...key,id,localCover:url+'?v=invalid'},{...key,id,localCover:cover}
    ]});
    if(pathname==='/api/subscriptions')return send({scope:'site',writable:true,items:[
      {source:key.source,id:key.seriesId,title:season.title,enabled:true,done:1,total:1,intervalHours:6}
    ]});
    if(pathname==='/health')return send({ok:true,tokenRequired:false,version:'2.1.18'});
    if(pathname==='/api/sources')return send({active:'hongguo',sources:[{id:'hongguo',name:'红果',builtin:true}]});
    if(pathname.startsWith('/api/'))return send({items:[],classes:[]});
    const file=dir+(pathname==='/'?'index.html':pathname.slice(1));
    return fs.existsSync(file)?route.fulfill({path:file}):route.abort();
  });
  await page.goto(server+'/#offline');
  const [current,candidate]=await page.evaluate(()=>['#291d1f','#b32315'].map(color=>{
    const canvas=document.createElement('canvas');
    canvas.width=72;canvas.height=96;
    const ctx=canvas.getContext('2d');
    ctx.fillStyle=color;ctx.fillRect(0,0,72,96);
    return canvas.toDataURL('image/jpeg');
  }));
  const poster={state:'review',current,candidate,count:4,includesSeries:true,token:'poster-token'};
  const fields={token:'fields-token',changes:[
    {label:'简介',before:'原简介',after:'新简介'},{label:'题材',before:['都市','悬疑'],after:['奇幻']},
    {label:'评分',before:7,after:8.9}
  ]};
  const button=name=>page.getByRole('button',{name,exact:true});
  const dialog=page.locator('.of-dialog[open]');
  const op=async()=>{await button('补齐本季档案').click();await button('返回文件管理').waitFor();};
  const close=()=>dialog.getByRole('button',{name:'关闭',exact:true}).click();
  const cover=scope=>page.locator(scope+' img[src*="'+url+'?v='+version+'"]').first().waitFor();
  await cover('.of-grid');await page.locator('.of-name').click();await button('文件管理').click();
  await cover('.of-media');
  await op();
  await dialog.getByText('当前网络不可用').waitFor();
  failJob=false;
  report={poster:{state:'unavailable',message:'暂时无法读取平台海报'}};
  await button('重新补齐').click();await dialog.getByText('暂时无法读取平台海报').waitFor();
  assert.match(await dialog.innerText(),/有可用海报的季数[\s\S]*新增海报[\s\S]*保留海报/);
  report={poster:{state:'unchanged',message:'海报相同，无需更换'}};
  await button('重新补齐').click();await dialog.getByText(/海报相同/).waitFor();
  assert.equal(await button('确认更换').count(),0);
  await close();
  report={poster:{...poster,candidate:'data:image/jpeg;base64,Zw=='}};
  await op();await dialog.getByText(/海报无法显示/).waitFor();
  assert(await button('确认更换').isDisabled());
  await close();
  report={poster:{...poster,expiresAt:Date.now()-1}};
  await op();await dialog.getByText(/预览已失效/).waitFor();
  assert(await button('确认更换').isDisabled());
  await close();
  report={poster,fields};
  pending=Promise.withResolvers();
  const checking=page.waitForRequest(r=>r.url().includes('/api/offline/job'));
  await button('补齐本季档案').click();await checking;
  await close();await button('查看档案').click();
  const completed=page.waitForResponse(r=>r.url().includes('/api/offline/job'));
  pending.resolve();
  await (await completed).finished();
  await dialog.getByRole('heading',{name:'本季档案',exact:true}).waitFor();
  await close();
  await page.evaluate(()=>{
    const original=HTMLImageElement.prototype.decode;
    HTMLImageElement.prototype.decode=function(){
      if(this.alt!=='平台海报')return original.call(this);
      HTMLImageElement.prototype.decode=original;
      return new Promise(resolve=>{window.decodePoster=()=>resolve(original.call(this));});
    };
  });
  await op();
  assert.equal(await dialog.locator('figure img').count(),2);
  assert(await button('确认更换').isDisabled());
  await page.evaluate(()=>decodePoster());
  await button('确认更换').and(page.locator(':enabled')).waitFor();
  assert.match(await dialog.innerText(),/当前海报[\s\S]*平台海报[\s\S]*本季和整剧的 4 个海报文件/);
  assert.match(await dialog.innerText(),/原简介[\s\S]*新简介[\s\S]*都市、悬疑[\s\S]*8\.9/);
  assert(await dialog.evaluate(d=>d.scrollWidth<=d.clientWidth+1));
  assert(await dialog.locator('figure img').evaluateAll(imgs=>imgs.every(img=>img.naturalWidth===72)));
  await button('保留原图').click();
  assert(await button('确认更新资料').isEnabled());
  await button('保留原资料').click();await close();
  assert(writes.every(([op,body])=>op==='archive'&&body.source===key.source&&body.seriesId===key.seriesId));
  await op();
  fail=true;
  await button('确认更换').click();await dialog.getByText('文件已变动，请重新核对').waitFor();
  assert(await button('确认更换').isDisabled());
  assert(await button('确认更新资料').isEnabled());
  await close();fail=false;
  await op();
  const actions=[
    ['确认更新资料','fieldsapply','fields-token','已更新资料'],
    ['确认更换','posterapply','poster-token','已更新海报']
  ];
  if(width<600)actions.reverse();
  for(const [label,action,token,done] of actions){
    await button(label).click();
    await dialog.getByText(done,{exact:true}).waitFor();
    assert.deepEqual(writes.at(-1),[action,{...key,token}]);
  }
  await close();await cover('.of-media');
  await button('查看档案').click();
  assert.match(await dialog.innerText(),/新简介/);
  await close();
  report={poster:{state:'updated',message:'已将本地视频截图换成平台海报'}};
  version++;
  await op();await dialog.getByText(/已将本地视频截图/).waitFor();
  assert.equal(await button('确认更换').count(),0);
  assert.deepEqual(writes.at(-1),['archive',key]);
  await button('返回文件管理').click();await cover('.of-media');
  await button('返回本地观看').click();await cover('.of-grid');
  await page.locator('#navSubs').click();await cover('#subsList');
  assert(requests.includes('1')&&requests.includes('2')&&requests.includes('3'));
  assert.deepEqual(errors,[]);
  await page.close();
  console.log('单季补档、资料及海报分别确认、列表与订阅海报版本',width,'OK');
}
try {
  for(const width of [1120,390,320,768]) await test(width);
  for(const width of [1120,320]) await testArchive(width);
}
finally { await browser.close(); }
