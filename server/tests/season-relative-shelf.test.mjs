import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {openDb} from '../db.mjs';
import {createDownloads} from '../downloads.mjs';
import {createOffline} from '../offline.mjs';

async function setup(t,catalog){
  const dataDir=await fs.mkdtemp(path.join(tmpdir(),'aikan-relative-')),db=openDb(dataDir);
  const root=path.join(dataDir,'shorts'),state=path.join(dataDir,'downloads');
  let downloads,offline;
  t.after(async()=>{offline?.stop();await downloads?.shutdown();db.close();await fs.rm(dataDir,{recursive:true,force:true});});
  const tasks=[];
  for(const [i,mode] of ['verified','ordinary','missing','shift','swap','gap','short','unverified','duplicate','another','conflict'].entries()){
    const seriesId=String(20000000000+i),dir=path.join(root,mode,'Season 01');
    const first=mode==='ordinary'?1:200,count=i?3:199,rows=[],episodes=[];
    await fs.mkdir(dir,{recursive:true});
    for(let j=0;j<count;j++){
      const number=first+j+(j&&mode==='gap'?1:0),name='第 '+number+' 集',file='S01E'+number+'.mp4',epId=seriesId+String(j).padStart(3,'0');
      rows.push({id:epId,number,name});
      await fs.writeFile(path.join(dir,file),'x');
      episodes.push({index:j,number,name,file,epId,bytes:1,status:'done',modified:(await fs.lstat(path.join(dir,file))).mtimeMs});
    }
    if(mode==='shift')rows[1].number++;
    if(mode==='swap')[rows[0].id,rows[1].id]=[rows[1].id,rows[0].id];
    if(mode==='duplicate')rows[1].id=rows[0].id;
    if(mode==='short')rows.pop();
    if(mode==='conflict')episodes[1].provisional=true;
    const archiveList={first,total:count,finished:true,complete:mode!=='unverified',at:100,rows,gapLabel:''};
    tasks.push({source:mode==='another'?'other':'hongguo',seriesId,dir,id:'dl-k'+i+'-abc123',status:'done',createdAt:10+i,
      archiveRecord:{path:path.join(dir,'aikanduanju-season-01.json'),complete:true,lastVerifiedAt:100},
      ...(mode==='missing'?{}:{archiveList}),title:mode,finished:true,mode:'all',totalEpisodes:count,library:{root,confirmed:true,season:1,seriesName:mode,
        groupId:'group'+i,seriesDir:path.dirname(dir)},episodes,merged:{status:'none'}});
  }
  await fs.mkdir(state);
  await fs.writeFile(path.join(state,'tasks.json'),JSON.stringify({version:1,tasks}));
  await fs.writeFile(path.join(state,'settings.json'),JSON.stringify({subdir:'shorts'}));
  downloads=createDownloads({dataDir,log(){}});await downloads.ready;
  offline=createOffline({db,dataDir,downloads,catalog,canManage:true});await offline.cleanupsReady;
  return {offline,downloads};
}
test('已核验的完整偏移季只投影观看集号，书架、续看与详情一致，不改原任务',async t=>{
  const {offline,downloads}=await setup(t),source='hongguo',seriesId='20000000000';
  const before=JSON.stringify(downloads.shelfTasks());
  const {items}=await offline.list(0,{view:'shelf'});
  const ok=items.find(r=>r.seriesId===seriesId);
  assert.equal(ok.seasonRelative,true);
  assert.deepEqual(ok.episodes.map(row=>row[3]),Array.from({length:199},(_,i)=>i+1));
  for(const other of items.filter(s=>s!==ok)){
    assert(!other.seasonRelative,other.title);
    assert(other.episodes.every(e=>e.length===3),other.title);
  }
  const {items:[s]}=await offline.list(0,{view:'season',source,seriesId});
  assert.equal(s.seasonRelative,true);
  assert.deepEqual(s.episodes.map(e=>[e.id,e.number,e.name,e.displayNumber]),
    Array.from({length:199},(_,i)=>[seriesId+String(i).padStart(3,'0'),200+i,'第 '+(i+200)+' 集',i+1]));
  assert.equal(s.episodes[0].diskName,'S01E200.mp4');
  const compact=(await offline.list(0,{view:'shelf',compact:true,anchors:[{source,seriesId,id:seriesId+'142'}]})).items.find(e=>e.seriesId===seriesId);
  assert.deepEqual(compact.episodes.map(e=>[e[1],e[3]]),[[200,1],[342,143],[343,144]]);
  assert.equal(JSON.stringify(downloads.shelfTasks()),before);
});

test('早期无季表的整季仅在单季详情复核，按当前季号及所有分集身份缓存，冲突和离线都保留原号',async t=>{
  const source='hongguo',seriesId='20000000002';
  for(const mode of ['complete','mismatch','timeout']){
    let calls=0;
    const {offline}=await setup(t,{confirmSeasonOrder:async(id,eps)=>{
      calls++;assert.equal(id,seriesId);
      assert.deepEqual(eps,[0,1,2].map(i=>({id:seriesId+'00'+i,number:200+i})));
      if(mode==='timeout')throw Error('unavailable');
      return mode==='complete';
    }});
    const shelf=async()=>(await offline.list(0,{view:'shelf'})).items.find(x=>x.seriesId===seriesId);
    assert.equal((await shelf()).seasonRelative,undefined);
    assert.equal(calls,0);
    const {items:[row]}=await offline.list(0,{view:'season',source,seriesId});
    const accepted=mode==='complete';
    assert.equal(!!row.seasonRelative,accepted);
    assert.deepEqual(row.episodes.map(e=>e.number),[200,201,202]);
    assert.deepEqual(row.episodes.map(e=>e.displayNumber),accepted?[1,2,3]:[undefined,undefined,undefined]);
    assert.equal(!!(await shelf()).seasonRelative,accepted);
    assert.equal(calls,1);
  }
});
