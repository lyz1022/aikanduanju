// node server/tests/inbox-cleanup-ui.mjs [--webkit]。使用实际消息组件、样式和合成记录，所有请求均在本机拦截。
import assert from 'node:assert/strict';
import {existsSync,mkdirSync,readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {chromium,webkit} from 'playwright-core';

const base='http://localhost:18976',web=fileURLToPath(new URL('../../web/',import.meta.url));
const html=readFileSync(web+'index.html','utf8').replace(/<script src="(?!\/inbox\.js)[^"]+"><\/script>/g,'');
const engine=process.argv.includes('--webkit')?webkit:chromium;
const now=Date.parse('2027-02-15T12:00:00+08:00'),day=86400000;
const end=Date.parse('2027-01-30T23:59:59.999+08:00');
const prefs={muted:[],quiet:{enabled:false,start:'22:00',end:'08:00'}};
const message=(id,kind,at,read=true,title='山海来信')=>({
  id,kind,at,read,title:title+' · '+id,subtitle:'合成消息',level:id%4===0?'warning':'info'
});
const sample=[
  message(205,'filled',now-day),message(204,'download',now-2*day,false),
  message(203,'date',now-9*day),message(202,'download',end+1),message(201,'download',end),
  message(200,'date',now-30*day),
  ...Array.from({length:26},(_,i)=>message(126-i,['download','date','released'][i%3],
    now-(i<20?40:102)*day-i*60000,i%5!==0,i%7===0?'长街旧事':'山海来信'))
];
const ids=rows=>rows.map(m=>m.id).sort((a,b)=>a-b);
const before=days=>sample.filter(m=>m.read&&m.at<now-days*day);
const browser=await engine.launch(engine===webkit?{}:{channel:'chrome'});

async function check(width,height){
  const mobile=width<680,touch=width<=768;
  const page=await browser.newPage({viewport:{width,height},isMobile:mobile,hasTouch:touch,timezoneId:'Asia/Shanghai',
    serviceWorkers:'block',colorScheme:width===390?'dark':'light'});
  const errors=[],unexpected=[];
  page.setDefaultTimeout(5000);
  page.on('pageerror',e=>errors.push(e.message));
  page.on('dialog',d=>{errors.push(d.type());void d.dismiss();});
  try{
    await page.route('**/*',route=>{
      const req=route.request(),url=new URL(req.url()),p=url.pathname;
      if(url.origin!==base||req.method()!=='GET'||p.startsWith('/api/')){
        unexpected.push([req.method(),p]);return route.abort();
      }
      if(p==='/')return route.fulfill({contentType:'text/html',body:html});
      const file=web+p.slice(1);
      return existsSync(file)?route.fulfill({path:file}):route.abort();
    });
    await page.clock.setFixedTime(new Date(now));
    await page.goto(base);
    await page.evaluate(async ({sample,prefs})=>{
      window.scope='u1';window.adult=false;
      window.posts=[];window.unexpected=[];window.messages=[];
      const icon=name=>{
        const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');
        svg.setAttribute('class','icon');svg.setAttribute('aria-hidden','true');
        const use=document.createElementNS(svg.namespaceURI,'use');
        use.setAttribute('href','#ak-i-'+name);svg.append(use);return svg;
      };
      window.inbox=createInbox({
        viewer:()=>scope,adult:()=>adult,admin:()=>scope==='u1',closeMenus(){},icon,
        go:()=>unexpected.push('跳转'),toast(){},
        getJson:async(path,query)=>{
          if(path!=='/api/inbox'||query.adult!==(adult?'1':'0'))unexpected.push('越界读取');
          return structuredClone({scope,prefs,items:messages});
        },
        postJson:async(path,body)=>{
          posts.push({path,body:structuredClone(body)});
          if(path!=='/api/inbox/action'||body.action!=='removeMany'||scope==='guest'||
             body.scope!==scope||body.adult!==adult||!Array.isArray(body.ids)){
            unexpected.push('越界写入');return {ok:false};
          }
          if(window.changed){window.changed=false;return {ok:true,changed:true};}
          const chosen=new Set(body.ids),n=messages.length;
          messages=messages.filter(m=>!chosen.has(m.id)||!m.read&&!body.includeUnread);
          const removed=n-messages.length;
          if(window.holdPost)await new Promise(resolve=>window.releasePost=resolve);
          return {ok:true,removed};
        }
      });
      window.load=async (owner='u1',rows=sample)=>{
        scope=owner;adult=false;messages=structuredClone(rows);
        await inbox.reset();await inbox.open();
      };
      await inbox.start();await load();
    },{sample,prefs});

    const el=id=>page.locator('#'+id),dialog=el('inboxDialog'),form=el('inboxCleanupForm');
    const age=el('inboxCleanupAge'),all=el('inboxCleanupAll'),unread=el('inboxCleanupUnread');
    const review=el('inboxCleanupReview'),confirm=el('inboxCleanupConfirm'),cancel=el('inboxCleanupCancel');
    const kinds=el('inboxCleanupKinds').locator('input[type=checkbox]');
    const pager=page.getByRole('navigation',{name:'消息翻页'});
    const press=locator=>touch?locator.tap():locator.click();
    const hide=locator=>locator.waitFor({state:'hidden'});
    const shot=async name=>{
      if(!process.env.INBOX_SCREENSHOTS)return;
      mkdirSync(process.env.INBOX_SCREENSHOTS,{recursive:true});
      await page.screenshot({path:process.env.INBOX_SCREENSHOTS+'/cleanup-'+engine.name()+'-'+width+'-'+name+'.png',
        animations:'disabled'});
    };
    const open=async()=>{
      await press(el('inboxCleanup'));await form.waitFor();await hide(pager);
      assert(await form.evaluate(f=>f.closest('dialog')?.id==='inboxDialog'));
    };
    const count=async n=>{
      const label=await el('inboxCleanupCount').innerText();
      assert.match(label,new RegExp('(?:^|[^0-9])'+n+'(?:$|[^0-9])'));
      assert.equal(await review.isDisabled(),n===0);
    };
    const selectKinds=async(...values)=>{
      await all.uncheck();await count(0);
      for(const value of values)await el('inboxCleanupKinds').locator('input[value="'+value+'"]').check();
    };
    const preview=async rows=>{
      await count(rows.length);await press(review);await confirm.waitFor();
      assert.equal(await el('inboxCleanupCount').innerText(),'将清理 '+rows.length+' 条');
      assert.equal(await el('inboxCleanupBreakdown').locator('li').count(),new Set(rows.map(r=>r.kind)).size);
    };
    const posts=()=>page.evaluate(()=>window.posts);
    const expectPost=async(n,rows,includeUnread)=>{
      const sent=await posts();
      assert.equal(sent.length,n);
      const {path,body}=sent.at(-1);
      assert.equal(path,'/api/inbox/action');
      assert(body.ids.every(id=>Number.isSafeInteger(id)&&id>0));
      assert.equal(new Set(body.ids).size,body.ids.length);
      assert.deepEqual({...body,ids:[...body.ids].sort((a,b)=>a-b)},
        {action:'removeMany',scope:'u1',adult:false,ids:ids(rows),includeUnread});
    };
    const apply=async(n,rows,includeUnread=false)=>{
      await preview(rows);await press(confirm);await hide(form);
      await expectPost(n,rows,includeUnread);
      const remaining=await page.evaluate(()=>messages.map(m=>m.id));
      assert.deepEqual(remaining,sample.filter(m=>!rows.includes(m)).map(m=>m.id));
    };
    const fits=async()=>assert.deepEqual(await dialog.evaluate(d=>{
      const failures=[],box=d.getBoundingClientRect();
      if(box.left< -1||box.top< -1||box.right>innerWidth+1||box.bottom>innerHeight+1)failures.push('弹窗越界');
      for(const e of [d,...d.querySelectorAll('.inbox-body,.inbox-actions,form,fieldset,button,select,label,input[type=date]')]){
        const {width:w,height:h,left,right}=e.getBoundingClientRect();
        if(!w||!h)continue;
        if(left<box.left-1||right>box.right+1||e.scrollWidth>e.clientWidth+2||
           e.matches('button,select,input[type=date]')&&(w<43.5||h<43.5))failures.push([e.id||e.className,w,h]);
      }
      return failures;
    }),[],'弹窗布局和触控热区');

    await fits();
    const [a,b]=await Promise.all([el('inboxReadAll').boundingBox(),el('inboxCleanup').boundingBox()]);
    assert(a&&b&&Math.abs(a.y-b.y)<3&&(a.x+a.width<=b.x+1||b.x+b.width<=a.x+1),'全部已读与批量清理同排且不遮挡');
    await shot('list');
    await press(pager.getByRole('button',{name:'下一页'}));
    assert.equal(await pager.locator('.inbox-page-count').innerText(),'2 / 4');
    await open();await fits();
    assert.equal(await age.inputValue(),'30');
    assert(!await unread.isChecked()&&await all.isChecked());
    assert(await kinds.evaluateAll(boxes=>boxes.length>=3&&boxes.every(b=>b.checked)));
    const old=before(30);
    assert(old.length>10);
    await count(old.length);await shot('filters');
    for(const days of [7,90,30]){
      await age.selectOption(String(days));await count(before(days).length);
    }
    await preview(old);await fits();await shot('review');await press(cancel);
    await hide(confirm);await review.waitFor();await count(old.length);
    await press(cancel);
    await hide(form);
    await open();await preview(old);
    await page.evaluate(()=>inbox.close());await hide(dialog);
    assert.deepEqual(await posts(),[],'选择、预览、取消和关窗均不提交');
    await page.evaluate(()=>inbox.open());
    await open();await apply(1,old);
    assert(await page.evaluate(()=>messages.some(m=>!m.read&&m.at<Date.now()-30*86400000)));

    // 仅按一种消息类型，不限时间，明确包括未读。
    await page.evaluate(()=>load());
    await open();await age.selectOption('all');await selectKinds('download');
    await count(sample.filter(m=>m.kind==='download'&&m.read).length);
    await unread.check();
    await apply(2,sample.filter(m=>m.kind==='download'),true);

    // 打开时的搜索范围 ∩ 多选类型 ∩ 截止日期。边界日最后一毫秒保留在选区，次日零点排除。
    await page.evaluate(()=>load());
    await el('inboxQuery').fill('山海');
    await open();await selectKinds('date','download');await unread.check();
    await age.selectOption('custom');await count(0);
    await el('inboxCleanupDate').fill('2027-01-30');await fits();
    const chosen=sample.filter(m=>m.title.includes('山海')&&['date','download'].includes(m.kind)&&m.at<=end);
    assert(chosen.length>10&&ids(chosen).includes(201)&&!ids(chosen).includes(202));
    const incoming=message(900,'date',end),late=message(901,'download',end);
    const arrive=m=>page.evaluate(item=>{messages.unshift(item);return inbox.refresh();},m);
    await arrive(incoming);
    await shot('custom');await preview(chosen);
    await arrive(late);
    assert.equal(await el('inboxCleanupCount').innerText(),'将清理 '+chosen.length+' 条');
    await press(confirm);await hide(form);
    await expectPost(3,chosen,true);
    assert.deepEqual(await page.evaluate(()=>messages.map(m=>m.id)),
      [late.id,incoming.id,...sample.filter(m=>!chosen.includes(m)).map(m=>m.id)],'选择和确认期间的新消息不能混入旧清单');

    // 原有标签和类型筛选仍然有效，未读标签下必须主动勾选才可继续。
    await page.evaluate(()=>load());
    await press(el('inboxUnread'));await el('inboxKind').selectOption('download');
    await open();await age.selectOption('all');await count(0);
    await unread.check();await count(sample.filter(m=>m.kind==='download'&&!m.read).length);
    await press(cancel);await hide(form);
    assert.equal((await posts()).length,3);

    // 当前重要消息失效时，旧确认不再有效，服务端报告清单变化时也不能自动重发。
    await page.evaluate(()=>load());
    await press(el('inboxImportant'));await open();await age.selectOption('all');
    const important=sample.filter(m=>m.level==='warning'&&m.read);
    await preview(important);
    await page.evaluate(id=>{messages.find(m=>m.id===id).read=false;return inbox.refresh();},important[0].id);
    await hide(form);assert.equal((await posts()).length,3);
    await page.evaluate(()=>load());await open();await preview(old);
    await page.evaluate(()=>{window.changed=true;});await press(confirm);await hide(form);
    await expectPost(4,old,false);
    assert.match(await el('inboxStatus').innerText(),/消息已变化/);
    assert.equal(await page.evaluate(()=>messages.length),sample.length);

    // 确认前切换账号，旧表单不能替新账号发送。提交后的迟到响应也不能覆盖新账号。
    const other=[message(999,'download',now-day,false,'另一账号')];
    await page.evaluate(()=>load());await open();await preview(old);
    await page.evaluate(()=>{scope='u2';});await press(confirm);
    await page.evaluate(rows=>load('u2',rows),other);
    assert.equal((await posts()).length,4);
    await hide(form);await page.locator('#inboxList [data-id="999"]').waitFor();
    await page.evaluate(()=>load());await open();await preview(old);
    await page.evaluate(()=>{window.holdPost=true;});
    await press(confirm);await page.waitForFunction(()=>typeof window.releasePost==='function');
    assert(await confirm.isDisabled());
    await confirm.evaluate(b=>b.click());
    await expectPost(5,old,false);
    await page.evaluate(async rows=>{await load('u2',rows);window.holdPost=false;releasePost();},other);
    await hide(form);
    assert.deepEqual(await page.locator('#inboxList li').evaluateAll(rows=>rows.map(r=>r.dataset.id)),['999']);
    assert.doesNotMatch(await dialog.innerText(),/山海来信|长街旧事/);

    // 来宾的读取状态与已移除编号只存在本浏览器。切回账号仍有完整消息。
    await page.evaluate(async rows=>{
      localStorage.setItem('hg_inbox_guest_v1',JSON.stringify({read:rows.filter(m=>m.read).map(m=>m.id),removed:[]}));
      await load('guest');
    },sample);
    await open();await preview(old);await press(confirm);await hide(form);
    const saved=await page.evaluate(()=>localStorage.getItem('hg_inbox_guest_v1'));
    assert.deepEqual(JSON.parse(saved).removed.sort((a,b)=>a-b),ids(old));
    assert.doesNotMatch(saved,/山海来信|长街旧事|合成消息/);
    await page.evaluate(()=>load('guest'));await open();await count(0);await press(cancel);
    await page.evaluate(()=>load());await open();await count(old.length);await press(cancel);
    assert.equal((await posts()).length,5,'来宾不能向服务器发出清理请求');
    assert.deepEqual(await page.evaluate(()=>unexpected),[]);
    assert.deepEqual(unexpected,[]);assert.deepEqual(errors,[]);
    console.log('PASS',engine.name(),width+'×'+height,'批量清理、跨页和筛选交集、取消、未读保护、新消息、账号切换与来宾本机状态');
  }finally{await page.close();}
}

try{for(const size of [[320,568],[390,844],[768,1024],[1440,900]])await check(...size);}
finally{await browser.close();}
