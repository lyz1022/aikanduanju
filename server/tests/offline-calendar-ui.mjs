// node server/tests/offline-calendar-ui.mjs [--webkit]。完整页面，排期全部来自本机演练，不读写真实片库。
import assert from 'node:assert/strict';
import {existsSync, mkdirSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {chromium,webkit} from 'playwright-core';
const origin='http://localhost:18982',web=fileURLToPath(new URL('../../web/',import.meta.url));
const {CALENDAR_SHOTS:shots,CALENDAR_ART:art}=process.env;
if(shots)mkdirSync(shots,{recursive:true});
const source='hongguo',id=i=>'7710100200000000'+String(i).padStart(3,'0');
function local(i,title,extra={}){
  const episodes=[{id:'ep'+i,number:1,status:'ready',index:0,bytes:5000,file:'one.mp4',pos:26,dur:68,at:100-i}];
  return {source,seriesId:id(i),title,seriesName:title,groupId:'group'+i,season:1,ready:1,total:89+i,
    bytes:420000000,cover:'/art/'+i+'.jpg',tags:['都市','爱情'],episodes,updatedAt:100-i,
    resume:episodes[0],...extra};
}
const pending=(season,releaseText='预计1月20日上线',extra={})=>({source,season,releaseText,available:false,queued:false,...extra});
const live=(season,extra={})=>pending(season,'已上线',{available:true,...extra});
const secret=pending(7,'预计2月4日上线',{adult:true});
const cached=[live(3),pending(4),pending(4),pending(2),secret];
const rows=[
  local(2,'蜜梨传3',{upcoming:[pending(2)]}),
  local(3,'不过尔尔',{upcoming:cached}),
  local(4,'青柠撞汽水',{upcoming:[secret]}),
  local(7,'再婚关系',{source:'hema',upcoming:[live(2)]}),
  local(10,'与君朝朝赴明月',{upcoming:[live(2,{queued:true})]}),
  local(13,'仙界归来，家人竟护了我十年肉身？',{mediaState:'failed',upcoming:[pending(2,'预计1月上线',{stale:true}),live(3,{stale:true})],
    policy:{reason:'按订阅设置下载',effective:{autoUpdate:true},excluded:2},
    calendarStatus:{status:'failed',reason:'timeout',trusted:false,lastAttemptAt:1800000000000,lastSuccessAt:1799999900000,nextCheckAt:1800003600000}}),
  local(8,'翻身账户',{archiveProtection:'pending',upcoming:[live(2)]}),
  local(5,'我从炼狱归来',{recovered:true,upcoming:[live(2)]}),
  local(9,'偷藏一颗星星糖'),
  local(103,'不过尔尔第二季',{groupId:'group3',season:2,upcoming:cached}),
  local(104,'已隐藏的分季',{groupId:'group3',season:5,adult:true,upcoming:[pending(8)]}),
  local(105,'隐藏剧目',{adult:true,upcoming:[live(2)]})
];
const bucket=(i,upcoming,group=i)=>({source,seriesId:id(i),groupId:'group'+group,upcoming});
const browser=process.argv.includes('--webkit')?await webkit.launch():
  await chromium.launch(process.env.CHROME_PATH?{executablePath:process.env.CHROME_PATH}:{channel:'chrome'});
async function run(width){
  const mobile=width<600,page=await browser.newPage({viewport:{width,height:850},serviceWorkers:'block',
    isMobile:mobile,hasTouch:mobile,colorScheme:width===768?'dark':'light'});
  page.setDefaultTimeout(4700);
  const errors=[],requests=[],posts=[],calendars=[];
  let calendar=[],upcoming=[],manual,holdGet,holdCalendar,holdPost,seasonTwo,fail=false;
  page.on('pageerror',e=>errors.push(e.message));
  await page.addInitScript(()=>{
    localStorage.setItem('hg_adult_enabled_v1','1');
    const start=window.setInterval;
    window.setInterval=(fn,ms,...args)=>{
      if(ms===300000)window.tickCalendar=fn;
      return start(fn,ms,...args);
    };
  });
  await page.route('**/*',async route=>{
    const req=route.request(),url=new URL(req.url()),path=url.pathname,q=url.searchParams;
    if(url.origin!==origin)return route.abort();
    const send=json=>route.fulfill({json});
    if(path==='/api/offline'){
      const shelf=q.get('view')==='shelf';
      const items=shelf?rows.map(s=>({...s,episodes:s.episodes.map(e=>[e.id,e.number,e.name])})):
        rows.filter(s=>s.seriesId===q.get('seriesId')).map(s=>
          s.seriesId===id(103)&&seasonTwo?{...s,upcoming:seasonTwo}:s);
      return send({shelf,items,canManage:true});
    }
    if(path==='/api/offline/calendar'){
      calendars.push(q.get('adult'));
      const waiting=holdCalendar,items=calendar;holdCalendar=null;
      if(waiting)await waiting.promise;
      if(fail)return route.abort();
      return send({ok:true,items});
    }
    if(path==='/api/offline/upcoming'){
      requests.push(q.get('seriesId'));
      const waiting=holdGet,items=upcoming;holdGet=null;
      if(waiting)await waiting.promise;
      if(fail)return route.abort();
      return send({ok:true,items});
    }
    if(path==='/api/offline/checkseason'){
      posts.push(req.postDataJSON());
      const waiting=holdPost;holdPost=null;
      if(waiting)await waiting.promise;
      return send({ok:true,...manual});
    }
    if(path==='/health')return send({ok:true,tokenRequired:false,managementEnabled:true});
    if(path==='/api/sources')return send({active:source,sources:[{id:source,name:'红果短剧',builtin:true},{id:'hema',name:'河马剧场'}]});
    if(path.startsWith('/api/'))return send({items:[],classes:[]});
    if(path.startsWith('/art/')){
      const n=Number(path.match(/\d+/)[0])%100;
      const theme=['mystery','city','palace','city','home','immortal'][n%6];
      return route.fulfill({path:art?join(art,n+'.jpg'):join(web,'posters',theme+'.webp')});
    }
    const file=join(web,path==='/'?'index.html':path.slice(1));
    return existsSync(file)?route.fulfill({path:file}):route.abort();
  });
  const root=page.locator('#offlinePage'),books=root.locator('.of-grid>article');
  const book=name=>books.filter({hasText:name});
  const badge=name=>book(name).locator('.of-season-signal');
  const trigger=()=>page.evaluate(()=>window.tickCalendar());
  const exact=(scope,name)=>scope.getByRole('button',{name,exact:true});
  const open=async name=>{await book(name).locator('.of-name').click();await root.locator('.of-episodes button').first().waitFor();};
  const back=async()=>{await exact(root,'返回本地观看').click();await books.first().waitFor();};
  const future=n=>root.locator('.of-upcoming').filter({hasText:'第 '+n+' 季'});
  const snap=async name=>{
    if(!shots)return;
    await page.waitForFunction(()=>[...document.images].every(img=>img.loading==='lazy'||img.complete));
    await page.screenshot({path:join(shots,name+'-'+width+'.png'),animations:'disabled'});
  };
  const fit=async()=>assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth&&
    [...document.querySelectorAll('.of-choices button,.of-grid article')].every(x=>x.scrollWidth<=x.clientWidth+1)));
  await page.goto(origin+'/#offline');
  await badge('不过尔尔').waitFor();
  assert.equal(await books.count(),9);
  assert.equal(await badge('不过尔尔').textContent(),'新季');
  assert.equal(await badge('蜜梨传').textContent(),'待上线');
  assert.equal(await badge('青柠').count(),0);
  assert.equal(await root.locator('.of-season-signal').count(),2);
  assert.equal(await badge('仙界归来').count(),0,'上次记录不能显示确认上线或待上线角标');
  assert.equal(await book('不过尔尔').locator('.of-facts').textContent(),'2 季284 集');
  assert.equal(await book('仙界归来').locator('.of-name-end .of-badge').count(),1);
  assert.equal(requests.length+posts.length+calendars.length,0,'书架不请求官方排期');
  for(const compact of [true,false]){
    await root.locator('.of-grid').evaluate((g,v)=>g.classList.toggle('compact',v),compact);
    await fit();
    const coords=await books.evaluateAll(nodes=>nodes.map(n=>{
      const top=selector=>Math.round(n.querySelector(selector).getBoundingClientRect().top);
      return [top('.of-cover'),top('.of-facts'),top('.of-continue')];
    }));
    for(const [top,y,z] of coords)assert(coords.every(([t,a,b])=>t!==top||Math.abs(a-y)<=1&&Math.abs(b-z)<=1));
  }
  await snap('shelf');
  const dialog=page.locator('dialog.of-dialog');
  async function filter(name){
    await root.getByRole('button',{name:/^筛选/}).click();
    if(name){
      await exact(dialog,name).click();await snap('filters');
      await exact(dialog,'应用筛选').click();
    }else await exact(dialog,'清除筛选').click();
  }
  await filter('待上线');assert.equal(await books.count(),2);
  assert.equal(await badge('不过尔尔').textContent(),'待上线');
  await filter('新季已上线');assert.equal(await books.count(),1);
  await filter();
  const waitFor=part=>page.waitForRequest(r=>r.url().includes('/api/offline/'+part));
  const post=holdPost=Promise.withResolvers(),slow=holdGet=Promise.withResolvers();
  upcoming=[pending(3,'预计1月上线'),pending(4)];
  const read=waitFor('upcoming');await open('不过尔尔');await read;
  assert.equal(await root.locator('.of-upcoming').count(),2,'先显示缓存，过滤重复、本地及隐藏季');
  await future(3).getByText('已上线',{exact:true}).waitFor();
  await fit();await snap('detail');
  manual={state:'queued',releaseText:'已上线'};
  const sent=waitFor('checkseason');
  await future(3).evaluate(b=>{b.click();b.click();});await sent;
  const late=page.waitForResponse(r=>r.url().includes('/offline/upcoming?'));
  slow.resolve();await (await late).finished();
  await trigger();
  await future(3).getByText('检查中…').waitFor();
  assert.equal(posts.length,1);
  assert.deepEqual(posts[0],{source,seriesId:id(3),season:3,adult:false});
  post.resolve();await future(3).getByText('已加入下载').waitFor();
  await back();assert.equal(await badge('不过尔尔').textContent(),'待上线');
  fail=true;
  seasonTwo=[pending(4,'预计5月上线')];
  await open('不过尔尔');
  await exact(root,'第 2 季').click();
  await future(4).getByText('预计5月上线').waitFor();
  assert.equal(await root.locator('.of-upcoming').count(),1,'单季回执优先于同组其他季旧记录');
  await back();
  seasonTwo=[];
  await page.locator('#btnOffline').click();
  await open('不过尔尔');
  await exact(root,'第 2 季').click();
  await root.locator('.of-local-seasons [aria-label="第 2 季"][aria-pressed=true]').waitFor();
  assert.equal(await root.locator('.of-upcoming').count(),0,'已有的同组排期不可覆盖最新空列表');
  await back();assert.equal(await badge('不过尔尔').count(),0);
  await open('仙界归来');
  await future(2).getByText(/上次记录/).waitFor();
  await future(3).getByText('上次记录 · 已上线').waitFor();
  await root.locator('.of-tabs').getByRole('button',{name:/查缺补集/}).click();
  assert.equal(await root.locator('.sub-policy').count(),0);
  assert.doesNotMatch(await root.textContent(),/生效规则/);
  await root.getByText('手动排除 2 集，自动补集跳过。').waitFor();
  await root.getByText(/排期最近尝试.*排期最近成功.*排期复查.*超时/).waitFor();
  manual={state:'waiting',releaseText:'预计1月上线',stale:true};
  await future(2).click();
  await future(2).getByText('上次记录 · 预计1月上线').waitFor();
  assert.equal(posts.length,2);
  assert.equal(await future(2).isEnabled(),true);
  await fit();await back();
  fail=false;
  await root.locator('.of-grid').evaluate(node=>{window.firstCover=node.querySelector('.of-cover img');});
  const seen=requests.length;
  calendar=[bucket(103,[pending(4),secret,pending(5),live(3,{queued:true})],3),
    bucket(777,[live(8)],4),bucket(9,[live(2)]),bucket(13,[pending(2)]),bucket(2,[pending(2)])];
  const resume=waitFor('calendar');
  await page.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));
  await resume;await badge('偷藏').waitFor();
  assert.equal(await badge('偷藏').textContent(),'新季');
  assert.equal(await badge('青柠').count(),0,'锚点不匹配时不采纳排期');
  assert.equal(await badge('不过尔尔').textContent(),'待上线');
  assert.equal(await page.evaluate(()=>window.firstCover===document.querySelector('.of-grid .of-cover img')),true);
  assert.equal(requests.length,seen,'缓存轮询不逐剧请求');
  assert.equal(calendars.at(-1),'0');
  upcoming=[pending(2,'预计3月上线')];
  await open('偷藏');await future(2).getByText('预计3月上线').waitFor();
  calendar=[bucket(9,[live(2)])];await trigger();
  await future(2).getByText('已上线',{exact:true}).waitFor();
  manual={state:'blocked',calendarStatus:{status:'partial',reason:'short',trusted:false,lastAttemptAt:1800000000000,
    lastSuccessAt:1799999900000,nextCheckAt:1800003600000}};
  await future(2).click();await future(2).getByText('上次记录 · 已上线').waitFor();
  await trigger();await future(2).getByText('已上线',{exact:true}).waitFor();
  fail=true;await trigger();
  await future(2).getByText('上次记录 · 已上线').waitFor();
  await back();await filter('新季已上线');assert.equal(await books.count(),0);
  fail=false;await trigger();assert.equal(await books.count(),1);await filter();
  assert.equal(await badge('偷藏').textContent(),'新季');
  const held=holdCalendar=Promise.withResolvers(),start=waitFor('calendar');
  calendar=[bucket(4,[secret])];
  const eye=root.locator('.of-visibility');
  await eye.click();await start;assert.equal(calendars.at(-1),'1');
  await eye.click();const response=page.waitForResponse(r=>r.url().includes('/offline/calendar?'));
  held.resolve();await (await response).finished();
  assert.equal(await badge('青柠').count(),0);
  assert.equal(await books.count(),9);
  await page.locator('#btnHome').click();
  const count=calendars.length;await trigger();assert.equal(calendars.length,count);
  assert.equal(posts.length,3);assert.deepEqual(errors,[]);
  // 手动结果不能被同次排期缓存或切换选集标签吞掉。即使季列表没变，也要更新故障原因。
  await page.locator('#btnOffline').click();
  await open('偷藏');await future(2).getByText('预计3月上线').waitFor();
  const reason=root.locator('.of-season-feedback');
  manual={state:'blocked',message:'预约剧号已变更，新季详情待核实',calendarStatus:{
    status:'partial',reason:'replacement',trusted:false,lastAttemptAt:1800000000000}};
  await future(2).click();
  await reason.getByText(manual.message,{exact:false}).waitFor();
  const stale=bucket(9,[pending(2,'预计3月上线',{stale:true})]);
  calendar=[{...stale,calendarStatus:manual.calendarStatus}];
  await trigger();
  await root.locator('.of-tabs').getByRole('button',{name:/查缺补集/}).click();
  assert.match(await reason.innerText(),/第 2 季.*预约剧号已变更，新季详情待核实/);
  for(const [code,text] of [['conflict','分季归属冲突'],['directory','分集目录待核实'],
    ['incomplete','官方季表不完整'],['network','无法连接排期来源'],['replacement','预约剧号已变更']]){
    calendar=[{...stale,calendarStatus:{trusted:false,reason:code,lastAttemptAt:1800000010000}}];
    await trigger();
    assert.ok((await reason.innerText()).includes(text));
    assert.ok((await root.locator('.of-calendar-check').innerText()).includes(text));
    await fit();
  }
  manual={state:'waiting',releaseText:'预计4月上线',message:'本季尚未上线',calendarStatus:{trusted:true,status:'ok'}};
  await future(2).click();await future(2).getByText('预计4月上线').waitFor();
  assert.equal(await reason.count(),0,'已核实待上线，不再显示冲突');
  manual={state:'blocked',message:'官方季表暂未列出这季，未加入下载'};
  await future(2).click();await future(2).getByText('暂不可下载').waitFor();
  assert.match(await reason.innerText(),/官方季表暂未列出这季/);
  manual={state:'queued',message:'本季已加入下载任务',releaseText:'已上线'};
  await future(2).click();await future(2).getByText('已加入下载').waitFor();
  assert.equal(await reason.count(),0);
  assert.equal(posts.length,7);assert.deepEqual(errors,[]);
  await page.close();
  console.log('本地排期角标、筛选、核验提示、缓存与重复操作保护',browser.browserType().name(),width,'OK');
}
try{for(const width of [390,320,768,1280])await run(width);}
finally{await browser.close();}
