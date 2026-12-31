// node server/tests/transcode-settings-ui.mjs [--webkit]
// 临时账号和片库。硬件响应由浏览器模拟，不在宿主机试转或更改真实配置。
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {chromium,webkit} from 'playwright-core';
import {setup} from './release24-acl-fixture.mjs';

const engine=process.argv.includes('--webkit')?webkit:chromium;
const app=await setup({accounts:true}),errors=[];
const available={available:true,transcode:true,reason:''};
const unsupported={available:false,transcode:false,reason:'当前驱动未通过此格式检测'};
const decodeOnly={available:true,transcode:false,reason:'解码通过，转为 H.264 未通过'};
const formats={
  h264_8:{vaapi:available,qsv:unsupported,decoder:'vaapi',encoder:'vaapi'},
  hevc_8:{vaapi:available,qsv:unsupported,decoder:'vaapi',encoder:'vaapi'},
  hevc_10:{vaapi:decodeOnly,qsv:unsupported,decoder:'software',encoder:'vaapi'},
  vvc:{vaapi:unsupported,qsv:unsupported,decoder:'software',encoder:'vaapi'},
};
const result={checkedAt:Date.now(),vaapi:available,hevc:available,
  device:{model:'模拟显卡',vendor:'测试厂商',driver:'合成驱动'},formats,
  qsv:{available:false,reason:'当前设备不支持 QSV 编码'}};
