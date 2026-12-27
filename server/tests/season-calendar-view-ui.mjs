// node server/tests/season-calendar-view-ui.mjs [--webkit]。仅同机内存样本，不发真实请求。
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {existsSync,mkdirSync,readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {join} from 'node:path';
import {chromium,webkit} from 'playwright-core';

const origin='http://localhost:18994',web=fileURLToPath(new URL('../../web/',import.meta.url));
const engine=process.argv.includes('--webkit')?webkit:chromium,tag=engine.name();
const shots=process.env.CALENDAR_VIEW_SHOTS;
if(shots)mkdirSync(shots,{recursive:true});
const video=execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','color=c=teal:s=200x320:r=10:d=6',
  '-an','-c:v','libx264','-pix_fmt','yuv420p','-movflags','frag_keyframe+empty_moov','-f','mp4','pipe:1']);
const browser=await engine.launch(engine===webkit?{}:{channel:'chrome'});
const id=i=>'7700000000000000'+String(i).padStart(3,'0'),source='hongguo';
const day=n=>'预计2027年1月'+n+'日上线';
const row=(season,releaseText,other={})=>({source,season,releaseText,available:false,queued:false,...other});
const all=Array.from({length:18},(_,i)=>row(i+2,day(i+1),i===2?
  {change:'delayed',previousText:'预计2026年12月22日上线'}:{}));
