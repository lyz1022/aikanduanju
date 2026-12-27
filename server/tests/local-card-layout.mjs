// node server/tests/local-card-layout.mjs 只用内存数据和项目静态资源。
import { chromium } from 'playwright-core';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';

const web=fileURLToPath(new URL('../../web/',import.meta.url));
const root='http://localhost:18878';
const css=readFileSync(web+'index.html','utf8').match(/<link rel="stylesheet"[^>]*>/g).join('');
const browser=await chromium.launch(process.env.CHROME_PATH?{executablePath:process.env.CHROME_PATH}:{channel:'chrome'});
const titles=['九恶妃每日一问，陛下驾崩了吗？','典狱长降临：我收容世间万兽','风起','临死之前我吻了师尊','眼看就无敌，师尊突然答应嫁给我','明月','千山暮雪','我的系统不对劲，女帝心动我开挂','风云再起'];
try{
  const p=await browser.newPage({serviceWorkers:'block',viewport:{width:390,height:844}});
  const errors=[];
  p.on('pageerror',e=>errors.push(e.message));
  await p.route('**/*',r=>{
    const {origin,pathname}=new URL(r.request().url());
    if(origin!==root)return r.abort();
    if(pathname==='/')return r.fulfill({contentType:'text/html',body:
      '<!doctype html><html lang="zh-CN"><meta charset="utf-8">'+css+
      '<main id="main"><section id="offlinePage"></section></main><script src="/title-search.js"></script><script src="/offline.js"></script>'});
    if(process.argv.includes('--legacy')&&pathname==='/v2-offline.css')return r.fulfill({
      contentType:'text/css',body:readFileSync(web+'v2-offline.css','utf8').replaceAll('(grid-template-rows:subgrid)','(grid-template-rows:unsupported)')});
    return /^\/(?:[\w-]+\.(css|js)|icons\/ui.svg)$/.test(pathname)?r.fulfill({path:web+pathname.slice(1)}):r.abort();
  });
  if(process.argv.includes('--legacy'))await p.addInitScript(()=>{Intl.Segmenter=undefined;});
  await p.goto(root);
  await p.evaluate(async titles=>{
    const items=titles.flatMap((title,i)=>Array.from({length:i===0?9:1},(_,j)=>{
      const id=i+'-'+j;
      return {seriesId:id,seriesName:title,title,groupId:title,source:'hongguo',season:j+1,total:i===0?300:129,
        mediaState:i<2?'pending':'ready',bytes:12,tags:[],updatedAt:100-i,
        episodes:[{id,index:0,name:'第一集',number:1,status:'ready',file:id+'.mp4',at:100-i,pos:i===2?0:15,dur:60}]};
    }));
    await window.createOffline({getJson:async()=>({items,canManage:true}),cover:()=>document.createElement('img'),toast:msg=>{throw Error(msg);}}).open();
  },titles);
  const inspect=()=>p.locator('.of-grid>article').evaluateAll(cards=>cards.map(card=>{
    const box=sel=>card.querySelector(sel)?.getBoundingClientRect();
    const title=card.querySelector('.of-name'),badge=box('.of-badge');
    const text=document.createTreeWalker(title,NodeFilter.SHOW_TEXT);
    let n,last;
    while((n=text.nextNode()))if(n.length&&!/^[\s\p{P}]+$/u.test(n.data))last=n;
    const t=document.createRange();
    const end=last.data.replace(/[\s\p{P}]+$/u,'').length;
    t.setStart(last,end-1);t.setEnd(last,end);
    const glyph=t.getBoundingClientRect();
    return {name:title.textContent,row:Math.round(box('.of-cover').top),
      facts:box('.of-facts').top,resume:box('.of-continue')?.top,
      fits:card.scrollWidth<=card.clientWidth+1&&glyph.bottom<=box('.of-facts').top+2,
      badge:badge&&badge.top<glyph.bottom&&badge.bottom>glyph.top&&badge.left>=glyph.left};
  }));
  for(const width of [320,360,375,390,414,768,844,1024,1280,1440]){
    await p.setViewportSize({width,height:width===844?390:844});
    for(const compact of [false,true]){
      await p.locator('.of-grid').evaluate((grid,dense)=>grid.classList.toggle('compact',dense),compact);
      const rows=await inspect();
      assert.deepEqual(rows.map(r=>r.name).sort(),[...titles].sort());
      for(const r of rows){
        const prefix=width+'px '+(compact?'密排 ':'标准 ')+r.name;
        assert(r.fits,prefix+' 标题或信息溢出');
        if(titles.slice(0,2).includes(r.name))assert(r.badge,prefix+' 角标必须紧随末字');
        const same=rows.filter(x=>x.row===r.row);
        assert(same.every(x=>Math.abs(x.facts-r.facts)<1),prefix+' 集数未对齐');
        if(r.resume)assert(same.every(x=>!x.resume||Math.abs(x.resume-r.resume)<1),prefix+' 续看未对齐');
      }
    }
    console.log('PASS',width,'标准与密排均完整，季集数、续看对齐');
  }
  await p.setViewportSize({width:320,height:740});
  for(const [i,query] of ['驾崩了吗','世间万兽'].entries()){
    await p.getByLabel('搜索本地观看').fill(query);
    await p.waitForFunction(()=>document.querySelectorAll('.of-grid>article').length===1);
    assert.equal((await p.locator('.of-name mark').allTextContents()).join(''),query);
    const [r]=await inspect();
    assert.equal(r.name,titles[i]);
    assert(r.fits&&r.badge);
  }
  assert.deepEqual(errors,[]);
  console.log('PASS 末字高亮与标题完整性');
}finally{await browser.close();}
