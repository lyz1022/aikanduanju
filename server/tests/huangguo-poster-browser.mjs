import assert from "node:assert/strict";
import https from "node:https";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { mock } from "node:test";
import { chromium } from "playwright-core";
import { deflateSync } from "node:zlib";
import { render, extractPosterCandidates, pageUrl } from "../poster-browser.mjs";
import { createCovers } from "../covers.mjs";
import { captureDefaults } from "../sources/poster-capture-rules.mjs";
const site = new URL(pageUrl("huangguo","/ai-duanju/"));
const base = "https://pic.moving.cn";
const original = [base+"/a.jpg?auth_key=demo",base+"/b.png"];
const derived = ["https://new2.moving.cn/a.jpg.webp","https://new2.moving.cn/b.png.webp"];
const forbidden = [base+"/evil.png",original[0]+"x","https://new2.moving.cn/evil.jpg.webp",
  "https://pic.moving.cn/evil.mp4","https://pic.unrelated.cn/a.jpg","https://pic.unrelated.cn/b.jpg",
  "https://127.0.0.1/a.jpg","https://pic.moving.cn:444/a.jpg"];
const section = (id,url) => '<a class="hg-drama-card__cover-link" href="/video/'+id+'/"><img width="160" height="200" data-src="'+url+'"></a>';
const rows = section(1,original[0])+section(2,original[1]);
const poison = '<template>'+section(3,forbidden[4])+section(4,forbidden[5])+'</template><!--'+section(3,forbidden[4])+section(4,forbidden[5])+'-->'+
  '<script type="application/json">'+JSON.stringify(section(3,forbidden[4])+section(4,forbidden[5]))+'</script><img data-src="'+forbidden[4]+'">';
const script = `(async()=>{const reject=${JSON.stringify(forbidden)};await Promise.all(reject.map(url=>fetch(url).catch(()=>{})));
  await Promise.all([...document.querySelectorAll('a.hg-drama-card__cover-link img')].map(async (img,i)=>{
    let response;try {response=await fetch(${JSON.stringify(derived)}[i]);} catch{response=await fetch(img.dataset.src)}
    img.src=URL.createObjectURL(new Blob([await response.arrayBuffer()],{type:'image/png'}));
  }));})();`;
const document = '<!doctype html><html><head><meta charset="utf-8"></head><body>'+rows+poison+'<script src="/static/test.js"></script></body></html>';
const config = 'define({"webp":{"enabled":true,"base":"https://new2.moving.cn","hosts":["pic.moving.cn","pic.unrelated.cn"]}});';
const crc32 = buf => {let v=0xffffffff;for(const b of buf){v^=b;for(let k=0;k<8;k++)v=v&1?(v>>>1)^0xedb88320:v>>>1;}return (v^0xffffffff)>>>0;};
const chunk=(type,data)=>{const t=Buffer.from(type);const n=Buffer.alloc(4),crc=Buffer.alloc(4);n.writeUInt32BE(data.length);crc.writeUInt32BE(crc32(Buffer.concat([t,data])));return Buffer.concat([n,t,data,crc]);};
const h=Buffer.alloc(13);h.writeUInt32BE(160);h.writeUInt32BE(200,4);h[8]=8;h[9]=2;
const image=Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]),chunk("IHDR",h),chunk("IDAT",deflateSync(Buffer.alloc(200*(160*3+1),0))),chunk("IEND",Buffer.alloc(0))]);
const calls=[],rendered=[];
let webp;
const stub=async (href,_ref,_signal,strictGlobal)=>{
  calls.push(href);
  assert.equal(Boolean(strictGlobal),[...original,...derived].includes(href));
  const file=(body,contentType)=>({body:Buffer.isBuffer(body)?body:Buffer.from(body),contentType});
  if(href===site.href)return file(document,"text/html; charset=utf-8");
  if(href===site.origin+"/cdn-config.js") return file(config,"application/javascript");
  if(href===site.origin+"/static/test.js") return file(script,"application/javascript");
  if(href===derived[0])throw new Error("synthetic WebP failure");
  if(href===original[0])return file(image,"binary/octet-stream");
  if(href===derived[1])return file(webp,"binary/octet-stream");
  throw new Error("unexpected URL");
};
const browser=await chromium.launch({executablePath:process.env.CHROME_PATH||"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",headless:true,chromiumSandbox:true,
  args:["--host-resolver-rules=MAP * ~NOTFOUND","--proxy-server=http://127.0.0.1:1","--proxy-bypass-list=<-loopback>"]});
