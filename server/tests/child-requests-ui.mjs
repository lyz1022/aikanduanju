// node server/tests/child-requests-ui.mjs [--webkit]。使用真实回环服务与独立临时家庭，不访问站外。
import assert from 'node:assert/strict';
import {chromium,webkit} from 'playwright-core';
import {setup,markers,source,key} from './release24-acl-fixture.mjs';
const engine=process.argv.includes('--webkit')?webkit:chromium;
const browser=await engine.launch(engine===webkit?{}:{channel:'chrome'});
const by=(root,name)=>root.getByRole('button',{name,exact:true});
async function dialog(page,button,match,accept){
  const incoming=page.waitForEvent('dialog'),click=button.click(),box=await incoming;
  const text=box.message();
  if(accept)await box.accept();else await box.dismiss();
  await click;assert.match(text,match);
}
async function run(width,height){
  const a=await setup({accounts:true}),{base,actors:{admin,child,member,trusted},family,req}=a;
  const pages=[],errors=[],reviews=[],asks=[];
  async function open(user){
    const p=await browser.newPage({viewport:{width,height},serviceWorkers:'block',hasTouch:width<600});
    pages.push(p);p.setDefaultTimeout(6000);
    await p.route('**/*',r=>new URL(r.request().url()).origin===base?r.continue():r.abort());
    p.on('pageerror',e=>errors.push(e.message));
    p.on('request',r=>{
      const path=new URL(r.url()).pathname;
      if(r.method()!=='POST')return;
      if(path==='/api/accounts/requests')reviews.push(r.postDataJSON());
      if(path==='/api/me/requests'&&r.postDataJSON()?.action==='ask')asks.push(r.postDataJSON());
    });
    await p.addInitScript(token=>localStorage.setItem('hg_user_token',token),user.token);
    await p.goto(base+'/');await p.waitForSelector('html[data-account-only=true]:not([data-account-check])');
    return p;
  }
  let kid,parent;
  try{
    // 第四部样本仅归另一名成员。主管理员的核准列表不能包含它或分级样本。
    family.library.claim(trusted.id,source,'1000000104');
    family.library.unlist(admin.id,source,'1000000104');
    kid=await open(child);
    await kid.locator('.of-ask').click();
    const form=kid.locator('.of-request'),result=kid.locator('.of-request-list');
    const title=form.getByLabel('短剧名称'),season=form.getByLabel('季号');
    assert.equal(await season.inputValue(),'1');
    for(const [i,name]of [markers[0],'<span>新剧</span>'].entries()){
      await kid.locator('.of-request:not([inert])').waitFor();
      await title.fill(name);await season.fill(String(i+1));
      await by(form,'提交申请').click();
      await result.getByText(name,{exact:false}).waitFor();
      assert.deepEqual(asks.at(-1),{action:'ask',title:name,season:i+1});
    }
    assert.equal(asks.length,2);
    assert.equal(await result.getByText(/等待家长确认/).count(),2);
    const pending=(await req(child,'me/requests')).data.items;
    assert.equal(pending.length,2);
    const childText=await kid.locator('body').innerText();
    assert(!markers.slice(1).some(m=>childText.includes(m)));
    parent=await open(admin);
    await parent.locator('#btnMenuAccount:visible,#btnMobileMenu:visible').first().click();
    await parent.locator('#btnSettings:visible,[data-profile-action=btnSettings]:visible').first().click();
    await parent.locator('#familyToggle').click();
    const panel=parent.locator('#familyBody'),kids=panel.locator('.ac-row').filter({hasText:child.username});
    const fit=async()=>assert.deepEqual(await panel.evaluate(el=>[el,...el.querySelectorAll('.ac-row,.ac-child-request,.ac-field,button')]
      .filter(n=>n.clientWidth&&n.scrollWidth>n.clientWidth+1).map(n=>n.className)),[]);
    await by(kids,'查看申请').waitFor();
    assert.equal(await kids.locator('.ac-pending').innerText(),'2 条待审');await fit();
    assert.equal(await panel.locator('.ac-review').count(),1);
    await dialog(parent,by(kids,'进入儿童档案'),/管理员将退出/,false);
    for(const user of [child,member]){
      await by(panel,'编辑 '+user.username).click();
      assert.equal(await panel.locator('.ac-kind strong').innerText(),user===child?'儿童':'成员');
      assert.equal(await panel.getByLabel('角色',{exact:true}).count(),0);
      await by(panel,'返回列表').click();
    }
    await by(kids,'核准短剧').click();
    const book=panel.getByLabel('本地分季',{exact:true});
    await book.waitFor();
    const options=await book.locator('option').allTextContents();
    assert.deepEqual(options.map(t=>markers.find(m=>t.includes(m))).sort(),markers.slice(0,2).sort());
    await book.selectOption({index:options.findIndex(t=>t.includes(markers[1]))});
    await by(panel,'核准观看').click();await by(panel,'撤销核准').waitFor();
    const second={source,seriesId:'1000000102'};
    assert(family.allowed(child.id,second));
    await by(panel,'撤销核准').click();await by(panel,'核准观看').waitFor();
    assert(!family.allowed(child.id,second));await by(panel,'返回列表').click();
    await by(kids,'查看申请').click();
    const cards=panel.locator('.ac-child-request'),first=cards.filter({hasText:markers[0]});
    await panel.getByText(/<span>新剧<\/span>/).waitFor();await fit();
    assert.equal(await cards.count(),2);
    const choice=first.locator('select');
    assert(await by(first,'批准').isDisabled());
    assert.deepEqual(await choice.locator('option').allTextContents().then(rows=>rows.slice(1).sort()),
      [0,1].map(i=>'红果短剧 · 《'+markers[i]+'》第 1 季').sort());
    await choice.selectOption({label:'红果短剧 · 《'+markers[0]+'》第 1 季'});await fit();
    await dialog(parent,by(first,'批准'),/test_child.*庭院花开.*第 1 季[\s\S]*红果短剧.*庭院花开.*第 1 季/,false);
    assert.equal(reviews.length,0);assert(!family.allowed(child.id,key));
    const revision=a.access.revision();
    await dialog(parent,by(first,'批准'),/确认批准/,true);
    await by(kids,'查看申请').waitFor();assert.equal(await kids.locator('.ac-pending').innerText(),'1 条待审');
    assert(family.allowed(child.id,key));assert(!family.allowed(child.id,second));
    assert.deepEqual(reviews[0],{id:pending.find(r=>r.season===1).id,uid:child.id,action:'approve',revision,...key,
      groupId:a.task(key.seriesId).library.groupId});
    await by(kids,'查看申请').click();
    await by(cards,'拒绝').waitFor();
    assert(await cards.locator('select').isDisabled());assert(await by(cards,'批准').isDisabled());
    const next=a.access.revision();
    await dialog(parent,by(cards,'拒绝'),/确认拒绝/,true);
    await by(kids,'核准短剧').waitFor();assert.equal(await kids.locator('.ac-review').count(),0);
    assert.equal(reviews.length,2);
    assert.deepEqual(reviews[1],{id:pending.find(r=>r.season===2).id,uid:child.id,action:'reject',revision:next});
    await kid.reload();await kid.locator('.of-grid .of-name').first().waitFor();
    assert.deepEqual(await kid.locator('.of-grid .of-name').allTextContents(),[markers[0]]);
    await kid.locator('.of-ask').click();
    await result.getByText(/家长已同意/).waitFor();await result.getByText(/家长未同意/).waitFor();
    for(const actor of [child,member]){
      const title=actor===child?markers[0]:'成员个人记录';
      const pulse=await req(actor,'me/viewing/pulse',{session:'synthetic'+actor.id,seq:1,
        source,id:key.seriesId,title,adult:false,active:false,elapsedMs:12000});
      assert.equal(pulse.status,200);
    }
    const stats=parent.locator('#akViewingDialog');
    await by(kids,'查看 test_child 的观看统计与限额').click();
    await by(stats,'按剧').click();await stats.getByText(markers[0],{exact:false}).first().waitFor();
    await by(stats,'按时段').click();await stats.getByText('24 小时分布').waitFor();
    await stats.locator('#akViewClose').click();
    await by(panel,'查看 test_member 的观看统计与限额').click();
    await stats.locator('.vw-control').first().waitFor();
    assert.doesNotMatch(await stats.innerText(),/成员个人记录|按剧|按时段|每日明细/);
    const report=(await req(admin,'accounts/viewing?uid='+member.id)).data;
    assert(report.totalMs>0);for(const k of ['titles','periods','hours'])assert(!Object.hasOwn(report,k));
    assert.deepEqual(errors,[]);
    console.log('PASS',engine.name(),width,height,'儿童主动申请、逐季核准与撤销、二次确认、同季及私有范围、批准与拒绝、统计分级');
  }catch(e){
    console.error('回环演练',width,errors,await kid?.locator('body').innerText().then(t=>t.slice(-200)),
      await parent?.locator('#familyBody').innerText().then(t=>t.slice(-200)));
    throw e;
  }finally{await Promise.all(pages.map(p=>p.close()));await a.close();}
}
try{for(const [w,h]of [[390,844],[1280,900]])await run(w,h);}finally{await browser.close();}
