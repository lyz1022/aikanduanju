import path from "node:path";
import { lstat } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { fail } from "./errors.mjs";
import { checkPath, matchesFile } from "./library.mjs";
import { publishMetadata, settleMetadata } from "./metadata-journal.mjs";
import { archiveTask, archiveOwner } from "./season-archive.mjs";
import { findLocalPoster, localFrame } from "./local-poster.mjs";
import { toJpeg } from "./library-metadata.mjs";
import { digest, registeredFile, replaceRegistered } from "./archive-replace.mjs";

const result=(state,message)=>({state,message});
const protectedArt=()=>result("protected","本地海报未登记、曾被编辑或归属不明，已保留原图");
const stale=()=>fail("BAD_INPUT","海报预览已过期或本季文件有变化，请重新补齐本季档案");
const imageURL=jpeg=>"data:image/jpeg;base64,"+jpeg.toString("base64");

export function createPosterRepair({root,ffmpeg,locked,allTasks,official,clock=Date.now}) {
  const reviews=new Map();
  async function selected(owners,audit) {
    const t=archiveTask(owners);
    if(!t?.library || t.editor?.season?.poster?.locked || owners.some(o=>o.dir!==t.dir || o.recovered))return;
    const {seriesDir,season}=t.library;
    const art=audit?audit.art:await findLocalPoster(root,t);
    if((!art?.season && !audit) || !seriesDir || seriesDir===root)return;
    const displayed=art?.season?path.join(root,art.relative):null;
    const name="season"+String(season).padStart(2,"0")+"-poster.jpg";
    const paths=[path.join(seriesDir,name)];
    if(t.dir!==seriesDir)paths.push(path.join(t.dir,name),path.join(t.dir,"poster.jpg"));
    if(displayed&&!paths.includes(displayed))return;
    const others=Array.from(allTasks()).filter(o=>!owners.includes(o));
    if(others.some(o=>o.dir===t.dir && o.library?.season===season))return;
    const series=path.join(seriesDir,"poster.jpg");
    if(season===1 && !t.editor?.series?.poster?.locked && !others.some(o=>o.library?.seriesDir===seriesDir))paths.push(series);
    const records=owners.flatMap(o=>o.metadata||[]);
    const files=[],missing=[];
    for(const file of paths){
      const owned=records.filter(r=>r.path===file);
      if(others.some(o=>o.metadata?.some(r=>r.path===file)))continue;
      if(audit){
        if(owned.length>1 || owned[0]?.origin==="manual")return;
        try{await lstat(file);}
        catch(error){
          if(error.code!=="ENOENT")throw error;
          // 空文件、软链和用户自己放置的其他格式海报都不能被新建 JPG 抢占。
          for(const ext of [".jpeg",".png",".webp"]){
            try{await lstat(file.slice(0,-4)+ext);return;}
            catch(e){if(e.code!=="ENOENT")throw e;}
          }
          missing.push(file);
          continue;
        }
      }
      if(owned.length!==1)continue;
      const r=await registeredFile(root,owned[0]).catch(()=>null);
      if(r)files.push(r);
    }
    // 仅剩整剧图时只允许来自同一季、已登记且可解码的独占副本。
    const current=files.find(x=>x.file===(displayed||(art&&path.join(root,art.relative))));
    if(!current && (!audit || missing.length!==paths.length))return;
    // 旧记录无摘要，只认同批受管副本相互印证的图，不据尺寸、日期或长宽比推测。
    const same=files.filter(x=>x.hash===current?.hash);
    if(current && !current.record.digest && same.length<2)return;
    if(audit && same.length+missing.length!==paths.length)return;
    const proof=JSON.stringify([owners.map(o=>o.id),t.title,t.editor?.season?.poster,t.editor?.series?.poster,displayed,...same.map(x=>[x.file,x.parent,x.stamp,x.hash])]);
    return {t,files:same,current,proof,missing,includesSeries:same.some(x=>x.file===series)};
  }

  async function publish(owners,save,group,jpeg,authority,additions=[]) {
    const version=Math.max(clock(),...owners.map(o=>(o.posterVersion||0)+1));
    const old=owners.map(o=>({posterVersion:o.posterVersion,metadata:o.metadata}));
    const changes=group.files.map(r=>({...r,next:jpeg,extra:{origin:"source"},authority}));
    await replaceRegistered(root,changes,save,()=>{
      authority?.();
      for(const o of owners){
        const added=additions.filter(a=>a.owner===o).map(a=>a.record);
        if(added.length)o.metadata=[...(o.metadata||[]).filter(m=>!added.some(a=>a.path===m.path)),...added];
        o.posterVersion=version;
      }
      return ()=>owners.forEach((o,i)=>{
        for(const [name,value] of Object.entries(old[i]))if(value===undefined)delete o[name];else o[name]=value;
      });
    });
    return {ok:true,state:"updated",updated:changes.length,message:"已更新本季海报"+(group.includesSeries?"和同图的整剧海报":"")};
  }

  async function isFrame(t,current) {
    const {origin,digest:known}=current.record;
    if(!origin || origin==="local" || origin==="frame"&&!known){
      const sampled=await localFrame(root,t,ffmpeg);
      return sampled ? digest(sampled)===current.hash : null;
    }
    return origin==="frame" && known===current.hash;
  }

  async function review({uid,owners,save,jpeg,auto=true}) {
    if(archiveTask(owners)?.editor?.season?.poster?.locked)return result("locked","本季海报已锁定，保留原图");
    const absent=result("unavailable","暂未取得同一剧目的平台海报，已保留原图，可稍后再试");
    if(!jpeg && auto)return absent;
    const group=await selected(owners);
    if(!group)return protectedArt();
    const {current,t,files,proof,includesSeries}=group;
    if(jpeg && current.hash===digest(jpeg))return result("unchanged","本地海报与平台一致，无需更换");
    const frame=!!await isFrame(t,current);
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
  // 历史片库逐季核验。只报告同一季的受管副本，客户端不能指定目标路径或候选图片。
  async function inspect(owners) {
    const t=archiveTask(owners);
    if(!t?.library||t.source==="archive"||!t.dir)throw fail("BAD_INPUT","本季未入库");
    // 只检查一项实际在盘的受管成片，不因残存的附件或删除标记重新补图。
    await checkPath(root,t.dir);
    let video;
    for(const ep of [t.merged,...t.episodes]){
      if(ep?.status!=="done"||ep.superseded||ep.inMerged||!ep.file||path.basename(ep.file)!==ep.file||!ep.bytes)continue;
      const stat=await lstat(path.join(t.dir,ep.file)).catch(e=>{if(e.code!=="ENOENT")throw e;});
      if(stat&&matchesFile(stat,ep)){
        video=[ep.file,stat.dev,stat.ino,stat.size,stat.mtimeMs];
        break;
      }
    }
    if(!video)throw fail("BAD_INPUT","本季没有可核实的本地视频");
    const art=await findLocalPoster(root,t);
    const base={season:t.library.season,decoded:!!art?.season};
    if(t.editor?.season?.poster?.locked)return {report:{...base,state:"locked"}};
    const group=await selected(owners,{art});
    if(!group)return {report:{...base,...protectedArt()}};
    const {current,files,missing}=group;
    const frame=!!current && await isFrame(t,current);
    if(frame===null)return {report:{...base,state:"protected",message:"本地原片抽帧未通过核验，保留原图"}};
    if(frame&&files.some(f=>f.record.origin==="source"))return {report:{...base,...protectedArt()}};
    const targets=[],dirs={series:t.library.seriesDir,season:t.dir};
    const parents=new Map();
    for(const dir of new Set(Object.values(dirs))){
      await checkPath(root,dir);
      const stat=await lstat(dir,{bigint:true});
      if(!stat.isDirectory())throw stale();
      parents.set(dir,stat.dev+":"+stat.ino);
    }
    for(const file of [...files.map(r=>r.file),...missing]){
      targets.push({scope:path.dirname(file)===dirs.series?"series":"season",name:path.basename(file),missing:missing.includes(file)});
    }
    group.parents=parents;
    const proof=digest(JSON.stringify([group.proof,[...parents],video,t.source,t.seriesId,t.library.season,targets,frame,
      files.map(f=>[f.record.origin,f.record.digest]),owners.map(o=>o.metadata?.filter(m=>missing.includes(m.path)))]));
    return {group,report:{...base,state:frame?"frame":missing.length?"missing":"ok",proof,targets,
      copies:files.length,missing:missing.length,origin:current?.record.origin||(current?"legacy":"none"),
      originalDigest:current?.hash||""}};
  }

  const lockOptions={skipClean:true,editScope:"season"};
  async function check(source,id,authority){
    return locked(source,id,async({tasks})=>{
      const {report}=await inspect(tasks);
      authority();
      return report;
    },lockOptions);
  }

  async function fill(source,id,proof,preflight,authority){
    // 远程访问、检查点都在季锁外，返回后重建凭据。已有平台图只复制已核准的原始字节。
    const verify=async owners=>{
      authority();
      const {group,report}=await inspect(owners);
      if(!proof||report.proof!==proof||!["missing","frame"].includes(report.state))throw stale();
      return {group,frame:report.state==="frame"};
    };
    const {frame,local,origin,title}=await locked(source,id,async({tasks})=>{
      const {group,frame}=await verify(tasks);
      const local=frame?null:group.current?.data;
      return {frame,local,origin:local?(group.current.record.origin||"local"):"source",title:group.t.title};
    },lockOptions);
    const jpeg=local||await official({source,seriesId:id,title});
    if(!jpeg)return result("unavailable","未取得同一剧目的平台海报，已保留本地资料");
    if(jpeg[0]!==255||jpeg[1]!==216||jpeg[2]!==255)throw stale();
    await preflight();
    return locked(source,id,async({tasks:owners,save})=>{
      const {group}=await verify(owners);
      const additions=[];
      try {
        for(const file of group.missing){
          authority();
          const owner=owners.find(o=>o.metadata?.some(m=>m.path===file))||archiveOwner(owners);
          const prior=owner.metadata?.find(m=>m.path===file);
          const parent=group.parents.get(path.dirname(file));
          const {tx,record}=await publishMetadata(root,file,jpeg,0o644,null,prior,{posterOwner:owner,parent,authority});
          record.origin=origin;
          additions.push({owner,tx,record});
          await registeredFile(root,record);
        }
        const change=frame?group:{...group,files:[]};
        const {updated}=await publish(owners,save,change,jpeg,authority,additions);
        for(const a of additions)await settleMetadata(a.tx,true);
        return {ok:true,state:"updated",frame,updated,added:additions.length};
      }catch(error){
        if(!error.indexUncertain)for(const a of additions)await settleMetadata(a.tx,false);
        throw error;
      }
    },lockOptions);
  }
  return {review,apply,check,fill};
}
