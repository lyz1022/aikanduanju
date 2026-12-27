import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {publicationFields} from '../provider.mjs';
import {createArchiveFields} from '../archive-fields.mjs';
import {writeSeasonArchive,writeConfirmedFields} from '../season-archive.mjs';
import {nfo} from '../library-metadata.mjs';

const source='hongguo',id='7321890170000000031',title='本季';
const raw={isSuccess:true,seriesDetail:{series_id:id,series_name:title,first_visible_time:'1767196800'},
  seriesSocialInfo:{rating:9.2,rating_count:'87'}};
test('红果须同剧号、有效投票和已上线时间，年份以北京时间为准',()=>{
  const now=1767200400000;
  assert.deepEqual(publicationFields(raw,id,now),{source,id,title,year:'2026',score:9.2});
  assert.equal(publicationFields(raw,id,now-7200000).year,undefined);
  assert.equal(publicationFields(raw,'77'),null);
  assert.equal(publicationFields({...raw,isSuccess:false},id),null);
  for(const v of [null,0,12,Infinity,true,'9.4分']){
    assert.equal(publicationFields({...raw,seriesSocialInfo:{rating:v,rating_count:'2'}},id).score,undefined);
  }
  for(const v of [null,0,'0','无',-1])assert.equal(publicationFields({...raw,seriesSocialInfo:{rating:9,rating_count:v}},id).score,undefined);
});
async function fixture(t,fields={}){
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'aikan-blank-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const seriesDir=path.join(root,'剧'),dir=path.join(seriesDir,'Season 02');
  await fs.mkdir(dir,{recursive:true});
  const task={source,seriesId:id,title,id:'a',dir,episodes:[],library:{seriesName:'剧',groupId:'only',seriesDir,season:2},
    libraryData:{desc:'原文',tags:['本地题材'],...fields},metadata:[],
    archiveList:{rows:[{id:'missing',number:1,name:'第1集'}],complete:false,total:2,first:1,gapLabel:'暂缺第2集'}};
  const file=path.join(dir,'season.nfo');
  await fs.writeFile(file,nfo({...task.libraryData,title},'剧',2));
  const stat=await fs.stat(file);
  task.metadata.push({path:file,bytes:stat.size,modified:stat.mtimeMs});
  const owners=[task],doc=await writeSeasonArchive({root,owners,refs:{}});
  let saves=0;
  const options={locked:async(s,i,fn,opts)=>{
    assert.equal(s,source);assert.equal(i,id);assert.equal(opts.skipClean,true);
    return fn({tasks:owners,save:async()=>{saves++;}});
  },root,write:args=>writeConfirmedFields({...args,root})};
  const api=createArchiveFields(options);
  return {file,task,doc,api,saves:()=>saves,call:(data={})=>api.fill(id,task.archiveRecord.digest,
    async()=>({source,id,title,score:9.2,year:'2026',desc:'不能覆盖',...data}))};
}
test('补空字段只写入本季年份、评分，重复检查零写入，缺集和原有资料保留',async t=>{
  const f=await fixture(t);
  const original=JSON.parse(JSON.stringify(f.doc));
  assert.deepEqual((await f.call()).filled,['year','score']);
  const after=JSON.parse(await fs.readFile(f.task.archiveRecord.path));
  assert.deepEqual(after,{...original,year:'2026',score:9.2,updatedAt:after.updatedAt});
  const xml=await fs.readFile(f.file,'utf8');
  assert.match(xml,/<year>2026<\/year>/);
  assert.match(xml,/<rating>9.2<\/rating>/);
  assert.equal((await f.call({score:3,year:'2023'})).updated,0);
  assert.equal(f.saves(),1);
});
test('剧号、标题或原档案不一致时拒绝补缺，原评分和手工 NFO 不动',async t=>{
  const f=await fixture(t,{score:8.1});
  await assert.rejects(f.call({title:'另一个标题'}));
  await assert.rejects(f.call({id:'999'}));
  await assert.rejects(f.api.fill(id,'0'.repeat(64),async()=>({id,title,source,score:8})));
  assert.equal(f.saves(),0);
  await fs.writeFile(f.file,'原有手工资料');
  assert.deepEqual((await f.call()).filled,['year']);
  assert.equal(f.task.libraryData.score,8.1);
  assert.equal(await fs.readFile(f.file,'utf8'),'原有手工资料');
});
