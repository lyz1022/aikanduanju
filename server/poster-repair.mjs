import path from "node:path";
import { randomUUID } from "node:crypto";
import { fail } from "./errors.mjs";
import { archiveTask } from "./season-archive.mjs";
import { findLocalPoster, localFrame } from "./local-poster.mjs";
import { toJpeg } from "./library-metadata.mjs";
import { digest, registeredFile, replaceRegistered } from "./archive-replace.mjs";

const result=(state,message)=>({state,message});
const protectedArt=()=>result("protected","本地海报未登记、曾被编辑或归属不明，已保留原图");
const stale=()=>fail("BAD_INPUT","海报预览已过期或本季文件有变化，请重新补齐本季档案");
const imageURL=jpeg=>"data:image/jpeg;base64,"+jpeg.toString("base64");

export function createPosterRepair({root,ffmpeg,locked,allTasks,clock=Date.now}) {
  const reviews=new Map();
  async function selected(owners) {
    const t=archiveTask(owners);
    if(!t?.library || t.editor?.season?.poster?.locked || owners.some(o=>o.dir!==t.dir || o.recovered))return;
    const {seriesDir,season}=t.library;
    const art=await findLocalPoster(root,t);
    if(!art?.season || !seriesDir || seriesDir===root)return;
    const displayed=path.join(root,art.relative);
    const name="season"+String(season).padStart(2,"0")+"-poster.jpg";
    const paths=[path.join(seriesDir,name)];
    if(t.dir!==seriesDir)paths.push(path.join(t.dir,name),path.join(t.dir,"poster.jpg"));
    if(!paths.includes(displayed))return;
    const others=Array.from(allTasks()).filter(o=>!owners.includes(o));
    if(others.some(o=>o.dir===t.dir && o.library?.season===season))return;
    const series=path.join(seriesDir,"poster.jpg");
    if(season===1 && !t.editor?.series?.poster?.locked && !others.some(o=>o.library?.seriesDir===seriesDir))paths.push(series);
    const records=owners.flatMap(o=>o.metadata||[]);
    const files=[];
    for(const file of paths){
      const owned=records.filter(r=>r.path===file);
      if(owned.length!==1 || others.some(o=>o.metadata?.some(r=>r.path===file)))continue;
      const r=await registeredFile(root,owned[0]).catch(()=>null);
      if(r)files.push(r);
    }
    const current=files.find(x=>x.file===displayed);
    if(!current)return;
    // 旧记录无摘要，只认同批受管副本相互印证的图，不据尺寸、日期或长宽比推测。
    const same=files.filter(x=>x.hash===current.hash);
    if(!current.record.digest && same.length<2)return;
    const proof=JSON.stringify([owners.map(o=>o.id),t.title,t.editor?.season?.poster,t.editor?.series?.poster,displayed,...same.map(x=>[x.file,x.parent,x.stamp,x.hash])]);
    return {t,files:same,current,proof,includesSeries:same.some(x=>x.file===series)};
  }

  async function publish(owners,save,group,jpeg,authority) {
    const version=Math.max(clock(),...owners.map(o=>(o.posterVersion||0)+1));
    const old=owners.map(o=>o.posterVersion);
    const changes=group.files.map(r=>({...r,next:jpeg,extra:{origin:"source"},authority}));
    await replaceRegistered(root,changes,save,()=>{
      authority?.();
      for(const o of owners)o.posterVersion=version;
      return ()=>owners.forEach((o,i)=>{if(old[i]==null)delete o.posterVersion;else o.posterVersion=old[i];});
    });
    return {ok:true,state:"updated",updated:changes.length,message:"已更新本季海报"+(group.includesSeries?"和同图的整剧海报":"")};
  }

  async function review({uid,owners,save,jpeg,auto=true}) {
    if(archiveTask(owners)?.editor?.season?.poster?.locked)return result("locked","本季海报已锁定，保留原图");
    const absent=result("unavailable","暂未取得同一剧目的平台海报，已保留原图，可稍后再试");
    if(!jpeg && auto)return absent;
    const group=await selected(owners);
    if(!group)return protectedArt();
    const {current,t,files,proof,includesSeries}=group;
    if(jpeg && current.hash===digest(jpeg))return result("unchanged","本地海报与平台一致，无需更换");
    const {origin,digest:known}=current.record;
    let frame=origin==="frame" && known===current.hash;
    if(!origin || origin==="local"){
      const sampled=await localFrame(root,t,ffmpeg);
      frame=!!sampled && digest(sampled)===current.hash;
    }
    if(!jpeg)return {...absent,frame,originalDigest:current.hash};
    if(frame && auto){
      const changed=await publish(owners,save,group,jpeg);
      return {...changed,message:"已将本地视频截图换成平台海报",frame:true};
    }
    const currentJpeg=await toJpeg(current.data,ffmpeg,false);
    const token=randomUUID(),expiresAt=clock()+120000;
    for(const [id,p] of reviews)if(p.expiresAt<=clock())reviews.delete(id);
    while(reviews.size>=6)reviews.delete(reviews.keys().next().value);
    reviews.set(token,{uid,source:t.source,id:t.seriesId,jpeg,proof,expiresAt});
    const timer=setTimeout(()=>reviews.delete(token),120000);
    timer.unref();
    return {state:"review",token,expiresAt,frame,current:imageURL(currentJpeg),candidate:imageURL(jpeg),
      count:files.length,includesSeries,originalDigest:current.hash,message:"平台海报有变化，确认后才会覆盖原图"};
  }

  async function apply(uid,source,id,token,preflight,authority) {
    const p=reviews.get(token);
    if(!p || p.uid!==uid || p.source!==source || p.id!==id || p.expiresAt<=clock())throw stale();
    reviews.delete(token);
    await preflight?.();
    return locked(source,id,async({tasks:owners,save})=>{
      const group=await selected(owners);
      if(group?.proof!==p.proof || p.expiresAt<=clock())throw stale();
      return publish(owners,save,group,p.jpeg,authority);
    },{skipClean:true});
  }
  return {review,apply};
}
