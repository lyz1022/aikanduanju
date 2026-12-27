// 本机热请求与界面测试。始终使用临时片库，临时容器由单独的隔离脚本管理。
import {chromium} from 'playwright-core';
import {writeFileSync} from 'node:fs';
import assert from 'node:assert/strict';
import {startLab} from './display-scale-host.mjs';
import {stats} from './library-scale.mjs';
const [count='1400',scenario='idle',file,kind='all']=process.argv.slice(2);
const size=Number(count),smoke=size===1400;
const measures=smoke?2:100,rounds=smoke?1:3,burn=smoke?1:10;
const runner=process.env.DISPLAY_LAB;
const lab=runner?JSON.parse(Buffer.from(runner,'base64url')):await startLab({size,scenario,accounts:true});
const {base,token,manifest}=lab;
assert.equal(new URL(base).hostname,'127.0.0.1');
assert.equal(manifest.unique,size);
const report={size,scenario,accounts:!!lab.accounts,smoke,manifest,kind,warmup:burn,samples:measures,runs:[],errors:[],browser:'',stage:'start',done:false};
const save=()=>file&&writeFileSync(file,JSON.stringify(report,null,2));
const browser=await chromium.launch({channel:'chrome',args:['--mute-audio']});
try{
  const page=await browser.newPage({serviceWorkers:'block',viewport:{width:1280,height:780}});
  report.browser=browser.version();
  page.setDefaultTimeout(12000);
  page.on('pageerror',e=>report.errors.push(e.message));
  page.on('request',req=>{if(new URL(req.url()).origin!==base)report.errors.push('external request');});
  page.on('response',res=>{
    if(res.status()>=500&&res.url().startsWith(base))report.errors.push([new URL(res.url()).pathname,res.status()]);
  });
  await page.addInitScript(()=>{
    localStorage.setItem('hg_autonext','1');
    window.measureUI=async (step,theme)=>{
      const $=s=>document.querySelector(s),ready=e=>e?.getClientRects().length&&!e.disabled&&!e.inert;
      const frame=()=>new Promise(ok=>requestAnimationFrame(ok));
      const need=async (condition,label)=>{
        const start=performance.now();
        while(!condition()){
          if(performance.now()-start>12000)throw Error('等待超时 '+label+' '+JSON.stringify([window.__hg?.state.mode,$('#player')?.className,$('#video')?.hasAttribute('src'),$('.of-grid .of-cover')?.getClientRects().length,$('.of-detail')?.getClientRects().length]));
          await frame();
        }
      };
      const start=performance.now();
      if(step==='shelf'){
        $('#btnOffline').click();
        await need(()=>ready($('.of-grid .of-name')),'书架');
        if($('.of-calendar-toggle'))throw Error('本地观看仍有重复日历入口');
      }else if(step==='calendar'){
        $('#btnMenuHistory').click();
        await need(()=>ready($('#btnFollows')),'追剧提醒');
        $('#btnFollows').click();
        await need(()=>ready($('#followModal #followList .fc-grid [aria-current=date]'))&&!$('#followList').hasAttribute('aria-busy'),'追剧日历');
        if($('#followList .fc-notice'))throw Error('追剧日历读取失败');
      }else if(step==='closeCalendar'){
        $('#btnFollowClose').click();
        await need(()=>!ready($('#followList'))&&ready($('.of-grid .of-name')),'追剧日历关闭');
      }else if(step==='inbox'){
        if(!ready($('#btnInbox')))$('#btnMenuAccount').click();
        await need(()=>ready($('#btnInbox')),'消息入口');
        $('#btnInbox').click();
        await need(()=>ready($('#inboxDialog[open] #inboxPrefsToggle'))&&ready($('#inboxFeed')),'消息');
      }else if(step==='first'||step==='next'){
        const next=step==='next',idx=next?1:0;
        if(!next){
          const card=Array.from(document.querySelectorAll('.of-grid>article')).find(e=>e.textContent.includes('本机播放验证'));
          if(!card)throw Error('缺少实播样本');
          card.querySelector('.of-cover').click();
        }else{
          const preload=$('video[aria-hidden=true]');
          if(!preload||preload.readyState<2||!preload.paused||!preload.muted)throw Error('未命中预加载');
          $('#btnNext').click();
        }
        await need(()=>{
          const v=$('#video');
          return window.__hg.state.epIdx===idx&&!window.__hg.state.epSwitching&&v.currentSrc.includes('/episodes/'+idx)
            &&v.readyState>=2&&!v.paused&&!v.muted&&v.volume>0&&v.videoWidth>0&&v.currentTime>0;
        },step);
        const v=$('#video');
        if(v.requestVideoFrameCallback)await new Promise((ok,no)=>{
          const timer=setTimeout(()=>no(Error('未呈现视频帧')),5000);
          v.requestVideoFrameCallback(()=>{clearTimeout(timer);ok();});
        });
        if(!(v.webkitAudioDecodedByteCount>0))throw Error('无解码音频');
      }else if(step==='preload'){
        const video=$('#video');video.currentTime=video.duration-8;
        await need(()=>$('video[aria-hidden=true]')?.readyState>=2,'预加载');
      }else if(step==='exit'){
        $('#btnClosePlayer').click();
        await need(()=>ready($('.of-grid .of-cover'))&&$('#player').classList.contains('hidden')&&!$('#video').getAttribute('src'),'退出播放');
      }else if(step==='home'){
        if($('#inboxDialog').open)$('#inboxBack').click();
        await need(()=>!$('#inboxDialog').open,'消息关闭');
        $('#btnHome').click();
        await need(()=>!ready($('.of-grid .of-name'))&&ready($('#btnOffline')),'回到首页');
      }
      await frame();await frame();
      return Math.round((performance.now()-start)*100)/100;
    };
  });
  if(lab.accounts)await page.addInitScript(t=>localStorage.setItem('hg_user_token',t),token);
  await page.goto(base+(lab.accounts?'/?debug=1':'/?token='+token+'&debug=1'));
  await page.waitForFunction(()=>window.__hg?.state&&document.querySelector('#btnInbox:not(.hidden)'));
  const values=kind==='ui'?['shelf','calendar','inbox']:kind==='media'?['first','next']:['shelf','calendar','inbox','first','next'];
  const samples=Object.fromEntries(values.map(k=>[k,[]]));
  const op=async key=>{report.stage=key;const ms=await page.evaluate(k=>window.measureUI(k),key);samples[key]?.push(ms);};
  if(kind==='media')await op('shelf');
  for(let i=0;i<=rounds;i++){
    for(const list of Object.values(samples))list.length=0;
    for(let n=0;n<(i?measures:burn);n++){
      if(kind!=='media')await op('shelf');
      if(kind!=='ui'){
        await op('first');await op('preload');await op('next');await op('exit');
      }
      if(kind!=='media'){await op('calendar');await op('closeCalendar');await op('inbox');await op('home');}
    }
    const summary=Object.fromEntries(values.map(k=>[k,stats(samples[k],i?measures:burn)]));
    report.runs.push({round:i,summary,raw:structuredClone(samples)});
    console.log('round',i,JSON.stringify(Object.fromEntries(values.map(k=>[k,summary[k].p95]))));save();
  }
  report.limits={shelf:size===40000?1500:2500,calendar:size===40000?1500:2500,inbox:size===40000?1500:2500,first:1500,next:800};
  report.done=true;
  report.passed=!smoke&&report.errors.length===0&&report.runs.slice(1).every(row=>values.every(k=>row.summary[k].p95<=report.limits[k]));
  assert.deepEqual(report.errors,[]);
} catch(e) {
  report.errors.push(e.message.split('\n')[0]);throw e;
} finally {save();await browser.close();await lab.close?.();}
