// node server/tests/inbox-ui.mjs [--webkit]。只允许本机静态文件和内存样本，阻止全部真实请求。
import assert from 'node:assert/strict';
import {existsSync,readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {chromium,webkit} from 'playwright-core';

const base='http://localhost:18971',web=fileURLToPath(new URL('../../web/',import.meta.url));
const html=readFileSync(web+'index.html','utf8');
const engine=process.argv.includes('--webkit')?webkit:chromium;
const browser=await engine.launch(engine===webkit?{}:{channel:'chrome'});
const kinds=['reservation','date','released','download','filled','attention','source','storage','files'];
const prefs={muted:[],quiet:{enabled:false,start:'22:00',end:'08:00'}};
const time=value=>new Date('2026-12-'+value+':00+08:00');
const items=kinds.map((kind,i)=>({
  ...(kind==='storage'&&{category:'转码空间',level:'error'}),
  ...(kind==='attention'&&{category:'下载失败',level:'warning'}),
  ...(kind==='files'&&{category:'改名确认',level:'warning'}),
  kind,id:i+1,title:['山色入梦','山色入梦','千里风','归来见春光','月下长安','一梦千秋','线路恢复','空间不足','文件待核对'][i],
  season:i<6?2:undefined,subtitle:['预约第 2 季','改至 1 月 12 日','已有可用分集','1000 集全部可播','第 5、56 集已补回',
    '第 2 季 · 分集下载未完成 · 仍会按订阅间隔复查','已恢复正常','转码临时空间不足，请检查存储配额和磁盘余量','确认目录顺序后再操作'][i],at:i===8?Date.parse('2025-12-26T06:22:00+08:00'):+time('26T06:30')-i*60000,read:i===8
}));
const secret={kind:'download',id:10,title:'仅限分级剧',subtitle:'限制级说明',at:+time('26T07:00'),read:false};
const errors=[],external=[],writes=[];
async function setup(viewport,isolated=false){
  const page=await browser.newPage({viewport,hasTouch:viewport.width<681,timezoneId:'Asia/Shanghai',
    serviceWorkers:'block',colorScheme:viewport.width===390?'dark':'light'});
  page.setDefaultTimeout(4500);
  page.on('pageerror',e=>errors.push(e.message));
  await page.addInitScript(()=>{
    window.asked=0;
    if(window.Notification)Notification.requestPermission=()=>{asked++;return Promise.resolve('denied');};
  });
  await page.route('**/*',route=>{
    const r=route.request(),{origin,pathname,searchParams}=new URL(r.url());
    if(origin!==base){external.push(origin);return route.abort();}
    // 只允许匿名读取空偏好，仍禁止访客提交任何已读状态或偏好变更。
    if(pathname==='/api/taste'&&r.method()==='POST'){
      const value=r.postDataJSON();
      assert.equal(typeof value.adult,'boolean');
      assert.deepEqual(value,{adult:value.adult,owner:'guest',guest:{},seeds:[]});
    }else if(r.method()!=='GET')writes.push(pathname);
    if(pathname==='/'&&isolated)return route.fulfill({contentType:'text/html',
      body:html.replace(/<script src="(?!\/inbox\.js)[^"]+"><\/script>/g,'')});
    if(pathname==='/api/inbox')return route.fulfill({json:{scope:'guest',prefs,items:searchParams.get('adult')==='1'?[secret,...items]:items}});
    if(pathname==='/health'||pathname.startsWith('/api/'))return route.fulfill({json:{
      '/health':{ok:true,tokenRequired:false,managementEnabled:true},
      '/api/sources':{active:'hongguo',sources:[{id:'hongguo',name:'红果短剧'}]},
      '/api/home':{items:[{id:'1',source:'hongguo',title:'普通短剧'}],classes:[]}
    }[pathname]||{}});
    const file=web+(pathname==='/'?'index.html':pathname.slice(1));
    return existsSync(file)?route.fulfill({path:file}):route.abort();
  });
  await page.clock.setFixedTime(time('26T07:30'));
  await page.goto(base);
  assert.equal(await page.evaluate(()=>typeof window.createInbox),'function','页面需要加载消息组件');
  return page;
}
const row=id=>'#inboxList [data-id="'+id+'"]';
const hidden=(page,s)=>page.locator(s).waitFor({state:'hidden'});
async function isolated(){
  const page=await setup({width:390,height:844},true);
  await page.evaluate(async ({prefs,items,secret})=>{
    window.scope='u1';window.adult=false;
    window.accounts={
      u1:{prefs,items:[...items,secret]},
      u2:{prefs,items:[{...items[0],title:'乙的作品'}]},
      guest:{prefs,items:structuredClone([items[0],items[1],secret])}
    };
    window.posts=[];window.routes=[];window.notes=[];
    window.inbox=createInbox({
      viewer:()=>scope,adult:()=>adult,closeMenus(){},toast:s=>notes.push(s),go:t=>routes.push(t),
      icon:()=>document.createElement('i'),
      async getJson(path,query){
        if(path!=='/api/inbox'||query.adult!==(adult?'1':'0'))throw Error('查询参数错误');
        const account=accounts[scope];
        const result=structuredClone({scope:window.mismatch?'u9':scope,prefs:account.prefs,
          items:account.items.filter(m=>adult||m.id!==10)});
        if(window.holdGet){window.holdGet=false;await new Promise(resolve=>window.lateGet=resolve);}
        return result;
      },
      async postJson(path,body){
        if(path!=='/api/inbox/action')throw Error('意外写入');
        posts.push(body);
        if(window.holdPost){window.holdPost=false;await new Promise(resolve=>window.latePost=resolve);}
        const account=accounts[body.scope],item=account.items.find(r=>r.id===body.id);
        if(body.action==='open'&&body.id===2)return {ok:true,changed:true};
        if(body.action==='prefs')account.prefs=body.prefs;
        if(body.action==='remove')account.items=account.items.filter(r=>r.id!==body.id);
        if(body.scope!=='guest'){
          if(body.action==='read'||body.action==='open')item.read=true;
          if(body.action==='all')account.items.forEach(m=>{if(m.id<=body.through&&(body.adult||m.id!==10))m.read=true;});
        }
        return {ok:true,...(body.action==='open'&&{target:{season:2,episode:5}})};
      }
    });
    await inbox.start();await inbox.open();
  },{items,prefs,secret});
  const reset=scope=>page.evaluate(value=>{window.scope=value;return inbox.reset();},scope);
  const open=()=>page.evaluate(()=>inbox.open());
  const count=()=>page.locator('#inboxList li').count();
  const dot='#btnMobileMenu .dot';
  assert.equal(await count(),9);
  assert.equal(await page.locator(row(8)+' .inbox-kind').innerText(),'转码空间');
  assert.doesNotMatch(await page.locator('#inboxDialog').textContent(),/仅限分级剧|限制级说明/);
  assert.match(await page.locator('#inboxUnread').innerText(),/8/);
  assert.equal(await page.innerText('#inboxImportant'),'重要 2');
  await page.click('#inboxImportant');
  assert.deepEqual(await page.locator('#inboxList li').evaluateAll(rows=>rows.map(m=>m.dataset.id)),['8','6','9']);
  await hidden(page,'#inboxReadAll');
  assert.deepEqual(await page.evaluate(()=>posts),[],'切到重要不改变已读状态');
  await page.selectOption('#inboxKind','download');
  assert.equal(await count(),0);
  await page.click('#inboxClear');
  assert.equal(await count(),3);
  await page.fill('#inboxQuery','一梦');
  assert.equal(await count(),1);
  assert.equal(await page.innerText('#inboxImportant'),'重要 1');
  await page.click('#inboxClear');
  await page.click('#inboxAll');
  await page.selectOption('#inboxKind','filled');
  assert.equal(await count(),1);
  await page.click(row(5)+' .inbox-open');
  assert.deepEqual(await page.evaluate(()=>routes),[{season:2,episode:5}]);
  assert.deepEqual(await page.evaluate(()=>posts[0]),{scope:'u1',adult:false,action:'open',id:5});
  await open();
  await page.evaluate(()=>window.holdGet=true);
  await page.click(row(2)+' .inbox-open');
  await page.getByText('记录已变化',{exact:true}).waitFor();
  assert.equal(await count(),0,'目标变化后不能在读取新列表前保留旧详情');
  await page.evaluate(()=>lateGet());
  await page.locator(row(1)).waitFor();
  assert.equal(await page.evaluate(()=>routes.length),1);
  await page.click(row(1)+' [data-action=read]');
  await hidden(page,row(1)+' [data-action=read]');
  await page.click(row(9)+' [data-action=remove]');
  await hidden(page,row(9));
  await page.focus('#inboxReadAll');
  await page.keyboard.press('Enter');
  await hidden(page,dot);
  assert(await page.locator('#inboxDialog').evaluate(el=>el.contains(document.activeElement)),'全部已读后焦点仍在对话框');
  assert.deepEqual(await page.evaluate(()=>posts.at(-1)),{scope:'u1',adult:false,action:'all',through:8});
  await page.evaluate(()=>{window.adult=true;return inbox.refresh();});
  await open();
  await page.click('#inboxUnread');
  assert.equal(await count(),1);
  await page.locator(row(10)).waitFor();
  await page.fill('#inboxQuery','仅限分级剧');
  await page.evaluate(()=>{window.holdGet=true;inbox.refresh();window.adult=false;return inbox.refresh();});
  await page.evaluate(()=>lateGet());
  await open();
  assert.equal(await page.inputValue('#inboxQuery'),'');
  assert.doesNotMatch(await page.locator('#inboxDialog').textContent(),/仅限分级剧|限制级说明/);
  await hidden(page,dot);
  console.log('PASS 9 类、重新校验、已读与移除、分级与迟到响应');

  await page.evaluate(()=>{window.holdGet=true;inbox.refresh();window.holdPost=true;});
  await page.click(row(1)+' .inbox-open');
  await reset('u2');
  await open();
  await page.evaluate(()=>{lateGet();latePost();});
  await page.locator('#inboxDialog').getByText('乙的作品').waitFor();
  assert.equal(await count(),1);
  assert.equal(await page.evaluate(()=>routes.length),1);
  await page.click(row(1)+' [data-action=read]');
  await reset('guest');
  await open();
  assert.equal(await count(),2);
  assert.equal(await page.locator('#inboxKind option[value=seasonCheck]').count(),0);
  await page.click(row(1)+' [data-action=remove]');
  await page.click('#inboxReadAll');
  await page.click('#inboxPrefsToggle');
  await page.uncheck('#inboxPrefs [value=date]');
  await page.click('#inboxSave');
  await reset('u1');
  await open();
  assert.equal(await count(),8);
  await page.click('#inboxPrefsToggle');
  assert(await page.isChecked('#inboxPrefs [value=date]'));
  await reset('guest');
  await open();
  assert.equal(await count(),1);
  assert.equal(await page.locator('#inboxList [data-action=read]').count(),0);
  await page.click('#inboxPrefsToggle');
  assert.equal(await page.isChecked('#inboxPrefs [value=date]'),false);
  assert.equal(await page.evaluate(()=>posts.some(p=>p.scope==='guest')),false);
  await page.evaluate(()=>{window.adult=true;return inbox.reset();});
  await open();
  await page.click('#inboxUnread');
  assert.equal(await count(),1,'隐藏时全部标为已读不能覆盖访客未展示的消息');
  await page.click(row(10)+' .inbox-open');
  assert.deepEqual(await page.evaluate(()=>posts.at(-1)),{scope:'guest',adult:true,action:'open',id:10});
  await open();
  assert.equal(await page.locator('#inboxList [data-action=read]').count(),0);
  await page.evaluate(()=>window.adult=false);
  assert.doesNotMatch(await page.evaluate(()=>JSON.stringify(localStorage)),/仅限分级剧|山色入梦|乙的作品/);
  await reset('');
  assert.equal(await count(),0);
  await hidden(page,dot);
  await page.evaluate(()=>window.mismatch=true);
  await reset('u2');
  await open();
  assert.equal(await count(),0);
  await hidden(page,dot);
  console.log('PASS 账号切换、访客本机偏好、未核实身份和接收范围不一致');

  await page.evaluate(()=>{
    window.mismatch=false;
    accounts.u1.items=accounts.u1.items.slice(0,3).map(m=>({...m,read:false}));
  });
  await reset('u1');await open();
  await page.click('#inboxPrefsToggle');
  await page.uncheck('#inboxPrefs [value=date]');
  await page.check('#inboxQuiet');
  await page.click('#inboxSave');
  assert.deepEqual(await page.evaluate(()=>posts.at(-1)),{scope:'u1',adult:false,action:'prefs',
    prefs:{muted:['date'],quiet:{enabled:true,start:'22:00',end:'08:00'},autoCleanup:{enabled:false,days:30}}});
  await hidden(page,dot);
  assert.equal(await count(),3);
  await hidden(page,'#inboxSummary');
  await page.clock.setFixedTime(time('26T08:00'));
  await page.evaluate(()=>inbox.refresh());
  const summary=page.locator('#inboxSummary');
  await summary.waitFor();
  assert.match(await summary.innerText(),/2\s*条/);
  assert.equal(await summary.evaluate(async el=>{
    let repeats=0;
    const observer=new MutationObserver(()=>repeats++);
    observer.observe(el,{childList:true,attributes:true});
    await inbox.refresh();
    observer.disconnect();
    return repeats;
  }),0,'刷新不应重复写入摘要的读屏提示');
  assert.equal(await page.locator('#inboxSummary:visible').count(),1);
  await page.evaluate(()=>inbox.close());await open();
  await hidden(page,'#inboxSummary');
  await page.clock.setFixedTime(time('27T13:00'));
  await page.evaluate(()=>{
    const mine=accounts.u1;
    mine.prefs.quiet={enabled:true,start:'12:00',end:'13:00'};
    const t=Date.now();
    mine.items=[{...mine.items[0],at:t-3600000},{...mine.items[1],at:t-3000000},{...mine.items[2],at:t}];
    return inbox.refresh();
  });
  await summary.waitFor();
  assert.match(await summary.innerText(),/1\s*条/,'同日免打扰含开始、不含结束，并排除关闭提醒的分类');
  await page.click('#inboxPrefsToggle');
  await page.evaluate(()=>{accounts.u1.items=[];return inbox.refresh();});
  await page.click('#inboxBack');
  await hidden(page,'#inboxSummary');
  await page.evaluate(m=>{accounts.u1.items=[m];return inbox.refresh();},items[0]);
  await page.locator(row(1)).waitFor();
  await page.evaluate(()=>{
    window.holdGet=true;accounts.u1.items=[];
    document.dispatchEvent(new Event('visibilitychange'));
  });
  assert.equal(await count(),0,'回到前台时先清空旧内容');
  await page.evaluate(()=>lateGet());
  await hidden(page,row(1));
  await hidden(page,dot);
  assert.deepEqual(await page.evaluate(()=>[asked,...notes]),[0]);
  await page.close();
  console.log('PASS 免打扰静默入箱、跨午夜摘要每段一次、撤权后清空');
}

async function guestCleanup(){
  const page=await setup({width:390,height:844},true);
  const now=+time('26T07:30'),day=86400000;
  await page.evaluate(async({prefs,items,now,day})=>{
    const result={scope:'guest',prefs,items:items.slice(0,6).map((m,i)=>({...m,
      level:['info','info','warning','error','info',undefined][i],at:now-(i===4?7:40)*day}))};
    localStorage.setItem('hg_inbox_guest_v1',JSON.stringify({read:[1,3,4,5,6],removed:[]}));
    window.inbox=createInbox({viewer:()=>'guest',adult:()=>false,closeMenus(){},icon:()=>document.createElement('i'),
      getJson:async()=>structuredClone(result),postJson:()=>{throw Error('访客不能写入服务端');}});
    await inbox.start();await inbox.open();
  },{prefs,items,now,day});
  const ids=()=>page.locator('#inboxList li').evaluateAll(rows=>rows.map(r=>+r.dataset.id));
  const saved=()=>page.evaluate(()=>JSON.parse(localStorage.getItem('hg_inbox_guest_v1')));
  await page.click('#inboxPrefsToggle');
  await page.click('#inboxAutoCleanup');
  await page.fill('#inboxRetentionDays','7');
  assert.equal((await saved()).prefs,undefined);
  await page.click('#inboxSave');await hidden(page,row(1));
  assert.deepEqual(await ids(),[2,3,4,5,6]);
  assert.deepEqual((await saved()).removed,[1]);
  await page.click(row(2)+' [data-action=read]');
  await page.clock.setFixedTime(new Date(now+day-1));
  await page.evaluate(()=>inbox.refresh());
  assert.deepEqual(await ids(),[2,3,4,5,6]);
  await page.clock.setFixedTime(new Date(now+day));
  await page.evaluate(()=>inbox.refresh());
  assert.deepEqual(await ids(),[3,4,6]);
  assert.deepEqual((await saved()).read,[3,4,6]);
  await page.close();
  console.log('PASS 访客自动清理只写本浏览器，保留重要、未读和没有等级的旧消息');
}

async function priority(){
  const page=await setup({width:360,height:780},true);
  await page.evaluate(async ({prefs,items})=>{
    window.result={scope:'u1',items,prefs};
    window.inbox=createInbox({viewer:()=>'u1',adult:()=>false,closeMenus(){},icon:()=>document.createElement('i'),
      getJson:async()=>structuredClone(result),
      postJson:async(_,body)=>{
        if(body.action==='read')result.items.find(m=>m.id===body.id).read=true;
        return {ok:true};
      }
    });
    await inbox.start();await inbox.open();
  },{prefs,items});
  const dot='#btnMobileMenu .dot';
  const check=async level=>{
    await page.waitForFunction(([selector,level])=>document.querySelector(selector).dataset.level===level,[dot,level]);
    return page.locator(dot).evaluate(el=>getComputedStyle(el).backgroundColor);
  };
  const error=await check('error');
  await page.click('#inboxImportant');
  await page.click(row(8)+' [data-action=read]');
  const warn=await check('warning');
  assert.equal(await page.innerText('#inboxImportant'),'重要 1');
  assert.equal(await page.locator('#inboxList li').count(),3,'读完仍能回看未解除的故障');
  assert.equal(await page.locator('#inboxList li').first().getAttribute('data-id'),'6');
  await page.evaluate(()=>{result.prefs.muted=['attention'];return inbox.refresh();});
  const normal=await check('info');
  assert.equal(new Set([error,warn,normal]).size,3,'头像提示不能被旧样式统一染红');
  assert.equal(await page.innerText('#inboxImportant'),'重要 1','静音消息仍保留在列表');
  await page.evaluate(()=>{
    result.items=result.items.filter(m=>m.id!==6).map(m=>({...m,level:'info'}));
    return inbox.refresh();
  });
  await page.getByText('暂无重要消息',{exact:true}).waitFor();
  assert.equal(await page.locator('#inboxImportant').getAttribute('aria-pressed'),'true');
  assert.equal(await page.locator('#inboxList li').count(),0);
  await page.click('#inboxAll');
  assert.equal(await page.locator('#inboxList li').count(),8);
  await page.close();
  console.log('PASS 重要未读、系统故障优先、静音、已处理和旧响应兼容');
}

async function seasonCheckExpiry(changed){
  const page=await setup({width:360,height:780},true);
  const deadline=+time('26T07:31');
  await page.evaluate(async ({prefs,deadline,changed})=>{
    const doneAt=deadline-86400000;
    const check={kind:'seasonCheck',id:88,title:'新季检查完成',subtitle:'3 季待处理',read:false,
      at:doneAt,expiresAt:deadline,actionLabel:'处理更新'};
    window.posts=[];window.routes=[];
    window.inbox=createInbox({viewer:()=>'u1',adult:()=>false,closeMenus(){},icon:()=>document.createElement('i'),
      go:t=>routes.push(t),getJson:async()=>structuredClone({scope:'u1',items:[check],prefs}),
      postJson:async(_,body)=>{
        posts.push(body);
        if(body.action==='open'){
          await new Promise(resolve=>window.resumeOpen=resolve);
          check.read=true;
          if(changed){
            delete check.actionLabel;
            return {ok:true,changed:true};
          }
          return {ok:true,target:{kind:'seasonCheck',job:'old-job',expiresAt:deadline}};
        }
        return {ok:true};
      }
    });
    await inbox.start();await inbox.open();
  },{prefs,deadline,changed});
  await page.selectOption('#inboxKind','seasonCheck');
  await page.click(row(88)+' .inbox-action');
  await page.waitForFunction(()=>typeof window.resumeOpen==='function');
  await page.clock.setFixedTime(new Date(deadline));
  await page.evaluate(()=>resumeOpen());
  await page.locator(row(88)+' .inbox-expired').waitFor();
  await hidden(page,row(88)+' .inbox-action');
  assert.equal(await page.locator('#inboxDialog').isVisible(),true);
  assert.equal(await page.innerText('#inboxStatus'),'处理入口已过期');
  assert.equal(await page.getAttribute(row(88)+' .inbox-open','aria-disabled'),'true');
  assert.deepEqual(await page.evaluate(()=>routes),[],'在打开回执送达前满 24 小时，不得跳转');
  assert.deepEqual(await page.evaluate(()=>posts),[{scope:'u1',adult:false,id:88,action:'open'}]);
  await page.close();
  console.log('PASS 新季检查按类筛选、打开回执到达时过期仅标已读',changed?'服务端拒绝跳转':'本机拦截迟到回执');
}

async function pagination(width,height){
  const page=await setup({width,height},true);
  await page.evaluate(async prefs=>{
    window.scope='u1';window.posts=[];window.routes=[];
    window.messages=Array.from({length:21},(_,i)=>({
      id:121-i,kind:i%2?'download':'date',title:(i%2?'山色':'春光')+' · 第 '+(i+1)+' 季',
      subtitle:'更新记录',at:Date.now()-i*60000,read:false,
      level:i===20?'error':i<10?'warning':'info'
    }));
    window.inbox=createInbox({
      viewer:()=>scope,adult:()=>false,closeMenus(){},go:t=>routes.push(t),
      icon:name=>{
        const el=document.createElementNS('http://www.w3.org/2000/svg','svg');
        el.setAttribute('class','icon');el.setAttribute('aria-hidden','true');
        const use=document.createElementNS(el.namespaceURI,'use');
        use.setAttribute('href','#ak-i-'+name);el.append(use);return el;
      },
      getJson:async()=>structuredClone({scope,prefs,items:scope==='u2'?messages.slice(0,10):messages}),
      postJson:async(_,body)=>{
        posts.push(body);
        if(body.action==='read')messages.find(m=>m.id===body.id).read=true;
        if(body.action==='remove')messages=messages.filter(m=>m.id!==body.id);
        if(body.action==='all')messages.forEach(m=>m.read=true);
        return {ok:true,target:{kind:'local',id:body.id}};
      }
    });
    await inbox.start();await inbox.open();
  },prefs);
  const pager=page.getByRole('navigation',{name:'消息翻页'});
  const prev=pager.getByRole('button',{name:'上一页'}),next=pager.getByRole('button',{name:'下一页'});
  const ids=()=>page.locator('#inboxList li').evaluateAll(rows=>rows.map(li=>Number(li.dataset.id)));
  const press=button=>width<681?button.tap():button.click();
  const check=async (current,total,n)=>{
    assert.equal((await ids()).length,n);
    if(total<=1){assert.equal(await pager.count(),0);return;}
    assert.equal(await pager.getByRole('status').innerText(),current+' / '+total);
    assert.equal(await prev.isDisabled(),current===1);assert.equal(await next.isDisabled(),current===total);
    assert(await pager.evaluate(nav=>{
      const p=nav.getBoundingClientRect(),box=nav.parentElement.getBoundingClientRect();
      const body=nav.previousElementSibling.getBoundingClientRect();
      return Math.abs(box.bottom-p.bottom)<2&&body.bottom<=p.top+1&&body.height>0&&
        nav.scrollWidth<=nav.clientWidth+1&&[...nav.querySelectorAll('button')].every(b=>{
          const r=b.getBoundingClientRect();
          return r.width>=44&&r.height>=44&&r.left>=0&&r.right<=innerWidth;
        });
    }),'页脚须固定在列表下方，按钮热区完整');
  };
  await check(1,3,10);
  assert.equal(await page.innerText('#inboxUnread'),'未读 21');
  assert.equal(await page.innerText('#inboxImportant'),'重要 11');
  const body=page.locator('.inbox-body');
  await body.evaluate(b=>b.scrollTop=b.scrollHeight);
  await press(next);await check(2,3,10);
  assert.equal(await body.evaluate(b=>b.scrollTop),0);
  assert.deepEqual(await ids(),[111,110,109,108,107,106,105,104,103,102]);
  if(process.env.INBOX_SCREENSHOTS)await page.screenshot({path:process.env.INBOX_SCREENSHOTS+'/inbox-page-'+engine.name()+'-'+width+'.png'});
  await page.click('#inboxPrefsToggle');await hidden(page,'.inbox-pager');
  await page.evaluate(()=>{messages[0].subtitle='已更新';return inbox.refresh();});
  await hidden(page,'.inbox-pager');
  await page.click('#inboxBack');await check(2,3,10);
  await press(prev);await check(1,3,10);
  await press(next);await page.fill('#inboxQuery','春光');await check(1,2,10);
  await press(next);await check(2,2,1);
  await page.selectOption('#inboxKind','download');await check(1,0,0);
  await page.click('#inboxClear');await check(1,3,10);
  await page.click('#inboxImportant');await check(1,2,10);
  assert.equal((await ids())[0],101,'先按优先级排完整列表再分页');
  await press(next);assert.deepEqual(await ids(),[112]);
  await page.click('#inboxUnread');await check(1,3,10);
  assert.deepEqual(await page.evaluate(()=>posts),[]);
  await press(next);await press(next);await check(3,3,1);
  await page.click(row(101)+' .inbox-read');await check(2,2,10);
  assert.equal(await page.innerText('#inboxUnread'),'未读 20');
  await page.click('#inboxAll');await press(next);await press(next);
  await page.click(row(101)+' .inbox-remove');await check(2,2,10);
  await page.click('#inboxReadAll');await check(2,2,10);
  assert.deepEqual(await page.evaluate(()=>posts.at(-1)),{scope:'u1',adult:false,action:'all',through:121});
  assert.equal(await page.innerText('#inboxUnread'),'未读 0');
  await page.click(row(111)+' .inbox-open');await hidden(page,'#inboxDialog');
  assert.deepEqual(await page.evaluate(()=>routes),[{kind:'local',id:111}]);
  await page.evaluate(()=>inbox.open());await check(1,2,10);
  await press(next);
  await page.evaluate(async()=>{scope='u2';await inbox.reset();await inbox.open();});
  await check(1,1,10);
  assert.equal(await page.locator('.inbox-page-count').textContent(),'');
  await page.evaluate(async()=>{
    scope='guest';await inbox.reset();await inbox.open();
    document.documentElement.style.fontSize='200%';
  });
  await check(1,2,10);
  await page.evaluate(()=>document.documentElement.style.fontSize='');
  await next.focus();await page.keyboard.press('Enter');await check(2,2,10);
  assert(await prev.evaluate(b=>b===document.activeElement),'末页焦点移至可操作按钮');
  await page.click('#inboxReadAll');
  assert.equal(await page.innerText('#inboxUnread'),'未读 0');
  assert.equal(await page.evaluate(()=>JSON.parse(localStorage.hg_inbox_guest_v1).read.length),20);
  assert(!await page.evaluate(()=>posts.some(p=>p.scope==='guest')));
  await page.evaluate(async()=>{
    scope='u1';
    messages.push({id:100,kind:'seasonCheck',title:'检查完成',subtitle:'待处理',read:false,
      at:Date.now()-86400000+60000,expiresAt:Date.now()+60000,actionLabel:'处理更新'});
    await inbox.reset();await inbox.open();
  });
  await press(next);await page.clock.setFixedTime(time('26T07:31'));await press(next);
  await check(3,3,1);
  await page.locator(row(100)+' .inbox-expired').waitFor();
  assert.equal(await page.locator('.inbox-action').count(),0,'翻页不恢复已满 24 小时的入口');
  await page.close();
  console.log('PASS',engine.name(),width+'×'+height,'消息翻页、页脚、全量筛选和计数、末页回退、批量已读、跳转和切换账号');
}

async function layout(width,height){
  const page=await setup({width,height});
  const mobile=width<=680;
  const avatar=page.locator(mobile?'#btnMobileMenu':'#btnMenuAccount');
  const launch=page.locator(mobile?'#mobileProfile [data-profile-action="btnInbox"]':'#btnInbox');
  const dialog=page.locator('#inboxDialog');
  const tap=el=>mobile?el.tap():el.click();
  const open=async()=>{
    await tap(avatar);
    await tap(launch);
    await page.locator(row(1)).waitFor();
    assert.equal(await dialog.evaluate(el=>el.contains(document.activeElement)),true);
  };
  const fits=async()=>{
    const failures=await dialog.evaluate(d=>{
      const failures=[];
      for(const el of [d,...d.querySelectorAll('button,input:not([type=checkbox]),select,ol,li,label')]){
        const {width:w,height:h}=el.getBoundingClientRect();
        if(!w||!h)continue;
        if(el.scrollWidth>el.clientWidth+2||el.matches('button,input,select,label')&&(w<44||h<44))failures.push([el.id||el.className,w,h,el.scrollWidth,el.clientWidth]);
      }
      return failures;
    });
    assert.deepEqual(failures,[],'热区及横向溢出');
  };
  const screenshot=async name=>{
    if(process.env.INBOX_SCREENSHOTS)await page.screenshot({path:process.env.INBOX_SCREENSHOTS+'/m4-inbox-'+engine.name()+'-'+width+'-'+name+'.png',animations:'disabled'});
  };
  await page.locator('#grid .card').first().waitFor();
  await avatar.locator('.dot').waitFor();
  assert.doesNotMatch(await avatar.evaluate(el=>el.outerHTML),/山色入梦|仅限分级剧|\d+\s*条/);
  await open();
  if(mobile){
    const box=await dialog.boundingBox();
    assert.equal(Math.round(box.width),width);
    assert.equal(Math.round(box.height),height);
    const positions=await dialog.locator('li').evaluateAll(rows=>rows.map(li=>{
      const at=sel=>li.querySelector(sel).getBoundingClientRect(),top=at('.inbox-meta').top;
      return [at('time').left,at('time').top-top,at('strong').left,at('strong').top-top,at('.inbox-remove').left];
    }));
    assert.equal(positions.length,9);
    assert.deepEqual(positions,positions.map(()=>positions[0]),'九类消息的日期、标题和操作对齐');
    assert.ok(positions[0][1]<5,'窄屏时间跟随类型标签，不单独换行');
    assert.equal(await dialog.locator('.inbox-actions button:visible').evaluateAll(buttons=>
      new Set(buttons.map(b=>b.getBoundingClientRect().top)).size),1,'所有常用筛选和已读操作同排');
    const current=page.locator(row(1)+' time'),older=page.locator(row(9)+' time');
    assert.equal(await current.innerText(),'12月26日 06:30');
    assert.equal(await older.innerText(),'2025年12月26日');
    assert.equal(await current.getAttribute('aria-label'),'2026年12月26日 06:30');
    assert.equal(await older.getAttribute('aria-label'),'2025年12月26日 06:22');
  }
  await fits();await screenshot('list');
  await page.click('#inboxImportant');
  assert.equal(await page.locator('#inboxList li').count(),3);
  await fits();await screenshot('important');
  await page.click('#inboxAll');
  await page.fill('#inboxQuery','山色');
  assert.equal(await page.locator('#inboxList li').count(),2);
  await page.selectOption('#inboxKind','date');
  assert.equal(await page.locator('#inboxList li').count(),1);
  await page.click(row(2)+' [data-action=read]');
  await page.click('#inboxUnread');
  await hidden(page,row(2));
  await page.click('#inboxPrefsToggle');
  await page.locator('#inboxPrefs').waitFor();
  await fits();await screenshot('prefs');
  const auto=page.getByRole('switch',{name:'自动清理已读消息'});
  await tap(auto);
  const keep=dialog.getByLabel('已读消息保留天数');
  assert.equal(await keep.inputValue(),'30');
  assert.match(await page.innerText('#inboxRetentionHelp'),/本浏览器.*重要消息和未读消息/);
  const save=await page.locator('#inboxSave').boundingBox();
  assert(save.y>=0&&save.y+save.height<=height,'输入保留天数时保存按钮始终可见');
  await fits();await screenshot('auto');
  for(const value of ['','0','1.5','3651']){
    await keep.fill(value);
    assert(!await keep.evaluate(el=>el.checkValidity()));
  }
  await page.click('#inboxSave');
  assert(await page.isVisible('#inboxPrefs'));
  await keep.fill('14');
  assert(await keep.evaluate(el=>el.checkValidity()));
  await page.keyboard.press('Escape');
  await hidden(page,'#inboxPrefs');
  await page.locator('#inboxDialog[open]').waitFor();
  await page.keyboard.press('Escape');
  await hidden(page,'#inboxDialog');
  assert(await avatar.evaluate(el=>document.activeElement===el),'退出后焦点回头像');
  await open();
  await page.click('#inboxPrefsToggle');
  assert.equal(await auto.getAttribute('aria-checked'),'false','返回时不保存自动清理规则');
  await page.goBack();
  await hidden(page,'#inboxPrefs');
  await page.locator('#inboxDialog[open]').waitFor();
  await page.goBack();
  await hidden(page,'#inboxDialog');
  assert.equal(page.url(),base+'/');
  await page.reload();
  await open();
  assert.equal(await page.locator(row(2)+' [data-action=read]').count(),0);
  await page.click('#inboxReadAll');
  await avatar.locator('.dot').waitFor({state:'hidden'});
  await page.click('#inboxCleanup');
  await page.selectOption('#inboxCleanupAge','all');
  await page.click('#inboxCleanupReview');
  await page.locator('#inboxCleanupPreview').waitFor();
  await page.goBack();
  await page.locator('#inboxCleanupFilters').waitFor();
  assert.equal(await page.inputValue('#inboxCleanupAge'),'all');
  await page.goBack();
  await page.locator('#inboxFeed').waitFor();
  assert.equal(await page.locator('#inboxList li').count(),items.length,'浏览器逐层返回不执行清理');
  await page.evaluate(()=>document.documentElement.style.fontSize='200%');
  await fits();
  await page.click('#inboxBack');
  await hidden(page,'#inboxDialog');
  assert.equal(await page.evaluate(()=>asked),0);
  await page.close();
  console.log('PASS',engine.name(),width+'×'+height,'入口、筛选、访客刷新、键盘与历史返回、热区与缩放');
}
try{
  await isolated();
  await guestCleanup();
  await priority();
  await seasonCheckExpiry(false);
  await seasonCheckExpiry(true);
  for(const size of [[320,568],[390,844],[1440,900]])await pagination(...size);
  for(const size of [[320,568],[360,800],[390,844],[768,1024],[1024,768],[1440,900]])await layout(...size);
  assert.deepEqual(external,[],'站外请求');
  assert.deepEqual(writes,[],'访客标记不得写入服务端');
  assert.deepEqual(errors,[]);
  console.log('PASS 站外请求与浏览器授权 0 次');
}finally{await browser.close();}
