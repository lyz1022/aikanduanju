import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as wait } from 'node:timers/promises';
import { openDb } from '../db.mjs';
import { createCatalog } from '../catalog.mjs';
import { writeSeasonArchive, versionedArchiveName, versionedArchiveMarker } from '../season-archive.mjs';
import { seasonFacts } from '../season-facts.mjs';
import { auditStamp, createLibraryAudit } from '../library-audit.mjs';

const source='hongguo';
const key=(s,id,ep)=>JSON.stringify(['clean',s,id,ep]);
const digest=data=>createHash('sha256').update(data).digest('hex');

async function fixture(t,counts=[2],groups=1,clock) {
  const dataDir=await fs.mkdtemp(path.join(tmpdir(),'aikan-audit-'));
  const db=openDb(dataDir);
  db.exec('CREATE TABLE offline_state (k TEXT PRIMARY KEY, value TEXT NOT NULL)');
  const tasks=[],targets=[],calls=[];
  let now=100000, audit;
  t.after(async()=>{audit?.stop();db.close();await fs.rm(dataDir,{recursive:true,force:true});});
  for(const [i,count] of counts.entries()){
    const groupId='group'+i%groups, season=Math.floor(i/groups)+1;
    const seriesId=String(7100000000000000000n+BigInt(i)),seriesDir=path.join(dataDir,groupId),dir=path.join(seriesDir,'season'+season);
    await fs.mkdir(dir,{recursive:true});
    const task={source,seriesId,id:'task'+i,dir,title:'合成剧目',totalEpisodes:300,finished:true,status:'done',
      library:{groupId,season,seriesName:'合成剧目',seriesDir},episodes:[],merged:{status:'none'}};
    for(let n=1;n<=count;n++){
      const epId=String(7200000000000000000n+BigInt(i*1000+n));
      const file=n+'.mp4',full=path.join(dir,file);
      await fs.writeFile(full,'synthetic '+epId);
      const {size:bytes,mtimeMs:modified}=await fs.stat(full);
      task.episodes.push({epId,number:n,index:n-1,name:'第 '+n+' 集',status:'done',file,bytes,modified});
    }
    await fs.writeFile(path.join(dir,'season.nfo'),'<season/>');
    await writeSeasonArchive({root:dataDir,owners:[task],refs:{}});
    tasks.push(task);targets.push({source,seriesId,season,groupId});
  }
  const statement=db.prepare('SELECT 1 FROM offline_state WHERE k=?');
  const excluded=(s,id,ep)=>!!statement.get(key(s,id,ep));
  const downloads={shelfTasks:()=>tasks,offlineTasks:(include=()=>true)=>structuredClone(tasks.filter(include))};
  const catalog={async legacyMigrationDetail(s,id){
    assert.equal(s,source);
    const i=tasks.findIndex(task=>task.seriesId===id),task=tasks[i],number=task.library.season;
    calls.push(i);now+=1000;
    const episodes=task.episodes.map(e=>({id:e.epId,number:e.number,name:e.name})),total=episodes.length;
    return {source,id,numberStart:1,totalEpisodes:total,episodes,finished:true,subscriptionComplete:true,
      seasonLookupOk:true,gapRanges:[],gapLabel:'',seasons:tasks.filter(m=>m.library.groupId===task.library.groupId)
        .map(m=>({id:m.seriesId,season:m.library.season,episodes:m.episodes.length,playable:true,current:m===task})),
      legacyMigrationProof:{kind:'hongguo-official-metadata-v1',sourceId:id,checkedAt:now,season:number,
        seasonTotal:total,directoryTotal:total,completionEvidence:'confirmed-ended'}};
  }};
  const reopen=()=>{
    audit?.stop();
    audit=createLibraryAudit({db,downloads,catalog,dataDir,excluded,now:clock||(()=>now)});
  };
  reopen();
  const run=(op='status',visible=targets,uid=0)=>audit.run(uid,op,visible);
  async function settle(op='start',visible=targets,uid=0){
    let report=await run(op,visible,uid);
    for(let i=0;i<2000&&report.status==='running';i++){await wait(5);report=await run('status',visible,uid);}
    assert.equal(report.status,'done');
    return report;
  }
  return {tasks,targets,db,catalog,downloads,calls,run,settle,reopen,evidence:x=>audit.evidence(x),dataDir};
}

