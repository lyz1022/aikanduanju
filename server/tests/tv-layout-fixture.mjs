// 本机临时库，两个分季、多个剧集和一千个独立的 MP4 目录项。实际 HTTP 和本地原画/转码链路。
import path from 'node:path';
import fs from 'node:fs/promises';
import {execFileSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {openDb} from '../db.mjs';
import {createServer} from '../http.mjs';
import {createDownloads} from '../downloads.mjs';
import {createOffline} from '../offline.mjs';
export async function layoutFixture(){
  const dataDir=await fs.mkdtemp(path.join(tmpdir(),'aikan-web-tv-'));
  const db=openDb(dataDir);
  let offline,server;
  async function close(){
    server?.closeAllConnections();server?.close();offline?.stop();db.close();
    await fs.rm(dataDir,{recursive:true,force:true,maxRetries:5});
  }
  try{
    const root=path.join(dataDir,'shorts'),state=path.join(dataDir,'downloads'),input=path.join(dataDir,'test.mp4');
    const title='山海之间的五十年 与伙伴们一起走遍青山绿水的四季奇遇';
    await fs.mkdir(state);
    execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','color=c=teal:s=1080x1920:r=12:d=40',
      '-f','lavfi','-i','sine=frequency=350:duration=40','-c:v','libx264','-threads','2','-preset','ultrafast',
      '-pix_fmt','yuv420p','-g','24','-c:a','aac','-b:a','32k','-movflags','+faststart',input]);
    const tasks=[];
    async function season(id,name,n,count,source='hongguo'){
      const seriesDir=path.join(root,name),dir=path.join(seriesDir,'Season 0'+n);
      await fs.mkdir(dir,{recursive:true});
      const episodes=[];
      for(let index=0;index<count;index++){
        const number=index+1,file='S0'+n+'E'+String(number).padStart(3,'0')+'.mp4';
        const video=path.join(dir,file);
        await fs.copyFile(input,video,fs.constants.COPYFILE_FICLONE);
        const st=await fs.stat(video);
        episodes.push({index,epId:id+'-'+number,name:'第 '+number+' 集',number,file,bytes:st.size,modified:st.mtimeMs,
          status:'done',codec:'h264',quality:'1080p',meta:{width:1080,height:1920}});
      }
      tasks.push({id:'dl-a'+id+'-123456',source,seriesId:String(id),title:name+' 第'+n+'季',dir,createdAt:id,updatedAt:id,
        status:'done',library:{groupId:name===title?'collection':String(id),root,season:n,seriesDir,seriesName:name},
        libraryData:{tags:['剧情'],desc:'这是用来测试电视端方向键导航和分集定位的本地合成片库。'},
        totalEpisodes:count,episodes,merged:{status:'none',file:''}});
    }
    await season(21,title,1,1000);await season(22,title,2,3);
    for(let n=1;n<=9;n++)await season(n,'云下时光 '+n,1,2);
    await season(23,'隐藏样片',1,1,'huangguo');
    await fs.writeFile(path.join(state,'tasks.json'),JSON.stringify({version:1,tasks,queue:[]}));
    await fs.writeFile(path.join(state,'settings.json'),JSON.stringify({subdir:'shorts'}));
    const downloads=createDownloads({dataDir,log(){}});
    await downloads.ready;
    const options={dataDir,db,downloads,canManage:true,catalog:{},provider:{}};
    offline=createOffline(options);
    const sources={activeId:'hongguo',list:()=>({active:'hongguo',sources:[{id:'hongguo',name:'红果短剧'}]})};
    server=createServer({...options,offline,sources,token:'test-only',version:'2.4.0',webDir:fileURLToPath(new URL('../../web/',import.meta.url))});
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    return {base:'http://127.0.0.1:'+server.address().port,close,title};
  }catch(e){await close();throw e;}
}
