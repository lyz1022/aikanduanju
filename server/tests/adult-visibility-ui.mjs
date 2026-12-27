// node server/tests/adult-visibility-ui.mjs。只使用模拟数据，禁止向外部发送请求。
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {chromium,webkit} from 'playwright-core';
import {createRecommend} from '../recommend.mjs';

const base='http://localhost:18949';
const web=fileURLToPath(new URL('../../web/',import.meta.url));
const sources=[
  {id:'hongguo',name:'红果短剧',builtin:true},
  {id:'huangtao',name:'受限平台',builtin:true},
  {id:'demo',name:'其他来源（18＋）',updateable:true}
];
const episodes=[{id:'ep-1',name:'第 1 集',number:1}];
const now=Date.now();
const titles=sources.map((s,i)=>({
  source:s.id,id:String(101+i),title:'青山'+['明月','样本甲','样本乙'][i],pos:30,dur:60,at:now-i,
  episodeId:episodes[0].id,epIdx:0,epName:episodes[0].name
}));
const tasks=titles.map((t,i)=>({
  ...t,id:'dl-demo-abc12'+i,seriesId:t.id,status:'done',createdAt:now,updatedAt:now,
  progress:{done:1,total:1,percent:100,failed:0},summary:true,
  episodes:[{status:'done',index:0,epId:episodes[0].id,file:'1.mp4'}]
}));
tasks.push({...tasks[1],id:'dl-recovered',source:'archive',archiveSource:'huangtao',title:'恢复样本'});
const restricted=/样本甲|样本乙|恢复样本|受限平台|其他来源（18＋）/;
async function check(browser,width) {
  const mobile=width===390;
  const rec=createRecommend({catalog:{recommend:async()=>({items:[]})}});
  let recCalls=0;
  const ctx=await browser.newContext({viewport:{width,height:844},isMobile:mobile,hasTouch:mobile,serviceWorkers:'block'});
  const errors=[],writes=[],searches=[],details=[];
  ctx.on('page',p=>{p.setDefaultTimeout(6500);p.on('pageerror',e=>errors.push(e.message));});
  await ctx.route('**/*',async route=>{
    const req=route.request();
    const {origin,pathname,searchParams}=new URL(req.url());
    if(origin!==base)return route.abort();
    if(pathname==='/api/cover'&&req.resourceType()==='image')return route.fulfill({path:web+'posters/city.webp'});
    if(pathname==='/health'||pathname.startsWith('/api/')){
      const source=searchParams.get('source');
      const row=titles.find(t=>t.source===source)||titles[0];
      // 这两条查询用 POST 携带偏好作用域或续播锚点。有 change 的推荐操作仍计入写入。
      if(!['GET','HEAD'].includes(req.method())){
        const body=req.method()==='POST'&&['/api/taste','/api/offline/shelf'].includes(pathname)?req.postDataJSON():null;
        const read=body&&(pathname==='/api/taste'
          ? Object.keys(body).every(k=>['adult','owner','guest','seeds'].includes(k))
          : Array.isArray(body.anchors)&&Object.keys(body).every(k=>['adult','anchors'].includes(k)));
        if(!read)writes.push([req.method(),pathname]);
      }
      if(pathname==='/api/search')searches.push(source);
      if(pathname==='/api/detail')details.push(source);
      const json={
        '/health':{ok:true,tokenRequired:false,managementEnabled:true,accounts:true},
        '/api/sources':{active:'huangtao',sources},
        '/api/home':{items:[row],classes:[]},
        '/api/recommend':pathname==='/api/recommend'?rec.observe({source:'hongguo',items:[titles[0],{...titles[1],source:'hongguo',...(recCalls++===0?{classificationTags:[{label:'18+'}]}:{})},{...titles[2],adult:true}],hasMore:false}):{},
        '/api/search':{source,items:[{...row,match:{kind:'main',score:900,ranges:[[0,2]]}}],hasMore:false},
        '/api/detail':{...row,episodes,lines:[{name:'样本',flag:'demo',episodes}]},
        '/api/downloads/local':{items:[],active:false},
        '/api/downloads':{tasks,revision:'same',dir:'/app/data/shorts'},
        '/api/subscriptions':{items:titles.map(t=>({...t,done:1,total:1,enabled:true,status:'done'})),writable:true},
        '/api/auth/me':{user:{id:2,username:'演示'}},
        '/api/me/prefs':{prefs:{rate:1}},
        '/api/me/history':{items:titles},
        '/api/me/favorites':{items:titles},
        '/api/me/follows':{items:titles},
        '/api/me/follows/calendar':{items:titles.map(t=>({...t,kind:'expected',date:'',followed:true}))},
        '/api/me/follows/updates':{follows:titles,updates:[],seasons:[]}
      }[pathname]||{};
      return route.fulfill({json});
    }
    const path=web+(pathname==='/'?'index.html':pathname.slice(1));
    return existsSync(path)?route.fulfill({path}):route.abort();
  });
  const p=await ctx.newPage();
  const tap=selector=>mobile?p.locator(selector).first().tap():p.locator(selector).first().click();
  const menu=async(which,btn)=>{
    const profile=mobile&&which==='Account';
    await tap(profile?'#btnMobileMenu':'#btnMenu'+which);
    await tap(profile?'#mobileProfile [data-profile-action='+btn.slice(1)+']':btn);
  };
  const home=async()=>{
    await p.goto(base+'/?debug=1');
    await p.locator('#grid .card').first().waitFor();
  };
  async function noTrace() {
    const text=await p.evaluate(()=>{
      const labels=[...document.querySelectorAll('[aria-label],[title],[alt],[aria-description],[placeholder]')].map(el=>
        ['title','aria-label','alt','aria-description','placeholder'].map(name=>el.getAttribute(name)||'').join(' '));
      return [document.body.innerText.replace('18+ 内容',''),...labels].join(' ');
    });
    assert.doesNotMatch(text,restricted);
    assert.doesNotMatch(text,/18\s*[+＋]|成年人|成人专属|隐藏成人/);
  }
  const show=async(box,allowed,anchor='青山明月')=>{
    const list=p.locator(box);
    await list.getByText(anchor,{exact:false}).first().waitFor();
    const text=await list.innerText();
    if(!allowed) {
      assert.doesNotMatch(text,restricted,box);
      await noTrace();
    }
    else for(const needle of anchor==='青山明月'?['样本甲','样本乙']:['受限平台','其他来源'])assert(text.includes(needle),box+': '+needle);
  };
  async function settings(allowed) {
    if(!await p.locator('#settings').isVisible())await menu('Account','#btnSettings');
    await p.locator('#adultContentSwitch[aria-checked="'+allowed+'"]').waitFor();
    await tap('#btnSettingsSources');
    await show('#srcList',allowed,'红果短剧');
    await show('#manageModal',allowed,'红果短剧');
    assert.equal(await p.locator('#manageModal #srcList .srcrow .src-update .update-toggle').count(),allowed?1:0);
    assert.equal(await p.locator('#manageModal #srcList .srcrow .src-fixed').count(),allowed?2:1);
    assert.equal(await p.locator('#manageModal #updateAllSources').isEnabled(),allowed);
    await tap('#btnManageClose');
    await p.locator('#settings').waitFor();
    assert.equal(await p.locator('#adultContentHeading').innerText(),'18+ 内容');
    if(!allowed)assert.equal((await p.locator('#adultContentHint').textContent()).trim(),'');
  }
  async function consent(accept) {
    const dialog=p.waitForEvent('dialog');
    const click=tap('#adultContentSwitch');
    const d=await dialog;
    const [type,message]=[d.type(),d.message()];
    if(accept)await d.accept();else await d.dismiss();
    await click;
    assert.equal(type,'confirm');
    assert.match(message,/成年|满\s*18/);
    await settings(accept);
  }
  async function lists(allowed) {
    await home();
    const expected=allowed?sources:sources.slice(0,1);
    assert.deepEqual(await p.locator('#sourceSelect option').evaluateAll(opts=>opts.map(o=>o.value)),['__all',...expected.map(s=>s.id)]);
    await p.waitForFunction(()=>window.__hg.state.user?.id===2);
    await p.goto(base+'/?rec=1&debug=1');
    await p.waitForFunction(()=>window.__hg?.state.mode==='recommend' && window.__hg.state.items.length);
    await show('#grid',allowed);
    await p.reload();
    await p.waitForFunction(()=>window.__hg?.state.mode==='recommend' && window.__hg.state.items.length);
    await show('#grid',allowed);
    await home();
    for(const [where,btn,list,close] of [
      ['Source','#btnManage','#srcList','#btnManageClose'],
      ['History','#btnHistory','#histList','#btnHistClose'],
      ['History','#btnDownloads','#dlList','#btnDlClose'],
      [null,'#navSubs','#subsList','#subsClose'],
      ['History','#btnFavs','#favList','#btnFavClose'],
      ['History','#btnFollows','#followList','#btnFollowClose']
    ]){
      if(where)await menu(where,btn);else await tap(btn);
      await show(list,allowed,list==='#srcList'?'红果短剧':'青山明月');
      await tap(close);
    }
    searches.length=0;
    await p.selectOption('#sourceSelect','__all',{force:true});
    await p.fill('#q','青山');await p.press('#q','Enter');
    await p.waitForFunction(()=>window.__hg.state.mode==='search'&&!window.__hg.state.searching);
    await show('#grid',allowed);
    assert.deepEqual([...new Set(searches)].sort(),expected.map(s=>s.id).sort());
    assert.deepEqual(await p.evaluate(()=>JSON.parse(localStorage.getItem('hg_watch_v1')).map(i=>i.id).sort()),['101','102','103']);
  }
  try{
    await home();
    assert.deepEqual(await p.locator('#sourceSelect option').evaluateAll(opts=>opts.map(o=>o.value)),['__all','hongguo']);
    await p.evaluate(items=>{
      localStorage.setItem('hg_watch_v1',JSON.stringify(items));
      localStorage.setItem('hg_user_token','mock-user');
    },titles);
    await lists(false);
    await settings(false);
    await consent(false);
    assert.notEqual(await p.evaluate(()=>localStorage.getItem('hg_adult_enabled_v1')),'1');
    await consent(true);
    assert.equal(await p.evaluate(()=>localStorage.getItem('hg_adult_enabled_v1')),'1');
    await lists(true);
    // 本浏览器设置与站点的登录身份无关，切成访客后仍记住开关，不改变已保存的观看记录。
    await p.evaluate(()=>localStorage.removeItem('hg_user_token'));
    await home();
    assert.equal(await p.evaluate(()=>window.__hg.state.user),null);
    assert.equal(await p.locator('#sourceSelect option').count(),4);
    const peer=await ctx.newPage();
    await peer.goto(base+'/?source=huangtao&id=102');
    await peer.locator('#detail').getByText('青山样本甲').first().waitFor();
    await settings(true);
    await tap('#adultContentSwitch');
    await settings(false);
    await peer.waitForFunction(()=>!document.querySelector('#sourceSelect option[value="huangtao"]')&&
      !document.body.innerText.includes('青山样本甲'));
    await peer.close();
    await p.evaluate(()=>localStorage.setItem('hg_user_token','mock-user'));
    await lists(false);
    // 再开后应取到相同的 ID、进度和时间。切换期间不得写回、清理或提交订阅。
    const historySnapshot=()=>p.evaluate(()=>localStorage.getItem('hg_watch_v1'));
    const saved=await historySnapshot();
    await settings(false);await consent(true);
    assert.equal(await historySnapshot(),saved);
    await lists(true);
    assert.equal(await historySnapshot(),saved);
    await settings(true);await tap('#adultContentSwitch');await settings(false);
    assert.equal(await historySnapshot(),saved);
    details.length=0;
    for(const source of ['huangtao','demo']){
      await p.goto(base+'/?source='+source+'&id=102&ep=0');
      await p.locator('#sourceSelect option[value="hongguo"]').waitFor({state:'attached'});
      await p.waitForLoadState('networkidle');
      assert.doesNotMatch(await p.locator('body').innerText(),restricted);
      assert.equal(await p.locator('#player').isVisible(),false);
    }
    assert(!details.some(id=>id==='huangtao'||id==='demo'));
    assert.deepEqual(writes,[]);
    // 仅在模拟服务上单独测试用户主动清空当前列表，隐藏项同样不受影响。
    await menu('History','#btnHistory');
    p.once('dialog',d=>d.accept());
    await tap('#btnHistClear');
    await p.locator('#histList .srcloading').waitFor();
    assert.deepEqual(writes,[['DELETE','/api/me/history/hongguo/101']]);
    // 仅清除已登录用户可见的历史，未登录浏览器保留旧记录。
    assert.deepEqual(await p.evaluate(()=>JSON.parse(localStorage.getItem('hg_watch_v1:u2')).map(i=>i.id).sort()),['102','103']);
    assert.deepEqual(await p.evaluate(()=>JSON.parse(localStorage.getItem('hg_watch_v1')).map(i=>i.id).sort()),['101','102','103']);
    assert.deepEqual(errors,[]);
    console.log('PASS',width,'默认关闭、成年确认与取消、刷新、跨标签页、来源、聚合搜索、下载、订阅、历史、收藏、追剧、直链和数据保留');
  } catch(e){
    console.error('FAIL',width,p.url(),errors,writes);
    throw e;
  } finally { rec.stop(); await ctx.close(); }
}
const engine=process.argv.includes('--webkit')?webkit:chromium;
const browser=await engine.launch(engine===webkit?{}:{channel:'chrome',args:['--mute-audio']});
try{for(const width of [390,1120])await check(browser,width);}
finally{await browser.close();}
