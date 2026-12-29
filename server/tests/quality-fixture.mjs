import {createFamily} from '../permissions.mjs';
import {UserStore} from '../users.mjs';
import {createPlaySessions} from '../play-sessions.mjs';
import path from 'node:path';
import fs from 'node:fs/promises';
import {execFileSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {createTelevision} from '../television.mjs';
import {openDb} from '../db.mjs';
import {createServer} from '../http.mjs';
import {createPlayMetrics} from '../play-metrics.mjs';
import {createDownloads} from '../downloads.mjs';
import {createOffline} from '../offline.mjs';

export async function localQualityFixture({metrics=false,accounts=false,consecutive=false,household=false,tv=false,accounts24=false,seasonLayout=false}={}) {
  const dataDir=await fs.mkdtemp(path.join(tmpdir(),'aikan-quality-'));
  const db=openDb(dataDir);
  let offline,server,playMetrics;
  async function close(){
    server?.closeAllConnections();
    server?.close();
    offline?.stop();
    playMetrics?.stop();
    db.close();
    await fs.rm(dataDir,{recursive:true,force:true,maxRetries:5});
  }
  try {
    const root=path.join(dataDir,'shorts'),seriesDir=path.join(root,'演练'),dir=path.join(seriesDir,'Season 01');
    const state=path.join(dataDir,'downloads');
    await fs.mkdir(dir,{recursive:true});
    await fs.mkdir(state);
    const input=path.join(dir,'S01E01.mp4');
    execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','color=c=teal:s=1080x1920:r=15:d=20',
      '-f','lavfi','-i','sine=frequency=350:duration=20','-c:v','libx264','-threads','2','-preset','ultrafast',
      '-pix_fmt','yuv420p','-g','30','-c:a','aac','-movflags','+faststart',input]);
    const make=async(file,index)=>{
      const video=path.join(dir,file);
      if(video!==input)await fs.copyFile(input,video);
      const st=await fs.stat(video);
      const number=consecutive?(index===3?1:index===7?2:index+1):index+1;
      return {index,epId:'test-'+index,name:'第 '+number+' 集',number,file,bytes:st.size,modified:st.mtimeMs,
        status:'done',codec:'h264',quality:'1080p',meta:{width:1080,height:1920}};
    };
    const task={id:'dl-abc-123456',source:'hongguo',seriesId:'quality',title:'演练',dir,createdAt:1,status:'done',
      library:{...(household&&{groupId:'family-title'}),...(seasonLayout&&{groupId:'quality',seasonFolders:true}),
        root,season:1,seriesDir,seriesName:'演练'},episodes:[await make('S01E01.mp4',3),await make('S01E02.mp4',7)],
      merged:await make('full.mp4',9)};
    await fs.writeFile(path.join(state,'tasks.json'),JSON.stringify({version:1,tasks:[task]}));
    await fs.writeFile(path.join(state,'settings.json'),JSON.stringify({subdir:'shorts'}));
    const downloads=createDownloads({dataDir,log(){}});
    await downloads.ready;
    const options={dataDir,db,downloads,canManage:true,catalog:{},provider:{}};
    offline=createOffline(options);
    const sources={activeId:'hongguo',list:()=>({active:'hongguo',sources:[{id:'hongguo',name:'红果短剧'}]})};
    if(tv||accounts24){
      const entries=[...sources.list().sources,{id:'hema',name:'河马剧场'},{id:'huangguo',name:'黄果'}];
      sources.get=id=>entries.find(s=>s.id===id);
      sources.list=()=>({active:'hongguo',sources:entries});
    }
    if(metrics)playMetrics=createPlayMetrics({db,sources});
    const users=accounts||accounts24?new UserStore(db):null;
    const playSessions=accounts||accounts24?createPlaySessions(db):null;
    // 2.4 使用强制登录、个人片库授权和真实计时服务。保留旧版兼容用例的默认配置。
    const access=accounts24?(await import('../account-access.mjs')).createAccountAccess({db,users,sources}):undefined;
    const family=household||accounts24?createFamily({db,users,sources,downloads,access}):null;
    if(accounts24)await family.library.ready;
    const television=tv?createTelevision({...options,offline,users,family,playSessions,sources,playMetrics}):null;
    server=createServer({...options,television,family,users,playSessions,offline,sources,playMetrics,access,token:'test-only',version:accounts24?'2.4.0':'0.19.2',webDir:fileURLToPath(new URL('../../web/',import.meta.url))});
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    return {base:'http://127.0.0.1:'+server.address().port,dir,root,input,db,offline,task,playMetrics,users,playSessions,family,close,...(accounts24&&{access})};
  }catch(error){await close();throw error;}
}
