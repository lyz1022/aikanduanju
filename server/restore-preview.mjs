// 在线接口只提供预览。真正的替换必须持有独立进程锁，使用离线工具和当次确认。
import path from 'node:path';
import fs from 'node:fs/promises';
import {DatabaseSync} from 'node:sqlite';
import {randomUUID} from 'node:crypto';
import {displayRatings} from './display-ratings.mjs';
import {selectedItems,selectedAudit,selectionCounts,includesMedia,mediaItem,writeSelected} from './restore-selection.mjs';
import {versionedArchiveInfo,versionedArchiveMarker} from './season-archive.mjs';
import {createBackups} from './backup.mjs';
import {createViewing} from './viewing.mjs';
import {createChildRequests} from './child-requests.mjs';
import {acquireLibraryLock,freezeName} from './restore-lock.mjs';
import {absolute,at,control,databaseReport,directory,idOf,inspectDb,inventory,isChild,json,
  locations,media,need,pendingFiles,read,relative,sha,stamp,syncDir,taskRows,write} from './backup-files.mjs';

const dbName='hongguo.db',taskName='downloads/tasks.json',ttl=600000;
const proof=Symbol('offline');
const signature=value=>sha(json(value));
const records=t=>[...(t.metadata||[]),t.archiveRecord].filter(Boolean);
const scope=t=>[t.source,t.seriesId,t.library?.season,t.library?.groupId,t.dir];
const videoKey=t=>[t.id,t.dir,t.episodes.map(e=>[e.epId,e.number,e.status,e.file,e.bytes,e.superseded,e.inMerged]),
  t.merged?.status,t.merged?.file,t.merged?.bytes];
const tasksAt=async root=>{
  const file=absolute(root,taskName);
  return taskRows(await at(file)?(await read(root,file)).bytes:null);
};
async function verifyVideos(root,tasks){
  const {videos}=locations(root,tasks);
  const sizes=new Map(),folders=new Map();
  for(const t of tasks)for(const ep of [...t.episodes,t.merged]){
    if(ep?.status!=='done'||ep.superseded||ep.inMerged||!ep.file)continue;
    const file=path.join(t.dir,ep.file);
    need(videos.has(relative(root,file))&&Number.isSafeInteger(ep.bytes)&&ep.bytes>0);
    need(!sizes.has(file)||sizes.get(file)===ep.bytes);
    sizes.set(file,ep.bytes);
    if(!folders.has(t.dir))folders.set(t.dir,await directory(root,t.dir));
  }
  let missing=0;
  const hash=[];
  const rows=[...sizes];
  for(let offset=0;offset<rows.length;offset+=32){
    const states=await Promise.all(rows.slice(offset,offset+32).map(async ([file,size])=>{
      const st=await at(file);
      if(st)need(st.isFile(),'视频路径不再是普通文件');
      if(!st||Number(st.size)!==size)missing++;
      return [file,st?stamp(st):null];
    }));
    hash.push(...states);
  }
  for(const [folder,prior] of folders)need(prior===await directory(root,folder));
  return {videoCount:sizes.size,mediaMismatch:missing,videoHash:signature(hash)};
}
function forSeason(data,taskId){
  const item=data.tasks.find(t=>t.id===taskId);
  need(item?.library&&item.dir&&!item.recovered&&item.source!=='archive','此季没有可复核的应用档案');
  const key=signature(scope(item));
  return data.tasks.filter(t=>signature(scope(t))===key);
}
function applicable(root,t,record){
  if(!record.path||!media(record.path))return false;
  const file=record.path,dir=path.dirname(file);
  if(!isChild(root,file))return false;
  if(dir===t.dir&&t.dir!==t.library?.seriesDir)return true;
  const n=String(t.library?.season).padStart(2,'0');
  return dir===t.library?.seriesDir&&(path.basename(file).startsWith('season'+n+'-poster.')||
    path.basename(file).startsWith('aikanduanju-season-'+n+'.'));
}
const stampOf=async(root,name)=>{
  const file=absolute(root,name),parent=await directory(root,path.dirname(file));
  const st=await at(file);
  if(!st)return {path:name,parent,absent:true};
  const info=await read(root,file,{hashOnly:true,max:2**32});
  return {path:name,parent,stamp:info.stamp,digest:info.digest,identity:idOf(st),links:info.links};
};

