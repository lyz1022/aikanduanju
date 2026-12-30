// 本地管理面板回放，复用真实的来源管理器与统计接口，拦截所有非回环请求。
import assert from "node:assert/strict";
import {chromium} from "playwright-core";
import {mkdtemp, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import path from "node:path";
import {fileURLToPath} from "node:url";
import {SourceManager} from "../sources/manager.mjs";
import {createServer} from "../http.mjs";
import {isMature} from "../recommend-pool.mjs";

const dataDir=await mkdtemp(path.join(tmpdir(),"source-ui-"));
const builtinDir=fileURLToPath(new URL("../../sources/builtin",import.meta.url));
const webDir=fileURLToPath(new URL("../../web",import.meta.url));
const disabledSources="duanju-one,heitao,jinguoduanju,xingya,yeguo,huangdou";
const sources=new SourceManager({dataDir,builtinDir,disabledSources});
const platforms=sources.list().sources;
const visible=platforms.filter(s=>!isMature({source:s.id},sources));
const health=sources.health, id="hongguo";
health.sample(id,"catalog").success();
health.sample(id,"catalog").failure({code:"TIMEOUT",message:"https://secret.invalid/?token=SECRET"});
health.sample(id,"stream").success("web");
health.scheduled(id,Date.now()+60_000);
const now=Date.now();
health.reportPosterProbe(id,{ok:true,at:now,samples:1,nextAt:now+3600000});
const backup={active:"backup",current:"ok",candidate:"unknown",lastSwitchAt:now-7200000,
  primaryCheckedAt:now-60000,primaryNextCheckAt:now+3540000};
const notice={kind:"source",id:1,category:"已切回主站",level:"info",title:"模拟来源",at:now,read:false};
const posterDown={...notice,id:2,category:"海报异常",level:"error"};
const posterRecovered={...notice,id:3,category:"海报已恢复"};
let checks=0;
const catalog={async health(source){
  checks++;
  health.sample(source,"catalog").success();
  return {source,ok:true,items:1};
}};
const server=createServer({sources,webDir,provider:{},catalog,token:'isolated-only',siteAccess:{enabled:false}});
const browser=await chromium.launch({channel:"chrome",headless:true});
try{
  await new Promise(r=>server.listen(0,"127.0.0.1",r));
  const origin="http://127.0.0.1:"+server.address().port;
  for(const width of [360,1440]){
    health.routeCheck("huangtao",{active:"primary",current:"failed",cause:"ROUTE_DNS",
      candidate:"failed",candidateCause:"ROUTE_CDN"});
    health.routeCheck("huangguo",{...backup,cause:"ROUTE_CONNECT",candidate:"ok",
      primary:"ok",primarySuccesses:1});
    const page=await browser.newPage({viewport:{width,height:800},serviceWorkers:"block"});
    const errors=[];
    page.setDefaultTimeout(3500);
    page.on("pageerror",e=>errors.push(e.message));
    await page.route("**/*",route=>{
      const url=new URL(route.request().url());
      if (url.origin!==origin) return route.abort();
      if (url.pathname==="/api/inbox") return route.fulfill({json:{scope:"guest",
        prefs:{quiet:{enabled:false},muted:[]},items:url.searchParams.get("adult")==="1"?[notice,posterDown,posterRecovered]:[]}});
      if (url.pathname.startsWith("/api/")&&!url.pathname.startsWith("/api/sources"))
        return route.fulfill({json:{items:[],classes:[]}});
      return route.continue();
    });
    await page.goto(origin+"/?manage=1");
    const list=page.locator("#srcList");
    await list.locator(".srcrow").first().waitFor();
    assert.deepEqual((await list.locator(".srcid").allTextContents()).sort(),visible.map(s=>s.id).sort());
    assert.equal(await list.locator(".src-report").count(),visible.length,"每个可见来源应有健康统计");
    assert.ok(!(await list.innerText()).includes("黄桃"));
    const row=list.locator(".srcrow").first();
    const summary=row.locator(".src-report summary");
    assert.ok((await summary.boundingBox()).height>=44);
    assert.match(await summary.innerText(),/24 小时/);
    await summary.press("Enter");
    const panel=row.locator(".src-report");
    const text=await panel.innerText();
    for (const value of ["目录","取流","海报","海报抽检 · 通过 · 1 部","上次抽检","下次抽检","落盘","未知","最近成功","请求超时","下次检查","官网兼容","切换原因","首块校验"])
      assert.ok(text.includes(value),value);
    assert.doesNotMatch(text,/secret|SECRET|https?:/);
    assert.doesNotMatch(text,/主站复检|上次切换/);
    assert.equal(checks,width===360?0:1);
    if (width===360) assert.match(text,/50%.*2 次/);
    assert.ok(await list.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
    await row.getByRole("button",{name:"自检"}).click();
    await row.locator(".srchealth.ok").waitFor();
    assert.equal(await panel.evaluate(el=>el.open),true);
    if (width===360) assert.match(await panel.innerText(),/66.7%.*3 次/);
    await page.addInitScript(()=>localStorage.setItem("hg_adult_enabled_v1","1"));
    await page.goto(origin+"/?manage=1");
    await list.locator(".srcrow").first().waitFor();
    assert.deepEqual((await list.locator(".srcid").allTextContents()).sort(),platforms.map(s=>s.id).sort());
    for(const [source,labels] of [
      ["huangtao",["当前线路 · 主站","目录不可用","DNS 解析失败","候选线路","未通过验证","视频分片域名未通过核验"]],
      ["huangguo",["当前线路 · 备用站","目录可用","原线路 网络连接失败","候选线路","已通过验证",
        "上次切换","主站复检 · 已通过 1/2","下次通过后自动切回","上次复检","下次复检"]]
    ]) {
      const details=list.locator('.srcrow').filter({has:page.locator('.srcname[title="'+source+'"]')}).locator('.src-report');
      await details.locator('summary').press('Enter');
      const body=await details.innerText();
      for(const label of [...labels,"最近验线"])assert.ok(body.includes(label),label);
      assert.ok(await list.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
      await details.locator('summary').press('Enter');
    }
    health.routeCheck("huangtao",{...backup,primary:"failed",primaryCause:"ROUTE_DNS",primarySuccesses:0,
      candidate:"ok",cause:"ROUTE_DNS"});
    health.routeCheck("huangguo",{active:"primary",current:"ok",candidate:"ok",primary:"ok",
      primaryCheckedAt:now,primarySuccesses:2,lastSwitchAt:now});
    await page.goto(origin+"/?manage=1");
    for (const [source,active] of [["huangtao","备用站"],["huangguo","主站"]]) {
      const report=list.locator('.srcrow').filter({has:page.locator('.srcname[title="'+source+'"]')}).locator('.src-report');
      assert.ok((await report.locator('summary').innerText()).startsWith(active));
      await report.locator('summary').press('Enter');
      const text=await report.innerText();
      assert.match(text,/上次切换 \d/);
      assert.doesNotMatch(text,/目录不可用|下次通过后自动切回/);
      if (source==="huangtao") {
        const current=report.locator(':scope > div > div').filter({hasText:"当前线路"});
        assert.match(await current.innerText(),/目录可用/);
        assert.doesNotMatch(await current.innerText(),/DNS/);
        assert.match(text,/主站复检 · 未通过[\s\S]*DNS 解析失败/);
      } else assert.doesNotMatch(text,/主站复检|下次复检/);
      assert.ok(await list.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
      await report.locator('summary').press('Enter');
    }
    await page.locator('#btnManageClose').click();
    await page.locator('#btnInbox').dispatchEvent('click');
    await page.locator('#inboxFeed').waitFor({state:'visible'});
    assert.deepEqual(await page.locator('#inboxList [data-level="info"] .inbox-kind').allInnerTexts(),["已切回主站","海报已恢复"]);
    await page.locator('#inboxImportant').click();
    assert.equal(await page.locator('#inboxList li').count(),1);
    assert.equal(await page.locator('#inboxList [data-level="error"] .inbox-kind').innerText(),"海报异常");
    assert.deepEqual(errors,[]);
    console.log(width+"px 来源管理、隐藏范围、键盘展开、自检刷新、主站复检和通知分类通过");
    await page.close();
  }
} finally {
  await browser.close();
  await new Promise(r=>server.close(r));
  sources.close();
  await rm(dataDir,{recursive:true,force:true});
}
