// 正式实例仅使用账号制。无 access 的独立旧版夹具和回滚测试保留原有身份语义。
import { isArchivedSource } from "./source-archive.mjs";
import {createAccountLibrary} from './account-library.mjs';
import {randomBytes} from 'node:crypto';
import {fail} from './errors.mjs';
import {displayRatings} from './display-ratings.mjs';
import {isMature} from './recommend-pool.mjs';

const denied=()=>{throw fail('PROTECTED','当前身份无权执行此操作');};
const bad=()=>{throw fail('BAD_INPUT','家庭设置已变化，请重新核对');};
const flags=['download','tasks','files','share'];
const actions=['watch','progress','personal','playlists','playlistNames','subscribe','admin',...flags];
const member=['watch','progress','personal','playlists','playlistNames','subscribe'];
const key=(s,id)=>JSON.stringify([s,id]);
const usable=t=>!t.recovered&&!t.removed&&(t.episodes?.some(e=>e.status==='done'&&!e.superseded&&e.file&&e.bytes>0)||
  t.merged?.status==='done'&&t.merged.file&&t.merged.bytes>0);
const localMedia=/^\/api\/(?:offline\/poster\/(dl-[a-z0-9]+-[a-f0-9]{6})|downloads\/(dl-[a-z0-9]+-[a-f0-9]{6})\/(?:episodes\/\d+|file)(?:\/(?:preview\.jpg|hls\/.*))?)$/;
const privateMedia=/^\/api\/(?:cover|media(?:\..*)?|hls(?:\.m3u8)?|stream\/.*|tc\/.*|huolong\/.*|offline\/external\/.*)$/;
const authPaths=new Set(['auth/login','auth/logout','auth/me','family','family/session']);
const controlled=new Set(['source','storage']);
const hide=()=>({items:[],classes:[],featured:[],hasMore:false});
const sessionCookie='ak_media';
const certain=v=>Number.isSafeInteger(v)&&v>=0;
export function createFamily({db,users,downloads,sources,knownMature,access,now=Date.now}){
  db.exec(`
    CREATE TABLE IF NOT EXISTS family_state(id INTEGER PRIMARY KEY CHECK(id=1),enabled INTEGER,revision INTEGER);
    INSERT OR IGNORE INTO family_state VALUES(1,0,0);
    CREATE TABLE IF NOT EXISTS family_roles(uid INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,role TEXT,grants TEXT);
    CREATE TABLE IF NOT EXISTS family_visible(uid INTEGER,source TEXT,series TEXT,group_id TEXT,season INTEGER,
      PRIMARY KEY(uid,source,series));
    CREATE TRIGGER IF NOT EXISTS family_remove AFTER DELETE ON users BEGIN
      DELETE FROM family_visible WHERE uid=OLD.id;
    END;
    CREATE TABLE IF NOT EXISTS family_audit(id INTEGER PRIMARY KEY,ts INTEGER,actor INTEGER,op TEXT,subject INTEGER);
  `);
  const get=db.prepare('SELECT * FROM family_state WHERE id=1');
  const who=db.prepare('SELECT * FROM family_roles WHERE uid=?');
  const exists=db.prepare('SELECT 1 FROM users WHERE id=?');
  const total=db.prepare("SELECT count(*) n FROM family_roles WHERE role='admin'");
  const update=db.prepare('UPDATE family_state SET enabled=?,revision=revision+1 WHERE id=1');
  const marks=db.prepare('SELECT * FROM family_visible WHERE uid=? OR uid=0 ORDER BY uid');
  const log=db.prepare('INSERT INTO family_audit(ts,actor,op,subject) VALUES(?,?,?,?)');
  let state=get.get();
  const library=access?createAccountLibrary({db,access,downloads}):null;
  const localAccess=uid=>!access||library.allowed(uid);
  const localScope=uid=>access?library.scope(uid):()=>true;
  const claimLocal=(uid,s,id)=>library?.claim(uid,s,id);
  const enabled=()=>!!access||state.enabled===1;
  const platform=(uid,id)=>!isArchivedSource(id)&&(!access||can(uid,'admin')||access.canPlatform(uid,id));
  const authenticate=token=>access?access.auth(token):users.auth(token);
  const mediaLogin=req=>mediaKeys.get(readMedia(req));
  function profile(uid){
    if(access)return access.profile(uid);
    if(!enabled())return {role:'original',actions:actions.filter(a=>a!=='admin'&&a!=='share')};
    const row=uid&&who.get(uid);
    if(row?.role==='admin')return {role:'admin',actions};
    if(row?.role==='member')return {role:'member',actions:member.concat(JSON.parse(row.grants).filter(v=>flags.includes(v)))};
    if(row?.role==='child')return {role:'child',actions:['watch','progress']};
    return {role:'guest',actions:['watch']};
  }
  const can=(uid,a)=>access?access.can(uid,a):profile(uid).actions.includes(a);
  const limited=uid=>enabled()&&!can(uid,'personal');
  function publicState(uid){
    if(access)return {...profile(uid),enabled:true,revision:access.revision(),primary:access.primary(uid),
      accountsRequired:true,limited:limited(uid)};
    return {enabled:enabled(),revision:state.revision,...profile(uid),limited:limited(uid)};
  }
  function evidence(){
    const tasks=downloads?.shelfTasks?.()||[];
    const rated=displayRatings(tasks,knownMature,sources);
    const group=new Map(),conflicts=new Set(),byTask=new Map();
    for(const t of tasks){
      if(!usable(t)||!t.source||!t.seriesId||!t.library?.groupId||!Number.isSafeInteger(t.library.season))continue;
      const k=key(t.source,t.seriesId),old=group.get(k);
      if(rated.has(t.source+'|'+t.seriesId)||isMature(t,sources)||isMature(t.libraryData,sources)||
        old&&(old.groupId!==t.library.groupId||old.season!==t.library.season))conflicts.add(k);
      const item={source:t.source,seriesId:t.seriesId,title:t.title,groupId:t.library.groupId,season:t.library.season};
      group.set(k,item);byTask.set(t.id,k);
    }
    for(const k of conflicts)group.delete(k);
    return {group,byTask};
  }
  function view(uid){
    const {group,byTask}=evidence();
    const ids=new Set();
    for(const row of marks.all(uid)){
      if(access&&(row.uid!==uid||!platform(uid,row.source)))continue;
      const k=key(row.source,row.series),current=group.get(k);
      if(current&&current.groupId===row.group_id&&row.season===current.season)ids.add(k);
    }
    return {byTask,group,ids,ok:item=>!!item&&!isMature(item,sources)&&ids.has(key(item.source,item.seriesId||item.id))};
  }
  function allowed(uid,item){
    if(!platform(uid,item?.source))return false;
    if(!limited(uid))return true;
    if(!item||controlled.has(item.kind)||!item.source||!(item.seriesId||item.id))return false;
    return view(uid).ok(item);
  }
  function episode(uid,item){
    if(!platform(uid,item?.source))return false;
    if(!limited(uid))return true;
    const ref={source:item?.source,seriesId:item?.seriesId||item?.id};
    if(!allowed(uid,ref))return false;
    const id=item.seriesId?item.id:item.episodeId;
    return !!id&&downloads.shelfTasks().some(t=>t.source===ref.source&&t.seriesId===ref.seriesId&&
      ((id==='merged'&&t.merged?.status==='done'&&t.merged.file)||t.episodes?.some(ep=>
        ep.epId===id&&!ep.superseded&&ep.status==='done'&&ep.file&&ep.bytes>0)));
  }
  function register(admin,body){
    if(access)denied();
    if(!enabled()||!can(admin.id,'admin')||!['member','child'].includes(body?.role))denied();
    db.exec('SAVEPOINT family_register');
    try {
      const account=users.register(body.username,body.password);
      users.logout(account.token);
      const result=change(admin,{action:'role',role:body.role,uid:account.user.id,revision:body.revision},false);
      db.exec('RELEASE family_register');return result;
    }catch(e){
      db.exec('ROLLBACK TO family_register; RELEASE family_register');
      state=get.get();throw e;
    }
  }
  function enter(user,uid){
    if(access&&!access.profile(uid).enabled)denied();
    if(!enabled()||!uid||!can(user.id,'admin')||profile(uid).role!=='child'||!exists.get(uid))denied();
    // 用新的儿童登录替换当前设备的家长登录，不能用浏览器返回键取回成人权限。
    db.exec('SAVEPOINT child_entry');
    try{
      const token=users.issueToken(uid);
      users.logout(user.token);
      audit(user.id,'child',uid);
      db.exec('RELEASE child_entry');
      return {token};
    }catch(e){db.exec('ROLLBACK TO child_entry; RELEASE child_entry');throw e;}
  }
  function adminInfo(uid){
    const data=publicState(uid);
    if(data.role!=='admin')return data;
    const members=db.prepare('SELECT id,username FROM users ORDER BY id').all().map(u=>{
      const row=who.get(u.id);return {...u,role:row?.role||'guest',grants:JSON.parse(row?.grants||'[]')};
    });
    const visible=localScope(uid);
    return {...data,members,library:[...evidence().group.values()].filter(r=>visible(r.source,r.seriesId)),
      approved:db.prepare('SELECT uid,source,series AS seriesId FROM family_visible').all().filter(r=>visible(r.source,r.seriesId)),
      audit:db.prepare('SELECT ts,actor,op,subject FROM family_audit ORDER BY id DESC LIMIT 30').all()};
  }
  function audit(uid,op,target=0){
    log.run(now(),uid,op,target);
    db.exec('DELETE FROM family_audit WHERE id<=(SELECT max(id)-500 FROM family_audit)');
  }
  const mediaKeys=new Map();
  function change(user,data,verified){
    const actor=user?.id;
    if(access){
      state=get.get();
      if(data?.action!=='approval'||!data.uid||data.revision!==state.revision)denied();
      if(data.value&&(!platform(data.uid,data.source)||!library.owns(actor,data.source,data.seriesId)))denied();
    }
    if(!actor||users.auth(user.token)?.id!==actor||!data||data.revision!=null&&data.revision!==state.revision)denied();
    const {action,uid=0}=data;
    if(!certain(uid)||uid&&!exists.get(uid))bad();
    if(action==='enable'){
      if(enabled()||!verified)denied();
    }else if(!enabled()||!can(actor,'admin'))denied();
    db.exec('SAVEPOINT family_change');
    try{
      if(action==='enable'){
        // 明确关闭后再开启，从本次已核实的所有者开始，不复用已失效的成员权限。
        db.exec('DELETE FROM family_roles; DELETE FROM family_visible');
        db.prepare("INSERT INTO family_roles VALUES(?,'admin','[]')").run(actor);
      }else if(action==='role'){
        const {role,grants=[]}=data;
        if(!uid||!['guest','member','child','admin'].includes(role)||!Array.isArray(grants)||
          grants.some(v=>!flags.includes(v))||role!=='member'&&grants.length)bad();
        if(role==='admin'&&!verified)denied();
        db.prepare('INSERT OR REPLACE INTO family_roles VALUES(?,?,?)').run(uid,role,JSON.stringify([...new Set(grants)]));
        if(!total.get().n)denied();
        if(role!=='child')db.prepare('DELETE FROM family_visible WHERE uid=?').run(uid);
      }else if(action==='approval'){
        const {source,seriesId,value}=data;
        if(uid&&profile(uid).role!=='child'||typeof source!=='string'||typeof seriesId!=='string'||typeof value!=='boolean')bad();
        if(value){
          const a=evidence().group.get(key(source,seriesId));
          if(!a)denied();
          db.prepare('INSERT OR REPLACE INTO family_visible VALUES(?,?,?,?,?)').run(uid,source,seriesId,a.groupId,a.season);
        }else db.prepare('DELETE FROM family_visible WHERE uid=? AND source=? AND series=?').run(uid,source,seriesId);
      }else if(action!=='disable'||!verified)denied();
      update.run(Number(action!=='disable'));
      audit(actor,action,uid);
      db.exec('RELEASE family_change');
    }catch(err){db.exec('ROLLBACK TO family_change; RELEASE family_change');throw err;}
    state=get.get();
    if(action==='enable'||action==='disable')mediaKeys.clear();
    return adminInfo(actor);
  }
  // 不让 <img> 和 <video> 带个人登录口令。随机媒体票据只供本站 GET，逐请求检查登录、角色和作品。
  function bind(ctx,user){
    const old=readMedia(ctx.req),uid=user?.id||0;
    if(user&&authenticate(user.token)?.id!==uid)denied();
    // 轮询时仅保留同一次有效登录的票据，不重新设置 Cookie 或续期。媒体请求仍逐次核权。
    const reuse=user&&old&&mediaKeys.get(old)===user.token&&can(uid,'watch');
    if(!reuse){
      if(old)mediaKeys.delete(old);
      const id=user?randomBytes(24).toString('hex'):'';
      if(user){
        mediaKeys.set(id,user.token);
        if(mediaKeys.size>500)mediaKeys.delete(mediaKeys.keys().next().value);
      }
      ctx.res.setHeader('Set-Cookie',sessionCookie+'='+id+'; HttpOnly; SameSite=Strict; Path=/api/; Max-Age='+(id?86400:0)+(ctx.req.socket.encrypted?'; Secure':''));
    }
    return {...publicState(uid),...(limited(uid)&&{visible:[...view(uid).ids].map(k=>JSON.parse(k))})};
  }
  function readMedia(req){return /(?:^|;\s*)ak_media=([a-f0-9]{48})(?:;|$)/.exec(req.headers.cookie||'')?.[1];}
  function readOnly(uid,data){
    if(!enabled())return data;
    const restricted=limited(uid);
    const full=!restricted&&can(uid,'files');
    const permit=localScope(uid);
    const shared=library?.shared(uid);
    const mark=row=>shared?.(row.source,row.seriesId)?{...row,sharedReadOnly:true}:row;
    if(full&&(!access||can(uid,'admin')))return access?{...data,items:data.items.filter(i=>permit(i.source,i.seriesId)).map(mark)}:data;
    const v=restricted&&view(uid);
    const out={items:[],canManage:full&&data.canManage===true,...(data.shelf&&{shelf:true})};
    for(const item of data.items||[]){
      if(!platform(uid,item.source)||(restricted?!v.ok(item):!permit(item.source,item.seriesId)))continue;
      if(full){out.items.push(mark(item));continue;}
      const copy={...item};
      for(const k of ['dir','settings','archiveProtection','protected','sourceReport','policy','keep','taskId'])delete copy[k];
      if(restricted){
        for(const k of ['upcoming','calendarStatus','remoteCover','metadata','calendarNextAt','lastSuccessAt','subscription','episodesNext','mergedChapters','facts','recommendations'])delete copy[k];
        if(!copy.cover?.startsWith('/api/offline/poster/'))copy.cover='';
        if(!can(uid,'progress'))delete copy.resume;
        copy.upcoming=[];
      }
      const filter=ep=>{
        if(!ep||Array.isArray(ep))return ep;
        const {diskName,path,dir,remoteCover,cover,provider,...rest}=ep;
        if(restricted&&!can(uid,'progress'))for(const k of ['at','pos','seen','dur'])delete rest[k];
        return rest;
      };
      copy.episodes=(item.episodes||[]).map(filter);
      if(item.merged)copy.merged=filter(item.merged);
      out.items.push(mark(copy));
    }
    return out;
  }
  function inspect(ctx){
    const {url,req}=ctx;
    const p=url.pathname.slice(5),method=req.method,get=method==='GET'||method==='HEAD';
    const local=get&&localMedia.exec(url.pathname),media=!!(local||get&&privateMedia.test(url.pathname));
    const auth=req.headers['x-auth-token']||(media&&mediaKeys.get(readMedia(req)));
    const user=auth?authenticate(auth):null,uid=user?.id||0;
    if(access){
      if(p==='auth/login'&&method==='POST')return {uid:0};
      if(!user)throw fail('UNAUTHORIZED','请先登录');
      if(p==='auth/register'||p==='settings/token'||p==='family/register'||p==='auth/me'&&method==='DELETE')denied();
      if(p==='auth/password'&&method==='POST')return {uid};
      const child=limited(uid),canDownload=localAccess(uid);
      if(!child){
        if(!canDownload&&/^(?:offline|downloads|recycle|subscriptions)(?:\/|$)/.test(p))denied();
        if(canDownload&&/^(?:offline|downloads|recycle)(?:\/|$)/.test(p)){
          req.localPermit=localScope(uid);
          req.localUid=uid;
          req.localShared=library.shared(uid);
          const season=url.searchParams.get('seriesId')||url.searchParams.get('id');
          const source=url.searchParams.get('source');
          if(source&&season&&/^(?:offline|offline\/upcoming|downloads\/order)$/.test(p)&&!req.localPermit(source,season))denied();
          const taskId=(local&&(local[1]||local[2]))||/^downloads\/(dl-[^/]+)/.exec(p)?.[1];
          if(taskId){
            const task=downloads?.taskScope?.(taskId)??downloads?.shelfTasks?.().find(t=>t.id===taskId);
            if(!task||!req.localPermit(task.source,task.seriesId))denied();
            if(!get&&!library.exclusive(uid,task.source,task.seriesId))denied();
          }
          if(p==='offline/unlist'&&method==='POST')return {uid};
        }
      }
      if(!can(uid,'admin')){
        const source=url.searchParams.get('source');
        const searchAll=p==='search'&&(source==='__all'||url.searchParams.get('all')==='1');
        if(source&&!searchAll&&!platform(uid,source))denied();
        if(!limited(uid)&&!searchAll&&!source&&['home','category','detail','play','play/fallback','search','cover','recommend'].includes(p)){
          const defaultId=sources.activeId;
          if(!platform(uid,defaultId))denied();
          url.searchParams.set('source',defaultId);
        }
        if(p==='prewarm'&&!platform(uid,'hongguo')||p==='haokan/availability'&&!platform(uid,'haokan'))denied();
        const id=(local&&(local[1]||local[2]))||/^downloads\/(dl-[^/]+)/.exec(p)?.[1];
        if(id){
          const task=downloads?.taskScope?.(id)??downloads?.shelfTasks?.().find(t=>t.id===id);
          if(!task||!platform(uid,task.source))denied();
        }
        if(media&&!local&&p!=='cover'&&!(p==='media'&&url.searchParams.get('poster')==='1'&&req.allowedPoster?.(user)))denied();
        if(p==='sources/active'&&method==='POST'&&!limited(uid))return {uid};
        if(p==='family'&&method!=='GET')denied();
        const record=/^me\/(?:follows|favorites|history)\/([^/]+)\//.exec(p);
        if(record&&!platform(uid,decodeURIComponent(record[1])))denied();
      }
    }
    if(req.headers['x-auth-token']&&!user&&!authPaths.has(p))throw fail('UNAUTHORIZED','请重新登录');
    const role=profile(uid).role;
    if(p==='auth/me'&&method==='DELETE'){
      if(limited(uid)||role==='admin'&&total.get().n===1)denied();
      return {uid};
    }
    if(authPaths.has(p))return {uid};
    if(access&&role==='child'&&p==='me/requests'&&(method==='GET'||method==='POST'))return {uid};
    if(p==='auth/register')denied();
    if(role==='admin')return {uid};
    if(local){
      if(limited(uid)){
        const v=view(uid);
        if(!v.ids.has(v.byTask.get(local[1]||local[2])))denied();
      }
      return {uid};
    }
    if(get&&p==='sources'&&url.searchParams.get('health')!=='1')
      return limited(uid)?{uid,data:{sources:[],active:''}}:{uid};
    if(p==='offline'&&get||p==='offline/shelf'&&method==='POST')return {uid};
    if(uid&&p==='offline/pin'&&method==='POST'&&(limited(uid)||can(uid,'download')))return {uid};
    if(get&&p==='offline/calendar'&&(limited(uid)||access&&!platform(uid,'hongguo')))return {uid,data:{items:[],total:0,checked:0,successful:0}};
    if(get&&p==='offline/upcoming'&&(limited(uid)||access&&!platform(uid,'hongguo')))return {uid,data:{ok:true,items:[]}};
    if(get&&p==='alerts')return {uid,data:{enabled:false,status:'disabled',alerts:[]}};
    if(p==='inbox'||p==='inbox/action'||p==='playlists/guest'||p==='me/playlists')return {uid};
    if(can(uid,'progress')){
      if(access&&(p==='me/viewing'&&get||p==='me/viewing/pulse'&&method==='POST'))return {uid};
      if(p==='offline/progress'&&method==='POST'||p==='me/history'&&(get||method==='PUT')||
        p==='me/play-sessions'&&method==='POST'||p==='me/play-sessions/status'&&method==='POST'||
        p==='me/prefs'&&get)return {uid};
      if(!limited(uid)&&(p==='me/prefs'||p==='me/play-sessions'||method==='DELETE'&&
        (p==='me/history'||p.startsWith('me/history/'))))return {uid};
    }
    if(limited(uid)){
      if(get&&['home','category','recommend','search'].includes(p)){
        const term=(url.searchParams.get('q')||'').trim();
        const v=view(uid);
        const items=[...v.ids].map(k=>v.group.get(k)).filter(item=>!term||item.title.includes(term))
          .map(item=>({source:item.source,id:item.seriesId,title:item.title,local:true}));
        return {uid,data:{...hide(),items}};
      }
      denied();
    }
    if(media||get&&['home','category','recommend','search','detail','play','play/fallback','haokan/availability','downloads/local',
      'offline/calendar','offline/upcoming'].includes(p)||['prewarm','taste','for-you','play-metrics/sample'].includes(p)||
      p==='me/play-sessions/revoke'||p==='me/play-sessions/rename'||/^me\/(?:playlists|favorites|follows)(?:\/|$)/.test(p))return {uid};
    if(/^subscriptions(?:\/|$)/.test(p)&&can(uid,'subscribe'))return {uid};
    if(access&&get&&can(uid,'download')&&/^downloads(?:\/dl-[a-z0-9]+-[a-f0-9]{6}(?:\/timeline)?)?$/.test(p))return {uid};
    if(access&&p==='downloads/storage-budget'&&method==='POST'&&can(uid,'files'))return {uid};
    if(can(uid,'download')&&(/^(?:downloads|downloads\/storage-budget|offline\/checkseason)$/.test(p)&&method==='POST'))return {uid};
    if(can(uid,'tasks')&&(
      get&&/^downloads(?:\/dl-[a-z0-9]+-[a-f0-9]{6}(?:\/timeline)?)?$/.test(p)||
      method==='POST'&&/^downloads\/dl-[a-z0-9]+-[a-f0-9]{6}\/(?:move|pause|resume|cancel|retry|hide|unhide)$/.test(p)))return {uid};
    if(can(uid,'download')&&can(uid,'files')&&/^offline\/(?:redownload|restore|repair|upgrade|fill|fillpublication|versioncheck|versionstatus|versioncancel|versionfetch)$/.test(p))return {uid};
    if(access&&(/^(?:offline\/(?:preview|confirm)|recycle\/settings)$/.test(p)))denied();
    if(can(uid,'files')&&/^recycle(?:\/(?:settings|preview|apply))?$/.test(p))return {uid};
    if(can(uid,'files')&&/^offline\/(?:job|preview|confirm|seen|skip|archive|posterpreview|posterapply|postercheck|posterfill|fieldsapply|fieldeditor|protect|check|metadata|merge|versionlist|versionpreview|versionapply|versionpolicy|episodenfopreview|episodenfoapply|episodenforetry)$/.test(p))return {uid};
    denied();
  }
  return {library,localAccess,localScope,claimLocal,register,enter,episode,enabled,profile,publicState,can,limited,adminInfo,allowed,change,bind,inspect,readOnly,audit,accountsRequired:!!access,platform,mediaLogin};
}
