// node server/tests/v2-home-ui.mjs · 浏览器只读本地静态资源，片单与搜索均为隔离响应。
import {chromium} from 'playwright-core';
import {existsSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import assert from 'node:assert/strict';

const root='http://localhost:18933', web=fileURLToPath(new URL('../../web/',import.meta.url));
const browser=await chromium.launch(process.env.CHROME_PATH?{executablePath:process.env.CHROME_PATH}:{channel:'chrome'});
const sourceIds=['hongguo','hema','qimao','xifan','haokan','huolong','huangguo','huangtao','huangju'];
const sources=sourceIds.map(id=>({id,name:id==='hongguo'?'红果短剧':id}));
const classes=[1,2,3].map(n=>({id:'topic'+n,name:'专题'+n,group:'topic'}));
const errors=[];
try{
  for(const w of [320,390,768,844,1024,1440]){
    const page=await browser.newPage({viewport:{width:w,height:w===844?390:834},serviceWorkers:'block',hasTouch:w<1100,isMobile:w<1100});
    page.setDefaultTimeout(4500);
    page.on('pageerror',e=>errors.push(e.message));
    await page.route('**/*',r=>{
      const req=r.request(),{origin,pathname,searchParams}=new URL(req.url());
      if(origin!==root)return r.abort();
      if(pathname==='/api/home'||pathname==='/api/category'){
        const source=searchParams.get('source');
        const items=Array.from({length:24},(_,i)=>({id:String(i),title:source+' 作品 '+i,source,cover:'/icons/mark.svg',tags:['古装','权谋']}));
        return r.fulfill({json:{items,classes}});
      }
      if(pathname==='/api/for-you'){
        const body=req.postDataJSON();
        return r.fulfill({json:{items:(body.candidates||[]).slice(-8).map(item=>({...item,reason:'匹配题材'}))}});
      }
      if(pathname.startsWith('/api/')||pathname==='/health')return r.fulfill({json:{
        '/health':{ok:true,managementEnabled:true},'/api/sources':{sources,active:'hongguo'},
        '/api/offline':{items:[],shelf:true},'/api/subscriptions':{writable:true,items:[]},'/api/downloads':{tasks:[]}
      }[pathname]||{}});
      const file=web+(pathname==='/'?'index.html':pathname.slice(1));
      return existsSync(file)?r.fulfill({path:file}):r.abort();
    });
    const tap=s=>w<1100?page.locator(s).first().tap():page.locator(s).first().click();
    const choose=async (id,active)=>{
      await tap('#btnMenuSource');
      const panel=page.locator('#menuSource .menupanel');
      assert.equal(await panel.locator('#sourceChoices button:visible').count(),7,'来源按钮应留在打开的菜单内');
      assert.equal(await panel.locator('#sourceChoices [aria-pressed=true]').getAttribute('data-source'),active);
      await tap('#menuSource #sourceChoices [data-source='+id+']');
      await panel.waitFor({state:'hidden'});
    };
    // 首次加载时本地观看会隐藏在线内容区，不能依靠自动滚动到首页下方点击数据源。
    await page.goto(root+'/?debug=1#offline');
    await page.waitForSelector('#offlinePage');
    await choose('hema','hongguo');
    await page.waitForSelector('#grid .card[data-source=hema]');
    await tap('#btnOffline');
    await page.waitForSelector('#offlinePage');
    await choose('hema','hema');
    await page.waitForSelector('#grid .card[data-source=hema]');
    await tap('#btnOffline');
    await page.waitForSelector('#offlinePage');
    await choose('hongguo','hema');
    await page.waitForSelector('#grid .card[data-source=hongguo]');
    const avatar=page.locator('#btnMenuAccount:visible,#btnMobileMenu:visible').first();
    const image=()=>avatar.evaluate(el=>getComputedStyle(el).backgroundImage);
    const portrait=await image();
    assert.match(portrait,/radial-gradient/);
    await avatar.hover();
    assert.equal(await image(),portrait,'悬停时头像不能消失');
    await avatar.focus();
    assert.equal(await image(),portrait);
    await avatar.click();
    assert.equal(await image(),portrait,'打开菜单后仍应显示原头像');
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('#menuAccount').getByText('订阅管理',{exact:true}).count(),0);
    assert(await page.locator('#navSubs').evaluate(e=>{
      const r=e.getBoundingClientRect();
      return r.left>=0&&r.right<=innerWidth&&e.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));
    }),'顶栏订阅入口应可直接点击');
    await tap('#navSubs');await page.waitForSelector('html[data-management=subs]');
    await choose('qimao','hongguo');
    await page.waitForSelector('#grid .card[data-source=qimao]');
    assert.equal(await page.locator('html[data-management]').count(),0);
    await tap('#brand');await page.waitForSelector('#grid .card[data-source=hongguo]');
    const cards=page.locator('#grid .card');
    const check=async()=>{
      const ids=await cards.evaluateAll(nodes=>nodes.map(n=>n.dataset.id));
      assert.equal(new Set(ids).size,18);
      assert.equal(ids.length,18);
      assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
    };
    await page.waitForSelector('#grid .ak-recs .card');
    await check();
    await tap('#akShuffle');await check();
    await choose('hema','hongguo');
    await page.waitForSelector('#grid .card[data-source=hema]');
    assert.equal(await page.locator('#grid .card[data-source=hongguo]').count(),0);
    await page.fill('#q','作品 11');await page.waitForSelector('.ak-suggest button');
    assert.match(await page.locator('.ak-suggest').innerText(),/hema 作品 11/);
    await page.keyboard.press('Escape');await page.fill('#q','');
    await tap('.ak-topics button');await page.waitForFunction(()=>window.__hg.state.mode==='category');
    assert.equal(await page.locator('.ak-topics').count(),0);
    await tap('#navTasks');await page.waitForSelector('html[data-management=tasks]');
    await tap('#navSubs');await page.waitForSelector('html[data-management=subs]');
    await tap('#brand');await page.waitForSelector('#grid .card[data-source=hongguo]');await check();
    assert.equal(await page.locator('html[data-management]').count(),0);
    console.log('PASS',w,'本地页直达、同源返回、跨平台切换、推荐去重、搜索、专题、管理导航');
    await page.close();
  }
  assert.deepEqual(errors,[]);
}finally{await browser.close();}
