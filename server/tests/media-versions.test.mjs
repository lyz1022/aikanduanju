import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {setTimeout as sleep} from 'node:timers/promises';
import {openDb} from '../db.mjs';
import {createDownloads} from '../downloads.mjs';
import {createOffline} from '../offline.mjs';
import {inspectMedia} from '../offline-inspect.mjs';
import {probeDownloadVideoInfo} from '../download-video-info.mjs';
import {comparableVariants,validateUpgrade} from '../media-versions.mjs';

const source='hongguo',seriesId='vid',season={source,seriesId};
async function until(fn){
  for(let n=0;n<1500;n++){if(fn())return;await sleep(10);}
  throw Error('等待隔离队列超时');
}
const authority=Object.assign(()=>true,{download:()=>true});
async function fixture(t,{sized=false}={}){
  const dataDir=await fs.mkdtemp(path.join(tmpdir(),'aikan-c07-'));
  const db=openDb(dataDir);
  const provider={calls:[],quality:async()=>({tiers:[{height:sized?1080:216,codec:'h264',size:1100000}]}),
    async stream(ep){
      this.calls.push(ep);
      const b=this.data;
      return {codec:'h264',quality:'1080p',total:b.length,chunk:async (start,end)=>{
        if(this.hold)await new Promise(r=>{this.release=r;});
        if(this.error)throw Error('测试中断');
        return b.subarray(start,end+1);
      }};
    }};
  const detail={source,id:seriesId,title:'原片样本',builtin:true,subscriptionComplete:true,finished:true,totalEpisodes:1,episodes:[{id:'e1',name:'第1集'}]};
  const catalog={detail:async()=>structuredClone(detail)};
  const ctx={db,dataDir,provider,catalog,detail,backups:0};
  t.after(async()=>{provider.release?.();ctx.offline?.stop();await ctx.downloads?.shutdown();db.close();await fs.rm(dataDir,{recursive:true,force:true});});
  async function sample(name,size,audio='zho',duration='1',fps=8){
    const file=path.join(dataDir,name+'.mp4');
    execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','testsrc2=s='+size+':r='+fps+':d='+duration,
      ...(audio?['-f','lavfi','-i','sine=duration='+duration,'-metadata:s:a:0','language='+audio,'-c:a','aac']:[]),
      '-c:v','libx264','-threads','1','-preset','ultrafast','-movflags','+faststart',file]);
    return await fs.readFile(file);
  }
  ctx.low=provider.data=await sample('low',sized?'1280x720':'192x108');
  ctx.high=await sample('high',sized?'1920x1080':'384x216');
  ctx.start=async()=>{
    ctx.offline?.stop();await ctx.downloads?.shutdown();
    const downloads=ctx.downloads=createDownloads({dataDir,catalog,provider,log(){},...(ctx.measure&&{measureStorage:ctx.measure})});
    await downloads.ready;
    ctx.offline=createOffline({dataDir,db,downloads,catalog,provider,canManage:true,
      checkpoint:async()=>{ctx.backups++;if(ctx.fault)throw Error('检查点失败');return {pending:!!ctx.pending};}});
    await ctx.offline.cleanupsReady;
  };
  const call=ctx.call=(op,body={},valid=authority,uid=0)=>ctx.offline.action(uid,op,{...season,...body},null,null,valid);
  ctx.finish=()=>until(()=>!ctx.downloads.list().tasks.some(t=>['running','queued','merging'].includes(t.status)));
  ctx.check=async()=>{
    const {jobId}=await call('check',{quality:true});
    await until(()=>ctx.offline.job(0,jobId).status!=='running');
    assert.equal(ctx.offline.job(0,jobId).status,'done');
  };
  ctx.save=async()=>{
    const job=await ctx.downloads.create({source,id:seriesId,mode:'selection',episodeIds:['e1'],merge:false,quality:'best'});
    await ctx.finish();
    assert.equal(ctx.downloads.get(job.id).status,'done');
    const [task]=ctx.downloads.offlineTasks();
    ctx.original=path.join(task.dir,task.episodes[0].file);
    ctx.url=(await ctx.downloads.localEpisodes(source,seriesId)).items[0].file;
    provider.data=ctx.high;
  };
  ctx.preview=(row,action,target)=>call('versionpreview',{ref:row.ref,action,target});
  ctx.commit=async(...args)=>call('versionapply',{token:(await ctx.preview(...args)).token});
  ctx.sample=sample;
  await ctx.start();await ctx.save();
  return ctx;
}

