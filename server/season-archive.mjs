import { displayFields,editedArchive } from './field-values.mjs';
// 本地季清单只含可迁移的相对文件名、资料和分集身份，不保存播放链接或访问口令。
import path from 'node:path';
import fs from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { checkPath, matchesFile, episodeNumbers, archiveGroup } from './library.mjs';
import { fail } from './errors.mjs';
import { localArtRefs, missingArt } from './local-poster.mjs';
import { registeredFile, replaceRegistered } from './archive-replace.mjs';
import { nfo } from './library-metadata.mjs';
import { metadataEnabled, publishMetadata, settleMetadata } from './metadata-journal.mjs';
import { openRegular } from './offline-inspect.mjs';

const hash = data => createHash('sha256').update(data).digest('hex');
const fileName = n => 'aikanduanju-season-'+String(n).padStart(2,'0')+'.json';
const transaction = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
export function versionedArchiveName(season,txn){
  if(!Number.isSafeInteger(season)||season<1||season>999||typeof txn!=='string'||!transaction.test(txn))
    throw fail('BAD_INPUT','分季档案版本无效');
  return 'aikanduanju-season-'+String(season).padStart(2,'0')+'.v2-'+txn+'.json';
}
export function versionedArchiveInfo(name){
  const m=typeof name==='string' && /^aikanduanju-season-(\d{2,3})\.v2-([a-f0-9-]{36})\.json$/.exec(name);
  if(!m||Number(m[1])<1||!transaction.test(m[2])||versionedArchiveName(+m[1],m[2])!==name)return null;
  return {season:+m[1],txn:m[2]};
}
export function versionedArchiveMarker(id,season,txn){
  return Buffer.from(JSON.stringify({version:2,source:'hongguo',id,season,txn}));
}

// 只信任受管索引的精确同目录、同季登记。目录或季号经重组改变时，仍走原新建流程。
function registeredName(t,record){
  const n=t.library.season,legacy=fileName(n),file=record?.path;
  if(typeof file!=='string'||path.dirname(file)!==t.dir||!/\.v2-/i.test(path.basename(file)))return legacy;
  const name=path.basename(file),v=versionedArchiveInfo(name);
  if(!v||file!==path.join(t.dir,name)||t.source!=='hongguo'||(record.migrationTxn&&record.migrationTxn!==v.txn))
    throw fail('PROTECTED','登记的分季档案版本无效');
  return v.season===n?name:legacy;
}
const clean = (v,max=512) => typeof v==='string'?v.replace(/https?:\/\/\S+|(?:bearer\s+|(?:token|api_key|authorization)\s*[:=]\s*)\S+/gi,'').trim().slice(0,max):'';
const names = v => Array.isArray(v)?v.map(n=>clean(n?.name||n,120)).filter(Boolean).slice(0,100):[];
const ref = value => /^[\w.-]{1,128}$/.test(String(value))?String(value):'local-'+hash(String(value));
const identity = async file => {
  try{return await fs.lstat(file);}catch(e){if(e.code!=='ENOENT')throw e;return null;}
};
const valid = async (dir,e) => {
  if(!e?.file || path.basename(e.file)!==e.file || !/\.mp4$/i.test(e.file) || !e.bytes)return false;
  const stat=await identity(path.join(dir,e.file));
  return !!stat && matchesFile(stat,e);
};
export function roster(detail) {
  if(!detail?.episodes?.length)return null;
  const numbers=episodeNumbers(detail);
  const rows=detail.episodes.map((e,i)=>({id:String(e.id??''),number:numbers[i],name:clean(e.name)}));
  const total=Number(detail.totalEpisodes)||rows.length;
  const first=detail.numberStart||1;
  if(rows.some(e=>!e.id)||new Set(rows.map(e=>e.id)).size!==rows.length)return null;
  const complete=detail.finished===true&&detail.subscriptionComplete===true&&rows.length===total&&
    rows.every((e,i)=>e.number===i+first);
  return {total,first,complete,gapLabel:clean(detail.gapLabel),finished:detail.finished===true,rows,at:Date.now()};
}
// 所有尝试都保留分集历史，只有实际产出过文件的任务可以提供资料和接收登记。
// 无分集状态的历史资料记录沿用原来的读取方式。
export function contributesMetadata(t){
  return t.replacement!=="revision" && !t.mergeOnly && (!t.status || t.merged?.status==='done' ||
    t.episodes.some(e=>e.status==='done'&&!e.superseded));
}
export const archiveOwner=owners=>owners.findLast(t=>!t.recovered&&contributesMetadata(t));

// 普通资料刷新没有改号授权。允许同一目录追加或补空位，不以列表长度推断身份。
export function checkMetadataRoster(owners,detail){
  const fresh=roster(detail);
  const reject=()=>{throw fail('EPISODE_CONFLICT','来源目录与已登记分集不符，请先核对集号');};
  if(!fresh || detail.numberConflict || detail.provisional || detail.directoryPending || detail.countDisputed)reject();
  const byId=new Map(),byNumber=new Map();
  if(!Number.isSafeInteger(fresh.total)||fresh.total<fresh.rows.length)reject();
  for(const [i,row] of fresh.rows.entries()){
    // episodeNumbers 对无标签的旧来源保留位置编号，但不能掩盖已声明的冲突。
    const ep=detail.episodes[i];
    const tag=/^(?:第\s*(\d+)\s*集|E(\d+))$/i.exec(ep.name||'');
    if((tag&&Number(tag[1]||tag[2])!==row.number)||(ep.number!=null&&Number(ep.number)!==row.number)||
       byNumber.has(row.number))reject();
    byId.set(row.id,row.number);
    byNumber.set(row.number,row.id);
  }
  for(const owner of owners){
    if(owner.mergeOnly)continue;
    for(const row of owner.archiveList?.rows||[])if(byId.get(String(row.id))!==row.number)reject();
    for(const ep of owner.episodes){
      if(ep.superseded||!ep.epId)continue;
      // 失败历史也会进入分季 JSON，冲突的集号不能进入资料刷新。
      const number=ep.number||ep.index+1;
      if(byId.get(String(ep.epId))!==number || byNumber.get(number)!==String(ep.epId))reject();
    }
  }
}

