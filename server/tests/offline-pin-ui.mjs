// node server/tests/offline-pin-ui.mjs [--webkit]。本机合成多账号书架，拦截全部站外请求。
import assert from 'node:assert/strict';
import {existsSync,readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {chromium,webkit} from 'playwright-core';
import {setup,markers} from './release24-acl-fixture.mjs';

const web=fileURLToPath(new URL('../../web/',import.meta.url)),base='http://localhost:17630';
const html=readFileSync(web+'index.html','utf8');
const styles=html.match(/<link rel="stylesheet" [^>]+>/g).join('');
const icons=html.match(/<svg id="ak-icons"[\s\S]*?<\/svg>/)[0];
const engine=process.argv.includes('--webkit')?webkit:chromium;
const browser=await engine.launch(engine===webkit?{}:{channel:'chrome'});

async function check(width,height){
  const errors=[],mobile=width<600;
  const p=await browser.newPage({viewport:{width,height},hasTouch:mobile,isMobile:mobile,serviceWorkers:'block'});
  p.setDefaultTimeout(5000);
  p.on('pageerror',error=>errors.push(error.message));
  await p.route('**/*',route=>{
    const url=new URL(route.request().url());
    if(url.origin!==base){errors.push('站外请求');return route.abort();}
    if(url.pathname==='/')return route.fulfill({contentType:'text/html',body:'<!doctype html><html lang="zh-CN" data-theme="'+
      (width===768?'dark':'light')+'"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'+styles+
      '<body>'+icons+'<main id="main"><section id="offlinePage"></section></main>'+
      '<script src="/title-search.js"></script><script src="/offline.js"></script>'});
    const path=web+url.pathname.slice(1);
    return existsSync(path)?route.fulfill({path}):route.abort();
  });
  try{
    await p.goto(base);
    await p.evaluate(async()=>{
      const season=(id,title,at,groupId,season,extra={})=>({
        source:'hema',seriesId:id,groupId,season,seriesName:title,title,bytes:3000,updatedAt:Number(id),total:120,
        episodes:[{id:id+'-1',status:'ready',number:1,file:id+'.mp4',name:'第 1 集',pos:20,dur:90,at}],...extra
      });
      const full=[
        season('101','千山归途',50,'mountain',1,{cover:'/posters/immortal.webp'}),
        season('102','千山归途',100,'mountain',2,{cover:'/posters/immortal.webp'}),
        season('103','千山',500,'',1,{cover:'/posters/palace.webp',keep:true}),
        season('104','风过长街',200,'wind',1,{cover:'/posters/city.webp'}),
        season('105','在盛夏的尽头等你归来？！',10,'sun',1,{cover:'/posters/home.webp',mediaState:'pending'}),
        season('106','剑影江湖',40,'sword',1,{cover:'/posters/action.webp'}),
        season('107','灯下迷局',25,'lamp',1,{cover:'/posters/mystery.webp'}),
        season('108','分级样片',900,'hidden',1,{adult:true})
      ];
      const key=s=>s.groupId||JSON.stringify([s.source,s.seriesId]);
      const pins={u1:new Map(),u2:new Map()};
      let clock=1700000000000;
      window.probe={owner:'u1',posts:[],plays:[],errors:[]};
      window.aikanFamily={accounts:()=>probe.member===true,can:action=>action!=='admin'||!probe.member};
      const wait=async op=>{
        if(probe.hold===op){
          probe.hold='';
          await new Promise(done=>probe.resume=()=>{delete probe.resume;done();});
        }
      };
      window.localView=createOffline({
        viewer:()=>probe.owner,login:()=>probe.owner!=='guest',adultEnabled:()=>true,
        toggleFav:async()=>{},
        subscriptionButton:()=>{
          if(probe.noSubs)return;
          const b=document.createElement('button');
          b.className='btn ghost of-subscription';
          b.innerHTML='<svg class="icon" aria-hidden="true"><use href="#ak-i-circle-check"></use></svg><span>已订阅</span>';
          return b;
        },
        cover:src=>{const image=document.createElement('img');image.src=src||'/posters/immortal.webp';return image;},
        play:s=>probe.plays.push(s.seriesId),toast:text=>probe.errors.push(text),
        getJson:async(path,params)=>{
          if(path!=='/api/offline')return {ok:true,items:[]};
          const items=structuredClone(full).map(s=>({...s,pinnedAt:pins[probe.owner]?.get(key(s))}));
          await wait(params.view||'full');
          if(params.view==='season')return {items:items.filter(s=>s.seriesId===params.seriesId)};
          if(params.view==='shelf')return {shelf:true,canManage:true,items:items.map(s=>({
            ...s,ready:1,episodes:[[s.episodes[0].id,1]],resume:s.episodes[0]
          }))};
          return {items,canManage:true};
        },
        postJson:async(path,body)=>{
          if(path!=='/api/offline/pin')throw Error('额外写操作');
          const user=pins[probe.owner];
          probe.posts.push(body);
          await wait('save');
          if(probe.fail){probe.fail=false;throw Error('模拟保存失败');}
          const pinnedAt=body.pinned?++clock:0;
          user.set(key(body),pinnedAt);
          return {ok:true,pinnedAt};
        }
      });
      await localView.open();
    });
    const all=p.locator('.of-grid>article'),titles=()=>all.locator('.of-name').allTextContents();
    const card=title=>all.filter({has:p.getByText(title,{exact:true})});
    const mark=title=>card(title).locator('.of-name-end .of-pin-mark');
    const head=p.locator('.of-media-extra .of-actions button.of-pin');
    const button=name=>p.getByRole('button',{name,exact:true});
    const open=owner=>p.evaluate(async user=>{probe.owner=user;await localView.open();},owner);
    const click=target=>mobile?target.tap():target.click();
    const enter=async title=>{await click(card(title).locator('.of-name'));await head.waitFor();};
    const back=async()=>{await button('返回本地观看').click();await all.first().waitFor();};
    const toggle=async title=>{await enter(title);await click(head);await back();};
    const hold=op=>p.evaluate(value=>{probe.hold=value;},op);
    const release=()=>p.evaluate(async()=>{probe.resume();await new Promise(done=>requestAnimationFrame(done));});
    const shot=async name=>{
      if(process.env.PIN_SHOTS)await p.screenshot({path:process.env.PIN_SHOTS+'/'+engine.name()+'-'+width+'-'+name+'.png',animations:'disabled'});
    };
    const fits=async()=>assert.deepEqual(await p.evaluate(()=>{
      const failures=[];
      for(const b of document.querySelectorAll('.of-pin')){
        const r=b.getBoundingClientRect();
        if(r.width<44||r.height<44||r.left<0||r.right>innerWidth+.1)failures.push(b.title);
        if(!b.closest('.of-media-extra .of-actions'))failures.push('详情操作区以外出现置顶按钮');
        for(const item of b.parentElement.querySelectorAll(':scope>.btn')){
          if(item.scrollWidth>item.clientWidth+1)failures.push('按钮溢出 '+item.textContent);
          if(Math.abs(item.getBoundingClientRect().top-r.top)>2)failures.push('按钮单独换行 '+item.textContent);
        }
        const sub=b.parentElement.querySelector('.of-subscription');
        if(sub&&sub.nextElementSibling!==b)failures.push('置顶应紧跟订阅');
        if(!b.querySelector('path').getTotalLength())failures.push('图钉不可见');
      }
      for(const mark of document.querySelectorAll('.of-pin-mark')){
        const card=mark.closest('article'),name=mark.closest('.of-name'),tail=mark.closest('.of-name-end');
        if(!name||!tail||mark!==tail.lastChild||mark.tabIndex!==-1)failures.push('图钉不应独立操作');
        const walk=document.createTreeWalker(tail,NodeFilter.SHOW_TEXT);
        let text=walk.nextNode();
        while(text&&!text.length)text=walk.nextNode();
        const range=document.createRange();
        range.setStart(text,0);range.setEnd(text,1);
        const last=range.getBoundingClientRect(),pos=mark.getBoundingClientRect();
        if(!last.width||last.bottom<=pos.top||last.top>=pos.bottom||last.left>=pos.left)failures.push('图钉孤行 '+name.textContent);
        if(card.scrollWidth>card.clientWidth+1||pos.right>card.getBoundingClientRect().right+1)failures.push('图钉溢出 '+name.textContent);
      }
      if(document.documentElement.scrollWidth>innerWidth+1)failures.push('横向溢出');
      return failures;
    }),[]);
    const order=p.getByLabel('排列顺序'),search=p.getByLabel('搜索本地观看');
    const a='千山归途',b='千山',c='风过长街',long='在盛夏的尽头等你归来？！';
    assert.deepEqual((await titles()).slice(0,3),[b,c,a]);
    assert.equal(await p.locator('.of-pin,.of-pin-mark').count(),0);
    await toggle(a);
    assert.deepEqual(await p.evaluate(()=>probe.posts),[{source:'hema',seriesId:'101',groupId:'mountain',pinned:true,adult:false}]);
    assert.equal((await titles())[0],a);
    assert.equal(await mark(a).getAttribute('aria-label'),'已置顶');
    assert.equal(await p.locator('.of-grid .of-pin,.of-cover .of-pin-mark').count(),0);
    assert.deepEqual(await p.evaluate(()=>probe.plays),[]);
    await toggle(c);
    assert.deepEqual((await titles()).slice(0,3),[c,a,b]);
    await toggle(long);
    assert.equal(await card(long).locator('.of-name-end .of-badge + .of-pin-mark').count(),1);
    await p.mouse.move(0,0);
    await fits();await shot('list');
    await p.evaluate(()=>document.querySelector('.of-grid').classList.add('compact'));
    await fits();await shot('compact');
    await p.evaluate(()=>document.querySelector('.of-grid').classList.remove('compact'));
    await search.fill('等你归来');
    assert.equal((await card(long).locator('.of-name mark').allTextContents()).join(''),'等你归来');
    await fits();await search.fill('');
    await toggle(long);
    const lines=await all.evaluateAll(rows=>rows.slice(0,3).map(node=>['.of-facts','.of-continue'].map(s=>node.querySelector(s).getBoundingClientRect().top)));
    assert.deepEqual(lines,lines.map(()=>lines[0]));
    await order.selectOption('recent');assert.equal((await titles())[0],'灯下迷局');
    await order.selectOption('watch');
    await search.fill(b);assert.deepEqual(await titles(),[b,a]);
    await search.fill('');
    await button('筛选').click();await button('已保护').click();await button('应用筛选').click();
    assert.deepEqual(await titles(),[b]);
    await open('u1');
    assert.deepEqual((await titles()).slice(0,3),[c,a,b]);
    await enter(a);
    assert.equal(await p.locator('.of-media-title .of-pin').count(),0);
    assert.equal(await head.textContent(),'取消置顶');
    assert.equal(await head.getAttribute('aria-pressed'),'true');
    assert.equal(await button('第 2 季').getAttribute('aria-pressed'),'true');
    await fits();await shot('detail');
    await button('第 1 季').click();
    await p.locator('.of-local-seasons [aria-label="第 1 季"][aria-pressed=true]').waitFor();
    assert.equal(await head.getAttribute('aria-pressed'),'true');
    await head.click();
    assert.equal(await head.getAttribute('aria-pressed'),'false');
    assert.equal(await head.textContent(),'置顶');
    await back();
    assert.equal(await mark(a).count(),0);
    assert.deepEqual((await titles()).slice(0,3),[c,b,a]);
    await toggle(b);
    assert.equal(await p.evaluate(()=>probe.posts.at(-1).groupId),'');
    await button('批量管理').click();
    assert.equal(await p.locator('.of-pin,.of-pin-mark').count(),0);
    await card(a).locator('.of-cover').click();
    assert.equal(await card(a).locator('.of-cover').getAttribute('aria-pressed'),'true');
    await button('完成').click();
    await card(a).locator('.of-cover').click();
    assert.deepEqual(await p.evaluate(()=>probe.plays),['102']);
    await p.evaluate(()=>document.querySelector('.of-grid').classList.add('compact'));
    await fits();
    await p.evaluate(()=>document.querySelector('.of-grid').classList.remove('compact'));

    // 切季、刷新时旧读取不能抹去刚刚保存的同组状态。重复提交只写一次。
    await open('u1');
    await enter(a);
    await hold('season');
    await button('第 1 季').click();
    await p.waitForFunction(()=>!!probe.resume);
    await click(head);
    await release();await head.waitFor();
    await p.locator('.of-local-seasons [aria-label="第 1 季"][aria-pressed=true]').waitFor();
    assert.equal(await head.getAttribute('aria-pressed'),'true');
    await hold('full');
    await p.evaluate(()=>{localView.refresh();});
    await p.waitForFunction(()=>!!probe.resume);
    await click(head);
    await release();
    assert.equal(await head.getAttribute('aria-pressed'),'false');
    await hold('save');
    const n=await p.evaluate(()=>probe.posts.length);
    await click(head);
    assert.equal(await head.isDisabled(),true);
    await head.dispatchEvent('click');
    assert.equal(await p.evaluate(()=>probe.posts.length),n+1);
    await back();await enter(a);
    assert.equal(await head.getAttribute('aria-busy'),'true');
    await release();assert.equal(await head.getAttribute('aria-pressed'),'true');
    await p.evaluate(()=>probe.fail=true);
    await click(head);
    assert.equal(await head.getAttribute('aria-pressed'),'true');
    assert.deepEqual(await p.evaluate(()=>probe.errors),['模拟保存失败']);

    await back();await p.locator('.of-visibility').click();
    await toggle('分级样片');
    assert.equal(await p.evaluate(()=>probe.posts.at(-1).adult),true);
    await p.locator('.of-visibility').click();
    assert(!((await titles()).includes('分级样片')));
    await hold('save');
    await enter('灯下迷局');await click(head);
    await open('u1');
    await enter('灯下迷局');
    assert.equal(await head.isDisabled(),true);
    await back();
    await release();
    assert.equal((await titles())[0],'灯下迷局');
    assert.equal(await mark('灯下迷局').count(),1);
    await hold('save');
    await enter('剑影江湖');await click(head);
    await open('u2');
    await release();
    assert.deepEqual((await titles()).slice(0,3),[b,c,a]);
    assert.equal(await all.locator('.of-pin-mark').count(),0);
    await p.evaluate(()=>{probe.member=true;});
    await enter(a);await click(head);
    await p.locator('.of-subscription span').evaluate(el=>el.textContent='重试读取订阅');
    await fits();
    await back();
    await p.evaluate(()=>{probe.noSubs=true;});
    await enter(a);
    assert.equal(await p.locator('.of-subscription').count(),0);
    await fits();await click(head);await back();
    assert.equal(await mark(a).count(),0);
    await open('guest');
    assert.equal(await p.locator('.of-pin').count(),0);
    await card(a).locator('.of-name').click();await p.locator('.of-media').waitFor();
    assert.equal(await head.count(),0);
    await open('u1');
    assert.equal((await titles())[0],'剑影江湖');
    assert(!((await titles()).includes('分级样片')));
    assert.deepEqual(errors,[]);
    console.log('PASS',engine.name(),width,height,'置顶、同系列切季、筛选搜索、原排序、批量、播放、刷新和迟到响应、账号与分级隔离');
  }finally{await p.close();}
}
// 另走一次应用真实登录、书架读取与保存接口，检验刷新和同片不同账号的权限边界。
async function accounts(){
  const f=await setup({accounts:true});
  const errors=[],writes=[];
  try{
    f.family.library.claim(f.actors.trusted.id,'hongguo','1000000101');
    const visit=async(actor,pinned)=>{
      const p=await browser.newPage({viewport:{width:390,height:844},hasTouch:true,serviceWorkers:'block'});
      p.on('pageerror',error=>errors.push(error.message));
      p.setDefaultTimeout(7000);
      await p.route('**/*',route=>{
        const r=route.request(),u=new URL(r.url());
        if(u.origin!==f.base){errors.push('站外请求');return route.abort();}
        if(u.pathname==='/api/offline/pin')writes.push(r.postDataJSON());
        return route.continue();
      });
      await p.addInitScript(token=>localStorage.setItem('hg_user_token',token),actor.token);
      await p.goto(f.base+'/#offline');
      const card=p.locator('.of-grid article').filter({hasText:markers[0]});
      await card.waitFor();
      assert.equal(await card.locator('.of-pin-mark').count(),Number(pinned));
      await card.locator('.of-name').tap();
      const pin=p.locator('.of-media-extra .of-actions .of-pin');
      assert.equal(await pin.getAttribute('aria-pressed'),String(pinned));
      const reply=p.waitForResponse(r=>new URL(r.url()).pathname==='/api/offline/pin');
      await pin.tap();
      assert.equal((await reply).status(),200);
      const state='.of-pin[aria-busy=false][aria-pressed='+!pinned+']';
      await p.locator('.of-media '+state).waitFor();
      await p.getByRole('button',{name:'返回本地观看',exact:true}).tap();
      await card.waitFor();
      assert.equal(await card.locator('.of-pin-mark').count(),Number(!pinned));
      await p.reload();await card.waitFor();
      assert.equal(await card.locator('.of-pin-mark').count(),Number(!pinned));
      await card.locator('.of-name').tap();
      await p.locator('.of-media '+state).waitFor();
      await p.close();
    };
    await visit(f.actors.admin,false);
    await visit(f.actors.trusted,false);
    await visit(f.actors.admin,true);
    assert.deepEqual(writes.map(r=>r.pinned),[true,true,false]);
    assert.deepEqual(errors,[]);
    console.log('PASS',engine.name(),'本机网页与 SQLite，主管理员和成员独立置顶、重新加载与取消');
  }finally{await f.close();}
}
try{
  await accounts();
  for(const size of [[390,844],[320,720],[768,1024],[1280,850]])await check(...size);
}finally{await browser.close();}
