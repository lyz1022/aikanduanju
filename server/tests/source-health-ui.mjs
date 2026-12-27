// 本地管理面板回放，复用真实的来源管理器与统计接口，拦截所有非回环请求。
import assert from "node:assert/strict";
import {chromium} from "playwright-core";
import {mkdtemp, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import path from "node:path";
import {fileURLToPath} from "node:url";
import {SourceManager} from "../sources/manager.mjs";
import {createServer} from "../http.mjs";

const dataDir=await mkdtemp(path.join(tmpdir(),"source-ui-"));
const builtinDir=fileURLToPath(new URL("../../sources/builtin",import.meta.url));
const webDir=fileURLToPath(new URL("../../web",import.meta.url));
const disabledSources="duanju-one,heitao,jinguoduanju,xingya,yeguo,huangdou";
const sources=new SourceManager({dataDir,builtinDir,disabledSources});
const health=sources.health, id="hongguo";
health.sample(id,"catalog").success();
health.sample(id,"catalog").failure({code:"TIMEOUT",message:"https://secret.invalid/?token=SECRET"});
health.sample(id,"stream").success("web");
health.scheduled(id,Date.now()+60_000);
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
    const page=await browser.newPage({viewport:{width,height:800},serviceWorkers:"block"});
    const errors=[];
    page.setDefaultTimeout(3500);
    page.on("pageerror",e=>errors.push(e.message));
    await page.route("**/*",route=>{
      const url=new URL(route.request().url());
      if (url.origin!==origin) return route.abort();
      if (url.pathname.startsWith("/api/")&&!url.pathname.startsWith("/api/sources"))
        return route.fulfill({json:{items:[],classes:[]}});
      return route.continue();
    });
    await page.goto(origin+"/?manage=1");
    const list=page.locator("#srcList");
    await list.locator(".srcrow").first().waitFor();
    assert.equal(await list.locator(".src-report").count(),7,"每个可见来源应有健康统计");
    assert.ok(!(await list.innerText()).includes("黄桃"));
    const row=list.locator(".srcrow").first();
    const summary=row.locator(".src-report summary");
    assert.ok((await summary.boundingBox()).height>=44);
    assert.match(await summary.innerText(),/24 小时/);
    await summary.press("Enter");
    const panel=row.locator(".src-report");
    const text=await panel.innerText();
    for (const value of ["目录","取流","海报","落盘","未知","最近成功","请求超时","下次检查","官网兼容","切换原因","首块校验"])
      assert.ok(text.includes(value),value);
    assert.doesNotMatch(text,/secret|SECRET|https?:/);
    assert.equal(checks,width===360?0:1);
    if (width===360) assert.match(text,/50%.*2 次/);
    assert.ok(await list.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
    await row.getByRole("button",{name:"自检"}).click();
    await row.locator(".srchealth.ok").waitFor();
    assert.equal(await panel.evaluate(el=>el.open),true);
    if (width===360) assert.match(await panel.innerText(),/66.7%.*3 次/);
    assert.deepEqual(errors,[]);
    console.log(width+"px 来源管理、隐藏范围、键盘展开、自检刷新通过");
    await page.close();
  }
} finally {
  await browser.close();
  await new Promise(r=>server.close(r));
  sources.close();
  await rm(dataDir,{recursive:true,force:true});
}
