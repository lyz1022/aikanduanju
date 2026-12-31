// 同名、集号、画质档位均不构成分集身份证明。物理重复、同内容副本、同身份版本分开建组。
import {createHash,randomUUID} from 'node:crypto';
import path from 'node:path';
import {fail} from './errors.mjs';
import {createManualEditions} from './manual-editions.mjs';
import {matchesFile} from './library.mjs';
import {inspectMedia,openRegular,scanOffline} from './offline-inspect.mjs';
import {isMature} from './recommend-pool.mjs';

const key=(...parts)=>JSON.stringify(parts);
const hash=(...parts)=>createHash('sha256').update(key(...parts)).digest('hex');
const stale=()=>{throw fail('BAD_INPUT','文件或目录已变化，请重新检查');};
const bad=message=>{throw fail('BAD_INPUT',message);};
const deny=()=>{throw fail('PROTECTED','需要相应的文件管理、下载或管理员权限');};
const expired=()=>{throw fail('BAD_INPUT','预览已过期或无效，请重新检查');};
const same=(a,b)=>a.source&&a.source===b.source&&a.seriesId&&a.seriesId===b.seriesId&&
  a.epId&&a.epId===b.epId&&Number.isSafeInteger(a.number)&&a.number>0&&a.number===b.number;
const active=t=>['queued','running','merging','paused'].includes(t.status);
const closeDuration=(a,b)=>a.duration>0&&b.duration>0&&
  Math.abs(a.duration-b.duration)<=Math.min(2,Math.max(.24,a.duration*.02));
const qualified=(a,b)=>a?.ok&&b?.ok&&closeDuration(a,b);
const resolution=m=>Math.min(m.width,m.height);
const tracks=m=>m.tracks?.filter(a=>a.type==='audio')||[];
const positive=n=>Number.isSafeInteger(n)&&n>0;
const knownVideo=v=>v&&positive(v.width)&&positive(v.height)&&['hevc','h264','vvc'].includes(v.codec)&&
  Number.isFinite(v.fps)&&v.fps>=1&&v.fps<=240&&positive(v.bitrate);
const sameSize=(a,b)=>a.width===b.width&&a.height===b.height;
const sameVideo=(a,b)=>sameSize(a,b)&&a.codec===b.codec&&a.fps===b.fps&&a.bitrate===b.bitrate;
// 25% / 1 fps 只是列入手动比较的门槛。不同编码的码率不能直接比较画质。
const comparable=(a,b)=>knownVideo(a)&&knownVideo(b)&&sameSize(a,b)&&
  (a.codec!==b.codec||b.fps>=a.fps+1||b.bitrate>=a.bitrate*1.25);
