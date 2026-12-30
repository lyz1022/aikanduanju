// 管理弹窗端到端回放。真实本机账号、独立临时库，拦截目录和写请求，不连接 GitHub 或平台。
// node server/tests/source-hub-ui.mjs [--webkit]
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {chromium,webkit} from 'playwright-core';
import {SourceManager} from '../sources/manager.mjs';
import {setup} from './release24-acl-fixture.mjs';

const engine=process.argv.includes('--webkit')?webkit:chromium;
const app=await setup({accounts:true});
const faults=[], shots=process.env.AIKAN_HUB_SHOTS;
const hosts=['a','b','c','d'].map(id=>'https://'+id+'.example.invalid');
const primary=hosts[0],publisher='https://publish.example.invalid';
const health={stages:Object.fromEntries(['catalog','poster','stream','disk'].map(k=>[k,{samples:10,successRate:90}]))};
const now=Date.now();
let browser;
function directory(){
  const source=(id,name,extra={})=>{
    const settings={timeoutMs:9000,localFirst:true,...(id==='huangguo'&&{
      primary,publisher,trusted:hosts,publishers:[publisher],backups:hosts.slice(1,3),autoSwitch:true,autoReturn:true
    })};
    return {id,name,installed:true,version:'2.6.1',availableVersion:'2.6.1',mode:'auto',status:'idle',compatible:true,
      lastCheckAt:now,nextCheckAt:now+86400000,adult:false,disabled:false,updateAvailable:false,health,
      capabilities:{routes:id==='huangguo',timeout:true,disable:id!=='hongguo'},
      settings,defaults:structuredClone(settings),log:[{at:now,action:'reverted',version:'2.6.2',message:'试运行失败'}],
      versions:[{version:'2.6.1',active:true},
        {version:'2.6.0',changelog:'修复线路选择'},{version:'2.5.0',builtin:true}],...extra};
  };
  return {enabled:true,scheduler:true,intervalHours:24,abnormalMinutes:30,lastCheckAt:now,sources:[
    source('hongguo','红果短剧',{status:'insufficient',probe:{action:'apply',status:'insufficient',reason:'preview',
      samples:6,skipped:6,reused:0,poolSize:2,at:now,message:'可验证样本不足（仅提供预告或试看），当前版本不变。请稍后重试。',
      rawError:'https://private.invalid/path?token=SECRET',title:'保密剧名'}}),
    source('hema','河马剧场',{status:'available',updateAvailable:true,availableVersion:'2.6.2',changelog:'修复首页 <script>unsafe()</script>'}),
    source('huangguo','分级站点',{adult:true,abnormal:true,custom:true,health:{...health,incidentOpen:false,
      posterProbe:{status:'failed',incidentOpen:true,checkedAt:now,nextAt:now+3600000,samples:3,lastFailure:'海报获取失败'}}}),
    source('niuniu','已归档'),
    source('reviewed','新来源',{installed:false,version:'',versions:[],changelog:'新增已审核来源'}),
    source('disabled','离线站点',{disabled:true}),
    source('broken','目录异常',{status:'failed',lastError:'未通过校验',
      probe:{action:'apply',status:'failed',reason:'timeout',at:now,message:'请求超时，请检查线路后重试。'}}),
    source('future','需要升级应用',{status:'incompatible',compatible:false,updateAvailable:true})
  ]};
}
async function exercise(width,height,adult,role='admin'){
  const p=await browser.newPage({viewport:{width,height},hasTouch:width<1024,serviceWorkers:'block',
    colorScheme:width===320||width===768?'dark':'light'});
  p.setDefaultTimeout(6500);
  p.on('pageerror',e=>faults.push(e.message));
  const hub=directory(), writes=[];
  let offline=false,legacy=false;
  await p.addInitScript(({token,adult})=>{
    localStorage.setItem('hg_user_token',token);
    localStorage.setItem('hg_adult_enabled_v1',adult?'1':'0');
  },{token:app.actors[role].token,adult});
  await p.route('**/*',async route=>{
    const req=route.request(),url=new URL(req.url());
    if (url.origin!==app.base) {faults.push('不允许访问外网');return route.abort();}
    if (url.pathname==='/api/sources' && url.searchParams.has('health')){
      if (legacy) return route.continue();
      const sources=hub.sources.filter(s=>s.installed&&!s.disabled).map(s=>({id:s.id,name:s.name,builtin:true,adult:s.adult}));
      return route.fulfill({json:{sources,active:'hongguo',hub}});
    }
    if (url.pathname==='/api/sources/hub' && req.method()==='POST'){
      const body=req.postDataJSON(),{action,id}=body;
      writes.push(body);
      if (offline) return route.fulfill({status:503,json:{error:'暂时不可用'}});
      const s=hub.sources.find(s=>s.id===id);
      if (action==='mode') s.mode=body.mode;
      if (action==='test') {
        s.probe={action:'test',status:'passed',reason:'',samples:1,skipped:0,reused:1,poolSize:3,at:now,
          message:'样本验证通过，已复核历史样本。'};
        s.status='passed';
      }
      if (action==='disable') s.disabled=true;
      if (action==='enable') s.disabled=false;
      if (action==='install') s.installed=true;
      if (action==='configure') {s.settings={...s.settings,...body.settings};s.custom=true;}
      if (action==='defaults') {s.settings=s.defaults;s.custom=false;}
      if (action==='apply') hub.sources.filter(x=>(!id || x===s) && x.compatible && x.updateAvailable)
        .forEach(x=>{x.version=x.availableVersion;x.updateAvailable=false;x.status='updated';});
      const results=(s?[s]:hub.sources.filter(x=>x.installed&&!x.disabled))
        .map(x=>({id:x.id,status:x.status,message:action==='test'?'试连成功':'操作完成'}));
      return route.fulfill({json:{ok:true,hub,results}});
    }
    if (url.pathname==='/api/sources/hema/log') return route.fulfill({json:{log:['运行日志样本']}});
    if (url.pathname==='/api/sources/hema/health') return route.fulfill({json:{ok:true,items:2,ms:12,health}});
    if (url.pathname.startsWith('/api/sources/')) {faults.push(url.pathname);return route.abort();}
    return route.continue();
  });
  await p.goto(app.base);
  await p.waitForSelector('html[data-account-only=true]:not([data-account-check])');
  const pref=p.locator('#inboxKinds input[value=hub]'), choice=p.locator('#inboxKind option[value=hub]');
  assert.equal(await pref.count(),role==='admin'?1:0);
  assert.equal(await choice.count(),role==='admin'?1:0);
  if (role==='admin' && width===390) {
    await p.click('#btnMobileMenu');
    await p.click('#mobileProfile [data-profile-action=btnInbox]');
    await p.selectOption('#inboxKind','hub');
    const notice=p.locator('#inboxList .inbox-open');
    await notice.waitFor();
    assert.match(await notice.innerText(),/数据源更新/);
    assert.match(await notice.innerText(),/红果短剧/);
    await p.click('#inboxPrefsToggle');
    const wasEnabled=await pref.isChecked();
    await pref.setChecked(!wasEnabled);
    await p.click('#inboxSave');
    await p.locator('#inboxFeed').waitFor();
    await p.waitForFunction(()=>!document.querySelector('#inboxDialog').hasAttribute('aria-busy'));
    const data=(await app.req(app.actors.admin,'inbox?adult=0')).data;
    assert.equal(data.prefs.muted.includes('hub'),wasEnabled);
    await notice.click();
    await p.locator('#manageModal .hub-row').first().waitFor();
    await p.locator('#btnManageClose').click();
  }
  await p.click(width<=680?'#btnMobileMenu':'#btnMenuAccount');
  await p.click(width<=680?'#mobileProfile [data-profile-action=btnSettings]':'#btnSettings');
  await p.locator('#settings').waitFor();
  const entry=p.locator('#btnSettingsSources'), panel=p.locator('#manageModal');
  if (role!=='admin'){
    assert(!await entry.isVisible());
    await entry.evaluate(el=>el.click());
    assert(!await panel.isVisible());assert.equal(writes.length,0);
    return p.close();
  }
  const open=async()=>{await entry.click();await panel.locator('.hub-row').first().waitFor();};
  const row=id=>panel.locator('[data-source="'+id+'"]');
  const filter=id=>panel.locator('[data-filter="'+id+'"]');
  const cmd=(scope,id)=>scope.locator('[data-action="'+id+'"]');
  const tab=id=>panel.locator('[data-section="'+id+'"]');
  const bulk=panel.locator('.hub-bulk'), prompt=panel.locator('.hub-prompt');
  const confirm=()=>prompt.getByRole('button',{name:/^确认/}).click();
  const ready=()=>p.waitForSelector('#manageModal #srcList:not([aria-busy]) .hub-row',{state:'attached'});
  const expectWrite=async(action,id)=>{
    await ready();assert.equal(writes.at(-1).action,action);
    assert.equal(writes.at(-1).id,id);assert.equal(writes.at(-1).adult,adult);
  };
  const layout=async name=>{
    const issues=await panel.evaluate(root=>{
      const bad=[];
      for (const e of root.querySelectorAll('.modal-box,.srclist,.hub-tabs,.hub-row,.hub-panel,.hub-field,.hub-backup,.modal-actions,.hub-prompt,.hub-actions,.hub-probe,.hub-probe-heading,.hub-probe-stats,button')){
        const box=e.getBoundingClientRect();
        if (!box.width) continue;
        if (e.scrollWidth>e.clientWidth+1 || box.left<0 || box.right>innerWidth || (e.tagName==='BUTTON' && box.height<43))
          bad.push([e.className,e.scrollWidth,e.clientWidth,box.left,box.right,box.height]);
      }
      return bad;
    });
    assert.deepEqual(issues,[],name+' '+width+'px 不能横向溢出或缩小点击区域 '+JSON.stringify(issues));
    if (shots) await p.screenshot({path:join(shots,[engine.name(),width,name].join('-')+'.png')});
  };
  await open();
  assert.equal(await panel.locator('.hub-row').count(),adult?7:6);
  assert.equal(await row('niuniu').count(),0);
  assert.equal(await row('huangguo').count(),adult?1:0);
  assert.match(await panel.innerText(),/每天检查一次.*30 分钟/);
  assert(!await panel.locator('#updateAllSources').isVisible());
  assert.equal(await panel.locator('.hub-row .src-report').count(),adult?5:4);
  await layout('overview');
  assert.equal(await panel.locator('.hub-tabs .hub-tab').evaluateAll(tabs=>new Set(tabs.map(t=>t.offsetTop)).size),1);
  await filter('insufficient').click();
  assert.equal(await panel.locator('.hub-row').count(),1);
  const waiting=row('hongguo');
  await waiting.locator('.hub-manage').click();
  assert.match(await waiting.innerText(),/源包更新预检 · 样本不足/);
  assert.match(await waiting.innerText(),/仅提供预告或试看.*当前版本不变/);
  assert.deepEqual(await waiting.locator('.hub-probe-stats span').allTextContents(),['本次检查 6 部','跳过 6 部','复核旧样本 0 部','近 7 天已核实 2 部']);
  assert.doesNotMatch(await waiting.innerText(),/来源异常|更新失败|私人|保密剧名|SECRET|private.invalid/);
  await layout('insufficient');
  await filter('abnormal').click();assert.equal(await panel.locator('.hub-row').count(),adult?3:2);
  assert.equal(await waiting.count(),0);
  await row('broken').locator('.hub-manage').click();
  assert.match(await row('broken').innerText(),/源包更新预检 · 未通过/);
  await layout('failed');
  if (adult) {
    const poster=row('huangguo');
    assert.match(await poster.innerText(),/海报异常/);
    assert.doesNotMatch(await poster.innerText(),/来源异常/);
    await poster.locator('.src-report summary').click();
    assert.match(await poster.innerText(),/海报抽检 · 异常 · 3 部[\s\S]*上次抽检[\s\S]*海报获取失败[\s\S]*下次抽检/);
    await layout('poster');
  }
  await filter('disabled').click();assert.equal(await row('disabled').count(),1);
  await filter('available').click();assert.equal(await row('hema').count(),1);
  await row('hema').locator('.hub-manage').click();
  assert.match(await panel.innerText(),/<script>unsafe/);
  assert.equal(await panel.locator('script').count(),0);
  await layout('settings');
  const source=row('hema');
  assert.equal(await source.locator('.hub-probe').count(),0);
  await source.getByRole('button',{name:'自检'}).click();
  await source.locator('.srchealth.ok').waitFor();
  await source.getByRole('button',{name:'运行日志'}).click();
  await source.getByText('运行日志样本').waitFor();
  await cmd(source,'apply').click();await prompt.getByText('取消').click();assert.equal(writes.length,0);
  await cmd(source,'mode').selectOption('pinned');await expectWrite('mode','hema');
  assert.equal(await cmd(source,'apply').count(),0);assert(await cmd(bulk,'apply').isDisabled());
  await cmd(source,'mode').selectOption('manual');await expectWrite('mode','hema');
  await tab('versions').click();
  assert.match(await source.innerText(),/修复线路选择/);
  assert.match(await source.innerText(),/异常自动回退.*试运行失败/);
  await layout('versions');
  await cmd(source,'rollback').click();await confirm();await expectWrite('rollback','hema');
  assert.equal(writes.at(-1).version,'2.6.0');
  await cmd(source,'reset').click();await confirm();await expectWrite('reset','hema');
  await filter('all').click();
  if (adult){
    const routed=row('huangguo');
    await routed.locator('.hub-manage').click();await tab('routes').click();
    await routed.locator('[aria-label=主站]').selectOption(hosts[1]);
    await layout('order');
    await routed.getByRole('button',{name:'上移备用线路 2'}).click();
    await routed.getByRole('button',{name:'添加备线'}).click();
    await routed.getByRole('button',{name:'移除备用线路 3'}).click();
    await routed.getByLabel('自动换线',{exact:true}).uncheck();
    await routed.getByLabel('主站恢复后自动回切').uncheck();
    const timeout=routed.locator('[name=timeoutMs]');await timeout.fill('500');
    const count=writes.length;
    await cmd(routed,'configure').click();assert.equal(writes.length,count);
    await timeout.fill('15000');await layout('routes');
    await cmd(routed,'test').click();await expectWrite('test','huangguo');
    assert.match(await panel.innerText(),/试连成功/);
    assert.deepEqual(writes.at(-1).settings,{primary:hosts[1],publisher,backups:[hosts[2],hosts[0]],
      autoSwitch:false,autoReturn:false,localFirst:true,timeoutMs:15000});
    await cmd(routed,'configure').click();await expectWrite('configure','huangguo');
    assert.deepEqual(writes.at(-1).settings,writes.at(-2).settings);
    await cmd(routed,'defaults').click();await confirm();await expectWrite('defaults','huangguo');
    assert.equal(await timeout.inputValue(),'9000');
  }
  await row('hongguo').locator('.hub-manage').click();
  assert.equal(await cmd(row('hongguo'),'disable').count(),0);
  await tab('routes').click();
  assert.equal(await row('hongguo').locator('[aria-label=主站]').count(),0);
  await cmd(row('hongguo'),'test').click();await expectWrite('test','hongguo');
  assert.deepEqual(writes.at(-1).settings,{timeoutMs:9000,localFirst:true});
  assert.equal(await filter('insufficient').count(),0);
  assert.match(await waiting.innerText(),/线路试连 · 通过/);
  assert.doesNotMatch(await waiting.innerText(),/源包更新预检|样本不足/);
  await layout('tested');
  await cmd(row('reviewed'),'install').click();await confirm();await expectWrite('install','reviewed');
  await source.locator('.hub-manage').click();
  await cmd(source,'disable').click();await confirm();await expectWrite('disable','hema');
  await filter('disabled').click();await cmd(source,'enable').click();await expectWrite('enable','hema');
  await filter('all').click();
  offline=true;
  await cmd(row('hongguo'),'check').click();await expectWrite('check','hongguo');
  assert.match(await panel.innerText(),/暂时不可用/);offline=false;
  await cmd(bulk,'check').click();await expectWrite('check');
  await cmd(adult?bulk:source,'apply').click();await layout('confirm');await confirm();
  await expectWrite('apply',adult?undefined:'hema');
  assert.equal(await cmd(source,'apply').count(),0);
  await panel.locator('#btnManageClose').click();
  await open();assert.equal(await panel.locator('.hub-panel').count(),0);
  await p.keyboard.press('Escape');await panel.waitFor({state:'hidden'});
  legacy=true;
  await entry.click();await panel.locator('.srcrow').first().waitFor();
  assert(await panel.locator('#updateAllSources').isVisible());
  assert(!await panel.locator('.hub-tabs').isVisible());
  await p.close();
  console.log('PASS',engine.name(),width+'×'+height,'来源更新、分级、试连、版本操作与管理入口');
}