function book(i,title,upcoming,extra={}){
  const episodes=Array.from({length:i===1?161:1},(_,j)=>({number:40+j,id:'ep'+j,status:'ready',bytes:5000,
    name:'第 '+(40+j)+' 集',file:'/api/downloads/dl-synthetic/episodes/'+j}));
  return {source,seriesId:id(i),groupId:'group'+i,title,seriesName:title,season:1,episodes,
    ready:episodes.length,total:episodes.length,bytes:2048,cover:'/posters/city.webp',tags:['爱情'],upcoming,
    policy:{effective:{autoSeasons:false},reason:'只提醒'},calendarStatus:{trusted:true,status:'ok',
      lastAttemptAt:Date.parse('2026-12-31T15:55:00Z'),lastSuccessAt:Date.parse('2026-12-31T15:55:00Z'),
      nextCheckAt:Date.parse('2026-12-31T17:05:00Z')},...extra};
}
async function run(width,height){
  const page=await browser.newPage({viewport:{width,height},hasTouch:width<700,isMobile:width<700,
    timezoneId:'America/Los_Angeles',serviceWorkers:'block',colorScheme:width===390?'dark':'light'});
  page.setDefaultTimeout(4500);
  const errors=[],writes=[],external=[],queries=[],reads=[],checks=[];
  let duplicate=false;
  const list=[book(1,'春风十里',[...all,all[0],row(32,'预计1月30日上线',{adult:true})]),
    book(2,'潮起时分 一张车票和一封远方的信',[...Array.from({length:4},(_,i)=>row(i+2,'预计'+(i+2)+'月上线')),
      row(6,'上线时间未公布'),row(7,'上线时间未公布',{stale:true})]),
    book(3,'隐藏剧名',[row(2,day(9))],{adult:true})];
  await page.clock.setFixedTime(new Date('2026-12-31T16:00:00Z'));
  page.on('pageerror',err=>errors.push(err.message));
  await page.route('**/*',route=>{
    const req=route.request(),url=new URL(req.url()),path=url.pathname,q=url.searchParams;
    if(url.origin!==origin){external.push(url.origin);return route.abort();}
    const send=json=>route.fulfill({json});
    if(req.method()!=='GET'&&!['/api/offline/shelf','/api/offline/progress'].includes(path))writes.push(path);
    if(path==='/health')return send({tokenRequired:false,managementEnabled:true,ok:true});
    if(path==='/api/sources')return send({active:source,sources:[{id:source,name:'红果短剧',builtin:true}]});
    if(path==='/api/offline'||path==='/api/offline/shelf'){
      const shelf=path.endsWith('/shelf')||q.get('view')==='shelf';
      if(!shelf)reads.push(q.get('seriesId'));
      const items=shelf?list.map(s=>({...s,episodes:s.episodes.map(ep=>[ep.id,ep.number,ep.name])})):
        structuredClone(list.filter(s=>s.seriesId===q.get('seriesId')));
      if(!shelf&&duplicate&&items[0])items[0].episodes[0].number=148;
      return send({items,shelf,canManage:true,ok:true});
    }
    if(path==='/api/offline/calendar')return send({ok:true,items:list});
    if(path==='/api/offline/checkseason'){
      checks.push(req.postDataJSON());
      return send({ok:true,state:'queued',releaseText:'已上线'});
    }
    if(path==='/api/offline/upcoming'){
      queries.push(q.get('seriesId'));
      return send({ok:true,items:list.find(s=>s.seriesId===q.get('seriesId'))?.upcoming||[]});
    }
    if(path==='/fixture')return route.fulfill({contentType:'text/html; charset=utf-8',body:'<!DOCTYPE html><meta charset="utf-8">'+
      '<meta name="viewport" content="width=device-width,initial-scale=1">'+
      ['style','offline','v2-design','v2-offline','a11y'].map(name=>'<link rel="stylesheet" href="/'+name+'.css">').join('')+
      '<main id="offlinePage"><input id="q" aria-label="合成日期筛选"><section class="of-calendar"></section></main>'+
      '<script src="/title-search.js"></script><script src="/season-calendar.js"></script>'});
    if(path.startsWith('/api/downloads/dl-synthetic/episodes/')){
      const range=/^bytes=(\d+)-(\d*)$/.exec(req.headers().range||'');
      const start=Number(range?.[1]||0),end=Math.min(Number(range?.[2]||video.length-1),video.length-1);
      return route.fulfill({status:range?206:200,contentType:'video/mp4',body:video.subarray(start,end+1),
        headers:{'Accept-Ranges':'bytes',...(range&&{'Content-Range':'bytes '+start+'-'+end+'/'+video.length})}});
    }
    if(path.startsWith('/api/'))return send({items:[],classes:[],ok:true});
    if(path==='/offline.js')return route.fulfill({contentType:'text/javascript',
      body:readFileSync(join(web,'offline.js'),'utf8')+
      '\n{const create=window.createOffline;window.createOffline=d=>window.controller=create(d);}'});
    const file=join(web,path==='/'?'index.html':path.slice(1));
    return existsSync(file)?route.fulfill({path:file}):route.abort();
  });
  const root=page.locator('#offlinePage'),rows=root.locator('.of-agenda-row');
  const exact=name=>root.getByRole('button',{name,exact:true});
  const filter=name=>root.locator('.of-calendar-filters').getByRole('button',{name,exact:true});
  const capture=async label=>{
    if(shots)await page.screenshot({path:join(shots,'m4-calendar-'+tag+'-'+width+'-'+label+'.png'),animations:'disabled'});
  };
  // 旧日程组件仍承担日期精度校验，不再是本地观看的入口。这里只隔离检查日期与筛选。
  // 正式网页的追剧入口及月历由 follow-calendar-ui 和 a11y-ui 覆盖。
  await page.goto(origin+'/fixture');
  await page.evaluate(books=>{
    const group=document.querySelector('.of-calendar'),q=document.querySelector('#q'),state={filter:'all'};
    const el=(tag,cls,...children)=>{
      const e=document.createElement(tag);e.className=cls;e.append(...children.flat().filter(Boolean));return e;
    };
    const button=(content,on,cls,label)=>{
      const b=el('button',cls,content);b.onclick=on;if(label)b.setAttribute('aria-label',label);return b;
    };
    const open=(book,item)=>{window.selected={id:book.id,season:item.season};};
    const redraw=()=>SeasonCalendar.render(group,{books,query:q.value,state,open,el,button,icon:()=>el('i','icon'),redraw});
    q.oninput=redraw;redraw();
  },list.slice(0,2).map(s=>({title:s.title,id:s.seriesId,upcoming:s.upcoming.filter(u=>!u.adult)})));
  await rows.first().waitFor();
  assert.equal(await rows.count(),24);
  assert.equal(await root.locator('.of-month').isVisible(),width>=900);
  await capture('all');
  const fit=async()=>assert.deepEqual(await page.evaluate(()=>[
    document.documentElement.scrollWidth>innerWidth,
    ...[...document.querySelectorAll('.of-calendar button')].filter(btn=>{
      const rect=btn.getBoundingClientRect();
      return rect.width>0&&(rect.width<43.9||rect.height<43.9||btn.scrollWidth>btn.clientWidth+1);
    }).map(btn=>btn.getAttribute('aria-label')||btn.textContent)]),[false]);
  await fit();
  for(const [name,n] of [['今天',1],['未来 7 天',7],['未来 30 天',17],['仅月份',4],['未公布',2],['已延期',1],['待复核',1],['全部',24]]){
    await filter(name).click();
    assert.equal(await rows.count(),n,name);
    if(name==='已延期'){
      assert.match(await rows.first().innerText(),/预计2026年12月22日上线 → 预计2027年1月3日上线/);
      await rows.first().click();
      assert.deepEqual(await page.evaluate(()=>window.selected),{id:id(1),season:4});
    }
  }
  if(width>=900){
    await exact('下个月').click();
    await root.getByRole('heading',{name:'2027年2月'}).waitFor();
    await exact('上个月').click();
    await root.locator('.of-month [data-day="2027-01-03"]').click();
    assert.equal(await rows.count(),1);
    await rows.first().click();
    assert.deepEqual(await page.evaluate(()=>window.selected),{id:id(1),season:4});
    assert.equal(await rows.count(),1);
    assert.equal(await root.locator('.of-month [data-day="2027-01-03"]').getAttribute('aria-pressed'),'true');
    await exact('全部日期').click();
    assert.equal(await filter('全部').evaluate(btn=>document.activeElement===btn),true);
  }
  assert.equal(queries.length+writes.length,0);
  await page.locator('#q').fill('春风');
  assert.equal(await rows.count(),18);
  await filter('未来 30 天').click();
  assert.equal(await rows.count(),17);
  const chosen=rows.nth(10);
  await chosen.evaluate(button=>button.scrollIntoView({block:'center'}));
  await chosen.click();
  assert.deepEqual(await page.evaluate(()=>window.selected),{id:id(1),season:13});
  assert.equal(writes.length,0);
  await page.locator('#q').fill('');
  await filter('全部').click();
  await rows.filter({hasText:'上次记录'}).first().waitFor();
  assert.equal(await rows.count(),24);
  assert.equal(queries.length+writes.length,0);
  if(width===360||width===1440){
    await page.addStyleTag({content:'#offlinePage .of-calendar * {font-size: 200% !important} #offlinePage .of-calendar * * {font-size: inherit !important}'});
    await fit();
    await capture('zoom');
  }
  // 回到真实静态页面，确认没有旧入口，详情定位、返回和手动检查仍可用。
  await page.goto(origin+'/#offline');
  await root.locator('.of-grid article').first().waitFor();
  const facts=await root.locator('.of-facts').allTextContents();
  assert.equal(facts.length,2);
  assert.equal(await root.locator('.of-calendar-toggle,.of-agenda-row').count(),0);
  assert.equal(await exact('新季日历').count(),0);
  assert.doesNotMatch(await root.innerText(),/隐藏剧名|第 32 季/);
  const open=target=>page.evaluate(target=>controller.open(target),{source,seriesId:id(1),...target});
  await open({upcoming:4});
  await root.locator('.of-upcoming[data-season="4"]').waitFor();
  assert.doesNotMatch(await root.innerText(),/隐藏剧名|第 32 季/);
  assert.match(await root.innerText(),/已核实.*只提醒.*排期复查.*01:05/);
  await exact('返回本地观看').click();
  await root.locator('.of-grid article').first().waitFor();
  assert.deepEqual(await root.locator('.of-facts').allTextContents(),facts);
  await open({number:148});
  await page.waitForFunction(()=>document.activeElement.closest('.of-episodes')&&document.activeElement.textContent==='148');
  assert.equal(await root.getByLabel('跳转到集号').inputValue(),'100');
  assert.equal(await page.locator('#player').isVisible(),false);
  assert.equal(writes.length,0);
  await open({number:1});
  await page.getByText('记录已变化',{exact:true}).first().waitFor();
  assert.equal(await root.locator('.of-episodes').count(),0);
  duplicate=true;
  await open({number:148});
  assert.equal(await root.locator('.of-episodes').count(),0);
  duplicate=false;
  await open({upcoming:13});
  await page.waitForFunction(()=>document.activeElement.dataset.season==='13');
  assert.match(page.url(),/upcoming=13/);
  assert.equal(queries.length+writes.length,0);
  assert.ok(reads.length>=5);
  const target=root.locator('.of-upcoming[data-season="13"]');
  await target.click();
  await target.getByText('已加入下载',{exact:true}).waitFor();
  assert.deepEqual(checks,[{source,seriesId:id(1),season:13,adult:false}]);
  assert.deepEqual(writes,['/api/offline/checkseason']);
  await root.locator('.of-episodes button').first().click();
  await page.waitForFunction(()=>{const v=document.querySelector('video#video');return !v.paused&&v.currentTime>0.15;});
  assert.deepEqual(errors,[]);
  assert.deepEqual(external,[]);
  await page.close();
  console.log(tag,width,'独立排期组件日期核验通过。本地观看无旧入口，详情返回、补集定位、手动检查与本地播放通过');
}
try{
  for(const [width,height] of [[360,800],[390,844],[768,1024],[1024,768],[1440,900]])await run(width,height);
}finally{await browser.close();}