test('A03.1 固定 79 部 249 季，红果 203 季逐项匹配，外部、恢复和不可核来源分别交代',async t=>{
  const f=await fixture(t,Array(203).fill(1),37);
  const other=Array.from({length:46},(_,i)=>({source:i===0?'external':i===1?'archive':'other',
    external:i===0,recovered:i===1,seriesId:'id'+i,season:i<42?1:2,groupId:'other'+i%42}));
  const targets=f.targets.concat(other);
  assert.equal(new Set(targets.map(row=>row.groupId)).size,79);
  assert.deepEqual(await f.run(),{status:'idle',total:0,done:0,items:[]});
  const result=await f.settle('start',targets);
  assert.equal(result.total,249);assert.equal(result.done,249);assert.equal(result.items.length,249);
  assert.equal(new Set(result.items.map(e=>[e.source,e.seriesId].join('|'))).size,249);
  assert.equal(result.items.filter(e=>e.source===source&&e.status==='verified').length,203);
  assert.equal(result.items.filter(e=>e.status==='skipped'&&e.message).length,46);
  assert.match(result.items[203].message,/外部/);assert.match(result.items[204].message,/恢复/);
  assert.deepEqual(f.calls,Array.from({length:203},(_,i)=>i));
  assert.equal((await f.run('status',targets.slice(0,2))).items.length,2);
  assert.equal((await f.run('status',targets,9)).status,'idle');
  assert.doesNotMatch(JSON.stringify(result),/synthetic|aikan-audit|\.mp4|\.json|roster|7200000000000/);
});

test('A03.2 暂停只在季边界生效，重启续查，断网不覆盖已完成季，实际文件变化仅重验对应季',async t=>{
  const f=await fixture(t,[1,1,1]);
  const entered=Promise.withResolvers(),release=Promise.withResolvers(),original=f.catalog.legacyMigrationDetail;
  f.catalog.legacyMigrationDetail=async(...args)=>{
    entered.resolve();await release.promise;
    const result=await original(...args);
    if(f.calls.length===2)throw Object.assign(Error('private http://secret.invalid'),{code:'TIMEOUT'});
    return result;
  };
  const job=await f.run('start');
  assert.equal(job.status,'running');
  await entered.promise;
  await f.run('pause');release.resolve();
  for(let i=0;i<500&&(await f.run()).status==='running';i++)await wait(5);
  const paused=await f.run();
  assert.equal(paused.status,'paused');assert.equal(paused.done,1);assert.deepEqual(f.calls,[0]);
  f.reopen();
  assert.equal((await f.run()).status,'paused');
  const partial=await f.settle('resume');
  assert.deepEqual(f.calls,[0,1,2]);assert.equal(partial.items[1].status,'waiting');
  assert.doesNotMatch(JSON.stringify(partial),/private|http|secret/);
  f.reopen();
  assert.equal((await f.settle('resume')).items[1].status,'verified');
  assert.deepEqual(f.calls,[0,1,2,1]);
  const task=f.tasks[0];
  await fs.writeFile(path.join(task.dir,'1.mp4'),'damaged');
  const changed=await f.settle('resume');
  assert.equal(changed.items[0].status,'conflict');assert.equal(f.evidence(f.targets[0]),null);
  assert.equal(f.calls.filter(i=>i!==0).length,3);
});

