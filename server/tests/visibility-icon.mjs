// node server/tests/visibility-icon.mjs。只访问本机页面和合成数据。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {fileURLToPath} from 'node:url';
import {chromium} from 'playwright-core';

const web=fileURLToPath(new URL('../../web/',import.meta.url));
const inlineIcons=fs.readFileSync(web+'index.html','utf8').match(/<svg id="ak-icons"[\s\S]*?<\/svg>/)[0];
const base='http://localhost:18893';
const sprite=fs.readFileSync(web+'icons/ui.svg','utf8');
const legacy=sprite.replace(/<symbol id="eye(?:-off)?".*?<\/symbol>/g,'');
const browser=await chromium.launch({...(process.env.CHROME_BIN?{executablePath:process.env.CHROME_BIN}:{channel:'chrome'})});
const failures=[];
try {
  for(const mode of ['current','legacy','blocked']) {
    const page=await browser.newPage({serviceWorkers:'block'});
    page.setDefaultTimeout(5000);
    await page.route('**/*',route=>{
      const {origin,pathname}=new URL(route.request().url());
      if(origin!==base)return route.abort();
      if(pathname==='/icons/ui.svg') return mode==='blocked'?route.abort():
        route.fulfill({contentType:'image/svg+xml',body:mode==='legacy'?legacy:sprite});
      if(pathname==='/'){
        const css=['style','discovery','detail','account','library','subscriptions','source-update','player','hold','offline']
          .map(name=>'<link rel="stylesheet" href="/'+name+'.css">').join('');
        return route.fulfill({contentType:'text/html',body:'<!doctype html><meta charset="utf-8">'+css+inlineIcons+
          '<main id="main"><section id="offlinePage"></section></main><script src="/offline.js"></script>'});
      }
      if(/^\/[a-z-]+\.css$/.test(pathname)||pathname==='/offline.js')return route.fulfill({path:web+pathname.slice(1)});
      return route.abort();
    });
    await page.goto(base);
    await page.evaluate(async()=>{
      const item={source:'huangguo',seriesId:'test',title:'隐藏示例',bytes:12,season:1,
        episodes:[{id:'a',number:1,status:'ready',file:'/sample'}]};
      await window.createOffline({adultEnabled:()=>true,getJson:async()=>({items:[item]}),cover:()=>document.createElement('img')}).open();
    });
    const button=page.locator('.of-visibility');
    for(const width of [1120,320])for(const theme of ['light','dark']){
      await page.setViewportSize({width,height:820});
      await page.evaluate(value=>document.documentElement.dataset.theme=value,theme);
      const counts=[];
      for(const hide of [true,false]){
        await page.mouse.move(0,0);
        assert.equal(await button.getAttribute('aria-pressed'),String(hide));
        assert.equal(await page.locator('.of-grid article').count(),hide?0:1);
        assert.equal(await button.textContent(),'');
        assert.equal(await button.evaluate(el=>getComputedStyle(el).backgroundColor),'rgba(0, 0, 0, 0)');
        // <use> 丢失时 SVG 和按钮仍有宽高。只检查尺寸、href 或点击结果发现不了空白。
        const png=await button.screenshot({animations:'disabled'});
        counts.push(await page.evaluate(async data=>{
          const img=new Image();img.src='data:image/png;base64,'+data;await img.decode();
          const canvas=document.createElement('canvas');
          const ctx=canvas.getContext('2d');ctx.drawImage(img,0,0);
          const pixels=ctx.getImageData(0,0,img.width,img.height).data;
          let ink=0;
          for(let i=4;i<pixels.length;i+=4)if(Math.abs(pixels[i]-pixels[0])>50)ink++;
          return ink;
        },png.toString('base64')));
        await button.click();
      }
      console.log(mode,width,theme,'图标像素',counts);
      if(counts.some(n=>n<30))failures.push({mode,width,theme,counts});
    }
    await page.close();
  }
  assert.deepEqual(failures,[]);
} finally {await browser.close();}
