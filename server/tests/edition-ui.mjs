// node server/tests/edition-ui.mjs [--webkit]。使用合成片库并拦截全部请求，不向真实片库提交替换。
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {chromium,webkit} from 'playwright-core';
const web=fileURLToPath(new URL('../../web/',import.meta.url)),base='http://localhost:18862';
const engine=process.argv.includes('--webkit')?webkit:chromium;
const browser=await engine.launch(engine===webkit?{}:{channel:'chrome'});
const source='hongguo',seriesId='900001',scope={source,seriesId,adult:false};
const title='青山如故，山河万里皆同春';
const episodes=Array.from({length:40},(_,i)=>({id:'ep'+(i+1),number:i+1,file:'S01E'+(i+1)+'.mp4',status:'ready',bytes:80000}));
const season={source,seriesId,title,seriesName:title,season:1,groupId:'demo',episodes,
  total:episodes.length,bytes:80000*episodes.length};
const items=episodes.slice(0,21).map(({id,number},i)=>({
  epId:id,number,state:i===1?'uncertain':i===2?'blocked':'changed',
  message:['时长有变化','同档文件大小有变化','无法核实集号'][i]||'时长有变化',
  local:{duration:52.1,width:720,height:1280,bytes:8181227},
  remote:{duration:i===1?52.1:80.7,height:720,bytes:19000000},...(i!==3&&{ref:'ref-'+number})
}));
// 复现 197 集目录的两条差异。仅使用时长和文件大小，剧名与标识均为合成数据。
const changed=[[168,82.965,241.419,4011547,12667191],[171,78.971,167.393,6595855,11925136]]
.map(([number,local,remote,localBytes,remoteBytes])=>({
  number,epId:'ep'+number,ref:'test-'+number,state:'changed',preciseEvidence:'duration-difference',
  local:{duration:local,bytes:localBytes},remote:{duration:remote,bytes:remoteBytes},message:'红果正片比本地长'+(remote-local).toFixed(2)+' 秒，请确认是否更新'
}));
async function test(width){
  const phone=width<600;
  const p=await browser.newPage({viewport:{width,height:phone?812:870},isMobile:phone,hasTouch:phone,
    colorScheme:phone?'light':'dark',serviceWorkers:'block'});
  const calls=[],errors=[];
  const history={id:'dl-check-123abc',source,seriesId,title:'分集记录回放',status:'done',library:{season:4},
    createdAt:Date.now(),updatedAt:Date.now(),processedAt:Date.now(),summary:true,episodes:[],memberIds:['dl-check-123abc'],
    replacement:'revision',revisionEpisodes:{applied:'168、171',remaining:''},
    progress:{done:2,total:2,failed:0,percent:100},merged:{status:'none'}};
  let library=season,mode='running';
  const response=(action,body)=>{
    calls.push({action,body});
    const job={job:'job-1',total:40,done:false,checked:5,unchanged:4,items:[]};
    const finished={...job,done:true,completedAt:1700000000000,confirmRemainingMs:900000};
    if(action==='check'){
      if(mode==='season4')return {...finished,total:197,checked:197,unchanged:195,items:changed};
      if(mode==='expired')return {...finished,checked:40,unchanged:19,items:items.map(({ref,...i})=>i),
        readOnly:'确认已过期。请重新检查后再选择替换。',confirmRemainingMs:0};
      if(mode==='reopen')return {...finished,checked:40,unchanged:19,items};
      if(mode==='running')return job;
      if(mode==='error')return {...job,done:true,error:'未能核实片源'};
      return {...finished,checked:40,unchanged:40};
    }
    if(action==='cancel')return {ok:true,done:true,message:'已取消检查'};
    if(action==='status')return {...finished,checked:40,unchanged:19,items};
    if(action==='fetch')return {ok:true,message:'已加入下载任务'};
    throw Error('意外请求 '+action);
  };
  p.setDefaultTimeout(6000);
  p.on('pageerror',e=>errors.push(e.message));
  await p.route('**/*',r=>{
    const req=r.request(),{origin,pathname}=new URL(req.url());
    if(origin!==base){errors.push('站外请求');return r.abort();}
    if(pathname.startsWith('/api/offline/version')){
      if(req.method()!=='POST')errors.push('意外方法');
      return r.fulfill({json:response(pathname.split('/version')[1],req.postDataJSON())});
    }
    if(pathname.startsWith('/api/')||pathname==='/health'){
      if(pathname.startsWith('/api/offline/')&&req.method()==='POST'&&pathname!=='/api/offline/shelf')errors.push(pathname);
      return r.fulfill({json:{
        '/health':{ok:true,managementEnabled:true},'/api/sources':{active:source,sources:[{id:source,name:'红果短剧'}]},
        '/api/offline':{canManage:true,items:[library]},'/api/offline/shelf':{canManage:true,items:[library]},
        '/api/downloads':{tasks:mode==='season4'&&calls.at(-1)?.action==='fetch'?[history]:[]},'/api/home':{items:[]},'/api/for-you':{items:[]},'/api/subscriptions':{items:[]}
      }[pathname]||{}});
    }
    const file=web+(pathname==='/'?'index.html':pathname.slice(1));
    return existsSync(file)?r.fulfill({path:file}):r.abort();
  });
  const panel=p.locator('.of-dialog'),b=name=>p.getByRole('button',{name,exact:true});
  const tap=target=>phone?target.tap():target.click();
  const click=name=>tap(b(name));
  const close=()=>tap(panel.getByRole('button',{name:'关闭',exact:true}));
  const inspect='检查本季片源';
  let visitId=0;
  const visit=async(options={})=>{
    // 等前一份片库的请求完成，避免 WebKit 导航中断站内通知和日历请求。
    if(visitId)await p.waitForLoadState('networkidle');
    library={...season,...options};
    await p.goto(base+'/?case='+(++visitId)+'#offline/detail?source='+library.source+'&seriesId='+seriesId+'&tab=check');
    await p.locator('.of-tabs button[aria-pressed=true]').filter({hasText:'查缺补集'}).waitFor();
  };
  const assertSize=async(name)=>{
    const dims=await panel.evaluate(d=>[d.scrollWidth-d.clientWidth,d.querySelector('.of-panel').scrollWidth-d.querySelector('.of-panel').clientWidth,
      ...Array.from(d.querySelectorAll('.ak-versions button'),el=>44-el.getBoundingClientRect().height)]);
    assert.ok(dims.every(v=>v<=1),name+' 溢出或触控区域过小 '+dims);
    if(process.env.AIKAN_TEST_EVIDENCE){
      if(phone)await p.waitForTimeout(400); // 等触屏按钮的原生点击高亮结束。
      await p.screenshot({path:process.env.AIKAN_TEST_EVIDENCE+'/edition-'+engine.name()+'-'+width+'-'+name+'.png'});
    }
  };
  if(!phone){
    for(const options of [{source:'hema'},{sharedReadOnly:true},{active:true},{recovered:true},{external:true},{orderPending:true},
      {orderWatch:true},{archiveProtection:'frozen'},{keep:true},{merged:{id:'m',file:'合并.mp4'}}]){
      await visit(options);
      assert.equal(await b(inspect).count(),0,JSON.stringify(options));
    }
    for(const deny of ['files','download']){
      await visit();
      await p.evaluate(deny=>{window.aikanFamily.can=v=>v!==deny;},deny);
      await click('查缺补集');
      assert.equal(await b(inspect).count(),0,deny);
    }
  }
  await visit();
  assert.deepEqual(calls,[],'进入查缺补集不得自动检查');
  await click(inspect);
  await panel.getByText('已核对 5 / 40 集').waitFor();
  assert.deepEqual(calls,[{action:'check',body:{...scope,resume:true}}]);
  // 模拟隐藏标签页，恢复可见后立即同步进度。
  const hide=value=>p.evaluate(value=>{
    if(value)Object.defineProperty(document,'hidden',{configurable:true,value});
    else delete document.hidden;
    document.dispatchEvent(new Event('visibilitychange'));
  },value);
  await hide(true);await p.waitForTimeout(1930);
  assert.equal(calls.length,1);
  await hide(false);
  await panel.locator('input[type=checkbox]').first().waitFor();
  assert.deepEqual(calls.at(-1),{action:'status',body:{...scope,job:'job-1'}});
  assert.equal(await panel.locator('input:checked').count(),0);
  assert.equal(await panel.locator('input[type=checkbox]').count(),18,'blocked 和无 ref 行不可选');
  assert.ok(await b('确认替换').isDisabled());
  await panel.getByText('大小变化 · 待确认',{exact:true}).waitFor();
  await panel.getByText('无法核实集号',{exact:true}).waitFor();
  await assertSize('results');
  await tap(p.getByLabel('选择第 1 集',{exact:true}));await tap(p.getByLabel('选择第 2 集',{exact:true}));
  await click('下一页');await tap(p.getByLabel('选择第 21 集',{exact:true}));
  assert.equal(calls.length,2,'勾选不应提交');
  await panel.getByText(/成功后只保留新版，失败时原片不变/).waitFor();
  await panel.getByText(/大小变化不一定代表内容有变/).waitFor();
  await click('上一页');assert.equal(await panel.locator('input:checked').count(),2);
  await panel.getByText('已选第 1、2、21 集').waitFor();
  await assertSize('confirm');
  await click('确认替换 3 集');await panel.getByText('已提交替换',{exact:true}).waitFor();
  assert.equal(calls.length,3,'确认后直接提交一次，无版本预览或额外切换');
  await b('查看下载任务').waitFor();
  await assertSize('submitted');
  assert.deepEqual(calls.at(-1),{action:'fetch',body:{...scope,confirm:true,refs:['ref-1','ref-2','ref-21']}});
  await click('完成');await p.waitForLoadState('networkidle');
  await click(inspect);await panel.getByText('已核对 5 / 40 集').waitFor();await close();
  const n=calls.length;
  await p.waitForTimeout(1930);assert.equal(calls.length,n,'关闭后停止轮询，不自动取消');
  // 离开后任务已经完成，再打开直接展示上次对照，不需要轮询或重新检查。
  mode='reopen';await click(inspect);
  await panel.getByText(/\d+月\d+日 \d+:\d+ 检查完成/).waitFor();
  assert.equal(calls.length,n+1);
  assert.deepEqual(calls.at(-1),{action:'check',body:{...scope,resume:true}});
  assert.equal(await panel.locator('input:checked').count(),0);
  await panel.getByText(/19 集未见明显变化/).waitFor();
  await close();mode='expired';await click(inspect);
  await panel.getByText(/确认已过期/).waitFor();
  assert.equal(await panel.locator('input[type=checkbox]').count(),0);
  assert.equal(await panel.locator('.ak-ver-change').count(),20);
  assert.equal(calls.length,n+2,'只读过期结果不触发自动重检');
  mode='running';await click('重新检查');
  await panel.getByText('已核对 5 / 40 集').waitFor();
  assert.deepEqual(calls.at(-1),{action:'check',body:{...scope,refresh:true}});
  await click('取消检查');
  await panel.getByText(/已取消检查/).waitFor();
  assert.deepEqual(calls.at(-1),{action:'cancel',body:{...scope,job:'job-1'}});
  await close();mode='error';await click(inspect);await panel.getByText('未能核实片源').waitFor();
  mode='complete';await click('重新检查');await panel.getByText(/40 集未见明显变化/).waitFor();
  assert.deepEqual(calls.at(-1),{action:'check',body:{...scope,refresh:true}});
  assert.equal(await panel.locator('.ak-versions button').count(),2,'无差异也可手动重新检查');
  await close();await click(inspect);
  await panel.getByText(/40 集未见明显变化/).waitFor();
  assert.deepEqual(calls.at(-1),{action:'check',body:{...scope,resume:true}});
  await assertSize('unchanged');
  await close();
  mode='season4';
  await visit({title:'分集记录回放',seriesName:'分集记录回放',season:4,total:197,
    episodes:Array.from({length:197},(_,i)=>({...episodes[0],id:'ep'+(i+1),number:i+1,file:'S04E'+(i+1)+'.mp4'}))});
  await click(inspect);
  await panel.getByText(/195 集未见明显变化/).waitFor();
  const lines=panel.locator('.ak-ver-change');
  assert.equal(await lines.count(),2);
  for(const [i,item] of changed.entries()){
    const text=await lines.nth(i).innerText();
    for(const word of ['第 '+item.number+' 集','时长变化',...(i?['1:18.97','2:47.39','6.29 MiB','11.37 MiB']:['1:22.97','4:01.42','3.83 MiB','12.08 MiB'])])
      assert(text.includes(word),word);
  }
  assert.equal(await panel.locator('input:checked').count(),0);
  assert.equal(await panel.locator('h3').evaluate(h=>getComputedStyle(h).outlineStyle),'none');
  await panel.getByText(/时长差 ≥ 1 秒.*同档大小比本地增减 ≥ 50%/).waitFor();
  if(phone){
    await p.setViewportSize({width:320,height:680});
    await assertSize('narrow');
    await p.setViewportSize({width,height:812});
  }
  await assertSize('season4');
  await tap(p.getByLabel('选择第 168 集',{exact:true}));await tap(p.getByLabel('选择第 171 集',{exact:true}));
  await panel.getByText('已选第 168、171 集').waitFor();
  await assertSize('season4-selected');
  await click('确认替换 2 集');
  await click('查看下载任务');
  await p.waitForSelector('html[data-management=tasks]');
  assert.deepEqual(calls.at(-1),{action:'fetch',body:{...scope,confirm:true,refs:['test-168','test-171']}});
  const record=p.locator('#dlList .dlmeta').filter({hasText:'替换片源'});
  await record.waitFor();
  assert.match(await record.innerText(),/2[\/]2 集/);
  await tap(p.locator('#dlList .dl-more'));
  const log=p.locator('#dlList .dl-more-panel[open]');
  await log.getByText('下载记录',{exact:true}).waitFor();
  await log.getByText('替换片源 · 已替换第 168、171 集',{exact:true}).waitFor();
  if(process.env.AIKAN_TEST_EVIDENCE)
    await p.screenshot({path:process.env.AIKAN_TEST_EVIDENCE+'/edition-'+engine.name()+'-'+width+'-history.png'});
  assert.deepEqual(errors,[]);
  await p.close();
  console.log('PASS',engine.name(),width,'手动整季检查、关闭重进、只读过期结果、前后台与取消、时长和同档大小对照、错误重试、跨页勾选、一次确认直接替换、下载任务跳转');
}
try{for(const width of [390,1280])await test(width);}finally{await browser.close();}
