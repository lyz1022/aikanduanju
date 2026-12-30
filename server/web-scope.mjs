// 账号身份和分级筛选是两件事。关闭分级内容只修改界面，平台授权必须由服务端逐次核实。
import { isArchivedSource } from "./source-archive.mjs";
import { fail } from './errors.mjs';
import { createHash } from 'node:crypto';

const deny=()=>{throw fail('PROTECTED','此账号没有该平台的权限');};
const idOf=(token,url)=>createHash('sha256').update(token).update('\0').update(url).digest('base64url');
const bodyRequired=/^\/api\/(?:downloads|subscriptions(?:\/check(?:-series)?|\/preview|\/wishes)?|me\/(?:history|favorites|follows)|offline\/(?:progress|seen|skip|checkseason|pin))$/;

export function createWebScope({access,family,sources,television}){
  // 私有图像代理只接受这个登录实际读过的目录封面。只存摘要，绝不把媒体站的签名写入日志。
  const posters=new Map();
  function remember(token,data){
    if(!data||typeof data!=='object')return;
    const todo=[data],seen=new Set();
    while(todo.length){
      const cur=todo.pop();
      if(seen.has(cur))continue;
      seen.add(cur);
      for(const [k,v] of Object.entries(cur)){
        if(v&&typeof v==='object'){todo.push(v);continue;}
        if(typeof v!=='string'||!/(?:cover|poster|thumb|pic|image)$/i.test(k))continue;
        let url=v;
        if(v.startsWith('/api/media?'))url=new URL(v,'http://local').searchParams.get('u');
        if(!/^https?:\/\//i.test(url||''))continue;
        const id=idOf(token,url);
        if(posters.has(id))posters.delete(id);
        posters.set(id,Date.now()+7200000);
        if(posters.size>16000)posters.delete(posters.keys().next().value);
      }
    }
  }
  function prepare(ctx){
    const {req,q}=ctx;
    req.allowedPoster=user=>!q.get('hj')&&!q.get('r')&&!q.get('ua')&&posters.get(idOf(user.token,q.get('u')||''))>Date.now();
  }
  function bind(ctx,uid){
    const {req,url}=ctx,token=req.headers['x-auth-token'];
    const admin=family.can(uid,'admin');
    const actor=access.auth(token);
    if(!actor||actor.id!==uid)throw fail('UNAUTHORIZED','请先登录');
    const profile=access.profile(uid),allowed=new Set(profile.platforms);
    const permit=id=>!isArchivedSource(id)&&(admin||allowed.has(id));
    const paths=url.pathname;
    if(!['/api/auth/logout','/api/auth/password','/api/family/child'].includes(paths)){
      req.checkCurrent=()=>{
        if(access.auth(token)?.id!==uid)throw fail('UNAUTHORIZED','登录状态已变化，请重新登录');
        if(!admin){
          const fresh=access.profile(uid);
          if(fresh.role!==profile.role||[...allowed].some(id=>!fresh.platforms.includes(id)))deny();
        }
      };
    }
    if(isArchivedSource(url.searchParams.get('source')))deny();
    const checkLocal=b=>{
      if(isArchivedSource(b?.source)||paths==='/api/sources/active'&&isArchivedSource(b?.id))deny();
      if(!req.localPermit||!b||!paths.startsWith('/api/offline/')||paths==='/api/offline/shelf')return;
      for(const row of [b,...(Array.isArray(b.groups)?b.groups:[]),...(Array.isArray(b.batch)?b.batch:[])]){
        if(!row||typeof row!=='object')deny();
        const id=row.seriesId??row.id;
        if(row.source&&id&&!req.localPermit(row.source,id))deny();
        if(row.source&&id&&paths==='/api/offline/preview'&&!family.library.exclusive(uid,row.source,id))deny();
        if(row.source&&id&&req.localShared(row.source,id)&&
            !/^\/api\/offline\/(?:progress|seen|skip|pin|unlist|check|postercheck|fieldeditor|versionlist|episodenfopreview)$/.test(paths))deny();
        if(row.source&&id&&paths==='/api/offline/fieldeditor'&&b.mode==='apply'&&req.localShared(row.source,id))deny();
      }
    };
    req.inspectBody=checkLocal;
    if(admin)return;
    req.permit=permit;
    req.inspectBody=b=>{
      checkLocal(b);
      if(!b||typeof b!=='object')return;
      if(b.source!==undefined&&!permit(b.source))deny();
      if(bodyRequired.test(paths)&&!['GET','DELETE'].includes(req.method)&&!permit(b.source))deny();
      if(paths==='/api/downloads/storage-budget'){
        if(!permit(b.source))deny();
        if(!family.can(uid,'download')&&(b.operation!=='merge'||!family.can(uid,'files')))deny();
      }
      if(paths==='/api/sources/active'&&!permit(b.id))deny();
    };
    req.registerPosters=value=>remember(token,value);
  }
  function sourceList(req,health){
    const data=sources.list({health});
    if(!req.permit)return data;
    const list=data.sources.filter(s=>req.permit(s.id)).map(({url,updateUrl,error,logs,...s})=>s);
    return {sources:list,active:req.permit(data.active)?data.active:list[0]?.id||''};
  }
  function play(req,source,id,stream){
    if(!req.permit)return stream;
    req.checkCurrent();
    if(!television||!req.permit(source))deny();
    const actor=television.auth(req.headers['x-auth-token']);
    const ticket=url=>television.ticket(actor,source,id,url,undefined,true);
    const map=o=>({...o,url:ticket(o.url)});
    const out=map(stream);
    if(stream.quality?.options)out.quality={...stream.quality,options:stream.quality.options.map(map)};
    delete out.proxyUrl;
    return out;
  }
  return {bind,prepare,sourceList,play};
}
