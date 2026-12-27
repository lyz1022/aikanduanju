// 本机合成两季，回环站的真实静态页、文件管理 API、校验和写入。禁止站外请求。
import {chromium,webkit} from 'playwright-core';
import {fileURLToPath} from 'node:url';
import assert from 'node:assert/strict';
import {createServer} from '../http.mjs';
import {fixture,image,key} from './field-editor-fixture.mjs';

const engine=process.argv.includes('--webkit')?webkit:chromium;
const webDir=fileURLToPath(new URL('../../web/',import.meta.url));
const app=await fixture({seasons:2});
const sources={activeId:'hongguo',list:()=>({sources:[]})};
const errors=[],calls=[];
const server=createServer({webDir,offline:app.offline,downloads:app.downloads,sources,
  token:'synthetic-owner',siteAccess:{enabled:false},version:'2.4.0'});
let browser;
try{
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const base='http://127.0.0.1:'+server.address().port;
  browser=await engine.launch(engine===chromium?{channel:'chrome'}:{});
  for(const [width,height] of [[360,800],[390,844],[768,1024],[1024,768],[1440,900]]){
    const page=await browser.newPage({viewport:{width,height},serviceWorkers:'block',hasTouch:width<1000,colorScheme:width===390?'dark':'light'});
    page.setDefaultTimeout(8500);
    page.on('pageerror',e=>errors.push(e.message));
    await page.route('**/*',route=>{
      const req=route.request(),{origin,pathname}=new URL(req.url());
      if(origin!==base){errors.push('unexpected-host');return route.abort();}
      if(pathname==='/api/offline/upcoming')return route.fulfill({json:{items:[]}});

      if(pathname.startsWith('/api/offline')){
        if(pathname.endsWith('/fieldeditor'))calls.push(req.postDataJSON().mode);
        return route.continue();
      }
      if(pathname.startsWith('/api/'))return route.fulfill({json:{
        '/api/sources':{active:'hongguo',sources:[{id:'hongguo',name:'合成测试'}]},
        '/api/home':{items:[],classes:[]},'/api/family':{enabled:false}
      }[pathname]||{items:[]}});
      return route.continue();
    });
    try{
      await page.goto(base+'/?debug=1#offline');
      await page.waitForFunction(()=>window.__hg?.state.managementEnabled===true);
      await page.locator('#offlinePage .of-name').first().click();
      await page.getByRole('button',{name:'文件管理',exact:true}).click();
      const open=page.getByRole('button',{name:'编辑资料',exact:true});
      await open.click();
      const modal=page.locator('dialog.of-dialog[open]');
      const editor=modal.locator('.af-editor');
      const byTitle=title=>editor.getByRole('button',{name:title,exact:true});
      const shape=async()=>{
        const bounds=await modal.evaluate(el=>({overflow:el.scrollWidth-el.clientWidth,
          min:Math.min(...[...el.querySelectorAll('.af-editor button,.af-lock')].filter(b=>b.offsetWidth).map(b=>Math.min(b.offsetWidth,b.offsetHeight)))}));
        assert(bounds.overflow<=1&&bounds.min>=44,JSON.stringify({width,bounds}));
      };
      await editor.locator('[name=title]').waitFor();
      await byTitle('整剧').click();
      await editor.getByText(/同步 2 季/).waitFor();
      await shape();
      await byTitle('第 1 季').click();
      await editor.getByText(/仅修改本季/).waitFor();
      const title='山海游记 · '+width;
      await editor.locator('[name=title]').fill(title);
      assert(await editor.getByLabel('锁定标题').isChecked());
      await editor.locator('[name=poster]').setInputFiles({name:'sample.png',mimeType:'image/png',buffer:image(width%3?'red':'green')});
      await byTitle('预览修改').click();
      await editor.getByText('保存后',{exact:true}).first().waitFor();
      await shape();
      await byTitle('继续编辑').click();
      assert.equal(await editor.locator('[name=title]').inputValue(),title);
      await byTitle('预览修改').click();
      await byTitle('确认保存').click();
      await modal.waitFor({state:'hidden'});
      const saved=await app.edit('read');
      assert(saved.fields.title.locked&&saved.fields.title.value===title);
      await open.click();
      await editor.locator('[name=title]').waitFor();
      assert.equal(await editor.locator('[name=title]').inputValue(),title);
      assert.match(await editor.innerText(),/手动编辑/);
      await editor.evaluate(el=>{
        const nodes=[el,...el.querySelectorAll('*')],sizes=nodes.map(e=>parseFloat(getComputedStyle(e).fontSize));
        nodes.forEach((n,i)=>n.style.setProperty('font-size',sizes[i]*2+'px','important'));
      });
      await shape();
      await page.keyboard.press('Escape');
      await modal.waitFor({state:'hidden'});
      assert.deepEqual(errors,[]);
      console.log(engine.name(),browser.version(),width,height,'整剧、本季、改名和海报预览、回改、保存及重读、200% 文字、键盘收起通过');
    }catch(error){
      console.error((await page.locator('body').innerText()).slice(-620),errors,calls);throw error;
    }finally{await page.close();}
  }
  assert.equal(calls.filter(x=>x==='apply').length,5);
  assert.equal(calls.filter(x=>x==='preview').length,10);
}finally{
  await browser?.close();server.closeAllConnections();server.close();await app.clean();
}
