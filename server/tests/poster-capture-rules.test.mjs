import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createCovers } from "../covers.mjs";
import { discoverPosterURLs, pageUrl, probeCapturePoster } from "../poster-browser.mjs";
import { captureDefaults, validateCaptureRules } from "../sources/poster-capture-rules.mjs";

for (const id of ["huangguo", "huangtao"]) {
  test(id + " · 内置与源包海报规则可校验，严格拒绝越界配置", () => {
    const rules = captureDefaults(id);
    validateCaptureRules(id,JSON.parse(readFileSync(new URL("../../source-hub/"+id+"/poster.json",import.meta.url))));
    assert.equal(validateCaptureRules(id,rules),rules);
    for (const patch of [
      {mode:"direct"}, {priority:"random"}, {referer:"http://127.0.0.1/"}, {accept:"image/jpeg\nX-Test: bad"},
      {headers:{Cookie:"x"}}, {links:["a:not(.fake)"]}, {attribute:"style"}, {attribute:"src][src"},
      {title:"div a"}, {signature:"a&b"}, {thumbnailPath:"//example.com"}, {thumbnailPath:"/../x"},
      {thumbnailSuffix:"?query"}, {families:[]}, {families:[...rules.families,...rules.families]},
      ...[{suffix:"local"},{suffix:"cn.example"},{original:"pic."},{original:"*"},
        {thumbnail:"pic"},{hosts:["127.0.0.1"]},{rotate:"yes"},{unknown:true}]
        .map(change=>({families:[{...rules.families[0],...change}]}))
    ]) assert.throws(()=>validateCaptureRules(id,{...rules,...patch}),{code:"BAD_INPUT"});
    assert.throws(()=>validateCaptureRules("hongguo",rules),{code:"BAD_INPUT"});
  });

  test(id + " · 受限域名配对、地址拼接、轮换及目录证据核对", () => {
    const doc = new URL(pageUrl(id,"/ai-duanju/"));
    const rules = {...captureDefaults(id), families:[{original:"img",thumbnail:"small",suffix:"com",hosts:["owned"],rotate:false}],
      thumbnailPath:"/resize/s", thumbnailSuffix:".avif", signature:"sign"};
    const first = "https://img.owned.com/c/12.png?sign=a_b-3", second = "https://img.owned.com/c/13.png";
    const small = "https://small.owned.com/resize/s/c/12.png.avif";
    const config = 'define({"webp":{"enabled":true,"base":"https://small.owned.com","hosts":["img.owned.com"]}});';
    const discover = (rows, cfg=config, ruleset=rules) => discoverPosterURLs(id,doc,rows,cfg,new Map(),ruleset);
    assert.deepEqual([...discover([["12",first]])],[first,small]);
    assert.equal(discover([["12",first]],config.replace("small.owned","small.other")).size,0);
    assert.equal(discover([["12",first],["12",second]]).size,0);
    assert.equal(discover([["12",first]],"").size,0);
    assert.equal(discover([["12",first],["13",second]],"").size,2);
    for (const bad of ["img.owned.com.evil","img.pub.com","small.owned.com","img.owned.cn","img.owned.com:443","127.0.0.1"]) {
      const rows = [["12",first],["13",second]].map(([key,raw])=>[key,raw.replace("img.owned.com",bad)]);
      assert.equal(discover(rows).size,0);
    }
    for (const raw of [first.replace("sign=","auth_key="),first+"#x",first+"&next=x",first.replace("/c/","/%2f/")])
      assert.equal(discover([["12",raw]]).size,0);
    const changed = [["12",first.replace(".owned.",".newhost.")]];
    assert.equal(discover(changed,config.replaceAll(".owned.",".newhost.")).size,0);
    rules.families[0].rotate = true;
    assert.equal(discover(changed,config).size,0);
    assert.equal(discover(changed,config.replaceAll(".owned.",".newhost.")).size,2);
    assert.equal(discoverPosterURLs(id,doc,changed,config.replaceAll(".owned.",".newhost.")).size,0);
  });
}

test("海报预检拒绝非平台站点和无效剧号，外部中断不启动浏览器", async () => {
  const opts = {source:"huangguo",path:"/ai-duanju/",id:"2"};
  for (const change of [{id:"0"},{id:"../../2"},{id:1e17},{source:"archive"},{site:"http://localhost"}])
    await assert.rejects(probeCapturePoster({...opts,...change}),{code:"NOT_FOUND"});
  await assert.rejects(probeCapturePoster({...opts,signal:AbortSignal.abort()}),{code:"TIMEOUT"});
});

test("海报换包后拒收在途结果，保留已有成功缓存，同一剧号按新规则重读", async () => {
  const id = "huangguo", first = captureDefaults(id), next = {...first,priority:"original"};
  const entry = {id,builtin:true,poster:first};
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  const requests = [];
  const old = Buffer.of(1), fresh = Buffer.of(2), bad = Buffer.of(3);
  const covers = createCovers({get:()=>entry}, async (source,path,emit,_site,_problem,_target,_title,poster)=>{
    requests.push(poster);
    if (poster === first) {
      emit("1",old);
      started.resolve();
      await release.promise;
      emit("2",bad);
    } else {
      emit("2",fresh);
    }
  });
  const record = number=>covers.attach(entry,{id:number,title:"示例"},{vod_cover_page:"/ai-duanju/"});
  record("1"); record("2");
  const original = covers.get(id,"2");
  await started.promise;
  entry.poster = next;
  covers.invalidate(id);
  record("2");
  const current = covers.get(id,"2");
  await assert.rejects(original,{code:"BUSY"});
  assert.equal((await current).jpeg,fresh);
  release.resolve();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal((await covers.get(id,"1")).jpeg,old);
  assert.equal((await covers.get(id,"2")).jpeg,fresh);
  assert.deepEqual(requests,[first,next]);
});
