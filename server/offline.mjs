import {comparableVariants,createMediaVersions,matchesSource,offerTier} from './media-versions.mjs';
import {createEpisodeNfo} from './episode-nfo.mjs';
import {createNfoMaintenance} from './episode-nfo-maintenance.mjs';
import {inspectSeasonFiles} from './season-files.mjs';
import {finishSeasonRemoval} from './season-remove.mjs';
import {createRecycle} from './recycle.mjs';
import {subscriptionActiveSQL} from './season-policy.mjs';
import { seasonStatus } from './season-status.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { checkPath, matchesFile, episodeNumbers, detachedGroup, seasonDir } from './library.mjs';
import { findLocalPoster } from "./local-poster.mjs";
import { contributesMetadata } from './season-archive.mjs';
import { createOfflineSeasons } from "./offline-seasons.mjs";
import { isMature } from "./recommend-pool.mjs";
import { createLibraryAudit,auditStamp,crossSeasonCheck } from './library-audit.mjs';
import { seasonFacts } from './season-facts.mjs';
import { fail } from './errors.mjs';
import { displayFields } from './field-values.mjs';
import { diskUsage, inspectMedia, scanOffline, serveExternal, readSeasonPlot } from './offline-inspect.mjs';

const key = (...args) => JSON.stringify(args);
const bad = message => { throw fail('BAD_INPUT', message); };
const defaults = { minFreeGB: 2, lowSpaceWarning: true, autoClean: false, keepDays: 30, autoUpgrade: false };
const validName = name => name && name === path.basename(name) && /\.mp4$/i.test(name);
const stateRank = {ready:8, merged:7, active:6, paused:6, damaged:5, cleaned:4, canceled:3, missing:2, unavailable:1};
const sum = entries => entries.reduce((total, item) => total + item.bytes, 0);
const ownerKey = (source, id) => key(source,id);

// 用目录核验过的范围补占位。旧档案可能只有缺集说明，兼容读取其中明确列出的区间。
function gapNumbers(verified) {
  const label=/^第 (.+?) 集(?:等)?(?:目录)?暂未提供$/.exec(verified.gapLabel);
  const ranges=verified.gapRanges||label?.[1].split('、').map(part=>part.split('–').map(Number))||[];
  if(!Array.isArray(ranges))return null;
  const gaps=[];
  for(const pair of ranges){
    if(!Array.isArray(pair)||pair.length<1||pair.length>2)return null;
    const [from,to=from]=pair;
    if(!Number.isSafeInteger(from)||!Number.isSafeInteger(to)||from<1||to<from||
      !Number.isSafeInteger(verified.total)||to>verified.total||from<=(gaps.at(-1)||0))return null;
    // 无法完整、明确地解释范围时整季待核，不截取部分范围推测。
    if(to-from+1>10000-gaps.length)return null;
    for(let n=from;n<=to;n++)gaps.push(n);
  }
  return gaps;
}

// 只向详情页提供来源核验结果。线上缺集与本地文件状态独立，不能据总数差额生成分集。
function sourceReport(state,detail) {
  const fresh=detail && (!state || detail.checkedAt>(state.lastCheckAt||0));
  const evidence=fresh?detail:state;
  if(!evidence)return;
  const numbers=fresh?detail.gaps:gapNumbers(state);
  if(numbers===null||numbers!==undefined&&(!Array.isArray(numbers)||numbers.some(n=>!Number.isSafeInteger(n)||n<1)))
    return {invalid:true};
  if(numbers?.length)return {gaps:numbers};
  // 兼容已有订阅保存的目录核验文案，只接受目录校验器的完整格式。
  const result=/^已核实 (\d+) 集，目录另标 (\d+) 集，暂不合并$/.exec(evidence.gapLabel);
  if(result){
    const verified=Number(result[1]),listed=Number(result[2]);
    if(Number.isSafeInteger(verified)&&Number.isSafeInteger(listed)&&listed>verified&&verified>0)
      return {verified,listed};
  }
  if(fresh?detail.completeDirectory:['available','restored'].includes(state?.availability)&&Array.isArray(state.known))return {resolved:true};
}

