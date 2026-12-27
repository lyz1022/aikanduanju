// node server/tests/preload-ui.mjs。真实 Chrome 解码 FFmpeg 样片，所有网络请求均在本机拦截。
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {existsSync, mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {chromium} from 'playwright-core';

const root = 'http://localhost:18892';
const web = fileURLToPath(new URL('../../web/',import.meta.url));
const sample = mkdtempSync(join(tmpdir(),'aikan-preload-'));
const source = 'hongguo', id = '2345';
const episodes = [0,1,2].map(index => ({id:String(100+index),name:'第 '+(index+1)+' 集'}));

// 每集画面宽度不同，确保切集后真正解码了对应视频。
function generate() {
  for (const [index,ep] of episodes.entries()) {
    const file = join(sample,ep.id+'.mp4');
    execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','testsrc2=s='+(64+16*index)+'x128:r=10:d=48',
      '-f','lavfi','-i','sine=frequency=440:duration=48','-c:a','aac','-b:a','32k',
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
  page.on('pageerror',e=>errors.push(e.message));
  const season = {source,seriesId:id,title:'本机样本',seriesName:'本机样本',groupId:'sample',season:1,
    total:episodes.length,finished:true,episodes:episodes.map((ep,index)=>({...ep,index,number:index+1,
      status:'ready',file:'/api/downloads/dl-test-abcdef/episodes/'+index,codec:'h264',bytes:12345}))};
  await page.addInitScript(()=>localStorage.setItem('hg_rate_v1','1.25'));
  await page.route('**/*',route=>{
    const request=route.request(), {origin,pathname,searchParams}=new URL(request.url());
    if(origin!==root) return route.abort();
    if(pathname==='/api/play') {
      const ep=searchParams.get('id');
      plays.push(ep);
      const url='/api/media/'+ep+(hls?'.m3u8':'.mp4');
      return route.fulfill({json:hls?{type:'hls',url}:{type:'mp4',url,
        quality:{options:[{key:'720p',label:'高清',codec:'h264',height:720,url}]}}});
    }
    const index=season.episodes.findIndex(ep=>ep.file===pathname);
    const name=index>=0?episodes[index].id+'.mp4':/^\/api\/media\/(\d+\.(?:mp4|m3u8|ts))$/.exec(pathname)?.[1];
    if(name) {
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
    const third=await warmNext(1);
    await page.evaluate(()=>document.querySelector('#btnClosePlayer').click());
    await page.waitForFunction(()=>document.getElementById('player').classList.contains('hidden'));
    assert(await third.evaluate(v=>v.paused && !v.isConnected && !v.getAttribute('src')),'关闭时应回收下一集');
    assert.equal(await page.locator('video[aria-hidden=true]').count(),0);
    assert.deepEqual(plays,local?[]:['100','101','102']);
    assert.deepEqual(errors,[]);
    console.log('PASS',kind,'复用下一集、无重复请求、音量倍速保留、关闭清理。拖至片尾前 250ms 到新集播放',elapsed,'ms');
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
