// 本机 Chromium 合成分享页。所有 HTTPS 响应均由内存提供，无平台请求、凭证或视频落盘。
import assert from "node:assert/strict";
import {mock} from "node:test";
import https from "node:https";
import {Readable} from "node:stream";
import {EventEmitter} from "node:events";
import {createHuolongMedia} from "../sources/huolong-media.mjs";

const id="mzc0034rxymihvg",vid="f33810ascu7",title="测试";
const sample={id,vid,title,number:1,orderedVids:[vid,"v3381krpmez"]};
const html='<meta charset="utf-8"><script>const post=url=>fetch(url,{method:"POST",body:"{}"});'+
  'post("https://acc.kairos.qq.com/trpc.kairos.share.ShareService/GetShareInfo").then(()=>'+
  'post("https://vd6.l.qq.com/proxyhttp"));</script>';
const playlist="#EXTM3U\n#EXTINF:1,\n1.ts\n#EXTINF:1,\n2.ts\n#EXT-X-ENDLIST\n";
const video={cid:id,vid,ti:"《测试》 第1话：序章",st:2,enc:"0",drm:0,td:"2.0",
  ul:{ui:[{url:"https://video.gtimg.com/index.m3u8"}],m3u8:playlist}};
const grant={cid:id,vid,cid_title:title,can_play:true};
let share=grant, current=video, parts=[],badPart=false;
const unexpected=[];
const request=mock.method(https,"request",options=>{
  const req=new EventEmitter();
  req.destroy=e=>req.emit("error",e);
  req.end=()=>{
    const reply=(body,type="application/json",status=200,headers={})=>{
      const bytes=Buffer.from(body),res=Readable.from([bytes]);
      res.headers={"content-type":type,"content-length":String(bytes.length),...headers};
      res.statusCode=status;
      req.emit("response",res);
    };
    if (options.hostname==="m.manju.v.qq.com") return reply(html,"text/html");
    if (options.hostname==="acc.kairos.qq.com") return reply(JSON.stringify(share));
    if (options.hostname==="vd6.l.qq.com") return reply(JSON.stringify({vinfo:{
      code:"0.0",em:0,exem:0,preview:2,vl:{vi:[current]}
    }}));
    if (options.hostname==="video.gtimg.com" && /^\/[12]\.ts$/.test(options.path)) {
      parts.push(options.path);
      const bytes=Buffer.alloc(188);
      if (!badPart) bytes[0]=0x47;
      return reply(bytes,"video/mp2t",206,{"content-range":"bytes 0-187/188"});
    }
    unexpected.push(options.hostname);
    req.emit("error",new Error("不允许向外联网"));
  };
  return req;
});
const media=createHuolongMedia();
try {
  for(const probe of [true,false]){
    parts=[];
    const result=await media.resolve(sample,{probe});
    assert.equal(result.duration,2);
    assert.deepEqual(parts.sort(),probe?["/1.ts","/2.ts"]:["/1.ts"]);
  }
  parts=[];
  current={...video,ti:title};
  share={...grant,vid:undefined};
  await assert.rejects(media.resolve(sample),{code:"RESTRICTED",probeReason:"episode"});
  share={...grant,can_play:false};
  await assert.rejects(media.resolve(sample,{probe:true}),{code:"RESTRICTED",probeReason:"permission"});
  share=grant;
  current={...video,ti:"测试 第2话"};
  await assert.rejects(media.resolve(sample),{code:"RESTRICTED",probeReason:"episode"});
  assert.equal(parts.length,0);
  current=video;
  badPart=true;
  await assert.rejects(media.resolve(sample),{code:"UPSTREAM",probeReason:"segment"});
  assert.deepEqual(unexpected,[]);
  console.log("腾讯火龙 · 合成分享页验证通过，已核对授权、标题、完整目录、分段和首片错误。");
} finally {
  await media.close();
  request.mock.restore();
}
