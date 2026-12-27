// B06. Real app, disposable accounts, preferences, history and H.264 decoder.
// Home and shelf rows are synthetic. No upstream, NAS or real account is consulted.
import assert from 'node:assert/strict';
import {chromium,webkit} from 'playwright-core';
import {localQualityFixture} from './quality-fixture.mjs';
import {createRecommend} from '../recommend.mjs';
import path from 'node:path';

const engine=process.argv.includes('--webkit')?webkit:chromium;
const {base,db,close,users}=await localQualityFixture({accounts:true,consecutive:true});
const browser=await engine.launch(engine===webkit?{}:{channel:'chrome'});
const source='hongguo',id=n=>'7700000000000000'+String(n).padStart(3,'0');
const viewer=users.auth(users.register('viewer01','synthetic-person-one').token);
const other=users.auth(users.register('viewer02','synthetic-person-two').token);
const now=Date.now()-3600000;
function book(n,title,extra={}){
  const episodes=[3,7].map((index,i)=>({id:'test-'+index,index,number:i+1,name:'第 '+(i+1)+' 集',bytes:2000,
    status:'ready',file:'/api/downloads/dl-abc-123456/episodes/'+index,codec:'h264'}));
  return {source,seriesId:id(n),groupId:'g'+n,season:2,title,seriesName:title,ready:2,total:2,episodes,bytes:4000,
    cover:'/posters/city.webp',tags:['都市'],addedAt:now+n,downloadedAt:now+n+60,contentUpdatedAt:now+n+10,
    subscribed:true,calendarStatus:{status:'ok',trusted:true,lastSuccessAt:now,nextCheckAt:now+7200000},...extra};
}
const future=[{source,season:3,releaseText:'预计2029年1月2日上线',available:false,queued:false}];
const rows=[book(1,'同组上季',{season:1,upcoming:future}),book(2,'同组新季',{groupId:'g1',upcoming:future}),
  book(3,'明确屏蔽',{season:1}),book(4,'屏蔽续作',{groupId:'g3'}),book(5,'已看新集'),book(6,'偏好降低'),
  book(7,'受限作品',{adult:true})];
