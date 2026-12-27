// node server/tests/task-poster-ui.mjs [--webkit]。拦截所有请求，使用真实页面与合成任务。
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {chromium,webkit} from 'playwright-core';

const engine=process.argv.includes('--webkit')?webkit:chromium;
const browser=await engine.launch(engine===chromium?{channel:'chrome'}:{});
const root='http://127.0.0.1:18954',web=fileURLToPath(new URL('../../web/',import.meta.url));
const id=name=>'dl-'+name+'-123456',local=name=>'/api/offline/poster/'+id(name);
const online=name=>root+'/images/'+name+'.jpg';
const image={contentType:'image/svg+xml',body:'<svg xmlns="http://www.w3.org/2000/svg" width="32" height="42"><rect width="32" height="42" fill="#43736e"/></svg>'};
async function check(width,height){
  const page=await browser.newPage({viewport:{width,height},serviceWorkers:'block',hasTouch:width<500});
  page.setDefaultTimeout(6500);
  const errors=[],requests=[],direct=[];
  page.on('pageerror',e=>errors.push(e.message));
  await page.addInitScript(()=>{
    localStorage.setItem('hg_token','test-only');
    localStorage.setItem('hg_user_token','synthetic');
  });
  const sample={id:'41',source:'hongguo',title:'同名合成剧',at:Date.now(),pos:25,dur:90,epName:'第 1 集'};
  const season={...sample,seriesId:sample.id,groupId:'group',season:1,ready:1,total:1,bytes:12,cleaned:[],
    cover:local('offline'),remoteCover:online('offline'),episodes:[{id:'one',status:'ready',number:1,file:'test.mp4',index:0}]};
  const task=(name,num,cover,remoteCover)=>({id:id(name),seriesId:String(num),source:'hongguo',title:'合成剧 '+num,
    cover,remoteCover,createdAt:Date.now(),status:'queued',episodes:[{status:'pending'}],progress:{done:0,total:1,percent:0}});
  const tasks=[task('good',1,local('good')+'?v=1',online('unused')),
    task('missing',2,local('missing')+'?v=2'),task('filtered',3,local('filtered')+'?fallback=1'),
    task('backup',4,local('backup'),online('original')),task('blank',5,'',online('blank')),
    task('late',6,local('late')),task('wrong',7,'/api/offline/poster/invalid', '/api/cover?source=huangtao&id=1'),
    task('expired',8,local('expired'),online('expired')),task('defunct',9,local('defunct'),online('defunct'))];
  await page.route('**/*',route=>{
    const u=new URL(route.request().url()),path=u.pathname,params=u.searchParams;
    if(u.origin!==root){errors.push('unexpected-origin');return route.abort();}
    if(path.startsWith('/api/offline/poster/')){
      requests.push(path+(params.get('fallback')?'?fallback':''));
      if(params.getAll('fallback').length>1||params.get('at')!=='test-only')errors.push('站点参数异常');
      if(path===local('missing')&&params.get('v')!=='2')errors.push('丢失版本');
      if(path===local('good')||params.get('fallback')==='1'&&[local('missing'),local('filtered'),local('expired')].includes(path))
        return route.fulfill(image);
      return route.fulfill({status:404,body:''});
    }
    if(path==='/api/media'){
      if(params.get('poster')!=='1'||params.get('at')!=='test-only')errors.push('缓存请求未鉴权');
      requests.push(params.get('u'));
      if([online('expired'),online('defunct')].includes(params.get('u')))return route.fulfill({status:404,body:''});
      return route.fulfill(image);
    }
    if([online('expired'),online('defunct')].includes(u.href)){
      direct.push(u.href);return route.fulfill({status:404,body:''});
    }
    if(path==='/api/cover'||path.startsWith('/images/'))errors.push('不应跨剧号请求或绕过缓存');
    if(path.startsWith('/api/')||path==='/health'){
      const data={
        '/health':{ok:true,tokenRequired:true,posterCacheEnabled:true,version:'2.4.0'},
        '/api/sources':{active:'hongguo',sources:[{id:'hongguo',name:'红果短剧'}]},
        '/api/home':{classes:[],items:[{id:'45',source:'hongguo',title:'示例短剧',cover:'',remoteCover:online('home')}]},
        '/api/auth/me':{user:{id:1,username:'synthetic'}},
        '/api/me/favorites':{items:[{...sample,cover:local('favorite'),remoteCover:online('favorite')}]},
        '/api/me/history':{items:[{...sample,cover:local('history'),remoteCover:online('history')}]},
        '/api/me/follows':{items:[],seasons:[]},
        '/api/me/follows/updates':{follows:[],updates:[],seasons:[]},
        '/api/me/follows/calendar':{items:[{...sample,kind:'undated',local:true,season:1,subscribed:true,
          cover:local('calendar'),remoteCover:online('calendar')}]},
        '/api/offline':{items:[season],storage:{},canManage:true},
        '/api/offline/shelf':{items:[{...season,episodes:[['one',1]]}],shelf:true,canManage:true},
        '/api/downloads':{tasks,dir:'/synthetic'},
        '/api/subscriptions':{scope:'site',writable:true,items:[{id:'6',source:'hongguo',title:'合成剧 6',
          enabled:true,total:1,done:0,intervalHours:6,cover:'',remoteCover:online('sub')}]}
      }[path]||{};
      return route.fulfill({json:data});
    }
    const file=web+(path==='/'?'index.html':path.slice(1));
    return existsSync(file)?route.fulfill({path:file}):route.abort();
  });
  const row=name=>'#dlList [data-row-key="'+id(name)+'"] img';
  async function loaded(selector,failed=false){
    await page.locator(selector).first().scrollIntoViewIfNeeded();
    await page.waitForFunction(([s,bad])=>{
      const img=document.querySelector(s);
      return img?.complete&&!img.hasAttribute('aria-busy')&&(bad?img.title==='剧名海报':img.naturalWidth===32);
    },[selector,failed]);
  }
  async function refresh(){
    const received=page.waitForResponse(r=>new URL(r.url()).pathname==='/api/downloads');
    await page.click('#btnDlRefresh');await received;
    await page.evaluate(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done))));
  }
  try{
    await page.goto(root+'/?debug=1');
    await loaded('#grid img.poster');
    assert(requests.includes(online('home')));
    await page.waitForFunction(()=>window.__hg?.histLoad().length===1);
    const cover=await page.evaluate(()=>{
      const s={source:'hongguo',seriesId:'41',ready:1,cover:'/api/offline/poster/dl-example-123456'};
      const h={source:s.source,id:s.seriesId,title:'同名合成剧',at:2,pos:25,dur:90,cover:'https://synthetic.invalid/history.jpg'};
      const unrelated=[{...s,seriesId:'42',remoteCover:'other-season'},{...s,source:'hema',remoteCover:'other-platform'}];
      return window.AikanActivity.rows([h],[s,...unrelated],[],()=>false).resume[0].remoteCover;
    });
    assert.equal(cover,'https://synthetic.invalid/history.jpg');
    const profile=async action=>{
      if(await page.isVisible('#btnMobileMenu')){
        await page.click('#btnMobileMenu');
        await page.click('#mobileProfile [data-profile-action='+action+']');
      }else{
        await page.click('#btnMenuHistory');await page.click('#'+action);
      }
    };
    for(const [action,selector,close,name] of [['btnFavs','#favList img','#btnFavClose','favorite'],
      ['btnHistory','#histList img','#btnHistClose','history'],['btnFollows','#followList .fc-entry img','#btnFollowClose','calendar']]){
      await profile(action);await loaded(selector);await page.click(close);
      assert(requests.includes(online(name))&&!requests.includes(local(name)+'?fallback'),name);
    }
    await page.click('#btnOffline');await loaded('#offlinePage .of-cover img');
    assert(requests.includes(online('offline')));
    await page.click('#navTasks');
    for(const name of ['good','missing','filtered','backup','blank','expired'])await loaded(row(name));
    for(const name of ['late','wrong','defunct'])await loaded(row(name),true);
    for(const name of ['expired','defunct']){
      assert.equal(requests.filter(u=>u===online(name)).length,1);
      assert.equal(direct.filter(u=>u===online(name)).length,1);
      assert(requests.indexOf(online(name))<requests.indexOf(local(name)+'?fallback'));
    }
    assert.equal(requests.filter(u=>u===local('defunct')+'?fallback').length,1,'三种取图方式均失败也不循环请求');
    assert(requests.includes(local('good'))&&!requests.includes(local('good')+'?fallback'));
    assert(!requests.includes(online('unused')));
    assert(requests.indexOf(local('missing'))>=0&&requests.indexOf(local('missing'))<requests.indexOf(local('missing')+'?fallback'));
    assert(!requests.includes(local('filtered'))&&requests.includes(local('filtered')+'?fallback'));
    assert(requests.includes(online('original'))&&!requests.includes(local('backup')+'?fallback'));
    assert(requests.includes(online('blank')));
    assert(!requests.includes('/api/offline/poster/invalid?fallback'));
    assert.equal(requests.filter(s=>s===local('late')+'?fallback').length,1);
    const late=await page.locator(row('late')).elementHandle(),good=await page.locator(row('good')).elementHandle();
    const initial=requests.length;
    tasks[0].remoteCover=online('unused2');
    await refresh();
    assert.equal(requests.length,initial,'已加载本地图与同图失败项均不应在普通轮询重试');
    assert(await page.locator(row('good')).evaluate((img,old)=>img===old,good));
    tasks[5].remoteCover=online('ready');
    tasks[4].remoteCover=online('updated');
    await refresh();await loaded(row('late'));
    await page.waitForFunction(([selector,target])=>new URL(document.querySelector(selector).src).searchParams.get('u')===target,
      [row('blank'),online('updated')]);
    assert(requests.includes(online('ready'))&&!requests.includes(online('unused2')));
    assert(await page.locator(row('late')).evaluate((img,old)=>img===old,late));
    const stable=requests.length;
    await refresh();assert.equal(requests.length,stable);
    if(process.env.AIKAN_POSTER_SHOTS)await page.screenshot({path:process.env.AIKAN_POSTER_SHOTS+'/'+engine.name()+'-'+width+'-tasks.png'});
    await page.click('#navSubs');
    await loaded('#subsList img');
    assert(requests.includes(online('sub')));
    // 合成站仅改变前端受限标志，验证不会主动补网图。服务端另有真实账号授权测试。
    await page.evaluate(()=>{window.aikanFamily.limited=()=>true;});
    tasks.splice(0,tasks.length,task('private',8,local('private')+'?v=8&fallback=1',online('private')));
    await page.click('#navTasks');await loaded(row('private'),true);
    assert(requests.includes(local('private'))&&!requests.includes(local('private')+'?fallback')&&!requests.includes(online('private')));
    assert.deepEqual(errors,[]);
    console.log('PASS',engine.name(),width,height,'首页、收藏、历史、追剧日历、本地观看、订阅、下载、缺失补图、过期直链、同图复用、仅备选变化、受限展示');
  }finally{await page.close();}
}
try{await check(390,844);await check(1280,860);}finally{await browser.close();}
