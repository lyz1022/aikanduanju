// 主动刷新只观察本人已订阅的红果系列。运行中的检查按账号合并，完成结果随本人消息保存。
import { randomUUID } from "node:crypto";
import { fail } from "./errors.mjs";
import { isMature } from "./recommend-pool.mjs";
import { seasonCheckLifetime as ttl } from "./inbox.mjs";
import { checkId, remainingSeasons, remainingSeasonReviews, shiftText, validSeasonReview } from "./season-check-results.mjs";

const source="hongguo";
const stale=()=>fail("BAD_INPUT","本次检查已过期，请重新检查更新");
const blocked=message=>({ok:true,state:"blocked",message});
const existing=()=>({ok:true,state:"existing",message:"已在本地或下载队列中"});
const active=t=>["queued","running","merging"].includes(t.status);
const saved=t=>t.merged?.status==="done" || t.episodes?.some(e=>e.status==="done" && !e.superseded && e.bytes>0);

export function createFollowSeasonCheck({subscriptions,downloads,family,ratings,inbox,access,maintenance,releaseReview,now=Date.now,log=console.warn}){
  const jobs=new Map(),submitting=new Map(),reviewing=new Set();
  let closed=false;
  function verifyScope(uid){
    if(closed || !family?.can(uid,"personal") || !family.can(uid,"subscribe") ||
       !family.can(uid,"download") || !family.platform(uid,source) || family.limited(uid))
      throw fail("PROTECTED","没有检查红果订阅的权限");
    if(!subscriptions?.refreshCalendar || !downloads?.enqueueNewSeason)throw fail("NOT_FOUND","订阅服务未启用");
  }
  function verify(actor){
    actor.checkCurrent();
    verifyScope(actor.uid);
  }
  function current(actor,job){
    verify(actor);
    if(!job || job.uid!==actor.uid || job.owner!==actor.owner || job.adult!==actor.adult ||
       (!job.done && jobs.get(actor.uid)!==job))throw stale();
    if(job.done && (now()<job.doneAt || now()>=job.doneAt+ttl))throw stale();
  }

  async function scan(actor,job,anchors){
    const checkCurrent=()=>current(actor,job);
    let next=0;
    async function worker(){
      while(next<anchors.length){
        const id=anchors[next++];
        checkCurrent();
        try{
          const result=await subscriptions.refreshCalendar(actor.owner,id,{adult:actor.adult,checkCurrent});
          checkCurrent();
          if(result.state!=="ok" && result.state!=="skipped")job.failed++;
          const review=result.review;
          if(result.state==="blocked"&&review?.id===id&&validSeasonReview(review)){
            const prior=job.reviews.find(r=>r.targetId===review.targetId);
            if(!prior){
              job.reviews.push({...review,title:shiftText(review.title)||"待复核剧目",key:randomUUID()});
            }else{
              prior.adult ||= !!review.adult;
              if(["firstId","from","to","episodes"].some(k=>review[k]!==prior[k]))prior.conflict=true;
            }
            job.items.delete(review.targetId);
          }
          for(const row of result.items||[]){
            if(row.source!==source || row.id!==id || !row.targetId || row.targetId===id || !row.season ||
               !row.downloadable || row.local || row.queued || job.reviews.some(r=>r.targetId===row.targetId))continue;
            const prior=job.items.get(row.targetId);
            if(prior){
              if(prior.season!==row.season){
                prior.downloadable=false;
                prior.reason="分季归属冲突";
              }
              prior.adult ||= !!row.adult;
            }else job.items.set(row.targetId,{...row,key:randomUUID()});
          }
        }catch{
          checkCurrent();
          job.failed++;
        }
        job.checked++;
      }
    }
    // 限制并发，单个来源超时独立计数。注销或撤权后停止领取工作。
    const results=await Promise.allSettled(Array.from({length:Math.min(2,anchors.length)},worker));
    if(results.some(r=>r.status==="rejected")){
      if(jobs.get(actor.uid)===job)jobs.delete(actor.uid);
      return;
    }
    // 浏览器关闭弹窗后不再依赖轮询。完成时沿用发起账号，重查权限与待下载范围。
    checkCurrent();
    job.done=true;
    job.doneAt=now();
    if(inbox?.seasonChecked){
      const visible=project(actor,job);
      const ready=new Set(visible.items.map(r=>r.key));
      const pending=new Set(visible.reviews.map(r=>r.key));
      const items=[...job.items.values()].filter(r=>ready.has(r.key));
      job.items=new Map(items.map(r=>[r.targetId,r]));
      job.reviews=job.reviews.filter(r=>pending.has(r.key));
      const {id,owner,adult,total,checked,failed,doneAt,reviews}=job;
      try{
        const stored=inbox.seasonChecked(actor.uid,{id,owner,adult,total,checked,failed,doneAt,items,reviews});
        if(!stored && !inbox.seasonResult?.(actor.uid,id,adult))throw Error("检查消息未保存");
        jobs.delete(actor.uid);
      }catch{
        job.noticeFailed=true;
        log(JSON.stringify({event:"season_check_notice_failed"}));
      }
    }
  }

  // 整理文件沿用下载任务的管理员权限和个人片库独占规则，不能以站点订阅的 owner=0 代替登录账号。
  function canApply(uid,row){
    return family.can(uid,"admin")&&family.can(uid,"files")&&family.library?.exclusive?.(uid,source,row.targetId)===true;
  }
  function project(actor,job){
    current(actor,job);
    const snapshot={owner:job.owner,adult:job.adult,items:[...job.items.values()],reviews:job.reviews};
    const scope={subscriptions,downloads,ratings,permit:family.localScope(actor.uid)};
    const ready=remainingSeasons(scope,snapshot);
    const reviews=remainingSeasonReviews(scope,snapshot).map(row=>{
      const {key,from,to,episodes,title,processing,progressText,error}=row;
      return {key,from,to,episodes,title,canApply:!processing&&canApply(actor.uid,row),
        ...(processing&&{processing,progressText}),...(error&&{error})};
    });
    const items=ready.map(row=>({key:row.key,source,title:row.title||"新季",season:row.season,
      episodes:row.episodes,state:"ready",date:row.date}));
    items.sort((a,b)=>String(b.date||"").localeCompare(a.date||"") || a.title.localeCompare(b.title,"zh-CN"));
    const failed=job.failed-job.reviews.length+reviews.length;
    return {ok:true,job:job.id,done:job.done,checked:job.checked,total:job.total,failed,items,reviews,
      ...(job.done&&(job.items.size||job.reviews.length)&&!items.length&&!reviews.length&&{processed:true}),
      ...(job.done&&{doneAt:job.doneAt,expiresAt:job.doneAt+ttl}),...(job.noticeFailed&&{noticeFailed:true})};
  }

  function restore(actor,result){
    if(!result)return;
    const items=new Map(result.items.map(row=>[row.targetId,row]));
    return {...result,uid:actor.uid,done:true,items,reviews:result.reviews||[],stored:true};
  }
  function start(actor,recheck){
    verify(actor);
    for(const [uid,job] of jobs)if(job.done && now()-job.doneAt>=ttl)jobs.delete(uid);
    const active=jobs.get(actor.uid);
    if(active && !active.done){
      if(active.adult!==actor.adult)throw fail("BUSY","检查范围已变化，请稍后重试");
      return project(actor,active);
    }
    // 即使上次已读、重启或换过浏览器，也先看仍可处理的新季。旧弹窗不能替用户确认另一轮重查。
    const prev=active?.adult===actor.adult?active:restore(actor,inbox?.seasonPending?.(actor.uid,actor.adult));
    if(recheck!==undefined && (!prev || prev.id!==recheck))throw stale();
    if(prev && recheck===undefined){
      const prior=project(actor,prev);
      if(prior.items.length||prior.reviews.length)return {...prior,pending:true};
      if(!prev.items.size&&!prev.reviews.length&&now()-prev.doneAt<30000)return prior;
    }
    if([...jobs.values()].filter(j=>!j.done).length>=4)throw fail("BUSY","正在检查其他订阅，请稍后重试");
    const {has}=ratings();
    const permit=(s,id)=>s===source && (actor.adult || !has(source+"|"+id));
    const anchors=[...new Set(subscriptions.calendarAnchors(actor.owner,{adult:actor.adult,permit}))];
    const job={id:randomUUID(),uid:actor.uid,owner:actor.owner,adult:actor.adult,done:false,total:anchors.length,checked:0,failed:0,items:new Map(),reviews:[]};
    jobs.set(actor.uid,job);
    void scan(actor,job,anchors).catch(()=>{
      if(jobs.get(actor.uid)===job)jobs.delete(actor.uid);
      log(JSON.stringify({event:"season_check_interrupted"}));
    });
    return project(actor,job);
  }
  function find(actor,id){
    verify(actor);
    if(typeof id!=="string" || !id)throw stale();
    const active=jobs.get(actor.uid);
    const job=active?.id===id?active:restore(actor,inbox?.seasonResult?.(actor.uid,id,actor.adult));
    current(actor,job);
    if(job.id!==id)throw stale();
    return job;
  }

  function checkFiles(uid,adult,row){
    const {has}=ratings();
    if(!family.localScope(uid)(source,row.targetId)||!canApply(uid,row)||
       !adult&&(row.adult||has(source+"|"+row.id)||has(source+"|"+row.targetId)))
      throw fail("PROTECTED","需要管理员文件整理权限，且本剧须由本人独占");
  }

  // 接收后仅持有账号、复核范围和本次确认。关闭页面、退出登录、原检查到期都不撤销已确认的整理。
  function startShift(uid,owner,adult,job,row,token){
    const checkCurrent=()=>{
      verifyScope(uid);
      if(access&&(access.primary(uid)?0:uid)!==owner)throw fail("PROTECTED","订阅身份已变化");
      if(maintenance?.closing||releaseReview?.held||downloads.migrationStatus?.().frozen)
        throw fail("BUSY","站点或档案正在维护");
      checkFiles(uid,adult,row);
    };
    let finished=false;
    const onFinish=result=>{
      if(finished)return;
      finished=true;
      reviewing.delete(row.targetId);
      if(result.state==="applied"){
        try{family.audit?.(uid,"season-shift");}
        catch{log(JSON.stringify({event:"season_shift_audit_failed"}));}
      }
      try{inbox?.seasonShiftFinished(uid,{owner,adult,job,row,state:result.state,message:result.message});}
      catch{log(JSON.stringify({event:"season_shift_notice_failed"}));}
    };
    let accepted=false;
    try{
      checkCurrent();
      const result=subscriptions.startSeasonShift(owner,row,{adult,actorId:uid,job,token,checkCurrent,onFinish});
      accepted=result.state==="processing";
      return result;
    }finally{if(!accepted)reviewing.delete(row.targetId);}
  }

  async function shift(actor,id,key,token){
    const job=find(actor,id);
    if(!job.done)throw fail("BUSY","请等本次检查完成");
    const row=job.reviews.find(r=>r.key===key);
    if(!row||row.conflict||token!==undefined&&!checkId(token))throw stale();
    const {uid,owner,adult}=actor;
    const checkCurrent=()=>{
      current(actor,job);
      if(job.stored&&!inbox.seasonResult(uid,id,adult))throw stale();
      checkFiles(uid,adult,row);
    };
    checkCurrent();
    if(!subscriptions.seasonShiftCurrent?.(owner,row,adult))return blocked("本次复核已失效，请重新检查更新");
    if(reviewing.has(row.targetId))return blocked("本剧正在复核或整理，请勿重复提交");
    reviewing.add(row.targetId);
    if(token!==undefined)return startShift(uid,owner,adult,id,row,token);
    try{
      const result=await subscriptions.reviewSeasonShift(owner,row,{adult,actorId:uid,job:id,checkCurrent});
      checkCurrent();
      return result;
    }finally{reviewing.delete(row.targetId);}
  }

  async function submit(actor,job,row){
    const checkCurrent=()=>current(actor,job);
    const proof=await subscriptions.calendarDownload(actor.owner,row,{adult:actor.adult,checkCurrent});
    checkCurrent();
    if(proof.state!=="ready")return blocked(proof.message||"新季资料已变化，请重新检查");
    const {detail}=proof,id=row.targetId;
    const expected=detail?.seasons?.find(s=>s.id===id);
    if(detail?.source!==source || detail.id!==id || expected?.season!==row.season ||
       expected.episodes!==row.episodes || !actor.adult && isMature(detail))return blocked("分季信息已变化，请重新检查");
    const tasks=downloads.shelfTasks();
    const parent=detail.seasons.find(s=>s.id===row.id);
    const group=tasks.find(t=>t.source===source&&t.seriesId===row.id&&t.library&&!t.recovered)?.library;
    if(!parent || group && group.season!==parent.season)return blocked("本地归档与官方分季不符，请先核对");
    const placement={season:row.season,...(group&&{groupId:group.groupId})};
    const ids=new Set(detail.episodes.map(e=>e.id));
    // 不接收浏览器提供的剧号、路径、档案或任务。使用现有下载器的剧锁与片库锁复核。
    const review=()=>{
      checkCurrent();
      if(!proof.review())return blocked("订阅、排期或文件保护状态已变化，请重新检查");
      const tasks=downloads.shelfTasks();
      if(!actor.adult && ratings(tasks).has(source+"|"+id))return blocked("当前内容不可用");
      const parents=tasks.filter(t=>t.source===source && t.seriesId===row.id && t.library);
      if(group&&!parents.length || parents.some(t=>t.recovered || t.library.groupId!==group?.groupId ||
        t.library.season!==parent.season || t.library.seriesDir!==group?.seriesDir))
        return blocked("本地归档已变化，请先核对");
      const matching=tasks.filter(t=>t.source===source && t.seriesId===id);
      if(matching.length){
        if(matching.some(t=>t.library?.season!==row.season || t.recovered || t.status==="paused" ||
           group && group.groupId!==t.library?.groupId || t.episodes?.some(ep=>!ids.has(ep.epId))) ||
           !matching.some(t=>active(t)||saved(t)))return blocked("本季已有记录，请核对原任务");
        return existing();
      }
    };
    const queue=async()=>{
      const result=await downloads.enqueueNewSeason(detail,review,placement);
      if(!["queued","existing"].includes(result?.state))throw fail("PROTECTED",result?.message||"下载条件已变化");
      return {source,seriesId:id,result};
    };
    const {result}=await family.library.add(actor.uid,source,id,queue);
    return result;
  }
  async function download(actor,id,key){
    const job=find(actor,id);
    if(!job.done)throw fail("BUSY","请等本次检查完成");
    const row=[...job.items.values()].find(r=>r.key===key);
    if(!row)throw stale();
    const item=project(actor,job).items.find(r=>r.key===key);
    if(!item){
      if(row.sent || family.localScope(actor.uid)(source,row.targetId) &&
        downloads.shelfTasks().some(t=>t.source===source && t.seriesId===row.targetId && (active(t)||saved(t))))return existing();
      throw stale();
    }
    if(submitting.has(key))return submitting.get(key);
    const task=submit(actor,job,row);
    submitting.set(key,task);
    try{
      const result=await task;
      if(["queued","existing"].includes(result.state))row.sent=true;
      return result;
    }finally{submitting.delete(key);}
  }
  return {start,poll:(actor,id)=>project(actor,find(actor,id)),download,shift,
    busy:()=>submitting.size>0 || reviewing.size>0 || [...jobs.values()].some(j=>!j.done),
    close(){closed=true;jobs.clear();}};
}
