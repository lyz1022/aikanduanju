// node server/tests/brand-home-ui.mjs。只访问本机静态页面和模拟接口。
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {chromium} from 'playwright-core';

const root='http://localhost:18897';
const web=fileURLToPath(new URL('../../web/',import.meta.url));
const browser=await chromium.launch(process.env.CHROME_PATH?{executablePath:process.env.CHROME_PATH}:{channel:'chrome'});
try {
  for (const width of [1120,390]) {
    const page=await browser.newPage({viewport:{width,height:820},serviceWorkers:'block'});
    page.setDefaultTimeout(4000);
    const errors=[], homes=[], changes=[];
    page.on('pageerror',e=>errors.push(e.message));
    const switching=Promise.withResolvers(), release=Promise.withResolvers();
    await page.route('**/*',async route=>{
      const req=route.request(), {origin,pathname,searchParams}=new URL(req.url());
      if(origin!==root)return route.abort();
      if(pathname==='/api/sources/active'){
        changes.push(req.postDataJSON().id);
        switching.resolve();
        await release.promise;
        return route.fulfill({json:{ok:true}});
      }
      if(pathname==='/api/home'){
        const source=searchParams.get('source');
        homes.push(source);
        return route.fulfill({json:{items:[{id:'demo',title:source,source}],classes:[]}});
      }
      if(pathname.startsWith('/api/')||pathname==='/health'){
        const json={
          '/health':{ok:true,tokenRequired:false,managementEnabled:true},
          '/api/sources':{active:'hema',sources:[{id:'hongguo',name:'红果短剧'},{id:'hema',name:'河马剧场'}]},
          '/api/offline':{items:[],settings:{},storage:{}},
          '/api/search':{items:[]}
        }[pathname]||{};
        return route.fulfill({json});
      }
      const file=web+(pathname==='/'?'index.html':pathname.slice(1));
      return existsSync(file)?route.fulfill({path:file}):route.abort();
    });
    async function brand() {
      const previous=homes.length;
      await page.click('#brand');
      assert.equal(await page.inputValue('#sourceSelect'),'hongguo');
      assert.equal(await page.textContent('#currentSource'),'红果短剧');
      assert.equal(await page.inputValue('#q'),'');
      assert.equal(await page.getAttribute('#btnHome','aria-current'),'page');
      assert.equal(page.url(),root+'/?debug=1');
      await page.waitForFunction(()=>window.__hg.state.mode==='home'&&window.__hg.state.items[0]?.source==='hongguo');
      assert.deepEqual(homes.slice(previous),['hongguo']);
    }
    await page.goto(root+'/?debug=1&source=hema');
    await page.waitForFunction(()=>window.__hg?.state.items[0]?.source==='hema');
    await Promise.all([page.waitForResponse(r=>r.url().includes('/api/home?')),
      page.evaluate(()=>document.getElementById('btnHome').click())]);
    await page.waitForFunction(()=>window.__hg.state.items[0]?.source==='hema');
    assert.deepEqual(homes,['hema','hema']);
    await brand();
    for (const query of ['&source=__all','&source=hema&q=abc','&source=hema&id=test&ep=2','&source=hema&rec=1','&source=hema#offline','&foryou=1']) {
      await page.goto(root+'/?debug=1'+query);
      await page.waitForFunction(()=>window.__hg?.state.sources.length>0 && (window.__hg.state.source!=='hongguo'||['offline','foryou'].includes(window.__hg.state.mode)));
      await brand();
    }
    assert.deepEqual(changes,[]);
    await page.evaluate(()=>{
      const sel=document.getElementById('sourceSelect');
      sel.value='hema';sel.dispatchEvent(new Event('change'));
    });
    await switching.promise;
    await brand();
    const done=page.waitForResponse(r=>r.url().endsWith('/api/sources/active'));
    release.resolve();await done;
    await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
    assert.equal(await page.inputValue('#sourceSelect'),'hongguo');
    assert.deepEqual(changes,['hema']);
    assert.deepEqual(errors,[]);
    await page.close();
    console.log('PASS',width,'红果首页、全部源、搜索、详情、推荐、猜你喜欢、本地观看及延迟切源');
  }
} finally { await browser.close(); }