test('A03.3/A02.3 核验两次只写独立检查点，文件、NFO、档案、追更基准、排除与任务均不改变',async t=>{
  const f=await fixture(t,[2]);
  f.db.prepare('INSERT INTO offline_state VALUES (?,?)').run(key(source,'other','removed'),'52');
  const row=f.tasks[0],before=structuredClone(f.tasks);
  f.db.prepare('INSERT INTO subscriptions VALUES (?,?,?,?,?,?,?,?,?)')
    .run(0,source,row.seriesId,'v1',1,'{}',JSON.stringify({known:row.episodes.map(e=>e.epId),total:2}),1,0);
  const snapshot=async()=>({
    tasks:structuredClone(f.tasks),subscription:f.db.prepare('SELECT * FROM subscriptions').all(),
    exclusions:f.db.prepare('SELECT * FROM offline_state').all(),
    files:await Promise.all((await fs.readdir(row.dir)).sort().map(async name=>{
      const file=path.join(row.dir,name),st=await fs.stat(file);
      return [name,st.ino,st.mtimeMs,digest(await fs.readFile(file))];
    }))
  });
  const original=await snapshot();
  const a=await f.settle(),b=await f.settle();
  assert.equal(a.items[0].status,'verified');assert.deepEqual(a.items.map(({checkedAt,...rest})=>rest),b.items.map(({checkedAt,...rest})=>rest));
  assert.deepEqual(f.tasks,before);assert.deepEqual(await snapshot(),original);
});

test('A02.1 两份无历史目录的 300 集旧档案，经完整独立证据显示 83 和 77，保留旧分母',async t=>{
  const f=await fixture(t,[83,77]),report=await f.settle();
  assert.deepEqual(report.items.map(({status,previous,listed,verified})=>[status,previous,listed,verified]),
    [['verified',300,83,83],['verified',300,77,77]]);
  f.reopen();
  const totals=f.targets.map((target,i)=>{
    const item={...target,total:300,episodes:f.tasks[i].episodes.map(e=>({id:e.epId,number:e.number,status:'ready'}))};
    const proof=f.evidence(item);
    assert.equal(proof.complete,true);
    assert.deepEqual(proof.roster,item.episodes.map(e=>[e.id,e.number]));
    const facts=seasonFacts(item,{proof});
    assert.equal(facts.protectedTotal,300);return facts.displayTotal;
  });
  assert.deepEqual(totals,[83,77]);assert.equal(totals[0]+totals[1],160);
  assert(f.tasks.every(task=>task.totalEpisodes===300&&!task.archiveRecord.complete&&!task.archiveList));
  assert.equal(f.evidence({...f.targets[0],season:2}),null);
  assert.equal(f.evidence({...f.targets[0],orderPending:true}),null);
});

test('A02.2 缩表、换季、缺少身份、冲突、陈旧证据、未确认完结或超时都撤回展示授权',async t=>{
  const f=await fixture(t,[3,2]),original=f.catalog.legacyMigrationDetail;
  const bad=[
    d=>{d.episodes.pop();},
    d=>{d.episodes[0].id=f.tasks[1].episodes[0].epId;},
    d=>{d.seasons[1].season=3;},
    d=>{d.legacyMigrationProof.season=2;},
    d=>{d.legacyMigrationProof.checkedAt-=31000;},
    d=>{d.episodes[1].number=1;},
    d=>{d.episodes[0].id=Number(d.episodes[0].id);},
    d=>{d.subscriptionComplete=false;},
    d=>{d.legacyMigrationProof.completionEvidence='unknown';},
    d=>{d.countDisputed=true;},
    d=>{d.directoryPending=true;},
    ()=>{throw Error('https://secret.invalid');}
  ];
  const targets=[f.targets[0]];
  assert.equal((await f.settle('start',targets)).items[0].status,'verified');
  for(const mutate of bad){
    f.catalog.legacyMigrationDetail=async(...args)=>{const detail=await original(...args);mutate(detail);return detail;};
    const result=await f.settle('start',targets);
    assert.notEqual(result.items[0].status,'verified');assert.equal(f.evidence(targets[0]),null);
    assert.equal(f.tasks[0].totalEpisodes,300);
  }
});

