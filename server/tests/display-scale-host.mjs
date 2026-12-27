// 仅用于本机或隔离容器。随机临时目录，不读取现有数据，不启动后台巡检，不提供真实来源。
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {openDb} from '../db.mjs';
import {createDownloads} from '../downloads.mjs';
import {createOffline} from '../offline.mjs';
import {createServer} from '../http.mjs';
import {createSubscriptions} from '../subscriptions.mjs';
import {createRecommend} from '../recommend.mjs';
import {createNoticeCenter} from '../notice-center.mjs';
import {UserStore} from '../users.mjs';
import {createAccountAccess} from '../account-access.mjs';
import {importSharedProgress} from '../shared-progress.mjs';
import {createFamily} from '../permissions.mjs';
import {createPlaySessions} from '../play-sessions.mjs';
import {createTelevision} from '../television.mjs';
import {seedLibrary} from './library-scale.mjs';
import {syntheticLoad,catalogDetail} from './library-traffic.mjs';

export async function startLab({size=1400,scenario='idle',host='127.0.0.1',port=0,token=randomBytes(24).toString('hex'),video,accounts=false}={}){
  assert.ok([1400,40000,100000].includes(size)&&['idle','dual','slow'].includes(scenario));
  const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),'aikan-screen-'));
  const db=openDb(dataDir);
  const webDir=fileURLToPath(new URL('../../web/',import.meta.url));
  const catalog={
    async home(){return {items:[{source:'hongguo',id:String(6000000000000000000n),title:'合成样本0',totalEpisodes:1000}],classes:[],hasMore:false};},
    async searchTitles(s){return this.home(s);},
    async detail(s,id){
      if(id==='load1'||id==='load2')return catalogDetail(s,id);
      const task=downloads.shelfTasks().find(t=>t.source===s&&t.seriesId===id&&t.status==='done');if(!task)throw Error('无样本');
      const episodes=task.episodes.map(e=>({id:e.epId,name:e.name,number:e.number}));
      return {source:s,id,title:task.title,desc:'本机合成片，专用于播放验证。',totalEpisodes:episodes.length,episodes,lines:[{flag:'local',episodes}]};
    }
  };
  const load=syntheticLoad(scenario,false),provider=load.provider;
  const users=new UserStore(db),sources=new Map(['hongguo','traffic-a','traffic-b'].map(id=>[id,{id,builtin:true,name:id==='hongguo'?'红果演示':id}]));
  // 2.4 按平台清单授权。仅在有合成下载时登记两条测试源，空闲样本保持原样。
  sources.activeId='hongguo';
  sources.list=()=>({active:'hongguo',sources:scenario==='idle'?[sources.get('hongguo')]:[...sources.values()]});
  const settings={dataDir,catalog,provider,migrationMode:'v2',deferQueueStart:true,concurrency:2,log:()=>{}};
  const base={db,dataDir,catalog,provider,sources,users};
  function sections(downloads){
    const opts={...base,downloads};
    const subscriptions=createSubscriptions({...opts,canDownload:true});
    const offline=createOffline({...opts,canManage:true,policy:subscriptions.policy});
    subscriptions.setLibraryPolicy(offline.seasonProtection);
    return {...opts,offline,subscriptions};
  }
  const seed=createDownloads(settings);
  await seed.ready;
  const init=sections(seed);
  await init.offline.cleanupsReady;
  await seed.shutdown();init.offline.stop();init.subscriptions.stop();
  const index=path.join(dataDir,'downloads','tasks.json');
  if(fs.existsSync(index)){
    const initial=JSON.parse(fs.readFileSync(index));assert.equal(initial.tasks.length,0);fs.unlinkSync(index);
  }
  fs.mkdirSync(path.join(dataDir,'shorts'),{recursive:true});fs.mkdirSync(path.dirname(index),{recursive:true});
  fs.writeFileSync(path.join(dataDir,'downloads','settings.json'),JSON.stringify({subdir:'shorts',library:{poster:false,fanart:false,nfo:false}}));
  const cwd=process.cwd();let manifest;
  try{process.chdir(dataDir);manifest=seedLibrary(db,dataDir,size);}finally{process.chdir(cwd);}
  const initial=JSON.parse(fs.readFileSync(index)),demo=initial.tasks[0];
  fs.mkdirSync(demo.dir,{recursive:true});
  const sample=path.join(dataDir,'test.mp4');
  if(video)fs.copyFileSync(video,sample);
  else execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','testsrc2=s=360x640:r=24:d=18','-f','lavfi','-i','sine=frequency=344:duration=18',
    '-filter:a','volume=0.2','-c:v','libx264','-threads','2','-preset','ultrafast','-pix_fmt','yuv420p','-g','24','-c:a','aac','-movflags','+faststart',sample]);
  demo.title=demo.library.seriesName='本机播放验证';demo.createdAt=demo.updatedAt=Date.now();
  for(const ep of demo.episodes.slice(0,24)){
    const file=path.join(demo.dir,ep.file);fs.copyFileSync(sample,file);
    const stat=fs.statSync(file);
    Object.assign(ep,{modified:stat.mtimeMs,bytes:stat.size,total:stat.size,meta:{height:640,width:360}});
  }
  fs.writeFileSync(index,JSON.stringify(initial));
  db.prepare("DELETE FROM offline_seen WHERE user_id=0 AND k=?").run(JSON.stringify(['hongguo',demo.seriesId,demo.episodes[0].epId]));
  const downloads=createDownloads(settings);
  const opts=sections(downloads);await downloads.ready;
  if(accounts){
    opts.access=createAccountAccess(opts);
    importSharedProgress(db,opts.access.primaryId());
  }
  const family=createFamily(opts),playSessions=createPlaySessions(db);
  const recommend=createRecommend({...opts,allowed:family.allowed});
  const inbox=createNoticeCenter({...opts,can:family.can,allowed:(_uid,t)=>t.source==='hongguo'});
  inbox.inbox.record({kind:'download',source:'hongguo',seriesId:demo.seriesId,version:'one',sequence:1,season:1,count:24});
  const television=createTelevision({...opts,family,playSessions});
  const server=createServer({...opts,webDir,inbox,token,television,playSessions,family,recommend,version:'2.4.0'});
  await new Promise((resolve,reject)=>server.once('error',reject).listen(port,host,resolve));
  const baseUrl='http://'+(host==='0.0.0.0'?'127.0.0.1':host)+':'+server.address().port;
  const identity=accounts?opts.access.login('admin','adminadmin').token:null;
  const added=[];
  for(const id of Object.keys(load.periods)){
    const source=id==='load1'?'traffic-a':'traffic-b';
    if(accounts){
      const actor=opts.access.auth(identity);
      assert.ok(opts.access.can(actor.id,'download')&&opts.access.canPlatform(actor.id,source));
    }
    const rsp=await fetch(baseUrl+'/api/downloads',{method:'POST',headers:{...(accounts?{'x-auth-token':identity}:{authorization:'Bearer '+token}),'content-type':'application/json'},
      body:JSON.stringify({id,source,merge:false})});
    assert.equal(rsp.status,201);added.push((await rsp.json()).id);
  }
  downloads.startQueue();
  const start=performance.now();
  while(!added.every(id=>downloads.get(id).progress.bytes>0)){
    if(performance.now()-start>15000)throw Error('合成下载未就绪');
    await new Promise(ok=>setTimeout(ok,50));
  }
  assert.deepEqual(load.calls.toSorted(),Object.keys(load.periods));
  console.log(JSON.stringify({scenario,accounts,periodsMs:load.periods,active:downloads.active(),streams:load.calls}));
  async function close(){
    server.closeAllConnections();server.close();
    const active=downloads.active();
    await Promise.all(added.map(id=>downloads.cancel(id)));load.stop();
    inbox.stop();recommend.stop();opts.subscriptions.stop();opts.offline.stop();await downloads.shutdown();
    db.close();fs.rmSync(dataDir,{recursive:true,force:true,maxRetries:4});
    assert.equal(active,added.length);
  }
  return {base:baseUrl,token:identity||token,accounts,manifest,close,server,users,television,downloads};
}
