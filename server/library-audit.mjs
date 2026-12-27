// 全库核验只写独立的进度、差异和展示证据表，不进入订阅、下载或资料维护流程。
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { fail } from './errors.mjs';
import { openRegular } from './offline-inspect.mjs';
import { matchesFile } from './library.mjs';
import { readAuditArchive } from './season-archive.mjs';
import { seasonTable, seasonMismatch } from './subscriptions.mjs';
import { episodeNumber } from './episode-gaps.mjs';

const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const key=t=>digest([t.source,t.seriesId]);
const binding=t=>digest([t.groupId,t.season]);
const stable=id=>typeof id==='string'&&/^[1-9]\d{9,29}$/.test(id);
const count=n=>Number.isSafeInteger(n)&&n>0?n:0;
const checkedId=id=>typeof id==='string'&&/^[\w.-]{1,256}$/.test(id)?id:'local-'+digest([id]).slice(0,32);
const blocked=t=>t.external||t.recovered||t.orderPending||t.orderWatch||t.active;
const delayMs=500;
const version=2;

// 书架只看已经加载的当季任务。登记转移、档案迁移或摘要变更都会使旧证据失效。
export function auditStamp(owners){
  const registered=owners.filter(t=>t.archiveRecord);
  if(registered.length!==1)return '';
  const [t]=registered,record=t.archiveRecord;
  if(typeof record.digest!=='string'||!/^[a-f0-9]{64}$/.test(record.digest))return '';
  return digest([t.id,t.source,t.seriesId,t.library?.groupId,t.library?.season,t.dir,record]);
}

// 档案和文件使用同一份只读任务快照。检测记录须命中当前文件身份，旧记录不覆盖新文件。
async function checkFile(root,dir,e,report,files){
  if(!e.file||path.basename(e.file)!==e.file||!/[.]mp4$/i.test(e.file)||!count(e.bytes)||!Number.isFinite(e.modified))return false;
  const {handle,stat}=await openRegular(root,path.join(dir,e.file));
  try{
    const inode=JSON.stringify([stat.dev,stat.ino]);
    const stamp=JSON.stringify([stat.dev,stat.ino,stat.size,stat.mtimeMs]);
    if(!matchesFile(stat,e)||stat.nlink!==1||files.has(inode)||report?.stamp===stamp&&report.ok===false||
        e.dev!==undefined&&e.dev!==stat.dev||e.ino!==undefined&&e.ino!==stat.ino)return false;
    files.set(inode,[stamp,stat.ctimeMs]);
    return true;
  }finally{await handle.close();}
}

function inspectOfficial(t,local,detail,now){
  const proof=detail?.legacyMigrationProof,at=proof?.checkedAt;
  const pending=message=>({status:'waiting',message});
  const conflict=message=>({status:'conflict',message});
  if(!detail)return pending('暂未取得独立官方目录和季表，可稍后续查');
  if(!count(at)||at>now||now-at>30000)return pending('官方核验已超时，保留原记录');
  if(proof.kind!=='hongguo-official-metadata-v1'||proof.sourceId!==t.seriesId||
      detail.source!==t.source||detail.id!==t.seriesId||proof.season!==t.season||
      detail.seasonLookupOk!==true||detail.provisional||detail.directoryPending||detail.countDisputed||
      detail.numberConflict||detail.numberStart!==1)return conflict('官方目录身份或集号待核实');
  const table=seasonTable(detail),rows=detail.episodes,total=count(detail.totalEpisodes);
  if(!table?.current||table.current.playable!==true||table.current.season!==t.season||
      !total||proof.directoryTotal!==total||proof.seasonTotal!==total||table.current.episodes!==total||
      !detail.seasons.every(s=>stable(s.id))||local.expected.some(expected=>seasonMismatch(detail,table,expected))||
      local.members.some(([id,season])=>!table.playable.some(s=>s.id===id&&s.season===season)))
    return conflict('官方季表与本地剧号、季号或总集数不一致');
  if(!Array.isArray(rows)||!rows.length||rows.length>total||
      rows.some(e=>!stable(e?.id)||!count(e.number)||e.number>total||e.provisional||episodeNumber(e)!==e.number)||
      new Set(rows.map(e=>e.id)).size!==rows.length||new Set(rows.map(e=>e.number)).size!==rows.length)
    return conflict('官方分集身份或集号缺失、重复');
  const observed={checkedAt:at,listed:total,verified:rows.length};
  if(detail.gapLabel||detail.gapRanges?.length||rows.length!==total)
    return {...observed,...pending('官方目录尚有暂缺，保留本地文件并等待复查')};
  if(rows.some((e,i)=>e.number!==i+1||local.ready.get(e.id)?.number!==e.number)||
      local.ready.size!==total||local.known.some(id=>!local.ready.has(id)))
    return {...observed,...conflict('官方目录与本地或历史分集身份不一致，保留原上限')};
  if(proof.completionEvidence!=='confirmed-ended'||detail.finished!==true||detail.subscriptionComplete!==true)
    return {...observed,...pending('未取得明确完结证据，保留原上限')};
  return {...observed,status:'verified',message:local.previous>total?'目录、档案和文件已核实，仅预览新总数':'目录、档案和登记文件一致',
    roster:rows.map(e=>[e.id,e.number])};
}

