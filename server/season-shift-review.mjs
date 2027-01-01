// 季号调整只接受当前账号检查结果的引用。浏览器不能提交剧号、季号、路径或文件清单。
import {createHash,randomUUID} from 'node:crypto';
import {fail,publicMessage} from './errors.mjs';
import {priorPositions,proveCalendarShift,realignObservation} from './calendar-season-shift.mjs';

const source='hongguo';
export const seasonShiftNotice='平台季号发生变化，请在追剧检查中核对';
const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const blocked=message=>({ok:true,state:'blocked',message});
const expired=()=>blocked('预览已失效或内容有变化，请重新预览');
const invalid=()=>blocked('订阅或平台分季信息已变化，请重新检查更新');

export function createSeasonShiftReview({db,read,followLog,catalog,downloads,now,ratings,seasonTable,
  mayObserve,stopped,busy,cache,protectedId}){
  const tickets=new Map(),editing=new Set(),running=new Map(),errors=new Map();
  const active=(owner,id)=>editing.has(owner+'|'+id);
  const clear=()=>{tickets.clear();errors.clear();};
  // 同账号、同生命周期的订阅和独立追剧才能一起调整。关联同名剧或其他账号不在范围内。
  const logs=followLog?.snapshot&&db.prepare(`SELECT l.kind,l.owner,l.series,l.started,l.info FROM follow_calendar_log l
    WHERE l.source='hongguo' AND CASE WHEN json_valid(l.info) THEN json_extract(l.info,'$.firstId') END=?
    AND ((l.kind='subscription' AND l.owner=? AND EXISTS(SELECT 1 FROM subscriptions s
      WHERE s.owner=l.owner AND s.source=l.source AND s.vod_id=l.series AND s.created_at=l.started))
      OR (l.kind='follow' AND l.owner=? AND EXISTS(SELECT 1 FROM follows f
      WHERE f.user_id=l.owner AND f.source=l.source AND f.vod_id=l.series AND f.created_at=l.started)))
    ORDER BY l.kind,l.series`);
  const subscriptions=db.prepare(`SELECT vod_id,revision,state FROM subscriptions WHERE owner=? AND source='hongguo'
    AND (vod_id=? OR json_extract(state,'$.expectedSeason.parentId')=? OR json_extract(state,'$.seasonNotice')=?)
    ORDER BY vod_id`);
  const changeState=db.prepare(`UPDATE subscriptions SET state=? WHERE owner=? AND source='hongguo'
    AND vod_id=? AND revision=? AND state=?`);
  const changeLog=logs&&db.prepare(`UPDATE follow_calendar_log SET info=? WHERE kind=? AND owner=? AND source='hongguo'
    AND series=? AND started=? AND info=?`);

  function detect(row,before,table,adult){
    if(!before||before.firstId!==table.firstId)return;
    const old=priorPositions(row.vod_id,before);
    for(const target of table.playable){
      const prior=old.find(r=>r.id===target.id&&r.season!==target.season);
      if(!prior||target.playable!==true||target.status||!(target.episodes>0))continue;
      const mature=!!(prior.adult||ratings().rated(target,source).adult);
      if(!adult&&mature)continue;
      return {source,id:row.vod_id,revision:row.revision,firstId:table.firstId,targetId:target.id,
        from:prior.season,to:target.season,episodes:target.episodes,adult:mature,
        title:target.title||prior.title||JSON.parse(row.state).title};
    }
  }

  function current(owner,item,adult){
    if(!logs||stopped()||!mayObserve(owner,source)||item?.source!==source||!adult&&item.adult)return false;
    const row=read.get(owner,source,item.id);
    if(!row?.enabled||row.revision!==item.revision)return false;
    const before=followLog.snapshot(row);
    return before?.firstId===item.firstId&&priorPositions(row.vod_id,before)
      .some(r=>r.id===item.targetId&&r.season===item.from&&(!r.adult||adult));
  }

  function plan(owner,actorId,proof){
    const {firstId,targetId,from,to}=proof.item;
    const rows=logs.all(firstId,owner,actorId);
    const seriesIds=new Set(rows.filter(r=>r.kind==='subscription').map(r=>r.series));
    const states=subscriptions.all(owner,targetId,targetId,seasonShiftNotice).filter(s=>
      seriesIds.has(s.vod_id)||s.vod_id===targetId||JSON.parse(s.state).expectedSeason?.parentId===targetId);
    const updates=[],choices=[];
    const at=now();
    for(const log of rows){
      const info=JSON.parse(log.info);
      const next=realignObservation(log.series,info,proof,at);
      if(!next)return;
      if(next!==info)updates.push([JSON.stringify(next),log.kind,log.owner,log.series,log.started,log.info]);
    }
    if(!updates.length)return;
    for(const sub of states){
      const state=JSON.parse(sub.state),expected=state.expectedSeason;
      if(expected&&(sub.vod_id===targetId||expected.parentId===targetId)){
        if(expected.firstId!==firstId||state.newSeason)return;
        const field=sub.vod_id===targetId?'season':'parentSeason';
        if(![from,to].includes(expected[field]))return;
        expected[field]=to;
        if(state.status==='waiting'&&state.message?.startsWith('预期第'+from+'季，季表标为第'+to+'季'))
          state.message='季号已调整，等待下次订阅检查';
      }
      if(state.seasonNotice===seasonShiftNotice)delete state.seasonNotice;
      if(JSON.stringify(state)===sub.state)continue;
      choices.push([JSON.stringify(state),owner,sub.vod_id,sub.revision,sub.state]);
    }
    // 预览期间常规轮询可以更新时间，但不能改变订阅身份、分季归属或占位剧号。
    const version=hash([rows.map(r=>[r.kind,r.series,r.started,priorPositions(r.series,JSON.parse(r.info))
      .map(s=>[s.id,s.season])]),states.map(r=>[r.vod_id,r.revision,JSON.parse(r.state).expectedSeason])]);
    const ids=new Set([...rows.map(r=>r.series),...states.map(r=>r.vod_id),targetId]);
    function commit(){
      db.exec('SAVEPOINT confirm_season_shift');
      try{
        for(const args of updates)if(changeLog.run(...args).changes!==1)throw fail('BUSY','日历已变化');
        for(const args of choices)if(changeState.run(...args).changes!==1)throw fail('BUSY','订阅已变化');
        db.exec('RELEASE confirm_season_shift');
        for(const sub of states)cache.delete(sub.revision);
      }catch(error){
        db.exec('ROLLBACK TO confirm_season_shift; RELEASE confirm_season_shift');
        throw error;
      }
    }
    return {ids,version,commit};
  }
  const scopeOf=(owner,item,{actorId,adult,job})=>hash([owner,actorId,adult,job,item.key,item.id,
    item.targetId,item.from,item.to,item.episodes,item.firstId,item.revision]);
  const operationKey=(owner,item)=>JSON.stringify([owner,item.targetId,item.from,item.to]);
  const accepted=()=>({ok:true,state:'processing',message:'已在后台调整季号，完成后会发送站内消息'});
  function status(owner,item){
    const key=operationKey(owner,item),task=running.get(key);
    if(task)return {processing:true,progressText:task.text};
    const last=errors.get(key);
    return last?.revision===item.revision&&last.until>now()?{error:last.message}:{};
  }
  function review(owner,item,options){
    if(options.token!==undefined)return expired();
    if(running.has(operationKey(owner,item)))return accepted();
    return inspect(owner,item,options);
  }

  // 确认时消费十分钟的一次性凭据。此后的授权由服务端核验，不再借用 HTTP 连接或轮询续期。
  function start(owner,item,options){
    const {token,adult,checkCurrent,onFinish}=options;
    checkCurrent();
    const key=operationKey(owner,item);
    if(running.has(key))return blocked('本季正在后台调整，请勿重复提交');
    const ticket=tickets.get(token);
    if(!ticket||ticket.scope!==scopeOf(owner,item,options)||ticket.until<=now())return expired();
    if(!current(owner,item,adult)||typeof onFinish!=='function')return invalid();
    tickets.delete(token);
    const task={text:'正在复核官方分季和原分集'};
    running.set(key,task);
    errors.delete(key);
    setImmediate(async()=>{
      let result;
      try{
        result=await inspect(owner,item,options,ticket,text=>{task.text=text;});
      }catch{
        result=blocked('授权已变化或核验中断，请重新预览并核对本季');
      }
      if(result.state!=='applied'){
        if(errors.size>=64)errors.delete(errors.keys().next().value);
        errors.set(key,{message:result.message,revision:item.revision,until:now()+86400000});
      }
      try{await onFinish(result);}
      catch{console.warn(JSON.stringify({event:'season_shift_notice_failed'}));}
      finally{running.delete(key);}
    });
    return accepted();
  }
  async function inspect(owner,item,options,ticket,onProgress){
    const {adult,actorId,checkCurrent}=options;
    const {id,targetId,from,to,episodes,title}=item;
    const scope=scopeOf(owner,item,options);
    const applying=!!ticket;
    const authorized=()=>{
      checkCurrent();
      return current(owner,item,adult)&&!protectedId(id)&&!protectedId(targetId);
    };
    if(!authorized()||!downloads.reviewSeasonNumber)return invalid();
    const anchor=read.get(owner,source,id);
    const before=followLog.snapshot(anchor);
    let result,proof;
    try{result=await catalog.loadSeasonCalendar(id,{fresh:true,local:true});}
    catch{return blocked('红果暂时无法读取，请稍后重新预览');}
    if(!authorized()||result?.cached||result?.reason||!Array.isArray(result?.rows))return invalid();
    const {rows}=result,table=seasonTable({id,seasons:rows});
    if(!table?.current||table.firstId!==item.firstId)return invalid();
    try{
      proof=await proveCalendarShift({item,rows,before,tasks:()=>downloads.shelfTasks(),
        load:key=>catalog.detail(source,key,{metadataOnly:true,freshSeason:true})});
    }catch{return blocked('暂时无法交叉核对官方分集，请稍后重新预览');}
    if(!proof||!adult&&proof.adult)return blocked('两份官方季表、分集或本地记录未能逐项匹配，请核对后重试');
    if(!authorized()||followLog.snapshot(anchor)?.stamp!==before.stamp)return invalid();
    const action=plan(owner,actorId,proof);
    if(!action)return blocked('关联季号存在冲突，已保留原目录与订阅');
    const version=hash([action.version,proof.episodeIds,rows.map(r=>[r.id,r.season,r.playable,r.episodes,r.status]).sort()]);
    if(applying&&ticket.version!==version)return expired();
    const ids=[...action.ids];
    if(ids.some(key=>active(owner,key)||busy(owner,key)))return blocked('该系列正在检查或整理，请稍后重新预览');
    const guard=()=>authorized()&&proof.matches();
    for(const key of ids)editing.add(owner+'|'+key);
    try{
      let change;
      try{
        change=await downloads.reviewSeasonNumber({source,seriesId:targetId,from,to,episodeIds:proof.episodeIds,
          ...(applying&&{expected:ticket.fingerprint,onProgress}),guard});
      }catch(error){
        checkCurrent();
        return blocked(['BAD_INPUT','BUSY','PROTECTED'].includes(error.code)?publicMessage(error):
          '本季文件未通过核验，请在文件管理核对后重新预览');
      }
      if(!applying){
        if(!guard()||!change?.fingerprint||!change.directory||!Array.isArray(change.files))return expired();
        for(const [key,p] of tickets)if(p.until<=now()||p.scope===scope)tickets.delete(key);
        const token=randomUUID(),expiresAt=now()+10*60_000;
        if(tickets.size>=32)tickets.delete(tickets.keys().next().value);
        tickets.set(token,{scope,version,fingerprint:change.fingerprint,until:expiresAt});
        return {ok:true,state:'preview',title,from,to,episodes,token,expiresAt,directory:change.directory,
          files:change.files,message:change.aligned?'本地目录已经匹配，仅同步订阅和追剧日历，不再调整文件。':
            '确认后同步本季档案、订阅和追剧日历。保留观看进度、订阅规则和其他季，不重新下载视频。'};
      }
      if(!change?.ok)return blocked('整理未完成，请重新预览并核对文件');
      // 文件索引已经提交。只同步本次确认对应的排期，数据库失败后可从已经就位的目录重试。
      onProgress('文件已就位，正在同步订阅和追剧日历');
      try{action.commit();}
      catch{return blocked('文件已就位，订阅或排期发生变化。请重新预览并核对同步范围');}
      return {ok:true,state:'applied',message:'已调整为第 '+to+' 季，订阅和追剧日历已同步'+
        (change.retained?'。有 '+change.retained+' 份原件已保留，请到文件管理核对':'')};
    }finally{
      for(const key of ids)editing.delete(owner+'|'+key);
    }
  }
  return {detect,current,review,start,status,active,clear,busy:()=>editing.size>0||running.size>0};
}
