// node server/tests/offline-online-ui.mjs。临时片库和模拟线上季表，测试删除后按原分集 ID 混合播放。
import assert from 'node:assert/strict';
import {chromium} from 'playwright-core';
import {localQualityFixture} from './quality-fixture.mjs';
const fixture=await localQualityFixture();
const {base,offline}=fixture;
let browser;
try{
  const data=await offline.list(0),season=data.items[0];
  const [first,last]=season.episodes;
  const online={id:'deleted-5',index:4,number:5,name:'第 5 集',file:'',status:'cleaned'};
  season.episodes=[first,online,last];
  season.total=8;
  let mode='valid';
  const requests=[],plays=[],errors=[];
  browser=await chromium.launch({...(process.env.CHROME_PATH?{executablePath:process.env.CHROME_PATH}:{channel:'chrome'}),args:['--mute-audio']});
  const p=await browser.newPage({viewport:{width:390,height:844},isMobile:true,hasTouch:true,serviceWorkers:'block'});
  p.setDefaultTimeout(6500);
  p.on('pageerror',e=>errors.push(e.message));
  await p.route('**/api/**',r=>{
    const q=new URL(r.request().url());
    if(q.origin!==base)return r.abort();
    if(q.pathname==='/api/offline')return r.fulfill({json:data});
    if(q.pathname==='/api/subscriptions')return r.fulfill({json:{items:[],writable:true}});
    if(q.pathname==='/api/detail'){
      requests.push([q.searchParams.get('source'),q.searchParams.get('id')]);
      const episodes=[last,first]; // 故意打乱在线顺序，不能按本地索引取集。
      if(mode!=='missing')episodes.push(online);
      if(mode==='duplicate')episodes.push(online);
      return r.fulfill({json:{source:mode==='wrong'?'other':season.source,id:season.seriesId,
        lines:[{flag:'test-online',episodes}],episodes}});
    }
    if(q.pathname==='/api/play'){
      plays.push(['source','flag','id'].map(k=>q.searchParams.get(k)));
      return r.fulfill({json:{url:last.file,type:'mp4',quality:{options:[{key:'720p',label:'高清',height:720,url:last.file}]}}});
    }
    return r.continue();
  });
  const cdp=await p.context().newCDPSession(p);
  const touch=(type,y)=>cdp.send('Input.dispatchTouchEvent',{type,touchPoints:y?[{x:151,y}]:[]});
  const swipe=async (sign,preview=false)=>{
    await touch('touchStart',410);
    for(let i=1;i<=5;i++)await touch('touchMove',410+sign*i*40);
    if(preview)await p.locator('.p-swipe-panel.has-frame canvas').waitFor({state:'visible'});
    await touch('touchEnd');
  };
  const video=p.locator('#video');
  const playing=async index=>{
    await p.waitForFunction(i=>{
      const v=document.querySelector('#video'),s=window.__hg.state;
      return !document.querySelector('.p-swipe-track')&&s.epIdx===i&&!s.epSwitching&&
        !v.muted&&!v.paused&&!v.seeking&&v.readyState>=2&&v.currentTime>0;
    },index);
    assert.match(await p.innerText('#pMeta'),index===1?/在线播放/:/本地播放/);
  };
  const open=async i=>{
    await p.goto(base+'/?token=test-only&debug=1&fixture='+i+mode+'#offline/detail?source=hongguo&seriesId=quality&tab=info');
    await p.locator('.of-episodes button').nth(i).tap();
  };
  await open(0);
  await playing(0);
  await video.evaluate(v=>{v.currentTime=4;});
  await p.waitForFunction(()=>document.querySelector('#video').currentTime>=4&&!document.querySelector('#video').seeking);
  await swipe(-1,true);await playing(1);
  await swipe(1,true);await playing(0);
  assert(await video.evaluate(v=>v.currentTime>=4));
  assert.deepEqual(requests,[['hongguo','quality']]);
  assert(plays.length>0);
  assert(plays.every(row=>row.join('|')==='hongguo|test-online|deleted-5'));
  console.log('PASS 本地→已删除在线→本地，双向滑动预览、分集 ID 校验和返回位置');
  await video.evaluate(v=>{v.currentTime=v.duration-.18;});await playing(1);
  await video.evaluate(v=>{v.currentTime=v.duration-.18;});await playing(2);
  assert.equal(await video.evaluate(v=>new URL(v.currentSrc).pathname),last.file);
  console.log('PASS 自动连播跨过线上集，随后恢复本地优先');
  await open(1);await playing(1);
  const previous=plays.length;
  for(mode of ['missing','duplicate','wrong']){
    await open(1);
    await p.locator('#playerError').waitFor({state:'visible'});
    assert.match(await p.innerText('#playerErrorText'),/原来源无法播放本集/);
    assert.equal(plays.length,previous);
  }
  mode='valid';
  await p.tap('#btnPlayerRetry');await playing(1);
  assert.deepEqual(errors,[]);
  console.log('PASS 直接点播在线集，缺集、重复 ID 及错误来源均未错播，恢复片源后可重试');
  // 原片已移除时，已核验的分集位置可直接跳到长片，用户仍可选回在线来源。
  season.merged={file:first.file,id:'merged',name:'合并长视频',index:-1};
  online.chapterAt=3;
  const oldRequests=requests.length;
  await open(1);
  await playing(0);
  await p.waitForFunction(()=>document.querySelector('#video').currentTime>=3);
  assert.equal(await video.evaluate(v=>new URL(v.currentSrc).pathname),first.file);
  assert.equal(requests.length,oldRequests);
  await p.goBack();
  await p.locator('#player').waitFor({state:'hidden'});
  await p.locator('select[aria-label="已清理分集的播放方式"]').selectOption('online');
  await p.locator('.of-episodes button').nth(1).tap();
  await playing(1);
  assert.deepEqual(errors,[]);
  console.log('PASS 已核验合集按集定位，手动切换回原来源');
}finally{await browser?.close();await fixture.close();}