test('同尺寸版本只根据已核验视频轨比较，未记录过的原片、转码前同一来源与容器码率不得生成候选',()=>{
  const video={codec:'hevc',fps:25,bitrate:800000,width:1920,height:1080,duration:90};
  const tier=changes=>({video:{...video,...changes},size:9000000,bitrate:4000000,codec:'hevc',height:1080});
  const quality={tiers:[tier({}),tier({bitrate:999999}),tier({fps:25.6}),tier({duration:80}),
    tier({bitrate:0}),tier({width:1600}),tier({fps:Infinity}),{height:1080,bitrate:2000000},
    tier({fps:30}),tier({fps:30}),tier({codec:'vvc',bitrate:720000}),tier({bitrate:1000000})]};
  const report={...video,ok:true};
  assert.deepEqual(comparableVariants(report,null,quality),[]);
  assert.deepEqual(comparableVariants({...report,width:1280},video,quality),[]);
  const out=comparableVariants(report,video,quality);
  assert.equal(out.length,3);
  assert.ok(out.some(v=>v.fps===30)&&out.some(v=>v.codec==='vvc')&&out.some(v=>v.bitrate===1000000));
  assert.ok(out.every(v=>v.size===9000000&&!('url' in v)));
  assert.deepEqual(comparableVariants({...report,codec:'h264'},{...video,codec:'vvc'},{tiers:[tier({codec:'vvc'})]}),[]);
});

test('同档手动版本要求承诺的输入规格、独立核验成品与音轨，禁止用同一来源转码制造提升',()=>{
  const video={codec:'h264',fps:25,bitrate:800000,width:1920,height:1080,duration:90};
  const before={...video,ok:true,deep:true,audio:true,tracks:[{type:'audio',language:'zho',channels:2}]};
  const proof={source,seriesId,epId:'e1',number:1,sourceVideo:video};
  const variant={width:1920,height:1080,codec:'vvc',fps:30,bitrate:700000,size:8600000};
  const candidate={...proof,sourceVideo:{...variant,duration:90}};
  const offer={variant,automatic:false};
  const after={...before,fps:30,bytes:10500000,bitrate:900000};
  assert.equal(validateUpgrade(before,after,proof,candidate,offer).ok,true);
  for(const [out,next,pick] of [[after,candidate,null],[after,candidate,{...offer,automatic:true}],
    [{...after,tracks:[]},candidate,offer],[{...after,fps:25},candidate,offer],
    [after,{...candidate,sourceVideo:{...candidate.sourceVideo,bitrate:800000}},offer],
    [{...after,codec:'hevc'},candidate,offer],[after,candidate,{...offer,variant:video}]]){
    assert.equal(validateUpgrade(before,out,proof,next,pick).ok,false);
  }
});

test('同档候选仅限主动检查新下载文件，定时检查和批量升级不处理，确认后先保留原片',async t=>{
  const c=await fixture(t),{provider,call,downloads,low,original,url}=c;
  const summary=async()=>(await c.offline.list(0,{...season,view:'season'})).items[0].episodes[0];
  const variants=async()=>(await call('versionlist')).groups.filter(g=>g.variant);
  const before=probeDownloadVideoInfo(low);
  assert.equal(before.fps,8);
  const content=await c.sample('fps','192x108','zho','1',16),video=probeDownloadVideoInfo(content);
  let queries=0;
  provider.quality=async()=>({tiers:[]});
  provider.downloadQuality=async(id,{current})=>{
    assert.equal(id,'e1');
    assert.deepEqual(current,before);
    queries++;
    return {tiers:[{video,size:content.length,height:108,key:'108p',url:'hidden'}]};
  };
  const read=provider.stream.bind(provider);
  provider.stream=async(id,options)=>{
    const v=options.download.variant;
    assert.equal(v.fps,16);
    assert.equal(v.size,content.length);
    return {...await read(id),sourceVideo:video};
  };
  provider.data=content;
  await call('versionpolicy',{enabled:true,confirm:true});
  await c.offline.maintain();
  assert.equal(queries,0);
  assert.equal((await summary()).comparable,undefined);
  await c.check();
  assert.equal(queries,1);
  assert.equal((await summary()).comparable,true);
  assert.equal((await summary()).better,false);
  await assert.rejects(call('upgrade',{ids:['e1']}),/符合条件/);
  await c.offline.maintain();await c.finish();
  assert.equal(queries,1);
  assert.deepEqual(provider.calls,['e1']);
  const [offer]=await variants();
  assert.equal(offer.files[0].media.fps,8);
  assert.equal(offer.files[0].media.bitrate,before.bitrate);
  assert.equal(offer.variant.fps,16);
  assert.equal(offer.variant.bitrate,video.bitrate);
  assert.equal(offer.variant.url,undefined);
  const preview=await c.preview(offer,'fetch');
  assert.deepEqual(preview.variant,offer.variant);
  assert.deepEqual(provider.calls,['e1']);
  await call('versionapply',{token:preview.token});await c.finish();
  const candidate=downloads.offlineTasks().find(t=>t.replacement==='upgrade');
  assert.equal(candidate.status,'done',candidate.episodes[0].error);
  assert.deepEqual(provider.calls,['e1','e1']);
  assert.equal((await summary()).comparable,undefined);
  assert.equal((await variants()).length,0);
  assert.equal((await downloads.localEpisodes(source,seriesId)).items[0].file,url);
  assert.deepEqual(await fs.readFile(original),low);
  const group=async()=>(await call('versionlist')).groups.find(g=>g.kind==='episode');
  const linked=await group();
  await c.commit(linked,'link');
  await c.commit(await group(),'primary',linked.files.find(f=>f.media.fps===16).key);
  assert.notEqual((await downloads.localEpisodes(source,seriesId)).items[0].file,url);
  assert.deepEqual(await fs.readFile(original),low);
});

