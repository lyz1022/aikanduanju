// 离线浏览器场景。所有接口只走合成数据，无真实订阅或文件。
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {chromium} from 'playwright-core';
const base='http://localhost:18977';
const web=fileURLToPath(new URL('../../web/',import.meta.url));
const browser=await chromium.launch(process.env.CHROME_BIN?{executablePath:process.env.CHROME_BIN}:{channel:'chrome'});
try{
 for(const width of [390,1280]){
  const page=await browser.newPage({viewport:{width,height:860},hasTouch:width<600,serviceWorkers:'block'});
  page.setDefaultTimeout(2600);
  const writes=[],errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  const rows=[1,2,3].map(season=>({title:'海湾第'+season+'季',seriesName:'海湾',source:season===3?'hema':'hongguo',
    seriesId:String(season),taskId:'dl-a-'+season,ready:season===3?0:1,season,groupId:'same',total:1,bytes:season===3?0:10,tags:[],
    episodes:[{id:'e'+season,name:'第1集',number:1,status:season===3?'cleaned':'ready',file:season===3?'':'/api/video',bytes:season===3?0:10}]}));
  await page.route('**/*',route=>{
    const req=route.request(),{origin,pathname,searchParams}=new URL(req.url());
    if(origin!==base)return route.abort();
    if(pathname.startsWith('/api/')||pathname==='/health'){
      if(pathname==='/api/offline/detach'){
        writes.push(req.postDataJSON());
        rows[2].groupId='own';
        return route.fulfill({json:{ok:true,message:'已取消本季关联'}});
      }
      const shelf=searchParams.get('view')==='shelf';
      const items=shelf?rows.map(r=>({...r,episodes:r.ready?[[r.episodes[0].id,1,'第1集']]:[],cleaned:r.ready?[]:[['e3',1,'第1集']]})):
        rows.filter(r=>!searchParams.get('seriesId')||r.seriesId===searchParams.get('seriesId'));
      const cards=[{source:'hongguo',id:'91',title:'海湾'}];
      const json={
        '/health':{ok:true,managementEnabled:true,tokenRequired:false},'/api/sources':{active:'hongguo',sources:[
          {id:'hongguo',name:'红果',builtin:true},{id:'hema',name:'河马',builtin:true}]},
        '/api/home':{items:cards,classes:[]},'/api/recommend':{items:cards},'/api/for-you':{items:cards},
        '/api/offline':{items,shelf,canManage:true,settings:{},storage:{}},
        '/api/downloads':{tasks:[]},'/api/subscriptions':{items:[],scope:'site',writable:true}
      }[pathname]||{ok:true};
      return route.fulfill({json});
    }
    const file=web+(pathname==='/'?'index.html':pathname.slice(1));
    return existsSync(file)?route.fulfill({path:file}):route.abort();
  });
  await page.goto(base+'/#offline');
  const button=name=>page.getByRole('button',{name,exact:true});
  await page.locator('.of-grid article').first().getByText('海湾',{exact:true}).first().click();
  await button('文件管理').click();
  assert.equal(await button('取消关联').count(),0);
  await button('第 3 季').click();
  await button('补齐本季').waitFor();
  await button('文件管理').click();
  await button('取消关联').click();
  assert.equal(writes.length,0);
  await button('确认取消关联').click();
  await page.locator('.of-grid article').first().waitFor();
  assert.deepEqual(writes,[{source:'hema',seriesId:'3',groupId:'same',season:3,taskId:'dl-a-3'}]);
  assert.equal(await page.locator('.of-grid article').count(),1);
  assert.match(await page.locator('.of-grid article').textContent(),/2 季/);
  assert.deepEqual(errors,[]);
  await page.close();
  console.log(width,'取消关联二次确认，保留另两季');
 }
}finally{await browser.close();}
