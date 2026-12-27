// 仅键盘操作完整网页。外网不可用时仍有回环 NAS 服务，切勿把断网写成无服务器播放。
import assert from 'node:assert/strict';
import {chromium,webkit} from 'playwright-core';
import {layoutFixture} from './tv-layout-fixture.mjs';

const {base,close,title}=await layoutFixture();
const engine=process.argv.includes('--webkit')?webkit:chromium;
let browser;
try{
  browser=await engine.launch(engine===chromium?{channel:'chrome',args:['--mute-audio']}:{});
  const items=Array.from({length:20},(_,i)=>({id:String(i+100),source:'hongguo',title:'山海测试 '+i,tags:['剧情'],desc:'合成测试内容'}));
  for(const width of [1920,3840]){
    const height=width*9/16;
    const page=await browser.newPage({viewport:{width,height},serviceWorkers:'block'});
    page.setDefaultTimeout(9000);
    const errors=[],segments=[],videos=[];
    let offline=false,fault=false,hit=false;
    page.on('pageerror',e=>errors.push(e.message));
    page.on('response',r=>{const path=new URL(r.url()).pathname;if(path.endsWith('.ts'))segments.push(r.status());});
    await page.route('**/*',route=>{
      const req=route.request(),{origin,pathname}=new URL(req.url());
      if(origin!==base){errors.push('unexpected-host');return route.abort();}
      if(pathname.includes('/episodes/')){
        videos.push(pathname);
        if(fault){hit=true;return route.fulfill({status:503,body:'test unavailable'});}
      }
      if(pathname==='/api/offline/upcoming')return route.fulfill({json:{items:[]}});
      if(pathname.startsWith('/api/offline')||pathname.startsWith('/api/downloads/'))return route.continue();
      if(offline&&['/api/home','/api/detail','/api/search','/api/play'].includes(pathname))return route.abort();
      if(pathname.startsWith('/api/'))return route.fulfill({json:{
        '/api/sources':{active:'hongguo',sources:[{id:'hongguo',name:'合成库'}]},
        '/api/home':{items,classes:[]},'/api/search':{items},'/api/family':{enabled:false},
        '/api/detail':{...items[0],lines:[{episodes:[{id:'ep1',name:'第1集'}]}]}
      }[pathname]||{items:[]}});
      return route.continue();
    });
    await page.addInitScript(({title,width})=>{
      localStorage.setItem('aikan.tv.layout.v1','1');
      if(width===3840)localStorage.setItem('hg_watch_v1',JSON.stringify([{id:'21',source:'hongguo',title,
        episodeId:'21-1',epName:'第 1 集',pos:13,dur:40,at:Date.now(),watchedMs:13000}]));
      window.navTimings=[];
      window.addEventListener('keydown',e=>{
        if(!e.key.startsWith('Arrow'))return;
        const start=performance.now();
        requestAnimationFrame(()=>window.navTimings.push(performance.now()-start));
      },true);
    },{title,width});
    const focus=sel=>page.waitForFunction(sel=>document.activeElement.matches(sel),sel);
    const press=async key=>{
      await page.keyboard.press(key);
      await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>resolve())));
    };
    const keys=async(...ks)=>{for(const key of ks)await press(key);};
    const one=async(key,n=1)=>{for(let i=0;i<n;i++)await press(key);};
    const see=selector=>page.locator(selector).first().waitFor();
    const at=sel=>page.evaluate(sel=>document.activeElement.matches(sel),sel);
    async function move(key,sel,max=18){
      for(let i=0;i<max;i++){
        if(await at(sel))return;
        await press(key);
      }
      assert(await at(sel),'无法到达 '+sel);
    }
    const frame=(side=1080,paused=false)=>page.waitForFunction(({side,paused})=>{
      const v=document.getElementById('video');
      return v.readyState>=2&&Math.min(v.videoWidth,v.videoHeight)===side&&v.paused===paused&&!v.seeking;
    },{side,paused});
    async function bounds(selector){
      const clipped=await page.evaluate(selector=>{
        const all=[...document.querySelectorAll(selector)].filter(n=>n.getClientRects().length&&
          getComputedStyle(n).visibility==='visible'&&!n.closest('[aria-hidden=true],[hidden],.hidden'));
        const out=[];
        for(const n of all){
          const {top,left,right,bottom,width,height}=n.getBoundingClientRect();
          if(left<innerWidth*.05-1||right>innerWidth*.95+1||top<innerHeight*.05-1||bottom>innerHeight*.95+1||
             n.matches('button,input,select')&&(width<43.9||height<43.9)||n.scrollWidth>n.clientWidth+2)
            out.push([n.id||n.className,Math.round(left),Math.round(top),Math.round(width),Math.round(height),n.scrollWidth-n.clientWidth]);
        }
        return out;
      },selector);
      assert.deepEqual(clipped,[],selector+' 超出安全区 '+JSON.stringify(clipped));
    }
    const shot=async name=>{
      if(process.env.TV_EVIDENCE)await page.screenshot({path:process.env.TV_EVIDENCE+'/m7-c09-'+engine.name()+'-'+width+'-'+name+'.png'});
    };
    try{
      await page.goto(base+'/?token=test-only&debug=1');
      await focus('#btnHome');await see('#grid .card');
      await bounds('.topbar .brand,.topbar .navbtn,.topbar #q,.topbar .menubtn,.topbar #btnSearch');
      if(width===3840){
        await see('.ak-activity-card');
        await press('ArrowDown');await focus('.ak-activity-card');
        await press('Enter');await frame();
        await page.waitForFunction(()=>document.getElementById('video').currentTime>12);
        await press('Escape');await focus('#pStage');
        await press('Escape');await focus('.of-local-seasons button');
        await press('Escape');await see('.of-grid .of-name');
        await press('Escape');await focus('.ak-activity-card');
        await move('ArrowUp','#btnHome');
        console.log('首页接着看从第 13 秒附近开始，退回原卡片');
      }
      await move('ArrowRight','#q');
      await page.keyboard.insertText('山海测试');
      await press('Enter');
      await page.waitForFunction(()=>window.__hg.state.mode==='search'&&document.querySelector('#grid .card'));
      await press('ArrowDown');await focus('#grid .card');
      await press('ArrowRight');
      const selected=await page.evaluate(()=>document.activeElement.dataset.id);
      await press('Enter');await see('#detail:not(.hidden) #dStart');
      await press('Escape');
      await focus('#grid .card');
      assert.equal(await page.evaluate(()=>document.activeElement.dataset.id),selected);
      console.log('搜索、右移选择、打开详情、返回原卡片通过');
      await move('ArrowUp','.topbar .navbtn,.topbar #q');
      if(await at('#q'))await move('ArrowLeft','#btnOffline');else await move('ArrowRight','#btnOffline');
      offline=true;
      await press('Enter');await see('.of-grid .of-name');
      await press('ArrowDown');await focus('.of-name');
      assert((await page.evaluate(()=>document.activeElement.textContent)).includes(title));
      assert(!await page.getByText('隐藏样片',{exact:false}).count());
      await press('Enter');await focus('.of-local-seasons button');
      await bounds('.of-media-title h1,.of-local-seasons button,.of-tabs button,.of-range select');
      await shot('season');
      await keys('ArrowRight','Enter');
      await page.waitForFunction(()=>document.querySelectorAll('.of-episodes button').length===3);
      await focus('.of-local-seasons button');
      await keys('ArrowLeft','Enter');
      await page.waitForFunction(()=>document.querySelectorAll('.of-episodes button').length===50);
      await focus('.of-local-seasons button');
      await move('ArrowDown','.of-range button,.of-range select');
      await move('ArrowRight','.of-range select');
      await press('Enter');await focus('#akTVPickerOptions button');
      assert.equal(await page.locator('#akTVPickerOptions button').count(),20);
      await one('ArrowDown',4);await one('ArrowRight',2);
      assert.match(await page.evaluate(()=>document.activeElement.textContent),/1000/);
      await press('Enter');await focus('.of-episodes [data-number="951"]');
      await one('ArrowDown',6);await press('ArrowRight');
      await focus('.of-episodes [data-number="1000"]');
      await bounds('.of-episodes :focus');
      const scroll=await page.evaluate(()=>scrollY);
      fault=width===1920;
      await press('Enter');
      if(fault){
        await focus('#btnPlayerRetry');assert(hit);fault=false;
        await press('Enter');
        console.log('模拟本地媒体请求失败，遥控器聚焦重试并重新请求');
      }
      await frame();await focus('#btnPlayToggle');
      assert(videos.some(v=>v.endsWith('/episodes/999')));
      await bounds('#pTitle,#pMeta,#btnClosePlayer,.p-bar button:not(.p-menu button,.qmenu button)');
      await press('Enter');await frame(1080,true);await press('Enter');await frame();
      await press('Escape');await focus('#pStage');
      await page.evaluate(()=>{window.seeks=0;document.querySelector('#video').addEventListener('seeking',()=>window.seeks++);});
      const start=await page.locator('#video').evaluate(v=>v.currentTime);
      await page.keyboard.down('ArrowRight');await page.keyboard.down('ArrowRight');
      await see('#pSeekHint');
      assert.equal(await page.evaluate(()=>window.seeks),0);
      await page.keyboard.up('ArrowRight');
      await page.waitForFunction(t=>document.querySelector('#video').currentTime>t+19&&window.seeks===1,start);
      assert.equal(await page.evaluate(()=>window.seeks),1);
      await press('ArrowLeft');await frame();
      await press('ArrowUp');await focus('#btnPlayToggle');
      await move('ArrowRight','#btnPicture');
      await press('Enter');await focus('[data-picture]');
      await press('ArrowDown');await press('Enter');
      await page.waitForFunction(()=>document.querySelector('[data-picture="16:9"]')?.getAttribute('aria-current')==='true'||
        [...document.querySelectorAll('[data-picture]')].some(b=>b.textContent.includes('16:9')&&b.getAttribute('aria-current')==='true'));
      if(await page.locator('#qualityMenu').isVisible())await press('Escape');
      await focus('#btnPicture');await press('ArrowLeft');await focus('#btnQuality');
      await press('Enter');await focus('[data-quality="original"]');
      await bounds('#qualityMenu,#qualityMenu [data-quality]');
      await press('ArrowDown');await focus('[data-quality="720"]');
      await press('Enter');await frame(720);
      assert(segments.length&&segments.every(s=>s===200));
      await press('ArrowDown');
      await move('ArrowRight','#btnEpisodes');
      await press('Enter');await focus('.p-epbtn.current');
      await shot('player');
      await bounds('#btnEpClose,#ak-player-pages select,.p-epbtn.current');
      assert.equal(await page.locator('#pEpList button:visible').count(),200);
      await press('MediaPlayPause');await frame(720,true);
      await press('MediaPlayPause');await frame(720);
      console.log('千集跳转、原画起播、暂停、长按只提交一次、16:9、720p 转码、选集内媒体键通过');
      await page.evaluate(()=>window.navTimings=[]);
      for(let i=0;i<50;i++)await press('ArrowUp');
      for(let i=0;i<50;i++)await press('ArrowDown');
      const stats=await page.evaluate(()=>({n:window.navTimings.length,p95:window.navTimings.sort((a,b)=>a-b)[94],focus:document.activeElement.matches('.p-epbtn:not([hidden])')}));
      assert(stats.n===100&&stats.focus&&stats.p95<100,JSON.stringify(stats));
      await move('ArrowUp','#ak-player-pages select',85);
      await move('ArrowRight','select.ak-ranges');
      await press('Enter');await focus('#akTVPickerOptions button');
      await one('ArrowLeft',4);await press('Enter');
      await focus('.p-epbtn:not([hidden])');
      assert.equal(await page.evaluate(()=>document.activeElement.textContent),'第1集');
      await press('ArrowRight');await press('Enter');
      await page.waitForFunction(()=>document.querySelector('#pMeta').textContent.includes('2 / 1000'));
      await frame(720);
      assert.equal(await page.evaluate(()=>window.__hg.prefetch.el()==null),true);
      await press('Escape');await focus('#pStage');
      await press('Escape');await focus('.of-episodes [data-number="1000"]');
      assert(Math.abs(await page.evaluate(()=>scrollY)-scroll)<3,'返回原滚动位置');
      await press('Escape');await focus('.of-name');
      assert((await page.evaluate(()=>document.activeElement.textContent)).includes(title));
      await press('Escape');await focus('#btnOffline');
      await move('ArrowRight','#btnMenuAccount');await press('Enter');
      await move('ArrowDown','#btnSettings');await press('Enter');
      await focus('#tvLayoutToggle');await press('Enter');
      assert.equal(await page.evaluate(()=>window.AikanTV.enabled()),false);
      await press('Enter');
      assert(await page.evaluate(()=>window.AikanTV.enabled()));
      assert.deepEqual(errors,[]);
      console.log(engine.name(),browser.version(),width,height,'100 次方向键至下一帧 P95',Math.round(stats.p95*10)/10,'ms。分组切集、回到原位置、设置开关和安全区通过');
    }catch(e){
      console.error(width,'当前焦点',await page.evaluate(()=>{
        const n=document.activeElement;
        return [window.__hg?.state?.mode,n.id,n.className,n.innerText?.slice(0,55),n.dataset.number,document.getElementById('pMeta').textContent.slice(0,80)];
      }),errors,videos.slice(-3),fault,hit);
      await shot('failure');throw e;
    }finally{await page.close();}
  }
}finally{await browser?.close();await close();}
