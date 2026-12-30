// 旧程序只读 enabled。它不能解释的派发条件在旧版中必须冻结，升级后按原设置继续。
export const subscriptionActiveSQL="CASE WHEN enabled=1 THEN 1 WHEN json_valid(state) THEN coalesce(json_extract(state,'$.premiereActive'),json_extract(state,'$.dispatch24'),0) ELSE 0 END";
export function legacyEnabled(prefs,state){
  // 旧版即使支持 dispatch24 也不能把尚未核实的首播预约视为下载授权。
  if(state.premiere){
    delete state.dispatch24;
    state.premiereActive=Number(prefs.enabled);
    return 0;
  }
  delete state.premiereActive;
  const special=(prefs.delivery||'auto')!=='auto'||state.grantedNew||state.grant&&!state.childManaged;
  if(prefs.enabled&&special)state.dispatch24=1;
  else delete state.dispatch24;
  return Number(prefs.enabled&&!special);
}
// 授权按账号和当前作品判定。共享范围仅作说明，不能变成本账号的派发许可。
export const allowsDelivery=prefs=>!!prefs?.enabled&&(prefs.delivery??'auto')==='auto';
export const MODES=Object.freeze({auto:'按订阅设置下载',notify:'只提醒',manual:'停止自动下载'});
const flags=['autoUpdate','fillMissing','retryFailed','autoSeasons','mergeOnFinish'];
function actionsFor(prefs,source,blocked,keep) {
  const enabled=allowsDelivery(prefs)&&!blocked;
  const out={};
  for(const key of flags)out[key]=enabled&&prefs[key]===true&&(key!=='autoSeasons'||source==='hongguo');
  out.prune=out.mergeOnFinish&&prefs.keepEpisodes===false&&!keep;
  return out;
}
export function resolvePolicy({personal,source,prefs,shared,blocked,parentBlocked,keep=true,excluded=0,legacy,protectedSeason=false}){
  const actions=actionsFor(prefs,source,blocked||parentBlocked,keep||protectedSeason);
  const site=actionsFor(shared,source,blocked,keep||protectedSeason);
  const origins={};
  for(const k of Object.keys(actions)){
    const follows=k==='autoSeasons'&&legacy&&!blocked;
    const local=actions[k]||follows;
    origins[k]=site[k]&&local?'both':site[k]?'shared':follows?'legacy':local?(personal?'personal':'site'):'off';
  }
  const effective=Object.fromEntries(Object.entries(origins).map(([k,v])=>[k,v!=='off']));
  const delivery=prefs?.delivery??'auto';
  const sharedAlso=!!personal&&Object.values(site).some(Boolean);
  return {scope:personal?'personal':'site',delivery,actions,effective,origins,sharedAlso,excluded,protectedSeason,
    origin:!prefs?'none':prefs.template||'custom',
    legacy:legacy?'eligible':prefs?'subscription':'none',
    reason:blocked||(parentBlocked?'发起季授权已变化':'')||(!prefs?'未订阅':!prefs.enabled?'已暂停':MODES[delivery]),
    ...(sharedAlso&&{notice:'站点共享订阅仍在执行，相关分集可能继续入库。'})};
}

// 存在多个订阅时同一物理任务仍只执行一次，按已独立核实的集号和各自的当前版本续授权。
export function createDispatchGrants(){
  const pending=new Map();
  function register(key,owner,ids,valid){
    const permitted=new Set(ids),grants=new Map([[owner,{permitted,valid}]]);
    const job={permitted,grants};
    pending.set(key,job);
    const onAuthorizationEnd=()=>{
      if(pending.get(key)===job)pending.delete(key);
      grants.clear();
    };
    const stillAuthorized=id=>{
      if(!permitted.has(id))return false;
      for(const grant of grants.values())if(grant.permitted.has(id)&&grant.valid())return true;
      return false;
    };
    return {stillAuthorized,onAuthorizationEnd};
  }
  function join(key,owner,ids,valid){
    const current=pending.get(key);
    if(!current)return;
    current.grants.delete(owner);
    if(!valid())return;
    const permitted=new Set(ids.filter(id=>current.permitted.has(id)));
    if(permitted.size)current.grants.set(owner,{permitted,valid});
  }
  function prior(key,owner){
    const grant=pending.get(key)?.grants.get(owner);
    return grant?.valid()?new Set(grant.permitted):new Set();
  }
  function revoke(key,owner){pending.get(key)?.grants.delete(owner);}
  return {register,join,prior,revoke,has:key=>pending.has(key),stop(){for(const job of pending.values())job.grants.clear();pending.clear();}};
}

const presets={
  archive:{autoUpdate:true,fillMissing:true,retryFailed:true},
  new:{autoUpdate:true,fillMissing:false,retryFailed:true},
  seasons:{autoUpdate:true,fillMissing:true,autoSeasons:true,retryFailed:true},
  notify:{delivery:'notify',autoUpdate:false,fillMissing:false,retryFailed:false},
};
export function subscriptionPreset(name){
  if(typeof name!=='string'||!Object.hasOwn(presets,name))return null;
  return {enabled:true,delivery:'auto',autoSeasons:false,includeSeasons:false,keepEpisodes:true,
    mergeOnFinish:false,...presets[name],template:name};
}
