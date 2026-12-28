// 日备只管理当前安装自己的私有命名空间。旧版冷备、发布目录、回收区和视频不在扫描范围。
import fs from 'node:fs/promises';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {fail} from './errors.mjs';
import {withTimeout} from './util.mjs';
import {absolute,at,capture,control,copyIdentity,directory,entries,idOf,inspectDb,isChild,json,locations,media,need,read,
  sha,stamp,syncDir,taskRows,write} from './backup-files.mjs';

const HOUR=3600000;
const transient=new Set(['BUSY','EBUSY','EAGAIN','ESTALE','SQLITE_BUSY','SQLITE_LOCKED','SOURCE_CHANGED']);
const targetWrites=new Set(['repository','stage-create','control-write','database-copy','database-permissions',
  'database-close-wal','attachment-write','manifest-write','publish','publish-sync']);
function capacityFailure(stage,code){
  if(stage==='capacity'&&code==='PROTECTED')return 'limit';
  if(stage==='disk-space'&&code==='PROTECTED')return 'disk';
  // 源文件、快照锁等步骤出现 I/O 异常时，不推断成目标卷已满。
  if(targetWrites.has(stage)){
    if(code==='ENOSPC')return 'disk';
    if(code==='EDQUOT')return 'quota';
  }
}
// 路径、上游文本、SQLite 语句和异常栈一律不进入站点消息、管理响应或日志。
const safeCodes=new Set([...transient,'PROTECTED','TIMEOUT','EIO','EPERM','EACCES','EMFILE','ENFILE','ENOSPC','EDQUOT',
  'EEXIST','ENOENT','ENOTDIR','EISDIR','ELOOP','ENOTEMPTY','EROFS','EXDEV','EINVAL','ENAMETOOLONG','ERR_SQLITE_ERROR']);
