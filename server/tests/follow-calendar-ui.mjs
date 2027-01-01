// node server/tests/follow-calendar-ui.mjs [--webkit]。应用实际入口，拦截全部网络，仅使用合成排期。
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {chromium,webkit} from 'playwright-core';
const base='http://localhost:18991',web=fileURLToPath(new URL('../../web/',import.meta.url));
const engine=process.argv.includes('--webkit')?webkit:chromium;
const browser=await engine.launch(engine===webkit?{}:{channel:'chrome'});
async function check(width,height){
  const phone=width<600,compact=width<=748;
  const page=await browser.newPage({viewport:{width,height},isMobile:phone,hasTouch:phone,
    serviceWorkers:'block',timezoneId:'America/Los_Angeles',colorScheme:width===768?'dark':'light'});
  const errors=[],requests=[];
  page.setDefaultTimeout(5000);
  page.on('pageerror',e=>errors.push(e.message));
  const parent={source:'hongguo',id:'101',title:'青山有归期',at:1798592400000,epCount:28};
  const follow=[parent,{...parent,id:'102',title:'长街未晚'}];
  const seasons=[{source:'hongguo',fromId:'101',id:'201',season:2,title:'青山有归期·第二季',queued:true}];
  const local={source:'hongguo',id:'7700000000000000123',title:'春日来信',local:true,localSchedule:true,localSeason:1,otherSeason:'previous',
    kind:'expected',date:'2026-12-12',releaseText:'预计2026年12月12日上线',season:2};
  const upcoming=[{source:local.source,season:2,releaseText:local.releaseText,available:false}];
  const episode={id:'testclip',status:'ready',index:0,number:1,file:'test.mp4',bytes:4000};
  const offline={source:local.source,seriesId:local.id,title:local.title,seriesName:local.title,season:1,ready:1,
    groupId:'demo',total:1,bytes:4000,cover:'',upcoming,episodes:[episode]};
  const items=[
    {...parent,kind:'undated',subscribed:true,followed:true,season:1},
    {...parent,epCount:undefined,subscribed:true,followed:true,kind:'released',date:'2026-12-31',
      dateBasis:'firstPlayable',scheduledText:'预计12月31日上线',season:2,targetId:'201'},
    {...follow[1],kind:'detected',date:'2026-12-31',prevCount:24,added:4,followed:true},
    {source:'hema',id:'302',title:'昨日的信',kind:'expected',date:'2026-12-31',season:3,subscribed:true},
    {source:'hema',id:'303',title:'海风吹过一座很远很远的城'.repeat(3),kind:'expected',releaseText:'预计2027年1月6日上线',change:'delayed',previousText:'预计2027年1月5日上线',shiftDays:1,subscribed:true},
    {source:'hema',id:'303',title:'近期排期',season:4,kind:'expected',date:'2027-01-20',
      releaseText:'预计1月20日上线',yearUnspecified:true,change:'earlier',previousText:'预计1月22日上线',shiftDays:-2,subscribed:true},
    {source:'hema',id:'304',title:'月份排期',kind:'expected',releaseText:'预计2027年1月上线',
      change:'earlier',previousText:'预计2027年2月上线',subscribed:true},
    {source:'hema',id:'305',title:'年份待定',kind:'expected',releaseText:'预计1月3日上线',subscribed:true},
    {source:'hema',id:'306',title:'未知日期',kind:'undated',date:'2026-12-30',at:Date.now(),subscribed:true},
    ...[2025,2026].map(y=>({source:'hema',id:'303',title:'往年排期',kind:'expected',season:y-2024,
      releaseText:'预计'+y+'年1月6日上线',subscribed:true})),
    {source:'hema',id:'306',title:'未公布排期',kind:'expected',season:2,releaseText:'上线时间未公布',subscribed:true},
    {source:'hema',id:'303',title:'上线待核',kind:'released',stale:true,season:7,subscribed:true},
    {source:'hema',id:'307',title:'异常日期',kind:'released',date:'2026-02-30',subscribed:true},
    {source:'huangtao',id:'308',title:'受限样本',kind:'released',date:'2026-12-31',adult:true},
    {source:'huangtao',id:'308',title:'受限改期',kind:'expected',change:'earlier',previousText:'预计1月8日上线',
      releaseText:'预计1月7日上线',adult:true},
    local,
    ...[[2,'风经过的夏天'],[5,'小院人家'],[9,'剑指青云'],[12,'西窗旧友'],[18,'城南旧事'],
      [21,'光阴访客'],[25,'星野来信'],[25,'锦衣夜行'],[25,'山城食记'],[28,'古巷寻香']]
      .map(([d,title],i)=>({source:i%2?'hema':'hongguo',id:String(410+i),title,season:i%3+1,
        kind:i%3===1?'released':'detected',date:'2026-12-'+String(d).padStart(2,'0'),
        added:i%3===1?undefined:i+1,epCount:10+i,subscribed:true})),
  ];
  let fail=false,hold;
  try{
    await page.clock.setFixedTime(new Date('2026-12-30T18:30:00Z'));
    await page.addInitScript(()=>localStorage.setItem('hg_user_token','synthetic'));
    await page.route('**/*',async r=>{
      const q=r.request(),url=new URL(q.url()),p=url.pathname;
      if(url.origin!==base)return r.abort();
      if(p==='/health'||p.startsWith('/api/')){
        if(p.startsWith('/api/me/follows')||p==='/api/detail'||p==='/api/offline/checkseason')requests.push([q.method(),p,url.search]);
        if(p==='/api/me/follows/calendar'){
          if(hold)await hold;
          if(fail)return r.fulfill({status:403,json:{}});
        }
        if(p==='/api/me/follows/hongguo/102'&&q.method()==='DELETE')follow.splice(1,1);
        const json={
          '/health':{ok:true,managementEnabled:true,accounts:true,tokenRequired:false},
          '/api/sources':{active:'hongguo',sources:[{id:'hongguo',name:'红果短剧'},{id:'hema',name:'河马剧场'}]},
          '/api/home':{items:[],classes:[]},'/api/auth/me':{user:{username:'演练账号',id:2}},
          '/api/offline':url.searchParams.get('view')==='shelf'?
            {canManage:true,shelf:true,items:[{...offline,episodes:[[episode.id,episode.number]]}]}:
            {canManage:true,shelf:false,items:[offline]},
          '/api/offline/upcoming':{ok:true,items:upcoming},
          '/api/offline/calendar':{ok:true,items:[{source:local.source,seriesId:local.id,groupId:offline.groupId,upcoming}]},
          '/api/me/follows':{items:follow,seasons},'/api/me/follows/updates':{follows:follow,seasons,updates:[]},
          '/api/me/follows/calendar':{items:items.filter(it=>it.id!=='102'||follow.length===2)},
          '/api/detail':{...parent,id:'201',episodes:[],lines:[]},
        }[p]||{};
        return r.fulfill({json});
      }
      const file=web+(p==='/'?'index.html':p.slice(1));
      return existsSync(file)?r.fulfill({path:file}):r.abort();
    });
    const initial=page.waitForResponse(r=>r.url().endsWith('/api/me/follows/updates'));
    await page.goto(base+'/?debug=1');await initial;
    await page.waitForFunction(()=>window.__hg?.state.user?.id===2);
    const list=page.locator('#followList'),modal=page.locator('#followModal');
    const open=async()=>{
      if(await page.locator('#btnMobileMenu').isVisible()){
        await page.locator('#btnMobileMenu').click();
        await page.locator('#mobileProfile [data-profile-action=btnFollows]').click();
      }else {
        await page.locator('#btnMenuHistory').click();
        await page.locator('#btnFollows').click();
      }
    };
    const click=async label=>list.getByRole('button',{name:label,exact:true}).click();
    const fit=async()=>assert.deepEqual(await modal.evaluate(m=>{
      const box=m.querySelector('.modal-box'),r=box.getBoundingClientRect();
      return [r.left>=-1&&r.right<=innerWidth+1,r.top>=-1&&r.bottom<=innerHeight+1,
        ...[box,...m.querySelectorAll('#followList,.fc-month,.fc-grid,.fc-agenda,.fc-tabs,.fc-list,.fc-entry')].filter(n=>n.scrollWidth>n.clientWidth+1).map(n=>n.className)];
    }),[true,true]);
    const date=day=>list.locator('[data-day="'+day+'"]');
    const shot=async name=>{
      const root=process.env.CALENDAR_FOLLOW_SHOTS;
      if(root)await page.screenshot({path:root+'/final-calendar-'+engine.name()+'-'+width+'-'+name+'.png',animations:'disabled'});
    };
    requests.length=0;
    await open();await date('2026-12-31').waitFor();
    assert.equal(await list.locator('[aria-current=date]').getAttribute('data-day'),'2026-12-31');
    assert.equal(await date('2026-12-12').locator('.fc-count').innerText(),'2项');
    assert.equal(await date('2026-12-31').locator('.fc-count').innerText(),'3项');
    assert.equal(await date('2026-12-31').getAttribute('aria-label'),'2026年12月31日，已上线 1 条，发现更新 1 条，预计上线 1 条');
    assert.equal(await date('2026-12-30').locator('.fc-count').count(),0);
    assert.equal(await list.locator('.fc-tab').first().innerText().then(s=>s.replace(/\s/g,'')),'本月更新14');
    const tabs=list.locator('.fc-tab'),all=tabs.filter({hasText:'全部'}),scope=list.getByRole('combobox',{name:'筛选排期'});
    const catalog=async()=>compact?scope.selectOption('all'):all.click();
    const listing=list.locator('.fc-range').filter({hasText:'追剧清单'});
    assert.deepEqual(await tabs.evaluateAll(tabs=>tabs.map(t=>t.firstChild.textContent)),
      compact?['本月更新','日期待定','日期变动']:['本月更新','日期待定','日期变动','全部']);
    assert.equal(await scope.locator('option[value=all]').count(),compact?1:0);
    assert(await list.locator('.fc-tabs').evaluate(bar=>[...bar.children].every((item,i,all)=>
      item.offsetWidth>=44&&item.offsetHeight>=44&&Math.abs(item.getBoundingClientRect().top-all[0].getBoundingClientRect().top)<4&&
      (!i||all[i-1].getBoundingClientRect().right<=item.getBoundingClientRect().left))));
    if(compact)assert(await tabs.evaluateAll(items=>items.every(item=>getComputedStyle(item).flexDirection==='row')));
    await fit();await shot('month');
    for(const [value,n]of [['week',1],['month',2],['delayed',1],['monthOnly',1],['unknown',1],['review',5]]){
      await scope.selectOption(value);
      assert.equal(await list.locator('.fc-entry').count(),n,value);
      if(value==='unknown')assert.match(await list.innerText(),/未公布排期/);
      if(value==='delayed'){
        assert.match(await list.innerText(),/预计2027年1月6日上线/);
        assert.doesNotMatch(await list.innerText(),/1月5日|原定|→/);
      }
      if(value==='review'){
        assert.match(await list.innerText(),/年份待定/);
        const retry=list.getByRole('button',{name:'打开《上线待核》'});
        assert.match(await retry.evaluate(e=>document.getElementById(e.getAttribute('aria-describedby')).innerText),/第 7 季/);
        assert.doesNotMatch(await list.innerText(),/异常日期/);
        await list.evaluate(el=>{el.scrollTop=el.scrollHeight;});
        for(const y of [2025,2026])assert.equal(await list.getByRole('button',{name:'只看'+y+'年1月6日'}).count(),1);
      }
      if(value==='month')await shot('range');
      await fit();
    }
    await scope.selectOption('week');
    assert(await list.evaluate(r=>r.querySelector('.fc-range').getBoundingClientRect().top>=
      r.querySelector('.fc-tabs').getBoundingClientRect().bottom-1));
    await click('只看2027年1月6日');
    assert.equal(await date('2027-01-06').getAttribute('aria-pressed'),'true');
    await click('上个月');
    await click('只看12月12日');
    assert.equal(await list.locator('.fc-entry').count(),2);
    assert.equal(await list.locator('.fc-local').count(),1);
    assert.match(await list.locator('.fc-local').innerText(),/前季可看/);
    await fit();await shot('local');
    await click('查看本月');
    await date('2026-12-31').click();
    assert.equal(await list.locator('.fc-entry').count(),3);
    const one=list.locator('.fc-entry').filter({hasText:parent.title});
    assert.equal(await one.locator('.fc-released').innerText(),'已上线');
    const scheduled=one.locator('.fc-scheduled');
    assert.equal(await scheduled.textContent(),'预计12月31日上线 · 已上线');
    assert(await scheduled.evaluate(el=>{
      const dot=el.querySelector('.fc-dot'),badge=el.querySelector('.fc-released');
      return getComputedStyle(dot).backgroundColor===getComputedStyle(badge).color&&
        getComputedStyle(el).color!==getComputedStyle(badge).color&&
        el.offsetHeight<=parseFloat(getComputedStyle(el).lineHeight)+1&&el.scrollWidth<=el.clientWidth+1;
    }));
    assert.doesNotMatch(await list.innerText(),/首次发现可播|非官方首播时间/);
    assert.equal(await list.locator('.fc-entry .fc-detected').innerText(),'发现更新');
    assert.equal(await list.locator('.fc-scheduled').count(),1);
    assert.match(await one.innerText(),/已加入下载队列/);
    assert.doesNotMatch(await one.innerText(),/28 集/);
    assert.match(await list.innerText(),/新增 4 集/);
    assert.doesNotMatch(await list.innerHTML(),/受限样本|huangtao/);
    await fit();
    await shot('today');
    await date('2026-12-30').click();
    assert.equal(await list.locator('.fc-entry').count(),0);
    await click('下个月');
    const precision=list.getByText('未标年份的月日仅匹配未来 30 天',{exact:true});
    assert.equal(await precision.count(),1);
    await date('2027-01-20').click();
    assert.equal(await precision.count(),1);
    await list.getByText('预计1月20日上线',{exact:true}).waitFor();
    assert.doesNotMatch(await list.innerText(),/1月22日|原定|→/);
    await date('2027-01-06').click();
    await list.getByText('预计2027年1月6日上线',{exact:true}).waitFor();
    assert.doesNotMatch(await list.innerText(),/1月5日|原定|→/);
    assert.equal(await precision.count(),0);
    assert.equal(await list.locator('.fc-entry').count(),1);await fit();
    await date('2027-01-03').click();assert.equal(await list.locator('.fc-entry').count(),0);
    await click('上个月');await click('今天');
    assert.equal(await date('2026-12-31').getAttribute('aria-pressed'),'true');
    await click('查看本月');
    await list.locator('.fc-tab').filter({hasText:'日期待定'}).click();
    for(const title of ['月份排期','年份待定','异常日期'])await list.getByText(title,{exact:true}).waitFor();
    assert.equal(await list.locator('.fc-entry').count(),5);
    await click('日期变动 3');
    const shifts=list.locator('.fc-entry .fc-move');
    assert.equal(await shifts.count(),3);
    assert.deepEqual(await shifts.locator('b').allTextContents(),['延后 1 天','提前 2 天','提前']);
    assert.deepEqual(await shifts.locator('.fc-dates').allTextContents(),
      ['2027年1月5日 → 2027年1月6日','1月22日 → 1月20日','2027年2月 → 2027年1月']);
    assert.doesNotMatch(await list.innerText(),/受限改期|异常日期|日期待定的提醒/);
    assert.equal(await scope.inputValue(),'');
    await fit();await shot('changes');
    await catalog();
    await list.getByText('未知日期',{exact:true}).waitFor();
    assert.equal(await list.locator('.fc-remove').count(),2);
    assert.equal(await list.locator('.fc-entry').count(),19);await fit();
    assert.equal(await list.locator('.fc-local').count(),1);
    assert.match(await list.locator('.fc-local').innerText(),/本地观看/);
    assert.match(await list.locator('.fc-entry').filter({hasText:'春日来信'}).innerText(),/第 1 季/);
    if(compact){
      assert.match(await listing.innerText(),/追剧清单 · 19 项/);
      assert.equal(await list.locator('.fc-tab[aria-pressed=true]').count(),0);
      await fit();await shot('catalog');
      await click('清除筛选');
      assert.equal(await scope.inputValue(),'');
      assert.equal(await tabs.first().getAttribute('aria-pressed'),'true');
      assert.equal(await list.locator('.fc-remove').count(),0);
    }
    if(width===1024){
      await all.focus();
      await page.setViewportSize({width:390,height:844});
      await listing.waitFor();
      assert.equal(await all.count(),0);
      assert.equal(await scope.inputValue(),'all');
      assert(await scope.evaluate(el=>document.activeElement===el&&el.parentElement.classList.contains('fc-active')));
      await fit();
      await page.setViewportSize({width:749,height:900});
      await all.waitFor();
      assert.equal(await all.getAttribute('aria-pressed'),'true');
      assert(await all.evaluate(el=>document.activeElement===el));
      assert.equal(await listing.count(),0);
      assert.equal(await scope.inputValue(),'');
      await fit();
      await click('日期变动 3');
      await all.focus();
      await page.setViewportSize({width:748,height:900});
      await all.waitFor({state:'detached'});
      assert(await tabs.last().evaluate(el=>el===document.activeElement&&el.getAttribute('aria-pressed')==='true'));
      assert.equal(await shifts.count(),3);
      await fit();
      await page.setViewportSize({width,height});
      await all.waitFor();
      assert.equal(await all.getAttribute('aria-pressed'),'false');
      assert.equal(await scope.locator('option[value=all]').count(),0);
    }
    assert.equal(requests.filter(([,p])=>p.endsWith('/calendar')).length,1);
    assert.ok(requests.every(([method,p])=>method==='GET'&&!p.endsWith('/updates')),JSON.stringify(requests));
    assert.match(requests.find(([,p])=>p.endsWith('/calendar'))[2],/adult=0/);
    await date('2026-12-12').click();
    await click('前季可看《春日来信》');
    await modal.waitFor({state:'hidden'});
    await page.locator('#offlinePage .of-upcoming[data-season="2"]').waitFor();
    await page.locator('#offlinePage .of-release-summary').waitFor();
    assert.equal(requests.filter(([,p])=>p==='/api/detail'||p==='/api/offline/checkseason').length,0);
    await open();await catalog();
    await click('取消追更《长街未晚》');
    await page.waitForFunction(()=>document.querySelectorAll('#followList .fc-remove').length===1);
    assert.deepEqual(requests.filter(([m])=>m==='DELETE'),[['DELETE','/api/me/follows/hongguo/102','']]);
    await click('今天');await list.locator('.fc-open').filter({hasText:parent.title}).click();
    await modal.waitFor({state:'hidden'});
    await page.waitForFunction(()=>window.__hg.state.mode==='detail');
    assert.ok(requests.some(([,path,qs])=>path==='/api/detail'&&qs.includes('201')));
    seasons.length=0;
    await page.goto(base+'/?debug=1');await page.waitForFunction(()=>window.__hg?.state.user?.id===2);
    // 同一新季来自追剧和订阅仍只占一个红点，原季增集和预告保留各自颜色。
    const launch={...parent,targetId:offline.seriesId,kind:'released',dateBasis:'firstPlayable',
      date:'2026-12-28',season:2,epCount:undefined,title:offline.title,local:true};
    items.splice(0,items.length,launch,{...launch,subscribed:true},
      ...[1,2,3].map(i=>({...parent,id:'72'+i,kind:'detected',date:'2026-12-27',added:i})),
      ...[28,29,30,31].map(d=>({...parent,id:'73'+d,kind:'expected',date:'2026-12-'+d})));
    await open();await date('2026-12-28').waitFor();
    assert.deepEqual(await list.locator('.fc-legend b').allTextContents(),['1','3','4']);
    assert.equal(await date('2026-12-27').locator('.fc-detected').count(),1);
    assert.equal(await date('2026-12-27').locator('.fc-released').count(),0);
    assert.equal(await date('2026-12-28').locator('.fc-released').count(),1);
    assert.equal(await date('2026-12-28').locator('.fc-detected').count(),0);
    assert.equal(await date('2026-12-28').locator('.fc-expected').count(),1);
    await date('2026-12-28').click();
    assert.equal(await list.locator('.fc-entry').count(),2);
    // 没有已核实预约时，不用发现日期推算排期。
    const released=list.locator('.fc-entry').filter({hasText:offline.title});
    assert.equal(await released.locator('.fc-status').innerText(),'已上线');
    assert.equal(await released.locator('.fc-released .fc-dot').count(),1);
    await fit();await shot('first-playable');
    const details=requests.filter(([,path])=>path==='/api/detail').length;
    await click('本地观看《'+offline.title+'》');
    await modal.waitFor({state:'hidden'});
    await page.locator('#offlinePage .of-upcoming[data-season="2"]').waitFor();
    assert.equal(requests.filter(([,path])=>path==='/api/detail').length,details);
    // 三位数计数与未标年份的跨年改期。改期不再写一遍原日期，也不能多算一季。
    const shift={source:'hongguo',id:'812',title:'山海归途',subscribed:true,season:4,kind:'expected',
      previousText:'预计12月27日上线',releaseText:'预计1月2日上线',yearUnspecified:true,
      date:'2027-01-02',change:'delayed',shiftDays:6};
    items.splice(0,items.length,shift,{...shift},
      {...shift,id:'813',title:'风起长安',season:2,previousText:'预计1月10日上线',releaseText:'预计1月7日上线',
        date:'2027-01-07',change:'earlier',shiftDays:-3},
      ...Array.from({length:267},(_,i)=>({source:'hongguo',id:String(10000+i),title:'日历样片',kind:'undated'})));
    await open();
    if(compact)assert.equal(await list.getByRole('button',{name:'日期变动 2'}).getAttribute('aria-pressed'),'true');
    await click('日期变动 2');
    if(compact)assert.equal(await all.count(),0);
    else assert.equal(await all.getAttribute('aria-label'),'全部 270');
    assert.equal(await list.locator('.fc-entry').count(),2);
    assert.equal(await shifts.first().innerText().then(s=>s.replace(/\s/g,'')),'延后6天12月27日→1月2日');
    assert.equal(await date('2026-12-27').locator('.fc-count').count(),0);
    await fit();await shot('cross-year');
    await page.locator('#btnFollowClose').click();
    items.splice(0,items.length,{...shift,stale:true});
    await open();await click('日期变动 0');
    await list.getByText('暂无预计上线日期变动',{exact:true}).waitFor();
    await page.locator('#btnFollowClose').click();
    items.splice(0,items.length,{...parent,kind:'undated'});
    await open();await list.getByText(parent.title,{exact:true}).waitFor();
    if(compact){
      assert.equal(await scope.inputValue(),'all');
      assert.match(await listing.innerText(),/追剧清单 · 1 项/);
      await scope.selectOption('');
      await list.getByText('这个月还没有更新记录',{exact:true}).waitFor();
    }else assert.equal(await all.getAttribute('aria-pressed'),'true');
    await page.locator('#btnFollowClose').click();
    fail=true;await open();
    await list.locator('.fc-notice').waitFor();await catalog();
    await list.getByText(parent.title,{exact:true}).waitFor();await page.locator('#btnFollowClose').click();
    fail=false;
    let resume;hold=new Promise(r=>{resume=r;});
    const pending=page.waitForRequest(r=>r.url().includes('/follows/calendar'));
    await open();await pending;await page.locator('#btnFollowClose').click();
    const complete=page.waitForResponse(r=>r.url().includes('/follows/calendar'));resume();await complete;
    await page.waitForTimeout(40);
    assert.equal(await list.textContent(),'');
    assert.deepEqual(errors,[]);
    console.log('PASS',engine.name(),width,height,'追剧入口、北京时间、跨年、选日、待定、日期变动、窄屏清单与切屏、授权、只读、详情与移除、迟到响应');
  }finally{await page.close();}
}
try{for(const size of [[390,844],[320,568],[768,1024],[1024,768],[1440,940],[844,390]])await check(...size);}
finally{await browser.close();}