test('A03.2/A02.2 手动排除、检测损坏、历史 ID 不全及原档案变化均阻断，停止后迟到响应不发布',async t=>{
  const f=await fixture(t,[2]),target=f.targets[0],task=f.tasks[0];
  const ep=task.episodes[0],file=path.join(task.dir,ep.file);
  const state=f.db.prepare('INSERT OR REPLACE INTO offline_state VALUES (?,?)');
  const blocked=async op=>{
    const report=await f.settle(op);assert.notEqual(report.items[0].status,'verified');assert.equal(f.evidence(target),null);
  };
  await f.settle();
  state.run(key(source,task.seriesId,ep.epId),'55');await blocked('resume');
  f.db.exec('DELETE FROM offline_state');
  const st=await fs.stat(file);
  state.run(JSON.stringify(['inspect',source,task.seriesId,ep.epId]),JSON.stringify({ok:false,stamp:JSON.stringify([st.dev,st.ino,st.size,st.mtimeMs])}));
  await blocked('resume');
  f.db.exec('DELETE FROM offline_state');
  f.db.prepare('INSERT INTO subscriptions VALUES (?,?,?,?,?,?,?,?,?)')
    .run(0,source,task.seriesId,'v1',1,'{}',JSON.stringify({known:['7900000000000000001']}),1,0);
  await blocked('resume');
  f.db.exec('DELETE FROM subscriptions');
  const entered=Promise.withResolvers(),release=Promise.withResolvers(),original=f.catalog.legacyMigrationDetail;
  f.catalog.legacyMigrationDetail=async(...args)=>{entered.resolve();await release.promise;return original(...args);};
  await f.run('start');await entered.promise;f.reopen();
  assert.equal((await f.run()).status,'paused');release.resolve();await wait(20);
  assert.equal(f.evidence(target),null);assert.equal((await f.run()).done,0);
  await fs.appendFile(task.archiveRecord.path,' ');await blocked('resume');
});

test('A02.2 已消失的手动排除、旧目录、父季归属证据不能被当前较短目录抹去',async t=>{
  const f=await fixture(t),[row]=f.tasks,[target]=f.targets;
  const other='7900000000000000001';
  const write=f.db.prepare('INSERT INTO offline_state VALUES (?,?)');
  write.run(key(source,row.seriesId,other),'123');
  assert.equal((await f.settle()).items[0].status,'conflict');
  f.db.exec('DELETE FROM offline_state');
  write.run(JSON.stringify(['catalog',source,row.seriesId]),JSON.stringify({episodes:[{id:other,number:1}]}));
  assert.equal((await f.settle('resume')).items[0].status,'conflict');
  f.db.exec('DELETE FROM offline_state');
  f.db.prepare('INSERT INTO subscriptions VALUES (?,?,?,?,?,?,?,?,?)').run(0,source,row.seriesId,'v1',1,'{}',
    JSON.stringify({expectedSeason:{parentId:other,parentSeason:1,season:2,firstId:other}}),1,0);
  assert.equal((await f.settle('resume')).items[0].status,'conflict');
  assert.equal(f.evidence(target),null);
});

test('A02.2 合并文件必须与档案覆盖同一批 ID，展示证据不能覆盖更新过的任务或档案',async t=>{
  const f=await fixture(t),[task]=f.tasks,[target]=f.targets;
  const file='merged.mp4';
  await fs.writeFile(path.join(task.dir,file),'synthetic movie');
  const {size:bytes,mtimeMs:modified}=await fs.stat(path.join(task.dir,file));
  task.merged={file,status:'done',episodeIds:task.episodes.map(e=>e.epId),bytes,modified};
  await writeSeasonArchive({root:f.dataDir,owners:[task],refs:{}});
  const report=await f.settle(),at=report.items[0].checkedAt;
  assert.equal(report.items[0].status,'verified');
  assert.equal(f.evidence({...target,updatedAt:at+1}),null);
  assert.equal(f.evidence({...target,lastVerifiedAt:at+1}),null);
  task.merged.episodeIds.reverse();
  assert.equal((await f.settle('resume')).items[0].status,'conflict');
  assert.equal(f.evidence(target),null);
});

