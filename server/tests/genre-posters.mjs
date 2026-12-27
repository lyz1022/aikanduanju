import { chromium } from 'playwright-core';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
const web = file => readFileSync(new URL('../../web/'+file,import.meta.url));
const app = web('app.js').toString();
const chrome = await chromium.launch({executablePath:process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',headless:true,chromiumSandbox:true});
try {
  const page = await chrome.newPage({viewport:{width:804,height:700}});
  const requests = [];
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    if(url.pathname==='/')return route.fulfill({contentType:'text/html',body:'<meta charset="utf-8"><style>body{background:#f3efe8;margin:16px;display:grid;grid-template-columns:repeat(3,1fr);gap:14px}img{width:248px;border-radius:7px}</style>'});
    if(!/^\/posters\/[a-z]+\.webp$/.test(url.pathname))return route.abort();
    requests.push(url.pathname);
    return route.fulfill({contentType:'image/webp',body:web(url.pathname.slice(1))});
  });
  await page.goto('http://localhost/');
  await page.addScriptTag({content:'function authUrl(u){return u};'+app.slice(app.indexOf('function titlePoster('),app.indexOf('function tagList('))});
  await page.evaluate(()=>{
    for (const [title,tag] of [['凤归长安','宫廷'],['雨夜重逢','都市'],['剑起云海','仙侠'],['雾中来信','悬疑'],['回家的那条路','亲情'],['长夜追击','动作']]) {
      document.body.append(makeCover('',title,'archive','', [tag]));
    }
    window.race=makeCover('','旧海报','archive','',['都市']);
    bindPoster(race,'/posters/home.webp','新海报');
  });
  await page.waitForFunction(()=>[...document.images].every(i=>i.complete&&i.naturalWidth===630&&i.src.includes('webp%3Bbase64')));
  assert.equal(await page.evaluate(()=>race.getAttribute('src')),'/posters/home.webp');
  assert.equal(new Set(requests).size,6);
  if(process.env.POSTER_SHEET)await page.screenshot({path:process.env.POSTER_SHEET,fullPage:true});
  console.log('6 poster themes rendered, late image did not replace new poster');
} finally { await chrome.close(); }