try {
  const ctx=await browser.newContext({serviceWorkers:"block"});
  try {
    const p=await ctx.newPage();await p.route("**/*",r=>r.abort());
    webp=Buffer.from(await p.evaluate(()=>{const c=document.createElement("canvas");c.width=160;c.height=200;return c.toDataURL("image/webp").split(",")[1]}),"base64");
    assert.deepEqual(await p.evaluate(extractPosterCandidates,{source:"huangguo",html:document}),[["1",original[0]],["2",original[1]]]);
    const tao = rows.replaceAll("hg-drama-card__cover-link","poster-link").replaceAll("/video/","/drama/");
    const mismatch = tao.replaceAll("poster-link", 'poster-link" data-track-item-id="9');
    for (const style of ["poster-link","rank-row-art","rank-lead-art","rank-runner-art"]) {
      const html = tao.replaceAll("poster-link",style) + mismatch + document;
      assert.deepEqual(await p.evaluate(extractPosterCandidates,{source:"huangtao",html}),[["1",original[0]],["2",original[1]]]);
    }
  }finally{await ctx.close()}
  await render(browser,"huangguo",site.href,(id,jpeg)=>{assert.equal(jpeg[0],255);assert.equal(jpeg[1],216);rendered.push(id)},stub);
  assert.deepEqual(rendered.sort(),["1","2"]);
  assert.equal(calls.filter(u=>u===site.href).length,1);
  assert.equal(calls.filter(u=>u===site.origin+"/cdn-config.js").length,1);
  assert.ok(calls.includes(derived[0])&&calls.includes(derived[1])&&calls.includes(original[0]));
  assert.ok(forbidden.every(u=>!calls.includes(u)));
  for(const source of ["huangguo","huangtao"]){
    const doc=new URL(pageUrl(source,"/ai-duanju/"));
    const ids=["21058","14283","13670","81001","81002","81003","81004"];
    const raw=ids.map(id=>base+"/"+id+".png?auth_key=demo");
    const small=ids.map(id=>"https://new2.moving.cn/"+id+".png.webp");
    const links=ids.map((id,i)=>section(id,raw[i])).join("");
    const html=(source==="huangguo"?links:links.replaceAll("hg-drama-card__cover-link","poster-link").replaceAll("/video/","/drama/"))+
      '<script src="/static/response-types.js"></script>';
    const js=`[...document.images].forEach(async (img,i)=>{
      let r;
      try{ r=await fetch(${JSON.stringify(small)}[i]); }
      catch{ try{r=await fetch(img.dataset.src)} catch{return;} }
      img.src=URL.createObjectURL(new Blob([await r.arrayBuffer()], {type:"image/png"}));
    });`;
    const originals=[],done=[],failures=new Map();
    const compressed=[];
    const synthetic=async (url,_ref,_signal,strictGlobal,original)=>{
      if(url===doc.href)return {body:Buffer.from(html),contentType:"text/html"};
      if(url===doc.origin+"/cdn-config.js")return {body:Buffer.from(config),contentType:"application/javascript"};
      if(url===doc.origin+"/static/response-types.js")return {body:Buffer.from(js),contentType:"application/javascript"};
      const n=small.indexOf(url);
      if(n>=0){
        compressed.push(ids[n]);
        if(n===0 || n===1)return {body:image,contentType:n===0?"image/png":"image/jpg"};
        return {body:Buffer.from("<html>fallback</html>"),contentType:"image/png"};
      }
      const index=raw.indexOf(url);
      originals.push([ids[index],strictGlobal,original]);
      if(index===2)return {body:Buffer.concat([image,Buffer.alloc(3500000)]),contentType:"binary/octet-stream"};
      if(index===3)return {body:Buffer.alloc(8*1024*1024+1),contentType:"image/png"};
      if(index===4)return {body:Buffer.from("not an image"),contentType:"text/html"};
      if(index===5)throw Object.assign(new Error("fixture"),{code:"ETIMEDOUT"});
      if(index===6)return {body:Buffer.from("corrupt"),contentType:"image/jpeg"};
      throw new Error("Unexpected original");
    };
    const start=Date.now();
    await render(browser,source,doc.href,id=>done.push(id),synthetic,(id,code)=>failures.set(id,code));
    assert.deepEqual(done.sort(),ids.slice(0,3).sort());
    assert.deepEqual(originals.sort(),ids.slice(2).map(id=>[id,true,true]).sort());
    assert.deepEqual(Object.fromEntries(failures),{81001:"TOO_BIG",81002:"CODEC_UNSUPPORTED",81003:"TIMEOUT",81004:"CODEC_UNSUPPORTED"});
    assert.ok(Date.now()-start<8000,"明确的错误不能一直等到页面超时");
    done.length=originals.length=compressed.length=0;
    await render(browser,source,doc.href,id=>done.push(id),synthetic,undefined,"21058");
    assert.deepEqual(done,["21058"]);
    assert.deepEqual(compressed,["21058"]);
    assert.deepEqual(originals,[]);
    // 在传输边界提供合成响应，让线上读取器实际执行流式上限及图片类型检查。
    const transport=mock.method(https,"request",options=>{
      const req=new EventEmitter();
      req.destroy=error=>req.emit("error",error);
      req.end=async ()=>{
        try {
          const url="https://"+options.hostname+options.path;
          const {body,contentType}=await synthetic(url,null,null,options.agent===false,raw.includes(url));
          const res=Readable.from([body]);
          res.headers={"content-type":contentType,"content-length":String(body.length)};
          res.statusCode=200;
          req.emit("response",res);
        } catch (error) { req.emit("error",error); }
      };
      return req;
    });
    try {
      done.length=0;
      failures.clear();
      await render(browser,source,doc.href,id=>done.push(id),undefined,(id,code)=>failures.set(id,code),"13670");
      assert.deepEqual(done,["13670"]);
      assert.equal(failures.size,0);
    } finally { transport.mock.restore(); }
  }
  const card=(id,title,url)=>'<div class="hg-drama-card">'+section(id,url)+'<h2 class="hg-drama-card__title">'+title+'</h2></div>';
  const latestURL=base+"/latest.png", latestCard=card("102","测试 第三季",latestURL);
  const channel='<div class="hg-card-grid" data-channel-panel="hot">'+card("101","测试",original[0])+'</div>'+
    '<div class="hg-card-grid" data-channel-panel="latest" hidden></div><template data-panel-cards="latest">'+latestCard+'</template>';
  const wrap=row=>'<div class="hg-search-results">'+row+'</div>';
  for(const result of [wrap(latestCard),wrap(card("999","测试 第三季",latestURL)),wrap(card("102","其他",latestURL)),
      latestCard+wrap(card("999","测试 第三季",original[0]))]) {
    const requested=[];
    const synthetic=async url=>{
      requested.push(url);
      if(url===site.href || url.startsWith(site.origin+"/search/video/"))
        return {body:Buffer.from((url===site.href?channel:result)+'<script src="/static/fill.js"></script>'),contentType:"text/html; charset=utf-8"};
      if(url===site.origin+"/cdn-config.js")return {body:Buffer.from(config),contentType:"application/javascript"};
      if(url===site.origin+"/static/fill.js")return {body:Buffer.from(`[...document.images].forEach(async img=>{
        const response=await fetch(img.dataset.src);
        img.src=URL.createObjectURL(await response.blob());
      })`),contentType:"application/javascript"};
      if(url===latestURL || url===original[0])return {body:image,contentType:"image/png"};
      throw new Error("unexpected URL");
    };
    const entry={id:"huangguo",builtin:true};
    const covers=createCovers({get:()=>entry},(source,path,emit,site,problem,id,title)=>
      render(browser,source,pageUrl(source,path,site),emit,synthetic,problem,id,title));
    covers.attach(entry,{id:"102",title:"测试 第三季"},{vod_id:"102",vod_name:"测试 第三季",vod_cover_page:"/ai-duanju/"});
    if(result===wrap(latestCard))assert.ok((await covers.get("huangguo","102")).jpeg);
    else await assert.rejects(covers.get("huangguo","102"),{code:"NOT_FOUND"});
    assert.equal(requested.filter(u=>u===site.origin+"/search/video/"+encodeURIComponent("测试 第三季")+"/").length,1);
    assert.equal(requested.filter(u=>u===latestURL).length,result===wrap(latestCard)?1:0);
  }
  for (const source of ["huangguo","huangtao"]) {
    const doc = new URL(pageUrl(source,"/ai-duanju/"));
    const rules = {...captureDefaults(source), links:["cover-new"],attribute:"data-image",priority:"original",
      referer:"image",accept:"modern",signature:"sig",thumbnailPath:"/size",thumbnailSuffix:".png",
      families:[{original:"img",thumbnail:"thumb",suffix:"com",hosts:["initial"],rotate:true}]};
    const original="https://img.relocated.com/card.jpg?sig=demo", small="https://thumb.relocated.com/size/card.jpg.png";
    const cdn='define({"webp":{"enabled":true,"base":"https://thumb.relocated.com","hosts":["img.relocated.com"]}});';
    const basepath = source==="huangguo" ? "video" : "drama";
    const html='<a class="cover-new" href="/'+basepath+'/23/"><img width="160" height="200" data-image="'+original+'"></a>';
    const script=`(async()=>{const img=document.images[0];let res;
      try { res=await fetch("${small}"); } catch { res=await fetch(img.dataset.image); }
      img.src=URL.createObjectURL(await res.blob());
    })();`;
    const file=(body,contentType)=>({body:Buffer.from(body),contentType});
    for (const failure of [false,true]) {
      const calls=[],done=[];
      const request=async (url,referer,signal,strict,raw,accept)=>{
        if(url===doc.href)return file(html+'<script src="/static/changed.js"></script>',"text/html");
        if(url===doc.origin+"/cdn-config.js")return file(cdn,"application/javascript");
        if(url===doc.origin+"/static/changed.js")return file(script,"application/javascript");
        calls.push([url,referer,strict,raw,accept]);
        if(failure && raw)throw new Error("missing original");
        return file(image,"image/png");
      };
      await render(browser,source,doc.href,(id,b)=>done.push([id,b.toString("hex",0,3)]),request,
        undefined,"23",undefined,rules,undefined,true);
      const expected=[original,...(failure?[small]:[])];
      assert.deepEqual(calls,expected.map(url=>[url,new URL(url).origin+"/",true,url===original,"image/avif,image/webp,image/jpeg,image/png"]));
      assert.deepEqual(done,[["23","ffd8ff"]]);
    }
    // 原生 src 图片同样要求正确的剧号、配置配对和浏览器像素解码。
    const direct = {...rules,attribute:"src",referer:"none",accept:"image"};
    const requests=[],decoded=[];
    await render(browser,source,doc.href,id=>decoded.push(id),async(url,ref,signal,strict,raw,accept)=>{
      if(url===doc.href)return file(html.replace("data-image=","src="),"text/html");
      if(url===doc.origin+"/cdn-config.js")return file(cdn,"application/javascript");
      requests.push([url,ref,accept]);
      return file(image,"image/png");
    },undefined,"23",undefined,direct,undefined,true);
    assert.deepEqual(decoded,["23"]);
    assert.ok(requests.length && requests.every(([url,ref,accept])=>url===original && !ref && accept==="image/*"));
  }
  console.log("黄果及黄桃模拟目录通过。已验证图床轮换、海报选择器、请求头、两种优先级与回退、3.5 MB 原图、单剧补档、隐藏分类、错误分流和地址限制。");
} finally {await browser.close()}
