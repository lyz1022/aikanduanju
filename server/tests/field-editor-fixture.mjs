import assert from 'node:assert/strict';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {execFileSync} from 'node:child_process';
import fs from 'node:fs/promises';
import {setTimeout as wait} from 'node:timers/promises';
import {createDownloads} from '../downloads.mjs';
import {createOffline} from '../offline.mjs';
import {openDb} from '../db.mjs';

export const image=color=>execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','color=c='+color+':s=160x200',
  '-frames:v','1','-c:v','png','-f','image2pipe','pipe:1']);
export const key={source:'hongguo',seriesId:'60241'};
export async function fixture({seasons=1,frame=false,checkpoint}={}){
  const root=await fs.mkdtemp(path.join(tmpdir(),'aikan-field-test-'));
  const db=openDb(root),sample=path.join(root,'sample.mp4');
  const state={root,db,jpeg:frame?null:image('blue'),count:0,details:{},async clean(){
    state.offline?.stop();db.close();
    await fs.rm(root,{recursive:true,force:true,maxRetries:3});
  }};
  try{
    execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','testsrc2=s=160x240:d=2','-c:v','libx264','-movflags','+faststart',sample]);
    const video=await fs.readFile(sample),source=key.source;
    const table=Array.from({length:seasons},(_,i)=>({id:String(60241+i),season:i+1,title:'山海游记 第'+(i+1)+'季'}));
    for(const row of table)state.details[row.id]={...row,source,builtin:true,finished:true,subscriptionComplete:true,
      collectionId:'sample',seasons:table,totalEpisodes:1,desc:'山海之约',tags:['奇幻'],cover:'/api/cover?',
      episodes:[{id:'e'+row.id,name:'第1集'}]};
    const catalog={async detail(s,id){assert.equal(s,source);return structuredClone(state.details[id]);},
      async cover(){if(!state.jpeg)throw new Error('no poster');return {jpeg:state.jpeg};}};
    const provider={async stream(){state.count++;return {codec:'h264',quality:'720p',total:video.length,chunk:async()=>video};},
      async quality(){return {tiers:[{height:720}]};}};
    state.restart=async()=>{
      state.offline?.stop();
      const downloads=state.downloads=createDownloads({dataDir:root,provider,catalog,log(){}});
      await downloads.ready;
      state.offline=createOffline({db,dataDir:root,catalog,downloads,canManage:true,checkpoint});
    };
    await state.restart();
    await state.downloads.setSettings({subdir:'shorts'});
    state.download=async(id,ep)=>{
      await state.downloads.create({source,id,mode:'selection',episodeIds:[ep],merge:false});
      const until=Date.now()+15000;
      while(state.downloads.list().tasks.some(x=>['queued','running'].includes(x.status))){assert(Date.now()<until);await wait(15);}
      assert.equal(state.downloads.offlineTasks().at(-1).status,'done');
    };
    for(const {id} of table)await state.download(id,'e'+id);
    state.current=()=>state.downloads.offlineTasks().find(t=>t.archiveRecord&&t.seriesId===key.seriesId);
    state.invoke=(op,extra={},uid=0,guard)=>state.offline.action(uid,op,{...key,...extra},null,null,guard);
    state.edit=(mode,extra={},scope='season',guard)=>state.invoke('fieldeditor',{scope,mode,...extra},0,guard);
    state.plan=async(fields,scope='season')=>{
      const {version}=await state.edit('read',{},scope);
      return state.edit('preview',{fields,version},scope);
    };
    state.change=async(fields,scope='season')=>{
      const {token}=await state.plan(fields,scope);
      return state.edit('apply',{token},scope);
    };
    state.repair=async()=>{
      const {jobId}=await state.invoke('archive');
      while(state.offline.job(0,jobId).status==='running')await wait(10);
      return state.offline.job(0,jobId).report;
    };
    return state;
  }catch(e){await state.clean();throw e;}
}
