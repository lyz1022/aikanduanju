import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openDb} from '../db.mjs';
import {createSubscriptions} from '../subscriptions.mjs';

const source='hongguo';
const flags=['autoUpdate','fillMissing','retryFailed','autoSeasons','mergeOnFinish','keepEpisodes'];
const episode=n=>({name:'第 '+n+' 集',id:String(8000000000000000+n)});
function setup(t){
  const dir=mkdtempSync(join(tmpdir(),'aikan24-rules-')),db=openDb(dir);
  db.exec("INSERT INTO users(username,phash,salt,created_at) VALUES('member','','',0)");
  let clock=100000000,locked=false,paused=false,done=[],failed=[],count=2;
  const jobs=[],combined=[];
  const downloads={
    hasPendingOrder:()=>false,isPaused:()=>paused,
    async inspectSeries(){return {done,failed,canceled:[],merged:false,paused};},
    async create(job){jobs.push({ids:job.episodeIds,allowed:job.shouldRun()});job.onAuthorizationEnd();},
    async mergeSeries(s,id,d,options){combined.push({keep:options.keepEpisodes,allowed:options.shouldRun()});},
  };
  const catalog={async detail(s,id){return {source:s,id,builtin:true,finished:true,subscriptionComplete:true,
    totalEpisodes:count,title:'组合验证',episodes:Array.from({length:count},(_,i)=>episode(i+1))};}};
  const sub=createSubscriptions({db,catalog,downloads,now:()=>clock});
  sub.setLibraryPolicy(()=>({protectedSeason:locked,excluded:0}));
  t.after(()=>{sub.stop();db.close();rmSync(dir,{recursive:true,force:true});});
  return {sub,db,jobs,combined,advance:()=>{clock+=7*3600000;},
    state(d=[],f=[],n=2,l=false,p=false){
      done=d;failed=f;count=n;locked=l;paused=p;jobs.length=combined.length=0;
    }};
}

test('A07.3 全部六开关 × 3 模式 × 2 启用态 × 2 共享保护。预览、保存、实际补集、追新集、合并和清理保护',async t=>{
  const {sub,state,jobs,combined,advance}=setup(t);
  let combinations=0,saves=0,fills=0,updates=0,merges=0,prunes=0;
  const old=[episode(1).id,episode(2).id];
  for(const shared of [false,true])for(const enabled of [false,true])for(const delivery of ['manual','notify','auto'])for(let bits=0;bits<64;bits++){
    const id=String(7010000000000+(++combinations));
    const body={source,id,delivery,enabled,...Object.fromEntries(flags.map((k,i)=>[k,!!(bits&(1<<i))]))};
    const tag=JSON.stringify(body)+': shared='+shared;
    const on=enabled&&delivery==='auto';
    if(shared){
      state(old);await sub.save(0,{source,id,autoUpdate:true,autoSeasons:true,fillMissing:false,retryFailed:false,keepEpisodes:true});
    }
    state();
    const preview=await sub.preview(1,body);
    const saved=await sub.save(1,body);
    const active=sub.policy(1,source,id);
    for(const key of ['actions','effective','origins','sharedAlso','delivery','protectedSeason','excluded']){
      assert.deepEqual(preview.policy[key],saved.policy[key],tag+' saved '+key);
      assert.deepEqual(preview.policy[key],active[key],tag+' active '+key);
    }
    saves++;
    for(const k of flags.slice(0,-1))assert.equal(active.actions[k],on&&body[k],tag+' '+k);
    assert.equal(active.sharedAlso,shared,tag);
    assert.equal(active.effective.autoSeasons,shared||on&&body.autoSeasons,tag);
    assert.equal(active.actions.prune,on&&body.mergeOnFinish&&!body.keepEpisodes&&!shared,tag);
    assert.deepEqual(jobs,on&&body.fillMissing?[{ids:old,allowed:true}]:[],tag+' fill');
    fills+=jobs.length;
    if(!on)continue;
    state(old,[],3);advance();
    await sub.check(1,source,id);
    assert.deepEqual(jobs,body.autoUpdate?[{ids:[episode(3).id],allowed:true}]:[],tag+' new');
    updates+=jobs.length;
    state([...old,episode(3).id],[],3);advance();
    await sub.check(1,source,id);
    assert.deepEqual(combined,body.mergeOnFinish?[{keep:body.keepEpisodes||shared,allowed:true}]:[],tag+' merge');
    merges+=combined.length;prunes+=combined.filter(v=>!v.keep).length;
  }
  assert.equal(combinations,768);
  console.log({combinations,saves,fills,updates,merges,prunes});
});

test('A07.3 失败重试跨周期、整季保护及手动暂停分别对照预览和派发',async t=>{
  const {sub,state,jobs,combined,advance}=setup(t);
  let trials=0,retries=0;
  for(const delivery of ['auto','notify','manual'])for(const enabled of [true,false])for(const retryFailed of [true,false]){
    for(const paused of [true,false])for(const protect of [true,false]){
      const id=String(7100000000000+(++trials));
      const body={source,id,delivery,retryFailed,enabled,mergeOnFinish:true,keepEpisodes:false};
      const first=episode(1).id,second=episode(2).id;
      state([first],[second],2,protect,paused);
      const plan=await sub.preview(1,body);
      const saved=await sub.save(1,body);
      assert.deepEqual(plan.policy.actions,saved.policy.actions);
      const on=delivery==='auto'&&enabled&&!paused;
      assert.equal(saved.policy.actions.retryFailed,on&&retryFailed);
      assert.equal(saved.policy.actions.prune,on&&!protect);
      assert.equal(jobs.length,0);
      advance();
      await sub.check(1,source,id,null,true);
      assert.deepEqual(jobs,on&&retryFailed?[{ids:[second],allowed:true}]:[]);
      retries+=jobs.length;
      state([first,second],[],2,protect,paused);advance();
      await sub.check(1,source,id);
      assert.deepEqual(combined,on?[{keep:protect,allowed:true}]:[]);
    }
  }
  assert.equal(trials,48);assert.equal(retries,2);
  console.log({trials,retries});
});