export function archiveTask(owners){
  const seasons=owners.filter(t=>t.replacement!=="revision"&&!t.mergeOnly&&!t.recovered);
  const last=archiveOwner(seasons),data={};
  if(!last)return null;
  for(const t of seasons.filter(contributesMetadata))for(const [k,v] of Object.entries(t.libraryData||{})){
    if(Array.isArray(v)?v.length:v)data[k]=v;
  }
  const projected=displayFields(data,last.editor?.season);
  delete projected.title;
  return {...last,libraryData:projected,episodes:seasons.flatMap(t=>t.episodes).filter(e=>!e.superseded),
    merged:owners.findLast(t=>t.merged?.status==='done')?.merged||last.merged};
}

const maxArchive = 16*1024*1024;
const sameFile = (a,b) => b?.isFile() && a.dev===b.dev && a.ino===b.ino &&
  a.nlink===b.nlink && a.size===b.size && a.mtimeMs===b.mtimeMs && a.ctimeMs===b.ctimeMs;
const serialize = doc => JSON.stringify(doc,null,2)+'\n';

// 旧版记录只有路径、大小、修改时间和摘要。所有版本均复核打开前后及目录项的身份。
// 未登记的档案不授权写入。迁移重建的只读清单不接受多链接。
async function verifiedFile(root,file,record,recoveredDigest,publication=false){
  if(!record&&!recoveredDigest)return null;
  let handle;
  try{
    const opened=await openRegular(root,file);
    handle=opened.handle;
    const st=opened.stat;
    if(!st.size||st.size>maxArchive||((!record||versionedArchiveInfo(path.basename(file)))&&st.nlink!==1))return null;
    if(record&&(st.size!==record.bytes||st.mtimeMs!==record.modified||
       (record.path!==undefined&&record.path!==file)||
       (record.dev!==undefined&&record.dev!==st.dev)||(record.ino!==undefined&&record.ino!==st.ino)))return null;
    const data=Buffer.alloc(st.size);
    const {bytesRead}=await handle.read(data,0,data.length,0);
    if(bytesRead!==st.size||hash(data)!==(record?record.digest:recoveredDigest))return null;
    await checkPath(root,path.dirname(file));
    const after=await handle.stat(),current=await fs.lstat(file);
    if(sameFile(st,after)&&sameFile(st,current))return {stat:st,data};
    // 新建档案通过硬链接排他发布。旧计数仅在首次完整读回时从 2 变为 1，
    // 且字节、登记、句柄与路径均吻合时，允许关掉旧句柄再独立核对一次。
    if(publication&&record&&st.nlink===2&&after.nlink===1&&sameFile(after,current)&&
       st.dev===after.dev&&st.ino===after.ino&&st.size===after.size&&st.mtimeMs===after.mtimeMs){
      await handle.close();handle=null;
      const fresh=await verifiedFile(root,file,record);
      if(fresh&&sameFile(after,fresh.stat))return fresh;
    }
    return null;
  }catch(e){
    if(['ENOENT','EACCES','ENOTDIR','ELOOP','EPERM','BAD_INPUT','NOT_FOUND'].includes(e.code))return null;
    throw e;
  }finally{await handle?.close();}
}

// 核验只读取当前索引登记的原件，不构造新档案、不重新认领文件、不触发资料刷新。
export async function readAuditArchive(root,owners,{checkPublished=false}={}){
  const registered=owners.filter(t=>t.archiveRecord);
  if(registered.length!==1)return null;
  const [t]=registered,record=t.archiveRecord;
  const name=registeredName(t,record),file=path.join(t.dir,name);
  if(record.path!==file)return null;
  const version=versionedArchiveInfo(name);
  if(version){
    const expected=versionedArchiveMarker(t.seriesId,version.season,version.txn);
    const marker=await verifiedFile(root,file+'.committed',null,hash(expected));
    if(!marker?.data.equals(expected))return null;
  }
  const checked=await verifiedFile(root,file,record,undefined,checkPublished&&!version);
  if(!checked)return null;
  const doc=JSON.parse(checked.data);
  if(doc.format!=='aikanduanju/season'||doc.version!==1||doc.source!==t.source||
      doc.seriesId!==ref(t.seriesId)||doc.groupId!==archiveGroup(t)||doc.season!==t.library.season||
      doc.complete!==record.complete||doc.lastVerifiedAt!==record.lastVerifiedAt||!Array.isArray(doc.episodes))return null;
  return doc;
}

// 只原子替换当前目录项，其他硬链接仍指向原文件。新建时用 link 排他发布，避免覆盖同名文件。
async function publish(root,file,data,stat){
  if(Buffer.byteLength(data)>maxArchive)throw fail('TOO_BIG','本地档案过大');
  await checkPath(root,path.dirname(file));
  const tmp=file+'.'+randomUUID()+'.tmp';
  const handle=await fs.open(tmp,'wx',0o644);
  try{
    await handle.writeFile(data);
    await handle.sync();
    const written=await handle.stat();
    await checkPath(root,path.dirname(file));
    if(!sameFile(written,await fs.lstat(tmp)))throw fail('BUSY','临时档案已变化');
    if(stat){
      if(!sameFile(stat,await identity(file)))throw fail('BUSY','档案已变化');
      await fs.rename(tmp,file);
    }else await fs.link(tmp,file);
    return {path:file,bytes:written.size,modified:written.mtimeMs,digest:hash(data),dev:written.dev,ino:written.ino};
  }finally{
    await handle.close();
    await fs.unlink(tmp).catch(()=>{});
  }
}