test('A03.1 单季历史破损只标记该季，报告和检查点不存原文、分集地址与本地路径',async t=>{
  const f=await fixture(t,[1,1]);
  f.db.prepare('INSERT INTO subscriptions VALUES (?,?,?,?,?,?,?,?,?)')
    .run(0,source,f.tasks[0].seriesId,'v1',1,'{}','malformed secret',1,0);
  const targets=[...f.targets,{source:'external',external:true,seriesId:'https://secret.invalid/hidden',season:1,groupId:'x'}];
  const report=await f.settle('start',targets);
  assert.deepEqual(report.items.map(row=>row.status),['conflict','verified','skipped']);
  for(const value of [report,...['library_audit_runs','library_audit_items','library_audit_evidence']
      .map(name=>f.db.prepare('SELECT * FROM '+name).all())])
    assert.doesNotMatch(JSON.stringify(value),/secret|http|aikan-audit|\.mp4|\.json/);
});

test('A03.2 目录读取期间任务变动不能发表旧证据，续查得到新结果',async t=>{
  const f=await fixture(t),original=f.catalog.legacyMigrationDetail;
  f.catalog.legacyMigrationDetail=async(...args)=>{
    const result=await original(...args);
    f.tasks[0].episodes[0].number++;
    return result;
  };
  assert.equal((await f.settle()).items[0].status,'waiting');
  assert.equal(f.evidence(f.targets[0]),null);
  f.tasks[0].episodes[0].number--;f.catalog.legacyMigrationDetail=original;
  assert.equal((await f.settle('resume')).items[0].status,'verified');
});

test('A03.2 进程中断后从 SQLite 续查，旧实例迟到的成功不得覆盖新实例的待核记录',async t=>{
  const f=await fixture(t),entered=Promise.withResolvers(),release=Promise.withResolvers();
  const original=f.catalog.legacyMigrationDetail;
  f.catalog.legacyMigrationDetail=async(...args)=>{
    const detail=await original(...args);entered.resolve();await release.promise;return detail;
  };
  await f.run('start');await entered.promise;
  const current=createLibraryAudit({db:f.db,dataDir:f.dataDir,downloads:f.downloads,catalog:{legacyMigrationDetail:async()=>null}});
  t.after(()=>current.stop());
  assert.equal((await current.run(0,'status',f.targets)).status,'paused');
  await current.run(0,'resume',f.targets);
  for(let i=0;i<100&&(await current.run(0,'status',f.targets)).status==='running';i++)await wait(5);
  release.resolve();await wait(30);
  const report=await current.run(0,'status',f.targets);
  assert.equal(report.items[0].status,'waiting');assert.equal(current.evidence(f.targets[0]),null);
});

test('A02.1/A02.2 官方目录解析器仅接受独立元数据，V2 档案必须有精确匹配的提交标记',async t=>{
  const f=await fixture(t,[3],1,Date.now),[task]=f.tasks,[target]=f.targets;
  const txn='9da81549-2420-4e6a-8556-ddf55eb3c749';
  const file=path.join(task.dir,versionedArchiveName(target.season,txn)),marker=file+'.committed';
  await fs.rename(task.archiveRecord.path,file);
  Object.assign(task.archiveRecord,{path:file,migrationTxn:txn});
  await fs.writeFile(marker,versionedArchiveMarker(task.seriesId,target.season,txn));
  let contacts=0;
  const provider={async legacyMigrationEvidence(id){
    contacts++;
    return {checkedAt:Date.now(),directory:{bookId:id,count:3,entries:task.episodes.map(e=>({id:e.epId,number:e.number})),
      completionText:'全3集'},seasons:[{id,season:1,episodes:3,playable:true,completionText:'已完结'}]};
  }};
  f.catalog.legacyMigrationDetail=createCatalog({provider,sources:{get:id=>({id,type:'builtin',builtin:true})}}).legacyMigrationDetail;
  assert.equal((await f.settle()).items[0].status,'verified');
  assert.equal(f.evidence(target).roster.length,3);
  await fs.writeFile(marker,versionedArchiveMarker('7100000000000000999',target.season,txn));
  assert.equal((await f.settle('resume')).items[0].status,'conflict');
  assert.equal(f.evidence(target),null);assert.equal(contacts,1);
});

