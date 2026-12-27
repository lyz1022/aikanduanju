// node server/tests/continuous-controls.mjs。真实解码合成 MP4，仅访问本地模拟接口。
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {existsSync,mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {chromium} from 'playwright-core';

const web=fileURLToPath(new URL('../../web/',import.meta.url));
const base='http://localhost:18891';
const episodes=[1,2,3].map(n=>({id:'ep'+n,name:'第 '+n+' 集'}));
const files=episodes.map((ep,index)=>({...ep,file:'/api/downloads/dl-demo-abc123/episodes/'+index,index}));
const temp=mkdtempSync(join(tmpdir(),'aikan-continuous-'));
let clip;
try {
  const path=join(temp,'sample.mp4');
  execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','testsrc2=s=96x144:r=15:d=12',
    '-c:v','libx264','-g','15','-pix_fmt','yuv420p','-movflags','+faststart',path]);
  clip=readFileSync(path);
} finally { rmSync(temp,{force:true,recursive:true}); }

async function test(browser,width) {
  const page=await browser.newPage({viewport:{width,height:820},serviceWorkers:'block'});
  const errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  page.setDefaultTimeout(7000);
  await page.route('**/*',route=>{
    const req=route.request(), {origin,pathname}=new URL(req.url());
    if(origin!==base)return route.abort();
    if(files.some(ep=>ep.file===pathname)){
      const range=/^bytes=(\d+)-(\d*)$/.exec(req.headers().range||'');
      const start=range?+range[1]:0;
      const end=range?.[2]?Math.min(+range[2],clip.length-1):clip.length-1;
      const headers={'accept-ranges':'bytes','cache-control':'no-store'};
      if(range)headers['content-range']='bytes '+start+'-'+end+'/'+clip.length;
      return route.fulfill({status:range?206:200,contentType:'video/mp4',headers,body:clip.subarray(start,end+1)});
    }
    if(pathname.startsWith('/api/')||pathname==='/health'){
      const source='hongguo',id='demo';
      const json={
        '/health':{ok:true,version:'0.19.2',tokenRequired:false,managementEnabled:true},
        '/api/sources':{active:source,sources:[{id:source,name:'红果短剧'}]},
        '/api/detail':{source,id,title:'连播测试',builtin:true,episodes,lines:[{flag:'hg',name:'线路',episodes}]},
        '/api/downloads/local':{source,id,active:false,items:files}
      }[pathname]||{};
      return route.fulfill({json});
    }
    const path=join(web,pathname==='/'?'index.html':pathname);
    return existsSync(path)?route.fulfill({path}):route.abort();
  });
  const playing=i=>page.waitForFunction(index=>{
    const v=document.getElementById('video');
    return window.__hg.state.epIdx===index && v.currentTime>0.3 && v.currentTime<5 && !v.paused && v.videoWidth===96;
  },i);
  const idle=()=>page.waitForSelector('.player-inner.ui-idle');
  const visible=()=>page.waitForSelector('.player-inner:not(.ui-idle)');
  const seekEnd=()=>page.evaluate(()=>{
    const v=document.getElementById('video');
    v.currentTime=v.duration-0.15;
  });
  try {
    await page.goto(base+'/?source=hongguo&id=demo&debug=1');
    await page.waitForFunction(()=>document.querySelectorAll('#dEps .epdl.done').length===3);
    await page.locator('#dEps .ep-play').first().click();
    await playing(0);
    await page.mouse.move(width/2,360);
    await visible();
    await idle();
    // 检测包括一帧以内的闪现，避免仅轮询切集结束后的最终样式。
    await page.evaluate(()=>{
      window.wakes=0;
      const box=document.querySelector('.player-inner');
      window.observer=new MutationObserver(changes=>{
        if(!box.classList.contains('ui-idle') || changes.some(c=>!c.oldValue.split(' ').includes('ui-idle')))window.wakes++;
      });
      window.observer.observe(box,{attributeFilter:['class'],attributeOldValue:true});
    });
    const prepared=await page.waitForFunction(()=>{
      const el=document.querySelector('video[aria-hidden=true]');
      return el && el.readyState>=2 && el;
    });
    await seekEnd();
    await playing(1);
    assert(await prepared.evaluate(el=>el===document.getElementById('video')));
    // 在换入的节点上实际长按，控制栏必须全程隐藏，松手不得触发暂停。
    const touch=width===390;
    const cdp=touch && await page.context().newCDPSession(page);
    if(touch) await cdp.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x:width/2,y:360}]});
    else await page.mouse.down();
    await page.waitForFunction(()=>document.querySelector('#video').playbackRate===2);
    if(touch) await cdp.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
    else await page.mouse.up();
    await page.waitForFunction(()=>document.querySelector('#video').playbackRate===1);
    await page.waitForTimeout(350);
    assert.equal(await page.locator('#video').evaluate(v=>v.paused),false);
    assert.equal(await page.evaluate(()=>{
      window.observer.disconnect();
      return window.wakes;
    }),0,'自动连播与长按不能唤醒控制栏');
    await idle();
    const tap=async()=>{
      if(!touch) return page.mouse.click(width/2,360);
      await cdp.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x:width/2,y:360}]});
      await cdp.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
    };
    const before=await page.locator('#video').evaluate(v=>v.currentTime);
    await tap();
    await visible();
    await page.waitForTimeout(430);
    assert(await page.locator('#video').evaluate((v,t)=>!v.paused&&v.currentTime>t,before),'隐藏时轻点只唤醒，进度继续前进');
    await tap();
    await page.waitForFunction(()=>document.querySelector('#video').paused);
    await visible();
    await page.keyboard.press('Space');
    await idle();
    await page.mouse.move(width/2,380);
    await visible();
    await page.evaluate(()=>window.__hg.nextEpisode());
    await playing(2);
    await visible();
    await idle();
    await seekEnd();
    await page.waitForFunction(()=>document.querySelector('#video').paused);
    await visible();
    await page.locator('#btnClosePlayer').click();
    await page.locator('#dEps .ep-play').first().click();
    await playing(0);
    await visible();
    assert.deepEqual(errors,[]);
    console.log('PASS',width,'自动连播、切集后长按无控制栏闪现、首次轻点唤醒、再次轻点暂停、键鼠唤醒、手动切集、末集和重新打开');
  }finally{await page.close();}
}
const browser=await chromium.launch(process.env.CHROME_PATH?{executablePath:process.env.CHROME_PATH}:{channel:'chrome'});
try{await Promise.all([1120,390].map(width=>test(browser,width)));}finally{await browser.close();}
