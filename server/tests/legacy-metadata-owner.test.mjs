import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {mediaMaintenance} from '../media-maintenance.mjs';
import {inspectSeasonArchive,writeSeasonArchive,rebindSeasonArchive} from '../season-archive.mjs';

const settings={nfo:false,poster:false,fanart:false};
async function fixture(t){
  const root=await fs.mkdtemp(path.join(tmpdir(),'aikan-legacy-owner-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const seriesDir=path.join(root,'shorts','合成剧'),dir=path.join(seriesDir,'Season 05');
  await fs.mkdir(dir,{recursive:true});
  const library={seriesName:'合成剧',season:5,groupId:'series',seriesDir,root:path.join(root,'shorts')};
  const detail={source:'fixture',id:'1',title:'合成剧 第五季',totalEpisodes:2,finished:true,subscriptionComplete:true,
    episodes:[{name:'第1集',id:'a',number:1},{name:'第2集',id:'b',number:2}]};
  const done={id:'a',source:detail.source,seriesId:detail.id,dir,library,title:detail.title,finished:true,totalEpisodes:2,
    status:'done',episodes:[],libraryData:{year:'2026',score:8.9,desc:'已核实'},metadata:[],merged:{status:'none'}};
  for(const [i,ep]of detail.episodes.entries()){
    const name=ep.id+'.mp4',p=path.join(dir,name);
    await fs.writeFile(p,ep.id);
    done.episodes.push({status:'done',index:i,epId:ep.id,number:i+1,file:name,bytes:1,modified:(await fs.stat(p)).mtimeMs,name:ep.name});
  }
  await writeSeasonArchive({root,owners:[done],detail,settings});
  assert(done.archiveRecord.complete);
  const before=await fs.readFile(done.archiveRecord.path);
  const old={...structuredClone(done),id:'b',status:'failed',episodes:[
    {status:'failed',index:1,epId:'b',number:2,file:'b.mp4',bytes:0,name:'第2集'}]};
  old.libraryData.desc='失败记录中的未核实简介';
  done.libraryData={year:'',score:0,desc:'已核实'};
  done.mediaStatus={state:'failed',attempts:3,message:'',missing:['分季 JSON 档案'],firstFailureAt:1};
  delete done.archiveRecord;delete done.archiveList;
  const owners=[done,old],ctx={root,owners,settings};
  return {ctx,done,old,file:old.archiveRecord.path,before};
}
test('分季信息只登记在旧失败任务时，先复核已完成分集与已有档案，再转移索引，不重写原件',async t=>{
  const {ctx,done,old,file,before}=await fixture(t);
  const failed=structuredClone(old.episodes),orig=structuredClone(ctx.owners);
  const state=await inspectSeasonArchive(ctx);
  assert.equal(state.archive,'ok');
  const plan=await rebindSeasonArchive(ctx);
  assert(plan?.apply());
  assert.equal(done.libraryData.year,'2026');assert.equal(done.libraryData.score,8.9);
  assert.equal(done.libraryData.desc,'已核实');assert.equal(old.archiveRecord,undefined);
  assert(done.archiveRecord&&done.archiveList);assert.deepEqual(old.episodes,failed);
  assert.equal((await inspectSeasonArchive(ctx)).archive,'ok');
  assert.deepEqual(await fs.readFile(file),before);
  plan.rollback();assert.deepEqual(ctx.owners,orig);
});
for(const kind of ['duplicate','changed','excluded','wrongFile','locked','conflict','pending','provisional','wrongRoster']){
  test('拒绝迁移不可靠的历史资料归属 '+kind,async t=>{
    const {ctx,done,old,file}=await fixture(t);
    if(kind==='duplicate')done.archiveRecord=old.archiveRecord;
    if(kind==='changed')await fs.appendFile(file,' ');
    if(kind==='excluded')ctx.excluded=()=>true;
    if(kind==='wrongFile')old.episodes[0].file='different.mp4';
    if(kind==='locked')done.editor={season:{year:{value:'',locked:true}}};
    if(kind==='conflict')old.libraryData.score=9.2;
    if(kind==='pending')old.partialOrderHandoff={};
    if(kind==='provisional')old.episodes[0].provisional=true;
    if(kind==='wrongRoster')old.archiveList.rows[0].number=8;
    const original=structuredClone(ctx.owners);
    assert.equal(await rebindSeasonArchive(ctx),null);
    assert.deepEqual(ctx.owners,original);
  });
}
test('启动只核实这类历史归属，失败的提交完整撤回，不改失败下载历史',async t=>{
  for(const rollback of [true,false]){
    const {ctx,done,old,before,file}=await fixture(t);
    const original=structuredClone(ctx.owners);let count=0,repairs=0;
    const m=mediaMaintenance({tasks:new Map(ctx.owners.map(r=>[r.id,r])),keyFor:t=>t.seriesId,
      locked:async(s,id,fn)=>fn({tasks:ctx.owners,save:async()=>{count++;if(rollback)throw Error('busy');}}),
      rebind:()=>rebindSeasonArchive(ctx),repair:()=>repairs++,log(){},now:()=>1000});
    ctx.owners.forEach(m.restore);
    await m.tick(true);
    assert.equal(count,1);assert.equal(repairs,0);
    if(rollback){
      assert.deepEqual(done.mediaStatus,original[0].mediaStatus);
      assert.equal(done.archiveRecord,undefined);assert.deepEqual(old.archiveRecord,original[1].archiveRecord);
    }else{
      assert.equal(done.mediaStatus.state,'complete');assert.equal(old.status,'failed');
      assert.equal(old.archiveList,undefined);assert.equal(done.archiveList.rows.length,2);
    }
    assert.deepEqual(await fs.readFile(file),before);
  }
});
