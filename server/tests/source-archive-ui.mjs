// node server/tests/source-archive-ui.mjs。用本地页面承接归档前的链接、旧响应和浏览器记录。
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {chromium,webkit} from 'playwright-core';

const base='http://localhost:18967';
const web=fileURLToPath(new URL('../../web/',import.meta.url));
const sources=[{id:'hongguo',name:'红果短剧'},{id:'niuniu',name:'牛牛短剧'},{id:'huangtao',name:'受限平台'}];
const now=Date.now();
const titles=sources.map(({id:source},i)=>({
  source,id:String(101+i),title:['青山牛牛归来','青山归档样本','青山分级样本'][i],cover:'/icons/mark.svg',
  pos:30,dur:60,at:now-i,episodeId:'ep1',epIdx:0,epName:'第 1 集'
}));
const tasks=titles.map((t,i)=>({...t,id:'dl-mock-tst00'+i,seriesId:t.id,status:'done',createdAt:now,
  updatedAt:now,progress:{done:1,total:1,percent:100,failed:0},summary:true,
  episodes:[{status:'done',index:0,epId:'ep1',file:'1.mp4'}]}));
const recovered={...titles[1],source:'archive',archiveSource:'niuniu',id:'104',title:'归档恢复样本'};
tasks.push({...tasks[1],...recovered});
const shelf={shelf:true,items:[...titles,recovered].map(t=>({...t,seriesId:t.id,seriesName:t.title,
  groupId:t.id,season:1,total:1,ready:1,bytes:100,episodes:[['ep1',1]]}))};
const empty={count:0};
const diag={epoch:1,enabled:true,encodes:[],rows:titles.slice(0,2).map(t=>({
  source:t.source,route:'local',frame:{count:1,p50:50,p95:100},next:empty,warm:empty,stall:{...empty,totalMs:0},failures:{}
}))};
const hidden=/归档样本|归档恢复样本|牛牛短剧|niuniu/i;

async function verify(browser,adult){
  const p=await browser.newPage({serviceWorkers:'block'});
  const errors=[],searches=[],requests=[];
  p.setDefaultTimeout(6000);
  p.on('pageerror',e=>errors.push(e.message));
  await p.route('**/*',r=>{
    const req=r.request(),{origin,pathname,searchParams}=new URL(req.url());
    if(origin!==base)return r.abort();
    const source=searchParams.get('source');
    if(pathname!=='/'&&(source==='niuniu'||req.postData()?.includes('niuniu')||pathname==='/api/detail'))
      requests.push([req.method(),pathname]);
    if(pathname==='/api/search')searches.push(source);
    if(pathname==='/health'||pathname.startsWith('/api/')){
      const routes={
        '/health':{ok:true,accounts:true,managementEnabled:true,playMetrics:diag},
        // 两类情况都要兼容，旧清单仍包含已归档项，或仅 active 保留旧值。
        '/api/sources':{active:'niuniu',sources:adult?sources:sources.filter(s=>s.id!=='niuniu')},
        '/api/home':{items:titles,classes:[],featured:titles},
        '/api/recommend':{items:titles},'/api/for-you':{items:titles},
        '/api/search':{source,items:titles.filter(t=>t.source===source||t.source==='niuniu')},
        '/api/auth/me':{user:{id:2,username:'演示'}},
        '/api/me/history':{items:titles.slice(0,1)},'/api/me/favorites':{items:titles},
        '/api/me/follows':{items:titles},'/api/me/follows/updates':{follows:titles,updates:[],seasons:[]},
        '/api/me/follows/calendar':{items:titles.map(t=>({...t,kind:'undated',followed:true}))},
        '/api/subscriptions':{items:titles.map(t=>({...t,done:1,total:1,enabled:true,status:'done'})),writable:true},
        '/api/downloads':{tasks,dir:'/app/data/shorts'},'/api/offline':shelf,'/api/offline/shelf':shelf,
        '/api/play-metrics':diag
      };
      return r.fulfill({json:routes[pathname]||{}});
    }
    const file=web+(pathname==='/'?'index.html':pathname.slice(1));
    return existsSync(file)?r.fulfill({path:file}):r.abort();
  });
  await p.addInitScript(({adult,items})=>{
    localStorage.setItem('hg_user_token','fixture');
    localStorage.setItem('hg_adult_enabled_v1',adult?'1':'0');
    localStorage.setItem('hg_watch_v1:u2',JSON.stringify(items));
  },{adult,items:titles.slice(0,2)});
  const show=async (sel,word=titles[0].title)=>{
    const box=p.locator(sel);
    await box.getByText(word,{exact:false}).first().waitFor();
    assert.doesNotMatch(await box.innerText(),hidden,sel);
    assert.equal(await box.locator('[data-source="niuniu"]').count(),0,sel);
  };
  await p.goto(base+'/?source=niuniu&id=102&tid=42&debug=1');
  await p.waitForFunction(()=>window.__hg?.state.user?.id===2&&window.__hg.state.items.length);
  assert.equal(new URL(p.url()).search,'?debug=1');
  assert.equal(await p.locator('#sourceSelect').inputValue(),'hongguo');
  const visible=adult?['hongguo','huangtao']:['hongguo'];
  assert.deepEqual(await p.locator('#sourceSelect option').evaluateAll(os=>os.map(o=>o.value)),['__all',...visible]);
  assert.deepEqual(await p.evaluate(()=>window.__hg.state.items.map(t=>t.source)),visible);
  await p.focus('#q');await show('.ak-suggest');await p.keyboard.press('Escape');
  for(const [button,list,close] of [
    ['btnManage','#srcList','#btnManageClose'],['btnHistory','#histList','#btnHistClose'],
    ['btnDownloads','#dlList','#btnDlClose'],['navSubs','#subsList','#subsClose'],
    ['btnFavs','#favList','#btnFavClose'],['btnFollows','#followList','#btnFollowClose']
  ]){
    await p.locator('#'+button).evaluate(b=>b.click());
    await show(list,list==='#srcList'?'红果短剧':titles[0].title);
    await p.click(close);
  }
  await p.click('#btnOffline');await show('#offlinePage');
  await p.click('#btnForYou');await show('#grid');
  await p.selectOption('#sourceSelect','__all',{force:true});
  await p.fill('#q','青山');await p.press('#q','Enter');
  await p.waitForFunction(()=>window.__hg.state.mode==='search'&&!window.__hg.state.searching);
  await show('#grid');
  assert.deepEqual([...new Set(searches)].sort(),visible);
  await p.locator('#btnSettings').evaluate(b=>b.click());
  await p.click('#playDiagOpen');await show('#playDiagResults','红果短剧');
  assert.equal(await p.locator('#playDiagResults .play-diag-card').count(),1);
  assert.equal(await p.evaluate(()=>JSON.parse(localStorage.getItem('hg_watch_v1:u2')).find(i=>i.source==='niuniu')?.title),
    titles[1].title,'隐藏旧记录时必须保留原数据');
  assert.deepEqual(requests,[],'不串到同 ID 的其他平台，也不将旧记录补推到服务器');
  assert.deepEqual(errors,[]);
  await p.close();
}
for(const engine of [chromium,webkit]){
  const browser=await engine.launch(engine===chromium?{channel:'chrome'}:{});
  try{
    for(const adult of [false,true])await verify(browser,adult);
    console.log('PASS',engine.name(),'旧链接及选源、分级切换、全部源检索、记录与片库、推荐和播放诊断');
  }finally{await browser.close();}
}