test('旧任务没有新增的来源参数时不开同档比对，保留原有显式检查分辨率入口',async t=>{
  const c=await fixture(t),file=path.join(c.dataDir,'downloads','tasks.json');
  const tasks=c.downloads.offlineTasks();delete tasks[0].episodes[0].sourceVideo;
  await c.downloads.shutdown();c.downloads=null;
  await fs.writeFile(file,JSON.stringify({version:1,tasks}));
  let comparisons=0;
  c.provider.downloadQuality=async()=>{comparisons++;return {tiers:[]};};
  await c.start();
  await c.check();
  assert.equal(comparisons,0);
  const offers=(await c.call('versionlist')).groups.filter(g=>g.kind==='offer');
  assert.equal(offers.length,1);assert.equal(offers[0].target,216);assert.equal(offers[0].variant,undefined);
  assert.deepEqual(c.provider.calls,['e1']);
});

test('C07.1 只读检测区分硬链接、同内容副本和同名跨源候选，硬链接不重复计容量',async t=>{
  const c=await fixture(t),{downloads,original,low,provider,call}=c;
  await fs.link(original,path.join(downloads.rootDir,'相同硬链接.mp4'));
  await fs.copyFile(original,path.join(downloads.rootDir,'独立副本.mp4'));
  const report=await call('versionlist',{scan:true,adult:true});
  assert.equal(report.groups.filter(g=>g.kind==='link').length,1);
  assert.equal(report.groups.find(g=>g.kind==='link').releasable,0);
  const copies=report.groups.find(g=>g.kind==='copy');
  assert.equal(copies.files.length,2);assert.equal(copies.releasable,low.length);
  assert.equal(report.releasable,low.length);
  assert.equal(copies.files[0].media.tracks[0].language,'zho');
  assert(!JSON.stringify(report).includes(c.dataDir));
  assert.deepEqual(provider.calls,['e1']);
});