test('A03.3 只读核验尊重原有改号保护，拒绝不一致的文件身份与损坏的历史清单',async t=>{
  const f=await fixture(t),[task]=f.tasks,[target]=f.targets;
  const called=[];
  f.downloads.orderRecoveryPending=async()=>true;
  for(const method of ['orderStatus','inspectSeries','create','mergeSeries','buildArchive'])
    f.downloads[method]=()=>called.push(method);
  assert.equal((await f.settle()).items[0].status,'waiting');
  assert.equal(f.calls.length,0);
  f.downloads.orderRecoveryPending=async()=>false;
  const e=task.episodes[0];
  e.ino=(await fs.stat(path.join(task.dir,e.file))).ino+1;
  assert.equal((await f.settle('resume')).items[0].status,'conflict');
  delete e.ino;
  const duplicate={id:e.epId,number:e.number};
  for(const list of [null,{rows:[]},{rows:[duplicate,duplicate]}]){
    task.archiveList=list;
    assert.equal((await f.settle('resume')).items[0].status,'conflict');
    assert.equal(f.evidence(target),null);
  }
  delete task.archiveList;
  assert.equal((await f.settle('resume')).items[0].status,'verified');
  assert.deepEqual(called,[]);
});

test('A03.2 另一账号未取得目录后，续查重新核验丢失的共享证据，不复用或泄露别人的报告',async t=>{
  const f=await fixture(t,[2,1]),[first,privateSeason]=f.targets,original=f.catalog.legacyMigrationDetail;
  const a=await f.settle('start',f.targets,0);
  assert.equal(a.items[0].status,'verified');
  f.catalog.legacyMigrationDetail=async(...args)=>{await original(...args);return null;};
  const b=await f.settle('start',[first],1);
  assert.equal(b.items[0].status,'waiting');assert.equal(f.evidence(first),null);
  f.catalog.legacyMigrationDetail=original;
  const resumed=await f.settle('resume',f.targets,0);
  assert.deepEqual(f.calls,[0,1,0,0]);
  assert.equal(resumed.items[0].status,'verified');
  assert.equal(f.evidence(first).checkedAt,resumed.items[0].checkedAt);
  assert.notEqual(resumed.items[0].checkedAt,a.items[0].checkedAt);
  assert.deepEqual(resumed.items[1],a.items[1]);
  const second=await f.run('status',f.targets,1);
  assert.deepEqual(second,b);assert.ok(!JSON.stringify(second).includes(privateSeason.seriesId));
});

test('A03.2 时间、绑定、逐集身份或版本不同的共享证据不能跳过复核',async t=>{
  const f=await fixture(t),[target]=f.targets;
  const read=f.db.prepare('SELECT proof FROM library_audit_evidence'),write=f.db.prepare('UPDATE library_audit_evidence SET proof=?');
  const original=await f.settle();
  await f.settle('resume');assert.equal(f.calls.length,1);
  for(const mutate of [p=>p.checkedAt--,p=>p.groupId='another',p=>p.roster[0][0]='7999999999999999999',
      p=>p.version--,p=>p.revision='other',p=>p.auditStamp='other']){
    const proof=JSON.parse(read.get().proof);
    const calls=f.calls.length;
    mutate(proof);write.run(JSON.stringify(proof));
    const report=await f.settle('resume');
    assert.equal(f.calls.length,calls+1);
    assert.equal(report.items[0].status,'verified');
    assert.equal(f.evidence(target).checkedAt,report.items[0].checkedAt);
    assert.notEqual(report.items[0].checkedAt,original.items[0].checkedAt);
  }
});

