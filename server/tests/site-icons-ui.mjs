// node server/tests/site-icons-ui.mjs。仅用本机页面，主动阻断外部图标和真实后端。
import { chromium, webkit } from 'playwright-core';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const base = 'http://localhost:18974', web = fileURLToPath(new URL('../../web/',import.meta.url));
async function pixels(locator, cols=1, rows=1) {
  const shot = await locator.screenshot({animations:'disabled'});
  return locator.page().evaluate(async ({data,cols,rows})=>{
    const img = new Image();
    img.src='data:image/png;base64,'+data;
    await img.decode();
    const ctx=document.createElement('canvas').getContext('2d');
    ctx.canvas.width=img.width;ctx.canvas.height=img.height;
    ctx.drawImage(img,0,0);
    const w=Math.floor(img.width/cols),h=Math.floor(img.height/rows);
    return Array.from({length:cols*rows},(_,i)=>{
      const px=ctx.getImageData(i%cols*w+3, Math.floor(i/cols)*h+3,w-6,h-6).data;
      let ink=0;
      for(let j=4;j<px.length;j+=4)
        if([0,1,2].some(k=>Math.abs(px[j+k]-px[k])>50))ink++;
      return ink;
    });
  },{data:shot.toString('base64'),cols,rows});
}
for(const engine of [chromium,webkit]){
  const browser=await engine.launch(engine===chromium?{channel:'chrome'}:{});
  try {
    const tab=await browser.newPage({serviceWorkers:'block'});
    tab.setDefaultTimeout(6000);
    const errors=[], external=[];
    tab.on('pageerror',e=>errors.push(e.message));
    await tab.route('**/*',r=>{
      const {origin,pathname}=new URL(r.request().url());
      if(origin!==base)return r.abort();
      if(pathname.startsWith('/icons/')){
        if(pathname==='/icons/ui.svg')external.push(pathname);
        return r.abort();
      }
      if(pathname.startsWith('/api/')||pathname==='/health')return r.fulfill({json:{
        '/health':{ok:true,tokenRequired:false,managementEnabled:true},
        '/api/sources':{active:'hongguo',sources:['hongguo','huolong','haokan','qimao','xifan','hema'].map(id=>({id,name:id}))},
        '/api/home':{items:[],classes:[]}
      }[pathname]||{}});
      const file=web+(pathname==='/'?'index.html':pathname.slice(1));
      return existsSync(file)?r.fulfill({path:file}):r.abort();
    });
    await tab.goto(base);
    await tab.locator('#sourceChoices button').first().waitFor({state:'attached'});
    const names=await tab.evaluate(()=>{
      const board=document.createElement('div');
      board.id='icon-grid';
      board.style.cssText='display:grid;grid-template-columns:repeat(8,32px);width:256px;position:fixed;left:0;bottom:0;z-index:99999;background:var(--panel);color:var(--text)';
      document.body.append(board);
      return Array.from(document.querySelectorAll('#ak-icons symbol'),symbol=>{
        const icon=document.querySelector('#btnSearch svg').cloneNode(true);
        icon.querySelector('use').setAttribute('href','#'+symbol.id);
        icon.style.cssText='width:24px;height:24px;margin:4px';
        board.append(icon);
        return symbol.id;
      });
    });
    assert.ok(names.length>=64);
    assert.deepEqual(await tab.evaluate(()=>Array.from(document.querySelectorAll('use'),u=>u.getAttribute('href'))
      .filter(h=>!h.startsWith('#ak-i-')||!document.getElementById(h.slice(1)))),[]);
    for(const width of [390,1024,1440])for(const theme of ['light','dark']){
      await tab.setViewportSize({width,height:850});
      await tab.evaluate(t=>document.documentElement.dataset.theme=t,theme);
      const avatar=tab.locator('#btnMobileMenu:visible,#btnMenuAccount:visible').first();
      for(const forcedColors of engine===chromium?['none','active']:['none']){
        await tab.emulateMedia({forcedColors,colorScheme:theme});
        await tab.mouse.move(0,0);
        const counts=await pixels(tab.locator('#icon-grid'),8,Math.ceil(names.length/8));
        assert.deepEqual(names.filter((n,i)=>counts[i]<7),[],[engine.name(),theme,width,forcedColors].join(' '));
        assert.ok((await pixels(tab.locator('.brand-mark')))[0]>12,'品牌');
        if(forcedColors==='active'){
          const switches=await tab.evaluate(()=>{
            const el=document.createElement('button');
            el.className='update-toggle';
            document.body.append(el);
            const states=['true','false'].map(value=>{
              el.setAttribute('aria-checked',value);
              return getComputedStyle(el,'::before').backgroundColor!==getComputedStyle(el,'::after').backgroundColor;
            });
            el.remove();
            return states;
          });
          assert.deepEqual(switches,[true,true]);
          if(width===390){
            await avatar.click();
            const profile=tab.locator('#mobileProfile .mp-avatar:visible').first();
            assert.ok((await pixels(profile))[0]>20,'个人中心头像');
            await tab.click('#btnMobileMenuClose');
            await tab.locator('#mobileProfile').waitFor({state:'hidden'});
          }
        }
        for(const hover of [false,true]){
          if(hover)await avatar.hover();
          if(forcedColors==='active')assert.ok(await avatar.locator('svg').isVisible());
          assert.ok((await pixels(avatar))[0]>10,'头像 '+[engine.name(),theme,width,forcedColors,hover]);
        }
      }
    }
    assert.deepEqual(external,[]);
    assert.deepEqual(errors,[]);
    console.log(engine.name(),names.length,'symbols, responsive, normal/hover, light/dark, no external sprite requests');
  }finally{await browser.close();}
}