const spec=({width,height,codec,fps,bitrate})=>({width,height,codec,fps,bitrate});
// 本地 H.264 成品的码率可能比转码前的 VVC 还高，应始终对比两份片源。
export function matchesSource(file,video){
  return file?.ok&&knownVideo(video)&&sameSize(file,video)&&closeDuration(file,video)&&
    Math.abs(file.fps-video.fps)<.01&&(video.codec==='vvc'?file.codec==='h264':
      file.codec===video.codec&&Math.abs(file.bitrate-video.bitrate)<=1);
}
function comparisonReason(source,variant){
  if(source.codec!==variant.codec)return '视频编码不同，无法直接按码率判断画质。';
  if(variant.fps>=source.fps+1)return '分辨率相同，新片源的帧率更高。';
  return '分辨率和编码相同，新片源的视频码率提高了 '+Math.round(100*(variant.bitrate/source.bitrate-1))+'%。';
}
export function comparableVariants(report,source,quality){
  if(!matchesSource(report,source))return [];
  const variants=[];
  for(const {video,size} of quality?.tiers||[]){
    if(!positive(size)||!comparable(source,video)||!closeDuration(report,video)||
      variants.some(v=>sameVideo(v,video)))continue;
    variants.push({...spec(video),size});
  }
  return variants;
}
export function coversTracks(a,b){
  const left=[...(b.tracks||[])];
  return (a.tracks||[]).every(t=>{
    const i=left.findIndex(s=>s.type===t.type&&s.language===t.language&&s.channels>=t.channels);
    if(i<0)return false;
    left.splice(i,1);return true;
  });
}
// 编码宽高无法证明图像非插值放大。即使通过全部门槛，也必须由用户另行确认切主。
export function validateUpgrade(before,after,original,candidate,offer){
  let reason='';
  if(!original||!candidate||!same(original,candidate))reason='来源、分集身份或顺序不符';
  else if(!before.ok||!after.ok||!after.deep)reason='未通过解码校验';
  else if(!qualified(before,after))reason='时长差异过大';
  else if(!after.audio||!tracks(after).length||!coversTracks(before,after))reason='音轨或字幕不完整';
  else if(offer?.variant){
    const {variant}=offer;
    if(offer.automatic!==false||!positive(variant.size)||!comparable(original.sourceVideo,variant)||
      !matchesSource(before,original.sourceVideo)||!matchesSource(after,candidate.sourceVideo)||
      !sameVideo(candidate.sourceVideo,variant)||variant.codec!=='vvc'&&after.bytes!==variant.size)
      reason='同分辨率版本与确认时的规格不符，保留原片';
  }else if(after.width<=before.width||after.height<=before.height||
      Math.abs(after.width*before.height-before.width*after.height)>Math.max(before.width,before.height)*2)
    reason='分辨率没有提升或画幅异常';
  return {ok:!reason,reason,autoSelect:false};
}
export function offerTier(report,quality){
  const tier=quality?.tiers?.filter(t=>Number.isSafeInteger(t.height)&&t.height>resolution(report)&&
      (!t.video||t.video.width>report.width&&t.video.height>report.height))
    .sort((a,b)=>b.height-a.height)[0];
  if(!tier)return null;
  return {height:tier.height,bytes:Number.isSafeInteger(tier.size)&&tier.size>0?tier.size:0};
}
function push(map,k,v){if(!map.has(k))map.set(k,[]);map.get(k).push(v);}
function linked(rows){
  if(rows.length<2||rows.filter(r=>r.primary).length!==1||rows.some(r=>!same(r,rows[0])||r.season!==rows[0].season||!r.trusted))return false;
  // 只认下载器曾明确登记的替换关系，不能用目录顺序、分辨率或跨源片名补造。
  const owners=new Set(rows.map(r=>r.owner));
  if(owners.size!==rows.length||rows.filter(r=>!r.replaces).length!==1||
      rows.some(r=>r.replaces&&(!owners.has(r.replaces)||r.replaces===r.owner)))return false;
  const ids=new Set([rows[0].owner]);
  for(let i=0;i<rows.length;i++)for(const r of rows){
    if(ids.has(r.replaces))ids.add(r.owner);
    if(r.replaces&&ids.has(r.owner)&&rows.some(o=>o.owner===r.replaces))ids.add(r.replaces);
  }
  return ids.size===rows.length;
}
const permits=(actor,source,id)=>(!actor.valid?.permit||actor.valid.permit(source))&&
  (!actor.valid?.localPermit||actor.valid.localPermit(source,id));
const editable=(actor,group)=>!actor.valid?.localExclusive||
  group.rows.every(r=>actor.valid.localExclusive(r.source,r.seriesId));
