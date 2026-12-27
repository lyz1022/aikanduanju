// node server/tests/swipe-preview-ui.mjs。在线 MP4/HLS 用本机生成的红、绿、蓝三集模拟，检查 Chrome 合成后的屏幕像素。
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {existsSync, mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {chromium} from 'playwright-core';

const root='http://localhost:18898';
const web=fileURLToPath(new URL('../../web/',import.meta.url));
const source='hongguo', id='2568';
const episodes=['red','lime','blue'].map((color,index)=>{
  const file=execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','color=c='+color+':s=180x320:r=12:d=60',
    '-f','lavfi','-i','sine=frequency='+(330+110*index)+':duration=60','-c:a','aac','-b:a','32k',
    '-c:v','libx264','-preset','ultrafast','-g','12','-pix_fmt','yuv420p',
    '-movflags','frag_keyframe+empty_moov','-f','mp4','pipe:1']);
  return {id:String(index+1),name:'第 '+(index+1)+' 集',color,file};
});
const list=episodes.map(({id,name})=>({id,name}));
const browser=await chromium.launch({
  ...(process.env.CHROME_PATH?{executablePath:process.env.CHROME_PATH}:{channel:'chrome'}),
  args:['--mute-audio']
});
async function check(kind,folder) {
  const page=await browser.newPage({
    viewport:{width:390,height:844},isMobile:true,hasTouch:true,serviceWorkers:'block'
  });
  const errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  page.setDefaultTimeout(7000);
  await page.addInitScript(()=>{
    localStorage.setItem('hg_autonext','0');
    // 预览可以静音解码，但从未允许用另一条音轨抢占当前声音。
    window.audiblePreviews=[];
    document.addEventListener('playing',e=>{
      if(e.target.id!=='video'&&!e.target.muted&&e.target.volume>0)window.audiblePreviews.push(e.target.id);
    },true);
  });
  await page.route('**/*',route=>{
    const req=route.request(),{origin,pathname,searchParams}=new URL(req.url());
    if(origin!==root)return route.abort();
    if(pathname==='/api/play'){
      const url='/api/media/'+searchParams.get('id')+(kind==='hls'?'.m3u8':'.mp4');
      // 模拟直连不可达的第三方线路。取帧必须能通过站内代理读取第 3 集。
      if(kind==='hls'&&searchParams.get('id')==='3')return route.fulfill({json:{
        type:'hls',direct:true,url:'https://unreachable.invalid/3.m3u8',proxyUrl:'/api/hls?u=3'
      }});
      if(kind==='hls')return route.fulfill({json:{type:'hls',url}});
      return route.fulfill({json:{type:'mp4',url,quality:{options:[{key:'720p',label:'高清',codec:'h264',height:720,url}]}}});
    }
    if(kind==='hls'&&pathname==='/api/hls'&&searchParams.get('u')==='3'){
      const body=readFileSync(join(folder,'3.m3u8'),'utf8').replace(/^([0-9]+\.ts)$/gm,'/api/media/$1');
      return route.fulfill({contentType:'application/vnd.apple.mpegurl',body});
    }
    const fileName=/^\/api\/media\/(\d+\.(?:m3u8|ts))$/.exec(pathname)?.[1];
    if(kind==='hls'&&fileName){
      const contentType=fileName.endsWith('.ts')?'video/mp2t':'application/vnd.apple.mpegurl';
      return route.fulfill({contentType,body:readFileSync(join(folder,fileName))});
    }
    const media=episodes.find(ep=>pathname==='/api/media/'+ep.id+'.mp4');
    if(media){
      const range=/^bytes=(\d+)-(\d*)$/.exec(req.headers().range||'');
      const a=range?+range[1]:0,b=range?.[2]?Math.min(+range[2],media.file.length-1):media.file.length-1;
      const headers={'accept-ranges':'bytes'};
      if(range)headers['content-range']='bytes '+a+'-'+b+'/'+media.file.length;
      return route.fulfill({status:range?206:200,headers,contentType:'video/mp4',body:media.file.subarray(a,b+1)});
    }
    if(pathname==='/health'||pathname.startsWith('/api/')){
      return route.fulfill({json:{
        '/health':{ok:true,tokenRequired:false,managementEnabled:true},
        '/api/sources':{active:source,sources:[{id:source,name:'测试来源'}]},
        '/api/home':{items:[],classes:[]},
        '/api/downloads/local':{source,id,active:false,items:[]},
        '/api/detail':{source,id,title:'预览测试',episodes:list,lines:[{flag:'test',name:'测试线路',episodes:list}]}
      }[pathname]||{}});
    }
    const file=join(web,pathname==='/'?'index.html':pathname);
    return existsSync(file)?route.fulfill({path:file}):route.abort();
  });

  await page.goto(root+'/?debug=1&source='+source+'&id='+id);
  await page.locator('#dEps .ep-play').nth(1).tap();
  const video=page.locator('#video');
  await page.waitForFunction(()=>{
    const v=document.querySelector('#video');
    return !v.paused&&!v.muted&&v.readyState>=2&&v.currentTime>0;
  });
  await page.locator('.player-inner.ui-idle').waitFor();
  const firstTime=await video.evaluate(v=>v.currentTime);
  const box=await page.locator('#pStage').boundingBox();
  const cdp=await page.context().newCDPSession(page);
  const touch=(type,y)=>cdp.send('Input.dispatchTouchEvent',{type,touchPoints:y?[{x:160,y}]:[]});
  const start=()=>touch('touchStart',435);
  const move=dy=>touch('touchMove',435+dy);
  async function rebound(){
    await touch('touchEnd');
    await page.waitForFunction(()=>!document.querySelector('.p-swipe-track')&&
      getComputedStyle(document.querySelector('#video')).transform==='none');
    assert.deepEqual(await video.evaluate(v=>[window.__hg.state.epIdx,v.paused,v.muted,v.playbackRate]),[1,false,false,1]);
  }
  async function color(index,y){
    // 检查最终显示像素，避免仅有 canvas 但黑边、全透明或放在屏幕外时误判成功。
    const clip={x:Math.round(box.x+box.width*.2),y:Math.round(y)-5,width:10,height:10};
    let rgb;
    const until=Date.now()+3000;
    do{
      const input=await page.screenshot({clip});
      rgb=[...execFileSync('ffmpeg',['-v','error','-i','pipe:0','-vf','scale=1:1','-pix_fmt','rgb24','-f','rawvideo','pipe:1'],{input})];
      if(rgb[index]>=85 && rgb[index]>=Math.max(...rgb.filter((_,i)=>i!==index))+55)return;
    }while(Date.now()<until);
    assert.fail('期望第 '+(index+1)+' 集 '+episodes[index].color+' 画面，实际屏幕 RGB '+rgb);
  }
  async function preview(dy){
    await move(dy);
    await color(dy>0?0:2,box.y+(dy>0?15:box.height-15));
    await color(1,box.y+box.height/2);
    assert.equal(await page.locator('.p-swipe-panel canvas:visible').count(),1);
    assert.deepEqual(await video.evaluate(v=>[window.__hg.state.epIdx,v.paused,v.muted]),[1,false,false]);
  }
  await color(1,box.y+box.height/2);
  for(const dy of [-60,60,-110,110]){
    await start();await preview(dy);await rebound();
  }
  console.log('PASS',kind,'在线第 2 集片头短滑 60 和 110 像素，实际显示上集红色、下集蓝色，当前集绿色画面持续播放');
  await start();await preview(165);await preview(-110);await rebound();
  await start();await preview(-165);await preview(110);await rebound();
  const finalTime=await video.evaluate(v=>v.currentTime);
  assert(finalTime>firstTime && finalTime<25);
  assert.deepEqual(await page.evaluate(()=>window.audiblePreviews),[]);
  assert.deepEqual(errors,[]);
  console.log('PASS',kind,'同次滑动换方向可更新预览，松手不足阈值回弹，未切集或引入额外声音');
  async function change(dy,i){
    await start();await move(dy);await touch('touchEnd');
    await page.waitForFunction(i=>{
      const v=document.querySelector('#video');
      return window.__hg.state.epIdx===i && !document.querySelector('.p-swipe-track') &&
        !v.seeking && !v.paused && v.readyState>=2 && v.currentTime>0;
    },i);
  }
  await video.evaluate(v=>{v.currentTime=19.5;});
  await page.waitForFunction(()=>!document.querySelector('#video').seeking);
  await change(190,0);
  assert(await video.evaluate(v=>v.currentTime<3));
  await change(-190,1);
  const returned=await video.evaluate(v=>v.currentTime);
  assert(returned>=19.4 && returned<22,'切回时位置 '+returned);
  assert.equal(await page.locator('#pProgress').evaluate(e=>+e.getAttribute('aria-valuenow')>25),true);
  console.log('PASS',kind,'从第 2 集切到第 1 集再返回后，视频位置和进度条恢复');
  await page.close();
}

const folder=mkdtempSync(join(tmpdir(),'aikan-swipe-preview-'));
try{
  for(const {id,file} of episodes){
    execFileSync('ffmpeg',['-v','error','-i','pipe:0','-c','copy','-f','hls','-hls_time','1',
      '-hls_playlist_type','vod','-hls_segment_filename',id+'%03d.ts',id+'.m3u8'],{cwd:folder,input:file});
  }
  for(const kind of ['mp4','hls'])await check(kind,folder);
}finally{
  await browser.close();
  rmSync(folder,{recursive:true,force:true});
}
