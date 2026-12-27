// node server/tests/subscription-layout.mjs，传入 --webkit 可用 WebKit 复核。所有接口均在本地模拟。
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {chromium,webkit} from 'playwright-core';

const root='http://localhost:18896';
const web=fileURLToPath(new URL('../../web/',import.meta.url));
const items=Array.from({length:25},(_,i)=>({
  source:'hongguo',id:String(i+1),title:'年少不知愁滋味，归来仍是少年 第十二季',
  enabled:true,quality:'best',intervalHours:6,fillMissing:true,retryFailed:true,
  mergeOnFinish:true,keepEpisodes:true,autoUpdate:true,seasonSupported:true,
  policy:{scope:'site',reason:'按订阅设置下载',actions:{autoUpdate:true,fillMissing:true,autoSeasons:false},excluded:3},
  total:600,done:45,status:'waiting',message:'等待下一次检查',
  seasons:[{id:String(i+1),season:1,episodes:5},{id:'88',season:2,episodes:320}]
}));
const episodes=[{id:'a',name:'第 1 集'}];
const detail={...items[0],id:'88',title:items[0].title.repeat(3),
  episodes,lines:[{flag:'test',name:'测试线路',episodes}]};
const engine=process.argv.includes('--webkit')?webkit:chromium;
const browser=await engine.launch(engine===webkit?{}:process.env.CHROME_PATH?
  {executablePath:process.env.CHROME_PATH}:{channel:'chrome'});