async function prepareArchive({root,owners,detail,refs,ffmpeg,imagesOnly=false,excluded=()=>false,organizing=false}){
  const t=archiveTask(owners);
  if(!t||!t.library)return null;
  const {dir,library:lib,source,seriesId}=t;
  if(owners.some(x=>x.dir!==dir||x.source!==source||x.seriesId!==seriesId))throw fail('BAD_INPUT','本季目录不一致');
  if(!(await fs.lstat(root)).isDirectory())throw fail('BAD_INPUT','媒体根目录无效');
  await checkPath(root,dir);
  const target=archiveOwner(owners);
  const old=owners.findLast(x=>x.archiveRecord);
  const name=registeredName(t,old?.archiveRecord);
  if(owners.some(x=>x!==old&&x.archiveRecord&&
     (versionedArchiveInfo(name)||versionedArchiveInfo(registeredName(t,x.archiveRecord)))))
    throw fail('PROTECTED','本季存在多份档案登记');
  const file=path.join(dir,name);
  const existing=old?.archiveRecord?.path===file?old.archiveRecord:null;
  const fresh=detail&&detail.source===source&&String(detail.id)===seriesId?roster(detail):null;
  const saved=owners.findLast(x=>x.archiveList)?.archiveList;
  // 来源缩表时保留旧目录。没有完整完结证据或同一集号换了 ID 时不允许自动拼接。
  const use=fresh&&(!saved||fresh.rows.length>=saved.rows.length)?fresh:saved;
  const rows=new Map();
  for(const r of [...(saved?.rows||[]),...(use?.rows||[])]){
    rows.set(r.id,{...r,id:ref(r.id),status:excluded(source,seriesId,r.id)?'cleaned':'missing'});
  }
  const movie=t.merged?.status==='done'&&await valid(dir,t.merged)?t.merged:null;
  const movieIds=movie?.episodeIds||owners.find(x=>x.merged===movie)?.episodes.filter(e=>e.status==='done').map(e=>e.epId)||[];
  const covered=new Set(movieIds);
  for(const e of t.episodes){
    const id=String(e.epId||'');
    if(!id)continue;
    const ready=e.status==='done'&&!e.inMerged&&await valid(dir,e);
    const prev=rows.get(id);
    if(!ready&&prev?.status==='ready')continue;
    const row={id:ref(id),number:e.number||prev?.number||e.index+1,name:clean(e.name)||prev?.name||'',
      status:ready?'ready':excluded(source,seriesId,id)?'cleaned':covered.has(id)?'merged':'missing'};
    if(ready)Object.assign(row,{file:e.file,bytes:e.bytes,codec:clean(e.meta?.codec||e.codec,40),
      width:e.meta?.width||e.width||0,height:e.meta?.height||e.height||0,
      duration:e.meta?.duration||e.duration||0,quality:clean(e.quality,40)});
    rows.set(id,row);
  }
  const episodes=[...rows.values()].sort((a,b)=>a.number-b.number);
  const total=Math.max(episodes.length,use?.total||0,t.totalEpisodes||0);
  const complete=!!use?.complete&&total===use.rows.length&&episodes.every((e,i)=>
    e.status==='ready'&&e.id===ref(use.rows[i].id)&&e.number===i+use.first);
  const art=refs||await localArtRefs(root,t,ffmpeg,organizing);
  const data=t.libraryData||{};
  const doc={format:'aikanduanju/season',version:1,source,seriesId:ref(seriesId),groupId:archiveGroup(t),
    seriesName:lib.seriesName,season:lib.season,title:clean(t.title),desc:clean(data.desc,12000),
    tags:names(data.tags),actors:names(data.actors),directors:names(data.directors),year:clean(data.year,16),score:Number(data.score)||0,
    finished:use?.finished??t.finished,totalEpisodes:total,numberStart:use?.first||1,complete,
    gapLabel:clean(use?.gapLabel),episodes,merged:movie?{file:movie.file,bytes:movie.bytes,episodeIds:movieIds.map(ref)}:null,
    images:Object.fromEntries(Object.entries(art).filter(([,v])=>v).map(([k,v])=>[k,path.relative(lib.seriesDir,path.join(root,v))])),
    lastVerifiedAt:use?.at||0,updatedAt:existing?.updatedAt||0};
  editedArchive(doc,t.editor);
  let archive='missing',stat=null;
  const preserved={};
  if(await identity(file)){
    const checked=await verifiedFile(root,file,existing);
    stat=checked?.stat;
    // 旧版可能把经确认的年份、评分登记在没有成功分集的补集任务上。只保留原件和登记都证明的值。
    // 失败记录不能自行提供简介、改写已有资料或解除字段锁。
    if(checked&&old!==target&&old.status==='failed'&&!contributesMetadata(old)){
      const prior=JSON.parse(checked.data);
      if(prior.format!=='aikanduanju/season'||prior.version!==1||prior.source!==source||
          prior.seriesId!==doc.seriesId||prior.groupId!==doc.groupId||prior.season!==doc.season)
        throw fail('PROTECTED','旧档案分季身份不符，已保留原文件');
      for(const k of ['year','score']){
        if(doc[k]||target.editor?.season?.[k]?.locked||!prior[k])continue;
        if(old.libraryData?.[k]!==prior[k])continue;
        preserved[k]=doc[k]=prior[k];
      }
    }
    if(imagesOnly&&checked){
      const original=JSON.parse(checked.data);
      if(original.source!==source||original.seriesId!==doc.seriesId||original.season!==doc.season||
          JSON.stringify(original.episodes)!==JSON.stringify(episodes))
        throw fail('BUSY','原档案分集与当前目录不符');
      Object.assign(doc,original,{images:doc.images});
    }
    archive=!stat?'conflict':hash(serialize(doc))===existing.digest?'ok':'stale';
  }
  if(imagesOnly&&archive==='missing')throw fail('BUSY','原档案已不存在');
  return {t,old,target,file,existing,doc,use,refs:art,archive,stat,preserved};
}

// 一次性旧档案迁移：只接受由内部权威目录入口生成的、未超时的完整证明。
// 不经普通补图/详情路径，不读取视频和图片字节；只核对已登记JSON及文件属性。
export function legacyTaskFingerprint(t){
  return hash(JSON.stringify([t.id,t.source,t.seriesId,t.dir,t.library,t.status,t.totalEpisodes,t.finished,
    t.episodes,t.merged,t.libraryData,t.replacement,!!t.recovered,!!t.mergeOnly,!!t.merge]));
}

