// 使用真实网页和推荐 HTTP 接口，阻断外部请求，候选仅来自本机合成数据。
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {fileURLToPath} from 'node:url';
import {join} from 'node:path';
import {chromium,webkit} from 'playwright-core';
import {createRecommend} from '../recommend.mjs';
import {createServer} from '../http.mjs';

const db=new DatabaseSync(':memory:');
db.exec('CREATE TABLE users(id INTEGER PRIMARY KEY)');
const rows=Array.from({length:18},(_,i)=>({source:'hongguo',id:String(i+1),title:'推荐样本 '+(i+1),
  tags:i%2?['都市']:['修真','武侠'],...(i===0&&{score:8.5})}));
const catalog={recommend:async()=>({source:'hongguo',items:[]})};
const recommend=createRecommend({db,catalog});
recommend.observe({source:'hongguo',items:rows});
const webDir=fileURLToPath(new URL('../../web/',import.meta.url));
const server=createServer({webDir,catalog,recommend});
const engine=process.argv.includes('--webkit')?webkit:chromium;
const name=engine.name();
let browser;
try{
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const origin='http://127.0.0.1:'+server.address().port;
  browser=await engine.launch({...(engine===chromium&&{channel:'chrome'}),headless:true});
  for(const [width,height] of [[390,844],[1080,800],[320,568],[768,1024]]){
    const page=await browser.newPage({viewport:{width,height},serviceWorkers:'block',hasTouch:width<800});
    const errors=[];
    page.on('pageerror',e=>errors.push(e.message));
    page.setDefaultTimeout(5000);
    await page.route('**/*',route=>{
      const u=new URL(route.request().url());
      if(u.origin!==origin){errors.push(u.origin);return route.abort();}
      if(u.pathname==='/api/for-you'||u.pathname==='/api/taste')return route.continue();
      if(u.pathname==='/health'||u.pathname.startsWith('/api/'))return route.fulfill({json:{
        '/health':{ok:true,tokenRequired:false},
        '/api/sources':{active:'hongguo',sources:[{id:'hongguo',name:'红果短剧',builtin:true}]},
        '/api/home':{items:rows,classes:[]}
      }[u.pathname]||{items:[]}});
      return route.continue();
    });
    await page.addInitScript(()=>localStorage.setItem('hg_taste_v21:guest',JSON.stringify({prefs:{0:{liked:['仙侠'],feedback:[{source:'demo',id:'secret',title:'已隐藏反馈',adult:true,action:'watched',at:1}]}}})));
    await page.goto(origin);
    const dialog=page.locator('#recommendDialog');
    const hide=locator=>locator.waitFor({state:'hidden'});
    const clickMenu=async card=>{
      await card.scrollIntoViewIfNeeded();
      await card.focus();await card.press('Shift+F10');
      await dialog.waitFor();
    };
    const snapshot=async(stage)=>{
      assert.ok(await dialog.evaluate(el=>el.scrollWidth<=el.clientWidth));
      if(process.env.REC_UI_OUTPUT)await page.screenshot({path:join(process.env.REC_UI_OUTPUT,'m5-b08-'+name+'-'+width+'-'+stage+'.png')});
    };
    const home=page.locator('#homeShelves .ak-recs .card').first();
    await clickMenu(home);
    const id=await home.getAttribute('data-id');
    const watched=dialog.getByRole('button',{name:'已看过',exact:true});
    await watched.click();
    await hide(dialog);
    await page.waitForFunction(id=>{
      const cards=[...document.querySelectorAll('#homeShelves .ak-recs .card')];
      return cards.length&&!cards.some(c=>c.dataset.id===id);
    },id);
    await page.click('#btnForYou');
    const cards=page.locator('#grid .card');
    await cards.first().waitFor();
    assert.equal(await cards.count(),17);
    const sample=page.locator('#grid .card[data-id="1"]');
    if(id!=='1'){
      await clickMenu(sample);
      assert.match(await dialog.innerText(),/平台评分.*8\.5/);
      await page.keyboard.press('Escape');await hide(dialog);
    }
    const target=page.locator(id==='3'?'#grid .card[data-id="5"]':'#grid .card[data-id="3"]');
    await clickMenu(target);
    assert.match(await dialog.innerText(),/题材匹配.*100/);
    assert.doesNotMatch(await dialog.innerText(),/平台评分/);
    await dialog.getByText('少推荐该题材',{exact:true}).click();
    await snapshot('genre');
    await dialog.getByRole('button',{name:'少推荐仙侠',exact:true}).click();
    await hide(dialog);await cards.first().waitFor();
    assert.equal(await cards.count(),17);
    assert.equal(Number(await cards.first().getAttribute('data-id'))%2,0);
    await clickMenu(target);
    await dialog.getByRole('button',{name:/撤销上次反馈.*仙侠/}).click();
    await hide(dialog);await cards.first().waitFor();
    assert.equal(Number(await cards.first().getAttribute('data-id'))%2,1);
    await page.click('#akShuffle');
    await page.getByText('已看完这批推荐',{exact:true}).waitFor();
    await page.getByRole('button',{name:'从头浏览'}).click();
    await cards.first().waitFor();
    assert.equal(await cards.count(),17);
    if(await page.locator('#btnMobileMenu').isVisible()){
      await page.click('#btnMobileMenu');await page.click('[data-profile-action="btnSettings"]');
    }else{
      await page.click('#btnMenuAccount');await page.click('#btnSettings');
    }
    await page.click('#recToggle');
    await page.locator('.rec-profile').first().waitFor();
    await page.locator('.rec-tabs button').nth(2).click();
    await page.locator('.rec-line').getByText('已看过',{exact:true}).waitFor();
    assert.doesNotMatch(await page.locator('#recBody').innerText(),/已隐藏反馈/);
    page.once('dialog',dialog=>dialog.accept());
    await page.getByRole('button',{name:'重置推荐反馈',exact:true}).click();
    await page.waitForFunction(()=>JSON.parse(localStorage.getItem('hg_taste_v21:guest')).prefs[0].feedback.length===1);
    assert.deepEqual(await page.evaluate(()=>JSON.parse(localStorage.getItem('hg_taste_v21:guest')).prefs[0].feedback.map(x=>x.id)),['secret']);
    assert.deepEqual(await page.evaluate(()=>JSON.parse(localStorage.getItem('hg_taste_v21:guest')).prefs[0].liked),['仙侠']);
    assert.deepEqual(errors,[]);
    await page.close();
    console.log(name,width,'首页已看、单题材调低、分项撤销、清空反馈、真实换批与权限范围测试通过');
  }
}finally{
  await browser?.close();recommend.stop();
  await new Promise(resolve=>server.close(resolve));db.close();
}