function inventory(tasks,actor){
  const rows=[],hidden=new Set();
  for(const t of tasks)if(!actor.adult&&(isMature(t)||isMature(t.libraryData)||actor.mature?.(t.source+'|'+t.seriesId)||
    t.archiveSource&&t.archiveSeriesId&&actor.mature?.(t.archiveSource+'|'+t.archiveSeriesId)))
    hidden.add(key(t.source,t.seriesId));
  for(const t of tasks){
    if(!permits(actor,t.source,t.seriesId)||t.mergeOnly||!path.isAbsolute(t.dir||'')||hidden.has(key(t.source,t.seriesId)))continue;
    for(const e of t.episodes){
      const name=e.superseded?e.retainedFile:e.file;
      if(e.status!=='done'||e.inMerged||!e.epId||!name||path.basename(name)!==name||!/[.]mp4$/i.test(name))continue;
      const title=t.library?.seriesName||t.title;
      rows.push({owner:t.id,source:t.source,seriesId:t.seriesId,season:t.library?.season||1,
        title,number:e.number,epId:e.epId,file:path.join(t.dir,name),primary:!e.superseded,
        sourceVideo:e.sourceVideo,
        info:{duration:e.meta?.duration||e.duration,width:e.meta?.width||e.width,height:e.meta?.height||e.height,
          bytes:e.bytes,quality:e.quality},
        replaces:e.replaces,record:{bytes:e.bytes,modified:e.modified},quality:resolution(e.meta||e),
        trusted:!e.provisional&&Number.isFinite(e.modified)&&!['archive','external'].includes(t.source),
        key:hash(t.id,t.source,t.seriesId,e.epId,e.number,name,e.bytes,e.modified)});
    }
  }
  return rows;
}
export const versionIdentityOfStat=st=>hash(String(st.dev),String(st.ino),String(st.size),String(st.mtimeNs),String(st.ctimeNs));
async function physical(root,r){
  const {handle,stat}=await openRegular(root,r.file);
  try{
    const st=await handle.stat({bigint:true});
    if(!matchesFile(stat,r.record)||stat.size<=0)stale();
    const identity=versionIdentityOfStat(st);
    return {links:stat.nlink,stamp:key(stat.dev,stat.ino,stat.size,stat.mtimeMs),identity,signature:hash(r.key,identity)};
  }finally{await handle.close();}
}
export async function versionIdentity(root,file,record){
  return (await physical(root,{file,record})).identity;
}
const pair=(kind,rows,extra)=>({kind,rows,key:hash(kind,rows.map(r=>r.key).sort(),extra?.offer?.variant||extra?.target),...extra});
function visibleRow(r,media){
  return {key:r.key,source:r.source,title:r.title,season:r.season,seriesId:r.seriesId,
    ...(r.sourceVideo?.codec==='vvc'&&matchesSource(media,r.sourceVideo)&&{sourceVideo:spec(r.sourceVideo)}),
    number:r.number,epId:r.epId,name:path.basename(r.file),bytes:r.record.bytes,primary:r.primary,media};
}
const reason={
  link:'同一个物理文件，多个路径不会额外占用一份空间。',
  copy:'全文摘要相同。删除需另行在文件管理中确认，移入回收区不会立即释放空间。',
  conflict:'分集身份或归属不一致，只能作为疑似重复查看。',
  cross:'不同平台同名同序号，无法确认是同一版本。',
  episode:'来源、分集 ID 和替换记录一致。关联或切换均保留原片。',
  offer:'平台提供更高画质。下载后独立核验，保留当前原片，须另行选择主版本。'
};