// 在同一临时账号站接入真实出厂目录和 HTTP 接口。仅上游清单与试播结果使用本机回放。
async function installed(){
  const factory=JSON.parse(readFileSync(new URL('../sources/hub-factory.json',import.meta.url)));
  const builtinDir=fileURLToPath(new URL('../../sources/builtin',import.meta.url));
  const probes=[];
  const manager=new SourceManager({builtinDir,dataDir:join(app.root,'hub'),
    disabledSources:'duanju-one,heitao,jinguoduanju,xingya,yeguo,huangdou',
    hub:{version:'2.6.0',factory,fetch:async()=>({raw:Buffer.from(factory.manifest)}),
      probe:async spec=>{probes.push(spec.id);return {catalog:true,detail:true,stream:true};}}});
  Object.assign(app.sources,{hub:manager.hub,list:options=>manager.list(options),get:id=>manager.get(id)});
  try {
    const limited=await app.req(app.actors.member,'sources?health=1');
    assert.equal(limited.data.hub,undefined);
    for(const adult of [false,true]){
      const p=await browser.newPage({viewport:{width:390,height:844},serviceWorkers:'block'});
      p.setDefaultTimeout(6500);
      p.on('pageerror',e=>faults.push(e.message));
      await p.route('**/*',r=>{
        if(new URL(r.request().url()).origin===app.base)return r.continue();
        faults.push('不允许访问外网');return r.abort();
      });
      await p.addInitScript(({token,adult})=>{
        localStorage.setItem('hg_user_token',token);
        localStorage.setItem('hg_adult_enabled_v1',adult?'1':'0');
      },{token:app.actors.admin.token,adult});
      await p.goto(app.base+'/?manage=1');
      const rows=p.locator('#srcList .hub-row');
      await rows.first().waitFor();
      assert.equal(await rows.count(),adult?9:6);
      const source=rows.filter({has:p.locator('.srcid',{hasText:adult?'huangguo':'hongguo'})});
      await source.locator('[data-action=check]').click();
      await p.locator('#sourceStatus',{hasText:'未发现更新'}).waitFor();
      await source.locator('.hub-manage').click();
      await source.locator('[data-action=mode]').selectOption('notify');
      await p.locator('#sourceStatus',{hasText:'已保存更新方式'}).waitFor();
      await source.locator('[data-section=routes]').click();
      await source.locator('[name=timeoutMs]').fill('12345');
      await source.locator('[data-action=configure]').click();
      await p.locator('#sourceStatus',{hasText:'已保存配置'}).waitFor();
      const id=adult?'huangguo':'hongguo';
      assert.equal(manager.hub.describe(id).settings.timeoutMs,12345);
      assert.equal(manager.hub.describe(id).mode,'notify');
      await p.close();
    }
    assert.deepEqual(probes,['hongguo','huangguo']);
    console.log('PASS',engine.name(),'真实出厂目录、账号权限、检查、配置与本机保存');
  } finally {manager.close();}
}
try {
  app.inbox.inbox.record({kind:'hub',source:'hongguo',reason:'updated',version:'2.6.1',sequence:1});
  app.inbox.inbox.record({kind:'hub',source:'huangguo',reason:'failed',version:'2.6.1',sequence:1,adult:true});
  const member=(await app.req(app.actors.member,'inbox?adult=1')).data;
  assert(!member.items.some(m=>m.kind==='hub'));
  browser=await engine.launch(engine===chromium?{channel:'chrome'}:{});
  for (const [w,h,adult] of [[320,640,true],[390,844,false],[768,1024,true],[844,390,true],[1440,900,false]]) await exercise(w,h,adult);
  await exercise(390,844,false,'member');
  await installed();
  assert.deepEqual(faults,[]);
} finally {
  await browser?.close();await app.close();
}
