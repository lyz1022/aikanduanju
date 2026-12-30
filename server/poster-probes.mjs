// 海报只访问目录和图片，不调用播放接口，不消费用户的观看时间，也不读取旧图作成功依据。
import {fail} from "./errors.mjs";
import {ProbeRotation, PROBE_INTERVAL_MS, retryDelay} from "./stream-probes.mjs";
import {probeDirectPoster} from "./poster-direct-probe.mjs";
import {probeCapturePoster} from "./poster-browser.mjs";
import {createHuolongCatalog} from "./sources/huolong-catalog.mjs";
import {withPoster} from "./sources/poster-rules.mjs";

export function posterItem(entry,row) {
  const id=String(row?.vod_id ?? row?.id ?? "").trim();
  const title=String(row?.vod_name ?? row?.title ?? "").trim();
  const cover=row?.vod_pic || row?.cover || row?.img || row?.pic || "";
  return withPoster(entry,row,{id,title,cover,path:row?.vod_cover_page});
}

export async function checkPoster(entry,item,{site,signal,request}={}) {
  const {id:source,poster}=entry;
  if (!item.id || !item.title || !poster) throw fail("NOT_FOUND","没有对应海报");
  const options={source,poster,signal};
  const data=poster.mode==="capture"
    ? await probeCapturePoster({...options,site,id:item.id,path:item.path,title:item.title})
    : await probeDirectPoster({...options,url:item.cover,request});
  if (!Buffer.isBuffer(data) || !data.length) throw fail("CODEC_UNSUPPORTED","海报解码失败");
  return data;
}

async function samples(sources,provider,entry,signal) {
  if (entry.id==="hongguo") return {rows:(await provider.home(1)).items};
  // 官方线路和火龙的普通首页会主动触发播放验线。这里只查当前站公开目录。
  if (entry.id==="huolong") {
    const api=createHuolongCatalog(undefined,{rules:entry.rules,poster:entry.poster,signal});
    return {rows:(await api.list("new",1)).items};
  }
  const runtime=sources.runtime(entry.id), site=runtime.site;
  const call=(method,args)=>entry.poster.mode==="capture"
    ? runtime.call("via",[site,method,args,runtime.rules],25000)
    : runtime.call(method,args,25000);
  const home=await call("home",[{},false]);
  let rows=home?.list;
  if (!rows?.length && home?.class?.length && entry.id!=="huolong") {
    const tid=home.home_tid ?? home.class[0].type_id;
    if (tid!=null) rows=(await call("category",[String(tid),1,false,{}]))?.list;
  }
  return {rows,site};
}

export async function samplePosters(entry,{rows,site},rotation=new ProbeRotation(),check=checkPoster,signal) {
  // 不把目录离线、空目录或重复卡片计为多次独立的图片故障。
  const items=(Array.isArray(rows)?rows:[]).slice(0,100).map(row=>posterItem(entry,row)).filter(i=>i.id&&i.title);
  let error, count=0;
  for (const item of rotation.candidates(items)) {
    signal?.throwIfAborted();
    rotation.mark(item.id);
    const timeout=AbortSignal.timeout(entry.poster.mode==="capture"?40000:15000);
    try {
      await check(entry,item,{site,signal:signal?AbortSignal.any([signal,timeout]):timeout});
      return {ok:true,samples:count+1,error};
    } catch (e) {
      signal?.throwIfAborted();
      if (["BUSY","PROTECTED","UPSTREAM_COOLDOWN"].includes(e?.code)) break;
      error=e;
      if (++count===3) break;
    }
  }
  return {ok:count===3 ? false : null,samples:count,error};
}

export function createPosterMonitor({sources,provider,now=Date.now,read=samples,check=checkPoster,
  writable=()=>true,recovered=()=>{}}) {
  const {health}=sources, rotations=new Map(), failures=new Map(), requested=new Set();
  let timer, polling=false, controller, stopped=false;
  function invalidate(id) {
    requested.add(id);
    failures.delete(id);
    rotations.delete(id);
  }
  async function tick() {
    if (stopped || polling || !health || !writable()) return;
    polling=true;
    try {
      for (const id of sources.hub.ids()) {
        if (!writable() || stopped) break;
        const entry=sources.get(id);
        if (!entry?.builtin || !entry.poster || !requested.has(id) && health.posterNextAt(id)>now()) continue;
        requested.delete(id);
        controller=new AbortController();
        if (!rotations.has(id)) rotations.set(id,new ProbeRotation());
        let result;
        try {
          const input=await read(sources,provider,entry,controller.signal);
          if (stopped || !writable() || entry!==sources.get(id)) continue;
          result=await samplePosters(entry,input,rotations.get(id),check,controller.signal);
        } catch { result={ok:null,samples:0}; }
        // 旧运行时的迟到响应不能关闭新故障或触发新包回退。
        if (stopped || !writable() || entry!==sources.get(id)) continue;
        const active=health.posterIncidentOpen(id);
        const n=result.ok===true ? 0 : (failures.get(id)||0)+1;
        const at=now(), nextAt=at+(n ? retryDelay(n) : PROBE_INTERVAL_MS);
        if (health.reportPosterProbe(id,{...result,at,nextAt})) {
          failures.set(id,n);
          if (active && result.ok===true) recovered(id);
        }
      }
    } finally { polling=false;controller=null; }
  }
  function start(delay=45000) {
    if (!health || timer || stopped) return;
    const run=async()=>{
      try { await tick(); }
      catch { console.warn(JSON.stringify({event:"poster_probe_unavailable"})); }
      finally { if (!stopped) timer=setTimeout(run,30000).unref(); }
    };
    timer=setTimeout(run,delay).unref();
  }
  function stop() { stopped=true;clearTimeout(timer);controller?.abort(); }
  return {tick,start,stop,invalidate};
}
