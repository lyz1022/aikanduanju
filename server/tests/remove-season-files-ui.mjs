// node server/tests/remove-season-files-ui.mjs [--webkit]。所有资料和响应均为合成，不连接真实服务。
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {chromium,webkit} from 'playwright-core';
const base='http://localhost:18979',web=fileURLToPath(new URL('../../web/',import.meta.url));
const engine=process.argv.includes('--webkit')?webkit:chromium;
const browser=await engine.launch(engine===chromium?{channel:'chrome'}:{});
try{
 for(const width of [320,390,1280]){
  const p=await browser.newPage({viewport:{width,height:820},isMobile:width<600,hasTouch:width<600,serviceWorkers:'block'});
  p.setDefaultTimeout(5000);
  const writes=[],errors=[];
  p.on('pageerror',e=>errors.push(e.message));
  const source='hongguo';
  const rows=[1,2,3].map(season=>({
   source,season,seriesId:String(season),taskId:'dl-test'+season+'-abcdef',title:'演练第'+season+'季',seriesName:'演练',
   groupId:'group',ready:season===1?1:0,seasonFilesRemoved:season===3,updatedAt:season,
   total:1,bytes:season===1?12:0,tags:[],episodes:[{id:'e'+season,name:'第1集',number:1,
    status:season===1?'ready':'cleaned',file:season===1?'/api/video':'',bytes:season===1?12:0}]}));
  let plans={count:6,bytes:4096,preserved:1,folders:1},recycle=false,release,reject='';
  let subs=[{source,id:'1',title:'演练第1季',enabled:true,status:'complete',options:{}}];
  await p.route('**/*',async r=>{
   const req=r.request(),{origin,pathname,searchParams}=new URL(req.url());
   if(origin!==base)return r.abort();
   if(pathname.startsWith('/api/')||pathname==='/health'){
    if(pathname==='/api/offline/preview'){
     const body=req.postDataJSON();writes.push(body);
     if(reject==='preview')return r.fulfill({status:403,json:{code:'PROTECTED',error:'本季资料或目录归属已变化，请重新核对'}});
     const seasons=body.groups.map(g=>({source,seriesId:g.seriesId,merged:false,numbers:g.ready?[1]:[]}));
     const count=body.groups.reduce((n,g)=>n+(g.ids?.length??g.ready),0);
     return r.fulfill({json:{token:'sample',count,bytes:12*count,seasons,seasonFiles:plans,recycle:recycle?{days:7}:undefined}});
    }
    if(pathname==='/api/offline/confirm'){
     writes.push(req.postDataJSON());
     if(reject==='confirm')return r.fulfill({status:400,json:{code:'BAD_INPUT',error:'预览后文件已变化，未执行清理'}});
     await new Promise(resolve=>{release=resolve;});
     return r.fulfill({json:{ok:true}});
    }
    if(pathname==='/api/subscriptions'&&req.method()==='DELETE')subs=[];
    const shelf=searchParams.get('view')==='shelf'||pathname==='/api/offline/shelf';
    const items=shelf?rows.map(s=>({...s,episodes:s.ready?[['e1',1,'第1集']]:[],cleaned:s.ready?[]:[[s.episodes[0].id,1,'第1集']]})):
     rows.filter(s=>!searchParams.get('seriesId')||s.seriesId===searchParams.get('seriesId'));
    const json={
     '/health':{ok:true,managementEnabled:true,tokenRequired:false},
     '/api/sources':{active:source,sources:[{id:source,name:'红果',builtin:true}]},
     '/api/offline':{items,shelf,canManage:true,settings:{},storage:{}},
     '/api/offline/shelf':{items,shelf,canManage:true,settings:{},storage:{}},
     '/api/downloads':{tasks:[]},'/api/subscriptions':{items:subs,writable:true,scope:'site'}
    }[pathname]||{ok:true};
    return r.fulfill({json});
   }
   const file=web+(pathname==='/'?'index.html':pathname.slice(1));
   return existsSync(file)?r.fulfill({path:file}):r.abort();
  });
  const b=name=>p.getByRole('button',{name,exact:true});
  const dialog=p.locator('.of-dialog[open]');
  const details=async()=>{
   await p.goto(base+'/#offline');
   await p.locator('.of-grid article .of-name').first().click();
   await b('文件管理').click();
  };
  const preview=async()=>{
   await dialog.getByText(/确认清理范围|确认移入回收区/).first().waitFor();
   assert.equal(writes.at(-1).removeSeasonFiles,true);
   assert(writes.at(-1).groups.every(g=>g.includeMerged));
   assert.match(await dialog.innerText(),/6 份/);
   assert.match(await dialog.innerText(),/保留.*1/);
   assert.match(await dialog.innerText(),/空目录/);
   assert(await dialog.evaluate(d=>d.scrollWidth<=d.clientWidth+1));
  };
  await details();
  await b('删除本季').click();await preview();await b('取消').click();
  assert.equal(writes.length,1);
  await b('删除整部').click();await preview();
  assert.deepEqual(writes.at(-1).groups.map(g=>g.seriesId),['1','2']);
  await b('取消').click();
  await b('第 2 季').click();await b('文件管理').click();
  await b('删除本季资料').click();await preview();
  assert.deepEqual(writes.at(-1).groups,[{source,seriesId:'2',ids:[],includeMerged:true}]);
  await b('取消').click();
  const valid=plans;
  plans={count:0,bytes:0,preserved:0,folders:1};
  await b('删除本季资料').click();await b('确认删除 1 个空目录').waitFor();
  await b('取消').click();plans=valid;
  await b('第 3 季').click();await b('文件管理').click();
  assert.equal(await b('删除本季资料').count(),0);
  await p.getByText('本季资料已清理',{exact:true}).waitFor();
  await b('第 1 季').click();await b('文件管理').click();
  plans=undefined;await b('删除本季').click();await dialog.getByText('确认清理范围').waitFor();
  assert.match(await dialog.innerText(),/保留.*资料/);await b('取消').click();
  plans={...valid,count:-1};await b('删除本季').click();await dialog.getByText('清理范围已变化').waitFor();
  assert.equal(await dialog.locator('button.danger').count(),0);
  await p.reload();await b('删除本季').waitFor();
  plans=valid;reject='preview';await b('删除本季').click();
  await dialog.getByText('无法核对清理范围').waitFor();
  assert.equal(await dialog.locator('button.danger').count(),0);
  await dialog.locator('.of-panel button.of-full').click();
  reject='confirm';await b('删除本季').click();await preview();
  await dialog.locator('button.danger').click();
  await dialog.getByText('清理未完成').waitFor();
  assert.equal(await dialog.locator('button.danger').count(),0);
  assert.deepEqual(writes.at(-1),{token:'sample'});
  await dialog.locator('.of-panel button.of-full').click();
  reject='';await b('返回本地观看').click();
  plans=valid;recycle=true;await b('批量管理').click();await p.locator('.of-grid .of-cover').first().click();
  await b('删除所选').click();await preview();
  assert.deepEqual(writes.at(-1).groups.map(g=>g.ready),[1,0]);
  assert.equal(writes.at(-1).wholeSeasons,true);
  assert.match(await dialog.innerText(),/永久清空回收区时才移除/);
  assert.equal(writes.filter(body=>body.token).length,1);
  const confirmRequest=()=>p.waitForRequest(r=>r.url()===base+'/api/offline/confirm');
  await Promise.all([confirmRequest(),dialog.getByRole('button',{name:/^确认移入回收区/}).click()]);
  await dialog.getByText(/请勿重复提交/).waitFor();
  assert.equal(await dialog.locator('button.danger').count(),0);
  release();await dialog.waitFor({state:'hidden'});
  await p.locator('.of-grid article .of-name').first().click();
  await b('已订阅').click();p.once('dialog',d=>d.accept());await p.click('#subRemove');
  await p.locator('#subDeleteFiles').waitFor();
  assert.equal(writes.at(-1).removeSeasonFiles,true);
  assert.deepEqual(writes.at(-1).groups,[{source,seriesId:'1',ids:['e1'],includeMerged:true}]);
  assert.match(await p.locator('#subRemovalText').innerText(),/6 份.*保留.*1/);
  assert.equal(await p.evaluate(()=>document.activeElement.id),'subKeepFiles');
  assert.equal(writes.filter(body=>body.token).length,2);
  await Promise.all([confirmRequest(),p.click('#subDeleteFiles')]);
  assert(await p.isDisabled('#subDeleteFiles')&&await p.isDisabled('#subKeepFiles'));
  assert.match(await p.locator('#subRemovalText').innerText(),/请勿重复提交/);
  release();await p.locator('#subRemovalModal').waitFor({state:'hidden'});
  assert.deepEqual(writes.at(-1),{token:'sample'});
  assert.deepEqual(errors,[]);
  console.log('PASS',engine.name(),width,'整季、整剧、空季、空目录、批量、旧接口与异常响应、复核失败、取消订阅二次确认');
  await p.close();
 }
}finally{await browser.close();}