export function createOffline({checkpoint,db,downloads,catalog,provider,canManage,dataDir,notifyRelease,knownMature,policy,releasePolicy,onCalendarChange,primaryId,tvPlatform,mayRevise}) {
  // 独立附表允许原版本直接打开数据库。分集 ID 不依赖排序、任务或文件名。
  db.exec(`
    CREATE TABLE IF NOT EXISTS offline_state (k TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS offline_trial_receipt (ref TEXT PRIMARY KEY, at INTEGER, expires INTEGER);
    CREATE TABLE IF NOT EXISTS offline_seen (user_id INTEGER, k TEXT, seen INTEGER, at INTEGER, pos REAL, dur REAL,
      PRIMARY KEY (user_id,k));
    CREATE TRIGGER IF NOT EXISTS offline_forget AFTER DELETE ON users BEGIN
      DELETE FROM offline_seen WHERE user_id=OLD.id;
    END;`);
  const cache = new Map(db.prepare('SELECT * FROM offline_state').all().map(r=>[r.k,JSON.parse(r.value)]));
  // 列表只读取本季的清理与检查标记。省去为数万集构造查找字符串，写操作仍由原记录判定。
  const shelfFlags=new Map();
  function noteFlag(k,value){
    if(!k.startsWith('["clean",')&&!k.startsWith('["inspect",'))return;
    let parts;
    try{parts=JSON.parse(k);}catch{return;}
    if(!Array.isArray(parts)||parts.length!==4||JSON.stringify(parts)!==k)return;
    const [kind,s,id,ep]=parts,owner=ownerKey(s,id);
    if(!shelfFlags.has(owner))shelfFlags.set(owner,{clean:new Map(),inspect:new Map()});
    const flags=shelfFlags.get(owner);
    if(value===null)flags[kind].delete(ep);
    else flags[kind].set(ep,value);
    if(!flags.clean.size&&!flags.inspect.size)shelfFlags.delete(owner);
  }
  for(const [k,v] of cache)noteFlag(k,v);
  const write = db.prepare('INSERT OR REPLACE INTO offline_state VALUES (?,?)');
  const erase = db.prepare('DELETE FROM offline_state WHERE k=?');
  const mark = db.prepare('INSERT OR REPLACE INTO offline_seen VALUES (?,?,?,?,?,?)');
  function store(k,v) {
    if(v===null){erase.run(k);cache.delete(k);}
    else {write.run(k,JSON.stringify(v)); cache.set(k,v);}
    noteFlag(k,v);
  }
  const settings = (source,id) => ({...defaults,...cache.get('settings'),...cache.get(key('settings',source,id))});
  const protectedSeason = (s,id) => s==='archive'||!!cache.get(key('keep',s,id));
  const cleanStamp = (s,id,ep) => cache.get(key('clean',s,id,ep));
  const excluded = (s,id,ep) => !!cleanStamp(s,id,ep);
  const cleanedCount=db.prepare("SELECT count(*) n FROM offline_state WHERE k>=? AND k<?");
  function seasonProtection(source,id){
    const prefix=key('clean',source,id).slice(0,-1)+',';
    return {excluded:cleanedCount.get(prefix,prefix+'\uffff').n,protectedSeason:protectedSeason(source,id)};
  }
  const audit=createLibraryAudit({db,downloads,catalog,dataDir,excluded});
  const seasons = createOfflineSeasons({db,downloads,catalog,canManage,excluded,notifyRelease,knownMature,releasePolicy,onCalendarChange,wasCleaned(s,id){
    const prefix=key('clean',s,id).slice(0,-1)+',';
    for (const k of cache.keys()) if (k.startsWith(prefix)) return true;
    return false;
  }});
  const recentPlayback=db.prepare('SELECT 1 FROM offline_seen WHERE k=? AND at>=? LIMIT 1');
  const recycle=createRecycle({db,dataDir,downloads,knownMature,protectedSeason,checkpoint,
    checking:(s,id)=>checking.has(ownerKey(s,id)),
    flag(k,v){if(v===null)cache.delete(k);else cache.set(k,v);noteFlag(k,v);}});
  const mediaVersions=createMediaVersions({downloads,provider,catalog,mayRevise,dataDir,checkpoint,store,read:k=>cache.get(k),excluded,protectedSeason,
    checking:(s,id)=>checking.has(ownerKey(s,id)),knownMature,settings});
  const episodeNfo=createEpisodeNfo({dataDir,downloads,excluded,protectedSeason,checking:(s,id)=>checking.has(ownerKey(s,id)),
    read:k=>cache.get(k),store,checkpoint});
  const nfoMaintenance=createNfoMaintenance({dataDir,downloads,episodeNfo,excluded,protectedSeason,
    checking:(s,id)=>checking.has(ownerKey(s,id))});
  downloads.setOfflinePolicy({episodeNfo,allowVersion:mediaVersions.allowed,recycle:recycle.blocked,excluded,cleanStamp,protected:protectedSeason,minFreeGB:(s,id)=>settings(s,id).minFreeGB,
    hasRecycleEntries:recycle.hasEntries,recycleUnresolved:recycle.unresolved,
    hasHistory:()=>!!db.prepare("SELECT 1 FROM subscriptions WHERE json_valid(state) AND json_extract(state,'$.done')>0 LIMIT 1").get(),
    checking:(s,id)=>checking.has(ownerKey(s,id)),
    // 请求中的读取由下载器锁保护；最近15分钟的跨账号进度也保守视为可能正在播放。
    autoOrderIdle:(s,id,ids)=>!ids.some(ep=>recentPlayback.get(key(s,id,ep),Date.now()-15*60_000)),
    orderChanged(s,id,change){
      store(key('catalog',s,id),null);
      // 校正后，旧设备只记录集名的进度不足以确定原视频。
      store(key('orderChanged',s,id),true);
      // 只有用户再次明确确认且原生事务无恢复清单时，才解除自动失败的阻断。保留审核记录。
      if (change?.manual && !change.recoveryPending)
        db.prepare(`UPDATE subscriptions SET state=json_set(state,'$.autoOrderAudit.failed',json('false'),
          '$.autoOrderAudit.result','manual') WHERE owner=0 AND source=? AND vod_id=?
          AND json_extract(state,'$.autoOrderAudit.failed')=1`).run(s,id);
    },
    restored(s,id,ep,stamp){
      if(stamp && stamp===cleanStamp(s,id,ep))store(key('clean',s,id,ep),null);
    }});
  // 只处理上一次进程留下的清理凭据。文件仍为原件时收回本次未完成的排除；
  // 路径已消失则保留排除，身份不符则保全现场，绝不在启动时重放删除。
  const interrupted=[...cache].filter(([k])=>k.startsWith('["clean-intent",'));
  async function reconcileCleanups() {
    if(!interrupted.length)return;
    await downloads.ready;
    if(downloads.migrationStatus?.().frozen)return;
    const tasks=new Map(downloads.shelfTasks().map(t=>[t.id,t]));
    for(const [k,p] of interrupted) {
      const owner=tasks.get(p?.task);
      if(!owner || !validName(p.file) || !Array.isArray(p.exclusions) ||
         owner.source!==p.source || owner.seriesId!==p.seriesId ||
         downloads.migrationBlocked?.(p.source,p.seriesId))continue;
      if(![...owner.episodes,owner.merged].some(e=>e?.file===p.file && e.status==='done'))continue;
      await checkPath(dataDir,owner.dir);
      const st=await fs.lstat(path.join(owner.dir,p.file)).catch(error=>{
        if(error.code!=="ENOENT")throw error;
        return null;
      });
      if(st && (!st.isFile() || identity(st)!==p.version))continue;
      if(st)for(const ep of p.exclusions){
        const exclusion=key('clean',p.source,p.seriesId,ep);
        if(cache.get(exclusion)===p.at)store(exclusion,null);
      }
      store(k,null);
    }
  }
  const cleanupsReady=reconcileCleanups().then(()=>recycle.reconcile()).catch(()=>console.warn('中断的清理需人工核对，已保留文件'));
  const jobs = new Map(), plans = new Map(), checking = new Set();
  const external = new Map();
  // 一个片库快照内按来源复用观看人清单。清理落盘前再读一次，不能沿用预览时的身份。
  function viewingScope(){
    const owners=db.prepare('SELECT id FROM users').all().map(r=>r.id);
    if(primaryId===undefined){
      owners.push(0);
      return ()=>owners;
    }
    // 旧 0 进度保留给回退使用，不能代替主管理员或其他个人账号的观看记录。
    if(!owners.includes(primaryId)||owners.some(id=>!Number.isSafeInteger(id)||id<=0))return ()=>null;
    if(!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='tv_accounts'").get())return ()=>owners;
    const viewers=new Map();
    for(const screen of db.prepare('SELECT id,owner,sync,grants FROM tv_accounts WHERE enabled=1').all()){
      if(screen.sync===1)continue;
      if(screen.sync!==0||!owners.includes(screen.owner)||!(screen.id>0))return ()=>null;
      let grants;
      try{grants=JSON.parse(screen.grants);}catch{return ()=>null;}
      if(!Array.isArray(grants)||!grants.length||grants.some(s=>typeof s!=='string'||!s))return ()=>null;
      for(const source of new Set(grants)){
        if(tvPlatform&&tvPlatform(screen.owner,source)===false)continue;
        if(!viewers.has(source))viewers.set(source,[...owners]);
        viewers.get(source).push(-screen.id);
      }
    }
    return source=>viewers.get(source)||owners;
  }
  const history = (shelfUid) => {
    const rows=new Map(),marks=new Map();
    const local=shelfUid!==undefined;
    const records=local?db.prepare('SELECT * FROM offline_seen WHERE user_id=? AND pos>0').all(shelfUid):
      db.prepare('SELECT * FROM offline_seen').all();
    for(const row of records){
      if(!rows.has(row.k))rows.set(row.k,new Map());
      rows.get(row.k).set(row.user_id,row);
      if(!local)continue;
      let parts;
      try{parts=JSON.parse(row.k);}catch{continue;}
      if(!Array.isArray(parts)||parts.length!==3||JSON.stringify(parts)!==row.k)continue;
      const [s,id,ep]=parts,owner=ownerKey(s,id);
      if(!marks.has(owner))marks.set(owner,new Map());
      marks.get(owner).set(ep,row);
    }
    return {rows,marks,owners:local?()=>[shelfUid]:viewingScope()};
  };
  function watched(h,uid,s,id,ep){
    const rows=h.rows.get(key(s,id,ep)), own=rows?.get(uid);
    const owners=h.owners(s);
    const complete=!!owners&&owners.every(user=>rows?.get(user)?.seen===1);
    const seenAt=complete?Math.max(...(primaryId===undefined?[...rows.values()].map(r=>r.at):owners.map(user=>rows.get(user).at))):0;
    return {seen:!!own?.seen,pos:own?.pos||0,dur:own?.dur||0,at:own?.at||0,
      cleanable:complete,seenAt};
  }
  function stamp(stat){return key(stat.dev,stat.ino,stat.size,stat.mtimeMs);}
  function identity(st){return key(st.dev,st.ino,st.size,st.mtimeMs,st.ctimeMs);}
  async function statOf(dir,name){
    if(!validName(name))return null;
    try {const st=await fs.lstat(path.join(dir,name));return st.isFile()?st:null;}
    catch(e){if(e.code==='ENOENT')return null;throw e;}
  }
  function scanKey(s,id,ep){return key('inspect',s,id,ep);}
  // 列表先按已落盘的下载记录聚合。此处的记录不含播放地址，不能用于播放、清理或补集。
  // 保留独立合并任务的完整覆盖集合。仅对有稳定身份的分集计数，不从片长推导集号。
  function addMerged(merged,t) {
    const k=ownerKey(t.source,t.seriesId);
    if(!merged.has(k))merged.set(k,{ids:new Set(),numbers:new Map()});
    const {ids,numbers}=merged.get(k);
    for(const id of t.merged.episodeIds||t.episodes.filter(e=>e.status==='done').map(e=>e.epId))
      if(id!=null&&String(id).trim())ids.add(String(id));
    for(const ep of t.episodes){
      const id=String(ep.epId);
      if(!ids.has(id)||ep.superseded||!Number.isSafeInteger(ep.number)||ep.number<1)continue;
      numbers.set(id,numbers.has(id)&&numbers.get(id)!==ep.number?null:ep.number);
    }
  }
  function addShelfTask(item,t,seenFiles,merged) {
    const {source:s,seriesId:id,dir}=t;
    const flags=shelfFlags.get(ownerKey(s,id));
    let files;
    if(seenFiles){
      const root=path.resolve(dir);
      if(!seenFiles.has(root))seenFiles.set(root,new Set());
      files=seenFiles.get(root);
    }
    function count(file,bytes) {
      if(!files || !(bytes>0) || !validName(file) || files.has(file))return;
      files.add(file);
      item.bytes+=bytes;
    }
    const movie=t.merged;
    if(movie?.status==='done'&&validName(movie.file)&&movie.bytes>0){
      addMerged(merged,t);
      item.merged={name:'合并长视频',id:'merged'};
      count(movie.file,movie.bytes);
    }
    if(t.mergeOnly)return;
    const busy=['queued','running','merging','paused'].includes(t.status);
    t.episodes.forEach((e,i)=>{
      if(e.superseded){count(e.retainedFile,e.bytes);return;}
      if(!e.epId)return;
      const ep=String(e.epId);
      let status;
      if(flags?.clean.get(ep))status='cleaned';
      else if(e.status==='done'&&!e.inMerged&&validName(e.file)&&e.bytes>0){
        const report=flags?.inspect.get(ep);
        status='ready';
        if((report?.ok===false||report?.better)&&report.stamp){
          const [,,size,modified]=JSON.parse(report.stamp);
          if(size===e.bytes&&modified===e.modified){
            if(report.ok===false)status='damaged';
            else if(report.better)item.upgradeable=true;
          }
        }
        count(e.file,e.bytes);
      }else status=t.status==='paused'?'paused':busy?'active':(e.status==='canceled'||t.status==='canceled'&&e.status!=='done')?'canceled':'missing';
      const prior=item.episodes.get(ep);
      if(prior&&stateRank[prior.status]>stateRank[status])return;
      item.episodes.set(ep,{id:ep,number:e.number||(e.index??i)+1,name:e.name,status});
    });
  }
  // 仅投影到观看响应。任务、订阅、文件操作、补集与重排始终读取原编号。
  const relativeProofs=new Map();
  async function seasonLabels(item,owners,conflicts,single){
    const {source,seriesId,episodes,total,season}=item;
    const first=episodes[0]?.number;
    if(!Number.isSafeInteger(first)||first<2||!item.finished||item.active||item.recovered||
        item.orderPending||item.orderWatch||item.orderChanged||total!==episodes.length||
        item.facts.reason||item.sourceReport&&!item.sourceReport.resolved||
        [item.facts.verified,item.facts.listed].some(n=>n&&n!==total))return;
    if(!episodes.every((ep,i)=>ep.id&&ep.number===first+i&&['ready','cleaned'].includes(ep.status)&&
        Number(/^第\s*(\d+)\s*集$/.exec(ep.name)?.[1])===ep.number)||
        conflicts(seriesId,episodes.map(ep=>[ep.id])))return;
    const originals=owners.filter(t=>!t.mergeOnly);
    if(originals.some(t=>t.library?.season!==season||t.library.groupId!==item.groupId||t.partialOrderHandoff||
        t.episodes.some(e=>e.provisional||e.superseded||episodes[e.number-first]?.id!==e.epId)))return;
    const saved=originals.filter(t=>t.archiveList);
    if(saved.length){
      // 完整季表已由归档模块逐项核准，原始起号、时间戳和每个分集都须吻合。
      if(saved.length!==1)return;
      const [{archiveList:a,archiveRecord:r}]=saved;
      if(!a.complete||!a.finished||a.first!==first||a.total!==total||a.gapLabel||!a.at||
          !r?.complete||r.lastVerifiedAt!==a.at||!Array.isArray(a.rows)||a.rows.length!==total||
          !episodes.every((e,i)=>e.id===a.rows[i]?.id&&e.number===a.rows[i].number&&e.name===a.rows[i].name))return;
    }else{
      // 早期任务可能没有季表。书架只读缓存，进入单季时才按官方章节逐 ID 复核。
      const [t]=originals;
      if(originals.length!==1||t.status!=='done'||t.mode!=='all'||!t.library.confirmed||
          !t.finished||t.totalEpisodes!==total||t.episodes.length!==total||!catalog?.confirmSeasonOrder)return;
      const stamp=createHash('sha256').update(key(season,first,episodes.map(e=>[e.id,e.name]))).digest('hex');
      let proof=relativeProofs.get(seriesId);
      if(!proof||proof.stamp!==stamp||proof.until<=Date.now()){
        if(!single)return;
        proof={stamp,until:Date.now()+60000,ok:false};
        relativeProofs.set(seriesId,proof);
        proof.pending=Promise.resolve().then(()=>catalog.confirmSeasonOrder(seriesId,episodes.map(({id,number})=>({id,number}))))
          .then(verified=>{
            if(verified!==true)return;
            proof.ok=true;
            proof.until=Date.now()+10*60000;
          }).catch(()=>{}).finally(()=>{delete proof.pending;});
      }
      if(single&&proof.pending){
        let timer;
        try{await Promise.race([proof.pending,new Promise(resolve=>{timer=setTimeout(resolve,1800);})]);}
        finally{clearTimeout(timer);}
      }
      if(!proof.ok)return;
    }
    item.seasonRelative=true;
    for(const e of episodes)e.displayNumber=e.number-first+1;
  }
  // 首屏只需要起点、两处可确认的续看位置及其下一集。进入详情或播放时仍逐集查盘。
  function shelfItem(item,h,uid,anchors) {
    const {source,seriesId,groupId,seriesName,title,tags,bytes,keep,season,active,external,
      recovered,archiveSource,sourceName,updatedAt,taskId}=item;
    const episodes=[],cleaned=[];
    const pack=(e,name)=>item.seasonRelative?[e.id,e.number,name,e.displayNumber]:[e.id,e.number,name];
    const showing=anchors?.get(ownerKey(source,seriesId));
    const byName=!showing?.id&&!item.orderPending&&!item.orderWatch&&!item.orderChanged&&showing?.name;
    let ready=0,anchor,matched=0,first;
    const marks=h.marks.get(ownerKey(source,seriesId));
    const movie=item.merged && marks?.get('merged');
    let gaps=0,resume=null,unavailable=0;
    for(const e of item.episodes){
      if(e.status==='ready'){
        ready++;
        if(!anchors)episodes.push(pack(e,e.name==='第 '+e.number+' 集'?'':e.name||''));
      }else if(e.status==='cleaned'){
        // 保留原集号和名字，但不作为可播集或待自动补集的缺口。
        if(!anchors)cleaned.push(pack(e,e.name||'第 '+e.number+' 集'));
      }else if(['missing','unavailable','damaged'].includes(e.status))gaps++;
      if(e.status==='unavailable')unavailable++;
      if(e.status==='ready'||e.status==='cleaned'){
        first??=e;
        if(showing&&(showing.id?showing.id===e.id:byName&&byName===(e.name||'第 '+e.number+' 集'))){
          anchor=e.id;
          matched++;
        }
        const row=marks?.get(e.id);
        if(row?.pos>0&&row.at>(resume?.at||0))resume={id:e.id,pos:row.pos,dur:row.dur,at:row.at};
      }
    }
    if(anchors){
      if(matched!==1)anchor=undefined;
      let following;
      for(const e of item.episodes){
        if(e.status!=='ready'&&e.status!=='cleaned')continue;
        const current=e.id===resume?.id||e.id===anchor;
        if(e!==first&&!current&&!(following!=null&&e.number>following))continue;
        (e.status==='ready'?episodes:cleaned).push(pack(e,e.name==='第 '+e.number+' 集'?'':e.name||''));
        following=current?e.number:undefined;
        if(following==null&&!anchor&&!resume)break;
      }
    }
    return {source,seriesId,groupId,seriesName,title,tags,bytes,keep,season,active,external,
      ...(item.addedAt&&{addedAt:item.addedAt,contentUpdatedAt:item.contentUpdatedAt}),
      ...(item.downloadedAt&&{downloadedAt:item.downloadedAt}),
      ...(item.seasonRelative&&{seasonRelative:true}),...(item.seasonFilesRemoved&&{seasonFilesRemoved:true}),
      ...(anchors&&{compact:true,...(anchor&&{anchor})}),
      ...(item.adult&&{adult:true}),...(item.downloadPaused&&{downloadPaused:true,pauseReason:item.pauseReason}),
      ...(item.orderChanged&&{orderChanged:true}),...(item.orderWatch&&{orderWatch:true}),
      recovered,archiveSource,sourceName,updatedAt,episodes,cleaned,resume,ready,gaps,
      facts:item.facts,...(item.sourceReport?.resolved?{directoryResolved:true}:{}),total:item.total,finished:item.finished,orderPending:item.orderPending,mediaState:item.mediaState,upgradeable:item.upgradeable,unavailable,
      merged:movie?.pos>0?{...item.merged,pos:movie.pos,at:movie.at}:item.merged,remoteCover:item.cover,
      cover:taskId?'/api/offline/poster/'+taskId+'?v='+(item.posterVersion||updatedAt):''};
  }
  // 书架只用于即时展示占用。按全部观看人的记录和合并凭据缩小核对范围，
  // 入选的季仍逐文件查验，预览和确认继续分别使用实时文件身份。
  function storageTargets(h,adult,known,permit){
    const seen=new Map(),targets=new Set(),blocked=new Set();
    for(const [k,rows] of h.rows){
      let parts;
      try{parts=JSON.parse(k);}catch{continue;}
      if(!Array.isArray(parts)||parts.length!==3||JSON.stringify(parts)!==k)continue;
      const [s,id,ep]=parts;
      if(!h.owners(s)?.every(user=>rows.get(user)?.seen===1))continue;
      const owner=ownerKey(s,id);
      if(!seen.has(owner))seen.set(owner,new Set());
      seen.get(owner).add(ep);
    }
    for(const t of downloads.shelfTasks()){
      const {source:s,seriesId:id,merged}=t;
      if(!s||!id)continue;
      const k=ownerKey(s,id);
      if(blocked.has(k))continue;
      if(t.recovered||protectedSeason(s,id)||checking.has(k)||permit&&!permit(s,id)||
        ['queued','running','merging','paused'].includes(t.status)||
        !adult&&(isMature(t)||isMature(t.libraryData)||known?.(s+'|'+id))){
        blocked.add(k);
        targets.delete(k);
        continue;
      }
      const ids=seen.get(k);
      if(merged?.status==='done'&&merged.proof||ids&&t.episodes.some(e=>
        e.status==='done'&&!e.inMerged&&!e.superseded&&ids.has(String(e.epId))))targets.add(k);
    }
    return targets;
  }
  function storageRows(items,adult,permit){
    const rows=[];
    for(const item of items){
      const {source,seriesId,groupId,season,updatedAt,originalsVerified}=item;
      if(item.external||item.recovered||item.keep||item.active||item.orderPending||item.orderWatch||
         item.archiveProtection||item.sourceReport||['failed','pending'].includes(item.mediaState)||
         item.facts?.displayTotal>item.facts?.playable+item.facts?.excluded||
         (item.availability&&!['available','restored','unknown'].includes(item.availability))||
         (!adult&&isMature(item))||(permit&&!permit(source,seriesId))||
         item.episodes.some(e=>['missing','damaged','unavailable'].includes(e.status)))continue;
      const episodes=[];
      for(const e of item.episodes)if(e.status==='ready'&&(e.cleanable||originalsVerified))
        episodes.push({id:e.id,number:e.number,bytes:e.bytes,cleanable:e.cleanable});
      if(episodes.length)rows.push({source,seriesId,groupId,season,updatedAt,episodes,
        ...(originalsVerified&&{originalsVerified:true})});
    }
    return {storageCheck:true,canManage:true,items:rows};
  }
  async function index(uid,filter,{shelf=false,listing=false,known,factsOnly=false,adult=false,anchors,checkRating=false,cleanup=false,permit}={}){
    await downloads.ready;
    await cleanupsReady;
    const merged=new Map(),proofs=new Map();
    const h=factsOnly?null:history(shelf?uid:undefined),map=new Map(),records=new Map(),dirs=new Set();
    if(cleanup){
      filter=storageTargets(h,adult,known,permit);
      if(!filter.size)return {items:[]};
    }
    const seenFiles=factsOnly?null:shelf?new Map():new Set();
    // 旧任务可能只含已下载的 299 条。订阅核验过的来源缺口需按原集号显示。
    const sourceGaps=new Map(),visibleChecks=new Map(),owners=new Map();
    const displaying=listing||factsOnly;
    const conflicts=crossSeasonCheck(()=>shelf?tasks:downloads.shelfTasks());
    const checks=db.prepare(`SELECT owner,source,vod_id,state FROM subscriptions WHERE json_valid(state)
      ${displaying?'AND owner IN (0,?)':''} ORDER BY owner`).all(...(displaying?[uid]:[]));
    for(const row of checks){
      const k=ownerKey(row.source,row.vod_id);
      if(filter&&!filter.has(k))continue;
      const state=JSON.parse(row.state);
      if(!state)continue;
      const hasDirectory=state.gapLabel||(['available','restored'].includes(state.availability)&&Array.isArray(state.known));
      // 只选作用域内最近的可用目录。超时保留的旧缺口不能盖过之后的成功检查。
      if(displaying&&(hasDirectory||state.observation)){
        const at=state.observation?.checkedAt??state.lastCheckAt??0;
        if(at>=(visibleChecks.get(k)?.lastCheckAt||0))visibleChecks.set(k,{...state,lastCheckAt:at,checkCompletedAt:state.lastCheckAt,checkOwner:row.owner});
      }
      if(!displaying&&hasDirectory&&(!sourceGaps.has(k)||state.lastCheckAt>sourceGaps.get(k).lastCheckAt))sourceGaps.set(k,state);
    }
    if(displaying)for(const [k,state] of visibleChecks)sourceGaps.set(k,state);
    const include=t=>!filter||filter.has(ownerKey(t.source,t.seriesId));
    const tasks=shelf ? downloads.shelfTasks() : downloads.offlineTasks(include);
    for(const t of tasks.sort((a,b)=>a.createdAt-b.createdAt)){
      const {source:s,seriesId:id,dir}=t;
      if(!id||!s||!dir||(shelf&&filter&&!include(t)))continue;
      if(!shelf&&!dirs.has(dir)){await checkPath(dataDir,dir);dirs.add(dir);}
      const lib=t.library, k=ownerKey(s,id);
      if(!map.has(k)){
        const skip=cache.get(key('skip',uid,s,id));
        map.set(k,{source:s,seriesId:id,groupId:lib?.groupId||k,seriesName:lib?.seriesName||t.title,
          season:lib?.season||1,title:t.title,desc:'',cover:t.cover||'',dir,taskId:t.id,bytes:0,finished:false,
          total:0,active:false,keep:protectedSeason(s,id),metadata:false,tags:[],episodes:new Map(),
          merged:null,external:false,skipStart:skip?.skipStart||0,skipEnd:skip?.skipEnd||0,
          settings:cache.get(key('settings',s,id))||null,updatedAt:0});
      }
      const item=map.get(k);
      if(displaying&&s==='hongguo'){
        if(!owners.has(k))owners.set(k,[]);
        owners.get(k).push(t);
      }
      if((listing||checkRating) && (isMature(t)||isMature(t.libraryData)||
        (t.archiveSource && t.archiveSeriesId && known?.(t.archiveSource+'|'+t.archiveSeriesId))))item.adult=true;
      if(t.status==='paused'){
        item.downloadPaused=true;
        if(t.error?.includes('空间不足'))item.pauseReason='space';
      }
      if(cache.get(key('orderChanged',s,id)))item.orderChanged=true;
      if(s==='hongguo') {
        if(downloads.hasPendingOrder?.(s,id))item.orderPending=true;
        if(t.episodes.some(e=>e.provisional && e.status==='done' && !e.superseded && e.file))item.orderWatch=true;
      }
      const busy=['queued','running','merging','paused'].includes(t.status);
      item.active ||= busy;
      if(t.seasonFilesRemoved)item.seasonFilesRemoved=true;
      if(t.posterVersion)item.posterVersion=Math.max(item.posterVersion||0,t.posterVersion);
      item.updatedAt=Math.max(item.updatedAt,t.updatedAt||t.createdAt);
      if(listing&&downloads.contentTimes){
        const times=downloads.contentTimes(t);
        if(times.addedAt)item.addedAt=Math.min(item.addedAt||Infinity,times.addedAt);
        for(const field of ['contentUpdatedAt','downloadedAt'])
          if(times[field])item[field]=Math.max(item[field]||0,times[field]);
      }
      item.total=Math.max(item.total,Number(t.totalEpisodes)||0);
      item.finished ||= !!t.finished;
      if(contributesMetadata(t)){
        item.taskId=t.id;item.dir=dir;
        if(t.mediaStatus?.state)item.mediaState=t.mediaStatus.state;
        item.recovered=!!t.recovered;
        item.sourceName=t.recovered?'本地恢复':undefined;
        for(const field of ['actors','directors','year','score']){
          const value=t.libraryData?.[field];
          if(Array.isArray(value)?value.length:value)item[field]=value;
        }
        if(t.archiveRecord||t.recovered){
          item.archive=!!(t.archiveRecord||t.archiveDigest);
          item.archiveComplete=!!(t.archiveRecord?.complete||t.archiveComplete);
          item.lastVerifiedAt=t.archiveRecord?.lastVerifiedAt||t.archiveVerifiedAt||0;
          item.total=Math.max(item.total,t.archiveList?.total||0);
          item.finished ||= !!t.archiveList?.finished;
          if(t.recovered)item.archiveSource=t.archiveSource;
        }
        // 同季的补集任务可能没有资料，不能用空值覆盖最初保存的简介。
        const desc=t.libraryData?.desc;
        if(typeof desc==='string'&&desc.trim())item.desc=desc.trim().slice(0,12000);
        item.tags=Array.isArray(t.libraryData?.tags)&&t.libraryData.tags.length?t.libraryData.tags.map(String):item.tags;
        item.cover=t.cover||item.cover;
        if(t.editor){
          if(t.editor.series?.title?.value)item.seriesName=t.editor.series.title.value;
          Object.assign(item,displayFields(item,t.editor.season));
          if(t.editor.season?.desc)item.hasEditedDesc=true;
        }
      }
      // 未订阅的手动下载也可从最近一次季档案取得已核实的缺集。
      if(t.archiveList?.gapLabel&&!sourceGaps.has(k)){
        const a=t.archiveList;
        const state={gapLabel:a.gapLabel,total:a.total};
        if(displaying&&Array.isArray(a.rows)){
          // 档案生成时间不能取代随后持久化的显式缺口，档案仅在没有在线核验结果时作为展示来源。
          state.observation={checkedAt:a.at||0,listed:a.total,verified:new Set(a.rows.map(r=>r.id)).size};
        }
        sourceGaps.set(k,state);
      }
      if(shelf){addShelfTask(item,t,seenFiles,merged);continue;}
      if(!cleanup&&t.metadata?.length&&!item.metadata){
        const exists=await Promise.all(t.metadata.map(async m=>{
          try{return (await fs.lstat(m.path)).isFile()?path.basename(m.path):'';}catch{return '';}
        }));
        item.metadata=exists.some(f=>/\.nfo$/i.test(f))&&exists.some(f=>/poster/i.test(f));
      }
      if(t.merged?.status==='done'){
        const stat=await statOf(dir,t.merged.file);
        if(stat&&matchesFile(stat,t.merged)){
          addMerged(merged,t);
          item.merged={file:'/api/downloads/'+t.id+'/file',bytes:stat.size,name:'合并长视频',id:'merged',index:-1,...watched(h,uid,s,id,'merged')};
          proofs.delete(k);
          const proof=t.merged.proof;
          if(stat.nlink===1&&proof&&JSON.stringify(proof.movie)===identity(stat)&&Array.isArray(proof.originals)){
            proofs.set(k,{owner:t.id,file:path.join(dir,t.merged.file),version:identity(stat),originals:proof.originals});
          }
          item.bytes+=stat.size;
        }
      }
      if(t.mergeOnly)continue;
      for(let off=0;off<t.episodes.length;off+=24){
        await Promise.all(t.episodes.slice(off,off+24).map(async (e,b)=>{
          if(e.superseded){
            const st=await statOf(dir,e.retainedFile);
            if(st&&!seenFiles.has(path.join(dir,e.retainedFile))){
              seenFiles.add(path.join(dir,e.retainedFile));
              item.retainedBytes=(item.retainedBytes||0)+st.size;
              item.bytes+=st.size;
            }
            return;
          }
          if(!e.epId)return;
          const ep=String(e.epId),index=e.index??(off+b);
          const stat=e.status==='done'&&!e.inMerged?await statOf(dir,e.file):null;
          const report=stat&&cache.get(scanKey(s,id,ep));
          const matched=stat&&report?.stamp===stamp(stat)?report:null;
          const ok=stat&&matchesFile(stat,e)&&stat.size>0&&matched?.ok!==false;
          const status=ok?'ready':stat?'damaged':excluded(s,id,ep)?'cleaned':
            t.status==='paused'?'paused':busy?'active':(e.status==='canceled'||t.status==='canceled'&&e.status!=='done')?'canceled':'missing';
          const prior=item.episodes.get(ep);
          if(prior&&stateRank[prior.status]>stateRank[status])return;
          const meta=matched||e.meta||{};
          const row={id:ep,index,number:e.number||index+1,name:e.name||'第 '+(index+1)+' 集',
            bytes:stat?.size||0,status,codec:meta.codec||e.codec||'',width:meta.width,height:meta.height,
            ...(matched?.variants?.length&&e.sourceVideo&&{comparable:true}),
            quality:e.quality||'',better:!!matched?.better,file:ok?'/api/downloads/'+t.id+'/episodes/'+index:'',
            ...watched(h,uid,s,id,ep)};
          item.episodes.set(ep,row);
          if(stat){
            const file=path.join(dir,e.file);
            if(!seenFiles.has(file)){seenFiles.add(file);item.bytes+=stat.size;}
            records.set(key(s,id,ep),{task:t.id,file,stamp:stamp(stat),identity:identity(stat),modified:stat.mtimeMs,shared:stat.nlink!==1,
              sourceVideo:!e.provisional&&ok&&e.sourceVideo,
              owned:matchesFile(stat,e)&&e.modified!=null&&stat.nlink===1});
          }
        }));
      }
    }
    for(const item of map.values()){
      const {source:s,seriesId:id}=item;
      if(item.bytes||item.merged)delete item.seasonFilesRemoved;
      const {ids:mergedIds,numbers:mergedNumbers}=merged.get(ownerKey(s,id))||{};
      for(const ep of item.episodes.values()){
        if(ep.status==='missing'&&mergedIds?.has(ep.id))ep.status='merged';
      }
      const cached=cache.get(key('catalog',s,id));
      const verified=sourceGaps.get(ownerKey(s,id));
      const useVerified=verified&&(!cached||verified.lastCheckAt>cached.checkedAt);
      // 新一轮可信的完整订阅目录能撤销过期缺口。未取得映射时不按位置补造集号。
      const detail=useVerified && !verified.gapLabel ? null : cached;
      if(detail && !item.orderPending && !item.orderWatch){
        if(!item.archiveComplete){
          item.total=Math.max(detail.total||0,item.total);
          item.finished=detail.finished;
        }
        const ids=new Set(detail.episodes.map(e=>e.id));
        for(const e of detail.episodes){
          const local=item.episodes.get(e.id);
          if(local){local.number=e.number;continue;}
          item.episodes.set(e.id,{...e,status:excluded(s,id,e.id)?'cleaned':'missing',bytes:0,file:''});
        }
        for(const e of item.episodes.values())if(!ids.has(e.id)&&e.status==='missing')e.status='unavailable';
      }
      const gaps=useVerified?gapNumbers(verified):detail?.gaps;
      if(gaps===null&&!displaying)bad('分集范围待核实，已停止本次处理');
      if(useVerified)item.total=Math.max(item.total,Number(verified.total)||0);
      if(Array.isArray(gaps)&&gaps.length){
        const known=new Set([...item.episodes.values()].map(e=>e.number));
        for(const number of gaps)if(!known.has(number)){
          const id='gap:'+number;
          item.episodes.set(id,{id,number,name:'第 '+number+' 集',status:'unavailable',bytes:0,file:''});
        }
      }
      item.episodes=[...item.episodes.values()].sort((a,b)=>a.number-b.number);
      item.total=Math.max(item.total,item.episodes.length);
      if(listing||factsOnly){
        const report=item.orderPending||item.orderWatch?null:sourceReport(verified,cached);
        if(report)item.sourceReport=report;
        const fresh=cached&&(!verified||cached.checkedAt>(verified.lastCheckAt||0));
        const observation=fresh?{verified:cached.episodes.length,listed:cached.total,checkedAt:cached.checkedAt}:verified?.observation;
        const tasksHere=owners.get(ownerKey(s,id))||[];
        const inspected=audit.evidence({...item,auditStamp:auditStamp(tasksHere)},undefined,conflicts);
        const proof=inspected||(!fresh&&verified?.checkCompletedAt===verified?.lastCheckAt&&
          audit.subscriptionEvidence(item,verified,tasksHere,conflicts));
        item.facts=seasonFacts(item,{report,mergedIds,mergedNumbers,observation,proof,
          observedAt:Math.max(verified?.lastCheckAt||0,cached?.checkedAt||0)});
        if(listing&&!cleanup&&s==='hongguo'&&item.episodes[0]?.number>1)await seasonLabels(item,tasksHere,conflicts,!!filter&&!shelf);
      }
      if(shelf)continue;
      // 仅允许清理完整合并、全部原片仍对应原始版本的季。文件名或排序变动均要求重新确认。
      const proof=proofs.get(ownerKey(s,id));
      if(proof&&!item.orderPending&&!item.orderWatch&&item.finished&&proof.originals.length===item.total&&
        item.episodes.length===item.total&&proof.originals.every((r,n)=>r?.id===item.episodes[n].id&&
          item.episodes[n].number===n+1&&Number.isFinite(r.start)&&(!n?r.start===0:r.start>proof.originals[n-1].start))){
        for(const [n,ep] of item.episodes.entries())if(ep.status==='cleaned')ep.chapterAt=proof.originals[n].start;
      }
      if(proof&&proof.originals.length>=2&&item.finished&&!item.active&&!item.keep&&!item.orderPending&&!item.orderWatch&&
        !item.external&&!item.recovered&&item.total===proof.originals.length&&item.episodes.length===item.total&&
        item.episodes.every((ep,index)=>{
          const original=proof.originals[index],record=records.get(key(s,id,ep.id));
          return ep.status==='ready'&&ep.number===index+1&&record?.owned&&original?.id===ep.id&&
            path.basename(record.file)===original.file&&JSON.stringify(original.identity)===record.identity;
        })){
        item.originalsVerified=true;
      }
      for(const ep of item.episodes){
        ep.cleanable=!!(ep.status==='ready'&&ep.cleanable&&!item.active&&!item.keep&&
          records.get(key(s,id,ep.id))?.owned&&!checking.has(ownerKey(s,id)));
      }
    }
    if(factsOnly){
      if(owners.size){
        const schedule=await seasons.calendar({adult},known);
        const counts=new Map(schedule.items.map(r=>[r.groupId,r.upcoming.filter(v=>!v.available&&!v.stale).length]));
        for(const item of map.values())if(item.source==='hongguo'&&!item.recovered)item.facts.upcoming=counts.get(item.groupId)||0;
      }
      const out=new Map([...map].map(([k,item])=>[k,item.facts]));
      for(const [k,state] of visibleChecks)if(!out.has(k)) {
        const [source,seriesId]=JSON.parse(k);
        out.set(k,seasonFacts({source,seriesId,total:state.total,episodes:[]},
          {report:sourceReport(state),observation:state.observation}));
      }
      return out;
    }
    if(!cleanup&&(!filter||listing)){
      appendExternal(map,h,uid,filter);
      for(const item of map.values()){
        if(item.external)item.episodes.sort((a,b)=>a.number-b.number);
        if(!shelf&&!item.desc&&!item.hasEditedDesc)item.desc=await readSeasonPlot(downloads.rootDir,item.dir,item.season);
      }
    }
    const items=[...map.values()];
    if(shelf)return {items:items.map(item=>shelfItem(item,h,uid,anchors))};
    return {items,records,tasks,proofs};
  }
  function appendExternal(map,h,uid,filter){
    for(const [ref,row] of external){
      const source='external',id=row.seriesId,k=ownerKey(source,id);
      if(filter&&!filter.has(k))continue;
      if(!map.has(k))map.set(k,{source,seriesId:id,seriesName:row.title,title:row.title,season:row.season,
        groupId:row.groupId,cover:'',external:true,keep:true,active:false,dir:path.dirname(row.file),tags:[],
        bytes:0,episodes:[],merged:null,total:0,updatedAt:row.mtimeMs});
      const item=map.get(k);
      item.bytes+=row.bytes;item.total++;
      item.episodes.push({number:row.episode,index:row.episode-1,id:ref,name:'第 '+row.episode+' 集',
        file:'/api/offline/external/'+ref,status:'ready',bytes:row.bytes,...watched(h,uid,source,id,ref),cleanable:false});
    }
  }
  // 订阅与任务复用书架的内存快照，过滤后只附带有权限请求的作品统计。
  async function seasonSummaries(uid,rows,adult=false,known=knownMature) {
    if(!canManage||!rows.length)return rows;
    const ref=r=>ownerKey(r.source,r.seriesId||r.id);
    const selected=new Set(rows.map(ref));
    const facts=await index(uid,selected,{shelf:true,factsOnly:true,adult,known});
    const short=new Set();
    const retryable=t=>t.subscription&&!t.mergeOnly&&(t.status==='failed'||
      t.status==='done'&&t.progress?.failed>(t.progress?.recovered||0));
    if(rows.some(retryable))for(const r of db.prepare(`SELECT source,vod_id FROM subscriptions
        WHERE owner=? AND ${subscriptionActiveSQL}=1 AND json_valid(state) AND json_extract(state,'$.retryMode')='short'`).all(uid)){
      short.add(ownerKey(r.source,r.vod_id));
    }
    return rows.map(r=>{
      const projection=facts.get(ref(r));
      const retry=retryable(r)&&short.has(ref(r));
      if(!projection&&!retry)return r;
      const out={...r,...(projection&&{facts:projection}),...(retry&&{retryMode:'short'})};
      if(r.triage)out.triage=seasonStatus(out);
      return out;
    });
  }
  // 置顶属于当前账号的系列偏好，只认书架现有归组。原文件、收藏和续播记录不参与写入。
  const pinKey=(uid,item)=>key('pin',uid,item.groupId||ownerKey(item.source,item.seriesId));
  async function pin(uid,body,known,permit){
    const {source,seriesId,groupId,pinned,adult}=body||{};
    if(typeof source!=='string'||!source||typeof seriesId!=='string'||!seriesId||typeof groupId!=='string'||
       typeof pinned!=='boolean'||typeof adult!=='boolean')bad('请核对置顶的本地短剧');
    const check=()=>{
      if(!canManage||!uid||!permit?.(source,seriesId))throw fail('PROTECTED','当前账号不能置顶这部短剧');
    };
    check();
    const {items}=await index(uid,new Set([ownerKey(source,seriesId)]),{shelf:true,listing:true,known,adult});
    check();
    const item=items.find(t=>t.source===source&&t.seriesId===seriesId);
    if(!item||groupId!==(item.groupId||'')||!(item.ready>0||item.merged))bad('本地短剧已变化，请刷新后重试');
    if(!adult&&(item.adult||known?.(source+'|'+seriesId)))throw fail('PROTECTED','该短剧当前不可见');
    const k=pinKey(uid,item),previous=cache.get(k);
    const pinnedAt=pinned?(previous||Date.now()):0;
    if(pinnedAt!==(previous||0))store(k,pinnedAt||null);
    return {ok:true,pinnedAt};
  }
  async function list(uid,{view,source,seriesId,adult=false,compact=false,anchors=[],permit}={},known=knownMature){
    if(!canManage)throw fail('PROTECTED','离线管理需站点口令');
    const shelf=view==='shelf', single=view==='season', cleanup=view==='storage';
    if(single&&(!source||!seriesId))bad('请指定来源和剧目');
    const filter=single?new Set([ownerKey(source,seriesId)]):null;
    let marks;
    if(shelf&&compact){
      if(!Array.isArray(anchors)||anchors.length>100)bad('续播定位参数无效');
      marks=new Map();
      for(const mark of anchors){
        const fields=[mark?.source,mark?.seriesId,mark?.id??mark?.name];
        if(fields.some(v=>typeof v!=='string'||!v||v.length>2048))bad('续播定位参数无效');
        marks.set(ownerKey(mark.source,mark.seriesId),mark);
      }
    }
    const result=await index(uid,filter,{shelf,listing:true,known,anchors:marks,cleanup,adult,permit});
    const {items}=result;
    if(cleanup&&!items.length)return storageRows(items,adult,permit);
    const schedules=cleanup?{items:[]}:await seasons.calendar({adult,uid,withTimes:single||!shelf},known);
    const byGroup=new Map(schedules.items.map(r=>[r.groupId,r]));
    for(const item of items){
      const pinnedAt=uid&&cache.get(pinKey(uid,item));
      if(pinnedAt)item.pinnedAt=pinnedAt;
      if(known?.(item.source+'|'+item.seriesId))item.adult=true;
      if(item.source==='hongguo' && !item.recovered){
        const entry=byGroup.get(item.groupId);
        item.upcoming=entry?.upcoming||[];
        if(entry?.next)item.calendarNextAt=entry.next;
        if(entry?.calendarStatus)item.calendarStatus=entry.calendarStatus;
        if(item.facts)item.facts.upcoming=item.upcoming.filter(v=>!v.available&&!v.stale).length;
      }
      const protection=downloads.archiveProtection?.(item.source,item.seriesId);
      if(protection)item.archiveProtection=protection;
    }
    const disk=single||cleanup?null:await diskUsage(downloads.rootDir).catch(()=>null);
    const storage=disk?{free:disk.freeBytes,total:disk.totalBytes}:{};
    // 使用已有订阅状态，不在片库首页发起在线巡检或扫描分集文件。
    const prefs=db.prepare(`SELECT ${subscriptionActiveSQL} AS enabled,next_check,
      CASE WHEN json_valid(state) THEN json_extract(state,'$.availability') END AS availability,
      CASE WHEN json_valid(state) THEN json_extract(state,'$.observation.checkedAt') END AS success,
      CASE WHEN json_valid(options) THEN json_extract(options,'$.fillMissing') END AS fillMissing
      FROM subscriptions WHERE source=? AND vod_id=? AND owner IN (0,?) ORDER BY owner DESC LIMIT 1`);
    for(const item of items){
      if(item.external||item.recovered)continue;
      const pref=prefs.get(item.source,item.seriesId,uid);
      if(pref){
        item.subscribed=true;
        if(!shelf){item.nextCheckAt=pref.enabled?pref.next_check:0;item.lastSuccessAt=pref.success||0;}
        if(typeof pref.availability==='string')item.availability=pref.availability;
        item.autoFill=!!pref.enabled && pref.fillMissing===1;
      }
      if(!shelf&&!cleanup&&canManage&&policy){
        item.policy=policy(uid,item.source,item.seriesId);
        item.autoFill=!!item.policy?.effective?.fillMissing;
        if(item.policy)item.policy.nextCheckAt=item.nextCheckAt||0;
      }
      if(item.sourceReport?.resolved || item.directoryResolved){
        if(item.availability==='partial')item.availability='available';
        delete item.sourceReport;delete item.directoryResolved;
      }else if(item.sourceReport||item.facts?.waiting||item.facts?.retained||item.facts?.reason==='disputed'){
        if(!item.availability||['available','restored','unknown'].includes(item.availability))item.availability='partial';
      }
      if(item.downloadedAt&&(item.active||item.orderWatch||item.orderPending||item.downloadedAt<item.contentUpdatedAt||
        !item.total||item.total!==(shelf?item.ready:item.episodes.filter(ep=>ep.status==='ready').length)||
        item.facts?.waiting||item.facts?.retained||item.gaps||item.sourceReport))delete item.downloadedAt;
      item.triage=seasonStatus(item);
    }
    if(cleanup)return storageRows(items,adult,permit);
    if(shelf)return {shelf:true,items,storage,settings:settings(),canManage};
    const tasks=new Map(result.tasks.map(t=>[t.id,t]));
    let comparisons;
    for(let n=0;n<items.length;n+=4)await Promise.all(items.slice(n,n+4).map(async item=>{
      const t=tasks.get(item.taskId);
      if(!t)return;
      if(single)for(const ep of item.episodes){
        const rec=result.records.get(key(item.source,item.seriesId,ep.id));
        if(ep.status==='ready'&&rec)ep.diskName=path.basename(rec.file);
        if(ep.comparable){
          comparisons??=mediaVersions.comparisonIds(result.tasks);
          if(!comparisons.has(ep.id))delete ep.comparable;
        }
      }
      const art=await findLocalPoster(dataDir,t).catch(()=>null);
      item.localPoster=!!art;
      if(art){
        item.remoteCover=item.cover;
        item.cover='/api/offline/poster/'+t.id+'?v='+(item.posterVersion || (single ? item.updatedAt : Math.floor(art.modified)));
      }
      item.archiveComplete=!!item.archiveComplete&&item.total===item.episodes.length&&item.episodes.every(ep=>ep.status==='ready');
    }));
    return {items,storage,settings:settings(),canManage};
  }
  function schedule(uid,group,fn){
    if(checking.size)throw fail('BUSY','已有检查任务，请稍后再试');
    const id=randomUUID(),job={uid,status:'running',message:'正在检查',done:0,total:0};
    jobs.set(id,job);checking.add(group);
    while(jobs.size>60)jobs.delete(jobs.keys().next().value);
    Promise.resolve().then(()=>fn(job)).then(()=>{
      job.status='done';job.message=job.note||'检查完成';
    },e=>{
      job.status='failed';job.message=e.code==='BAD_INPUT'?e.message:'检查未完成，请确认来源和媒体目录可用';
    }).finally(()=>checking.delete(group));
    return {ok:true,jobId:id};
  }
  function job(uid,id){
    if(jobs.get(id)?.uid!==uid)throw fail('NOT_FOUND','没有该检查任务');
    return jobs.get(id);
  }
  function addExternal(row){
    const digest=v=>createHash('sha256').update(v).digest('hex').slice(0,32);
    const dir=path.dirname(row.file);
    const parent=/^Season \d+$/i.test(path.basename(dir))?path.dirname(dir):dir;
    row.groupId='external-'+digest(key(parent,row.title));
    row.seriesId=digest(key(row.groupId,row.season));
    external.set(digest(row.file),row);
  }
  async function backfill(job,one,archiveOnly=false,valid) {
    const report=job.report={seasons:0,episodes:0,archives:0,posters:0,addedPosters:0,keptPosters:0,generated:0,nfo:0,failed:0,skipped:0,conflicts:0,verified:0,complete:0,problems:[]};
    const tasks=downloads.offlineTasks();
    const groups=new Map();
    for(const t of tasks){
      if(t.source==='archive'||t.mergeOnly||!t.library)continue;
      if(one&&(one.source!==t.source||one.seriesId!==t.seriesId))continue;
      if(valid?.localExclusive&&!valid.localExclusive(t.source,t.seriesId))continue;
      groups.set(ownerKey(t.source,t.seriesId),t);
    }
    job.total=groups.size;
    const queue=[...groups.values()].sort((a,b)=>a.library.season-b.library.season);
    for(const t of queue){
      const issue=reason=>report.problems.push({taskId:t.id,reason});
      try{
        requireFiles(valid,[t]);
        const r=await downloads.buildArchive(t.source,t.seriesId,{archiveOnly,uid:one?job.uid:undefined});
        if(one && r.poster){
          report.poster=r.poster;
          // 已过期的预览不在任务记录中滞留两份大图。
          if(r.poster.state==='review'){
            const timer=setTimeout(()=>{
              report.poster={state:'expired',message:'海报确认已过期，请重新补齐本季档案'};
            },120000);
            timer.unref();
          }
        }
        if(one && r.fields)report.fields=r.fields;
        if(r.addedPoster)report.addedPosters++;
        else if(r.refs.seasonPoster&&r.poster?.state!=='updated')report.keptPosters++;
        report.seasons++;report.archives++;
        report.episodes+=r.count;
        if(r.verified)report.verified++;
        if(r.complete)report.complete++;
        if(r.refs.seasonPoster)report.posters++;
        if(r.refs.tvshowNfo&&(r.refs.seasonNfo||t.dir===t.library.seriesDir))report.nfo++;
        if(r.generated)report.generated++;
        if(r.missing.length){
          const labels={seasonNfo:'分季 NFO',tvshowNfo:'整剧 NFO',seriesPoster:'整剧海报',seasonPoster:'分季海报',fanart:'背景图',archive:'分季档案'};
          issue(r.missing.map(k=>labels[k]||k).join('、')+' 缺失或未通过核验，已保留现有文件');
        }
      }catch(error){
        if(error.code==='EPISODE_CONFLICT'){
          report.conflicts++;
          issue('分集目录有变化，请先核对集号');
        }else{
          if(error.code==='BUSY')report.skipped++;else report.failed++;
          issue(error.code==='BUSY'?'目录忙或已有修改':'无法写入本季档案');
        }
      }
      job.done++;
    }
    job.note='处理 '+job.done+' 季，生成 '+report.archives+' 份档案'+(report.problems.length?'，'+report.problems.length+' 季需核对':'');
  }
  async function rebuild(job) {
    const {report,archiveDirs}=await downloads.rebuildLibrary();
    // 避免原有临时扫描索引与已恢复分季重复出现。
    for(const [ref,e] of external)if(archiveDirs.has(path.dirname(e.file)))external.delete(ref);
    store('external',[...external.values()]);
    job.report=report;
    job.done=job.total=report.seasons;
    job.note='找回 '+report.seasons+' 季、'+report.episodes+' 集，已有或冲突项 '+report.conflicts;
  }
  async function scan(job,valid){
    const known=new Set(),privateFiles=new Set();
    for(const task of downloads.offlineTasks()){
      const hidden=valid?.localPermit&&!valid.localPermit(task.source,task.seriesId);
      for(const e of [...task.episodes,task.merged]){
        for(const name of [e?.file,e?.retainedFile])if(validName(name)){
          const file=path.join(task.dir,name);
          known.add(file);
          if(hidden)privateFiles.add(file);
        }
      }
    }
    const root=downloads.rootDir;
    const data=await scanOffline(root,{known,duplicates:true,include:file=>!privateFiles.has(file)});
    if(root!==downloads.rootDir)bad('目录已更改，请重新扫描');
    external.clear();
    for(const row of data.external)addExternal(row);
    store('external',data.external);
    job.report={duplicatesBytes:data.duplicateBytes,tempBytes:data.temporaryBytes,count:external.size,unrecognized:data.unrecognized};
    job.done=job.total=data.videoCount;
  }
  async function refreshCatalog(s,id,merge=false){
    const detail=await catalog.detail(s,id,{subscriptionMerge:merge});
    if(detail.source!==s||String(detail.id)!==id||!detail.episodes?.length)bad('片源未提供可核验的分集');
    const numbers=episodeNumbers(detail);
    const episodes=detail.episodes.map((e,i)=>({id:String(e.id??''),name:e.name,index:i,number:numbers[i]}));
    if(episodes.some(e=>!e.id)||new Set(episodes.map(e=>e.id)).size!==episodes.length)bad('分集 ID 缺失或重复');
    const total=Number(detail.totalEpisodes)||episodes.length;
    const gaps=detail.gapRanges?.length?gapNumbers({gapRanges:detail.gapRanges,total}):[];
    if(gaps===null)bad('来源分集范围异常，已保留原记录');
    if(detail.gapLabel&&!detail.gapRanges?.length&&!detail.countDisputed&&!detail.provisional){
      const known=new Set(numbers);
      // 只枚举有明确缺口的来源，不限制一季实际可下载的分集数。
      if(total-episodes.length<=10000)for(let n=1;n<=total;n++)if(!known.has(n))gaps.push(n);
    }
    if(downloads.orderStatus?.(detail))bad('分集顺序已变化，请先核对顺序');
    if(detail.provisional || detail.directoryPending)return detail;
    store(key('catalog',s,id),{episodes,gaps,total,finished:!!detail.finished,checkedAt:Date.now(),
      gapLabel:detail.gapLabel||'',completeDirectory:!detail.numberConflict&&!detail.countDisputed&&
        !detail.gapLabel&&!gaps.length&&total===episodes.length});
    return detail;
  }
  async function check(job,item,records,options,automatic=false){
    const {source:s,seriesId:id}=item;
    let offline=false,errors=0;
    try {await refreshCatalog(s,id);} catch {offline=true;}
    const candidates=item.episodes.filter(ep=>records.has(key(s,id,ep.id)));
    job.total=candidates.length;
    const quality=options.quality===true&&s==='hongguo';
    for(const ep of candidates){
      const rec=records.get(key(s,id,ep.id)),k=scanKey(s,id,ep.id);
      try{
        let report=cache.get(k);
        if(report?.stamp!==rec.stamp||options.deep===true||!report?.ok){
          const result=await inspectMedia(dataDir,rec.file,{deep:options.deep===true});
          report={...result,stamp:rec.stamp};
          store(k,report);
        }
        if(quality&&report.ok){
          // 只在用户主动检查有来源记录的新文件时比较同档版本，旧文件与定时维护沿用原检查。
          const compare=!automatic&&rec.owned&&provider.downloadQuality&&matchesSource(report,rec.sourceVideo);
          report={...report,better:false,tier:null};
          if(!automatic)delete report.variants;
          store(k,report);
          const q=compare?await provider.downloadQuality(ep.id,{current:rec.sourceVideo}):await provider.quality(ep.id);
          const tier=offerTier(report,q);
          const variants=compare?comparableVariants(report,rec.sourceVideo,q):[];
          store(k,{...report,better:!!tier,tier,...(variants.length&&{variants})});
          await new Promise(resolve=>setTimeout(resolve,300));
        }
      }catch{errors++;}
      job.done++;
    }
    job.note=['本地检查完成',offline?'来源不可用，未更新在线集数':'',errors?errors+' 集未能验证':'',
      options.quality&&!quality?'该来源未提供可靠的画质列表':''].filter(Boolean).join(' · ');
  }
  function options(body,prev){
    const o={...prev};
    for(const field of ['autoClean','autoUpgrade','lowSpaceWarning']){
      if(field in body){
        if(typeof body[field]!=='boolean')bad('开关参数错误');
        o[field]=body[field];
      }
    }
    for(const [field,min,max] of [['minFreeGB',0,100000],['keepDays',1,36500]]){
      if(field in body){
        if(!Number.isInteger(body[field])||body[field]<min||body[field]>max)bad('请核对空间和保留天数');
        o[field]=body[field];
      }
    }
    return o;
  }
  function selection(item,ids){
    if(!Array.isArray(ids)||!ids.length||ids.some(id=>typeof id!=='string'))bad('请先选择分集');
    const wanted=new Set(ids),eps=item.episodes.filter(ep=>wanted.has(ep.id));
    if(eps.length!==ids.length)bad('分集已变化，请刷新');
    return eps;
  }
  // 同一路径也可能被多个下载任务引用，nlink 无法发现这种共享。只检查任务记录，不扫描其他季的磁盘。
  function requireUniqueFiles(removals){
    const remaining=new Set(removals.map(r=>r.file));
    if(remaining.size!==removals.length)bad('不能清理共享文件');
    const selected=new Map(removals.map(r=>[r.file,r]));
    const dirs=new Set(removals.map(r=>path.dirname(r.file)));
    for(const t of downloads.shelfTasks()){
      if(!t.dir||!dirs.has(path.resolve(t.dir)))continue;
      for(const e of [...t.episodes,t.merged]){
        if(!e||e.status!=='done')continue;
        const file=e.superseded?e.retainedFile:e.file;
        if(!validName(file))continue;
        const target=path.join(t.dir,file);
        const row=selected.get(target);
        if(!row)continue;
        // 早期版本补回后，原任务可能仍保留同名记录。只忽略同一季同一集、明确与现文件不符的旧记录。
        if(!row.covered&&!e.superseded&&t.source===row.s&&t.seriesId===row.id&&e.epId===row.ep&&
          t.id!==row.task&&(e.bytes>0&&e.bytes!==row.bytes||Number.isFinite(e.modified)&&e.modified!==row.modified))continue;
        if(t.id!==row.task||!remaining.delete(target))bad('文件仍被其他任务引用，未执行清理');
      }
    }
    if(remaining.size)bad('文件记录已变化，请重新预览');
  }
  function requireFiles(valid,groups){
    if(valid?.(false)===false||valid?.permit&&groups.some(g=>!valid.permit(g.source)))
      throw fail('PROTECTED','文件管理或平台权限已变化，请重新核对');
    if(valid?.localExclusive&&groups.some(g=>!valid.localExclusive(g.source,g.seriesId)))
      throw fail('PROTECTED','片单归属已变化或视频已共用，请重新核对');
  }
  function validSelection(g,watchedOnly,batch,removeFiles){
    if(!g||typeof g.source!=='string'||typeof g.seriesId!=='string')return false;
    // 仅明确选择整季的请求可由服务端生成分集清单。普通请求缺少 ids 时不能默认全选。
    if(batch)return !!g.source&&!!g.seriesId&&g.includeMerged===true&&!watchedOnly&&
      !('ids' in g)&&!('mergedOriginals' in g)&&typeof g.groupId==='string'&&!!g.groupId&&
      Number.isSafeInteger(g.season)&&Number.isFinite(g.updatedAt)&&Number.isSafeInteger(g.ready)&&
      g.ready>=0&&typeof g.merged==='boolean'&&(g.ready>0||g.merged||removeFiles);
    return Array.isArray(g.ids)&&(!('mergedOriginals' in g)||typeof g.mergedOriginals==='boolean')&&
      (!('includeMerged' in g)||typeof g.includeMerged==='boolean')&&
      !(g.mergedOriginals&&(g.includeMerged||watchedOnly))&&!(g.includeMerged&&watchedOnly);
  }
  async function seasonAssets(tasks){
    if(!tasks.length||tasks.some(t=>t.recovered||t.mergeOnly&&t.merged?.status!=='done'||
       t.partialOrderHandoff||recycle.unresolved(t)))bad('本季仍有待核或回收中的内容');
    const primary=tasks.find(t=>!t.mergeOnly);
    if(!primary)bad('无法确认本季归属');
    const {source,seriesId}=primary;
    if(recycle.hasEntries(source,seriesId))bad('本季仍有回收记录，请先恢复或清空对应记录');
    if(downloads.archiveProtection?.(source,seriesId)||downloads.hasPendingOrder?.(source,seriesId)||
       tasks.some(t=>t.episodes.some(e=>e.provisional&&e.status==='done'&&!e.superseded&&e.file)))
      bad('本季档案或分集顺序待确认，未清理任何文件');
    const assets=await inspectSeasonFiles({root:dataDir,tasks,allTasks:downloads.shelfTasks()});
    return {...assets,task:primary.id,groupId:primary.library.groupId,season:primary.library.season};
  }
  async function plan(uid,groups,watchedOnly,valid,batch,removeFiles=false){
    if(!Array.isArray(groups)||!groups.length)bad('请先选择要清理的分集');
    if(!groups.every(g=>validSelection(g,watchedOnly,batch,removeFiles)&&(!removeFiles||g.includeMerged===true&&!watchedOnly)))bad('清理范围无效');
    requireFiles(valid,groups);
    const wanted=new Set(groups.map(g=>ownerKey(g.source,g.seriesId)));
    if(wanted.size!==groups.length)bad('同一季不可重复提交');
    const {items,records,tasks,proofs}=await index(uid,wanted,{checkRating:!!batch,known:batch?.known});
    const removals=[],verified=[],assets=[],extra=[];
    for(const group of groups){
      const {source:s,seriesId:id,includeMerged,mergedOriginals}=group;
      const item=items.find(v=>v.source===s&&v.seriesId===id);
      if(!item||item.recovered||item.external||item.keep||item.active||checking.size)bad('已保护、正在处理或无法确认的剧集不能删除');
      let ids=group.ids;
      if(batch){
        const ready=item.episodes.filter(e=>e.status==='ready');
        if(downloads.archiveProtection?.(s,id)||!batch.adult&&(item.adult||isMature(item)||batch.known?.(s+'|'+id))||
          item.groupId!==group.groupId||item.season!==group.season||item.updatedAt!==group.updatedAt||
          ready.length!==group.ready||!!item.merged!==group.merged)bad('所选季的归属、保护或文件状态已变化，请刷新列表后重新选择');
        ids=ready.map(e=>e.id);
        verified.push({source:s,seriesId:id,numbers:ready.map(e=>e.number),merged:!!item.merged});
      }
      // 只有整季明确选择的清单才包含合并文件。单集和已看清理不会顺带删除长视频。
      if(includeMerged){
        if(item.episodes.some(e=>e.status==='damaged')||item.episodes.filter(e=>e.status==='ready').length!==ids.length)
          bad('请核对本季分集完整性后重新预览');
        if(!ids.length&&!item.merged&&(!removeFiles||!item.episodes.some(e=>e.status==='cleaned')))
          bad('本季已没有可删除的视频');
      }
      if(mergedOriginals&&(!item.originalsVerified||ids.length!==item.episodes.length||
        ids.some((ep,n)=>ep!==item.episodes[n].id)))bad('无法确认合并视频与原片一一对应，停止清理');
      const proof=mergedOriginals&&proofs.get(ownerKey(s,id));
      const episodes=includeMerged&&!ids.length?[]:selection(item,ids);
      for(const ep of episodes){
        const rec=records.get(key(s,id,ep.id));
        if(rec?.shared)bad('分集存在其他硬链接，请先核对，未执行清理');
        if(ep.status!=='ready'||!rec?.owned||watchedOnly&&!ep.cleanable)bad('文件状态或观看记录已改变，请重新核对');
        removals.push({...rec,s,id,ep:ep.id,bytes:ep.bytes,
          ...(proof&&{movie:proof.owner,movieVersion:proof.version,movieFile:proof.file})});
      }
      if(!includeMerged)continue;
      const seasonTasks=tasks.filter(t=>t.source===s&&t.seriesId===id);
      if(removeFiles){
        const result=await seasonAssets(seasonTasks);
        if(!ids.length&&!item.merged&&!result.files.length&&!result.folders.length)
          bad(result.preserved?'仅有未认领或受保护的资料，已保留':'本季没有可删除的资料');
        assets.push(result);
        for(const row of result.files)extra.push({task:result.task,file:row.file,bytes:row.bytes});
      }
      // 合并任务的临时分集信息不会持久保留，必须另有原始分集记录供清理后查看、恢复。
      const known=new Set(seasonTasks.filter(t=>!t.mergeOnly&&!t.recovered)
        .flatMap(t=>t.episodes.filter(e=>!e.superseded).map(e=>e.epId)));
      for(const t of seasonTasks){
        if(t.merged?.status!=='done')continue;
        const movie=t.merged, stat=await statOf(t.dir,movie.file);
        const covered=movie.episodeIds??t.episodes.filter(e=>e.status==='done').map(e=>e.epId);
        if(stat&&stat.nlink!==1)bad('合并文件存在其他硬链接，请先核对，未执行清理');
        if(!stat||!stat.size||movie.modified==null||!matchesFile(stat,movie)||
          !Array.isArray(covered)||!covered.length||covered.some(ep=>!known.has(ep)))
          bad('合并文件已变化或存在其他引用，请先核对');
        removals.push({s,id,task:t.id,file:path.join(t.dir,movie.file),stamp:stamp(stat),bytes:stat.size,covered});
      }
    }
    requireUniqueFiles(removals);
    const token=randomUUID();
    while(plans.size>30)plans.delete(plans.keys().next().value);
    const bin=await recycle.previewMove(removals,extra);
    const seasonFiles=removeFiles?{count:extra.length,bytes:sum(extra),preserved:assets.reduce((n,a)=>n+a.preserved,0),
      folders:assets.reduce((n,a)=>n+a.folders.length,0)}:null;
    requireFiles(valid,groups);
    plans.set(token,{uid,groups,watchedOnly,removals,bin,batch,verified,assets,removeFiles,expires:Date.now()+120000});
    return {ok:true,token,bytes:sum(removals),...(seasonFiles&&{seasonFiles}),...(bin&&{recycle:bin}),...(batch&&{seasons:verified}),
      count:removals.length,mergedCount:removals.filter(r=>r.covered).length};
  }
  async function confirm(uid,token,automatic=false,valid){
    const p=plans.get(token);
    if(!p||p.uid!==uid||p.expires<Date.now())bad('清理预览已过期，请重新确认');
    plans.delete(token);
    const fresh=await plan(uid,p.groups,p.watchedOnly,valid,p.batch,p.removeFiles);
    const current=plans.get(fresh.token);plans.delete(fresh.token);
    if(key(p.assets)!==key(current.assets)||key(p.removals)!==key(current.removals)||key(p.bin)!==key(current.bin)||
      p.batch&&key(p.verified)!==key(current.verified))bad('预览后文件已变化，未执行清理');
    if(p.bin){
      // 回收前的检查点、逐文件校验均可异步耗时，移动前重新核实独占权。
      const currentAccess=valid?.localExclusive?()=>{requireFiles(valid,p.groups);return true;}:valid;
      return recycle.reserve(p.bin,{uid,valid:currentAccess},commit);
    }
    return commit();
    async function commit(move){
    let removed=0,folders=0;
    try{
    for(const [pos,{source:s,seriesId:id}] of p.groups.entries()){
      await downloads.withOfflineLock(s,id,async lock=>{
        const {tasks,save,clearMerged}=lock,batch=[];
        const assets=p.assets[pos];
        const rows=p.removals.filter(v=>v.s===s&&v.id===id);
        const emptyDirOnly=assets&&!assets.files.length&&!rows.length;
        function guard(){
          requireFiles(valid,[{source:s,seriesId:id}]);
          if(protectedSeason(s,id)||checking.size||downloads.hasPendingOrder?.(s,id)||
              assets&&(recycle.hasEntries(s,id)||!move&&!emptyDirOnly&&tasks.some(t=>recycle.blocked(t))))bad('本季状态或回收策略已变化，请重新核对');
        }
        if(assets){
          guard();
          if(key(await seasonAssets(tasks))!==key(assets))bad('本季资料已变动，请重新预览');
        }
        for(const row of rows){
          const owner=tasks.find(t=>t.id===row.task);
          const ep=row.covered?owner?.merged:owner?.episodes.find(e=>e.epId===row.ep&&!e.superseded);
          if(ep?.status!=='done'||!validName(ep.file)||path.join(owner.dir,ep.file)!==row.file||protectedSeason(s,id)||checking.size)bad('文件已变动，停止清理');
          await checkPath(dataDir,owner.dir);
          const st=await statOf(owner.dir,ep.file);
          if(!st||stamp(st)!==row.stamp||!matchesFile(st,ep)||st.nlink!==1||protectedSeason(s,id))bad('文件已更改或存在其他引用，停止清理');
          if(row.movie){
            const movie=tasks.find(t=>t.id===row.movie);
            if(!movie||movie.merged?.status!=='done'||!validName(movie.merged.file)||
              path.join(movie.dir,movie.merged.file)!==row.movieFile)bad('合并视频记录已变化，停止清理');
            await checkPath(dataDir,movie.dir);
            const kept=await statOf(movie.dir,movie.merged.file);
            if(!kept||kept.nlink!==1||identity(kept)!==row.movieVersion||identity(st)!==row.identity||
              protectedSeason(s,id)||checking.size||downloads.hasPendingOrder?.(s,id))
              bad('合并视频或原片已变化，停止清理');
          }
          if(p.watchedOnly){
            const users=viewingScope()(s);
            const cfg=settings(s,id);
            if(automatic&&!cfg.autoClean)bad('自动清理已关闭');
            const rows=db.prepare('SELECT user_id,seen,at FROM offline_seen WHERE k=?').all(key(s,id,row.ep));
            const until=automatic?Date.now()-cfg.keepDays*86400000:Date.now();
            if(!users||!users.every(uid=>rows.some(r=>r.user_id===uid&&r.seen===1&&r.at<=until)))bad('观看状态已变更');
          }
          requireFiles(valid,[{source:s,seriesId:id}]);
          if(move){batch.push({owner,ep,row});continue;}
          if(recycle.blocked(owner))bad('回收策略已变化，请重新预览');
          // 合并后可能已经移除分集。排除其覆盖的每个分集，保留之前的主动清理记录。
          const exclusions=(row.covered||[row.ep]).filter(ep=>!excluded(s,id,ep));
          const intent=key('clean-intent',randomUUID()),at=Date.now();
          store(intent,{source:s,seriesId:id,task:owner.id,file:ep.file,version:identity(st),exclusions,at});
          try {
            for(const e of exclusions)store(key('clean',s,id,e),at);
            await fs.unlink(row.file);
            const folder=await fs.open(owner.dir,fs.constants.O_RDONLY|fs.constants.O_DIRECTORY|fs.constants.O_NOFOLLOW);
            try {await folder.sync();} finally {await folder.close();}
          }catch(e){
            // 系统可能在删除已完成后才返回错误。仅当原文件确实仍在时撤销排除。
            const remaining=await statOf(owner.dir,ep.file).catch(()=>null);
            if(remaining && identity(remaining)===identity(st)){
              for(const v of exclusions)if(cleanStamp(s,id,v)===at)store(key('clean',s,id,v),null);
              store(intent,null);
            }
            throw e;
          }
          store(intent,null);
          removed++;
          if(row.covered)clearMerged(owner);
        }
        if(move&&!emptyDirOnly){removed+=await move(batch,lock,assets);return;}
        if(assets){
          // 仅在完整季的所有视频均按清单清理后移除资料。保留稳定 ID、禁补标记和历史。
          for(const t of tasks)for(const ep of t.episodes){
            if(ep.status==='done'&&ep.file&&!ep.superseded&&!ep.inMerged&&excluded(s,id,ep.epId)&&
                rows.some(row=>row.task===t.id&&row.ep===ep.epId))ep.file='';
          }
          folders+=await finishSeasonRemoval(dataDir,assets,lock,guard);
          return;
        }
        if(tasks[0]&&downloads.syncArchive)await downloads.syncArchive(tasks[0]);
        await save();
      },p.removeFiles?{editScope:'season'}:undefined);
    }
    }catch(e){
      if(removed)bad('已清理 '+removed+' 个视频，其余未处理，请刷新后重新核对');
      throw e;
    }
    if(p.removeFiles){
      const info={...fresh.seasonFiles,folders:move?0:folders};
      return {ok:true,count:removed,mergedCount:fresh.mergedCount,seasonFiles:info,...(move&&{released:0}),
        message:(move?'已移入同卷回收区':'已清理')+' '+removed+' 个视频、'+info.count+' 份本季资料'+
          (info.preserved?'，另保留 '+info.preserved+' 项受保护内容':'')+'。已删除的分集不会自动补回'};
    }
    if(move)return {ok:true,count:removed,mergedCount:fresh.mergedCount,released:0,message:'已移入同卷回收区，未释放磁盘空间。自动补集会跳过这些分集'};
    return {ok:true,count:removed,mergedCount:fresh.mergedCount,message:'已清理 '+removed+' 个视频，自动补集将跳过这些分集'};
  }
  } // confirm
  // 仅匹配同一用户、来源、剧目、分集、时长和停留位置。短期回执让其他浏览器
  // 也能移除相同的旧缓存，不保存剧名、分集名或明文 ID。
  function receipt(uid, e){
    return createHash('sha256').update(key(uid,e.source,e.seriesId,e.id,e.pos,e.dur)).digest('hex');
  }
  function clearTrial(uid,b){
    if(typeof b.id!=='string'||!b.id||!Number.isSafeInteger(b.at)||!Number.isFinite(b.pos)||
       b.pos<=0||b.pos>10||!Number.isFinite(b.dur)||b.dur<=0)bad('请核对试播记录');
    db.exec('BEGIN IMMEDIATE');
    try{
      const {changes}=db.prepare('DELETE FROM offline_seen WHERE user_id=? AND k=? AND at=? AND pos=? AND dur=? AND seen=0')
        .run(uid,key(b.source,b.seriesId,b.id),b.at,b.pos,b.dur);
      if(changes){
        db.prepare('INSERT OR REPLACE INTO offline_trial_receipt VALUES (?,?,?)')
          .run(receipt(uid,b),b.at,Date.now()+30*86400000);
      }
      db.exec('COMMIT');
      return {ok:true,removed:changes};
    }catch(err){db.exec('ROLLBACK');throw err;}
  }
  function removedTrials(uid,rows){
    if(!Array.isArray(rows)||rows.length>100)bad('请核对试播记录数量');
    const match=db.prepare('SELECT at FROM offline_trial_receipt WHERE ref=? AND expires>?');
    const indexes=[];
    rows.forEach((e,i)=>{
      if(!e||!Number.isFinite(e.at))return;
      const stamp=match.get(receipt(uid,e),Date.now());
      // 浏览器与服务端对同一次暂停独立打点，只接受相近的旧时间戳。
      if(stamp&&Math.abs(stamp.at-e.at)<=5000)indexes.push(i);
    });
    return {ok:true,indexes};
  }
  async function action(uid,op,b={},knownMature,progressGuard,fileGuard){
    if(!canManage)throw fail('PROTECTED','需配置站点访问口令');
    if(!b||typeof b!=='object'||Array.isArray(b))bad('无效请求');
    await downloads.ready;
    const {source:s,seriesId:id}=b,k=ownerKey(s,id);
    const ok=message=>({ok:true,message});
    if(['versionlist','versionpreview','versionapply','versionpolicy','versioncheck','versionstatus','versioncancel','versionfetch'].includes(op))
      return mediaVersions.action(uid,op,b,fileGuard,knownMature);
    if(['episodenfopreview','episodenfoapply','episodenfopolicy'].includes(op))
      return episodeNfo.action(uid,op,b,fileGuard,knownMature);
    if(op==='episodenforetry')
      return nfoMaintenance.retry(b,fileGuard,knownMature,fn=>schedule(uid,'episode-nfo',fn));
    if(op==='settings'&&!s&&!id){store('settings',options(b,settings()));return ok('已保存全局设置');}
    if(op==='checkseason')return seasons.check(b,knownMature);
    if(op==='audit'){
      // 复用受管来源的可见性，绝不接收客户端提交的路径、季号或核验结论。
      const {items}=await index(uid,null,{shelf:true,listing:true,known:knownMature});
      const targets=items.filter(t=>(!fileGuard?.localPermit||fileGuard.localPermit(t.source,t.seriesId))&&
        (t.ready||t.merged||t.facts?.onDisk||t.external)&&
        (b.adult===true||(!t.adult&&!isMature(t)&&!knownMature?.(t.source+'|'+t.seriesId))));
      if(uid&&!db.prepare('SELECT 1 FROM users WHERE id=?').get(uid))throw fail('UNAUTHORIZED','账号已失效');
      return audit.run(uid,b.command,targets.map(({source,seriesId,groupId,season,external,recovered,orderPending,orderWatch,active})=>
        ({source,seriesId,groupId,season,external,recovered,orderPending,orderWatch,active})));
    }
    if(op==='removedtrials')return removedTrials(uid,b.rows);
    if(op==='backfill')return schedule(uid,'backfill',j=>backfill(j,null,false,fileGuard));
    if(op==='rebuild')return schedule(uid,'rebuild',rebuild);
    if(op==='scan')return schedule(uid,'scan',j=>scan(j,fileGuard));
    if(op==='preview'){
      if(b.wholeSeasons===true&&(b.watchedOnly!==false||typeof b.adult!=='boolean'))bad('清理范围无效');
      if(('removeSeasonFiles' in b&&typeof b.removeSeasonFiles!=='boolean')||
         (b.removeSeasonFiles&&b.watchedOnly!==false))bad('整季资料清理范围无效');
      return plan(uid,b.groups,b.watchedOnly===true,fileGuard,b.wholeSeasons===true&&{adult:b.adult,known:knownMature},b.removeSeasonFiles===true);
    }
    if(op==='confirm')return confirm(uid,b.token,false,fileGuard);
    if(typeof s!=='string'||!s||typeof id!=='string'||!id)bad('请指定来源和剧目');
    if(op==='cleartrial')return clearTrial(uid,b);
    if(op==='postercheck'){
      // 单季只读核验不需要枚举整季的每一个分集文件，也不启动补档。
      const check=()=>{
        if(fileGuard&&(!fileGuard(false)||fileGuard.permit&&!fileGuard.permit(s)||fileGuard.localPermit&&!fileGuard.localPermit(s,id)))
          throw fail('PROTECTED','当前账号无法核对本季海报');
      };
      check();
      return downloads.checkPoster(s,id,check);
    }
    if(op==='progress'){
      if(typeof b.id!=='string'||!b.id||b.id.length>2048||!Number.isFinite(b.pos)||!Number.isFinite(b.dur)||b.dur<=0||b.pos<0)bad('观看位置无效');
      const elapsed=b.watchedMs??b.pos*1000;
      if(!Number.isFinite(elapsed)||elapsed<=10000)return {ok:true,ignored:true};
      const seen=b.ended===true||b.pos>=b.dur*.95;
      const write=()=>{
        mark.run(uid,key(s,id,b.id),+seen,Date.now(),Math.min(b.pos,b.dur),b.dur);
        return ok('');
      };
      return progressGuard?progressGuard(write):write();
    }
    // 书架已按可见范围给出要保留的季。先验权限，再只查这些季，避免重新遍历整库。
    const scopedProtection=op==='protect'&&b.whole&&b.targets!==undefined;
    if(scopedProtection){
      if(!Array.isArray(b.targets)||!b.targets.length||!b.targets.every(t=>
        typeof t?.source==='string'&&typeof t.seriesId==='string'))bad('请重新核对保护范围');
      requireFiles(fileGuard,b.targets);
    }
    const wanted=scopedProtection?new Set([k,...b.targets.map(t=>ownerKey(t.source,t.seriesId))]):
      s==='external'?null:new Set([k]);
    const {items,records}=await index(uid,wanted);
    const item=items.find(t=>t.source===s&&t.seriesId===id);
    if(!item)bad('该季尚未入库');
    if(op==='seen'){
      if(typeof b.seen!=='boolean')bad('请指定观看状态');
      for(const e of selection(item,b.ids))mark.run(uid,key(s,id,e.id),+b.seen,Date.now(),0,0);
      return ok('观看状态已更新');
    }
    if(op==='skip'){
      if(![b.skipStart,b.skipEnd].every(n=>Number.isInteger(n)&&n>=0&&n<3600))bad('跳过时长无效');
      store(key('skip',uid,s,id),{skipStart:b.skipStart,skipEnd:b.skipEnd});return ok('已保存跳过设置');
    }
    if(item.external||item.recovered&&op!=='merge')bad('恢复的视频仅供本地播放和合并');
    if(op==='archive')return schedule(uid,k,j=>backfill(j,item,b.archiveOnly===true,fileGuard));
    if(op==='posterpreview')return downloads.buildArchive(s,id,{uid,posterOnly:true});
    if(['fieldeditor','posterapply','fieldsapply','posterfill'].includes(op)){
      function authority(){
        if(fileGuard&&!fileGuard(false))throw fail('PROTECTED','文件管理权限已变化，请重新登录');
        if(op==='posterfill')requireFiles(fileGuard,[item]);
      }
      async function preflight(){
        authority();
        const r=await checkpoint?.();
        if(r?.pending)throw fail('PROTECTED','备份检查点尚未完成，请稍后再试');
        authority();
      }
      authority();
      if(op==='fieldeditor')return downloads.editFields(uid,s,id,b,preflight,authority);
      if(op==='posterfill')return downloads.fillPoster(s,id,b.proof,preflight,authority);
      if(op==='posterapply')return downloads.applyPoster(uid,s,id,b.token,preflight,authority);
      return downloads.applyFields(uid,s,id,b.token,b.selected,preflight,authority);
    }
    if(op==='fillpublication'){
      if(s!=='hongguo'||item.active||item.orderPending||checking.size)bad('只可核对空闲且目录无待处理事项的红果分季');
      return downloads.fillPublication(id,b.archiveDigest);
    }
    if(op==='settings'){
      store(key('settings',s,id),b.inherit===true?null:options(b,settings(s,id)));
      return ok('本季设置已保存');
    }
    if(op==='protect'){
      if(typeof b.keep!=='boolean')bad('请指定保护状态');
      // 同一系列允许手动跨平台并季。只处理本次明确列出的季，保留原始组号和隐藏季的状态。
      let related=b.whole?(scopedProtection?items:(await index(uid)).items)
        .filter(t=>!t.external&&!t.recovered&&t.groupId===item.groupId):[item];
      if(scopedProtection){
        const targets=b.targets;
        if(targets.length>related.length)bad('请重新核对保护范围');
        const available=new Map(related.map(t=>[ownerKey(t.source,t.seriesId),t]));
        if(!available.has(k))bad('请重新核对当前季');
        related=targets.map(target=>{
          const id=ownerKey(target?.source,target?.seriesId),season=available.get(id);
          if(!season||target.season!==season.season||target.groupId!==season.groupId)bad('分季信息已变化，请刷新后重试');
          available.delete(id);
          return season;
        });
        if(available.has(k))bad('请确认当前季的保护状态');
      }else if(b.whole&&fileGuard?.permit)bad('请刷新后重新确认整剧保护范围');
      requireFiles(fileGuard,related);
      for(const t of related)store(key('keep',t.source,t.seriesId),b.keep||null);
      return ok(b.keep?'已设置保留':'已取消保留');
    }
    if(op==='check')return schedule(uid,k,j=>check(j,item,records,b));
    if(op==='metadata'){
      const r=await downloads.refreshMetadata(item.taskId);
      return ok('更新 '+r.updated+' 个文件'+(r.missing?.length?'，仍缺 '+r.missing.join('、'):'')+
        (r.pendingFields?'，另有 '+r.pendingFields+' 项已有资料需在「补齐本季档案」中确认':''));
    }
    if(item.active||checking.has(k))bad('本季任务仍在运行');
    if(op==='detach'){
      // 清理视频并不删除历史或该季档案。只更新该季的归属，绝不调用移动/删除文件的整理流程。
      if(!fileGuard?.(true))throw fail('PROTECTED','仅主管理员可取消本季关联');
      requireFiles(fileGuard,[item]);
      if(!b.groupId||b.groupId!==item.groupId||b.season!==item.season||b.taskId!==item.taskId)
        bad('本季归属已变化，请重新核对');
      if(item.merged||item.bytes||!item.episodes.some(ep=>ep.status==='cleaned'))
        bad('仅支持取消已明确清理全部视频的分季关联');
      return downloads.withOfflineLock(s,id,async ({tasks,save})=>{
        const current=tasks.find(t=>t.id===b.taskId);
        const next=detachedGroup(s,id,b.groupId);
        const all=downloads.shelfTasks();
        if(!current||recycle.hasEntries(s,id)||tasks.some(t=>!t.library||t.library.detachedFrom||t.library.groupId!==b.groupId||
          t.library.season!==b.season||t.dir!==current.dir||t.dir!==seasonDir(t.library)||t.recovered||
          t.partialOrderHandoff||t.mergeOnly||t.merged?.file||recycle.unresolved(t)||t.merged?.status==='done'||
          t.episodes.some(ep=>ep.file||ep.inMerged||ep.status==='done'&&!excluded(s,id,ep.epId)))||
          !tasks.some(t=>t.episodes.some(ep=>ep.status==='done'&&excluded(s,id,ep.epId)))||
          !all.some(t=>t.library?.groupId===b.groupId&&t.library.season!==b.season&&!t.recovered&&
            (!fileGuard.localPermit||fileGuard.localPermit(t.source,t.seriesId)))||
          all.some(t=>t.library?.groupId===next))
          bad('本季归属已变化或仍有文件，未取消关联');
        if(protectedSeason(s,id)||checking.size||downloads.hasPendingOrder?.(s,id))
          bad('本季受保护或正在核对，请稍后重试');
        if(db.prepare('SELECT 1 FROM subscriptions WHERE source=? AND vod_id=? LIMIT 1').get(s,id))
          bad('请先取消本季订阅');
        if(!fileGuard(true))throw fail('PROTECTED','管理员权限已变化');
        requireFiles(fileGuard,[item]);
        const previous=tasks.map(t=>t.library);
        const rollback=()=>tasks.forEach((t,i)=>{t.library=previous[i];});
        for(const t of tasks)t.library={...t.library,groupId:next,detachedFrom:b.groupId};
        try{await save(rollback);}catch(error){if(!error.indexUncertain)rollback();throw error;}
        return ok('已取消本季关联，保留原资料和清理记录');
      },{skipClean:true});
    }
    if(op==='merge'){
      const local=await downloads.localMerge(s,id);
      if(item.recovered&&!local)bad('无法确认本季完整性，已保留分集');
      const detail=local||await refreshCatalog(s,id,true);
      const run=async job=>{
        job.total=1;
        await downloads.mergeSeries(s,id,detail,{keepEpisodes:true});
        job.done=1;
        job.note='已完成合并，保留原分集';
      };
      if(b.background===true)return schedule(uid,k,run);
      await run({});
      return ok('已完成合并，保留原分集');
    }
    if(op==='redownload'||op==='restore'){
      if(b.groupId!==undefined&&item.groupId!==b.groupId)bad('分季归属已变化，请重新选择');
      const eps=selection(item,b.ids);
      const eligible=op==='restore'?['cleaned']:['cleaned','missing','damaged','canceled'];
      if(!eps.every(e=>eligible.includes(e.status)))bad('请选择已清理、缺失、损坏或已取消的分集');
      // 只给这次明确选中的清理记录放行。排除标记保留到新文件校验、发布成功为止。
      const restore=new Map(eps.filter(e=>e.status==='cleaned').map(e=>[e.id,cleanStamp(s,id,e.id)]));
      const expected=new Map(eps.map(e=>[e.id,e.status]));
      await downloads.replaceEpisodes({source:s,id,episodeIds:b.ids,mode:'repair',async review(){
        const fresh=(await index(uid,new Set([k]))).items[0];
        if(!fresh||fresh.active||fresh.recovered||checking.has(k)||fresh.groupId!==item.groupId||
          selection(fresh,b.ids).some(e=>e.status!==expected.get(e.id)||cleanStamp(s,id,e.id)!==restore.get(e.id)))
          bad('待下载的分集已变化，请刷新后重新选择');
        return restore;
      }});
      return {ok:true,count:eps.length,message:'已加入下载任务，共 '+eps.length+' 集'};
    }
    if(['repair','upgrade'].includes(op)){
      const eps=selection(item,b.ids);
      const valid=e=>op==='upgrade'?e.status==='ready'&&e.better:['damaged','missing'].includes(e.status);
      if(!eps.every(valid))bad('仅能处理符合条件的分集，请刷新');
      const input={source:s,id,episodeIds:b.ids};
      if(op==='upgrade'||eps.some(e=>e.status==='damaged'))await downloads.replaceEpisodes({...input,mode:op});
      else await downloads.create({...input,mode:'selection',quality:'best',merge:false});
      return ok('已加入下载任务，共 '+eps.length+' 集');
    }
    bad('不支持的操作');
  }
  // 定时维护默认关闭，显式开启后按季串行处理。清理仅使用可核实的逐集观看状态。
  let timer,working=false;
  async function maintain(){
    if(working||!canManage||checking.size)return;
    if(![...cache].some(([k,v])=>(k==='settings'||k.startsWith('["settings",'))&&(v.autoClean||v.autoUpgrade)||
      (k.startsWith('["versionpolicy",')&&v===true)))return;
    working=true;
    try{
      const {items,records}=await index(0);
      for(const item of items){
        const {source,seriesId}=item,body={source,seriesId},k=ownerKey(source,seriesId);
        if(item.active||item.keep||item.external)continue;
        try{
        const cfg=settings(source,seriesId);
        if(cfg.autoClean){
          const ids=item.episodes.filter(e=>e.cleanable&&e.seenAt<Date.now()-cfg.keepDays*86400000).map(e=>e.id);
          if(ids.length){
            const p=await plan(0,[{...body,ids}],true);
            if(settings(source,seriesId).autoClean)await confirm(0,p.token,true);
            continue;
          }
        }
        if((cfg.autoUpgrade||mediaVersions.enabled(source,seriesId))&&source==='hongguo'&&!checking.size&&!item.orderPending&&!item.orderWatch){
          checking.add(k);
          try{await check({},item,records,{quality:true},true);}finally{checking.delete(k);}
          const fresh=(await index(0,new Set([k]))).items[0];
          // 自动获取只增加待核候选，不把远端声称的分辨率当成画质或身份凭据。
          if(fresh)await mediaVersions.automatic(fresh);
        }
        }catch{console.warn('单季离线维护未完成，已保留未处理分集');}
      }
    }finally{working=false;}
  }
  async function serve(req,res,ref,variant){
    const row=external.get(ref);
    if(!row)throw fail('NOT_FOUND','请重新扫描媒体库');
    return serveExternal(req,res,downloads.rootDir,row.file,row,variant);
  }
  function start(){
    seasons.start();
    if(canManage)nfoMaintenance.start();
    if(canManage)recycle.start();
    db.prepare('DELETE FROM offline_trial_receipt WHERE expires<=?').run(Date.now());
    for(const row of cache.get('external')||[])addExternal(row);
    // 首次升级时旧订阅可能把连续跨季编号记作整段缺集。仅重查有前置缺口的已启用来源。
    if(canManage){
      const pending=db.prepare(`SELECT DISTINCT vod_id FROM subscriptions WHERE ${subscriptionActiveSQL}=1 AND source='hongguo' AND json_valid(state) AND json_extract(state,'$.gapLabel') LIKE '第 1–%'`).all();
      (async()=>{
        for(const {vod_id:id} of pending) {
          if(cache.has(key('catalog','hongguo',id)))continue;
          try{await refreshCatalog('hongguo',id);}catch{/* 来源不可用时保留上一次核验结果。 */}
        }
      })().catch(()=>{});
    }
    if(!timer&&canManage)timer=setInterval(()=>maintain().catch(()=>console.warn('离线媒体维护未完成')),86400000).unref();
  }
  // 仅本次连接内的版本戳，不在原库写入触发器或修改用户数据。
  // 进度、观看历史和其他账号的个人订阅更新均不应使下载页重新传输整份列表。
  db.exec('CREATE TEMP TABLE IF NOT EXISTS offline_fact_versions (owner INTEGER PRIMARY KEY,n INTEGER NOT NULL)');
  for(const table of ['subscriptions','offline_state','library_audit_evidence','offline_season_calendar']){
    if(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table))continue;
    for(const op of ['INSERT','UPDATE','DELETE']){
      const row=op==='DELETE'?'OLD':'NEW';
      const owner=table==='subscriptions'?row+'.owner':0;
      db.exec(`CREATE TEMP TRIGGER IF NOT EXISTS facts_${table}_${op}
        AFTER ${op} ON main.${table}
        BEGIN
          INSERT INTO offline_fact_versions VALUES (${owner},1)
          ON CONFLICT(owner) DO UPDATE SET n=n+1;
        END`);
    }
  }
  const versions=db.prepare('SELECT owner,n FROM offline_fact_versions WHERE owner IN (0,?) ORDER BY owner');
  const instance=randomUUID();
  function factsRevision(uid){return [instance,uid,versions.all(uid)];}
  async function recycleAction(op,body,user){
    if(!canManage)throw fail('PROTECTED','未启用媒体管理');
    await cleanupsReady;
    return recycle.action(op,body,user);
  }
  return {busy:()=>working||nfoMaintenance.busy()||mediaVersions.busy()||checking.size>0||recycle.busy()||seasons.busy(),cleanupsReady,list,seasonProtection,recycle:recycleAction,sweepRecycle:recycle.sweep,seasonSummaries,factsRevision,calendar:seasons.calendar,upcoming:seasons.upcoming,action,job,start,serve,maintain,
    pin,episodeNfoStatus:nfoMaintenance.status,scanEpisodeNfo:nfoMaintenance.scan,
    orderChanged:(s,id)=>!!cache.get(key('orderChanged',s,id)),
    stop(){audit.stop();mediaVersions.stop();recycle.stop();seasons.stop();clearInterval(timer);timer=null;return nfoMaintenance.stop();}};
}
