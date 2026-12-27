// node server/tests/picture-gestures.mjs。只使用内存中的无声彩条和本仓库页面。
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {existsSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {chromium} from 'playwright-core';

const root='http://localhost:18899', web=fileURLToPath(new URL('../../web/',import.meta.url));
const source='hongguo', id='test-pictures';
const episodes=['red','blue'].map((color,i)=>({id:String(i+1),name:'第 '+(i+1)+' 集',color}));
const movies=new Map();
function stream(ep,width){
  const url='/api/media/'+ep.id+'-'+width+'.mp4';
  // 中央白带用于检验实际合成画面中正片与预览的缩放、偏移是否相同。
  const filter='color=c='+ep.color+':s='+width+'x'+width*16/9+':r=12:d=60,'+
    'drawbox=x=iw*0.45:y=0:w=iw*0.1:h=ih:c=white:t=fill';
  movies.set(url,execFileSync('ffmpeg',['-v','error','-f','lavfi','-i',filter,'-an',
    '-c:v','libx264','-preset','ultrafast','-g','12','-pix_fmt','yuv420p',
    '-movflags','frag_keyframe+empty_moov','-f','mp4','pipe:1']));
  return {key:width+'p',url,label:width+'P',height:width,codec:'h264'};
}
const plays=episodes.map(ep=>{
  const options=[stream(ep,360),stream(ep,180)];
  return {type:'mp4',url:options[0].url,quality:{options}};
});
async function routes(route){
  const req=route.request(),{origin,pathname,searchParams}=new URL(req.url());
  if(origin!==root)return route.abort();
  if(pathname==='/api/play')return route.fulfill({json:plays[Number(searchParams.get('id'))-1]});
  const movie=movies.get(pathname);
  if(movie){
    const range=/^bytes=(\d+)-(\d*)$/.exec(req.headers().range||'');
    const a=range?+range[1]:0,b=range?.[2]?Math.min(+range[2],movie.length-1):movie.length-1;
    const headers={'accept-ranges':'bytes'};
    if(range)headers['content-range']='bytes '+a+'-'+b+'/'+movie.length;
    return route.fulfill({status:range?206:200,headers,contentType:'video/mp4',body:movie.subarray(a,b+1)});
  }
  if(pathname==='/health'||pathname.startsWith('/api/')){
    const show=searchParams.get('id') || id, collectionId=show==='other'?show:'series-one';
    return route.fulfill({json:{
      '/health':{ok:true,tokenRequired:false,managementEnabled:true},
      '/api/sources':{active:source,sources:[{id:source,name:'演练'}]},
      '/api/home':{items:[],classes:[]},
      '/api/downloads/local':{source,id,active:false,items:[]},
      '/api/detail':{source,id:show,collectionId,title:'画面测试',episodes,lines:[{flag:'hg',name:'演练',episodes}]}
    }[pathname]||{}});
  }
  const file=join(web,pathname==='/'?'index.html':pathname);
  return existsSync(file)?route.fulfill({path:file}):route.abort();
}

const browser=await chromium.launch({
  ...(process.env.CHROME_PATH?{executablePath:process.env.CHROME_PATH}:{channel:'chrome'}),
  args:['--mute-audio']
});
try{
  const portrait={width:390,height:844}, landscape={width:844,height:390};
  const page=await browser.newPage({viewport:portrait,isMobile:true,hasTouch:true,serviceWorkers:'block'});
  page.setDefaultTimeout(9000);
  const errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  await page.route('**/*',routes);
  await page.addInitScript(()=>{
    localStorage.setItem('hg_autonext','1');
    localStorage.setItem('hg_rate_v1','1.25');
  });
  const cdp=await page.context().newCDPSession(page);
  const touch=(type,...points)=>cdp.send('Input.dispatchTouchEvent',{type,
    touchPoints:points.map(([x,y],id)=>({id,x,y}))});
  const start=(...p)=>touch('touchStart',...p);
  const move=(...p)=>touch('touchMove',...p);
  const end=()=>touch('touchEnd');
  const el=s=>page.locator(s);
  const video=el('#video');
  const playing=(i,width=0)=>page.waitForFunction(([index,w])=>{
    const v=document.getElementById('video'),s=window.__hg.state;
    return s.epIdx===index && !s.epSwitching && !s.switching && v.readyState>=2 &&
      !v.paused && !v.seeking && (w?v.videoWidth===w:v.videoWidth>0) && v.currentTime>0 &&
      !document.querySelector('.p-swipe-track');
  },[i,width]);
  const idle=()=>el('.player-inner.ui-idle').waitFor();
  const controls=()=>el('.player-inner:not(.ui-idle)').waitFor();
  const view=()=>page.evaluate(()=>window.__hg.pictureView.get());
  const choose=m=>page.evaluate(mode=>window.__hg.pictureView.choose(mode),m);
  const settle=()=>page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))));
  const tap=()=>page.touchscreen.tap(160,375);
  const state=()=>video.evaluate(v=>[window.__hg.state.epIdx,v.paused,v.playbackRate,
      document.querySelector('.player-inner').classList.contains('ui-idle'),window.visualViewport.scale]);
  const preserved=async expected=>{
    const actual=await view();
    assert.equal(actual.mode,expected.mode);
    for(const key of ['zoom','x','y'])assert(Math.abs(actual[key]-expected[key])<(key==='zoom'?.01:2),
      key+' '+JSON.stringify({actual,expected}));
  };
  function stripe(input,y,dominant){
    const row=execFileSync('ffmpeg',['-v','error','-i','pipe:0','-vf','crop=390:2:0:'+y,
      '-pix_fmt','rgb24','-f','rawvideo','pipe:1'],{input});
    const pixels=[];
    assert(row[30+dominant]>160,'画面底色 '+[...row.subarray(30,33)]);
    for(let x=0;x<390;x++)if(Math.min(...row.subarray(3*x,3*x+3))>170)pixels.push(x);
    assert(pixels.length>0,'找不到白带');
    return [pixels[0],pixels.at(-1)];
  }
  await page.goto(root+'/?debug=1&source='+source+'&id='+id);
  await el('#dEps .ep-play').first().tap();
  await playing(0);
  assert.equal((await view()).mode,'contain');
  await choose('cover');
  await idle();

  // 在隐藏控制栏的情况下按住，第二根手指加入时应立即解除倍速。
  await start([135,422]);
  await page.waitForFunction(()=>document.querySelector('#video').playbackRate===2);
  await start([135,422],[255,422]);
  await page.waitForFunction(()=>document.querySelector('#video').playbackRate===1.25);
  for(let r=70;r<=100;r+=10)await move([195-r,422],[195+r,422]);
  await settle();
  const zoomed=await view();
  assert(zoomed.zoom>1.4 && zoomed.zoom<2,JSON.stringify(zoomed));
  await move([125,452],[325,452]);
  await settle();
  const shifted=await view();
  assert(shifted.x>zoomed.x+20 && shifted.y>zoomed.y+20,JSON.stringify({zoomed,shifted}));
  await end();
  await page.waitForTimeout(380);
  assert.deepEqual(await state(),[0,false,1.25,true,1]);
  await preserved(shifted);
  console.log('PASS 长按转双指缩放和平移，松手不暂停、不切集、不唤醒、不放大整页');

  // 取合成画面，正片红底与下一集蓝底应有相同的白带位置和宽度。
  await start([164,540]);
  await move([164,292]);
  await el('.p-swipe-panel canvas').waitFor();
  await settle();
  const image=await page.screenshot(),first=stripe(image,300,0),next=stripe(image,748,2);
  assert(first[0]>170 && first[1]-first[0]>57,JSON.stringify(first));
  assert(first.every((x,i)=>Math.abs(x-next[i])<5),JSON.stringify({first,next}));
  await end();await playing(1);await preserved(shifted);
  await start([145,300]);await move([145,525]);await end();
  await playing(0);await preserved(shifted);
  console.log('PASS 放大后单指上下切集，预览与正片缩放、偏移屏幕像素一致');

  // 已经越过单指切换阈值，再加入第二指时，本次切换须作废。
  await start([130,530]);await move([130,295]);
  await el('.p-swipe-track').waitFor();
  await start([130,295],[240,295]);
  await move([120,300],[250,300]);await end();
  await page.waitForTimeout(420);
  assert.deepEqual(await state(),[0,false,1.25,true,1]);
  assert.equal(await el('.p-swipe-track').count(),0);
  const adjusted=await view();
  await tap();await controls();await page.waitForTimeout(380);
  assert.deepEqual(await state(),[0,false,1.25,false,1]);
  await tap();
  await page.waitForFunction(()=>document.getElementById('video').paused);
  await page.tap('#btnPlayToggle');await playing(0);
  await start([160,380]);
  await page.waitForFunction(()=>document.querySelector('#video').playbackRate===2);
  await end();await page.waitForTimeout(380);
  assert.deepEqual((await state()).slice(0,3),[0,false,1.25]);
  await preserved(adjusted);
  console.log('PASS 单指滑动转双指无误切集，轻点唤醒、再次暂停、长按两倍松手还原');

  await page.tap('#btnEpisodes');
  await el('#pEpisodePanel.open').waitFor();
  await preserved(adjusted);
  await page.tap('#btnEpClose');
  await page.tap('#btnQuality');
  await page.tap('#qualityMenu button[data-quality="180p"]');
  await playing(0,180);await preserved(adjusted);
  await idle();
  await video.evaluate(v=>{v.currentTime=v.duration-.24;});
  await playing(1,180);await preserved(adjusted);
  assert.deepEqual(await state(),[1,false,1.25,true,1]);
  console.log('PASS 竖屏选集、切换清晰度、自动连播保持画面和隐藏状态');

  await page.setViewportSize(landscape);await settle();
  assert.equal((await view()).mode,'contain');
  await choose('4-3');
  if(await el('.player-inner.ui-idle').count())await page.touchscreen.tap(325,170);
  await controls();await page.waitForTimeout(380);
  await page.tap('#btnFull');
  await page.waitForFunction(()=>document.fullscreenElement);
  await settle();
  assert.equal((await view()).mode,'4-3');
  await page.tap('#btnEpisodes');
  await el('#pEpisodePanel.open').waitFor();
  await el('#pEpisodePanel').evaluate(panel=>Promise.all(panel.getAnimations().map(a=>a.finished)));
  await settle();
  const stage=await el('#pStage').boundingBox(),panel=await el('#pEpisodePanel').boundingBox();
  assert(Math.abs(stage.x+stage.width-panel.x)<1,JSON.stringify({stage,panel}));
  assert.equal((await view()).mode,'4-3');
  await page.tap('#btnEpClose');await page.tap('#btnFull');
  await page.waitForFunction(()=>!document.fullscreenElement);
  await page.setViewportSize(portrait);await settle();await preserved(adjusted);
  await page.evaluate(()=>window.__hg.pictureView.reset());
  const reset=await view();
  assert.deepEqual([reset.mode,reset.zoom,reset.x,reset.y],['cover',1,0,0]);
  await playing(1);

  console.log('PASS 横竖屏分开记忆，全屏选集侧栏适配、旋转恢复和一键复位');

  // 用实际视频尺寸和画面窗口测量。仅检查选中态无法发现视频节点定位错误。
  const before=await video.evaluate(v=>[v.currentSrc,v.currentTime,v.videoWidth,v.videoHeight]);
  for(const [mode,w,h] of [
    ['contain',390,390*16/9],['cover',844*9/16,844],['fill',390,844],
    ['16-9',390,390*9/16],['9-16',390,390*16/9],['4-3',390,390*3/4],
    ['native',before[2],before[3]]
  ]){
    await choose(mode);await settle();
    const rect=await video.evaluate(v=>{
      const {x,y,width,height}=v.getBoundingClientRect();
      if(getComputedStyle(v).objectFit==='contain'){
        const ratio=Math.min(width/v.videoWidth,height/v.videoHeight);
        return [v.videoWidth*ratio,v.videoHeight*ratio,x+width/2,y+height/2];
      }
      return [width,height,x+width/2,y+height/2];
    });
    assert(rect.every((n,i)=>Math.abs(n-[w,h,195,422][i])<1),mode+' '+rect);
  }
  assert(await video.evaluate((v,[src,t])=>v.currentSrc===src && !v.paused && v.currentTime>=t,before));
  console.log('PASS 7 种比例均居中且实际画幅符合预期，播放不中断');

  await choose('fill');
  await start([174,422],[216,422]);await move([35,422],[355,422]);await end();
  assert.equal((await view()).zoom,3);
  await start([35,422],[355,422]);await move([162,422],[228,422]);await end();
  const minimum=await view();
  assert.deepEqual([minimum.zoom,minimum.x,minimum.y],[1,0,0]);
  await page.evaluate(()=>window.__hg.pictureView.setDefault());
  await choose('cover');
  await start([135,422],[255,422]);await move([100,412],[310,412]);await end();
  const saved=await view();
  assert(saved.zoom>1.5 && saved.custom && saved.defaultMode==='fill');
  const enter=async show=>{
    await page.goto(root+'/?debug=1&source='+source+'&id='+show);
    await el('#dEps .ep-play').first().tap();
    await playing(0);await settle();
  };
  await enter('other');
  assert.equal((await view()).mode,'fill');
  assert.equal((await view()).custom,false);
  await enter('same-season-2');
  await preserved(saved);
  await enter(id);
  await preserved(saved);
  await page.evaluate(()=>window.__hg.pictureView.inherit());
  await enter(id);
  assert.equal((await view()).mode,'fill');
  assert.equal((await view()).custom,false);
  console.log('PASS 实际双指 100% 至 300% 夹限，单剧偏好跨季继承、其他剧隔离与清除偏好');
  assert.deepEqual(errors,[]);
}finally{await browser.close();}
