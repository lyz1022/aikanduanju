// 手动整季检查只读取平台标注的时长、同档大小，不拉取视频流。结果只供用户选择。
const positive=n=>Number.isFinite(n)&&n>0;
const size=n=>Number.isSafeInteger(n)&&n>0;
const blocked=message=>({state:'blocked',message});
const durationLimit=1, sizeLimit=.5;

async function lookup(provider,epId,signal){
  const deadline=AbortSignal.timeout(14000);
  const check=signal?AbortSignal.any([signal,deadline]):deadline;
  check.throwIfAborted();
  let abort;
  const canceled=new Promise((_,reject)=>{
    abort=()=>reject(check.reason);
    check.addEventListener('abort',abort,{once:true});
  });
  try{return await Promise.race([provider.quality(epId,6000,{editionSignal:check}),canceled]);}
  finally{check.removeEventListener('abort',abort);}
}

export async function compareEdition({provider,epId,local,signal}){
  if(typeof epId!=='string'||!/^[1-9]\d{0,29}$/.test(epId)||!positive(local?.duration)||!size(local.bytes))
    return blocked('分集身份、本地时长或文件大小无法核实');
  let info;
  try{info=await lookup(provider,epId,signal);}
  catch{return blocked(signal?.aborted?'检查已取消':'红果正片信息暂不可用，请稍后重试');}
  if(info?.error||!positive(info?.duration)||!Array.isArray(info.tiers))
    return blocked('红果未返回有效正片信息，请稍后重试');
  const tiers=info.tiers.filter(t=>positive(t?.height)&&size(t.size));
  if(!tiers.length)return blocked('红果未返回有效的文件大小，请稍后重试');
  const height=Math.min(local.width,local.height);
  const same=tiers.find(t=>t.key&&t.key===local.quality)||tiers.find(t=>t.height===height);
  const tier=same||tiers[0];
  const remote={duration:info.duration,height:tier.height,bytes:tier.size};
  const seconds=remote.duration-local.duration,ratio=(remote.bytes-local.bytes)/local.bytes;
  if(Math.abs(seconds)>=durationLimit)
    return {state:'changed',remote,message:'红果正片比本地'+(seconds>0?'长':'短')+Math.abs(seconds).toFixed(2)+' 秒'};
  // 不同档位、同片不同压制版本的文件差异不能直接判为换片。
  if(!same)return blocked('时长接近，平台没有相同画质的文件可供比较');
  if(Math.abs(ratio)>=sizeLimit)
    return {state:'uncertain',remote,message:'时长接近，同档文件比本地'+(ratio>0?'大':'小')+
      (Math.abs(ratio)*100).toFixed(1)+'%，也可能是重新压制'};
  return {state:'unchanged'};
}
