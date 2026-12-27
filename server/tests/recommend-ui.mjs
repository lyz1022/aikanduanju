// 独立模拟数据验证推荐设置及海报交互。使用真实 CSS、推荐组件、键盘和触摸事件，不读写任何真实账号。
import assert from 'node:assert/strict';
import {chromium} from 'playwright-core';
import {readFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
const web = fileURLToPath(new URL('../../web/',import.meta.url));
const html = (await readFile(web+'index.html','utf8')).replace(/<script src="(?!\/recommend-ui.js).*?<\/script>/g,'');
const browser=await chromium.launch({channel:'chrome',headless:true});
try {
  for (const width of [390,768,1080,320]) {
    const page=await browser.newPage({viewport:{width,height:800},hasTouch:true,serviceWorkers:'block',colorScheme:width===768?'dark':'light'});
    page.setDefaultTimeout(3500);
    const errors=[];
    page.on('pageerror',e=>errors.push(e.message));
    await page.route('**/*',route=>{
      const url=new URL(route.request().url());
      if(url.hostname!=='localhost')return route.abort();
      if (url.pathname==='/')return route.fulfill({status:200,body:html,contentType:'text/html'});
      if (/^\/(?:[\w.-]+\.(?:css|js)|icons\/[\w.-]+\.svg)$/.test(url.pathname))return route.fulfill({path:web+url.pathname.slice(1)});
      return route.abort();
    });
    await page.goto('http://localhost/');
    await page.evaluate(()=>{
      document.getElementById('settings').classList.remove('hidden');
      document.getElementById('main').classList.add('hidden');
      const card = document.createElement('div');
      card.id='testCard';card.className='card';card.tabIndex=0;
      card.textContent='推荐样本';
      card.style.cssText='padding:20px;min-height:100px';
      document.getElementById('recHeading').closest('section').after(card);
      const prefs={liked:[],disliked:[],feedback:[]};
      const item={id:'abc',title:'城市寻踪',source:'demo',explanation:'因为你常看都市和悬疑题材'};
      window.clicks=0;
      card.addEventListener('click',()=>window.clicks++);
      window.changes=[];
      window.data={preferences:prefs,genres:['系统','仙侠','古装','冒险','悬疑','探案','3D 漫剧','甜宠','家庭','校园','现代','奇幻脑洞'],
        profile:[{tag:'悬疑',weight:86},{tag:'系统',weight:79},{tag:'冒险',weight:68}]};
      window.ui=createRecommendUI({
        load:async()=>{if (window.pause) await new Promise(r=>window.release=r);return window.data;},
        save:async change=>{
          if (window.fail) throw new Error('保存失败');
          if (change.type==='genres') Object.assign(prefs,{liked:change.liked,disliked:change.disliked});
          if (change.type==='reset') Object.assign(prefs,{liked:[],disliked:[],feedback:[]});
          if (change.type==='feedback') prefs.feedback.unshift({...change.item,action:change.action,at:Date.now()});
          if (change.type==='undo') prefs.feedback=prefs.feedback.filter(f=>f.id!==change.id);
          return window.data;
        },
        changed:change=>changes.push(change.type),toast:()=>{}
      });
      ui.bind(card,item);
      ui.bind(card,item);
      ui.settings();
    });
    const screenshot=async name=>{
      assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
      if(process.env.REC_UI_OUTPUT)await page.waitForTimeout(220);
      if(process.env.REC_UI_OUTPUT)await page.screenshot({path:process.env.REC_UI_OUTPUT+'/'+name+'-'+width+'.png'});
    };
    const open=()=>page.click('#recToggle');
    const tab=name=>page.locator('.rec-tabs').getByText(name,{exact:true}).click();
    const tag=name=>page.locator('.rec-grid').getByText(name,{exact:true}).click();
    const dialog=page.locator('#recommendDialog');
    await open();
    await page.waitForSelector('.rec-profile');
    await page.locator('#recBody').scrollIntoViewIfNeeded();
    await screenshot('profile');
    assert.equal(await page.locator('.rec-profile').count(),3);
    await tab('偏好题材');
    await tag('古装');
    await tag('悬疑');
    await page.getByText('少推荐',{exact:true}).click();
    await tag('古装');
    await tag('校园');
    await tag('校园');
    await screenshot('genres');
    await page.evaluate(()=>window.fail=true);
    await page.click('#recBody .btn');
    await page.waitForSelector('#recError:not(:empty)');
    await page.evaluate(()=>window.fail=false);
    await page.click('#recBody .btn');
    assert.deepEqual(await page.evaluate(()=>[data.preferences.liked,data.preferences.disliked]),[['悬疑'],['古装']]);
    await open();
    const card=page.locator('#testCard');
    await card.tap();
    assert.equal(await page.evaluate(()=>clicks),1);
    const cdp=await page.context().newCDPSession(page);
    const touch=(type,...touchPoints)=>cdp.send('Input.dispatchTouchEvent',{type,touchPoints});
    const press=async ()=>{
      await card.evaluate(el=>el.scrollIntoView({block:'center'}));
      const {x,y}=await card.boundingBox();
      const point={x:x+15,y:y+15};
      await touch('touchStart',point);
      return point;
    };
    const point=await press();
    await touch('touchMove',{...point,x:point.x+35});
    await page.waitForTimeout(550);
    await touch('touchEnd');
    assert(!(await dialog.isVisible()));
    await press();
    await dialog.waitFor();
    await touch('touchEnd');
    assert(await dialog.isVisible());
    assert.equal(await page.evaluate(()=>clicks),1);
    await screenshot('feedback');
    assert.match(await dialog.textContent(),/因为你常看都市/);
    await dialog.getByText('减少此类推荐').click();
    await dialog.waitFor({state:'hidden'});
    await card.click({button:'right'});
    await dialog.getByText(/撤销上次反馈/).click();
    await card.press('Shift+F10');
    await dialog.getByText('不再推荐此剧').click();
    await open();
    await tab('推荐反馈');
    await page.click('.rec-feedback button');
    await tab('兴趣画像');
    page.once('dialog',d=>d.dismiss());
    await page.click('.rec-reset');
    assert.equal(await page.evaluate(()=>data.preferences.liked.length),1);
    page.once('dialog',d=>d.accept());
    await page.click('.rec-reset');
    assert.deepEqual(await page.evaluate(()=>changes),['genres','feedback','undo','feedback','undo','reset']);
    assert(!await page.locator('.rec-prefs').textContent().then(t=>t.includes('18+')));
    await page.evaluate(()=>{ui.close();window.data.adultEnabled=true;});
    await open();
    await page.waitForSelector('.rec-profile');
    assert.match(await page.locator('#recScope').textContent(),/只调整 18\+ 内容/);
    await tab('推荐反馈');
    assert.match(await page.locator('#recScope').textContent(),/普通内容和 18\+ 内容/);
    await page.evaluate(()=>{ui.close();window.data.adultEnabled=false;});
    assert(!await page.locator('.rec-prefs').textContent().then(t=>t.includes('18+')));
    // 身份切换后，上一位用户尚未完成的偏好读取不能显示到新页面。
    await page.evaluate(()=>{ui.close();window.pause=true;});
    await open();
    await page.evaluate(()=>{ui.close(); window.release();});
    assert.equal(await page.locator('#recContent').textContent(),'');
    assert.equal(await dialog.textContent(),'');
    await card.press('Shift+F10');
    assert(!(await dialog.isVisible()));
    assert.deepEqual(errors,[]);
    await page.close();
    console.log('推荐设置、手势、反馈、重置、身份切换均通过',width);
  }
} finally {await browser.close();}
