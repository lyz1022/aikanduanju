// node server/tests/daily-featured-ui.mjs [--webkit]。只使用本机页面、内置海报与模拟账号。
import assert from 'node:assert/strict';
import {existsSync,mkdirSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {join} from 'node:path';
import {chromium,webkit} from 'playwright-core';

const web=fileURLToPath(new URL('../../web/',import.meta.url)),base='http://localhost:18985';
const engine=process.argv.includes('--webkit')?webkit:chromium;
const browser=await engine.launch(engine===webkit?{}:{channel:'chrome'});
const shots=process.env.DAILY_HERO_SHOTS;
if(shots)mkdirSync(shots,{recursive:true});
const rows=(source,batch,n=6)=>Array.from({length:n},(_,i)=>({
  source,id:batch+'-'+i,title:batch+' · '+['松间照月','寻梦千山','东篱下','孤岛奇遇','小院春风','暮色初晴'][i%6],
  tags:['奇幻','古装'],remarks:'全 80 集',cover:'/posters/'+(i%2?'city':'immortal')+'.webp',
  desc:'当南风再度吹过山谷，原本安静的村庄忽然迎来一位神秘旅人。'.repeat(4)
}));
const sources=[{id:'hongguo',name:'红果短剧'},{id:'huolong',name:'腾讯火龙漫剧'},{id:'huangguo',name:'黄果短剧'}];
function meta(batch,canShuffle=true,delay=86400000){
  const nextAt=Date.parse('2026-12-31T20:00:00Z');
  return {date:'2026-12-31',nextAt,serverTime:nextAt-delay,canShuffle,batch};
}
async function fixture(width,{adult=false,clock=false,legacy=false}={}){
  const mobile=width<680;
  const p=await browser.newPage({viewport:{width,height:890},isMobile:mobile,hasTouch:mobile,
    colorScheme:width===390?'dark':'light',serviceWorkers:'block'});
  p.setDefaultTimeout(5000);
  if(clock)await p.clock.install({time:new Date('2027-02-15T06:45:00Z')});
  const errors=[],homes=[],manual=[];
  p.on('pageerror',e=>errors.push(e.message));
  await p.addInitScript(enabled=>{
    localStorage.setItem('hg_user_token','demo');
    if(enabled)localStorage.setItem('hg_adult_enabled_v1','1');
  },adult);
  const responses={
    home:source=>({source,classes:[],items:rows(source,'剧场',12),featured:rows(source,'甲'),daily:meta('甲')}),
    shuffle:source=>({items:rows(source,'乙'),daily:meta('乙')})
  };
  await p.route('**/*',async route=>{
    const req=route.request(),{origin,pathname,searchParams:q}=new URL(req.url());
    if(origin!==base)return route.abort();
    const send=(json,status=200)=>route.fulfill({json,status});
    if(pathname==='/health')return send({ok:true,version:'2.4.0',familyEnabled:!legacy,accountsRequired:!legacy});
    if(pathname==='/api/auth/me')return send({user:{id:7,username:'演练账号'}});
    if(pathname==='/api/family/session')return send({enabled:true,role:'member',revision:1,limited:false,
      actions:['watch','personal','progress'],platforms:sources.map(s=>s.id)});
    if(pathname==='/api/sources')return send({active:'hongguo',sources});
    if(pathname==='/api/home'){
      homes.push(Object.fromEntries(q));
      const result=await responses.home(q.get('source'),homes.length);
      return result?send(result):send({error:'测试失败'},502);
    }
    if(pathname==='/api/for-you'){
      const body=req.postDataJSON();
      if(body.mode!=='featured')return send({items:[]});
      manual.push(body);
      const result=await responses.shuffle(body.source,manual.length);
      return result?send(result):send({error:'测试失败'},503);
    }
    if(pathname.startsWith('/api/'))return send({});
    const file=join(web,pathname==='/'?'index.html':pathname.slice(1));
    return existsSync(file)?route.fulfill({path:file}):route.abort();
  });
  const wait=async id=>p.waitForFunction(id=>window.__hg?.state.heroItem?.id===id,id);
  const refresh=p.locator('#hhRefresh'),hero=p.locator('#homeHero');
  const change=source=>p.locator('#sourceSelect').evaluate((el,v)=>{
    el.value=v;el.dispatchEvent(new Event('change',{bubbles:true}));
  },source);
  const close=async()=>{assert.deepEqual(errors,[]);await p.close();};
  return {p,manual,homes,refresh,hero,wait,responses,change,close,open:()=>p.goto(base+'/?debug=1')};
}

try{
  for(const width of [320,390,768,1366]){
    const {p,manual,homes,refresh,hero,wait,responses,close,open}=await fixture(width);
    const held=Promise.withResolvers();
    responses.shuffle=async source=>{
      await held.promise;
      return {items:[{...rows(source,'不可见')[0],adult:true},...rows('huangguo','外源'),...rows(source,'乙')],daily:meta('乙')};
    };
    await open();await wait('甲-0');
    assert.deepEqual(homes[0],{source:'hongguo',page:'1',daily:'1',adult:'0'});
    const icon=await refresh.boundingBox(),label=await p.locator('#hhKicker').boundingBox();
    assert(icon.width>=44&&icon.height>=44&&icon.x>=label.x+label.width-1);
    assert(Math.abs(icon.y+icon.height/2-label.y-label.height/2)<2);
    assert((await p.locator('#hhRefresh svg').evaluate(el=>el.getBBox().width))>0);
    assert(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
    const order=()=>p.locator('#grid>.card').evaluateAll(cards=>cards.map(c=>c.dataset.id));
    const original=await order(),prior=await hero.boundingBox();
    if(shots)await p.screenshot({path:join(shots,engine.name()+'-'+width+'.png')});
    const act=async()=>width<680?refresh.tap():refresh.click();
    await act();
    await refresh.evaluate(b=>{b.click();b.click();});
    await p.waitForFunction(()=>document.querySelector('#hhRefresh').getAttribute('aria-busy')==='true');
    held.resolve();await wait('乙-0');
    assert.deepEqual(manual,[{mode:'featured',source:'hongguo',batch:'甲',owner:'u7',adult:false}]);
    assert.equal((await p.locator('#hhStrip button').count()),6);
    assert.deepEqual(await order(),original);
    assert.equal((await hero.boundingBox()).height,prior.height);
    assert.equal(homes.length,1);
    await p.locator('#akShuffle').click();
    assert.notDeepEqual(await order(),original);
    assert.equal(manual.length,1);
    await wait('乙-0');
    responses.shuffle=()=>null;
    await act();
    await p.locator('#toast').filter({hasText:'精选更新失败'}).waitFor();
    assert.equal(manual.length,2);assert.equal(manual[1].batch,'乙');
    await wait('乙-0');
    responses.shuffle=source=>({items:rows(source,'丙'),daily:meta('丙',false)});
    await refresh.press('Enter');await wait('丙-0');
    assert.equal(await refresh.isVisible(),false);
    await close();
    console.log('PASS',engine.name(),width,'换批、点击去重、分级过滤、键盘、错误保留、独立剧场');
  }
  {
    const {p,open,close,wait,homes,responses}=await fixture(390,{clock:true});
    responses.home=(source,n)=>({items:rows(source,n===1?'剧场':'错误剧场',12),
      featured:rows(source,n===1?'甲':'乙'),daily:n===1?meta('甲',true,60000):meta('乙')});
    await open();await wait('甲-0');
    await p.locator('#hhMore').tap();
    await p.clock.fastForward(62000);assert.equal(homes.length,1);
    await p.locator('#hhMore').tap();await wait('乙-0');
    assert.equal(homes.length,2);
    assert.equal(await p.evaluate(()=>window.__hg.state.items[0].id),'剧场-0');
    await close();
    console.log('PASS',engine.name(),'按服务端时间跨日，展开简介时暂缓，收起后仅刷新精选');
  }
  {
    const {p,open,close,wait,homes,responses,refresh}=await fixture(390,{clock:true});
    responses.home=(source,n)=>n===1?{items:rows(source,'剧场'),featured:rows(source,'甲'),daily:meta('甲',true,25000)}:null;
    await open();await wait('甲-0');
    await p.clock.fastForward(26000);
    await p.waitForLoadState('networkidle');
    await p.clock.fastForward(90000);
    assert.equal(homes.length,3,'GET 失败只沿用现有网络重试，不立即循环重发');
    assert.equal(await refresh.getAttribute('aria-busy'),null);
    assert.equal(await p.evaluate(()=>window.__hg.state.heroPool[0].id),'甲-0');
    await close();
    console.log('PASS',engine.name(),'跨天网络异常保留可用卡片，限制自动重试');
  }
  {
    const {p,open,close,wait,responses,refresh}=await fixture(390,{legacy:true});
    const held=Promise.withResolvers(),requested=Promise.withResolvers();
    responses.shuffle=async source=>{requested.resolve();await held.promise;return {items:rows(source,'旧'),daily:meta('旧')};};
    await open();await wait('甲-0');await refresh.tap();await requested.promise;
    responses.home=source=>({items:rows(source,'访客')});
    await p.evaluate(()=>window.__hg.logout());await wait('访客-0');
    held.resolve();
    await p.waitForLoadState('networkidle');
    assert.equal(await refresh.isVisible(),false);
    assert.equal(await p.evaluate(()=>window.__hg.state.heroItem.id),'访客-0');
    await close();
    console.log('PASS',engine.name(),'原账号迟到响应不能覆盖访客片单，旧接口不显示换批');
  }
  {
    const {p,open,close,wait,manual,homes,responses,refresh,change}=await fixture(390,{adult:true});
    const held=Promise.withResolvers(),requested=Promise.withResolvers();
    responses.shuffle=async source=>{requested.resolve();await held.promise;return {items:rows(source,'旧'),daily:meta('旧')};};
    await open();await wait('甲-0');await refresh.tap();await requested.promise;
    responses.home=source=>({items:rows(source,'剧场'),featured:rows(source,'新'),daily:meta('新')});
    await change('huangguo');await wait('新-0');
    held.resolve();
    await p.waitForLoadState('networkidle');
    assert.equal(manual[0].adult,true);assert.equal(homes.at(-1).adult,'1');
    assert.equal(await p.evaluate(()=>window.__hg.state.heroItem.source),'huangguo');
    responses.home=source=>({items:rows(source,'剧场'),featured:[],daily:meta('空',false)});
    await change('hongguo');await p.locator('#grid>.card').first().waitFor();
    assert.equal(await p.locator('#homeHero').isVisible(),false);
    assert.equal(await p.evaluate(()=>window.__hg.state.heroPool.length),0);
    await close();
    console.log('PASS',engine.name(),'分级开关、切源旧响应、显式空精选');
  }
  {
    const {p,open,close,wait,homes,responses,refresh,change}=await fixture(390,{clock:true});
    await open();await wait('甲-0');
    const held=Promise.withResolvers();
    responses.home=async(source,n)=>{
      if(n===3)await held.promise;
      return {items:rows(source,'剧场',n===2?4:6),featured:rows(source,'火龙'),daily:meta('火龙'),verification:{pending:n===2}};
    };
    await change('huolong');await wait('火龙-0');
    await p.clock.fastForward(15500);await refresh.tap();await wait('乙-0');
    held.resolve();
    await p.waitForFunction(()=>window.__hg.state.items.length===6);
    assert.equal(homes.length,3);
    assert.equal(await p.evaluate(()=>window.__hg.state.heroItem.id),'乙-0');
    await close();
    console.log('PASS',engine.name(),'火龙增量核验不得覆盖手动换批');
  }
}finally{await browser.close();}
