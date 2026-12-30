// node server/tests/premiere-calendar-ui.mjs [--webkit]。本机静态网页和内存日历，拦截所有外部请求。
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {existsSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {chromium,webkit} from 'playwright-core';
import {subscriptionSchema} from '../subscriptions.mjs';
import {createFollowCalendar} from '../follow-calendar.mjs';

const web=fileURLToPath(new URL('../../web/',import.meta.url)),origin='http://localhost:18961';
const now=Date.parse('2026-12-30T00:10:00+08:00');
const source='hongguo',id='7704627482745375806',title='魂武大陆，我的老婆是女帝';
const first={source,id,title,enabled:true,playable:false,episodes:[],lines:[],
  premiere:{status:'upcoming',releaseText:'预计2026年12月31日上线',change:'earlier',previousText:'预计2027年1月2日上线',comparedAt:now}};
const unknown={...first,id:'7704627482745375801',title:'候选云海',premiere:{status:'upcoming'}};
const subs=[first,unknown];
const db=new DatabaseSync(':memory:');
db.exec('CREATE TABLE users(id INTEGER PRIMARY KEY);CREATE TABLE follows(user_id INTEGER,source TEXT,vod_id TEXT,created_at INTEGER);'+subscriptionSchema);
const calendar=createFollowCalendar({db,now:()=>now}).list({uid:2,subscriptionUid:2,follows:[],subscriptions:subs,
  local:[],permit:s=>s===source,rated:r=>r,adult:false});
db.close();
const inbox={scope:'u2',items:[{id:1,kind:'premiere',title,subtitle:'已预约新剧首播',level:'info',at:now,read:false},
  {id:2,kind:'premiere',title:unknown.title,subtitle:'请到心愿单确认',level:'info',at:now,read:false}],
  prefs:{muted:[],quiet:{enabled:false,start:'22:00',end:'08:00'}}};
const engine=process.argv.includes('--webkit')?webkit:chromium;
const browser=await engine.launch(engine===webkit?{}:{channel:'chrome'});
try{
  for(const width of [360,768,1366]){
    const page=await browser.newPage({viewport:{width,height:840},serviceWorkers:'block',timezoneId:'America/Los_Angeles',
      isMobile:width===360,hasTouch:width<=768});
    const errors=[],details=[];
    page.on('pageerror',e=>errors.push(e.message));
    page.setDefaultTimeout(5000);
    await page.clock.setFixedTime(new Date(now));
    await page.addInitScript(()=>localStorage.setItem('hg_user_token','test-user'));
    await page.route('**/*',route=>{
      const req=route.request(),url=new URL(req.url()),path=url.pathname;
      if(url.origin!==origin)return route.abort();
      if(path==='/api/detail')details.push([url.searchParams.get('source'),url.searchParams.get('id')]);
      if(path==='/api/inbox/action')return route.fulfill({json:{ok:true,target:req.postDataJSON().id===2?
        {kind:'subscriptions',wishes:true}:{kind:'detail',source,id}}});
      if(path==='/health'||path.startsWith('/api/'))return route.fulfill({json:{
        '/health':{ok:true,managementEnabled:true,accounts:true,tokenRequired:false},
        '/api/sources':{active:source,sources:[{id:source,name:'红果短剧'}]},
        '/api/home':{items:[],classes:[]},'/api/auth/me':{user:{username:'测试账号',id:2}},
        '/api/me/follows':{items:[],seasons:[]},'/api/me/follows/updates':{follows:[],seasons:[],updates:[]},
        '/api/me/follows/calendar':calendar,'/api/detail':first,'/api/inbox':inbox,
        '/api/subscriptions':{items:subs,writable:true,wishes:[{key:'wish',title:unknown.title,enabled:true,candidates:[unknown]}]},
      }[path]||{}});
      const file=web+(path==='/'?'index.html':path.slice(1));
      return existsSync(file)?route.fulfill({path:file}):route.abort();
    });
    const load=async button=>{
      await page.goto(origin+'/?debug=1');
      await page.waitForFunction(()=>window.__hg?.state.user?.id===2);
      if(await page.locator('#btnMobileMenu').isVisible()){
        await page.click('#btnMobileMenu');await page.click('#mobileProfile [data-profile-action='+button+']');
      }else{
        await page.click(button==='btnFollows'?'#btnMenuHistory':'#btnMenuAccount');await page.click('#'+button);
      }
    };
    await load('btnFollows');
    const list=page.locator('#followList');
    const tab=text=>list.locator('.fc-tab').filter({hasText:text}).click();
    const entry=list.locator('.fc-entry');
    await entry.waitFor();
    assert.match(await entry.textContent(),/新剧首播.*已预约/);
    assert.match(await entry.textContent(),/魂武大陆/);
    await tab('日期待定');assert.match(await entry.textContent(),/候选云海.*日期待定/);
    await tab('日期变动');assert.match(await entry.textContent(),/提前 2 天/);
    if(width===360)await list.locator('.fc-select').selectOption('all');
    else await tab('全部');
    assert.equal(await entry.count(),2);
    assert.equal(await entry.filter({hasText:'已预约'}).count(),2);
    assert(await list.evaluate(el=>[el,...el.querySelectorAll('.fc-entry,.fc-tabs')].every(n=>n.scrollWidth<=n.clientWidth+1)));
    await list.getByRole('button',{name:'查看预约《'+title+'》'}).click();
    await page.waitForSelector('#dSubscribe');assert.deepEqual(details.pop(),[source,id]);
    await load('btnInbox');
    await page.selectOption('#inboxKind','premiere');
    const buttons=page.locator('#inboxList .inbox-open');
    assert.equal(await buttons.count(),2);
    await buttons.filter({hasText:unknown.title}).click();
    await page.waitForSelector('#subWishInput');
    assert.deepEqual(errors,[]);
    await page.close();console.log(engine.name(),width,'日历、改期、预约详情、通知与心愿单通过');
  }
}finally{await browser.close();}