function failureCode(error){
  if(error?.backupConflict===true)return 'SOURCE_CHANGED';
  const code=error?.code;
  if(code==='ERR_SQLITE_ERROR'&&Number.isInteger(error.errcode)){
    if((error.errcode&255)===5)return 'SQLITE_BUSY';
    if((error.errcode&255)===6)return 'SQLITE_LOCKED';
  }
  return safeCodes.has(code)?code:'UNKNOWN';
}
const DAY=86400000,day=ts=>Math.floor((ts+28800000)/DAY);
const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const pointName=id=>typeof id==='string'&&id.startsWith('point-')&&uuid.test(id.slice(6));
const policy=input=>{
  const {enabled,limitMiB,keep,at}=input||{};
  if(typeof enabled!=='boolean'||!Number.isInteger(limitMiB)||limitMiB<256||limitMiB>262144||
    !Number.isInteger(keep)||keep<1||keep>30||typeof at!=='string'||!/^([01]\d|2[0-3]):[0-5]\d$/.test(at))
    throw fail('BAD_INPUT','请检查备份时间、容量和保留天数');
  return {enabled,limitMiB,keep,at};
};
function brief(m,digest){
  return {id:m.id,kind:m.kind,version:m.version,at:m.at,digest,bytes:m.files.reduce((n,f)=>n+f.size,0),
    files:m.files.length,missing:m.missing.length,pending:m.pending,accounts:m.audit.tables.users.n,
    subscriptions:m.audit.tables.subscriptions.n};
}
async function inventory(root,dir=root,result=new Map(),folders=new Map(),fresh){
  for(const name of await entries(root,dir)){
    const file=path.join(dir,name),st=await at(file);
    need(st?.isDirectory()||st?.isFile()&&st.nlink===1n);
    if(st.isDirectory()){
      folders.set(file,idOf(st));
      await inventory(root,file,result,folders,fresh);
    }
    else{
      const name=path.relative(root,file);
      result.set(name,stamp(st));
      if(fresh)fresh.set(name,{copy:copyIdentity(st),ctime:st.ctimeNs});
    }
  }
  return {list:result,folders};
}
async function cleanOwned(root,identity,list,folders){
  need(await directory(root)===identity);
  for(const [name,stampBefore] of list){
    const file=absolute(root,name);
    const parent=path.dirname(file);
    need(await directory(root,parent)===(parent===root?identity:folders.get(parent)));
    need(await directory(root)===identity&&stamp(await at(file))===stampBefore);
    await fs.unlink(file);
  }
  // 写入在第一份文件之前中断时，也可能已有多层空目录。按完整路径从叶子向上核验。
  for(const [dir,id] of [...folders].sort(([a],[b])=>b.length-a.length)){
    need(await directory(root)===identity&&await directory(root,dir)===id);
    await fs.rmdir(dir);
  }
  need(await directory(root)===identity);
  await fs.rmdir(root);
}
// 仅验证本次新建的私有暂存副本时允许复查。已有恢复点、源资料和删除前的校验仍要求完整指纹。
async function checkPayload(dir,file,entry,list,folders,fresh){
  const key='payload/'+entry.path;
  const check=async()=>{
    const row=await read(dir,file,{privateOnly:true,max:2**32,hashOnly:true});
    need(row.digest===entry.digest&&row.size===entry.size&&row.parent===folders.get(path.dirname(file)),
      '备份附件或摘要不符，不能用于恢复');
    return row;
  };
  const row=await check();
  const observed=fresh?.get(key);
  if(fresh)need(observed&&observed.copy===row.copy);
  if(list.get(key)===row.stamp)return;
  // 仅接受扫描时的 ctime 落后。二次独立打开时，含 ctime 在内的全部属性必须与首次读回一致。
  need(observed&&observed.ctime<BigInt(row.ctime));
  const again=await check();
  need(again.stamp===row.stamp&&again.copy===row.copy);
  list.set(key,again.stamp);
}
// 清单和 READY 在扫描前就读过。仅本次暂存允许 ctime 从初读到扫描、再到最终核验单向更新。
async function checkSeal(dir,identity,name,saved,list,fresh){
  const file=path.join(dir,name),st=await at(file);
  need(saved.parent===identity&&st?.isFile()&&copyIdentity(st)===saved.copy);
  const last=stamp(st),observed=fresh?.get(name);
  if(fresh)need(observed?.copy===saved.copy);
  if(last===saved.stamp&&(!list||list.get(name)===last))return;
  need(observed&&BigInt(saved.ctime)<=observed.ctime&&observed.ctime<=st.ctimeNs&&BigInt(saved.ctime)<st.ctimeNs);
  // 两次分别打开并校验句柄、目录项和字节摘要，任何一次超时或变化都保留暂存点。
  for(let i=0;i<2;i++){
    const row=await withTimeout(read(dir,file,{privateOnly:true,max:saved.size}),5000,'备份清单复核超时');
    need(row.parent===identity&&row.copy===saved.copy&&row.stamp===last&&row.digest===saved.digest);
  }
  list.set(name,last);
}
async function validate(dir,id,owner,full,phase=()=>{},fresh,expectedDigest){
  const identity=await directory(dir),file=path.join(dir,'manifest.json');
  phase('point-manifest');
  const saved=await read(dir,file,{privateOnly:true,max:64*1024*1024});
  const digest=saved.digest;
  if(fresh)need(digest===expectedDigest);
  phase('point-ready');
  const ready=await read(dir,path.join(dir,'READY'),{privateOnly:true,max:128});
  need(ready.bytes.toString()===digest);
  phase('point-manifest');
  const manifest=JSON.parse(saved.bytes);
  need(manifest?.schema===1&&manifest.id===id&&manifest.owner===owner&&
    ['daily','checkpoint'].includes(manifest.kind)&&Array.isArray(manifest.files)&&Array.isArray(manifest.missing));
  let list,folders;
  if(full){
    phase('point-tree');
    ({list,folders}=await inventory(dir,dir,new Map(),new Map(),fresh));
    const target=path.join(dir,'payload');
    need(list.size===manifest.files.length+2);
    const names=new Set(),expectedDirs=new Set();
    phase('point-files');
    for(const entry of manifest.files){
      const name=entry.path;
      const file=absolute(target,name);
      for(let d=path.dirname(file);d!==dir;d=path.dirname(d))expectedDirs.add(d);
      need((control(name)||media(name)||entry.role==='episode-nfo'&&name.endsWith('.nfo'))&&!names.has(name));names.add(name);
      await checkPayload(dir,file,entry,list,folders,fresh);
    }
    // 已发布点多出的空目录可能是外来内容，轮换前必须拒绝。
    need(expectedDirs.size===folders.size&&[...expectedDirs].every(d=>folders.has(d)));
    phase('point-index');
    need(names.has('hongguo.db')&&(!names.has('downloads/.tasks-initialized')||names.has('downloads/tasks.json')));
    const data=taskRows(names.has('downloads/tasks.json')?(await read(dir,path.join(target,'downloads/tasks.json'),{privateOnly:true})).bytes:null);
    const {sidecars}=locations(manifest.root,data.tasks);
    for(const entry of manifest.files)if(entry.role==='episode-nfo')need(sidecars.has(entry.path));
    phase('point-database');
    const audit=inspectDb(path.join(target,'hongguo.db'));
    need(sha(json(audit))===sha(json(manifest.audit)),'备份数据库对账失败');
  }
  phase('point-manifest');
  await checkSeal(dir,identity,'manifest.json',saved,list,fresh);
  phase('point-ready');
  await checkSeal(dir,identity,'READY',ready,list,fresh);
  phase('point-directory');
  need(identity===await directory(dir));
  return {manifest,dir,digest,identity,list,folders,point:brief(manifest,digest)};
}

