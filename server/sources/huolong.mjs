// 火龙的公开目录与网页播放权限并不一致。候选只进入后台队列，
// 展示、搜索、详情、订阅和播放都使用同一份按有序分集 ID 核验的片单。
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {randomUUID} from "node:crypto";
import {fail} from "../errors.mjs";
import {createHuolongCatalog} from "./huolong-catalog.mjs";
import {createHuolongMedia,huolongTitleReason} from "./huolong-media.mjs";
import {probeReason,probeText} from "./probe-reasons.mjs";

const HOUR = 3600000;
const SAME = (a,b) => a && b && a.id === b.id && a.title === b.title &&
  a.vids.length === b.vids.length && a.vids.every((v,i)=>b.vids[i]===v);
function valid(item) {
  return item && typeof item.id==="string" && /^[a-zA-Z0-9]{15}$/.test(item.id) && !huolongTitleReason(item.title) &&
    Array.isArray(item.vids) && item.vids.length && Array.from(item.vids).every(v=>typeof v==="string" && /^[a-zA-Z0-9]{11}$/.test(v)) &&
    new Set(item.vids).size===item.vids.length;
}
function vod(item) {
  const n=item.vids.length;
  return {vod_id:item.id,vod_name:item.title,vod_pic:item.cover,vod_content:item.desc,tags:item.tags,
    vod_total:n,vod_finished:item.finished, vod_remarks:n+"集"+(item.finished===true?" · 已完结":item.finished===false?" · 更新中":"")};
}
export function createHuolongRuntime(dataDir,{rules,poster,catalog=createHuolongCatalog(undefined,{rules,poster}),media=createHuolongMedia({rules}),now=Date.now,sourceHealth}={}) {
  const file=path.join(dataDir,"huolong-verified.json");
  const stopping=new AbortController();
  const verified=new Map(), queue=new Map(), cooldown=new Map(), views=new Map(), sessions=new Map();
  const logs=[];
  let closed=false, active=null, timer, refreshTimer, refreshJob, page=1, refreshing=false;
  const log=msg=>{logs.push(new Date(now()).toISOString()+" "+msg);if(logs.length>80)logs.shift();};
  function current(id) {
    const item=verified.get(id);
    return item && now()>=item.checkedAt && now()-item.checkedAt<6*HOUR ? item : null;
  }
  try {
    const data=JSON.parse(fs.readFileSync(file,"utf8"));
    if (data.version===1) for (const item of data.rows) {
      if (valid(item) && item.checked===item.vids.length && Number.isSafeInteger(item.checkedAt)) verified.set(item.id,item);
    }
  } catch(e) {if(e.code!=="ENOENT")log("核验记录不可读，将重新检查");}
  function persist() {
    if (closed) return;
    const tmp=file+"."+randomUUID()+".tmp";
    try {
      fs.writeFileSync(tmp,JSON.stringify({version:1,rows:[...verified.values()]}),{flag:"wx",mode:0o600});
      fs.renameSync(tmp,file);
    } catch {
      try {fs.unlinkSync(tmp);} catch {}
      log("核验结果未能保存，重启后重新检查");
    }
  }
  function invalidate(id) {
    if (verified.delete(id)) persist();
    for (const [key,s] of sessions) if (s.id===id) sessions.delete(key);
  }
  function observe(item, priority=false) {
    if (closed || !valid(item)) return;
    const old=verified.get(item.id);
    if (old && !SAME(old,item)) invalidate(item.id);
    if (SAME(old,item) && now()-old.checkedAt<5*HOUR) {
      verified.set(item.id,{...old,...item});
      return;
    }
    if (SAME(active?.item,item)) return;
    if (SAME(queue.get(item.id),item) && !priority) return;
    if (active?.item.id===item.id) active.cancel=true;
    if (cooldown.get(item.id)>now()) return;
    if (queue.size>=120 && !queue.has(item.id)) {
      if (!priority) return;
      queue.delete([...queue.keys()].at(-1));
    }
    queue.set(item.id,item);
    if (priority) {
      const entries=[...queue];
      queue.clear();
      queue.set(item.id,item);
      for(const [k,v] of entries) queue.set(k,v);
    }
    schedule();
  }
  function schedule(delay=50) {
    if (closed || active || timer || !queue.size) return;
    timer=setTimeout(()=>{timer=null;void runNext();},delay).unref();
  }
  // 列表在请求失败时仍可返回历史核验结果，只有回源本身能说明目录是否恢复。
  async function readCatalog(request) {
    const sample=sourceHealth?.sample("huolong","catalog");
    try {
      const result=await request();
      if(!closed && (result?.items?.length || result?.vids?.length)) sample?.success();
      return result;
    } catch(error) {
      if(!closed) sample?.failure(error);
      throw error;
    }
  }
  async function checkEpisode(job,i) {
    const {item}=job;
    const sample=sourceHealth?.sample("huolong","stream");
    for (let attempt=0; ; attempt++) {
      if (closed || job.cancel) return;
      try {
        await media.resolve({id:item.id,title:item.title,vid:item.vids[i],number:i+1,orderedVids:item.vids},{probe:true});
        if(!closed && !job.cancel) sample?.success();
        return;
      } catch (error) {
        // 仅短暂的网络/服务错误重试。授权、集号或清单异常不能放宽。
        const reason=probeReason(error);
        if (attempt>=2 || !["UPSTREAM","BUSY","TIMEOUT"].includes(error.code) ||
            !["network","timeout","unknown"].includes(reason)) {
          if (!closed && !job.cancel && !["permission","preview","identity","episode"].includes(reason))
            sample?.failure(error);
          throw error;
        }
        log(item.id+" 第 "+(i+1)+" 集请求中断，重试 "+(attempt+1)+"/2");
        await delay(attempt===0 ? 1000 : 4000,null,{signal:stopping.signal});
      }
    }
  }
  async function runNext() {
    const item=queue.values().next().value;
    if (!item || closed || active) return;
    queue.delete(item.id);
    const job=active={item,done:0,cancel:false};
    // 先核对首尾，再逐集检查中段。任一集失败都不能发布部分目录。
    const order=[...new Set([0,item.vids.length-1,...item.vids.keys()])];
    try {
      for(const i of order) {
        if (closed || job.cancel) return;
        await checkEpisode(job,i);
        job.done++;
      }
      if (closed || job.cancel) return;
      const latest=await readCatalog(()=>catalog.get(item.id));
      if (closed || job.cancel) return;
      if (!SAME(latest,item)) {
        invalidate(item.id);
        if (latest) { job.cancel=true;observe(latest,true); }
        return;
      }
      verified.set(item.id,{...latest,checked:job.done,checkedAt:now()});
      cooldown.delete(item.id);
      persist();
      log("通过 "+item.id+" · "+job.done+" 集");
    } catch(e) {
      if (closed || job.cancel) return;
      invalidate(item.id);
      const reason=probeReason(e), denied=e.code==="RESTRICTED" || ["permission","preview","identity","episode"].includes(reason);
      cooldown.set(item.id,now()+(denied?6*HOUR:10*60000));
      log(item.id+(job.done<order.length?" 第 "+(order[job.done]+1)+" 集":" 目录复核")+
        " · "+probeText(reason)+(denied?"，已跳过":"，稍后重查"));
    } finally {
      active=null;
      schedule(1000);
    }
  }
  // 只在收到正常的官方目录时更新候选，不把一次网络错误视作下架。
  async function discover(tid,pg=1) {
    const key=tid+"-"+pg;
    const cached=views.get(key);
    if(cached && now()-cached.at<15*60000) return cached.promise;
    const view={at:now()};
    const promise=readCatalog(()=>catalog.list(tid,pg)).then(result=>{
      if(pg===1&&(tid==="new"||tid==="hot"))view.ids=result.items.map(item=>item.id);
      // 较短的剧先检查，同集数沿用平台排序。展示仍按原始页面顺序。
      for (const item of [...result.items].sort((a,b)=>a.vids.length-b.vids.length)) observe(item);
      return result;
    }).catch(err=>{views.delete(key);throw err;});
    view.promise=promise;
    views.set(key,view);
    return promise;
  }
  // 只读取已取得的官方榜位。分类页末尾补入的可播放剧目不能当作上榜。
  const isVerified=id=>!closed&&!!current(String(id));
  // 只提供近期完整片单的副本作预检候选。调用方仍须从当前官方目录重新核验，不复用播放资格。
  function verifiedSamples(limit=3) {
    if (closed || !Number.isSafeInteger(limit) || limit<1) return [];
    return available().filter(row=>valid(row) && row.checked===row.vids.length && Number.isSafeInteger(row.checkedAt))
      .sort((a,b)=>b.checkedAt-a.checkedAt).slice(0,Math.min(limit,6))
      .map(({id,title,vids})=>({id,title,vids:[...vids]}));
  }
  function featuredRanks(){
    const ranks={hot:new Map(),new:new Map()};
    for(const tid of ["hot","new"]){
      const view=views.get(tid+"-1");
      if(!view?.ids||view.at>now()||now()-view.at>=15*60000)continue;
      view.ids.forEach((id,i)=>{
        if(isVerified(id)&&!ranks[tid].has(id))ranks[tid].set(id,i+1);
      });
    }
    return ranks;
  }
  async function refresh() {
    if (closed || refreshing) return;
    refreshing=true;
    try {
      for (const [id,until] of cooldown) if (until<=now()) cooldown.delete(id);
      for (const [id,row] of [...verified]) {
        if (closed) return;
        if (now()-row.checkedAt<5*HOUR) continue;
        const next=await readCatalog(()=>catalog.get(id));
        if (next) observe(next,true);
        else invalidate(id);
      }
      for(const tid of ["new","hot"]) {
        if(closed) return;
        await discover(tid);
        if(page>1 && queue.size<30) await discover(tid,page);
      }
      page=page%20+1;
    } catch {log("目录暂不可用，稍后重查");}
    finally {refreshing=false;}
  }
  function startChecks() {
    if (closed || refreshTimer) return;
    const interval=30*60000, next=now()+interval;
    sourceHealth?.scheduled("huolong",now()+3000);
    refreshJob=setTimeout(()=>{ sourceHealth?.scheduled("huolong",next); void refresh(); },3000).unref();
    refreshTimer=setInterval(()=>{ sourceHealth?.scheduled("huolong",now()+interval); void refresh(); },interval).unref();
  }
  function status() {
    return {pending:queue.size+(active?1:0),checked:active?.done||0,total:active?.item.vids.length||0,
      count:[...verified.keys()].filter(current).length};
  }
  function pageOf(rows,pg=1) {
    const start=(pg-1)*24;
    return {list:rows.slice(start,start+24).map(vod),page:pg,hasMore:rows.length>start+24,verification:status()};
  }
  function available() {return [...verified.keys()].map(current).filter(Boolean);}
  async function listing(tid,pg=1) {
    if (!catalog.classes.some(c=>c.type_id===tid)) throw fail("BAD_INPUT","未知火龙分类");
    const key=tid+"-1";
    if (!views.has(key) || now()-views.get(key).at>=15*60000)
      await discover(tid).catch(()=>log("分类获取失败"));
    // 只在用户展开分类时向后多发现一页，返回内容仍受核验记录限制。
    if(tid!=="hot" && tid!=="new" && queue.size<60){
      const previous=await views.get(key)?.promise.catch(()=>null);
      if(previous?.hasMore) void discover(tid,Math.min(pg+1,20)).catch(()=>log("后续片单暂不可用"));
    }
    const fromSite=new Map();
    for (let i=1;i<=20;i++) {
      const seen=views.get(tid+"-"+i);
      if (!seen) break;
      const result=await seen.promise.catch(()=>null);
      for(const item of result?.items||[]) if(current(item.id)) fromSite.set(item.id,current(item.id));
    }
    const label=catalog.classes.find(c=>c.type_id===tid).type_name;
    for (const item of available()) {
      if(!fromSite.has(item.id) && (tid==="new" || tid==="hot" || item.tags?.includes(label))) fromSite.set(item.id,item);
    }
    return pageOf([...fromSite.values()],pg);
  }
  async function trusted(id) {
    const item=await readCatalog(()=>catalog.get(id));
    if (!item) {
      queue.delete(id);
      if(active?.item.id===id) active.cancel=true;
      invalidate(id);
      throw fail("NOT_FOUND","该剧暂未开放全集免费下载");
    }
    observe(item,true);
    if (!SAME(current(id),item)) throw fail("UPSTREAM","本剧正在核验全集，核验通过后可用");
    return item;
  }
  async function play(key,download) {
    const [id,vid,...extra]=String(key).split(":");
    const item=current(id),i=item?.vids.indexOf(vid)??-1;
    if(i<0 || extra.length) throw Object.assign(fail("NOT_FOUND","此集未通过免费校验，请刷新片单"),{probeReason:"episode"});
    let resolved;
    try {resolved=await media.resolve({id,title:item.title,vid,number:i+1,orderedVids:item.vids});}
    catch(e){
      if(e.code==="RESTRICTED") {
        invalidate(id);
        cooldown.set(id,now()+6*HOUR);
        throw Object.assign(fail("NOT_FOUND","火龙暂未开放完整正片"),{probeReason:probeReason(e)});
      }
      throw e;
    }
    if (!SAME(item,current(id))) throw fail("NOT_FOUND","片单已变化");
    for(const [token,s] of sessions) if(now()-s.at>HOUR) sessions.delete(token);
    const session=randomUUID();
    const parts=resolved.playlist.split("\n").filter(line=>line.startsWith("https://"));
    const compat=!download && resolved.codec==="hevc";
    sessions.set(session,{id,...resolved,parts,compat,at:now()});
    while(sessions.size>96) sessions.delete(sessions.keys().next().value);
    return {type:"hls",url:"/api/huolong/"+session+"/index.m3u8",duration:resolved.duration};
  }
  function sessionFor(token) {
    const s=sessions.get(token);
    if(!s || now()-s.at>HOUR) throw fail("NOT_FOUND","火龙播放地址已过期，请重新播放");
    return s;
  }
  function segment(token,n) {
    const s=sessionFor(token);
    if(!s.compat || !s.parts[n]) throw fail("NOT_FOUND","分段不可用");
    return s.parts[n];
  }
  function playlist(token,auth) {
    const s=sessionFor(token);
    if(s.compat) {
      const access=auth?"?at="+encodeURIComponent(auth):"";
      let i=0;
      return s.playlist.replace(/^https:\/\/[^\r\n]+/gm,()=>"/api/huolong/"+token+"/"+(i++)+".ts"+access);
    }
    const suffix=auth?"&at="+encodeURIComponent(auth):"";
    return s.playlist.replace(/^https:\/\/[^\r\n]+/gm,url=>"/api/media.ts?u="+encodeURIComponent(url)+suffix);
  }
  async function call(method,args=[]) {
    const [arg,second,third]=args;
    if(method==="home") {
      await discover("new").catch(()=>log("最新片单暂不可用"));
      const p=pageOf(available(),1);
      return {...p,class:[{type_id:"verified",type_name:"全部"},...catalog.classes],home_tid:"verified",recommend_tid:"new",featured:p.list.slice(0,6)};
    }
    if(method==="category") return arg==="verified"?pageOf(available(),second):listing(arg,second);
    if(method==="search") {
      const keyword=String(arg).trim().toLowerCase();
      const result=await readCatalog(()=>catalog.search(keyword,third)).catch(()=>null);
      for (const item of result?.items||[]) observe(item,true);
      return pageOf(available().filter(x=>x.title.toLowerCase().includes(keyword)),third);
    }
    if(method==="detail"){
      const item=await trusted(arg);
      return {list:[{...vod(item),vod_play_from:"腾讯火龙漫剧",
        vod_play_url:item.vids.map((v,i)=>"第"+(i+1)+"集$"+arg+":"+v).join("#")}]};
    }
    if(method==="play") return play(second,third===true);
    throw fail("BAD_INPUT","不支持此操作");
  }
  return {call,startChecks,logs,status,isVerified,verifiedSamples,featuredRanks,playlist,segment,dispose(){
    sourceHealth?.scheduled("huolong",null);
    closed=true; stopping.abort(); clearTimeout(timer);clearTimeout(refreshJob);clearInterval(refreshTimer);
    queue.clear();sessions.clear();return media.close();
  }};
}