// 一次请求至多建一次跨季身份表，单季预览同样检查其余季，禁止因筛选丢失冲突证据。
export function crossSeasonCheck(getTasks){
  let owners;
  return (seriesId,roster)=>{
    if(!owners){
      owners=new Map();
      for(const t of getTasks()){
        if(t.source!=='hongguo')continue;
        for(const e of t.episodes||[]){
          if(!stable(e.epId))continue;
          if(!owners.has(e.epId))owners.set(e.epId,t.seriesId);
          else if(owners.get(e.epId)!==t.seriesId)owners.set(e.epId,null);
        }
      }
    }
    return roster.some(([id])=>owners.get(id)!==seriesId);
  };
}

export function createLibraryAudit({db,downloads,catalog,dataDir,excluded=()=>false,now=Date.now}){
  db.exec(`
    CREATE TABLE IF NOT EXISTS library_audit_runs (
      owner INTEGER PRIMARY KEY, attempt TEXT NOT NULL, status TEXT NOT NULL, targets TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS library_audit_items (
      owner INTEGER, k TEXT, binding TEXT NOT NULL, revision TEXT NOT NULL, report TEXT NOT NULL, PRIMARY KEY(owner,k));
    CREATE TABLE IF NOT EXISTS library_audit_evidence (k TEXT PRIMARY KEY, proof TEXT NOT NULL);
    CREATE TRIGGER IF NOT EXISTS forget_library_audit AFTER DELETE ON users BEGIN
      DELETE FROM library_audit_items WHERE owner=OLD.id;
      DELETE FROM library_audit_runs WHERE owner=OLD.id;
    END;
    UPDATE library_audit_runs SET status='paused' WHERE status='running';
  `);
  const table=name=>!!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
  const state=table('offline_state')&&db.prepare('SELECT value FROM offline_state WHERE k=?');
  // 旧排除可能属于现已缩短的目录。按季读取全部排除，不能只遍历当前片单。
  const cleaned=state&&db.prepare('SELECT 1 FROM offline_state WHERE k>=? AND k<? LIMIT 1');
  function wasCleaned(s,id){
    const prefix=JSON.stringify(['clean',s,id]).slice(0,-1)+',';
    return cleaned&&!!cleaned.get(prefix,prefix+'\uffff');
  }
  const subscriptions=table('subscriptions')&&db.prepare('SELECT owner,state FROM subscriptions WHERE source=? AND vod_id=? ORDER BY owner');
  const get=db.prepare('SELECT * FROM library_audit_runs WHERE owner=?');
  const start=db.prepare("INSERT OR REPLACE INTO library_audit_runs VALUES (?,?,'running',?)");
  const running=db.prepare("SELECT 1 FROM library_audit_runs WHERE owner=? AND attempt=? AND status='running'");
  const update=db.prepare("UPDATE library_audit_runs SET status=? WHERE owner=? AND attempt=? AND status='running'");
  const clear=db.prepare('DELETE FROM library_audit_items WHERE owner=?');
  const items=db.prepare('SELECT * FROM library_audit_items WHERE owner=?');
  const save=db.prepare('INSERT OR REPLACE INTO library_audit_items VALUES (?,?,?,?,?)');
  const putProof=db.prepare('INSERT OR REPLACE INTO library_audit_evidence VALUES (?,?)');
  const getProof=db.prepare('SELECT proof FROM library_audit_evidence WHERE k=?');
  const eraseProof=db.prepare('DELETE FROM library_audit_evidence WHERE k=?');
  const active=new Map(),seasons=new Map();
  let stopped=false,last=-Infinity,queue=Promise.resolve();
  function commit(fn){
    db.exec('BEGIN');
    try{fn();db.exec('COMMIT');}catch(error){db.exec('ROLLBACK');throw error;}
  }
  const protectedSeason=t=>blocked(t)||downloads.hasReservedSeason?.(t.source,t.seriesId)||downloads.hasPendingOrder?.(t.source,t.seriesId)||downloads.migrationBlocked?.(t.source,t.seriesId);
  function evidence(t,revision,conflicts=crossSeasonCheck(()=>downloads.shelfTasks())){
    if(t.source!=='hongguo'||blocked(t))return null;
    const row=getProof.get(key(t));
    if(!row||protectedSeason(t))return null;
    try{
      const p=JSON.parse(row.proof);
      const stamp=Object.hasOwn(t,'auditStamp')?t.auditStamp:
        auditStamp(downloads.shelfTasks().filter(o=>o.source===t.source&&o.seriesId===t.seriesId));
      if(p.version!==version||p.source!==t.source||p.seriesId!==t.seriesId||p.season!==t.season||
          !stamp||p.auditStamp!==stamp||revision!==undefined&&p.revision!==revision||
          p.groupId!==t.groupId||p.complete!==true||!count(p.checkedAt)||p.checkedAt>now()||
          t.updatedAt>p.checkedAt||t.lastVerifiedAt>p.checkedAt||wasCleaned(t.source,t.seriesId)||
          !count(p.verified)||p.listed!==p.verified||!Array.isArray(p.roster)||p.roster.length!==p.verified||
          p.roster.some((e,i)=>!stable(e?.[0])||e[1]!==i+1||excluded(t.source,t.seriesId,e[0]))||
          new Set(p.roster.map(e=>e[0])).size!==p.verified||conflicts(t.seriesId,p.roster))return null;
      const {source,seriesId,groupId,season,checkedAt,verified,listed,complete,roster}=p;
      return {source,seriesId,groupId,season,checkedAt,verified,listed,complete,roster};
    }catch{return null;}
  }

  // 老任务的最大总数是保护上限。已成功完结的订阅可独立证明当前展示总数。
  // 仅供 seasonFacts 读取，不能写入 audit 表或参与合并、下载与改名。
  function subscriptionEvidence(t,last,owners,conflicts){
    const {source,seriesId,season,groupId}=t;
    if(source!=='hongguo'||!last||!count(last.total)||t.total<=last.total||!stable(seriesId)||
        !groupId||!count(season)||last.status!=='complete'||last.finished!==true||last.done!==last.total||
        !['available','restored'].includes(last.availability)||last.failed!==0||last.gapLabel||last.gapRanges?.length||
        last.newSeason||last.orderRecoveryPending||last.conflictThrough>last.total||protectedSeason(t)||
        wasCleaned(source,seriesId)||!auditStamp(owners)||!count(last.lastCheckAt)||last.lastCheckAt>now()||
        t.episodes.length!==last.total||!Array.isArray(last.known)||last.known.length!==last.total||
        !last.known.every(stable)||new Set(last.known).size!==last.total)return;
    if(last.observation&&(last.observation.checkedAt!==last.lastCheckAt||
        last.observation.verified!==last.total||last.observation.listed!==last.total))return;
    if(!Array.isArray(last.seasons)||!last.seasons.includes(seriesId)||
       !last.seasons.every(stable)||new Set(last.seasons).size!==last.seasons.length)return;
    // 首季旧订阅可能没有 expectedSeason，只接受同组子季订阅记录明确引用的首季身份。
    const expected=last.expectedSeason;
    if(expected&&(expected.season!==season||!last.seasons.includes(expected.firstId)||
        !last.seasons.includes(expected.parentId)))return;
    if(!expected&&season!==1)return;
    const members=new Map(),siblings=downloads.shelfTasks();
    for(const job of siblings){
      if(job.source!==source||job.library?.groupId!==groupId)continue;
      const n=job.library.season;
      if(!count(n)||!stable(job.seriesId)||!last.seasons.includes(job.seriesId)||job.recovered||
         members.has(n)&&members.get(n)!==job.seriesId)return;
      members.set(n,job.seriesId);
    }
    if(new Set(members.values()).size!==members.size||members.get(season)!==seriesId)return;
    if(expected){
      if(members.get(1)!==expected.firstId||members.get(expected.parentSeason)!==expected.parentId)return;
    }else{
      const linked=[...members].some(([n,id])=>n>1&&subscriptions?.all(source,id).some(row=>{
        try{
          if(row.owner!==last.checkOwner)return false;
          const s=JSON.parse(row.state),ref=s.expectedSeason;
          return ref?.parentId===seriesId&&ref.firstId===seriesId&&ref.parentSeason===1&&ref.season===n&&
            Array.isArray(s.seasons)&&s.seasons.includes(seriesId)&&s.seasons.includes(id);
        }catch{return false;}
      }));
      if(!linked)return;
    }
    const ready=new Set(),roster=last.known.map((id,i)=>[id,i+1]);
    if(conflicts(seriesId,roster))return;
    for(const task of owners){
      if(task.library?.groupId!==groupId||task.library.season!==season||task.partialOrderHandoff||
         task.mergeOnly||task.recovered||task.archiveList?.gapLabel||task.dir!==t.dir)return;
      for(const e of task.episodes){
        if(!count(e.number)||last.known[e.number-1]!==e.epId||e.numberConflict||e.provisional||
           e.inMerged||e.superseded)return;
        if(e.status!=='done')continue;
        if(ready.has(e.epId)||!e.file||!count(e.bytes))return;
        ready.add(e.epId);
      }
      const a=task.archiveList;
      if(a&&(!Array.isArray(a.rows)||a.total>last.total||
         a.rows.some((r,i)=>r.number!==i+1||last.known[i]!==r.id)))return;
    }
    if(ready.size!==last.total||t.episodes.some(e=>e.status!=='ready'))return;
    return {source,seriesId,season,groupId,checkedAt:last.lastCheckAt,complete:true,
      verified:last.total,listed:last.total,roster,origin:'subscription'};
  }

  async function local(t){
    const {source:s,seriesId:id,groupId,season}=t;
    let previous=0;
    const issue=(status,message)=>({issue:{status,message},previous,revision:digest([version,status,message,previous])});
    const conflict=message=>issue('conflict',message);
    if(t.external||s==='external')return issue('skipped','外部导入没有可信来源身份，未核实');
    if(t.recovered||s==='archive')return issue('skipped','本地恢复档案未绑定当前来源，未核实');
    if(s!=='hongguo'||!catalog?.legacyMigrationDetail)return issue('skipped','该来源没有独立的官方目录核验，未核实');
    if(!stable(id)||!groupId||!count(season))return issue('skipped','无可信的剧号或季号，未核实');
    const owners=downloads.offlineTasks(o=>o.source===s&&o.seriesId===id);
    if(!owners.length)return issue('skipped','本地分季登记已变化，请重新核验');
    for(const o of owners)previous=Math.max(previous,count(o.totalEpisodes),count(o.archiveList?.total));
    if(protectedSeason(t)||owners.some(o=>['queued','running','paused','merging'].includes(o.status)||o.partialOrderHandoff))
      return issue('waiting','有在途任务或档案、顺序待核，稍后续查');
    const {dir,library}=owners[0];
    if(!library||owners.some(o=>o.recovered||o.dir!==dir||o.library?.seriesDir!==library.seriesDir||
        o.library?.groupId!==groupId||o.library?.season!==season))
      return conflict('本地归属或分季目录不一致');
    const known=[],expected=[],observations=[];
    const members=new Map(),ready=new Map(),files=new Map(),reports=[];
    const read=(kind,...keys)=>state?JSON.parse(state.get(JSON.stringify([kind,s,id,...keys]))?.value??'null'):null;
    let cached;
    try{
      if(await downloads.orderRecoveryPending?.(s,id))return issue('waiting','存在改号恢复清单，请先核对文件');
      if(wasCleaned(s,id))return conflict('存在主动清除的分集，保留原排除记录');
      for(const row of subscriptions?subscriptions.all(s,id):[]){
        const history=JSON.parse(row.state);
        if(history.known!==undefined&&!Array.isArray(history.known))return conflict('订阅历史身份待核实');
        if(history.known)known.push(...history.known);
        if(history.expectedSeason)expected.push(history.expectedSeason);
        if(history.observation)observations.push(history.observation);
      }
      cached=read('catalog');
    }catch{return conflict('订阅历史或本地目录记录无法核实');}
    try{
      const doc=await readAuditArchive(dataDir,owners);
      if(!doc)return conflict('原分季档案缺失、已变化或与登记不符，请检查档案');
      previous=Math.max(previous,count(doc.totalEpisodes));
      const movies=owners.filter(o=>o.merged?.status==='done');
      if(doc.merged||movies.length){
        const movie=movies[0],file=movie?.merged;
        const ids=file?.episodeIds||movie?.episodes.filter(e=>e.status==='done').map(e=>e.epId);
        if(movies.length!==1||!doc.merged||doc.merged.file!==file.file||doc.merged.bytes!==file.bytes||
            !Array.isArray(ids)||!ids.length||!ids.every(stable)||new Set(ids).size!==ids.length||
            JSON.stringify(ids)!==JSON.stringify(doc.merged.episodeIds))
          return conflict('合并文件覆盖的分集身份与档案不符');
        known.push(...ids);
      }
      for(const o of owners){
        if(o.merged?.status==='done'&&!await checkFile(dataDir,dir,o.merged,null,files))
          return conflict('合并文件与登记不符，请检查文件');
        if(o.mergeOnly)continue;
        for(const e of o.episodes){
          if(!stable(e.epId)||e.provisional)return conflict('本地分集身份待核实');
          known.push(e.epId);
          if(e.status!=='done'||e.superseded||e.inMerged)continue;
          if(excluded(s,id,e.epId))return conflict('存在主动清除的分集，保留原排除记录');
          const report=read('inspect',e.epId);
          reports.push(report);
          if(!count(e.number)||ready.has(e.epId)||!await checkFile(dataDir,dir,e,report,files))
            return conflict('分集文件缺失、损坏或身份已变化，请检查文件');
          ready.set(e.epId,e);
        }
      }
      if(!ready.size||doc.episodes.some(e=>e.status==='merged'||e.status==='cleaned'))
        return issue('skipped','已合并或主动清除，未能逐集核对原片');
      if(cached&&(!Array.isArray(cached.episodes)||cached.episodes.some(e=>!ready.has(e.id)||ready.get(e.id).number!==e.number)))
        return conflict('旧目录中的分集身份或集号与本地不符');
      if(doc.episodes.length!==ready.size||new Set(doc.episodes.map(e=>e.id)).size!==ready.size||
          doc.episodes.some(e=>{const local=ready.get(e.id);return !local||e.status!=='ready'||local.file!==e.file||
            local.number!==e.number||local.bytes!==e.bytes;}))
        return conflict('本地档案与分集身份、集号或文件记录不一致');
      for(const o of owners){
        if(!Object.hasOwn(o,'archiveList'))continue; // 旧版未保存来源清单，仍逐项复核已登记分集。
        const rows=o.archiveList?.rows;
        if(!Array.isArray(rows)||!rows.length||new Set(rows.map(e=>e.id)).size!==rows.length||
            rows.some(e=>!ready.has(e.id)||ready.get(e.id).number!==e.number))
          return conflict('历史分集清单缺失、重复或与本地不符');
      }
      // 同组的季号与剧号必须在官方季表中双向吻合，其他季已登记的分集不能挪用。
      for(const o of downloads.shelfTasks?.()||downloads.offlineTasks()){
        if(o.source!==s)continue;
        if(o.library?.groupId===groupId){
          if(o.library.seriesDir!==library.seriesDir||members.has(o.seriesId)&&members.get(o.seriesId)!==o.library.season)
            return conflict('本地季表归属冲突');
          members.set(o.seriesId,o.library.season);
        }
        if(o.seriesId!==id&&o.episodes.some(e=>ready.has(e.epId)))return conflict('分集身份同时出现在其他季');
      }
    }catch{return conflict('原档案或媒体文件无法安全读取，请检查文件');}
    const revision=digest([version,owners,[...members],known,expected,observations,cached,[...files],reports]);
    return {previous,revision,stamp:auditStamp(owners),members:[...members],known,expected,ready};
  }

  // 所有账户共用同一限速器。只查独立元数据，普通详情和订阅检查可能改写缓存或改号状态。
  function request(t,job){
    const lookup=queue.then(async()=>{
      const remaining=delayMs-(now()-last);
      if(remaining>0)await wait(remaining);
      if(!job.current())return;
      last=now();
      return catalog.legacyMigrationDetail(t.source,t.seriesId);
    });
    queue=lookup.then(()=>{},()=>{});
    return lookup;
  }

  function reusable(t,before,prior){
    if(prior?.revision!==before.revision||prior.binding!==binding(t)||prior.result.status==='waiting')return false;
    if(prior.result.status!=='verified')return true;
    // 个人检查点不能替代共享证据。其他账号复查后，只有同一版、同一次、同一份目录才可跳过。
    const proof=evidence({...t,auditStamp:before.stamp},before.revision);
    return proof&&proof.checkedAt===prior.result.checkedAt&&proof.verified===prior.result.verified&&
      proof.listed===prior.result.listed&&proof.roster.length===before.ready.size&&
      proof.roster.every(([id,n])=>before.ready.get(id)?.number===n);
  }
  async function inspect(uid,k,t,prior,job){
    const before=await local(t);
    if(!job.current())return;
    if(reusable(t,before,prior)){
      save.run(uid,k,prior.binding,prior.revision,JSON.stringify({...prior.result,attempt:job.attempt}));
      return;
    }
    let result=before.issue;
    if(!result){
      const detail=await request(t,job).catch(()=>null);
      if(!job.current())return;
      const after=await local(t);
      if(stopped)return;
      result=after.revision===before.revision?inspectOfficial(t,before,detail,now()):
        {status:'waiting',message:'核验期间本地记录已变化，请续查'};
    }
    const {roster,...report}={checkedAt:now(),previous:before.previous,verified:0,listed:0,...result};
    commit(()=>{
      if(!job.current())return;
      save.run(uid,k,binding(t),before.revision,JSON.stringify({...report,attempt:job.attempt}));
      if(roster)putProof.run(k,JSON.stringify({version,revision:before.revision,auditStamp:before.stamp,
        source:t.source,seriesId:t.seriesId,groupId:t.groupId,season:t.season,
        checkedAt:report.checkedAt,verified:report.verified,listed:report.listed,complete:true,roster}));
      else eraseProof.run(k);
    });
  }

  function reports(uid){
    return new Map(items.all(uid).map(row=>[row.k,{...row,result:JSON.parse(row.report)}]));
  }
  async function work(uid,job,keys,visible){
    const prior=reports(uid);
    await downloads.ready;
    for(const k of keys){
      if(job.pause||!job.current())break;
      const t=visible.get(k);
      if(!t)continue;
      // 限速器只负责官方请求。同季的快照、请求、读回和提交还需跨账号串行，各自保存报告。
      const previous=seasons.get(k)||Promise.resolve();
      const task=previous.catch(()=>{}).then(()=>{
        if(!job.pause&&job.current())return inspect(uid,k,t,prior.get(k),job);
      });
      seasons.set(k,task);
      try{await task;}finally{if(seasons.get(k)===task)seasons.delete(k);}
    }
    if(!stopped)update.run(job.pause?'paused':'done',uid,job.attempt);
  }
  async function run(uid,op,targets){
    if(!Number.isSafeInteger(uid)||uid<0||!['start','resume','pause','status'].includes(op)||!Array.isArray(targets))
      throw fail('BAD_INPUT','无效的核验请求');
    const visible=new Map(targets.map(t=>[key(t),t]));
    let row=get.get(uid);
    const keys=op==='start'&&!active.has(uid)?[...visible.keys()]:row?JSON.parse(row.targets):[];
    if(op==='pause'&&active.has(uid))active.get(uid).pause=true;
    if(!stopped&&!active.has(uid)&&(op==='start'||op==='resume'&&row)){
      // 续查保留上一轮逐季结果，但更换执行标识。旧实例晚到的响应不能提交。
      const attempt=randomUUID();
      commit(()=>{
        if(op==='start')clear.run(uid);
        start.run(uid,attempt,JSON.stringify(keys));
      });
      row=get.get(uid);
      const job={attempt,pause:false,current:()=>!stopped&&!!running.get(uid,attempt)};
      active.set(uid,job);
      work(uid,job,keys,visible).catch(()=>{if(!stopped)update.run('paused',uid,attempt);}).finally(()=>active.delete(uid));
    }
    const previous=reports(uid),list=[];
    let total=0;
    for(const k of keys){
      const t=visible.get(k);
      if(!t)continue;
      total++;
      const item=previous.get(k);
      if(item?.binding===binding(t)&&item.result.attempt===row.attempt){
        const {attempt,...report}=item.result;
        list.push({source:checkedId(t.source),seriesId:checkedId(t.seriesId),season:t.season,...report});
      }
    }
    return {status:row?.status==='done'&&list.length<total?'paused':row?.status||'idle',total,done:list.length,items:list};
  }
  function stop(){
    stopped=true;
    for(const [uid,job] of active)update.run('paused',uid,job.attempt);
    active.clear();
  }
  return {run,evidence,subscriptionEvidence,stop};
}
