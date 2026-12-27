// node server/tests/offline-batch-ui.mjs [--webkit]
// 临时本机账号与四个合成视频。在实际书架中额外加入 4 万集的紧凑索引，预览、取消和回收走真实接口。
import assert from 'node:assert/strict';
import {chromium,webkit} from 'playwright-core';
import {setup,markers} from './release24-acl-fixture.mjs';

const engine=process.argv.includes('--webkit')?webkit:chromium;
const fixture=await setup({accounts:true}),{actors:{admin,trusted},req,base,family}=fixture;
const rows=Array.from({length:250},(_,i)=>{
  const id=String(800000000+i),groupId='batch-'+Math.floor(i/3),title='索引样本 '+groupId+'。';
  return {source:'hongguo',seriesId:id,seriesName:title,title,groupId,season:1+i%3,updatedAt:i+1,
    ready:160,total:160,compact:true,episodes:[[id+'-ep1',1,'']],bytes:1600000,
    active:i===0,keep:i===3,recovered:i===6,external:i===9,archiveProtection:i===12?'pending':undefined};
});
let browser;
async function check(width,height,apply){
  const p=await browser.newPage({serviceWorkers:'block',viewport:{width,height},hasTouch:width<1280});
  p.setDefaultTimeout(8000);
  const logs=[],faults=[];
  p.on('pageerror',e=>faults.push(e.message));
  await p.addInitScript(token=>localStorage.setItem('hg_user_token',token),admin.token);
  await p.route('**/*',async r=>{
    const request=r.request(),u=new URL(request.url());
    if(u.origin!==base){faults.push('外部访问');return r.abort();}
    if(u.pathname==='/api/offline'||u.pathname==='/api/offline/shelf'){
      const mode=u.pathname.endsWith('/shelf')?'shelf':u.searchParams.get('view');
      logs.push({mode});
      if(mode!=='shelf'){faults.push('不应请求详情或全库');return r.abort();}
      const res=await r.fetch(),body=await res.json();
      assert(body.shelf&&body.canManage);
      body.items.push(...rows);
      return r.fulfill({json:body});
    }
    if(u.pathname==='/api/offline/preview'||u.pathname==='/api/offline/confirm')
      logs.push({mode:u.pathname.split('/').at(-1),body:request.postDataJSON()});
    return r.continue();
  });
  const root=p.locator('#offlinePage'),button=name=>root.getByRole('button',{name,exact:true});
  const card=name=>root.locator('.of-grid article').filter({hasText:name}).locator('.of-cover');
  const dialog=p.locator('.of-dialog[open]');
  const tap=el=>width<1280?el.tap():el.click();
  await p.goto(base+'/#offline');
  await button('批量管理').waitFor();
  await card(markers[0]).waitFor();
  const before=logs.length;
  const clickMs=await button('批量管理').evaluate(b=>{
    const start=performance.now();b.click();
    if(!document.querySelector('#offlinePage .of-batch'))throw new Error('入口未同步进入选择');
    return Math.round(performance.now()-start);
  });
  assert(await button('删除所选').isDisabled());
  assert.equal(await card(markers[2]).count(),0,'隐藏范围不可选');
  await tap(button('全选当前结果'));
  for(const label of [markers[1],...['0','1','2','3','4'].map(i=>'索引样本 batch-'+i+'。')]){
    const el=card(label).first();
    assert(await el.isDisabled(),label);
    assert.equal(await el.getAttribute('aria-pressed'),'false');
  }
  assert.equal(await card(markers[0]).getAttribute('aria-pressed'),'true');
  await tap(button('完成'));await tap(button('批量管理'));await tap(card(markers[0]));
  assert.equal(logs.length,before,'进入、全选、退出、单选均不取详情');
  await tap(button('删除所选'));
  const confirm=dialog.getByRole('button',{name:/确认移入回收区 · 1 集/});
  await confirm.waitFor();
  assert.match(await dialog.innerText(),/第 1 集/);
  const entry=logs.at(-1);
  assert.equal(entry.mode,'preview');assert.equal(entry.body.wholeSeasons,true);
  assert.deepEqual(entry.body.groups.map(g=>[g.source,g.seriesId,g.ready]),[['hongguo','1000000101',1]]);
  assert(!('ids' in entry.body.groups[0]));
  await tap(dialog.getByRole('button',{name:'取消',exact:true}));
  assert.equal(logs.length,before+1);assert.equal((await req(admin,'recycle')).data.items.length,0);
  if(apply){
    await tap(button('删除所选'));await tap(confirm);
    await button('批量管理').waitFor();await card(markers[0]).waitFor({state:'detached'});
    assert.deepEqual(logs.slice(before).map(r=>r.mode),['preview','preview','confirm','shelf']);
    assert.equal((await req(admin,'recycle')).data.items.length,1);
    await card(markers[1]).waitFor();
  }
  assert.deepEqual(faults,[]);
  console.log('PASS',engine.name(),width+'×'+height,'4 万集附加索引，点击至选择模式 '+clickMs+' ms，入口零请求，受保护、共享和隐藏项均未选中',apply?'回收后仅复读摘要':'取消无写入');
  await p.close();
}
try{
  family.library.claim(trusted.id,'hongguo','1000000102');
  const {volumes:[v]}=(await req(admin,'recycle')).data;
  assert.equal((await req(admin,'recycle/settings',{volume:v.id,revision:v.revision,enabled:true,days:7,limitGiB:20,automatic:false})).status,200);
  browser=await engine.launch(engine===chromium?{channel:'chrome'}:{});
  for(const dims of [[390,844],[1024,768],[1440,900,true]])await check(...dims);
}finally{await browser?.close();await fixture.close();}
