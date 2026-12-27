// node server/tests/player-volume-ui.mjs [--webkit]。截图测量真实轨道，滑块可见不能证明轨道存在。
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdirSync} from 'node:fs';
import {chromium,webkit} from 'playwright-core';
import {localQualityFixture} from './quality-fixture.mjs';

const engine=process.argv.includes('--webkit')?webkit:chromium;
const shots=process.env.VOLUME_SHOTS;
if(shots)mkdirSync(shots,{recursive:true});
const {base,close}=await localQualityFixture();
let browser;
try{
  browser=await engine.launch(engine===webkit?{}:{channel:'chrome',args:['--mute-audio']});
  const p=await browser.newPage({viewport:{width:1291,height:744},deviceScaleFactor:2,serviceWorkers:'block'});
  p.setDefaultTimeout(9000);
  const errors=[];
  p.on('pageerror',error=>errors.push(error.message));
  await p.route('**/*',r=>new URL(r.request().url()).origin===base?r.continue():r.abort());
  await p.addInitScript(()=>{
    document.addEventListener('loadstart',e=>{if(e.target.id==='video')e.target.muted=true;},true);
  });
  await p.goto(base+'/?token=test-only&debug=1#offline');
  await p.locator('.of-grid .of-cover').first().click();
  await p.waitForFunction(()=>document.getElementById('video').currentTime>0);
  const video=p.locator('#video'),volume=p.locator('#pVolume'),mute=p.locator('#btnMute');
  const time=await video.evaluate(v=>{v.pause();v.muted=false;v.volume=.5;return v.currentTime;});
  const checkValue=async value=>{
    await p.waitForFunction(v=>Math.abs(+document.getElementById('pVolume').value-v)<.001,value);
    const actual=await video.evaluate(v=>v.muted?0:v.volume);
    assert(Math.abs(actual-value)<.001,'滑块和播放器的音量一致');
  };
  const shot=async name=>{
    if(shots)await p.locator('.p-bottom').screenshot({path:shots+'/'+engine.name()+'-'+name+'.png'});
  };
  const checkTrack=async value=>{
    await checkValue(value);
    const box=await volume.boundingBox();
    assert(box.width>=44&&box.height>=44,'保留音量条的指针操作区域');
    const png=await volume.screenshot({scale:'css'});
    const rgb=execFileSync('ffmpeg',['-v','error','-i','pipe:0','-f','rawvideo','-pix_fmt','rgb24','pipe:1'],{input:png});
    const width=png.readUInt32BE(16),height=png.readUInt32BE(20);
    assert.equal(rgb.length,width*height*3);
    for(const x of [Math.round(width*.25),Math.round(width*.75)]){
      const pixel=y=>rgb.subarray((y*width+x)*3,(y*width+x)*3+3);
      const lit=x<width*value;
      const matches=Array.from({length:height},(_,i)=>{
        const [r,g,b]=pixel(i);
        return lit?r>155&&r-g>80&&r-b>80:Math.min(r,g,b)>70&&Math.max(r,g,b)<220;
      });
      const n=matches.filter(Boolean).length;
      assert(n>=3&&n<=5,'轨道有效高度应为 4 像素。实测 '+n+'，位置 '+x+'，音量 '+value);
      assert(matches[Math.floor(height/2)],'轨道必须与滑块中心对齐');
    }
  };
  await checkValue(.5);
  await shot('half');
  await checkTrack(.5);
  await mute.click();await checkTrack(0);await shot('muted');
  await mute.click();await checkTrack(.5);
  await volume.focus();await volume.press('ArrowRight');await checkValue(.55);
  await volume.press('End');await checkTrack(1);
  await volume.press('Home');await checkTrack(0);
  const {x,y,width,height}=await volume.boundingBox();
  await p.mouse.move(x+6,y+height/2);
  await p.mouse.down();await p.mouse.move(x+width/2,y+height/2,{steps:6});await p.mouse.up();
  await checkTrack(.5);
  assert(await video.evaluate((v,t)=>v.paused&&Math.abs(v.currentTime-t)<.1,time),'调音量不跳播');
  console.log('PASS',engine.name(),'1291 × 744 轨道像素、静音恢复、键盘、拖动和播放进度');
  for(const width of [1440,1024,941,940,390]){
    await p.setViewportSize({width,height:800});
    assert.equal(await volume.isVisible(),width>940);
    if(width>940)await checkTrack(.5);
  }
  await p.setViewportSize({width:1291,height:744});
  await p.locator('#btnEpisodes').click();
  await volume.waitFor({state:'hidden'});
  await p.locator('#btnEpClose').click();await checkTrack(.5);
  assert.deepEqual(errors,[]);
  console.log('PASS',engine.name(),'桌面、窄屏和选集面板开关后布局正确');
}finally{await browser?.close();await close();}