export function createMediaVersions({downloads,provider,catalog,mayRevise,dataDir,checkpoint,read,store,excluded,protectedSeason,
  checking,knownMature,settings}){
  async function backup(){
    if((await checkpoint?.())?.pending)throw fail('PROTECTED','备份检查点含待核事务，已暂缓变更');
  }
  const refs=new Map(),tickets=new Map(),pages=new Map();
  let scanning=false;
  const keep=(map,value,limit=100)=>{
    const now=Date.now();
    for(const [k,v] of map)if(v.until<now)map.delete(k);
    while(map.size>=limit)map.delete(map.keys().next().value);
    const id=randomUUID();
    map.set(id,{...value,until:now+180000});return id;
  };
  function get(map,k,actor){
    const v=map.get(k);
    if(!v||v.uid!==actor.uid||v.adult!==actor.adult||v.until<Date.now())expired();
    // 清单和操作令牌跨请求留存，重新登录后的同一账号也必须按当前平台逐一复核。
    if(v.scan&&!actor.valid(true)||v.g?.rows.some(r=>!permits(actor,r.source,r.seriesId))||
      v.scope?.some(([s,id])=>!permits(actor,s,id)))deny();
    return v;
  }
  const enabled=(s,id)=>s==='hongguo'&&read(key('versionpolicy',s,id))===true;
  const auto=(s,id)=>enabled(s,id)||settings(s,id).autoUpgrade===true;
  function permitted(s,id,ep,automatic){
    return s==='hongguo'&&!downloads.hasPendingOrder?.(s,id)&&!protectedSeason(s,id)&&
      !excluded(s,id,ep)&&(!automatic||auto(s,id));
  }
  function allowed(task,ep){
    const offer=ep.versionOffer;
    if(offer?.variant&&(task.replacement!=='upgrade'||offer.automatic!==false||
      !knownVideo(offer.variant)||!positive(offer.variant.size)))return false;
    if(task.replacement==='revision'&&(!offer?.manual||offer.automatic!==false||
       !Number.isSafeInteger(offer.initiatedBy)||offer.initiatedBy<0||
       mayRevise&&!mayRevise(offer.initiatedBy,task.source,task.seriesId)))return false;
    return !offer||permitted(task.source,task.seriesId,ep.epId,offer.automatic);
  }
  const manual=createManualEditions({downloads,dataDir,catalog,provider,active,checking,backup,inventory,
    physical,permitted,protectedSeason,permits});
  function suggestions(rows,tasks,manualVariants=true){
    const attempted=new Set();
    for(const t of tasks)for(const e of t.episodes)if(e.versionOffer)attempted.add(e.versionOffer.id);
    const offers=[],known=new Map(),retained=new Map();
    for(const r of rows)if(!r.primary){
      const k=key(r.source,r.seriesId,r.epId);
      if(r.quality>0)known.set(k,Math.max(known.get(k)||0,r.quality));
      if(knownVideo(r.sourceVideo))push(retained,k,r.sourceVideo);
    }
    for(const r of rows){
      if(!r.primary||!r.trusted||!permitted(r.source,r.seriesId,r.epId,false))continue;
      const report=read(key('inspect',r.source,r.seriesId,r.epId)),tier=report?.tier;
      if(!report?.ok)continue;
      if(manualVariants&&report.variants?.length&&matchesSource(report,r.sourceVideo)){
        const existing=retained.get(key(r.source,r.seriesId,r.epId))||[];
        for(const variant of report.variants){
          if(!comparable(r.sourceVideo,variant)||!positive(variant.size)||existing.some(v=>sameVideo(v,variant)))continue;
          const id=hash(r.key,variant);
          if(attempted.has(id))continue;
          const offer={id,height:resolution(variant),bytes:variant.size,number:r.number,owner:r.owner,epId:r.epId,
            stamp:report.stamp,variant};
          offers.push(pair('offer',[r],{offer}));
        }
      }
      if(!tier||!report.better||tier.height<=resolution(report))continue;
      const id=hash(r.key,tier.height);
      if(attempted.has(id)||known.get(key(r.source,r.seriesId,r.epId))>=tier.height)continue;
      const offer={id,height:tier.height,bytes:tier.bytes,number:r.number,owner:r.owner,epId:r.epId,stamp:report.stamp};
      offers.push(pair('offer',[r],{offer,target:tier.height}));
    }
    return offers;
  }
  function comparisonIds(tasks){
    return new Set(suggestions(inventory(tasks,{adult:true}),tasks).filter(g=>g.offer.variant).map(g=>g.offer.epId));
  }
  function groups(rows,scope){
    const result=[],byIdentity=new Map(),byName=new Map();
    for(const r of rows){
      push(byIdentity,key(r.source,r.seriesId,r.epId),r);
      if(r.title&&r.number)push(byName,key(r.title,r.season,r.number),r);
    }
    for(const list of byIdentity.values())if(list.length>1&&list.some(scope)){
      result.push(pair(linked(list)?'episode':'conflict',list));
    }
    for(const list of byName.values())if(list.length>1&&list.some(scope)&&
      list.some(r=>r.source!==list[0].source||r.seriesId!==list[0].seriesId||r.epId!==list[0].epId)){
      result.push(pair(list.every(r=>r.source===list[0].source)?'conflict':'cross',list));
    }
    return result;
  }
  async function duplicates(rows,actor){
    if(scanning)throw fail('BUSY','已有重复检测正在运行');
    scanning=true;
    try{
      const paths=new Map(rows.map(r=>[r.file,r])),inodes=new Map(),found=[];
      // 不把其他账号的已登记文件降为“外部视频”，也不对未获准的视频做内容摘要。
      const include=actor.valid?.localPermit?file=>paths.has(file):undefined;
      const scan=await scanOffline(downloads.rootDir,{duplicates:true,include,visit(file,stat){
        if(!include&&!paths.has(file)&&actor.adult)paths.set(file,{file,key:hash(file),title:'未登记的本地视频',
          source:'external',primary:false,record:{bytes:stat.size,modified:stat.mtimeMs}});
        const r=paths.get(file);
        if(!r||!matchesFile(stat,r.record))return;
        r.physicalLinks=stat.nlink;
        push(inodes,key(stat.dev,stat.ino),r);
      }});
      for(const entries of inodes.values())if(entries.length>1)
        found.push(pair('link',entries,{releasable:0}));
      for(const {files,bytes} of scan.duplicates){
        const entries=files.map(f=>paths.get(f)).filter(r=>!!r?.physicalLinks);
        if(entries.length<2)continue;
        const separate=entries.filter(r=>r.physicalLinks===1).length;
        found.push(pair('copy',entries,{releasable:bytes*Math.min(entries.length-1,separate)}));
      }
      return {found,skipped:scan.skipped};
    }finally{scanning=false;}
  }
  const state=g=>read(key('versions',g.key));
  async function inspect(g,deep=false){
    const files=[],signatures=[];
    for(const r of g.rows){
      try{
        const before=await physical(dataDir,r);
        if(g.offer&&g.offer.stamp!==before.stamp)stale();
        const media=await inspectMedia(dataDir,r.file,{deep,tracks:true});
        if((await physical(dataDir,r)).signature!==before.signature)stale();
        files.push(visibleRow(r,media));signatures.push(before.signature);
      }catch(error){
        if(deep)throw error;
        signatures.push(null);files.push(visibleRow(r,{ok:false}));
      }
    }
    const complete=signatures.every(Boolean)&&files.every(f=>f.media.ok);
    const compatible=complete&&files.every(f=>qualified(files[0].media,f.media));
    const signature=hash(g.key,...[...signatures].sort());
    const choice=state(g);
    const decision=choice?.signature===signature?choice.decision:null;
    const eligible=compatible&&g.kind==='episode';
    return {files,complete,eligible,signature,linked:eligible&&decision==='link',ignored:decision==='ignore',
      detail:!complete?'文件缺失、已变化或无法解码，请重新核对。':
          g.kind==='episode'&&!eligible?'时长差异过大，可能存在不同剪辑，不能关联。':
          g.offer?.variant?comparisonReason(g.rows[0].sourceVideo,g.offer.variant):reason[g.kind]};
  }
  async function list(b,actor){
    const {source:s,seriesId:id}=b,uid=actor.uid,adult=actor.adult;
    if(b.scan?!actor.valid(true):!b.cursor&&!permits(actor,s,id))deny();
    const season=t=>t.source===s&&t.seriesId===id;
    let cursor=b.cursor,offset=b.offset??0;
    if(!Number.isSafeInteger(offset)||offset<0)bad('页码无效');
    if(!cursor){
      const all=downloads.shelfTasks().filter(t=>permits(actor,t.source,t.seriesId));
      const titles=new Set(all.filter(season).map(t=>t.library?.seriesName||t.title));
      const tasks=b.scan?all:all.filter(t=>season(t)||titles.has(t.library?.seriesName||t.title));
      const rows=inventory(tasks,actor);
      if(!b.scan&&!rows.some(season))bad('未找到可见的本季文件');
      const result=groups(rows,b.scan?()=>true:season);
      let skipped=0;
      if(b.scan){const scan=await duplicates(rows,actor);result.unshift(...scan.found);skipped=scan.skipped;}
      else result.push(...suggestions(rows.filter(season),tasks));
      const scope=[...new Map(tasks.map(t=>[key(t.source,t.seriesId),[t.source,t.seriesId]])).values()];
      cursor=keep(pages,{uid,adult,scan:!!b.scan,source:s,seriesId:id,result,skipped,scope},4);
    }
    const page=get(pages,cursor,actor);
    if(!page.scan&&(s!==page.source||id!==page.seriesId))expired();
    const result=page.result,out=[];
    const visible=result.slice(offset,offset+6);
    const owners=new Set(visible.flatMap(g=>g.rows.map(r=>key(r.source,r.seriesId))));
    const tasks=downloads.shelfTasks().filter(t=>owners.has(key(t.source,t.seriesId)));
    const listed=new Set(inventory(tasks,actor).map(r=>r.key));
    if(visible.some(g=>g.rows.some(r=>!listed.has(r.key)&&r.source!=='external')))stale();
    for(const g of visible){
      const {signature,...data}=await inspect(g);
      const ref=keep(refs,{uid,adult,g,signature,linked:data.linked,ignored:data.ignored});
      out.push({ref,kind:g.kind,releasable:g.releasable||0,target:g.target,variant:g.offer?.variant,...data});
    }
    if(!actor.valid())deny();
    get(pages,cursor,actor);
    return {cursor,groups:out,offset,total:result.length,skipped:page.skipped,enabled:!page.scan&&enabled(s,id),
      legacy:!page.scan&&settings(s,id).autoUpgrade===true,canDownload:actor.valid.download?.()===true,
      capable:!page.scan&&s==='hongguo',releasable:result.reduce((n,g)=>n+(g.releasable||0),0)};
  }
  function current(g,tasks,actor){
    const owners=new Set(g.rows.map(r=>key(r.source,r.seriesId)));
    const rows=inventory(tasks.filter(t=>owners.has(key(t.source,t.seriesId))),actor);
    const wanted=new Map(rows.map(r=>[r.key,r]));
    if(g.rows.some(r=>r.source!=='external'&&
      (wanted.get(r.key)?.primary!==r.primary||wanted.get(r.key)?.file!==r.file)))stale();
    if(g.kind==='episode'){
      const owner=g.rows[0],members=rows.filter(r=>same(r,owner));
      if(members.length!==g.rows.length||!linked(members))stale();
    }
    return rows;
  }
  function protectedRows(g){
    return g.rows.some(r=>r.source!=='external'&&(downloads.hasPendingOrder?.(r.source,r.seriesId)||
      checking(r.source,r.seriesId)||excluded(r.source,r.seriesId,r.epId)||protectedSeason(r.source,r.seriesId)));
  }
  function validate(action,g,info,target){
    if(!info.complete)stale();
    if(info.ignored&&action!=='undo')bad('请先撤销忽略');
    if(action==='ignore'&&!info.linked&&!info.ignored||action==='undo'&&info.ignored)return;
    if(protectedRows(g))bad('本季受保护，已清理或待核对顺序');
    if(action==='fetch'&&g.kind==='offer')return;
    if(!info.eligible)bad('分集身份不明确或媒体未通过核验，不能关联');
    if(action==='link'&&!info.linked||action==='unlink'&&info.linked)return;
    if(action==='primary'){
      if(!info.linked)bad('请先确认关联');
      if(g.rows.some(r=>!r.primary&&r.key===target))return;
    }
    bad('操作不可用，请重新检查');
  }
  async function preview(b,actor){
    const item=get(refs,b.ref,actor),{g}=item;
    if(!editable(actor,g))deny();
    current(g,downloads.shelfTasks(),actor);
    const info=await inspect(g);
    if(item.signature!==info.signature||item.linked!==info.linked||item.ignored!==info.ignored)stale();
    validate(b.action,g,info,b.target);
    if(!actor.valid()||!editable(actor,g)||b.action==='fetch'&&!actor.valid.download?.())deny();
    const token=keep(tickets,{...item,action:b.action,target:b.target},40);
    return {token,action:b.action,files:info.files,detail:info.detail,target:b.target,height:g.target,variant:g.offer?.variant};
  }
  async function submit(offers,automatic,valid,previewSignature){
    if(!offers.length)return;
    const {source,seriesId}=offers[0].rows[0];
    await backup();
    const versionOffers=offers.map(g=>({...g.offer,automatic}));
    await downloads.replaceEpisodes({source,id:seriesId,episodeIds:offers.map(g=>g.offer.epId),mode:'upgrade',
      versionOffers,async review(){
        if(!valid())deny();
        const tasks=downloads.shelfTasks().filter(t=>t.source===source&&t.seriesId===seriesId);
        if(tasks.some(active)||checking(source,seriesId))bad('本季已有任务');
        const open=new Set(suggestions(inventory(tasks,{adult:true}),tasks,!automatic).map(g=>g.offer.id));
        for(const [i,g] of offers.entries()){
          const r=g.rows[0];
          if(!open.has(g.offer.id)||!permitted(source,seriesId,r.epId,automatic))stale();
          const file=await physical(dataDir,r);
          if(g.offer.stamp!==file.stamp||previewSignature&&previewSignature!==hash(g.key,file.signature))stale();
          versionOffers[i].identity=file.identity;
        }
        if(!valid())deny();
      }});
  }
  async function apply(b,actor){
    const item=get(tickets,b.token,actor);tickets.delete(b.token);
    const {g,action,target}=item,first=g.rows[0];
    if(!editable(actor,g))deny();
    if(action==='fetch'){
      await submit([g],false,()=>actor.valid()&&editable(actor,g)&&actor.valid.download?.(),item.signature);
      return {ok:true,message:'已加入任务，下载完成后请核对版本并选择主版本'};
    }
    await backup();
    const commit=async lock=>{
      const tasks=lock?.tasks||downloads.shelfTasks();
      current(g,tasks,actor);
      const info=await inspect(g,action==='primary');
      if(info.signature!==item.signature||item.linked!==info.linked||item.ignored!==info.ignored)stale();
      if(action==='primary'){
        // 长片解码期间外部工具可能替换先前已检查的文件，提交前逐项复核。
        const latest=[];
        for(const r of g.rows)latest.push((await physical(dataDir,r)).signature);
        if(hash(g.key,...latest.sort())!==item.signature)stale();
        current(g,tasks,actor);
      }
      validate(action,g,info,target);
      if(!actor.valid()||!editable(actor,g))deny();
      if(action!=='primary'){
        const decision={link:'link',ignore:'ignore'}[action];
        store(key('versions',g.key),decision?{decision,signature:info.signature}:null);
        return {ok:true,message:'已更新关联状态，保留所有文件'};
      }
      const pair=g.rows.filter(r=>r.primary||r.key===target).map(r=>{
        const task=tasks.find(t=>t.id===r.owner);
        const e=task?.episodes.find(e=>e.epId===r.epId);
        if(!e||e.status!=='done'||e.inMerged||!!e.superseded===r.primary)stale();
        return {r,e,before:{...e},meta:info.files.find(f=>f.key===r.key).media};
      });
      if(pair.length!==2)stale();
      for(const {r,e,meta} of pair){
        if(r.primary){e.retainedFile=e.file;e.file='';e.superseded=true;}
        else{e.file=e.retainedFile;delete e.retainedFile;delete e.superseded;}
        e.meta={...meta,hasAudio:meta.audio};e.width=meta.width;e.height=meta.height;
      }
      await lock.save(()=>{for(const {e,before} of pair){
        for(const k of Object.keys(e))delete e[k];
        Object.assign(e,before);
      }});
      return {ok:true,message:'已切换主版本，沿用本集观看进度'};
    };
    if(g.kind!=='episode')return commit();
    return downloads.withOfflineLock(first.source,first.seriesId,commit,{skipClean:true});
  }
  async function action(uid,op,b,valid,mature){
    if(!valid?.(false))deny();
    const actor={uid,adult:b.adult===true,valid,mature:mature||knownMature};
    if(['versioncheck','versionstatus','versioncancel','versionfetch'].includes(op))return manual.action(op,actor,b);
    if(op==='versionlist')return list(b,actor);
    if(op==='versionpreview')return preview(b,actor);
    if(op==='versionapply')return apply(b,actor);
    if(op!=='versionpolicy')bad('操作无效');
    if(!valid(true)||!valid.download?.())deny();
    if(b.confirm!==true||typeof b.enabled!=='boolean')bad('请先确认自动获取候选的范围');
    const {source:s,seriesId:id}=b;
    function verify(){
      if(!valid(true)||!valid.download?.()||valid.localExclusive&&!valid.localExclusive(s,id))deny();
      if(s!=='hongguo'||!inventory(downloads.shelfTasks().filter(t=>t.source===s&&t.seriesId===id),actor).some(r=>r.primary&&r.trusted&&r.source===s&&r.seriesId===id))
        bad('本季缺少可靠的画质信息');
    }
    verify();await backup();verify();
    store(key('versionpolicy',s,id),b.enabled||null);
    return {ok:true,message:b.enabled?'已授权本季自动获取候选，切换前仍需确认':'已停止本季自动获取候选'};
  }
  async function automatic(item){
    if(!auto(item.source,item.seriesId)||item.orderWatch||item.orderPending||item.active||item.keep)return;
    const tasks=downloads.shelfTasks().filter(t=>t.source===item.source&&t.seriesId===item.seriesId);
    const offers=suggestions(inventory(tasks,{adult:true}),tasks,false).filter(g=>state(g)?.decision!=='ignore');
    if(offers.length)await submit(offers,true,()=>auto(item.source,item.seriesId));
  }
  return {action,enabled,automatic,allowed,comparisonIds,busy:manual.busy,stop:manual.stop};
}