export async function planLegacyRosterMigration({root,owners,detail,settings,excluded,now=Date.now,preparedOriginal}){
  // 固定枚举可给管理预览排查，绝不携带媒体、源原文、真实路径或异常消息。
  const reject=stage=>({rejected:true,stage});
  const t=owners?.[0],record=t?.archiveRecord;
  if(!t||owners.length!==1||t.source!=='hongguo'||!t.library||t.status!=='done'||
      !record||record.complete!==false||record.lastVerifiedAt!==0||record.migrationTxn||Object.hasOwn(t,'archiveList')||
      !Number.isFinite(record.dev)||!Number.isFinite(record.ino)||!Number.isFinite(record.modified)||
      t.recovered||t.mergeOnly||t.merge||t.replacement||t.partialOrderHandoff||t.merged?.status!=='none'||
      !t.episodes?.length||(t.mediaStatus&&t.mediaStatus.state!=='complete'))return reject('local-record');
  const proof=detail?.legacyMigrationProof,age=now()-proof?.checkedAt,completion=proof?.completionEvidence;
  const ended=completion==='confirmed-ended',unknown=completion==='unknown';
  if(proof?.kind!=='hongguo-official-metadata-v1'||proof.sourceId!==t.seriesId||
      !['confirmed-ended','confirmed-ongoing','unknown'].includes(completion)||
      detail.source!==t.source||detail.id!==t.seriesId||!detail.seasonLookupOk||
      detail.numberConflict||detail.countDisputed||detail.provisional||detail.directoryPending||
      !Array.isArray(detail.episodes)||!Array.isArray(detail.seasons))return reject('source-proof');
  if(!Number.isSafeInteger(proof.checkedAt)||!(age>=0&&age<=30000))return reject('source-age');
  if(proof.season!==t.library.season)return reject('source-season');
  if(detail.numberStart!==1||!Number.isSafeInteger(detail.totalEpisodes)||
      detail.totalEpisodes!==t.totalEpisodes||proof.directoryTotal!==detail.totalEpisodes||
      proof.seasonTotal!==detail.totalEpisodes)return reject('source-total');
  if(detail.episodes.length!==t.episodes.length)return reject('source-count');
  if(typeof detail.finished!=='boolean'||typeof detail.subscriptionComplete!=='boolean'||
      detail.finished!==ended||(!ended&&detail.subscriptionComplete))return reject('source-completion-proof');
  const seasonRows=detail.seasons,current=seasonRows.filter(r=>r.id===t.seriesId&&r.playable!==false);
  if(current.length!==1||current[0].season!==t.library.season||current[0].episodes!==detail.totalEpisodes||
      new Set(seasonRows.map(s=>s.id)).size!==seasonRows.length||
      new Set(seasonRows.map(s=>s.season)).size!==seasonRows.length)return reject('source-season');
  const authority=[],authorityIds=new Set(),gaps=[];
  let previous=0;
  for(const ep of detail.episodes){
    const id=ep.id,n=ep.number;
    if(typeof id!=='string'||!(/^[1-9]\d{9,29}$/.test(id))||authorityIds.has(id))return reject('source-id');
    if(!Number.isSafeInteger(n)||n<=previous||n>detail.totalEpisodes||ep.provisional)return reject('source-number');
    if(Number(/^第\s*([1-9]\d*)\s*集$/.exec(ep.name||'')?.[1])!==n)return reject('source-name');
    if(n>previous+1)gaps.push([previous+1,n-1]);
    authorityIds.add(id);authority.push({id,number:n,name:clean(ep.name)});previous=n;
  }
  if(previous<detail.totalEpisodes)gaps.push([previous+1,detail.totalEpisodes]);
  if(!authority.length||JSON.stringify(gaps)!==JSON.stringify(detail.gapRanges||[])||
      (!!gaps.length!==!!detail.gapLabel))return reject('source-gap');
  if(detail.subscriptionComplete!==(ended&&!gaps.length))return reject('source-completion-proof');
  // 普通旧下载历史的finished不代表两路当前官方已完结。仅未知时保留旧布尔值；
  // 若官方明确进行中或明确结束但与旧记录相悖，仍拒绝，不篡改历史与完结语义。
  if(typeof t.finished!=='boolean'||(!unknown&&t.finished!==detail.finished))return reject('completion-conflict');
  await checkPath(root,t.dir);await checkPath(root,t.library.seriesDir);
  const expected=new Map(authority.map(e=>[e.id,e])),files=new Set(),inodes=new Set();
  for(const e of t.episodes){
    const official=expected.get(e.epId);
    if(!official)return reject('episode-id-mismatch');
    if(e.number!==official.number)return reject('episode-number-mismatch');
    if(clean(e.name)!==official.name)return reject('episode-name-mismatch');
    if(e.status!=='done'||e.inMerged||e.superseded||e.retainedFile||e.replaces||
       e.restoreStamp||e.replacesMissing?.length||excluded?.(t.source,t.seriesId,e.epId)||
       files.has(e.file)||!e.file||path.basename(e.file)!==e.file||!Number.isFinite(e.modified)||
       !Number.isSafeInteger(e.bytes)||e.bytes<=0)return reject('local-episode-record');
    const stat=await identity(path.join(t.dir,e.file));
    if(!stat||!matchesFile(stat,e)||inodes.has(stat.dev+':'+stat.ino))return reject('local-file-identity');
    if(stat.nlink!==1)return reject('local-file-links');
    inodes.add(stat.dev+':'+stat.ino);files.add(e.file);expected.delete(e.epId);
  }
  if(expected.size||files.size!==authority.length)return reject('episode-id-mismatch');
  await checkPath(root,t.dir);
  if((await fs.readdir(t.dir)).some(n=>/\.part(?:\.mp4)?$/i.test(n)||
      (/\.mp4$/i.test(n)&&!files.has(n))))return reject('local-file-unregistered');
  const file=path.join(t.dir,fileName(t.library.season));
  const checked=await verifiedFile(root,file,record);
  if(!checked)return reject('archive-record-identity');
  // 仅由外层已核验的未发表 prepared 事务提供原始快照。候选只追加新文件，绝不覆盖旧链接。
  if(checked.stat.nlink!==1&&!(checked.stat.nlink===2&&Buffer.isBuffer(preparedOriginal)&&
      checked.data.equals(preparedOriginal)))return reject('archive-file-links');
  const original=JSON.parse(checked.data);
  if(original.finished!==t.finished||(!unknown&&original.finished!==detail.finished))return reject('completion-conflict');
  if(original.complete!==false||original.lastVerifiedAt!==0||
     original.totalEpisodes!==detail.totalEpisodes||original.numberStart!==1||
     original.episodes?.length!==authority.length||original.merged)return reject('archive-structure');
  const refs={};
  if(!original.images||typeof original.images!=='object'||Array.isArray(original.images))return reject('archive-images');
  for(const [k,v] of Object.entries(original.images)){
    if(!['poster','seriesPoster','seasonPoster','fanart','seasonNfo','tvshowNfo'].includes(k)||
        typeof v!=='string'||!v||path.isAbsolute(v))return reject('archive-images');
    const absolute=path.resolve(t.library.seriesDir,v),rel=path.relative(root,absolute);
    if(!rel||path.isAbsolute(rel)||rel.split(path.sep).includes('..'))return reject('archive-images');
    await checkPath(root,path.dirname(absolute));
    if(!(await identity(absolute))?.isFile())return reject('archive-images');
    refs[k]=rel;
  }
  if(missingArt(root,t,refs,settings).length)return reject('archive-required-art');
  const old=await prepareArchive({root,owners,refs,excluded});
  if(!old||old.archive!=='ok'||hash(serialize(old.doc))!==record.digest)return reject('archive-canonical-old');
  const checkedRoster={total:detail.totalEpisodes,first:1,complete:ended&&detail.subscriptionComplete,
    gapLabel:clean(detail.gapLabel),finished:original.finished,completionEvidence:completion,rows:authority,at:proof.checkedAt};
  // 同一canonical序列化器用克隆记录形成候选，真实任务此时不变。
  const shadow={...t,archiveList:checkedRoster,archiveRecord:{...record,updatedAt:proof.checkedAt}};
  const proposed=await prepareArchive({root,owners:[shadow],refs,excluded});
  if(!(now()-proof.checkedAt>=0&&now()-proof.checkedAt<=30000))return reject('source-age');
  if(!proposed||proposed.archive!=='stale'||(!ended&&proposed.doc.complete))return reject('archive-canonical-new');
  const unchangedKeys=Object.keys(original).filter(k=>!['complete','gapLabel','lastVerifiedAt','updatedAt'].includes(k));
  if(unchangedKeys.some(k=>JSON.stringify(original[k])!==JSON.stringify(proposed.doc[k]))||
     JSON.stringify(Object.keys(original))!==JSON.stringify(Object.keys(proposed.doc)))return reject('archive-canonical-new');
  const before=legacyTaskFingerprint(t),sourceSignature={...checkedRoster,at:0};
  const revision=hash(JSON.stringify([before,record,sourceSignature]));
  return {revision,checkedAt:proof.checkedAt,owner:t,signature:before,file,oldRecord:structuredClone(record),
    oldBytes:checked.data,newBytes:Buffer.from(serialize(proposed.doc)),roster:checkedRoster,
    complete:proposed.doc.complete,updatedAt:proof.checkedAt};
}

