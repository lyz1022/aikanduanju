// R08　订阅、下载一级入口的键盘操作与焦点恢复。
import {chromium,webkit} from 'playwright-core';
import {startLab} from './display-scale-host.mjs';
import assert from 'node:assert/strict';
const lab=await startLab();
try{
  for(const engine of [chromium,webkit]){
    const browser=await engine.launch(engine===chromium?{channel:'chrome'}:{});
    try{
      const p=await browser.newPage({serviceWorkers:'block'});
      p.setDefaultTimeout(5000);
      const errors=[];p.on('pageerror',e=>errors.push(e.message));
      await p.goto(lab.base+'/?token='+lab.token+'#offline');
      await p.locator('.of-grid .of-cover').first().waitFor();
      for(const [width,height] of [[1280,800],[390,844]]){
        await p.setViewportSize({width,height});
        for(const [nav,modal,close] of [['navSubs','subscriptionsModal','subsClose'],['navTasks','downloadsModal','btnDlClose']]){
          for(const key of ['Escape','Enter']){
            await p.locator('#'+nav).focus();await p.keyboard.press('Enter');
            await p.locator('#'+modal).waitFor();
            assert.equal(await p.evaluate(()=>document.activeElement?.id),close,'打开后关闭按钮可操作');
            await p.keyboard.press(key);
            await p.locator('#'+modal).waitFor({state:'hidden'});
            assert.equal(await p.evaluate(()=>document.activeElement?.id),nav,'应回到顶部导航来源');
            await p.waitForTimeout(160);
            assert.equal(await p.evaluate(()=>document.activeElement?.id),nav,'路由结束后仍保留焦点');
          }
          console.log('PASS',engine.name(),width,nav,'键盘打开，确认关闭或 Escape，焦点回到原按钮');
        }
      }
      assert.deepEqual(errors,[]);
    }finally{await browser.close();}
  }
}finally{await lab.close();}