test('C07.2 C10.1 原生 720p 升至 1080p，核验候选、授权关联和选主，切回与重启后主版本和进度正确',async t=>{
  const c=await fixture(t,{sized:true}),{call,provider,original,low,url,db}=c;
  await call('seen',{ids:['e1'],seen:true});
  const history=db.prepare('SELECT * FROM offline_seen').all();
  await c.offline.maintain();assert.deepEqual(provider.calls,['e1']);
  await c.check();
  const suggestion=(await call('versionlist')).groups.find(g=>g.kind==='offer');
  assert.equal(suggestion.target,1080);
  await c.commit(suggestion,'fetch');
  await c.finish();
  assert.deepEqual(provider.calls,['e1','e1']);
  const local=async()=>(await c.downloads.localEpisodes(source,seriesId)).items[0];
  assert.equal((await local()).file,url);
  assert.deepEqual(await fs.readFile(original),low);
  const versions=async()=>(await call('versionlist')).groups.find(g=>g.kind==='episode');
  const g=await versions();
  const hd=g.files.find(v=>v.media.height===1080);
  assert.equal(g.linked,false);
  await assert.rejects(c.preview(g,'primary',hd.key),/关联/);
  await c.commit(g,'link');
  await c.commit(await versions(),'primary',hd.key);
  assert.equal((await local()).height,1080);
  assert.notEqual((await local()).file,url);
  assert.equal((await c.offline.list(0)).items[0].episodes[0].file,(await local()).file);
  await c.start();
  assert.equal((await local()).height,1080);
  const pair=await versions();
  await c.commit(pair,'primary',pair.files.find(v=>v.media.height===720).key);
  assert.equal((await local()).file,url);
  assert.deepEqual(db.prepare('SELECT * FROM offline_seen').all(),history);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM subscriptions').get().n,0);
  assert.equal(c.offline.seasonProtection(source,seriesId).excluded,0);
  await c.commit(await versions(),'unlink');
  assert.equal((await versions()).linked,false);
  assert.equal((await local()).file,url);
  assert.deepEqual(provider.calls,['e1','e1']);
});

test('C07.3 预览绑定用户、快照、权限和检查点，忽略与撤销不修改原文件',async t=>{
  const c=await fixture(t),{call,provider,low,original}=c;
  await c.check();await call('upgrade',{ids:['e1']});await c.finish();
  const pair=async()=>(await call('versionlist')).groups.find(g=>g.kind==='episode');
  const g=await pair();
  const preview=await c.preview(g,'ignore');
  await assert.rejects(call('versionapply',{token:preview.token},authority,5),/无效|过期/);
  await assert.rejects(call('versionlist',{},()=>false),/权限/);
  c.pending=true;await assert.rejects(c.commit(await pair(),'link'),/检查点/);c.pending=false;
  c.fault=true;await assert.rejects(c.commit(await pair(),'link'),/检查点/);c.fault=false;
  await c.commit(await pair(),'ignore');
  assert.equal((await pair()).ignored,true);
  await c.commit(await pair(),'undo');
  assert(!((await pair()).ignored));
  const ticket=await c.preview(await pair(),'link');
  await fs.rename(original,original+'.keep');
  await fs.writeFile(original,low);
  await assert.rejects(call('versionapply',{token:ticket.token}),/变化|更新|过期|重新/);
  assert.deepEqual(provider.calls,['e1','e1']);
  assert.deepEqual(await fs.readFile(original+'.keep'),low);
});

test('C10.2 同清晰度、无声、损坏、时长异常、重复、身份不明、疑似放大均不得代替原片',async t=>{
  const c=await fixture(t),{dataDir}=c;
  const probe=name=>inspectMedia(dataDir,path.join(dataDir,name+'.mp4'),{tracks:true,deep:true});
  const [a,b]=[await probe('low'),await probe('high')];
  const proof={source,seriesId,epId:'e1',number:1};
  const ok=validateUpgrade(a,b,proof,proof);
  assert.equal(ok.ok,true);assert.equal(ok.autoSelect,false);
  for(const [meta,id] of [[a,proof],[{...b,audio:false},proof],[{...b,ok:false},proof],
    [{...b,duration:8},proof],[{...b,width:768,height:108},proof],[b,{...proof,epId:'unrelated'}],
    [{...b,tracks:[{...b.tracks[0],language:'eng'}]},proof],[{...b,deep:false},proof]]){
    const result=validateUpgrade(a,meta,proof,id);
    assert.equal(result.ok,false);assert.equal(result.autoSelect,false);
  }
});

test('C10.3 默认只建议，授权复核、低空间、手动排除与待核顺序阻止下载',async t=>{
  const c=await fixture(t),{call,provider}=c;
  await assert.rejects(call('versionpolicy',{enabled:true,confirm:true},admin=>!admin),/权限/);
  await assert.rejects(call('versionpolicy',{enabled:true}),/确认/);
  await call('versionpolicy',{enabled:true,confirm:true});
  const original=c.downloads.hasPendingOrder;
  c.downloads.hasPendingOrder=()=>true;
  await c.offline.maintain();assert.deepEqual(provider.calls,['e1']);c.downloads.hasPendingOrder=original;
  await call('protect',{keep:true});await c.offline.maintain();assert.deepEqual(provider.calls,['e1']);
  await call('protect',{keep:false});
  c.measure=async()=>({device:'test',freeBytes:1,totalBytes:10});
  await c.start();await c.offline.maintain();await c.finish();
  assert.deepEqual(provider.calls,['e1']);assert.equal(c.downloads.offlineTasks().length,1);
  c.measure=undefined;
  c.db.prepare('INSERT INTO offline_state VALUES (?,?)').run(JSON.stringify(['clean',source,seriesId,'e1']),'1');
  await c.start();await c.offline.maintain();assert.deepEqual(provider.calls,['e1']);
});