// 资料完整度独立于全季是否已完结，缺集本身不会触发反复补档。
export async function inspectSeasonArchive({root,owners,settings,excluded,ffmpeg,organizing=false}){
  const prepared=await prepareArchive({root,owners,excluded,ffmpeg,organizing});
  if(!prepared)throw fail('BAD_INPUT','请选择已归档的分集');
  const {t,refs,archive}=prepared;
  const missing=missingArt(root,t,refs,settings);
  if(archive!=='ok')missing.push('archive');
  return {refs,missing,archive};
}

// 仅供持有本季维护锁的巡检调用。重新认领原档案的文件身份，不写档案。
// 普通验档、合并、删除仍使用原来的严格身份校验。
export async function rebindSeasonArchive({root,owners,settings,excluded,ffmpeg}){
  const p=await prepareArchive({root,owners,excluded,ffmpeg});
  if(!p||missingArt(root,p.t,p.refs,settings).length)return null;
  const {t,old,file,existing,doc,target,preserved}=p;
  const transfer=p.archive==='ok'&&Object.keys(preserved).length>0;
  if(!transfer&&p.archive!=='conflict')return null;
  if(transfer&&(!doc.complete||!existing.complete||!p.use?.complete||p.use!==old.archiveList||
      p.use.at!==doc.lastVerifiedAt||p.use.at!==existing.lastVerifiedAt||p.use.rows.length!==doc.episodes.length||
      old.editor||versionedArchiveInfo(path.basename(file))||owners.some(o=>o.partialOrderHandoff||
        (o!==old&&o.archiveList)||o.episodes.some(e=>e.provisional||e.numberConflict))))return null;
  if(!existing||owners.filter(x=>x.archiveRecord).length!==1||old.recovered||
      !/^[a-f0-9]{64}$/.test(existing.digest)||!Number.isSafeInteger(existing.bytes)||
      existing.bytes<=0||existing.bytes>maxArchive||!Number.isFinite(existing.modified)||
      existing.path!==file||hash(serialize(doc))!==existing.digest)return null;
  // 保守恢复：当前档案登记的每一集都必须有完整的本地单集证明。
  // 来源目录明确缺集与现有档案是否完整是两个概念；不补写目录、不改变完结证据。
  if(!doc.groupId||!Number.isInteger(doc.season)||doc.season<1||doc.season>999||
      doc.merged||!doc.episodes.length||!Number.isSafeInteger(doc.totalEpisodes)||
      doc.totalEpisodes<doc.episodes.length||
      owners.some(x=>!x.library||archiveGroup(x)!==doc.groupId||x.library.season!==doc.season||
        x.recovered||x.mergeOnly))return null;
  const partial=doc.totalEpisodes>doc.episodes.length;
  if(partial && (doc.complete!==false||existing.complete!==false))return null;
  // 老版本可能只归档单一任务已有的分集，从未登记官方目录。
  // 原登记的合法集号可以有空位；仅恢复现有档案身份，不推断缺集身份或来源完结。
  const legacy=partial&&p.use===undefined&&owners.length===1&&!Object.hasOwn(owners[0],'archiveList');
  if(legacy){
    const owner=owners[0];
    if(owner.status!=='done'||owner.totalEpisodes!==doc.totalEpisodes||owner.merge||owner.replacement||
        owner.merged?.status!=='none'||doc.numberStart!==1||doc.lastVerifiedAt!==0||
        existing.lastVerifiedAt!==0||doc.gapLabel!==''||
        owner.episodes.length!==doc.episodes.length||
        !doc.episodes.every(r=>Number.isSafeInteger(r.number)&&r.number>=1&&r.number<=doc.totalEpisodes)||
        owner.episodes.some(e=>e.status!=='done'||e.superseded||e.inMerged||e.retainedFile||
          e.replaces||e.restoreStamp||(e.replacesMissing&&(!Array.isArray(e.replacesMissing)||e.replacesMissing.length))))return null;
  }else if(partial && (!p.use||p.use.complete!==false||p.use.total!==doc.totalEpisodes||
      !Number.isSafeInteger(p.use.first)||p.use.first<1||p.use.first!==doc.numberStart||
      !Number.isSafeInteger(p.use.first+doc.totalEpisodes-1)||
      !Array.isArray(p.use.rows)||p.use.rows.length!==doc.episodes.length))return null;
  const rows=new Map(doc.episodes.map(e=>[e.id,e]));
  if(rows.size!==doc.episodes.length||new Set(doc.episodes.map(e=>e.number)).size!==rows.size||
    new Set(doc.episodes.map(e=>e.file)).size!==rows.size)return null;
  // 补集后父任务仍保留失败历史：只有一个实际成功分集才拥有文件。
  // 分季文档使用去重的分集映射，不能拿原始任务条数当作实际分集数。
  // 不以计划文件名认领旧失败项，也不查盘、删除或修改旧失败记录。
  const ids=new Set(),done=new Map(),failed=[];
  for(const owner of owners){
    const seen=new Set();
    for(const e of owner.episodes){
      if(e.superseded)continue;
      const raw=String(e.epId),id=ref(e.epId),r=rows.get(id);
      if(!e.epId||seen.has(raw)||!r||e.inMerged||r.status!=='ready'||
          excluded?.(owner.source,owner.seriesId,e.epId)||
          !Number.isSafeInteger(e.number)||e.number<1||r.number!==e.number)return null;
      seen.add(raw);
      if(e.status==='failed'){
        if(e.bytes!==0||e.modified!=null||e.retainedFile||e.replaces||e.restoreStamp||
            (e.replacesMissing&&(!Array.isArray(e.replacesMissing)||e.replacesMissing.length))||owner.replacement)return null;
        failed.push({owner,e,raw});
        continue;
      }
      if(e.status!=='done'||ids.has(id)||done.has(raw)||
          !Number.isSafeInteger(e.bytes)||e.bytes<=0||r.bytes!==e.bytes||!Number.isFinite(e.modified)||
          r.file!==e.file||(legacy&&clean(e.name)!==r.name)||!await valid(t.dir,e))return null;
      ids.add(id);
      done.set(raw,{owner,e});
    }
  }
  if(ids.size!==rows.size)return null;
  if(failed.length||partial){
    // 新增的两类严格恢复都只接受已终止的单集记录；旧替换关系有歧义时仍拒绝。
    if(owners.some(o=>!['done','failed'].includes(o.status)||!o.episodes.length||o.episodes.some(e=>e.superseded))||
        [...done.values()].some(d=>d.owner.status!=='done'))return null;
  }
  if(failed.length){
    // 真正缺集、不同ID/编号/路径、同一任务内的重复以及两个成功所有者仍然不能恢复。
    for(const {owner,e,raw} of failed){
      const success=done.get(raw);
      if(!success||success.owner===owner||success.e.number!==e.number||
          e.file!==success.e.file)return null;
    }
  }

  if(transfer&&!p.use.rows.every((r,i)=>doc.episodes[i].id===ref(r.id)&&doc.episodes[i].number===r.number))return null;
  if(partial&&!legacy){
    // 原目录本身只能包含全部已登记可用集，不许用未保存的ID填充或猜测缺失集号。
    const expected=new Set();
    for(const row of p.use.rows){
      const raw=String(row.id),success=done.get(raw),archived=rows.get(ref(row.id));
      if(!row.id||expected.has(raw)||!success||archived?.number!==row.number||
          row.number<p.use.first||row.number>p.use.first+doc.totalEpisodes-1||
          success.e.number!==row.number||clean(row.name)!==archived.name)return null;
      expected.add(raw);
    }
    if(expected.size!==ids.size)return null;
  }

  // 核对完整父目录链、两次独立的安全打开以及文件目录项。
  // 仅允许普通单链接文件，拒绝并发替换；不放松 verifiedFile。
  async function dirs(){
    await checkPath(root,t.dir);
    const chain=[root];
    for(const part of path.relative(root,t.dir).split(path.sep).filter(Boolean))
      chain.push(path.join(chain.at(-1),part));
    const states=await Promise.all(chain.map(f=>fs.lstat(f)));
    return states.every(s=>s.isDirectory())?states:null;
  }
  const sameDir=(a,b)=>b?.isDirectory()&&a.dev===b.dev&&a.ino===b.ino&&
    a.mtimeMs===b.mtimeMs&&a.ctimeMs===b.ctimeMs;
  let first,second;
  try{
    const before=await dirs();
    if(!before)return null;
    first=await openRegular(root,file);
    const st=first.stat;
    if(st.nlink!==1||st.size!==existing.bytes)return null;
    if(transfer?!sameFile(p.stat,st):
        (st.dev===existing.dev&&st.ino===existing.ino&&st.mtimeMs===existing.modified))return null;
    const b=Buffer.alloc(st.size);
    if((await first.handle.read(b,0,b.length,0)).bytesRead!==b.length||
       hash(b)!==existing.digest)return null;
    const original=JSON.parse(b);
    if(original.format!=='aikanduanju/season'||original.version!==1||
       original.source!==doc.source||original.seriesId!==doc.seriesId||
       original.groupId!==doc.groupId||original.season!==doc.season)return null;
    second=await openRegular(root,file);
    if(!sameFile(st,second.stat)||second.stat.nlink!==1)return null;
    const copy=Buffer.alloc(st.size);
    if((await second.handle.read(copy,0,copy.length,0)).bytesRead!==copy.length||
        !copy.equals(b))return null;
    const after=await dirs();
    if(!after||before.length!==after.length||!before.every((s,i)=>sameDir(s,after[i])))return null;
    const checks=await Promise.all([first.handle.stat(),second.handle.stat(),fs.lstat(file)]);
    if(!checks.every(s=>s.nlink===1&&sameFile(st,s)))return null;
    if(old.archiveRecord!==existing)return null;
    if(transfer){
      // 已有登记与原件完全吻合，只移动任务索引中的归属。单集历史和磁盘文件原样保留。
      const prior=target.libraryData,updated={...prior,...preserved};
      return {result:{refs:p.refs,missing:[],archive:'ok'},
        apply(){
          if(old.archiveRecord!==existing||old.archiveList!==p.use||target.archiveRecord||target.archiveList||
             target.libraryData!==prior||archiveOwner(owners)!==target)return false;
          target.libraryData=updated;target.archiveRecord=existing;target.archiveList=p.use;
          delete old.archiveRecord;delete old.archiveList;
          return true;
        },
        rollback(){
          if(target.archiveRecord!==existing||target.archiveList!==p.use||target.libraryData!==updated)return;
          target.libraryData=prior;delete target.archiveRecord;delete target.archiveList;
          old.archiveRecord=existing;old.archiveList=p.use;
        }};
    }
    // 先返回纯候选；关闭安全文件句柄的 await 不得提前暴露新登记给其他季的全局快照。
    const next={...existing,dev:st.dev,ino:st.ino,modified:st.mtimeMs};
    return {result:{refs:p.refs,missing:[],archive:'ok'},
      apply(){if(old.archiveRecord!==existing)return false;old.archiveRecord=next;return true;},
      rollback(){if(old.archiveRecord===next)old.archiveRecord=existing;}};
  }catch{return null;}
  finally{await second?.handle.close().catch(()=>{});await first?.handle.close().catch(()=>{});}
}

