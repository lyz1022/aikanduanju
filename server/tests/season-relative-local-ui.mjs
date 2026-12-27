// node server/tests/season-relative-local-ui.mjs [--webkit]
// 使用本地网页和内存中的模拟接口。播放器入口只观察实参，不访问媒体，不执行删除。
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {chromium,webkit} from 'playwright-core';

const origin='http://127.0.0.1:18994',web=fileURLToPath(new URL('../../web/',import.meta.url));
const source='hongguo',seriesId='9000000001',title='季内编号样本';
const engine=process.argv.includes('--webkit')?webkit:chromium;
const browser=await engine.launch(engine===chromium?{channel:'chrome'}:{});
const hint='文件按原集号显示';

function sample(mode,compact){
  const current=mode==='online'?201:mode==='next'?349:350;
  const mark={at:900000,pos:mode==='next'?100:24,dur:100};
  const episodes=Array.from({length:199},(_,i)=>{
    const n=200+i,ready=n!==201&&n!==202;
    return {number:n,id:'e'+n,name:'第 '+n+' 集',displayNumber:i+1,bytes:1024,
      status:ready?'ready':n===201?'cleaned':'missing',
      ...(ready&&{file:'/sample/'+n+'.mp4',diskName:'样本.S01E'+n+'.mp4'}),
      ...(n===current&&mark)};
  });
  if(mode==='invalid'){
    delete episodes[0].displayNumber;
    episodes[1].displayNumber=0;
    episodes[2].displayNumber='3';
    episodes[3].displayNumber=75; // 展示只按传入的字段，不得自行按位置计算。
  }
  const item={source,seriesId,groupId:'group',title,seriesName:title,season:1,ready:197,total:199,
    facts:{displayTotal:199,playable:197},bytes:197*1024,seasonRelative:mode!=='ordinary',episodes};
  if(!compact)return item;
  const keep=episodes.filter(ep=>[200,201,current,current+1].includes(ep.number));
  const pack=e=>[e.id,e.number,e.name,e.displayNumber];
  return {...item,compact:true,resume:{id:'e'+current,...mark},
    episodes:keep.filter(e=>e.status==='ready').map(pack),cleaned:keep.filter(e=>e.status==='cleaned').map(pack)};
}
async function check(width,height){
  const page=await browser.newPage({viewport:{width,height},isMobile:width<600,hasTouch:width<1200,serviceWorkers:'block'});
  page.setDefaultTimeout(6500);
  const errors=[],requests=[];
  page.on('pageerror',err=>errors.push(err.message));
  await page.addInitScript(()=>{
    let create;
    window.calls=[];
    Object.defineProperty(window,'createOffline',{get:()=>create,set:fn=>{
      create=deps=>fn({...deps,play(s,ep,pos){
        window.calls.push({source:s.source,series:s.seriesId,flag:s.seasonRelative,
          identity:s.episodes.includes(ep),id:ep.id,number:ep.number,displayNumber:ep.displayNumber,name:ep.name,pos});
      }});
    }});
  });
  let mode='local';
  await page.route('**/*',route=>{
    const req=route.request(),u=new URL(req.url()),p=u.pathname;
    if(u.origin!==origin){errors.push('意外外部请求');return route.abort();}
    const send=json=>route.fulfill({json});
    if(p==='/health')return send({ok:true,tokenRequired:false,managementEnabled:true,version:'2.4.0'});
    if(p==='/api/sources')return send({active:source,sources:[{id:source,name:'红果短剧',builtin:true}]});
    if(p==='/api/offline'||p==='/api/offline/shelf'){
      const shelf=p.endsWith('/shelf')||u.searchParams.get('view')==='shelf';
      return send({canManage:true,shelf,items:[sample(mode,shelf)]});
    }
    if(p==='/api/offline/preview'||p==='/api/downloads/storage-budget'){
      requests.push({p,body:req.postDataJSON()});
      return send({count:1,token:'fixture',bytes:1024});
    }
    if(p.startsWith('/api/')){
      if(req.method()!=='GET'&&p.startsWith('/api/offline/'))errors.push(p);
      return send({ok:true,items:[],classes:[]});
    }
    const file=web+(p==='/'?'index.html':p.slice(1));
    return existsSync(file)?route.fulfill({path:file}):route.abort();
  });
  const root=page.locator('#offlinePage'),btn=name=>root.getByRole('button',{name,exact:true});
  const cell=n=>root.locator('.of-episodes [data-number="'+n+'"]');
  const jump=root.getByLabel('跳转到集号');
  const options=()=>jump.locator('option').allTextContents();
  const open=async(next,path='')=>{
    mode=next;
    await page.goto(origin+'/?sample='+mode+'#offline'+path);
    await root.locator(path?'.of-episodes':'.of-grid article').first().waitFor();
  };
  const detail=async()=>{await root.locator('.of-name').click();await jump.waitFor();};
  const called=async(n,pos)=>{
    const last=await page.evaluate(()=>window.calls.at(-1));
    assert.deepEqual(last,{source,series:seriesId,flag:true,identity:true,id:'e'+n,
      number:n,displayNumber:n-199,name:'第 '+n+' 集',pos});
  };
  try{
    await open('local');
    assert.equal(await root.locator('.of-continue').textContent(),'续看 第151集');
    assert.match(await root.locator('.of-cover').getAttribute('aria-label'),/续看第 151 集/);
    await detail();
    await btn('续看第 151 集').click();await called(350,24);
    assert.deepEqual(await options(),['1–50','51–100','101–150','151–199']);
    assert.equal(await cell(350).getAttribute('aria-current'),'true');
    assert.equal(await cell(398).textContent(),'199');
    assert.match(await cell(398).getAttribute('aria-label'),/^第 199 集 · 本地可播/);
    await btn('上一页').click();
    assert.equal(await cell(300).textContent(),'101');
    await jump.selectOption('0');
    assert.equal(await cell(200).textContent(),'1');
    assert.equal(await cell(201).textContent(),'2在线');
    assert.equal(await root.getByText(hint).count(),0);
    await cell(200).click();await called(200,0);
    await cell(201).click();await called(201,0);
    await btn('选择分集').click();
    assert.equal(await cell(200).textContent(),'200');
    await root.getByText(hint).waitFor();
    assert.deepEqual(await options(),['200–249','250–299','300–349','350–398']);
    await cell(200).click();await btn('删除所选 1 集').click();
    const dialog=page.locator('.of-dialog[open]');
    await dialog.getByText(/第 200 集/).waitFor();
    assert.deepEqual(requests.at(-1).body.groups,[{source,seriesId,ids:['e200']}]);
    await dialog.getByRole('button',{name:'取消',exact:true}).click();
    await btn('取消选择').click();await cell(201).click();
    const budget=page.waitForRequest(r=>r.url().endsWith('/api/downloads/storage-budget'));
    await btn('下载所选 1 集').click();await budget;
    await dialog.getByText(/第 201 集/).waitFor();
    assert.deepEqual(requests.at(-1).body.ids,['e201']);
    await dialog.getByRole('button',{name:'返回',exact:true}).click();
    await btn('退出选择').click();
    assert.equal(await cell(200).textContent(),'1');
    await root.locator('.of-tabs button').filter({hasText:'查缺补集'}).click();
    await root.getByText(hint).waitFor();
    await root.locator('.of-content').getByText('第 202 集',{exact:true}).waitFor();
    await btn('文件管理').click();
    await root.getByText(hint).waitFor();
    await btn('查看目录').click();
    await dialog.getByText('样本.S01E200.mp4',{exact:true}).waitFor();
    await open('online');
    assert.equal(await root.locator('.of-continue').textContent(),'续看 第2集');
    await detail();await btn('在线续看第 2 集').click();await called(201,24);
    await open('next');
    assert.equal(await root.locator('.of-continue').textContent(),'续看 第151集');
    await open('linked','/detail?source=hongguo&seriesId='+seriesId+'&number=398');
    assert.equal(await root.locator('.of-located').textContent(),'199');
    await open('ordinary');await detail();
    assert.equal(await cell(350).textContent(),'350');
    await btn('选择分集').click();
    assert.equal(await root.getByText(hint).count(),0);
    await open('invalid');await detail();await jump.selectOption('0');
    assert.deepEqual(await root.locator('.of-episodes button').evaluateAll(a=>a.slice(0,4).map(e=>e.textContent)),
      ['200','201在线','202','75']);
    assert.deepEqual(errors,[]);
    console.log('PASS',engine.name(),width+'×'+height,'季内号、紧凑书架、续看及翻页，原号文件管理/删除预览/下载，播放器接收原始对象');
  }finally{await page.close();}
}
try{
  for(const size of [[390,844],[1024,768],[1440,900]])await check(...size);
}finally{await browser.close();}
