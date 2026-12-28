// 只为下载、暂存和容量展示提供统一的卷判断，不扫描片库、不创建目录。
import {createStorageGuard,existingParent,measureVolume,stageReserve,storageReserve} from './storage-budget.mjs';
import {checkPath} from './library.mjs';

const size=n=>Number.isSafeInteger(n)&&n>=0;
const pending=t=>t.episodes?.find(e=>e.status==='pending'&&
  (!Number.isInteger(t.spaceIssue?.index)||e.index===t.spaceIssue.index));
export const spacePaused=t=>t.status==='paused'&&t.error?.includes('空间不足')&&!!t.spaceIssue;
export const spaceMessage=stage=>(stage?'转码临时空间':'媒体库空间')+'不足，空间充足后自动继续';

export function createDownloadSpace({measure=measureVolume,stageRoot,backupDir,dataRoot,policy}){
  const guard=createStorageGuard(measure);
  const floor=t=>storageReserve(policy(),t.source,t.seriesId);
  const location=(t,stage=t.spaceIssue?.stage)=>stage?stageRoot:t.dir;
  const media=(t,bytes=0,hold=false)=>guard.check(t.dir,{owner:t,bytes,reserveBytes:floor(t),hold});
  async function stage(t,ep,dir,bytes){
    return guard.check(dir,{owner:ep,bytes,hold:true,stageFor:t.dir,reserveBytes:floor(t)});
  }
  // 旧索引只保留总需求。扣除当时沿用的媒体预留后，执行前仍以本次实际拆分出的音视频长度重新预占。
  function payload(t,stage){
    const issue=t.spaceIssue;
    if(!issue||issue.stage!==stage)return 0;
    if(size(issue.bytes))return issue.bytes;
    const required=issue.required;
    if(!size(required))return null;
    const reserve=floor(t);
    return required>=reserve?required-reserve:required;
  }
  function requirement(t,stage=t.spaceIssue?.stage===true){
    const issue=t.spaceIssue;
    const reserve=stage?(issue?.stage&&size(issue.reserveBytes)?issue.reserveBytes:stageReserve()):floor(t);
    return reserve+(payload(t,stage)??0);
  }
  // 再次检查时原来的媒体输出预占已经释放。同卷必须同时容纳输出和暂存输入。
  async function remaining(t,stage){
    try{
      const {freeBytes}=await measure(stage?await existingParent(stageRoot):t.dir);
      return size(freeBytes)?freeBytes:null;
    }catch{return null;}
  }
  async function available(t,stage,required=0,automatic=false){
    try{
      const bytes=payload(t,stage);
      if(!size(bytes)||!size(required))return false;
      // 配额、底层真实写满与预占冲突不同，读数未改善时不反复下载同一集。
      if(automatic&&t.spaceIssue?.writeFailure&&
         (!size(t.spaceIssue.freeBytes)||await remaining(t,stage)<=t.spaceIssue.freeBytes))return false;
      await guard.check(stage?await existingParent(stageRoot):t.dir,{
        bytes,minRequirement:required,stageFor:stage?t.dir:undefined,reserveBytes:floor(t),outputBytes:stage?pending(t)?.total||0:0
      });
      return true;
    }catch{return false;}
  }
  async function status(rootDir,tasks){
    const dirs={media:rootDir,data:dataRoot,stage:stageRoot,backup:backupDir};
    const roles=Object.keys(dirs),info={};
    await Promise.all(roles.map(async role=>{
      const dir=dirs[role];
      if(!dir)return;
      try{
        if(role==='media')await checkPath(dataRoot,dir);
        const m=await measure(role==='stage'?await existingParent(dir):dir);
        if(m?.device!=null&&size(m.freeBytes))info[role]=m;
      }catch{/* 单个位置不可读不影响其他位置，尤其不能用备份父目录容量代替缺失的挂载。 */}
    }));
    const mediaFloor=storageReserve(policy());
    const shared=(a,b)=>a&&b&&a.device===b.device&&
      (!size(a.totalBytes)||!size(b.totalBytes)||a.totalBytes===b.totalBytes);
    const stageFloor=stageReserve(info.stage?.totalBytes,shared(info.stage,info.media)?mediaFloor:0);
    const reserves={media:mediaFloor,data:0,stage:stageFloor,backup:16*1024**2};
    const required={media:0,stage:0};
    for(const t of tasks){
      if(!spacePaused(t))continue;
      const stage=t.spaceIssue.stage===true;
      const role=stage?'stage':'media';
      const bytes=payload(t,stage);
      if(!size(bytes)||!info[role])continue;
      let volume=info.media;
      if(t.library?.root&&t.library.root!==rootDir){
        try{
          await checkPath(dataRoot,t.dir);
          volume=await measure(t.dir);
        }catch{continue;}
      }
      if(!stage&&!shared(volume,info.media))continue;
      const coLocated=stage&&shared(volume,info.stage);
      const safety=stage?stageReserve(info.stage.totalBytes,coLocated?floor(t):0):floor(t);
      required[role]=Math.max(required[role],safety+bytes+(coLocated?pending(t)?.total||0:0));
    }
    return {locations:roles.map(role=>{
      const item=info[role];
      const sharedWith=item?roles.filter(other=>other!==role&&shared(item,info[other])):[];
      const claimedBytes=item?guard.claimed(item.device,item.totalBytes):0;
      const reserveBytes=item?reserves[role]:null,requiredBytes=required[role]||0;
      const state=!dirs[role]?'disabled':!item?'unavailable':
        item.freeBytes-claimedBytes<=Math.max(requiredBytes,reserveBytes)?'insufficient':'ok';
      return {role,freeBytes:item?.freeBytes??null,reserveBytes,claimedBytes,requiredBytes,state,sharedWith};
    })};
  }
  return {guard,media,stage,available,remaining,location,requirement,status};
}