export function createBackups({db,dataDir,backupDir,version,now=Date.now,inbox,snapshot,isPending,offline=false,log=console.warn,releaseHeld=()=>false}){
  const root=path.resolve(dataDir);
  if(!offline)db.exec('CREATE TABLE IF NOT EXISTS backup_policy(id INTEGER PRIMARY KEY CHECK(id=1), owner TEXT, prefs TEXT, incident TEXT, nextTry INTEGER)');
  if(!offline&&!db.prepare('SELECT 1 FROM backup_policy WHERE id=1').get())
    db.prepare('INSERT INTO backup_policy VALUES (1,?,?,NULL,0)').run(randomUUID(),
      JSON.stringify({enabled:!!backupDir,at:'03:10',keep:7,limitMiB:16384}));
  const row=db.prepare('SELECT owner,prefs,incident,nextTry FROM backup_policy WHERE id=1').get();
  const {owner}=row;
  need(uuid.test(owner));
  let prefs=policy(JSON.parse(row.prefs)),incident=row.incident,nextTry=row.nextTry,
    job,closed=false,started=false,timer,repoId,rootId,lastReview=-Infinity;
  let lastFailure,retries=nextTry?2:0,ticking=false,serial=0;
  function report(kind,stage,code,cleanupCode){
    lastFailure={kind,stage,code,at:now(),...(cleanupCode&&{cleanupCode})};
    try{log(JSON.stringify({event:'backup_failed',...lastFailure}));}catch{}
  }
  const repo=backupDir&&path.join(backupDir,'aikan-v1-'+owner);
  const capacityKey='backup:space';
  const notify=(failure,change)=>{
    if(offline||closed)return;
    const previous=incident&&inbox?.position?.(capacityKey);
    if(!!incident===failure&&(!change||previous===change))return;
    const key=failure?randomUUID():incident;
    db.exec('SAVEPOINT backup_notice');
    try{
      inbox?.record({kind:'storage',reason:'backup',change,incident:key,version:key,sequence:Math.max(1,now()),
        origin:'backup',recovered:!failure,at:now()});
      if(change||previous)inbox?.checkpoint?.(capacityKey,change||'');
      db.prepare('UPDATE backup_policy SET incident=? WHERE id=1').run(failure?key:null);
      db.exec('RELEASE backup_notice');
      incident=failure?key:null;
    }catch(e){db.exec('ROLLBACK TO backup_notice;RELEASE backup_notice');throw e;}
  };
  async function check(create=false){
    need(backupDir&&path.isAbsolute(backupDir)&&path.resolve(backupDir)===backupDir&&backupDir!==path.parse(backupDir).root,
      '请配置独立日备目录并检查挂载');
    const external=await fs.realpath(backupDir),source=await fs.realpath(root);
    need(external!==source&&!isChild(external,source)&&!isChild(source,external),'日备目录必须独立于数据和媒体目录');
    const found=await directory(backupDir);
    need(!rootId||found===rootId);
    rootId??=found;
    if(!await at(repo)){
      need(!repoId);
      if(!create)return false;
      await fs.mkdir(repo,{mode:0o700});
    }
    const st=await at(repo);
    need(st?.isDirectory()&&(st.mode&0o077n)===0n&&(!repoId||idOf(st)===repoId),'请核实日备目录权限及身份');
    repoId??=idOf(st);
    return true;
  }
  // 交接只校验恢复点清单。此入口不作为发布、删除或写回的完整性证明。
  async function metadata(id){
    need(pointName(id)&&await check());
    return validate(path.join(repo,id),id,owner,false);
  }
  async function verify(id){
    need(pointName(id)&&await check());
    return validate(path.join(repo,id),id,owner,true);
  }
  async function points(){
    if(!await check())return [];
    const list=[];
    for(const id of await entries(repo,repo)){
      if(!pointName(id))continue;
      const {point}=await validate(path.join(repo,id),id,owner,false);
      list.push(point);
    }
    return list.sort((a,b)=>b.at-a.at||a.id.localeCompare(b.id));
  }
  async function status(){
    const spaceCause=incident&&lastFailure?.kind==='daily'&&capacityFailure(lastFailure.stage,lastFailure.code);
    const result={configured:!!repo,policy:prefs,busy:!!job,alert:!!incident,
      ...(spaceCause&&{spaceCause}),
      ...(lastFailure&&{lastFailure:{...lastFailure}}),...(prefs.enabled&&nextTry&&{nextTry})};
    if(!repo)return {...result,points:[],overdue:false};
    try{
      const rows=await points();
      const latest=rows.find(p=>!p.pending);
      const overdue=!latest||now()-latest.at>DAY;
      return {...result,points:rows,overdue};
    }catch(error){
      return {...result,error:true,alert:true,overdue:true,points:[],
        lastFailure:{kind:'review',stage:'list',code:failureCode(error),at:now()}};
    }
  }
  async function configure(input){
    need(!offline&&!job&&!closed,'备份执行中，稍后再修改');
    const next=policy(input);
    if(next.enabled)await check();
    need(!job&&!closed);
    db.prepare('UPDATE backup_policy SET prefs=?,nextTry=0 WHERE id=1').run(JSON.stringify(next));
    prefs=next;nextTry=0;retries=0;arm();
    return status();
  }
  async function publish(kind,attempt,guard){
    const phase=stage=>{attempt.stage=stage;};
    phase('repository');
    await check(true);
    phase('list');
    const list=await points();
    if(guard){
      // 除已发布点外，核对上轮遗留的暂存目录。不能把新残留误当成原有目录。
      phase('repository-check');
      const roots=[];
      for(const name of await entries(repo,repo)){
        const st=await at(path.join(repo,name));
        need(st?.isDirectory());
        roots.push([name,stamp(st)]);
      }
      guard.repository({list,roots});
    }
    phase('stage-create');
    const id='point-'+randomUUID(),stage=path.join(repo,'.stage-'+id),dest=path.join(repo,id);
    await fs.mkdir(stage,{mode:0o700});
    const identity=await directory(repo,stage);
    let payloadIdentity;
    try{
      const target=path.join(stage,'payload');
      await fs.mkdir(target,{mode:0o700});
      payloadIdentity=await directory(stage,target);
      const result=await capture({dataDir:root,target,now,snapshot,isPending,limit:prefs.limitMiB*1048576,phase,
        checkSource:guard?.source});
      phase('pending-check');
      if(result.pending&&list.find(p=>p.kind===kind)?.pending)
        throw fail('PROTECTED','上次同类备份仍待核，原恢复点已保留');
      phase('manifest-write');
      const manifest={schema:1,id,owner,kind,version,root,...result};
      const bytes=json(manifest),expectedDigest=sha(bytes);
      await write(stage,path.join(stage,'manifest.json'),bytes);
      await write(stage,path.join(stage,'READY'),Buffer.from(expectedDigest));
      await syncDir(target);await syncDir(stage);
      phase('point-open');
      const fresh=new Map();
      const {point,list:verified}=await validate(stage,id,owner,true,phase,fresh,expectedDigest);
      // 新恢复点可读、无待核事务后才允许替代旧日点。检查点不会触发轮换。
      const remove=[],dates=new Set([day(point.at)]);
      if(kind==='daily'&&!point.pending)for(const old of list)if(old.kind==='daily'&&!old.pending){
        if(dates.has(day(old.at))||dates.size>=prefs.keep)remove.push(old);
        else dates.add(day(old.at));
      }
      phase('capacity');
      const retained=list.filter(p=>!remove.includes(p)).reduce((n,p)=>n+p.bytes,point.bytes);
      need(retained<=prefs.limitMiB*1048576,'备份容量不足，已保留原恢复点');
      phase('point-directory');
      need(!closed&&await check()&&await directory(stage)===identity);
      // 复读另一份文件期间，先通过的文件不能被替换。发布前只接受已核实的最终指纹。
      for(const name of ['manifest.json','READY']){
        phase(name==='READY'?'point-ready':'point-manifest');
        const st=await at(path.join(stage,name));
        need(st?.isFile()&&stamp(st)===verified.get(name)&&copyIdentity(st)===fresh.get(name)?.copy);
      }
      phase('point-directory');
      need(await directory(stage)===identity&&!await at(dest)&&!closed);
      phase('publish');
      await fs.rename(stage,dest);
      attempt.published=true;
      phase('publish-sync');
      await syncDir(repo);
      if(remove.length){
        phase('retention-verify');
        // 删旧点之前保证保留的每一份日点也能完整读回。异常保留现场，不误清其他点。
        for(const old of list)if(old.kind==='daily'&&!old.pending)await verify(old.id);
      }
      for(const old of remove){
        phase('retention-verify');
        const candidate=await verify(old.id);
        need(candidate.digest===old.digest&&candidate.manifest.kind==='daily');
        phase('retention-clean');
        await cleanOwned(candidate.dir,candidate.identity,candidate.list,candidate.folders);
      }
      if(remove.length)await syncDir(repo);
      return point;
    }finally{
      if(!attempt.published)try{
        // 暂存树校验失败时保留凭据，不能把发生异常后重扫到的目录当作可删除清单。
        need(!attempt.stage?.startsWith('point-'));
        need(await check()&&await directory(stage)===identity);
        const {list,folders}=await inventory(stage);
        // 列举源目录时还未复制任何文件。未知文件或被替换的空目录必须留在现场。
        if(attempt.stage==='source-list')
          need(list.size===0&&folders.size===1&&folders.get(path.join(stage,'payload'))===payloadIdentity);
        await cleanOwned(stage,identity,list,folders);
      }catch(error){
        // 清理不完整时保留原错误，不盲目发起下一轮短重试。
        attempt.cleanupCode=failureCode(error);
      }
    }
  }
  function defer(retryable){
    const delay=retryable?[30000,120000][retries]:0;
    retries=delay?retries+1:2;
    nextTry=prefs.enabled?now()+(delay||HOUR):0;
    db.prepare('UPDATE backup_policy SET nextTry=? WHERE id=1').run(nextTry);
  }
  // 一次维护窗口只受理一个日备请求。只允许在复制附件、写清单之前重新建立完整快照。
  // 常规调度仍走原来的延迟策略，恢复前检查点及离线恢复均不能在这里重做。
  async function publishVerified(kind,attempt){
    const reviewing=kind==='daily'&&!offline&&releaseHeld();
    const baseline={};
    function compare(key,value){
      const fingerprint=sha(json(value));
      if(!Object.hasOwn(baseline,key))baseline[key]=fingerprint;
      need(baseline[key]===fingerprint,'备份前后状态已变化，请重新核对');
    }
    const guard=reviewing?{
      repository:value=>compare('repository',value),
      source:value=>{
        need(!closed&&releaseHeld()&&!isPending?.(),'已退出维护或存在待核任务');
        // data_version 覆盖其他连接，total_changes 覆盖本站连接。仅记录指纹，不输出业务数据。
        compare('source',{...value,version:db.prepare('PRAGMA data_version').get().data_version,
          changes:db.prepare('SELECT total_changes() AS n').get().n});
      }
    }:null;
    for(let run=1;;run++){
      try{return await publish(kind,attempt,guard);}
      catch(error){
        if(!error?.backupConflict||!error.sourceChange)throw error;
        const restart=!!guard&&attempt.stage==='source-list'&&!attempt.published&&!attempt.cleanupCode&&
          error.stable===true&&run<3&&!closed&&releaseHeld();
        try{log(JSON.stringify({event:'backup_directory_changed',kind,stage:attempt.stage,run,
          ...error.sourceChange,restart}));}catch{}
        if(!restart)throw error;
        // publish 的 finally 已核对并清理本次私有暂存目录。下一轮重新取得屏障、检查原点和库。
      }
    }
  }
  function schedule(kind){
    if(job||closed)throw fail('BUSY','已有备份在执行，请稍后查看');
    serial++;
    const attempt={};
    job=publishVerified(kind,attempt).then(point=>{
      if(kind==='daily'){
        attempt.stage='record';
        notify(point.pending);
        nextTry=0;retries=0;lastReview=now();
        db.prepare('UPDATE backup_policy SET nextTry=0 WHERE id=1').run();
        if(point.pending)report(kind,'pending-check','PENDING');
        else lastFailure=undefined;
      }else if(lastFailure?.kind==='checkpoint')lastFailure=undefined;
      return point;
    }).catch(error=>{
      const {stage,cleanupCode,published}=attempt,code=failureCode(error);
      report(kind,stage,code,cleanupCode);
      if(kind==='daily'&&!offline&&!closed){
        // 只有发布前且现场清理成功的瞬时故障重试。检查点必须由原操作重新授权。
        const retryable=transient.has(code)||code==='ENOENT'&&
          ['index-read','source-list','source-verify','control-read','attachment-read'].includes(stage);
        defer(!published&&!cleanupCode&&retryable);
        notify(true,capacityFailure(stage,code));
      }
      throw fail('PROTECTED','备份未通过核验，请检查目录、容量或文件状态');
    }).finally(()=>{job=null;arm();});
    return job;
  }
  async function tick(){
    if(!prefs.enabled||!repo||closed||job||offline||ticking||now()<nextTry)return;
    ticking=true;
    // 读取恢复点时可能有手工任务已经完整执行，不能用先前的清单继续派发或报警。
    const config=prefs,revision=serial;
    const stale=()=>closed||!!job||prefs!==config||serial!==revision;
    try{
      const state=await status();
      if(stale()||now()<nextTry)return;
      const recent=state.points.find(p=>p.kind==='daily');
      const current=now(),[h,m]=prefs.at.split(':').map(Number);
      const due=(current+28800000)%DAY>=(h*60+m)*60000;
      if(state.error){
        report('review','list',state.lastFailure.code);
        defer(false);notify(true);
      }else if(!recent||due&&day(recent.at)<day(current)){
        // 失败记录和下次检查由 schedule 统一处理，避免在此重复记账。
        await schedule('daily').catch(()=>{});
      }else if(state.overdue||recent.pending)notify(true);
      else if(current-lastReview>=HOUR){
        const latest=state.points.find(p=>!p.pending);
        if(latest)await verify(latest.id);
        if(stale())return;
        lastReview=current;
        if(lastFailure?.kind==='review')lastFailure=undefined;
        // 重启后旧点仍可读并不代表已能写入新点，空间告警由成功发布的新日备解除。
        if((!lastFailure||lastFailure.kind==='checkpoint')&&!inbox?.position?.(capacityKey))notify(false);
      }
    }catch(error){
      if(!stale()){
        report('review','verify',failureCode(error));
        defer(false);notify(true);
      }
    }finally{ticking=false;}
  }
  function arm(){
    clearTimeout(timer);
    if(!started||closed||offline||!prefs.enabled||!repo||job)return;
    const remaining=nextTry-now();
    timer=setTimeout(checkDue,remaining>0?Math.min(remaining,60000):60000);
    timer.unref?.();
  }
  function checkDue(){tick().catch(()=>{}).finally(arm);}
  function start(){
    if(started||offline||closed||!repo)return;
    started=true;checkDue();
  }
  async function stop(){closed=true;clearTimeout(timer);await job?.catch(()=>{});}
  function checkpoint(){
    if(!offline&&(!repo||!prefs.enabled))return Promise.resolve({skipped:true});
    return schedule('checkpoint');
  }
  return {busy:()=>!!job||ticking,configure,status,run:()=>schedule('daily'),checkpoint,
    verify,metadata,tick,start,stop};
}