test('C10.3 自动获取仅一次，关闭后中止，重试复用原任务并在候选确认前保留原片',async t=>{
  const c=await fixture(t),{call,provider,url}=c;
  await call('versionpolicy',{enabled:true,confirm:true});
  provider.hold=true;
  await c.offline.maintain();
  await until(()=>!!provider.release);
  await call('versionpolicy',{enabled:false,confirm:true});
  provider.hold=false;provider.release();await c.finish();
  assert.equal((await c.downloads.localEpisodes(source,seriesId)).items[0].file,url);
  await call('versionpolicy',{enabled:true,confirm:true});
  await c.offline.maintain();await c.finish();
  const jobs=()=>c.downloads.offlineTasks().filter(t=>t.replacement==='upgrade');
  assert.equal(jobs().length,1);
  await c.downloads.retry(jobs()[0].id);await c.finish();
  await c.offline.maintain();await c.finish();
  assert.equal(jobs().length,1);
  assert.equal((await c.downloads.localEpisodes(source,seriesId)).items[0].file,url);
});

test('C07.1 同名不同来源、同集号不同 ID 及隐私来源不凭名称关联，悬空路径不跟随',async t=>{
  const c=await fixture(t),{original,provider,call}=c;
  const [originalTask]=c.downloads.offlineTasks();
  const state=path.join(c.dataDir,'downloads','tasks.json');
  const tasks=[originalTask];
  for(const [i,source] of ['hongguo','haokan','huangtao'].entries()){
    const dir=path.join(c.downloads.rootDir,String(i));
    await fs.mkdir(dir);
    const media=path.join(dir,'variant.mp4');
    await fs.copyFile(original,media);
    const st=await fs.stat(media);
    const owner=structuredClone(originalTask);
    Object.assign(owner,{id:'dl-alt'+i+'-abcdef',dir,source,seriesId:'alt-'+i});
    Object.assign(owner.episodes[0],{epId:'unknown'+i,file:'variant.mp4',modified:st.mtimeMs});
    tasks.push(owner);
  }
  await fs.symlink(original,path.join(c.downloads.rootDir,'未登记.mp4'));
  await c.downloads.shutdown();c.downloads=null;
  await fs.writeFile(state,JSON.stringify({version:1,tasks}));
  await c.start();
  const groups=(await call('versionlist')).groups;
  assert(!JSON.stringify(groups).includes('huangtao'));
  assert.equal(groups[0].kind,'cross');
  assert.equal(groups[0].files.length,3);
  assert.equal(groups[0].eligible,false);
  assert.match(groups[0].detail,/不同平台/);
  await assert.rejects(c.preview(groups[0],'link'),/不能关联/);
  const adult=await call('versionlist',{scan:true,adult:true});
  assert.equal(adult.groups.find(g=>g.kind==='cross').files.length,4);
  assert(!JSON.stringify(adult).includes('未登记.mp4'));
  let allowed=new Set(['hongguo','haokan']);
  const member=Object.assign(admin=>!admin,{permit:s=>allowed.has(s),download:()=>true});
  const scoped=(op,body)=>call(op,{adult:true,...body},member,4);
  await assert.rejects(scoped('versionlist',{scan:true}),{code:'PROTECTED'});
  const page=await scoped('versionlist');
  const ref=page.groups.find(g=>g.kind==='cross').ref;
  assert.equal(page.groups.find(g=>g.kind==='cross').files.length,3);
  assert(!JSON.stringify(page).includes('huangtao'));
  const ticket=await scoped('versionpreview',{action:'ignore',ref});
  allowed=new Set(['hongguo']);
  await assert.rejects(scoped('versionlist',{cursor:page.cursor}),{code:'PROTECTED'});
  await assert.rejects(scoped('versionpreview',{action:'ignore',ref}),{code:'PROTECTED'});
  const before=c.backups;
  await assert.rejects(scoped('versionapply',{token:ticket.token}),{code:'PROTECTED'});
  assert.equal(c.backups,before);
  const red=await scoped('versionlist');
  assert.ok(red.groups.some(g=>g.kind==='conflict'&&g.files.length===2));
  assert(!JSON.stringify(red).includes('haokan'));
  assert(!JSON.stringify(red).includes('huangtao'));
  await assert.rejects(scoped('versionlist',{source:'haokan',seriesId:'alt-1'}),{code:'PROTECTED'});
  assert(adult.skipped>=1);
  assert.deepEqual(provider.calls,['e1']);
});

