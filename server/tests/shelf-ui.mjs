// node server/tests/shelf-ui.mjs。模拟片库和延迟响应，所有网络请求均在本机拦截。
import {chromium} from 'playwright-core';
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {existsSync} from 'node:fs';

const web=fileURLToPath(new URL('../../web/',import.meta.url));
const origin='http://localhost:18904';
async function check(browser,width) {
  const page=await browser.newPage({viewport:{width,height:820},serviceWorkers:'block'});
  const errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  page.setDefaultTimeout(3500);
  await page.route('**/*',route=>{
    const url=new URL(route.request().url());
    if(url.origin!==origin)return route.abort();
    if(url.pathname==='/')return route.fulfill({contentType:'text/html',body:
      '<!doctype html><meta charset="UTF-8"><div id="offlinePage"></div><script src="/title-search.js"></script><script src="/offline.js"></script>'});
    const path=web+url.pathname.slice(1);
    return existsSync(path)?route.fulfill({path}):route.abort();
  });
  await page.goto(origin);
  await page.evaluate(async()=>{
    const season=(seriesName,seriesId,season=1,source='hongguo')=>({
      seriesId,source,seriesName,title:seriesName,season,groupId:seriesName,bytes:4096,tags:['悬疑'],
      desc:seriesName+' 第'+season+'季简介',
      episodes:[1,3,4].map(n=>({id:seriesId+'-'+n,number:n,name:'第 '+n+' 集',status:'ready',
        file:'/verified/'+seriesId+'/'+n,bytes:100,cleanable:false}))
    });
    const first=season('甲剧','A'),second=season('甲剧','B',2);
    first.total=300;first.facts={displayTotal:3,playable:3,reason:'confirmed'};second.total=4;second.mediaState='pending';
    second.episodes.push({id:'B-5',number:5,status:'missing',file:''});
    Object.assign(second.episodes[1],{at:100,pos:15,dur:60});
    const another=season('乙剧','C'),adult=season('隐藏样本','D',1,'huangguo');
    const merged={...season('长片','E'),episodes:[],merged:{id:'merged',name:'合并长视频',file:'/verified/merged'}};
    Object.assign(another,{triage:{kind:'wait',reason:'gap',target:'check'},availability:'partial',sourceReport:{gaps:[2]},
      lastSuccessAt:1800000000000,nextCheckAt:1800003600000,calendarNextAt:1800007000000});
    const full=[first,second,another,adult,merged];
    const shelf=full.map(({episodes,merged,desc,...s})=>({...s,ready:episodes.filter(e=>e.file).length,
      episodes:episodes.filter(e=>e.file).map(e=>[e.id,e.number,'']),merged:merged&&{id:merged.id,name:merged.name},
      gaps:episodes.filter(e=>!e.file).length,resume:episodes.find(e=>e.pos)}));
    shelf[1].resume={id:'B-3',at:100,pos:15,dur:60};
    window.records={requests:[],plays:[],messages:[],writes:[],history:[],delay:false,requestsPending:[],mismatch:false};
    window.reviews=[];
    window.plan={pending:true,revision:'b'.repeat(64),changes:[
      {id:'C-1',from:1,to:1,oldFile:'1.mp4',newFile:'1.mp4'},
      {id:'C-3',from:3,to:2,oldFile:'<i>3</i>.mp4',newFile:'2.mp4'}
    ]};
    window.eligible=true;
    window.lib=window.createOffline({
      adultEnabled:()=>window.eligible,
      history:()=>records.history, cover:()=>document.createElement('img'),
      toast:msg=>records.messages.push(msg),
      postJson:async (path,payload)=>{
        if(path==='/api/offline/audit'){
          const cmd=payload.command;
          records.audit??=[];records.audit.push(cmd);
          return {status:({start:'running',pause:'paused',resume:'done'})[cmd]||'idle',
            done:cmd==='resume'?1:0,total:1,items:cmd==='resume'?[{seriesId:'A',source:'hongguo',season:1,
              previous:300,verified:3,status:'verified',message:'分季文件已核实'}]:[]};
        }
        records.writes.push([path,payload]);
        if(path==='/api/downloads/order'){
          another.episodes[1].number=2;
          records.override=null;
          return {ok:true,changed:1};
        }
      },
      play:(s,ep,pos)=>records.plays.push([s.seriesId,ep.file,pos,s.episodes.some(e=>Array.isArray(e)||!e.status)]),
      getJson:async (path,params)=>{
        if(path==='/api/downloads/order'){
          reviews.push(params);
          if(records.fail)throw new Error('网络中断');
          return records.plan||plan;
        }
        records.requests.push([path,params?.view||'full',params?.seriesId||'']);
        const base={settings:{},storage:{},canManage:!records.readOnly};
        if(params?.view==='shelf')return {...base,shelf:true,items:structuredClone(shelf)};
        if(params?.view==='storage')return {storageCheck:true,items:[]};
        if(params?.view==='season'){
          if(records.delay)await new Promise(resolve=>records.requestsPending.push(resolve));
          const verified=structuredClone(records.mismatch?another:full.find(s=>s.seriesId===params.seriesId));
          if(records.missing===verified.seriesId)
            verified.episodes.forEach(ep=>Object.assign(ep,{status:'missing',file:''}));
          if (records.override) Object.assign(verified,records.override);
          return {items:[verified]};
        }
        return {...base,items:structuredClone(full)};
      }
    });
    await lib.open();
  });
  const records=()=>page.evaluate(()=>window.records.requests.map(([,mode,id])=>id||mode));
  const results=()=>page.evaluate(()=>window.records.plays);
  const card=name=>page.locator('.of-grid article').filter({hasText:name});
  const tap=(name,what='.of-cover')=>card(name).locator(what).click();
  const button=label=>page.getByRole('button',{name:label,exact:true});
  const release=()=>page.evaluate(async()=>{
    records.delay=false;
    for(const done of records.requestsPending.splice(0))done();
    await new Promise(resolve=>requestAnimationFrame(()=>resolve()));
  });
  const open=()=>page.evaluate(()=>lib.open());
  assert.deepEqual(await records(),['shelf']);
  assert.equal(await page.locator('.of-grid article').count(),3);
  assert.doesNotMatch(await card('甲剧').textContent(),/查缺|资料待补|片源暂缺/);
  assert.equal(await card('甲剧').locator('.of-name .of-badge').count(),1);
  assert.equal(await card('乙剧').locator('.of-badge').count(),0);
  assert.deepEqual(await card('甲剧').locator('.of-facts span').allTextContents(),['2 季','7 集']);
  assert.doesNotMatch(await card('甲剧').innerText(),/本地\s*\d+\s*集/);
  assert.equal(await card('甲剧').locator('.of-facts + .of-continue').innerText(),'续看 第2季第3集');
  assert.deepEqual(await card('乙剧').locator('.of-facts span').allTextContents(),['1 季','3 集']);
  assert.equal(await card('乙剧').locator('.of-badge').count(),0,'等待来源不显示人工待办');
  assert.equal(await page.getByText('需处理 1 部',{exact:true}).count(),1);
  await button('筛选').click();await button('等待更新').click();await button('应用筛选').click();
  assert.equal(await card('乙剧').count(),1);assert.equal(await card('甲剧').count(),0);
  await button('需处理 1 部').click();
  assert.deepEqual(errors,[]);
  assert.equal(await card('甲剧').count(),1);assert.equal(await card('乙剧').count(),0);
  await button('需处理 1 部').click();
  assert.equal(await card('乙剧').locator('.of-continue').count(),0);
  await tap('甲剧');
  assert.deepEqual(await results(),[['B','/verified/B/3',15,false]]);
  await tap('甲剧','.of-name');
  assert.equal(await page.locator('.of-plot').textContent(),'甲剧 第2季简介');
  assert.match(await page.locator('.of-issues').innerText(),/1 集文件缺失或异常/);
  assert.match(await page.locator('.of-issues').innerText(),/本季资料待补/);
  await page.locator('.of-issues button').filter({hasText:'查缺补集'}).click();
  await page.waitForSelector('.of-detail[data-tab=check]');
  await button('选集').click();
  await button('第 1 季').click();
  assert.equal(await page.locator('.of-plot').textContent(),'甲剧 第1季简介');
  assert.deepEqual(await records(),['shelf','B','A']);
  await page.evaluate(()=>lib.resumeList());
  assert.equal((await records()).at(-1),'A');
  assert.equal(await page.locator('.of-plot').textContent(),'甲剧 第1季简介');
  await open();
  await tap('长片');
  assert.deepEqual((await results()).at(-1),['E','/verified/merged',0,false]);
  await page.evaluate(()=>{records.history=[{source:'hongguo',id:'A',epName:'第 1 集',pos:59,dur:60,at:120}];});
  await open();
  await tap('甲剧');
  await page.locator('.of-detail[data-tab=check]').waitFor();
  assert.equal((await results()).length,2,'第 2 集缺失不能自动跳到第 3 集');
  await page.evaluate(()=>{records.history[0].epName='第 3 集';});
  await open();await tap('甲剧');
  assert.deepEqual((await results()).at(-1),['A','/verified/A/4',0,false]);
  // 同一季连点按最后意图执行。跨季、隐藏和离开页面全部作废旧结果。
  await open();
  await page.evaluate(()=>{records.delay=true;});
  await tap('乙剧');await tap('乙剧','.of-name');
  assert.equal(await page.evaluate(()=>records.requestsPending.length),1);
  await release();
  assert.equal(await page.locator('.of-plot').textContent(),'乙剧 第1季简介');
  await open();
  await page.evaluate(()=>{records.delay=true;});
  await tap('乙剧');await tap('甲剧','.of-name');
  await page.evaluate(()=>records.requestsPending.pop()());
  await release();
  assert.equal(await page.locator('.of-plot').textContent(),'甲剧 第1季简介');
  await open();
  await page.locator('.of-visibility').click();
  await page.evaluate(()=>{records.delay=true;});
  await tap('隐藏样本');await page.locator('.of-visibility').click();await release();
  assert.equal(await card('隐藏样本').count(),0);
  await page.evaluate(()=>{records.delay=true;});
  await tap('乙剧');await page.evaluate(()=>lib.close());await release();
  assert.equal((await results()).length,3);
  await open();
  await page.evaluate(()=>{records.mismatch=true;});
  await tap('甲剧');
  assert.equal((await results()).length,3);
  assert.equal(await page.evaluate(()=>records.messages.length),1);
  await page.evaluate(()=>{records.mismatch=false;});
  await tap('甲剧');
  assert.equal((await results()).length,4);
  // 摘要中的续播季刚在盘上移除。只显示该季查缺，其他季度仍可选择，绝不自动改播。
  await page.evaluate(()=>{records.missing='A';});
  await open();
  await tap('甲剧');
  assert.match(await page.locator('.of-detail .of-feedback').textContent(),/暂无可播放/);
  assert.equal((await results()).length,4);
  await button('第 2 季').click();
  assert.equal(await page.locator('.of-plot').textContent(),'甲剧 第2季简介');
  await button('返回本地观看').click();
  await page.locator('.of-grid').waitFor();
  assert.match(await card('甲剧').textContent(),/第 ?2 ?季.*续看第 3 集/);
  const prior=await records();
  await button('批量管理').click();
  await button('全选当前结果').waitFor();
  assert.deepEqual(await records(),prior,'批量选择使用已加载的索引，入口不读盘');
  await page.evaluate(async()=>{
    records.missing=null;
    history.replaceState(null,'','#offline/detail?source=hongguo&seriesId=C&tab=files&start=0');
    await lib.open({restore:true});
  });
  assert.equal(await page.locator('.of-plot').textContent(),'乙剧 第1季简介');
  assert.deepEqual((await records()).slice(-2),['shelf','C']);
  await button('返回本地观看').click();
  await page.locator('.of-grid').waitFor();
  await page.locator('.of-visibility').click();
  await page.getByRole('searchbox').fill('乙剧');
  await tap('乙剧');
  assert.deepEqual((await results()).at(-1),['C','/verified/C/1',0,false]);
  await page.evaluate(()=>lib.resumeList());
  assert.equal((await records()).at(-1),'shelf');
  assert.equal(await page.getByRole('searchbox').inputValue(),'乙剧');
  assert.equal(await page.locator('.of-visibility').getAttribute('aria-pressed'),'false');
  await tap('乙剧');
  assert.equal((await records()).at(-1),'C');
  assert.deepEqual((await results()).at(-1),['C','/verified/C/1',0,false]);
  await open();
  await button('空间管理').click();
  await page.locator('.of-storage').waitFor();
  assert.equal((await records()).at(-1),'storage');
  await button('片库核验').click();
  await button('开始核验').click();await button('暂停核验').click();await button('继续核验').click();
  await page.getByText('分季文件已核实',{exact:false}).first().waitFor();
  assert.match(await page.locator('dialog[open]').textContent(),/300.*3 集/);
  assert.deepEqual(await page.evaluate(()=>records.audit),['status','start','pause','resume']);
  await page.locator('dialog[open] button[aria-label="关闭"]').click();
  await open();
  await button('刷新本地列表').click();
  assert.equal((await records()).at(-1),'full');
  // 只有文件管理可核对顺序。自动核对只读，取消时不重载，确认后只刷新本季。
  const review=button('核对顺序'),confirm=button('确认调整分集顺序');
  const order=page.locator('.of-order');
  const files=async()=>{
    await open();
    await tap('乙剧','.of-name');
    assert.equal(await order.count(),0);
    await button('查缺补集').click();
    assert.match(await page.locator('#offlinePage').innerText(),/最近成功.*下次订阅检查.*排期复查/);
    assert.equal(await order.count(),0);
    await button('文件管理').click();
  };
  await files();
  assert.deepEqual(await page.evaluate(()=>reviews),[]);
  await page.evaluate(()=>{records.fail=true;});
  await review.click();
  assert.match(await order.textContent(),/原顺序保持不变/);
  assert.equal(await confirm.count(),0);
  await page.evaluate(()=>{records.fail=false;records.plan={...plan,revision:''};});
  await review.click();
  assert.equal(await confirm.count(),0);
  await page.evaluate(()=>{records.plan={pending:false,note:'无需调整',changes:[]};records.override={orderWatch:true};});
  await files();
  await order.getByText('无需调整').waitFor();
  assert.equal(await confirm.count(),0);
  await page.evaluate(()=>{records.plan=null;records.override={orderPending:true,orderWatch:true};});
  await files();
  await confirm.waitFor();
  assert.deepEqual(await page.evaluate(()=>reviews.at(-1)),{source:'hongguo',id:'C'});
  assert.equal(await order.locator('li').count(),1);
  assert.deepEqual(await order.locator('li>div').allTextContents(),['原第 3 集<i>3</i>.mp4','新第 2 集2.mp4']);
  assert.equal(await order.locator('i').count(),0);
  assert.equal(await page.locator('dialog[open]').count(),0);
  const before=await records();
  await button('取消').click();
  assert.equal(await confirm.count(),0);
  assert.deepEqual(await records(),before);
  assert.deepEqual(await page.evaluate(()=>records.writes),[]);
  await review.click();
  await confirm.click();
  await page.getByText('已更新本季分集顺序。').waitFor();
  assert.deepEqual(await page.evaluate(()=>records.writes),[
    ['/api/downloads/order',{source:'hongguo',id:'C',revision:'b'.repeat(64)}]
  ]);
  assert.deepEqual(await records(),[...before,'C']);
  assert.equal(await button('文件管理').getAttribute('aria-pressed'),'true');
  await button('选集').click();
  assert.deepEqual(await page.locator('.of-episodes button').allTextContents(),['1','2','4']);
  const count=await page.evaluate(()=>reviews.length);
  for (const options of [{recovered:true},{external:true},{active:true},{readOnly:true}]) {
    await page.evaluate(flags=>{records.override={orderPending:true,orderWatch:true,...flags};records.readOnly=flags.readOnly;},options);
    await files();
    assert.equal(await confirm.count()+await review.count(),0);
  }
  await page.evaluate(()=>{records.override={orderPending:true,orderWatch:true};records.readOnly=false;});
  await open();
  const eye=page.locator('.of-visibility');
  if (await eye.getAttribute('aria-pressed')==='true') await eye.click();
  await tap('隐藏样本','.of-name');
  await button('文件管理').click();
  assert.equal(await order.count(),0);
  assert.equal(await page.evaluate(()=>reviews.length),count);
  // 总开关关闭后，重建同一实例也要从已显示的隐藏详情退回普通列表。
  await page.evaluate(async()=>{window.eligible=false;await lib.refresh();});
  assert.equal(await eye.count(),0);
  assert.equal(await card('隐藏样本').count(),0);
  assert.equal(await page.locator('.of-detail').count(),0);
  await page.evaluate(async()=>{window.eligible=true;await lib.open();});
  assert.equal(await eye.getAttribute('aria-pressed'),'true');
  assert.equal(await card('隐藏样本').count(),0);
  await eye.click();
  assert.equal(await card('隐藏样本').count(),1);
  assert.equal(await page.evaluate(()=>records.writes.length),1);
  // 查看说明只展示核验依据和可选操作，不直接提交修复或切到文件管理。
  for(const [report,title,help] of [
    [{verified:129,listed:130},'目录标注 130 集，已核实 129 集','无法确定缺哪一集'],
    [{gaps:[4]},'第 4 集片源暂缺，本地可播','无需补集'],
    [undefined,'平台目录待核实','尚未确认具体缺集编号']
  ]){
    await page.evaluate(sourceReport=>{records.override={availability:'partial',sourceReport};},report);
    await open();
    await tap('乙剧','.of-name');
    const entry=page.locator('.of-issues button').filter({hasText:'查看说明'});
    assert((await entry.innerText()).includes(title));
    await entry.click();
    const panel=page.locator('.of-detail[data-tab=check] .of-source-note');
    assert((await panel.innerText()).includes(help));
    assert.equal(await button('快速检查').count(),1);
    assert.equal(await button('补本集').count(),0);
  }
  await page.evaluate(()=>{records.override={availability:'partial',autoFill:true,sourceReport:{gaps:[148]},
    episodes:[{number:1,id:'C-1',status:'ready',file:'1.mp4'},{number:148,id:'gap:148',status:'unavailable'}]};});
  await open();
  await tap('乙剧','.of-name');
  await page.locator('.of-issues button').filter({hasText:'第 148 集片源暂缺'}).click();
  assert.match(await page.locator('.of-source-note').innerText(),/订阅巡检/);
  assert.equal(await button('补本集').count(),0);
  assert.equal(await page.evaluate(()=>records.writes.length),1);
  assert.deepEqual(errors,[]);
  console.log('PASS',width,'本地观看摘要、按季核验、隐藏范围、乱序响应、管理入口与分集顺序核对');
  await page.close();
}

const browser=await chromium.launch({channel:'chrome',headless:true});
try{for(const width of [1120,390])await check(browser,width);}
finally{await browser.close();}
