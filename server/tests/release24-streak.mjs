// 浏览器自动连播实测。使用本机隔离站和 24 个独立 MP4，播放自然结束，不通过跳过进度触发下一集。
import assert from 'node:assert/strict';
import {chromium,webkit} from 'playwright-core';
import {writeFileSync} from 'node:fs';
import {randomBytes} from 'node:crypto';
import {startLab} from './display-scale-host.mjs';

const lab=await startLab({accounts:true});
async function api(path,body,token=lab.token){
  const res=await fetch(lab.base+path,{method:body?'POST':'GET',headers:{'content-type':'application/json',
    ...(token&&{'X-Auth-Token':token})},body:body&&JSON.stringify(body)});
  assert.equal(res.status,200);
  return res.json();
}
const jobs=[
  {engine:chromium,width:390,height:844},
  {engine:webkit,width:390,height:844},
  {engine:chromium,width:1024,height:768}
];
const report=[];
async function verify({engine,width,height,credential}){
  const browser=await engine.launch(engine===chromium?{channel:'chrome',args:['--mute-audio']}:{});
  const out={engine:engine.name(),version:browser.version(),width,height,episodes:[],errors:[]};
  report.push(out);
  try{
    const page=await browser.newPage({viewport:{width,height},hasTouch:true,isMobile:true,serviceWorkers:'block'});
    page.on('pageerror',e=>out.errors.push(e.message));
    page.on('request',r=>{if(new URL(r.url()).origin!==lab.base)out.errors.push('外部请求');});
    page.setDefaultTimeout(31000);
    await page.addInitScript(()=>{
      localStorage.setItem('hg_autonext','1');
      // 采样来自播放元素，浏览器不向系统扬声器发送测试音。只使用本机合成片。
      const meters=new WeakMap();
      document.addEventListener('pointerdown',()=>{
        if(!window.labContext){
          window.labContext=new AudioContext();
          window.labContext.resume().catch(()=>{});
        }
      },true);
      window.sample=async function(v){
        const ctx=window.labContext;
        if(!ctx||ctx.state!=='running')return -1;
        let meter=meters.get(v);
        if(!meter){
          const src=typeof v.captureStream==='function'?ctx.createMediaStreamSource(v.captureStream()):ctx.createMediaElementSource(v);
          meter=ctx.createAnalyser();src.connect(meter);
          const silence=ctx.createGain();silence.gain.value=0;meter.connect(silence);silence.connect(ctx.destination);
          meters.set(v,meter);
        }
        const raw=new Float32Array(meter.fftSize);
        for(let n=0;n<25;n++){
          await new Promise(ok=>setTimeout(ok,60));meter.getFloatTimeDomainData(raw);
          const peak=Math.max(...raw);
          if(peak>.001)return peak;
        }
        return 0;
      };
    });
    await page.addInitScript(t=>localStorage.setItem('hg_user_token',t),credential);
    await page.goto(lab.base+'/?debug=1#offline');
    const row=page.locator('.of-grid>article').filter({hasText:'本机播放验证'}).first();
    await row.locator('.of-cover').tap();
    for(let idx=0;idx<=20;idx++){
      await page.waitForFunction(idx=>{
        const v=document.querySelector('#video');
        return v.currentSrc.includes('/episodes/'+idx)&&v.readyState>=2&&!v.paused&&v.currentTime>.5&&
          window.__hg?.state?.epIdx===idx&&!window.__hg.state.epSwitching;
      },idx);
      const row=await page.locator('#video').evaluate(async(v,idx)=>({episode:idx+1,t:Date.now(),duration:v.duration,
        pos:v.currentTime,audio:!v.muted&&v.volume>0,meter:await window.sample(v),width:v.videoWidth,height:v.videoHeight}),idx);
      out.episodes.push(row);console.log(engine.name(),width,row.episode,row.pos,row.meter);
      assert.ok(row.audio&&row.width===360&&row.height===640&&row.pos<2.5);
      assert.ok(row.meter>.001,'没有取到有效音频');
    }
    assert.deepEqual(out.errors,[]);
    out.passed=true;
  }catch(e){out.errors.push(e.message.split('\n')[0]);console.error(engine.name(),width,out.errors);process.exitCode=1;}
  finally {await browser.close();}
}
try{
  for(const [i,job] of jobs.entries()){
    const {revision}=await api('/api/accounts');
    const username='viewer_'+i,password=randomBytes(16).toString('hex');
    await api('/api/accounts',{username,password,revision,action:'create',role:'member',platforms:['hongguo'],grants:[]});
    const account=await api('/api/auth/login',{username,password},null);
    job.credential=account.token;
  }
  await Promise.all(jobs.map(verify));
}finally{
  if(process.argv[2])writeFileSync(process.argv[2],JSON.stringify(report,null,2));
  await lab.close();
}