test('C10.2 正常解码的错语言、新片无声、时长不同及格式损坏均拒绝接管，原片字节不变',async t=>{
  for(const [name,audio,duration] of [['异语','eng'],['无声',''],['时长不同','zho','3'],['损坏']]){
    await t.test(name,async t=>{
      const c=await fixture(t);
      c.provider.data=audio===undefined?c.high.subarray(0,100):await c.sample(name,'384x216',audio,duration);
      await c.check();
      const suggestion=(await c.call('versionlist')).groups.find(g=>g.kind==='offer');
      await c.commit(suggestion,'fetch');await c.finish();
      const task=c.downloads.offlineTasks().find(t=>t.replacement==='upgrade');
      assert.equal(task.status,'failed');
      assert.equal((await c.downloads.localEpisodes(source,seriesId)).items[0].file,c.url);
      assert.deepEqual(await fs.readFile(c.original),c.low);
      assert(!task.episodes.some(ep=>ep.retainedFile));
    });
  }
});

test('C10.3 生成建议后主动忽略只抑制该档位，撤销后自动下载仍保留原片和旧开关',async t=>{
  const c=await fixture(t),{provider,call}=c;
  await call('settings',{autoUpgrade:true});
  await c.check();
  const offer=async()=>(await call('versionlist')).groups.find(g=>g.kind==='offer');
  await c.commit(await offer(),'ignore');
  await c.offline.maintain();await c.finish();assert.deepEqual(provider.calls,['e1']);
  assert.equal((await call('versionlist')).legacy,true);
  await c.commit(await offer(),'undo');
  await c.offline.maintain();await c.finish();await c.start();
  assert.deepEqual(provider.calls,['e1','e1']);
  assert.equal((await c.downloads.localEpisodes(source,seriesId)).items[0].file,c.url);
  assert.equal((await call('versionlist')).legacy,true);
  assert.equal((await call('versionlist')).groups.find(g=>g.kind==='episode').files.length,2);
});

test('C10.3 预览后变更顺序或丢失下载权限即阻止入队，确认令牌不可重放',async t=>{
  const c=await fixture(t),{call}=c;
  await c.check();
  const offer=(await call('versionlist')).groups.find(g=>g.kind==='offer');
  const first=await c.preview(offer,'fetch');
  await assert.rejects(call('versionapply',{token:first.token},Object.assign(()=>true,{download:()=>false})),/权限/);
  await assert.rejects(call('versionapply',{token:first.token}),/过期/);
  const second=await c.preview(offer,'fetch');
  c.detail.directoryPending=true;
  await assert.rejects(call('versionapply',{token:second.token}),/暂不自动|核对|目录/);
  assert.deepEqual(c.provider.calls,['e1']);
});

test('C10.3 候选下载中原片被同长度同时间的另一文件替换，必须拒绝发表',async t=>{
  const c=await fixture(t),{call,provider,original}=c;
  // 使用毫秒可精确表示的时间戳以区分文件身份核验与仅比较长度和时间。
  const time=new Date('2025-08-01T00:00:00.000Z');
  await fs.utimes(original,time,time);
  const state=path.join(c.dataDir,'downloads','tasks.json');
  const tasks=c.downloads.offlineTasks();tasks[0].episodes[0].modified=time.getTime();
  await c.downloads.shutdown();c.downloads=null;
  await fs.writeFile(state,JSON.stringify({version:1,tasks}));
  await c.start();
  await c.check();
  const offer=(await call('versionlist')).groups.find(g=>g.kind==='offer');
  provider.hold=true;
  await c.commit(offer,'fetch');
  await until(()=>!!provider.release);
  await fs.rename(original,original+'.bak');
  await fs.copyFile(original+'.bak',original);await fs.utimes(original,time,time);
  provider.release();await c.finish();
  assert.equal(c.downloads.offlineTasks().find(t=>t.replacement==='upgrade').status,'failed');
  assert.deepEqual(await fs.readFile(original+'.bak'),c.low);
});
