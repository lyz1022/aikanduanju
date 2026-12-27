// node server/tests/download-icons-ui.mjs [--webkit]。只读取本机静态资源，队列使用内存样本。
import assert from 'node:assert/strict';
import {existsSync,readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {chromium,webkit} from 'playwright-core';

const base='http://localhost:18956', web=fileURLToPath(new URL('../../web/',import.meta.url));
const sprite=readFileSync(web+'icons/ui.svg','utf8');
const old=sprite.replace(/<symbol id="(?:arrow-up-down|ellipsis)".*?<\/symbol>/g,'');
const engine=process.argv.includes('--webkit')?webkit:chromium;
const browser=await engine.launch(engine===webkit?{}:{channel:'chrome'});
const missing=[];

// SVG <use> 缺失时按钮尺寸、焦点和点击仍然正常，必须检查实际绘制的像素。
async function ink(icon){
  const png=await icon.screenshot({animations:'disabled'});
  return icon.page().evaluate(async data=>{
    const img=new Image();
    img.src='data:image/png;base64,'+data;
    await img.decode();
    const ctx=document.createElement('canvas').getContext('2d');
    ctx.drawImage(img,0,0);
    const px=ctx.getImageData(0,0,img.width,img.height).data;
    let count=0;
    for(let i=4;i<px.length;i+=4)if(Math.abs(px[i]-px[0])>50)count++;
    return count;
  },png.toString('base64'));
}
async function scenario(mode,width){
  const p=await browser.newPage({viewport:{width,height:844},isMobile:width<700,hasTouch:width<700,serviceWorkers:'block'});
  p.setDefaultTimeout(6000);
  const errors=[],moves=[],ids=['a','b','c'];
  p.on('pageerror',e=>errors.push(e.message));
  let revision=1;
  try{
    await p.route('**/*',r=>{
      const {origin,pathname}=new URL(r.request().url());
      if(origin!==base)return r.abort();
      if(pathname==='/icons/ui.svg')return mode==='blocked'?r.abort():r.fulfill({contentType:'image/svg+xml',body:mode==='old'?old:sprite});
      if(pathname==='/api/downloads/c/move'){
        moves.push(r.request().postDataJSON());
        ids.unshift(ids.pop());revision++;
        return r.fulfill({json:{ok:true}});
      }
      if(pathname==='/api/downloads'){
        const tasks=ids.map((id,i)=>({id,seriesId:id,source:'hongguo',title:'测试任务 '+id,status:'queued',
          createdAt:Date.now(),summary:true,episodes:[],queuePosition:i+1,queueSize:3,progress:{done:0,total:40,percent:0}}));
        return r.fulfill({json:{tasks,revision:String(revision)}});
      }
      if(pathname.startsWith('/api/')||pathname==='/health')return r.fulfill({json:{
        '/health':{ok:true,managementEnabled:true,tokenRequired:false},
        '/api/sources':{active:'hongguo',sources:[{id:'hongguo',name:'红果短剧'}]},
        '/api/home':{items:[],classes:[]}
      }[pathname]||{}});
      const file=web+(pathname==='/'?'index.html':pathname.slice(1));
      return existsSync(file)?r.fulfill({path:file}):r.abort();
    });
    await p.goto(base);
    await p.click('#navTasks');
    const row=p.locator('#dlList [data-row-key="c"]');
    const sort=row.getByRole('button',{name:'调整下载顺序'});
    const day=p.locator('#dlList .dl-date').first();
    const dialog=row.getByRole('dialog');
    for(const theme of ['light','dark']){
      await p.evaluate(name=>document.documentElement.dataset.theme=name,theme);
      if(theme==='dark'){
        revision++;
        const response=p.waitForResponse(r=>new URL(r.url()).pathname==='/api/downloads');
        await p.click('#btnDlRefresh');
        await response;
        await day.click();
        await sort.waitFor({state:'hidden'});
        await day.click();
      }
      await p.mouse.move(0,0);
      const pixels=[await ink(sort.locator('svg')),await ink(row.locator('.dl-more svg'))];
      await sort.click();
      await dialog.getByText('调整下载顺序').waitFor();
      pixels.push(await ink(dialog.locator('header button svg')));
      if(theme==='light')await dialog.getByRole('button',{name:'关闭'}).click();
      else {
        await dialog.getByRole('button',{name:'移到最前'}).click();
        await row.getByText('排队第 1 位').waitFor();
        pixels.push(await ink(sort.locator('svg')));
      }
      await dialog.waitFor({state:'hidden'});
      console.log(mode,width,theme,'调序、更多、关闭、移动后',pixels);
      if(pixels.some(v=>v<14))missing.push({mode,width,theme,pixels});
    }
    assert.deepEqual(moves,[{direction:'position',targetId:'a'}]);
    assert.deepEqual(errors,[]);
  }finally{await p.close();}
}
try{
  for(const mode of ['old','blocked','current'])for(const width of [390,1024])await scenario(mode,width);
  assert.deepEqual(missing,[]);
}finally{await browser.close();}