const route='/api/admin/transcode-settings';
let browser;
async function check(width,height,role='admin'){
  const mobile=width<=680;
  const p=await browser.newPage({viewport:{width,height},hasTouch:mobile,serviceWorkers:'block',
    colorScheme:[360,768].includes(width)?'dark':'light'});
  p.setDefaultTimeout(6000);
  p.on('pageerror',e=>errors.push(e.message));
  const requests=[];
  let status=200;
  const state={mode:'inherit',hevc:false,hevcEnabled:true,deployment:{encoder:'vaapi',hevc:true},
    current:{configured:'vaapi',active:'vaapi',hevcDecoder:'vaapi',vvcDecoder:'software',reason:''},capabilities:null};
  await p.route('**/*',async r=>{
    const req=r.request(),url=new URL(req.url());
    if(url.origin!==app.base){errors.push('非本机请求');return r.abort();}
    if(url.pathname!==route)return r.continue();
    const body=req.method()==='GET'?null:req.postDataJSON();
    requests.push(body||'GET');
    if(status!==200)return r.fulfill({status,json:{error:'当前设备未通过试转',code:'BAD_INPUT'}});
    if(body?.action==='probe')state.capabilities=result;
    if(body?.action==='save'){
      state.mode=body.mode;state.hevc=body.hevc;
      if(body.mode==='x264')state.current={configured:'x264',active:'x264',hevcDecoder:'software',vvcDecoder:'software'};
      if(body.mode==='adaptive')state.current={configured:'adaptive',active:'vaapi',formats};
    }
    return r.fulfill({json:state});
  });
  await p.addInitScript(t=>localStorage.setItem('hg_user_token',t),app.actors[role].token);
  await p.goto(app.base);
  await p.waitForSelector('html[data-account-only=true]:not([data-account-check])');
  const click=s=>mobile?p.tap(s):p.click(s);
  await click(mobile?'#btnMobileMenu':'#btnMenuAccount');
  await click(mobile?'#mobileProfile [data-profile-action=btnSettings]':'#btnSettings');
  await p.waitForSelector('#settings');
  const button='#btnTranscodeSettings',dialog='#transcodeDialog',mode='#transcodeMode',toggle='#transcodeHevc';
  const idle=()=>p.waitForSelector('#transcodeMode:enabled');
  const flag=()=>p.getAttribute(toggle,'aria-checked');
  const picture=async name=>{
    if(process.env.TC_UI_SHOTS)await p.screenshot({path:join(process.env.TC_UI_SHOTS,engine.name()+'-'+width+'-'+name+'.png')});
  };
  const layout=async()=>{
    const failures=await p.locator(dialog).evaluate(el=>{
      const bad=[];
      for(const n of [el,...el.querySelectorAll('.ac-content,header,.ac-actions,.tc-row,.ac-field,button,select,dt,dd,li,th,td,summary')]){
        const b=n.getBoundingClientRect();
        if(!b.width)continue;
        if(b.left<0||b.right>innerWidth+1||n.scrollWidth>n.clientWidth+1||
          (n.matches('button,select,summary')&&(b.height<43.5||b.width<43.5))||
          (n.matches('header,.ac-actions')&&(b.top<0||b.bottom>innerHeight+1)))bad.push(n.id||n.className||n.nodeName);
      }
      return bad;
    });
    assert.deepEqual(failures,[],width+'px 弹窗有溢出或触控区域过小 '+JSON.stringify(failures));
  };
  const largeText=async()=>{
    const restore=await p.locator(dialog).evaluateHandle(root=>{
      const items=[...root.querySelectorAll('*')].filter(n=>n instanceof HTMLElement)
        .map(n=>[n,n.style.fontSize,parseFloat(getComputedStyle(n).fontSize)]);
      for(const [n,,size] of items)n.style.fontSize=size*2+'px';
      return ()=>{for(const [n,old] of items)n.style.fontSize=old;};
    });
    try{await layout();await picture('large');}
    finally{await restore.evaluate(reset=>reset());await restore.dispose();}
  };
  assert.deepEqual(requests,[],'打开设置时不预读或探测硬件');
  if(role!=='admin'){
    assert(!await p.isVisible(button));
    await p.evaluate(()=>['btnTranscodeSettings','transcodeProbe','transcodeSave'].forEach(id=>document.getElementById(id).click()));
    assert(!await p.isVisible(dialog));assert.deepEqual(requests,[]);
    await p.close();return;
  }
  const depth=await p.evaluate(()=>history.state.index);
  await click(button);await idle();
  assert.deepEqual(requests,['GET']);assert.equal(await p.inputValue(mode),'inherit');
  assert.equal(await p.textContent('#transcodeStatus'),'');
  assert.equal(await flag(),'true');assert(await p.isDisabled(toggle));assert(await p.isDisabled('#transcodeSave'));
  await layout();await picture('default');
  await p.selectOption(mode,'adaptive');
  assert(!await p.isVisible(toggle));assert(!await p.isVisible('#transcodePreview'));
  assert.match(await p.innerText('#transcodeHelp'),/可先检测设备/);
  assert.deepEqual(requests,['GET'],'未检测时切换策略不主动试转');
  await p.selectOption(mode,'auto');await click(toggle);
  assert.equal(await flag(),'true');
  await click('#transcodeProbe');await idle();
  await p.waitForSelector('#transcodeCapabilities');
  assert.equal(await p.inputValue(mode),'auto');assert.equal(await flag(),'true');
  assert.match(await p.innerText('#transcodeResults'),/当前设备不支持 QSV 编码/);
  assert.match(await p.innerText('#transcodeDevice'),/测试厂商.*模拟显卡.*驱动 合成驱动/);
  assert.match(await p.innerText('#transcodeTests'),/仅解码/);
  assert.match(await p.innerText('#transcodeIssues'),/转为 H.264 未通过/);
  assert.deepEqual(requests,['GET',{action:'probe'}]);
  await layout();await picture('probed');await largeText();
  await p.selectOption(mode,'qsv');
  assert.equal(await flag(),'false');assert(await p.isDisabled(toggle));
  status=400;await click('#transcodeSave');await idle();
  assert.match(await p.innerText('#transcodeStatus'),/未通过试转/);
  assert.deepEqual(requests.at(-1),{action:'save',mode:'qsv',hevc:false});
  status=200;
  await p.selectOption(mode,'vaapi');assert.equal(await flag(),'true');
  await p.selectOption(mode,'adaptive');
  assert(await p.isDisabled(toggle));assert(!await p.isVisible(toggle));
  assert(await p.isVisible('#transcodeBase'));assert(!await p.isVisible('#transcodeActive'));
  const routes=[['H.264 8 位','VAAPI','VAAPI'],['HEVC 8 位','VAAPI','VAAPI'],
    ['HEVC 10 位','软件','VAAPI'],['VVC','软件','VAAPI']];
  const rows=id=>p.locator(id+' tbody tr').evaluateAll(tr=>tr.map(r=>Array.from(r.cells,c=>c.textContent)));
  assert.deepEqual(await rows('#transcodePreview'),routes);
  await click('#transcodeSave');await idle();
  assert.deepEqual(requests.at(-1),{action:'save',mode:'adaptive',hevc:false});
  assert(await p.isDisabled('#transcodeSave'));
  assert(!await p.isVisible('#transcodeBase'));assert(!await p.isVisible('#transcodePreview'));
  assert.deepEqual(await rows('#transcodeActive'),routes);
  await p.locator('#transcodeDevice').evaluate(node=>node.scrollIntoView({block:'start'}));
  await layout();await picture('adaptive');await largeText();
  await p.selectOption(mode,'x264');await click('#transcodeSave');await idle();
  assert.deepEqual(requests.at(-1),{action:'save',mode:'x264',hevc:false});
  assert.match(await p.innerText('#transcodeCurrent'),/软件 x264/);
  assert(await p.isDisabled('#transcodeSave'));
  await p.goBack();await p.locator(dialog).waitFor({state:'hidden'});
  await p.waitForFunction(n=>history.state.index===n&&document.activeElement.id==='btnTranscodeSettings',depth);
  assert(await p.isVisible('#settings'));
  state.hevcEnabled=false;status=503;
  await click(button);await p.waitForSelector('#transcodeRetry:enabled');
  status=200;await click('#transcodeRetry');await idle();
  assert.equal(await p.inputValue(mode),'x264');
  await p.selectOption(mode,'adaptive');
  assert.deepEqual((await rows('#transcodePreview'))[1],['HEVC 8 位','未启用','—']);
  await p.selectOption(mode,'vaapi');assert(await p.isDisabled(toggle));
  assert.match(await p.innerText('#transcodeHevcHint'),/未启用/);
  status=500;await click('#transcodeSave');await p.waitForSelector('#transcodeRetry:enabled');
  assert.match(await p.innerText('#transcodeStatus'),/重新读取/);
  assert.deepEqual(requests.slice(5),['GET','GET',{action:'save',mode:'vaapi',hevc:false}]);
  await p.keyboard.press('Escape');await p.locator(dialog).waitFor({state:'hidden'});
  await p.waitForFunction(n=>history.state.index===n,depth);assert(await p.isVisible('#settings'));
  // 跟随双 auto 部署时，当前策略已按格式生效，不应再显示未保存的预览。
  status=200;
  Object.assign(state,{mode:'inherit',hevcEnabled:true,hevc:false,deployment:{encoder:'auto',adaptive:true,hevc:true},
    current:{configured:'adaptive',active:'vaapi',formats},capabilities:result});
  await click(button);await idle();
  assert.equal(await p.inputValue(mode),'inherit');
  assert.match(await p.innerText('#transcodeHelp'),/Intel.*AMD/);
  assert(!await p.isVisible('#transcodeBase'));assert(!await p.isVisible('#transcodePreview'));
  assert.deepEqual(await rows('#transcodeActive'),routes);
  assert(await p.isDisabled('#transcodeSave'));
  await layout();
  await p.close();
  console.log('PASS',engine.name(),width,height,'手动检测、按格式预览与保存、解码联动、错误恢复及返回焦点');
}
try{
  browser=await engine.launch(engine===chromium?{channel:'chrome'}:{});
  for(const [width,height] of [[360,800],[320,568],[390,844],[768,1024],[844,390],[1440,900]])await check(width,height);
  for(const role of ['member','trusted','child','guest'])await check(390,844,role);
  assert.deepEqual(errors,[]);
  console.log('PASS',engine.name(),'非管理员无入口，直接触发无请求');
}finally{await browser?.close();await app.close();}