async function matchingNfo(root,owners,t,before,after,fillOnly=false){
  const files=[],lib=t.library;
  // 只同步仍能由旧数据逐字重现的 NFO。剪辑、第三方编辑和其他季的资料不参与替换。
  const targets=[];
  if(t.dir!==lib.seriesDir)targets.push([path.join(t.dir,'season.nfo'),lib.season]);
  if(lib.season===1&&!t.editor)targets.push([path.join(lib.seriesDir,'tvshow.nfo'),undefined]);
  if(t.editor?.season?.title)before.title=after.title=t.editor.season.title.value;
  for(const [file,season] of targets){
    const rows=owners.flatMap(o=>o.metadata||[]).filter(r=>r.path===file);
    if(rows.length!==1)continue;
    const current=await registeredFile(root,rows[0],512*1024).catch(()=>null);
    if(!current)continue;
    const text=current.data.toString();
    let data;
    const matches=text===nfo(before,lib.seriesName,season);
    if(fillOnly && !matches){
      // 旧版生成的 NFO 可能先有 genre，后加 outline、tag，或属于同季较早的任务。
      // 校验逐行内容完全一致，仅在闭合标签前插入缺项，不重新序列化原字段。
      const lines=value=>value.split("\n").sort().join("\n");
      const candidates=[before,...owners.filter(t=>!t.mergeOnly).map(t=>({...t.libraryData,title:t.title}))];
      if(!candidates.some(row=>lines(text)===lines(nfo(row,lib.seriesName,season))))continue;
      const addition={};
      for(const key of ["year","score"])if(after[key] && after[key]!==before[key])addition[key]=after[key];
      const end=season?"</season>\n":"</tvshow>\n";
      if(!text.endsWith(end))continue;
      const extras=nfo(addition,lib.seriesName,season).split("\n")
        .filter(line=>line.startsWith("  <year>")||line.startsWith("  <rating>"))
        .filter(line=>!text.includes(line.startsWith("  <year>")?"<year>":"<rating>"));
      if(!extras.length)continue;
      data=Buffer.from(text.slice(0,-end.length)+extras.join("\n")+"\n"+end);
    }else{
      if(!matches)continue;
      data=Buffer.from(nfo(after,lib.seriesName,season));
    }
    if(!data.equals(current.data))files.push({...current,next:data});
  }
  return files;
}

