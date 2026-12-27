// 同一浏览器先登录普通成员，再登录主管理员。旧混合桶里的其他账号记录不能进入主管理员名下。
import assert from 'node:assert/strict';
import {chromium,webkit} from 'playwright-core';
import {setup} from './release24-acl-fixture.mjs';
const fixture=await setup({accounts:true});
const {base,actors,users}=fixture;
try{
  for(const engine of [chromium,webkit]){
    const browser=await engine.launch(engine===chromium?{channel:'chrome'}:{});
    try{
      const p=await browser.newPage({serviceWorkers:'block'});
      p.setDefaultTimeout(6500);
      const failed=[];
      p.on('pageerror',e=>failed.push(e.message));
      await p.route('**/*',route=>new URL(route.request().url()).origin===base?route.continue():route.abort());
      const raw=JSON.stringify([['101','guest',33],['102','u2',35],['103','guest',4],['104',null,55]].map(
        ([id,viewer,pos])=>({source:'hongguo',title:'旧进度',viewer,id,pos,epIdx:0,at:Date.now()-500,dur:70})));
      await p.addInitScript(({raw,token})=>{
        if(localStorage.getItem('hg_guest_history_v2'))return;
        localStorage.setItem('hg_watch_v1',raw);
        localStorage.setItem('hg_guest_history_v2','original');
        localStorage.setItem('hg_user_token',token);
      },{raw,token:actors.member.token});
      const ready=async navigate=>{
        const [reply]=await Promise.all([p.waitForResponse(r=>r.url().includes('/api/me/follows/updates')),navigate()]);
        assert.equal(reply.status(),200);
        await reply.finished();
        await p.waitForLoadState('networkidle');
      };
      await ready(()=>p.goto(base+'/?debug=1'));
      await p.waitForFunction(()=>window.__hg?.state?.user);
      assert.equal(await p.evaluate(()=>localStorage.getItem('ak_shared_history_v1')),null);
      assert.deepEqual(users.listHistory(actors.member.id),[]);
      await p.evaluate(token=>localStorage.setItem('hg_user_token',token),actors.admin.token);
      const accepted=p.waitForResponse(r=>r.url().endsWith('/api/me/history')&&r.request().method()==='PUT');
      await ready(()=>p.reload());
      assert.equal((await accepted).status(),200);
      const hist=()=>users.listHistory(actors.admin.id).map(e=>[e.id,e.pos]);
      assert.deepEqual(hist(),[['101',33]]);
      assert.equal(await p.evaluate(()=>localStorage.getItem('hg_watch_v1')),raw);
      assert.deepEqual(users.listHistory(actors.member.id),[]);
      users.clearHistory(actors.admin.id);
      await p.evaluate(uid=>localStorage.removeItem('hg_watch_v1:u'+uid),actors.admin.id);
      await ready(()=>p.reload());await p.waitForFunction(()=>window.__hg?.state?.user);await p.waitForTimeout(450);
      assert.deepEqual(hist(),[]);
      assert.deepEqual(failed,[]);
      console.log('PASS',engine.name(),'仅主管理员承接确属访客且超过十秒的记录，原缓存未变，清空后重启未恢复');
    }finally{await browser.close();}
  }
}finally{await fixture.close();}