let list=rows;
const tasks=()=>list.map(row=>({...row,id:'dl'+row.seriesId,library:{groupId:row.groupId,season:row.season}}));
const recommendations=createRecommend({db,users,catalog:{},downloads:{shelfTasks:tasks},sources:{get:s=>({id:s})}});
const item=n=>({source,id:id(n),title:rows[n-1].title,tags:['都市']});
const prefs=(action,n)=>recommendations.configure(viewer,{change:{type:'feedback',action,item:item(n)}});
prefs('block',3);prefs('watched',5);prefs('less',6);
function mark(n,position,ep='test-3'){
  users.putHistory(viewer.id,{...item(n),pos:position,dur:20,at:Date.now(),watchedMs:15000,episodeId:ep,epName:'第 1 集'});
}
mark(3,12);mark(2,20);
const home={items:Array.from({length:15},(_,n)=>({id:String(n),source,title:'测试卡'+n,cover:'/icons/mark.svg'})),classes:[]};
const errors=[],changes=[],queries=[],pulses=[];
const p=await browser.newPage({viewport:{width:engine===webkit?390:1200,height:840},hasTouch:engine===webkit,serviceWorkers:'block'});
p.on('pageerror',e=>errors.push(e.name));
p.setDefaultTimeout(5800);
await p.addInitScript(token=>{
  if(!localStorage.getItem('hg_user_token'))localStorage.setItem('hg_user_token',token);
  localStorage.setItem('hg_autonext','0');
},viewer.token);
await p.route('**/*',route=>{
  const req=route.request(),url=new URL(req.url()),q=url.searchParams,pathName=url.pathname;
  if(url.origin!==base){errors.push('unexpected-origin');return route.abort();}
  if(process.env.AIKAN_HOME_WEB&&['/app.js','/offline.js','/home-activity.js'].includes(pathName))
    return route.fulfill({path:path.join(process.env.AIKAN_HOME_WEB,pathName.slice(1))});
  const send=json=>route.fulfill({json});
  if(pathName==='/api/home')return send(home);
  if(pathName==='/api/me/viewing/pulse'&&req.method()==='POST'){
    const body=req.postDataJSON();
    pulses.push({uid:users.auth(req.headers()['x-auth-token'])?.id,source:body.source,id:body.id,active:body.active});
    return send({allowed:true,limited:false,untilMs:null,remainingMs:null});
  }
  if(pathName==='/api/taste'){
    const body=req.postDataJSON();
    if(body.change)return send({ok:true});
    const u=users.auth(req.headers()['x-auth-token']);
    queries.push(u?.id||0);
    return send(recommendations.configure(u,body));
  }
  if(['/api/for-you','/api/inbox','/api/alerts','/api/me/follows/updates','/api/subscriptions'].includes(pathName))
    return send({items:[]});
  if(pathName==='/api/offline'||pathName==='/api/offline/shelf'){
    const shelf=q.get('view')==='shelf'||pathName.endsWith('/shelf');
    const items=shelf?list.map(r=>({...r,episodes:r.episodes.map(e=>[e.id,e.number,e.name])})):
      list.filter(r=>r.seriesId===q.get('seriesId'));
    return send({items,shelf,canManage:true});
  }
  if(pathName==='/api/downloads/order'&&req.method()==='GET')return send({pending:true,revision:'test-revision',
    changes:[{from:1,to:2,oldFile:'before.mp4',newFile:'after.mp4'}]});
  if(pathName==='/api/offline/calendar')return send({items:list});
  if(pathName==='/api/offline/upcoming')return send({items:list.find(r=>r.seriesId===q.get('seriesId'))?.upcoming||[]});
  if(req.method()!=='GET'&&!['/api/me/prefs','/api/me/play-sessions','/api/me/play-sessions/status'].includes(pathName))
    changes.push(pathName);
  return route.continue();
});
const homeUrl=base+'/?token=test-only&debug=1';
const recent=p.locator('#akActivity .ak-activity-row').last();
const choose=async mode=>{
  const b=p.locator('#akActivity button[data-key="'+mode+'"]');
  await b.click();
  return recent.locator('strong').allTextContents();
};
let visits=0;
const enter=async()=>{
  await p.goto(homeUrl+'&visit='+(++visits));
  await p.locator('#akActivity .ak-activity-card').first().waitFor();
};
const select=async (mode,name)=>{
  await choose(mode);
  await recent.getByText(name,{exact:true}).click();
};
const played=async (idx,min,max)=>{
  await p.waitForFunction(([idx,min])=>{
    const v=document.querySelector('#video');
    return v&&!v.paused&&v.readyState>1&&v.currentTime>=min&&window.__hg?.state.epIdx===idx;
  },[idx,min]);
  assert.ok(await p.locator('#video').evaluate((v,max)=>v.currentTime<max,max));
  await p.locator('#video').evaluate(v=>v.pause());
};
try{
  await enter();
  const modes=['recent','seasons','downloads'];
  const rendered=[];
  for(const mode of modes)rendered.push([mode,await choose(mode)]);
  console.log('dynamic',JSON.stringify(rendered),'preference-reads',queries);
  if(process.argv.includes('--audit')){
    await select('recent','同组新季');
    await p.waitForTimeout(900);
    console.log('before-fix',await p.evaluate(()=>({season:document.querySelector('.of-local-seasons')?.innerText,
      playing:!document.querySelector('#video').paused,current:window.__hg.state.epIdx})));
  }else{
    for(const [mode,names] of rendered){
      assert.deepEqual(names.slice().sort(),['同组新季','已看新集','偏好降低'].sort(),mode);
    }
    assert.ok(queries.includes(viewer.id));
    assert.ok((await p.locator('#akActivity .ak-activity-row').first().innerText()).includes('明确屏蔽'));
    console.log('PASS 三行去重及整组屏蔽，已看与少推荐保留真实更新，接着看保留主动历史');
    await select('recent','同组新季');
    await played(1,0,3);
    console.log('PASS 最近更新从已核实第一集的完播记录进入连续第二集');
    mark(2,12);await enter();
    await select('recent','同组新季');
    await played(0,11.8,15);
    console.log('PASS 未看完的原分集从 12 秒继续，未覆盖原有进度');
    await enter();
    await select('seasons','同组新季');
    const summary=p.locator('.of-release-summary');
    await summary.waitFor();
    assert.match(await summary.innerText(),/第 3 季.*2029年1月2日/);
    console.log('PASS 新季定位第 3 季预约和日期，不发起下载');
    list=structuredClone(rows);
    list[1].season=20;
    for(const v of list.slice(0,2))v.upcoming=[{...future[0],season:19}];
    await enter();
    await select('seasons','同组新季');
    await summary.waitFor();
    assert.match(await summary.innerText(),/第 19 季.*2029年1月2日/);
    console.log('PASS 已有 20 季，首页新一季直达 19 季预约，无下载请求');
    list=rows;
    for(const mode of ['downloads','seasons']){
      await enter();
      await select(mode,'已看新集');
      await p.locator('#offlinePage .of-episodes button').first().waitFor();
      assert.match(await p.locator('#offlinePage .of-local-seasons').innerText(),/第 2 季/);
      assert.equal(await p.locator('#video').evaluate(v=>v.paused),true);
      console.log('PASS',mode,'定位对应已下载季');
    }
    mark(2,20);
    for(const [reason,patch,match] of [
      ['缺集',r=>{r.episodes[1].number=3;r.episodes[1].name='第 3 集';},/第 2 集.*暂不可用/],
      ['调序',r=>{r.orderPending=true;},/顺序|文件名/],
      ['身份变动',r=>{r.episodes[0].id='replaced';},/目录已变化|分集.*变化/]
    ]){
      list=structuredClone(rows);
      patch(list[1]);
      await enter();
      await select('recent','同组新季');
      await p.locator('#offlinePage .of-feedback').filter({hasText:match}).waitFor();
      assert.equal(await p.locator('#video').evaluate(v=>v.paused),true);
      if(reason==='调序')await p.locator('.of-order-files').filter({hasText:'before.mp4'}).waitFor();
      console.log('PASS',reason,'留在详情并解释');
    }
    list=rows;
    await p.evaluate(token=>localStorage.setItem('hg_user_token',token),other.token);
    await enter();
    for(const mode of modes)assert.ok((await choose(mode)).includes('屏蔽续作'));
    assert.equal(await p.locator('#akActivity').getByText('接着看').count(),0);
    assert.ok(queries.includes(other.id));
    assert.equal(users.listHistory(other.id).length,0);
    assert.equal(users.listHistory(viewer.id).length,2);
    assert.equal(recommendations.configure(viewer,{}).preferences.feedback.length,3);
    assert.equal(recommendations.configure(other,{}).preferences.feedback.length,0);
    assert(pulses.some(v=>v.active));
    assert(pulses.every(v=>v.uid===viewer.id&&v.source===source&&v.id===id(2)));
    assert.deepEqual(changes,[]);
    assert.deepEqual(errors,[]);
    console.log('PASS 同一浏览器切换账号，偏好、观看记录隔离，无下载和文件写请求');
  }
}finally{recommendations.stop();await browser.close();await close();}
