// node server/tests/next-frame-ui.mjs。真实 Chrome 解码 FFmpeg 纯色静音样片，所有网络请求均在本机拦截。
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {existsSync, mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {chromium} from 'playwright-core';

const root = 'http://localhost:18892';
const web = fileURLToPath(new URL('../../web/',import.meta.url));
const sample = mkdtempSync(join(tmpdir(),'aikan-next-frame-'));
const source = 'hongguo', id = '2345';
const episodes = [0,1,2].map(index => ({id:String(100+index),name:'第 '+(index+1)+' 集'}));

// 每集画面宽度不同，确保切集后真正解码了对应视频。
function generate() {
  for (const [index,ep] of episodes.entries()) {
    const file = join(sample,ep.id+'.mp4');
    execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','color=c='+['red','lime','blue'][index]+':s='+(64+16*index)+'x128:r=10:d=48','-an',
      '-c:v','libx264','-g','20','-pix_fmt','yuv420p','-movflags','+faststart',file]);
    execFileSync('ffmpeg',['-v','error','-i',file,'-c','copy','-f','hls','-hls_time','2',
      '-hls_playlist_type','vod',join(sample,ep.id+'.m3u8')]);
  }
}

async function check(browser,kind) {
  const local = kind==='local', hls = kind==='hls';
  const page = await browser.newPage({viewport:{width:local?390:1120,height:820},serviceWorkers:'block'});
  page.setDefaultTimeout(8000);
  const plays=[], requests=[], errors=[];
  let delayNext=false, failNext=false, failMediaOnce=false, failHigh=false, delayedMedia=false, releaseMedia, retrySeen=false, releaseNext;
  const waitGate=async()=>{for(let i=0;!releaseNext&&i<100;i++)await new Promise(r=>setTimeout(r,10));assert(releaseNext);};
  const releaseGate=async()=>{await waitGate();const r=releaseNext;releaseNext=null;delayNext=false;r();};
  page.on('pageerror',e=>errors.push(e.message));
  const season = {source,seriesId:id,title:'本机样本',seriesName:'本机样本',groupId:'sample',season:1,
    total:episodes.length,finished:true,episodes:episodes.map((ep,index)=>({...ep,index,number:index+1,
      status:'ready',file:'/api/downloads/dl-test-abcdef/episodes/'+index,codec:'h264',bytes:12345}))};
  await page.addInitScript(()=>localStorage.setItem('hg_rate_v1','1.25'));
  await page.route('**/*',async route=>{
    const request=route.request(), {origin,pathname,searchParams}=new URL(request.url());
    if(origin!==root) return route.abort();
    if(pathname==='/api/play') {
      const ep=searchParams.get('id');
      plays.push(ep);
      if (ep==='101' && delayNext) {await new Promise(r=>releaseNext=r); if(failNext)return route.fulfill({status:503,json:{error:'模拟取流失败'}});}
      const url='/api/media/'+ep+(hls?'.m3u8':'.mp4');
      return route.fulfill({json:hls?{type:'hls',url}:{type:'mp4',url,
        quality:{options:[{key:'720p',label:'高清',codec:'h264',height:720,url},...(ep==='101'&&failHigh?[{key:'480p',label:'流畅',codec:'h264',height:480,url:url+'?low=1'}]:[])]}}});
    }
    const index=season.episodes.findIndex(ep=>ep.file===pathname);
    const name=index>=0?episodes[index].id+'.mp4':/^\/api\/media\/(\d+\.(?:mp4|m3u8|ts))$/.exec(pathname)?.[1];
    if(name) {
      if(name==='101.mp4'&&delayedMedia){delayedMedia=false;await new Promise(r=>releaseMedia=r);}
      if(name==='101.mp4'&&failHigh&&!searchParams.has('low'))return route.abort('failed');
      if(name==='101.mp4'&&failMediaOnce&&!searchParams.has('_r')){failMediaOnce=false;return route.abort('failed');}
      if(name==='101.mp4'&&searchParams.has('_r'))retrySeen=true;
      const data=readFileSync(join(sample,name));
      const range=/^bytes=(\d+)-(\d*)$/.exec(request.headers().range||'');
      const start=range?Number(range[1]):0, end=range?.[2]?Math.min(+range[2],data.length-1):data.length-1;
      const headers={'accept-ranges':'bytes','cache-control':'no-store'};
      if(range) headers['content-range']='bytes '+start+'-'+end+'/'+data.length;
      requests.push([name,start]);
      const contentType=name.endsWith('.mp4')?'video/mp4':name.endsWith('.ts')?'video/mp2t':'application/vnd.apple.mpegurl';
      return route.fulfill({status:range?206:200,headers,contentType,body:data.subarray(start,end+1)});
    }
    if(pathname==='/health'||pathname.startsWith('/api/')) {
      const json={
        '/health':{ok:true,tokenRequired:false,managementEnabled:true},
        '/api/sources':{active:source,sources:[{id:source,name:'测试来源'}]},
        '/api/home':{items:[],classes:[]},
        '/api/downloads/local':{source,id,active:false,items:[]},
        '/api/offline':{items:[season],settings:{},storage:{},canManage:true},
        '/api/detail':{source,id,title:season.title,episodes,lines:[{flag:'test',name:'线路',episodes}]}
      }[pathname]||{};
      return route.fulfill({json});
    }
    const file=join(web,pathname==='/'?'index.html':pathname);
    return existsSync(file)?route.fulfill({path:file}):route.abort();
  });
  try {
    await page.goto(root+'/?debug=1'+(local?'#offline':'&source='+source+'&id='+id));
    await page.locator(local?'.of-grid .of-cover':'#dEps .ep-play').first().click();
    const video=page.locator('#video');
    async function warmNext(index) {
      await page.waitForFunction(i=>{
        const v=document.querySelector('#video');
        return !v.paused && !v.error && v.currentTime>0 && v.videoWidth===64+i*16 && isFinite(v.duration);
      },index);
      await video.evaluate(v=>{v.currentTime=v.duration-9;});
      const next=await page.waitForFunction(i=>{
        const v=document.querySelector('video[aria-hidden=true]');
        return v && v.readyState>=2 && v.videoWidth===64+(i+1)*16 && v;
      },index);
      assert(await next.evaluate(v=>v.paused && v.muted && !v.error),'后台视频不应自行播放');
      return next;
    }
    await video.evaluate(v=>{v.volume=0.35;});
    const next=await warmNext(0);
    // 部分预加载节点接管前已经提交首帧，挂上回调后不一定立即再通知。
    if(local)await next.evaluate(v=>{v.requestVideoFrameCallback=()=>0;});
    assert.equal(await video.evaluate(v=>v.videoWidth),64);
    assert.deepEqual(plays,local?[]:['100','101']);
    const start=Date.now();
    await video.evaluate(v=>{v.currentTime=v.duration-0.25;});
    await page.waitForFunction(()=>window.__hg.state.epIdx===1 && !document.querySelector('#video').paused &&
      document.querySelector('#video').currentTime>0 && document.querySelector('#video').videoWidth===80);
    const elapsed=Date.now()-start;
    assert(await next.evaluate(v=>v===document.querySelector('#video')),'应直接使用预加载的视频节点');
    const result=await video.evaluate(v=>[v.volume,v.muted,v.playbackRate,!!window.__hg.state.hls]);
    assert.deepEqual(result,[0.35,false,1.25,hls]);
    assert.deepEqual(plays,local?[]:['100','101'],'切集不应再次解析同一播放地址');
    for (const first of hls?['101.m3u8','1010.ts']:['101.mp4']) {
      assert.equal(requests.filter(([file,offset])=>file===first && offset===0).length,1,'重复加载 '+first);
    }
    await page.waitForFunction(()=>!document.querySelector('.p-next-frame'));
    if (!local) {
      // 冷切换时故意堵住下一集取址；应显示上一集真实红色帧、旧集暂停，旋转也不丢画面。
      await page.evaluate(()=>window.__hg.playEpisode(0,0,0,false));
      await page.waitForFunction(()=>document.querySelector('#video').videoWidth===64 && !document.querySelector('#video').paused && document.querySelector('#video').currentTime>0.1);
      await page.evaluate(()=>{window.__hg.pictureView.choose('cover');window.__hg.pictureView.scaleBy(1.1)});
      delayNext=true;
      await page.evaluate(()=>{window.__hg.prefetch.stop();window.__hg.prefetch.cache.clear();window.__hg.nextEpisode({auto:true});});
      await page.waitForFunction(()=>document.querySelector('.p-next-frame canvas'));
      const checkRed=()=>page.locator('.p-next-frame canvas').evaluate(c=>{const [r,g,b]=c.getContext('2d').getImageData(c.width/2,c.height/2,1,1).data;return r>150&&g<60&&b<60});
      assert(await checkRed(),'上一集红色真实画面应继续显示');
      assert(await video.evaluate(v=>v.paused),'等待下一集时旧视频必须无声');
      await page.setViewportSize({width:390,height:820});assert(await checkRed());
      await page.setViewportSize({width:820,height:390});assert(await checkRed());
      // 等待取址时底栏、K 和空格控制目标集的意图，不重播旧集。
      await page.locator('#btnPlayToggle').evaluate(b=>b.click());
      assert(await video.evaluate(v=>v.paused));
      assert.equal(await page.evaluate(()=>window.__hg.state.switchWantsPlay),false);
      await page.keyboard.press('k');
      assert(await video.evaluate(v=>v.paused));
      assert.equal(await page.evaluate(()=>window.__hg.state.switchWantsPlay),true);
      await page.keyboard.press('Space');
      assert(await video.evaluate(v=>v.paused));
      assert.equal(await page.evaluate(()=>window.__hg.state.switchWantsPlay),false);
      await releaseGate();
      await page.waitForFunction(()=>document.querySelector('#video').videoWidth===80&&document.querySelector('#video').readyState>=2&&document.querySelector('#video').paused);
      await page.waitForTimeout(300);
      assert(await video.evaluate(v=>v.paused&&v.currentTime<.1),'新集尊重加载期间的暂停意图');
      await page.keyboard.press('Space');
      await page.waitForFunction(()=>!document.querySelector('.p-next-frame')&&document.querySelector('#video').videoWidth===80&&!document.querySelector('#video').paused);
      await page.evaluate(()=>window.__hg.playEpisode(0,0,0,false));
      await page.waitForFunction(()=>document.querySelector('#video').videoWidth===64 && !document.querySelector('#video').paused && document.querySelector('#video').currentTime>0.1);
      delayNext=true;failNext=true;
      await page.evaluate(()=>{window.__hg.prefetch.stop();window.__hg.prefetch.cache.clear();window.__hg.nextEpisode({auto:true});});
      await page.waitForFunction(()=>document.querySelector('.p-next-frame canvas'));
      await releaseGate();
      await page.waitForFunction(()=>!document.querySelector('.p-next-frame')&&!document.querySelector('#playerError').classList.contains('hidden'));
      failNext=false;
      await page.evaluate(()=>window.__hg.playEpisode(0,0,0,false));
      await page.waitForFunction(()=>document.querySelector('#video').videoWidth===64 && !document.querySelector('#video').paused && document.querySelector('#video').currentTime>0.1);
      delayNext=true;
      await page.evaluate(()=>{window.__hg.prefetch.stop();window.__hg.prefetch.cache.clear();window.__hg.nextEpisode({auto:true});});
      await page.waitForFunction(()=>document.querySelector('.p-next-frame canvas'));
      await waitGate();
      await page.evaluate(()=>window.__hg.playEpisode(0,2,0,false));
      assert.equal(await page.locator('.p-next-frame').count(),0,'手动换集应立即释放上一集画面');
      await releaseGate();
      await page.waitForFunction(()=>document.querySelector('#video').videoWidth===96&&!document.querySelector('#video').paused);
      if (kind==='mp4') {
        // 模拟片尾解码器已释放最后一帧。保留真实前一帧，取到新画面以后才可开始过渡。
        for(const manual of [false,true]){
          await page.evaluate(()=>window.__hg.playEpisode(0,0,0,false));
          await page.waitForFunction(()=>{
            const v=document.querySelector('#video');
            return v.videoWidth===64&&!v.paused&&v.currentTime>0.1&&!document.querySelector('.p-next-frame');
          });
          delayNext=true;
          await page.emulateMedia({reducedMotion:manual?'reduce':'no-preference'});
          await page.evaluate(manual=>{
            window.__hg.prefetch.stop();window.__hg.prefetch.cache.clear();
            const v=document.getElementById('video');
            if(manual){document.getElementById('btnNext').click();return;}
            const ctx=CanvasRenderingContext2D.prototype,draw=ctx.drawImage;
            ctx.drawImage=function(image,...args){
              if(image===v&&v.currentTime>=v.duration-0.05){
                window.lostTail=true;
                throw new DOMException('No frame','InvalidStateError');
              }
              return draw.call(this,image,...args);
            };
            window.restoreDraw=()=>{ctx.drawImage=draw;};
            v.currentTime=v.duration-1.4;
          },manual);
          await waitGate();
          await page.waitForFunction(()=>document.querySelector('.p-next-frame canvas'));
          if(!manual)assert(await page.evaluate(()=>{window.restoreDraw();return window.lostTail;}));
          assert(await checkRed(),'连播和手动切集都应留住旧画面');
          await page.waitForTimeout(160);
          const layer=await page.locator('.p-next-frame').elementHandle();
          assert.equal(await layer.evaluate(el=>{
            el.moves=[];
            const animate=el.animate;
            el.animate=function(frames,options){
              el.moves.push(frames.at(-1).transform);
              return animate.call(el,frames,options);
            };
            return el.getAnimations().length;
          }),0);
          await releaseGate();
          await page.waitForFunction(()=>!document.querySelector('.p-next-frame')&&
            document.querySelector('#video').videoWidth===80&&!document.querySelector('#video').paused);
          assert.deepEqual(await video.evaluate(v=>[v.volume,v.muted,v.playbackRate]),[.35,false,1.25]);
          assert.deepEqual(await layer.evaluate(el=>el.moves),manual?[]:['translateY(-100%)'],
            '慢连播向上翻一次，减少动态效果时直接交接');
          await layer.dispose();
        }
        await page.emulateMedia({reducedMotion:'no-preference'});
        // 目标地址已绑定但是媒体数据仍挂起：取消真实 pending play，不让新集意外开始。
        await page.evaluate(()=>window.__hg.playEpisode(0,0,0,false));
        await page.waitForFunction(()=>document.querySelector('#video').videoWidth===64&&!document.querySelector('#video').paused&&document.querySelector('#video').currentTime>0.1);
        delayedMedia=true;
        delayNext=true;
        await page.evaluate(()=>{window.__hg.prefetch.stop();window.__hg.prefetch.cache.clear();window.__hg.nextEpisode({auto:true});});
        await page.waitForFunction(()=>document.querySelector('.p-next-frame canvas'));
        await releaseGate();
        for(let i=0;!releaseMedia&&i<100;i++)await new Promise(r=>setTimeout(r,10));
        assert(releaseMedia);
        await page.waitForFunction(()=>!window.__hg.state.epSwitching && window.__hg.state.srcEpKey && !window.__hg.state.mediaReadyEp && document.querySelector('#video').getAttribute('src').includes('101.mp4'));
        await page.locator('#btnPlayToggle').evaluate(b=>b.click());
        assert(await video.evaluate(v=>v.paused));
        assert.equal(await page.evaluate(()=>window.__hg.state.switchWantsPlay),false);
        await page.keyboard.press('Space');
        assert.equal(await page.evaluate(()=>window.__hg.state.switchWantsPlay),true);
        await page.keyboard.press('Space');
        assert(await video.evaluate(v=>v.paused));
        releaseMedia();releaseMedia=null;
        await page.waitForFunction(()=>document.querySelector('#video').readyState>=2&&document.querySelector('#video').videoWidth===80&&document.querySelector('#video').paused);
        await page.waitForTimeout(200);
        assert(await video.evaluate(v=>v.paused&&v.currentTime<.1));
        await page.keyboard.press('Space');
        await page.waitForFunction(()=>!document.querySelector('.p-next-frame')&&!document.querySelector('#video').paused);
        // 目标高清连续失败（含一次同档重试）必须切到较低档位并自然显示新一集。
        await page.evaluate(()=>window.__hg.playEpisode(0,0,0,false));
        await page.waitForFunction(()=>document.querySelector('#video').videoWidth===64&&!document.querySelector('#video').paused&&document.querySelector('#video').currentTime>0.1);
        delayNext=true;failHigh=true;
        await page.evaluate(()=>{window.__hg.prefetch.stop();window.__hg.prefetch.cache.clear();window.__hg.nextEpisode({auto:true});});
        await page.waitForFunction(()=>document.querySelector('.p-next-frame canvas'));
        await releaseGate();
        await page.waitForFunction(()=>!document.querySelector('.p-next-frame')&&document.querySelector('#video').videoWidth===80&&!document.querySelector('#video').paused&&window.__hg.state.qualityKey==='480p');
        failHigh=false;
        // 首次目标流失败，同档重载后真实新帧应释放遮罩，而非等 10 秒。
        await page.evaluate(()=>window.__hg.playEpisode(0,0,0,false));
        await page.waitForFunction(()=>document.querySelector('#video').videoWidth===64&&!document.querySelector('#video').paused&&document.querySelector('#video').currentTime>0.1);
        delayNext=true;
        await page.evaluate(()=>{window.__hg.prefetch.stop();window.__hg.prefetch.cache.clear();window.__hg.nextEpisode({auto:true});});
        await page.waitForFunction(()=>document.querySelector('.p-next-frame canvas'));
        failMediaOnce=true;
        await releaseGate();
        await page.waitForFunction(()=>!document.querySelector('.p-next-frame')&&document.querySelector('#video').videoWidth===80&&!document.querySelector('#video').paused);
        assert(retrySeen,'真实同档重试必须携带重载参数');
        // 挂起超过硬上限时必须移除画布，但不能误开旧视频或改变选集。
        await page.evaluate(()=>window.__hg.playEpisode(0,0,0,false));
        await page.waitForFunction(()=>document.querySelector('#video').videoWidth===64&&!document.querySelector('#video').paused&&document.querySelector('#video').currentTime>0.1);
        delayNext=true;
        await page.evaluate(()=>{window.__hg.prefetch.stop();window.__hg.prefetch.cache.clear();window.__hg.nextEpisode({auto:true});});
        await page.waitForFunction(()=>document.querySelector('.p-next-frame canvas'));
        await page.waitForFunction(()=>!document.querySelector('.p-next-frame'),null,{timeout:12000});
        assert(await video.evaluate(v=>v.paused));
        await releaseGate();
        await page.waitForFunction(()=>document.querySelector('#video').videoWidth===80&&!document.querySelector('#video').paused);
        // 有声自动播放被浏览器拒绝时，不能让冻结的旧画面挡住点击继续。
        await page.evaluate(()=>window.__hg.playEpisode(0,0,0,false));
        await page.waitForFunction(()=>document.querySelector('#video').videoWidth===64&&!document.querySelector('#video').paused&&document.querySelector('#video').currentTime>0.1);
        await page.evaluate(()=>{window.originalPlay=HTMLMediaElement.prototype.play;HTMLMediaElement.prototype.play=function(){if(this.id==='video'&&window.__hg.state.epIdx===1)return Promise.reject(new DOMException('测试权限拒绝','NotAllowedError'));return window.originalPlay.call(this)};});
        delayNext=true;
        await page.evaluate(()=>{window.__hg.prefetch.stop();window.__hg.prefetch.cache.clear();window.__hg.nextEpisode({auto:true});});
        await page.waitForFunction(()=>document.querySelector('.p-next-frame canvas'));
        await releaseGate();
        await page.waitForFunction(()=>!document.querySelector('.p-next-frame')&&document.querySelector('#video').videoWidth===80&&document.querySelector('#video').paused);
        await page.evaluate(()=>{HTMLMediaElement.prototype.play=window.originalPlay;});
        await page.locator('#btnCenterPlay').evaluate(b=>b.click());
        await page.waitForFunction(()=>!document.querySelector('#video').paused);
      }
      // 旧浏览器的无 requestVideoFrameCallback 分支，同样必须等下一集真实数据。
      await page.evaluate(()=>{HTMLVideoElement.prototype.requestVideoFrameCallback=undefined;HTMLVideoElement.prototype.cancelVideoFrameCallback=undefined;window.__hg.playEpisode(0,0,0,false)});
      await page.waitForFunction(()=>document.querySelector('#video').videoWidth===64 && !document.querySelector('#video').paused && document.querySelector('#video').currentTime>0.1);
      delayNext=true;
      await page.evaluate(()=>{window.__hg.prefetch.stop();window.__hg.prefetch.cache.clear();window.__hg.nextEpisode({auto:true});});
      await page.waitForFunction(()=>document.querySelector('.p-next-frame canvas'));
      assert(await checkRed());
      await releaseGate();
      await page.waitForFunction(()=>!document.querySelector('.p-next-frame')&&document.querySelector('#video').videoWidth===80&&!document.querySelector('#video').paused);
      await page.evaluate(()=>window.__hg.playEpisode(0,0,0,false));
      await page.waitForFunction(()=>document.querySelector('#video').videoWidth===64 && !document.querySelector('#video').paused && document.querySelector('#video').currentTime>0.1);
      delayNext=true;
      await page.evaluate(()=>{window.__hg.prefetch.stop();window.__hg.prefetch.cache.clear();window.__hg.nextEpisode({auto:true});});
      await page.waitForFunction(()=>document.querySelector('.p-next-frame canvas'));
      await page.locator('#btnClosePlayer').evaluate(b=>b.click());
      assert.equal(await page.locator('.p-next-frame').count(),0);await releaseGate();
      await page.waitForFunction(()=>document.getElementById('player').classList.contains('hidden'));
    } else {
      await page.locator('#btnClosePlayer').evaluate(b=>b.click());
      assert.equal(await page.locator('.p-next-frame').count(),0);
    }
    assert.deepEqual(errors,[]);
    console.log('PASS',kind,'预加载接管、冷切换保持画面、旋转、失败/关闭清理（在线），音量倍速保留。拖至片尾前 250ms 到新集播放',elapsed,'ms');
  } catch(e) {
    console.error({kind,plays,errors,requests:requests.slice(-12)});
    throw e;
  } finally {await page.close();}
}

let browser;
try {
  generate();
  browser=await chromium.launch({...(process.env.CHROME_PATH?{executablePath:process.env.CHROME_PATH}:{channel:'chrome'}),
    headless:true,args:['--mute-audio']});
  for(const kind of ['local','mp4','hls']) await check(browser,kind);
} finally {
  await browser?.close();
  rmSync(sample,{recursive:true,force:true});
}
