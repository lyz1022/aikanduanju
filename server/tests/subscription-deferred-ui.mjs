// node server/tests/subscription-deferred-ui.mjs [--webkit]。本地页面、真实订阅服务、内存库与合成片源，无监听端口。
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {fileURLToPath} from 'node:url';
import {chromium,webkit} from 'playwright-core';
import {createSubscriptions,subscriptionSchema} from '../subscriptions.mjs';

const root='http://localhost:18972',web=fileURLToPath(new URL('../../web/',import.meta.url));
const source='hongguo',id='7693116513452035134',title='分季订阅测试';
const episodes=Array.from({length:142},(_,i)=>({id:String(BigInt(id)+BigInt(i+1)),name:'第 '+(i+1)+' 集'}));
const base={source,id,title,episodes,lines:[{flag:'hg',name:'测试线路',episodes}],builtin:true,
  finished:true,subscriptionComplete:true,totalEpisodes:142,seasonLookupOk:true,noSeasonTable:true,seasons:[]};
let detail=base;
const db=new DatabaseSync(':memory:'),jobs=[];
db.exec('CREATE TABLE users(id INTEGER PRIMARY KEY);'+subscriptionSchema);
const subs=createSubscriptions({db,catalog:{detail:async()=>structuredClone(detail)},downloads:{
  inspectSeries:async()=>({done:episodes.map(e=>e.id),failed:[],canceled:[]}),
  create:async body=>jobs.push(body)
}});
const engine=process.argv.includes('--webkit')?webkit:chromium;
const browser=await engine.launch(engine===webkit?{}:process.env.CHROME_PATH?{executablePath:process.env.CHROME_PATH}:{channel:'chrome'});
try{
  const p=await browser.newPage({viewport:{width:320,height:568},hasTouch:true,isMobile:true,serviceWorkers:'block'});
  p.setDefaultTimeout(6000);
  const errors=[],saved=[],plans=[],prompts=[];
  let actions=['subscribe','download'],writable=true,confirm=false;
  p.on('pageerror',e=>errors.push(e.message));
  p.on('dialog',d=>{prompts.push(d.message());return confirm?d.accept():d.dismiss();});
  await p.route('**/*',async route=>{
    const req=route.request(),{origin,pathname:path}=new URL(req.url());
    if(origin!==root)return route.abort();
    if(path==='/api/subscriptions/preview'){
      const body=req.postDataJSON(),plan=await subs.preview(0,body);
      plans.push({body,plan});
      return route.fulfill({json:plan});
    }
    if(path==='/api/subscriptions'&&req.method()==='POST'){
      const body=req.postDataJSON();
      saved.push(body);
      const item=await subs.save(0,body);
      return route.fulfill({json:{item}});
    }
    if(path==='/api/subscriptions')return route.fulfill({json:{items:subs.list(0),writable}});
    if(path.startsWith('/api/')||path==='/health')return route.fulfill({json:{
      '/health':{ok:true,managementEnabled:true,familyEnabled:true},
      '/api/family/session':{enabled:true,role:'member',actions},
      '/api/sources':{active:source,sources:[{id:source,name:'红果短剧'}]},
      '/api/home':{items:[],classes:[]},
      '/api/detail':detail,'/api/downloads/local':{source,id,items:[]},'/api/downloads':{tasks:[]}
    }[path]||{}});
    const file=web+(path==='/'?'index.html':path.slice(1));
    return existsSync(file)?route.fulfill({path:file}):route.abort();
  });
  const open=async(requestedSource=detail.source)=>{
    await p.goto(root+'/?source='+requestedSource+'&id='+id);
    await p.tap('#dSubscribe');await p.waitForSelector('#subForm');
  };
  const future=p.locator('#sub-autoSeasons'),include=p.locator('#sub-includeSeasons');
  const hint=p.locator('#subSeasons'),preset=p.locator('#sub-template option[value=seasons]');
  const save=async()=>{await p.tap('#subSave');await p.locator('#subscribeModal').waitFor({state:'hidden'});};
  const expectWaiting=async()=>{
    assert(await future.isEnabled()&&await preset.isEnabled());
    assert(await include.isDisabled()&&!await include.isChecked());
    assert.match(await hint.innerText(),/红果.*分季.*首次.*新季.*下载/);
    assert.doesNotMatch(await p.locator('#subForm').innerText(),/网络异常|暂时无法核对/);
  };
  const checkPayload=body=>{
    assert.equal(body.source,source);assert.equal(body.id,id);
    assert.equal(body.autoSeasons,true);assert.equal(body.includeSeasons,false);
    assert.equal(body.confirmedSeasons,undefined);
  };
  await open();
  await expectWaiting();
  assert(!await future.isChecked());
  for(const mode of ['manual','notify']){
    await p.selectOption('#sub-delivery',mode);
    assert(await future.isDisabled()&&await include.isDisabled());
    assert.equal(await hint.textContent(),'');
  }
  await p.selectOption('#sub-delivery','auto');await expectWaiting();
  for(const [width,height] of [[320,568],[390,844],[932,430],[1024,650],[320,568]]){
    await p.setViewportSize({width,height});
    await future.scrollIntoViewIfNeeded();
    assert(await p.evaluate(()=>{
      const node=sel=>document.querySelector(sel),box=sel=>node(sel).getBoundingClientRect();
      const hint=box('#subSeasons'),toggle=box('#sub-autoSeasons'),body=box('#subScroll'),save=box('#subSave');
      return ['#subForm','#subScroll','#subSeasons'].every(s=>node(s).scrollWidth<=node(s).clientWidth+1)&&
        hint.top>=body.top-1&&hint.bottom<=body.bottom+1&&hint.right<=toggle.left&&toggle.width>=44&&
        save.top>=body.bottom&&save.bottom<=innerHeight&&
        document.elementFromPoint(toggle.x+toggle.width/2,toggle.y+toggle.height/2)===node('#sub-autoSeasons');
    }),width+'px 提示应完整可见，追季开关和保存按钮不遮挡');
  }
  await future.tap();
  await p.tap('#subSave');
  assert.match(prompts[0],/首次.*新季/);assert.equal(saved.length,0);
  confirm=true;await save();checkPayload(saved[0]);
  assert.equal(subs.list(0)[0].waitingSeasonTable,true);
  await p.tap('#dSubscribe');await p.tap('#subManage');
  const list=p.locator('#subsList');
  await list.locator('.sub-status').waitFor();
  assert.match(await list.locator('.sub-status').innerText(),/等待.*分季/);
  await p.tap('#subscriptionsModal [data-filter="等待更新"]');
  assert.equal(await list.locator('.sub-row').count(),1);
  assert.equal(await list.locator('[data-sub-action=edit]').count(),1);
  assert.match(await list.innerText(),/142 \/ 142 集/);
  assert.match(await list.innerText(),/等待红果官方关联分季/);
  assert.equal(await list.locator('[data-sub-action=check-files]').count(),0);
  const edit=async()=>{
    await list.locator('[data-sub-action=edit]').tap();
    await p.waitForFunction(()=>!document.getElementById('subSeasonCount').textContent.includes('正在核对'));
  };
  detail={...base,noSeasonTable:undefined,seasonLookupOk:false};
  await edit();
  assert(await future.isEnabled()&&await future.isChecked()&&await preset.isDisabled());
  await p.selectOption('#sub-intervalHours','12');
  await save();checkPayload(saved[1]);
  await edit();await future.tap();await save();
  assert.equal(saved[2].autoSeasons,false);
  assert(!subs.list(0)[0].waitingSeasonTable);
  await p.tap('#subscriptionsModal [data-filter="全部"]');
  for(const patch of [{id:'7700000000000000002'},{source:'hema'}]){
    detail={...base,...patch};await edit();
    assert(await future.isDisabled()&&await preset.isDisabled());
    await p.tap('#subCancel');
  }
  detail=base;await edit();
  await expectWaiting();assert(!await future.isChecked());
  console.log('PASS',engine.name(),'自定义追季、取消确认、窄屏、等待状态、查询失败时保留及手动关闭');
  await p.selectOption('#sub-template','seasons');
  await expectWaiting();assert(await future.isChecked());
  await p.tap('#subSave');await p.getByText('确认应用',{exact:true}).waitFor();
  checkPayload(plans[0].body);assert.equal(saved.length,3);
  assert.match(await p.locator('#subPreview').innerText(),/本季 142 集.*首次.*新季/);
  await save();checkPayload(saved[3]);assert.equal(saved[3].previewId,plans[0].plan.previewId);
  assert.equal(subs.list(0)[0].waitingSeasonTable,true);
  assert.equal(prompts.length,2);
  subs.remove(0,source,id);
  for(const patch of [{noSeasonTable:undefined},{noSeasonTable:'true'},{seasonLookupOk:false},{seasonLookupOk:undefined},
    {numberConflict:true},{countDisputed:true},{directoryPending:true},{provisional:true},{source:'hema'},{builtin:false},
    {id:'7700000000000000002'},{episodes:[]},{builtin:undefined},{seasons:[{id,season:1,episodes:142}]}]){
    detail={...base,...patch};await open();
    assert(await future.isDisabled()&&await include.isDisabled()&&await preset.isDisabled(),JSON.stringify(patch));
    assert.doesNotMatch(await hint.textContent(),/首次/);
  }
  detail=base;await open('hema');
  assert(await future.isDisabled()&&await preset.isDisabled());
  detail={...base,noSeasonTable:undefined,seasons:[{id,season:1,episodes:142},{id:'7700000000000000002',season:2,episodes:20}]};
  await open();
  assert(await future.isEnabled()&&await include.isEnabled()&&await preset.isEnabled());
  assert.match(await p.locator('#subSeasonCount').innerText(),/另有 1 季，共 20 集/);
  assert.doesNotMatch(await hint.textContent(),/首次/);
  detail=base;writable=false;await open();
  assert(await future.isDisabled()&&await p.isDisabled('#subSave'));
  writable=true;actions=['subscribe'];await open();
  assert(await future.isDisabled()&&await preset.isDisabled()&&await include.isDisabled());
  assert.equal(await p.inputValue('#sub-delivery'),'notify');
  actions=['download'];await p.goto(root+'/?source='+source+'&id='+id);
  await p.locator('#dEps .ep').first().waitFor();
  assert(!await p.isVisible('#dSubscribe')&&!await p.isVisible('#navSubs'));
  assert.equal(saved.length,4);
  assert.deepEqual(jobs,[]);
  assert.deepEqual(errors,[]);
  console.log('PASS',engine.name(),'模板预览及提交、未核实空表、异常、普通季表和权限');
}finally{await browser.close();subs.stop();db.close();}