export function nfoUpdates(root,owners,previous){
  const t=archiveTask(owners);
  return matchingNfo(root,owners,t,{...previous.libraryData,title:t.title},{...t.libraryData,title:t.title});
}

// 同季旧下载写出的简介可能落后于补集任务。只有同剧官网、本季 JSON 和当前索引三者
// 均指向同一简介，且旧 NFO 可以从该季旧任务重现，才允许单独确认同步这两个节点。
export async function seasonPlotChange(root,owners,expected){
  const t=archiveTask(owners),lib=t?.library;
  if(!lib || !expected || t.libraryData?.desc!==expected || t.dir===lib.seriesDir ||
     !owners.some(o=>o.libraryData?.desc&&o.libraryData.desc!==expected))return;
  const archive=owners.findLast(o=>o.archiveRecord)?.archiveRecord;
  if(!archive || archive.path!==path.join(t.dir,registeredName(t,archive)))return;
  const checked=await verifiedFile(root,archive.path,archive);
  if(!checked)return;
  const doc=JSON.parse(checked.data);
  if(doc.format!=='aikanduanju/season'||doc.seriesId!==ref(t.seriesId)||doc.source!==t.source||
     doc.season!==lib.season||doc.desc!==expected)return;
  const file=path.join(t.dir,'season.nfo');
  const rows=owners.flatMap(o=>o.metadata||[]).filter(r=>r.path===file);
  if(rows.length!==1)return;
  const current=await registeredFile(root,rows[0],512*1024).catch(()=>null);
  if(!current)return;
  const text=current.data.toString();
  const lines=xml=>xml.split('\n').sort().join('\n');
  const render=desc=>nfo({...t.libraryData,title:t.title,desc},lib.seriesName,lib.season);
  for(const o of owners){
    const prev=o.libraryData?.desc;
    if(!prev||prev===expected||clean(prev,12000)!==prev||lines(render(prev))!==lines(text))continue;
    let output=text;
    for(const key of ['plot','outline']){
      const pattern=new RegExp('<'+key+'>[^<]+</'+key+'>');
      const value=render(expected).match(pattern)?.[0];
      if(!value||!pattern.test(output))return;
      output=output.replace(pattern,()=>value);
    }
    if(output===text||lines(output)!==lines(render(expected)))return;
    return {file:{...current,next:Buffer.from(output)},change:{field:'seasonNfo',label:'分季 NFO 简介',before:prev,after:expected}};
  }
}

