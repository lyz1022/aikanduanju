// 主管理员只收到数量、字节数和一次性确认凭据。视频的归属、路径及回收清单均留在服务端。
import {createHash,randomUUID} from 'node:crypto';
import path from 'node:path';
import {fail} from './errors.mjs';

const key=(source,id)=>JSON.stringify([source,String(id)]);
const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const deny=()=>{throw fail('PROTECTED','仅主管理员可清理其他成员的下载');};
const stale=()=>{throw fail('BUSY','成员、订阅或下载内容已变化，请重新预览');};
const busy=()=>{throw fail('BUSY','播放、下载或资料核验尚未结束，请稍后重试');};
const protect=()=>{throw fail('PROTECTED','含受保护或待核实的视频，已停止清理');};
const input=()=>{throw fail('BAD_INPUT','请核对成员和清理确认信息');};
const recycleRequired=()=>{throw fail('PROTECTED','请先开启对应硬盘的回收区并确认容量充足');};
const safe=Number.isSafeInteger;
const pending=new Set(['running','queued','merging','paused']);

export function createAccountStorage({library,access,offline,downloads,subscriptions}){
  const db=library.db,plans=new Map();
  const refs=db.prepare('SELECT uid,source,series,visible FROM account_library ORDER BY source,series,uid');
  const related=db.prepare(`SELECT a.uid,a.source,a.series,a.visible FROM account_library m
    JOIN account_library a USING(source,series) WHERE m.uid=? ORDER BY a.source,a.series,a.uid`);
  const sub=db.prepare('SELECT source,vod_id,revision FROM subscriptions WHERE owner=? ORDER BY source,vod_id');
  const follows=db.prepare("SELECT vod_id,created_at FROM follows WHERE user_id=? AND source='hongguo' ORDER BY vod_id");
  const target=db.prepare('SELECT role FROM family_roles WHERE uid=?');
  const drop=db.prepare('DELETE FROM account_library WHERE uid=?');
  function authorize(user,uid){
    if(!safe(uid)||uid<=0||!user||!access.primary(user.id)||access.auth(user.token)?.id!==user.id||user.id===uid)deny();
    const record=target.get(uid);
    if(!record||record.role==='admin')deny();
  }
  // 即使对方已从本地观看隐藏，也不能将其引用视为无人持有。
  function references(uid){
    return uid?related.all(uid):refs.all();
  }
  function stamp(uid){
    return digest([access.revision(),references(uid),sub.all(uid),follows.all(uid)]);
  }
  function inventory(uid){
    const titles=new Map(),files=new Map();
    for(const r of references(uid)){
      const k=key(r.source,r.series);
      if(!titles.has(k))titles.set(k,{source:r.source,seriesId:r.series,owners:[],files:[],ids:new Set()});
      titles.get(k).owners.push(r.uid);
    }
    for(const t of downloads.shelfTasks()){
      const row=titles.get(key(t.source,t.seriesId));
      if(!row)continue;
      if(pending.has(t.status)||t.merged?.status==='running')row.busy=true;
      const append=(e,name,id,retained=false)=>{
        if(!name)return;
        if(!t.dir||typeof name!=='string'||path.basename(name)!==name||!safe(e.bytes)||e.bytes<=0){
          row.unsafe=true;return;
        }
        const file=path.resolve(t.dir,name);
        const item=[t.id,file,e.bytes,e.modified,id];
        if(files.has(file)){
          const old=files.get(file);
          if(old.row!==row||old.item[2]!==item[2]||old.item[4]!==item[4])old.row.unsafe=row.unsafe=true;
          return;
        }
        files.set(file,{row,item});
        if(t.recovered||t.archiveSource||retained||e.provisional||t.source==='external'||t.source==='archive')row.unsafe=true;
        if(id!==null){
          if(typeof id!=='string'||!id||row.ids.has(id))row.unsafe=true;
          row.ids.add(id);
        }
        row.files.push(item);
      };
      if(t.merged?.status==='done')append(t.merged,t.merged.file,null);
      if(!t.mergeOnly)for(const e of t.episodes||[]){
        if(e.superseded)append(e,e.retainedFile,e.epId,true);
        else if(e.status==='done'&&!e.inMerged)append(e,e.file,e.epId);
      }
    }
    const sums=new Map(),groups=[],rows=[...titles.values()];
    for(const row of rows){
      const bytes=row.files.reduce((total,f)=>total+f[2],0),shared=row.owners.length>1;
      for(const owner of row.owners){
        const stat=sums.get(owner)||{uid:owner,bytes:0,sharedBytes:0,freeBytes:0,count:0};
        stat.bytes+=bytes;
        if(shared)stat.sharedBytes+=bytes;
        else stat.freeBytes+=bytes;
        stat.count+=row.files.length;
        if(!safe(stat.bytes))protect();
        sums.set(owner,stat);
      }
      if(!uid)continue;
      if(row.busy)busy();
      if(shared)continue;
      if(row.unsafe)protect();
      if(bytes)groups.push({source:row.source,seriesId:row.seriesId,ids:[...row.ids],includeMerged:true});
    }
    return {sums,rows,groups,version:uid&&digest(rows.map(r=>[r.source,r.seriesId,r.files]))};
  }
  function members(rows){
    const {sums}=inventory();
    return rows.map(r=>{
      if(access.primary(r.id))return r;
      const {bytes=0,sharedBytes=0}=sums.get(r.id)||{};
      return {...r,storage:{bytes,sharedBytes}};
    });
  }
  async function preflight(rows){
    if(downloads.migrationStatus?.().frozen)busy();
    for(const {source:s,seriesId:id,owners,files} of rows){
      if(downloads.hasReservedSeason(s,id)||downloads.migrationBlocked?.(s,id))busy();
      if(owners.length===1&&files.length&&(downloads.hasPendingOrder?.(s,id)||offline.seasonProtection(s,id).protectedSeason))protect();
      // 预览和提交都先检查整批的播放/写入锁。真正回收时 offline.confirm 仍会逐季重新加锁复核。
      try{await downloads.withOfflineLock(s,id,()=>{},{skipClean:true});}catch{busy();}
    }
  }
  async function preview(user,body){
    if(!body||Object.keys(body).some(k=>k!=='uid'))input();
    const {uid}=body;
    await library.ready;
    authorize(user,uid);
    const expected=stamp(uid);
    const valid=()=>access.primary(user.id)&&access.auth(user.token)?.id===user.id&&stamp(uid)===expected;
    const {rows,groups,version,sums}=inventory(uid),totals=sums.get(uid);
    if(!totals?.count)throw fail('BAD_INPUT','该成员没有可清空的已下载视频');
    await preflight(rows);
    let move;
    if(groups.length){
      try{move=await offline.action(uid,'preview',{groups},undefined,undefined,valid);}
      catch(e){
        if(!valid())stale();
        if(e.code==='BUSY')busy();
        if(/回收区|回收设置|回收容量/.test(e.message))recycleRequired();
        protect();
      }
      // 原清理接口在从未启用回收区时允许直接删除。管理成员下载必须有回收凭据。
      if(!move?.recycle?.volume||!move.token||move.recycle.released!==0)recycleRequired();
      const count=rows.reduce((n,r)=>n+(r.owners.length===1?r.files.length:0),0);
      if(move.bytes!==totals.freeBytes||move.count!==count)stale();
    }
    if(!valid()||version!==inventory(uid).version)stale();
    const token=randomUUID(),now=Date.now();
    for(const [k,p] of plans)if(p.until<=now||plans.size>=24)plans.delete(k);
    plans.set(token,{uid,login:digest(user.token),expected,version,totals,move,until:now+120000});
    return {...totals,token};
  }
  async function clear(user,body){
    if(body?.confirm!==true||typeof body.token!=='string'||Object.keys(body).some(k=>!['uid','token','confirm'].includes(k)))input();
    const {uid,token}=body;
    authorize(user,uid);
    const p=plans.get(token);
    if(!p||p.uid!==uid||digest(user.token)!==p.login)stale();
    plans.delete(token);
    const valid=()=>access.primary(user.id)&&access.auth(user.token)?.id===user.id&&stamp(uid)===p.expected;
    return library.duringClear(async()=>{
      if(!valid()||Date.now()>=p.until)stale();
      const {rows,version}=inventory(uid);
      if(version!==p.version)stale();
      return subscriptions.withMemberClear(uid,rows,async pause=>{
        await preflight(rows);
        if(!valid()||Date.now()>=p.until||inventory(uid).version!==version)stale();
        if(p.move){
          let result;
          try{result=await offline.action(uid,'confirm',{token:p.move.token},undefined,undefined,valid);}
          catch{throw fail('BUSY','未完成全部回收，请核对回收区和播放状态后重新预览');}
          if(!result?.ok||result.released!==0||result.count!==p.move.count)stale();
        }
        // 保留原订阅、历史和手工排除。回收失败时不移除片单，也不修改成员的订阅。
        if(!valid()||inventory(uid).groups.length)stale();
        db.exec('SAVEPOINT account_clear');
        try{
          pause();
          if(drop.run(uid).changes!==rows.length)stale();
          db.exec('RELEASE account_clear');
        }catch{
          db.exec('ROLLBACK TO account_clear; RELEASE account_clear');
          throw fail('BUSY','未完成成员片单更新，请核对回收区后再试');
        }
        return {ok:true,...p.totals,released:0};
      });
    });
  }
  return {members,preview,clear};
}
