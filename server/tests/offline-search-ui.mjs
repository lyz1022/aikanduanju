// node server/tests/offline-search-ui.mjs。内存片库，全程拦截站外请求。
import {chromium} from 'playwright-core';
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';

const web=fileURLToPath(new URL('../../web/',import.meta.url));
const origin='http://localhost:18873';
const browser=await chromium.launch({channel:'chrome'});
try {
  for(const width of [390,1024]) {
    const p=await browser.newPage({viewport:{width,height:844},serviceWorkers:'block'});
    const errors=[];
    p.setDefaultTimeout(4000);
    p.on('pageerror',e=>errors.push(e.message));
    await p.route('**/*',route=>{
      const u=new URL(route.request().url());
      if(u.origin!==origin) return route.abort();
      if(u.pathname==='/') return route.fulfill({contentType:'text/html',body:
        '<!doctype html><meta charset="UTF-8"><link rel="stylesheet" href="/style.css">'+
        '<link rel="stylesheet" href="/discovery.css"><link rel="stylesheet" href="/offline.css">'+
        '<main id="main"><section id="offlinePage"></section></main>'+
        '<script src="/title-search.js"></script><script src="/offline.js"></script>'});
      if(/^\/(?:[a-z-]+\.(css|js)|icons\/ui.svg)$/.test(u.pathname)) return route.fulfill({path:web+u.pathname.slice(1)});
      return route.abort();
    });
    await p.goto(origin);
    await p.evaluate(async()=>{
      const record=(title,id,season=1,extra={})=>({
        title,seriesName:title,seriesId:id,groupId:title,source:'hongguo',season,bytes:500,
        tags:[],episodes:[{id,index:0,name:'第 1 集',number:1,status:'ready',file:id+'.mp4'}],...extra
      });
      const name='九恶妃每日一问，陛下驾崩了吗？';
      const items=[record(name,'A'),record(name,'B',2),record(name,'C',3,{source:'huangguo',tags:['隐藏标签']}),
        record('九皇叔的神医毒妃','D'),record('合欢证道','E'),record('合欢宗第一男修','F',1,{updatedAt:10}),
        record('合欢宗','G'),record('我的系统不对劲，女帝心动我开挂','H'),
        record('临死前，我吻了师尊','I'),record('风起','J',1,{tags:['系统','女帝']})];
      window.plays=[];
      items.find(s=>s.seriesId==='D').merged={id:'merged',file:'full.mp4',pos:40,at:145};
      window.recent=[['H',120],['J',140],['C',200]].map(([id,at])=>({
        source:id==='C'?'huangguo':'hongguo',id,episodeId:id,at,pos:20,dur:60
      }));
      await window.createOffline({
        history:()=>window.recent,getJson:async()=>({items,canManage:true}),cover:()=>document.createElement('img'),
        toast:msg=>{throw new Error(msg);},play:s=>plays.push(s.seriesId)
      }).open();
    });
    const input=p.getByLabel('搜索本地观看');
    const button=name=>p.getByRole('button',{name,exact:true});
    const titles=()=>p.locator('.of-grid>article .of-name').allTextContents();
    const sort=p.getByLabel('排列顺序');
    assert.equal(await sort.inputValue(),'watch');
    assert.deepEqual((await titles()).slice(0,4),['九皇叔的神医毒妃','风起','我的系统不对劲，女帝心动我开挂','合欢宗第一男修']);
    await sort.selectOption('recent');
    assert.equal((await titles())[0],'合欢宗第一男修');
    await sort.selectOption('watch');
    await input.fill('九惡妃 Ｓ０２');
    assert.equal((await titles()).length,1);
    assert.equal(await p.locator('.of-name mark').first().textContent(),'九恶妃');
    await p.locator('.of-cover').click();
    assert.deepEqual(await p.evaluate(()=>plays),['B']);
    await p.locator('.of-name').click();
    assert.equal(await button('第 2 季').getAttribute('aria-pressed'),'true');
    await button('返回本地观看').click();
    assert.equal(await input.inputValue(),'九惡妃 Ｓ０２');
    for(const q of ['九恶妃第三季','九恶妃S04','隐藏标签']) {
      await input.fill(q);
      assert.deepEqual(await titles(),[]);
      assert.equal(await p.locator('.of-related').count(),0);
    }
    await input.fill('九恶妃 驾崩');
    await p.locator('.of-cover').click();
    assert.deepEqual(await p.evaluate(()=>plays),['B','A']);
    await input.fill('合欢宗');
    assert.deepEqual(await titles(),['合欢宗','合欢宗第一男修']);
    await p.getByLabel('排列顺序').selectOption('recent');
    assert.deepEqual(await titles(),['合欢宗第一男修','合欢宗']);
    await input.fill('临死之前我吻了师尊');
    assert.deepEqual(await titles(),[]);
    const fold=p.locator('.of-related');
    await fold.locator('summary').click();
    await fold.locator('.of-name').waitFor();
    assert.match(await fold.innerText(),/临死前，我吻了师尊/);
    await input.fill('系统 女帝');
    assert.deepEqual(await titles(),['我的系统不对劲，女帝心动我开挂']);
    assert.equal(await fold.locator('article').count(),0);
    await fold.locator('summary').click();
    await fold.locator('.of-name').waitFor();
    assert.match(await fold.innerText(),/风起/);
    await button('批量管理').click();
    await button('全选当前结果').click();
    assert.equal(await p.locator('.of-cover[aria-pressed=true]').count(),1);
    assert.equal(await fold.count(),0);
    await button('完成').click();
    await input.fill('');
    assert.equal((await titles()).length,8);
    assert.equal(await p.locator('.of-name mark').count(),0);
    assert(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
    assert.deepEqual(errors,[]);
    console.log('PASS',width,'本地搜索按季播放和详情、隐藏、分词高亮、排序、折叠及批量选择范围');
    await p.close();
  }
} finally { await browser.close(); }