// 确认资料时只按原档案逐字段替换。分集 ID、缺口、文件名和完结依据均沿用原件。
export async function writeConfirmedFields({root,owners,changes,commit,save,editor,fillOnly=false}){
  const t=archiveTask(owners),lib=t.library;
  const record=owners.findLast(o=>o.archiveRecord)?.archiveRecord;
  const conflict=()=>fail('PROTECTED','本季档案已变化，请重新核对');
  if(!record || record.path!==path.join(t.dir,registeredName(t,record)) ||
    !await verifiedFile(root,record.path,record))throw conflict();
  const archive=await registeredFile(root,record,maxArchive);
  const doc=JSON.parse(archive.data);
  if(doc.format!=='aikanduanju/season'||doc.source!==t.source||
    doc.seriesId!==ref(t.seriesId)||doc.season!==lib.season)throw conflict();
  const before={...t.libraryData,title:t.title},after={...before};
  for(const {field,before:previous,after:value} of changes){
    if(JSON.stringify(doc[field])!==JSON.stringify(previous))throw conflict();
    doc[field]=after[field]=value;
  }
  if(editor)doc.editor=editor;
  doc.updatedAt=Date.now();
  const next=Buffer.from(serialize(doc));
  if(next.length>maxArchive)throw fail('TOO_BIG','本季资料过大');
  const files=[{...archive,next,extra:{updatedAt:doc.updatedAt}}];
  files.push(...await matchingNfo(root,owners,t,before,after,fillOnly));
  await replaceRegistered(root,files,save,commit);
}

export async function writeSeasonArchive(options){
  const prepared=await prepareArchive(options);
  if(!prepared)return null;
  const {old,target,file,existing,doc,use,archive,stat,preserved}=prepared;
  const previousData=target.libraryData;
  if(archive==='conflict')throw fail('BUSY','同名档案已被修改，保留原文件');
  if(archive!=='ok')doc.updatedAt=Date.now();
  const v=versionedArchiveInfo(path.basename(file));
  const before=[...new Set([old,target].filter(Boolean))].map(t=>[t,t.archiveRecord,t.archiveList]);
  async function register(record,undoFile){
    let restored=false;
    function restore(){
      if(restored)return;
      restored=true;
      for(const [t,r,list] of before){
        if(r)t.archiveRecord=r;else delete t.archiveRecord;
        if(list)t.archiveList=list;else delete t.archiveList;
      }
      if(Object.keys(preserved).length)target.libraryData=previousData;
      undoFile?.();
    }
    if(old&&old!==target){delete old.archiveRecord;delete old.archiveList;}
    if(Object.keys(preserved).length)target.libraryData={...previousData,...preserved};
    target.archiveRecord={...record,...(v&&{migrationTxn:v.txn}),complete:doc.complete,lastVerifiedAt:doc.lastVerifiedAt,updatedAt:doc.updatedAt};
    if(use)target.archiveList=use;
    try{await options.save?.(restore);}catch(error){if(!error.indexUncertain)restore();throw error;}
  }
  const nfoFiles=options.nfoFiles||[];
  const commit=record=>nfoFiles.length
    ? replaceRegistered(options.root,nfoFiles,undo=>register(record,undo))
    : register(record);
  if(archive==='ok')await commit(existing);
  else if(stat&&options.save){
    // 已有受管文件保留原目录项直至索引提交。候选记录不能提前污染全局快照。
    const record={...existing,dev:stat.dev,ino:stat.ino};
    const checked=await registeredFile(options.root,record,maxArchive);
    const next=Buffer.from(serialize(doc));
    if(next.length>maxArchive)throw fail('TOO_BIG','本地档案过大');
    await replaceRegistered(options.root,[{...checked,next},...nfoFiles],undo=>register(record,undo));
  }else if(!stat&&options.save&&metadataEnabled(options.root)){
    const bytes=Buffer.from(serialize(doc));
    if(bytes.length>maxArchive)throw fail('TOO_BIG','本地档案过大');
    const {record,tx}=await publishMetadata(options.root,file,bytes,0o644,null,existing);
    try{await commit(record);}
    catch(error){if(!error.indexUncertain)await settleMetadata(tx,false);throw error;}
    await settleMetadata(tx,true);
  }else{
    const record=await publish(options.root,file,serialize(doc),stat);
    try{await commit(record);}
    catch(error){
      if(error.indexUncertain)throw error;
      // 首次创建仅回收仍属于本次发布的原字节、单链接文件。并发改动必须保留。
      const current=await verifiedFile(options.root,file,record);
      if(!stat&&current?.stat.nlink===1&&sameFile(current.stat,await identity(file)))await fs.unlink(file);
      throw error;
    }
  }
  return doc;
}

// 迁移后的时间戳可能变化，使用重建时记录的原始内容摘要；普通任务还需匹配原写入记录。
async function sameArchive(root,t){
  const record=t.recovered?null:t.archiveRecord;
  const name=t.recovered?t.archiveFile||fileName(t.library.season):registeredName(t,record);
  const season=/^aikanduanju-season-(\d{2,3})\.json$/i.exec(name),v=versionedArchiveInfo(name);
  if((v?.season||Number(season?.[1]))!==t.library.season)return false;
  if(v&&t.recovered){
    if(t.archiveSource!=='hongguo'||!t.archiveSeriesId)return false;
    const expected=versionedArchiveMarker(t.archiveSeriesId,v.season,v.txn);
    const marker=await verifiedFile(root,path.join(t.dir,name+'.committed'),null,hash(expected));
    if(!marker||!marker.data.equals(expected))return false;
  }
  return !!await verifiedFile(root,path.join(t.dir,name),record,t.recovered?t.archiveDigest:null);
}

export async function localMergeDetail(root,owners){
  const t=owners.findLast(t=>t.archiveRecord||t.recovered);
  if(!t)return null;
  if(t.recovered?!t.archiveComplete:!t.archiveRecord.complete||!t.archiveList?.complete)return null;
  if(!await sameArchive(root,t))throw fail('BAD_INPUT','本季档案已被修改或移除，请先核对文件');
  const rows=t.recovered?t.episodes.map(e=>({id:e.epId,number:e.number})):t.archiveList.rows;
  if(rows.length<2||!rows.every((e,i)=>e.number===rows[0].number+i))return null;
  return {source:t.source,id:t.seriesId,finished:true,subscriptionComplete:true,totalEpisodes:rows.length,episodes:rows};
}
