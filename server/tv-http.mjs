import {tvToken} from './tv-accounts.mjs';
import {fail} from './errors.mjs';
const deny=()=>{throw fail('PROTECTED','当前电视账号没有观看此平台的权限');};
const offlineMedia=/^\/api\/(?:offline\/poster\/|downloads\/dl-[a-z0-9]+-[a-f0-9]{6}\/(?:episodes\/\d+|file)(?:\/|$))/;
const retry=()=>{throw fail('BUSY','授权已变化，请刷新电视片库');};

// 电视播放器只能使用服务端刚签发的同源资源。媒体响应不跨账号缓存，子清单不透传地址。
export function tvManifest(content,rewrite){
  if(!/^\s*#EXTM3U/.test(content))throw fail('UPSTREAM','电视播放清单无效');
  return content.split(/\r?\n/).map(line=>{
    const raw=line.trim();
    if(!raw)return line;
    if(!raw.startsWith('#'))return rewrite(raw);
    if(!/^#EXT/.test(raw))return '';
    return raw.replace(/URI="([^"]+)"/g,(_m,path)=>'URI="'+rewrite(path)+'"');
  }).join('\n');
}
function mediaHeaders(res,playlist){
  const head=res.writeHead,end=res.end;
  let pending;
  function restore(){res.writeHead=head;res.end=end;}
  res.writeHead=function(code,...rest){
    const values=rest.at(-1);
    const headers=values&&typeof values==='object'?{...values}:{};
    for(const k in headers)if(['cache-control','location'].includes(k.toLowerCase()))delete headers[k];
    headers['cache-control']='private, no-store';
    if(code>=300&&code<400){restore();deny();}
    if(playlist&&code===200){
      pending=headers;
      for(const k in headers)if(k.toLowerCase()==='content-length')delete headers[k];
      return this;
    }
    return head.call(this,code,headers);
  };
  if(playlist)res.end=function(data,...args){
    restore();
    if(!pending)return end.call(this,data,...args);
    const out=tvManifest(String(data),playlist);
    head.call(this,200,{...pending,'content-length':Buffer.byteLength(out)});
    return end.call(this,out,...args);
  };
}
export function televisionRoutes({tv,users,offline,viewing,read,rate,library,route}){
  const {accounts,progress}=tv;
  const revealed=new Set();
  const viewer=token=>{
    const a=tv.auth(token);
    a.adult=revealed.has(a.login);
    return a;
  };
  const publicEntry=(p,method)=>method==='GET'&&p==='/api/tv/accounts'||method==='POST'&&p==='/api/tv/login';
  const special=req=>tvToken(req.headers['x-auth-token']);
  async function handle(ctx){
    const {req,res,url,q,json}=ctx,p=url.pathname,method=req.method;
    const token=req.headers['x-auth-token']||ctx.mediaLogin,get=method==='GET'||method==='HEAD';
    const send=value=>json(200,value);
    const describe=(a,adult)=>{
      const value=tv.summary(a,adult);
      if(viewing&&a.account)Object.assign(value.permissions,{viewing:true,limited:viewing.status(a.owner).limited});
      return value;
    };
    const playable=a=>{
      if(viewing?.enforce(a.owner)&&a.account&&req.headers['x-aikan-viewing']!=='1')
        throw fail('PROTECTED','请更新电视应用以使用观看限时');
    };
    if(p==='/api/tv/accounts'&&get)return send(accounts.choices());
    if(p==='/api/tv/login'&&method==='POST'){
      rate(req);
      const credential=await accounts.login(await read(req));
      return send({...describe(viewer(credential)),token:credential});
    }
    if(p==='/api/me/tv-accounts'){
      if(!users||special(req))deny();
      const data=get?null:await read(req);
      const u=users.auth(token);
      if(!u)throw fail('UNAUTHORIZED','请先登录个人账号');
      if(get)return send(accounts.owner(u,q.get('adult')==='1'));
      if(method!=='POST')deny();
      return send(await accounts.change(u,data));
    }
    const a=viewer(token);
    const current=()=>{
      const fresh=viewer(token);
      if(fresh.revision!==a.revision||fresh.owner!==a.owner)retry();
      return fresh;
    };
    if(p==='/api/tv/me'&&get){
      const summary=describe(a,q.get('adult')==='1');
      if(a.account&&summary.permissions.adult&&q.get('adult')==='1')revealed.add(a.login);
      else {revealed.delete(a.login);tv.conceal?.(a);}
      return send(summary);
    }
    if(p==='/api/tv/logout'&&method==='POST'){
      revealed.delete(a.login);
      tv.forget?.(a.login);
      return send(accounts.logout(token));
    }
    if(a.account&&q.get('adult')==='1'&&!a.adult)deny();
    if(p==='/api/tv/updates'){
      if(!a.account||!get||!tv.updates)deny();
      return send(tv.updates(current(),q));
    }
    if(p==='/api/tv/favorites'){
      if(!a.account||q.size&&!(q.size===1&&q.get('adult')==='0'))deny();
      if(get)return send(tv.favorites(a));
      if(method!=='POST')deny();
      const body=await read(req);
      return send(await tv.setFavorite(current(),body,current));
    }
    if(p==='/api/tv/viewing/pulse'&&method==='POST'){
      if(!viewing||!a.account)deny();
      const body=await read(req),actor=current();
      if(!body||!tv.allowed(actor,body.source))deny();
      const result=viewing.pulse({uid:actor.owner,login:actor.login,sync:actor.sync},body);
      tv.pulse?.(actor,body,result);
      return send(result);
    }
    if(get&&['/api/tv/home','/api/tv/search','/api/tv/category','/api/tv/recommend'].includes(p)){
      const data=await tv.browse(a,url),fresh=current();
      if(!tv.allowed(fresh,q.get('source'))||fresh.account&&q.get('adult')==='1'&&!fresh.adult)deny();
      return send(data);
    }
    if(get&&p==='/api/tv/detail'){
      const {data}=await tv.directory(a,q.get('source'),q.get('id'),q.get('adult')==='1',true);
      current();return send(data);
    }
    if(method==='POST'&&p==='/api/tv/play'){
      playable(a);
      const body=await read(req);
      if(!body||typeof body!=='object')deny();
      if(a.account&&body.adult&&!a.adult)deny();
      const data=await tv.play(current(),body);current();return send(data);
    }
    if(get&&p.startsWith('/api/tv/asset/')){
      const source=tv.asset(a,p.slice('/api/tv/asset/'.length));
      if(!p.endsWith('.jpg'))playable(a);
      if(a.account&&source.adult&&!a.adult)deny();
      mediaHeaders(res,source.playlist&&source.rewrite);
      return route(ctx,source.url);
    }
    if(!a.account)deny();
    if(get&&offlineMedia.test(p)){
      if(p.startsWith('/api/downloads/')&&!p.endsWith('/preview.jpg'))playable(a);
      tv.task(a,p);mediaHeaders(res);return route(ctx,url);
    }
    if(p==='/api/offline'&&get||p==='/api/offline/shelf'&&method==='POST'){
      const shelf=p.endsWith('/shelf')||q.get('view')==='shelf';
      const source=q.get('source'),seriesId=q.get('seriesId');
      if(!tv.localAccess(a))deny();
      if(!shelf&&(q.get('view')!=='season'||!tv.allowed(a,source)||!tv.localScope(a)(source,seriesId)))deny();
      const body=get?{}:await read(req);
      const result=await offline.list(a.scope,{view:shelf?'shelf':'season',source,seriesId,
        compact:q.get('compact')==='1'||!get,anchors:body?.anchors,adult:a.adult});
      const fresh=current(),scope=tv.localScope(fresh);
      if(!tv.localAccess(fresh)||!shelf&&!scope(source,seriesId))deny();
      const items=(result.items||[]).filter(t=>tv.taskAllowed(fresh,t,fresh.adult,scope)).map(t=>tv.localRecord(t,shelf));
      return library(ctx,{shelf,items,canManage:false});
    }
    if(get&&p==='/api/me/history'){
      const scope=tv.localScope(a);
      const items=progress.history(a).filter(r=>tv.visible(a,r.source,r.id,r,a.adult)&&
        (r.lineName!=='本地播放'||scope(r.source,r.id))).map(tv.historyRecord);
      return send({items});
    }
    if(method==='POST'&&p==='/api/me/play-sessions'){
      playable(a);
      const body=await read(req);
      const actor=current();
      const entry=tv.context(actor,body?.source,body?.id,body?.episodeId);
      return send(progress.start(actor,body,entry));
    }
    if(method==='POST'&&p==='/api/me/play-sessions/status'){
      const body=await read(req);return send(progress.status(current(),body));
    }
    if(p==='/api/me/history'&&method==='PUT'||p==='/api/offline/progress'&&method==='POST'){
      const b=await read(req),local=p==='/api/offline/progress';
      const actor=current();
      if(local&&!tv.localScope(actor)(b?.source,b?.seriesId))deny();
      const entry=tv.context(actor,b?.source,local?b.seriesId:b.id,local?b.id:b.episodeId);
      if(local){
        if(!entry.local)deny();
        return send(await offline.action(a.scope,'progress',{...b,id:entry.original||b.id},undefined,write=>{
          const fresh=current();
          if(!tv.localScope(fresh)(b.source,b.seriesId))deny();
          return progress.accept(fresh,'local',b,entry,write);
        }));
      }
      return send(progress.accept(a,'history',b,entry));
    }
    if(method==='POST'&&p==='/api/play-metrics/sample'){
      const b=await read(req);
      if(!tv.allowed(current(),b?.source))deny();
      return send(tv.sample?.(b)||{ok:true,ignored:true});
    }
    deny();
  }
  return {handle,publicEntry,special};
}
