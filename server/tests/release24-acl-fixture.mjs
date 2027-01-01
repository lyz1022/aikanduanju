// 只在临时目录造四季视频、真实封面、NFO、任务索引和独立账号库。源站纯内存，不访问正式站或第三方。
import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {tmpdir} from 'node:os';
import {execFileSync} from 'node:child_process';
import {setTimeout as wait} from 'node:timers/promises';
import assert from 'node:assert/strict';
import {openDb} from '../db.mjs';
import {createPosterCache} from '../poster-cache.mjs';
import {createServer} from '../http.mjs';
import {UserStore} from '../users.mjs';
import {createDownloads} from '../downloads.mjs';
import {createOffline} from '../offline.mjs';
import {createFamily} from '../permissions.mjs';
import {createPlaySessions} from '../play-sessions.mjs';
import {createTelevision} from '../television.mjs';
import {createSubscriptions} from '../subscriptions.mjs';
import {createNoticeCenter} from '../notice-center.mjs';
import {createPlaylists} from '../playlists.mjs';
import {createPlayMetrics} from '../play-metrics.mjs';
import {createBackups} from '../backup.mjs';
import {createRestore} from '../restore-preview.mjs';
import {createRecommend} from '../recommend.mjs';

export const source='hongguo',key={source,seriesId:'1000000101'};
export const markers=['庭院花开','待核山影','分级云霞','公园小树'];
export const title=id=>markers[Number(id)-1000000101];
const site='isolated-test-only';
export async function setup({enable=true,accounts=false}={}){
  const root=await fs.mkdtemp(path.join(tmpdir(),'aikan-roles-'));
  const dataDir=path.join(root,'data'),backupDir=path.join(root,'backups');
  await fs.mkdir(dataDir);await fs.mkdir(backupDir);
  const db=openDb(dataDir),posterCache=createPosterCache({dir:path.join(dataDir,'online-posters')});
  let server,backups,offline,playMetrics,inbox,subscriptions,recommend;
  async function close(){
    recommend?.stop();
    server?.closeAllConnections();if(server?.listening)await new Promise(r=>server.close(r));
    await posterCache.close();await backups?.stop();offline?.stop();playMetrics?.stop();inbox?.stop();subscriptions?.stop?.();db.close();
    await fs.rm(root,{recursive:true,force:true,maxRetries:4});
  }
  try{
    const input=path.join(root,'fixture.mp4');
    execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','testsrc2=s=720x1280:r=12:d=6',
      '-f','lavfi','-i','sine=frequency=380:duration=6','-c:v','libx264','-threads','2','-preset','ultrafast',
      '-pix_fmt','yuv420p','-g','24','-c:a','aac','-b:a','32k','-movflags','+faststart',input]);
    const video=await fs.readFile(input);
    const details=markers.map((title,i)=>{
      const id=String(1000000101+i),episodes=[{id:'ep'+id,number:1,name:'第1集'}];
      return {source,id,title,season:1,episodes,lines:[{flag:'default',name:'线路',episodes}],totalEpisodes:1,builtin:true,
        finished:true,subscriptionComplete:true,desc:title+'简介',tags:['自然'],cover:'/api/cover?source='+source+'&id='+id,...(i===2&&{adult:true})};
    });
    const jpeg=execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','color=c=teal:s=160x214','-frames:v','1',
      '-c:v','mjpeg','-f','image2pipe','pipe:1']);
    const onlineEpisodes=[{id:'ep1000000105',number:1,name:'第1集'}];
    const sample={...details[1],id:'1000000105',title:'未授权样片',episodes:onlineEpisodes,cover:'/api/cover?source=hongguo&id=1000000105',
      lines:[{flag:'default',name:'线路',episodes:onlineEpisodes}]};
    const list=()=>({items:structuredClone([...details,sample]),classes:[],featured:[],hasMore:false});
    const catalog={
      home:s=>s===source?{...list(),source}:{...list(),source:s,items:[]},category:list,recommend:list,searchTitles:(s,q,page,flags)=>{
        const data=list();
        if(flags)for(const item of data.items)Object.assign(item,flags(item.source,item.id));
        return data;
      },
      async detail(s,id){assert.equal(s,source);return structuredClone(String(id)==='1000000105'?sample:details.find(d=>d.id===String(id)));},
      async cover(){return {jpeg};},async play(){throw Error('fixture is local-only');},
    };
    const provider={async stream(){return {codec:'h264',quality:'720p',height:720,total:video.length,chunk:async()=>video};},
      async quality(){return {tiers:[{height:720}]};}};
    const platforms=[{id:source,name:'红果短剧',builtin:true},{id:'hema',name:'河马剧场',builtin:true},{id:'huangguo',name:'分级站点',adult:true,builtin:true}];
    const sources={activeId:source,list:()=>({active:source,sources:platforms}),get:id=>platforms.find(s=>s.id===id)};
    const users=new UserStore(db),actors={};
    for(const name of ['admin','member','child','guest','trusted']){
      const account=users.register('test_'+name,'test-only-'+name);
      actors[name]=users.auth(account.token);
    }
    actors.anonymous=null;
    const downloads=createDownloads({dataDir,catalog,provider,log(){}});
    await downloads.ready;await downloads.setSettings({subdir:'shorts'});
    for(const d of details){
      await downloads.create({source,id:d.id,mode:'selection',episodeIds:[d.episodes[0].id],merge:false});
      const until=Date.now()+15000;
      while(downloads.list().tasks.some(t=>['queued','running'].includes(t.status))){assert(Date.now()<until);await wait(20);}
    }
    const tasks=downloads.offlineTasks();
    assert.equal(tasks.length,4);
    assert(tasks.every(t=>t.status==='done'&&t.archiveRecord?.digest));
    const task=id=>tasks.find(t=>String(id)===t.seriesId);
    const knownMature=k=>k===source+'|1000000103';
    const deps={db,dataDir,users,catalog,provider,downloads,sources,posterCache,knownMature,version:'2.4.0'};
    let access;
    if(accounts){
      // 旧库先准备家庭角色，初始化强制登录后用真实密码重新登录，旧会话均应撤销。
      const legacy=createFamily(deps),admin=actors.admin;
      legacy.change(admin,{action:'enable'},true);
      for(const role of ['member','child','guest','trusted'])legacy.change(admin,{action:'role',uid:actors[role].id,
        role:role==='trusted'?'member':role,...(role==='trusted'&&{grants:['files','download','tasks','share']})},true);
      const {createAccountAccess}=await import('../account-access.mjs');
      access=createAccountAccess(deps);
      for(const [key,actor] of Object.entries(actors)){
        if(!actor)continue;
        assert.equal(users.auth(actor.token),null);
        actors[key]=access.auth(access.login(actor.username,'test-only-'+key).token);
      }
      deps.access=access;
    }
    const family=createFamily(deps);
    subscriptions=createSubscriptions({...deps,canDownload:true,mayQueue:(uid,source)=>uid===0||!family.enabled()||
      family.can(uid,'download')&&(!accounts||family.can(uid,'subscribe')&&family.platform(uid,source))});
    offline=createOffline({...deps,canManage:true,checkpoint:()=>backups.checkpoint(),notifyRelease:subscriptions.notifyRelease,
      releasePolicy:subscriptions.releasePolicy,policy:subscriptions.policy});
    subscriptions.setLibraryPolicy(offline.seasonProtection);
    const playSessions=createPlaySessions(db);
    const television=createTelevision({...deps,family,playSessions,offline});
    const options={...deps,localScope:accounts?family.localScope:undefined,allowed:family.allowed,can:family.can,familyEnabled:family.enabled};
    recommend=createRecommend(options);
    const playlists=createPlaylists({...options,localEnabled:()=>true});
    inbox=createNoticeCenter({...options,subscriptions});
    playMetrics=createPlayMetrics({db,sources});
    backups=createBackups({...deps,backupDir,snapshot:downloads.backupWindow,isPending:()=>!!downloads.migrationStatus().pending});
    const restore=createRestore({...deps,api:backups,backupDir});
    const siteAccess={enabled:false,setEnabled(enabled){this.enabled=enabled;}};
    server=createServer({...deps,siteAccess,token:site,family,playSessions,offline,television,subscriptions,inbox,playlists,
      playMetrics,backups,restore,recommend,webDir:fileURLToPath(new URL('../../web/',import.meta.url))});
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    const base='http://127.0.0.1:'+server.address().port;
    const req=async(actor,route,body,extra={},method=body===undefined?'GET':'POST')=>{
      const link=route.startsWith('/')?route:'/api/'+route;
      const response=await fetch(base+link,{method,headers:{...(actor&&{'x-auth-token':actor.token}),'content-type':'application/json',...extra},
        ...(body!==undefined&&{body:JSON.stringify(body)})});
      const bytes=Buffer.from(await response.arrayBuffer());
      const text=bytes.toString('utf8');
      const data=response.headers.get('content-type')?.includes('json')?JSON.parse(text):null;
      return {status:response.status,headers:response.headers,data,bytes,text};
    };
    const grant=(name,role,grants=[])=>family.change(actors.admin,{action:'role',uid:actors[name].id,role,grants},true);
    const permit=(name,id,value=true)=>family.change(actors.admin,{action:'approval',uid:actors[name]?.id||0,source,seriesId:String(id),value},true);
    const activate=async()=>{
      const on=await req(actors.admin,'family',{action:'enable'},{'x-owner-token':site});
      assert.equal(on.status,200);
      grant('member','member');grant('trusted','member',['files','download','tasks','share']);
      grant('guest','guest');grant('child','child');
      permit('child',1000000101);permit('anonymous',1000000104);
    };
    if(enable&&!accounts)await activate();
    for(const d of details)inbox.inbox.record({kind:'download',source,seriesId:d.id,version:d.id,sequence:1});
    return {base,root,dataDir,db,access,sources,actors,req,subscriptions,task,grant,permit,family,playlists,inbox,users,details,downloads,siteAccess,activate,close};
  }catch(e){await close();throw e;}
}
