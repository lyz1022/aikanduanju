// 真实网页、本机模拟接口。两个窗口宽度下核对批量下载、订阅、合并与画质升级。
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {chromium,webkit} from 'playwright-core';

const origin='http://localhost:18914',web=fileURLToPath(new URL('../../web/',import.meta.url));
const engine=process.argv.includes('--webkit')?webkit:chromium;
const browser=await engine.launch(engine===webkit?{}:{channel:'chrome'});
const source='hongguo',id='1234567890123456789';
const episodes=Array.from({length:3},(_,i)=>({id:'ep'+i,name:'第 '+(i+1)+' 集',number:i+1}));
const detail={source,id,title:'春风送暖',builtin:true,finished:true,totalEpisodes:3,episodes,
  seasons:[{id,season:1,episodes:3}],lines:[{flag:'hg',episodes}]};
const item={source,seriesId:id,title:detail.title,seriesName:detail.title,groupId:'a',season:1,total:3,ready:3,
  finished:true,archiveComplete:true,bytes:12345,episodes:episodes.map((ep,index)=>({...ep,index,
    better:index===0,file:'/api/downloads/dl-test-abc123/episodes/'+index,status:'ready',bytes:4115}))};
const GiB=1024**3;
const range=(min,max=min)=>({min:min*GiB,max:max*GiB});
function report(merge=false){
  return {volumes:[
    {roles:['media'],freeBytes:186*GiB,queued:range(42),addition:range(30,38),remaining:merge?range(-6,2):range(106,114),
      mergePeak:range(merge?112:0),transcodePeak:range(0),insufficient:merge},
    {roles:['data','stage'],freeBytes:20*GiB,queued:range(0),addition:range(0),mergePeak:range(0),
      transcodePeak:range(1,2),remaining:range(16,17),reserveBytes:2*GiB}]};
}
try{
  for(const width of [360,1180]){
    const page=await browser.newPage({viewport:{width,height:820},serviceWorkers:'block'});
    page.setDefaultTimeout(4400);
    const errors=[],queries=[],posts=[];
    page.on('pageerror',e=>errors.push(e.message));
    await page.route('**/*',route=>{
      const r=route.request(),u=new URL(r.url());
      if(u.origin!==origin)return route.abort();
      const p=u.pathname;
      if(p==='/api/downloads/storage-budget'){
        const body=r.postDataJSON();queries.push(body);
        return route.fulfill({json:report(body.merge||body.operation==='merge')});
      }
      if(p==='/api/subscriptions/preview')return route.fulfill({json:{episodes:3,seasons:1,additional:0,
        previewId:'plan',budget:report(),policy:{actions:{}}}});
      if(p==='/health'||p.startsWith('/api/')){
        if(r.method()==='POST')posts.push({p,body:r.postDataJSON()});
        return route.fulfill({json:{
          '/health':{ok:true,managementEnabled:true},
          '/api/sources':{active:source,sources:[{id:source,name:'红果短剧'}]},
          '/api/home':{items:[],classes:[]},'/api/detail':detail,
          '/api/downloads/settings':{library:{merge:false,keepEpisodes:true}},
          '/api/downloads':{tasks:[]},'/api/downloads/local':{source,id,items:[]},
          '/api/subscriptions':{items:[],writable:true},'/api/offline':{items:[item],canManage:true}
        }[p]||{}});
      }
      const file=web+(p==='/'?'index.html':p.slice(1));
      return existsSync(file)?route.fulfill({path:file}):route.abort();
    });
    const check=async (selector,operation,merge=false)=>{
      const node=page.locator(selector);
      await node.filter({hasText:merge?'推迟合并':'106–114 GiB'}).waitFor();
      assert.match(await node.innerText(),/转码暂存/);
      assert.ok(await node.evaluate(e=>e.scrollWidth<=e.clientWidth+1));
      assert.equal(queries.at(-1).operation,operation);
      assert.equal(queries.at(-1).id,id);
    };
    await page.goto(origin+'/?source='+source+'&id='+id);
    await page.click('#dDownload');
    await check('#dlBudget','download');
    assert.equal(queries.at(-1).ids.length,3);
    await page.click('#dlScopePick');
    await page.locator('#dlChoices button').nth(0).click();
    await page.locator('#dlChoices button').nth(2).click();
    await page.check('#dlMerge');
    await check('#dlBudget','download',true);
    assert.deepEqual(queries.at(-1).ids,['ep0','ep2']);
    await page.uncheck('#dlMerge');
    await check('#dlBudget','download');
    assert.equal(queries.at(-1).merge,false);
    await page.click('#btnDlCancel');
    await page.click('#dSubscribe');
    await check('#subBudget','subscription');
    await page.selectOption('#sub-template','archive');
    await page.click('#subSave');
    await page.locator('#subPreview').filter({hasText:'106–114 GiB'}).waitFor();
    await page.click('#subCancel');
    await page.goto(origin+'/?test=budget#offline/detail?source='+source+'&seriesId='+id+'&tab=files&start=0');
    const button=name=>page.getByRole('button',{name,exact:true}).click();
    await button('合并预览');
    await check('.of-dialog[open] .of-note[role=status]','merge',true);
    await page.locator('.of-dialog[open]').getByText('返回',{exact:true}).click();
    await button('查看升级');
    await button('升级画质');
    await check('.of-dialog[open] .of-note[role=status]','upgrade');
    assert.deepEqual(queries.at(-1).ids,['ep0']);
    assert.deepEqual(posts.filter(({p})=>p==='/api/downloads'||p==='/api/subscriptions'||p.startsWith('/api/offline/')),[]);
    assert.deepEqual(errors,[]);
    await page.close();
    console.log('PASS',engine.name(),width,'批量预览、单独推迟合并、整季订阅模板、独立合并、单集升级预览无写入');
  }
}finally{await browser.close();}