for(const firstValid of [true,false]){
  test('A03.2 跨账号同季并发，先发的'+(firstValid?'成功不能复活已撤回的证据':'冲突不能撤回后发的成功证据'),async t=>{
    const f=await fixture(t),[target]=f.targets,original=f.catalog.legacyMigrationDetail;
    const entered=Promise.withResolvers(),release=Promise.withResolvers();
    let reads=0;
    f.downloads.orderRecoveryPending=async()=>{
      if(++reads===2){entered.resolve();await release.promise;}
      return false;
    };
    f.catalog.legacyMigrationDetail=async(...args)=>{
      const d=await original(...args);
      if((f.calls.length===1)!==firstValid)d.countDisputed=true;
      return d;
    };
    const first=f.settle('start',f.targets,0);
    await entered.promise;
    const second=f.settle('start',f.targets,1);
    await Promise.race([second,wait(100)]);
    release.resolve();
    const [a,b]=await Promise.all([first,second]);
    assert.equal(a.items[0].status,firstValid?'verified':'conflict');
    assert.equal(b.items[0].status,firstValid?'conflict':'verified');
    if(firstValid)assert.equal(f.evidence(target),null);
    else assert.equal(f.evidence(target)?.checkedAt,b.items[0].checkedAt);
  });
}

test('A02.2 书架仅按任务索引比对档案登记版本，原分集 ID 不变也要撤销旧展示证据',async t=>{
  const f=await fixture(t),[target]=f.targets,[task]=f.tasks;
  await f.settle();
  const prior=auditStamp(f.tasks),record=task.archiveRecord;
  assert.ok(prior);assert.equal(f.evidence({...target,auditStamp:prior}).complete,true);
  assert.equal(auditStamp([]),'');
  assert.equal(auditStamp([task,structuredClone(task)]),'');
  assert.equal(f.evidence({...target,auditStamp:''}),null);
  const sibling={...task,id:'extra',archiveRecord:undefined};
  assert.equal(auditStamp([task,sibling]),auditStamp([sibling,task]));
  for(const change of [{digest:'a'.repeat(64)},{path:record.path+'.other'},{modified:record.modified+1},
      {ino:record.ino+1},{updatedAt:record.updatedAt+1},{migrationTxn:'changed'}]){
    const changed=auditStamp([{...task,archiveRecord:{...record,...change}}]);
    assert.notEqual(changed,prior);
    assert.equal(f.evidence({...target,auditStamp:changed}),null);
  }
  const before=structuredClone(f.tasks);
  const report=await f.run();
  assert.doesNotMatch(JSON.stringify(report),/auditStamp|revision|roster/);
  assert.deepEqual(f.tasks,before);
});
test('A02 已核实身份被另一个季占用时，书架立即停止应用旧校正',async t=>{
  const f=await fixture(t,[2,2]);
  await f.settle('start');
  const [a,b]=f.tasks;
  assert.equal(f.evidence(f.targets[0])?.verified,2);
  b.episodes[0].epId=a.episodes[0].epId;
  assert.equal(f.evidence(f.targets[0]),null);
});
test('A03 删除账号后尚未结束的核验不可再次写入个人进度，也不能移除站点记录',async t=>{
  const f=await fixture(t,[1]);
  f.db.exec("INSERT INTO users VALUES (7,'audit-7','-','-',1)");
  await f.settle('start');
  await f.run('start',f.targets,7);
  f.db.exec('DELETE FROM users WHERE id=7');
  await wait(25);
  for(const table of ['library_audit_runs','library_audit_items']){
    const owners=f.db.prepare('SELECT DISTINCT owner FROM '+table).all().map(x=>x.owner);
    assert.deepEqual(owners,[0]);
  }
});
test('A03 续查变更可见范围时，不把上轮结果当作已复查，不漏掉重新可见的季',async t=>{
  const f=await fixture(t,[1,1]);await f.settle();
  const start=await f.run('resume',f.targets.slice(0,1));
  assert.equal(start.done,0);assert.deepEqual(start.items,[]);
  for(let i=0;i<100&&(await f.run()).status==='running';i++)await wait(5);
  const restored=await f.run();
  assert.equal(restored.status,'paused');assert.equal(restored.done,1);
  assert.equal((await f.settle('resume')).done,2);
});
test('A03 独立合并任务不进入持久快照，仍阻止校准与发布',async t=>{
  const f=await fixture(t,[1]);
  await f.settle();
  assert.ok(f.evidence(f.targets[0]));
  f.downloads.hasReservedSeason=(s,id)=>s===source && id===f.tasks[0].seriesId;
  assert.equal(f.evidence(f.targets[0]),null);
  assert.notEqual((await f.settle('resume')).items[0].status,'verified');
});
test('A02 已完结订阅和当前分季全量对齐时可独立显示 83 和 80，旧档案 300 和 77 均不改写',async t=>{
  const {createOffline}=await import('../offline.mjs');
  const f=await fixture(t,[83,80]);
  const [first,second]=f.tasks,group=first.library.groupId;
  const ids=[first.seriesId,second.seriesId];
  const known=task=>task.episodes.map(e=>e.epId);
  const state=task=>({status:'complete',availability:'available',finished:true,failed:0,
    lastCheckAt:Date.now()-100,known:known(task),seasons:ids,total:task.episodes.length,done:task.episodes.length});
  const a=state(first),b=state(second);
  b.expectedSeason={season:2,parentSeason:1,parentId:ids[0],firstId:ids[0]};
  b.observation={verified:80,listed:80,checkedAt:b.lastCheckAt};
  const write=f.db.prepare('INSERT OR REPLACE INTO subscriptions VALUES(0,?,?,?,1,?,?,0,1)');
  const save=(x,y)=>[x,y].forEach((v,i)=>write.run(source,ids[i],'test','{}',JSON.stringify(v)));
  save(a,b);
  const third={...second,id:'more',episodes:second.episodes.splice(77),status:'interrupted',totalEpisodes:80};
  delete third.archiveRecord;
  f.tasks.push(third);
  second.archiveList={total:77,rows:second.episodes.map(e=>({id:e.epId,number:e.number}))};
  const initial=structuredClone(f.tasks);
  f.downloads.setOfflinePolicy=()=>{};
  const off=createOffline({...f,canManage:true});
  t.after(()=>off.stop());
  const read=async()=> (await off.list(0,{view:'shelf',compact:true})).items.sort((x,y)=>x.season-y.season);
  const display=async()=> (await read()).map(x=>x.facts.displayTotal);
  assert.deepEqual(await display(),[83,80]);
  assert.deepEqual((await read()).map(x=>x.facts.protectedTotal),[300,300]);
  for(const row of await read()){
    assert.equal(row.facts.countSource,'subscription');
    const {items}=await off.list(0,{view:'season',source,seriesId:row.seriesId});
    assert.equal(items[0].facts.displayTotal,row.facts.displayTotal);
    const [match]=await off.seasonSummaries(0,[{source,id:row.seriesId}]);
    assert.equal(match.facts.displayTotal,row.facts.displayTotal);
  }
  for(const change of [{done:79},{status:'waiting'},{finished:false},{availability:'network'},
    {orderRecoveryPending:true},{known:b.known.slice(1)},{known:[...b.known].reverse()},
    {gapLabel:'第 79 集暂未提供'},{observation:{...b.observation,listed:81}},
    {expectedSeason:{...b.expectedSeason,season:3}}]){
    save(a,{...b,...change});
    assert.equal((await display())[1],300);
  }
  save(a,{...b,expectedSeason:undefined});
  assert.deepEqual(await display(),[300,300]);
  save(a,b);
  third.episodes[1].number=80;
  assert.equal((await display())[1],300);
  third.episodes[1].number=79;
  assert.deepEqual(await display(),[83,80]);
  assert.deepEqual(f.tasks,initial);
  assert.equal(f.db.prepare('SELECT count(*) n FROM library_audit_evidence').get().n,0);
  assert.equal(first.library.groupId,group);
  assert.deepEqual(f.calls,[]);
});