try{
  const p=await browser.newPage({viewport:{width:1024,height:650},hasTouch:true,isMobile:true,serviceWorkers:'block'});
  p.setDefaultTimeout(5500);
  const errors=[],saved=[],plans=[];
  p.on('pageerror',e=>errors.push(e.message));
  await p.route('**/*',route=>{
    const req=route.request(),u=new URL(req.url()),path=u.pathname;
    if(u.origin!==root)return route.abort();
    if(path==='/api/subscriptions/preview'){
      const body=req.postDataJSON();plans.push(body);
      return route.fulfill({json:{policy:{reason:'只发送站内提醒',notice:'站点共享订阅仍在执行',actions:{},excluded:1},
        previewId:'confirmation-1',episodes:600,additional:0,seasons:1}});
    }
    if(path==='/api/subscriptions'&&req.method()==='POST'){
      const item=req.postDataJSON();
      saved.push(item);
      return route.fulfill({json:{item}});
    }
    if(path.startsWith('/api/')||path==='/health')return route.fulfill({json:{
      '/health':{ok:true,managementEnabled:true},
      '/api/sources':{active:'hongguo',sources:[{id:'hongguo',name:'红果短剧'}]},
      '/api/home':{items:[],classes:[]},'/api/subscriptions':{items,writable:true},
      '/api/detail':detail,'/api/downloads/local':{source:detail.source,id:detail.id,items:[]}
    }[path]||{}});
    const file=web+(path==='/'?'index.html':path);
    return existsSync(file)?route.fulfill({path:file}):route.abort();
  });
  const hit=async selector=>{
    const el=p.locator(selector);
    await el.scrollIntoViewIfNeeded();
    assert(await el.evaluate(e=>{
      const r=e.getBoundingClientRect();
      return e.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));
    }),selector+' 被遮挡');
  };
  const bounds=()=>p.evaluate(()=>{
    const box=sel=>document.querySelector(sel).getBoundingClientRect();
    const form=box('#subForm'),body=box('#subScroll'),footer=box('#subForm .modal-actions');
    return {top:form.top,bottom:form.bottom,buttons:footer.top,
      fits:form.top>=0 && form.bottom<=innerHeight && body.height>60 &&
        body.top>=box('#subForm .sub-header').bottom-1 &&
        body.bottom<=box('#subImpact').top+1 && box('#subImpact').bottom<=footer.top+1 &&
        footer.bottom<=form.bottom && document.querySelector('#subForm').scrollTop===0};
  });
  await p.goto(root);
  await p.waitForSelector('#btnHome[aria-current=page]',{state:'attached'});
  await p.tap('#navSubs');
  const edit=p.locator('.sub-actions button').first();
  await edit.tap();
  await p.locator('#subSave').waitFor();
  for(const [width,height] of [[1024,650],[1180,820],[768,1024],[1024,768],[980,560],[932,430],[390,844],[1024,650]]){
    await p.setViewportSize({width,height});
    await p.waitForFunction(([w,h])=>innerWidth===w&&innerHeight===h,[width,height]);
    const before=await bounds();
    assert(before.fits);
    for(const id of ['template','delivery','enabled','intervalHours','quality','autoUpdate','fillMissing','retryFailed',
      'includeSeasons','autoSeasons','mergeOnFinish','keepEpisodes'])await hit('#sub-'+id);
    await hit('#subCancel');await hit('#subSave');
    assert.deepEqual(await bounds(),before,'滚动内容不得移动操作区');
    console.log('PASS',engine.name(),width,height,'所有控件可点，按钮区域稳定');
  }
  await p.setViewportSize({width:1024,height:560});
  const keep=p.locator('#sub-keepEpisodes');
  await p.locator('#subKeepRow .option-help').tap();
  await p.locator('#optionTooltip').waitFor();
  assert(await keep.isChecked());
  await keep.tap();assert(!await keep.isChecked());
  await keep.tap();
  await p.tap('#subCancel');
  await edit.tap();
  assert.equal(await p.locator('#subScroll').evaluate(e=>e.scrollTop),0);
  await p.tap('#subCancel');
  items[0].seasons.splice(1,1,{id:'88',season:2,playable:false,episodes:0,status:'待上线'});
  items[0].seasons[0].season=1;
  detail.seasons=items[0].seasons;
  detail.id=items[0].id;
  await p.reload();
  await p.waitForSelector('#btnHome[aria-current=page]',{state:'attached'});
  await p.tap('#navSubs');await edit.tap();
  await p.waitForSelector('#sub-autoSeasons:enabled',{state:'attached'});
  assert.ok(!await p.locator('#sub-template option[value=seasons]').isDisabled());
  assert.ok(await p.locator('#sub-includeSeasons').isDisabled());
  assert.equal(await p.locator('#subRules').count(),0);
  assert.doesNotMatch(await p.locator('#subscribeModal').innerText(),/生效规则|追新集开|排除 3 集/);
  await p.selectOption('#sub-template','notify');
  assert.equal(await p.inputValue('#sub-delivery'),'notify');
  assert.ok(await p.locator('#sub-autoUpdate').isDisabled());
  await p.tap('#subSave');
  await p.getByText('确认应用',{exact:true}).waitFor();
  assert.equal(saved.length,0);assert.equal(plans.length,1);
  assert.match(await p.locator('#subPreview').innerText(),/600 集/);
  assert.match(await p.locator('#subPreview').innerText(),/共享订阅/);
  assert.match(await p.locator('#subPreview').innerText(),/空间未知/);
  assert.match(await p.locator('#subImpact').innerText(),/站内提醒/);
  assert.doesNotMatch(await p.locator('#subPreview').innerText(),/追新集关|补集关|生效规则/);
  await p.selectOption('#sub-intervalHours','3');
  assert.ok(!await p.locator('#subPreview').isVisible());
  await p.tap('#subCancel');await edit.tap();
  await p.tap('#sub-retryFailed');
  await p.tap('#subSave');
  await p.locator('#subsClose').waitFor();
  assert.equal(saved.length,1);assert.equal(saved[0].retryFailed,false);
  await p.tap('#subsClose');
  detail.id='88';detail.seasons=[{id:'88',season:1,episodes:1}];
  await p.goto(root+'/?source=hongguo&id=88');
  await p.tap('#dSubscribe');
  await p.tap('#sub-mergeOnFinish');
  await hit('#sub-keepEpisodes');await hit('#subSave');
  assert((await bounds()).fits);
  await p.tap('#subSave');
  await p.locator('#subscribeModal').waitFor({state:'hidden'});
  assert.equal(saved.length,2);assert.equal(saved[1].id,'88');
  await p.tap('#dSubscribe');
  await p.selectOption('#sub-template','new');
  assert.equal(await p.locator('#sub-fillMissing').isChecked(),false);
  await p.tap('#subSave');await p.getByText('确认应用',{exact:true}).waitFor();
  await p.tap('#subSave');await p.locator('#subscribeModal').waitFor({state:'hidden'});
  assert.equal(saved.length,3);assert.equal(saved[2].previewId,'confirmation-1');
  assert.equal(saved[2].delivery,'auto');assert.equal(saved[2].template,'new');
  assert.deepEqual(errors,[]);
  console.log('PASS 帮助、开关、返回、重新编辑、保存和长剧名新增订阅');
}finally{await browser.close();}
