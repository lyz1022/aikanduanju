import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { deflateSync } from "node:zlib";
import { render, extractPosterCandidates, pageUrl } from "../poster-browser.mjs";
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
  console.log("synthetic browser: immutable document, dynamic exact URLs, WebP fallback, disallowed requests blocked; 2 decoded covers");
} finally {await browser.close()}
