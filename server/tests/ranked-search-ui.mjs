// node server/tests/ranked-search-ui.mjs。用真实首页和本机合成数据验证直搜及聚合搜索。
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {chromium} from 'playwright-core';

const base='http://localhost:18948';
const web=fileURLToPath(new URL('../../web/',import.meta.url));
const sources=[
  {id:'hongguo',name:'红果短剧',builtin:true},
  {id:'hema',name:'河马剧场'},
  {id:'xifan',name:'西饭短剧'}
];
const q='临死之前我吻了师尊';
const unsafe='<img src=x onerror="window.bad=1">';
function item(id,title,score,kind='main',ranges=[[0,q.length]]){
  return {id,title,match:{score,kind,ranges,season:0}};
}
const exact=item('1',q,1000);
const fallback={fallback:true,items:[{id:'noise',title:'回到一九九二年'}],hasMore:false};
const result={
  hongguo:{items:[exact,item('near','临死前，我吻了师尊',860,'similar',[[0,2],[4,9]])]},
  hema:{items:[item('1',q+unsafe,800),item('topic','同题材测试剧',100,'topic',[])]},
  xifan:fallback
};
const pages=Array.from({length:36},(_,i)=>item(String(i+1),'九恶妃番外'+(i+1),800,'main',[[0,3]]));

async function check(browser,width){
  const touch=width===390;
  const p=await browser.newPage({viewport:{width,height:820},isMobile:touch,hasTouch:touch,serviceWorkers:'block'});
  p.setDefaultTimeout(6000);
  const errors=[];
  p.on('pageerror',err=>errors.push(err.message));
  const loc=selector=>p.locator(selector);
  const tap=target=>touch?target.tap():target.click();
  const cards=loc('#grid .card');
  const filters=loc('#searchFilters button');
  const folded=loc('#searchRelated details');
  const search=async word=>{
    await p.fill('#q',word);
    await p.press('#q','Enter');
    await p.waitForFunction(word=>{
      const state=window.__hg.state;
      return state.mode==='search'&&state.q===word&&!state.searching;
    },word);
  };
  // 保证弱命中先到，强命中后到，不依赖网络时延或机器性能。
  let weakDone;
  const weakSent=new Promise(resolve=>{weakDone=resolve});
  await p.route('**/*',async route=>{
    const {origin,pathname,searchParams}=new URL(route.request().url());
    if(origin!==base)return route.abort();
    if(pathname==='/api/search'){
      const word=searchParams.get('q'),source=searchParams.get('source'),page=Number(searchParams.get('page'));
      const send=data=>route.fulfill({json:{source,page,hasMore:false,...data}});
      if(word==='九恶妃'){
        if(page===1)return send({items:pages,hasMore:true});
        return send({items:[pages[0],item('37','九恶妃',1000,'main',[[0,3]])]});
      }
      if(word!==q)return send(source==='xifan'?fallback:{items:[]});
      if(source==='hongguo')await weakSent;
      await send(result[source]);
      if(source==='hema')weakDone();
      return;
    }
    if(pathname==='/health'||pathname.startsWith('/api/')){
      const episodes=[{id:'ep1',name:'第1集',number:1}];
      const json={
        '/health':{ok:true,tokenRequired:false,managementEnabled:true},
        '/api/sources':{active:'hongguo',sources},
        '/api/home':{items:pages,classes:[],hasMore:false},
        '/api/detail':{source:'hongguo',id:'1',title:q,episodes,lines:[{flag:'hg',name:'红果',episodes}]},
        '/api/downloads/local':{items:[],active:false}
      }[pathname]||{};
      return route.fulfill({json});
    }
    const path=web+(pathname==='/'?'index.html':pathname.slice(1));
    return existsSync(path)?route.fulfill({path}):route.abort();
  });
  try{
    await p.goto(base+'/?debug=1');
    await cards.first().waitFor();
    await search('九恶妃');
    assert.equal(await cards.count(),36);
    // 直接激活按钮，避免滚动到底触发自动补页与点击相互竞争。
    await loc('#btnMore').evaluate(b=>b.click());
    await loc('#grid [data-id="37"]').waitFor({state:'attached'});
    assert.equal(await cards.count(),37);
    assert(!await loc('#btnMore').isVisible());
    await p.selectOption('#sourceSelect','__all',{force:true});
    await search(q);
    await loc('#grid [data-source="hongguo"]').first().waitFor();
    assert.deepEqual(await cards.evaluateAll(nodes=>nodes.map(c=>c.dataset.source)),['hongguo','hema']);
    assert.equal(await cards.first().locator('mark').first().textContent(),q);
    assert.equal(await cards.last().locator('.ctitle').textContent(),q+unsafe);
    assert.equal(await loc('#grid .ctitle img').count(),0);
    assert.equal(await p.evaluate(()=>window.bad),undefined);
    assert.equal(await filters.filter({hasText:'西饭'}).count(),0);
    assert.equal(await folded.count(),2);
    assert.equal(await loc('#searchRelated details[open]').count(),0);
    await tap(folded.first().locator('summary'));
    assert(await folded.first().locator('.card').first().isVisible());
    await tap(filters.filter({hasText:'河马'}));
    assert.equal(await cards.count(),1);
    assert.equal(await cards.first().getAttribute('data-source'),'hema');
    await tap(filters.filter({hasText:'全部'}));
    assert.equal(await cards.count(),2);
    await tap(cards.first());
    await loc('#detail #dEps .ep-play').first().waitFor();
    await p.goBack();
    await cards.first().waitFor();
    assert.equal(await loc('#q').inputValue(),q);
    assert.equal(await cards.count(),2);
    await search('青檐拾月伞七号');
    await loc('#empty').waitFor();
    assert.equal(await cards.count(),0);
    assert.equal(await loc('#searchRelated .card:visible, #searchFilters button:visible').count(),0);
    assert.deepEqual(errors,[]);
    console.log('PASS',width,'换页去重、跨源排序、同 ID 保留、过滤无关推荐、折叠、高亮安全、筛选、返回与空态');
  }finally{
    weakDone();
    await p.close();
  }
}

const browser=await chromium.launch({channel:'chrome',args:['--mute-audio']});
try{for(const width of [390,1120])await check(browser,width);}
finally{await browser.close();}
