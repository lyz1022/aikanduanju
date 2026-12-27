// node server/tests/archive-protection-ui.mjs [--webkit]。仅使用本机页面与临时内存数据。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { chromium, webkit } from 'playwright-core';

const origin='http://localhost:18957';
const web=fileURLToPath(new URL('../../web/',import.meta.url));
const html=readFileSync(web+'index.html','utf8').replace(/<script src="(?!\/(?:offline|title-search)\.js)[^"]+"><\/script>/g,'');
const engine=process.argv.includes('--webkit')?webkit:chromium;
const browser=await engine.launch(engine===webkit?{}:{channel:'chrome'});

async function check(width){
  const page=await browser.newPage({viewport:{width,height:820},serviceWorkers:'block',isMobile:width<700,hasTouch:width<700});
  page.setDefaultTimeout(4500);
  const errors=[];
  page.on('pageerror',err=>errors.push(err.message));
  try{
    await page.route('**/*',r=>{
      const u=new URL(r.request().url());
      if(u.origin!==origin)return r.abort();
      if(u.pathname==='/')return r.fulfill({contentType:'text/html',body:html});
      if(/^\/[\w.-]+\.(?:css|js)$/.test(u.pathname))return r.fulfill({path:web+u.pathname.slice(1)});
      return r.abort();
    });
    await page.goto(origin);
    await page.evaluate(async width=>{
      document.documentElement.dataset.theme=width<700?'dark':'light';
      document.getElementById('content').classList.add('hidden');
      const series=[1,2,3].map(n=>({
        title:'示例剧 第'+n+'季',source:'hongguo',seriesId:''+n,groupId:'sample',seriesName:'示例剧',season:n,
        taskId:'task'+n,total:2,archive:true,archiveComplete:true,finished:true,metadata:true,dir:'本季目录',bytes:4096,
        episodes:[1,2].map(number=>({id:'e'+number,number,status:'ready',file:'/sample/'+number,bytes:2048,cleanable:true}))
      }));
      series[0].archiveProtection='pending';
      series[0].orderPending=true;
      series[1].archiveProtection='frozen';
      const shelf=series.map(s=>({source:s.source,seriesId:s.seriesId,seriesName:s.seriesName,title:s.title,
        season:s.season,groupId:s.groupId,total:s.total,ready:s.total,episodes:s.episodes.map(ep=>[ep.id,ep.number,''])}));
      window.calls=[];
      window.lib=window.createOffline({
        cover:()=>document.createElement('img'),organize:()=>calls.push('organize'),history:()=>[],toast:m=>calls.push(m),
        postJson:async path=>{calls.push('POST '+path);},
        getJson:async (path,params)=>{
          if(path!=='/api/offline'){calls.push(path);throw new Error('额外请求');}
          calls.push(params?.view==='season'?params.seriesId:params?.view||'full');
          const items=params?.view==='shelf'?shelf:series.filter(s=>s.seriesId===params?.seriesId);
          return {canManage:true,shelf:params?.view==='shelf',settings:{},storage:{},items:structuredClone(items)};
        }
      });
      await lib.open({source:'hongguo',seriesId:'1',tab:'files'});
    },width);
    const files=page.locator('.of-filearea');
    const notice=files.locator('.of-archive-protection');
    const btn=name=>page.getByRole('button',{name,exact:true});
    for(const [n,title] of [[1,'本季档案待核对'],[2,'档案索引写入已暂停']]){
      if(n===2)await btn('第 2 季').click();
      await notice.getByText(title).waitFor();
      assert.match(await notice.textContent(),/原文件已保留.*写入受限.*管理员核查.*请勿重建索引或改动文件/);
      assert.equal(await notice.locator('button,a').count(),0);
      assert.doesNotMatch(await files.innerText(),/补齐本季档案|合并预览|刷新资料|整理系列|核对顺序|删除本季|删除整部|预览清理/);
      assert(await files.getByText('跳过片头片尾').isVisible());
      assert(await notice.evaluate(el=>el.scrollWidth<=el.clientWidth+1&&el.getBoundingClientRect().right<=innerWidth+1));
      for(const label of ['查看目录','查看档案']){
        await btn(label).click();
        await btn('返回文件管理').click();
        await notice.waitFor();
      }
    }
    await btn('第 3 季').click();
    await btn('补齐本季档案').waitFor();
    assert.equal(await notice.count(),0);
    for(const label of ['核对顺序','删除本季','合并预览','整理'])assert(await btn(label).isVisible(),label);
    assert.equal(await btn('删除整部').count(),0);
    await btn('第 1 季').click();
    await btn('选集').click();
    assert.equal(await page.locator('.of-archive-protection').count(),0);
    await btn('文件管理').click();
    await notice.waitFor();
    assert.deepEqual(await page.evaluate(()=>calls),['shelf','1','2','3']);
    assert.deepEqual(errors,[]);
    console.log(width,'受保护分季提示、正常季操作、无写入、无额外请求通过');
  }finally{await page.close();}
}
try{for(const width of [320,390,768,1120])await check(width);}finally{await browser.close();}