// 观看用量与逐剧明细来自同一事务，需一并保留。恢复历史进度不能重置今日额度或复活旧申请。
const managementTables=['family_audit','backup_policy'];
const counters=['viewing_days','viewing_titles'];
const retainedTables=[...managementTables,...counters,'child_view_requests'];
function incompatibleUsage(saved,live){
  const tables=['viewing_policy',...counters];
  const count=report=>tables.filter(name=>report.tables[name]).length;
  const before=count(saved),current=count(live);
  // 仅允许整套缺省的早期版本向前兼容。单表缺失、现库缺表均不能用旧数字顶替。
  if((before||current)&&(current!==tables.length||before&&before!==tables.length))return '观看用量表不完整，请先核对';
  if(saved.tables.child_view_requests&&!live.tables.child_view_requests)return '当前库缺少儿童申请记录表，请先核对';
}
function expectedAudit(saved,live){
  const tables={...saved.tables};
  for(const name of retainedTables){
    if(managementTables.includes(name))need(!!tables[name]===!!live.tables[name],'恢复库的管理表版本不一致');
    if(live.tables[name])tables[name]=live.tables[name];
  }
  // 旧点可能完全没有观看功能。只允许补建空策略表，有实际策略差异仍由权限检查阻止。
  if(!tables.viewing_policy&&live.tables.viewing_policy?.n===0)tables.viewing_policy=live.tables.viewing_policy;
  // 与 databaseReport 的 sqlite_schema ORDER BY name 保持一致，包含本次补建的表。
  return {...saved,tables:Object.fromEntries(Object.keys(tables).sort().map(name=>[name,tables[name]]))};
}
function keepAudit(candidate,current,expected){
  const source=new DatabaseSync(current,{readOnly:true});
  let target;
  try{
    source.exec('PRAGMA trusted_schema=OFF;BEGIN');
    target=new DatabaseSync(candidate);
    target.exec('PRAGMA trusted_schema=OFF;BEGIN IMMEDIATE');
    const schema=(db,name)=>db.prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name=?").get(name)?.sql;
    // 仅在独占候选库中复用应用自己的建表语句，不能把备份或原库的 SQL 当成迁移脚本执行。
    if(schema(source,'viewing_days')&&!schema(target,'viewing_days'))createViewing({db:target});
    if(schema(source,'child_view_requests')&&!schema(target,'child_view_requests'))createChildRequests({db:target});
    for(const table of retainedTables){
      need(schema(source,table)===schema(target,table));
      if(!schema(source,table))continue;
      target.exec('DELETE FROM "'+table+'"');
      const rows=source.prepare('SELECT * FROM "'+table+'"');
      rows.setReadBigInts(true);
      let insert;
      for(const row of rows.iterate()){
        const values=Object.values(row);
        insert??=target.prepare('INSERT INTO "'+table+'" VALUES('+values.map(()=>'?').join(',')+')');
        insert.run(...values);
      }
    }
    need(signature(databaseReport(target))===signature(expected),'恢复候选库的记录不符');
    target.exec('COMMIT');
  }finally{target?.close();source.close();}
}
function validateVersion(expected,stored){
  const version=s=>/^(\d+\.\d+)\.\d+(?:[-+][A-Za-z0-9.-]+)?$/.exec(s)?.[1];
  need(version(expected)&&version(expected)===version(stored),'恢复点版本不兼容，请先用对应版本隔离复核');
}
export function createRestore({api,db,dataDir,backupDir,version,sources,knownMature,now=Date.now,[proof]:locked=false}){
  const root=path.resolve(dataDir),marker=path.join(root,freezeName);
  const requireLock=()=>need(locked,'必须停止应用并使用离线恢复命令');
  async function point(id){
    const result=await api.verify(id);
    validateVersion(version,result.point.version);
    need(result.manifest.root===root,'原媒体挂载路径与当前配置不一致');
    return result;
  }
  async function rehearse(id,target){
    const {manifest,dir,digest}=await point(id);
    const source=path.join(dir,'payload');
    const real=await fs.realpath(target),outside=await fs.realpath(backupDir),input=await fs.realpath(root);
    need(path.isAbsolute(target)&&path.resolve(target)===target&&real!==outside&&real!==input&&
      !isChild(outside,real)&&!isChild(input,real),'必须使用独立的空目录');
    const st=await at(target);
    need(st?.isDirectory()&&(await fs.readdir(target)).length===0);
    const identity=await directory(target);
    await write(target,path.join(target,freezeName),json({schema:1,phase:'rehearsal',id,digest}));
    for(const ref of manifest.files){
      need(identity===await directory(target));
      const item=await read(source,absolute(source,ref.path),{privateOnly:true});
      need(item.digest===ref.digest);
      const to=absolute(target,ref.path);
      await write(target,to,item.bytes);
      need((await read(target,to,{privateOnly:true,hashOnly:true})).digest===ref.digest);
    }
    const restored=inspectDb(path.join(target,dbName)),data=await tasksAt(target);
    need(signature(restored)===signature(manifest.audit));
    const mediaCheck=await verifyVideos(root,data.tasks);
    const details={accounts:restored.tables.users.n,subscriptions:restored.tables.subscriptions.n,
      exclusions:restored.excluded,history:restored.tables.history.n,tasks:data.tasks.length,queue:data.queue?.length||0,
      archives:manifest.files.filter(r=>r.path.includes('aikanduanju-season-')&&r.path.endsWith('.json')).length,
      artwork:manifest.files.filter(r=>/\.(?:jpe?g|webp|png)$/i.test(r.path)).length};
    return {id,digest,...details,...mediaCheck,missing:manifest.missing.length,pending:manifest.pending,
      matches:!manifest.pending&&!manifest.missing.length&&!mediaCheck.mediaMismatch,frozen:true};
  }

  function visible(prior,live,{adult=false,permit,taskId}){
    const choices=[],seen=new Set(),rated=displayRatings([...live.tasks,...prior.tasks],knownMature,sources);
    // 管理日备并不授予其他人的片单。旧点里的剧名仅在同一任务、同季仍归本人时可见。
    const held=new Map(),present=new Set();
    if(permit)for(const current of live.tasks){
      if(!current.library||current.recovered)continue;
      const key=signature(scope(current));
      held.set(current.id,key);
      // 同一季可能由补集任务或独立合并片持有。仅剩任务外壳、已清除的季不能再展示。
      const complete=e=>e?.status==='done'&&e.file&&e.bytes>0;
      if(complete(current.merged)||!current.mergeOnly&&current.episodes.some(e=>complete(e)&&!e.inMerged&&!e.superseded))
        present.add(key);
    }
    for(const task of prior.tasks){
      if(!task.library||task.recovered||!records(task).some(r=>applicable(root,task,r)))continue;
      const key=signature(scope(task));
      if(seen.has(key)||(!adult&&rated.rated(task)?.adult))continue;
      if(permit&&(held.get(task.id)!==key||!present.has(key)||!permit(task)))continue;
      seen.add(key);
      const title=task.library.seriesName||task.title;
      const safe=typeof title==='string'&&!/(https?:|[\\/]|token=|password=)/i.test(title)?title.slice(0,100):'本地短剧';
      choices.push({id:task.id,label:safe+' · 第 '+Number(task.library.season)+' 季'});
    }
    if(taskId!=null)need(choices.some(c=>c.id===taskId),'请选择可见的分季');
    return choices;
  }
  // 在线只需生成交接白名单。备份摘要随恢复码单独绑定，不能凭此跳过停服后的全量核对。
  async function prepare(id,options={}){
    need(!locked&&!await at(marker),'上一笔恢复尚未复核');
    const {point:summary,manifest,dir}=await api.metadata(id);
    validateVersion(version,summary.version);
    need(summary.kind==='daily'&&manifest.root===root&&!summary.pending&&!summary.missing,
      '请选择挂载路径一致、资料完整的日备');
    const indexes=manifest.files.filter(f=>f.path===taskName);
    need(indexes.length<=1&&(!manifest.files.some(f=>f.path==='downloads/.tasks-initialized')||indexes.length));
    const index=indexes[0],raw=index&&await read(dir,path.join(dir,'payload',taskName),{privateOnly:true});
    need(!raw||raw.digest===index.digest&&raw.bytes.length===index.size,'恢复点的任务清单无法核实');
    const prior=taskRows(raw?.bytes??null),live=await tasksAt(root);
    return {id,digest:summary.digest,choices:visible(prior,live,options)};
  }
  async function inspect(id,{taskId,adult=false,permit,scope:mode,items,pointDigest}={}){
    const custom=mode==='custom';
    need(custom?locked&&taskId===undefined:items===undefined&&(mode===undefined||mode===(taskId==null?'library':'season')),
      '恢复范围与选择不符');
    const selected=custom?selectedItems(items):null;
    need(!await at(marker),'上一笔恢复尚未复核');
    const {dir,manifest,digest,point:summary}=await point(id);
    need(!pointDigest||pointDigest===digest,'备份清单已变化，请退出并重新选择恢复点');
    const source=path.join(dir,'payload'),prior=await tasksAt(source),live=await tasksAt(root);
    const season=taskId!=null;
    const choices=locked?[]:visible(prior,live,{adult,permit,taskId});
    const from=season?forSeason(prior,taskId):prior.tasks,to=season?forSeason(live,taskId):live.tasks;
    if(season)need(signature(scope(from[0]))===signature(scope(to[0]))&&signature(from.map(videoKey))===signature(to.map(videoKey)),
      '本季度的目录或分集已变化，不能套用历史档案');
    const dbFile=path.join(root,dbName),ds=await at(dbFile);
    need(ds?.isFile()&&ds.nlink===1n);
    const audit=db?databaseReport(db):inspectDb(dbFile);
    const blockers=[];
    const expected=custom?selectedAudit(selected,manifest.audit,audit,blockers):season?audit:expectedAudit(manifest.audit,audit);
    const inv=await inventory(root,live);
    const pending=manifest.pending||audit.unsettled||await pendingFiles(root,inv.names.map(path=>({path})));
    const videos=await verifyVideos(root,custom?live.tasks:from);
    if(pending)blockers.push('存在未完成的文件或索引事务');
    if(videos.mediaMismatch)blockers.push('视频路径或大小有变化');
    if(audit.exclusionHash!==manifest.audit.exclusionHash)blockers.push('手动排除记录已变化');
    const names=new Set(),owned=new Map();
    for(const t of from)for(const record of records(t)){
      if(season&&!applicable(root,t,record))continue;
      if(!record.path||!media(record.path))continue;
      const key=relative(root,record.path);
      names.add(key);
      owned.set(key,record);
    }
    const current=new Map();
    for(const t of to)for(const r of records(t))if(r.path&&media(r.path))current.set(relative(root,r.path),r);
    // 自选只使用白名单附件和数据库，不恢复队列、独立凭据、分集 NFO 或视频。
    const include=name=>custom?name===dbName||names.has(name)&&selected.includes(mediaItem(name)):
      !season||names.has(name);
    const files=manifest.files.filter(r=>include(r.path));
    if(custom){
      need(files.some(f=>f.path===dbName),'所选恢复点缺少数据库');
      if(includesMedia(selected)){
        const identity=t=>signature([scope(t),videoKey(t)]);
        const ids=new Map(to.map(t=>[t.id,t]));
        if(from.some(t=>records(t).some(r=>r.path&&selected.includes(mediaItem(r.path)))&&
            (!ids.has(t.id)||identity(t)!==identity(ids.get(t.id)))))
          blockers.push('所选附件对应的分集、目录或文件身份已变化');
      }
    }
    if(season)need(files.length>0,'此季没有可选的独立附件');
    const stored=new Set(files.map(f=>f.path));
    const incomplete=manifest.missing.filter(include).length;
    if(incomplete)blockers.push('原备份缺少已登记的附件');
    let extra=0;
    if(!season&&!custom){
      const mismatch=incompatibleUsage(manifest.audit,audit);
      if(mismatch)blockers.push(mismatch);
      extra=inv.names.filter(name=>!stored.has(name)&&!name.startsWith('downloads/restore-receipts/')).length;
      if(extra)blockers.push('当前存在备份之外的控制文件或媒体资料');
      if(signature([...locations(root,live.tasks).videos].sort())!==signature([...locations(root,prior.tasks).videos].sort()))
        blockers.push('现有视频清单与备份不同');
      if(signature(live.queue||[])!==signature(prior.queue||[]))blockers.push('下载队列已变化');
      for(const table of new Set([...Object.keys(audit.tables),...Object.keys(manifest.audit.tables)])){
        // 电视账号与登录授权不能回滚。旧库尚无这两张表时，只有双方都没有记录才可兼容。
        // tv_history 和 tv_sessions 仅记录播放进度，仍可在相同授权下恢复。
        const tvAuth=table==='tv_accounts'||table==='tv_logins';
        // 观看限制和片库授权与历史进度分别管理。片库导入标志也不能回退后再次认领。
        const localAuth=table==='viewing_policy'||table==='account_library'||table==='account_library_import';
        const current=audit.tables[table],saved=manifest.audit.tables[table];
        if((tvAuth||localAuth)&&!current?.n&&!saved?.n)continue;
        if(!retainedTables.includes(table)&&(tvAuth||localAuth||/^(?:users|auth_tokens|site_access|shared_progress_import|family_|permissions|offline_recycle_)/.test(table))&&
            current?.digest!==saved?.digest){
          blockers.push('身份、访问权限或备份规则已变化');break;
        }
      }
    }
    const checks=[],changes=[];
    // 版本化档案只有在原提交标记与当前目录、季号和平台身份一致时才能补件。
    // 标记和迁移凭据本身不在可选范围。
    if(custom&&selected.includes('archives')){
      const known=new Map(manifest.files.map(f=>[f.path,f.digest]));
      for(const t of to){
        const file=t.archiveRecord?.path;
        const v=file&&versionedArchiveInfo(path.basename(file));
        if(!v||!stored.has(relative(root,file)))continue;
        const name=relative(root,file)+'.committed',state=await stampOf(root,name);
        checks.push(state);
        if(t.source!=='hongguo'||t.library?.season!==v.season||state.links!==1||known.get(name)!==state.digest||
          state.digest!==sha(versionedArchiveMarker(t.seriesId,v.season,v.txn)))
          blockers.push('分季档案的提交标记缺失或已变化');
      }
    }
    for(const entry of files){
      const name=entry.path;
      const state=await stampOf(root,name);
      checks.push(state);
      if(name===dbName?signature(audit)===signature(expected):state.digest===entry.digest)continue;
      if(name.startsWith('downloads/restore-receipts/'))blockers.push('恢复回执有变化');
      if(entry.role==='episode-nfo')blockers.push('分集 NFO 仅供隔离核对，请在媒体资料中处理差异');
      if(!state.absent&&state.links!==1)blockers.push('目标文件存在其他链接');
      if(media(name)){
        const previous=owned.get(name),currentRecord=current.get(name);
        if(previous?.digest!==entry.digest||!currentRecord||(!state.absent&&(currentRecord.digest!==state.digest||
          currentRecord.ino!=null&&idOf(await fs.lstat(absolute(root,name)))!==idOf(currentRecord))))
          blockers.push('附件归属或手工改动待核实');
        if(season&&live.tasks.some(t=>!to.includes(t)&&records(t).some(r=>r.path===absolute(root,name))))
          blockers.push('附件由其他季共用');
        if((season||custom)&&previous?.digest!==currentRecord?.digest&&name.endsWith('.json'))
          blockers.push('本季档案版本有变化');
      }else if(name.startsWith('downloads/archive-')||name==='downloads/order-pending.json'){
        blockers.push('迁移或改名凭据已变化');
      }
      changes.push({path:name,digest:entry.digest,before:state});
    }
    if(season||custom)checks.push(await stampOf(root,taskName));
    const unique=[...new Set(blockers)];
    const preview={...summary,...(!locked&&{choices}),taskId,scope:custom?'custom':season?'season':'library',
      ...(custom&&{items:selected,counts:selectionCounts(selected,manifest.audit,files,audit,inv.names.filter(include))}),
      missing:changes.filter(r=>r.before.absent).length,
      changed:changes.filter(r=>!r.before.absent).length,extra,incomplete,pending,blocked:!!unique.length,
      reasons:unique,videoCount:videos.videoCount,mediaMismatch:videos.mediaMismatch,checkpointRequired:true,
      revision:signature([digest,id,taskId,selected,checks,audit,videos,inv.names])};
    return {preview,changes,dir,live,prior,checks,expected};
  }
  async function preview(id,options){
    const data=(await inspect(id,options)).preview,expires=now()+ttl;
    return {...data,revision:signature([data.revision,expires]),expires};
  }

  async function confirm(request){
    requireLock();
    const {id,taskId,expires,revision,scope,items,pointDigest}=request;
    const options={taskId,scope,items,pointDigest};
    need(Number.isSafeInteger(expires)&&now()<expires&&expires<=now()+ttl,'恢复预览已过期');
    // 10 分钟只限制用户提交确认。验票后已独占停服锁，大库的两轮核对与检查点可能超过 10 分钟。
    const plan=await inspect(id,options);
    need(!plan.preview.blocked&&signature([plan.preview.revision,expires])===revision&&plan.changes.length>0,'恢复条件已变化或没有需要替换的文件');
    const prior=await api.checkpoint();
    need(!prior.pending,'恢复前检查点仍有待核事务');
    const fresh=await inspect(id,options);
    need(signature([fresh.preview.revision,expires])===revision&&!fresh.preview.blocked,'恢复内容发生变化，请重新预览');
    const changes=fresh.changes;
    if(!changes.some(c=>c.path===taskName)&&changes.some(c=>media(c.path)))
      changes.push({path:taskName,before:await stampOf(root,taskName)});
    const action={id:randomUUID(),point:id,digest:plan.preview.digest,checkpoint:prior.id,checkpointDigest:prior.digest,
      taskId,scope:fresh.preview.scope,...(fresh.preview.items&&{items:fresh.preview.items}),at:now(),phase:'prepared',version,changes};
    return apply(action,fresh.dir,action.scope==='library'?fresh.prior:fresh.live,false,fresh.expected);
  }

  async function receipt(){
    requireLock();
    const bytes=await read(root,marker,{privateOnly:true,max:64*1024*1024});
    const row=JSON.parse(bytes.bytes);
    need(row?.schema===1&&Array.isArray(row.changes)&&row.version===version&&/^[a-f0-9-]{36}$/.test(row.id));
    if(row.scope==='custom'){
      const selected=selectedItems(row.items);
      need(row.taskId===undefined&&row.changes.every(op=>op.path===dbName||
        op.path===taskName&&includesMedia(selected)||media(op.path)&&selected.includes(mediaItem(op.path))));
    }else need(row.items===undefined);
    for(const op of row.changes)need(control(op.path)||media(op.path));
    return {...row,receiptStamp:bytes.stamp};
  }
  async function updateReceipt(row){
    const {receiptStamp,...info}=row;
    const temp=path.join(root,'.aikan-restore-note-'+randomUUID());
    await write(root,temp,json({schema:1,...info}));
    if(receiptStamp)need(stamp(await at(marker))===receiptStamp);
    else need(!await at(marker));
    await fs.rename(temp,marker);
    await syncDir(root);
  }
  async function apply(job,dir,data,reverse,expected){
    // 先在目标所在卷准备每个新文件，按新文件的真实 inode 更新原登记。任务索引在附件之后发布。
    const input=path.join(dir,'payload'),steps=[],bindings=new Map();
    const ordered=job.changes.filter(c=>c.path!==taskName);
    const index=job.changes.find(c=>c.path===taskName);if(index)ordered.push(index);
    let guarded=false;
    try{
      for(const op of ordered){
        need(control(op.path)||media(op.path));
        const dest=absolute(root,op.path);
        need(signature(await stampOf(root,op.path))===signature(op.before));
        if(op.remove){steps.push(op);continue;}
        let bytes;
        if(op.path===taskName){
          for(const task of data.tasks)for(const record of records(task)){
            const binding=bindings.get(record.path);
            if(binding)Object.assign(record,binding);
          }
          bytes=json(data);
        }else{
          const item=await read(input,absolute(input,op.path),{privateOnly:true});
          need(item.digest===op.digest);
          if(!reverse&&job.scope==='custom'&&op.path===dbName){
            // 在用库可能由旧版以 0644 创建。仍要求同一文件、同一目录、单链接与逐字节摘要。
            const live=await read(root,dest);
            need(live.links===1&&live.parent===op.before.parent&&live.stamp===op.before.stamp&&live.digest===op.before.digest);
            bytes=live.bytes;
          }else bytes=item.bytes;
        }
        const temp=path.join(path.dirname(dest),'.aikan-restore-'+randomUUID());
        await write(root,temp,bytes);
        const staged={...op,temp:relative(root,temp),identity:idOf(await at(temp))};
        steps.push(staged);
        if(!reverse&&op.path===dbName){
          if(job.scope==='custom')writeSelected(temp,absolute(input,op.path),job.items,expected);
          else keepAudit(temp,dest,expected);
        }
        const stat=await fs.lstat(temp);
        const checked=await read(root,temp,{privateOnly:true,hashOnly:true});
        if(reverse||op.path!==dbName)need(checked.digest===sha(bytes));
        if(media(op.path))bindings.set(dest,{digest:checked.digest,bytes:stat.size,modified:stat.mtimeMs,dev:stat.dev,ino:stat.ino});
        need(idOf(await at(temp))===staged.identity);
        staged.digest=checked.digest;
      }
      const planned={...job,phase:reverse?'rolling-back':'prepared',changes:steps};
      await updateReceipt(planned);
      guarded=true;
      return await finishPlan(planned);
    }finally{
      if(!guarded)for(const op of steps)if(op.temp){
        const stage=absolute(root,op.temp);
        if(idOf(await at(stage))===op.identity)await fs.unlink(stage);
      }
    }
  }
  async function finishPlan(plan){
    const rollback=plan.phase==='rolling-back';
    for(const op of plan.changes){
      const dest=absolute(root,op.path);
      const before=await stampOf(root,op.path);
      if(signature(before)===signature(op.before)){
        if(op.remove){
          need(rollback&&op.path!==dbName&&op.path!==taskName&&op.before.links===1);
          await fs.unlink(dest);
        }else{
          const tmp=absolute(root,op.temp);
          need(path.dirname(dest)===path.dirname(tmp)&&/^\.aikan-restore-[a-f0-9-]{36}$/.test(path.basename(tmp))&&
            idOf(await at(tmp))===op.identity&&(await read(root,tmp,{privateOnly:true,hashOnly:true})).digest===op.digest);
          need(signature(await stampOf(root,op.path))===signature(op.before));
          await fs.rename(tmp,dest);
        }
      }else need(rollback,'文件已变化，请保留原件和检查点');
      await syncDir(path.dirname(dest));
      const current=await stampOf(root,op.path);
      need(op.remove?current.absent:current.digest===op.digest&&current.identity===op.identity);
      op.after=current;
    }
    for(const op of plan.withdraw||[]){
      const temp=absolute(root,op.temp);
      if(!await at(temp))continue;
      need(rollback&&path.dirname(temp)===path.dirname(absolute(root,op.path))&&
        /^\.aikan-restore-[a-f0-9-]{36}$/.test(path.basename(temp))&&idOf(await at(temp))===op.identity&&
        (await read(root,temp,{privateOnly:true,hashOnly:true})).digest===op.digest);
      await fs.unlink(temp);
      await syncDir(path.dirname(temp));
    }
    const prior=await receipt();
    need(prior.id===plan.id&&prior.phase===plan.phase);
    await updateReceipt({...prior,phase:rollback?'reverted':'applied',changes:plan.changes});
    return review(plan.id);
  }
  async function review(id){
    const tx=await receipt();
    need(id===tx.id&&['reverted','applied'].includes(tx.phase));
    const pointData=await point(tx.point),checkpoint=await point(tx.checkpoint);
    need(tx.digest===pointData.digest&&tx.checkpointDigest===checkpoint.digest);
    for(const op of tx.changes)need(signature(await stampOf(root,op.path))===signature(op.after),
      '恢复后文件已变化，不能放行');
    const tasks=await tasksAt(root),check=await verifyVideos(root,tx.taskId?forSeason(tasks,tx.taskId):tasks.tasks);
    need(!check.mediaMismatch,'视频身份不符，暂不放行');
    const actual=inspectDb(path.join(root,dbName));
    const before=checkpoint.manifest.audit,saved=pointData.manifest.audit;
    const expected=tx.phase==='reverted'||tx.taskId?before:tx.scope==='custom'?
      selectedAudit(tx.items,saved,before):expectedAudit(saved,before);
    need(signature(expected)===signature(actual),'恢复后的数据库记录不符');
    return {id:tx.id,phase:tx.phase,checkpoint:tx.checkpoint,frozen:true,videoCount:check.videoCount,
      verification:signature([tx.receiptStamp,actual,check])};
  }
  async function rollback(id){
    const tx=await receipt();
    need(tx.id===id&&['prepared','applied','rolling-back'].includes(tx.phase));
    const checkpoint=await point(tx.checkpoint);
    need(checkpoint.digest===tx.checkpointDigest);
    if(tx.phase==='rolling-back')return finishPlan(tx);
    const changes=[],withdraw=[];
    for(const op of tx.changes){
      const current=await stampOf(root,op.path);
      if(signature(current)===signature(op.before)){
        // 崩溃前未替换的文件保持原状，撤回本事务的候选。
        if(op.temp){
          const temp=absolute(root,op.temp);
          need(/^\.aikan-restore-[a-f0-9-]{36}$/.test(path.basename(temp))&&idOf(await at(temp))===op.identity&&
            (await read(root,temp,{privateOnly:true,hashOnly:true})).digest===op.digest);
          withdraw.push(op);
        }
        continue;
      }
      need(op.after?signature(current)===signature(op.after):current.identity===op.identity&&current.digest===op.digest,
        '恢复后出现增量，不能回滚');
      if(op.before.absent)changes.push({path:op.path,before:current,remove:true});
      else{
        const old=checkpoint.manifest.files.find(f=>f.path===op.path);
        need(old&&(op.path===dbName||old.digest===op.before.digest));
        changes.push({path:op.path,digest:old.digest,before:current});
      }
    }
    const data=await tasksAt(path.join(checkpoint.dir,'payload'));
    if(changes.some(op=>media(op.path)&&!op.remove)&&!changes.some(op=>op.path===taskName)){
      const index=tx.changes.find(op=>op.path===taskName);
      need(index);
      changes.push({path:taskName,before:index.before});
    }
    return apply({...tx,changes,withdraw},checkpoint.dir,data,true);
  }
  async function release({id,verification}){
    const result=await review(id);
    need(result.verification===verification,'放行凭据已过期');
    const tx=await receipt();
    const directoryName=path.join(root,'downloads','restore-receipts');
    await directory(root,directoryName,true);
    const file=path.join(directoryName,id+'.json');
    need(!await at(file)&&tx.id===id&&stamp(await at(marker))===tx.receiptStamp);
    await fs.rename(marker,file);await syncDir(root);await syncDir(directoryName);
    return {id,phase:tx.phase,frozen:false};
  }
  async function status(){
    requireLock();
    const existing=await at(marker);
    if(!existing)return {...await api.status(),frozen:false};
    const tx=await receipt();
    return {frozen:true,id:tx.id,phase:tx.phase,point:tx.point,checkpoint:tx.checkpoint,scope:tx.scope};
  }
  return {status,prepare,preview,rehearse,confirm,rollback,review,release};
}

// 离线入口仅在互斥锁允许、挂载目录一致时工作。不能把网站中的某个参数变成停服许可。
export async function offlineRestore(options,run){
  const lock=acquireLibraryLock(options.dataDir,true);
  let api;
  try{
    const file=path.join(options.dataDir,dbName);
    const st=await at(file);need(st?.isFile()&&st.nlink===1n);
    need(!Number((await at(file+'-wal'))?.size||0),'存在未合并的 WAL，请先核对停服状态');
    const db=new DatabaseSync(file);
    try{api=createBackups({...options,db,offline:true});}finally{db.close();}
    return await run(createRestore({...options,api,db:null,[proof]:true}));
  }finally{await api?.stop();lock();}
}
