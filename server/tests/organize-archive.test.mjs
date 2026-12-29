import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {execFileSync,spawnSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {setTimeout as wait} from 'node:timers/promises';
import {openDb} from '../db.mjs';
import {createDownloads} from '../downloads.mjs';
import {createOffline} from '../offline.mjs';
import {episodeNfo} from '../episode-nfo.mjs';
import {readAuditArchive,versionedArchiveName,versionedArchiveMarker} from '../season-archive.mjs';
import {inspectSeasonFiles} from '../season-files.mjs';

const options={timeout:30000,skip:['ffmpeg','ffprobe'].some(n=>spawnSync(n,['-version']).status!==0)&&'需要 FFmpeg'};
const cleared={source:'huangtao',seriesId:'33'},fresh={source:'huangguo',seriesId:'34'};
const entries=async dir=>Promise.all((await fs.readdir(dir)).sort().map(async n=>[n,await fs.readFile(path.join(dir,n))]));
async function fixture(t,{direct=false,migrated=false,logs=[]}={}){
  const dataDir=await fs.mkdtemp(path.join(tmpdir(),'aikan-organize-')),db=openDb(dataDir);
  const file=path.join(dataDir,'sample.mp4');
  execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','color=s=96x128:d=0.5','-c:v','libx264','-movflags','+faststart',file]);
  const bytes=await fs.readFile(file);
  const catalog={async detail(source,id){
    const totalEpisodes=id===fresh.seriesId?3:1;
    return {source,id,title:'合成样本第'+id[0]+'季',builtin:true,finished:true,subscriptionComplete:true,totalEpisodes,
      episodes:Array.from({length:totalEpisodes},(_,n)=>({id:id+'e'+(n+1),name:'第'+(n+1)+'集'}))};
  }};
  const provider={async stream(){return {codec:'h264',quality:'720p',total:bytes.length,chunk:async()=>bytes};}};
  let downloads,offline;
  const open=async()=>{
    offline?.stop();
    downloads=createDownloads({dataDir,catalog,provider,log(s){logs.push(s);}});
    await downloads.ready;
    offline=createOffline({db,dataDir,catalog,provider,downloads,canManage:true});
  };
  t.after(async()=>{offline?.stop();db.close();await fs.rm(dataDir,{recursive:true,force:true,maxRetries:3});});
  await open();
  const finish=async()=>{
    for(let i=0;i<1000;i++){
      // done 先于最终索引保存；故障注入必须等下载器完全退出收尾阶段。
      if(downloads.idleForMaintenance()&&!downloads.list().tasks.some(t=>t.status==='queued'))return;
      await wait(10);
    }
    assert.fail('下载未完成');
  };
  const item=id=>downloads.offlineTasks().find(t=>t.id===id);
  const create=async(source,id,library)=>{
    const task=await downloads.create({source,id,library,mode:'all',merge:false});
    await finish();
    assert.equal(downloads.get(task.id).status,'done');
    return item(task.id);
  };
  const action=(op,body)=>offline.action(0,op,body,null,null,()=>true);
  const preview=(key,ids)=>action('preview',{...key,watchedOnly:false,removeSeasonFiles:true,groups:[{...key,ids,includeMerged:true}]});
  const first=await create('huangguo','11');
  const groupId=first.library.groupId;
  const second=await create('huangguo','22',{groupId,season:2});
  const old=await create(cleared.source,cleared.seriesId,{groupId,season:3});
  await action('seen',{...cleared,ids:['33e1'],seen:true});
  const plan=await preview(cleared,['33e1']);
  await action('confirm',{...cleared,token:plan.token});
  await action('detach',{...cleared,taskId:old.id,groupId,season:3});
  await open();
  const empty=item(old.id);
  assert.ok(empty.seasonFilesRemoved&&!empty.archiveRecord);
  await assert.rejects(fs.readdir(old.dir),{code:'ENOENT'});
  db.prepare("INSERT INTO subscriptions VALUES(0,?,?,'v1',0,'{}','{}',0,0)").run(fresh.source,fresh.seriesId);
  const placement={groupId,season:3};
  const current=await create(migrated?'hongguo':fresh.source,fresh.seriesId,direct?placement:undefined);
  for(const ep of current.episodes){
    const target=path.join(current.dir,ep.file.replace(/\.mp4$/,'.nfo'));
    const content=episodeNfo({show:current.library.seriesName,season:3,episode:ep.number,title:ep.name});
    await fs.writeFile(target,content,{flag:'wx'}).catch(e=>{if(e.code!=='EEXIST')throw e;});
    assert.equal(await fs.readFile(target,'utf8'),content);
  }
  const organize=()=>downloads.organize(current.id,placement);
  return {first,second,empty,current,db,dataDir,open,finish,action,preview,item,organize,get downloads(){return downloads;}};
}

for(const direct of [false,true])test((direct?'直接入队':'手动整理')+'复用已解绑清空季目录，重启后分集资料、预览、旧季恢复各自独立',options,async t=>{
  const f=await fixture(t,{direct}),{first,second,empty,current,db,dataDir}=f;
  const before=await entries(current.dir);
  const prior=[f.item(first.id),f.item(second.id)];
  const history=()=>['subscriptions','offline_seen'].map(table=>db.prepare('SELECT * FROM '+table).all());
  const rows=history();
  if(!direct){
    assert.notEqual(current.dir,empty.dir);
    assert.deepEqual(await f.organize(),{ok:true});
    await assert.rejects(fs.readdir(current.library.seriesDir),{code:'ENOENT'});
  }
  await f.open();
  const moved=f.item(current.id),detached=f.item(empty.id);
  assert.deepEqual([f.item(first.id),f.item(second.id)],prior);
  assert.deepEqual(history(),rows);
  assert.equal(moved.dir,empty.dir);
  assert.equal(moved.library.groupId,first.library.groupId);
  assert.notEqual(detached.dir,moved.dir);
  assert.deepEqual({...detached,dir:empty.dir,library:{...detached.library,seriesDir:empty.library.seriesDir}},empty);
  await assert.rejects(fs.readdir(detached.library.seriesDir),{code:'ENOENT'});
  const unchanged=list=>list.filter(([name])=>!name.endsWith('.json'));
  assert.deepEqual(unchanged(await entries(moved.dir)),unchanged(before));
  const doc=await readAuditArchive(dataDir,[moved]);
  assert.equal(doc.groupId,first.library.groupId);
  assert.deepEqual(doc.episodes.map(e=>[e.status,e.file]),moved.episodes.map(e=>['ready',e.file]));
  assert.equal(await readAuditArchive(dataDir,[detached]),null);
  assert.deepEqual(await inspectSeasonFiles({root:dataDir,tasks:[detached],allTasks:f.downloads.shelfTasks()}),
    {files:[],folders:[],preserved:0});
  await assert.rejects(f.preview(cleared,[]),/没有可删除的资料/);
  const plan=await f.preview(fresh,moved.episodes.map(e=>e.epId));
  assert.equal(plan.count,3);
  assert.equal(plan.seasonFiles.count,8);
  assert.equal(plan.seasonFiles.preserved,0);
  assert.equal(plan.seasonFiles.folders,1);
  await assert.rejects(f.downloads.create({source:cleared.source,id:cleared.seriesId,mode:'all'}),/主动清理/);
  const snapshot=await entries(moved.dir);
  await f.action('restore',{...cleared,groupId:detached.library.groupId,ids:['33e1']});
  await f.finish();
  const restored=f.downloads.offlineTasks().filter(x=>x.source===cleared.source);
  assert.ok(restored.length>=2&&restored.every(t=>t.dir===detached.dir));
  assert.equal((await readAuditArchive(dataDir,restored)).source,cleared.source);
  assert.deepEqual(await entries(moved.dir),snapshot);
});

test('目标同名档案和旧目录手工文件受保护，不改用另一个目录假装整理成功',options,async t=>{
  const f=await fixture(t),{current,empty}=f;
  const before=await entries(current.dir);
  await fs.mkdir(empty.dir);
  const manual=path.join(empty.dir,path.basename(current.archiveRecord.path));
  await fs.writeFile(manual,'手动档案');
  await assert.rejects(f.organize(),/旧资料|未覆盖/);
  assert.equal(await fs.readFile(manual,'utf8'),'手动档案');
  assert.deepEqual(await entries(current.dir),before);
  assert.deepEqual(f.item(current.id),current);
  assert.deepEqual(f.item(empty.id),empty);
  // 不涉及已解绑任务的空闲季也不能覆盖同名 JSON。
  const target=path.join(empty.library.seriesDir,'Season 04');
  await fs.mkdir(target);
  const conflict=path.join(target,'aikanduanju-season-04.json');
  await fs.writeFile(conflict,'人工第四季');
  await assert.rejects(f.downloads.organize(current.id,{groupId:f.first.library.groupId,season:4}),/未覆盖/);
  assert.equal(await fs.readFile(conflict,'utf8'),'人工第四季');
  assert.deepEqual(await entries(current.dir),before);
});

for(const index of [false,true])test('整理'+(index?'保存索引':'写目标档案')+'失败时撤回已暂存的文件，原路径和登记不变',options,async t=>{
  const f=await fixture(t),{current,empty,dataDir}=f;
  const before=await entries(current.dir),snapshot=f.downloads.offlineTasks();
  const state=path.join(dataDir,'downloads','tasks.json');
  const original=await fs.readFile(state);
  const method=index?'rename':'open',run=fs[method];
  let failed=false;
  fs[method]=async(...args)=>{
    if(!failed&&(index?args[1]===state:path.dirname(args[0])===empty.dir&&path.basename(args[0]).startsWith('.aikan-art-'))){
      failed=true;
      throw Error('模拟写入失败');
    }
    return run(...args);
  };
  try{await assert.rejects(f.organize(),/模拟写入失败/);}
  finally{fs[method]=run;}
  assert.ok(failed);
  assert.deepEqual(f.downloads.offlineTasks(),snapshot);
  assert.deepEqual(await fs.readFile(state),original);
  assert.deepEqual(await entries(current.dir),before);
  await assert.rejects(fs.readdir(empty.dir),{code:'ENOENT'});
  assert.ok(await readAuditArchive(dataDir,[current]));
});

test('旧版迁移原件、版本档案和提交凭据均保留，目标季使用重新登记的 JSON',options,async t=>{
  const f=await fixture(t,{migrated:true}),{current,dataDir}=f;
  const txn='fa821bca-4dc8-47ab-9ef5-61c93590096a';
  const version=path.join(current.dir,versionedArchiveName(3,txn));
  const marker=versionedArchiveMarker(current.seriesId,3,txn);
  const bytes=await fs.readFile(current.archiveRecord.path);
  await fs.writeFile(version,bytes,{flag:'wx'});
  await fs.writeFile(version+'.committed',marker,{flag:'wx'});
  const state=path.join(dataDir,'downloads','tasks.json');
  const stored=JSON.parse(await fs.readFile(state,'utf8'));
  const stat=await fs.lstat(version);
  Object.assign(stored.tasks.find(t=>t.id===current.id).archiveRecord,
    {path:version,migrationTxn:txn,dev:stat.dev,ino:stat.ino,modified:stat.mtimeMs});
  await fs.writeFile(state,JSON.stringify(stored));
  await f.open();
  assert.ok(await readAuditArchive(dataDir,[f.item(current.id)]));
  const result=await f.organize();
  assert.ok(result.ok&&result.retained);
  assert.deepEqual(await fs.readFile(current.archiveRecord.path),bytes);
  assert.deepEqual(await fs.readFile(version),bytes);
  assert.deepEqual(await fs.readFile(version+'.committed'),marker);
  const moved=f.item(current.id);
  assert.equal((await readAuditArchive(dataDir,[moved])).groupId,f.first.library.groupId);
  assert.equal(moved.archiveRecord.migrationTxn,undefined);
});

test('索引提交后原档案路径被换入手工文件时保留新原件并报告',options,async t=>{
  const f=await fixture(t),{current,dataDir}=f;
  const state=path.join(dataDir,'downloads','tasks.json');
  const archive=current.archiveRecord.path;
  const rename=fs.rename;
  let replaced=false;
  fs.rename=async(from,to)=>{
    await rename(from,to);
    if(to===state&&!replaced){
      await fs.writeFile(archive+'.new','用户更换',{flag:'wx'});
      await rename(archive+'.new',archive);
      replaced=true;
    }
  };
  let result;
  try{result=await f.organize();}
  finally{fs.rename=rename;}
  assert.ok(replaced&&result.ok&&result.retained===1);
  assert.equal(await fs.readFile(archive,'utf8'),'用户更换');
  assert.ok(await readAuditArchive(dataDir,[f.item(current.id)]));
});

test('归档先提交和读回新档，旧 JSON 先于其他旧文件退出，撤下旧视频导致目录改号也无遗留',options,async t=>{
  const f=await fixture(t),{current,dataDir,empty}=f;
  const {rename,lstat,open,unlink}=fs;
  const from=current.archiveRecord.path,newDoc=path.join(empty.dir,path.basename(from));
  const state=path.join(dataDir,'downloads','tasks.json');
  const steps=[];
  let changed=false,readBack=false,submitted=false,closed=false;
  fs.unlink=async p=>{
    await unlink(p);
    if(submitted&&path.basename(p).startsWith('.aikan-metadata-'))closed=true;
  };
  fs.rename=async(a,b)=>{
    await rename(a,b);
    if(b===state)submitted=true;
    if(a===from)steps.push('json');
    if(path.dirname(a)===current.dir&&a.endsWith('.mp4')&&!changed){
      changed=true;steps.push('sibling');
    }
  };
  fs.lstat=async(p,opts)=>{
    const s=await lstat(p,opts);
    if(p===current.dir&&changed&&opts?.bigint)s.ino+=17n;
    return s;
  };
  fs.open=async(p,...args)=>{
    const h=await open(p,...args);
    if(p===newDoc&&closed&&!readBack){
      const read=h.read.bind(h);
      h.read=async(...a)=>{
        const r=await read(...a);
        if(r.bytesRead&&!readBack){steps.push('readback');readBack=true;}
        return r;
      };
    }
    return h;
  };
  let result;
  try{result=await f.organize();}finally{Object.assign(fs,{rename,lstat,open,unlink});}
  assert.deepEqual(result,{ok:true});
  assert.deepEqual(steps,['readback','json','sibling']);
  assert.equal((await readAuditArchive(dataDir,[f.item(current.id)])).season,3);
  await assert.rejects(fs.lstat(current.library.seriesDir),{code:'ENOENT'});
});

test('索引已提交但新档案又被替换时，先保护两侧文件，不能回滚已提交的目标',options,async t=>{
  const f=await fixture(t),{current,empty,dataDir}=f;
  const state=path.join(dataDir,'downloads','tasks.json'),updated=path.join(empty.dir,path.basename(current.archiveRecord.path));
  const before=await entries(current.dir),{rename,unlink}=fs;
  let swapped=false,submitted=false;
  fs.rename=async(a,b)=>{
    await rename(a,b);
    if(b===state)submitted=true;
  };
  fs.unlink=async p=>{
    await unlink(p);
    if(!swapped&&submitted&&path.basename(p).startsWith('.aikan-metadata-')){
      swapped=true;
      await rename(updated,updated+'.kept');
      await fs.writeFile(updated,'替换目标',{flag:'wx'});
    }
  };
  try{await assert.rejects(f.organize(),e=>e.code==='PROTECTED'&&!e.indexUncertain&&e.message.includes('已保留原档案'));}finally{Object.assign(fs,{rename,unlink});}
  assert(swapped);
  assert.equal(f.item(current.id).dir,empty.dir);
  assert.deepEqual(await entries(current.dir),before);
  assert.equal(await fs.readFile(updated,'utf8'),'替换目标');
  for(const ep of current.episodes)assert((await fs.lstat(path.join(empty.dir,ep.file))).size>0);
});

for(const fault of ['link','replacement','directory','busy','changed-held'])test('整理后核退旧 JSON 时精确区分并保护 '+fault,options,async t=>{
  const logs=[],f=await fixture(t,{logs}),{current,dataDir}=f;
  const archive=current.archiveRecord.path,state=path.join(dataDir,'downloads','tasks.json');
  const {rename,lstat,open,unlink}=fs,bytes=await fs.readFile(archive);
  let injected=false,held='',transient=0;
  fs.rename=async(a,b)=>{
    await rename(a,b);
    if(b===state&&!injected){
      injected=true;
      if(fault==='link')await fs.link(archive,archive+'.manual');
      if(fault==='replacement'){
        await rename(archive,archive+'.prior');
        await fs.writeFile(archive,bytes,{flag:'wx'});
      }
    }
    if(fault==='changed-held'&&a===archive){held=b;await fs.chmod(held,0o400);}
  };
  fs.lstat=async(p,opt)=>{
    if(injected&&p===archive&&fault==='busy'&&!transient++){
      throw Object.assign(new Error('temporary path failure'),{code:'EAGAIN'});
    }
    const s=await lstat(p,opt);
    if(injected&&fault==='directory'&&p===current.dir&&opt?.bigint)s.ino+=1n;
    return s;
  };
  let r;
  try{r=await f.organize();}finally{Object.assign(fs,{rename,lstat,open,unlink});}
  assert(injected&&r.ok);
  const events=logs.filter(x=>x.includes('"archive_retained"')).map(x=>JSON.parse(x));
  if(fault==='busy'){
    assert(!r.retained);assert(transient>=2);
    await assert.rejects(fs.lstat(current.library.seriesDir),{code:'ENOENT'});
    assert.equal(events.length,0);
  }else{
    assert.equal(r.retained,1);
    assert.equal(events.length,1);
    const info=events[0];assert(info.stage&&info.reason);
    assert(!JSON.stringify(info).includes(current.dir));
    const file=held||archive;
    assert.deepEqual(await fs.readFile(file),bytes);
    if(fault==='link')assert.equal((await fs.lstat(archive)).nlink,2);
    if(fault==='directory')assert.equal(info.reason,'parent');
    if(fault==='replacement')assert.equal(info.reason,'ino');
    if(fault==='changed-held')assert.equal(info.stage,'isolated');
  }
  assert.equal((await readAuditArchive(dataDir,[f.item(current.id)])).groupId,f.first.library.groupId);
});

for(const phase of ['retry','isolated'])test('核退旧档途中目标失效仍保留原档和同级文件 '+phase,options,async t=>{
  const f=await fixture(t),{current,empty,dataDir}=f;
  const state=path.join(dataDir,'downloads','tasks.json'),archive=current.archiveRecord.path;
  const newDoc=path.join(empty.dir,path.basename(archive));
  const before=await entries(current.dir),{rename,lstat,unlink}=fs;
  let committed=false,closed=false,replaced=false;
  const damage=async()=>{
    replaced=true;
    await rename(newDoc,newDoc+'.prior');
    await fs.writeFile(newDoc,'手工替换的目标',{flag:'wx'});
  };
  fs.unlink=async file=>{
    await unlink(file);
    if(committed&&path.basename(file).startsWith('.aikan-metadata-'))closed=true;
  };
  fs.rename=async(a,b)=>{
    await rename(a,b);
    if(b===state)committed=true;
    if(closed&&phase==='isolated'&&a===archive&&!replaced)await damage();
  };
  fs.lstat=async(p,...args)=>{
    if(closed&&phase==='retry'&&p===archive&&!replaced){
      await damage();
      throw Object.assign(Error('模拟读取繁忙'),{code:'EBUSY'});
    }
    return lstat(p,...args);
  };
  try{await assert.rejects(f.organize(),error=>error.code==='PROTECTED'&&!error.indexUncertain&&error.message.includes('已保留原档案'));}
  finally{Object.assign(fs,{rename,lstat,unlink});}
  assert(committed&&closed&&replaced);
  assert.deepEqual(await entries(current.dir),before);
  assert.equal(f.item(current.id).dir,empty.dir);
  assert.equal(await fs.readFile(newDoc,'utf8'),'手工替换的目标');
  for(const ep of current.episodes)assert.equal((await fs.lstat(path.join(empty.dir,ep.file))).size,ep.bytes);
});

for(const phase of ['撤链后','提交前'])for(const persistent of [false,true])test('整理海报复核只接受同一原件 '+phase+(persistent?'持续变化':'短暂变化'),options,async t=>{
  const f=await fixture(t),{current,empty,dataDir}=f;
  const {rmdir,open}=fs,cover=path.join(empty.dir,'poster.jpg');
  const original=await fs.readFile(path.join(current.dir,'poster.jpg')),before=await entries(current.dir);
  let moved=false,opens=0,disturbed=0;
  fs.rmdir=async(p,...args)=>{
    await rmdir(p,...args);
    if(p===current.library.seriesDir)moved=true;
  };
  fs.open=async(p,...args)=>{
    const h=await open(p,...args);
    if(moved===(phase==='撤链后')&&p===cover){
      opens++;
      if(persistent||!disturbed){
        let checked=false;
        const stat=h.stat.bind(h);
        h.stat=async(...args)=>{
          const s=await stat(...args);
          if(!args[0]?.bigint){
            if(checked){s.ctimeMs+=1;disturbed++;}
            checked=true;
          }
          return s;
        };
      }
    }
    return h;
  };
  try{
    if(persistent)await assert.rejects(f.organize(),e=>e.code==='PROTECTED'&&/海报|档案与登记不符/.test(e.message));
    else assert.deepEqual(await f.organize(),{ok:true});
  }finally{Object.assign(fs,{rmdir,open});}
  assert(disturbed>=1&&opens>=2&&opens<=3);
  if(phase==='提交前'&&persistent){
    assert(!moved);
    assert.deepEqual(await entries(current.dir),before);
    assert.equal(f.item(current.id).dir,current.dir);
    await assert.rejects(fs.lstat(cover),{code:'ENOENT'});
    return;
  }
  assert(moved);
  const doc=await readAuditArchive(dataDir,[f.item(current.id)]);
  assert.equal(doc.images.seasonPoster,'Season 03/poster.jpg');
  assert.deepEqual(await fs.readFile(cover),original);
  await assert.rejects(fs.lstat(current.dir),{code:'ENOENT'});
});

test('撤链后海报复核期间换入同字节的新文件，不接受新身份或覆盖副本',options,async t=>{
  const f=await fixture(t),{empty,current}=f;
  const {rmdir,open}=fs,cover=path.join(empty.dir,'poster.jpg');
  const bytes=await fs.readFile(path.join(current.dir,'poster.jpg'));
  let moved=false,replaced=false;
  fs.rmdir=async(p,...args)=>{
    await rmdir(p,...args);
    if(p===current.library.seriesDir)moved=true;
  };
  fs.open=async(p,...args)=>{
    const h=await open(p,...args);
    if(moved&&p===cover&&!replaced){
      const read=h.read.bind(h);
      h.read=async(...args)=>{
        const result=await read(...args);
        await fs.rename(cover,cover+'.prior');
        await fs.writeFile(cover,bytes,{flag:'wx'});
        replaced=true;
        return result;
      };
    }
    return h;
  };
  try{await assert.rejects(f.organize(),e=>e.code==='PROTECTED'&&e.message.includes('海报'));}
  finally{Object.assign(fs,{rmdir,open});}
  assert(moved&&replaced);
  assert.equal(f.item(current.id).dir,empty.dir);
  assert.deepEqual(await fs.readFile(cover),bytes);
  assert.deepEqual(await fs.readFile(cover+'.prior'),bytes);
});
